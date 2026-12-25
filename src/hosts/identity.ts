// Who this installation is. The id is made once and kept in the data folder, so it survives restarts, updates and
// changes of the computer's name or address. A key pair proves it: other hosts remember the public key at pairing and
// ask for a signature before they send anything. The private key is sealed with Windows DPAPI like every other secret.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SecretStore } from '../workspace/secrets.ts';
import { writeJsonAtomic } from '../util.ts';
import { HOST_PROTOCOL, MIN_HOST_PROTOCOL, type HostIdentityInfo } from './types.ts';

interface IdentityFile {
  installationId: string;
  name: string;
  createdAt: number;
  publicKey?: string;
  keyRef?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class HostIdentity {
  private readonly file: string;
  private readonly secrets: SecretStore;
  private readonly version: string;
  private data: IdentityFile;
  private keys: Promise<{ publicKey: string; privateKey: crypto.KeyObject }> | undefined;

  constructor(dataDir: string, secrets: SecretStore, version: string) {
    this.file = path.join(dataDir, 'host.json');
    this.secrets = secrets;
    this.version = version;
    const saved = read(this.file);
    if (saved && UUID.test(String(saved.installationId))) {
      this.data = { ...saved, installationId: saved.installationId!, name: cleanName(saved.name) || os.hostname(), createdAt: saved.createdAt ?? Date.now() };
    } else {
      this.data = { installationId: crypto.randomUUID(), name: cleanName(os.hostname()) || 'This PC', createdAt: Date.now() };
      this.save();
    }
  }

  get id(): string {
    return this.data.installationId;
  }

  get name(): string {
    return this.data.name;
  }

  get createdAt(): number {
    return this.data.createdAt;
  }

  rename(name: string): void {
    const n = cleanName(name);
    if (!n) return;
    this.data.name = n;
    this.save();
  }

  private save(): void {
    writeJsonAtomic(this.file, this.data);
  }

  /** Reads the key pair, or makes it the first time it is needed. */
  private key(): Promise<{ publicKey: string; privateKey: crypto.KeyObject }> {
    this.keys ??= (async () => {
      const { publicKey, keyRef } = this.data;
      if (publicKey && keyRef) {
        const pem = await this.secrets.get(keyRef);
        if (!pem) throw new Error('This installation’s key file is missing.');
        return { publicKey, privateKey: crypto.createPrivateKey(pem) };
      }
      const pair = crypto.generateKeyPairSync('ed25519');
      const pub = pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
      const ref = await this.secrets.put(pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
      this.data = { ...this.data, publicKey: pub, keyRef: ref };
      this.save();
      return { publicKey: pub, privateKey: pair.privateKey };
    })();
    this.keys.catch(() => (this.keys = undefined)); // e.g. PowerShell was busy: try again next time
    return this.keys;
  }

  async fingerprint(): Promise<string> {
    return fingerprint((await this.key()).publicKey);
  }

  async answer(nonce: string): Promise<HostIdentityInfo> {
    const { publicKey, privateKey } = await this.key();
    const info: Omit<HostIdentityInfo, 'signature'> = {
      product: 'agent-monitor',
      installationId: this.id,
      name: this.name,
      version: this.version,
      protocolVersion: HOST_PROTOCOL,
      minProtocolVersion: MIN_HOST_PROTOCOL,
      publicKey,
      nonce,
    };
    return { ...info, signature: crypto.sign(null, signedText(info), privateKey).toString('base64') };
  }
}

/** Undefined only when there is no identity yet. A file that can't be read right now must not lead to a new identity. */
function read(file: string): Partial<IdentityFile> | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
  try {
    return JSON.parse(text) as Partial<IdentityFile>;
  } catch {
    fs.renameSync(file, `${file}.damaged-${Date.now()}`);
    return undefined;
  }
}

function signedText(i: Omit<HostIdentityInfo, 'signature'>): Buffer {
  return Buffer.from(JSON.stringify(['agent-monitor host identity', i.nonce, i.installationId, i.name, i.version, i.protocolVersion, i.minProtocolVersion, i.publicKey]));
}

/** Checks an answer to our nonce. Returns why it can't be trusted, or undefined if it is fine. */
export function identityProblem(i: unknown, nonce: string): string | undefined {
  const x = i as HostIdentityInfo | undefined;
  if (!x || x.product !== 'agent-monitor' || !UUID.test(String(x.installationId)) || typeof x.name !== 'string' || typeof x.publicKey !== 'string' || typeof x.signature !== 'string') {
    return 'There is no Agent Monitor that can be controlled at that address.';
  }
  if (x.nonce !== nonce) return 'The answer was not made for this request.';
  try {
    const key = crypto.createPublicKey({ key: Buffer.from(x.publicKey, 'base64'), type: 'spki', format: 'der' });
    if (key.asymmetricKeyType === 'ed25519' && crypto.verify(null, signedText(x), key, Buffer.from(x.signature, 'base64'))) return undefined;
  } catch {
    /* not a key */
  }
  return 'The host could not prove its identity.';
}

/** The public key in a form two people can compare: 8 groups of 4 (128 bits of its SHA-256). */
export function fingerprint(publicKey: string): string {
  return crypto.createHash('sha256').update(Buffer.from(publicKey, 'base64')).digest('hex').slice(0, 32).toUpperCase().match(/.{4}/g)!.join(' ');
}

export function cleanName(v: unknown): string {
  return String(v ?? '').replace(/[\p{C}<>]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
}
