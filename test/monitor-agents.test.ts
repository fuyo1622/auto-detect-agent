import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { Monitor } from '../src/monitor.ts';
import { buildSnapshot, type Snapshot } from '../src/proc/helper.ts';
import { Store } from '../src/store.ts';
import { memoryLog, tempDir } from './helpers.ts';

// Sessions of Codex, Antigravity and opencode, found from a fake process list: which processes count, how they
// are shown, and what happens when they end.
const root = tempDir(undefined);
after(() => fs.rmSync(root, { recursive: true, force: true }));

const cfg = loadConfig(path.join(root, 'no-config.json'));
cfg.paths.claudeHome = path.join(root, '.claude');
cfg.paths.claudeAppData = path.join(root, 'Claude');
cfg.pollIntervalMs = 3600_000;
fs.mkdirSync(path.join(cfg.paths.claudeHome, 'sessions'), { recursive: true });
const work = path.join(root, 'my-project');
fs.mkdirSync(work);

const ft = (ms: number) => String(BigInt(Math.round(ms) + 11644473600000) * 10000n);
const T = Date.now() - 60_000;
const p = (pid: number, name: string, cmd: string, extra: object = {}) => ({ pid, ppid: 1, name, startFt: ft(T + pid), exe: `C:\\bin\\${name}`, cwd: work, cmd, ...extra });

let procs: any[] = [];
const asked: string[][] = [];
const helper = {
  mode: 'ok',
  snapshot: async (images: string[]): Promise<Snapshot> => {
    asked.push(images);
    return buildSnapshot(Date.now(), procs.filter((x) => images.includes(x.name)));
  },
};
const store = new Store(path.join(root, 'state.json'), cfg.defaults);
const monitor = new Monitor(cfg, store, helper as any, memoryLog());
after(() => monitor.stop());
let codexRemote = false;
monitor.agentRemoteOn = (id) => id === 'codex' && codexRemote;

test('sessions of the other agents are listed as Running, with their agent and folder', async () => {
  procs = [
    p(101, 'codex.exe', 'codex.exe -m gpt-x'),
    p(102, 'codex.exe', 'codex.exe app-server proxy'), // Agent Monitor's own check
    p(103, 'codex.exe', 'codex.exe', { ppid: 101 }), // the launcher's child: same session
    p(104, 'codex.exe', 'codex.exe', { exe: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex\\app\\codex.exe' }),
    p(201, 'agy.exe', 'agy.exe --remote-control --model gemini'),
    p(202, 'agy.exe', 'agy.exe remote-control status'),
    p(301, 'opencode.exe', 'opencode.exe serve --service'),
    p(302, 'opencode.exe', 'opencode.exe'),
  ];
  await monitor.refresh();
  assert.deepEqual(asked.at(-1), ['claude.exe', 'codex.exe', 'agy.exe', 'opencode.exe']);
  // Newest first, like Claude's sessions.
  const rows = monitor.sessions.map((s) => [s.agent, s.pid, s.health, s.title, s.rc.expected, s.rc.app]);
  assert.deepEqual(rows, [
    ['opencode', 302, 'running', 'my-project', false, undefined],
    ['antigravity', 201, 'running', 'my-project', true, 'Antigravity'],
    ['codex', 101, 'running', 'my-project', false, 'ChatGPT'],
  ]);
  const agy = monitor.sessions.find((s) => s.agent === 'antigravity')!;
  assert.equal(agy.rc.url, 'https://antigravity.google.com');
  assert.equal(agy.notify, false);
  assert.deepEqual(agy.actions, []);
});

test('the ChatGPT app is seen by its own Codex server', async () => {
  const exe = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1.2.0_x64__x\\app\\resources\\codex.exe';
  const before = procs;
  await monitor.refresh();
  assert.equal(monitor.codexApp, false, 'the CLI’s own server is not the app');
  procs = [...before, p(110, 'codex.exe', `"${exe}" -c features.x=true app-server --analytics-default-enabled`, { exe })];
  await monitor.refresh();
  assert.equal(monitor.codexApp, true);
  procs = [...before, p(110, 'codex.exe', `"${exe}" -c features.x=true app-server`, { exe: undefined })];
  await monitor.refresh();
  assert.equal(monitor.codexApp, true, 'Windows may keep the path of a Store app to itself');
  procs = before;
});

test('a Codex session is reachable while Codex remote control is on (unless started with --no-daemon)', async () => {
  codexRemote = true;
  procs = [p(101, 'codex.exe', 'codex.exe -m gpt-x'), p(105, 'codex.exe', 'codex.exe --no-daemon')];
  await monitor.refresh();
  const byPid = Object.fromEntries(monitor.sessions.filter((s) => s.alive).map((s) => [s.pid, s]));
  assert.equal(byPid[101].rc.expected, true);
  assert.equal(byPid[101].rc.url, 'https://chatgpt.com/codex');
  assert.equal(byPid[105].rc.expected, false);
  codexRemote = false;
});

test('a session whose process ended is shown as Closed and can be dismissed, never as a crash', async () => {
  procs = [];
  await monitor.refresh();
  const codex = monitor.sessions.find((s) => s.pid === 101)!;
  assert.equal(codex.alive, false);
  assert.equal(codex.health, 'ended');
  assert.equal(codex.notify, false);
  assert.deepEqual(codex.actions, ['dismiss']);
});

test('an agent turned off in the config is not looked for', async () => {
  const cfg2 = { ...cfg, agents: { codex: { enabled: false } } };
  const m2 = new Monitor(cfg2 as any, store, helper as any, memoryLog());
  procs = [p(101, 'codex.exe', 'codex.exe')];
  await m2.refresh();
  m2.stop();
  assert.deepEqual(asked.at(-1), ['claude.exe', 'agy.exe', 'opencode.exe']);
  assert.equal(m2.sessions.length, 0);
});
