// A short conversation with Codex's app server (its documented JSON-RPC protocol over stdio): read the
// remote-control status it announces and the account's rate limits, then hang up.
import { spawn } from 'node:child_process';

export interface CodexProbe {
  /** The server answered `initialize`. */
  connected: boolean;
  /** disabled | connecting | connected | errored */
  remoteStatus?: string;
  serverName?: string;
  rateLimits?: unknown;
  error?: string;
}

const CLIENT = { name: 'agent-monitor', title: 'Agent Monitor', version: '1' };

/**
 * `args` picks the server: `['app-server', 'proxy']` talks to the shared daemon (the one remote control runs on),
 * `['app-server']` starts a private one just for this question.
 */
export function probeCodex(exe: string, args: string[], timeoutMs = 20000): Promise<CodexProbe> {
  return new Promise((resolve) => {
    const out: CodexProbe = { connected: false };
    let stderr = '';
    let buf = '';
    let done = false;
    const child = spawn(exe, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const finish = (error?: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (error && !out.error) out.error = error;
      try {
        child.stdin.end();
      } catch {
        /* already closed */
      }
      child.kill();
      resolve(out);
    };
    const timer = setTimeout(() => finish(out.connected ? 'Codex did not answer in time.' : 'Codex did not start in time.'), timeoutMs);
    const send = (m: object) => {
      try {
        child.stdin.write(`${JSON.stringify(m)}\n`);
      } catch {
        /* reported by the exit handler */
      }
    };
    child.on('error', (e) => finish(e.message));
    child.on('exit', () => finish(firstLine(stderr) || 'Codex exited.'));
    child.stderr.on('data', (d: Buffer) => {
      if (stderr.length < 4000) stderr += d.toString('utf8');
    });
    child.stdout.on('data', (d: Buffer) => {
      buf += d.toString('utf8');
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let m: any;
        try {
          m = JSON.parse(line);
        } catch {
          continue;
        }
        if (m.method === 'remoteControl/status/changed') {
          out.remoteStatus = m.params?.status;
          out.serverName = m.params?.serverName;
        } else if (m.id === 1) {
          if (m.error) return finish(m.error.message ?? 'initialize failed');
          out.connected = true;
          send({ method: 'initialized' });
          send({ id: 2, method: 'account/rateLimits/read' });
        } else if (m.id === 2) {
          if (m.error) out.error = m.error.message ?? 'account/rateLimits/read failed';
          else out.rateLimits = m.result;
          finish();
        }
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: CLIENT } });
  });
}

function firstLine(s: string): string {
  // Codex prints "Error: ..." then "Caused by: ..." lines.
  return s
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 1)
    .join(' ');
}
