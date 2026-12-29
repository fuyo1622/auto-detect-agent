// A short conversation with Codex's app server (its documented JSON-RPC protocol over stdio): read the
// remote-control status it announces and the account's rate limits, then hang up.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';

export interface CodexProbe {
  /** The server answered `initialize`. */
  connected: boolean;
  /** disabled | connecting | connected | errored */
  remoteStatus?: string;
  serverName?: string;
  rateLimits?: unknown;
  error?: string;
  /** Something is there but never answered `initialize`, which is not the same as nothing running. */
  silent?: boolean;
}

const CLIENT = { name: 'agent-monitor', title: 'Agent Monitor', version: '1' };
/** The shared service answers the WebSocket handshake at once; one that hasn't by then doesn't speak it. */
const HANDSHAKE_MS = 5000;

/**
 * `args` picks the server: `['app-server', 'proxy']` talks to the shared daemon (the one remote control runs on),
 * `['app-server']` starts a private one just for this question.
 *
 * The proxy passes bytes on to the daemon's socket as they are, and that socket speaks WebSocket (seen with 0.180);
 * a private server takes one JSON message per line. A daemon that doesn't know the handshake is asked with lines.
 */
export async function probeCodex(exe: string, args: string[], timeoutMs = 20000): Promise<CodexProbe> {
  if (args.at(-1) !== 'proxy') return ask(exe, args, timeoutMs, false);
  const started = Date.now();
  const r = await ask(exe, args, timeoutMs, true);
  const left = timeoutMs - (Date.now() - started);
  return r === 'no-websocket' ? ask(exe, args, Math.max(1000, left), false) : r;
}

function ask(exe: string, args: string[], timeoutMs: number, websocket: false): Promise<CodexProbe>;
function ask(exe: string, args: string[], timeoutMs: number, websocket: true): Promise<CodexProbe | 'no-websocket'>;
function ask(exe: string, args: string[], timeoutMs: number, websocket: boolean): Promise<CodexProbe | 'no-websocket'> {
  return new Promise((resolve) => {
    const out: CodexProbe = { connected: false };
    let stderr = '';
    let done = false;
    let open = !websocket;
    const child = spawn(exe, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const end = (result: CodexProbe | 'no-websocket') => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(handshake);
      try {
        child.stdin.end();
      } catch {
        /* already closed */
      }
      child.kill();
      resolve(result);
    };
    const finish = (error?: string) => {
      if (error && !out.error) out.error = error;
      end(out);
    };
    const timer = setTimeout(() => {
      if (!out.connected) out.silent = true;
      finish(out.connected ? 'Codex did not answer in time.' : 'Codex did not start in time.');
    }, timeoutMs);
    const handshake = websocket ? setTimeout(() => !open && end('no-websocket'), Math.min(HANDSHAKE_MS, timeoutMs / 2)) : undefined;
    const write = (data: string | Buffer) => {
      try {
        child.stdin.write(data);
      } catch {
        /* reported by the exit handler */
      }
    };
    const send = (m: object) => write(websocket ? frame(1, Buffer.from(JSON.stringify(m))) : `${JSON.stringify(m)}\n`);
    const hello = () => send({ id: 1, method: 'initialize', params: { clientInfo: CLIENT } });
    const receive = (text: string) => {
      let m: any;
      try {
        m = JSON.parse(text);
      } catch {
        return;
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
    };

    child.on('error', (e) => finish(e.message));
    child.on('exit', () => finish(firstLine(stderr) || 'Codex exited.'));
    child.stdin.on('error', () => {
      /* it closed first: the exit handler says why */
    });
    child.stderr.on('data', (d: Buffer) => {
      if (stderr.length < 4000) stderr += d.toString('utf8');
    });

    let buf: Buffer = Buffer.alloc(0);
    const frames = new FrameReader(receive, (op, body) => {
      if (op === 9) write(frame(10, body)); // ping -> pong
      else if (op === 8) finish('Codex closed the connection.');
    });
    child.stdout.on('data', (d: Buffer) => {
      if (websocket && open) return frames.push(d);
      buf = Buffer.concat([buf, d]);
      if (websocket) {
        const head = buf.indexOf('\r\n\r\n');
        if (head < 0) return void (!'HTTP/'.startsWith(buf.toString('latin1', 0, 5)) && end('no-websocket'));
        if (!/^HTTP\/1\.1 101 /.test(buf.toString('latin1', 0, head))) return end('no-websocket');
        open = true;
        hello();
        return frames.push(buf.subarray(head + 4));
      }
      for (let i = buf.indexOf(10); i >= 0; i = buf.indexOf(10)) {
        receive(buf.toString('utf8', 0, i).trim());
        buf = buf.subarray(i + 1);
      }
    });

    if (!websocket) return hello();
    const key = crypto.randomBytes(16).toString('base64');
    write(['GET / HTTP/1.1', 'Host: localhost', 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Key: ${key}`, 'Sec-WebSocket-Version: 13', '', ''].join('\r\n'));
  });
}

/** One WebSocket frame from a client (RFC 6455: always masked). */
function frame(opcode: number, body: Buffer): Buffer {
  const mask = crypto.randomBytes(4);
  const size = body.length < 126 ? Buffer.from([0x80 | body.length]) : Buffer.alloc(body.length < 65536 ? 3 : 9);
  if (size.length === 3) {
    size[0] = 0x80 | 126;
    size.writeUInt16BE(body.length, 1);
  } else if (size.length === 9) {
    size[0] = 0x80 | 127;
    size.writeBigUInt64BE(BigInt(body.length), 1);
  }
  return Buffer.concat([Buffer.from([0x80 | opcode]), size, mask, body.map((b, i) => b ^ mask[i & 3])]);
}

/** Puts a server's frames together again: text messages (also in several frames) and control frames. */
class FrameReader {
  private buf: Buffer = Buffer.alloc(0);
  private parts: Buffer[] = [];
  private readonly text: (message: string) => void;
  private readonly control: (opcode: number, body: Buffer) => void;

  constructor(text: (message: string) => void, control: (opcode: number, body: Buffer) => void) {
    this.text = text;
    this.control = control;
  }

  push(data: Buffer): void {
    this.buf = Buffer.concat([this.buf, data]);
    for (;;) {
      const b = this.buf;
      if (b.length < 2) return;
      const short = b[1] & 127;
      const start = short === 126 ? 4 : short === 127 ? 10 : 2;
      if (b.length < start) return;
      const size = short === 126 ? b.readUInt16BE(2) : short === 127 ? Number(b.readBigUInt64BE(2)) : short;
      if (b.length < start + size) return;
      const body = b.subarray(start, start + size);
      this.buf = b.subarray(start + size);
      const opcode = b[0] & 15;
      if (opcode >= 8) {
        this.control(opcode, body);
        continue;
      }
      this.parts.push(body);
      if (!(b[0] & 0x80)) continue;
      const message = Buffer.concat(this.parts).toString('utf8');
      this.parts = [];
      this.text(message);
    }
  }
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
