import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { Actions, type Launcher } from '../src/actions.ts';
import type { Agents } from '../src/agents/registry.ts';
import { loadConfig } from '../src/config.ts';
import type { Monitor } from '../src/monitor.ts';
import { Store } from '../src/store.ts';
import type { AgentId, AgentStatus, FolderOption, ResumeSpec } from '../src/types.ts';
import { memoryLog, tempDir } from './helpers.ts';

// Starting sessions and the agent-level actions, with a fake registry and a launcher that records instead of
// opening Windows Terminal.

function status(id: AgentId, over: Partial<AgentStatus> = {}): AgentStatus {
  return {
    id,
    name: { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity', opencode: 'opencode' }[id],
    vendor: 'x',
    installed: true,
    remote: { kind: 'daemon', state: 'off' },
    quota: [],
    models: [],
    launchModels: id !== 'opencode',
    actions: ['refresh'],
    checkedAt: Date.now(),
    installUrl: '',
    ...over,
  };
}

function setup(t: Parameters<typeof tempDir>[0], opts: { dryRun?: boolean; statuses?: AgentStatus[]; installed?: AgentId[] } = {}) {
  const dir = tempDir(t);
  const cfg = loadConfig(path.join(dir, 'no-config.json'));
  cfg.dryRun = !!opts.dryRun;
  const known = path.join(dir, 'known');
  const other = path.join(dir, 'other');
  for (const d of [known, other]) fs.mkdirSync(d);
  const folders: FolderOption[] = [{ path: known, name: 'known', trustedBy: ['claude'] }];
  const statuses = opts.statuses ?? [
    status('claude', { models: [{ id: 'opus', label: 'Opus' }], remote: { kind: 'session', state: 'on', url: 'https://claude.ai/code', app: 'Claude' } }),
    status('codex', { remote: { kind: 'daemon', state: 'on', url: 'https://chatgpt.com/codex', app: 'ChatGPT' }, actions: ['refresh', 'remote-off'] }),
    status('antigravity', { actions: ['refresh', 'remote-on'] }),
    status('opencode', { remote: { kind: 'phone-link', state: 'on' }, actions: ['refresh', 'remote-off', 'phone-link'] }),
  ];
  const installed = opts.installed ?? ['claude', 'codex', 'antigravity', 'opencode'];
  const calls: string[] = [];
  const remembered: string[] = [];
  const agents = {
    exe: (id: AgentId) => (installed.includes(id) ? `C:\\bin\\${id}.exe` : undefined),
    get: (id: AgentId) => statuses.find((s) => s.id === id),
    folders: () => folders,
    rememberFolder: (p: string) => void remembered.push(p),
    refresh: async () => void calls.push('refresh'),
    setRemote: async (id: AgentId, on: boolean) => {
      calls.push(`setRemote ${id} ${on}`);
      if (id === 'antigravity' && on && calls.includes('fail')) throw new Error('agy said no');
      return 'ok';
    },
    phoneLink: async (id: AgentId) => {
      calls.push(`phoneLink ${id}`);
      return 'https://pc.ts.net:8443/auth/connect/X';
    },
  } as unknown as Agents;
  const opened: ResumeSpec[] = [];
  const launcher: Launcher = { inTerminal: async (spec) => void opened.push(spec), packagedApp: async () => {} };
  const monitor = { refreshSoon() {}, sessions: [] } as unknown as Monitor;
  const actions = new Actions(cfg, monitor, new Store(path.join(dir, 's.json'), cfg.defaults), memoryLog(), launcher, agents);
  return { actions, opened, calls, remembered, known, other };
}

test('start: opens the agent in the chosen folder with remote control, and remembers the folder', async (t) => {
  const { actions, opened, remembered, known } = setup(t);
  const r = await actions.start({ agent: 'claude', cwd: known, model: 'opus', remote: true }, { by: 'iPhone' });
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(opened, [{ cwd: known, title: 'Claude Code · known', command: ['C:\\bin\\claude.exe', '--model', 'opus', '--remote-control'] }]);
  assert.deepEqual(r.link, { url: 'https://claude.ai/code', label: 'Open Claude' });
  assert.deepEqual(remembered, [known]);
  assert.equal(actions.history[0].by, 'iPhone');
});

test('start: what the phone is told depends on the agent’s remote control', async (t) => {
  const { actions, opened, known } = setup(t);
  const codex = await actions.start({ agent: 'codex', cwd: known, remote: true }, { by: 'iPhone' });
  assert.match(codex.message, /ChatGPT app/);
  assert.equal(codex.link?.label, 'Open ChatGPT');
  assert.deepEqual(opened[0].command, ['C:\\bin\\codex.exe'], 'joins the running daemon');
  const local = await actions.start({ agent: 'codex', cwd: known, remote: false }, { by: 'iPhone' });
  assert.equal(local.link, undefined);
  assert.deepEqual(opened[1].command, ['C:\\bin\\codex.exe', '--no-daemon']);
  const agy = await actions.start({ agent: 'antigravity', cwd: known, remote: false }, { by: 'iPhone' });
  assert.equal(agy.link, undefined, 'no remote control asked: no link');
  const oc = await actions.start({ agent: 'opencode', cwd: known, remote: true }, { by: 'iPhone' });
  assert.match(oc.message, /Agents tab/);
});

test('start: Codex with its remote control off says so, and runs without the daemon', async (t) => {
  const { actions, opened, known } = setup(t, { statuses: [status('codex')] });
  const r = await actions.start({ agent: 'codex', cwd: known, remote: true }, { by: 'PC', admin: true });
  assert.equal(r.ok, true);
  assert.match(r.message, /runs on the PC only/);
  assert.equal(r.link, undefined);
  assert.deepEqual(opened[0].command, ['C:\\bin\\codex.exe', '--no-daemon'], 'no daemon to join: Codex must not try to start one');
});

test('start: a phone can only use listed folders; the PC can use any existing folder', async (t) => {
  const { actions, opened, other } = setup(t);
  const phone = await actions.start({ agent: 'claude', cwd: other, remote: true }, { by: 'iPhone' });
  assert.equal(phone.ok, false);
  assert.match(phone.message, /listed folders/);
  assert.equal(opened.length, 0);
  const pc = await actions.start({ agent: 'claude', cwd: other, remote: true }, { by: 'PC', admin: true });
  assert.equal(pc.ok, true, pc.message);
  assert.equal(opened[0].cwd, other);
});

test('start: refused for unknown or missing agents, missing folders and odd model names', async (t) => {
  const { actions, opened, known, other } = setup(t, { installed: ['claude', 'codex', 'opencode'] });
  const cases: [Parameters<Actions['start']>[0], RegExp][] = [
    [{ agent: 'nope' as AgentId, cwd: known, remote: true }, /Unknown agent/],
    [{ agent: 'antigravity', cwd: known, remote: true }, /not installed/],
    [{ agent: 'claude', cwd: '', remote: true }, /Choose a folder/],
    [{ agent: 'claude', cwd: 'relative\\dir', remote: true }, /Choose a folder/],
    [{ agent: 'claude', cwd: path.join(other, 'missing'), remote: true }, /does not exist/],
    [{ agent: 'claude', cwd: known, model: 'opus; calc', remote: true }, /not valid/],
    [{ agent: 'claude', cwd: known, model: '--dangerously-skip-permissions x', remote: true }, /not valid/],
    [{ agent: 'claude', cwd: known, model: '--dangerously-skip-permissions', remote: true }, /not valid/],
    [{ agent: 'opencode', cwd: known, model: 'x', remote: true }, /not valid/],
  ];
  for (const [input, re] of cases) {
    const r = await actions.start(input, { by: 'PC', admin: true });
    assert.equal(r.ok, false, JSON.stringify(input));
    assert.match(r.message, re);
  }
  const notListed = await actions.start({ agent: 'claude', cwd: known, model: 'sonnet-custom', remote: true }, { by: 'iPhone' });
  assert.match(notListed.message, /Pick a model/);
  assert.equal(opened.length, 0);
});

test('start: dry run plans the command and opens nothing', async (t) => {
  const { actions, opened, remembered, known } = setup(t, { dryRun: true });
  const r = await actions.start({ agent: 'antigravity', cwd: known, model: 'gemini-4', remote: true }, { by: 'PC', admin: true });
  assert.equal(r.ok, true);
  assert.match(r.message, /^Dry run/);
  assert.match(r.plan![0], /antigravity\.exe --model gemini-4 --remote-control/);
  assert.deepEqual(opened, []);
  assert.deepEqual(remembered, []);
});

test('agent actions: remote control on, off (with a confirmation), phone link, check again', async (t) => {
  const { actions, calls } = setup(t);
  const on = await actions.agent('antigravity', 'remote-on', { by: 'iPhone' });
  assert.equal(on.ok, true, on.message);
  assert.deepEqual(calls, ['setRemote antigravity true']);

  const ask = await actions.agent('codex', 'remote-off', { by: 'iPhone' });
  assert.equal(ask.needsConfirm, true);
  assert.equal(calls.length, 1, 'nothing ran before the confirmation');
  const off = await actions.agent('codex', 'remote-off', { by: 'iPhone', force: true });
  assert.equal(off.ok, true);
  assert.equal(calls.at(-1), 'setRemote codex false');

  const link = await actions.agent('opencode', 'phone-link', { by: 'iPhone' });
  assert.deepEqual(link.link, { url: 'https://pc.ts.net:8443/auth/connect/X', label: 'Open opencode' });

  const again = await actions.agent('claude', 'refresh', { by: 'PC' });
  assert.equal(again.ok, true);
  assert.equal(calls.at(-1), 'refresh');
});

test('agent actions: only the ones the agent offers right now; failures are reported', async (t) => {
  const { actions, calls } = setup(t);
  const r = await actions.agent('claude', 'remote-on', { by: 'iPhone' });
  assert.equal(r.ok, false);
  assert.match(r.message, /not available/);
  assert.equal((await actions.agent('nope' as AgentId, 'refresh', { by: 'x' })).message, 'Unknown agent.');
  calls.push('fail');
  const failed = await actions.agent('antigravity', 'remote-on', { by: 'iPhone' });
  assert.equal(failed.ok, false);
  assert.equal(failed.message, 'agy said no');
  assert.equal(actions.history[0].ok, false);
});
