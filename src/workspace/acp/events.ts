// ACP session updates as the workspace's normalized events. One mapper per turn.
// The agent's thoughts (agent_thought_chunk) are the model's hidden reasoning: they are neither shown nor stored.
import path from 'node:path';
import type { ToolStatus } from '../types.ts';
import type { AcpToolCall, EmitEvent } from './types.ts';

const TOOL_NAME: Record<string, string> = { execute: 'command', edit: 'file_change', delete: 'file_change', move: 'file_change', read: 'read', search: 'search', fetch: 'web' };
const MAX_OUTPUT = 200_000;

export class TurnMapper {
  private readonly emit: EmitEvent;
  private readonly cwd: string;
  private readonly tools = new Map<string, { call: AcpToolCall; shown: boolean; done: boolean }>();
  private readonly hidden: readonly string[];
  private messageId: string | undefined;
  private open = false;

  /** `hidden`: tools that are shown in another way, by name. */
  constructor(emit: EmitEvent, cwd: string, hidden: readonly string[] = []) {
    this.emit = emit;
    this.cwd = cwd;
    this.hidden = hidden;
  }

  handle(u: Record<string, any>): void {
    switch (u.sessionUpdate) {
      case 'agent_message_chunk': {
        const id = typeof u.messageId === 'string' ? u.messageId : undefined;
        if (!this.open || (id !== undefined && id !== this.messageId)) {
          this.emit({ type: 'message.started' });
          this.open = true;
          this.messageId = id;
        }
        const text = chunkText(u.content);
        if (text) this.emit({ type: 'message.delta', text });
        break;
      }
      case 'tool_call':
      case 'tool_call_update':
        this.tool(u as unknown as AcpToolCall);
        break;
      case 'plan': {
        const items = (Array.isArray(u.entries) ? u.entries : []).map((e: any) => `${e?.status === 'completed' ? '[x]' : '[ ]'} ${String(e?.content ?? '')}`).filter((s: string) => s.length > 4);
        if (items.length && items.every((s: string) => s.startsWith('[ ]'))) this.emit({ type: 'notice', text: `Plan:\n${items.join('\n').slice(0, 2000)}` });
        break;
      }
      // Titles, commands, mode and model changes, context size and the user's own echoed text need no event.
    }
  }

  /** Tools that never reported an end (the turn was stopped or the process ended). */
  finish(): void {
    for (const [id, t] of this.tools) {
      if (t.done) continue;
      this.show(t);
      this.emit({ type: 'tool.completed', id, status: 'failed' });
    }
    this.open = false;
  }

  /** The user said no: the agent reports the tool as failed, which is shown as declined. */
  readonly declined = new Set<string>();

  /** What a permission request says about its tool: some agents show the change there and not in the updates. */
  asked(call: AcpToolCall): void {
    const { status: _, title, ...rest } = call;
    this.tool({ ...rest, ...(this.tools.has(call.toolCallId) ? {} : { title }) } as AcpToolCall);
  }

  private show(t: { call: AcpToolCall; shown: boolean }): void {
    if (t.shown) return;
    t.shown = true;
    this.emit({ type: 'tool.started', id: t.call.toolCallId, tool: TOOL_NAME[t.call.kind ?? ''] ?? t.call.name ?? 'tool', title: toolTitle(t.call, this.cwd), input: toolInput(t.call) });
  }

  private tool(u: AcpToolCall): void {
    const id = String(u.toolCallId ?? '');
    if (!id) return;
    this.open = false; // text after a tool is a new paragraph block
    let t = this.tools.get(id);
    if (t?.done) return;
    const merged: AcpToolCall = { ...(t?.call ?? {}), ...definedOnly(u), toolCallId: id };
    // The end of a change may say only that it worked: what changed was said before.
    const diffs = (c: unknown) => (Array.isArray(c) ? c.filter((x) => x?.type === 'diff') : []);
    if (t && diffs(t.call.content).length && !diffs(merged.content).length) merged.content = [...diffs(t.call.content), ...(merged.content as unknown[])];
    if (!t && merged.name && this.hidden.includes(merged.name)) t = { call: merged, shown: true, done: true };
    else if (!t) t = { call: merged, shown: false, done: false };
    t.call = merged;
    this.tools.set(id, t);
    if (t.done) return;
    const ended = merged.status === 'completed' || merged.status === 'failed';
    // Announced while the model is still writing the call: shown once it is known what it does.
    if (ended || !(merged.status === 'pending' && isEmpty(merged.rawInput) && (merged.kind === 'execute' || !toolFiles(merged).length))) this.show(t);
    if (ended) {
      t.done = true;
      const status: ToolStatus = this.declined.has(id) ? 'declined' : (merged.status as ToolStatus);
      const files = merged.kind === 'edit' || merged.kind === 'delete' || merged.kind === 'move' ? toolFiles(merged) : [];
      this.emit({ type: 'tool.completed', id, status, output: toolOutput(merged), exitCode: exitCode(merged), files: files.length ? files : undefined });
    }
  }
}

function definedOnly(u: AcpToolCall): Partial<AcpToolCall> {
  return Object.fromEntries(Object.entries(u).filter(([, v]) => v !== undefined && v !== null)) as Partial<AcpToolCall>;
}

/** Nothing in it yet, or nothing but the folder it will run in. */
function isEmpty(input: unknown): boolean {
  return !!input && typeof input === 'object' && Object.keys(input).every((k) => k === 'cwd');
}

function chunkText(content: any): string {
  if (content?.type === 'text' && typeof content.text === 'string') return content.text;
  if (content?.type === 'resource_link' && typeof content.uri === 'string') return `[${String(content.name ?? content.uri).replace(/[[\]]/g, '')}](${content.uri})`;
  return '';
}

/** Agents may write Windows paths as /C:/dir/file; the rest of the app expects C:\dir\file. */
export function localPath(p: string): string {
  const m = /^\/([A-Za-z]:[\\/].*)$/.exec(p);
  return m ? path.win32.normalize(m[1]) : p;
}

/** The files a tool call names, in local form and without repeats. */
export function toolFiles(t: AcpToolCall): string[] {
  const out: string[] = [];
  const add = (p: unknown) => {
    if (typeof p !== 'string' || !p) return;
    const l = localPath(p);
    if (!out.some((x) => x.toLowerCase() === l.toLowerCase())) out.push(l);
  };
  for (const c of Array.isArray(t.content) ? (t.content as any[]) : []) if (c?.type === 'diff') add(c.path);
  for (const l of Array.isArray(t.locations) ? t.locations : []) add(l?.path);
  return out;
}

const VERB: Record<string, string> = { edit: 'Edit', delete: 'Delete', move: 'Move', read: 'Read' };

/** Paths are shown from the conversation's folder, or in full when they are somewhere else. */
export function toolTitle(t: AcpToolCall, cwd: string): string {
  const verb = VERB[t.kind ?? ''];
  const files = verb ? toolFiles(t) : [];
  if (!files.length) {
    const title = t.title ?? t.name ?? 'Tool';
    const pattern = (t.rawInput as { pattern?: unknown } | undefined)?.pattern;
    return t.kind === 'search' && title === t.name && typeof pattern === 'string' ? `${title} ${pattern}` : title;
  }
  const show = files.map((f) => {
    const rel = path.relative(cwd, path.resolve(cwd, f));
    return rel === '' ? '.' : rel.startsWith('..') || path.isAbsolute(rel) ? f : rel;
  });
  return `${verb} ${show.join(', ')}`;
}

function toolInput(t: AcpToolCall): string | undefined {
  if (t.kind === 'edit' || t.rawInput === undefined || t.rawInput === null) return undefined; // the diff says it better
  try {
    const s = typeof t.rawInput === 'string' ? t.rawInput : JSON.stringify(t.rawInput, null, 2);
    return s && s !== '{}' ? s.slice(0, 20_000) : undefined;
  } catch {
    return undefined;
  }
}

function exitCode(t: AcpToolCall): number | undefined {
  const r = t.rawOutput as any;
  const c = r?.exit_code ?? r?.exitCode ?? r?.metadata?.exit;
  return typeof c === 'number' ? c : undefined;
}

export function toolOutput(t: AcpToolCall): string | undefined {
  const parts: string[] = [];
  for (const c of Array.isArray(t.content) ? (t.content as any[]) : []) {
    if (c?.type === 'content' && typeof c.content?.text === 'string') parts.push(c.content.text);
    else if (c?.type === 'diff' && typeof c.newText === 'string') parts.push(unifiedDiff(localPath(String(c.path ?? 'file')), typeof c.oldText === 'string' ? c.oldText : '', c.newText));
  }
  const text = parts.filter(Boolean).join('\n');
  if (text) return text.slice(0, MAX_OUTPUT);
  const r = t.rawOutput as any;
  if (typeof r === 'string') return r.slice(0, MAX_OUTPUT);
  if (typeof r?.output === 'string') return r.output.slice(0, MAX_OUTPUT) || undefined;
  return undefined;
}

/** A small unified diff of two texts: common start and end are trimmed, the middle is shown as removed and added. */
export function unifiedDiff(file: string, before: string, after: string, context = 3): string {
  const a = before === '' ? [] : before.replace(/\r\n/g, '\n').split('\n');
  const b = after === '' ? [] : after.replace(/\r\n/g, '\n').split('\n');
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let e = 0;
  while (e < a.length - s && e < b.length - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++;
  const from = Math.max(0, s - context);
  const tail = Math.min(context, e);
  const head = a.slice(from, s).map((l) => ` ${l}`);
  const del = a.slice(s, a.length - e).map((l) => `-${l}`);
  const add = b.slice(s, b.length - e).map((l) => `+${l}`);
  const end = a.slice(a.length - e, a.length - e + tail).map((l) => ` ${l}`);
  if (!del.length && !add.length) return '';
  const range = (start: number, len: number) => `${len ? start + 1 : start},${len}`;
  const oldLen = head.length + del.length + end.length;
  const newLen = head.length + add.length + end.length;
  return [`--- ${before === '' ? '/dev/null' : file}`, `+++ ${file}`, `@@ -${range(from, oldLen)} +${range(from, newLen)} @@`, ...head, ...del, ...add, ...end].join('\n');
}
