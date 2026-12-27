// The models the user's Claude Code offers with its login: the list behind its own /model menu (`initialize`, the
// Agent SDK's supportedModels()), and the model and thinking level it uses when none is chosen (`get_settings`).
import fs from 'node:fs';
import type { ModelOption } from '../types.ts';
import { askClaude, type ClaudeAnswer, loginKey } from './claude-ask.ts';
import { CLAUDE_MODELS } from './defs.ts';
import { EFFORT_RE } from './efforts.ts';

const FRESH_MS = 3600_000;
/** After a failure the question is asked again sooner. */
const RETRY_MS = 5 * 60_000;
/** What may be passed on as `--model`. */
const ID_RE = /^[a-z][\w.:/@[\]-]{0,99}$/i;

export interface ClaudeModels {
  at: number;
  /** Never empty: without an answer, the names that always lead to the latest model of each family. */
  list: ModelOption[];
  /** The full name of the model Claude Code uses when none is chosen. */
  model?: string;
  /** Why the list is not Claude Code's own. */
  error?: string;
}

export type ClaudeModelsProber = (exe: string, env: NodeJS.ProcessEnv, cwd?: string) => Promise<{ init: ClaudeAnswer; settings: ClaudeAnswer }>;

export async function probeClaudeModels(exe: string, env: NodeJS.ProcessEnv, cwd: string, timeoutMs?: number): ReturnType<ClaudeModelsProber> {
  const [init, settings] = await askClaude(exe, env, cwd, [{ subtype: 'initialize' }, { subtype: 'get_settings' }], timeoutMs);
  return { init, settings };
}

export function parseClaudeModels(init: unknown, settings?: unknown): Pick<ClaudeModels, 'list' | 'model'> {
  const text = (v: unknown) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 100) : '');
  const applied = (settings as { applied?: { model?: unknown; effort?: unknown } } | undefined)?.applied;
  const rows = ((init as { models?: unknown } | undefined)?.models ?? []) as Record<string, unknown>[];
  const all = (Array.isArray(rows) ? rows : [])
    .filter((m) => m && typeof m === 'object' && ID_RE.test(text(m.value)))
    .map((m) => ({
      id: text(m.value),
      full: text(m.resolvedModel) || text(m.value),
      name: text(m.displayName),
      efforts: m.supportsEffort && Array.isArray(m.supportedEffortLevels) ? m.supportedEffortLevels.filter((e): e is string => typeof e === 'string' && EFFORT_RE.test(e)) : [],
    }));
  const usual = ID_RE.test(text(applied?.model)) ? text(applied!.model) : all.find((m) => m.id === 'default' && m.full !== 'default')?.full;
  const list: ModelOption[] = [];
  for (const m of all) {
    // "default" is what the menu's own "Default model" stands for.
    if (m.id === 'default' || list.some((x) => x.id === m.id)) continue;
    // A short name like "opus" moves on to the next version when there is one; a full name stays with its version.
    const o: ModelOption = { id: m.id, label: m.full === m.id ? m.name || m.id : `${m.name || m.id} (latest)` };
    if (m.efforts.length) o.efforts = m.efforts;
    if (usual && (m.full === usual || m.id === usual) && !list.some((x) => x.isDefault)) {
      o.isDefault = true;
      if (m.efforts.includes(text(applied?.effort))) o.defaultEffort = text(applied!.effort);
    }
    list.push(o);
  }
  return { list, model: usual };
}

/** One reading per login (and folder, where that is asked for), shared by the monitor and the workspace. */
export class ClaudeModelsReader {
  private readonly probe: ClaudeModelsProber;
  private readonly readings = new Map<string, ClaudeModels>();
  private readonly asking = new Map<string, Promise<ClaudeModels>>();

  constructor(probe: ClaudeModelsProber) {
    this.probe = probe;
  }

  /** `cwd`: with the settings that apply in this folder. Never throws: `error` says what went wrong. */
  read(exe: string, env: NodeJS.ProcessEnv = process.env, cwd?: string): Promise<ClaudeModels> {
    const key = JSON.stringify([exe, changedAt(exe), loginKey(env), cwd ?? '']); // an update brings new models
    const last = this.readings.get(key);
    if (last && Date.now() - last.at < (last.error ? RETRY_MS : FRESH_MS)) return Promise.resolve(last);
    let p = this.asking.get(key);
    if (!p) {
      p = this.probe(exe, env, cwd)
        .catch((e: Error) => ({ init: { error: e.message } as ClaudeAnswer, settings: {} as ClaudeAnswer }))
        .then(({ init, settings }) => {
          const got = parseClaudeModels(init.response, settings.response);
          const out: ClaudeModels = got.list.length
            ? { at: Date.now(), ...got }
            : { at: Date.now(), list: last?.list ?? CLAUDE_MODELS, model: got.model ?? last?.model, error: init.error ?? 'Claude Code listed no models' };
          this.readings.set(key, out);
          this.asking.delete(key);
          return out;
        });
      this.asking.set(key, p);
    }
    return p;
  }

  /** Another account may have signed in. */
  forget(): void {
    this.readings.clear();
  }
}

function changedAt(exe: string): number {
  try {
    return fs.statSync(exe).mtimeMs;
  } catch {
    return 0;
  }
}
