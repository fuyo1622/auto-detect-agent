// New folders made from a phone: a name, in the one place the PC chose for it. The phone never sends a path, and it
// can't open a folder that is already there but unknown here: those are still added on the PC.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FolderOption } from './types.ts';
import { normPath } from './util.ts';
import { FolderError, validateWorkingDir } from './workspace/folders.ts';

/** Names Windows keeps for devices, also with an extension. */
const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(\..*)?$/i;

export function folderName(input: unknown): string {
  const name = typeof input === 'string' ? input.normalize('NFC').trim() : '';
  if (!name || name.length > 80) throw new FolderError('Give the folder a name of at most 80 characters.');
  // A dot first is how programs name their own settings folders; Windows drops one at the end.
  if (/[\\/:*?"<>|\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(name) || /^\.|\.$/.test(name) || RESERVED.test(name)) {
    throw new FolderError('That name can’t be used for a folder. Letters, numbers, spaces, - and _ are fine.');
  }
  return name;
}

/** Checks a place for new folders, as typed on the PC. Unlike a folder to work in, a drive is fine. */
export function checkPlace(input: unknown, dataDir: string): string {
  const raw = typeof input === 'string' ? input.trim().replace(/^"|"$/g, '') : '';
  if (!raw || raw.length > 400 || !path.isAbsolute(raw) || raw.startsWith('\\\\') || /[\0<>|"?*]/.test(raw)) throw new FolderError('Use a full folder path on this PC, like D:\\code.');
  let real: string;
  try {
    real = fs.realpathSync.native(path.resolve(raw));
  } catch {
    throw new FolderError('That folder does not exist.');
  }
  if (path.parse(real).root !== real && normPath(real) !== normPath(os.homedir())) return validateWorkingDir(real, { dataDir });
  return real;
}

/** The folder that holds most of the known ones, the most recently used first among equals. */
export function usualPlace(folders: FolderOption[]): string | undefined {
  const places = new Map<string, { dir: string; n: number; at: number }>();
  for (const f of folders) {
    const dir = path.dirname(f.path);
    if (dir === f.path || /\\appdata(\\|$)/i.test(dir)) continue;
    const p = places.get(normPath(dir)) ?? { dir, n: 0, at: 0 };
    p.n++;
    p.at = Math.max(p.at, f.lastUsedAt ?? 0);
    places.set(normPath(dir), p);
  }
  return [...places.values()].sort((a, b) => b.n - a.n || b.at - a.at)[0]?.dir;
}

/** Where new folders go now: the place that was chosen, as long as it exists, or the usual one. */
export function placeFor(chosen: string | undefined, folders: FolderOption[], dataDir: string): string | undefined {
  for (const p of [chosen, chosen ? undefined : usualPlace(folders)]) {
    if (!p) continue;
    try {
      return checkPlace(p, dataDir);
    } catch {
      /* gone, or not a place for it */
    }
  }
  return undefined;
}

export function makeFolder(place: string, input: unknown, dataDir: string): string {
  const dir = path.join(place, folderName(input));
  if (path.dirname(dir) !== path.resolve(place)) throw new FolderError('That name can’t be used for a folder. Letters, numbers, spaces, - and _ are fine.');
  try {
    fs.mkdirSync(dir);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') throw new FolderError('There is already something with that name. Pick it from the list if it is there, or choose another name.');
    throw new FolderError(code === 'EPERM' || code === 'EACCES' ? `Windows doesn’t allow a new folder in ${place}. Choose another place on the PC.` : 'The folder could not be made.');
  }
  return validateWorkingDir(dir, { dataDir });
}
