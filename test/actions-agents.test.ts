import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { Actions, type Launcher } from '../src/actions.ts';
import type { Agents } from '../src/agents/registry.ts';
import { loadConfig } from '../src/config.ts';
import type { Monitor } from '../src/monitor.ts';
import { Store } from '../src/store.ts';
import type { AgentId, AgentStatus, FolderOption, ResumeSpec, SessionView } from '../src/types.ts';
import { baseView, memoryLog, tempDir } from './helpers.ts';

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

function setup(t: Parameters<typeof tempDir>[0], opts: { sessions?: SessionView[]; first?: 'consent' | 'trust'; dryRun?: boolean; statuses?: AgentStatus[]; installed?: AgentId[] } = {}) {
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
    withSessions: () => statuses,
    asksFirst: () => opts.first,
    folders: () => folders,
    rememberFolder: (p: string) => void remembered.push(p),
    refresh: async () => void calls.push('refresh'),
    setRemote: async (id: AgentId, on: boolean, folder?: string) => {
      calls.push(`setRemote ${id} ${on}${folder ? ` ${path.basename(folder)}` : ''}`);
      if (id === 'claude' && calls.includes('fail')) throw new Error('Claude Code said: You must be logged in.');
      if (id === 'antigravity' && on && calls.includes('fail')) throw new Error('agy said no');
      return 'ok';
    },
    phoneLink: async (id: AgentId) => {
      calls.push(`phoneLink ${id}`);
      return 'https://pc.ts.net:8443/auth/connect/X';
    },
    updateCommand: (id: AgentId) => `${id} update`,
    openSessions: () => 2,
    update: async (id: AgentId) => {
      calls.push(`update ${id}`);
      if (calls.includes('fail')) throw new Error('download failed');
      return 'Codex was updated from 0.1.0 to 0.2.0.';
    },
  } as unknown as Agents;
  const opened: ResumeSpec[] = [];
  const launcher: Launcher = { inTerminal: async (spec) => void opened.push(spec), packagedApp: async () => {} };
  const monitor = { refreshSoon() {}, sessions: opts.sessions ?? [] } as unknown as Monitor;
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

test('Codex on standby: turning it on says who has the connection, and a session here runs on the PC only', async (t) => {
  const remote: AgentStatus['remote'] = { kind: 'daemon', state: 'standby', url: 'https://chatgpt.com/codex', app: 'ChatGPT' };
  const { actions, opened, known } = setup(t, { statuses: [status('codex', { remote, actions: ['refresh', 'remote-on'] })] });
  const on = await actions.agent('codex', 'remote-on', { by: 'iPhone' });
  assert.equal(on.ok, true);
  assert.equal(on.message, 'ok', 'what the agent’s switch said, not "is on"');
  assert.equal(on.link?.url, 'https://chatgpt.com/codex');
  const r = await actions.start({ agent: 'codex', cwd: known, remote: true }, { by: 'iPhone' });
  assert.match(r.message, /PC only: the ChatGPT app has/);
  assert.ok(opened[0].command.includes('--no-daemon'));
});

const claudeCard = (over: Partial<AgentStatus> = {}) => status('claude', { remote: { kind: 'session', state: 'off', url: 'https://claude.ai/code?environment=env_1', app: 'Claude' }, actions: ['refresh', 'remote-on'], ...over });

test('Claude Code’s always-on remote control: turned on from the phone for a listed folder', async (t) => {
  const { actions, calls, opened, known, other } = setup(t, { statuses: [claudeCard()] });
  const phone = { by: 'iPhone' };
  assert.match((await actions.agent('claude', 'remote-on', phone)).message, /Choose a folder/);
  assert.match((await actions.agent('claude', 'remote-on', { ...phone, folder: 'known' })).message, /Choose a folder/);
  assert.match((await actions.agent('claude', 'remote-on', { ...phone, folder: other })).message, /listed folders/);
  assert.match((await actions.agent('claude', 'remote-on', { ...phone, admin: true, folder: path.join(other, 'nope') })).message, /does not exist/);
  const dry = await actions.agent('claude', 'remote-on', { ...phone, folder: known, dryRun: true });
  assert.match(dry.plan![0], /claude remote-control --spawn same-dir in .*known$/);
  assert.deepEqual([calls, opened], [[], []], 'nothing was done so far');
  const r = await actions.agent('claude', 'remote-on', { ...phone, folder: known.toUpperCase() });
  assert.equal(r.message, 'Claude Code remote control is on in known. Start new conversations there in the Claude app.');
  assert.deepEqual(r.link, { url: 'https://claude.ai/code?environment=env_1', label: 'Open Claude' });
  assert.deepEqual(calls, ['setRemote claude true known']);
  calls.push('fail');
  const failed = await actions.agent('claude', 'remote-on', { ...phone, folder: known });
  assert.deepEqual([failed.ok, failed.message, failed.link], [false, 'Claude Code said: You must be logged in.', undefined]);
});

test('what Claude Code asks first is answered on the PC, in a terminal', async (t) => {
  const { actions, calls, opened, known } = setup(t, { statuses: [claudeCard()], first: 'consent' });
  const phone = await actions.agent('claude', 'remote-on', { by: 'iPhone', folder: known });
  assert.equal(phone.ok, false);
  assert.match(phone.message, /asks on the PC/);
  assert.deepEqual(opened, []);
  const pc = await actions.agent('claude', 'remote-on', { by: 'PC', admin: true, folder: known });
  assert.match(pc.message, /answer y in the terminal/);
  assert.deepEqual(opened, [{ cwd: known, title: 'Claude Code · Remote Control', command: ['C:\\bin\\claude.exe', 'remote-control', '--spawn', 'same-dir'] }]);
  assert.deepEqual(calls, [], 'it runs in that terminal');
  const trust = setup(t, { statuses: [claudeCard()], first: 'trust' });
  assert.match((await trust.actions.agent('claude', 'remote-on', { by: 'iPhone', folder: trust.known })).message, /doesn’t trust this folder/);
});

test('turning Claude Code’s always-on remote control off asks first, and says what still works through it', async (t) => {
  const sessions = [baseView({ viaServer: true, busy: true }), baseView({ key: 'b', busy: true }), baseView({ key: 'c', viaServer: true })];
  const { actions, calls } = setup(t, { statuses: [claudeCard({ actions: ['refresh', 'remote-off'] })], sessions });
  const ask = await actions.agent('claude', 'remote-off', { by: 'iPhone' });
  assert.deepEqual([ask.needsConfirm, ask.message], [true, 'Turn off Claude Code remote control? Still working: 1.']);
  assert.deepEqual(calls, []);
  const off = await actions.agent('claude', 'remote-off', { by: 'iPhone', force: true });
  assert.deepEqual([off.ok, off.message, off.link], [true, 'Claude Code remote control is off.', undefined]);
  assert.deepEqual(calls, ['setRemote claude false']);
  assert.match((await actions.agent('claude', 'remote-on', { by: 'iPhone' })).message, /not available/);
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

test('start: the thinking level goes along in each agent’s own way, and only one the model has', async (t) => {
  const { actions, opened, known } = setup(t, {
    statuses: [
      status('claude', { models: [{ id: 'opus', label: 'Opus', efforts: ['low', 'high', 'max'] }, { id: 'haiku', label: 'Haiku', efforts: ['low', 'high'] }] }),
      status('codex', { models: [{ id: 'gpt-a', label: 'A', efforts: ['low', 'high', 'ultra'] }] }),
      status('antigravity', { models: [{ id: 'neon', label: 'Neon', efforts: ['low', 'medium'], defaultEffort: 'medium' }, { id: 'orchestrator', label: 'Orchestrator' }] }),
      status('opencode'),
    ],
  });
  const command = async (agent: AgentId, model?: string, effort?: string) => {
    const r = await actions.start({ agent, cwd: known, model, effort, remote: false }, { by: 'iPhone' });
    return r.ok ? opened.pop()!.command.slice(1).join(' ') : r.message;
  };
  assert.equal(await command('claude', 'opus', 'max'), '--model opus --effort max');
  assert.equal(await command('claude', undefined, 'high'), '--effort high');
  assert.equal(await command('codex', 'gpt-a', 'ultra'), '-m gpt-a -c model_reasoning_effort=ultra --no-daemon');
  assert.equal(await command('antigravity', 'neon', 'low'), '--model neon-low');
  assert.equal(await command('antigravity', 'neon'), '--model neon-medium');
  assert.equal(await command('antigravity', 'orchestrator'), '--model orchestrator');
  assert.equal(await command('antigravity', undefined, 'low'), '--effort low', 'the level alone, for the default model');
  const refused = /Pick a thinking level/;
  assert.match(await command('claude', 'haiku', 'max'), refused, 'not a level of this model');
  assert.match(await command('claude', undefined, 'max'), refused, 'not a level of every model');
  assert.match(await command('claude', 'opus', 'high --dangerously-skip-permissions'), refused);
  assert.match(await command('antigravity', undefined, 'high'), refused);
  assert.match(await command('antigravity', 'orchestrator', 'low'), refused);
  assert.match(await command('opencode', undefined, 'low'), refused);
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

test('update: only from the PC, only after a yes, then in the background with its result in the activity list', async (t) => {
  const codex = status('codex', { vendor: 'OpenAI', version: '0.1.0', update: { latest: '0.2.0', available: true, state: 'idle' }, actions: ['refresh', 'update'] });
  const { actions, calls } = setup(t, { statuses: [codex, status('claude')] });
  const phone = await actions.agent('codex', 'update', { by: 'iPhone', admin: false, force: true });
  assert.deepEqual([phone.ok, phone.needsConfirm], [false, undefined]);
  assert.match(phone.message, /only be updated on the PC/);

  const ask = await actions.agent('codex', 'update', { by: 'PC', admin: true });
  assert.equal(ask.needsConfirm, true);
  assert.match(ask.message, /Update Codex from 0\.1\.0 to 0\.2\.0\? This runs OpenAI’s own updater \(codex update\).*2 open sessions keep the old version/);
  assert.deepEqual(calls, [], 'nothing ran yet');

  assert.match((await actions.agent('codex', 'update', { by: 'PC', admin: true, dryRun: true })).plan![0], /Run codex update/);
  assert.deepEqual(calls, []);

  const go = await actions.agent('codex', 'update', { by: 'PC', admin: true, force: true });
  assert.deepEqual([go.ok, go.message], [true, 'Updating Codex. This can take a few minutes.']);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(calls, ['update codex']);
  assert.deepEqual([actions.history[0].ok, actions.history[0].message], [true, 'Codex was updated from 0.1.0 to 0.2.0.']);

  (calls as string[]).push('fail');
  await actions.agent('codex', 'update', { by: 'PC', admin: true, force: true });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual([actions.history[0].ok, actions.history[0].message], [false, 'download failed']);
  assert.equal((await actions.agent('claude', 'update', { by: 'PC', admin: true, force: true })).ok, false, 'not offered, not run');
});
