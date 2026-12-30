// Looking at the files of known folders from a phone: only reading, only inside those folders, and never what usually
// holds keys or passwords. Every path is checked by where it really is, so links, short names and "..\" lead nowhere else.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HttpError } from './http-util.ts';
import { decodeText } from './workspace/files.ts';
import { redactText } from './workspace/redact.ts';

export type FileKind = 'text' | 'markdown' | 'page' | 'image' | 'pdf' | 'media' | 'other';

export interface FileEntry {
  name: string;
  dir: boolean;
  size?: number;
  at?: number;
  kind?: FileKind;
  /** Usually holds keys or passwords: its name is listed, what is in it is not shown. */
  locked?: boolean;
}

export interface FolderListing {
  dir: string;
  name: string;
  /** The folder above, as long as it is still inside a known one. */
  up?: string;
  entries: FileEntry[];
  more?: boolean;
}

export interface FileInfo {
  path: string;
  name: string;
  dir: string;
  size: number;
  at: number;
  kind: FileKind;
  text?: string;
  /** Only the beginning is shown. */
  cut?: boolean;
  /** What looks like keys was replaced. */
  hidden?: boolean;
}

export const IMAGE_TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.svg': 'image/svg+xml' };
const MAX_ENTRIES = 1000;
const MAX_TEXT = 400_000;
const MAX_RAW = 50 * 1024 * 1024;
const LOCKED = 'This is only shown on the PC: files like it usually hold keys or passwords.';

const PRIVATE_NAMES = [
  /^\.env(\..+)?$/,
  /^\.(git|ssh|aws|azure|gnupg|kube|docker|gcloud|password-store)$/,
  /^[._](npmrc|yarnrc|yarnrc\.yml|netrc|pypirc|pgpass|htpasswd|git-credentials|dockercfg|vault-token)$/,
  /^id_(rsa|dsa|ecdsa|ed25519)(?!.*\.pub$)/,
  /\.(pem|key|p12|pfx|p8|jks|keystore|kdbx|ppk|dpapi|ovpn|tfstate|tfvars|publishsettings)(\.(bak|backup|old))?$/,
  /^\.?(credentials?|secrets?|tokens?|passwords?|auth)(\.(json|ya?ml|toml|ini|txt|csv|xml|env|cfg|conf|bak))?$/,
  /^(client[-_]secrets?|service[-_]?account|.*[-_.](credentials?|secrets?))([-_. ].*)?\.(json|ya?ml|toml|ini|txt)$/,
];
const SAMPLE_ENV = /^\.env\.(example|sample|template|dist)$/;

/** Whether a file or folder of this name is left out. */
export function isPrivate(name: string): boolean {
  const n = name.toLowerCase();
  return !SAMPLE_ENV.test(n) && PRIVATE_NAMES.some((re) => re.test(n));
}

export function kindByName(name: string): FileKind | undefined {
  const ext = path.extname(name).toLowerCase();
  if (ext === '.html' || ext === '.htm') return 'page';
  if (ext === '.md' || ext === '.markdown') return 'markdown';
  if (ext === '.pdf') return 'pdf';
  if (/^\.(mp4|webm|mp3|m4a|wav|ogg)$/.test(ext)) return 'media';
  return IMAGE_TYPES[ext] ? 'image' : undefined;
}

const inside = (root: string, p: string): string | undefined => {
  const rel = path.relative(root, p);
  return rel === '' || (!/^\.\.([\\/]|$)/.test(rel) && !path.isAbsolute(rel)) ? rel : undefined;
};

function real(p: string): string | undefined {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return undefined;
  }
}

export class FileView {
  private readonly known: () => string[];
  private readonly home: string;

  /** `known`: the folders the PC knows (projects, and where agents worked). */
  constructor(known: () => string[], home = os.homedir()) {
    this.known = known;
    this.home = home;
  }

  /** The settings folders of programs (.claude, .codex, AppData…) are never shown, known or not. */
  private isSettings(p: string): boolean {
    const rel = inside(real(this.home) ?? this.home, p);
    return !!rel && /^(\.|appdata([\\/]|$))/i.test(rel);
  }

  folders(): { path: string; name: string }[] {
    const seen = new Set<string>();
    const out: { path: string; name: string }[] = [];
    for (const p of this.known()) {
      const r = real(p);
      if (!r || seen.has(r.toLowerCase()) || this.isSettings(r)) continue;
      seen.add(r.toLowerCase());
      out.push({ path: r, name: path.basename(r) || r });
    }
    return out;
  }

  /** Where a path really is, if that is inside a known folder and may be shown. */
  resolve(input: unknown): { path: string; root: string } {
    const gone = new HttpError(404, 'That is no longer there, or not in a folder this PC shows.', 'not_there');
    if (typeof input !== 'string' || !input || input.length > 1000 || !path.isAbsolute(input) || /^[\\/]{2}/.test(input) || /[\0<>|"?*]/.test(input) || input.slice(2).includes(':')) throw gone;
    const p = real(path.resolve(input));
    if (!p) throw gone;
    // The outermost of the known folders it is in: a known folder inside a private one doesn't open that one.
    const root = this.folders().map((f) => f.path).filter((r) => inside(r, p) !== undefined).sort((a, b) => a.length - b.length)[0];
    if (!root) throw gone;
    if (this.isSettings(p) || inside(root, p)!.split(/[\\/]/).some(isPrivate)) throw new HttpError(403, LOCKED, 'private');
    return { path: p, root };
  }

  list(input: unknown): FolderListing {
    const { path: dir, root } = this.resolve(input);
    let names: fs.Dirent[];
    try {
      names = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      throw new HttpError(404, 'That folder can’t be read.', 'not_there');
    }
    const entries: FileEntry[] = [];
    for (const d of names) {
      const full = path.join(dir, d.name);
      let st: fs.Stats;
      try {
        st = fs.statSync(full);
      } catch {
        continue; // a link to nowhere, or gone meanwhile
      }
      if (!st.isDirectory() && !st.isFile()) continue;
      entries.push({
        name: d.name,
        dir: st.isDirectory(),
        ...(st.isFile() ? { size: st.size, kind: kindByName(d.name) } : {}),
        at: Math.round(st.mtimeMs),
        ...(isPrivate(d.name) ? { locked: true } : {}),
      });
    }
    entries.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
    return { dir, name: path.basename(dir) || dir, up: dir.toLowerCase() === root.toLowerCase() ? undefined : path.dirname(dir), entries: entries.slice(0, MAX_ENTRIES), more: entries.length > MAX_ENTRIES || undefined };
  }

  private file(input: unknown): { path: string; st: fs.Stats } {
    const { path: file } = this.resolve(input);
    const st = fs.statSync(file);
    if (!st.isFile()) throw new HttpError(400, 'That is a folder, not a file.');
    return { path: file, st };
  }

  read(input: unknown): FileInfo {
    const { path: file, st } = this.file(input);
    const info: FileInfo = { path: file, name: path.basename(file), dir: path.dirname(file), size: st.size, at: Math.round(st.mtimeMs), kind: kindByName(file) ?? 'other' };
    if (info.kind === 'pdf' || info.kind === 'media' || (info.kind === 'image' && !/\.svg$/i.test(file))) return info;
    const buf = Buffer.alloc(Math.min(st.size, MAX_TEXT));
    const fd = fs.openSync(file, 'r');
    let n: number;
    try {
      n = fs.readSync(fd, buf, 0, buf.length, 0);
    } catch {
      throw new HttpError(409, 'That file can’t be read right now: another program has it open.', 'locked');
    } finally {
      fs.closeSync(fd);
    }
    info.cut = st.size > MAX_TEXT || undefined;
    const text = plain(buf.subarray(0, n), !!info.cut);
    if (text === undefined) return info;
    if (info.kind === 'other') info.kind = 'text';
    info.text = redactText(text);
    info.hidden = info.text !== text || undefined;
    return info;
  }

  /** The file itself, to show a picture or to save it on the phone. */
  raw(input: unknown): { data: Buffer; type: string; name: string } {
    const { path: file, st } = this.file(input);
    if (st.size > MAX_RAW) throw new HttpError(413, 'That file is too big to send to a phone (over 50 MB).', 'too_big');
    let data: Buffer;
    try {
      data = fs.readFileSync(file);
    } catch {
      throw new HttpError(409, 'That file can’t be read right now: another program has it open.', 'locked');
    }
    const text = data.length <= 4 * MAX_TEXT ? plain(data, false) : undefined;
    if (text !== undefined && redactText(text) !== text) throw new HttpError(403, 'Something in this file looks like a key, so it can only be saved on the PC.', 'private');
    const ext = path.extname(file).toLowerCase();
    return { data, type: IMAGE_TYPES[ext] ?? (ext === '.pdf' ? 'application/pdf' : 'application/octet-stream'), name: path.basename(file) };
  }
}

/** Its text, unless it is something else. A part of a file may end in the middle of a character. */
function plain(data: Buffer, part: boolean): string | undefined {
  let end = data.length;
  if (part) {
    let i = end - 1;
    while (i > end - 4 && i > 0 && (data[i] & 0xc0) === 0x80) i--;
    const need = data[i] >= 0xf0 ? 4 : data[i] >= 0xe0 ? 3 : data[i] >= 0xc0 ? 2 : 1;
    if (i + need > end) end = i;
  }
  return decodeText(data.subarray(0, end), Intl.DateTimeFormat().resolvedOptions().locale);
}
