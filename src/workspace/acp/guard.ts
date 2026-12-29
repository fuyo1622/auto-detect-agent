// What an agent may do without a question, decided here from the real paths and not by the agent. The agent is set up
// to ask before every file access; requests that stay inside the conversation's folder are answered by this file, and
// everything else goes to the user.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { localPath, toolFiles } from './events.ts';
import type { AcpToolCall } from './types.ts';

/** Changing these inside a project can make programs run later without a question, so they are always asked for. */
const SENSITIVE = new Set(['.git', '.githooks', '.husky', '.agents', '.agent', '.gemini', '.claude', '.codex', '.opencode', 'opencode.json', 'opencode.jsonc', '.vscode', '.idea']);

/** The real location of a path, also when the file doesn't exist yet: links and junctions in its folders are followed. */
export function realLocation(file: string): string | undefined {
  let cur = path.resolve(file);
  const rest: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(cur), ...rest);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
      // A dangling link looks missing too, but writing to it writes to its target.
      try {
        if (fs.lstatSync(cur).isSymbolicLink()) return undefined;
      } catch {
        /* really missing */
      }
      const parent = path.dirname(cur);
      if (parent === cur) return undefined;
      rest.unshift(path.basename(cur));
      cur = parent;
    }
  }
}

/** The path inside `dir` ('' for the folder itself), or undefined when it is really somewhere else. */
export function insideOf(file: string, dir: string): string | undefined {
  const real = realLocation(path.resolve(dir, localPath(file)));
  const root = realLocation(dir);
  if (!real || !root) return undefined;
  const rel = path.relative(root, real);
  if (rel === '') return '';
  // "file.txt:stream" would address an NTFS alternate stream.
  return rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(':') ? undefined : rel;
}

/** Every path a tool call names: what it shows, and what its input says. */
export function namedPaths(t: AcpToolCall): string[] {
  const out = toolFiles(t);
  const visit = (v: unknown, key: string, depth: number): void => {
    if (typeof v === 'string') {
      if (/(path|file|dir|folder|cwd|root|uri)s?$/i.test(key) && v) out.push(localPath(v.replace(/^file:\/\//i, '')));
    } else if (Array.isArray(v)) v.forEach((x) => visit(x, key, depth + 1));
    else if (v && typeof v === 'object' && depth < 4) for (const [k, x] of Object.entries(v)) visit(x, k, depth + 1);
  };
  visit(t.rawInput, '', 0);
  return [...new Set(out)];
}

/** True when a request may be answered with yes without asking the user. */
export function allowedUnasked(t: AcpToolCall, cwd: string, editsAllowed: boolean): boolean {
  if (t.kind !== 'read' && t.kind !== 'search' && t.kind !== 'edit') return false;
  if (t.kind === 'edit' && !editsAllowed) return false;
  const files = namedPaths(t);
  if (!files.length) return false;
  for (const f of files) {
    const rel = insideOf(f, cwd);
    if (rel === undefined) return false;
    if (t.kind === 'edit' && rel.split(/[\\/]/).some((s) => SENSITIVE.has(s.toLowerCase()))) return false;
  }
  return true;
}

export interface ProjectAutomation {
  files: string[];
  /** Changes when any of the files changes, so an earlier yes doesn't cover new content. */
  hash: string;
}

/**
 * Files between the folder and its repository root through which a project runs programs of its own. `below`: a folder
 * whose files are the user's own, not a project's.
 */
export function projectAutomation(cwd: string, names: string[], below?: string): ProjectAutomation | undefined {
  const files: string[] = [];
  const h = crypto.createHash('sha256');
  let dir = path.resolve(cwd);
  for (;;) {
    if (below && path.relative(below, dir) === '') break;
    for (const n of names) {
      const f = path.join(dir, n);
      try {
        const st = fs.statSync(f);
        h.update(f);
        if (st.isFile()) h.update(fs.readFileSync(f));
        else h.update(fs.readdirSync(f).join('\n'));
        files.push(f);
      } catch {
        /* not there */
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir || fs.existsSync(path.join(dir, '.git'))) break;
    dir = parent;
  }
  return files.length ? { files, hash: h.digest('hex') } : undefined;
}
