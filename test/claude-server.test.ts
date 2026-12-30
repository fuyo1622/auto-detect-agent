import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { ClaudeServer, type ClaudeServerDeps, reason, stopLeftServer } from '../src/agents/claude-server.ts';
import { viaNode } from '../src/agents/registry.ts';
import { loadConfig } from '../src/config.ts';
import { isAlive, killTree } from '../src/launch.ts';
import type { ProcInfo } from '../src/proc/helper.ts';
import { projectSlug } from '../src/sources/claude.ts';
import { Store } from '../src/store.ts';
import type { SessionView } from '../src/types.ts';
import { baseView, memoryLog, sleep, tempDir } from './helpers.ts';

// Claude Code's always-on remote control, with a stand-in for `claude remote-control` that really runs in the background.

const STAND_IN = `
import fs from 'node:fs';
import path from 'node:path';
const plan = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'plan.json'), 'utf8'));
fs.appendFileSync(path.join(import.meta.dirname, 'starts.txt'), JSON.stringify({ pid: process.pid, cwd: process.cwd(), args: process.argv.slice(2), key: process.env.ANTHROPIC_API_KEY ?? null }) + '\\n');
console.log('https://claude.ai/code/session_SECRET');
if (plan.fail) { console.error(plan.fail); process.exit(1); }
if (plan.note) { fs.mkdirSync(path.dirname(plan.note), { recursive: true }); fs.writeFileSync(plan.note, JSON.stringify({ pid: process.pid, environmentId: plan.env ?? 'env_01ABC' })); }
setTimeout(() => {}, 60_000);
`;

function setup(t: { after: (fn: () => unknown) => void }, over: Partial<ClaudeServerDeps> = {}) {
  const dir = tempDir(undefined);
  const cfg = loadConfig(path.join(dir, 'no-config.json'));
  cfg.paths.data = path.join(dir, 'data');
  cfg.paths.claudeHome = path.join(dir, '.claude');
  cfg.paths.claudeJson = path.join(dir, '.claude.json');
  const bin = path.join(dir, 'bin');
  const folder = path.join(dir, 'project');
  const other = path.join(dir, 'other');
  for (const d of [bin, folder, other]) fs.mkdirSync(d);
  const exe = path.join(bin, 'claude.mjs');
  fs.writeFileSync(exe, STAND_IN);
  const note = (f: string) => path.join(cfg.paths.claudeHome, 'projects', projectSlug(f), 'bridge-pointer.json');
  const plan = (p: { fail?: string; note?: string; env?: string }) => fs.writeFileSync(path.join(bin, 'plan.json'), JSON.stringify(p));
  plan({ note: note(folder) });
  const starts = () => (fs.existsSync(path.join(bin, 'starts.txt')) ? fs.readFileSync(path.join(bin, 'starts.txt'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  const store = new Store(path.join(dir, 'state.json'), cfg.defaults);
  const log = memoryLog();
  const clock = { at: Date.now() };
  const scanned: ProcInfo[] = [];
  const sessions: SessionView[] = [];
  const stopped: string[] = [];
  const make = () => new ClaudeServer({ cfg, store, log, exe: () => exe, scan: () => scanned, sessions: () => sessions, markStopped: (k) => void stopped.push(k), via: viaNode, now: () => clock.at, readyMs: 8000, ...over });
  t.after(async () => {
    for (const s of starts()) if (isAlive(s.pid)) await killTree(s.pid);
    store.saveNow();
    // Only now: a program that still runs holds its folder.
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  return { dir, cfg, folder, other, exe, note, plan, starts, store, log, clock, scanned, sessions, stopped, make, server: make() };
}

test('it is turned on in a folder, in the background, and is reached at the address Claude Code notes', async (t) => {
  const { server, folder, starts, store, cfg } = setup(t);
  process.env.ANTHROPIC_API_KEY = 'sk-ant-test';
  t.after(() => delete process.env.ANTHROPIC_API_KEY);
  assert.deepEqual(server.status(), { running: [], wanted: undefined, error: undefined });
  await server.start(folder);
  const [first] = starts();
  assert.deepEqual(first.args, ['remote-control', '--spawn', 'same-dir']);
  assert.equal(fs.realpathSync(first.cwd), fs.realpathSync(folder));
  assert.equal(first.key, null, 'conversations never run on an API key');
  assert.deepEqual(server.status(), { running: [{ pid: first.pid, folder, url: 'https://claude.ai/code?environment=env_01ABC', ready: true }], wanted: folder, error: undefined });
  assert.equal(store.data.claudeRemote?.pid, first.pid);
  assert.equal(fs.readFileSync(path.join(cfg.paths.data, 'claude-remote.txt'), 'utf8'), '', 'what it prints about conversations is not kept');
  await server.start(folder);
  assert.equal(starts().length, 1, 'already on there');
});

test('turned off, its conversations count as closed on purpose, and it stays off', async (t) => {
  const { server, folder, starts, store, sessions, stopped, clock } = setup(t);
  await server.start(folder);
  sessions.push(baseView({ key: 'claude:a', viaServer: true }), baseView({ key: 'claude:b' }), baseView({ key: 'claude:c', viaServer: true, alive: false }));
  await server.stop();
  assert.equal(isAlive(starts()[0].pid), false);
  assert.deepEqual(stopped, ['claude:a'], 'only the open ones that ran through it');
  assert.equal(store.data.claudeRemote, undefined);
  clock.at += 3600_000;
  await server.keep();
  assert.equal(starts().length, 1);
});

test('when it can’t start, Claude’s own words come back, and nothing is kept on', async (t) => {
  const { server, folder, plan, store, starts } = setup(t);
  plan({ fail: '\u001b[31mError: You must be logged in to use Remote Control.\u001b[0m' });
  await assert.rejects(server.start(folder), /^Error: Claude Code said: You must be logged in to use Remote Control\.$/);
  assert.equal(store.data.claudeRemote, undefined);
  await server.keep();
  assert.equal(starts().length, 1, 'not tried again');
  assert.equal(server.status().running.length, 0);
});

test('it comes back when it ended by itself; when that fails, tries get rarer and the user hears about it once', async (t) => {
  const { server, folder, plan, starts, clock, note } = setup(t);
  const lost: string[] = [];
  server.onLost = (r) => void lost.push(r);
  await server.start(folder);
  await server.keep();
  assert.equal(starts().length, 1, 'it runs: nothing to do');

  await killTree(starts()[0].pid);
  await server.keep();
  assert.equal(starts().length, 2, 'started again at once');
  assert.equal(server.status().running[0].pid, starts()[1].pid);

  plan({ fail: 'no network' });
  await killTree(starts()[1].pid);
  await server.keep();
  assert.equal(server.status().error, 'Claude Code said: no network');
  assert.equal(server.status().wanted, folder);
  await server.keep();
  assert.equal(starts().length, 3, 'not again right away');
  clock.at += 61_000;
  await server.keep();
  assert.deepEqual([starts().length, lost.length], [4, 0]);
  clock.at += 61_000;
  await server.keep();
  assert.equal(starts().length, 4, 'the next wait is longer');
  clock.at += 60_000;
  await server.keep();
  assert.deepEqual([starts().length, lost], [5, ['Claude Code said: no network']]);
  server.retryNow(); // the PC woke up
  await server.keep();
  assert.deepEqual([starts().length, lost.length], [6, 1]);

  plan({ note: note(folder) });
  clock.at += 600_001;
  await server.keep();
  assert.equal(server.status().error, undefined);
  assert.equal(server.status().running.length, 1);
});

test('after Agent Monitor restarts, the running one is found and not started twice; after a restart of the PC it is started', async (t) => {
  const { server, folder, starts, scanned, store, make } = setup(t);
  await server.start(folder);
  const { pid } = starts()[0];
  scanned.push({ pid, ppid: 1, name: 'claude.exe', cmd: 'claude remote-control', cwd: folder, startMs: Date.now() } as ProcInfo);
  const again = make();
  await again.keep();
  assert.equal(starts().length, 1);
  assert.equal(again.status().running[0].url, 'https://claude.ai/code?environment=env_01ABC');
  await killTree(pid);
  store.saveNow();
  await make().keep();
  assert.equal(starts().length, 2);
});

test('one that runs in a terminal shows too, and can be turned off here', async (t) => {
  const { server, scanned, other, clock } = setup(t);
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  t.after(() => child.kill());
  scanned.push({ pid: child.pid!, ppid: 1, name: 'claude.exe', cmd: 'claude remote-control', cwd: other, startMs: clock.at } as ProcInfo);
  assert.deepEqual(server.status(), { running: [{ pid: child.pid!, folder: other, url: undefined, ready: false }], wanted: undefined, error: undefined });
  clock.at += 31_000;
  assert.equal(server.status().running[0].ready, true, 'no word from Claude Code about it, and it keeps running');
  await server.stop();
  await sleep(50);
  assert.equal(server.status().running.length, 0);
});

test('a new version of Claude Code: started again once nothing works through the old one', async (t) => {
  const { server, folder, starts, sessions, stopped } = setup(t);
  await server.start(folder);
  sessions.push(baseView({ key: 'claude:a', viaServer: true, busy: true }));
  server.renew();
  await server.keep();
  assert.equal(starts().length, 1, 'a conversation is still working');
  sessions[0].busy = false;
  await server.keep();
  assert.equal(starts().length, 2);
  assert.deepEqual(stopped, ['claude:a']);
  assert.equal(isAlive(starts()[0].pid), false);
  await server.keep();
  assert.equal(starts().length, 2, 'once');
});

test('turned off while it is being started again: it does not stay', async (t) => {
  const { server, folder, starts, plan } = setup(t, { readyMs: 1500 });
  await server.start(folder);
  await killTree(starts()[0].pid);
  plan({}); // takes long to connect
  const trying = server.keep();
  while (starts().length < 2) await sleep(20);
  await server.stop();
  await trying;
  assert.equal(server.status().running.length, 0);
  assert.equal(isAlive(starts()[1].pid), false);
  assert.equal(server.status().wanted, undefined);
});

test('a dry run never starts it again, and an address that looks wrong is not passed on', async (t) => {
  const { server, folder, starts, store, cfg, plan, note } = setup(t, { readyMs: 1200 });
  store.data.claudeRemote = { folder, at: 0 };
  cfg.dryRun = true;
  await server.keep();
  assert.equal(starts().length, 0);
  cfg.dryRun = false;
  plan({ note: note(folder), env: 'env_1"><script>' });
  await server.keep();
  assert.equal(starts().length, 1);
  assert.equal(server.status().running[0].url, undefined);
});

test('what Claude asks first: once at all, and once per folder (a trusted folder covers the ones inside)', (t) => {
  const { server, cfg, folder, other } = setup(t);
  assert.equal(server.asksFirst(folder), 'consent');
  const write = (o: object) => fs.writeFileSync(cfg.paths.claudeJson, JSON.stringify(o));
  write({ projects: { [folder.replace(/\\/g, '/')]: { hasTrustDialogAccepted: true } } });
  assert.equal(server.asksFirst(folder), 'consent');
  write({ remoteDialogSeen: true, projects: { [folder.replace(/\\/g, '/')]: { hasTrustDialogAccepted: true }, [other]: { hasTrustDialogAccepted: false } } });
  assert.equal(server.asksFirst(folder), undefined);
  assert.equal(server.asksFirst(path.join(folder, 'inside')), undefined);
  assert.equal(server.asksFirst(`${folder}-2`), 'trust');
  assert.equal(server.asksFirst(other), 'trust');
});

test('the reason for the phone: the last lines, without colors, short', () => {
  assert.equal(reason(''), 'Claude Code ended right after it started.');
  assert.equal(reason('\n\u001b[1mone\u001b[0m\r\ntwo\nthree\nfour\n'), 'Claude Code said: two three four');
  assert.ok(reason('x'.repeat(5000)).length < 330);
});

test('uninstalling leaves other programs alone, also with the number of the one that ran', async (t) => {
  const { dir } = setup(t);
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  t.after(() => child.kill());
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ claudeRemote: { folder: dir, pid: child.pid, at: 1 } }));
  await stopLeftServer(dir);
  assert.equal(isAlive(child.pid!), true);
  await stopLeftServer(path.join(dir, 'nothing-there'));
});
