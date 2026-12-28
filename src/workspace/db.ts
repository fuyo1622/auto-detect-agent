// The workspace database: one SQLite file (Node's built-in node:sqlite, no extra dependency) with numbered
// migrations. Settings, paired phones and session state of 0.4.0 stay in state.json and are not touched.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';

export type Db = DatabaseSyncType;

/**
 * Each entry upgrades the schema by one version, inside a transaction. Never edit a released entry: add a new one.
 * The version is kept in SQLite's user_version.
 */
export const MIGRATIONS: { version: number; name: string; sql: string }[] = [
  {
    version: 1,
    name: 'initial schema',
    sql: `
      create table accounts (
        id text primary key,
        provider_id text not null,
        display_name text not null,
        subscription text,
        created_at integer not null
      );
      create table profiles (
        id text primary key,
        provider_id text not null,
        account_id text references accounts(id) on delete set null,
        display_name text not null,
        service_id text not null,
        auth_type text not null,
        billing_type text not null,
        config_dir text,
        credential_ref text,
        settings text not null default '{}',
        enabled integer not null default 1,
        is_default integer not null default 0,
        created_at integer not null,
        updated_at integer not null
      );
      create table projects (
        id text primary key,
        name text not null,
        path text not null unique,
        default_profile_id text,
        created_at integer not null,
        last_used_at integer
      );
      create table conversations (
        id text primary key,
        title text not null,
        project_id text references projects(id) on delete set null,
        mode text not null default 'chat',
        active_profile_id text,
        model text,
        working_dir text,
        pinned integer not null default 0,
        archived integer not null default 0,
        source text not null default 'native',
        created_at integer not null,
        updated_at integer not null
      );
      create index conversations_updated on conversations(updated_at desc);
      create table messages (
        id text primary key,
        conversation_id text not null references conversations(id) on delete cascade,
        seq integer not null,
        role text not null,
        provider_id text,
        profile_id text,
        model text,
        session_id text,
        content text not null,
        status text not null,
        error text,
        usage text,
        created_at integer not null,
        updated_at integer not null,
        unique (conversation_id, seq)
      );
      create table agent_sessions (
        id text primary key,
        conversation_id text not null references conversations(id) on delete cascade,
        profile_id text not null,
        provider_id text not null,
        native_session_id text,
        runtime_id text,
        working_dir text,
        mode text not null,
        status text not null,
        capabilities text not null default '{}',
        seed_context text,
        seed_sent integer not null default 0,
        start_seq integer not null default 0,
        created_at integer not null,
        updated_at integer not null
      );
      create index agent_sessions_conv on agent_sessions(conversation_id);
      create table tasks (
        id text primary key,
        conversation_id text not null unique references conversations(id) on delete cascade,
        objective text not null,
        status text not null,
        created_at integer not null,
        updated_at integer not null
      );
      create table checkpoints (
        id text primary key,
        task_id text not null references tasks(id) on delete cascade,
        data text not null,
        created_at integer not null
      );
      create index checkpoints_task on checkpoints(task_id, created_at);
      create table usage_events (
        id integer primary key autoincrement,
        profile_id text not null,
        conversation_id text,
        model text,
        billing_type text,
        input_tokens integer,
        output_tokens integer,
        cached_tokens integer,
        cost_usd real,
        cost_source text,
        at integer not null
      );
      create index usage_profile_at on usage_events(profile_id, at);
      create table rate_limits (
        profile_id text primary key,
        data text not null,
        updated_at integer not null
      );
      create table settings (
        key text primary key,
        value text not null
      );
    `,
  },
  {
    version: 2,
    name: 'permission log and attachments',
    sql: `
      create table permission_log (
        id text primary key,
        conversation_id text,
        profile_id text,
        kind text not null,
        summary text not null,
        decision text,
        decided_by text,
        created_at integer not null,
        decided_at integer
      );
      create table attachments (
        id text primary key,
        conversation_id text references conversations(id) on delete cascade,
        name text not null,
        mime text not null,
        size integer not null,
        path text not null,
        created_at integer not null
      );
    `,
  },
  {
    // The rows of this database belong to one host (settings.hostId); other hosts' data stays in their own databases.
    version: 3,
    name: 'hosts, repeated requests, audit log and pinned requirements',
    sql: `
      create table hosts (
        id text primary key,
        display_name text not null,
        type text not null check (type in ('local', 'remote')),
        endpoint text,
        credential_ref text,
        public_key text,
        platform text,
        app_version text,
        protocol_version integer,
        capabilities text not null default '[]',
        last_seen_at integer,
        created_at integer not null,
        updated_at integer not null
      );
      create table request_log (
        actor text not null,
        id text not null,
        op text not null,
        state text not null,
        http_status integer,
        result text,
        created_at integer not null,
        finished_at integer,
        primary key (actor, id)
      );
      create index request_log_at on request_log(created_at);
      create table audit_log (
        id integer primary key autoincrement,
        at integer not null,
        actor_id text,
        actor_name text not null,
        actor_kind text not null,
        action text not null,
        target text,
        outcome text not null
      );
      create table pins (
        id text primary key,
        conversation_id text not null references conversations(id) on delete cascade,
        text text not null,
        message_id text,
        created_at integer not null
      );
      create index pins_conv on pins(conversation_id, created_at);
    `,
  },
  {
    version: 4,
    name: 'thinking level, apart from the model',
    sql: `
      alter table conversations add column effort text;
      alter table messages add column effort text;
    `,
  },
  {
    // A message that belongs to another version of its conversation ("aside" names it) is not shown.
    version: 5,
    name: 'versions of a conversation, and files that can be put back',
    sql: `
      alter table messages add column native_ref text;
      alter table messages add column aside text;
      create index messages_aside on messages(aside) where aside is not null;
      create table versions (
        id text primary key,
        conversation_id text not null references conversations(id) on delete cascade,
        anchor_id text not null,
        created_at integer not null
      );
      create index versions_anchor on versions(anchor_id);
      alter table agent_sessions add column fork_at text;
      create table file_changes (
        id text primary key,
        conversation_id text not null references conversations(id) on delete cascade,
        message_id text not null,
        folder text not null,
        files text not null,
        created_at integer not null
      );
      create index file_changes_conv on file_changes(conversation_id, created_at);
    `,
  },
];

export const SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;

export class NewerDatabaseError extends Error {
  constructor(found: number) {
    super(`The workspace database is from a newer Agent Monitor (schema ${found}, this copy knows ${SCHEMA_VERSION}). It was left untouched.`);
  }
}

let sqlite: typeof import('node:sqlite') | undefined;

/** Loads node:sqlite on first use, without its one-time "experimental" console warning. */
function loadSqlite(): typeof import('node:sqlite') {
  if (sqlite) return sqlite;
  const emit = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    if (String(warning instanceof Error ? warning.message : warning).includes('SQLite is an experimental')) return;
    return (emit as (...a: unknown[]) => void).call(process, warning, ...rest);
  }) as typeof process.emitWarning;
  try {
    sqlite = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  } finally {
    process.emitWarning = emit;
  }
  return sqlite;
}

export function userVersion(db: Db): number {
  return Number((db.prepare('pragma user_version').get() as { user_version: number }).user_version);
}

/** For files that are thrown away if something goes wrong: SQLite then doesn't wait for the disk after each step. */
export const SCRATCH = 'pragma journal_mode = memory; pragma synchronous = off;';

/** Opens a database file as it is: no upgrade, and nothing is created next to it. */
export function openFile(file: string, readOnly = false): Db {
  return new (loadSqlite().DatabaseSync)(file, { readOnly });
}

/**
 * Opens (or creates) the database and brings it to the current schema. Before upgrading an existing file, a copy
 * is kept next to it (workspace.db.bak-v<old>), so an upgrade can never silently lose data. `scratch`: the file is
 * a copy itself.
 */
export function openDb(file: string, migrations = MIGRATIONS, scratch = false): Db {
  const { DatabaseSync } = loadSqlite();
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const existed = file !== ':memory:' && fs.existsSync(file) && fs.statSync(file).size > 0;
  const db = new DatabaseSync(file);
  db.exec(`${scratch ? SCRATCH : 'pragma journal_mode = wal;'} pragma foreign_keys = on; pragma busy_timeout = 3000;`);
  const latest = migrations[migrations.length - 1]?.version ?? 0;
  const current = userVersion(db);
  if (current > latest) {
    db.close();
    throw new NewerDatabaseError(current);
  }
  if (current < latest && existed && !scratch) {
    // Consistent copy of the live file, including what is still in the WAL.
    const backup = `${file}.bak-v${current}`;
    try {
      db.exec(`vacuum into '${backup.replace(/'/g, "''")}'`);
    } catch {
      /* an old copy with that name already exists: keep it, it is the older one */
    }
  }
  for (const m of migrations) {
    if (m.version <= current) continue;
    db.exec('begin immediate');
    try {
      db.exec(m.sql);
      db.exec(`pragma user_version = ${m.version}`);
      db.exec('commit');
    } catch (e) {
      db.exec('rollback');
      db.close();
      throw new Error(`Workspace database migration ${m.version} (${m.name}) failed: ${(e as Error).message}`);
    }
  }
  return db;
}
