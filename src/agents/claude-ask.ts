// Asks the user's own Claude Code program something with the control requests of its stream-json input, the ones
// Anthropic's Agent SDK sends. No message is sent, so asking uses no tokens and no turn.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { NODE_FOR_SCRIPTS } from '../config.ts';

/** Safe mode: none of the user's hooks, plugins or MCP servers start for a question. */
export const CLAUDE_ASK_ARGS = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--safe-mode', '--strict-mcp-config'];

const TIMEOUT_MS = 20_000;
/** After the answer Claude Code ends by itself and tidies up after itself; it is only stopped when it doesn't. */
const EXIT_GRACE_MS = 5_000;

export interface ClaudeAnswer {
  response?: unknown;
  error?: string;
}

/**
 * One answer per request, in the same order. Claude Code reads settings from where it starts, so `cwd` should be a
 * folder without a project of the user's, unless that project's settings are what is asked about.
 */
export function askClaude(exe: string, env: NodeJS.ProcessEnv, cwd: string, requests: { subtype: string; [k: string]: unknown }[], timeoutMs = TIMEOUT_MS): Promise<ClaudeAnswer[]> {
  return new Promise((resolve) => {
    const program = path.resolve(exe); // it starts in another folder
    // A .js/.mjs program is a stand-in (tests and dry-run copies): run it with Node.
    const [file, args] = /\.m?js$/i.test(program) ? [NODE_FOR_SCRIPTS, [program, ...CLAUDE_ASK_ARGS]] : [program, CLAUDE_ASK_ARGS];
    const child = spawn(file, args, { cwd, env: { ...env, CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const answers = new Map<string, ClaudeAnswer>();
    let stderr = '';
    let buf = '';
    let done = false;
    /** Without `error`: every request has its answer. */
    const finish = (error?: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.stdin.end();
      if (error === undefined) {
        const grace = setTimeout(() => child.kill(), EXIT_GRACE_MS);
        grace.unref();
        child.on('exit', () => clearTimeout(grace));
      } else child.kill();
      resolve(requests.map((r) => answers.get(r.subtype) ?? { error }));
    };
    const timer = setTimeout(() => finish('Claude Code did not answer in time'), timeoutMs);
    child.stdin.on('error', () => {}); // reported by the exit handler
    child.on('error', (e) => finish(e.message));
    child.on('close', () => finish(firstLine(stderr) || 'Claude Code ended without an answer'));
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
        const id = m?.type === 'control_response' ? m.response?.request_id : undefined;
        if (!requests.some((r) => r.subtype === id)) continue;
        answers.set(id, m.response.subtype === 'success' ? { response: m.response.response } : { error: firstLine(String(m.response.error ?? '')) || 'Claude Code refused the question' });
        if (answers.size === requests.length) finish();
      }
    });
    for (const request of requests) child.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: request.subtype, request })}\n`);
  });
}

/** Which login the environment leads to: answers of one must not be shown for another. */
export const loginKey = (env: NodeJS.ProcessEnv): string => JSON.stringify([env.CLAUDE_CONFIG_DIR ?? '', !!env.ANTHROPIC_API_KEY, !!env.ANTHROPIC_AUTH_TOKEN]);

function firstLine(s: string): string {
  return (s.split(/\r?\n/).find((l) => l.trim()) ?? '').trim().slice(0, 200);
}
