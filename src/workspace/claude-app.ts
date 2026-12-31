// A Claude Code conversation of the workspace that also goes on somewhere else on this PC: in the Claude app, where it can
// be sent, or in a terminal. Both use the same session, which Claude Code keeps in a file. What is written there is
// added here. Two programs never write to one session: while the other one has it open, the workspace goes on in a copy.
import { isNativeId } from './adapters/local.ts';
import type { AgentAdapter } from './adapters/types.ts';
import { localSource, sessionView, WorkspaceError, type EventBus } from './engine.ts';
import { profileEnv } from './profiles.ts';
import type { Repo } from './repo.ts';
import type { AgentSession, Conversation, Message, Profile } from './types.ts';
import { versionLess } from '../agents/defs.ts';
import type { Logger } from '../log.ts';
import type { SessionView } from '../types.ts';

/** The first Claude Code that takes --desktop with --resume. */
const NEEDS = '2.1.285';

export const WENT_ON = 'What follows was written in Claude Code outside this workspace, for example in the Claude app on the PC. Commands and file changes are not shown.';
export const SENT = 'Sent to the Claude app on the PC. What you write there also appears here. What you write here from now on is only there after you send it again.';

interface Deps {
  repo: Repo;
  bus: () => EventBus;
  adapter: () => AgentAdapter | undefined;
  log: Logger;
  /** Claude Code's program, and its version. */
  exe: () => string | undefined;
  version: () => string | undefined;
  /** Runs it in a console of its own that isn't shown: --desktop refuses to work without one. Its exit code. */
  run: (file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) => Promise<number | undefined>;
  dryRun?: boolean;
}

interface Open {
  busy: boolean;
  desktop: boolean;
  at: number;
}

export class ClaudeApp {
  private readonly d: Deps;
  /** The Claude Code sessions that are open on this PC, as the monitor sees them. */
  private open = new Map<string, Open>();
  private readonly catching = new Map<string, Promise<number>>();
  /** When the file of a session was changed the last time it was read: nothing new until it is changed again. */
  private readonly read = new Map<string, number>();

  constructor(d: Deps) {
    this.d = d;
  }

  /** The monitor looked again. What was added to a conversation of the workspace is taken over once the reply is complete. */
  seen(views: SessionView[]): void {
    const before = this.open;
    this.open = new Map();
    for (const v of views) {
      if (v.agent !== 'claude' || !v.alive || !v.sessionId) continue;
      const now = { busy: v.busy, desktop: v.host === 'desktop', at: v.lastActivityAt ?? 0 };
      this.open.set(v.sessionId, now);
      const old = before.get(v.sessionId);
      if (now.busy || (old && old.at === now.at && !old.busy)) continue;
      const id = this.conversationOf(v.sessionId);
      if (id) void this.catchUp(id);
    }
  }

  isOpen(nativeId: string): boolean {
    return this.open.has(nativeId);
  }

  /** The conversation that goes on in this session now. */
  conversationOf(nativeId: string): string | undefined {
    if (!isNativeId(nativeId)) return undefined;
    const rows = this.d.repo.db.prepare("select conversation_id as id from agent_sessions where provider_id = 'claude-code' and native_session_id = ? and status != 'closed'").all(nativeId) as { id: string }[];
    return rows.find((r) => this.own(r.id)?.session.nativeSessionId === nativeId)?.id;
  }

  /** The session a conversation has for itself: not one that is still the user's, or that the next message copies. */
  private own(conversationId: string): { conv: Conversation; session: AgentSession & { nativeSessionId: string; workingDir: string }; profile: Profile } | undefined {
    const { repo } = this.d;
    const conv = repo.getConversation(conversationId);
    const session = repo.currentSession(conversationId);
    const profile = repo.getProfile(session?.profileId);
    if (!conv || !session?.nativeSessionId || !session.workingDir || !profile || session.providerId !== 'claude-code' || session.mode !== 'agent' || session.forkAt) return undefined;
    if (conv.source === localSource('claude-code', session.nativeSessionId)) return undefined;
    return { conv, session: session as AgentSession & { nativeSessionId: string; workingDir: string }, profile };
  }

  /** Before something is sent: what was written elsewhere belongs before it. `ask`: the device wants to know before it goes on in a copy. */
  async ready(conversationId: string, ask = false): Promise<void> {
    const own = this.own(conversationId);
    if (!own) return;
    if (this.open.get(own.session.nativeSessionId)?.busy) throw new WorkspaceError(409, 'busy_elsewhere', 'Claude is still working on this conversation outside the workspace, for example in the Claude app. Wait until it is done.');
    if (ask && this.open.has(own.session.nativeSessionId)) throw new WorkspaceError(409, 'would_copy', 'This conversation is still open on the PC, in the Claude app or in a terminal.');
    await this.catchUp(conversationId);
  }

  /** Adds what was written in the session outside the workspace. Returns how many messages that were. */
  catchUp(conversationId: string): Promise<number> {
    const running = this.catching.get(conversationId);
    if (running) return running;
    const p = this.catchUpNow(conversationId)
      .catch((e) => {
        this.d.log.debug('workspace: a session could not be read again:', (e as Error).message);
        return 0;
      })
      .finally(() => this.catching.delete(conversationId));
    this.catching.set(conversationId, p);
    return p;
  }

  private async catchUpNow(conversationId: string): Promise<number> {
    const { repo } = this.d;
    const adapter = this.d.adapter();
    const own = this.own(conversationId);
    if (!own || own.session.status === 'running' || !adapter?.localChangedAt || !adapter.readLocal) return 0;
    const { session, profile } = own;
    const changed = await adapter.localChangedAt(profile, session.nativeSessionId, session.workingDir);
    if (!changed || changed <= session.updatedAt || changed === this.read.get(session.id)) return 0;
    const { messages } = await adapter.readLocal(profile, session.nativeSessionId);
    let fresh = messages.filter((m) => (m.createdAt ?? 0) > session.updatedAt);
    // A reply that is still being written is taken over when it is complete.
    const busy = !!this.open.get(session.nativeSessionId)?.busy;
    if (busy) fresh = fresh.slice(0, Math.max(0, fresh.findLastIndex((m) => m.role === 'user')));
    const now = repo.getSession(session.id);
    if (now?.status === 'running' || now?.updatedAt !== session.updatedAt || now.nativeSessionId !== session.nativeSessionId) return 0;
    if (!busy) this.read.set(session.id, changed);
    const sofar = repo.listMessages(conversationId);
    // The monitor looks every few seconds: a reply that had just begun can have been read before it was complete.
    const part = sofar.findLast((m) => m.role === 'assistant');
    const whole = part && !part.model && part.sessionId === session.id ? messages.find((m) => m.role === 'assistant' && m.createdAt === part.createdAt) : undefined;
    const grown = part && whole && part.content[0]?.type === 'text' && whole.text.length > part.content[0].text.length ? whole : undefined;
    if (!fresh.length && !grown) return 0;
    const added: Message[] = [];
    repo.tx(() => {
      if (grown) repo.updateMessage(part!.id, { content: [{ type: 'text', text: grown.text.slice(0, 500_000) }], nativeRef: grown.ref });
      if (!fresh.length) return;
      const told = sofar.findLastIndex((m) => m.role === 'event' && m.content[0]?.type === 'notice' && m.content[0].text === WENT_ON);
      if (told < 0 || sofar.slice(told).some((m) => m.role === 'assistant' && m.model)) added.push(repo.addMessage({ conversationId, role: 'event', content: [{ type: 'notice', text: WENT_ON }], createdAt: fresh[0].createdAt }));
      for (const m of fresh) {
        const message = repo.addMessage({ conversationId, role: m.role, content: [{ type: 'text', text: m.text.slice(0, 500_000) }], createdAt: m.createdAt, providerId: 'claude-code', profileId: profile.id, sessionId: session.id });
        if (m.ref) repo.updateMessage(message.id, { nativeRef: m.ref });
        added.push(message);
      }
      repo.sessionSeen(session.id, fresh.at(-1)!.createdAt!);
      repo.touchConversation(conversationId);
    });
    if (grown) this.d.bus().publish('conversation.rewritten', { conversationId });
    for (const message of added) this.d.bus().publish('message.created', { conversationId, message });
    this.d.bus().publish('conversation.updated', { conversationId, conversation: repo.getConversation(conversationId), sessions: repo.listSessions(conversationId).map(sessionView) });
    return fresh.length + (grown ? 1 : 0);
  }

  /** Opens the conversation in the Claude app on this PC, where it goes on in the same session. */
  async send(conversationId: string): Promise<{ ok: true; already?: boolean }> {
    const { repo } = this.d;
    const conv = repo.getConversation(conversationId);
    if (!conv) throw new WorkspaceError(404, 'not_found', 'That conversation no longer exists.');
    const current = repo.currentSession(conversationId);
    const profile = repo.getProfile(current?.profileId ?? conv.activeProfileId);
    if (profile?.providerId !== 'claude-code' || conv.mode !== 'agent') throw new WorkspaceError(409, 'not_claude', 'Only a conversation with Claude Code in a folder can go on in the Claude app.');
    if (profile.configDir || profile.billingType !== 'subscription') throw new WorkspaceError(409, 'other_login', 'The Claude app uses Claude Code’s own login. This conversation belongs to another one.');
    if (current?.status === 'running') throw new WorkspaceError(409, 'busy', 'Wait for the reply to finish, or stop it, before sending this conversation to the Claude app.');
    const own = this.own(conversationId);
    if (!own) throw new WorkspaceError(409, 'nothing_new', 'Nothing was written here yet, so there is nothing to send. Write a message first.');
    const id = own.session.nativeSessionId;
    // Nothing is written here while the app has it open: that would have gone to a copy.
    if (this.open.get(id)?.desktop) return { ok: true, already: true };
    if (this.open.has(id)) throw new WorkspaceError(409, 'open_elsewhere', 'This conversation is open in a terminal on the PC. Close it there first.');
    const exe = this.d.exe();
    const version = this.d.version();
    if (!exe) throw new WorkspaceError(409, 'not_installed', 'Claude Code is not installed on this PC.');
    if (version && versionLess(version, NEEDS)) throw new WorkspaceError(409, 'too_old', `This needs Claude Code ${NEEDS} or newer. Update it first: Monitor → Agents.`);
    if (this.d.dryRun) return { ok: true };
    const code = await this.d.run(exe, ['--desktop', '--resume', id], own.session.workingDir, profileEnv(profile));
    if (code !== 0) {
      this.d.log.warn(`workspace: claude --desktop ended with ${code ?? 'no answer'}`);
      throw new WorkspaceError(502, 'not_opened', 'Claude Code could not open it in the Claude app. Is the Claude app installed on the PC, and signed in to the same account?');
    }
    const last = repo.listMessages(conversationId).at(-1);
    if (last?.role !== 'event' || last.content[0]?.type !== 'notice' || last.content[0].text !== SENT) {
      const message = repo.addMessage({ conversationId, role: 'event', content: [{ type: 'notice', text: SENT }] });
      this.d.bus().publish('message.created', { conversationId, message });
    }
    return { ok: true };
  }
}
