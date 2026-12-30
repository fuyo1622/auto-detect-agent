// Conversations the agents themselves keep on this PC (Codex threads; Claude Code, Antigravity and opencode sessions), which can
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
  /** The agent isn't on this PC, so there is nothing to show about it. */
  absent?: boolean;
}

/** At most this many per login are listed. */
export const LOCAL_LIMIT = 500;

const ID = /^(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|ses_[0-9a-z]{16,40})$/i;

/** The agents use UUIDs, and opencode ids like ses_d40b7951…. Ids become part of a file name, so nothing else is accepted. */
export const isNativeId = (v: unknown): v is string => typeof v === 'string' && ID.test(v);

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
    if (m.role === 'assistant' && prev?.role === 'assistant') {
      prev.text += `\n\n${m.text}`;
      if (m.ref) prev.ref = m.ref;
    } else out.push({ ...m });
  }
  return out;
}
