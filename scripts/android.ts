// Builds the Android app (android/) into web/agent-monitor.apk, from where the PC hands it to phones. No Gradle: only a
// JDK (17 or newer) and Google's build tools, neither of which this downloads.
//   node scripts/android.ts key     once: makes the key that signs the app. Android only updates an app that has the
//                                   same key, so keep ~/.agent-monitor-release (its password is encrypted for this user).
//   node scripts/android.ts         builds. --jdk <folder> and --sdk <folder>, or JAVA_HOME and ANDROID_HOME.
//   node scripts/android.ts --test  a build for the emulator: signed with a throwaway key, may go without https, and is
//                                   written to build/android instead. Works on Linux too (.github/workflows/android.yml).
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DPAPI } from '../src/workspace/secrets.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const APP = path.join(ROOT, 'android');
const TEST = process.argv.includes('--test');
const [MIN_SDK, TARGET_SDK] = ['29', '34'];
const KEYS = path.join(os.homedir(), '.agent-monitor-release');
const step = (s: string) => console.log(`- ${s}`);

function folder(flag: string, variable: string): string {
  const i = process.argv.indexOf(flag);
  const dir = i > 0 ? process.argv[i + 1] : process.env[variable];
  if (!dir || !fs.existsSync(dir)) throw new Error(`Say where it is with ${flag} <folder> or ${variable}.`);
  return path.resolve(dir);
}

/** The newest version in a folder of the SDK. */
function newest(dir: string): string {
  const names = fs.readdirSync(dir).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  if (!names.length) throw new Error(`${dir} is empty.`);
  return path.join(dir, names.at(-1)!);
}

const jdk = folder('--jdk', 'JAVA_HOME');
const EXE = process.platform === 'win32' ? '.exe' : '';
const tool = (name: string) => path.join(jdk, 'bin', name + EXE);
const run = (file: string, args: string[], env: Record<string, string> = {}) => execFileSync(file, args, { stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, ...env } });

/** Passwords go through the environment: other processes can read command lines. */
function makeKeystore(file: string, password: string): void {
  run(tool('keytool'), ['-genkeypair', '-keystore', file, '-storetype', 'PKCS12', '-storepass:env', 'AM_KEY', '-alias', 'app', '-keyalg', 'RSA', '-keysize', '4096', '-validity', '10950', '-dname', 'CN=Agent Monitor'], { AM_KEY: password });
}

if (process.argv.includes('key')) {
  const file = path.join(KEYS, 'android.p12');
  if (fs.existsSync(file)) throw new Error(`There is a key already: ${file}`);
  fs.mkdirSync(KEYS, { recursive: true });
  const password = crypto.randomBytes(24).toString('base64url');
  fs.writeFileSync(path.join(KEYS, 'android.dpapi'), await DPAPI.protect(Buffer.from(password)), { mode: 0o600 });
  makeKeystore(file, password);
  console.log(`The key is in ${KEYS}, for this Windows user only. Phones accept only updates signed with it: without it, the app has to be removed there before a new version can be installed.`);
  process.exit(0);
}

const sdk = folder('--sdk', 'ANDROID_HOME');
const tools = newest(path.join(sdk, 'build-tools'));
const androidJar = path.join(newest(path.join(sdk, 'platforms')), 'android.jar');
const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { version: string };
const [major, minor, patch] = version.split('.').map(Number);
const BUILD = path.join(ROOT, 'build', 'android');
const at = (...p: string[]) => path.join(BUILD, ...p);
fs.rmSync(BUILD, { recursive: true, force: true });
for (const d of ['gen', 'classes', 'dex']) fs.mkdirSync(at(d), { recursive: true });

step('resources');
fs.cpSync(path.join(APP, 'res'), at('res'), { recursive: true });
for (const [from, to] of [['icon-maskable-512', 'drawable-nodpi/ic_foreground'], ['badge-72', 'drawable-nodpi/ic_badge'], ['icon-192', 'mipmap-xxxhdpi/ic_launcher']]) {
  fs.mkdirSync(path.dirname(at('res', to)), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'web', 'icons', `${from}.png`), at('res', `${to}.png`));
}
const manifest = fs.readFileSync(path.join(APP, 'AndroidManifest.xml'), 'utf8');
fs.writeFileSync(at('AndroidManifest.xml'), TEST ? manifest.replace('usesCleartextTraffic="false"', 'usesCleartextTraffic="true"') : manifest);
const aapt = path.join(tools, `aapt2${EXE}`);
run(aapt, ['compile', '--dir', at('res'), '-o', at('res.zip')]);
run(aapt, [
  'link', '-I', androidJar, '--manifest', at('AndroidManifest.xml'), '--java', at('gen'), '-o', at('app.apk'), '--min-sdk-version', MIN_SDK, '--target-sdk-version', TARGET_SDK,
  '--version-code', String(major * 1_000_000 + minor * 1000 + patch), '--version-name', version, ...(TEST ? ['--debug-mode'] : []), at('res.zip'),
]);

step('code');
const files = (dir: string, end: string) => (fs.readdirSync(dir, { recursive: true }) as string[]).filter((f) => f.endsWith(end)).map((f) => path.join(dir, f));
run(tool('javac'), ['-encoding', 'UTF-8', '--release', '17', '-Xlint:all,-options,-this-escape', '-classpath', androidJar, '-d', at('classes'), ...files(path.join(APP, 'src'), '.java'), ...files(at('gen'), '.java')]);
run(tool('java'), ['-cp', path.join(tools, 'lib', 'd8.jar'), 'com.android.tools.r8.D8', TEST ? '--debug' : '--release', '--min-api', MIN_SDK, '--lib', androidJar, '--output', at('dex'), ...files(at('classes'), '.class')]);
run(tool('jar'), ['--update', '--no-manifest', '--file', at('app.apk'), '-C', at('dex'), 'classes.dex']);

step('signing');
run(path.join(tools, `zipalign${EXE}`), ['-p', '-f', '4', at('app.apk'), at('aligned.apk')]);
let keystore = path.join(KEYS, 'android.p12');
let password = 'throwaway';
if (TEST) makeKeystore((keystore = at('test.p12')), password);
else password = (await DPAPI.unprotect(fs.readFileSync(path.join(KEYS, 'android.dpapi')))).toString();
const out = TEST ? at('agent-monitor-test.apk') : path.join(ROOT, 'web', 'agent-monitor.apk');
const signer = path.join(tools, 'lib', 'apksigner.jar');
run(tool('java'), ['-jar', signer, 'sign', '--ks', keystore, '--ks-pass', 'env:AM_KEY', '--ks-key-alias', 'app', '--v4-signing-enabled', 'false', '--out', out, at('aligned.apk')], { AM_KEY: password });
run(tool('java'), ['-jar', signer, 'verify', '--print-certs', out]);
console.log(`\nBuilt ${path.relative(ROOT, out)} (${(fs.statSync(out).size / 1024).toFixed(0)} KB, ${version}).`);
