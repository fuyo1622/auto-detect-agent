// Gemini API (bring your own key) through its documented REST interface (streamGenerateContent). Metered billing,
// separate from any Google AI plan and from Antigravity: nothing is sent unless the profile has API usage switched on.
// The key only ever goes into a header. Requests carry the whole conversation: Google keeps no session for them.
import fs from 'node:fs';
import type { Capabilities, Profile } from '../types.ts';
import { PROVIDERS } from '../providers.ts';
import { redactText } from '../redact.ts';
import { endpoint, lines } from './http.ts';
import { AdapterError, type AccountStatus, type AgentAdapter, type ModelInfo, type RunContent, type RunInput, type RunResult } from './types.ts';

type Json = any;
export const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';
export const GEMINI_DEFAULT_MODEL = 'gemini-3.8-flash';
const CHAT_PROMPT = 'You are a helpful assistant in the Agent Monitor workspace. Answer in Markdown.';
/** Offered while the list can't be fetched. */
const KNOWN = [['gemini-4-neon', 'Gemini 4 Neon'], ['gemini-4-carbon', 'Gemini 4 Carbon'], ['gemini-3.8-flash', 'Gemini 3.8 Flash'], ['gemini-3.5-flash-lite', 'Gemini 3.5 Flash-Lite']];
/** Models for something else than text answers have generateContent as well. */
const NOT_CHAT = /embedding|image|banana|tts|audio|live|robotics|computer-use|veo|imagen|lyria|aqa|omni|research|customtools/i;

/**
 * The levels of a model that thinks. The list of models only says that it does; according to Google's table
 * (2026-12-29), every one has low, medium and high, and these have more.
 */
export function geminiEfforts(id: string): string[] {
  const minimal = /^gemini-(helium|3\.6-flash|3\.5-flash-lite|3\.1-flash-lite|3-flash)/.test(id);
  const xhigh = /^gemini-(4-neon|4-hydrogen|helium)/.test(id);
  return [...(minimal ? ['minimal'] : []), 'low', 'medium', 'high', ...(xhigh ? ['xhigh'] : [])];
}

/** The error of an answer, which comes as an object, or as a list with one. */
function errorOf(j: Json): { code?: number; message?: string; status?: string; reasons: string[] } | undefined {
  const e = (Array.isArray(j) ? j[0] : j)?.error;
  if (!e) return undefined;
  return { code: Number(e.code) || undefined, message: typeof e.message === 'string' ? e.message : undefined, status: e.status, reasons: (Array.isArray(e.details) ? e.details : []).map((d: Json) => String(d?.reason ?? '')) };
}

const STOPPED: Record<string, string> = {
  MAX_TOKENS: 'The answer was cut off at the model’s length limit.',
  RECITATION: 'Gemini stopped this answer because it repeated a protected text.',
};

export class GeminiApiAdapter implements AgentAdapter {
  readonly providerId = 'gemini-api' as const;
  private readonly fetchImpl: typeof fetch;
  private readonly modelCache = new Map<string, { at: number; models: ModelInfo[] }>();

  constructor(opts: { fetch?: typeof fetch } = {}) {
    this.fetchImpl = opts.fetch ?? fetch;
  }

  capabilities(): Capabilities {
    return PROVIDERS['gemini-api'].capabilities;
  }

  dispose(): void {}

  forgetProfile(profile: Profile): void {
    this.modelCache.delete(profile.id);
  }

  async status(profile: Profile, apiKey?: string): Promise<AccountStatus> {
    if (!apiKey) return { billing: profile.billingType, signedIn: false, problem: 'No API key saved for this profile.' };
    const out: AccountStatus = { billing: profile.billingType, signedIn: true };
    if (!profile.settings.apiEnabled) out.detail = 'API usage is off for this profile: nothing is sent until you switch it on.';
    return out;
  }

  /** Listing models is free. Falls back to the current ones when it can't be done. */
  async listModels(profile: Profile, apiKey?: string): Promise<ModelInfo[]> {
    const mark = (list: ModelInfo[]) => {
      for (const id of [...(profile.settings.models ?? []), profile.settings.defaultModel]) if (id && !list.some((m) => m.id === id)) list.push({ id, label: id });
      const m = list.find((x) => x.id === (profile.settings.defaultModel ?? GEMINI_DEFAULT_MODEL)) ?? list[0];
      if (m) m.isDefault = true;
      return list;
    };
    const known = () => mark(KNOWN.map(([id, label]) => ({ id, label, images: true, efforts: geminiEfforts(id) })));
    if (!apiKey) return known();
    const c = this.modelCache.get(profile.id);
    if (c && Date.now() - c.at < 3600_000) return c.models;
    try {
      const list: ModelInfo[] = [];
      let page = '';
      for (let n = 0; n < 10; n++) {
        const r = await this.fetchImpl(`${endpoint(profile, GEMINI_BASE)}/models?pageSize=1000${page ? `&pageToken=${encodeURIComponent(page)}` : ''}`, { headers: { 'x-goog-api-key': apiKey }, signal: AbortSignal.timeout(15000) });
        if (!r.ok) return known();
        const j: Json = await r.json();
        for (const m of Array.isArray(j?.models) ? j.models : []) {
          const id = String(m?.name ?? '').replace(/^models\//, '');
          if (!id || NOT_CHAT.test(id) || !m.supportedGenerationMethods?.includes('generateContent')) continue;
          list.push({ id, label: String(m.displayName || id), images: true, ...(m.thinking ? { efforts: geminiEfforts(id) } : {}), ...(Number(m.inputTokenLimit) > 0 ? { contextTokens: Number(m.inputTokenLimit) } : {}) });
        }
        page = typeof j?.nextPageToken === 'string' ? j.nextPageToken : '';
        if (!page) break;
      }
      if (!list.length) return known();
      const models = mark(list);
      this.modelCache.set(profile.id, { at: Date.now(), models });
      return models;
    } catch {
      return known();
    }
  }

  async run(input: RunInput): Promise<RunResult> {
    const { profile, emit } = input;
    if (!profile.settings.apiEnabled) throw new AdapterError('api_disabled', 'API usage is off for this profile. Switch it on in Agents & accounts first: it is billed per token.');
    if (!input.apiKey) throw new AdapterError('no_key', 'No API key saved for this profile.');
    const model = input.model || profile.settings.defaultModel || GEMINI_DEFAULT_MODEL;
    if (!/^[\w.-]{1,100}$/.test(model)) throw new AdapterError('no_model', 'Pick a model for this profile first.');

    const file = (f: { path: string; mime: string }) => ({ inlineData: { mimeType: f.mime, data: fs.readFileSync(f.path).toString('base64') } });
    const content = (role: string, t: RunContent) => ({ role, parts: [...t.documents.map(file), ...t.images.map(file), { text: t.text }] });
    const body = {
      systemInstruction: { parts: [{ text: CHAT_PROMPT }] },
      contents: [...input.history.map((h) => content(h.role === 'assistant' ? 'model' : 'user', h)), content('user', input)],
      ...(input.effort ? { generationConfig: { thinkingConfig: { thinkingLevel: input.effort.toUpperCase() } } } : {}),
    };

    let res: Response;
    try {
      res = await this.fetchImpl(`${endpoint(profile, GEMINI_BASE)}/models/${model}:streamGenerateContent?alt=sse`, {
        method: 'POST',
        headers: { 'x-goog-api-key': input.apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: input.signal,
      });
    } catch (e) {
      if (input.signal.aborted) return { status: 'interrupted' };
      if (e instanceof AdapterError) throw e;
      throw new AdapterError('network', `Could not reach the endpoint: ${redactText((e as Error).message)}`);
    }
    if (!res.ok || !res.body) {
      const j: Json = await res.json().catch(() => undefined);
      return this.refused(res.status, errorOf(j), input);
    }

    emit({ type: 'message.started', model });
    let usage: Json;
    let used = model;
    let finish: string | undefined;
    let finishMessage: string | undefined;
    let said = false;
    try {
      for await (const line of lines(res.body)) {
        if (!line.startsWith('data:')) continue;
        let j: Json;
        try {
          j = JSON.parse(line.slice(5));
        } catch {
          continue;
        }
        const err = errorOf(j);
        if (err) return this.refused(err.code ?? 500, err, input);
        if (j.promptFeedback?.blockReason) {
          emit({ type: 'error', code: 'blocked', message: `Gemini declined this message (${j.promptFeedback.blockReason}).`, retryable: false });
          return { status: 'failed' };
        }
        const c = j.candidates?.[0];
        for (const p of c?.content?.parts ?? []) {
          if (p.thought || typeof p.text !== 'string' || !p.text) continue;
          said = true;
          emit({ type: 'message.delta', text: p.text });
        }
        if (c?.finishReason) [finish, finishMessage] = [c.finishReason, c.finishMessage];
        if (typeof j.modelVersion === 'string') used = j.modelVersion;
        usage = j.usageMetadata ?? usage;
      }
    } catch (e) {
      if (input.signal.aborted) return { status: 'interrupted' };
      emit({ type: 'error', code: 'stream', message: `The stream broke off: ${redactText((e as Error).message)}`, retryable: true });
      return { status: 'failed' };
    }
    if (usage) {
      const out = (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0); // thoughts are billed as output
      const size = this.modelCache.get(profile.id)?.models.find((m) => m.id === model)?.contextTokens;
      emit({
        type: 'usage.updated',
        model: used,
        effort: input.effort,
        usage: { inputTokens: (usage.promptTokenCount ?? 0) + (usage.toolUsePromptTokenCount ?? 0), outputTokens: out, cachedTokens: usage.cachedContentTokenCount, context: { used: (usage.promptTokenCount ?? 0) + (usage.candidatesTokenCount ?? 0), size } },
      });
    }
    if (input.signal.aborted) return { status: 'interrupted' };
    if (finish && finish !== 'STOP') {
      const why = STOPPED[finish] ?? `Gemini stopped this answer (${finish}${finishMessage ? `: ${redactText(String(finishMessage))}` : ''}).`;
      if (!said) {
        emit({ type: 'error', code: 'stopped', message: why, retryable: finish === 'OTHER' || finish === 'MALFORMED_RESPONSE' });
        return { status: 'failed' };
      }
      emit({ type: 'notice', text: why });
    }
    emit({ type: 'message.completed' });
    return { status: 'completed' };
  }

  private refused(status: number, e: ReturnType<typeof errorOf>, input: RunInput): RunResult {
    if (input.signal.aborted) return { status: 'interrupted' };
    const message = redactText(e?.message ?? `The endpoint answered ${status}.`);
    const { emit } = input;
    if (status === 401 || status === 403 || e?.reasons.includes('API_KEY_INVALID')) emit({ type: 'error', code: 'auth', message: `The API key was refused: ${message}`, retryable: false });
    else if (status === 402) emit({ type: 'error', code: 'no_credit', message: `The Google account of this key can’t pay for requests: ${message}`, retryable: false });
    else if (status === 429) emit({ type: 'rate_limit.reached', message });
    else emit({ type: 'error', code: `http_${status}`, message, retryable: status >= 500 });
    return { status: 'failed' };
  }
}
