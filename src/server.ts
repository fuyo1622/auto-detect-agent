import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import QRCode from 'qrcode';
import type { PushSubscription } from 'web-push';
import type { Actions, ActionResult } from './actions.ts';
import type { Agents } from './agents/registry.ts';
import type { KeepAwake } from './awake.ts';
import type { Config } from './config.ts';
import type { Logger } from './log.ts';
import { isLang, speak, systemLang } from './i18n.ts';
import type { Monitor } from './monitor.ts';
import type { Notifier } from './notify.ts';
import { PAGE_HEADER, type Pages } from './pages.ts';
import type { DevServers } from './dev-servers.ts';
import type { FileView } from './file-view.ts';
import type { Pairing } from './pairing.ts';
import type { Device, Store } from './store.ts';
import { isLocalPort, type Tailscale } from './tailscale.ts';
import type { SelfUpdater } from './update.ts';
import type { Workspace } from './workspace/service.ts';
import { remoteOp } from './hosts/allowlist.ts';
import { cleanName } from './hosts/identity.ts';
import { HOST_CAPABILITIES } from './hosts/manager.ts';
import { HttpError, may, need, readJson, readRaw, readToFile, type Ctx, type Handler, type Route } from './http-util.ts';
import { checkPlace, folderName, makeFolder, placeFor } from './new-folders.ts';
import {
  AGENT_IDS,
  PROBLEM_HEALTHS,
  type AgentAction,
  type AgentId,
  type AppAction,
  type AppId,
  type KeepAwake as KeepAwakeMode,
  type PublicState,
  type SessionAction,
} from './types.ts';
import { FolderError } from './workspace/folders.ts';

export interface ServerDeps {
  cfg: Config;
  log: Logger;
  store: Store;
  monitor: Monitor;
  actions: Actions;
  agents: Agents;
  notifier: Notifier;
  pairing: Pairing;
  tailscale: Tailscale;
  awake: KeepAwake;
  version: string;
  startedAt: number;
  helperMode: () => 'ok' | 'fallback' | 'down';
  shutdown: () => void;
  /** Checks, or turns on or off, starting at sign-in. Missing when this is not the installed copy. */
  startAtSignIn?: (on?: boolean) => Promise<boolean>;
  /** Agent Monitor's own updates. */
  updater?: SelfUpdater;
  /** Looking at files and web pages of this PC. */
  look?: { files: FileView; servers: DevServers; pages: Pages };
  /** The AI workspace's routes (chat, agents, profiles); missing when it could not start. */
  workspace?: Pick<Workspace, 'routes' | 'close' | 'once' | 'dropDevice' | 'identity' | 'hosts' | 'note' | 'engine' | 'claudeApp'>;
}

const SESSION_ACTIONS = new Set<SessionAction>(['reconnect', 'resume', 'restart-app', 'start-app', 'dismiss']);
const APP_IDS = new Set<AppId>(['claude-desktop']);
const APP_ACTIONS = new Set<AppAction>(['restart', 'start']);
const AGENT_ACTIONS = new Set<AgentAction>(['remote-on', 'remote-off', 'phone-link', 'refresh', 'update']);
const KEEP_AWAKE = new Set<KeepAwakeMode>(['off', 'while-working', 'always']);

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.apk': 'application/vnd.android.package-archive',
};

const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; " +
  "manifest-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

export class Servers {
  private readonly d: ServerDeps;
  private readonly phone: http.Server;
  private readonly admin: http.Server;
  /** Open event streams, and the paired device each belongs to. */
  private readonly clients = new Map<http.ServerResponse, string | undefined>();
  private readonly heartbeat: NodeJS.Timeout;
  private broadcastTimer: NodeJS.Timeout | undefined;
  private lastBroadcast = 0;
  private readonly routes: Route[];

  constructor(d: ServerDeps) {
    this.d = d;
    this.routes = this.buildRoutes();
    this.phone = http.createServer((req, res) => void this.handle(req, res, false));
    this.admin = http.createServer((req, res) => void this.handle(req, res, true));
    this.heartbeat = setInterval(() => {
      for (const res of this.clients.keys()) res.write(`: ping ${Date.now()}\n\n`);
    }, 15000);
  }

  async listen(): Promise<void> {
    const { cfg } = this.d;
    await listenOn(this.admin, cfg.adminPort, '127.0.0.1');
    await listenOn(this.phone, cfg.phonePort, cfg.listenHost);
  }

  /** Stops listening at once; the promise settles once the workspace has saved what was running. */
  close(): Promise<void> {
    clearInterval(this.heartbeat);
    for (const res of this.clients.keys()) res.end();
    const ws = this.d.workspace?.close();
    this.d.look?.pages.close();
    this.phone.close();
    this.admin.close();
    return Promise.resolve(ws);
  }

  /** Push the latest state to every open event stream (at most a few times per second). */
  broadcast(): void {
    if (this.broadcastTimer) return;
    const wait = Math.max(0, 300 - (Date.now() - this.lastBroadcast));
    this.broadcastTimer = setTimeout(() => {
      this.broadcastTimer = undefined;
      this.lastBroadcast = Date.now();
      if (!this.clients.size) return;
      const data = `event: state\ndata: ${JSON.stringify(this.state())}\n\n`;
      for (const res of this.clients.keys()) res.write(data);
    }, wait);
  }

  state(): PublicState {
    const { monitor, store, tailscale, awake, version, startedAt, actions, cfg, workspace } = this.d;
    return {
      agent: {
        version,
        host: os.hostname(),
        startedAt,
        now: Date.now(),
        publicUrl: cfg.publicUrl || tailscale.status.url,
        awake: awake.active,
        lastWakeAt: monitor.lastWakeAt,
        helper: this.d.helperMode(),
        settings: store.data.settings,
      },
      apps: monitor.apps,
      agents: this.d.agents.withSessions(monitor.sessions),
      sessions: monitor.sessions.map((s) => {
        const conversationId = s.agent === 'claude' && s.sessionId ? workspace?.claudeApp.conversationOf(s.sessionId) : undefined;
        return conversationId ? { ...s, conversationId } : s;
      }),
      activity: actions.history.slice(0, 15),
    };
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse, admin: boolean): Promise<void> {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', CSP);
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      // A web page that is shown to a phone reaches the programs of this PC through here, but never Agent Monitor.
      if (req.headers[PAGE_HEADER]) throw new HttpError(403, 'Not for pages shown from the PC');
      if (admin) this.checkAdminRequest(req);
      if (url.pathname.startsWith('/api/')) {
        await this.api(req, res, url, admin);
      } else if (req.method === 'GET' || req.method === 'HEAD') {
        this.serveStatic(res, url.pathname);
      } else {
        throw new HttpError(405, 'Method not allowed');
      }
    } catch (err) {
      const e = err instanceof FolderError ? new HttpError(400, err.message, 'bad_folder') : err;
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) this.d.log.error('request failed:', req.method, req.url, e);
      if (!res.headersSent) sendJson(res, status, { error: status === 500 ? 'Something went wrong on the PC.' : (e as Error).message, code: e instanceof HttpError ? e.code : undefined });
      else res.end();
    }
  }

  /** The PC-only port: block other websites and DNS rebinding. */
  private checkAdminRequest(req: http.IncomingMessage): void {
    const port = this.d.cfg.adminPort;
    const host = String(req.headers.host ?? '').toLowerCase();
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) throw new HttpError(403, 'Wrong host');
    const origin = req.headers.origin;
    if (origin && origin !== `http://127.0.0.1:${port}` && origin !== `http://localhost:${port}`) throw new HttpError(403, 'Cross-site request');
    if (req.method !== 'GET' && req.method !== 'HEAD' && !req.headers['x-agent-client']) throw new HttpError(403, 'Missing client header');
  }

  private async api(req: http.IncomingMessage, res: http.ServerResponse, url: URL, admin: boolean): Promise<void> {
    const method = req.method ?? 'GET';
    let route: Route | undefined;
    let params: string[] = [];
    for (const r of this.routes) {
      if (r.method !== method) continue;
      const m = r.pattern.exec(url.pathname);
      if (m) {
        route = r;
        params = m.slice(1).map(decodePart);
        break;
      }
    }
    if (!route) throw new HttpError(404, 'Not found');

    let device: Device | undefined;
    if (!admin && route.scope !== 'public') {
      const auth = String(req.headers.authorization ?? '');
      device = this.d.pairing.authenticate(auth.startsWith('Bearer ') ? auth.slice(7).trim() : undefined);
      if (!device) throw new HttpError(401, 'This phone is not paired. Pair it again from the PC.');
      // Another computer gets the operations in the allowlist and nothing else, whatever a route's own scope says.
      if (device.kind === 'desktop' && !remoteOp(method, url.pathname)) throw new HttpError(403, 'That can only be done on the computer itself.', 'not_remote');
    }
    if (route.scope === 'admin' && !admin) throw new HttpError(404, 'Not found');
    if (route.scope === 'device' && !device) throw new HttpError(400, 'Only a paired phone can do this.');

    const body = method === 'GET' || method === 'HEAD' ? undefined : route.file ? await readToFile(req, route.file.limit, route.file.dir()) : route.raw ? await readRaw(req, route.raw) : await readJson(req, route.json);
    const ctx: Ctx = { req, res, url, admin, device, params, body, who: whoIs(req, device) };
    const handle = async () => route.handler(ctx);
    const out = this.d.workspace && route.scope !== 'public' ? await this.d.workspace.once(ctx, handle) : await handle();
    if (out !== undefined && !res.headersSent) sendJson(res, 200, out);
  }

  private buildRoutes(): Route[] {
    const d = this.d;
    const r = (method: string, pattern: RegExp, scope: Route['scope'], handler: Handler): Route => ({ method, pattern, scope, handler });
    return [
      r('POST', /^\/api\/pair$/, 'public', (c) => {
        if (c.admin) throw new HttpError(400, 'Pair from the phone.');
        let desktop: { installationId: string } | undefined;
        if (c.body?.kind === 'desktop') {
          const id = String(c.body.installationId ?? '');
          if (!/^[0-9a-f-]{36}$/.test(id)) throw new HttpError(400, 'That computer did not say who it is.');
          if (!d.workspace) throw new HttpError(503, 'The workspace is not running on this computer.');
          // Checked before the code is used up.
          if (id === d.workspace.identity.id) throw new HttpError(409, 'A computer can’t be paired with itself.', 'self');
          desktop = { installationId: id };
        }
        const result = d.pairing.redeem(String(c.body?.code ?? ''), desktop ? cleanName(c.body?.name) : String(c.body?.name ?? ''), c.req.headers['user-agent'], desktop);
        const kind = desktop ? 'desktop' : 'phone';
        if ('error' in result) {
          if (!result.locked) d.workspace?.note({ name: cleanName(c.body?.name) || 'Unknown device', kind }, 'device.pair', 'refused (wrong or old code)');
          throw new HttpError(403, result.error, 'bad_code');
        }
        d.workspace?.note({ id: result.device.id, name: result.device.name, kind }, 'device.pair', 'ok');
        // Pairing the same computer again replaces its earlier access.
        if (desktop) for (const old of d.store.data.devices.filter((x) => x.installationId === desktop.installationId && x.id !== result.device.id)) this.revoke(old.id);
        d.log.info('paired a new device:', result.device.name);
        return { token: result.token, device: publicDevice(result.device) };
      }),
      r('GET', /^\/api\/whoami$/, 'any', (c) => ({
        admin: c.admin,
        device: c.device ? publicDevice(c.device) : undefined,
        language: c.device ? (c.device.lang ?? 'en') : (d.store.data.settings.language ?? systemLang()),
        host: os.hostname(),
        version: d.version,
        platform: `${os.platform()} ${os.release()}`,
        capabilities: d.workspace ? HOST_CAPABILITIES : [],
      })),
      // Who is this? Asked by another computer before pairing and before every connection. Says nothing about accounts.
      r('GET', /^\/api\/host\/identity$/, 'public', (c) => {
        const nonce = c.url.searchParams.get('nonce') ?? '';
        if (!/^[\w-]{16,64}$/.test(nonce)) throw new HttpError(400, 'Bad nonce');
        if (!d.workspace) throw new HttpError(503, 'The workspace is not running on this computer.');
        return d.workspace.identity.answer(nonce);
      }),
      r('GET', /^\/api\/state$/, 'any', () => this.state()),
      r('GET', /^\/api\/events$/, 'any', (c) => this.openStream(c)),
      r('POST', /^\/api\/sessions\/([^/]+)\/([a-z-]+)$/, 'any', async (c) => {
        const [key, action] = c.params;
        if (!SESSION_ACTIONS.has(action as SessionAction)) throw new HttpError(400, 'Unknown action');
        const result: ActionResult = await d.actions.session(key, action as SessionAction, {
          force: !!c.body?.force,
          dryRun: !!c.body?.dryRun,
          by: c.who,
        });
        this.broadcast();
        return result;
      }),
      r('POST', /^\/api\/apps\/([a-z-]+)\/([a-z]+)$/, 'any', async (c) => {
        const [id, action] = c.params;
        if (!APP_IDS.has(id as AppId) || !APP_ACTIONS.has(action as AppAction)) throw new HttpError(400, 'Unknown app or action');
        const result = await d.actions.app(id as AppId, action as AppAction, { force: !!c.body?.force, dryRun: !!c.body?.dryRun, by: c.who });
        this.broadcast();
        return result;
      }),
      r('GET', /^\/api\/folders$/, 'any', () => d.agents.folders()),
      // A new folder, by name, in the place the PC chose for them.
      r('GET', /^\/api\/new-folder$/, 'any', (c) => (may(c, 'folders') ? { allowed: true, place: this.newFolderPlace() } : { allowed: false })),
      r('POST', /^\/api\/new-folder$/, 'any', (c) => {
        need(c, 'folders');
        const place = this.newFolderPlace();
        if (!place) throw new HttpError(409, 'Choose where new folders go on the PC first: Monitor → Phone setup → Paired devices.', 'no_place');
        const name = String(c.body?.name ?? '');
        if (d.cfg.dryRun) return { ok: true, message: 'Dry run, nothing was changed.', path: path.join(place, folderName(name)), name: folderName(name) };
        const dir = makeFolder(place, name, d.cfg.paths.data);
        d.agents.rememberFolder(dir);
        d.log.info(`[${c.who}] new folder: ${dir}`);
        this.audit(c, 'folder.new', 'ok');
        return { ok: true, path: dir, name: path.basename(dir) };
      }),
      // Files of the known folders, read-only, and web pages of this PC.
      r('GET', /^\/api\/files\/folders$/, 'any', (c) => this.look(c).files.folders()),
      r('GET', /^\/api\/files\/list$/, 'any', (c) => this.look(c).files.list(c.url.searchParams.get('path'))),
      r('GET', /^\/api\/files\/read$/, 'any', (c) => this.look(c).files.read(c.url.searchParams.get('path'))),
      r('GET', /^\/api\/files\/raw$/, 'any', (c) => {
        const { data, type, name } = this.look(c).files.raw(c.url.searchParams.get('path'));
        // Never shown as a page of its own: this address is Agent Monitor's.
        c.res.writeHead(200, { 'Content-Type': type, 'Content-Length': data.length, 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`, 'Cache-Control': 'no-store' });
        c.res.end(data);
        return undefined;
      }),
      r('GET', /^\/api\/pages$/, 'any', (c) => this.look(c).servers.pages()),
      r('POST', /^\/api\/pages\/open$/, 'any', async (c) => {
        const out = await this.look(c).pages.open({ file: c.body?.path, port: c.body?.port }, c.device?.id);
        this.audit(c, 'page.open', 'ok');
        return out;
      }),
      r('POST', /^\/api\/launch$/, 'any', async (c) => {
        const b = c.body ?? {};
        if (!AGENT_IDS.includes(b.agent)) throw new HttpError(400, 'Unknown agent');
        if (typeof b.cwd !== 'string' || b.cwd.length > 400) throw new HttpError(400, 'Choose a folder');
        if (b.model !== undefined && b.model !== null && typeof b.model !== 'string') throw new HttpError(400, 'Bad model');
        if (b.effort !== undefined && b.effort !== null && typeof b.effort !== 'string') throw new HttpError(400, 'Bad thinking level');
        const result = await d.actions.start(
          { agent: b.agent as AgentId, cwd: b.cwd, model: b.model ?? undefined, effort: b.effort ?? undefined, remote: b.remote !== false },
          { by: c.who, admin: c.admin, dryRun: !!b.dryRun },
        );
        this.broadcast();
        return result;
      }),
      r('POST', /^\/api\/agents\/refresh$/, 'any', async () => {
        await d.agents.refresh(true);
        this.broadcast();
        return { ok: true };
      }),
      r('POST', /^\/api\/agents\/([a-z]+)\/([a-z-]+)$/, 'any', async (c) => {
        const [id, action] = c.params;
        if (!AGENT_IDS.includes(id as AgentId) || !AGENT_ACTIONS.has(action as AgentAction)) throw new HttpError(400, 'Unknown agent or action');
        const folder = c.body?.cwd;
        if (folder !== undefined && (typeof folder !== 'string' || folder.length > 400)) throw new HttpError(400, 'Choose a folder');
        const result = await d.actions.agent(id as AgentId, action as AgentAction, { force: !!c.body?.force, dryRun: !!c.body?.dryRun, by: c.who, admin: c.admin, updates: may(c, 'updates'), folder });
        if (action === 'update' && result.ok) this.audit(c, 'agent.update', 'ok');
        this.broadcast();
        return result;
      }),
      r('PATCH', /^\/api\/settings$/, 'any', async (c) => {
        const s = d.store.data.settings;
        const b = c.body ?? {};
        if ((b.startTailscale !== undefined || b.newFoldersIn !== undefined) && !c.admin) throw new HttpError(403, 'This can only be changed on the PC.');
        if (b.keepAwake !== undefined) {
          if (!KEEP_AWAKE.has(b.keepAwake)) throw new HttpError(400, 'keepAwake must be off, while-working or always');
          s.keepAwake = b.keepAwake;
        }
        if (b.autoReconnect !== undefined) s.autoReconnect = !!b.autoReconnect;
        if (b.startTailscale !== undefined) s.startTailscale = !!b.startTailscale;
        if (b.newFoldersIn !== undefined) s.newFoldersIn = b.newFoldersIn ? checkPlace(b.newFoldersIn, d.cfg.paths.data) : undefined;
        d.store.saveNow();
        d.log.info(`[${c.who}] settings:`, s);
        await d.awake.update(d.monitor.sessions);
        d.monitor.refreshSoon(0);
        return s;
      }),
      // The language of the page that asks: push messages to that phone, and on the PC the tray icon, use the same.
      r('POST', /^\/api\/language$/, 'any', (c) => {
        const lang = c.body?.language;
        if (!isLang(lang)) throw new HttpError(400, 'That language is not available.');
        if (c.device) c.device.lang = lang;
        else d.store.data.settings.language = lang;
        d.store.saveNow();
        return { language: lang };
      }),
      r('GET', /^\/api\/push\/key$/, 'any', () => ({ publicKey: d.notifier.publicKey })),
      r('POST', /^\/api\/push\/subscribe$/, 'device', (c) => {
        if (c.body?.app === true) {
          d.notifier.subscribe(c.device!, undefined, pickPrefs(c.body?.prefs));
          return publicDevice(c.device!);
        }
        const sub = c.body?.subscription as PushSubscription | undefined;
        if (!sub?.endpoint || !sub.keys?.p256dh || !sub.keys?.auth) throw new HttpError(400, 'Bad subscription');
        if (!/^https:\/\//.test(sub.endpoint)) throw new HttpError(400, 'Bad push endpoint');
        d.notifier.subscribe(c.device!, sub, c.body?.prefs);
        return publicDevice(c.device!);
      }),
      // The Android app has no push service of its own: it stays connected here instead (see android/).
      r('GET', /^\/api\/push\/stream$/, 'device', (c) => {
        if (!c.device!.push || c.device!.push.subscription) throw new HttpError(409, 'Notifications are not turned on for this app.');
        d.notifier.listen(c.device!, c.res, Number(c.req.headers['last-event-id']) || 0);
        return undefined;
      }),
      r('POST', /^\/api\/push\/unsubscribe$/, 'device', (c) => {
        d.notifier.unsubscribe(c.device!);
        return publicDevice(c.device!);
      }),
      r('PATCH', /^\/api\/push\/prefs$/, 'device', (c) => {
        d.notifier.setPrefs(c.device!, pickPrefs(c.body?.prefs));
        return publicDevice(c.device!);
      }),
      r('POST', /^\/api\/push\/test$/, 'any', async (c) => {
        // Point the test at a real session, so tapping it also checks that alerts open the right session.
        const s = d.monitor.sessions[0];
        const payload = s
          ? { title: { name: 'Agent Monitor' }, body: `Test notification from ${os.hostname()}. Tap it to open “${s.title}”.`, tag: 'test', url: `/#s=${encodeURIComponent(s.key)}` }
          : { title: { name: 'Agent Monitor' }, body: `Test notification from ${os.hostname()}.`, tag: 'test', url: '/' };
        const result = c.device ? await d.notifier.send('system', payload, c.device) : await d.notifier.send('system', payload);
        if (!result.sent && !result.failed) throw new HttpError(400, c.device ? 'Notifications are not turned on for this phone.' : 'No phone has notifications turned on.');
        return result;
      }),
      r('POST', /^\/api\/device\/unpair$/, 'device', (c) => {
        this.revoke(c.device!.id);
        return { ok: true };
      }),
      r('GET', /^\/api\/summary$/, 'admin', () => this.summary()),
      r('GET', /^\/api\/admin\/pairing$/, 'admin', () => this.pairingInfo(false)),
      r('POST', /^\/api\/admin\/pairing$/, 'admin', () => this.pairingInfo(true)),
      r('GET', /^\/api\/admin\/devices$/, 'admin', () => d.store.data.devices.map(publicDevice)),
      r('DELETE', /^\/api\/admin\/devices\/([^/]+)$/, 'admin', (c) => {
        if (!this.revoke(c.params[0])) throw new HttpError(404, 'No such device');
        return { ok: true };
      }),
      r('PATCH', /^\/api\/admin\/devices\/([^/]+)$/, 'admin', (c) => {
        const dev = d.store.data.devices.find((x) => x.id === c.params[0]);
        if (!dev) throw new HttpError(404, 'No such device');
        if (typeof c.body?.hosts === 'boolean') {
          if (dev.kind === 'desktop') throw new HttpError(400, 'Another computer can’t use this PC to reach further computers.');
          dev.hosts = c.body.hosts || undefined;
        }
        if (typeof c.body?.folders === 'boolean') {
          dev.folders = c.body.folders || undefined;
        }
        for (const right of ['updates', 'files'] as const) {
          if (typeof c.body?.[right] !== 'boolean') continue;
          if (dev.kind === 'desktop') throw new HttpError(400, 'Only a phone can be allowed that.');
          dev[right] = c.body[right] || undefined;
        }
        if (c.body?.files === false) this.closePages(dev.id);
        for (const right of ['folders', 'updates', 'files'] as const) if (typeof c.body?.[right] === 'boolean') d.log.info(`${dev.name}: ${right} ${dev[right] ? 'on' : 'off'}`);
        d.store.saveNow();
        if (typeof c.body?.hosts === 'boolean') this.d.workspace?.hosts.changed(); // among the events it gets when its stream starts again, now with the new rights
        // A phone asks again what it may do when it comes back. A computer learns it with its next request: its work goes on.
        if (dev.kind !== 'desktop') {
          this.d.workspace?.dropDevice(dev.id);
          for (const [res, device] of this.clients) if (device === dev.id) res.end();
        }
        return publicDevice(dev);
      }),
      r('GET', /^\/api\/admin\/start-at-sign-in$/, 'admin', async () => ({
        available: !!d.startAtSignIn,
        on: d.startAtSignIn ? await d.startAtSignIn() : false,
      })),
      r('POST', /^\/api\/admin\/start-at-sign-in$/, 'admin', async (c) => {
        if (!d.startAtSignIn) throw new HttpError(400, 'Only the installed Agent Monitor can start when you sign in.');
        const on = await d.startAtSignIn(!!c.body?.on);
        d.log.info(`[${c.who}] start at sign-in:`, on ? 'on' : 'off');
        return { available: true, on };
      }),
      // Asked again and again by the open page on this PC. While Tailscale is off, someone may be starting it right now.
      r('GET', /^\/api\/admin\/tailscale$/, 'admin', async () => {
        const s = await d.tailscale.refresh(!d.tailscale.status.running && Date.now() - d.tailscale.status.checkedAt > 5000);
        return {
          installed: s.installed,
          running: s.running,
          needs: s.needs,
          url: s.url,
          starting: d.tailscale.starting,
          /** Something here is reached through it: a paired phone or computer. */
          used: d.store.data.devices.length > 0 || !!d.workspace?.hosts.hasPaired(),
        };
      }),
      r('POST', /^\/api\/admin\/tailscale\/start$/, 'admin', async (c) => {
        if (d.cfg.dryRun) return { ok: true, message: 'Dry run, nothing was changed.' };
        d.log.info(`[${c.who}] start Tailscale`);
        const result = await d.tailscale.start();
        this.broadcast();
        return result;
      }),
      r('POST', /^\/api\/admin\/tailscale\/serve$/, 'admin', async () => {
        const result = await d.tailscale.enableServe();
        this.broadcast();
        return result;
      }),
      // Agent Monitor's own updates: at this PC, or from a phone that may. Never without being asked to.
      ...(['admin', 'any'] as const).flatMap((scope) => {
        const at = scope === 'admin' ? 'admin\\/' : '';
        return [
          r('GET', new RegExp(`^\\/api\\/${at}update$`), scope, (c) => {
            need(c, 'updates');
            return d.updater?.get() ?? { supported: false, version: d.version, state: 'idle' };
          }),
          r('POST', new RegExp(`^\\/api\\/${at}update\\/check$`), scope, async (c) => {
            need(c, 'updates');
            try {
              return await d.updater?.check();
            } catch (e) {
              throw new HttpError(502, (e as Error).message);
            }
          }),
          r('POST', new RegExp(`^\\/api\\/${at}update\\/install$`), scope, (c) => {
            need(c, 'updates');
            const u = d.updater?.get();
            if (!u?.supported || !u.latest) throw new HttpError(409, 'There is no newer version to install.');
            const running = d.workspace?.engine.activeRuns().length ?? 0;
            if (running && c.body?.stopRuns !== true) throw new HttpError(409, 'Replies are running in the workspace. Installing the update stops them.', 'busy');
            d.log.info(`[${c.who}] update to ${u.latest}`);
            this.audit(c, 'app.update', 'ok');
            d.updater!.install().catch((e) => d.log.warn('update:', (e as Error).message)); // the page follows it with GET
            return d.updater!.get();
          }),
        ];
      }),
      r('POST', /^\/api\/admin\/shutdown$/, 'admin', () => {
        setTimeout(() => d.shutdown(), 200);
        return { ok: true };
      }),
      ...(d.workspace?.routes() ?? []),
    ];
  }

  private openStream(c: Ctx): undefined {
    const { res, req } = c;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(`retry: 3000\n\nevent: state\ndata: ${JSON.stringify(this.state())}\n\n`);
    this.clients.set(res, c.device?.id);
    req.on('close', () => this.clients.delete(res));
    return undefined;
  }

  /** Takes a device's access away at once: its token, and the event streams it has open. */
  private revoke(id: string): boolean {
    const gone = this.d.store.data.devices.find((x) => x.id === id);
    const ok = this.d.pairing.revoke(id);
    if (gone?.files) this.closePages(id);
    if (gone && ok) this.d.workspace?.note({ id, name: gone.name, kind: gone.kind ?? 'phone' }, 'device.remove', 'ok');
    for (const [res, device] of this.clients) if (device === id) res.end();
    this.d.workspace?.dropDevice(id);
    this.d.notifier.drop(id);
    return ok;
  }

  private look(c: Ctx): NonNullable<ServerDeps['look']> {
    need(c, 'files');
    if (!this.d.look) throw new HttpError(503, 'The workspace is not running on this computer.');
    return this.d.look;
  }

  /** A phone may no longer see pages. Without any phone that may, their address goes too. */
  private closePages(deviceId: string): void {
    const { look, store, tailscale, cfg, log } = this.d;
    look?.pages.drop(deviceId);
    const port = String(cfg.pagesPhonePort);
    if (store.data.devices.some((x) => x.files) || cfg.dryRun || !isLocalPort(tailscale.status.proxies?.[port] ?? '', cfg.pagesPort)) return;
    tailscale.serveOther(cfg.pagesPhonePort, undefined).catch((e) => log.warn('pages:', (e as Error).message));
  }

  /** Among the things other devices did here, unless it was the PC itself. */
  private audit(c: Ctx, action: string, outcome: string): void {
    if (c.device) this.d.workspace?.note({ id: c.device.id, name: c.device.name, kind: c.device.kind ?? 'phone' }, action, outcome);
  }

  private newFolderPlace(): string | undefined {
    return placeFor(this.d.store.data.settings.newFoldersIn, this.d.agents.folders(), this.d.cfg.paths.data);
  }

  /** For the tray icon, with its texts in the language of this PC. */
  private summary() {
    const sessions = this.d.monitor.sessions;
    const problems = sessions.filter((s) => PROBLEM_HEALTHS.has(s.health));
    const severe = problems.some((s) => s.health === 'dead' || s.health === 'rc-lost');
    const { fromPC } = speak(this.d.store.data.settings.language ?? systemLang());
    const live = sessions.filter((s) => s.alive).length;
    const tip = `Agent Monitor: ${live} running${problems.length ? `, ${problems.length} need attention` : ''}`;
    return {
      total: sessions.length,
      live,
      working: sessions.filter((s) => s.health === 'working').length,
      waiting: sessions.filter((s) => s.health === 'waiting').length,
      problems: problems.map((s) => ({ key: s.key, title: s.title, health: s.health, detail: fromPC(s.detail) })),
      level: severe ? 'bad' : problems.length ? 'warn' : 'ok',
      awake: this.d.awake.active,
      publicUrl: this.d.cfg.publicUrl || this.d.tailscale.status.url,
      texts: {
        tip: fromPC(this.d.awake.active ? `${tip} (awake)` : tip),
        gone: fromPC('Agent Monitor: not responding'),
        open: fromPC('Open Agent Monitor'),
        pair: fromPC('Pair a phone...'),
        log: fromPC('Open log'),
        remove: fromPC('Uninstall Agent Monitor...'),
        removeAsk: fromPC('Remove Agent Monitor from this PC? It stops, and its shortcuts are removed. Your paired phone and settings are kept.'),
        quit: fromPC('Quit Agent Monitor'),
      },
    };
  }

  private async pairingInfo(renew: boolean) {
    const { pairing, tailscale, cfg } = this.d;
    await tailscale.refresh(renew);
    const code = renew ? pairing.renew() : pairing.current();
    const base = cfg.publicUrl || tailscale.status.url || (cfg.listenHost !== '127.0.0.1' ? lanUrl(cfg.phonePort) : undefined);
    const link = base ? `${base.replace(/\/$/, '')}/#pair=${code.code}` : undefined;
    const qrSvg = link ? await QRCode.toString(link, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' }) : undefined;
    return { code: code.code, expiresAt: code.expiresAt, url: base, link, qrSvg, tailscale: tailscale.status, phonePort: cfg.phonePort };
  }

  private serveStatic(res: http.ServerResponse, pathname: string): void {
    const root = this.d.cfg.paths.web;
    let rel = decodePart(pathname);
    if (rel === '/' || rel === '') rel = '/index.html';
    const file = path.normalize(path.join(root, rel));
    if (!file.startsWith(root + path.sep)) throw new HttpError(404, 'Not found');
    let data: Buffer;
    try {
      data = fs.readFileSync(file);
    } catch {
      throw new HttpError(404, 'Not found');
    }
    // The page knows which version it belongs to, and loads itself again after an update.
    if (rel === '/index.html') data = Buffer.from(data.toString('utf8').replace(/(?<=<meta name="agent-monitor" content=)""/, JSON.stringify(this.d.version)));
    const type = TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache', 'Content-Length': data.length });
    res.end(data);
  }
}

/** decodeURIComponent, but a malformed %-sequence is the client's mistake (400), not a server error. */
function decodePart(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    throw new HttpError(400, 'Bad request');
  }
}

/** Who asks, for messages and logs. A paired computer may add which of its own devices it asks for; that is only a label. */
function whoIs(req: http.IncomingMessage, device: Device | undefined): string {
  if (!device) return 'PC';
  if (device.kind !== 'desktop') return device.name;
  let actor = '';
  try {
    actor = cleanName(decodeURIComponent(String(req.headers['x-agent-actor'] ?? '')));
  } catch {
    /* no label then */
  }
  return actor && actor !== 'PC' ? `${actor} via ${device.name}` : device.name;
}

function publicDevice(d: Device) {
  return { id: d.id, name: d.name, kind: d.kind ?? 'phone', hosts: !!d.hosts, folders: !!d.folders, updates: !!d.updates, files: !!d.files, createdAt: d.createdAt, lastSeenAt: d.lastSeenAt, push: !!d.push, app: !!d.push && !d.push.subscription, prefs: d.push?.prefs };
}

function pickPrefs(p: any) {
  const out: Record<string, boolean> = {};
  for (const k of ['problems', 'system', 'workspace', 'hosts']) if (typeof p?.[k] === 'boolean') out[k] = p[k];
  return out;
}

function lanUrl(port: number): string | undefined {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) return `http://${a.address}:${port}`;
  }
  return undefined;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(data);
}

function listenOn(server: http.Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
}
