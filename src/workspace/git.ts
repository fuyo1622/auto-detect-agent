// Read-only git queries for a conversation's working folder: changed files and the diff. No shell, fixed arguments.
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

export interface GitChange {
  path: string;
  status: string;
}

export interface GitState {
  repo: boolean;
  branch?: string;
  head?: string;
  changes: GitChange[];
  diff: string;
  truncated: boolean;
  error?: string;
}

const MAX_DIFF = 2_000_000;

function git(cwd: string, args: string[], timeout = 15000): Promise<{ ok: boolean; out: string; err: string }> {
  return new Promise((resolve) => {
    execFile('git', ['-c', 'core.quotepath=off', '--no-optional-locks', ...args], { cwd, timeout, maxBuffer: 16 << 20, windowsHide: true }, (e, stdout, stderr) =>
      resolve({ ok: !e, out: String(stdout ?? ''), err: String(stderr ?? '') }),
    );
  });
}

export function parsePorcelain(text: string): { branch?: string; changes: GitChange[] } {
  const changes: GitChange[] = [];
  let branch: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    if (line.startsWith('## ')) {
      branch = line.slice(3).split('...')[0].trim();
      continue;
    }
    const status = line.slice(0, 2).trim() || '?';
    let p = line.slice(3);
    const arrow = p.indexOf(' -> ');
    if (arrow >= 0) p = p.slice(arrow + 4);
    changes.push({ path: p.replace(/^"|"$/g, ''), status });
  }
  return { branch, changes };
}

export async function gitState(cwd: string, withDiff = true): Promise<GitState> {
  const st = await git(cwd, ['status', '--porcelain=v1', '--branch', '--untracked-files=all']);
  if (!st.ok) return { repo: false, changes: [], diff: '', truncated: false, error: /not a git repository/i.test(st.err) ? undefined : st.err.trim().slice(0, 300) || undefined };
  const { branch, changes } = parsePorcelain(st.out);
  const head = (await git(cwd, ['log', '-1', '--format=%h %s'])).out.trim() || undefined;
  let diff = '';
  if (withDiff) {
    const d = await git(cwd, ['diff', 'HEAD', '--no-color', '--no-ext-diff']);
    diff = d.ok ? d.out : (await git(cwd, ['diff', '--no-color', '--no-ext-diff'])).out;
    diff += await untrackedDiff(cwd, changes.filter((c) => c.status === '??').map((c) => c.path));
  }
  const truncated = diff.length > MAX_DIFF;
  return { repo: true, branch, head, changes, diff: truncated ? diff.slice(0, MAX_DIFF) : diff, truncated };
}

/** git diff leaves out new files; show small text ones as additions. */
async function untrackedDiff(cwd: string, files: string[]): Promise<string> {
  let out = '';
  const root = path.resolve(cwd);
  for (const rel of files.slice(0, 50)) {
    const file = path.resolve(root, rel);
    if (!file.startsWith(root + path.sep)) continue;
    try {
      const st = await fs.lstat(file);
      if (!st.isFile() || st.size > 200_000) continue;
      const text = await fs.readFile(file, 'utf8');
      if (text.includes('\0')) continue;
      const lines = text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
      out += `diff --git a/${rel} b/${rel}\nnew file\n--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join('\n')}\n`;
    } catch {
      /* gone or unreadable */
    }
  }
  return out;
}

/** One line for checkpoints: "main @ abc123 Fix x; 3 changed files". */
export function gitSummary(s: GitState): string | undefined {
  if (!s.repo) return undefined;
  const files = s.changes.length ? `${s.changes.length} changed file${s.changes.length === 1 ? '' : 's'}: ${s.changes.slice(0, 15).map((c) => `${c.status} ${c.path}`).join(', ')}` : 'no uncommitted changes';
  return `${s.branch ?? 'detached'}${s.head ? ` @ ${s.head}` : ''}; ${files}`;
}
