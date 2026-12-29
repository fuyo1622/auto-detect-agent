// The connection to one other host: proves who answers before the token is sent, keeps one event stream open, and
// carries requests. Reconnects by itself with growing, randomised pauses. TLS certificates are always checked.
import crypto from 'node:crypto';
import type { Logger } from '../log.ts';
import { identityProblem } from './identity.ts';
import { HostError, protocolsOverlap, type HostIdentityInfo, type HostStatus } from './types.ts';

export interface HostTimings {
  /** One ordinary request. */
  request: number;
  /** Without any sign of life on the event stream for this long, the host counts as offline (it sends one every 15 s). */
  silence: number;
  retryMin: number;
  retryMax: number;
  /** Between looks at the host's agents and sessions. */
  poll: number;
  /** Pause after problems that only the user can solve. */
  blocked: number;
  /** An approval that is asked for on the host is pushed to the phones if it still waits after this long. */
  hold: number;
}
export const HOST_TIMINGS: HostTimings = { request: 60_000, silence: 40_000, retryMin: 1000, retryMax: 60_000, poll: 15_000, blocked: 5 * 60_000, hold: 2000 };

export interface HostReply {
  status: number;
  type: string;
  disposition?: string;
  body: Buffer;
}

const MAX_REPLY = 32 * 1024 * 1024;
const MAX_EVENT = 16 * 1024 * 1024;

/** A request that got no answer. `sent` is false when it surely never left. */
export class NoAnswerError extends Error {
  readonly sent: boolean;
  constructor(message: string, sent: boolean) {
    super(message);
    this.sent = sent;
  }
}

function reason(e: unknown): string {
  const err = e as { cause?: { code?: string; message?: string }; name?: string; message?: string };
  const code = err.cause?.code ?? '';
  if (/^(CERT_|ERR_TLS|DEPTH_ZERO|SELF_SIGNED|UNABLE_TO_(VERIFY|GET_ISSUER))/.test(code)) return `its certificate is not valid (${code})`;
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'its name was not found. Is Tailscale connected on both computers?';
  if (code === 'ECONNREFUSED') return 'nothing answers at its address';
  if (err.name === 'TimeoutError' || err.name === 'AbortError' || /TIMEOUT/.test(code)) return 'it did not answer in time';
  return code || err.cause?.message || err.message || 'unknown error';
}
const NEVER_LEFT = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT', 'EHOSTUNREACH', 'ENETUNREACH']);

export interface CallOptions {
  token?: string;
  body?: Buffer | string;
  type?: string;
  timeoutMs?: number;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

/** One request to a host's own address; never follows a redirect to somewhere else. */
export async function open(endpoint: string, method: string, target: string, o: CallOptions = {}): Promise<Response> {
  if (endpoint.startsWith('https:') && process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    throw new NoAnswerError('certificate checks are turned off on this PC (NODE_TLS_REJECT_UNAUTHORIZED). Remove that variable first', false);
  }
  const url = new URL(target, endpoint);
  // "/.." and the like would change which operation this is.
  if (url.origin !== endpoint || url.pathname !== target.split('?')[0]) throw new HostError(400, 'bad_path', 'That request is not valid.');
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      redirect: 'manual',
      signal: o.signal,
      headers: { 'X-Agent-Client': 'agent-monitor-host', ...(o.token ? { Authorization: `Bearer ${o.token}` } : {}), ...(o.body !== undefined ? { 'Content-Type': o.type ?? 'application/json' } : {}), ...o.headers },
      body: o.body as BodyInit | undefined,
    });
  } catch (e) {
    throw new NoAnswerError(reason(e), !NEVER_LEFT.has((e as { cause?: { code?: string } }).cause?.code ?? ''));
  }
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel();
    throw new HostError(502, 'bad_answer', 'The address sends visitors somewhere else, so it was not used.');
  }
  return res;
}

export async function call(endpoint: string, method: string, target: string, o: CallOptions = {}): Promise<HostReply> {
  const signal = AbortSignal.timeout(o.timeoutMs ?? HOST_TIMINGS.request);
  const res = await open(endpoint, method, target, { ...o, signal });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const c of res.body ?? []) {
      size += c.length;
      if (size > MAX_REPLY) throw new HostError(502, 'too_large', 'The answer was too large.');
      chunks.push(c);
    }
  } catch (e) {
    if (e instanceof HostError) throw e;
    throw new NoAnswerError(reason(e), true);
  }
  return { status: res.status, type: (res.headers.get('content-type') ?? '').toLowerCase(), disposition: res.headers.get('content-disposition') ?? undefined, body: Buffer.concat(chunks) };
}

export function parseReply(r: HostReply): any {
  try {
    return JSON.parse(r.body.toString('utf8'));
  } catch {
    return undefined;
  }
}

/** Asks who is at an address, and checks the proof. */
export async function askIdentity(endpoint: string, timeoutMs = 15_000): Promise<HostIdentityInfo> {
  const nonce = crypto.randomBytes(24).toString('base64url');
  let r: HostReply;
  try {
    r = await call(endpoint, 'GET', `/api/host/identity?nonce=${nonce}`, { timeoutMs });
  } catch (e) {
    if (e instanceof NoAnswerError) throw new HostError(502, 'unreachable', `The other computer could not be reached: ${e.message}.`);
    throw e;
  }
  const info = parseReply(r);
  if (r.status === 404 && info?.error) throw new HostError(409, 'incompatible', 'Agent Monitor on that computer is too old to be controlled from here. Update it to 0.7.0 or newer.');
  const problem = r.status === 200 ? identityProblem(info, nonce) : 'There is no Agent Monitor that can be controlled at that address.';
  if (problem) throw new HostError(502, 'not_a_host', problem);
  return info as HostIdentityInfo;
}

export interface LinkState {
  status: HostStatus;
  problem?: string;
  nextRetryAt?: number;
}

export interface HostLinkOptions {
  id: string;
  endpoint: string;
  publicKey: string;
  token: () => Promise<string | undefined>;
  log: Logger;
  timings: HostTimings;
  onState: (s: LinkState) => void;
  /** Proven and signed in: what it says about itself now. */
  onOnline: (identity: HostIdentityInfo, whoami: any) => void;
  /** One of the host's workspace events, in order. */
  onEvent: (e: any, bytes: number) => void;
  /** Events were missed (the host restarted, or it took too long): what is shown has to be loaded again. */
  onReset: () => void;
  /** The host's agents and sessions, now and then. */
  onOverview: (state: any) => void;
}

export class HostLink {
  state: LinkState = { status: 'connecting' };
  private readonly o: HostLinkOptions;
  private abort = new AbortController();
  private wake: (() => void) | undefined;
  private stopped = false;
  private epoch: string | undefined;
  private seq = 0;

  constructor(o: HostLinkOptions) {
    this.o = o;
  }

  start(): void {
    void this.loop();
  }

  stop(): void {
    this.stopped = true;
    this.abort.abort();
    this.wake?.();
  }

  /** Try again now, also when the last attempt ended in something only the user can solve. */
  retry(): void {
    if (this.state.status === 'online') return;
    this.wake?.();
  }

  private set(s: LinkState): void {
    this.state = s;
    if (!this.stopped) this.o.onState(s);
  }

  private async loop(): Promise<void> {
    let failures = 0;
    while (!this.stopped) {
      this.set({ ...this.state, status: failures ? this.state.status : 'connecting', nextRetryAt: undefined });
      let blocked = false;
      try {
        await this.session(() => (failures = 0));
        this.set({ status: 'offline', problem: 'the connection was closed' });
      } catch (e) {
        if (this.stopped) return;
        const code = e instanceof HostError ? e.code : '';
        const problem = (e as Error).message;
        blocked = code === 'unauthorized' || code === 'incompatible' || code === 'identity_changed';
        if (this.state.status === 'online' || !failures) this.o.log.info(`host ${this.o.endpoint}: ${blocked ? code : 'offline'} (${problem})`);
        this.set({ status: blocked ? (code as HostStatus) : 'offline', problem });
      }
      if (this.stopped) return;
      const { retryMin, retryMax, blocked: pause } = this.o.timings;
      // Full backoff with jitter, so several hosts (or several clients of one host) don't all come back at once.
      const wait = blocked ? pause : Math.min(retryMax, retryMin * 2 ** Math.min(failures, 16)) * (0.5 + Math.random() / 2);
      failures++;
      this.set({ ...this.state, nextRetryAt: Date.now() + wait });
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, wait);
        this.wake = () => {
          clearTimeout(timer);
          failures = 0;
          resolve();
        };
      });
      this.wake = undefined;
    }
  }

  /** From "who is there" to the end of the event stream. */
  private async session(connected: () => void): Promise<void> {
    const { endpoint, id, publicKey, timings } = this.o;
    const who = await askIdentity(endpoint, Math.min(15_000, timings.request));
    // Checked before the token is used: a different installation at this address never gets to see it.
    if (who.installationId !== id || who.publicKey !== publicKey) {
      throw new HostError(409, 'identity_changed', `Another Agent Monitor (“${who.name}”) answers at this address now. Nothing was sent to it. If you reinstalled that computer, remove this host and add it again.`);
    }
    if (!protocolsOverlap(who)) throw new HostError(409, 'incompatible', `Its Agent Monitor ${who.version} and this one don’t understand each other. Update the older one.`);
    const token = await this.o.token();
    if (!token) throw new HostError(401, 'unauthorized', 'The saved access to this host could not be read. Pair it again.');
    this.abort = new AbortController();
    if (this.stopped) return;
    const me = await call(endpoint, 'GET', '/api/whoami', { token, timeoutMs: Math.min(15_000, timings.request) });
    if (me.status === 401) throw new HostError(401, 'unauthorized', 'That computer no longer accepts this one. Pair it again.');
    if (me.status !== 200) throw new Error(`it answered with an error (${me.status})`);

    const { signal } = this.abort;
    let heard = Date.now();
    const watch = setInterval(() => {
      if (Date.now() - heard > timings.silence) this.abort.abort();
    }, Math.min(5000, timings.silence / 4));
    let polling = true;
    try {
      const q = this.epoch ? `?epoch=${encodeURIComponent(this.epoch)}&since=${this.seq}` : '';
      const res = await open(endpoint, 'GET', `/api/ws/events${q}`, { token, signal });
      if (res.status === 401) throw new HostError(401, 'unauthorized', 'That computer no longer accepts this one. Pair it again.');
      if (res.status !== 200 || !res.body) throw new Error(`it answered with an error (${res.status})`);
      connected();
      this.o.onOnline(who, parseReply(me));
      this.set({ status: 'online' });
      void this.poll(token, () => polling && !signal.aborted);
      const decoder = new TextDecoder();
      let buf = '';
      for await (const chunk of res.body) {
        heard = Date.now();
        buf += decoder.decode(chunk, { stream: true });
        if (buf.length > MAX_EVENT) throw new Error('it sent an event that is too large');
        for (let i; (i = buf.indexOf('\n\n')) >= 0; buf = buf.slice(i + 2)) this.event(buf.slice(0, i));
      }
    } catch (e) {
      if (e instanceof HostError || e instanceof NoAnswerError) throw e;
      throw new Error(signal.aborted ? 'it stopped answering' : reason(e));
    } finally {
      polling = false;
      clearInterval(watch);
      this.abort.abort();
    }
  }

  private event(block: string): void {
    let name = 'message';
    let data = '';
    for (const line of block.split('\n')) {
      if (line.startsWith('event: ')) name = line.slice(7).trim();
      else if (line.startsWith('data: ')) data += line.slice(6);
    }
    if (!data) return;
    let v: any;
    try {
      v = JSON.parse(data);
    } catch {
      return;
    }
    if (name === 'reset') {
      this.epoch = String(v.epoch ?? '');
      this.seq = Number(v.seq) || 0;
      this.o.onReset();
    } else if (name === 'ws' && typeof v?.seq === 'number' && typeof v.type === 'string') {
      if (v.seq <= this.seq) return; // already seen
      this.seq = v.seq;
      this.o.onEvent(v, data.length);
    }
  }

  private async poll(token: string, alive: () => boolean): Promise<void> {
    while (alive()) {
      try {
        const r = await call(this.o.endpoint, 'GET', '/api/state', { token, timeoutMs: Math.min(20_000, this.o.timings.request) });
        if (r.status === 200 && alive()) this.o.onOverview(parseReply(r));
      } catch {
        /* the event stream decides whether the host is online */
      }
      await new Promise((r) => setTimeout(r, this.o.timings.poll).unref());
    }
  }
}
