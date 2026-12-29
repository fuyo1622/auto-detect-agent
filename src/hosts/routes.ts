// /api/hosts: managing other hosts (this PC only) and passing requests on to them.
import { HttpError, type Ctx, type Route } from '../http-util.ts';
import { requestId } from '../workspace/requests.ts';
import type { Repo } from '../workspace/repo.ts';
import type { HostIdentity } from './identity.ts';
import type { HostManager } from './manager.ts';
import { HostError } from './types.ts';

/** The PC itself, or a phone that was given access to other hosts on it. Never another computer: no chains of hosts. */
export function mayUseHosts(c: Pick<Ctx, 'admin' | 'device'>): boolean {
  return c.admin || (!!c.device && c.device.kind !== 'desktop' && c.device.hosts === true);
}

export function hostRoutes(o: { hosts: HostManager; identity: HostIdentity; repo: Repo }): Route[] {
  const { hosts, identity, repo } = o;
  const wrap = (fn: (c: Ctx) => unknown) => async (c: Ctx) => {
    if (!mayUseHosts(c)) throw new HttpError(403, 'This device may not use the other computers of this PC. Turn it on for this device on the PC.', 'no_hosts');
    try {
      return await fn(c);
    } catch (e) {
      if (e instanceof HostError) throw new HttpError(e.status, e.message, e.code);
      throw e;
    }
  };
  const r = (method: string, pattern: RegExp, scope: Route['scope'], fn: (c: Ctx) => unknown, body?: Pick<Route, 'raw' | 'json'>): Route => ({ method, pattern, scope, handler: wrap(fn), ...body });
  const audit = (c: Ctx, action: string, target: string) => repo.audit({ actorId: c.device?.id, actorName: c.who, actorKind: c.admin ? 'pc' : 'phone', action, target, outcome: 'ok' });
  const ID = '([0-9a-f-]{36})';
  // Everything is passed on as bytes: JSON as well as pictures.
  const pass = (method: string, raw?: number) =>
    r(method, new RegExp(`^/api/hosts/${ID}(/api/.+)$`), 'any', async (c) => {
      const path = c.url.pathname.slice(`/api/hosts/${c.params[0]}`.length);
      const reply = await hosts.forward(c.params[0], {
        method,
        path,
        search: c.url.search,
        body: c.body instanceof Buffer ? c.body : undefined,
        type: String(c.req.headers['content-type'] ?? 'application/json'),
        requestId: requestId(c.req.headers['x-request-id']),
        actor: c.who,
        phone: !c.admin,
      });
      c.res.writeHead(reply.status, {
        'Content-Type': reply.type,
        'Content-Length': reply.body.length,
        'Cache-Control': 'no-store',
        ...(reply.disposition && /^(inline|attachment; filename="[\w .-]{1,80}")$/.test(reply.disposition) ? { 'Content-Disposition': reply.disposition } : {}),
      });
      c.res.end(reply.body);
      return undefined;
    }, raw ? { raw } : undefined);

  return [
    r('GET', /^\/api\/hosts$/, 'any', async (c) => ({ hosts: hosts.list(), localId: identity.id, fingerprint: c.admin ? await identity.fingerprint().catch((e: Error) => hosts.keyProblem(e)) : undefined })),
    r('POST', /^\/api\/hosts\/probe$/, 'admin', (c) => hosts.probe(c.body?.endpoint)),
    r('POST', /^\/api\/hosts$/, 'admin', async (c) => {
      const h = await hosts.add(c.body ?? {});
      audit(c, 'host.add', h.displayName);
      return h;
    }),
    r('PATCH', new RegExp(`^/api/hosts/${ID}$`), 'admin', (c) => hosts.rename(c.params[0], c.body?.displayName)),
    r('DELETE', new RegExp(`^/api/hosts/${ID}$`), 'admin', async (c) => {
      const out = await hosts.remove(c.params[0]);
      audit(c, 'host.remove', c.params[0]);
      return out;
    }),
    r('POST', new RegExp(`^/api/hosts/${ID}/reconnect$`), 'any', (c) => hosts.reconnect(c.params[0])),
    r('POST', new RegExp(`^/api/hosts/${ID}/test$`), 'admin', (c) => hosts.test(c.params[0])),
    pass('GET'),
    pass('POST', 12 * 1024 * 1024),
    pass('PATCH', 256 * 1024),
    pass('DELETE'),
  ];
}
