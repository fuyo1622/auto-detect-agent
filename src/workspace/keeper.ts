// Keeps the files of an agent's folder as they were, so what an agent changed can be put back with one click. Before
// and after each reply the folder is read; contents that are new are copied into this app's data (compressed, each
// once). It works by itself, in any folder: the project's own Git repository is never written to.
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import type { Logger } from '../log.ts';
import type { FileChanges, StoredChange } from './repo.ts';

const deflate = promisify(zlib.deflateRaw) as (b: Buffer, o: zlib.ZlibOptions) => Promise<Buffer>;
const inflate = promisify(zlib.inflateRaw) as (b: Buffer) => Promise<Buffer>;

/** Paths (with /) and the ids of their contents. UNKNOWN: too large, or it could not be read. */
export type FolderState = Map<string, string>;
const UNKNOWN = '?';

export interface KeeperLimits {
  files: number;
  /** Bytes of one file. */
  file: number;
  /** Bytes copied at once: most of it at the first reply in a folder. */
  total: number;
}
const LIMITS: KeeperLimits = { files: 20_000, file: 10 * 1024 * 1024, total: 200 * 1024 * 1024 };
/** Made by tools, not by people. Where Git knows the folder, its own ignore rules apply instead. */
const MADE = new Set(['.git', '.hg', '.svn', 'node_modules', '.venv', 'venv', '__pycache__', '.gradle', '.next', '.nuxt', '.cache', '.tox', '.mypy_cache', '.pytest_cache']);
const UNUSED_DAYS = 14;
/** A folder that was too large is looked at again after this long. */
const RETRY_MS = 30 * 60_000;

export type FileState = 'ready' | 'later' | 'same' | 'gone';
export interface PlannedFile {
  path: string;
  /** What undoing does to it. */
  undo: 'delete' | 'restore' | 'change';
  /** `later`: it was changed again since. `same`: it is as it was already. `gone`: the copy is no longer kept. */
  state: FileState;
  before?: string;
  after?: string;
}

class TooMuch extends Error {}

interface Store {
  dir: string;
  folder: string;
  /** Content id -> where it is in blobs.bin. */
  index: Map<string, { at: number; len: number }>;
  /** Path -> its size and times when it was last read, and the content it had. */
  seen: Map<string, [string, string]>;
  size: number;
}

export class FileKeeper {
  private readonly dir: string;
  private readonly log: Logger;
  private readonly limits: KeeperLimits;
  private readonly stores = new Map<string, Store>();
  /** One thing at a time per folder. */
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly refused = new Map<string, { until: number; why: string }>();

  constructor(o: { dir: string; log: Logger; limits?: Partial<KeeperLimits> }) {
    this.dir = o.dir;
    this.log = o.log;
    this.limits = { ...LIMITS, ...o.limits };
  }

  /** Why changes in that folder can't be undone, if they can't. */
  problem(folder: string): string | undefined {
    const r = this.refused.get(key(folder));
    return r && r.until > Date.now() ? r.why : undefined;
  }

  /** Reads the folder and keeps what is new. Undefined when that is too much (see problem). */
  take(folder: string): Promise<FolderState | undefined> {
    return this.queued(folder, async () => {
      if (this.problem(folder)) return undefined;
      try {
        const out = await this.read(await this.store(folder));
        this.refused.delete(key(folder));
        return out;
      } catch (e) {
        const why = e instanceof TooMuch ? e.message : 'The files in this folder could not be read.';
        this.refused.set(key(folder), { until: Date.now() + RETRY_MS, why });
        this.log.warn(`file changes in ${folder} can't be undone: ${(e as Error).message}`);
        return undefined;
      }
    });
  }

  /** The files that differ. Ones that could not be read either time are left out. */
  static compare(before: FolderState, after: FolderState): StoredChange[] {
    const out: StoredChange[] = [];
    for (const p of new Set([...before.keys(), ...after.keys()])) {
      const b = before.get(p);
      const a = after.get(p);
      if (b !== a && b !== UNKNOWN && a !== UNKNOWN) out.push({ p, ...(b ? { b } : {}), ...(a ? { a } : {}) });
    }
    return out.sort((x, y) => (x.p < y.p ? -1 : 1));
  }

  /** What undoing these changes (oldest first, all in one folder) would do to the folder as it is now. */
  async plan(changes: FileChanges[], now: FolderState): Promise<PlannedFile[]> {
    const store = await this.store(changes[0].folder);
    const first = new Map<string, StoredChange>();
    const last = new Map<string, StoredChange>();
    for (const c of changes) {
      for (const f of c.files) {
        if (!first.has(f.p)) first.set(f.p, f);
        last.set(f.p, f);
      }
    }
    const out: PlannedFile[] = [];
    for (const [p, f] of first) {
      const before = f.b;
      const after = last.get(p)!.a;
      const is = now.get(p);
      if (before === after && is === before) continue; // made and removed again, for example
      const state: FileState = is === before ? 'same' : before && !store.index.has(before) ? 'gone' : is === after ? 'ready' : 'later';
      out.push({ path: p, undo: before === undefined ? 'delete' : is === undefined ? 'restore' : 'change', state, before, after });
    }
    return out.sort((x, y) => (x.path < y.path ? -1 : 1));
  }

  async content(folder: string, id: string | undefined): Promise<Buffer | undefined> {
    if (!id) return undefined;
    const store = await this.store(folder);
    const at = store.index.get(id);
    if (!at) return undefined;
    const fh = await fs.promises.open(path.join(store.dir, 'blobs.bin'), 'r');
    try {
      const { buffer } = await fh.read(Buffer.alloc(at.len), 0, at.len, at.at);
      const data = await inflate(buffer);
      if (idOf(data) !== id) throw new Error('The copy is damaged.');
      return data;
    } finally {
      await fh.close();
    }
  }

  /** Puts files back as they were: `before` undefined deletes the file. Returns what did not work. */
  putBack(folder: string, files: { path: string; before?: string }[]): Promise<{ path: string; error: string }[]> {
    return this.queued(folder, async () => {
      const failed: { path: string; error: string }[] = [];
      const root = await fs.promises.realpath(folder);
      // Deleting first makes room, for a folder that was a file before, or a name that only changed its case.
      for (const f of [...files].sort((a, b) => Number(!!a.before) - Number(!!b.before))) {
        try {
          const target = await inside(root, f.path);
          if (!f.before) {
            await fs.promises.rm(target, { force: true });
            await dropEmpty(root, path.dirname(target));
            continue;
          }
          const data = await this.content(folder, f.before);
          if (!data) throw new Error('The copy is no longer kept.');
          await fs.promises.mkdir(path.dirname(target), { recursive: true });
          await fs.promises.writeFile(target, data);
        } catch (e) {
          failed.push({ path: f.path, error: (e as Error).message.replace(/^\w+: /, '').slice(0, 200) });
        }
      }
      return failed;
    });
  }

  /** Forgets what nothing needs any more. `kept`: per folder, the contents that changes still refer to. */
  async prune(kept: Map<string, Set<string>>): Promise<void> {
    const ids = new Map([...kept].map(([folder, set]) => [key(folder), set]));
    for (const name of await fs.promises.readdir(this.dir).catch(() => [])) {
      const dir = path.join(this.dir, name);
      try {
        const { folder } = JSON.parse(await fs.promises.readFile(path.join(dir, 'folder.json'), 'utf8')) as { folder: string };
        await this.queued(folder, async () => {
          const wanted = ids.get(key(folder));
          const used = await fs.promises.stat(path.join(dir, 'seen.json')).then((s) => s.mtimeMs, () => 0);
          if (!wanted?.size && Date.now() - used > UNUSED_DAYS * 86_400_000) {
            this.stores.delete(key(folder));
            await fs.promises.rm(dir, { recursive: true, force: true });
            return;
          }
          const store = await this.store(folder);
          const live = new Set([...(wanted ?? []), ...[...store.seen.values()].map((s) => s[1])]);
          let bytes = 0;
          for (const id of live) bytes += store.index.get(id)?.len ?? 0;
          if (store.size > 20 * 1024 * 1024 && bytes < store.size / 2) await this.compact(store, live);
        });
      } catch (e) {
        this.log.warn(`could not tidy the kept files in ${name}: ${(e as Error).message}`);
      }
    }
  }

  // ------------------------------------------------------------------ the copies of one folder

  private queued<T>(folder: string, fn: () => Promise<T>): Promise<T> {
    const k = key(folder);
    const run = (this.queues.get(k) ?? Promise.resolve()).then(fn, fn);
    const settled = run.catch(() => undefined);
    this.queues.set(k, settled);
    void settled.then(() => this.queues.get(k) === settled && this.queues.delete(k));
    return run;
  }

  private async store(folder: string): Promise<Store> {
    const k = key(folder);
    const known = this.stores.get(k);
    if (known) return known;
    const dir = path.join(this.dir, crypto.createHash('sha256').update(k).digest('hex').slice(0, 24));
    await fs.promises.mkdir(dir, { recursive: true });
    const text = (name: string) => fs.promises.readFile(path.join(dir, name), 'utf8').catch(() => '');
    const s: Store = { dir, folder, index: new Map(), seen: new Map(), size: await fs.promises.stat(path.join(dir, 'blobs.bin')).then((x) => x.size, () => 0) };
    for (const line of (await text('blobs.idx')).split('\n')) {
      const [id, at, len] = line.split(' ');
      if (len && Number(at) + Number(len) <= s.size) s.index.set(id, { at: Number(at), len: Number(len) });
    }
    try {
      s.seen = new Map(Object.entries(JSON.parse(await text('seen.json')) as Record<string, [string, string]>));
    } catch {
      /* none yet: everything is read again */
    }
    if (!(await text('folder.json'))) await fs.promises.writeFile(path.join(dir, 'folder.json'), JSON.stringify({ folder }));
    this.stores.set(k, s);
    return s;
  }

  private async read(s: Store): Promise<FolderState> {
    const files = await this.list(s.folder);
    const out: FolderState = new Map();
    const seen: Store['seen'] = new Map();
    const fresh: { p: string; sig: string }[] = [];
    let bytes = 0;
    await each(16, files, async (p) => {
      const st = await fs.promises.lstat(path.join(s.folder, p), { bigint: true }).catch(() => undefined);
      if (!st?.isFile()) return;
      if (st.size > this.limits.file) return void out.set(p, UNKNOWN);
      const sig = `${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
      const before = s.seen.get(p);
      if (before?.[0] === sig && s.index.has(before[1])) {
        out.set(p, before[1]);
        seen.set(p, before);
      } else {
        bytes += Number(st.size);
        fresh.push({ p, sig });
      }
    });
    if (bytes > this.limits.total) throw new TooMuch(`There is too much in this folder to keep copies of (more than ${Math.round(this.limits.total / 1048576)} MB).`);
    const changed = fresh.length > 0 || seen.size !== s.seen.size;
    if (fresh.length) {
      const fh = await fs.promises.open(path.join(s.dir, 'blobs.bin'), 'a');
      const lines: string[] = [];
      const adding = new Set<string>();
      try {
        let tail: Promise<unknown> = Promise.resolve();
        await each(8, fresh, async ({ p, sig }) => {
          const data = await fs.promises.readFile(path.join(s.folder, p)).catch((e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? undefined : UNKNOWN));
          if (data === undefined) return;
          if (typeof data === 'string') return void out.set(p, UNKNOWN); // in use by another program, say
          const id = idOf(data);
          if (!s.index.has(id) && !adding.has(id)) {
            adding.add(id);
            const z = await deflate(data, { level: 1 });
            tail = tail.then(async () => {
              await fh.appendFile(z);
              s.index.set(id, { at: s.size, len: z.length });
              lines.push(`${id} ${s.size} ${z.length}\n`);
              s.size += z.length;
            });
            await tail;
          }
          out.set(p, id);
          seen.set(p, [sig, id]);
        });
        await tail;
      } finally {
        await fh.close();
        // Only now: an entry must never point at contents that were not written.
        await fs.promises.appendFile(path.join(s.dir, 'blobs.idx'), lines.join(''));
      }
    }
    s.seen = seen;
    if (changed) await replace(path.join(s.dir, 'seen.json'), JSON.stringify(Object.fromEntries(seen)));
    return out;
  }

  /** The files that count, as paths with /. */
  private async list(folder: string): Promise<string[]> {
    const tooMany = () => new TooMuch(`There are too many files in this folder to keep copies of (more than ${this.limits.files.toLocaleString('en-US')}).`);
    const git = await new Promise<string | undefined>((resolve) => {
      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
      execFile(
        'git',
        ['-c', 'core.fsmonitor=false', '--no-optional-locks', 'ls-files', '-z', '--cached', '--others', '--exclude-standard'],
        { cwd: folder, env, timeout: 20_000, maxBuffer: 64 << 20, windowsHide: true },
        (e, stdout) => resolve(e ? undefined : String(stdout)),
      );
    });
    // Folders in the list are other repositories inside this one: their files are not looked at.
    const known = [...new Set((git ?? '').split('\0').filter((p) => p && !p.endsWith('/')))];
    if (known.length > this.limits.files) throw tooMany();
    if (known.length) return known;
    const out: string[] = [];
    const walk = async (rel: string): Promise<void> => {
      for (const e of await fs.promises.readdir(path.join(folder, rel), { withFileTypes: true }).catch(() => [])) {
        const p = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) {
          if (!MADE.has(e.name)) await walk(p);
        } else if (e.isFile()) out.push(p);
        if (out.length > this.limits.files) throw tooMany();
      }
    };
    await walk('');
    return out;
  }

  /** Writes the contents that are still needed into a new file. */
  private async compact(s: Store, live: Set<string>): Promise<void> {
    const file = path.join(s.dir, 'blobs.bin');
    const from = await fs.promises.open(file, 'r');
    const to = await fs.promises.open(`${file}.new`, 'w');
    const index: Store['index'] = new Map();
    let size = 0;
    try {
      for (const id of live) {
        const at = s.index.get(id);
        if (!at) continue;
        const { buffer } = await from.read(Buffer.alloc(at.len), 0, at.len, at.at);
        await to.appendFile(buffer);
        index.set(id, { at: size, len: at.len });
        size += at.len;
      }
    } finally {
      await from.close();
      await to.close();
    }
    // Without its index the old file is only unused; with the new index it would be wrong.
    await fs.promises.rm(path.join(s.dir, 'blobs.idx'), { force: true });
    await fs.promises.rename(`${file}.new`, file);
    await replace(path.join(s.dir, 'blobs.idx'), [...index].map(([id, x]) => `${id} ${x.at} ${x.len}\n`).join(''));
    s.index = index;
    s.size = size;
  }
}

const key = (folder: string): string => path.resolve(folder).toLowerCase();
const idOf = (data: Buffer): string => crypto.createHash('sha256').update(data).digest('base64url');

async function each<T>(n: number, list: T[], fn: (x: T) => Promise<unknown>): Promise<void> {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, list.length) }, async () => {
    while (i < list.length) await fn(list[i++]);
  }));
}

async function replace(file: string, text: string): Promise<void> {
  await fs.promises.writeFile(`${file}.new`, text);
  await fs.promises.rename(`${file}.new`, file);
}

/** The file's place on disk. Never outside the folder, also not through a link. */
async function inside(root: string, rel: string): Promise<string> {
  const target = path.resolve(root, rel);
  const within = (p: string) => p.toLowerCase().startsWith(root.toLowerCase() + path.sep) || p.toLowerCase() === root.toLowerCase();
  let up = path.dirname(target);
  while (!fs.existsSync(up) && up.length > root.length) up = path.dirname(up);
  if (!within(target) || target === root || !within(await fs.promises.realpath(up))) throw new Error('It is outside the folder.');
  const st = await fs.promises.lstat(target).catch(() => undefined);
  if (st && !st.isFile()) throw new Error('There is something else with that name now.');
  return target;
}

async function dropEmpty(root: string, dir: string): Promise<void> {
  while (dir.length > root.length) {
    try {
      await fs.promises.rmdir(dir);
    } catch {
      return; // not empty
    }
    dir = path.dirname(dir);
  }
}
