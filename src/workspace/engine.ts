// The workspace engine: runs turns through provider adapters, turns their events into stored messages and live
// events, asks for permissions, enforces the usage policy, and moves conversations between profiles on request.
// Runs live in this process, not in a browser tab: closing the page or losing the phone's connection doesn't stop
// them, and clients catch up from the event log when they reconnect.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { EFFORT_RE } from '../agents/efforts.ts';
import type { Text } from '../i18n.ts';
import type { Logger } from '../log.ts';
import { AdapterError, type AccountStatus, type AgentAdapter, type AskRequest, type HistoryTurn, type PermissionRequest, type RunContent, type RunResult } from './adapters/types.ts';
import { checkGate, estimateCost, getPolicy } from './budget.ts';
import { contextState, type ContextState } from './context.ts';
import { unifiedDiff } from './diff.ts';
import { fileText, kindOf, MAX_FILE_TEXT, pdfPages, readUpload, removeFile } from './files.ts';
import { validateWorkingDir } from './folders.ts';
import { buildCheckpoint, buildReplay, previewHandoff, previewTransfer, type HandoffPreview, type TransferPreview } from './handoff.ts';
import { FileKeeper, type FileState, type FolderState, type PlannedFile } from './keeper.ts';
import { isMetered, PROVIDERS } from './providers.ts';
import { answerText, checkAnswers, NO_ANSWER, SECRET, type QuestionBlock } from './questions.ts';
import { redactText } from './redact.ts';
import type { FileChanges, Repo, StoredChange } from './repo.ts';
import type { SecretStore } from './secrets.ts';
import type {
  AgentEvent,
  AgentSession,
  Capabilities,
  ContentBlock,
  Conversation,
  HandoffStrategy,
  Message,
  Mode,
  Pin,
  PermissionDecision,
  Profile,
  ProviderId,
  Question,
  RateLimitSnapshot,
  TokenUsage,
  Version,
} from './types.ts';

export class WorkspaceError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface WsEvent {
  seq: number;
  type: string;
  conversationId?: string;
  [k: string]: unknown;
}

/** Numbered events with a replay buffer, so a client that reconnects gets what it missed (or is told to reload). */
export class EventBus {
  readonly epoch = crypto.randomBytes(4).toString('hex');
  private seq = 0;
  private readonly ring: { e: WsEvent; bytes: number }[] = [];
  private bytes = 0;
  private readonly listeners = new Set<(e: WsEvent) => void>();
  private readonly max: number;
  private readonly maxBytes: number;

  constructor(max = 5000, maxBytes = 32 * 1024 * 1024) {
    this.max = max;
    this.maxBytes = maxBytes;
  }

  get lastSeq(): number {
    return this.seq;
  }

  /** `bytes`: memory this event holds on its own (one passed on from another host; local ones share the conversation's data). */
  publish(type: string, data: Record<string, unknown> = {}, bytes = 0): WsEvent {
    const e: WsEvent = { ...data, seq: ++this.seq, type };
    this.ring.push({ e, bytes });
    this.bytes += bytes;
    while (this.ring.length > this.max || (this.bytes > this.maxBytes && this.ring.length > 1)) this.bytes -= this.ring.shift()!.bytes;
    for (const l of this.listeners) {
      try {
        l(e);
      } catch {
        /* a broken client must not stop the others */
      }
    }
    return e;
  }

  /** Events after `seq`; undefined if some of them are no longer buffered. */
  since(seq: number): WsEvent[] | undefined {
    if (seq >= this.seq) return [];
    const first = this.ring[0]?.e.seq ?? this.seq + 1;
    if (seq + 1 < first) return undefined;
    return this.ring.filter((x) => x.e.seq > seq).map((x) => x.e);
  }

  subscribe(fn: (e: WsEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}

export interface NotifyPayload {
  /** `host`: on another computer that this one is paired with. */
  kind: 'approval' | 'done' | 'limit' | 'host';
  conversationId?: string;
  title: Text;
  body: Text;
  tag: string;
  url: string;
}

export interface EngineDeps {
  repo: Repo;
  secrets: SecretStore;
  adapters: Partial<Record<ProviderId, AgentAdapter>>;
  log: Logger;
  /** The workspace's own folder (scratch folders for chat mode, attachments). */
  dataDir: string;
  /** Draws the pages of a PDF (scripts/pdf-pages.ps1). */
  pdfScript?: string;
  /** Keeps files as they were before each reply, to put them back. */
  keeper?: FileKeeper;
  /** Agent Monitor's data folder, which agents may never work in. */
  appDataDir: string;
  notify?: (p: NotifyPayload) => void;
  /** Folders the PC already knows (agents' recent folders): a phone may pick these. */
  knownFolders?: () => string[];
  /** Whether another program on this PC has this native session open. Only one may write to it. */
  openElsewhere?: (nativeSessionId: string) => boolean;
  bus?: EventBus;
  /** Throttle for saving streamed text (ms). */
  flushMs?: number;
}

export interface Who {
  admin: boolean;
  name: string;
}

interface PendingPermission {
  resolve: (d: PermissionDecision) => void;
  reject: (e: Error) => void;
  index: number;
}

interface PendingQuestion {
  resolve: (answers: string[][] | undefined) => void;
  reject: (e: Error) => void;
  block: QuestionBlock;
  req: AskRequest;
}

interface ActiveRun {
  conversationId: string;
  profile: Profile;
  session: AgentSession;
  msg: Message;
  abort: AbortController;
  startedAt: number;
  permissions: Map<string, PendingPermission>;
  /** Questions the agent stands still for. */
  questions: Map<string, PendingQuestion>;
  usage: TokenUsage;
  model?: string;
  effort?: string;
  /** The next text delta starts a new text block. */
  newText: boolean;
  dirty: boolean;
  timer?: NodeJS.Timeout;
  limitHit?: string;
  failed: boolean;
}

export interface SendInput {
  text: string;
  attachmentIds?: string[];
  model?: string;
}

/** A thinking level goes to a program as an argument: only a plain word does. Whether the model takes it is the provider's to say. */
function checkEffort(v: string | null | undefined): string | undefined {
  if (!v) return undefined;
  if (!EFFORT_RE.test(v)) throw new WorkspaceError(400, 'bad_effort', 'That thinking level is not valid.');
  return v;
}

const MAX_TEXT = 200_000;
const MAX_TOOL_OUTPUT = 64_000;
/** File names in one block. All of them are in the change it belongs to. */
const FILES_SHOWN = 100;
const MAX_CHANGE_DIFF = 400_000;
const KEEP_FILES_DAYS = 30;
const HANDOFF_HEADER =
  'Context from earlier in this conversation (it was moved here from another session; this text is all that was carried over):\n\n';
export const IN_A_COPY = 'This conversation is open in Claude Code outside this workspace, so it goes on here in a copy. What you write here is only there after you send it again.';

/** `source` of a conversation copied from an agent on this PC. */
export const localSource = (providerId: ProviderId, nativeId: string): string => `import:${providerId}:${nativeId}`;

/** A session as the interface gets it: how long the text it was started with is, not the text. */
export const sessionView = ({ seedContext, ...s }: AgentSession) => ({ ...s, seedChars: seedContext?.length ?? 0 });

/** A message for one provider, with what the user should know about how it was sent. */
type Prepared = RunContent & { notes: string[] };

/** A file to put back, and what the user saw about it: `later` ones only go back when that was shown. */
export interface UndoChoice {
  path: string;
  state: FileState;
}

const CHAT_DENY = 'Chat mode doesn’t run commands or change files. Switch this conversation to agent mode to allow that.';

export class Engine {
  readonly bus: EventBus;
  private readonly d: EngineDeps;
  private readonly runs = new Map<string, ActiveRun>();
  /** Conversations whose next turn is being checked and started: a second message must not start another one. */
  private readonly starting = new Set<string>();
  private readonly statusCache = new Map<string, { at: number; status: AccountStatus }>();
  private readonly limitNotified = new Map<string, string>();

  constructor(d: EngineDeps) {
    this.d = d;
    this.bus = d.bus ?? new EventBus();
    const n = d.repo.recoverInterrupted();
    if (n) d.log.info(`workspace: ${n} reply(s) were cut off by the last shutdown and are marked interrupted`);
    void this.cleanUp();
  }

  // ------------------------------------------------------------------ queries

  isRunning(conversationId: string): boolean {
    return this.runs.has(conversationId);
  }

  /** Holds the conversation while a turn is prepared, so two clients can't both start one. */
  private async reserve<T>(id: string, busy: string, fn: () => Promise<T>): Promise<T> {
    this.mustBeIdle(id, busy);
    this.starting.add(id);
    try {
      return await fn();
    } finally {
      this.starting.delete(id);
    }
  }

  /** Something that changes all conversations at once: no reply may run, and none may start until it is done. */
  async whileIdle<T>(fn: () => Promise<T>): Promise<T> {
    if (this.paused || this.runs.size || this.starting.size) throw new WorkspaceError(409, 'busy', 'A reply is still running. Wait for it, or stop it first.');
    this.paused = true;
    try {
      return await fn();
    } finally {
      this.paused = false;
    }
  }

  private paused = false;

  private mustBeIdle(id: string, message: string): void {
    if (this.paused) throw new WorkspaceError(409, 'busy', 'A backup is being restored. Try again in a moment.');
    if (this.runs.has(id) || this.starting.has(id)) throw new WorkspaceError(409, 'busy', message);
  }

  activeRuns(): { conversationId: string; profileId: string; startedAt: number; waiting: number; asking: number }[] {
    return [...this.runs.values()].map((r) => {
      const asking = openQuestions(r.msg).length;
      return { conversationId: r.conversationId, profileId: r.profile.id, startedAt: r.startedAt, waiting: r.permissions.size + asking, asking };
    });
  }

  adapter(providerId: ProviderId): AgentAdapter | undefined {
    return this.d.adapters[providerId];
  }

  async profileStatus(profile: Profile, force = false): Promise<AccountStatus> {
    const c = this.statusCache.get(profile.id);
    if (!force && c && Date.now() - c.at < 60_000) return c.status;
    const a = this.adapter(profile.providerId);
    if (!a) return { billing: 'unknown', problem: 'This provider is not available in this build.' };
    let status: AccountStatus;
    try {
      const key = profile.credentialRef ? await this.d.secrets.get(profile.credentialRef) : undefined;
      status = await a.status(profile, key);
    } catch (e) {
      status = { billing: 'unknown', problem: redactText((e as Error).message) };
    }
    if (status.rateLimits) this.onRateLimits(profile.id, status.rateLimits);
    this.statusCache.set(profile.id, { at: Date.now(), status });
    return status;
  }

  forgetStatus(profileId?: string): void {
    if (profileId) this.statusCache.delete(profileId);
    else this.statusCache.clear();
  }

  /** The profile a new conversation starts with: the project's, else a subscription default when preferred. */
  defaultProfile(projectId?: string): Profile | undefined {
    const { repo } = this.d;
    const usable = (p: Profile | undefined) => p && p.enabled && this.adapter(p.providerId) && (!isMetered(p.billingType) || p.settings.apiEnabled);
    const proj = repo.getProject(projectId);
    const fromProject = repo.getProfile(proj?.defaultProfileId);
    if (usable(fromProject)) return fromProject;
    const all = repo.listProfiles().filter(usable);
    const policy = getPolicy(repo);
    const order = (p: Profile) =>
      (p.isDefault ? 0 : 10) + (policy.preferSubscription && !isMetered(p.billingType) ? 0 : 5) + (p.providerId === 'codex' ? 0 : p.providerId === 'claude-code' && p.settings.allowHeadless ? 1 : p.providerId === 'antigravity' ? 2 : p.providerId === 'gemini-web' ? 5 : p.providerId === 'opencode' ? 3 : 4);
    return all.sort((a, b) => order(a) - order(b))[0];
  }

  // ------------------------------------------------------------------ conversations

  createConversation(input: { title?: string; projectId?: string; profileId?: string; mode?: Mode; workingDir?: string; model?: string; effort?: string }, who: Who): Conversation {
    const { repo } = this.d;
    const project = repo.getProject(input.projectId);
    if (input.projectId && !project) throw new WorkspaceError(400, 'bad_project', 'That project no longer exists.');
    const profile = input.profileId ? repo.getProfile(input.profileId) : this.defaultProfile(project?.id);
    if (input.profileId && !profile) throw new WorkspaceError(400, 'bad_profile', 'That profile no longer exists.');
    let mode: Mode = input.mode === 'agent' ? 'agent' : 'chat';
    let workingDir: string | undefined;
    if (mode === 'agent') {
      workingDir = this.checkFolder(input.workingDir ?? project?.path, who);
      if (profile && !this.adapter(profile.providerId)?.capabilities(profile).agent) throw new WorkspaceError(400, 'no_agent', `${profile.displayName} can only chat.`);
    }
    const conv = repo.createConversation({
      title: (input.title ?? '').trim().slice(0, 200) || 'New conversation',
      projectId: project?.id,
      mode,
      workingDir,
      activeProfileId: profile?.id,
      model: input.model?.slice(0, 100) || undefined,
      effort: checkEffort(input.effort),
    });
    if (project) repo.updateProject(project.id, { touched: true });
    this.bus.publish('conversation.updated', { conversationId: conv.id, conversation: conv });
    return conv;
  }

  deleteConversation(id: string): boolean {
    this.mustBeIdle(id, 'Stop the reply that is running first.');
    const files = this.d.repo.attachmentPaths(id);
    const ok = this.d.repo.deleteConversation(id);
    for (const f of files) removeFile(f);
    // An agent's program can keep the folder in use for as long as it runs. Then the next start removes it.
    void fs.promises.rm(path.join(this.d.dataDir, 'scratch', safeName(id)), { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(() => undefined);
    if (ok) this.bus.publish('conversation.deleted', { conversationId: id });
    return ok;
  }

  private async cleanUp(): Promise<void> {
    const { repo } = this.d;
    const dir = path.join(this.d.dataDir, 'attachments');
    try {
      for (const f of repo.dropLooseAttachments(Date.now() - 86_400_000)) removeFile(f);
      // Before 0.10.8, the attachments of a deleted conversation stayed behind.
      const known = new Set(repo.allAttachmentPaths().map((p) => path.basename(p)));
      for (const name of await fs.promises.readdir(dir).catch(() => [])) {
        const own = /^([0-9a-f-]{36}\.\w+)(\.pages|\.[0-9a-f]{8}\.tmp)?$/.exec(name)?.[1];
        const old = async () => Date.now() - (await fs.promises.stat(path.join(dir, name))).mtimeMs > 7 * 86_400_000;
        if (own && !known.has(own) && (await old())) await fs.promises.rm(path.join(dir, name), { recursive: true, force: true });
      }
      repo.dropFileChanges(Date.now() - KEEP_FILES_DAYS * 86_400_000);
      await this.d.keeper?.prune(repo.keptFiles());
    } catch (e) {
      if (!this.disposed) this.d.log.warn('workspace: could not tidy up:', (e as Error).message);
    }
    if (!this.disposed) await this.cleanScratch();
  }

  /** The folders of deleted chats that were still in use then. Only empty ones, as they always should be. */
  private async cleanScratch(): Promise<void> {
    const scratch = path.join(this.d.dataDir, 'scratch');
    const names = await fs.promises.readdir(scratch).catch(() => []);
    for (const name of names) if (!this.disposed && !this.d.repo.getConversation(name)) await fs.promises.rmdir(path.join(scratch, name)).catch(() => undefined);
  }

  updateConversation(id: string, patch: { title?: string; pinned?: boolean; archived?: boolean; projectId?: string | null; model?: string | null; effort?: string | null; profileId?: string }): Conversation {
    const { repo } = this.d;
    const conv = this.mustConv(id);
    const p: Parameters<Repo['updateConversation']>[1] = {};
    if (typeof patch.title === 'string') p.title = patch.title.trim().slice(0, 200) || conv.title;
    if (typeof patch.pinned === 'boolean') p.pinned = patch.pinned;
    if (typeof patch.archived === 'boolean') p.archived = patch.archived;
    if (patch.projectId === null) p.projectId = undefined;
    else if (typeof patch.projectId === 'string') {
      if (!repo.getProject(patch.projectId)) throw new WorkspaceError(400, 'bad_project', 'That project no longer exists.');
      p.projectId = patch.projectId;
    }
    // A level belongs to its model: another model starts at its own default, unless a level comes with it.
    if (patch.model !== undefined) p.model = patch.model ? String(patch.model).slice(0, 100) : undefined;
    if (patch.effort !== undefined || patch.model !== undefined) p.effort = checkEffort(patch.effort);
    if (patch.profileId !== undefined) {
      // Only before anything was sent: afterwards, moving to another profile is a handoff the user previews.
      if (repo.listMessages(id).some((m) => m.role === 'user')) throw new WorkspaceError(409, 'needs_handoff', 'This conversation already has messages: use Switch to move it to another profile.');
      const prof = repo.getProfile(patch.profileId);
      if (!prof) throw new WorkspaceError(400, 'bad_profile', 'That profile no longer exists.');
      if (conv.mode === 'agent' && !this.adapter(prof.providerId)?.capabilities(prof).agent) throw new WorkspaceError(400, 'no_agent', `${prof.displayName} can only chat.`);
      p.activeProfileId = prof.id;
      p.model = patch.model ? String(patch.model).slice(0, 100) : undefined;
      p.effort = checkEffort(patch.effort);
      repo.closeSessions(id);
    }
    const out = repo.updateConversation(id, p)!;
    this.bus.publish('conversation.updated', { conversationId: id, conversation: out });
    return out;
  }

  /** Chat → agent needs a folder and the user's explicit go-ahead; agent → chat takes tools away again. */
  setMode(id: string, input: { mode: Mode; workingDir?: string; confirm?: boolean }, who: Who): Conversation {
    const { repo } = this.d;
    const conv = this.mustConv(id);
    this.mustBeIdle(id, 'Wait for the reply to finish, or stop it, before changing mode.');
    let text: string;
    if (input.mode === 'agent') {
      const profile = repo.getProfile(conv.activeProfileId);
      if (profile && !this.adapter(profile.providerId)?.capabilities(profile).agent) throw new WorkspaceError(400, 'no_agent', `${profile.displayName} can only chat. Switch to a coding agent first.`);
      const dir = this.checkFolder(input.workingDir ?? conv.workingDir ?? repo.getProject(conv.projectId)?.path, who);
      if (input.confirm !== true) throw new WorkspaceError(400, 'needs_confirm', 'Agent mode lets the agent read and change files and run commands in that folder (asking you first). Confirm to continue.');
      repo.setConversationMode(id, 'agent', dir);
      if (!repo.getTask(id)) {
        const firstUser = repo.listMessages(id).find((m) => m.role === 'user');
        repo.upsertTask(id, firstUser ? plainText(firstUser).slice(0, 1000) : conv.title);
      }
      text = `Agent mode is on. The agent works in ${dir} and asks before running commands or changing files.`;
    } else if (input.mode === 'chat') {
      repo.setConversationMode(id, 'chat', conv.workingDir);
      text = 'Back to chat mode: no commands and no file changes.';
    } else throw new WorkspaceError(400, 'bad_mode', 'Unknown mode.');
    const m = repo.addMessage({ conversationId: id, role: 'event', content: [{ type: 'notice', text }], status: 'complete' });
    this.bus.publish('message.created', { conversationId: id, message: m });
    const out = repo.getConversation(id)!;
    this.bus.publish('conversation.updated', { conversationId: id, conversation: out });
    return out;
  }

  checkFolder(dir: string | undefined, who: Who): string {
    const known = who.admin ? undefined : [...this.d.repo.listProjects().map((p) => p.path), ...(this.d.knownFolders?.() ?? [])];
    try {
      return validateWorkingDir(dir, { dataDir: this.d.appDataDir, known });
    } catch (e) {
      throw new WorkspaceError(400, 'bad_folder', (e as Error).message);
    }
  }

  // ------------------------------------------------------------------ sending

  send(conversationId: string, input: SendInput, who: Who): Promise<{ userMessage: Message; assistantMessage: Message }> {
    return this.reserve(conversationId, 'A reply is still running. Stop it first, or add to it.', () => this.sendNow(conversationId, input, who));
  }

  private async sendNow(conversationId: string, input: SendInput, who: Who): Promise<{ userMessage: Message; assistantMessage: Message }> {
    const { repo } = this.d;
    void who;
    const conv = this.mustConv(conversationId);
    const text = typeof input.text === 'string' ? input.text.trim() : '';
    if (!text) throw new WorkspaceError(400, 'empty', 'Type a message first.');
    if (text.length > MAX_TEXT) throw new WorkspaceError(413, 'too_long', 'That message is too long.');
    const profile = repo.getProfile(conv.activeProfileId) ?? (conv.source.startsWith('import:') ? undefined : this.defaultProfile(conv.projectId));
    if (!profile) throw new WorkspaceError(400, 'no_profile', 'Choose an agent or account for this conversation first.');
    if (!conv.activeProfileId) repo.updateConversation(conv.id, { activeProfileId: profile.id });
    const { adapter, caps, model, effort } = await this.preflight(conv, profile, input.model);

    const files = this.attached(conv, input.attachmentIds);
    const content = await this.contentFor(files, text, profile, caps);

    const earlier = repo.listMessages(conv.id);
    const before = earlier.findLast((m) => m.role === 'assistant');
    if (before && this.closeQuestions(before, 'answered')) this.keep(before);
    content.text = undoneNote(earlier.filter((m) => m.seq > (before?.seq ?? 0))) + content.text;
    const userMessage = this.addUserMessage(conv, profile, text, files);
    if (conv.title === 'New conversation') repo.updateConversation(conv.id, { title: titleFrom(text) });
    if (conv.mode === 'agent' && !repo.getTask(conv.id)) repo.upsertTask(conv.id, text.slice(0, 1000));
    this.bus.publish('message.created', { conversationId: conv.id, message: userMessage });
    this.bus.publish('conversation.updated', { conversationId: conv.id, conversation: repo.getConversation(conv.id) });
    const assistantMessage = this.startRun(repo.getConversation(conv.id)!, profile, adapter, { model, effort }, content, userMessage.seq);
    return { userMessage, assistantMessage };
  }

  private addUserMessage(conv: Conversation, profile: Profile, text: string, files: FileBlock[]): Message {
    this.d.repo.linkAttachments(conv.id, files.map((b) => b.attachmentId));
    return this.d.repo.addMessage({ conversationId: conv.id, role: 'user', content: [{ type: 'text', text }, ...files], status: 'complete', profileId: profile.id, providerId: profile.providerId });
  }

  private attached(conv: Conversation | undefined, ids: string[] = []): FileBlock[] {
    return ids.slice(0, 8).map((id) => {
      const a = this.d.repo.getAttachment(String(id));
      if (!a || (a.conversationId && a.conversationId !== conv?.id)) throw new WorkspaceError(400, 'bad_attachment', 'An attachment is missing. Attach it again.');
      return kindOf(a.mime) === 'image' ? { type: 'image', attachmentId: a.id, mime: a.mime, name: a.name } : { type: 'attachment', attachmentId: a.id, mime: a.mime, name: a.name, size: a.size };
    });
  }

  /**
   * A message the way this provider takes it. `old`: it was sent before, so a file that is gone is only named.
   * `first`: how many pictures the turn has before these.
   */
  private async contentFor(blocks: ContentBlock[], text: string, profile: Profile, caps: Capabilities, old = false, first = 0): Promise<Prepared> {
    const out: Prepared = { text, images: [], documents: [], notes: [] };
    const parts: string[] = [];
    let chars = 0;
    for (const b of blocks) {
      if (b.type !== 'image' && b.type !== 'attachment') continue;
      const a = this.d.repo.getAttachment(b.attachmentId);
      const name = b.name ?? 'file';
      const kind = kindOf(b.mime);
      if (!a || !fs.existsSync(a.path) || (old && ((kind === 'image' && !caps.images) || (kind === 'pdf' && caps.pdf === 'none')))) {
        if (!old) throw new WorkspaceError(400, 'bad_attachment', 'An attachment is missing. Attach it again.');
        parts.push(`[“${name}” was attached here, but is not included.]`);
      } else if (kind === 'image') {
        if (!caps.images) throw new WorkspaceError(400, 'no_images', `${profile.displayName} can’t take images here.`);
        out.images.push({ path: a.path, mime: a.mime });
      } else if (kind === 'text') {
        const t = await fs.promises.readFile(a.path, 'utf8');
        chars += t.length;
        if (chars > MAX_FILE_TEXT && !old) throw new WorkspaceError(413, 'too_long', `The attached text files are too long together (at most ${MAX_FILE_TEXT.toLocaleString('en-US')} characters in one message).`);
        parts.push(fileText(name, t));
      } else if (caps.pdf === 'native') out.documents.push({ path: a.path, mime: a.mime, name });
      else if (caps.pdf === 'pages' && this.d.pdfScript) {
        const { images, pages } = await pdfPages(a.path, this.d.pdfScript);
        const from = first + out.images.length + 1;
        out.images.push(...images.map((p) => ({ path: p, mime: 'image/jpeg' })));
        const cut = images.length < pages;
        parts.push(`Attached PDF “${name}” (${pages} page${pages === 1 ? '' : 's'}): ${images.length === 1 ? `picture ${from} shows` : `pictures ${from} to ${first + out.images.length} show`} ${cut ? `the first ${images.length}` : images.length === 1 ? 'it' : 'them, in order'}.`);
        if (cut && !old) out.notes.push(`“${name}” has ${pages} pages. ${profile.displayName} gets a PDF as pictures of its pages, and only the first ${images.length} were sent.`);
      } else throw new WorkspaceError(400, 'no_pdf', `${profile.displayName} can’t take PDFs here.`);
    }
    out.text = [text, ...parts].join('\n\n');
    return out;
  }

  /** Runs the last user message again, as a new reply (the earlier one stays in the history). */
  retry(conversationId: string, who: Who): Promise<Message> {
    return this.reserve(conversationId, 'A reply is still running.', () => this.retryNow(conversationId, who));
  }

  private async retryNow(conversationId: string, who: Who): Promise<Message> {
    const { repo } = this.d;
    const conv = this.mustConv(conversationId);
    const msgs = repo.listMessages(conversationId);
    const lastUser = [...msgs].reverse().find((m) => m.role === 'user');
    if (!lastUser) throw new WorkspaceError(400, 'nothing', 'There is nothing to retry.');
    const profile = repo.getProfile(conv.activeProfileId);
    if (!profile) throw new WorkspaceError(400, 'no_profile', 'Choose an agent or account for this conversation first.');
    void who;
    const { adapter, caps, model, effort } = await this.preflight(conv, profile, undefined);
    const content = await this.contentFor(lastUser.content, plainText(lastUser), profile, caps, true);
    const before = msgs.findLast((m) => m.role === 'assistant');
    if (before && this.closeQuestions(before, 'expired')) this.keep(before);
    return this.startRun(conv, profile, adapter, { model, effort }, content, lastUser.seq);
  }

  // ------------------------------------------------------------------ going back in a conversation

  /** Sends another version of an earlier message. What followed it is set aside and can be brought back. */
  edit(conversationId: string, messageId: string, input: SendInput, who: Who): Promise<{ userMessage: Message; assistantMessage: Message }> {
    return this.reserve(conversationId, 'A reply is still running. Stop it first.', async () => {
      void who;
      const { repo } = this.d;
      const conv = this.mustConv(conversationId);
      const msgs = repo.listMessages(conv.id);
      const target = msgs.find((m) => m.id === messageId);
      if (!target || target.role !== 'user') throw new WorkspaceError(404, 'not_found', 'That message is no longer here.');
      if (wasSteered(target)) throw new WorkspaceError(400, 'steered', 'This was added while the agent was working. Edit the message before it instead.');
      const text = typeof input.text === 'string' ? input.text.trim() : '';
      if (!text) throw new WorkspaceError(400, 'empty', 'Type a message first.');
      if (text.length > MAX_TEXT) throw new WorkspaceError(413, 'too_long', 'That message is too long.');

      const aside = msgs.filter((m) => m.seq >= target.seq);
      const at = this.placeAt(conv, aside, target.profileId);
      const { adapter, caps, model, effort } = await this.preflight(at.conv, at.profile, undefined);
      const files = this.attached(conv, input.attachmentIds);
      const content = await this.contentFor(files, text, at.profile, caps);
      const kept = msgs.filter((m) => m.seq < target.seq);
      const before = kept.findLast((m) => m.role === 'assistant');
      content.text = undoneNote(kept.filter((m) => m.seq > (before?.seq ?? 0))) + content.text;

      const oldText = plainText(target);
      const userMessage = repo.tx(() => {
        const m = this.addUserMessage(conv, at.profile, text, files);
        repo.setAside(conv.id, aside.map((x) => x.id), m.id);
        if (at.conv !== conv) repo.updateConversation(conv.id, { activeProfileId: at.profile.id, model: at.conv.model, effort: at.conv.effort });
        if (conv.title === titleFrom(oldText)) repo.updateConversation(conv.id, { title: titleFrom(text) });
        if (repo.getTask(conv.id)?.objective === oldText.slice(0, 1000)) repo.upsertTask(conv.id, text.slice(0, 1000));
        this.continueFrom(at.conv, at.profile, adapter, kept, aside.find((x) => x.role === 'assistant'), m.seq - 1);
        return repo.getMessage(m.id)!;
      });
      this.rewritten(conv.id);
      const assistantMessage = this.startRun(repo.getConversation(conv.id)!, at.profile, adapter, { model, effort }, content, userMessage.seq);
      return { userMessage, assistantMessage };
    });
  }

  /** Answers the last message once more. The reply that was there is set aside and can be brought back. */
  regenerate(conversationId: string, messageId: string, who: Who): Promise<Message> {
    return this.reserve(conversationId, 'A reply is still running. Stop it first.', async () => {
      void who;
      const { repo } = this.d;
      const conv = this.mustConv(conversationId);
      const msgs = repo.listMessages(conv.id);
      const reply = msgs.find((m) => m.id === messageId);
      if (reply?.role !== 'assistant' || msgs.findLast((m) => m.role === 'assistant') !== reply) throw new WorkspaceError(409, 'not_last', 'Only the last reply can be answered again. Edit an earlier message instead.');
      const prev = msgs.findLast((m) => m.role === 'assistant' && m.seq < reply.seq);
      // With what was added while the agent was working. A message that got no reply yet is not part of this one.
      const asked = msgs.filter((m) => m.role === 'user' && m.seq > (prev?.seq ?? 0) && (m.seq < reply.seq || wasSteered(m)));
      if (!asked.length) throw new WorkspaceError(400, 'nothing', 'There is no message this reply belongs to.');
      const rest = msgs.filter((m) => m.seq >= reply.seq && !asked.includes(m));

      const at = this.placeAt(conv, rest, asked[0].profileId ?? reply.profileId);
      const { adapter, caps, model, effort } = await this.preflight(at.conv, at.profile, undefined);
      const content = await this.contentFor(asked.flatMap((m) => m.content), asked.map(plainText).filter(Boolean).join('\n\n'), at.profile, caps, true);
      const kept = msgs.filter((m) => m.seq < asked[0].seq);
      const between = kept.filter((m) => m.seq > (prev?.seq ?? 0));
      content.text = undoneNote(between) + content.text;
      this.setAsideFor.set(conv.id, rest.map((x) => x.id));
      try {
        if (at.conv !== conv) repo.updateConversation(conv.id, { activeProfileId: at.profile.id, model: at.conv.model, effort: at.conv.effort });
        this.continueFrom(at.conv, at.profile, adapter, kept, reply, asked[0].seq - 1);
        return this.startRun(repo.getConversation(conv.id)!, at.profile, adapter, { model, effort }, content, asked[0].seq);
      } finally {
        this.setAsideFor.delete(conv.id);
      }
    });
  }

  /** Messages that make room for the reply that is being started. */
  private readonly setAsideFor = new Map<string, string[]>();

  versions(conversationId: string, messageId: string): Version[] {
    this.mustConv(conversationId);
    return this.d.repo.listVersions(conversationId, messageId);
  }

  /** Brings a version back that was set aside. What is there now becomes a version in its place. */
  bringBack(conversationId: string, messageId: string, versionId: string): Promise<void> {
    return this.reserve(conversationId, 'A reply is still running. Stop it first.', async () => {
      const { repo } = this.d;
      const conv = this.mustConv(conversationId);
      const msgs = repo.listMessages(conv.id);
      const anchor = msgs.find((m) => m.id === messageId);
      const version = repo.listVersions(conv.id, messageId).find((v) => v.id === versionId);
      if (!anchor || !version?.messages.length) throw new WorkspaceError(404, 'not_found', 'That version is no longer here.');
      const now = msgs.filter((m) => m.seq >= anchor.seq);
      // Who answered at the end of that version: after a switch in it, the one it was switched to.
      const end = version.messages.findLast((m) => m.profileId);
      const switched = [...now, ...version.messages].some(isHandoff);
      const at = switched ? this.placeAt(conv, now, end?.profileId, true) : this.placeAt(conv, [], undefined);
      const adapter = this.adapter(at.profile.providerId);
      if (!adapter) throw new WorkspaceError(400, 'no_adapter', 'That provider is not available.');
      repo.tx(() => {
        repo.bringBack(conv.id, version, now.map((m) => m.id));
        if (at.conv !== conv) repo.updateConversation(conv.id, { activeProfileId: at.profile.id, model: at.conv.model, effort: at.conv.effort });
        const [is, was] = [anchor, version.messages[0]].map(plainText);
        if (anchor.role === 'user' && conv.title === titleFrom(is)) repo.updateConversation(conv.id, { title: titleFrom(was) });
        if (anchor.role === 'user' && repo.getTask(conv.id)?.objective === is.slice(0, 1000)) repo.upsertTask(conv.id, was.slice(0, 1000));
        const all = repo.listMessages(conv.id);
        this.continueFrom(at.conv, at.profile, adapter, all, undefined, all.at(-1)!.seq);
        repo.touchConversation(conv.id);
      });
      this.rewritten(conv.id);
    });
  }

  /** The profile the conversation had at a point: messages from before a switch go to the one that was asked then. */
  private placeAt(conv: Conversation, aside: Message[], profileId: string | undefined, force = false): { conv: Conversation; profile: Profile } {
    const id = force || aside.some(isHandoff) ? (profileId ?? conv.activeProfileId) : conv.activeProfileId;
    const profile = this.d.repo.getProfile(id);
    if (!profile) throw new WorkspaceError(409, 'no_profile', id === conv.activeProfileId ? 'Choose an agent or account for this conversation first.' : 'The agent or account this was sent to is no longer here.');
    return { profile, conv: profile.id === conv.activeProfileId ? conv : { ...conv, activeProfileId: profile.id, model: undefined, effort: undefined } };
  }

  /**
   * Opens the session for a conversation that now ends with `kept`. Where the provider can do it, that is a copy of
   * its own session up to there; else a new one that gets the text. `dropped`: the first reply that is left out.
   */
  private continueFrom(conv: Conversation, profile: Profile, adapter: AgentAdapter, kept: Message[], dropped: Message | undefined, startSeq: number): void {
    const { repo } = this.d;
    const capabilities = adapter.capabilities(profile);
    const prev = kept.findLast((m) => m.role === 'assistant');
    const mine = (s: AgentSession | undefined) => (s?.profileId === profile.id ? s : undefined);
    const old = mine(repo.getSession(dropped?.sessionId));
    const before = mine(repo.getSession(prev?.sessionId));
    const moved = kept.some((m) => isHandoff(m) && m.seq > (prev?.seq ?? 0));
    const sessions = repo.listSessions(conv.id);
    repo.closeSessions(conv.id);
    const open = (s: Partial<Pick<AgentSession, 'nativeSessionId' | 'forkAt' | 'seedContext' | 'startSeq'>>) =>
      repo.createSession({ conversationId: conv.id, profileId: profile.id, providerId: profile.providerId, workingDir: conv.workingDir, mode: conv.mode, capabilities, startSeq, ...s });

    // The left-out reply was the first of its session: that begins again as it did, with what the user agreed to send.
    const first = old && old.startSeq >= (prev?.seq ?? 0) ? old : undefined;
    if (moved) return void open({ seedContext: (first ?? sessions.findLast((s) => mine(s) && s.startSeq >= (prev?.seq ?? 0)))?.seedContext });
    // No session of its own: the messages since its start are sent again each time.
    const same = old ?? before;
    if (!capabilities.resume && same) return void open({ startSeq: same.startSeq, seedContext: same.seedContext });
    if (first?.seedContext) return void open({ seedContext: first.seedContext });
    if (!kept.some((m) => m.role === 'user' || m.role === 'assistant')) return void open({});
    // A conversation that was imported with its session: the first message here goes to another copy of that.
    const source = `import:${profile.providerId}:`;
    if (first && !prev?.sessionId && conv.source.startsWith(source)) return void open({ nativeSessionId: conv.source.slice(source.length) });
    if (prev?.nativeRef && before?.nativeSessionId) return void open({ nativeSessionId: before.nativeSessionId, forkAt: prev.nativeRef });
    open({ seedContext: this.textSoFar(conv.id, kept) });
  }

  /**
   * The conversation as text, for a session that starts over. After a switch to another account, that is what the user
   * agreed to send there and what followed, not what came before.
   */
  private textSoFar(conversationId: string, messages: Message[]): string | undefined {
    const at = messages.findLastIndex(isHandoff);
    const agreed = at < 0 ? undefined : this.d.repo.listSessions(conversationId).find((s) => s.startSeq === messages[at].seq);
    const text = buildReplay(messages.slice(at + 1), this.pinTexts(conversationId));
    return [agreed?.seedContext, text].filter(Boolean).join('\n\n') || undefined;
  }

  /** The messages of a conversation are not what they were: whoever shows it loads it again. */
  private rewritten(conversationId: string): void {
    this.bus.publish('conversation.rewritten', { conversationId });
    this.bus.publish('conversation.updated', { conversationId, conversation: this.d.repo.getConversation(conversationId) });
  }

  // ------------------------------------------------------------------ files as they were before

  /** Whether files are kept at all: on, unless the user turned it off. */
  keepsFiles(): boolean {
    return !!this.d.keeper && this.d.repo.getSetting('keepFiles', true);
  }

  undoProblem(folder: string): string | undefined {
    return this.d.keeper?.problem(folder);
  }

  /** Adds what changed in the folder to the reply that just ended. */
  private async noteFiles(run: ActiveRun, folder: string, before: FolderState): Promise<void> {
    const after = await this.d.keeper!.take(folder);
    const files = after ? FileKeeper.compare(before, after) : [];
    if (files.length) run.msg.content.push(this.filesBlock(run.conversationId, run.msg.id, folder, files));
  }

  private filesBlock(conversationId: string, messageId: string, folder: string, files: StoredChange[], undid?: boolean): ContentBlock {
    const c = this.d.repo.addFileChanges({ conversationId, messageId, folder, files });
    const shown = files.slice(0, FILES_SHOWN).map((f) => ({ path: f.p, change: !f.b ? ('added' as const) : !f.a ? ('deleted' as const) : ('changed' as const) }));
    return { type: 'files', id: c.id, files: shown, total: files.length, ...(undid ? { undid } : {}) };
  }

  /** The change, with the later ones in that folder if `since`. */
  private changesOf(conversationId: string, id: string, since: boolean): { changes: FileChanges[]; later: number } {
    this.mustConv(conversationId);
    const c = this.d.keeper && this.d.repo.getFileChanges(conversationId, id);
    if (!c) throw new WorkspaceError(410, 'gone', `The copies for this are no longer kept (they are for ${KEEP_FILES_DAYS} days).`);
    const all = this.d.repo.listFileChanges(conversationId);
    const later = all.slice(all.findIndex((x) => x.id === id) + 1).filter((x) => x.folder === c.folder);
    return { changes: since ? [c, ...later] : [c], later: later.length };
  }

  private async plan(changes: FileChanges[]): Promise<{ now: FolderState; files: PlannedFile[] }> {
    const { folder } = changes[0];
    const now = fs.existsSync(folder) ? await this.d.keeper!.take(folder) : undefined;
    if (!now) throw new WorkspaceError(409, 'no_undo', this.d.keeper!.problem(folder) ?? 'The folder of this conversation is no longer there.');
    return { now, files: await this.d.keeper!.plan(changes, now) };
  }

  /** What putting the files back would do now, and the changes themselves. */
  async fileChanges(conversationId: string, id: string, since: boolean) {
    const keeper = this.d.keeper!;
    const { changes, later } = this.changesOf(conversationId, id, since);
    const { files } = await this.plan(changes);
    let diff = '';
    let truncated = false;
    for (const f of files) {
      if (diff.length > MAX_CHANGE_DIFF) {
        truncated = true;
        break;
      }
      const [b, a] = await Promise.all([keeper.content(changes[0].folder, f.before), keeper.content(changes[0].folder, f.after)]).catch(() => [undefined, undefined]);
      if ([b, a].some((x) => x && (x.length > 1_000_000 || x.includes(0)))) diff += `diff --git a/${f.path} b/${f.path}\n(not shown: not a text file, or a very large one)\n`;
      else diff += unifiedDiff(f.path, b?.toString('utf8'), a?.toString('utf8'));
    }
    return { folder: changes[0].folder, files: files.map(({ path: p, undo, state }) => ({ path: p, undo, state })), later, diff, truncated };
  }

  /** Puts the chosen files back. That is a change too, so it can be undone in turn. */
  undoFiles(conversationId: string, id: string, input: { files: UndoChoice[]; since: boolean }, who: Who): Promise<Message> {
    return this.reserve(conversationId, 'Wait for the reply to finish, or stop it, before putting files back.', async () => {
      const { repo } = this.d;
      const keeper = this.d.keeper!;
      const { changes } = this.changesOf(conversationId, id, input.since);
      const { folder } = changes[0];
      for (const r of this.runs.values()) {
        const c = repo.getConversation(r.conversationId);
        if (c?.mode === 'agent' && c.workingDir && overlap(c.workingDir, folder)) throw new WorkspaceError(409, 'busy', 'An agent is working in this folder right now. Wait for it, or stop it first.');
      }
      const { now, files } = await this.plan(changes);
      const chosen = input.files.map((f) => {
        const p = files.find((x) => x.path === f.path);
        if (!p || p.state !== f.state) throw new WorkspaceError(409, 'moved_on', 'These files changed in the meantime. Look at the list again.');
        return p;
      }).filter((p) => p.state === 'ready' || p.state === 'later');
      if (!chosen.length) throw new WorkspaceError(400, 'nothing', 'Choose at least one file.');
      const failed = await keeper.putBack(folder, chosen);
      const after = await keeper.take(folder);
      const done = after ? FileKeeper.compare(now, after).filter((f) => chosen.some((c) => c.path === f.p)) : [];
      this.d.log.info(`workspace: ${done.length} file(s) in ${folder} were put back from ${who.name}`);
      if (!done.length) throw new WorkspaceError(500, 'undo_failed', `Nothing could be put back: ${failed[0]?.path ?? ''} (${failed[0]?.error ?? 'unknown'})`);
      const content: ContentBlock[] = failed.slice(0, 10).map((f) => ({ type: 'notice', text: `Not put back: ${f.path} (${f.error})` }));
      const m = repo.addMessage({ conversationId, role: 'event', status: 'complete', content });
      repo.updateMessage(m.id, { content: [this.filesBlock(conversationId, m.id, folder, done, true), ...content] });
      const message = repo.getMessage(m.id)!;
      this.bus.publish('message.created', { conversationId, message });
      return message;
    });
  }

  private async preflight(conv: Conversation, profile: Profile, modelOverride: string | undefined) {
    const adapter = this.adapter(profile.providerId);
    if (!adapter) throw new WorkspaceError(400, 'no_adapter', `${PROVIDERS[profile.providerId]?.name ?? 'This provider'} is not available.`);
    const caps = adapter.capabilities(profile);
    const blocked = adapter.blocked?.(profile);
    if (blocked) throw new WorkspaceError(400, blocked.code, blocked.message);
    if (conv.mode === 'agent') {
      if (!caps.agent) throw new WorkspaceError(400, 'no_agent', `${profile.displayName} can only chat. Switch the conversation to chat mode or to another agent.`);
      if (!conv.workingDir) throw new WorkspaceError(400, 'bad_folder', 'Choose the folder the agent works in.');
      this.checkFolder(conv.workingDir, { admin: true, name: 'engine' });
    }
    const model = (modelOverride ?? conv.model ?? profile.settings.defaultModel) || undefined;
    if (model && !/^[\w.:/@[\]-]{1,100}$/.test(model)) throw new WorkspaceError(400, 'bad_model', 'That model name is not valid.');
    const effort = modelOverride !== undefined && modelOverride !== conv.model ? undefined : checkEffort(conv.effort);
    const gate = checkGate(this.d.repo, profile, model);
    if (!gate.ok) throw new WorkspaceError(409, gate.code ?? 'blocked', gate.message ?? 'Not allowed right now.');

    // A CLI that is signed in with an API key would bill per token: never let that happen silently.
    if (profile.authType === 'external_cli') {
      const st = await this.profileStatus(profile);
      if (st.installed === false) throw new WorkspaceError(409, 'not_installed', st.problem ?? `${PROVIDERS[profile.providerId].name} is not installed.`);
      if (st.signedIn === false) throw new WorkspaceError(409, 'signed_out', st.problem ?? `${profile.displayName} is not signed in.`);
      if (profile.billingType === 'subscription' && isMetered(st.billing as never) && !profile.settings.apiEnabled) {
        throw new WorkspaceError(409, 'billing_mismatch', `${profile.displayName} is signed in with an API key, which is billed per token. Sign it in with your subscription, or allow API usage for this profile.`);
      }
    }
    if (gate.warning) this.bus.publish('usage.warning', { conversationId: conv.id, profileId: profile.id, message: gate.warning });
    return { adapter, caps, model, effort };
  }

  private startRun(conv: Conversation, profile: Profile, adapter: AgentAdapter, choice: { model?: string; effort?: string }, content: Prepared, userSeq: number): Message {
    const { repo } = this.d;
    const { model, effort } = choice;
    let session = repo.currentSession(conv.id);
    if (session && session.profileId !== profile.id) {
      repo.closeSessions(conv.id);
      session = undefined;
    }
    let seedContext: string | undefined;
    if (session?.nativeSessionId && adapter.modeBound && (session.mode !== conv.mode || (conv.mode === 'agent' && session.workingDir !== conv.workingDir))) {
      // This provider can't give a running session other tools or another folder: a new one gets the text so far.
      repo.closeSessions(conv.id);
      session = undefined;
      seedContext = this.textSoFar(conv.id, repo.listMessages(conv.id).filter((m) => m.seq < userSeq));
    }
    if (!session) {
      session = repo.createSession({
        conversationId: conv.id,
        profileId: profile.id,
        providerId: profile.providerId,
        workingDir: conv.workingDir,
        mode: conv.mode,
        startSeq: userSeq - 1,
        capabilities: adapter.capabilities(profile),
        seedContext,
      });
    }
    repo.updateSession(session.id, { status: 'running', mode: conv.mode, workingDir: conv.workingDir });
    const msg = repo.addMessage({ conversationId: conv.id, role: 'assistant', content: content.notes.map((text) => ({ type: 'notice', text })), status: 'streaming', providerId: profile.providerId, profileId: profile.id, model, effort, sessionId: session.id });
    const run: ActiveRun = {
      conversationId: conv.id,
      profile,
      session,
      msg,
      abort: new AbortController(),
      startedAt: Date.now(),
      permissions: new Map(),
      questions: new Map(),
      usage: {},
      model,
      effort,
      newText: true,
      dirty: false,
      failed: false,
    };
    this.runs.set(conv.id, run);
    const aside = this.setAsideFor.get(conv.id);
    if (aside) {
      repo.setAside(conv.id, aside, msg.id);
      msg.versions = repo.getMessage(msg.id)!.versions;
      this.rewritten(conv.id);
    }
    this.bus.publish('message.created', { conversationId: conv.id, message: msg });
    this.publishRuns();
    this.background(
      this.execute(run, conv, adapter, content, userSeq).catch((e) => {
        if (this.disposed) this.d.log.info('workspace: a reply stopped by the shutdown could not be saved; it is marked interrupted at the next start');
        else this.d.log.error('workspace run failed:', e);
      }),
    );
    return msg;
  }

  /** The first turn of a session, with what was carried over: the text, and the files that came along with it. */
  private async withSeed<T extends RunContent>(session: AgentSession, turn: T, profile: Profile, caps: Capabilities): Promise<T> {
    const event = this.d.repo.listMessages(session.conversationId).find((m) => m.seq === session.startSeq && isHandoff(m));
    const files = await this.contentFor(event?.content ?? [], session.seedContext ?? '', profile, caps, true, turn.images.length);
    return { ...turn, text: `${HANDOFF_HEADER}${files.text}\n\n---\n\n${turn.text}`, images: [...turn.images, ...files.images], documents: [...turn.documents, ...files.documents] };
  }

  private async execute(run: ActiveRun, conv: Conversation, adapter: AgentAdapter, content: Prepared, userSeq: number): Promise<void> {
    const { repo } = this.d;
    const { text } = content;
    const caps = adapter.capabilities(run.profile);
    const folder = conv.mode === 'agent' && this.keepsFiles() ? conv.workingDir : undefined;
    const filesBefore = folder ? await this.d.keeper!.take(folder) : undefined;
    let result: RunResult = { status: 'failed' };
    for (let attempt = 0; attempt < 2; attempt++) {
      if (run.abort.signal.aborted) {
        result = { status: 'interrupted' };
        break;
      }
      const session = repo.getSession(run.session.id) ?? run.session;
      run.session = session;
      const stateless = !caps.resume;
      let turnText = text;
      let { images, documents } = content;
      let history: HistoryTurn[] = [];
      if (stateless) {
        for (const m of repo.listMessages(conv.id)) {
          if (m.seq <= session.startSeq || m.seq >= userSeq || (m.role !== 'user' && m.role !== 'assistant') || m.status === 'error') continue;
          const { notes: _, ...turn } = await this.contentFor(m.content, plainText(m), run.profile, caps, true);
          if (turn.text) history.push({ role: m.role, ...turn });
        }
        // Providers want user/assistant turns to alternate; a user turn left without a reply joins this one.
        history = alternate(history);
        if (history.at(-1)?.role === 'user') {
          const left = history.pop()!;
          turnText = left.text + '\n\n' + turnText;
          images = [...left.images, ...images];
          documents = [...left.documents, ...documents];
        }
        if (session.seedContext) {
          if (history.length && history[0].role === 'user') history[0] = await this.withSeed(session, history[0], run.profile, caps);
          else ({ text: turnText, images, documents } = await this.withSeed(session, { text, images, documents }, run.profile, caps));
        }
      } else if (session.seedContext && !session.seedSent) {
        ({ text: turnText, images, documents } = await this.withSeed(session, { text, images, documents }, run.profile, caps));
      }

      let cwd = conv.workingDir;
      if (conv.mode !== 'agent' || !cwd) {
        cwd = path.join(this.d.dataDir, 'scratch', safeName(conv.id));
        fs.mkdirSync(cwd, { recursive: true });
      }
      let apiKey: string | undefined;
      try {
        apiKey = run.profile.credentialRef ? await this.d.secrets.get(run.profile.credentialRef) : undefined;
      } catch (e) {
        this.apply(run, { type: 'error', code: 'secret', message: `The saved key could not be read: ${(e as Error).message}`, retryable: false });
        break;
      }

      const source = !!session.nativeSessionId && conv.source === localSource(run.profile.providerId, session.nativeSessionId);
      const elsewhere = !!session.nativeSessionId && !source && !session.forkAt && !!this.d.openElsewhere?.(session.nativeSessionId);
      if (elsewhere) this.apply(run, { type: 'notice', text: IN_A_COPY });
      try {
        result = await adapter.run({
          conversationId: conv.id,
          profile: run.profile,
          mode: conv.mode,
          model: run.model,
          effort: run.effort,
          cwd,
          text: turnText,
          images,
          documents,
          history,
          nativeSessionId: session.nativeSessionId,
          // Until the first turn, an imported conversation points at the user's own session, which stays as it is.
          fork: !!session.nativeSessionId && (!!session.forkAt || source || elsewhere),
          forkAt: session.forkAt,
          signal: run.abort.signal,
          emit: (e) => this.apply(run, e),
          requestPermission: (req) => this.askPermission(run, conv, req),
          ask: (req) => this.ask(run, req),
          apiKey,
        });
      } catch (e) {
        if (run.abort.signal.aborted) result = { status: 'interrupted' };
        else {
          const code = e instanceof AdapterError ? e.code : 'adapter_error';
          this.apply(run, { type: 'error', code, message: redactText((e as Error).message), retryable: !(e instanceof AdapterError) });
          result = { status: 'failed' };
        }
      }
      if (result.nativeSessionId && result.nativeSessionId !== session.nativeSessionId) repo.updateSession(session.id, { nativeSessionId: result.nativeSessionId });
      if (session.seedContext && !session.seedSent && result.status !== 'failed') repo.updateSession(session.id, { seedSent: true });

      if (result.sessionLost && attempt === 0 && !run.abort.signal.aborted) {
        // Same profile, same account: start a fresh native session and give it the conversation so far.
        repo.closeSessions(conv.id);
        const fresh = repo.createSession({
          conversationId: conv.id,
          profileId: run.profile.id,
          providerId: run.profile.providerId,
          workingDir: conv.workingDir,
          mode: conv.mode,
          startSeq: userSeq - 1,
          capabilities: adapter.capabilities(run.profile),
          seedContext: this.textSoFar(conv.id, repo.listMessages(conv.id).filter((m) => m.seq < userSeq)),
        });
        repo.updateSession(fresh.id, { status: 'running' });
        run.session = fresh;
        run.msg.sessionId = fresh.id;
        this.apply(run, { type: 'notice', text: 'The earlier session could not be reopened, so a new one was started with this conversation’s text.' });
        continue;
      }
      break;
    }
    if (filesBefore) await this.noteFiles(run, folder!, filesBefore);
    this.finish(run, result);
  }

  private finish(run: ActiveRun, result: RunResult): void {
    const { repo } = this.d;
    if (run.abort.signal.aborted && result.status === 'failed') result = { ...result, status: 'interrupted' };
    if (run.timer) clearTimeout(run.timer);
    for (const [id, p] of run.permissions) {
      const b = run.msg.content[p.index];
      if (b?.type === 'permission' && b.state === 'pending') b.state = 'expired';
      p.reject(new Error('run ended'));
      run.permissions.delete(id);
    }
    // One that was asked in passing stays open after a finished reply: the answer is then the next message.
    this.dropQuestions(run, result.status !== 'completed');
    for (const b of run.msg.content) if (b.type === 'tool_call' && b.status === 'running') b.status = result.status === 'interrupted' ? 'failed' : 'completed';
    const status = result.status === 'completed' && !run.failed ? 'complete' : result.status === 'interrupted' ? 'interrupted' : 'error';
    if (status === 'interrupted') run.msg.content.push({ type: 'notice', text: 'Stopped.' });
    if (status === 'error' && !run.msg.content.some((b) => b.type === 'error')) run.msg.content.push({ type: 'error', message: 'The reply failed.', retryable: true });

    // Usage: what the provider reported, priced only by the provider or by the user's own prices.
    const usage: TokenUsage = { ...run.usage };
    if (usage.costUsd === undefined && isMetered(run.profile.billingType)) {
      const est = estimateCost(run.profile, run.model, usage);
      if (est !== undefined) {
        usage.costUsd = est;
        usage.costSource = 'estimate';
      }
    }
    const hasUsage = usage.inputTokens !== undefined || usage.outputTokens !== undefined || usage.costUsd !== undefined;
    if (hasUsage) repo.addUsage({ profileId: run.profile.id, conversationId: run.conversationId, model: run.model, billingType: run.profile.billingType, usage });

    run.msg.status = status;
    run.msg.usage = hasUsage ? usage : undefined;
    run.msg.model = run.model;
    run.msg.effort = run.effort;
    repo.updateMessage(run.msg.id, { content: run.msg.content, status, usage: run.msg.usage, model: run.model, effort: run.effort, sessionId: run.msg.sessionId, error: status === 'error' ? firstError(run.msg) : undefined, nativeRef: status === 'complete' ? result.nativeRef : undefined });
    repo.updateSession(run.session.id, { status: result.status === 'failed' && !result.nativeSessionId && !run.session.nativeSessionId ? 'error' : 'idle' });
    repo.touchConversation(run.conversationId);
    this.runs.delete(run.conversationId);
    this.bus.publish('message.updated', { conversationId: run.conversationId, message: this.d.repo.getMessage(run.msg.id) });
    this.bus.publish('conversation.updated', { conversationId: run.conversationId, conversation: repo.getConversation(run.conversationId), sessions: repo.listSessions(run.conversationId).map(sessionView), context: this.context(run.conversationId) ?? null });
    if (hasUsage) this.bus.publish('usage.updated', { profileId: run.profile.id });
    this.publishRuns();

    const conv = repo.getConversation(run.conversationId);
    if (conv?.mode === 'agent' && status !== 'interrupted') this.background(this.saveCheckpoint(conv));
    if (Date.now() - run.startedAt > 20_000 && status !== 'interrupted') {
      this.d.notify?.({
        kind: 'done',
        conversationId: run.conversationId,
        title: status === 'complete' ? 'Reply ready' : 'Reply failed',
        body: { list: [conv ? { name: conv.title } : 'Conversation', { name: run.profile.displayName }] },
        tag: `ws:${run.conversationId}`,
        url: `/#c=${encodeURIComponent(run.conversationId)}`,
      });
    }
  }

  private readonly pending = new Set<Promise<void>>();

  private background(p: Promise<void>): void {
    this.pending.add(p);
    void p.finally(() => this.pending.delete(p));
  }

  /** Waits for running replies and background work (checkpoints) to finish, for at most maxMs. */
  async settle(maxMs = Infinity): Promise<void> {
    const end = Date.now() + maxMs;
    while (this.pending.size && Date.now() < end) {
      const all = Promise.allSettled([...this.pending]);
      if (maxMs === Infinity) await all;
      else await Promise.race([all, new Promise((r) => setTimeout(r, Math.max(0, end - Date.now())).unref())]);
    }
  }

  private async saveCheckpoint(conv: Conversation): Promise<void> {
    try {
      const task = this.d.repo.getTask(conv.id) ?? this.d.repo.upsertTask(conv.id, conv.title);
      this.d.repo.addCheckpoint(task.id, await buildCheckpoint(this.d.repo, conv, this.d.repo.listMessages(conv.id)));
      this.bus.publish('checkpoint.updated', { conversationId: conv.id });
    } catch (e) {
      this.d.log.warn('workspace: checkpoint failed:', (e as Error).message);
    }
  }

  // ------------------------------------------------------------------ events from adapters

  private apply(run: ActiveRun, e: AgentEvent): void {
    const c = run.msg.content;
    const cid = run.conversationId;
    const changed = () => this.changed(run, true);
    switch (e.type) {
      case 'session.created':
      case 'session.resumed':
        if (e.nativeSessionId !== run.session.nativeSessionId) {
          this.d.repo.updateSession(run.session.id, { nativeSessionId: e.nativeSessionId, forkAt: undefined });
          run.session.nativeSessionId = e.nativeSessionId;
          run.session.forkAt = undefined;
        }
        break;
      case 'message.started':
        run.newText = true;
        if (e.model) run.model = e.model;
        if (e.effort) run.effort = e.effort;
        break;
      case 'message.delta': {
        if (!e.text) break;
        let idx = c.length - 1;
        if (run.newText || c[idx]?.type !== 'text') {
          c.push({ type: 'text', text: '' });
          idx = c.length - 1;
          run.newText = false;
          this.bus.publish('block.added', { conversationId: cid, messageId: run.msg.id, index: idx, block: c[idx] });
        }
        (c[idx] as { text: string }).text += e.text;
        this.bus.publish('message.delta', { conversationId: cid, messageId: run.msg.id, index: idx, text: e.text });
        this.changed(run, false);
        break;
      }
      case 'message.completed':
        // The full text, for providers that sent no deltas for this message.
        if (e.text && run.newText) {
          c.push({ type: 'text', text: e.text });
          changed();
        }
        run.newText = true;
        break;
      case 'tool.started':
        if (c.some((b) => b.type === 'tool_call' && b.id === e.id)) break;
        c.push({ type: 'tool_call', id: e.id, tool: e.tool, title: redactText(e.title).slice(0, 2000), input: e.input ? redactText(e.input).slice(0, 20000) : undefined, status: 'running' });
        run.newText = true;
        changed();
        break;
      case 'tool.output': {
        const idx = c.findIndex((b) => b.type === 'tool_call' && b.id === e.id);
        if (idx < 0) break;
        const b = c[idx] as Extract<ContentBlock, { type: 'tool_call' }>;
        const delta = redactText(e.delta);
        b.output = tail((b.output ?? '') + delta, MAX_TOOL_OUTPUT);
        this.bus.publish('tool.output', { conversationId: cid, messageId: run.msg.id, index: idx, delta });
        this.changed(run, false);
        break;
      }
      case 'tool.completed': {
        const b = c.find((x): x is Extract<ContentBlock, { type: 'tool_call' }> => x.type === 'tool_call' && x.id === e.id);
        if (!b) break;
        b.status = e.status;
        if (e.output !== undefined) b.output = tail(redactText(e.output), MAX_TOOL_OUTPUT);
        if (e.exitCode !== undefined) b.exitCode = e.exitCode;
        if (e.files) b.files = e.files.slice(0, 200);
        changed();
        break;
      }
      case 'diff.updated':
        this.bus.publish('diff.updated', { conversationId: cid, diff: e.diff.slice(0, 500_000) });
        break;
      case 'usage.updated': {
        const u = run.usage;
        const add = (a: number | undefined, b: number | undefined) => (b === undefined ? a : (a ?? 0) + b);
        u.inputTokens = add(u.inputTokens, e.usage.inputTokens);
        u.outputTokens = add(u.outputTokens, e.usage.outputTokens);
        u.cachedTokens = add(u.cachedTokens, e.usage.cachedTokens);
        if (e.usage.context) u.context = e.usage.context; // the last word counts, not the sum
        if (e.usage.costUsd !== undefined) {
          u.costUsd = add(u.costUsd, e.usage.costUsd);
          u.costSource = e.usage.costSource ?? 'provider';
        }
        if (e.model) run.model = e.model;
        if (e.effort) run.effort = e.effort;
        break;
      }
      case 'rate_limit.updated':
        this.onRateLimits(run.profile.id, e.snapshot);
        break;
      case 'rate_limit.reached': {
        run.failed = true;
        if (isMetered(run.profile.billingType)) {
          // An API rate limit (429) is short-lived: say so and let the user retry. It never pauses the profile.
          c.push({ type: 'error', code: 'rate_limited', message: `The API is rate limiting requests: ${redactText(e.message)} Wait a moment, then retry.`, retryable: true });
          changed();
          break;
        }
        const prev = this.d.repo.getRateLimits(run.profile.id);
        this.onRateLimits(run.profile.id, { windows: prev?.windows ?? [], plan: prev?.plan, extraUsage: prev?.extraUsage, reached: true, reachedUntil: e.resetsAt, updatedAt: Date.now() });
        c.push({ type: 'error', code: 'limit_reached', message: redactText(e.message), retryable: false });
        changed();
        break;
      }
      case 'web.prompt':
        c.push({ type: 'web_prompt', prompt: e.text, state: 'waiting' });
        changed();
        break;
      case 'question':
        this.showQuestion(run, { questions: e.questions }, false);
        break;
      case 'notice':
        c.push({ type: 'notice', text: redactText(e.text).slice(0, 4000) });
        run.newText = true;
        changed();
        break;
      case 'error':
        if (run.abort.signal.aborted) break; // a process ending because it was stopped is not an error
        run.failed = true;
        c.push({ type: 'error', message: redactText(e.message).slice(0, 4000), code: e.code, retryable: e.retryable });
        run.newText = true;
        changed();
        break;
      case 'runtime.disconnected':
        run.failed = true;
        c.push({ type: 'error', code: 'runtime_disconnected', message: `The agent’s program stopped: ${redactText(e.message).slice(0, 1000)}`, retryable: true });
        changed();
        break;
    }
  }

  /** A conversation's messages as they are right now, including text of a running reply that is not saved yet. */
  messages(conversationId: string): Message[] {
    const run = this.runs.get(conversationId);
    return this.d.repo.listMessages(conversationId).map((m) => (run && m.id === run.msg.id ? { ...m, content: structuredClone(run.msg.content) } : m));
  }

  /** Saves streamed content at most every flushMs; structural changes are pushed to clients right away. */
  private changed(run: ActiveRun, structural: boolean): void {
    if (structural) this.bus.publish('message.updated', { conversationId: run.conversationId, message: { ...run.msg, content: run.msg.content } });
    run.dirty = true;
    if (run.timer) return;
    run.timer = setTimeout(() => {
      run.timer = undefined;
      if (!run.dirty || !this.runs.has(run.conversationId)) return;
      run.dirty = false;
      this.d.repo.updateMessage(run.msg.id, { content: run.msg.content, model: run.model, effort: run.effort });
    }, this.d.flushMs ?? 400);
  }

  onRateLimits(profileId: string, snap: RateLimitSnapshot): void {
    this.d.repo.setRateLimits(profileId, snap);
    this.bus.publish('rate_limits.updated', { profileId, snapshot: snap });
    const policy = getPolicy(this.d.repo);
    const profile = this.d.repo.getProfile(profileId);
    if (!profile) return;
    const top = snap.windows.reduce((m, w) => Math.max(m, w.usedPercent), 0);
    const level = snap.reached ? 'reached' : top >= policy.notifyAtPercent ? 'near' : '';
    const key = `${level}:${snap.windows.map((w) => w.resetsAt ?? '').join(',')}`;
    if (!level || this.limitNotified.get(profileId) === key) return;
    if (level === 'reached' && !policy.notifyOnExhausted) return;
    this.limitNotified.set(profileId, key);
    this.d.notify?.({
      kind: 'limit',
      title: level === 'reached' ? `${profile.displayName}: usage limit reached` : `${profile.displayName}: ${Math.round(top)}% used`,
      body: level === 'reached' ? 'New turns on this profile are paused until the limit resets.' : 'You are close to this plan’s usage limit.',
      tag: `limit:${profileId}`,
      url: '/#usage',
    });
  }

  // ------------------------------------------------------------------ permissions

  private askPermission(run: ActiveRun, conv: Conversation, req: PermissionRequest): Promise<PermissionDecision> {
    const c = run.msg.content;
    if (conv.mode !== 'agent') {
      c.push({ type: 'notice', text: `${CHAT_DENY} (Declined: ${redactText(req.title).slice(0, 200)})` });
      this.changed(run, true);
      return Promise.resolve('deny');
    }
    if (run.abort.signal.aborted) return Promise.reject(new Error('stopped'));
    // Unique per request, even if a provider reuses its own ids across restarts.
    const id = `${String(req.id).slice(0, 150) || 'perm'}~${crypto.randomBytes(4).toString('hex')}`;
    const options = req.options.filter((o): o is PermissionDecision => o === 'allow' || o === 'allow-session' || o === 'deny');
    if (!options.includes('deny')) options.push('deny');
    c.push({
      type: 'permission',
      id,
      kind: req.kind,
      title: redactText(req.title).slice(0, 2000),
      detail: req.detail ? redactText(req.detail).slice(0, 20000) : undefined,
      cwd: req.cwd,
      state: 'pending',
      options,
    });
    const index = c.length - 1;
    run.newText = true;
    this.d.repo.logPermission({ id, conversationId: conv.id, profileId: run.profile.id, kind: req.kind, summary: redactText(req.title).slice(0, 500) });
    this.changed(run, true);
    this.d.notify?.({
      kind: 'approval',
      conversationId: conv.id,
      title: 'Approval needed',
      body: { list: [{ action: redactText(req.title).slice(0, 140) }, { name: conv.title }] },
      tag: `perm:${conv.id}`,
      url: `/#c=${encodeURIComponent(conv.id)}`,
    });
    const answer = new Promise<PermissionDecision>((resolve, reject) => {
      run.permissions.set(id, { resolve, reject, index });
    });
    this.publishRuns(); // now that the request is pending, so the run shows as waiting
    return answer;
  }

  decidePermission(conversationId: string, permissionId: string, decision: unknown, who: Who): void {
    const run = this.runs.get(conversationId);
    const p = run?.permissions.get(permissionId);
    if (!run || !p) {
      // The first answer counts. Whoever comes second is told what was decided, and nothing runs twice.
      const earlier = this.d.repo.getPermission(conversationId, permissionId);
      if (earlier?.decision) throw new WorkspaceError(409, 'already_answered', `Already answered: ${earlier.decision === 'deny' ? 'denied' : 'allowed'}${earlier.decidedBy ? ` from ${earlier.decidedBy}` : ''}.`);
      throw new WorkspaceError(410, 'gone', 'This request is no longer waiting for an answer.');
    }
    const b = run.msg.content[p.index];
    if (b?.type !== 'permission') throw new WorkspaceError(410, 'gone', 'This request is no longer waiting for an answer.');
    if (decision !== 'allow' && decision !== 'allow-session' && decision !== 'deny') throw new WorkspaceError(400, 'bad_decision', 'Unknown answer.');
    if (!b.options.includes(decision)) throw new WorkspaceError(400, 'bad_decision', 'That answer isn’t offered for this request.');
    b.state = decision === 'deny' ? 'denied' : 'allowed';
    b.decision = decision;
    b.by = who.name.slice(0, 80);
    run.permissions.delete(permissionId);
    this.d.repo.decidePermission(permissionId, decision, who.name);
    p.resolve(decision);
    this.changed(run, true);
    this.publishRuns();
  }

  // ------------------------------------------------------------------ questions of the agent

  private ask(run: ActiveRun, req: AskRequest): Promise<string[][] | undefined> {
    if (run.abort.signal.aborted || req.signal?.aborted) return Promise.reject(new Error('stopped'));
    const block = this.showQuestion(run, req, true);
    return new Promise((resolve, reject) => {
      run.questions.set(block.id, { resolve, reject, block, req });
      req.signal?.addEventListener('abort', () => {
        if (!run.questions.delete(block.id)) return;
        block.state = 'expired';
        reject(new Error('withdrawn'));
        this.changed(run, true);
        this.publishRuns();
      });
    });
  }

  private showQuestion(run: ActiveRun, req: Pick<AskRequest, 'questions' | 'from' | 'text'>, waits: boolean): QuestionBlock {
    const text = (s: string | undefined, max: number) => (s ? redactText(s).slice(0, max) : undefined);
    const block: QuestionBlock = {
      type: 'question',
      id: `ask~${crypto.randomBytes(8).toString('hex')}`,
      from: text(req.from, 200),
      text: text(req.text, 4000),
      // As many as come: leaving one out would leave the agent without an answer it needs.
      questions: req.questions.map((q) => ({ ...q, title: text(q.title, 2000)!, detail: text(q.detail, 2000), options: q.options?.map((o) => ({ label: text(o.label, 500)!, detail: text(o.detail, 1000) })) })),
      state: 'pending',
      waits,
    };
    run.msg.content.push(block);
    run.newText = true;
    this.changed(run, true);
    this.publishRuns();
    this.d.notify?.({
      kind: 'approval',
      conversationId: run.conversationId,
      title: 'A question for you',
      body: { list: [{ name: block.questions[0].title.slice(0, 140) }, { name: this.d.repo.getConversation(run.conversationId)?.title ?? '' }] },
      tag: `ask:${run.conversationId}`,
      url: `/#c=${encodeURIComponent(run.conversationId)}`,
    });
    return block;
  }

  /** `all`: also the ones that were asked in passing. */
  private dropQuestions(run: ActiveRun, all: boolean): void {
    for (const q of run.questions.values()) q.reject(new Error('run ended'));
    run.questions.clear();
    for (const b of openQuestions(run.msg)) if (b.waits || all) b.state = 'expired';
  }

  /** Answers a question, or skips it without `answers`. */
  async answerQuestion(conversationId: string, questionId: string, input: { answers?: unknown }, who: Who): Promise<void> {
    this.mustConv(conversationId);
    const run = this.runs.get(conversationId);
    const msg = run?.msg ?? this.d.repo.listMessages(conversationId).findLast((m) => m.role === 'assistant');
    const b = msg?.content.find((x): x is QuestionBlock => x.type === 'question' && x.id === questionId);
    if (b?.state === 'answered' || b?.state === 'skipped') throw new WorkspaceError(409, 'already_answered', b.by ? `Already answered from ${b.by}.` : 'Already answered.');
    const pending = run?.questions.get(questionId);
    if (!msg || !b || b.state !== 'pending' || (b.waits && !pending)) throw new WorkspaceError(410, 'gone', 'This request is no longer waiting for an answer.');
    let answers: string[][] | undefined;
    if (input.answers !== undefined) {
      try {
        answers = checkAnswers(b.questions, input.answers);
        pending?.req.check?.(asAsked(answers, b.questions, pending.req.questions));
      } catch (e) {
        throw new WorkspaceError(400, 'bad_answer', (e as Error).message);
      }
    }
    // Marked before it is sent, so that a second device can't answer it too in the meantime.
    b.state = answers ? 'answered' : 'skipped';
    b.answers = answers?.map((a, i) => (b.questions[i].secret && a.length ? [SECRET] : a));
    b.by = who.name.slice(0, 80);
    if (run && pending) {
      run.questions.delete(questionId);
      pending.resolve(answers && asAsked(answers, b.questions, pending.req.questions));
      this.changed(run, true);
      this.publishRuns();
      return;
    }
    const text = answers ? answerText(b.questions, answers) : NO_ANSWER;
    const reopen = () => {
      b.state = 'pending';
      b.answers = b.by = undefined;
    };
    if (run) {
      const adapter = this.adapter(run.profile.providerId);
      const taken = run.session.nativeSessionId && (await adapter?.steer?.(run.profile, run.session.nativeSessionId, text).catch(() => false));
      if (!taken) reopen();
      if (this.runs.get(conversationId) === run) this.changed(run, true);
      else this.keep(msg);
      this.publishRuns();
      if (!taken) throw new WorkspaceError(409, 'busy', 'The agent’s turn has just ended. Send the answer again.');
      return;
    }
    this.keep(msg);
    if (!answers) return; // nothing is running that waits for it
    try {
      await this.send(conversationId, { text }, who);
    } catch (e) {
      reopen();
      this.keep(msg);
      throw e;
    }
  }

  /** Closes the questions asked in passing: a message of the user's own is an answer too, and a new reply leaves them behind. */
  private closeQuestions(m: Message | undefined, state: 'answered' | 'expired'): boolean {
    const open = m ? openQuestions(m).filter((b) => !b.waits) : [];
    for (const b of open) b.state = state;
    return open.length > 0;
  }

  /** Stores a finished message that changed. */
  private keep(m: Message): void {
    this.d.repo.updateMessage(m.id, { content: m.content });
    this.bus.publish('message.updated', { conversationId: m.conversationId, message: this.d.repo.getMessage(m.id) });
  }

  // ------------------------------------------------------------------ questions for a provider's own web app

  private webPrompt(conversationId: string, messageId: string): { m: Message; b: Extract<ContentBlock, { type: 'web_prompt' }> } {
    this.mustConv(conversationId);
    const m = this.d.repo.getMessage(messageId);
    const b = m?.conversationId === conversationId ? m.content.find((x) => x.type === 'web_prompt') : undefined;
    if (!m || !b) throw new WorkspaceError(404, 'not_found', 'That question no longer exists.');
    return { m, b };
  }

  /** The question with the conversation before it, for a chat in the web app that doesn't know it yet. */
  fullPrompt(conversationId: string, messageId: string): string {
    const { m, b } = this.webPrompt(conversationId, messageId);
    if (b.prompt.startsWith(HANDOFF_HEADER)) return b.prompt; // it has the context already
    const before = this.d.repo.listMessages(conversationId).filter((x) => x.seq < m.seq);
    const asked = before.findLast((x) => x.role === 'user');
    const seed = this.textSoFar(conversationId, before.filter((x) => x.seq < (asked?.seq ?? m.seq)));
    return seed ? HANDOFF_HEADER + seed + '\n\n---\n\n' + b.prompt : b.prompt;
  }

  /** Keeps the answer the user brought back. A second one replaces the first (the wrong text was pasted, say). */
  answerPrompt(conversationId: string, messageId: string, text: string): Message {
    const { m, b } = this.webPrompt(conversationId, messageId);
    if (this.runs.get(conversationId)?.msg.id === messageId) throw new WorkspaceError(409, 'busy', 'The question is still being prepared.');
    const lines = (s: string) => s.replace(/\r\n?/g, '\n').trim();
    const t = lines(String(text ?? ''));
    if (!t) throw new WorkspaceError(400, 'empty', 'Paste the answer first.');
    if (t.length > MAX_TEXT) throw new WorkspaceError(413, 'too_long', 'That answer is too long.');
    if (t === lines(b.prompt) || t.startsWith(HANDOFF_HEADER.trim())) throw new WorkspaceError(400, 'is_prompt', 'That is the question, not the answer. Copy the answer first.');
    const content: ContentBlock[] = [...m.content.filter((x) => x.type !== 'text').map((x) => (x === b ? { ...b, state: 'answered' as const } : x)), { type: 'text', text: t }];
    this.d.repo.updateMessage(m.id, { content });
    this.d.repo.touchConversation(conversationId);
    const out = this.d.repo.getMessage(m.id)!;
    this.bus.publish('message.updated', { conversationId, message: out });
    this.bus.publish('conversation.updated', { conversationId, conversation: this.d.repo.getConversation(conversationId) });
    return out;
  }

  // ------------------------------------------------------------------ interrupt and steer

  /** With a message id, only that reply is stopped: a late Stop can't hit the next turn. */
  interrupt(conversationId: string, messageId?: string): boolean {
    const run = this.runs.get(conversationId);
    if (!run || (messageId && run.msg.id !== messageId)) return false;
    if (run.abort.signal.aborted) return true;
    run.abort.abort();
    for (const [id, p] of run.permissions) {
      const b = run.msg.content[p.index];
      if (b?.type === 'permission') b.state = 'expired';
      p.reject(new Error('stopped'));
      run.permissions.delete(id);
    }
    this.dropQuestions(run, true);
    this.changed(run, true);
    return true;
  }

  async steer(conversationId: string, text: string): Promise<Message> {
    const run = this.runs.get(conversationId);
    if (!run) throw new WorkspaceError(409, 'not_running', 'Nothing is running to add to. Send it as a new message.');
    const adapter = this.adapter(run.profile.providerId);
    const t = String(text ?? '').trim();
    if (!t) throw new WorkspaceError(400, 'empty', 'Type something first.');
    if (t.length > MAX_TEXT) throw new WorkspaceError(413, 'too_long', 'That message is too long.');
    if (!adapter?.steer || !adapter.capabilities(run.profile).steer || !run.session.nativeSessionId) {
      throw new WorkspaceError(409, 'no_steer', `${run.profile.displayName} can’t take input while it works. Wait, or stop it and send again.`);
    }
    const ok = await adapter.steer(run.profile, run.session.nativeSessionId, t);
    if (!ok) throw new WorkspaceError(409, 'no_steer', 'The agent did not accept the extra input (its turn may have just ended).');
    if (this.closeQuestions(run.msg, 'answered')) {
      this.changed(run, true);
      this.publishRuns();
    }
    const m = this.d.repo.addMessage({ conversationId, role: 'user', content: [{ type: 'text', text: t }, { type: 'notice', text: STEERED }], status: 'complete', profileId: run.profile.id, providerId: run.profile.providerId });
    this.bus.publish('message.created', { conversationId, message: m });
    return m;
  }

  /** How full the context of the conversation's session is. */
  context(conversationId: string): ContextState | undefined {
    return contextState(this.messages(conversationId), this.d.repo.listSessions(conversationId).findLast((s) => s.status !== 'closed'));
  }

  // ------------------------------------------------------------------ switching profiles (handoff)

  async previewSwitch(conversationId: string, toProfileId: string, strategy?: HandoffStrategy): Promise<HandoffPreview> {
    const { repo } = this.d;
    const conv = this.mustConv(conversationId);
    const to = repo.getProfile(toProfileId);
    if (!to) throw new WorkspaceError(400, 'bad_profile', 'That profile no longer exists.');
    return previewHandoff(repo, conv, repo.getProfile(conv.activeProfileId), to, strategy);
  }

  /** Moves the conversation to another profile with the text the user saw (and maybe edited) in the preview. */
  async switchProfile(conversationId: string, input: { toProfileId: string; strategy?: HandoffStrategy; text?: string; model?: string; effort?: string; confirm?: boolean }, who: Who): Promise<Conversation> {
    const { repo } = this.d;
    const conv = this.mustConv(conversationId);
    this.mustBeIdle(conversationId, 'Wait for the reply to finish, or stop it, before switching.');
    const to = repo.getProfile(input.toProfileId);
    if (!to) throw new WorkspaceError(400, 'bad_profile', 'That profile no longer exists.');
    const adapter = this.adapter(to.providerId);
    if (!adapter) throw new WorkspaceError(400, 'no_adapter', 'That provider is not available.');
    if (conv.mode === 'agent' && !adapter.capabilities(to).agent) throw new WorkspaceError(400, 'no_agent', `${to.displayName} can only chat. Switch this conversation to chat mode first.`);
    const from = repo.getProfile(conv.activeProfileId);
    const model = input.model ? String(input.model).slice(0, 100) : undefined;
    if (model && !/^[\w.:/@[\]-]{1,100}$/.test(model)) throw new WorkspaceError(400, 'bad_model', 'That model name is not valid.');
    const effort = checkEffort(input.effort);
    const hasMessages = repo.listMessages(conversationId).some((m) => m.role === 'user' || m.role === 'assistant');

    if (!hasMessages) {
      repo.closeSessions(conversationId);
      const out = repo.updateConversation(conversationId, { activeProfileId: to.id, model, effort })!;
      this.bus.publish('conversation.updated', { conversationId, conversation: out });
      return out;
    }
    const preview = await previewHandoff(repo, conv, from, to, input.strategy);
    if (preview.strategy === 'native') {
      const out = repo.updateConversation(conversationId, { model, effort })!;
      this.bus.publish('conversation.updated', { conversationId, conversation: out });
      return out;
    }
    if (input.confirm !== true) throw new WorkspaceError(400, 'needs_confirm', 'Review what will be sent to the other profile, then confirm.');
    const text = typeof input.text === 'string' ? input.text.slice(0, MAX_TEXT) : preview.text;

    const lastSeq = repo.listMessages(conversationId).reduce((m, x) => Math.max(m, x.seq), 0);
    repo.closeSessions(conversationId);
    repo.createSession({
      conversationId,
      profileId: to.id,
      providerId: to.providerId,
      workingDir: conv.workingDir,
      mode: conv.mode,
      startSeq: lastSeq + 1,
      capabilities: adapter.capabilities(to),
      seedContext: text.trim() || undefined,
    });
    if (preview.strategy === 'checkpoint' && preview.checkpoint) {
      const task = repo.getTask(conversationId) ?? repo.upsertTask(conversationId, preview.checkpoint.objective);
      repo.addCheckpoint(task.id, preview.checkpoint);
    }
    const m = repo.addMessage({
      conversationId,
      role: 'event',
      status: 'complete',
      content: [
        {
          type: 'handoff',
          strategy: preview.strategy,
          fromProfileId: from?.id,
          toProfileId: to.id,
          fromLabel: from?.displayName,
          toLabel: to.displayName,
          newSession: true,
          contextChars: text.length,
          note:
            (preview.strategy === 'checkpoint' ? 'A checkpoint summary' : 'The recent conversation text') +
            ` (${text.length.toLocaleString()} characters) will be sent with the next message. Nothing else was carried over.`,
        },
      ],
      profileId: to.id,
      providerId: to.providerId,
    });
    void who;
    const out = repo.updateConversation(conversationId, { activeProfileId: to.id, model, effort })!;
    this.bus.publish('message.created', { conversationId, message: m });
    this.bus.publish('conversation.updated', { conversationId, conversation: out, sessions: repo.listSessions(conversationId).map(sessionView), context: null });
    return out;
  }

  // ------------------------------------------------------------------ pinned requirements

  private pinTexts(conversationId: string): string[] {
    return this.d.repo.listPins(conversationId).map((p) => p.text);
  }

  addPin(conversationId: string, text: string, messageId?: string): Pin {
    this.mustConv(conversationId);
    const t = text.trim();
    if (!t) throw new WorkspaceError(400, 'empty', 'Type what should be remembered.');
    if (t.length > 2000) throw new WorkspaceError(413, 'too_long', 'That is too long to pin. Pin the sentence that matters.');
    const pins = this.d.repo.listPins(conversationId);
    const same = pins.find((p) => p.text === t);
    if (same) return same;
    if (pins.length >= 50) throw new WorkspaceError(409, 'too_many', 'There are already 50 pins here. Remove one first.');
    if (messageId && this.d.repo.getMessage(messageId)?.conversationId !== conversationId) messageId = undefined;
    const pin = this.d.repo.addPin(conversationId, t, messageId);
    this.bus.publish('pins.updated', { conversationId, pins: this.d.repo.listPins(conversationId) });
    return pin;
  }

  removePin(conversationId: string, id: string): boolean {
    const ok = this.d.repo.deletePin(conversationId, id);
    if (ok) this.bus.publish('pins.updated', { conversationId, pins: this.d.repo.listPins(conversationId) });
    return ok;
  }

  // ------------------------------------------------------------------ moving to another computer

  previewTransfer(conversationId: string, strategy?: HandoffStrategy): Promise<TransferPreview> {
    return previewTransfer(this.d.repo, this.mustConv(conversationId), strategy);
  }

  /** Starts a new conversation here from text that another computer's conversation handed over. The original stays there. */
  receiveTransfer(input: { title: string; text: string; pins: string[]; attachmentIds?: string[]; fromHost: string; strategy: HandoffStrategy; profileId: string; mode: Mode; workingDir?: string; model?: string; confirm: boolean }, who: Who): Conversation {
    const { repo } = this.d;
    if (!input.confirm) throw new WorkspaceError(400, 'needs_confirm', 'Review what will be sent to the other computer, then confirm.');
    const text = input.text.trim();
    if (!text) throw new WorkspaceError(400, 'empty', 'There is nothing to hand over.');
    const to = repo.getProfile(input.profileId);
    if (!to) throw new WorkspaceError(400, 'bad_profile', 'That profile no longer exists.');
    const adapter = this.adapter(to.providerId);
    if (!adapter) throw new WorkspaceError(400, 'no_adapter', 'That provider is not available.');
    const files = this.attached(undefined, input.attachmentIds);
    const caps = adapter.capabilities(to);
    if (!caps.images && files.some((b) => b.type === 'image')) throw new WorkspaceError(400, 'no_images', `${to.displayName} can’t take images here.`);
    if (caps.pdf === 'none' && files.some((b) => kindOf(b.mime) === 'pdf')) throw new WorkspaceError(400, 'no_pdf', `${to.displayName} can’t take PDFs here.`);
    const conv = this.createConversation({ title: input.title, profileId: to.id, mode: input.mode, workingDir: input.workingDir, model: input.model }, who);
    repo.setConversationSource(conv.id, `handoff:${input.fromHost}`.slice(0, 100));
    for (const p of input.pins) repo.addPin(conv.id, p);
    repo.createSession({ conversationId: conv.id, profileId: to.id, providerId: to.providerId, workingDir: conv.workingDir, mode: conv.mode, startSeq: 1, capabilities: adapter.capabilities(to), seedContext: text });
    repo.linkAttachments(conv.id, files.map((b) => b.attachmentId));
    const message = repo.addMessage({
      conversationId: conv.id,
      role: 'event',
      status: 'complete',
      content: [{
        type: 'handoff', strategy: input.strategy, toProfileId: to.id, fromLabel: input.fromHost, toLabel: to.displayName, newSession: true, contextChars: text.length,
        note: `${input.strategy === 'checkpoint' ? 'A checkpoint summary' : 'The conversation text'} (${text.length.toLocaleString()} characters) from ${input.fromHost} will be sent with the next message. ${files.length ? 'The files below go with it, and the original conversation stays there.' : 'No files came along, and the original conversation stays there.'}`,
      }, ...files],
      profileId: to.id,
      providerId: to.providerId,
    });
    const out = repo.getConversation(conv.id)!;
    this.bus.publish('message.created', { conversationId: conv.id, message });
    this.bus.publish('conversation.updated', { conversationId: conv.id, conversation: out });
    return out;
  }

  // ------------------------------------------------------------------ attachments

  addAttachment(conversationId: string | undefined, name: string, mime: string, data: Buffer): { id: string; name: string; mime: string; size: number } {
    const f = readUpload(name, mime, data);
    if (conversationId) this.mustConv(conversationId);
    const dir = path.join(this.d.dataDir, 'attachments');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${crypto.randomUUID()}.${f.ext}`);
    fs.writeFileSync(file, f.data);
    const clean = name.replace(/[\\/:*?"<>|\0]/g, '_').slice(0, 120) || `file.${f.ext}`;
    const id = this.d.repo.addAttachment({ conversationId, name: clean, mime: f.mime, size: f.data.length, path: file });
    return { id, name: clean, mime: f.mime, size: f.data.length };
  }

  // ------------------------------------------------------------------ helpers

  private mustConv(id: string): Conversation {
    const c = this.d.repo.getConversation(id);
    if (!c) throw new WorkspaceError(404, 'not_found', 'That conversation no longer exists.');
    return c;
  }

  private publishRuns(): void {
    this.bus.publish('runs.updated', { runs: this.activeRuns() });
  }

  private disposed = false;

  dispose(): void {
    this.disposed = true;
    for (const r of this.runs.values()) r.abort.abort();
    for (const a of Object.values(this.d.adapters)) a?.dispose();
  }

  /** Like dispose, but first lets the stopped replies record that they were stopped (for at most maxMs). */
  async shutdown(maxMs = 3000): Promise<void> {
    this.disposed = true;
    for (const r of this.runs.values()) r.abort.abort();
    await this.settle(maxMs);
    for (const a of Object.values(this.d.adapters)) a?.dispose();
  }
}

type FileBlock = Extract<ContentBlock, { type: 'image' | 'attachment' }>;

const openQuestions = (m: Message): QuestionBlock[] => m.content.filter((b): b is QuestionBlock => b.type === 'question' && b.state === 'pending');

/** The page shows cleaned-up options. The agent gets the ones it offered. */
function asAsked(answers: string[][], shown: Question[], asked: Question[]): string[][] {
  return answers.map((a, i) => a.map((t) => asked[i].options?.[shown[i].options?.findIndex((o) => o.label === t) ?? -1]?.label ?? t));
}

export function plainText(m: Message): string {
  return m.content
    .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text)
    .join('\n\n')
    .trim();
}

function firstError(m: Message): string | undefined {
  const e = m.content.find((b): b is Extract<ContentBlock, { type: 'error' }> => b.type === 'error');
  return e?.message;
}

function titleFrom(text: string): string {
  const line = text.split(/\r?\n/).find((l) => l.trim()) ?? text;
  const t = line.replace(/\s+/g, ' ').trim();
  return t.length > 60 ? t.slice(0, 57) + '…' : t;
}

function tail(s: string, n: number): string {
  return s.length > n ? '…' + s.slice(s.length - n) : s;
}

function safeName(id: string): string {
  return id.replace(/[^a-zA-Z0-9-]/g, '');
}

/** Merges consecutive same-role turns (user/assistant must alternate, starting with the user). */
function alternate(h: HistoryTurn[]): HistoryTurn[] {
  const out: HistoryTurn[] = [];
  for (const x of h) {
    const last = out[out.length - 1];
    if (last && last.role === x.role) {
      last.text += '\n\n' + x.text;
      last.images = [...last.images, ...x.images];
      last.documents = [...last.documents, ...x.documents];
    } else out.push({ ...x });
  }
  while (out.length && out[0].role !== 'user') out.shift();
  return out;
}

const isHandoff = (m: Message): boolean => m.content.some((b) => b.type === 'handoff');

const STEERED = 'Added while the agent was working.';
/** Added to a turn that was running already: it has no reply of its own. */
const wasSteered = (m: Message): boolean => m.role === 'user' && m.content.some((b) => b.type === 'notice' && b.text === STEERED);

/** One folder is the other, or is in it. */
function overlap(a: string, b: string): boolean {
  const [x, y] = [a, b].map((p) => path.resolve(p).toLowerCase() + path.sep);
  return x.startsWith(y) || y.startsWith(x);
}

/** An agent doesn't see that its files were put back: it is told with the next message. */
function undoneNote(events: Message[]): string {
  const files = events.flatMap((m) => m.content.flatMap((b) => (b.type === 'files' && b.undid ? b.files.map((f) => f.path) : [])));
  if (!files.length) return '';
  const names = [...new Set(files)];
  return `(Since your last reply, the user put files back to an earlier version. Read them again before you rely on them: ${names.slice(0, 50).join(', ')}${names.length > 50 ? ' and others' : ''})\n\n`;
}
