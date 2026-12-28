// OpenAI API (bring your own key) and other OpenAI-compatible endpoints, through the documented Chat Completions
// streaming API. Metered billing: nothing is sent unless the profile has API usage switched on, and the key comes
// from the encrypted secret store for the length of one request.
import fs from 'node:fs';
import type { Capabilities, Profile } from '../types.ts';
import { PROVIDERS } from '../providers.ts';
import { redactText } from '../redact.ts';
import { AdapterError, type AccountStatus, type AgentAdapter, type ModelInfo, type RunContent, type RunImage, type RunInput, type RunResult } from './types.ts';

type Json = any;
export const OPENAI_BASE = 'https://api.openai.com/v1';
const CHAT_PROMPT = 'You are a helpful assistant in the Agent Monitor workspace. Answer in Markdown.';

export function baseUrlOf(profile: Profile): string {
  const raw = (profile.settings.baseUrl || OPENAI_BASE).replace(/\/+$/, '');
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new AdapterError('bad_base_url', 'The endpoint URL of this profile is not valid.');
  }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && /^(127\.0\.0\.1|localhost|\[::1\])$/.test(u.hostname))) {
    throw new AdapterError('bad_base_url', 'Endpoints must use https (plain http only on this PC).');
  }
  return raw;
}

export class OpenAICompatAdapter implements AgentAdapter {
  readonly providerId = 'openai-api' as const;
  private readonly fetchImpl: typeof fetch;
  private readonly modelCache = new Map<string, { at: number; models: ModelInfo[] }>();

  constructor(opts: { fetch?: typeof fetch } = {}) {
    this.fetchImpl = opts.fetch ?? fetch;
  }

  capabilities(): Capabilities {
    return PROVIDERS['openai-api'].capabilities;
  }

  dispose(): void {}

  async status(profile: Profile, apiKey?: string): Promise<AccountStatus> {
    if (!apiKey) return { billing: profile.billingType, signedIn: false, problem: 'No API key saved for this profile.' };
    const out: AccountStatus = { billing: profile.billingType, signedIn: true };
    if (!profile.settings.apiEnabled) out.detail = 'API usage is off for this profile: nothing is sent until you switch it on.';
    return out;
  }

  /** Listing models is free (no tokens). Falls back to the ids entered in the profile. */
  async listModels(profile: Profile, apiKey?: string): Promise<ModelInfo[]> {
    const extra: ModelInfo[] = (profile.settings.models ?? []).map((id) => ({ id, label: id }));
    const fallback = (): ModelInfo[] => {
      const list = [...extra];
      if (profile.settings.defaultModel && !list.some((m) => m.id === profile.settings.defaultModel)) list.unshift({ id: profile.settings.defaultModel, label: profile.settings.defaultModel });
      if (list.length) list[0].isDefault = true;
      return list;
    };
    if (!apiKey) return fallback();
    const c = this.modelCache.get(profile.id);
    if (c && Date.now() - c.at < 3600_000) return c.models;
    try {
      const r = await this.fetchImpl(`${baseUrlOf(profile)}/models`, { headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(15000) });
      if (!r.ok) return fallback();
      const j: Json = await r.json();
      const ids: string[] = (Array.isArray(j?.data) ? j.data : []).map((m: Json) => String(m?.id ?? '')).filter(Boolean);
      const chat = ids.filter((id) => !/embedding|whisper|tts|dall-e|moderation|transcribe|image|audio|realtime|search|davinci|babbage/i.test(id)).sort();
      const models: ModelInfo[] = [...extra, ...chat.filter((id) => !extra.some((e) => e.id === id)).map((id) => ({ id, label: id }))];
      const def = profile.settings.defaultModel && models.find((m) => m.id === profile.settings.defaultModel);
      if (def) def.isDefault = true;
      else if (models.length) models[0].isDefault = true;
      this.modelCache.set(profile.id, { at: Date.now(), models });
      return models;
    } catch {
      return fallback();
    }
  }

  async run(input: RunInput): Promise<RunResult> {
    const { profile, emit } = input;
    if (!profile.settings.apiEnabled) throw new AdapterError('api_disabled', 'API usage is off for this profile. Switch it on in Agents & accounts first: it is billed per token.');
    if (!input.apiKey) throw new AdapterError('no_key', 'No API key saved for this profile.');
    const model = input.model || profile.settings.defaultModel;
    if (!model) throw new AdapterError('no_model', 'Pick a model for this profile first.');

    const picture = (i: RunImage) => ({ type: 'image_url', image_url: { url: `data:${i.mime};base64,${fs.readFileSync(i.path).toString('base64')}` } });
    const content = (t: RunContent) => (t.images.length ? [{ type: 'text', text: t.text }, ...t.images.map(picture)] : t.text);
    const messages: Json[] = [
      { role: 'system', content: CHAT_PROMPT },
      ...input.history.map((h) => ({ role: h.role, content: content(h) })),
      { role: 'user', content: content(input) },
    ];

    let res: Response;
    try {
      res = await this.fetchImpl(`${baseUrlOf(profile)}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${input.apiKey}`, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify({ model, messages, stream: true, stream_options: { include_usage: true } }),
        signal: input.signal,
      });
    } catch (e) {
      if (input.signal.aborted) return { status: 'interrupted' };
      throw new AdapterError('network', `Could not reach the endpoint: ${redactText((e as Error).message)}`);
    }
    if (!res.ok || !res.body) {
      let msg = `The endpoint answered ${res.status}.`;
      try {
        const j: Json = await res.json();
        if (j?.error?.message) msg = String(j.error.message);
      } catch {
        /* not JSON */
      }
      msg = redactText(msg);
      if (res.status === 401 || res.status === 403) emit({ type: 'error', code: 'auth', message: `The API key was refused: ${msg}`, retryable: false });
      else if (res.status === 429) emit({ type: 'rate_limit.reached', message: msg });
      else emit({ type: 'error', code: `http_${res.status}`, message: msg, retryable: res.status >= 500 });
      return { status: 'failed' };
    }

    emit({ type: 'message.started', model });
    const decoder = new TextDecoder();
    let buf = '';
    let finish: string | undefined;
    try {
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        buf += decoder.decode(chunk, { stream: true });
        for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (data === '[DONE]') continue;
          let j: Json;
          try {
            j = JSON.parse(data);
          } catch {
            continue;
          }
          if (j.error) {
            emit({ type: 'error', code: 'stream', message: redactText(String(j.error.message ?? 'The endpoint reported an error.')), retryable: true });
            return { status: 'failed' };
          }
          const choice = j.choices?.[0];
          const text = choice?.delta?.content;
          if (typeof text === 'string' && text) emit({ type: 'message.delta', text });
          if (choice?.finish_reason) finish = choice.finish_reason;
          if (j.usage) {
            emit({
              type: 'usage.updated',
              model: j.model ?? model,
              usage: { inputTokens: j.usage.prompt_tokens, outputTokens: j.usage.completion_tokens, cachedTokens: j.usage.prompt_tokens_details?.cached_tokens },
            });
          }
        }
      }
    } catch (e) {
      if (input.signal.aborted) return { status: 'interrupted' };
      emit({ type: 'error', code: 'stream', message: `The stream broke off: ${redactText((e as Error).message)}`, retryable: true });
      return { status: 'failed' };
    }
    if (input.signal.aborted) return { status: 'interrupted' };
    if (finish === 'length') emit({ type: 'notice', text: 'The answer was cut off at the model’s length limit.' });
    if (finish === 'content_filter') emit({ type: 'notice', text: 'The provider’s content filter stopped this answer.' });
    emit({ type: 'message.completed' });
    return { status: 'completed' };
  }
}
