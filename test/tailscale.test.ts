import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { Tailscale } from '../src/tailscale.ts';
import { compileFake, memoryLog, tempDir } from './helpers.ts';

const dir = tempDir(undefined);
const programs = path.join(dir, 'Tailscale');
const state = path.join(programs, 'state');
const saved = { pf: process.env.ProgramFiles, pf86: process.env['ProgramFiles(x86)'] };
const PORT = 7420;

before(() => {
  const fake = fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'FakeTailscale.cs'), 'utf8');
  compileFake(programs, 'tailscale.exe', fake);
  compileFake(programs, 'tailscale-ipn.exe', fake, 'winexe');
  fs.mkdirSync(state);
  process.env.ProgramFiles = dir; // the agent looks in %ProgramFiles%\Tailscale first
  process.env['ProgramFiles(x86)'] = dir;
});
after(() => {
  process.env.ProgramFiles = saved.pf;
  process.env['ProgramFiles(x86)'] = saved.pf86;
  fs.rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  for (const f of fs.readdirSync(state)) fs.rmSync(path.join(state, f));
});
const flag = (name: string, text = '1') => fs.writeFileSync(path.join(state, name), text);
const calls = () => fs.readFileSync(path.join(state, 'calls.txt'), 'utf8').trim().split('\n');

test('signed in, not serving yet: no phone address', async () => {
  const s = await new Tailscale(PORT, memoryLog()).refresh(true);
  assert.equal(s.installed, true);
  assert.equal(s.running, true);
  assert.equal(s.dnsName, 'my-pc.tail1234.ts.net');
  assert.equal(s.serving, false);
  assert.equal(s.url, undefined);
});

test('"Turn on phone address" runs tailscale serve and then reports the https address', async () => {
  const ts = new Tailscale(PORT, memoryLog());
  const r = await ts.enableServe();
  assert.deepEqual(r, { ok: true, message: 'Phone address: https://my-pc.tail1234.ts.net' });
  assert.ok(calls().includes(`serve --bg --https=443 http://127.0.0.1:${PORT}`), calls().join(' | '));
  assert.equal(ts.status.url, 'https://my-pc.tail1234.ts.net');
});

test('serving a different port does not count', async () => {
  flag('serving', `http://127.0.0.1:${PORT}`);
  const s = await new Tailscale(PORT + 1, memoryLog()).refresh(true);
  assert.equal(s.serving, false);
});

test('HTTPS certificates off in the tailnet: the message with the link is passed on', async () => {
  flag('https-off');
  const r = await new Tailscale(PORT, memoryLog()).enableServe();
  assert.equal(r.ok, false);
  assert.match(r.message, /login\.tailscale\.com\/f\/serve/);
});

test('logged out: not running, and serve is not even asked', async () => {
  flag('logged-out');
  const s = await new Tailscale(PORT, memoryLog()).refresh(true);
  assert.equal(s.running, false);
  assert.equal(s.state, 'NeedsLogin');
  assert.equal(s.needs, 'login');
  assert.equal(calls().some((c) => c.startsWith('serve')), false);
});

test('Tailscale service not running: the reason is shown, not a stack of command output', async () => {
  flag('daemon-down');
  const s = await new Tailscale(PORT, memoryLog()).refresh(true);
  assert.equal(s.running, false);
  assert.equal(s.state, "failed to connect to local tailscaled; it doesn't appear to be running");
  assert.equal(s.needs, 'start');
});

test('results are cached for a minute unless forced', async () => {
  const ts = new Tailscale(PORT, memoryLog());
  await ts.refresh(true);
  const n = calls().length;
  await ts.refresh();
  assert.equal(calls().length, n);
  await ts.refresh(true);
  assert.ok(calls().length > n);
});

// ---------------------------------------------------------------- starting it

const opened = () => (fs.existsSync(path.join(state, 'opened.txt')) ? fs.readFileSync(path.join(state, 'opened.txt'), 'utf8').trim().split('\n').length : 0);
// Explorer opens a program a moment later, which could reach into the next test: only the first test goes through it.
const times = { pollMs: 50, settleMs: 300, timeoutMs: 15000 };
const quick = { ...times, open: async (file: string) => void execFileSync(file) };

test('Start: its app is opened like by a double click, and the phone address is back', async () => {
  flag('daemon-down');
  flag('slow');
  flag('serving', `http://127.0.0.1:${PORT}`);
  const ts = new Tailscale(PORT, memoryLog(), times);
  const [a, b] = [ts.start(), ts.start()]; // two clicks
  assert.equal(ts.starting, true);
  assert.deepEqual(await a, { ok: true, message: 'Tailscale is connected. Phone address: https://my-pc.tail1234.ts.net' });
  assert.equal(await b, await a);
  assert.equal(ts.starting, false);
  assert.equal(opened(), 1, 'opened once');
  assert.equal(ts.status.running, true);
  assert.equal(ts.status.needs, undefined);
  assert.equal(calls().includes('up'), false, 'it connected by itself');
});

test('Start when it is connected already: nothing is opened', async () => {
  const r = await new Tailscale(PORT, memoryLog(), quick).start();
  assert.deepEqual(r, { ok: true, message: 'Tailscale is connected.' });
  assert.equal(opened(), 0);
});

test('Start after "Disconnect" in Tailscale: `up` without flags, once', async () => {
  flag('stopped');
  const r = await new Tailscale(PORT, memoryLog(), quick).start();
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(calls().filter((c) => c.startsWith('up')), ['up']);
});

test('an automatic start opens it, but leaves a "Disconnect" as it is; a click meanwhile connects', async () => {
  flag('daemon-down');
  assert.equal((await new Tailscale(PORT, memoryLog(), quick).start(true)).ok, true);
  flag('daemon-down');
  flag('stopped');
  const ts = new Tailscale(PORT, memoryLog(), quick);
  const r = await ts.start(true);
  assert.deepEqual(r, { ok: false, message: 'Tailscale is open, but it was disconnected there.' });
  assert.equal(calls().includes('up'), false);
  const auto = ts.start(true);
  assert.equal((await ts.start()).ok, true, 'the click');
  assert.equal((await auto).ok, true);
  assert.equal(calls().filter((c) => c === 'up').length, 1);
});

test('Start while signed out or not approved: says so, and does not sign in by itself', async () => {
  flag('daemon-down');
  flag('logged-out');
  const ts = new Tailscale(PORT, memoryLog(), quick);
  const r = await ts.start();
  assert.equal(r.ok, false);
  assert.match(r.message, /sign in/);
  assert.equal(ts.status.needs, 'login');
  fs.rmSync(path.join(state, 'logged-out'));
  flag('approval');
  const r2 = await ts.start();
  assert.match(r2.message, /approved/);
  assert.equal(calls().some((c) => /^(up|login)/.test(c)), false);
});

test('Start that never gets there ends with a hint, and can be tried again', async () => {
  flag('daemon-down');
  const files: string[] = [];
  const ts = new Tailscale(PORT, memoryLog(), { ...quick, timeoutMs: 600, open: async (f) => void files.push(f) });
  const r = await ts.start();
  assert.equal(r.ok, false);
  assert.match(r.message, /not connected yet/);
  await ts.start();
  assert.deepEqual(files, [path.join(programs, 'tailscale-ipn.exe'), path.join(programs, 'tailscale-ipn.exe')]);
});

test('another folder of programs can be set; without the app next to it nothing is started', async () => {
  const lone = path.join(dir, 'lone');
  fs.mkdirSync(path.join(lone, 'state'), { recursive: true });
  fs.copyFileSync(path.join(programs, 'tailscale.exe'), path.join(lone, 'tailscale.exe'));
  fs.writeFileSync(path.join(lone, 'state', 'daemon-down'), '1');
  const r = await new Tailscale(PORT, memoryLog(), { ...quick, dir: lone }).start();
  assert.equal(r.ok, false);
  assert.match(r.message, /app was not found/);
});

test('a forced check does not settle for one that began before it', async () => {
  const ts = new Tailscale(PORT, memoryLog());
  const early = ts.refresh(true);
  const forced = ts.refresh(true);
  await early;
  await forced;
  assert.equal(calls().filter((c) => c === 'status --json').length, 2);
});
