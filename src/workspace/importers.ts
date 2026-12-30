// Importing the data exports that ChatGPT and Claude let users download (Settings > Data controls > Export).
// The user picks the file; the conversations become local, read-only copies here, marked with where they came from.
// They are not synced with the web app: nothing here signs in to or reads from ChatGPT or claude.ai.
import zlib from 'node:zlib';
import type { Repo } from './repo.ts';
import type { ContentBlock, Conversation, Mode } from './types.ts';

export type ExportKind = 'chatgpt' | 'claude';

export interface ImportedMessage {
  role: 'user' | 'assistant';
  text: string;
  createdAt?: number;
  /** Where a reply ends in the agent's own session (a Message.nativeRef). */
  ref?: string;
}

export interface ImportedConversation {
  externalId: string;
  title: string;
  createdAt?: number;
  updatedAt?: number;
  messages: ImportedMessage[];
}

export interface ImportResult {
  kind: ExportKind;
  found: number;
  imported: number;
  duplicates: number;
  empty: number;
}

export class ImportError extends Error {}

const MAX_ENTRY = 1024 * 1024 * 1024;

// ------------------------------------------------------------------ ZIP (stored and deflate entries)

export function readZipEntries(buf: Buffer, want: (name: string) => boolean): { name: string; data: Buffer }[] {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ImportError('This is not a ZIP file, or it is damaged.');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out: { name: string; data: Buffer }[] = [];
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new ImportError('The ZIP file is damaged.');
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28);
    const elen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nlen).toString('utf8');
    p += 46 + nlen + elen + clen;
    if (!want(name)) continue;
    if (csize === 0xffffffff || usize === 0xffffffff) throw new ImportError('ZIP64 archives are not supported. Unzip the export and import conversations.json instead.');
    if (usize > MAX_ENTRY) throw new ImportError(`${name} is too large to import.`);
    if (buf.readUInt32LE(local) !== 0x04034b50) throw new ImportError('The ZIP file is damaged.');
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + csize);
    let data: Buffer;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) data = zlib.inflateRawSync(raw, { maxOutputLength: MAX_ENTRY });
    else throw new ImportError(`${name} uses a compression method that is not supported.`);
    out.push({ name, data });
  }
  return out;
}

// ------------------------------------------------------------------ formats

type Json = any;

function seconds(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 1000) : undefined;
}

function iso(v: unknown): number | undefined {
  const t = typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? t : undefined;
}

/** ChatGPT: each conversation is a tree of nodes; the visible thread is the path from current_node back to the root. */
export function parseChatGPT(list: Json[]): ImportedConversation[] {
  const out: ImportedConversation[] = [];
  for (const c of list) {
    if (!c || typeof c !== 'object' || !c.mapping) continue;
    const mapping = c.mapping as Record<string, Json>;
    let node: string | undefined = c.current_node;
    if (!node || !Object.hasOwn(mapping, node) || !mapping[node]) {
      // No current node: take the newest leaf.
      const parents = new Set(Object.values(mapping).map((entry) => entry?.parent));
      let newest = -Infinity;
      node = undefined;
      for (const [key, entry] of Object.entries(mapping)) {
        if (!entry || parents.has(key)) continue;
        const time = seconds(entry.message?.create_time) ?? 0;
        if (time >= newest) {
          newest = time;
          node = key;
        }
      }
    }
    const path: Json[] = [];
    const seen = new Set<string>();
    while (node && Object.hasOwn(mapping, node) && mapping[node] && !seen.has(node)) {
      seen.add(node);
      path.push(mapping[node]);
      node = mapping[node].parent;
    }
    path.reverse();
    const messages: ImportedMessage[] = [];
    for (const n of path) {
      const m = n.message;
      const role = m?.author?.role;
      if (role !== 'user' && role !== 'assistant') continue;
      if (m.metadata?.is_visually_hidden_from_conversation) continue;
      const ct = m.content?.content_type;
      let text = '';
      if (ct === 'text' || ct === 'multimodal_text') {
        if (!Array.isArray(m.content.parts)) continue;
        text = m.content.parts
          .map((p: Json) => (typeof p === 'string' ? p : p?.content_type === 'image_asset_pointer' ? '[image not included in the export]' : typeof p?.text === 'string' ? p.text : ''))
          .filter(Boolean)
          .join('\n');
      } else if (ct === 'code' && typeof m.content.text === 'string') {
        text = '```' + (m.content.language && m.content.language !== 'unknown' ? m.content.language : '') + '\n' + m.content.text + '\n```';
      } else continue;
      if (!text.trim()) continue;
      messages.push({ role, text, createdAt: seconds(m.create_time) });
    }
    out.push({
      externalId: String(c.conversation_id ?? c.id ?? `${c.title}:${c.create_time}`),
      title: String(c.title || 'Untitled'),
      createdAt: seconds(c.create_time),
      updatedAt: seconds(c.update_time),
      messages,
    });
  }
  return out;
}

const CLAUDE_ROOT = '00000000-0000-4000-8000-000000000000';

/** Claude: messages with parent links; when a conversation branched, the newest branch is the one shown. */
export function parseClaude(list: Json[]): ImportedConversation[] {
  const out: ImportedConversation[] = [];
  for (const c of list) {
    if (!c || typeof c !== 'object' || !Array.isArray(c.chat_messages)) continue;
    let msgs: Json[] = c.chat_messages;
    if (msgs.some((m) => m.parent_message_uuid)) {
      const byId = new Map(msgs.map((m) => [m.uuid, m]));
      const parents = new Set(msgs.map((m) => m.parent_message_uuid));
      const leaves = msgs.filter((m) => !parents.has(m.uuid)).sort((a, b) => (iso(a.created_at) ?? 0) - (iso(b.created_at) ?? 0));
      const thread: Json[] = [];
      const seen = new Set<string>();
      let cur = leaves[leaves.length - 1];
      while (cur && !seen.has(cur.uuid)) {
        seen.add(cur.uuid);
        thread.push(cur);
        cur = cur.parent_message_uuid && cur.parent_message_uuid !== CLAUDE_ROOT ? byId.get(cur.parent_message_uuid) : undefined;
      }
      msgs = thread.reverse();
    }
    const messages: ImportedMessage[] = [];
    for (const m of msgs) {
      const role = m.sender === 'human' ? 'user' : m.sender === 'assistant' ? 'assistant' : undefined;
      if (!role) continue;
      let text = Array.isArray(m.content)
        ? m.content
            .filter((b: Json) => b?.type === 'text' && typeof b.text === 'string')
            .map((b: Json) => b.text)
            .join('\n\n')
        : '';
      if (!text && typeof m.text === 'string') text = m.text;
      for (const a of m.attachments ?? []) if (a?.file_name) text += `\n\n[attached: ${a.file_name}]`;
      for (const f of m.files ?? []) if (f?.file_name) text += `\n\n[file: ${f.file_name}]`;
      if (!text.trim()) continue;
      messages.push({ role, text, createdAt: iso(m.created_at) });
    }
    out.push({ externalId: String(c.uuid ?? `${c.name}:${c.created_at}`), title: String(c.name || 'Untitled'), createdAt: iso(c.created_at), updatedAt: iso(c.updated_at), messages });
  }
  return out;
}

export function detectKind(list: Json[]): ExportKind | undefined {
  const first = list.find((x) => x && typeof x === 'object');
  if (!first) return undefined;
  if ('mapping' in first) return 'chatgpt';
  if ('chat_messages' in first) return 'claude';
  return undefined;
}

/** Reads a downloaded export (the .zip, or its conversations.json) into conversations. */
export function parseExport(buf: Buffer): { kind: ExportKind; conversations: ImportedConversation[] } {
  let lists: Json[][] = [];
  const parse = (b: Buffer, name: string) => {
    try {
      const j = JSON.parse(b.toString('utf8').replace(/^\uFEFF/, ''));
      if (!Array.isArray(j)) throw new ImportError(`${name} is not a list of conversations.`);
      return j;
    } catch (e) {
      if (e instanceof ImportError) throw e;
      throw new ImportError(`${name} is not valid JSON.`);
    }
  };
  if (buf.length >= 4 && buf.readUInt32LE(0) === 0x04034b50) {
    const entries = readZipEntries(buf, (n) => /(^|\/)conversations(-\d+)?\.json$/i.test(n));
    if (!entries.length) throw new ImportError('No conversations.json in this ZIP. Is it a ChatGPT or Claude data export?');
    entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    lists = entries.map((e) => parse(e.data, e.name));
  } else {
    lists = [parse(buf, 'The file')];
  }
  const all = lists.flat();
  const kind = detectKind(all);
  if (!kind) throw new ImportError('This file is not a ChatGPT or Claude conversation export.');
  return { kind, conversations: kind === 'chatgpt' ? parseChatGPT(all) : parseClaude(all) };
}

/** The newest copy that was made of a conversation earlier, if one is still here. */
export function findImported(repo: Repo, source: string): string | undefined {
  return (repo.db.prepare('select id from conversations where source = ? order by rowid desc limit 1').get(source) as { id: string } | undefined)?.id;
}

/** Saves one conversation with the times it had. */
export function saveCopy(repo: Repo, source: string, c: ImportedConversation, as: { mode: Mode; workingDir?: string; activeProfileId?: string } = { mode: 'chat' }): Conversation {
  const conv = repo.createConversation({ title: c.title.slice(0, 200), source, ...as, createdAt: c.createdAt });
  for (const m of c.messages) {
    const content: ContentBlock[] = [{ type: 'text', text: m.text.slice(0, 500_000) }];
    repo.addMessage({ conversationId: conv.id, role: m.role, content, status: 'complete', createdAt: m.createdAt });
  }
  return conv;
}

export function setUpdatedAt(repo: Repo, id: string, at: number | undefined): void {
  if (at) repo.db.prepare('update conversations set updated_at = ? where id = ?').run(at, id);
}

/** Saves parsed conversations; ones already imported (same source and id) are skipped. */
export function saveImport(repo: Repo, kind: ExportKind, conversations: ImportedConversation[]): ImportResult {
  const res: ImportResult = { kind, found: conversations.length, imported: 0, duplicates: 0, empty: 0 };
  repo.tx(() => {
    for (const c of conversations) {
      const source = `import:${kind}:${c.externalId}`.slice(0, 300);
      if (!c.messages.length) {
        res.empty++;
        continue;
      }
      if (findImported(repo, source)) {
        res.duplicates++;
        continue;
      }
      setUpdatedAt(repo, saveCopy(repo, source, c).id, c.updatedAt);
      res.imported++;
    }
  });
  return res;
}
