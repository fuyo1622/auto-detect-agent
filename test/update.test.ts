import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { installUpdate } from '../src/install.ts';
import { readNote, SelfUpdater, type UpdaterDeps } from '../src/update.ts';
import { VERSION } from '../src/version.ts';
import { makeKey } from '../scripts/release.ts';
import { memoryLog, tempDir } from './helpers.ts';

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const KEY = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const EXE = Buffer.alloc(300_000, 'new version ');
const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');

function note(over: Record<string, unknown> = {}, key = privateKey): string {
  const signed = JSON.stringify({ app: 'agent-monitor', version: '1.2.10', url: 'AgentMonitor.exe', size: EXE.length, sha256: sha(EXE), page: 'https://example.com/v1.2.10', ...over });
  return JSON.stringify({ signed, signature: crypto.sign(null, Buffer.from(signed), key).toString('base64') });
}

test('a note counts only with a signature of a known key over exactly its text', () => {
  assert.equal(readNote(note(), [KEY]).version, '1.2.10');
  const other = crypto.generateKeyPairSync('ed25519');
  const otherKey = other.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  assert.equal(readNote(note({}, other.privateKey), [KEY, otherKey]).version, '1.2.10', 'while moving to a new key');
  const changed = JSON.parse(note());
  changed.signed = changed.signed.replace('1.2.10', '9.9.99');
  const unsigned = /isn’t signed by the publisher/;
  assert.throws(() => readNote(JSON.stringify(changed), [KEY]), unsigned);
  assert.throws(() => readNote(note({}, other.privateKey), [KEY]), unsigned);
  assert.throws(() => readNote(note(), []), unsigned);
  for (const bad of ['', 'null', '<html>', '{}', '{"signed":{},"signature":"x"}']) assert.throws(() => readNote(bad, [KEY]), unsigned);
  for (const over of [{ app: 'other' }, { version: '1.2' }, { version: '1.2.3-beta' }, { sha256: 'x' }, { size: 0 }, { size: 1e12 }, { url: 5 }]) assert.throws(() => readNote(note(over), [KEY]), /incomplete/);
  assert.equal(readNote(note({ page: 'javascript:alert(1)' }), [KEY]).page, undefined);
});

/** A place that publishes: `files` by path; a string is a redirect. */
async function feed(t: TestContext, files: Record<string, Buffer | string>) {
  const server = http.createServer((req, res) => {
    const f = files[req.url!];
    if (typeof f === 'string') res.writeHead(302, { Location: f }).end();
    else if (f) res.end(f);
    else res.writeHead(404).end('nothing');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

function updater(t: TestContext, url: string, over: Partial<UpdaterDeps> = {}) {
  const dir = tempDir(t);
  const cfg = { ...loadConfig(path.join(dir, 'none.json')), selfUpdate: { feed: url, keys: [KEY] } };
  const child = new EventEmitter();
  const launched: string[] = [];
  const u = new SelfUpdater({ cfg, log: memoryLog(), version: '1.2.9', installed: true, dir, launch: (exe) => (launched.push(exe), child as never), ...over });
  return { u, dir, launched, child };
}

test('finds a newer version, downloads and checks it, and hands over to its installer', async (t) => {
  const files: Record<string, Buffer | string> = { '/latest': '/v/update.json', '/v/update.json': Buffer.from(note({ url: 'AgentMonitor.exe' })), '/AgentMonitor.exe': '/cdn/x', '/cdn/x': EXE };
  const base = await feed(t, files);
  const { u, dir, launched, child } = updater(t, `${base}/latest`);
  assert.deepEqual(await u.check().then(({ state, latest, page, size }) => ({ state, latest, page, size })), { state: 'idle', latest: '1.2.10', page: 'https://example.com/v1.2.10', size: EXE.length });
  fs.writeFileSync(path.join(dir, 'AgentMonitor-1.2.8.exe'), 'old');
  fs.writeFileSync(path.join(dir, 'keep.txt'), 'not ours');
  assert.equal((await u.install()).state, 'installing');
  assert.deepEqual(launched, [path.join(dir, 'AgentMonitor-1.2.10.exe')]);
  assert.ok(fs.readFileSync(launched[0]).equals(EXE));
  assert.deepEqual(fs.readdirSync(dir).sort(), ['AgentMonitor-1.2.10.exe', 'keep.txt']);
  await u.install();
  assert.equal(launched.length, 1, 'not twice');
  child.emit('exit', 1);
  assert.equal(u.get().state, 'idle');
  assert.match(u.get().error!, /This version keeps running/);
});

test('nothing is installed that is older, unsigned, or not the published file', async (t) => {
  const files: Record<string, Buffer | string> = {};
  const base = await feed(t, files);
  const { u, dir, launched } = updater(t, `${base}/update.json`);
  assert.equal((await u.check()).latest, undefined, 'nothing published yet');
  for (const version of ['1.2.9', '1.2.8', '0.99.0']) {
    files['/update.json'] = Buffer.from(note({ version }));
    assert.equal((await u.check()).latest, undefined, version);
  }
  await assert.rejects(u.install(), /no newer version/);
  files['/update.json'] = Buffer.from(note().replace('1.2.10', '1.2.11'));
  await assert.rejects(u.check(), /isn’t signed/);
  files['/update.json'] = Buffer.alloc(70_000, ' ');
  await assert.rejects(u.check(), /too long/);
  files['/update.json'] = Buffer.from(note({ url: 'http://example.com/AgentMonitor.exe' }));
  await assert.rejects(u.check(), /must start with https/);
  assert.equal(u.get().state, 'idle');

  files['/update.json'] = Buffer.from(note());
  await u.check();
  for (const wrong of [EXE.subarray(0, -1), Buffer.concat([EXE, EXE]), Buffer.alloc(EXE.length, 'x')]) {
    files['/AgentMonitor.exe'] = wrong;
    await assert.rejects(u.install(), /isn’t the one that was published/);
    assert.deepEqual(fs.readdirSync(dir), [], 'the wrong file is gone');
  }
  assert.match(u.get().error!, /was deleted/);
  assert.deepEqual(launched, []);
});

test('a copy without a key, or one that isn’t installed, doesn’t look for updates', async (t) => {
  let asked = 0;
  const server = http.createServer((_, res) => (asked++, res.end(note())));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  const source = updater(t, url, { installed: false }).u;
  const cfg = { ...loadConfig(path.join(tempDir(t), 'none.json')), selfUpdate: { feed: url, keys: [] } };
  const keyless = updater(t, url, { cfg }).u;
  for (const u of [source, keyless]) {
    assert.equal(u.get().supported, false);
    assert.equal((await u.check()).latest, undefined);
    await assert.rejects(u.install());
  }
  assert.equal(asked, 0);
});

test('a version that doesn’t run is replaced by the one from before', async (t) => {
  const dir = tempDir(t);
  const target = path.join(dir, 'AgentMonitor.exe');
  const updates = path.join(dir, 'updates');
  const cfg = loadConfig(path.join(dir, 'none.json'));
  const last = () => JSON.parse(fs.readFileSync(path.join(updates, 'last.json'), 'utf8'));
  const did: string[] = [];
  const steps = {
    install: async () => void (did.push('install'), fs.writeFileSync(target, 'new')),
    version: async () => VERSION,
    stop: async () => void did.push('stop'),
    start: async () => void did.push(`start ${fs.readFileSync(target, 'utf8')}`),
    open: () => void did.push('open'),
  };
  fs.writeFileSync(target, 'old');
  assert.equal(await installUpdate(cfg, () => {}, steps, target, updates), true);
  assert.deepEqual([did.splice(0), fs.readFileSync(target, 'utf8'), last().ok], [['install', 'open'], 'new', true]);

  fs.writeFileSync(target, 'old');
  const silent = { ...steps, install: async () => (await steps.install(), Promise.reject(new Error('did not start'))) };
  assert.equal(await installUpdate(cfg, () => {}, silent, target, updates), false);
  assert.deepEqual([did.splice(0), fs.readFileSync(target, 'utf8'), last().ok], [['install', 'stop', 'start old', 'open'], 'old', false]);

  assert.equal(await installUpdate(cfg, () => {}, { ...steps, version: async () => '0.0.1' }, target, updates), false);
  assert.deepEqual(did, ['install', 'stop', 'start old', 'open'], 'another version answers');

  const u = new SelfUpdater({ cfg: { ...cfg, checkUpdates: false, selfUpdate: { feed: 'https://example.com', keys: [KEY] } }, log: memoryLog(), version: '0.0.1', installed: true, dir: updates });
  u.start();
  assert.match(u.get().error!, /was put back/, 'the version from before says what happened');
  u.stop();
});

test('the publisher’s key pair is made once, and its private half is only kept encrypted', async (t) => {
  const dir = path.join(tempDir(t), 'keys');
  const flip = async (b: Buffer) => Buffer.from(b.map((x) => x ^ 0x5a));
  const key = await makeKey(dir, { protect: flip, unprotect: flip });
  const kept = fs.readFileSync(path.join(dir, 'signing-key.dpapi'));
  assert.throws(() => crypto.createPrivateKey({ key: kept, format: 'der', type: 'pkcs8' }));
  const priv = crypto.createPrivateKey({ key: await flip(kept), format: 'der', type: 'pkcs8' });
  assert.equal(readNote(note({}, priv), [key]).version, '1.2.10');
  await assert.rejects(makeKey(dir, { protect: flip, unprotect: flip }), /already/);
});
