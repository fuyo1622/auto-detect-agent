// Updating Agent Monitor itself. The newest release has a small signed note (update.json) that names its version, the
// address of the exe, its size and its SHA-256. Nothing is installed whose note wasn't signed with a key this build
// knows, and nothing without the user's yes at this PC. Installing is left to the new exe, which replaces this one the
// same way a downloaded one does (install.ts).
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { versionLess } from './agents/defs.ts';
import { HOME, type Config } from './config.ts';
import type { Logger } from './log.ts';
import { readJsonFile, writeJsonAtomic } from './util.ts';

export interface Release {
  version: string;
  /** Address of the exe; may be relative to the note's own. */
  url: string;
  size: number;
  sha256: string;
  /** Where to read what's new. */
  page?: string;
}

export interface UpdateStatus {
  /** False: this copy can't update itself (run from source, or built without a key). */
  supported: boolean;
  version: string;
  state: 'idle' | 'checking' | 'downloading' | 'installing';
  /** A newer version than this one. */
  latest?: string;
  page?: string;
  size?: number;
  /** Bytes downloaded so far. */
  done?: number;
  checkedAt?: number;
  error?: string;
}

/** What the installer of a new version left behind for the program that runs afterwards. */
export interface LastUpdate {
  version: string;
  ok: boolean;
  at: number;
  error?: string;
}

const NOTE_LIMIT = 64 * 1024;
const EXE_LIMIT = 500 * 1024 * 1024;
const CHECK_EVERY = 12 * 60 * 60_000;
export const updatesDir = (home = HOME) => path.join(home, 'updates');
const lastFile = (dir: string) => path.join(dir, 'last.json');

export function recordUpdate(dir: string, last: LastUpdate): void {
  fs.mkdirSync(dir, { recursive: true });
  writeJsonAtomic(lastFile(dir), last);
}

/** Only encrypted connections, except to this PC (tests). */
function safeUrl(text: string, base?: string): URL {
  const u = new URL(text, base);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname))) throw new Error('The address of an update must start with https.');
  return u;
}

/** Reads a release note: {signed: the note as text, signature: over exactly that text}. Throws unless a known key signed it. */
export function readNote(text: string, keys: string[]): Release {
  let signed: unknown;
  let ok = false;
  try {
    const outer = JSON.parse(text) as { signed?: unknown; signature?: unknown };
    signed = outer.signed;
    const signature = Buffer.from(String(outer.signature), 'base64');
    if (typeof signed === 'string') {
      const data = Buffer.from(signed, 'utf8');
      ok = keys.some((k) => crypto.verify(null, data, crypto.createPublicKey({ key: Buffer.from(k, 'base64'), format: 'der', type: 'spki' }), signature));
    }
  } catch {
    /* not a note */
  }
  if (!ok) throw new Error('The update isn’t signed by the publisher of this app, so it is not used.');
  const r = JSON.parse(signed as string) as Release & { app?: unknown };
  const fine =
    r.app === 'agent-monitor' && /^\d+\.\d+\.\d+$/.test(String(r.version)) && typeof r.url === 'string' && /^[0-9a-f]{64}$/.test(String(r.sha256)) &&
    Number.isSafeInteger(r.size) && r.size > 0 && r.size <= EXE_LIMIT;
  if (!fine) throw new Error('The information about the update is incomplete.');
  return { version: r.version, url: r.url, size: r.size, sha256: r.sha256, page: typeof r.page === 'string' && r.page.startsWith('https://') ? r.page : undefined };
}

export interface UpdaterDeps {
  cfg: Config;
  log: Logger;
  version: string;
  /** This is the installed copy: the one that can be replaced. */
  installed: boolean;
  dir?: string;
  /** Starts the new exe; it stops this one and takes its place. Tests replace it. */
  launch?: (exe: string) => { on(event: 'exit', fn: (code: number | null) => void): unknown; on(event: 'error', fn: (e: Error) => void): unknown };
}

export class SelfUpdater extends EventEmitter {
  private readonly d: UpdaterDeps;
  private readonly dir: string;
  private readonly status: UpdateStatus;
  private release: Release | undefined;
  private timer: NodeJS.Timeout | undefined;

  constructor(d: UpdaterDeps) {
    super();
    this.d = d;
    this.dir = d.dir ?? updatesDir();
    this.status = { supported: d.cfg.selfUpdate.keys.length > 0 && (d.installed || d.cfg.dryRun), version: d.version, state: 'idle' };
  }

  get(): UpdateStatus {
    return { ...this.status };
  }

  start(): void {
    if (!this.status.supported) return;
    const last = readJsonFile<LastUpdate>(lastFile(this.dir));
    if (last && !last.ok) this.status.error = last.error;
    // The installer of the version that runs now may still be finishing.
    setTimeout(() => this.clean(), 60_000).unref();
    if (!this.d.cfg.checkUpdates) return;
    const look = () => void this.check().catch((e) => this.d.log.info('no update information:', (e as Error).message));
    setTimeout(look, 20_000).unref();
    this.timer = setInterval(look, CHECK_EVERY);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  /** Asks for the newest release. A failure is thrown, and changes nothing about what is known. */
  async check(): Promise<UpdateStatus> {
    if (!this.status.supported || this.status.state !== 'idle') return this.get();
    this.set({ state: 'checking' });
    try {
      const feed = safeUrl(this.d.cfg.selfUpdate.feed);
      const res = await fetch(feed, { signal: AbortSignal.timeout(20_000), headers: { Accept: 'application/json' } });
      safeUrl(res.url);
      if (res.status === 404) this.release = undefined; // nothing has been published yet
      else {
        if (!res.ok) throw new Error(`The page with the updates answered ${res.status}.`);
        const parts: Buffer[] = [];
        let size = 0;
        for await (const part of Readable.fromWeb(res.body as never)) {
          parts.push(part as Buffer);
          if ((size += (part as Buffer).length) > NOTE_LIMIT) throw new Error('The information about the update is too long.');
        }
        const r = readNote(Buffer.concat(parts).toString('utf8'), this.d.cfg.selfUpdate.keys);
        this.release = versionLess(this.d.version, r.version) ? { ...r, url: safeUrl(r.url, feed.href).href } : undefined;
      }
      this.set({ state: 'idle', checkedAt: Date.now(), latest: this.release?.version, page: this.release?.page, size: this.release?.size });
      return this.get();
    } catch (e) {
      this.set({ state: 'idle' });
      throw e;
    }
  }

  /** Downloads the release that was found, checks it, and starts its installer. It then stops this program. */
  async install(): Promise<UpdateStatus> {
    const r = this.release;
    if (!r) throw new Error('There is no newer version to install.');
    if (this.status.state !== 'idle') return this.get();
    this.set({ state: 'downloading', done: 0, error: undefined });
    try {
      const exe = await this.download(r);
      if (this.d.cfg.dryRun && !this.d.launch) {
        this.clean();
        this.set({ state: 'idle', done: undefined });
        return this.get();
      }
      this.d.log.info(`installing Agent Monitor ${r.version}`);
      this.set({ state: 'installing', done: undefined });
      const failed = (why: unknown) => {
        this.d.log.warn('the update was not installed:', why);
        this.set({ state: 'idle', error: 'The update could not be installed. This version keeps running.' });
      };
      // Normally this program has been stopped by it long before the installer ends.
      const child = (this.d.launch ?? launchInstaller)(exe);
      child.on('exit', (code) => failed({ exitCode: code }));
      child.on('error', (e) => failed(e.message));
    } catch (e) {
      this.set({ state: 'idle', done: undefined, error: (e as Error).message });
      throw e;
    }
    return this.get();
  }

  private async download(r: Release): Promise<string> {
    this.clean();
    fs.mkdirSync(this.dir, { recursive: true });
    const part = path.join(this.dir, 'download.part');
    const res = await fetch(r.url, { signal: AbortSignal.timeout(30 * 60_000) });
    safeUrl(res.url);
    if (!res.ok || !res.body) throw new Error(`The download answered ${res.status}.`);
    const hash = crypto.createHash('sha256');
    const file = await fs.promises.open(part, 'w');
    let done = 0;
    let told = Date.now();
    try {
      for await (const chunk of Readable.fromWeb(res.body as never) as AsyncIterable<Buffer>) {
        done += chunk.length;
        if (done > r.size) break;
        hash.update(chunk);
        await file.write(chunk);
        if (Date.now() - told > 300) {
          told = Date.now();
          this.set({ done });
        }
      }
      await file.sync();
    } finally {
      await file.close();
    }
    if (done !== r.size || hash.digest('hex') !== r.sha256) {
      fs.rmSync(part, { force: true });
      throw new Error('The downloaded file isn’t the one that was published, so it was deleted.');
    }
    const exe = path.join(this.dir, `AgentMonitor-${r.version}.exe`);
    fs.renameSync(part, exe);
    return exe;
  }

  /** Deletes what earlier updates left. A file that is still in use goes the next time. */
  private clean(): void {
    if (this.status.state === 'installing') return;
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return;
    }
    for (const n of names) {
      if (!/^(AgentMonitor-[\d.]+\.exe|download\.part|previous\.exe)$/.test(n)) continue;
      try {
        fs.rmSync(path.join(this.dir, n), { force: true });
      } catch {
        /* still in use */
      }
    }
  }

  private set(p: Partial<UpdateStatus>): void {
    Object.assign(this.status, p);
    this.emit('change');
  }
}

function launchInstaller(exe: string) {
  const { AGENT_MONITOR_CHILD: _, ...env } = process.env;
  const child = spawn(exe, ['install', '--update'], { detached: true, stdio: 'ignore', windowsHide: true, cwd: path.dirname(exe), env });
  child.unref();
  return child;
}
