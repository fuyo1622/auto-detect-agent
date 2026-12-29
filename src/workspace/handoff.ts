// Moving a conversation to another profile, provider or account. The receiving model gets text only: a transcript
// (replay) or a structured checkpoint. Nothing internal to a model (its hidden reasoning, a provider-side cache,
// a tool sandbox) moves with it, and the preview says so. The user sees and can edit the exact text before it is sent.
import fs from 'node:fs';
import { collectConstraints } from './constraints.ts';
import { gitState, gitSummary } from './git.ts';
import { isMetered } from './providers.ts';
import { questionText } from './questions.ts';
import { redactText } from './redact.ts';
import type { Repo } from './repo.ts';
import type { Checkpoint, ContentBlock, Conversation, HandoffStrategy, Message, Profile } from './types.ts';

export const REPLAY_LIMIT = 60_000;
const ITEM = 400;

function textOf(m: Message): string {
  return m.content
    .map((b) => (b.type === 'text' ? b.text : b.type === 'code' ? '```' + (b.language ?? '') + '\n' + b.code + '\n```' : b.type === 'question' ? questionText(b) : b.type === 'attachment' || b.type === 'image' ? `[attached: ${b.name ?? 'image'}]` : ''))
    .filter(Boolean)
    .join('\n\n')
    .trim();
}

function clip(s: string, n = ITEM): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
}

function uniq(list: string[], max: number): string[] {
  const out: string[] = [];
  for (const x of list) if (x && !out.includes(x)) out.push(x);
  return out.slice(-max);
}

/**
 * The most recent turns as plain text, newest kept when it doesn't all fit. What the user pinned always comes first,
 * and so do the limits they set in turns that didn't fit.
 */
export function buildReplay(messages: Message[], pins: string[] = [], limit = REPLAY_LIMIT): string {
  const { text, cut } = recentTurns(messages, limit);
  const early = cut ? collectConstraints(messages.slice(0, cut).filter((m) => m.role === 'user').map(textOf)) : [];
  const head = [
    pins.length ? `Pinned by the user (always applies):\n${pins.map((p) => `- ${p}`).join('\n')}` : '',
    early.length ? `Limits the user set earlier (those turns are not included here):\n${early.map((c) => `- ${c}`).join('\n')}` : '',
  ].filter(Boolean);
  return [...head, text].filter(Boolean).join('\n\n');
}

/** `cut`: how many messages at the start didn't fit. */
function recentTurns(messages: Message[], limit: number): { text: string; cut: number } {
  const parts: string[] = [];
  let size = 0;
  let cut = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    const t = textOf(m);
    if (!t) continue;
    const entry = `${m.role === 'user' ? 'User' : 'Assistant'}:\n${t}`;
    if (size + entry.length > limit) {
      if (!parts.length) parts.unshift(entry.slice(entry.length - limit));
      cut = i + 1; // this message is at most partly included
      break;
    }
    parts.unshift(entry);
    size += entry.length + 2;
  }
  return { text: parts.join('\n\n'), cut };
}

const TEST_RE = /\b(npm|pnpm|yarn|bun)\s+(run\s+)?test\b|\bpytest\b|\bgo test\b|\bcargo test\b|\bdotnet test\b|\bjest\b|\bvitest\b|\bnode --test\b|\bmvn\b.*\btest\b|\bgradle\b.*\btest\b/i;

export async function buildCheckpoint(repo: Repo, conv: Conversation, messages: Message[]): Promise<Checkpoint> {
  const users = messages.filter((m) => m.role === 'user').map(textOf).filter(Boolean);
  const blocks: ContentBlock[] = messages.flatMap((m) => m.content);
  const tools = blocks.filter((b): b is Extract<ContentBlock, { type: 'tool_call' }> => b.type === 'tool_call');
  const task = repo.getTask(conv.id);

  const decisions: string[] = [];
  for (const b of blocks) {
    if (b.type === 'permission' && b.state !== 'pending') decisions.push(`${b.state === 'allowed' ? 'Allowed' : b.state === 'denied' ? 'Declined' : 'Expired'}: ${clip(b.title, 200)}`);
    if (b.type === 'handoff') decisions.push(`Moved from ${b.fromLabel ?? 'another profile'} to ${b.toLabel} (${b.strategy})`);
  }

  const files: string[] = [];
  for (const t of tools) for (const f of t.files ?? []) files.push(f);
  let gitLine: string | undefined;
  if (conv.mode === 'agent' && conv.workingDir) {
    const g = await gitState(conv.workingDir, false);
    gitLine = gitSummary(g);
    for (const c of g.changes) files.push(c.path);
  }

  const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant' && textOf(m));
  const lastUser = users[users.length - 1];
  const wishes = users.map((u) => clip(u));
  return {
    pinned: repo.listPins(conv.id).map((p) => p.text),
    objective: clip(task?.objective || users[0] || conv.title, 1000),
    // The first message usually says what this is about; the latest ones say where it is going.
    requirements: wishes.length > 8 ? uniq([wishes[0], ...wishes.slice(-7)], 8) : uniq(wishes, 8),
    constraints: collectConstraints(users),
    decisions: uniq(decisions, 15),
    completedWork: uniq(tools.filter((t) => t.status === 'completed').map((t) => clip(t.title, 200)), 25),
    failedAttempts: uniq([
      // A declined step says only what it was; a failed one adds its last line of output (the error, usually).
      ...tools.filter((t) => t.status === 'failed' || t.status === 'declined').map((t) => {
        const why = t.status === 'failed' ? (t.output ?? '').trim().split(/\r?\n/).filter((l) => l.trim()).pop() : undefined;
        return `${t.status === 'declined' ? 'Declined' : 'Failed'}: ${clip(t.title, 200)}${why ? ` — ${clip(why, 200)}` : ''}`;
      }),
      ...blocks.filter((b): b is Extract<ContentBlock, { type: 'error' }> => b.type === 'error').map((b) => `Error: ${clip(b.message, 200)}`),
    ], 12),
    remainingWork: lastAssistant ? [clip(textOf(lastAssistant).slice(-600), 600)] : [],
    relevantFiles: uniq(files, 40),
    gitState: gitLine,
    testResults: uniq(tools.filter((t) => TEST_RE.test(t.title)).map((t) => `${clip(t.title, 150)} → ${t.status}${t.exitCode != null ? ` (exit ${t.exitCode})` : ''}`), 6),
    nextAction: lastUser ? `Continue with the user's latest request: ${clip(lastUser, 500)}` : 'Ask the user how to continue.',
  };
}

export function renderCheckpoint(c: Checkpoint): string {
  const list = (title: string, items: string[]) => (items.length ? `## ${title}\n${items.map((i) => `- ${i}`).join('\n')}\n` : '');
  return [
    '# Checkpoint',
    list('Pinned by the user (always applies)', c.pinned ?? []),
    `## Objective\n${c.objective}\n`,
    list('Requirements (from the user)', c.requirements),
    list('Constraints', c.constraints),
    list('Decisions made', c.decisions),
    list('Completed work', c.completedWork),
    list('Failed attempts', c.failedAttempts),
    list('Where the last reply left off', c.remainingWork),
    list('Relevant files', c.relevantFiles),
    c.gitState ? `## Git state\n${c.gitState}\n` : '',
    list('Test results', c.testResults),
    `## Next action\n${c.nextAction}\n`,
  ]
    .filter(Boolean)
    .join('\n');
}

export interface HandoffPreview {
  strategy: HandoffStrategy;
  strategies: HandoffStrategy[];
  text: string;
  chars: number;
  crossProvider: boolean;
  crossAccount: boolean;
  needsConsent: boolean;
  warnings: string[];
  checkpoint?: Checkpoint;
}

/** What would be sent to the new profile. `native` only applies when the same profile keeps its own session. */
export async function previewHandoff(repo: Repo, conv: Conversation, from: Profile | undefined, to: Profile, strategy: HandoffStrategy | undefined): Promise<HandoffPreview> {
  const messages = repo.listMessages(conv.id);
  const same = !!from && from.id === to.id;
  const strategies: HandoffStrategy[] = same ? ['native', 'replay', 'checkpoint'] : ['replay', 'checkpoint'];
  const pick: HandoffStrategy = strategy && strategies.includes(strategy) ? strategy : same ? 'native' : messages.length > 20 ? 'checkpoint' : 'replay';
  let text = '';
  let checkpoint: Checkpoint | undefined;
  if (pick === 'replay') text = buildReplay(messages, repo.listPins(conv.id).map((p) => p.text));
  else if (pick === 'checkpoint') text = renderCheckpoint((checkpoint = await buildCheckpoint(repo, conv, messages)));

  const crossProvider = !!from && from.providerId !== to.providerId;
  const crossAccount = !!from && !same && (from.accountId !== to.accountId || from.configDir !== to.configDir || from.credentialRef !== to.credentialRef);
  const warnings: string[] = [];
  if (pick !== 'native') {
    warnings.push(`Only this text goes to ${to.displayName}. The earlier model's hidden reasoning, caches and tool state stay where they were.`);
    if (crossProvider) warnings.push(`This sends conversation content to a different provider (${to.displayName}).`);
    else if (crossAccount) warnings.push('This sends conversation content to a different account.');
    if (isMetered(to.billingType)) warnings.push(`${to.displayName} is billed per token: the context below counts as input on the next turn.`);
  }
  return { strategy: pick, strategies, text, chars: text.length, crossProvider, crossAccount, needsConsent: pick !== 'native', warnings, checkpoint };
}

export interface TransferPreview {
  title: string;
  strategy: HandoffStrategy;
  strategies: HandoffStrategy[];
  text: string;
  pins: string[];
  /** Files of the conversation that can go along, the newest first. The user picks which ones do. */
  files: { id: string; name: string; mime: string; size: number }[];
  warnings: string[];
}

/**
 * What a conversation would hand over to a new one on another computer: this text, the pins, and the attached files the
 * user picks. They see and can edit it before anything leaves this computer. Things that look like keys are blanked out.
 */
export async function previewTransfer(repo: Repo, conv: Conversation, strategy: HandoffStrategy | undefined): Promise<TransferPreview> {
  const messages = repo.listMessages(conv.id);
  const pins = repo.listPins(conv.id).map((p) => redactText(p.text));
  const pick = strategy === 'replay' || strategy === 'checkpoint' ? strategy : messages.length > 20 ? 'checkpoint' : 'replay';
  const text = redactText(pick === 'checkpoint' ? renderCheckpoint(await buildCheckpoint(repo, conv, messages)) : buildReplay(messages, pins));
  const warnings = [
    'Only what you see below goes to the other computer. The project’s files, uncommitted changes, logins, keys, environment variables and running programs stay here.',
    ...(conv.mode === 'agent' ? ['The project has to exist on the other computer already: get your changes there yourself, for example with git.'] : []),
  ];
  return { title: conv.title, strategy: pick, strategies: ['replay', 'checkpoint'], text, pins, files: filesOf(repo, messages), warnings };
}

function filesOf(repo: Repo, messages: Message[]): TransferPreview['files'] {
  const ids = new Set(messages.toReversed().flatMap((m) => (m.role === 'user' || m.role === 'event' ? m.content.flatMap((b) => ((b.type === 'image' || b.type === 'attachment') && b.attachmentId ? [b.attachmentId] : [])) : [])));
  return [...ids]
    .map((id) => repo.getAttachment(id))
    .filter((a) => !!a && fs.existsSync(a.path))
    .slice(0, 40)
    .map((a) => ({ id: a!.id, name: a!.name, mime: a!.mime, size: a!.size }));
}
