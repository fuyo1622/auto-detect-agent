// Shows web pages of this PC to a phone: an HTML file with what lies next to it, or a page that runs here while it is
// being worked on. They get an address of their own (another port), so a page can't touch Agent Monitor: that asks for
// the phone's key with every request, which pages here never see. A page is opened with a one-time link from an
// authenticated request, and then only that browser gets it, for as long as the phone may.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import type { Config } from './config.ts';
import type { DevServer, DevServers } from './dev-servers.ts';
import { IMAGE_TYPES, isPrivate, kindByName, type FileView } from './file-view.ts';
import { HttpError } from './http-util.ts';
import { pick } from '../web/i18n/core.js';
import { speak, type Lang } from './i18n.ts';
import type { Logger } from './log.ts';
import { isLocalPort, type Tailscale } from './tailscale.ts';

export type PageTarget = { kind: 'folder'; dir: string; file: string } | { kind: 'server'; server: DevServer };

interface Visit {
  target: PageTarget;
  /** The phone it was opened from; undefined: this PC. */
  deviceId?: string;
  /** Reached with HTTPS. */
  secure: boolean;
  until: number;
  /** When it was last checked that the same page still runs at that port. */
  checkedAt?: number;
}

export interface PagesOptions {
  port: number;
  files: FileView;
  servers: DevServers;
  log: Logger;
  /** Whether that phone may still see pages (undefined: this PC, always). */
  allowed: (deviceId: string | undefined) => boolean;
  /** Makes the port reachable for phones and says at which address. */
  publish: () => Promise<string>;
}

const OPEN = '/.agent-monitor/open';
const COOKIE = 'agent-monitor-page';
const TICKET_MS = 5 * 60_000;
const VISIT_MS = 12 * 60 * 60_000;
const RECHECK_MS = 15_000;
/** Marks requests that come from here. Agent Monitor's own pages refuse them (see server.ts). */
export const PAGE_HEADER = 'x-agent-monitor-page';

/** What a page may be made of. Everything else next to it, such as source code, stays out of its reach. */
const TYPES: Record<string, string> = {
  ...IMAGE_TYPES,
  '.html': 'text/html', '.htm': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.map': 'application/json',
  '.webmanifest': 'application/manifest+json', '.wasm': 'application/wasm', '.xml': 'application/xml', '.txt': 'text/plain', '.csv': 'text/csv', '.md': 'text/plain', '.pdf': 'application/pdf',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4', '.mp4': 'video/mp4', '.webm': 'video/webm', '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json',
};
const HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

const id = () => crypto.randomBytes(32).toString('base64url');
const keyOf = (t: PageTarget): string => (t.kind === 'folder' ? `folder|${t.dir.toLowerCase()}` : `server|${t.server.port}|${t.server.folder.toLowerCase()}`);

export class Pages {
  private readonly o: PagesOptions;
  private readonly tickets = new Map<string, Visit & { start: string }>();
  private readonly visits = new Map<string, Visit>();
  private readonly sockets = new Set<net.Socket>();
  private server: http.Server | undefined;
  private listening: Promise<void> | undefined;

  constructor(o: PagesOptions) {
    this.o = o;
  }

  /** A link that opens the page once, in the next few minutes. */
  async open(what: { file?: unknown; port?: unknown }, deviceId?: string): Promise<{ url: string }> {
    let target: PageTarget;
    let start = '/';
    if (what.port !== undefined) {
      const server = Number.isInteger(what.port) ? await this.o.servers.find(what.port as number) : undefined;
      if (!server) throw new HttpError(404, 'That page isn’t running any more.', 'not_there');
      target = { kind: 'server', server };
    } else {
      const { path: file } = this.o.files.resolve(what.file);
      if (!['page', 'pdf', 'media'].includes(kindByName(file) ?? '') || !fs.statSync(file).isFile()) throw new HttpError(400, 'Only a web page, a PDF, a video or a sound can be opened like this.');
      target = { kind: 'folder', dir: path.dirname(file), file };
      start = `/${encodeURIComponent(path.basename(file))}`;
    }
    await this.listen();
    const base = deviceId === undefined ? `http://127.0.0.1:${this.o.port}` : (await this.o.publish()).replace(/\/+$/, '');
    const now = Date.now();
    for (const [k, t] of this.tickets) if (t.until < now) this.tickets.delete(k);
    for (const [k, v] of this.visits) if (v.until < now) this.visits.delete(k);
    const ticket = id();
    this.tickets.set(ticket, { target, deviceId, secure: base.startsWith('https:'), until: now + TICKET_MS, start });
    this.o.log.info('page:', target.kind === 'folder' ? target.file : `port ${target.server.port} (${target.server.folder})`);
    return { url: `${base}${OPEN}?t=${ticket}` };
  }

  /** The phone may no longer see pages: what it has open ends too. */
  drop(deviceId: string): void {
    for (const map of [this.tickets, this.visits]) for (const [k, v] of map) if (v.deviceId === deviceId) map.delete(k);
    for (const s of this.sockets) s.destroy(); // open connections don't say whose they are; pages of others connect again
  }

  close(): void {
    this.server?.close();
    this.server?.closeAllConnections();
    for (const s of this.sockets) s.destroy();
  }

  private listen(): Promise<void> {
    this.listening ??= new Promise<void>((resolve, reject) => {
      const server = http.createServer((req, res) => void this.handle(req, res));
      server.on('upgrade', (req, socket, head) => void this.upgrade(req, socket as net.Socket, head));
      server.once('error', (e) => {
        this.listening = undefined;
        this.o.log.warn('pages:', e.message);
        reject(new HttpError(503, `Port ${this.o.port} on the PC is used by another program, so pages can’t be shown.`, 'port_used'));
      });
      server.listen(this.o.port, '127.0.0.1', () => {
        this.server = server;
        resolve();
      });
    });
    return this.listening;
  }

  private visitOf(req: http.IncomingMessage): Visit | undefined {
    const value = cookies(req).find(([name]) => name === COOKIE)?.[1];
    const v = value ? this.visits.get(value) : undefined;
    return v && v.until > Date.now() && this.o.allowed(v.deviceId) ? v : undefined;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname === OPEN) return this.enter(req, res, url.searchParams.get('t') ?? '');
      const visit = this.visitOf(req);
      if (!visit) return say(req, res, 403, 'This page is closed', 'Open it again from Agent Monitor.');
      if (!sameSite(req)) return say(req, res, 403, 'Not from here', 'Another website asked for this.');
      // A worker would stay in the browser and answer for the next page that is shown at this address.
      if (req.headers['service-worker']) return say(req, res, 403, 'Not here', 'Service workers are off for pages shown from the PC.');
      if (visit.target.kind === 'folder') return this.file(req, res, visit.target.dir, url.pathname);
      if (!(await this.stillRuns(visit))) return say(req, res, 502, 'This page isn’t running any more', 'Start it again on the PC, for example by asking the agent, then open it from Agent Monitor.');
      this.forward(req, res, visit.target.server);
    } catch (e) {
      if (!(e instanceof HttpError)) this.o.log.warn('page failed:', (e as Error).message);
      if (!res.headersSent) say(req, res, e instanceof HttpError ? e.status : 500, 'That didn’t work', e instanceof HttpError ? e.message : 'Something went wrong on the PC.');
      else res.destroy();
    }
  }

  private enter(req: http.IncomingMessage, res: http.ServerResponse, ticket: string): void {
    const t = this.tickets.get(ticket);
    this.tickets.delete(ticket);
    if (req.method !== 'GET' || !t || t.until < Date.now() || !this.o.allowed(t.deviceId)) return say(req, res, 403, 'This link was already used', 'Open the page again from Agent Monitor.');
    const before = this.visitOf(req);
    const value = id();
    this.visits.set(value, { target: t.target, deviceId: t.deviceId, secure: t.secure, until: Date.now() + VISIT_MS, checkedAt: Date.now() });
    res.writeHead(303, {
      Location: t.start,
      'Set-Cookie': `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${VISIT_MS / 1000}${t.secure ? '; Secure' : ''}`,
      // All pages share this address: what another one stored is not for this one.
      ...(before && keyOf(before.target) === keyOf(t.target) ? {} : { 'Clear-Site-Data': '"cache", "storage"' }),
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'no-store',
    });
    res.end();
  }

  // ------------------------------------------------------------- an HTML file and what lies next to it

  private file(req: http.IncomingMessage, res: http.ServerResponse, dir: string, pathname: string): void {
    if (req.method !== 'GET' && req.method !== 'HEAD') return say(req, res, 405, 'Not here', 'This is a file on the PC, nothing answers it.');
    let rel: string;
    try {
      rel = decodeURIComponent(pathname).replace(/^\/+/, '');
    } catch {
      return say(req, res, 404, 'Not found', '');
    }
    if (rel === '' || rel.endsWith('/')) rel += 'index.html';
    const full = path.join(dir, rel);
    const type = TYPES[path.extname(full).toLowerCase()];
    let file: string;
    let st: fs.Stats;
    try {
      if (!type || rel.split(/[\\/]/).some(isPrivate)) throw new Error();
      file = this.o.files.resolve(full).path; // where it really is
      const inside = path.relative(fs.realpathSync.native(dir), file);
      if (inside.startsWith('..') || path.isAbsolute(inside)) throw new Error();
      st = fs.statSync(file);
      if (!st.isFile()) throw new Error();
    } catch {
      return say(req, res, 404, 'Not found', 'It isn’t next to the page, or it isn’t something a page is made of.');
    }
    const head: http.OutgoingHttpHeaders = { 'Content-Type': /^(text\/|application\/(json|xml))/.test(type) ? `${type}; charset=utf-8` : type, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Accept-Ranges': 'bytes' };
    // Video on an iPhone only plays from a server that hands out parts.
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
    let from = 0;
    let to = st.size - 1;
    if (m && (m[1] || m[2]) && st.size) {
      from = m[1] ? Number(m[1]) : Math.max(0, st.size - Number(m[2]));
      to = m[1] && m[2] ? Math.min(Number(m[2]), st.size - 1) : st.size - 1;
      if (from > to) {
        res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
        return void res.end();
      }
      res.writeHead(206, { ...head, 'Content-Range': `bytes ${from}-${to}/${st.size}`, 'Content-Length': to - from + 1 });
    } else res.writeHead(200, { ...head, 'Content-Length': st.size });
    if (req.method === 'HEAD' || !st.size) return void res.end();
    fs.createReadStream(file, { start: from, end: to }).on('error', () => res.destroy()).pipe(res);
  }

  // ------------------------------------------------------------- a page that runs here

  /** Another program may have taken the port since: that one was not chosen. */
  private async stillRuns(v: Visit): Promise<boolean> {
    if (v.target.kind !== 'server') return true;
    if (Date.now() - (v.checkedAt ?? 0) < RECHECK_MS) return true;
    const now = await this.o.servers.find(v.target.server.port);
    if (!now || now.folder !== v.target.server.folder) return false;
    v.target.server = now;
    v.checkedAt = Date.now();
    return true;
  }

  private headersFor(req: http.IncomingMessage, s: DevServer): http.OutgoingHttpHeaders {
    const own = `http://localhost:${s.port}`;
    const out: http.OutgoingHttpHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined || HOP.has(k) || k === 'cookie' || k === 'forwarded' || /^(x-forwarded-|x-real-ip|tailscale-)/.test(k)) continue;
      out[k] = v;
    }
    out.host = `localhost:${s.port}`;
    if (out.origin) out.origin = own;
    if (typeof out.referer === 'string') out.referer = own + out.referer.replace(/^[a-z]+:\/\/[^/]*/i, '');
    const rest = cookies(req).filter(([name]) => name !== COOKIE).map(([name, value]) => `${name}=${value}`).join('; ');
    if (rest) out.cookie = rest;
    out[PAGE_HEADER] = '1';
    return out;
  }

  private forward(req: http.IncomingMessage, res: http.ServerResponse, s: DevServer): void {
    const up = http.request({ host: s.host, port: s.port, method: req.method, path: req.url, headers: this.headersFor(req, s), agent: false }, (r) => {
      const head: http.OutgoingHttpHeaders = {};
      for (const [k, v] of Object.entries(r.headers)) if (v !== undefined && !HOP.has(k) && k !== 'strict-transport-security') head[k] = v;
      if (typeof head.location === 'string') head.location = head.location.replace(new RegExp(`^https?://(localhost|127\\.0\\.0\\.1|\\[::1\\]):${s.port}(?=/|$)`, 'i'), '') || '/';
      if (r.headers['set-cookie']) head['set-cookie'] = r.headers['set-cookie'].filter((c) => c.split('=')[0].trim() !== COOKIE).map((c) => c.replace(/;\s*domain=[^;]*/gi, ''));
      res.writeHead(r.statusCode ?? 502, head);
      r.on('error', () => res.destroy());
      r.pipe(res);
    });
    up.on('error', (e) => {
      if (res.headersSent) return void res.destroy();
      this.o.log.debug('page:', e.message);
      say(req, res, 502, 'The page doesn’t answer', 'It may still be starting, or it stopped. Try again in a moment.');
    });
    res.on('close', () => up.destroy());
    req.pipe(up);
  }

  /** Live reloading and the like. */
  private async upgrade(req: http.IncomingMessage, socket: net.Socket, head: Buffer): Promise<void> {
    socket.on('error', () => socket.destroy());
    const visit = this.visitOf(req);
    if (!visit || visit.target.kind !== 'server' || !sameSite(req) || !(await this.stillRuns(visit).catch(() => false))) return void socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    const s = visit.target.server;
    const up = net.connect(s.port, s.host, () => {
      const lines = Object.entries(this.headersFor(req, s)).flatMap(([k, v]) => (Array.isArray(v) ? v : [v]).map((x) => `${k}: ${x}`));
      up.write(`${req.method} ${req.url} HTTP/1.1\r\n${lines.join('\r\n')}\r\nconnection: Upgrade\r\nupgrade: ${req.headers.upgrade ?? 'websocket'}\r\n\r\n`);
      if (head.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    this.sockets.add(socket);
    socket.on('close', () => {
      this.sockets.delete(socket);
      up.destroy();
    });
    up.on('error', () => socket.destroy());
    up.on('close', () => socket.destroy());
  }
}

function cookies(req: http.IncomingMessage): [string, string][] {
  return String(req.headers.cookie ?? '').split(';').map((c) => c.trim()).filter(Boolean).map((c) => {
    const i = c.indexOf('=');
    return i < 0 ? [c, ''] : [c.slice(0, i), c.slice(i + 1)];
  });
}

/** Changes and live connections only from the page itself, not from another website open in the same browser. */
function sameSite(req: http.IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin || ((req.method === 'GET' || req.method === 'HEAD') && !req.headers.upgrade)) return true;
  try {
    return new URL(origin).host === String(req.headers.host ?? '').toLowerCase();
  } catch {
    return false;
  }
}

/** In the language of the browser that asked. */
function say(req: http.IncomingMessage, res: http.ServerResponse, status: number, title: string, text: string): void {
  const { fromPC } = speak(pick('auto', String(req.headers['accept-language'] ?? '').split(',').map((l) => l.split(';')[0].trim())) as Lang);
  [title, text] = [fromPC(title), text && fromPC(text)];
  const esc = (s: string) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!);
  const body = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:20vh auto;padding:0 1.25rem;color-scheme:light dark}h1{font-size:1.25rem}</style><h1>${esc(title)}</h1><p>${esc(text)}</p>`;
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" });
  res.end(body);
}

/** Where phones reach the pages: through Tailscale, on a port of its own that is opened the first time one is needed. */
export async function pagesAddress(cfg: Pick<Config, 'pagesPort' | 'pagesPhonePort' | 'pagesUrl' | 'dryRun'>, ts: Pick<Tailscale, 'refresh' | 'serveOther' | 'status'>): Promise<string> {
  if (cfg.pagesUrl) return cfg.pagesUrl;
  const port = String(cfg.pagesPhonePort);
  const target = `http://127.0.0.1:${cfg.pagesPort}`;
  let s = await ts.refresh();
  if (!s.running || !s.dnsName) s = await ts.refresh(true);
  if (!s.running || !s.dnsName) throw new HttpError(409, 'Pages reach the phone through Tailscale, and it is not connected on the PC.', 'no_tailscale');
  const now = s.proxies?.[port];
  if (now === undefined) {
    if (cfg.dryRun) throw new HttpError(409, 'Dry run, nothing was changed.');
    const r = await ts.serveOther(cfg.pagesPhonePort, target);
    if (!r.ok) throw new HttpError(502, `Tailscale could not open an address for pages: ${r.message}`, 'no_address');
  } else if (!isLocalPort(now, cfg.pagesPort)) throw new HttpError(409, `Port ${port} of this PC in Tailscale already belongs to something else. Set pagesPhonePort in config.json to another one.`, 'port_used');
  return `https://${s.dnsName}:${port}`;
}
