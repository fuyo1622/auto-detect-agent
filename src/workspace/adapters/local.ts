// Conversations the agents themselves keep on this PC (Codex threads, Claude Code and Antigravity sessions), which can
// be copied into the workspace. The agent's own conversation is only read; continuing one continues a copy of it.
import type { ImportedMessage } from '../importers.ts';

export interface LocalConversation {
  /** The agent's own id. */
  id: string;
  title: string;
  /** Where it worked. */
  folder?: string;
  updatedAt?: number;
}

export interface LocalList {
  /** Newest first. */
  conversations: LocalConversation[];
  /** There are older ones that are not listed. */
  more?: boolean;
}

/** At most this many per login are listed. */
export const LOCAL_LIMIT = 500;

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** All three agents use UUIDs. Ids become part of a file name, so nothing else is accepted. */
export const isNativeId = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);

/** A title from a longer text. */
export function firstLine(text: string, max = 80): string {
  const line = text.trim().split(/\r?\n/, 1)[0].trim();
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

/** An agent says something, works, and says more: one reply in the workspace. */
export function mergeReplies(list: ImportedMessage[]): ImportedMessage[] {
  const out: ImportedMessage[] = [];
  for (const m of list) {
    const prev = out.at(-1);
    if (m.role === 'assistant' && prev?.role === 'assistant') prev.text += `\n\n${m.text}`;
    else out.push({ ...m });
  }
  return out;
}
