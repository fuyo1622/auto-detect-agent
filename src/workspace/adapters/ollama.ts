// Ollama: models that run on this PC, through its own API (https://docs.ollama.com/api). No key, nothing is billed and
// nothing leaves the PC, with one exception: Ollama also lists models that run in its cloud. Those are hidden and
// refused unless the profile allows them.
import fs from 'node:fs';
import { EFFORT_RE } from '../../agents/efforts.ts';
import type { Capabilities, Profile } from '../types.ts';
import { PROVIDERS } from '../providers.ts';
import { redactText } from '../redact.ts';
import { estimateTokens } from '../tokens.ts';
import { endpoint, lines } from './http.ts';
import { AdapterError, type AccountStatus, type AgentAdapter, type ModelInfo, type RunContent, type RunInput, type RunResult } from './types.ts';

type Json = any;
const CHAT_PROMPT = 'You are a helpful assistant in the Agent Monitor workspace. Answer in Markdown.';

/** Where Ollama listens on this PC. OLLAMA_HOST can name another port, or all addresses of the PC. */
export function ollamaBase(env: NodeJS.ProcessEnv = process.env): string {
  const port = /:(\d{2,5})\/?$/.exec(env.OLLAMA_HOST ?? '')?.[1];
  return `http://127.0.0.1:${port ?? 11434}`;
}

interface Details {
  vision: boolean;
  /** Answers questions (and isn't, say, an embedding model). */
  chat: boolean;
  cloud: boolean;
  efforts: string[];
}

/** What `/api/show` says about a model. Older versions of Ollama say less. */
export function readDetails(show: Json, listed: Json = {}): Details {
  const caps: unknown[] = Array.isArray(show?.capabilities) ? show.capabilities : Array.isArray(listed.capabilities) ? listed.capabilities : [];
  const values: unknown[] = Array.isArray(show?.thinking?.values) ? show.thinking.values : caps.includes('thinking') ? [true, false] : [];
  const name = String(listed.model ?? listed.name ?? '');
  const levels = values.filter((v): v is string => typeof v === 'string' && EFFORT_RE.test(v));
  // "none" stands for false: don't think. A model that can only not think has no levels at all.
  const canThink = values.includes(true) || levels.length > 0;
  return {
    vision: caps.includes('vision'),
    chat: !caps.length || caps.includes('completion'),
    cloud: !!(show?.remote_host || show?.remote_model || listed.remote_host || listed.remote_model) || /[:-]cloud$/i.test(name),
    efforts: canThink ? [...(values.includes(false) ? ['none'] : []), ...levels.filter((l) => l !== 'none')] : [],
  };
}

export class OllamaAdapter implements AgentAdapter {
  readonly providerId = 'ollama' as const;
  private readonly fetchImpl: typeof fetch;
  private readonly details = new Map<string, Details>();

  constructor(opts: { fetch?: typeof fetch } = {}) {
    this.fetchImpl = opts.fetch ?? fetch;
  }

  capabilities(): Capabilities {
    return PROVIDERS.ollama.capabilities;
  }

  dispose(): void {}

  private base(profile: Profile): string {
    return endpoint(profile, ollamaBase());
  }

  private async json(profile: Profile, path: string, body?: unknown, ms = 10_000): Promise<Json> {
    const r = await this.fetchImpl(`${this.base(profile)}${path}`, { signal: AbortSignal.timeout(ms), ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
    if (!r.ok) throw new Error(`Ollama answered ${r.status}`);
    return r.json();
  }

  private notRunning(profile: Profile): string {
    return `Ollama doesn’t answer at ${this.base(profile)}. Start Ollama on this PC, then try again.`;
  }

  async status(profile: Profile): Promise<AccountStatus> {
    try {
      const v = await this.json(profile, '/api/version', undefined, 4000);
      return { billing: 'local', signedIn: true, version: typeof v?.version === 'string' ? v.version : undefined };
    } catch (e) {
      return { billing: 'local', problem: e instanceof AdapterError ? e.message : this.notRunning(profile) };
    }
  }

  private async detailsOf(profile: Profile, model: string, listed?: Json): Promise<Details> {
    const key = `${this.base(profile)} ${listed?.digest ?? model}`;
    let d = this.details.get(key);
    if (!d) {
      d = readDetails(await this.json(profile, '/api/show', { model }).catch(() => undefined), listed ?? { model });
      if (listed?.digest) this.details.set(key, d); // the same name can become another model
    }
    return d;
  }

  async listModels(profile: Profile): Promise<ModelInfo[]> {
    let tags: Json[];
    try {
      const j = await this.json(profile, '/api/tags');
      tags = (Array.isArray(j?.models) ? j.models : []).filter((m: Json) => typeof (m?.model ?? m?.name) === 'string').slice(0, 200);
    } catch {
      return [];
    }
    const list: ModelInfo[] = [];
    for (const m of tags) {
      const id = String(m.model ?? m.name);
      const d = await this.detailsOf(profile, id, m);
      if (!d.chat || (d.cloud && !profile.settings.apiEnabled)) continue;
      const size = [m.details?.parameter_size, d.cloud ? 'cloud' : undefined].filter((x) => typeof x === 'string' && x).join(', ');
      list.push({ id, label: `${id.replace(/:latest$/, '')}${size ? ` (${size})` : ''}`, images: d.vision, ...(d.efforts.length ? { efforts: d.efforts } : {}) });
    }
    const def = list.find((m) => m.id === profile.settings.defaultModel) ?? list[0];
    if (def) def.isDefault = true;
    return list;
  }

  async run(input: RunInput): Promise<RunResult> {
    const { profile, emit } = input;
    const model = input.model || profile.settings.defaultModel || (await this.listModels(profile)).find((m) => m.isDefault)?.id;
    if (!model) {
      const st = await this.status(profile);
      throw new AdapterError('no_model', st.problem ?? 'Ollama has no model yet. Get one with “ollama pull”, then try again.');
    }
    const d = await this.detailsOf(profile, model);
    if (d.cloud && !profile.settings.apiEnabled) {
      throw new AdapterError('cloud_model', `${model} runs in Ollama’s cloud, not on this PC. Pick another model, or allow cloud models in the profile.`);
    }
    if (input.images.length && !d.vision) throw new AdapterError('no_vision', `${model} can’t see pictures. Pick a model with vision, or leave the pictures out.`);

    const content = (role: string, t: RunContent) => {
      if (!t.images.length) return { role, content: t.text };
      if (!d.vision) return { role, content: `${t.text}\n\n[Pictures were attached here. You can’t see them.]` };
      return { role, content: t.text, images: t.images.map((i) => fs.readFileSync(i.path).toString('base64')) };
    };
    const messages = [{ role: 'system', content: CHAT_PROMPT }, ...input.history.map((h) => content(h.role, h)), content('user', input)];
    const body = {
      model,
      messages,
      stream: true,
      ...(input.effort && d.efforts.includes(input.effort) ? { think: input.effort === 'none' ? false : input.effort } : {}),
      ...(profile.settings.contextTokens ? { options: { num_ctx: profile.settings.contextTokens } } : {}),
    };

    let res: Response;
    try {
      res = await this.fetchImpl(`${this.base(profile)}/api/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: input.signal });
    } catch {
      if (input.signal.aborted) return { status: 'interrupted' };
      emit({ type: 'error', code: 'network', message: this.notRunning(profile), retryable: true });
      return { status: 'failed' };
    }
    if (!res.ok || !res.body) {
      const j: Json = await res.json().catch(() => undefined);
      return this.refused(res.status, j?.error, model, input);
    }

    emit({ type: 'message.started', model });
    let last: Json;
    try {
      for await (const line of lines(res.body)) {
        let j: Json;
        try {
          j = JSON.parse(line);
        } catch {
          continue;
        }
        if (j.error) return this.refused(Number(j.status) || 500, j.error, model, input);
        if (typeof j.message?.content === 'string' && j.message.content) emit({ type: 'message.delta', text: j.message.content });
        if (j.done) last = j;
      }
    } catch (e) {
      if (input.signal.aborted) return { status: 'interrupted' };
      emit({ type: 'error', code: 'stream', message: `The stream broke off: ${redactText((e as Error).message)}`, retryable: true });
      return { status: 'failed' };
    }
    if (input.signal.aborted) return { status: 'interrupted' };
    if (!last) {
      emit({ type: 'error', code: 'stream', message: 'Ollama ended the answer too early. Its log may say why.', retryable: true });
      return { status: 'failed' };
    }
    // Ollama leaves out the oldest messages without a word when they don't fit, so it is said here.
    const size = await this.contextOf(profile, model);
    const about = messages.reduce((n, m) => n + estimateTokens(m.content), 0);
    const counted = (last.prompt_eval_count ?? 0) + (last.eval_count ?? 0);
    emit({ type: 'usage.updated', model, effort: input.effort, usage: { inputTokens: last.prompt_eval_count, outputTokens: last.eval_count, cachedTokens: last.prompt_eval_cached_count, context: { used: Math.max(counted, about), size } } });
    if (size && about > size) emit({ type: 'notice', text: `This conversation is longer than the ${size} tokens this model reads at a time, so Ollama left out the oldest messages. Set a larger context length in the profile, or summarise the conversation.` });
    if (last.done_reason === 'length') emit({ type: 'notice', text: 'The answer was cut off at the model’s length limit.' });
    emit({ type: 'message.completed' });
    return { status: 'completed' };
  }

  /** How many tokens the running model reads at a time. */
  private async contextOf(profile: Profile, model: string): Promise<number | undefined> {
    const j = await this.json(profile, '/api/ps', undefined, 3000).catch(() => undefined);
    const same = (m: Json) => [m?.model, m?.name].some((n) => n === model || n === `${model}:latest`);
    const n = Number((Array.isArray(j?.models) ? j.models : []).find(same)?.context_length);
    return n > 0 ? n : profile.settings.contextTokens;
  }

  private refused(status: number, error: unknown, model: string, input: RunInput): RunResult {
    if (input.signal.aborted) return { status: 'interrupted' };
    const message = redactText(typeof error === 'string' && error ? error : `Ollama answered ${status}.`);
    const { emit } = input;
    if (status === 404) emit({ type: 'error', code: 'no_model', message: `Ollama doesn’t have ${model}. Get it with “ollama pull ${model}”, or pick another model.`, retryable: true });
    else if (status === 401) emit({ type: 'error', code: 'auth', message: 'Ollama’s cloud models need a sign-in: run “ollama signin” on the PC, or pick a model on this PC.', retryable: true });
    else emit({ type: 'error', code: `http_${status}`, message, retryable: status >= 429 });
    return { status: 'failed' };
  }
}
