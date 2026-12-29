// The other computers this one may work on: pairing, their connections, and passing on what a browser asks for.
// Tokens stay here (sealed on disk, in memory while used); browsers only ever talk to this host.
import crypto from 'node:crypto';
import os from 'node:os';
import { readText, type Text } from '../i18n.ts';
import type { Logger } from '../log.ts';
import type { Repo } from '../workspace/repo.ts';
import type { SecretStore } from '../workspace/secrets.ts';
import { remoteOp } from './allowlist.ts';
import { askIdentity, call, HOST_TIMINGS, HostLink, NoAnswerError, parseReply, type HostReply, type HostTimings, type LinkState } from './client.ts';
import { cleanEndpoint } from './endpoint.ts';
import { cleanName, fingerprint, type HostIdentity } from './identity.ts';
import { HOST_PROTOCOL, HostError, protocolsOverlap, type HostRow, type HostStatus } from './types.ts';

export interface HostManagerDeps {
  repo: Repo;
  secrets: SecretStore;
  identity: HostIdentity;
  log: Logger;
  version: string;
  publish: (type: string, data: Record<string, unknown>, bytes?: number) => void;
  timings?: Partial<HostTimings>;
  /** Something on another computer waits for the user, or is done. */
  notify?: (p: { kind: 'host'; title: Text; body: Text; tag: string; url: string }) => void;
}

/** What a remote host last said about its agents and sessions. Memory only: gone with the host or a restart. */
interface Overview {
  at: number;
  agents: { id: string; name: string; installed: boolean; version?: string; signedIn?: boolean; problem?: string; models: { id: string; label: string }[]; launchModels: boolean }[];
  sessions: { key: string; agent: string; title: string; folder?: string; cwd?: string; health: string; detail: string; startedAt?: number; lastActivityAt?: number }[];
}

export interface PublicHost {
  id: string;
  type: 'local' | 'remote';
  displayName: string;
  endpoint?: string;
  status: HostStatus;
  problem?: string;
  nextRetryAt?: number;
  platform?: string;
  appVersion?: string;
  protocolVersion?: number;
  lastSeenAt?: number;
  fingerprint?: string;
  capabilities: string[];
  overview?: Overview;
}

/** What this version lets a paired computer do. Shown for information; the allowlist is what decides. */
export const HOST_CAPABILITIES = ['workspace', 'events', 'approvals', 'diff', 'transfer', 'pins', 'requests', 'launch', 'transfer-files', 'add-folders'];

/** At most this many pushes per computer in ten minutes: a broken one must not use up what this PC may send. */
const PUSH_MAX = 10;
const PUSH_WINDOW = 10 * 60_000;
const CONVERSATION = /^[0-9a-f-]{36}$/;

const SAFE_TYPES = /^(application\/(json|pdf)|text\/(markdown|plain)|image\/(png|jpeg|gif|webp))\b/;

export class HostManager {
  private readonly d: HostManagerDeps;
  private readonly timings: HostTimings;
  private readonly links = new Map<string, HostLink>();
  private readonly overviews = new Map<string, Overview>();
  /** Per host: the conversations that wait for the user, and when something was pushed for it. */
  private readonly waiting = new Map<string, Set<string>>();
  private readonly pushed = new Map<string, number[]>();
  private closed = false;

  constructor(d: HostManagerDeps) {
    this.d = d;
    this.timings = { ...HOST_TIMINGS, ...d.timings };
    this.saveLocal();
    for (const h of d.repo.listHosts()) if (h.type === 'remote') this.connect(h);
  }

  /** This PC is a host like the others; its row follows its identity. */
  private saveLocal(): void {
    const { repo, identity, version } = this.d;
    for (const h of repo.listHosts()) if (h.type === 'local' && h.id !== identity.id) repo.deleteHost(h.id);
    repo.saveHost({ id: identity.id, displayName: identity.name, type: 'local', platform: `${os.platform()} ${os.release()}`, appVersion: version, protocolVersion: HOST_PROTOCOL, capabilities: HOST_CAPABILITIES, lastSeenAt: Date.now() });
  }

  close(): void {
    this.closed = true;
    for (const l of this.links.values()) l.stop();
    this.links.clear();
  }

  // ------------------------------------------------------------------ connections

  private connect(h: HostRow): void {
    this.links.get(h.id)?.stop();
    if (!h.endpoint || !h.publicKey) return;
    const link: HostLink = new HostLink({
      id: h.id,
      endpoint: h.endpoint,
      publicKey: h.publicKey,
      token: () => this.d.secrets.get(h.credentialRef),
      log: this.d.log,
      timings: this.timings,
      onState: () => {
        if (this.links.get(h.id) === link) this.changed();
      },
      onOnline: (who, me) => {
        const row = this.d.repo.getHost(h.id);
        if (!row || this.links.get(h.id) !== link) return;
        this.d.repo.saveHost({
          ...row,
          appVersion: String(who.version).slice(0, 40),
          protocolVersion: who.protocolVersion,
          platform: typeof me?.platform === 'string' ? me.platform.slice(0, 60) : row.platform,
          capabilities: Array.isArray(me?.capabilities) ? me.capabilities.filter((x: unknown) => typeof x === 'string').slice(0, 50) : [],
          lastSeenAt: Date.now(),
        });
      },
      onEvent: (event, bytes) => {
        if (this.links.get(h.id) !== link || event.type === 'remote' || String(event.type).startsWith('hosts.')) return;
        if (event.type === 'runs.updated' && Array.isArray(event.runs)) this.waiting.set(h.id, new Set(event.runs.filter((r: any) => Number(r?.waiting) > 0).map((r: any) => String(r.conversationId))));
        if (event.type === 'attention') this.attention(h.id, event);
        else this.d.publish('remote', { hostId: h.id, event }, bytes);
      },
      onReset: () => {
        if (this.links.get(h.id) === link) this.d.publish('remote.reset', { hostId: h.id });
      },
      onOverview: (state) => {
        if (this.links.get(h.id) !== link) return;
        const next = overview(state);
        const before = this.overviews.get(h.id);
        this.overviews.set(h.id, next);
        const row = this.d.repo.getHost(h.id);
        if (row) this.d.repo.saveHost({ ...row, lastSeenAt: Date.now() });
        if (JSON.stringify([before?.agents, before?.sessions]) !== JSON.stringify([next.agents, next.sessions])) this.changed();
      },
    });
    this.links.set(h.id, link);
    link.start();
  }

  /**
   * Pushes to the phones that may use this host. After a broken connection its events arrive late, so an approval is
   * only pushed if it still waits once the events after it are in.
   */
  private attention(id: string, e: { kind?: unknown; conversationId?: unknown; title?: unknown; body?: unknown }): void {
    const conv = String(e.conversationId);
    const title = readText(e.title);
    const body = readText(e.body);
    if (!CONVERSATION.test(conv) || !title || !body) return;
    const push = () => {
      const h = this.closed ? undefined : this.d.repo.getHost(id);
      if (!h || (e.kind !== 'done' && !this.waiting.get(id)?.has(conv))) return;
      const recent = (this.pushed.get(id) ?? []).filter((t) => Date.now() - t < PUSH_WINDOW);
      if (recent.length >= PUSH_MAX) return;
      this.pushed.set(id, [...recent, Date.now()]);
      this.d.notify?.({ kind: 'host', title: { list: [title, { name: h.displayName }] }, body, tag: `host:${id}:${conv}`, url: `/#h=${id}&c=${conv}` });
    };
    if (e.kind === 'done') push();
    else setTimeout(push, this.timings.hold).unref();
  }

  /** The key that proves who this PC is could not be read or made; the page then shows no pairing code. */
  keyProblem(e: Error): undefined {
    this.d.log.warn(`the key of this installation could not be read: ${e.message}`);
  }

  /** Tells the pages about the hosts as they are now. */
  changed(): void {
    if (!this.closed) this.d.publish('hosts.updated', { hosts: this.list() });
  }

  // ------------------------------------------------------------------ views

  list(): PublicHost[] {
    return this.d.repo.listHosts().map((h) => this.view(h));
  }

  /** Another computer is paired with this one. Also asked while the app closes, when the database may be gone. */
  hasPaired(): boolean {
    return !this.closed && this.d.repo.listHosts().some((h) => h.type !== 'local');
  }

  private view(h: HostRow): PublicHost {
    const base = { id: h.id, type: h.type, displayName: h.displayName, platform: h.platform, appVersion: h.appVersion, protocolVersion: h.protocolVersion, capabilities: h.capabilities };
    if (h.type === 'local') return { ...base, status: 'online' };
    const s: LinkState = this.links.get(h.id)?.state ?? { status: 'offline' };
    return {
      ...base,
      endpoint: h.endpoint,
      status: s.status,
      problem: s.problem,
      nextRetryAt: s.nextRetryAt,
      lastSeenAt: h.lastSeenAt,
      fingerprint: h.publicKey ? fingerprint(h.publicKey) : undefined,
      overview: this.overviews.get(h.id),
    };
  }

  private remote(id: string): HostRow {
    const h = this.d.repo.getHost(id);
    if (!h || h.type !== 'remote') throw new HostError(404, 'no_host', 'That host is not set up here.');
    return h;
  }

  // ------------------------------------------------------------------ adding, renaming, removing

  /** Step 1 of adding a host: who answers there? The user compares the fingerprint with the other screen. */
  async probe(input: unknown) {
    const endpoint = cleanEndpoint(input);
    const who = await askIdentity(endpoint);
    if (who.installationId === this.d.identity.id) throw new HostError(409, 'self', 'That is this computer. It is already here as the local host.');
    if (!protocolsOverlap(who)) throw new HostError(409, 'incompatible', `Its Agent Monitor ${who.version} and this one don’t understand each other. Update the older one.`);
    const known = this.d.repo.getHost(who.installationId);
    return {
      endpoint,
      hostId: who.installationId,
      name: cleanName(who.name) || 'Unnamed computer',
      version: String(who.version).slice(0, 40),
      fingerprint: fingerprint(who.publicKey),
      /** Already set up here: going on renews its access. */
      known: !!known,
      knownName: known?.displayName,
      keyChanged: !!known?.publicKey && known.publicKey !== who.publicKey,
    };
  }

  /** Step 2: trade the code shown there for a token of this computer's own, made for exactly the host that was confirmed. */
  async add(input: { endpoint: unknown; code: unknown; hostId: unknown; fingerprint: unknown; name?: unknown }): Promise<PublicHost> {
    const { repo, secrets, identity, log } = this.d;
    const endpoint = cleanEndpoint(input.endpoint);
    const code = String(input.code ?? '').replace(/\D/g, '');
    if (code.length !== 6) throw new HostError(400, 'bad_code', 'Enter the 6-digit code shown on the other computer.');
    const who = await askIdentity(endpoint);
    if (who.installationId === identity.id) throw new HostError(409, 'self', 'That is this computer. It is already here as the local host.');
    if (who.installationId !== input.hostId || fingerprint(who.publicKey) !== input.fingerprint) {
      throw new HostError(409, 'identity_changed', 'A different computer answers there now than the one you confirmed. Start again.');
    }
    if (!protocolsOverlap(who)) throw new HostError(409, 'incompatible', `Its Agent Monitor ${who.version} and this one don’t understand each other. Update the older one.`);
    const other = repo.listHosts().find((h) => h.type === 'remote' && h.endpoint === endpoint && h.id !== who.installationId);
    if (other) throw new HostError(409, 'endpoint_taken', `This address belongs to “${other.displayName}” here. Remove that host first.`);

    let reply: HostReply;
    try {
      reply = await call(endpoint, 'POST', '/api/pair', { body: JSON.stringify({ code, name: identity.name, kind: 'desktop', installationId: identity.id }), timeoutMs: 30_000 });
    } catch (e) {
      if (e instanceof NoAnswerError) throw new HostError(502, 'unreachable', `The other computer did not answer: ${e.message}. Create a new code there and try again.`);
      throw e;
    }
    const body = parseReply(reply);
    if (reply.status !== 200 || typeof body?.token !== 'string' || body.token.length < 32) {
      throw new HostError(reply.status === 403 || reply.status === 409 ? reply.status : 502, body?.code ?? 'pairing_failed', typeof body?.error === 'string' ? body.error.slice(0, 300) : 'The other computer did not accept the pairing.');
    }
    const known = repo.getHost(who.installationId);
    let ref: string;
    try {
      ref = await secrets.put(body.token);
    } catch (e) {
      // Without a safe place for the token there is no pairing: give it back.
      await call(endpoint, 'POST', '/api/device/unpair', { token: body.token, body: '{}', timeoutMs: 5000 }).catch(() => {});
      throw new HostError(500, 'secret', `The access to that computer could not be stored safely: ${(e as Error).message}`);
    }
    secrets.remove(known?.credentialRef);
    const row = repo.saveHost({
      id: who.installationId,
      displayName: cleanName(input.name) || known?.displayName || cleanName(who.name) || 'Unnamed computer',
      type: 'remote',
      endpoint,
      credentialRef: ref,
      publicKey: who.publicKey,
      appVersion: String(who.version).slice(0, 40),
      protocolVersion: who.protocolVersion,
      platform: known?.platform,
      capabilities: known?.capabilities ?? [],
      lastSeenAt: Date.now(),
    });
    log.info(`paired with the host ${row.displayName} (${endpoint})`);
    this.connect(row);
    this.changed();
    return this.view(row);
  }

  rename(id: string, name: unknown): PublicHost {
    const n = cleanName(name);
    if (!n) throw new HostError(400, 'bad_name', 'Enter a name.');
    if (id === this.d.identity.id) {
      this.d.identity.rename(n);
      this.saveLocal();
    } else this.d.repo.saveHost({ ...this.remote(id), displayName: n });
    this.changed();
    return this.view(this.d.repo.getHost(id)!);
  }

  /** Forgets a host: its access is given back if it can be reached, and everything kept about it here goes. */
  async remove(id: string): Promise<{ ok: true; revokedThere: boolean }> {
    const h = this.remote(id);
    const online = this.links.get(id)?.state.status === 'online';
    this.links.get(id)?.stop();
    this.links.delete(id);
    let revokedThere = false;
    if (online && h.endpoint) {
      const token = await this.d.secrets.get(h.credentialRef).catch(() => undefined);
      if (token) revokedThere = await call(h.endpoint, 'POST', '/api/device/unpair', { token, body: '{}', timeoutMs: 5000 }).then((r) => r.status === 200, () => false);
    }
    this.d.secrets.remove(h.credentialRef);
    this.overviews.delete(id);
    this.waiting.delete(id);
    this.pushed.delete(id);
    this.d.repo.deleteHost(id);
    this.d.log.info(`removed the host ${h.displayName}${revokedThere ? '' : ' (its access could not be given back: remove this PC there too)'}`);
    this.changed();
    return { ok: true, revokedThere };
  }

  reconnect(id: string): PublicHost {
    const h = this.remote(id);
    this.links.get(id)?.retry();
    return this.view(h);
  }

  /** A check the user asks for: address, proof of identity, versions and access, each on its own. */
  async test(id: string): Promise<{ ok: boolean; ms?: number; message: string }> {
    const h = this.remote(id);
    const t0 = Date.now();
    try {
      const who = await askIdentity(h.endpoint!);
      if (who.installationId !== h.id || who.publicKey !== h.publicKey) return { ok: false, message: 'Another Agent Monitor answers at this address now. Nothing was sent to it.' };
      if (!protocolsOverlap(who)) return { ok: false, message: `Its version (${who.version}) and this one don’t understand each other.` };
      const me = await call(h.endpoint!, 'GET', '/api/whoami', { token: await this.d.secrets.get(h.credentialRef), timeoutMs: 15_000 });
      if (me.status !== 200) return { ok: false, message: me.status === 401 ? 'It answers, but no longer accepts this computer. Pair it again.' : `It answered with an error (${me.status}).` };
      this.links.get(id)?.retry();
      return { ok: true, ms: Date.now() - t0, message: 'Reached, identity confirmed, access accepted.' };
    } catch (e) {
      return { ok: false, message: (e as Error).message };
    }
  }

  // ------------------------------------------------------------------ passing requests on

  /**
   * Passes one allowed operation to a host. A change carries its request id, so it can't run twice there; when the
   * answer gets lost, the host is asked what became of it instead of sending it again.
   */
  async forward(id: string, req: { method: string; path: string; search: string; body?: Buffer | string; type?: string; requestId?: string; actor: string; phone?: boolean }): Promise<HostReply> {
    const h = this.remote(id);
    const op = remoteOp(req.method, req.path);
    if (!op || op.link) throw new HostError(403, 'not_remote', 'That can only be done on the computer itself.');
    const status = this.links.get(id)?.state.status;
    if (status === 'unauthorized' || status === 'incompatible' || status === 'identity_changed') throw new HostError(409, `host_${status}`, `Can’t use ${h.displayName}: ${this.links.get(id)?.state.problem ?? 'not available'}`);
    if (status !== 'online') throw new HostError(503, 'host_offline', `${h.displayName} is offline. Nothing was sent.`);
    const token = await this.d.secrets.get(h.credentialRef);
    if (!token) throw new HostError(409, 'host_unauthorized', `The saved access to ${h.displayName} could not be read. Pair it again.`);
    const requestId = req.requestId ?? crypto.randomUUID();
    const headers: Record<string, string> = { 'X-Agent-Actor': encodeURIComponent(req.actor.slice(0, 60)), ...(req.phone ? { 'X-Agent-Phone': '1' } : {}), ...(op.write ? { 'X-Request-Id': requestId } : {}) };
    let r: HostReply;
    try {
      r = await call(h.endpoint!, req.method, req.path + req.search, { token, body: req.method === 'GET' ? undefined : (req.body ?? '{}'), type: req.type, headers, timeoutMs: this.timings.request });
    } catch (e) {
      if (!(e instanceof NoAnswerError)) throw e;
      if (!op.write || !e.sent) throw new HostError(502, 'host_no_answer', `${h.displayName} did not answer: ${e.message}.${op.write ? ' Nothing was sent.' : ''}`);
      r = await this.settle(h, token, requestId);
    }
    if (r.status === 401) {
      this.links.get(id)?.retry();
      throw new HostError(409, 'host_unauthorized', `${h.displayName} no longer accepts this computer. Pair it again.`);
    }
    if (!SAFE_TYPES.test(r.type)) throw new HostError(502, 'bad_answer', `${h.displayName} sent something unexpected.`);
    return r;
  }

  /** The answer to a change was lost: find out what became of it. */
  private async settle(h: HostRow, token: string, requestId: string): Promise<HostReply> {
    const json = (status: number, v: unknown): HostReply => ({ status, type: 'application/json; charset=utf-8', body: Buffer.from(JSON.stringify(v)) });
    for (const wait of [250, 1000, 3000]) {
      await new Promise((r) => setTimeout(r, wait));
      let s: any;
      try {
        const r = await call(h.endpoint!, 'POST', `/api/ws/requests/${requestId}/settle`, { token, body: '{}', timeoutMs: 5000 });
        if (r.status === 200) s = parseReply(r);
      } catch {
        continue;
      }
      if (s?.state === 'done') return json(200, s.result);
      if (s?.state === 'failed') return json(Number(s.status) || 500, { error: String(s.error), code: s.code });
      if (s?.state === 'not_received') return json(502, { error: `${h.displayName} did not get it. You can send it again.`, code: 'not_received' });
      if (s?.state === 'interrupted') return json(409, { error: `${h.displayName} restarted while this was running. Check the conversation before you send it again.`, code: 'uncertain' });
    }
    return json(504, { error: `The connection to ${h.displayName} broke, so it is not certain that this arrived. It is checked as soon as the host is back; don’t send it again before that.`, code: 'uncertain', requestId });
  }
}

function overview(s: any): Overview {
  const text = (v: unknown, n = 300) => (typeof v === 'string' ? v.slice(0, n) : undefined);
  return {
    at: Date.now(),
    agents: (Array.isArray(s?.agents) ? s.agents : []).slice(0, 20).map((a: any) => ({
      id: String(a?.id).slice(0, 40), name: String(a?.name).slice(0, 60), installed: a?.installed === true, version: text(a?.version, 40),
      signedIn: typeof a?.signedIn === 'boolean' ? a.signedIn : undefined, problem: text(a?.problem), launchModels: a?.launchModels === true,
      models: (Array.isArray(a?.models) ? a.models : []).slice(0, 100).map((m: any) => ({ id: String(m?.id).slice(0, 100), label: String(m?.label ?? m?.id).slice(0, 100) })),
    })),
    sessions: (Array.isArray(s?.sessions) ? s.sessions : []).slice(0, 200).map((x: any) => ({
      key: String(x?.key).slice(0, 200), agent: String(x?.agent).slice(0, 40), title: String(x?.title ?? '').slice(0, 200), folder: text(x?.folder), cwd: text(x?.cwd, 500),
      health: String(x?.health).slice(0, 20), detail: String(x?.detail ?? '').slice(0, 300),
      startedAt: typeof x?.startedAt === 'number' ? x.startedAt : undefined, lastActivityAt: typeof x?.lastActivityAt === 'number' ? x.lastActivityAt : undefined,
    })),
  };
}
