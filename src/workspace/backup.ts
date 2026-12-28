// Backups of the whole workspace in one file, and bringing them back. A backup is a copy of the database that also
// holds the attached files. It never contains keys, sign-ins, paired devices or other computers: what is in there is
// text the user could read in the app anyway. Bringing one back checks it first, since the file may come from anywhere.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Logger } from '../log.ts';
import { openDb, openFile, SCHEMA_VERSION, SCRATCH, userVersion, type Db } from './db.ts';
import { readUpload, removeFile } from './files.ts';
import { createProfile } from './profiles.ts';
import { isCli, PROVIDERS } from './providers.ts';
import { cleanSettings, Repo } from './repo.ts';
import { PROVIDER_IDS, type BillingType, type ProviderId } from './types.ts';

type Row = Record<string, any>;
/** `restore`: made before another one was brought back. `uploaded`: from a file the user chose. */
export type BackupKind = 'auto' | 'manual' | 'restore' | 'uploaded';
/** `add`: conversations that are missing here. `replace`: conversations as they were in the backup, and only those. */
export type RestoreMode = 'add' | 'replace';

export class BackupError extends Error {}

export interface BackupInfo {
  name: string;
  kind: BackupKind;
  createdAt: number;
  size: number;
  conversations: number;
}

export interface BackupPreview extends BackupInfo {
  messages: number;
  files: number;
  /** The computer it was made on, if that wasn't this one. */
  from?: string;
  /** In the backup, but not here. */
  missing: number;
  /** Here, but not in the backup: `replace` removes them. */
  onlyHere: number;
  /** In both, with changes since: `replace` undoes those. */
  changed: number;
}

const FORMAT = 1;
const NAME = /^agent-monitor-\d{8}-\d{6}(?:-\d+)?-(auto|manual|restore|uploaded)\.backup$/;
const KEEP: Partial<Record<BackupKind, number>> = { auto: 7, restore: 3 };
/** Of the automatic ones together; the newest two are always kept. */
const AUTO_BYTES = 2 * 1024 ** 3;
const DAY = 20 * 3600_000;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NOT_OURS = 'This is not a backup made by Agent Monitor.';

/** Only of this PC, or only for looking things up: never in a backup. */
const LEFT_OUT = ['hosts', 'request_log', 'audit_log', 'permission_log', 'file_changes', 'rate_limits', 'settings'];
/** In the order their references need. */
const OF_CONVERSATIONS = ['messages', 'versions', 'agent_sessions', 'tasks', 'pins', 'attachments'];

const quote = (file: string): string => `'${file.replace(/'/g, "''")}'`;
const all = (db: Db, sql: string, ...args: (string | number)[]): Row[] => db.prepare(sql).all(...args) as Row[];
const count = (db: Db, sql: string): number => Number((db.prepare(sql).get() as Row).n);

/** Changes whenever something that belongs in a backup does. */
function fingerprint(db: Db): string {
  const of = (table: string, at?: string) => `(select count(*) || '/' || ${at ? `coalesce(max(${at}), 0)` : '0'} from ${table})`;
  const parts = [of('conversations', 'updated_at'), of('messages', 'updated_at'), of('profiles', 'updated_at'), of('projects'), of('pins', 'created_at'), of('attachments', 'created_at'), of('versions', 'created_at')];
  return String((db.prepare(`select ${parts.join(" || ':' || ")} as f`).get() as Row).f);
}

export class Backups {
  private readonly d: { repo: Repo; dir: string; dataDir: string; profilesDir: string; log: Logger; version: string; host: () => { id: string; name: string }; allowed: (folder: string) => boolean };
  private readonly timers: NodeJS.Timeout[] = [];
  private queue: Promise<unknown> = Promise.resolve();

  constructor(d: Backups['d']) {
    this.d = d;
  }

  get dir(): string {
    return this.d.dir;
  }

  /** Makes one a day while the app runs, if anything changed. */
  start(): void {
    const look = () => void this.daily().catch((e) => this.d.log.warn('workspace: the daily backup failed:', (e as Error).message));
    this.timers.push(setTimeout(look, 3 * 60_000), setInterval(look, 3600_000));
    for (const t of this.timers) t.unref();
  }

  /** Waits for one that is being written. */
  async close(): Promise<void> {
    for (const t of this.timers) clearTimeout(t);
    await this.queue;
  }

  async daily(now = Date.now()): Promise<BackupInfo | undefined> {
    if (!this.d.repo.db.isOpen || !this.d.repo.getSetting('autoBackup', true)) return undefined;
    const last = this.files().find((f) => f.kind === 'auto');
    if (last && now - last.createdAt < DAY) return undefined;
    if (!count(this.d.repo.db, 'select count(*) as n from messages')) return undefined;
    if (last && this.info(last.name)?.fingerprint === fingerprint(this.d.repo.db)) return undefined;
    return this.create('auto');
  }

  // ------------------------------------------------------------------ the files

  /** Newest first. */
  private files(): { name: string; kind: BackupKind; createdAt: number; size: number }[] {
    const out = [];
    for (const name of fs.existsSync(this.dir) ? fs.readdirSync(this.dir) : []) {
      const kind = NAME.exec(name)?.[1] as BackupKind | undefined;
      const st = kind && fs.statSync(path.join(this.dir, name), { throwIfNoEntry: false });
      if (kind && st) out.push({ name, kind, createdAt: timeOf(name), size: st.size });
    }
    return out.sort((a, b) => b.createdAt - a.createdAt || (a.name < b.name ? 1 : -1));
  }

  list(): BackupInfo[] {
    return this.files().flatMap((f) => {
      const info = this.info(f.name);
      return info ? [{ ...f, createdAt: f.kind === 'uploaded' ? Number(info.createdAt) : f.createdAt, conversations: Number(info.conversations) }] : [];
    });
  }

  file(name: string): string {
    const file = path.join(this.dir, name);
    if (!NAME.test(name) || !fs.existsSync(file)) throw new BackupError('That backup is no longer there.');
    return file;
  }

  remove(name: string): void {
    fs.rmSync(this.file(name), { force: true });
  }

  private info(name: string): Record<string, string> | undefined {
    try {
      return readInfo(path.join(this.dir, name));
    } catch {
      return undefined; // damaged, or something else with such a name
    }
  }

  private one<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** A folder for work in progress, next to where the result goes. */
  private async inTemp<T>(fn: (tmp: string) => Promise<T>): Promise<T> {
    const tmp = path.join(this.dir, `.tmp-${crypto.randomBytes(6).toString('hex')}`);
    fs.mkdirSync(tmp, { recursive: true });
    try {
      return await fn(tmp);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }

  private newName(kind: BackupKind): string {
    const d = new Date();
    const two = (n: number) => String(n).padStart(2, '0');
    const at = `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
    for (let i = 1; ; i++) {
      const name = `agent-monitor-${at}${i > 1 ? `-${i}` : ''}-${kind}.backup`;
      if (!fs.existsSync(path.join(this.dir, name))) return name;
    }
  }

  // ------------------------------------------------------------------ making one

  create(kind: BackupKind): Promise<BackupInfo> {
    return this.one(() => this.write(kind));
  }

  private write(kind: BackupKind): Promise<BackupInfo> {
    return this.inTemp(async (tmp) => {
      const live = this.d.repo.db;
      const print = fingerprint(live);
      const file = path.join(tmp, 'backup.db');
      // In one go. (SQLite's copying in small steps starts over whenever something is written, so it may never end.)
      live.exec(`vacuum into ${quote(path.join(tmp, 'copy.db'))}`);
      let db = openFile(path.join(tmp, 'copy.db'));
      try {
        db.exec(`${SCRATCH} pragma foreign_keys = off;`);
        for (const t of LEFT_OUT) db.exec(`delete from ${t}`);
        db.exec("update profiles set credential_ref = null, config_dir = case when config_dir is null then null else 'isolated' end; delete from attachments where conversation_id is null;");
        const files = all(db, 'select id, path from attachments');
        db.exec("update attachments set path = ''");
        // Written once more, so that nothing of what was left out stays behind in unused pages.
        db.exec(`vacuum into ${quote(file)}`);
        db.close();
        db = openFile(file);
        db.exec(SCRATCH);
        db.exec('create table backup_files (id text primary key, data blob not null); create table backup_info (key text primary key, value text not null);');
        const add = db.prepare('insert into backup_files(id, data) values (?, ?)');
        for (const a of files) {
          const data = await fs.promises.readFile(a.path).catch(() => undefined);
          if (data) add.run(a.id, data);
        }
        const host = this.d.host();
        const info = { format: FORMAT, version: this.d.version, createdAt: Date.now(), hostId: host.id, host: host.name, fingerprint: print, conversations: count(db, 'select count(*) as n from conversations') };
        const put = db.prepare('insert into backup_info(key, value) values (?, ?)');
        for (const [k, v] of Object.entries(info)) put.run(k, String(v));
      } finally {
        if (db.isOpen) db.close();
      }
      // Now it counts: it has to be on the disk before it is called a backup.
      const fh = await fs.promises.open(file, 'r+');
      try {
        await fh.sync();
      } finally {
        await fh.close();
      }
      const name = this.newName(kind);
      fs.renameSync(file, path.join(this.dir, name));
      this.d.log.info(`workspace: backup ${name} was made`);
      this.tidy();
      return this.list().find((b) => b.name === name)!;
    });
  }

  private tidy(): void {
    let bytes = 0;
    const seen: Partial<Record<BackupKind, number>> = {};
    for (const f of this.files()) {
      const n = (seen[f.kind] = (seen[f.kind] ?? 0) + 1);
      if (f.kind === 'auto') bytes += f.size;
      if (n > (KEEP[f.kind] ?? Infinity) || (f.kind === 'auto' && n > 2 && bytes > AUTO_BYTES)) fs.rmSync(path.join(this.dir, f.name), { force: true });
    }
  }

  // ------------------------------------------------------------------ bringing one back

  /** Takes a file the user chose into the list, if it is a backup. */
  upload(file: string): Promise<BackupPreview> {
    return this.one(async () => {
      await this.inTemp(async (tmp) => (await this.prepare(file, tmp)).close());
      const name = this.newName('uploaded');
      await fs.promises.rename(file, path.join(this.dir, name));
      return this.look(name);
    });
  }

  preview(name: string): Promise<BackupPreview> {
    return this.one(() => this.look(name));
  }

  private look(name: string): Promise<BackupPreview> {
    return this.inTemp(async (tmp) => {
      const db = await this.prepare(this.file(name), tmp);
      try {
        const live = this.d.repo.db;
        const info = Object.fromEntries(all(db, 'select key, value from backup_info').map((r) => [r.key, r.value]));
        const there = new Map(all(db, 'select id, source, updated_at from conversations').map((c) => [c.id as string, c]));
        const here = new Map(all(live, 'select id, updated_at from conversations').map((c) => [c.id as string, c]));
        const missing = this.missing(db).length;
        return {
          ...this.list().find((b) => b.name === name)!,
          messages: count(db, "select count(*) as n from messages where aside is null and role != 'event'"),
          files: count(db, 'select count(*) as n from backup_files'),
          from: info.hostId && info.hostId !== this.d.host().id ? String(info.host ?? '').slice(0, 80) : undefined,
          missing,
          onlyHere: [...here.keys()].filter((id) => !there.has(id)).length,
          changed: [...here].filter(([id, c]) => there.has(id) && there.get(id)!.updated_at !== c.updated_at).length,
        };
      } finally {
        db.close();
      }
    });
  }

  /** Not here, and not here as another copy of the same imported conversation either. */
  private missing(db: Db): string[] {
    const here = all(this.d.repo.db, 'select id, source from conversations');
    const ids = new Set(here.map((c) => c.id));
    const imported = new Set(here.map((c) => c.source).filter((s: string) => s.startsWith('import:')));
    return all(db, 'select id, source from conversations').filter((c) => !ids.has(c.id) && !imported.has(c.source)).map((c) => c.id);
  }

  /** Nothing may be running in the workspace. Returns how many conversations came back. */
  restore(name: string, mode: RestoreMode): Promise<{ conversations: number; safety?: string }> {
    return this.one(async () => {
      const file = this.file(name);
      const safety = mode === 'replace' ? (await this.write('restore')).name : undefined;
      return this.inTemp(async (tmp) => {
        const db = await this.prepare(file, tmp);
        const written: string[] = [];
        try {
          const pick = mode === 'replace' ? all(db, 'select id from conversations').map((c) => c.id as string) : this.missing(db);
          let old: string[] = [];
          const { repo } = this.d;
          db.exec('pragma foreign_keys = off; create table picked (id text primary key)');
          const put = db.prepare('insert into picked(id) values (?)');
          for (const id of pick) put.run(id);
          await this.unpack(db, written);
          this.checkFolders(db);
          // Attached after the copy is as it should be. Then everything happens at once, or not at all.
          const profiles = all(db, 'select * from profiles');
          const accounts = new Map(all(db, 'select id, display_name, subscription from accounts').map((a) => [a.id, a]));
          db.close();
          repo.db.exec(`attach database ${quote(path.join(tmp, 'restore.db'))} as b; pragma b.journal_mode = memory; pragma b.synchronous = off;`);
          try {
            repo.tx(() => {
              this.mapProfiles(profiles, accounts);
              this.mapProjects();
              if (mode === 'replace') {
                old = repo.allAttachmentPaths();
                repo.db.exec('create temp table undo_kept as select * from file_changes; delete from conversations; delete from attachments;');
              }
              for (const t of ['conversations', ...OF_CONVERSATIONS]) this.copy(t, t === 'conversations' ? 'id' : 'conversation_id');
              this.copyRows('checkpoints', 'where task_id in (select id from main.tasks) and id not in (select id from main.checkpoints)');
              if (mode === 'replace') repo.db.exec('insert into file_changes select * from undo_kept where conversation_id in (select id from main.conversations); drop table undo_kept;');
              // What was used was used: nothing is taken away, and nothing counted twice.
              this.copyRows('usage_events', 'where not exists (select 1 from main.usage_events u where u.at = b.usage_events.at and u.profile_id = b.usage_events.profile_id and u.conversation_id is b.usage_events.conversation_id)', ['id']);
            });
          } finally {
            repo.db.exec('detach database b');
          }
          for (const f of old) removeFile(f);
          this.d.log.info(`workspace: ${pick.length} conversation(s) came back from ${name}`);
          return { conversations: pick.length, safety };
        } catch (e) {
          for (const f of written) removeFile(f);
          throw e;
        } finally {
          if (db.isOpen) db.close();
        }
      });
    });
  }

  private copy(table: string, key: string): void {
    this.copyRows(table, `where ${key} in (select id from b.picked)`);
  }

  private copyRows(table: string, where: string, without: string[] = []): void {
    const cols = all(this.d.repo.db, `pragma table_info(${table})`).map((c) => c.name).filter((c) => !without.includes(c)).join(', ');
    this.d.repo.db.exec(`insert into main.${table}(${cols}) select ${cols} from b.${table} ${where}`);
  }

  /** A checked copy of the backup in today's format. */
  private async prepare(file: string, tmp: string): Promise<Db> {
    const copy = path.join(tmp, 'restore.db');
    const fh = await fs.promises.open(file, 'r');
    try {
      const { buffer } = await fh.read(Buffer.alloc(16), 0, 16, 0);
      if (buffer.toString('latin1') !== 'SQLite format 3\0') throw new BackupError(NOT_OURS);
    } finally {
      await fh.close();
    }
    await fs.promises.copyFile(file, copy);
    try {
      const raw = openFile(copy, true);
      try {
        raw.exec('pragma trusted_schema = off');
        const kinds = all(raw, 'select type, name from sqlite_master');
        if (kinds.some((k) => k.type !== 'table' && k.type !== 'index') || !kinds.some((k) => k.name === 'backup_info')) throw new BackupError(NOT_OURS);
        if (userVersion(raw) > SCHEMA_VERSION || Number(readFormat(raw)) > FORMAT) throw new BackupError('This backup was made by a newer Agent Monitor. Update this one first.');
        if (all(raw, 'pragma integrity_check(1)')[0]?.integrity_check !== 'ok') throw new BackupError('This backup is damaged.');
      } finally {
        raw.close();
      }
      const db = openDb(copy, undefined, true);
      try {
        validate(db);
        new Repo(db).recoverInterrupted(); // it may have been made in the middle of a reply
      } catch (e) {
        db.close();
        throw e;
      }
      return db;
    } catch (e) {
      if (e instanceof BackupError) throw e;
      this.d.log.warn('workspace: a backup could not be read:', (e as Error).message);
      throw new BackupError('This backup is damaged.');
    }
  }

  /** Writes the attached files of the picked conversations where this copy keeps them. */
  private async unpack(db: Db, written: string[]): Promise<void> {
    const dir = path.join(this.d.dataDir, 'attachments');
    fs.mkdirSync(dir, { recursive: true });
    const get = db.prepare('select data from backup_files where id = ?');
    const put = db.prepare('update attachments set path = ?, mime = ?, size = ? where id = ?');
    for (const a of all(db, 'select id, name, mime from attachments where conversation_id in (select id from picked)')) {
      const data = (get.get(a.id) as Row | undefined)?.data as Uint8Array | undefined;
      let f: ReturnType<typeof readUpload> | undefined;
      try {
        f = data && readUpload(a.name, a.mime, Buffer.from(data));
      } catch {
        /* not something that can be attached: named in the message, but gone */
      }
      const file = path.join(dir, `${crypto.randomUUID()}.${f?.ext ?? 'txt'}`);
      if (f) {
        written.push(file);
        await fs.promises.writeFile(file, f.data);
      }
      put.run(file, f?.mime ?? 'text/plain', f?.data.length ?? 0, a.id);
    }
  }

  /** An agent only goes on in a folder that is here and that it may work in. */
  private checkFolders(db: Db): void {
    const chat = db.prepare("update conversations set mode = 'chat', working_dir = null where id = ?");
    const ok = new Map<string, boolean>();
    for (const c of all(db, "select id, working_dir from conversations where working_dir is not null or mode = 'agent'")) {
      const dir = String(c.working_dir ?? '');
      if (!ok.has(dir)) ok.set(dir, !!dir && this.d.allowed(dir));
      if (!ok.get(dir)) chat.run(c.id);
    }
  }

  /** Profiles that are here stay as they are. Others are added without a key, a sign-in or anything that was loosened. */
  private mapProfiles(profiles: Row[], accounts: Map<string, Row>): void {
    const { repo } = this.d;
    const moves = ['conversations.active_profile_id', 'messages.profile_id', 'agent_sessions.profile_id', 'usage_events.profile_id', 'projects.default_profile_id'].map((x) => {
      const [table, col] = x.split('.');
      return repo.db.prepare(`update b.${table} set ${col} = ? where ${col} = ?`);
    });
    for (const p of profiles) {
      const here = repo.listProfiles();
      if (here.some((x) => x.id === p.id)) continue;
      const providerId = p.provider_id as ProviderId;
      if (!PROVIDER_IDS.includes(providerId)) continue;
      const isolated = !!p.config_dir;
      const same = here.filter((x) => x.providerId === providerId && !!x.configDir === isolated);
      const name = String(p.display_name).slice(0, 80);
      const login = PROVIDERS[providerId].authType !== 'api_key' && !isolated;
      let to = same.find((x) => x.displayName === name) ?? (login ? same[0] : undefined);
      if (!to) {
        let settings = {};
        try {
          settings = cleanSettings({ ...JSON.parse(p.settings), apiEnabled: false, allowHeadless: false, agentApprovals: 'ask' });
        } catch {
          /* the defaults, then */
        }
        const account = accounts.get(p.account_id);
        to = createProfile(repo, this.d.profilesDir, { providerId, displayName: name || PROVIDERS[providerId].name, isolated: isolated && isCli(providerId), billingType: p.billing_type as BillingType, settings, accountName: account?.display_name, subscription: account?.subscription ?? undefined });
      }
      for (const m of moves) m.run(to.id, p.id);
    }
  }

  private mapProjects(): void {
    const { repo } = this.d;
    const byPath = new Map(repo.listProjects().map((p) => [p.path.toLowerCase(), p.id]));
    for (const p of all(repo.db, 'select * from b.projects')) {
      let id = byPath.get(String(p.path).toLowerCase());
      if (!id && this.d.allowed(String(p.path))) id = repo.createProject(String(p.name).slice(0, 80), String(p.path)).id;
      repo.db.prepare('update b.conversations set project_id = ? where project_id = ?').run(id ?? null, p.id);
    }
  }
}

function timeOf(name: string): number {
  const [, y, mo, d, h, mi, s, n] = /-(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)(?:-(\d+))?/.exec(name)!.map(Number);
  return new Date(y, mo - 1, d, h, mi, s, n || 0).getTime();
}

function readInfo(file: string): Record<string, string> {
  const db = openFile(file, true);
  try {
    return Object.fromEntries(all(db, 'select key, value from backup_info').map((r) => [r.key, String(r.value)]));
  } finally {
    db.close();
  }
}

const readFormat = (db: Db): string => String((db.prepare("select value from backup_info where key = 'format'").get() as Row | undefined)?.value ?? Infinity);

/** The page and the engine trust what is in the database: only rows they could have written themselves get in. */
function validate(db: Db): void {
  const bad = () => new BackupError(NOT_OURS);
  const one = (v: unknown, of: string[]) => {
    if (!of.includes(v as string)) throw bad();
  };
  for (const table of ['conversations', 'profiles', 'projects', 'checkpoints', ...OF_CONVERSATIONS]) {
    for (const r of db.prepare(`select id${OF_CONVERSATIONS.includes(table) ? ', conversation_id' : ''} from ${table}`).iterate() as Iterable<Row>) for (const v of Object.values(r)) if (!ID.test(String(v))) throw bad();
  }
  for (const c of db.prepare('select mode, title, source from conversations').iterate() as Iterable<Row>) {
    one(c.mode, ['chat', 'agent']);
    if (typeof c.title !== 'string' || typeof c.source !== 'string') throw bad();
  }
  for (const s of db.prepare('select mode, status from agent_sessions').iterate() as Iterable<Row>) {
    one(s.mode, ['chat', 'agent']);
    one(s.status, ['idle', 'running', 'closed', 'error']);
  }
  for (const t of db.prepare('select status from tasks').iterate() as Iterable<Row>) one(t.status, ['active', 'completed', 'failed', 'paused']);
  for (const m of db.prepare('select role, status, content, seq from messages').iterate() as Iterable<Row>) {
    one(m.role, ['user', 'assistant', 'system', 'event']);
    one(m.status, ['pending', 'streaming', 'complete', 'error', 'interrupted']);
    const blocks = JSON.parse(m.content);
    if (!Array.isArray(blocks) || blocks.some((b) => typeof b?.type !== 'string') || !Number.isInteger(m.seq)) throw bad();
  }
}
