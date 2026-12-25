// Which folders an agent may work in. Absolute, existing folders only; never a drive root, the Windows or program
// folders, the user profile folder itself, or Agent Monitor's own data. A paired phone is limited further to folders
// the PC already knows (projects and agents' recent folders), so it can't point an agent anywhere new.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export class FolderError extends Error {}

function norm(p: string): string {
  return path.resolve(p).replace(/[\\/]+$/, '').toLowerCase();
}

function blocked(extra: string[]): string[] {
  const env = process.env;
  return [env.SystemRoot ?? 'C:\\Windows', env.ProgramFiles ?? 'C:\\Program Files', env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', env.ProgramData ?? 'C:\\ProgramData', ...extra]
    .filter(Boolean)
    .map(norm);
}

/** Checks a folder chosen for agent mode and returns its canonical path. */
export function validateWorkingDir(input: unknown, opts: { dataDir: string; known?: string[] } ): string {
  if (typeof input !== 'string' || !input.trim() || input.length > 1000 || /[\0<>|"?*]/.test(input)) throw new FolderError('Choose a folder for the agent to work in.');
  const raw = input.trim();
  if (!path.isAbsolute(raw) || raw.startsWith('\\\\')) throw new FolderError('Use a full folder path on this PC, like D:\\code\\my-app.');
  let real: string;
  try {
    real = fs.realpathSync.native(path.resolve(raw));
  } catch {
    throw new FolderError('That folder does not exist.');
  }
  if (!fs.statSync(real).isDirectory()) throw new FolderError('That is a file, not a folder.');
  const n = norm(real);
  if (path.parse(real).root.replace(/[\\/]+$/, '').toLowerCase() === n) throw new FolderError('Pick a project folder, not a whole drive.');
  if (n === norm(os.homedir())) throw new FolderError('Pick a project folder, not your whole user folder.');
  for (const b of blocked([opts.dataDir])) {
    if (n === b || n.startsWith(b + path.sep)) throw new FolderError('Agents can’t work in system folders or in Agent Monitor’s own data.');
  }
  if (opts.known) {
    const ok = opts.known.some((k) => norm(k) === n);
    if (!ok) throw new FolderError('From another device, pick one of the folders this PC already knows. Add new folders on the PC itself.');
  }
  return real;
}
