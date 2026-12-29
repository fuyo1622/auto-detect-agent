// Publishing a version so that installed copies can update themselves. Two steps, both on the publisher's own PC:
//   node scripts/release.ts key    once: makes the signing key. Its private half is encrypted for this Windows user and
//                                  stays in ~/.agent-monitor-release; the public half is added to src/update-keys.ts.
//   node scripts/release.ts        after `npm run build`: writes dist/update.json for dist/AgentMonitor.exe and prints
//                                  the command that publishes both. It uploads nothing itself.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as ResEdit from 'resedit';
import { UPDATE_KEYS } from '../src/update-keys.ts';
import { readNote } from '../src/update.ts';
import { DPAPI, type Protector } from '../src/workspace/secrets.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO = 'https://github.com/fuyo1622/auto-detect-agent';

/** Makes a key pair, keeps the private half in `dir`, and returns the public one. Never replaces a key that is there. */
export async function makeKey(dir: string, protector: Protector = DPAPI): Promise<string> {
  const file = path.join(dir, 'signing-key.dpapi');
  if (fs.existsSync(file)) throw new Error(`There is a key already: ${file}`);
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const sealed = await protector.protect(privateKey.export({ format: 'der', type: 'pkcs8' }));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, sealed, { flag: 'wx', mode: 0o600 });
  return publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
}

/** The signed note for an exe. `known`: the public keys in the source; the exe must have the one that signs. */
export async function noteFor(exe: string, dir: string, known: string[], protector: Protector = DPAPI): Promise<{ version: string; text: string }> {
  const bytes = fs.readFileSync(exe);
  const version = exeVersion(bytes);
  const der = await protector.unprotect(fs.readFileSync(path.join(dir, 'signing-key.dpapi')));
  const key = crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  const own = crypto.createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64');
  if (!known.includes(own)) throw new Error('The signing key on this PC isn’t in src/update-keys.ts, so no installed copy would accept the update.');
  if (!bytes.includes(own)) throw new Error('This exe was built without the signing key. Run npm run build again: otherwise it could never update itself.');
  const signed = JSON.stringify({
    app: 'agent-monitor',
    version,
    url: `${REPO}/releases/download/v${version}/${path.basename(exe)}`,
    size: bytes.length,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    page: `${REPO}/releases/tag/v${version}`,
  });
  const text = JSON.stringify({ signed, signature: crypto.sign(null, Buffer.from(signed, 'utf8'), key).toString('base64') }, null, 2);
  readNote(text, known); // exactly what an installed copy checks
  return { version, text };
}

/** Windows writes versions with four numbers (0.10.9.0), the rest of the app with three. */
export function exeVersion(bytes: Buffer): string {
  const res = ResEdit.NtExecutableResource.from(ResEdit.NtExecutable.from(bytes, { ignoreCert: true }));
  const [info] = ResEdit.Resource.VersionInfo.fromEntries(res.entries);
  const [lang] = info.getAllLanguagesForStringValues();
  return info.getStringValues(lang).ProductVersion.replace(/^(\d+\.\d+\.\d+)\.0$/, '$1');
}

if (import.meta.main) {
  const dir = path.join(os.homedir(), '.agent-monitor-release');
  const keysFile = path.join(ROOT, 'src', 'update-keys.ts');
  if (process.argv[2] === 'key') {
    const key = await makeKey(dir);
    const all = [...UPDATE_KEYS, key].map((k) => `\n  '${k}',`).join('');
    fs.writeFileSync(keysFile, fs.readFileSync(keysFile, 'utf8').replace(/UPDATE_KEYS: string\[\] = \[[^\]]*\]/, `UPDATE_KEYS: string[] = [${all}\n]`));
    console.log(`The private key is in ${dir}, encrypted for this Windows user: only this account on this PC can sign with it.\nIts public half is now in src/update-keys.ts. Commit that file, then run: npm run build`);
  } else if (process.argv[2]) {
    console.log('node scripts/release.ts [key]');
    process.exitCode = 1;
  } else {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { version: string };
    const { version, text } = await noteFor(path.join(ROOT, 'dist', 'AgentMonitor.exe'), dir, UPDATE_KEYS);
    if (version !== pkg.version) throw new Error(`dist/AgentMonitor.exe is ${version}, package.json says ${pkg.version}. Run npm run build.`);
    fs.writeFileSync(path.join(ROOT, 'dist', 'update.json'), text);
    console.log(`Wrote dist/update.json for ${version}. To publish it:\n\n  gh release create v${version} dist/AgentMonitor.exe dist/update.json --title "Agent Monitor ${version}" --generate-notes\n`);
  }
}
