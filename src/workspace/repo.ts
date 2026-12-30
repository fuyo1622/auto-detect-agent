// All reads and writes of the workspace database. Rows are mapped to the types in types.ts here and nowhere else.
import crypto from 'node:crypto';
import type { HostRow } from '../hosts/types.ts';
import type { Db } from './db.ts';
import type {
  Account,
  AgentSession,
  Checkpoint,
  ContentBlock,
  Conversation,
  Message,
  MessageStatus,
  Mode,
  Pin,
  Profile,
  ProfileSettings,
  Project,
  ProviderId,
  RateLimitSnapshot,
  Role,
  SessionStatus,
  Task,
  TaskStatus,
  TokenUsage,
  Version,
} from './types.ts';

type Row = Record<string, any>;

export const newId = (): string => crypto.randomUUID();

const json = <T>(s: unknown, fallback: T): T => {
  if (typeof s !== 'string' || !s) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
};
const opt = <T>(v: T | null | undefined): T | undefined => (v === null ? undefined : v);

function toProfile(r: Row): Profile {
  return {
    id: r.id,
    providerId: r.provider_id,
    accountId: opt(r.account_id),
    displayName: r.display_name,
    serviceId: r.service_id,
    authType: r.auth_type,
    billingType: r.billing_type,
    configDir: opt(r.config_dir),
    credentialRef: opt(r.credential_ref),
    settings: json<ProfileSettings>(r.settings, {}),
    enabled: !!r.enabled,
    isDefault: !!r.is_default,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function toHost(r: Row): HostRow {
  return {
    id: r.id,
    displayName: r.display_name,
    type: r.type,
    endpoint: opt(r.endpoint),
    credentialRef: opt(r.credential_ref),
    publicKey: opt(r.public_key),
    platform: opt(r.platform),
    appVersion: opt(r.app_version),
    protocolVersion: opt(r.protocol_version),
    capabilities: json<string[]>(r.capabilities, []),
    lastSeenAt: opt(r.last_seen_at),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function toConversation(r: Row): Conversation {
  return {
    id: r.id,
    title: r.title,
    projectId: opt(r.project_id),
    mode: r.mode,
    activeProfileId: opt(r.active_profile_id),
    model: opt(r.model),
    effort: opt(r.effort),
    workingDir: opt(r.working_dir),
    pinned: !!r.pinned,
    archived: !!r.archived,
    source: r.source,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function toMessage(r: Row): Message {
  return {
    id: r.id,
    conversationId: r.conversation_id,
    seq: r.seq,
    role: r.role,
    providerId: opt(r.provider_id),
    profileId: opt(r.profile_id),
    model: opt(r.model),
    effort: opt(r.effort),
    sessionId: opt(r.session_id),
    content: json<ContentBlock[]>(r.content, []),
    status: r.status,
    error: opt(r.error),
    usage: json<TokenUsage | undefined>(r.usage, undefined),
    nativeRef: opt(r.native_ref),
    versions: r.versions || undefined,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** With the number of other versions from that message on. */
const MESSAGES = 'select m.*, (select count(*) from versions v where v.anchor_id = m.id) as versions from messages m';

/** A file before (`b`) and after (`a`) a change: the ids of its contents, missing where there was no file. */
export interface StoredChange {
  p: string;
  b?: string;
  a?: string;
}

export interface FileChanges {
  id: string;
  conversationId: string;
  messageId: string;
  folder: string;
  files: StoredChange[];
  createdAt: number;
}

const toFileChanges = (r: Row): FileChanges => ({ id: r.id, conversationId: r.conversation_id, messageId: r.message_id, folder: r.folder, files: json<StoredChange[]>(r.files, []), createdAt: r.created_at });

function toSession(r: Row): AgentSession {
  return {
    id: r.id,
    conversationId: r.conversation_id,
    profileId: r.profile_id,
    providerId: r.provider_id,
    nativeSessionId: opt(r.native_session_id),
    runtimeId: opt(r.runtime_id),
    workingDir: opt(r.working_dir),
    mode: r.mode,
    status: r.status,
    capabilities: json(r.capabilities, {}),
    seedContext: opt(r.seed_context),
    seedSent: !!r.seed_sent,
    startSeq: r.start_seq,
    forkAt: opt(r.fork_at),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

const PROFILE_SETTING_KEYS: (keyof ProfileSettings)[] = [
  'baseUrl', 'defaultModel', 'models', 'apiEnabled', 'dailyBudgetUsd', 'monthlyBudgetUsd', 'pricing', 'allowHeadless', 'serverFallback', 'agentApprovals', 'contextTokens',
];

const MODEL_ID = /^[\w.:/@[\]-]{1,100}$/;
const money = (v: unknown, max: number) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max ? v : undefined);

/** Only known, well-formed settings are stored (and never a secret: keys live in the secret store). */
export function cleanSettings(s: Record<string, unknown> | undefined): ProfileSettings {
  const out: ProfileSettings = {};
  if (!s || typeof s !== 'object') return out;
  for (const k of PROFILE_SETTING_KEYS) {
    const v = s[k];
    if (v === undefined || v === null || v === '') continue;
    switch (k) {
      case 'baseUrl':
        if (typeof v === 'string' && v.length <= 300 && /^https?:\/\/[^\s]+$/.test(v)) out.baseUrl = v.trim();
        break;
      case 'defaultModel':
        if (typeof v === 'string' && MODEL_ID.test(v)) out.defaultModel = v;
        break;
      case 'models':
        if (Array.isArray(v)) out.models = [...new Set(v.filter((m): m is string => typeof m === 'string' && MODEL_ID.test(m)))].slice(0, 50);
        break;
      case 'agentApprovals':
        if (v === 'ask' || v === 'auto') out.agentApprovals = v;
        break;
      case 'apiEnabled':
      case 'allowHeadless':
      case 'serverFallback':
        if (typeof v === 'boolean') out[k] = v;
        break;
      case 'dailyBudgetUsd':
      case 'monthlyBudgetUsd': {
        const n = money(v, 100_000);
        if (n !== undefined) out[k] = n;
        break;
      }
      case 'contextTokens':
        if (typeof v === 'number' && Number.isInteger(v) && v >= 2048 && v <= 2_000_000) out.contextTokens = v;
        break;
      case 'pricing':
        if (typeof v === 'object' && !Array.isArray(v)) {
          const pr: Record<string, { input: number; output: number }> = {};
          for (const [model, p] of Object.entries(v as Record<string, any>).slice(0, 100)) {
            const input = money(p?.input, 10_000);
            const output = money(p?.output, 10_000);
            if (MODEL_ID.test(model) && input !== undefined && output !== undefined) pr[model] = { input, output };
          }
          out.pricing = pr;
        }
        break;
    }
  }
  return out;
}

export class Repo {
  readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  /** Runs fn in a transaction; inside another one it simply joins it. */
  tx<T>(fn: () => T): T {
    if (this.db.isTransaction) return fn();
    this.db.exec('begin');
    try {
      const out = fn();
      this.db.exec('commit');
      return out;
    } catch (e) {
      this.db.exec('rollback');
      throw e;
    }
  }

  // ------------------------------------------------------------------ settings

  getSetting<T>(key: string, fallback: T): T {
    const r = this.db.prepare('select value from settings where key = ?').get(key) as Row | undefined;
    return r ? json<T>(r.value, fallback) : fallback;
  }

  setSetting(key: string, value: unknown): void {
    this.db.prepare('insert into settings(key, value) values (?, ?) on conflict(key) do update set value = excluded.value').run(key, JSON.stringify(value));
  }

  // ------------------------------------------------------------------ accounts and profiles

  createAccount(a: Omit<Account, 'id' | 'createdAt'>): Account {
    const acc: Account = { ...a, id: newId(), createdAt: Date.now() };
    this.db
      .prepare('insert into accounts(id, provider_id, display_name, subscription, created_at) values (?, ?, ?, ?, ?)')
      .run(acc.id, acc.providerId, acc.displayName, acc.subscription ?? null, acc.createdAt);
    return acc;
  }

  listAccounts(): Account[] {
    return (this.db.prepare('select * from accounts order by created_at').all() as Row[]).map((r) => ({
      id: r.id,
      providerId: r.provider_id,
      displayName: r.display_name,
      subscription: opt(r.subscription),
      createdAt: r.created_at,
    }));
  }

  createProfile(p: Omit<Profile, 'id' | 'createdAt' | 'updatedAt' | 'isDefault'> & { id?: string; isDefault?: boolean }): Profile {
    const now = Date.now();
    const profile: Profile = { ...p, id: p.id ?? newId(), settings: cleanSettings(p.settings as Record<string, unknown>), isDefault: !!p.isDefault, createdAt: now, updatedAt: now };
    this.db
      .prepare(
        `insert into profiles(id, provider_id, account_id, display_name, service_id, auth_type, billing_type, config_dir, credential_ref,
          settings, enabled, is_default, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        profile.id, profile.providerId, profile.accountId ?? null, profile.displayName, profile.serviceId, profile.authType, profile.billingType,
        profile.configDir ?? null, profile.credentialRef ?? null, JSON.stringify(profile.settings), profile.enabled ? 1 : 0, profile.isDefault ? 1 : 0, now, now,
      );
    if (profile.isDefault) this.setDefaultProfile(profile.id);
    return profile;
  }

  getProfile(id: string | undefined): Profile | undefined {
    if (!id) return undefined;
    const r = this.db.prepare('select * from profiles where id = ?').get(id) as Row | undefined;
    return r ? toProfile(r) : undefined;
  }

  listProfiles(): Profile[] {
    return (this.db.prepare('select * from profiles order by is_default desc, provider_id, created_at').all() as Row[]).map(toProfile);
  }

  updateProfile(id: string, patch: Partial<Pick<Profile, 'displayName' | 'enabled' | 'settings' | 'credentialRef' | 'accountId' | 'billingType'>>): Profile | undefined {
    const p = this.getProfile(id);
    if (!p) return undefined;
    const next: Profile = { ...p, ...patch, settings: patch.settings ? cleanSettings(patch.settings as Record<string, unknown>) : p.settings, updatedAt: Date.now() };
    this.db
      .prepare('update profiles set display_name = ?, enabled = ?, settings = ?, credential_ref = ?, account_id = ?, billing_type = ?, updated_at = ? where id = ?')
      .run(next.displayName, next.enabled ? 1 : 0, JSON.stringify(next.settings), next.credentialRef ?? null, next.accountId ?? null, next.billingType, next.updatedAt, id);
    return next;
  }

  /** One default per provider. */
  setDefaultProfile(id: string): void {
    const p = this.getProfile(id);
    if (!p) return;
    this.tx(() => {
      this.db.prepare('update profiles set is_default = 0 where provider_id = ?').run(p.providerId);
      this.db.prepare('update profiles set is_default = 1 where id = ?').run(id);
    });
  }

  deleteProfile(id: string): boolean {
    return this.db.prepare('delete from profiles where id = ?').run(id).changes > 0;
  }

  // ------------------------------------------------------------------ projects

  createProject(name: string, p: string): Project {
    const existing = this.db.prepare('select * from projects where lower(path) = lower(?)').get(p) as Row | undefined;
    if (existing) return this.toProject(existing);
    const proj: Project = { id: newId(), name, path: p, createdAt: Date.now() };
    this.db.prepare('insert into projects(id, name, path, created_at) values (?, ?, ?, ?)').run(proj.id, proj.name, proj.path, proj.createdAt);
    return proj;
  }

  private toProject(r: Row): Project {
    return { id: r.id, name: r.name, path: r.path, defaultProfileId: opt(r.default_profile_id), createdAt: r.created_at, lastUsedAt: opt(r.last_used_at) };
  }

  listProjects(): Project[] {
    return (this.db.prepare('select * from projects order by coalesce(last_used_at, created_at) desc').all() as Row[]).map((r) => this.toProject(r));
  }

  getProject(id: string | undefined): Project | undefined {
    if (!id) return undefined;
    const r = this.db.prepare('select * from projects where id = ?').get(id) as Row | undefined;
    return r ? this.toProject(r) : undefined;
  }

  updateProject(id: string, patch: { defaultProfileId?: string | null; name?: string; touched?: boolean }): void {
    const p = this.getProject(id);
    if (!p) return;
    this.db
      .prepare('update projects set name = ?, default_profile_id = ?, last_used_at = ? where id = ?')
      .run(patch.name ?? p.name, patch.defaultProfileId === undefined ? (p.defaultProfileId ?? null) : patch.defaultProfileId, patch.touched ? Date.now() : (p.lastUsedAt ?? null), id);
  }

  deleteProject(id: string): boolean {
    return this.db.prepare('delete from projects where id = ?').run(id).changes > 0;
  }

  // ------------------------------------------------------------------ conversations

  createConversation(c: Partial<Omit<Conversation, 'id' | 'createdAt' | 'updatedAt'>> & { createdAt?: number }): Conversation {
    const now = Date.now();
    const conv: Conversation = {
      id: newId(),
      title: c.title?.trim() || 'New conversation',
      projectId: c.projectId,
      mode: c.mode ?? 'chat',
      activeProfileId: c.activeProfileId,
      model: c.model,
      effort: c.effort,
      workingDir: c.workingDir,
      pinned: !!c.pinned,
      archived: !!c.archived,
      source: c.source ?? 'native',
      createdAt: c.createdAt ?? now,
      updatedAt: c.createdAt ?? now,
    };
    this.db
      .prepare(
        `insert into conversations(id, title, project_id, mode, active_profile_id, model, effort, working_dir, pinned, archived, source, created_at, updated_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(conv.id, conv.title, conv.projectId ?? null, conv.mode, conv.activeProfileId ?? null, conv.model ?? null, conv.effort ?? null, conv.workingDir ?? null, conv.pinned ? 1 : 0, conv.archived ? 1 : 0, conv.source, conv.createdAt, conv.updatedAt);
    return conv;
  }

  getConversation(id: string | undefined): Conversation | undefined {
    if (!id) return undefined;
    const r = this.db.prepare('select * from conversations where id = ?').get(id) as Row | undefined;
    return r ? toConversation(r) : undefined;
  }

  /** Newest first. `query` matches the title or any message text. */
  listConversations(opts: { query?: string; projectId?: string; archived?: boolean; limit?: number } = {}): Conversation[] {
    const where: string[] = ['archived = ?'];
    const args: (string | number)[] = [opts.archived ? 1 : 0];
    if (opts.projectId) {
      where.push('project_id = ?');
      args.push(opts.projectId);
    }
    const q = opts.query?.trim();
    if (q) {
      const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      where.push(`(title like ? escape '\\' or id in (select conversation_id from messages where aside is null and content like ? escape '\\'))`);
      args.push(like, like);
    }
    const limit = Math.min(Math.max(opts.limit ?? 200, 1), 500);
    const rows = this.db.prepare(`select * from conversations where ${where.join(' and ')} order by pinned desc, updated_at desc limit ${limit}`).all(...args) as Row[];
    return rows.map(toConversation);
  }

  updateConversation(id: string, patch: Partial<Pick<Conversation, 'title' | 'mode' | 'activeProfileId' | 'model' | 'effort' | 'workingDir' | 'pinned' | 'archived' | 'projectId'>>): Conversation | undefined {
    const c = this.getConversation(id);
    if (!c) return undefined;
    const n = { ...c, ...patch, updatedAt: Date.now() };
    this.db
      .prepare('update conversations set title = ?, mode = ?, active_profile_id = ?, model = ?, effort = ?, working_dir = ?, pinned = ?, archived = ?, project_id = ?, updated_at = ? where id = ?')
      .run(n.title, n.mode, n.activeProfileId ?? null, n.model ?? null, n.effort ?? null, n.workingDir ?? null, n.pinned ? 1 : 0, n.archived ? 1 : 0, n.projectId ?? null, n.updatedAt, id);
    return n;
  }

  touchConversation(id: string): void {
    this.db.prepare('update conversations set updated_at = ? where id = ?').run(Date.now(), id);
  }

  deleteConversation(id: string): boolean {
    // The remembered answers of its requests hold message text.
    this.db.prepare("update request_log set result = null where state = 'done' and instr(result, ?) > 0").run(id);
    return this.db.prepare('delete from conversations where id = ?').run(id).changes > 0;
  }

  // ------------------------------------------------------------------ messages

  /** Appends a message at the next position of its conversation. */
  addMessage(m: { conversationId: string; role: Role; content: ContentBlock[]; status?: MessageStatus; providerId?: ProviderId; profileId?: string; model?: string; effort?: string; sessionId?: string; createdAt?: number }): Message {
    const now = m.createdAt ?? Date.now();
    const seqRow = this.db.prepare('select coalesce(max(seq), 0) + 1 as next from messages where conversation_id = ?').get(m.conversationId) as Row;
    const msg: Message = {
      id: newId(),
      conversationId: m.conversationId,
      seq: Number(seqRow.next),
      role: m.role,
      providerId: m.providerId,
      profileId: m.profileId,
      model: m.model,
      effort: m.effort,
      sessionId: m.sessionId,
      content: m.content,
      status: m.status ?? 'complete',
      createdAt: now,
      updatedAt: now,
    };
    this.db
      .prepare(
        `insert into messages(id, conversation_id, seq, role, provider_id, profile_id, model, effort, session_id, content, status, created_at, updated_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(msg.id, msg.conversationId, msg.seq, msg.role, msg.providerId ?? null, msg.profileId ?? null, msg.model ?? null, msg.effort ?? null, msg.sessionId ?? null, JSON.stringify(msg.content), msg.status, now, now);
    if (!m.createdAt) this.touchConversation(m.conversationId);
    return msg;
  }

  updateMessage(id: string, patch: Partial<Pick<Message, 'content' | 'status' | 'error' | 'usage' | 'model' | 'effort' | 'sessionId' | 'nativeRef'>>): void {
    const sets: string[] = [];
    const args: (string | number | null)[] = [];
    if (patch.content !== undefined) sets.push('content = ?'), args.push(JSON.stringify(patch.content));
    if (patch.status !== undefined) sets.push('status = ?'), args.push(patch.status);
    if (patch.error !== undefined) sets.push('error = ?'), args.push(patch.error);
    if (patch.usage !== undefined) sets.push('usage = ?'), args.push(JSON.stringify(patch.usage));
    if (patch.model !== undefined) sets.push('model = ?'), args.push(patch.model);
    if (patch.effort !== undefined) sets.push('effort = ?'), args.push(patch.effort);
    if (patch.sessionId !== undefined) sets.push('session_id = ?'), args.push(patch.sessionId);
    if (patch.nativeRef !== undefined) sets.push('native_ref = ?'), args.push(patch.nativeRef);
    if (!sets.length) return;
    sets.push('updated_at = ?');
    args.push(Date.now(), id);
    this.db.prepare(`update messages set ${sets.join(', ')} where id = ?`).run(...args);
  }

  getMessage(id: string): Message | undefined {
    const r = this.db.prepare(`${MESSAGES} where m.id = ?`).get(id) as Row | undefined;
    return r ? toMessage(r) : undefined;
  }

  listMessages(conversationId: string): Message[] {
    return (this.db.prepare(`${MESSAGES} where m.conversation_id = ? and m.aside is null order by m.seq`).all(conversationId) as Row[]).map(toMessage);
  }

  // ------------------------------------------------------------------ other versions of a conversation

  /** Takes messages out of the conversation, as one version that `anchorId` (the first message now there instead) leads to. */
  setAside(conversationId: string, ids: string[], anchorId: string): void {
    if (!ids.length) return;
    const version = newId();
    this.db.prepare('insert into versions(id, conversation_id, anchor_id, created_at) values (?, ?, ?, ?)').run(version, conversationId, anchorId, Date.now());
    const put = this.db.prepare('update messages set aside = ? where id = ? and conversation_id = ? and aside is null');
    for (const id of ids) put.run(version, id, conversationId);
    // The versions its first message led to stay in reach.
    this.db.prepare('update versions set anchor_id = ? where anchor_id = ?').run(anchorId, ids[0]);
  }

  /** Oldest first. */
  listVersions(conversationId: string, anchorId: string): Version[] {
    const rows = this.db.prepare('select * from versions where anchor_id = ? and conversation_id = ? order by created_at, rowid').all(anchorId, conversationId) as Row[];
    return rows.map((v) => ({ id: v.id, createdAt: v.created_at, messages: (this.db.prepare(`${MESSAGES} where m.aside = ? order by m.seq`).all(v.id) as Row[]).map(toMessage) }));
  }

  /** Brings a version back: `now`, what is there instead, becomes a version itself. */
  bringBack(conversationId: string, version: Version, now: string[]): void {
    this.tx(() => {
      this.db.prepare('update messages set aside = null where aside = ?').run(version.id);
      this.db.prepare('delete from versions where id = ?').run(version.id);
      this.setAside(conversationId, now, version.messages[0].id);
    });
  }

  // ------------------------------------------------------------------ files that can be put back

  addFileChanges(c: Omit<FileChanges, 'id' | 'createdAt'>): FileChanges {
    const out: FileChanges = { ...c, id: newId(), createdAt: Date.now() };
    this.db.prepare('insert into file_changes(id, conversation_id, message_id, folder, files, created_at) values (?, ?, ?, ?, ?, ?)').run(out.id, out.conversationId, out.messageId, out.folder, JSON.stringify(out.files), out.createdAt);
    return out;
  }

  getFileChanges(conversationId: string, id: string): FileChanges | undefined {
    const r = this.db.prepare('select * from file_changes where id = ? and conversation_id = ?').get(id, conversationId) as Row | undefined;
    return r && toFileChanges(r);
  }

  /** Oldest first. */
  listFileChanges(conversationId: string): FileChanges[] {
    return (this.db.prepare('select * from file_changes where conversation_id = ? order by created_at, rowid').all(conversationId) as Row[]).map(toFileChanges);
  }

  /** What is still needed of the kept files: per folder, the ids of the contents. */
  keptFiles(): Map<string, Set<string>> {
    const out = new Map<string, Set<string>>();
    for (const r of this.db.prepare('select folder, files from file_changes').all() as Row[]) {
      const ids = out.get(r.folder) ?? new Set<string>();
      for (const f of json<StoredChange[]>(r.files, [])) for (const id of [f.b, f.a]) if (id) ids.add(id);
      out.set(r.folder, ids);
    }
    return out;
  }

  dropFileChanges(before: number): number {
    return Number(this.db.prepare('delete from file_changes where created_at < ?').run(before).changes);
  }

  /** Messages left "streaming" by a crash or a closed app: they will never finish. */
  recoverInterrupted(): number {
    const now = Date.now();
    const rows = this.db.prepare("select * from messages where status in ('streaming', 'pending')").all() as Row[];
    for (const r of rows) {
      const m = toMessage(r);
      const content = m.content.map((b) =>
        (b.type === 'permission' || b.type === 'question') && b.state === 'pending' ? { ...b, state: 'expired' as const } : b.type === 'tool_call' && b.status === 'running' ? { ...b, status: 'failed' as const } : b,
      );
      content.push({ type: 'notice', text: 'Agent Monitor stopped before this reply finished. What arrived before that is kept.' });
      this.db.prepare("update messages set status = 'interrupted', content = ?, updated_at = ? where id = ?").run(JSON.stringify(content), now, m.id);
    }
    this.db.prepare("update agent_sessions set status = 'idle', updated_at = ? where status = 'running'").run(now);
    return rows.length;
  }

  // ------------------------------------------------------------------ sessions

  createSession(s: Omit<AgentSession, 'id' | 'createdAt' | 'updatedAt' | 'seedSent' | 'status' | 'capabilities'> & Partial<Pick<AgentSession, 'status' | 'capabilities'>>): AgentSession {
    const now = Date.now();
    const sess: AgentSession = { ...s, id: newId(), status: s.status ?? 'idle', capabilities: s.capabilities ?? {}, seedSent: false, createdAt: now, updatedAt: now };
    this.db
      .prepare(
        `insert into agent_sessions(id, conversation_id, profile_id, provider_id, native_session_id, runtime_id, working_dir, mode, status, capabilities,
          seed_context, seed_sent, start_seq, fork_at, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
      )
      .run(
        sess.id, sess.conversationId, sess.profileId, sess.providerId, sess.nativeSessionId ?? null, sess.runtimeId ?? null, sess.workingDir ?? null,
        sess.mode, sess.status, JSON.stringify(sess.capabilities), sess.seedContext ?? null, sess.startSeq, sess.forkAt ?? null, now, now,
      );
    return sess;
  }

  getSession(id: string | undefined): AgentSession | undefined {
    if (!id) return undefined;
    const r = this.db.prepare('select * from agent_sessions where id = ?').get(id) as Row | undefined;
    return r ? toSession(r) : undefined;
  }

  listSessions(conversationId: string): AgentSession[] {
    return (this.db.prepare('select * from agent_sessions where conversation_id = ? order by created_at').all(conversationId) as Row[]).map(toSession);
  }

  /** The session a conversation currently talks to (the newest open one). */
  currentSession(conversationId: string): AgentSession | undefined {
    const r = this.db.prepare("select * from agent_sessions where conversation_id = ? and status != 'closed' order by created_at desc limit 1").get(conversationId) as Row | undefined;
    return r ? toSession(r) : undefined;
  }

  activeSessions(): AgentSession[] {
    return (this.db.prepare("select * from agent_sessions where status = 'running' order by updated_at desc").all() as Row[]).map(toSession);
  }

  updateSession(id: string, patch: Partial<Pick<AgentSession, 'nativeSessionId' | 'status' | 'workingDir' | 'mode' | 'runtimeId' | 'seedSent' | 'capabilities' | 'forkAt'>>): void {
    const s = this.getSession(id);
    if (!s) return;
    const n = { ...s, ...patch };
    this.db
      .prepare('update agent_sessions set native_session_id = ?, status = ?, working_dir = ?, mode = ?, runtime_id = ?, seed_sent = ?, capabilities = ?, fork_at = ?, updated_at = ? where id = ?')
      .run(n.nativeSessionId ?? null, n.status, n.workingDir ?? null, n.mode, n.runtimeId ?? null, n.seedSent ? 1 : 0, JSON.stringify(n.capabilities), n.forkAt ?? null, Date.now(), id);
  }

  /** Everything in the native session up to this moment is in the conversation (AgentSession.updatedAt). */
  sessionSeen(id: string, at: number): void {
    this.db.prepare('update agent_sessions set updated_at = ? where id = ?').run(at, id);
  }

  closeSessions(conversationId: string): void {
    this.db.prepare("update agent_sessions set status = 'closed', updated_at = ? where conversation_id = ? and status != 'closed'").run(Date.now(), conversationId);
  }

  // ------------------------------------------------------------------ tasks and checkpoints

  getTask(conversationId: string): Task | undefined {
    const r = this.db.prepare('select * from tasks where conversation_id = ?').get(conversationId) as Row | undefined;
    return r ? { id: r.id, conversationId: r.conversation_id, objective: r.objective, status: r.status, createdAt: r.created_at, updatedAt: r.updated_at } : undefined;
  }

  upsertTask(conversationId: string, objective: string, status: TaskStatus = 'active'): Task {
    const t = this.getTask(conversationId);
    const now = Date.now();
    if (t) {
      this.db.prepare('update tasks set objective = ?, status = ?, updated_at = ? where id = ?').run(objective, status, now, t.id);
      return { ...t, objective, status, updatedAt: now };
    }
    const task: Task = { id: newId(), conversationId, objective, status, createdAt: now, updatedAt: now };
    this.db.prepare('insert into tasks(id, conversation_id, objective, status, created_at, updated_at) values (?, ?, ?, ?, ?, ?)').run(task.id, conversationId, objective, status, now, now);
    return task;
  }

  /** Checkpoints are append-only; the newest 20 of a task are kept. */
  addCheckpoint(taskId: string, data: Checkpoint): string {
    const id = newId();
    this.db.prepare('insert into checkpoints(id, task_id, data, created_at) values (?, ?, ?, ?)').run(id, taskId, JSON.stringify(data), Date.now());
    this.db
      .prepare('delete from checkpoints where task_id = ? and id not in (select id from checkpoints where task_id = ? order by created_at desc, rowid desc limit 20)')
      .run(taskId, taskId);
    return id;
  }

  latestCheckpoint(taskId: string): { id: string; data: Checkpoint; createdAt: number } | undefined {
    const r = this.db.prepare('select * from checkpoints where task_id = ? order by created_at desc, rowid desc limit 1').get(taskId) as Row | undefined;
    return r ? { id: r.id, data: json<Checkpoint>(r.data, {} as Checkpoint), createdAt: r.created_at } : undefined;
  }

  // ------------------------------------------------------------------ usage

  addUsage(e: { profileId: string; conversationId?: string; model?: string; billingType: string; usage: TokenUsage; at?: number }): void {
    this.db
      .prepare('insert into usage_events(profile_id, conversation_id, model, billing_type, input_tokens, output_tokens, cached_tokens, cost_usd, cost_source, at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(
        e.profileId, e.conversationId ?? null, e.model ?? null, e.billingType, e.usage.inputTokens ?? null, e.usage.outputTokens ?? null, e.usage.cachedTokens ?? null,
        e.usage.costUsd ?? null, e.usage.costSource ?? null, e.at ?? Date.now(),
      );
  }

  /** Totals since `since` (Unix ms). costUsd counts only events whose cost is known; unknownCost counts the rest. */
  usageSince(profileId: string, since: number): { inputTokens: number; outputTokens: number; costUsd: number; events: number; unknownCost: number } {
    const r = this.db
      .prepare(
        `select coalesce(sum(input_tokens), 0) as i, coalesce(sum(output_tokens), 0) as o, coalesce(sum(cost_usd), 0) as c, count(*) as n,
          sum(case when cost_usd is null then 1 else 0 end) as u from usage_events where profile_id = ? and at >= ?`,
      )
      .get(profileId, since) as Row;
    return { inputTokens: Number(r.i), outputTokens: Number(r.o), costUsd: Number(r.c), events: Number(r.n), unknownCost: Number(r.u ?? 0) };
  }

  setRateLimits(profileId: string, snap: RateLimitSnapshot): void {
    this.db
      .prepare('insert into rate_limits(profile_id, data, updated_at) values (?, ?, ?) on conflict(profile_id) do update set data = excluded.data, updated_at = excluded.updated_at')
      .run(profileId, JSON.stringify(snap), snap.updatedAt);
  }

  getRateLimits(profileId: string): RateLimitSnapshot | undefined {
    const r = this.db.prepare('select data from rate_limits where profile_id = ?').get(profileId) as Row | undefined;
    return r ? json<RateLimitSnapshot | undefined>(r.data, undefined) : undefined;
  }

  // ------------------------------------------------------------------ permissions and attachments

  logPermission(p: { id: string; conversationId: string; profileId?: string; kind: string; summary: string }): void {
    this.db
      .prepare('insert or ignore into permission_log(id, conversation_id, profile_id, kind, summary, created_at) values (?, ?, ?, ?, ?, ?)')
      .run(p.id, p.conversationId, p.profileId ?? null, p.kind, p.summary.slice(0, 2000), Date.now());
  }

  decidePermission(id: string, decision: string, by: string): void {
    this.db.prepare('update permission_log set decision = ?, decided_by = ?, decided_at = ? where id = ?').run(decision, by, Date.now(), id);
  }

  getPermission(conversationId: string, id: string): { decision?: string; decidedBy?: string } | undefined {
    const r = this.db.prepare('select decision, decided_by from permission_log where id = ? and conversation_id = ?').get(id, conversationId) as Row | undefined;
    return r ? { decision: opt(r.decision), decidedBy: opt(r.decided_by) } : undefined;
  }

  // ------------------------------------------------------------------ hosts

  listHosts(): HostRow[] {
    return (this.db.prepare("select * from hosts order by type = 'local' desc, created_at").all() as Row[]).map(toHost);
  }

  getHost(id: string): HostRow | undefined {
    const r = this.db.prepare('select * from hosts where id = ?').get(id) as Row | undefined;
    return r && toHost(r);
  }

  saveHost(h: Omit<HostRow, 'createdAt' | 'updatedAt'>): HostRow {
    const now = Date.now();
    this.db
      .prepare(
        `insert into hosts(id, display_name, type, endpoint, credential_ref, public_key, platform, app_version, protocol_version, capabilities, last_seen_at, created_at, updated_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         on conflict(id) do update set display_name = excluded.display_name, type = excluded.type, endpoint = excluded.endpoint, credential_ref = excluded.credential_ref,
           public_key = excluded.public_key, platform = excluded.platform, app_version = excluded.app_version, protocol_version = excluded.protocol_version,
           capabilities = excluded.capabilities, last_seen_at = excluded.last_seen_at, updated_at = excluded.updated_at`,
      )
      .run(h.id, h.displayName, h.type, h.endpoint ?? null, h.credentialRef ?? null, h.publicKey ?? null, h.platform ?? null, h.appVersion ?? null, h.protocolVersion ?? null, JSON.stringify(h.capabilities), h.lastSeenAt ?? null, now, now);
    return this.getHost(h.id)!;
  }

  deleteHost(id: string): boolean {
    return Number(this.db.prepare('delete from hosts where id = ?').run(id).changes) > 0;
  }

  // ------------------------------------------------------------------ repeated requests (see requests.ts)

  getRequest(actor: string, id: string): { op: string; state: string; httpStatus?: number; result?: string } | undefined {
    const r = this.db.prepare('select * from request_log where actor = ? and id = ?').get(actor, id) as Row | undefined;
    return r && { op: r.op, state: r.state, httpStatus: opt(r.http_status), result: opt(r.result) };
  }

  startRequest(actor: string, id: string, op: string): void {
    this.db.prepare("insert into request_log(actor, id, op, state, created_at) values (?, ?, ?, 'started', ?)").run(actor, id, op, Date.now());
  }

  finishRequest(actor: string, id: string, state: 'done' | 'failed' | 'void', httpStatus?: number, result?: string): void {
    this.db.prepare('update request_log set state = ?, http_status = ?, result = ?, finished_at = ? where actor = ? and id = ?').run(state, httpStatus ?? null, result ?? null, Date.now(), actor, id);
  }

  /** What was running when the app stopped will never finish. */
  interruptedRequests(): void {
    this.db.prepare("update request_log set state = 'interrupted', finished_at = ? where state = 'started'").run(Date.now());
  }

  purgeRequests(before: number): void {
    this.db.prepare('delete from request_log where created_at < ?').run(before);
  }

  // ------------------------------------------------------------------ audit log

  audit(a: { actorId?: string; actorName: string; actorKind: string; action: string; target?: string; outcome: string }): void {
    const r = this.db
      .prepare('insert into audit_log(at, actor_id, actor_name, actor_kind, action, target, outcome) values (?, ?, ?, ?, ?, ?, ?)')
      .run(Date.now(), a.actorId ?? null, a.actorName.slice(0, 120), a.actorKind, a.action.slice(0, 80), a.target?.slice(0, 200) ?? null, a.outcome.slice(0, 200));
    const id = Number(r.lastInsertRowid);
    if (id % 100 === 0) this.db.prepare('delete from audit_log where id <= ?').run(id - 5000);
  }

  listAudit(limit = 100): { at: number; actorName: string; actorKind: string; action: string; target?: string; outcome: string }[] {
    return (this.db.prepare('select * from audit_log order by id desc limit ?').all(Math.min(500, limit)) as Row[]).map((r) => ({
      at: r.at, actorName: r.actor_name, actorKind: r.actor_kind, action: r.action, target: opt(r.target), outcome: r.outcome,
    }));
  }

  setConversationSource(id: string, source: string): void {
    this.db.prepare('update conversations set source = ? where id = ?').run(source, id);
  }

  // ------------------------------------------------------------------ pinned requirements

  listPins(conversationId: string): Pin[] {
    return (this.db.prepare('select * from pins where conversation_id = ? order by created_at, rowid').all(conversationId) as Row[]).map((r) => ({ id: r.id, text: r.text, messageId: opt(r.message_id), createdAt: r.created_at }));
  }

  addPin(conversationId: string, text: string, messageId?: string): Pin {
    const p: Pin = { id: newId(), text, messageId, createdAt: Date.now() };
    this.db.prepare('insert into pins(id, conversation_id, text, message_id, created_at) values (?, ?, ?, ?, ?)').run(p.id, conversationId, text, messageId ?? null, p.createdAt);
    return p;
  }

  deletePin(conversationId: string, id: string): boolean {
    return Number(this.db.prepare('delete from pins where id = ? and conversation_id = ?').run(id, conversationId).changes) > 0;
  }

  addAttachment(a: { conversationId?: string; name: string; mime: string; size: number; path: string }): string {
    const id = newId();
    this.db.prepare('insert into attachments(id, conversation_id, name, mime, size, path, created_at) values (?, ?, ?, ?, ?, ?, ?)').run(id, a.conversationId ?? null, a.name, a.mime, a.size, a.path, Date.now());
    return id;
  }

  /** A file attached before the conversation existed belongs to it from the first message on. */
  linkAttachments(conversationId: string, ids: string[]): void {
    const put = this.db.prepare('update attachments set conversation_id = ? where id = ? and conversation_id is null');
    for (const id of ids) put.run(conversationId, id);
  }

  attachmentPaths(conversationId: string): string[] {
    return (this.db.prepare('select path from attachments where conversation_id = ?').all(conversationId) as Row[]).map((r) => r.path);
  }

  allAttachmentPaths(): string[] {
    return (this.db.prepare('select path from attachments').all() as Row[]).map((r) => r.path);
  }

  /** Attached to a message that was never sent. Returns their paths. */
  dropLooseAttachments(before: number): string[] {
    return (this.db.prepare('delete from attachments where conversation_id is null and created_at < ? returning path').all(before) as Row[]).map((r) => r.path);
  }

  getAttachment(id: string): { id: string; conversationId?: string; name: string; mime: string; size: number; path: string } | undefined {
    const r = this.db.prepare('select * from attachments where id = ?').get(id) as Row | undefined;
    return r ? { id: r.id, conversationId: opt(r.conversation_id), name: r.name, mime: r.mime, size: r.size, path: r.path } : undefined;
  }

  setConversationMode(id: string, mode: Mode, workingDir?: string): void {
    this.updateConversation(id, { mode, workingDir });
  }

  setSessionStatusForConversation(conversationId: string, status: SessionStatus): void {
    this.db.prepare('update agent_sessions set status = ?, updated_at = ? where conversation_id = ? and status != ?').run(status, Date.now(), conversationId, 'closed');
  }
}
