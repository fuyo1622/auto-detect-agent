// Starts an ACP agent as a subprocess and gives its stdio to the SDK as a message stream. Protocol messages come from
// stdout only; stderr is kept apart, as diagnostics. Knows when the process ends, and ends it (with everything it
// started) when asked.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { ndJsonStream, type Stream } from '@agentclientprotocol/sdk';
import { killTree } from '../../launch.ts';
import { cleanLine } from './errors.ts';

export type Spawner = (file: string, args: string[], opts: { env: NodeJS.ProcessEnv; cwd: string }) => ChildProcessWithoutNullStreams;

export interface TransportOptions {
  /** What to call the agent in messages, e.g. "Antigravity". */
  name: string;
  command: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  shutdownMs: number;
  spawn?: Spawner;
}

const defaultSpawn: Spawner = (file, args, { env, cwd }) => spawn(file, args, { env, cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
const STDERR_KEEP = 8000;

export class AcpTransport {
  readonly stream: Stream;
  /** Settles with the reason once the process has ended (or could not start). */
  readonly exited: Promise<string>;
  ended: string | undefined;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly o: TransportOptions;
  private err = '';
  private closing: Promise<void> | undefined;

  constructor(o: TransportOptions) {
    this.o = o;
    const [file, ...args] = o.command;
    this.child = (o.spawn ?? defaultSpawn)(file, args, { env: o.env, cwd: o.cwd });
    const child = this.child;
    this.exited = new Promise((resolve) => {
      const done = (why: string) => {
        if (this.ended !== undefined) return;
        this.ended = why;
        resolve(why);
      };
      child.once('error', (e) => done(`${o.name} could not start: ${cleanLine(e.message)}`));
      // 'close' comes after the last output was read, so an answer sent just before the end is not lost.
      child.once('close', (code, signal) => done(this.closing ? `${o.name} was closed.` : `${o.name} stopped (${signal ? signal : `exit code ${code ?? '?'}`})${this.lastError() ? `: ${this.lastError()}` : '.'}`));
    });
    child.stderr.on('data', (d: Buffer) => {
      this.err = (this.err + d.toString('utf8')).slice(-STDERR_KEEP);
    });
    // Writing to a process that just ended is reported through `exited`, not as an uncaught error.
    child.stdin.on('error', () => {});
    child.stdout.on('error', () => {});
    this.stream = ndJsonStream(Writable.toWeb(child.stdin) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>);
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  /** Recent stderr lines without secrets, for the log and for error messages. */
  diagnostics(lines = 5): string[] {
    return this.err
      .split(/\r?\n/)
      .map((l) => cleanLine(l, 300))
      .filter(Boolean)
      .slice(-lines);
  }

  private lastError(): string {
    return this.diagnostics(1)[0] ?? '';
  }

  /** Lets the agent exit by itself (its stdin closes), then ends it and whatever it started. */
  close(force = false): Promise<void> {
    if (force && this.child.pid !== undefined && this.ended === undefined) {
      this.closing ??= Promise.resolve();
      return this.kill();
    }
    this.closing ??= (async () => {
      if (this.ended !== undefined) return;
      try {
        this.child.stdin.end();
      } catch {
        /* already gone */
      }
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<'late'>((r) => (timer = setTimeout(() => r('late'), this.o.shutdownMs)));
      const first = await Promise.race([this.exited, late]);
      clearTimeout(timer);
      if (first === 'late') await this.kill();
    })();
    return this.closing;
  }

  private async kill(): Promise<void> {
    const pid = this.child.pid;
    if (pid === undefined || this.ended !== undefined) return;
    if (process.platform === 'win32') await killTree(pid, 5000).catch(() => false);
    if (this.ended === undefined) this.child.kill('SIGKILL');
  }
}
