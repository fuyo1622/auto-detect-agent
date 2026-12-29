// How much of a model's context a conversation takes up. A long one is slower and uses more of a plan or a budget with
// every message, and in the end its beginning is shortened or dropped. The page then suggests to go on in a new session
// with the key points. Nothing happens by itself.
import { estimateTokens } from './tokens.ts';
import type { AgentSession, Message } from './types.ts';

export interface ContextState {
  /** Tokens of the last call, read and written: about what the next one starts with. */
  used: number;
  /** What the model can hold, where that is known. */
  size?: number;
  /** Counted from the text here, because the provider reports nothing. */
  estimated?: boolean;
  /** It is time to suggest a new session. */
  long: boolean;
}

/** From here on a conversation is long: a share of the context, or this many tokens in a very large one. */
const SHARE = 0.7;
const MANY = 200_000;
/** The same where the size isn't known. */
const MANY_UNKNOWN = 100_000;

export function contextState(messages: Message[], session: AgentSession | undefined): ContextState | undefined {
  if (!session || session.status === 'closed') return undefined;
  const own = messages.filter((m) => m.seq > session.startSeq && (m.role === 'user' || m.role === 'assistant'));
  const told = own.findLast((m) => m.role === 'assistant' && m.usage?.context)?.usage?.context;
  if (told) return { ...told, long: told.size ? told.used >= told.size * SHARE || told.used >= MANY : told.used >= MANY_UNKNOWN };
  if (!own.some((m) => m.role === 'assistant' && m.status === 'complete')) return undefined;
  let used = estimateTokens(session.seedContext ?? '');
  for (const m of own) for (const b of m.content) used += estimateTokens(b.type === 'text' ? b.text : b.type === 'code' ? b.code : b.type === 'tool_call' ? (b.output ?? '') : '');
  return { used, estimated: true, long: used >= MANY_UNKNOWN };
}
