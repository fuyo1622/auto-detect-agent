// Web pages that run on this PC while someone works on them ("npm run dev" and the like): programs that listen on a
// port, run in one of the known folders, and answer with a web page.
import { execFile } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import type { ProcInfo } from './proc/helper.ts';
import { normPath } from './util.ts';

export interface Listener {
  port: number;
  pid: number;
  /** Where to reach it from here. */
  host: '127.0.0.1' | '::1';
}

export interface DevServer extends Listener {
  /** The page's own title, if it has one. */
  title?: string;
  folder: string;
  program: string;
}

/** Agents and Agent Monitor itself listen too: their ports are not web pages to show. */
const NOT_PAGES = /^(claude|codex|opencode|agy|antigravity|language_server.*|agentmonitor.*|proc-helper|tailscale.*|ollama.*)\.exe$/i;

/** `netstat -ano`: what listens has no other end yet. Its words are in the language of Windows, so only addresses count. */
export function parseNetstat(out: string): Listener[] {
  const byPort = new Map<number, Listener>();
  for (const line of out.split('\n')) {
    const m = /^\s*TCP\s+(\S+):(\d+)\s+(?:0\.0\.0\.0|\[::\]):0\s+\S+\s+(\d+)\s*$/.exec(line);
    if (!m) continue;
    const host = m[1] === '0.0.0.0' || m[1] === '127.0.0.1' ? '127.0.0.1' : m[1] === '[::]' || m[1] === '[::1]' ? '::1' : undefined;
    const port = Number(m[2]);
    if (!host || (byPort.has(port) && host === '::1')) continue;
    byPort.set(port, { port, pid: Number(m[3]), host });
  }
  return [...byPort.values()];
}

function netstat(): Promise<string> {
  const exe = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'netstat.exe');
  const run = (proto: string) => new Promise<string>((resolve) => execFile(exe, ['-ano', '-p', proto], { windowsHide: true, timeout: 10000, maxBuffer: 8 * 1024 * 1024 }, (_e, stdout) => resolve(String(stdout ?? ''))));
  return Promise.all([run('TCP'), run('TCPv6')]).then((parts) => parts.join('\n'));
}

export interface DevServersOptions {
  byIds: (pids: number[]) => Promise<ProcInfo[]>;
  known: () => string[];
  /** Agent Monitor's own ports, and others that are not to be shown. */
  notPorts: () => number[];
  listeners?: () => Promise<Listener[]>;
}

export class DevServers {
  private readonly o: DevServersOptions;

  constructor(o: DevServersOptions) {
    this.o = o;
  }

  /** What listens and runs in a known folder, whether or not it is a web page. */
  async running(): Promise<DevServer[]> {
    const all = await (this.o.listeners?.() ?? netstat().then(parseNetstat));
    const not = new Set(this.o.notPorts());
    const some = all.filter((l) => l.port >= 1024 && !not.has(l.port) && l.pid !== process.pid);
    const procs = new Map((await this.o.byIds([...new Set(some.map((l) => l.pid))])).map((p) => [p.pid, p]));
    const known = this.o.known().map((p) => ({ path: p, key: normPath(p) }));
    const out: DevServer[] = [];
    for (const l of some) {
      const p = procs.get(l.pid);
      if (!p?.cwd || NOT_PAGES.test(p.name)) continue;
      const cwd = normPath(p.cwd);
      const folder = known.filter((k) => cwd === k.key || cwd.startsWith(`${k.key}\\`)).sort((a, b) => b.key.length - a.key.length)[0];
      if (folder) out.push({ ...l, folder: folder.path, program: p.name.replace(/\.exe$/i, '') });
    }
    return out.sort((a, b) => a.port - b.port);
  }

  /** Those that answer with a page. One that takes long (it may still be building) is listed too. */
  async pages(): Promise<DevServer[]> {
    const found = await Promise.all((await this.running()).map(async (s) => ({ s, page: await probe(s) })));
    return found.filter((f) => f.page).map((f) => ({ ...f.s, title: f.page!.title }));
  }

  async find(port: number): Promise<DevServer | undefined> {
    return (await this.running()).find((s) => s.port === port);
  }
}

function probe(l: Listener, timeoutMs = 2500): Promise<{ title?: string } | undefined> {
  return new Promise((resolve) => {
    let connected = false;
    let settled = false;
    const done = (r: { title?: string } | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.destroy();
      resolve(r);
    };
    const req = http.get({ host: l.host, port: l.port, path: '/', agent: false, headers: { Host: `localhost:${l.port}`, Accept: 'text/html', 'X-Agent-Monitor-Page': '1' } }, (res) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400 && res.headers.location) return done({});
      if (!/^(text\/html|application\/xhtml)/i.test(String(res.headers['content-type'] ?? ''))) return done(undefined);
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d: string) => {
        body += d;
        if (body.length > 64 * 1024 || /<\/title>/i.test(body)) end();
      });
      res.on('end', () => end());
      const end = () => done({ title: titleOf(body) });
    });
    req.on('socket', (s) => s.on('connect', () => (connected = true)));
    req.on('error', () => done(undefined));
    const timer = setTimeout(() => done(connected ? {} : undefined), timeoutMs);
  });
}

function titleOf(html: string): string | undefined {
  const t = /<title[^>]*>([^<]{1,300})<\/title>/i.exec(html)?.[1];
  if (!t) return undefined;
  const plain = t.replace(/&(amp|lt|gt|quot|#39);/g, (_m, e: string) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[e]!).replace(/\s+/g, ' ').trim();
  return plain.slice(0, 80) || undefined;
}
