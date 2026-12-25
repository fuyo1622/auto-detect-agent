// Claude Code's plan limits, asked from the user's own Claude Code program with its own login: the `get_usage` control
// request of its stream-json input, the one Anthropic's Agent SDK sends. No message is sent, so asking uses no tokens
// and no turn (unlike `claude -p "/usage"`, which an older version could take for a prompt). Anthropic calls the
// request experimental, so an answer that looks different is reported as "could not be read", never guessed at.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { NODE_FOR_SCRIPTS } from '../config.ts';
import type { QuotaWindow } from '../types.ts';
import { type ExtraUsage, parseClaudeUsage } from './parse.ts';

/** Safe mode: none of the user's hooks, plugins or MCP servers start for this question. */
export const CLAUDE_USAGE_ARGS = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--safe-mode', '--strict-mcp-config'];

const TIMEOUT_MS = 20_000;
/** After the answer Claude Code ends by itself and tidies up after itself; it is only stopped when it doesn't. */
const EXIT_GRACE_MS = 5_000;
/** Anthropic refuses callers that ask too often, so an answer is reused for a while. */
const FRESH_MS = 4 * 60_000;

export interface ClaudeUsageAnswer {
  response?: unknown;
  error?: string;
}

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
export function probeClaudeUsage(exe: string, env: NodeJS.ProcessEnv, cwd: string, timeoutMs = TIMEOUT_MS): Promise<ClaudeUsageAnswer> {
  return new Promise((resolve) => {
    const program = path.resolve(exe); // it starts in another folder
    // A .js/.mjs program is a stand-in (tests and dry-run copies): run it with Node.
    const [file, args] = /\.m?js$/i.test(program) ? [NODE_FOR_SCRIPTS, [program, ...CLAUDE_USAGE_ARGS]] : [program, CLAUDE_USAGE_ARGS];
    const child = spawn(file, args, { cwd, env: { ...env, CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stderr = '';
    let buf = '';
    let done = false;
    const finish = (a: ClaudeUsageAnswer, wait: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.stdin.end();
      if (wait) {
        const grace = setTimeout(() => child.kill(), EXIT_GRACE_MS);
        grace.unref();
        child.on('exit', () => clearTimeout(grace));
      } else child.kill();
      resolve(a);
    };
    const timer = setTimeout(() => finish({ error: 'Claude Code did not answer in time' }, false), timeoutMs);
    child.stdin.on('error', () => {}); // reported by the exit handler
    child.on('error', (e) => finish({ error: e.message }, false));
    child.on('close', () => finish({ error: firstLine(stderr) || 'Claude Code ended without an answer' }, false));
    child.stderr.on('data', (d: Buffer) => {
      if (stderr.length < 4000) stderr += d.toString('utf8');
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d: string) => {
      buf += d;
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        let m: any;
        try {
          m = JSON.parse(line);
        } catch {
          continue;
        }
        if (m?.type !== 'control_response' || m.response?.request_id !== 'usage') continue;
        if (m.response.subtype === 'success') finish({ response: m.response.response }, true);
        else finish({ error: firstLine(String(m.response.error ?? '')) || 'Claude Code refused the question' }, true);
      }
    });
    // skip_behaviors: only the limits, without a scan of every transcript of the last week.
    child.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: 'usage', request: { subtype: 'get_usage', skip_behaviors: true } })}\n`);
  });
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
    const key = JSON.stringify([env.CLAUDE_CONFIG_DIR ?? '', !!env.ANTHROPIC_API_KEY, !!env.ANTHROPIC_AUTH_TOKEN]);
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

function firstLine(s: string): string {
  return (s.split(/\r?\n/).find((l) => l.trim()) ?? '').trim().slice(0, 200);
}
