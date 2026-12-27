// Claude Code's plan limits, asked from the user's own Claude Code program with its own login: the `get_usage` control
// request of its stream-json input, the one Anthropic's Agent SDK sends. No message is sent, so asking uses no tokens
// and no turn (unlike `claude -p "/usage"`, which an older version could take for a prompt). Anthropic calls the
// request experimental, so an answer that looks different is reported as "could not be read", never guessed at.
import type { QuotaWindow } from '../types.ts';
import { askClaude, type ClaudeAnswer, loginKey } from './claude-ask.ts';
import { type ExtraUsage, parseClaudeUsage } from './parse.ts';

/** Anthropic refuses callers that ask too often, so an answer is reused for a while. */
const FRESH_MS = 4 * 60_000;

export type ClaudeUsageAnswer = ClaudeAnswer;

export type ClaudeUsageProber = (exe: string, env: NodeJS.ProcessEnv) => Promise<ClaudeUsageAnswer>;

export interface ClaudeUsage {
  at: number;
  quota: QuotaWindow[];
  /** The 5-hour or the weekly limit is used up. */
  reached: boolean;
  extraUsage: ExtraUsage;
  /** Why there are no numbers. */
  note?: string;
}

/** `cwd` should be a folder without a project of the user's: Claude Code reads settings from where it starts. */
export async function probeClaudeUsage(exe: string, env: NodeJS.ProcessEnv, cwd: string, timeoutMs?: number): Promise<ClaudeUsageAnswer> {
  // skip_behaviors: only the limits, without a scan of every transcript of the last week.
  return (await askClaude(exe, env, cwd, [{ subtype: 'get_usage', skip_behaviors: true }], timeoutMs))[0];
}

/** One reading per login, shared by the monitor and the workspace. */
export class ClaudeUsageReader {
  private readonly probe: ClaudeUsageProber;
  private readonly readings = new Map<string, ClaudeUsage>();
  private readonly asking = new Map<string, Promise<ClaudeUsage>>();

  constructor(probe: ClaudeUsageProber) {
    this.probe = probe;
  }

  /** The last reading when it is younger than `maxAgeMs`, else a new one. Never throws: `note` says what went wrong. */
  read(exe: string, env: NodeJS.ProcessEnv = process.env, maxAgeMs = FRESH_MS): Promise<ClaudeUsage> {
    const key = loginKey(env);
    const last = this.readings.get(key);
    if (last && Date.now() - last.at < maxAgeMs) return Promise.resolve(last);
    let p = this.asking.get(key);
    if (!p) {
      p = this.probe(exe, env)
        .catch((e: Error): ClaudeUsageAnswer => ({ error: e.message }))
        .then((a) => {
          const usage = toUsage(a);
          this.readings.set(key, usage);
          this.asking.delete(key);
          return usage;
        });
      this.asking.set(key, p);
    }
    return p;
  }

  /** Another account may have signed in, or the program changed. */
  forget(): void {
    this.readings.clear();
  }
}

function toUsage(a: ClaudeUsageAnswer): ClaudeUsage {
  const parsed = parseClaudeUsage(a.response);
  const usage: ClaudeUsage = { at: Date.now(), quota: parsed.quota, reached: parsed.reached, extraUsage: parsed.extraUsage };
  if (parsed.quota.length) return usage;
  if (a.error && /unknown option|unsupported|unrecognized|not supported/i.test(a.error)) usage.note = 'needs a newer Claude Code: update it.';
  else if (a.error) usage.note = `could not be read (${a.error})`;
  else usage.note = parsed.noPlan ? 'only a Claude plan has usage limits, not an API key.' : 'could not be read.';
  return usage;
}
