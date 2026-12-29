// Conversations an ACP agent keeps itself: listed, and read by having the agent play one back.
import { firstLine, isNativeId, LOCAL_LIMIT, mergeReplies, type LocalConversation, type LocalList } from '../adapters/local.ts';
import type { ImportedConversation, ImportedMessage } from '../importers.ts';
import type { AcpClient } from './client.ts';

export async function listConversations(client: AcpClient): Promise<LocalList> {
  const conversations = new Map<string, LocalConversation>();
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await client.listSessions(cursor);
    for (const s of page.sessions) {
      if (!isNativeId(s.sessionId)) continue;
      conversations.set(s.sessionId, { id: s.sessionId, title: firstLine(s.title ?? '') || 'Untitled', folder: s.cwd, updatedAt: s.updatedAt });
    }
    cursor = page.nextCursor && !seen.has(page.nextCursor) ? page.nextCursor : undefined;
    if (cursor) seen.add(cursor);
  } while (cursor && conversations.size <= LOCAL_LIMIT);
  const all = [...conversations.values()].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  return { conversations: all.slice(0, LOCAL_LIMIT), more: all.length > LOCAL_LIMIT };
}

/** The agent plays the old messages back as updates. Only what was said is kept: no reasoning, no tools. */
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
