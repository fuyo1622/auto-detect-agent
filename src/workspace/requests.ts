// Makes repeating a request safe. A client gives every change an id of its own; the same id never runs twice, and
// whoever lost the answer (a dropped connection, a sleeping phone) can ask what became of it.
import type { Repo } from './repo.ts';
import { HttpError } from '../http-util.ts';

export type RequestState =
  | { state: 'running' }
  | { state: 'done'; result: unknown; /** The result was too long to keep: reload instead. */ partial?: boolean }
  | { state: 'failed'; status: number; error: string; code?: string }
  /** The app stopped while it was running: look at the conversation to see what happened. */
  | { state: 'interrupted' }
  /** It never arrived, and it will be refused if it still does: sending it again is safe. */
  | { state: 'not_received' };

const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_KEPT = 256 * 1024;
const KEEP_MS = 3 * 24 * 3600_000;

export function requestId(v: unknown): string | undefined {
  if (v === undefined || v === '') return undefined;
  if (typeof v !== 'string' || !REQUEST_ID.test(v)) throw new HttpError(400, 'That request id is not valid.', 'bad_request_id');
  return v.toLowerCase();
}

export class RequestLog {
  private readonly repo: Repo;
  private readonly running = new Map<string, Promise<unknown>>();
  private count = 0;

  constructor(repo: Repo) {
    this.repo = repo;
    repo.interruptedRequests();
    repo.purgeRequests(Date.now() - KEEP_MS);
  }

  /** Runs `fn` once per actor and id. A repeat gets the first one's outcome. */
  async run(actor: string, id: string, op: string, fn: () => Promise<unknown>): Promise<unknown> {
    const key = `${actor}\n${id}`;
    const known = this.repo.getRequest(actor, id);
    if (known) {
      if (known.op !== op && known.state !== 'void') throw new HttpError(409, 'That request id was already used for something else.', 'request_id_reused');
      const current = this.running.get(key);
      if (current) return current;
      const s = this.state(actor, id);
      if (s.state === 'done') return s.result;
      if (s.state === 'failed') throw new HttpError(s.status, s.error, s.code);
      if (s.state === 'not_received') throw new HttpError(409, 'That request arrived too late and was not carried out.', 'expired_request');
      throw new HttpError(409, 'Agent Monitor stopped while this was running. Check the conversation before you send it again.', 'uncertain');
    }
    if (++this.count % 200 === 0) this.repo.purgeRequests(Date.now() - KEEP_MS);
    this.repo.startRequest(actor, id, op);
    const p = (async () => {
      try {
        const out = await fn();
        const json = JSON.stringify(out ?? null);
        this.repo.finishRequest(actor, id, 'done', 200, json.length <= MAX_KEPT ? json : undefined);
        return out;
      } catch (e) {
        const known = e instanceof HttpError;
        this.repo.finishRequest(actor, id, 'failed', known ? e.status : 500, JSON.stringify({ error: known ? e.message : 'Something went wrong on the PC.', code: known ? e.code : undefined }));
        throw e;
      } finally {
        this.running.delete(key);
      }
    })();
    this.running.set(key, p);
    return p;
  }

  private state(actor: string, id: string): RequestState {
    const r = this.repo.getRequest(actor, id);
    if (!r) return { state: 'not_received' };
    if (r.state === 'done') return r.result === undefined ? { state: 'done', result: { ok: true }, partial: true } : { state: 'done', result: JSON.parse(r.result) };
    if (r.state === 'failed') return { state: 'failed', status: r.httpStatus ?? 500, ...(JSON.parse(r.result ?? '{"error":"Failed."}') as { error: string; code?: string }) };
    if (r.state === 'void') return { state: 'not_received' };
    return this.running.has(`${actor}\n${id}`) ? { state: 'running' } : { state: 'interrupted' };
  }

  /** What became of a request. One that is unknown here is refused from now on, so "not received" stays true. */
  settle(actor: string, id: string): RequestState {
    if (!this.repo.getRequest(actor, id)) {
      this.repo.startRequest(actor, id, '');
      this.repo.finishRequest(actor, id, 'void');
    }
    return this.state(actor, id);
  }
}
