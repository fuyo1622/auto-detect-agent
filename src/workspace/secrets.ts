// API keys the user enters for BYOK profiles. Each one is encrypted with Windows DPAPI for the current Windows user
// (the same protection the OS credential store uses) and written to its own file. The database keeps only the
// reference. Decrypted values stay in this process's memory and are never sent to the browser or logged.
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** Encrypts and decrypts bytes for the current user. Tests may supply their own. */
export interface Protector {
  protect(plain: Buffer): Promise<Buffer>;
  unprotect(sealed: Buffer): Promise<Buffer>;
}

const PS_PROTECT =
  "$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Security;$b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim());" +
  "[Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($b,$null,'CurrentUser')))";
const PS_UNPROTECT =
  "$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Security;$b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim());" +
  "[Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser')))";

function powershell(script: string, input: string): Promise<string> {
  return new Promise((resolve, reject) => {
    // The data goes through stdin, never the command line (other processes can read command lines).
    const child = execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 30000, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`DPAPI failed: ${String(stderr).trim().split(/\r?\n/)[0] || err.message}`));
      else resolve(String(stdout).trim());
    });
    child.stdin?.end(input);
  });
}

export const DPAPI: Protector = {
  async protect(plain) {
    return Buffer.from(await powershell(PS_PROTECT, plain.toString('base64')), 'base64');
  },
  async unprotect(sealed) {
    return Buffer.from(await powershell(PS_UNPROTECT, sealed.toString('base64')), 'base64');
  },
};

const REF_RE = /^[a-z0-9-]{8,64}$/;

export class SecretStore {
  private readonly dir: string;
  private readonly protector: Protector;
  private readonly cache = new Map<string, string>();

  constructor(dir: string, protector: Protector = DPAPI) {
    this.dir = dir;
    this.protector = protector;
  }

  private file(ref: string): string {
    if (!REF_RE.test(ref)) throw new Error('Bad secret reference');
    return path.join(this.dir, `${ref}.dpapi`);
  }

  /** Stores a secret and returns its new reference. */
  async put(value: string, ref: string = crypto.randomUUID()): Promise<string> {
    const sealed = await this.protector.protect(Buffer.from(value, 'utf8'));
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.file(ref)}.tmp`;
    fs.writeFileSync(tmp, sealed, { mode: 0o600 });
    fs.renameSync(tmp, this.file(ref));
    this.cache.set(ref, value);
    return ref;
  }

  async get(ref: string | undefined): Promise<string | undefined> {
    if (!ref) return undefined;
    const hit = this.cache.get(ref);
    if (hit !== undefined) return hit;
    let sealed: Buffer;
    try {
      sealed = fs.readFileSync(this.file(ref));
    } catch {
      return undefined;
    }
    const value = (await this.protector.unprotect(sealed)).toString('utf8');
    this.cache.set(ref, value);
    return value;
  }

  has(ref: string | undefined): boolean {
    if (!ref) return false;
    try {
      return this.cache.has(ref) || fs.existsSync(this.file(ref));
    } catch {
      return false;
    }
  }

  remove(ref: string | undefined): void {
    if (!ref) return;
    this.cache.delete(ref);
    try {
      fs.rmSync(this.file(ref), { force: true });
    } catch {
      /* already gone */
    }
  }

  /** "sk-…abcd": enough for the user to recognise a key, never enough to use it. */
  static hint(value: string): string {
    const v = value.trim();
    return v.length <= 8 ? '••••' : `${v.slice(0, 3)}…${v.slice(-4)}`;
  }
}
