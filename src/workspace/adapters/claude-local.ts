// Claude Code's own conversations on this PC: <config folder>/projects/<folder, encoded>/<session id>.jsonl, one JSON
// object per line. Only read, never written. The format is Claude Code's own and not documented, so everything here
// expects lines it doesn't know, damaged lines, and links to entries that are missing.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import type { ImportedConversation, ImportedMessage } from '../importers.ts';
import { firstLine, isNativeId, LOCAL_LIMIT, mergeReplies, type LocalConversation, type LocalList } from './local.ts';

type Json = any;

/** The title and the folder are at the start or the end of a file, which can have hundreds of megabytes in between. */
const PEEK = 64 * 1024;
/** What Claude Code and programs around it put in as if the user had said it. */
const NOT_TYPED = /^<(?:task-notification|command-name|command-message|local-command-[a-z]+|bash-(?:input|stdout|stderr)|ci-monitor-event|side-sessions-event)>|^\[Request interrupted/;
const REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/g;

/** How Claude Code names the folder of a project. */
export const encodeFolder = (cwd: string): string => cwd.replace(/[^a-zA-Z0-9]/g, '-');

function parseLine(line: string): Json | undefined {
  if (!line.startsWith('{')) return undefined;
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

/** The text of something the user wrote; undefined for everything else that is stored as a user entry. */
export function promptText(j: Json): string | undefined {
  if (j?.type !== 'user' || j.isSidechain || j.isMeta || j.isCompactSummary || j.isVisibleInTranscriptOnly) return undefined;
  if (j.origin?.kind !== undefined ? j.origin.kind !== 'human' : ['scheduled', 'task_notification', 'host_synthetic'].includes(j.turnOrigin?.kind ?? j.turnOrigin)) return undefined;
  const c = j.message?.content;
  const blocks: Json[] = typeof c === 'string' ? [{ type: 'text', text: c }] : Array.isArray(c) ? c : [];
  if (blocks.some((b) => b?.type === 'tool_result')) return undefined;
  const text = blocks
    .map((b) => (b?.type === 'text' && typeof b.text === 'string' ? b.text.replace(REMINDER, '').trim() : b?.type === 'image' ? '[image]' : ''))
    .filter((t) => t && !NOT_TYPED.test(t))
    .join('\n\n');
  return text || undefined;
}

function replyText(j: Json): string | undefined {
  if (j?.type !== 'assistant' || j.isSidechain || j.isApiErrorMessage || j.message?.model === '<synthetic>' || !Array.isArray(j.message?.content)) return undefined;
  const text = j.message.content.filter((b: Json) => b?.type === 'text' && typeof b.text === 'string').map((b: Json) => b.text).join('\n\n').trim();
  return text || undefined;
}

async function peek(file: string): Promise<{ head: Json[]; tail: Json[] }> {
  const fh = await fs.promises.open(file, 'r');
  try {
    const { size } = await fh.stat();
    const part = async (from: number): Promise<Json[]> => {
      const buf = Buffer.alloc(Math.min(PEEK, size));
      const { bytesRead } = await fh.read(buf, 0, buf.length, from);
      return buf.subarray(0, bytesRead).toString('utf8').split('\n').map(parseLine).filter(Boolean);
    };
    const head = await part(0);
    return { head, tail: size > PEEK ? await part(size - PEEK) : head };
  } finally {
    await fh.close();
  }
}

/** The folder a session belongs to: Claude Code only finds it from there. A session can visit other folders on its way. */
function sessionFolder(entries: Json[], projectDir: string): string | undefined {
  const want = projectDir.toLowerCase();
  return entries.find((j) => typeof j.cwd === 'string' && encodeFolder(j.cwd).toLowerCase() === want)?.cwd;
}

const lastOf = (entries: Json[], key: string): string | undefined => entries.findLast((j) => typeof j[key] === 'string' && j[key].trim())?.[key];

function titleOf(head: Json[], tail: Json[]): string | undefined {
  const named = lastOf(tail, 'customTitle') ?? lastOf(head, 'customTitle') ?? lastOf(tail, 'aiTitle') ?? lastOf(head, 'aiTitle');
  if (named) return firstLine(named);
  for (const j of head) {
    const t = promptText(j);
    if (t) return firstLine(t);
  }
  const last = lastOf(tail, 'lastPrompt');
  return last && firstLine(last);
}

async function sessionFiles(home: string): Promise<{ id: string; dir: string; file: string; mtime: number }[]> {
  const root = path.join(home, 'projects');
  const out: { id: string; dir: string; file: string; mtime: number }[] = [];
  let dirs: fs.Dirent[];
  try {
    dirs = await fs.promises.readdir(root, { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []; // Claude Code was never used with this login
    throw e;
  }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    for (const f of await fs.promises.readdir(path.join(root, d.name)).catch(() => [])) {
      const id = f.endsWith('.jsonl') ? f.slice(0, -6) : '';
      if (!isNativeId(id)) continue; // agent-*.jsonl: what a subagent did
      const file = path.join(root, d.name, f);
      const st = await fs.promises.stat(file).catch(() => undefined);
      if (st?.isFile() && st.size) out.push({ id, dir: d.name, file, mtime: st.mtimeMs });
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

/** When something was last added to a session of this folder. */
export async function claudeSessionChangedAt(home: string, id: string, folder: string): Promise<number | undefined> {
  if (!isNativeId(id)) return undefined;
  const st = await fs.promises.stat(path.join(home, 'projects', encodeFolder(folder), `${id}.jsonl`)).catch(() => undefined);
  return st?.isFile() ? st.mtimeMs : undefined;
}

export async function listClaudeSessions(home: string): Promise<LocalList> {
  const files = await sessionFiles(home);
  const conversations: LocalConversation[] = [];
  for (const f of files.slice(0, LOCAL_LIMIT)) {
    try {
      const { head, tail } = await peek(f.file);
      const linked = head.filter((j) => typeof j.uuid === 'string');
      if (linked.length && linked.every((j) => j.isSidechain)) continue; // all of it is a subagent's
      const title = titleOf(head, tail);
      if (!title) continue; // nothing was ever asked in it
      conversations.push({ id: f.id, title, folder: sessionFolder(head, f.dir) ?? sessionFolder(tail, f.dir), updatedAt: Math.round(f.mtime) });
    } catch {
      /* gone or locked meanwhile */
    }
  }
  return { conversations, more: files.length > LOCAL_LIMIT };
}

/**
 * The conversation as it stands: entries are linked to the one before them, and going back to an earlier message leaves
 * the old branch in the file. So this follows the links from the newest entry. Where Claude Code compacted the
 * conversation, or an entry is missing, it goes on with the one stored before that.
 */
export async function readClaudeSession(home: string, id: string): Promise<ImportedConversation & { folder?: string }> {
  const f = isNativeId(id) ? (await sessionFiles(home)).find((x) => x.id === id) : undefined;
  if (!f) throw new Error('That conversation is no longer there.');
  interface Entry { uuid: string; parent?: string; boundary: boolean; msg?: ImportedMessage }
  const entries: Entry[] = [];
  const at = new Map<string, number>();
  const named: Json[] = [];
  let folder: string | undefined;
  let last = -1;
  for await (const line of readline.createInterface({ input: fs.createReadStream(f.file), crlfDelay: Infinity })) {
    const j = parseLine(line);
    if (!j) continue;
    if (typeof j.customTitle === 'string' || typeof j.aiTitle === 'string') named.push(j);
    folder ??= sessionFolder([j], f.dir);
    if (typeof j.uuid !== 'string' || j.isSidechain) continue;
    const user = promptText(j);
    const text = user ?? replyText(j);
    const t = Date.parse(j.timestamp);
    at.set(j.uuid, entries.length);
    if (j.type === 'user' || j.type === 'assistant') last = entries.length;
    entries.push({
      uuid: j.uuid,
      parent: j.parentUuid ?? j.logicalParentUuid ?? undefined,
      boundary: j.subtype === 'compact_boundary',
      ...(text ? { msg: { role: user ? 'user' : 'assistant', text, createdAt: Number.isFinite(t) ? t : undefined, ...(user ? {} : { ref: j.uuid }) } as ImportedMessage } : {}),
    });
  }
  const thread: ImportedMessage[] = [];
  for (let i = last; i >= 0; ) {
    const e = entries[i];
    if (e.msg) thread.push(e.msg);
    const linked = e.parent === undefined ? undefined : at.get(e.parent);
    if (linked !== undefined && linked < i) i = linked;
    else if (e.parent !== undefined || e.boundary) i--;
    else break;
  }
  const messages = mergeReplies(thread.reverse());
  const title = titleOf(named, named) ?? firstLine(messages.find((m) => m.role === 'user')?.text ?? '');
  return { externalId: id, title: title || 'Untitled', createdAt: messages[0]?.createdAt, updatedAt: messages.at(-1)?.createdAt ?? Math.round(f.mtime), messages, folder };
}
