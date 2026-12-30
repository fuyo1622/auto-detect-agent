// Copies conversations that Codex, Claude Code and Antigravity keep on this PC into the workspace. The agent's own
// conversation is only read. If its folder is still there, the copy goes on where it stopped: the first new message
// makes the agent copy its session (RunInput.fork), so the original never gets anything added to it.
// Only for this PC's own page and phones that may see what is on the PC. Others see conversations once they have been
// imported, not before.
import path from 'node:path';
import { isNativeId, type LocalConversation } from './adapters/local.ts';
import type { AgentAdapter } from './adapters/types.ts';
import { localSource } from './engine.ts';
import { findImported, ImportError, saveCopy, setUpdatedAt, type ImportedConversation } from './importers.ts';
import { redactText } from './redact.ts';
import type { Repo } from './repo.ts';
import type { Profile, ProviderId } from './types.ts';

export interface LocalItem {
  id: string;
  title: string;
  folder?: string;
  updatedAt?: number;
  /** The copy that is already in the workspace. */
  conversationId?: string;
}

export interface LocalSource {
  profileId: string;
  providerId: ProviderId;
  name: string;
  conversations: LocalItem[];
  more?: boolean;
  problem?: string;
}

export interface LocalImportResult {
  result: 'imported' | 'duplicate' | 'empty';
  conversationId?: string;
  /** It goes on in the agent's own session, in this folder. Otherwise only its text is here. */
  folder?: string;
}

interface Deps {
  repo: Repo;
  adapter: (id: ProviderId) => AgentAdapter | undefined;
  /** Throws if agents may not work there. Returns the folder's real path. */
  checkFolder: (dir: string) => string;
  /** The workspace's own folder: what ran in there was a chat of the workspace. */
  dataDir: string;
}

export class LocalImport {
  private readonly d: Deps;
  /** What was last listed for a profile: importing a dozen of them doesn't ask for the list a dozen times. */
  private readonly listed = new Map<string, LocalConversation[]>();

  constructor(d: Deps) {
    this.d = d;
  }

  /** One entry per login: profiles that share the program's own login see the same conversations. */
  async list(profiles: Profile[]): Promise<LocalSource[]> {
    const seen = new Set<string>();
    const logins = profiles.filter((p) => {
      const key = `${p.providerId}|${p.configDir ?? ''}`;
      if (!p.enabled || !this.d.adapter(p.providerId)?.listLocal || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return (await Promise.all(logins.map((p) => this.source(p)))).filter((s) => !!s);
  }

  private async source(p: Profile): Promise<LocalSource | undefined> {
    const out: LocalSource = { profileId: p.id, providerId: p.providerId, name: p.displayName, conversations: [] };
    try {
      const { conversations, more, absent } = await this.d.adapter(p.providerId)!.listLocal!(p);
      if (absent) return undefined;
      this.listed.set(p.id, conversations);
      const own = this.ownSessions(p.providerId);
      for (const c of conversations) {
        const conversationId = findImported(this.d.repo, localSource(p.providerId, c.id));
        if (!conversationId && (own.has(c.id) || this.inWorkspace(c.folder))) continue;
        out.conversations.push({ ...c, conversationId });
      }
      out.more = more;
    } catch (e) {
      out.problem = redactText((e as Error).message);
    }
    return out;
  }

  private ownSessions(providerId: ProviderId): Set<string> {
    const rows = this.d.repo.db.prepare('select native_session_id as id from agent_sessions where provider_id = ? and native_session_id is not null').all(providerId) as { id: string }[];
    return new Set(rows.map((r) => r.id));
  }

  private inWorkspace(folder: string | undefined): boolean {
    if (!folder) return false;
    const rel = path.relative(this.d.dataDir.toLowerCase(), path.resolve(folder).toLowerCase());
    return !rel.startsWith('..') && !path.isAbsolute(rel);
  }

  /**
   * To go on with a conversation here, as it stands now: the copy made earlier if nothing was added to the original since
   * then, a new copy otherwise. An earlier copy that nobody wrote in goes to the archive.
   */
  async import(p: Profile, id: string, asItStands = false): Promise<LocalImportResult> {
    const { repo } = this.d;
    const adapter = this.d.adapter(p.providerId);
    if (!adapter?.readLocal || !isNativeId(id)) throw new ImportError('That conversation can’t be imported.');
    const source = localSource(p.providerId, id);
    const before = findImported(repo, source);
    if (before && !asItStands) return { result: 'duplicate', conversationId: before };
    let known: LocalConversation | undefined;
    let c: ImportedConversation;
    try {
      // The folder the agent itself has on record, not one the page sends.
      const list = async () => (await adapter.listLocal!(p)).conversations.find((x) => x.id === id);
      known = (asItStands ? undefined : this.listed.get(p.id)?.find((x) => x.id === id)) ?? (await list());
      if (!known) throw new Error('That conversation is no longer there.');
      c = await adapter.readLocal(p, id);
    } catch (e) {
      throw new ImportError(redactText((e as Error).message));
    }
    if (!c.messages.some((m) => m.role === 'user')) return { result: 'empty' };
    if (before && this.has(before, c)) return { result: 'duplicate', conversationId: before, folder: repo.getConversation(before)?.workingDir };
    let folder: string | undefined;
    try {
      folder = known.folder && adapter.capabilities(p).agent ? this.d.checkFolder(known.folder) : undefined;
    } catch {
      /* deleted, or not a folder agents may work in: the text is imported without the session */
    }
    return repo.tx(() => {
      const meanwhile = findImported(repo, source);
      if (meanwhile && meanwhile !== before) return { result: 'duplicate' as const, conversationId: meanwhile };
      if (before && repo.listMessages(before).at(-1)?.role === 'event') repo.updateConversation(before, { archived: true });
      const conv = saveCopy(repo, source, { ...c, title: known.title }, folder ? { mode: 'agent', workingDir: folder, activeProfileId: p.id } : undefined);
      if (folder) {
        const lastSeq = repo.listMessages(conv.id).at(-1)?.seq ?? 0;
        repo.createSession({ conversationId: conv.id, profileId: p.id, providerId: p.providerId, nativeSessionId: id, workingDir: folder, mode: 'agent', startSeq: lastSeq, capabilities: adapter.capabilities(p) });
        repo.upsertTask(conv.id, c.messages.find((m) => m.role === 'user')!.text.slice(0, 1000));
      }
      const text = folder
        ? `This is a copy of a conversation on this PC, without its commands and file changes. Your next message continues it in ${folder}, in a new session: the original stays as it is.`
        : 'This is a copy of a conversation on this PC, without its commands and file changes. Its folder is gone or can’t be used, so only this text can be continued: choose a profile first.';
      repo.addMessage({ conversationId: conv.id, role: 'event', status: 'complete', content: [{ type: 'notice', text }] });
      if (!asItStands) setUpdatedAt(repo, conv.id, known.updatedAt ?? c.updatedAt);
      return { result: 'imported' as const, conversationId: conv.id, folder };
    });
  }

  /** Whether a copy goes as far as the original does now. */
  private has(conversationId: string, c: ImportedConversation): boolean {
    const last = c.messages.at(-1)!;
    const text = last.text.slice(0, 500_000);
    return this.d.repo.listMessages(conversationId).some((m) => {
      const b = m.content[0];
      return m.role === last.role && (last.createdAt === undefined || m.createdAt === last.createdAt) && b?.type === 'text' && b.text === text;
    });
  }
}
