// The user's own Antigravity CLI conversations: <home>/conversations/<id>.db, an internal format. They are listed and
// read through Antigravity's ACP server. To read or continue one, its file is copied to a folder of the workspace
// first, so the user's own file is never opened for writing and nothing is added to it.
import fs from 'node:fs';
import path from 'node:path';
import type { AcpClient } from '../acp/client.ts';
import type { ImportedConversation, ImportedMessage } from '../importers.ts';
import { firstLine, isNativeId, LOCAL_LIMIT, mergeReplies, type LocalConversation, type LocalList } from './local.ts';

/** SQLite's file, and the changes that are not in it yet while Antigravity is running. */
const PARTS = ['.db', '.db-wal'];

/** Copies a conversation from one Antigravity CLI folder to another. False: it isn't there (any more). */
export function copyConversation(home: string, id: string, geminiDir: string): boolean {
  const from = path.join(home, 'conversations', id);
  if (!isNativeId(id) || !fs.existsSync(`${from}.db`)) return false;
  const to = path.join(geminiDir, 'antigravity-cli', 'conversations');
  fs.mkdirSync(to, { recursive: true });
  for (const p of PARTS) if (fs.existsSync(from + p)) fs.copyFileSync(from + p, path.join(to, id + p));
  return true;
}

export async function listConversations(client: AcpClient): Promise<LocalList> {
  const conversations: LocalConversation[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listSessions(cursor);
    for (const s of page.sessions) {
      if (!isNativeId(s.sessionId)) continue;
      conversations.push({ id: s.sessionId, title: firstLine(s.title ?? '') || 'Untitled', folder: s.cwd, updatedAt: s.updatedAt });
    }
    cursor = page.nextCursor;
  } while (cursor && conversations.length <= LOCAL_LIMIT);
  conversations.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  return { conversations: conversations.slice(0, LOCAL_LIMIT), more: conversations.length > LOCAL_LIMIT };
}

/** Antigravity plays the old messages back as updates; `cwd` is an empty folder, so that no project's automation starts. */
export async function readConversation(client: AcpClient, id: string, cwd: string): Promise<ImportedConversation> {
  const parts: (ImportedMessage & { id?: string })[] = [];
  const detach = client.attach(id, {
    update: (u) => {
      const role = u.sessionUpdate === 'user_message_chunk' ? 'user' : u.sessionUpdate === 'agent_message_chunk' ? 'assistant' : undefined;
      const c = u.content as { type?: string; text?: unknown } | undefined;
      const text = c?.type === 'image' ? '[image]' : typeof c?.text === 'string' ? c.text : '';
      if (!role || !text) return;
      const messageId = typeof u.messageId === 'string' ? u.messageId : undefined;
      const prev = parts.at(-1);
      // Pieces of one message belong together as they are; without ids, that is what directly follows.
      if (prev?.role === role && prev.id === messageId) prev.text += text;
      else parts.push({ role, text, id: messageId });
    },
    permission: async () => ({ outcome: 'cancelled' }),
  });
  try {
    await client.loadSession(id, cwd);
  } finally {
    detach();
  }
  const messages = mergeReplies(parts.map(({ role, text }) => ({ role, text })).filter((m) => m.text.trim()));
  return { externalId: id, title: firstLine(messages.find((m) => m.role === 'user')?.text ?? '') || 'Untitled', messages };
}
