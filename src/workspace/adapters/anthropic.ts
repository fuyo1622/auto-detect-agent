// Anthropic API (bring your own key) through the official SDK. Metered billing, separate from any Claude plan:
// nothing is sent unless the profile has API usage switched on. The client is given the profile's key and base URL
// explicitly, so it never picks up other credentials from the environment.
import Anthropic from '@anthropic-ai/sdk';
import type { Capabilities, Profile } from '../types.ts';
import { PROVIDERS } from '../providers.ts';
import { redactText } from '../redact.ts';
import { claudeContent } from './claude-content.ts';
import { endpoint } from './http.ts';
import { AdapterError, type AccountStatus, type AgentAdapter, type HistoryTurn, type ModelInfo, type RunInput, type RunResult } from './types.ts';

type Json = any;
export const ANTHROPIC_BASE = 'https://api.anthropic.com';
export const ANTHROPIC_DEFAULT_MODEL = 'claude-opus-5-5';
/** Models that accept the server-side refusal fallback (beta). */
const FALLBACK_MODELS = new Set(['claude-fable-5-2', 'claude-fable-5-1', 'claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5']);
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
const CHAT_PROMPT = 'You are a helpful assistant in the Agent Monitor workspace. Answer in Markdown.';
const KNOWN: ModelInfo[] = [
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', images: true },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', images: true },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', images: true },
  { id: 'claude-fable-5-2', label: 'Claude Fable 5.2', images: true },
];

export type ClientFactory = (opts: { apiKey: string; baseURL: string }) => Anthropic;
const defaultFactory: ClientFactory = ({ apiKey, baseURL }) => new Anthropic({ apiKey, authToken: null, baseURL, maxRetries: 2 });

export class AnthropicAdapter implements AgentAdapter {
  readonly providerId = 'anthropic-api' as const;
  private readonly factory: ClientFactory;
  private readonly modelCache = new Map<string, { at: number; models: ModelInfo[] }>();

  constructor(opts: { client?: ClientFactory } = {}) {
    this.factory = opts.client ?? defaultFactory;
  }

  capabilities(): Capabilities {
    return PROVIDERS['anthropic-api'].capabilities;
  }

  dispose(): void {}

  private client(profile: Profile, apiKey: string): Anthropic {
    return this.factory({ apiKey, baseURL: endpoint(profile, ANTHROPIC_BASE) });
  }

  async status(profile: Profile, apiKey?: string): Promise<AccountStatus> {
    if (!apiKey) return { billing: profile.billingType, signedIn: false, problem: 'No API key saved for this profile.' };
    const out: AccountStatus = { billing: profile.billingType, signedIn: true };
    if (!profile.settings.apiEnabled) out.detail = 'API usage is off for this profile: nothing is sent until you switch it on.';
    return out;
  }

  /** The Models API is free to call. Falls back to the current models when it can't be reached. */
  async listModels(profile: Profile, apiKey?: string): Promise<ModelInfo[]> {
    const def = profile.settings.defaultModel || ANTHROPIC_DEFAULT_MODEL;
    const mark = (list: ModelInfo[]) => {
      const m = list.find((x) => x.id === def) ?? list[0];
      if (m) m.isDefault = true;
      return list;
    };
    if (!apiKey) return mark(KNOWN.map((m) => ({ ...m })));
    const c = this.modelCache.get(profile.id);
    if (c && Date.now() - c.at < 3600_000) return c.models;
    try {
      const list: ModelInfo[] = [];
      for await (const m of this.client(profile, apiKey).models.list({ limit: 100 })) list.push({ id: m.id, label: m.display_name || m.id, images: true, ...(m.max_input_tokens ? { contextTokens: m.max_input_tokens } : {}) });
      for (const id of profile.settings.models ?? []) if (!list.some((m) => m.id === id)) list.push({ id, label: id });
      const models = mark(list.length ? list : KNOWN.map((m) => ({ ...m })));
      this.modelCache.set(profile.id, { at: Date.now(), models });
      return models;
    } catch {
      return mark(KNOWN.map((m) => ({ ...m })));
    }
  }

  async run(input: RunInput): Promise<RunResult> {
    const { profile, emit } = input;
    if (!profile.settings.apiEnabled) throw new AdapterError('api_disabled', 'API usage is off for this profile. Switch it on in Agents & accounts first: it is billed per token.');
    if (!input.apiKey) throw new AdapterError('no_key', 'No API key saved for this profile.');
    const model = input.model || profile.settings.defaultModel || ANTHROPIC_DEFAULT_MODEL;

    const messages: Json[] = [...input.history, { ...input, role: 'user' } as HistoryTurn].map((t) => ({ role: t.role, content: claudeContent(t) }));
    const params: Json = { model, max_tokens: 32000, system: CHAT_PROMPT, messages };
    // On unless the user turned it off: a declined request is retried server-side on a fallback model.
    const useFallback = profile.settings.serverFallback !== false && FALLBACK_MODELS.has(model);

    const client = this.client(profile, input.apiKey);
    let started = false;
    try {
      const stream = useFallback
        ? client.beta.messages.stream({ ...params, betas: [FALLBACK_BETA], fallbacks: 'default' }, { signal: input.signal })
        : client.messages.stream(params, { signal: input.signal });
      for await (const ev of stream as AsyncIterable<Json>) {
        if (ev.type === 'message_start') {
          if (!started) emit({ type: 'message.started', model: ev.message?.model ?? model });
          started = true;
        } else if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') {
          if (!started) emit({ type: 'message.started', model });
          started = true;
          emit({ type: 'message.delta', text: ev.delta.text });
        }
      }
      const final: Json = await (stream as Json).finalMessage();
      const u = final.usage ?? {};
      const read = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
      const size = this.modelCache.get(profile.id)?.models.find((m) => m.id === (final.model ?? model))?.contextTokens;
      emit({
        type: 'usage.updated',
        model: final.model ?? model,
        usage: {
          inputTokens: read,
          outputTokens: u.output_tokens,
          cachedTokens: u.cache_read_input_tokens ?? undefined,
          context: { used: read + (u.output_tokens ?? 0), size },
        },
      });
      if (final.model && final.model !== model) emit({ type: 'notice', text: `Answered by ${final.model} (server-side fallback).` });
      if (final.stop_reason === 'refusal') {
        const cat = final.stop_details?.category ? ` (${final.stop_details.category})` : '';
        emit({ type: 'error', code: 'refusal', message: `Claude declined to answer this${cat}.`, retryable: false });
        return { status: 'failed' };
      }
      if (final.stop_reason === 'max_tokens') emit({ type: 'notice', text: 'The answer was cut off at the length limit.' });
      emit({ type: 'message.completed' });
      return { status: 'completed' };
    } catch (e) {
      if (input.signal.aborted || e instanceof Anthropic.APIUserAbortError) return { status: 'interrupted' };
      if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) {
        emit({ type: 'error', code: 'auth', message: `The API key was refused: ${redactText(e.message)}`, retryable: false });
      } else if (e instanceof Anthropic.RateLimitError) {
        emit({ type: 'rate_limit.reached', message: redactText(e.message) });
      } else if (e instanceof Anthropic.APIError) {
        emit({ type: 'error', code: `http_${e.status ?? 'error'}`, message: redactText(e.message), retryable: (e.status ?? 500) >= 500 });
      } else {
        emit({ type: 'error', code: 'network', message: redactText((e as Error).message), retryable: true });
      }
      return { status: 'failed' };
    }
  }
}
