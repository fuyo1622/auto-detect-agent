import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import type { ClaudeModelsProber } from '../src/agents/claude-models.ts';
import type { ClaudeServer, ClaudeServerStatus } from '../src/agents/claude-server.ts';
import type { ClaudeUsageAnswer } from '../src/agents/claude-usage.ts';
import type { CodexProbe } from '../src/agents/codex-rpc.ts';
import { Agents, type RemoteChange, type TailscaleLike, type VersionChange, isScratch } from '../src/agents/registry.ts';
import { fetchLatest, lastLines, runUpdater } from '../src/agents/updates.ts';
import { loadConfig } from '../src/config.ts';
import type { CliResult } from '../src/launch.ts';
import { Store } from '../src/store.ts';
import type { TailscaleStatus } from '../src/tailscale.ts';
import type { AgentId } from '../src/types.ts';
import { baseView, memoryLog, tempDir } from './helpers.ts';

// The agent registry with fake agent programs: every command an agent would be asked is answered from a table,
// so what is shown for each agent, and what is run to change it, can be checked without the real programs.

type Answer = Partial<CliResult> | ((args: string[]) => Partial<CliResult>);

function setup(t: Parameters<typeof tempDir>[0], opts: { claudeServer?: ClaudeServer; answers?: Record<string, Answer>; probes?: (args: string[]) => CodexProbe; missing?: AgentId[]; disabled?: AgentId[]; latest?: Record<string, string | Error>; usage?: () => ClaudeUsageAnswer; codexAppOpen?: () => boolean } = {}) {
  const dir = tempDir(t);
  const cfg = loadConfig(path.join(dir, 'no-config.json'));
  cfg.paths.claudeJson = path.join(dir, '.claude.json');
  cfg.paths.codexHome = path.join(dir, '.codex');
  cfg.paths.agyHome = path.join(dir, 'agy');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const exes: Record<AgentId, string> = { claude: 'claude.exe', codex: 'codex.exe', antigravity: 'agy.exe', opencode: 'opencode.exe' };
  for (const [id, name] of Object.entries(exes) as [AgentId, string][]) {
    const file = path.join(bin, name);
    if (!opts.missing?.includes(id)) fs.writeFileSync(file, '');
    cfg.agents[id] = { command: file, enabled: !opts.disabled?.includes(id) };
  }
  const answers: Record<string, Answer> = {
    'claude.exe --version': { stdout: '2.1.328 (Claude Code)' },
    'claude.exe auth status': { stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max' }) },
    'codex.exe --version': { stdout: 'codex-cli 0.160.0' },
    'codex.exe login status': { stderr: 'Logged in using ChatGPT' },
    'agy.exe --version': { stdout: '1.5.27' },
    'agy.exe usage': { stdout: 'Gemini Models\tWeekly Limit Remaining\t80%\t2026-12-23T03:40:40Z' },
    'agy.exe remote-control status': { stdout: 'Daemon status: not registered\nInstance name: not assigned yet' },
    'agy.exe models': { stdout: 'gemini-4\tGemini 4' },
    'opencode.exe --version': { stdout: 'opencode v2.3.2' },
    'opencode.exe auth list': { stdout: 'OpenCode Go  OpenCode Go  stored' },
    'opencode.exe service status': { stdout: 'http://127.0.0.1:28894' },
    ...opts.answers,
  };
  const ran: string[] = [];
  const run = async (file: string, args: string[]): Promise<CliResult> => {
    const key = `${path.basename(file)} ${args.join(' ')}`;
    ran.push(key);
    const a = answers[key];
    const r = typeof a === 'function' ? a(args) : a;
    return { code: 0, stdout: '', stderr: '', ...(r ?? { code: 1, stderr: `unexpected: ${key}` }) };
  };
  const probed: string[][] = [];
  const probeCodex = async (_exe: string, args: string[]): Promise<CodexProbe> => {
    probed.push(args);
    return (
      opts.probes?.(args) ??
      (args.includes('proxy')
        ? { connected: false, error: 'Error: failed to connect to socket' }
        : { connected: true, remoteStatus: 'disabled', rateLimits: { rateLimits: { primary: { usedPercent: 10, windowDurationMins: 300 }, planType: 'pro' } } })
    );
  };
  const asks = { claude: 0 };
  const probeClaude = async (): Promise<ClaudeUsageAnswer> => {
    asks.claude++;
    return opts.usage?.() ?? { response: { rate_limits_available: true, rate_limits: { five_hour: { utilization: 32, resets_at: '2026-12-25T16:10:00+00:00' }, seven_day: { utilization: 5, resets_at: null } } } };
  };
  const probeClaudeModels: ClaudeModelsProber = async () => ({
    init: { response: { models: [{ value: 'opus', resolvedModel: 'claude-opus-5-6', displayName: 'Opus 5.6' }, { value: 'claude-opus-5-5', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5' }] } },
    settings: {},
  });
  const served: [number, string | undefined][] = [];
  const tsStatus: TailscaleStatus = { installed: true, running: true, serving: true, dnsName: 'pc.tail1.ts.net', url: 'https://pc.tail1.ts.net', proxies: { '443': 'http://127.0.0.1:7420' }, checkedAt: 0 };
  const tailscale: TailscaleLike = {
    status: tsStatus,
    async refresh() {
      return tsStatus;
    },
    async serveOther(port, target) {
      served.push([port, target]);
      if (target) tsStatus.proxies![String(port)] = target;
      else delete tsStatus.proxies![String(port)];
      return { ok: true, message: 'ok' };
    },
  };
  const store = new Store(path.join(dir, 'state.json'), cfg.defaults);
  const sessions = [baseView({ key: 'a', agent: 'claude', rc: { expected: true, state: 'on' } }), baseView({ key: 'b', agent: 'claude', rc: { expected: false, state: 'off' } })];
  // Newest versions: the installed ones, unless a test says otherwise.
  const newest: Record<string, string | Error> = { '@anthropic-ai/claude-code@latest': '2.1.328', '@openai/codex@latest': '0.160.0', '@opencode/cli@latest': '2.3.2', ...opts.latest };
  const asked: string[] = [];
  const fetchLatest = async (pkg: string, tag: string) => {
    asked.push(`${pkg}@${tag}`);
    const v = newest[`${pkg}@${tag}`];
    if (v instanceof Error) throw v;
    return v;
  };
  const agents = new Agents({ cfg, store, log: memoryLog(), tailscale, sessions: () => sessions, claudeServer: opts.claudeServer, run, probeCodex, probeClaude, probeClaudeModels, fetchLatest, isScratch: () => false, codexAppOpen: opts.codexAppOpen });
  return { agents, cfg, dir, ran, probed, served, tsStatus, answers, store, asked, asks };
}

test('every installed agent: version, plan, quota, remote control and actions', async (t) => {
  const { agents } = setup(t);
  assert.ok(agents.list.every((a) => a.pending), 'not checked yet');
  await agents.refresh();
  const byId = Object.fromEntries(agents.list.map((a) => [a.id, a]));

  assert.equal(byId.claude.version, '2.1.328');
  assert.equal(byId.claude.plan, 'Claude Max');
  assert.equal(byId.claude.remote.state, 'on');
  assert.match(byId.claude.remote.detail!, /1 of 2 sessions/);
  assert.deepEqual(byId.claude.models.map((m) => m.label), ['Opus 5.6 (latest)', 'Opus 5.5']);
  assert.deepEqual(byId.claude.actions, ['refresh']);
  assert.deepEqual(byId.claude.quota, [
    { label: '5 hours', usedPercent: 32, resetsAt: Date.UTC(2026, 11, 25, 16, 10) },
    { label: 'Week', usedPercent: 5, resetsAt: undefined },
  ]);
  assert.equal(byId.claude.quotaNote, undefined);

  assert.equal(byId.codex.plan, 'ChatGPT Pro');
  assert.deepEqual(byId.codex.quota, [{ label: '5 hours', usedPercent: 10, resetsAt: undefined }]);
  assert.equal(byId.codex.remote.state, 'off');
  assert.deepEqual(byId.codex.actions, ['refresh', 'remote-on']);

  assert.equal(byId.antigravity.signedIn, true);
  assert.equal(byId.antigravity.quota[0].usedPercent, 20);
  assert.equal(byId.antigravity.remote.state, 'off');
  assert.deepEqual(byId.antigravity.models, [{ id: 'gemini-4', label: 'Gemini 4' }]);

  assert.equal(byId.opencode.version, '2.3.2');
  assert.equal(byId.opencode.plan, 'OpenCode Go');
  assert.equal(byId.opencode.remote.state, 'off');
  assert.deepEqual(byId.opencode.actions, ['refresh', 'remote-on']);
  assert.ok(agents.list.every((a) => !a.pending && !a.problem), JSON.stringify(agents.list.map((a) => a.problem)));
});

test('Claude Code is asked for its limits only now and then, and again after another login', async (t) => {
  const { agents, answers, asks } = setup(t);
  await agents.refresh();
  await agents.refresh();
  await agents.refresh(true);
  assert.equal(asks.claude, 1, 'the last answer is still fresh');
  answers['claude.exe auth status'] = { stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'pro' }) };
  await agents.refresh();
  assert.equal(asks.claude, 2);
  answers['claude.exe auth status'] = { stdout: JSON.stringify({ loggedIn: false }) };
  await agents.refresh();
  assert.equal(asks.claude, 2, 'signed out: nothing to ask');
  assert.deepEqual(agents.get('claude')!.quota, []);
});

test('Claude Code limits that cannot be read say why, and nothing else breaks', async (t) => {
  const { agents } = setup(t, { usage: () => ({ error: 'Claude Code did not answer in time' }) });
  await agents.refresh();
  const claude = agents.get('claude')!;
  assert.deepEqual(claude.quota, []);
  assert.equal(claude.quotaNote, 'could not be read (Claude Code did not answer in time)');
  assert.equal(claude.problem, undefined);
  assert.equal(claude.plan, 'Claude Max');
});

test('a missing program is "not installed"; a disabled agent is not listed', async (t) => {
  const { agents } = setup(t, { missing: ['opencode'], disabled: ['antigravity'] });
  await agents.refresh();
  assert.deepEqual(
    agents.list.map((a) => a.id),
    ['claude', 'codex', 'opencode'],
  );
  assert.equal(agents.get('opencode')!.installed, false);
  assert.equal(agents.exe('opencode'), undefined);
  assert.equal(agents.exe('antigravity'), undefined);
});

test('Codex: the running daemon is asked first; its remote control status is shown', async (t) => {
  const { agents, probed } = setup(t, {
    probes: () => ({ connected: true, remoteStatus: 'connected', serverName: 'DESKTOP-1', rateLimits: { rateLimits: { planType: 'plus' } } }),
  });
  await agents.refresh();
  const codex = agents.get('codex')!;
  assert.deepEqual(probed, [['app-server', 'proxy']], 'no private server when the daemon answers');
  assert.equal(codex.remote.state, 'on');
  assert.match(codex.remote.detail!, /DESKTOP-1/);
  assert.deepEqual(codex.actions, ['refresh', 'remote-off']);
  assert.equal(codex.plan, 'ChatGPT Plus');
});

test('Codex: while the ChatGPT app holds the connection, the daemon is on standby, not broken', async (t) => {
  let app = true;
  let start: Partial<CliResult> = { code: 1, stdout: 'Starting app-server daemon with remote control enabled...\n{"timestampMs":1,"event":"process_spawned"}\nError: remote control errored' };
  const { agents } = setup(t, {
    codexAppOpen: () => app,
    probes: () => ({ connected: true, remoteStatus: 'errored', rateLimits: { rateLimits: { planType: 'plus' } } }),
    answers: { 'codex.exe remote-control start': () => start },
  });
  await agents.refresh();
  const codex = agents.get('codex')!;
  assert.equal(codex.remote.state, 'standby');
  assert.match(codex.remote.detail!, /ChatGPT app open on this PC connects Codex/);
  assert.deepEqual(codex.actions, ['refresh', 'remote-off']);
  // `remote-control start` fails then, with the service running: not an error for the user.
  assert.match(await agents.setRemote('codex', true), /standby/);
  start = { code: 0 };
  assert.match(await agents.setRemote('codex', true), /standby/);

  // Without the app it is a real error, and Codex's own step log stays out of the message.
  app = false;
  start = { code: 1, stdout: '{"timestampMs":1,"event":"process_spawned"}\nError: remote control errored' };
  await assert.rejects(agents.setRemote('codex', true), (e: Error) => /remote control errored/.test(e.message) && !/timestampMs/.test(e.message));
  assert.equal(agents.get('codex')!.remote.state, 'error');
});

test('Codex: a daemon that does not answer is unknown, not off', async (t) => {
  const { agents } = setup(t, {
    probes: (args) => (args.includes('proxy') ? { connected: false, silent: true, error: 'Codex did not start in time.' } : { connected: true, rateLimits: { rateLimits: { planType: 'plus' } } }),
  });
  await agents.refresh();
  assert.equal(agents.get('codex')!.remote.state, 'unknown');
  assert.deepEqual(agents.get('codex')!.actions, ['refresh', 'remote-off']);
  assert.equal(agents.get('codex')!.plan, 'ChatGPT Plus');
});

test('Antigravity: a service started without administrator rights counts as on, although it says "not registered"', async (t) => {
  const { agents, cfg } = setup(t, { answers: { 'agy.exe remote-control status': { stdout: 'Daemon status: not registered\nInstance name: pc-swift-falcon (find it at https://antigravity.google.com)' } } });
  const daemon = path.join(cfg.paths.agyHome, 'daemon');
  fs.mkdirSync(daemon, { recursive: true });
  const write = (pid: number, beat = Date.now(), mode = 'remote-control') => {
    fs.writeFileSync(path.join(daemon, 'cli-server.json'), JSON.stringify({ pid, mode }));
    fs.writeFileSync(path.join(daemon, 'remote_control_v2.json'), JSON.stringify({ ownerPid: pid, heartbeatAtNano: beat * 1e6 }));
  };
  const state = async () => {
    await agents.refresh();
    return agents.get('antigravity')!;
  };
  assert.equal((await state()).remote.state, 'off', 'nothing there');
  write(process.pid);
  const on = await state();
  assert.equal(on.remote.state, 'on');
  assert.match(on.remote.detail!, /^Always on as pc-swift-falcon\. /);
  assert.ok(on.actions.includes('remote-off') && !on.actions.includes('remote-on'), on.actions.join());

  write(process.pid, Date.now() - 10 * 60_000);
  assert.equal((await state()).remote.state, 'off', 'it stopped saying it is alive: the process id may be another program by now');
  write(process.pid, Date.now(), 'cli');
  assert.equal((await state()).remote.state, 'off', 'an ordinary session, not the service');
  write(2 ** 22 + 1);
  assert.equal((await state()).remote.state, 'off', 'the process is gone');
});

test('Codex: versions with the Windows daemon bug are told to update', async (t) => {
  const { agents, probed } = setup(t, { answers: { 'codex.exe --version': { stdout: 'codex-cli 0.157.0' } } });
  await agents.refresh();
  assert.deepEqual(probed, [['app-server', 'proxy'], ['app-server']]);
  assert.match(agents.get('codex')!.remote.detail!, /update it to 0\.157\.1/);
  assert.deepEqual(agents.get('codex')!.actions, ['refresh', 'update'], 'no Turn on button that would fail; an Update button instead');
});

test('not signed in: shown as a problem with what to run', async (t) => {
  const { agents } = setup(t, {
    answers: { 'codex.exe login status': { stderr: 'Not logged in' }, 'agy.exe usage': { code: 1, stderr: 'Please sign in first' } },
  });
  await agents.refresh();
  assert.equal(agents.get('codex')!.signedIn, false);
  assert.match(agents.get('codex')!.problem!, /Run codex once/);
  assert.equal(agents.get('antigravity')!.signedIn, false);
});

test('remote control that drops is reported; a change from here is marked expected', async (t) => {
  let agyState = 'running';
  const { agents } = setup(t, {
    answers: {
      'agy.exe remote-control status': () => ({ stdout: `Daemon status: ${agyState}` }),
      'agy.exe remote-control stop': { stdout: 'stopped' },
      'agy.exe remote-control start': { stdout: 'started' },
    },
  });
  const changes: RemoteChange[] = [];
  agents.on('remote-changed', (c) => changes.push(c));
  await agents.refresh();
  assert.equal(agents.get('antigravity')!.remote.state, 'on');
  assert.deepEqual(changes, [], 'the first check is not a change');

  agyState = 'not registered';
  await agents.refresh();
  assert.equal(changes.length, 1);
  const first = changes[0] as RemoteChange;
  assert.deepEqual({ ...first, detail: undefined }, { id: 'antigravity', name: 'Antigravity', from: 'on', to: 'off', detail: undefined, expected: false });

  agyState = 'running';
  await agents.setRemote('antigravity', true);
  assert.equal(changes.length, 2);
  assert.equal((changes[1] as RemoteChange).expected, true);
});

test('turning remote control on and off runs the agent’s own command; failures carry its output', async (t) => {
  const { agents, ran } = setup(t, {
    answers: {
      'codex.exe remote-control start': { code: 1, stderr: 'Error: host Job Object prevents daemon detachment' },
      'codex.exe remote-control stop': { stdout: '' },
    },
  });
  await agents.refresh();
  await assert.rejects(agents.setRemote('codex', true), /Job Object/);
  assert.ok(ran.includes('codex.exe remote-control start'));
  assert.match(await agents.setRemote('codex', false), /off/);
  await assert.rejects(agents.setRemote('claude', true), /per session/);
});

test('scratch folders of the Claude app and temp folders are not offered', () => {
  const home = 'C:\\Users\\me\\AppData';
  for (const p of [`${home}\\Roaming\\Claude\\scratch-workspaces\\a\\b`, `${home}\\Local\\Claude-Data\\claude_x\\scratch-workspaces\\a\\b`, `${home}\\Local\\Temp\\x`]) assert.equal(isScratch(p), true, p);
  for (const p of ['D:\\scratch-workspaces\\a', 'C:\\Users\\me\\Desktop\\app', `${home}\\Local\\Programs\\tool`]) assert.equal(isScratch(p), false, p);
});

test('Claude Code’s card: its always-on remote control for a folder, next to the sessions that have their own', async (t) => {
  const now: ClaudeServerStatus = { running: [] };
  const done: string[] = [];
  const claudeServer = { status: () => now, asksFirst: () => 'trust', start: async (f: string) => void done.push(`on ${f}`), stop: async () => void done.push('off') } as unknown as ClaudeServer;
  const { agents, answers } = setup(t, { claudeServer });
  await agents.refresh();
  const card = (sessions = [baseView({ rc: { expected: true, state: 'on' } }), baseView({ key: 'b', rc: { expected: false, state: 'off' } })]) => agents.withSessions(sessions).find((a) => a.id === 'claude')!;

  assert.deepEqual(agents.get('claude')!.actions, ['refresh', 'remote-on']);
  assert.deepEqual([card().remote.state, card().remote.always], ['on', undefined]);
  assert.match(card().remote.detail!, /^1 of 2 sessions reachable from the Claude app\. Turn it on for a folder/);
  assert.deepEqual([card([]).remote.state, card([]).actions], ['off', ['refresh', 'remote-on']]);

  now.running = [{ pid: 1, folder: 'D:\\one', ready: false }];
  assert.deepEqual([card([]).remote.state, card([]).remote.detail, card([]).actions], ['starting', 'Connecting to Claude.', ['refresh', 'remote-off']]);
  now.running = [{ pid: 1, folder: 'D:\\one', ready: true, url: 'https://claude.ai/code?environment=env_1' }, { pid: 2, folder: 'D:\\two', ready: true }];
  assert.deepEqual(card().remote, {
    kind: 'session', state: 'on', app: 'Claude', url: 'https://claude.ai/code?environment=env_1',
    always: [{ folder: 'D:\\one', name: 'one' }, { folder: 'D:\\two', name: 'two' }],
    detail: 'Always on in one, two. Start new conversations there in the Claude app. Sessions reachable now: 1 of 2.',
  });

  now.running = [];
  now.wanted = 'D:\\one';
  assert.equal(card([]).remote.state, 'starting', 'about to be started');
  now.error = 'Claude Code said: no network';
  assert.deepEqual([card([]).remote.state, card([]).actions], ['error', ['refresh', 'remote-off']]);
  assert.match(card([]).remote.detail!, /^It should be on in one, but it stopped\. Agent Monitor keeps trying\. Claude Code said: no network$/);

  now.wanted = now.error = undefined;
  assert.equal(card([baseView({ viaServer: true, rc: { expected: true, state: 'on' } })]).remote.state, 'off', 'just turned off: what ran through it ended too');
  await assert.rejects(agents.setRemote('claude', true), /Choose a folder/);
  assert.match(await agents.setRemote('claude', true, 'D:\\one'), /is on/);
  assert.match(await agents.setRemote('claude', false), /is off/);
  assert.deepEqual(done, ['on D:\\one', 'off']);
  assert.equal(agents.asksFirst('D:\\one'), 'trust');

  answers['claude.exe auth status'] = { stdout: JSON.stringify({ loggedIn: false }) };
  await agents.refresh(true);
  assert.deepEqual(card([]).actions.filter((a) => a.startsWith('remote')), [], 'signed out: there is nothing to turn on');
});

test('opencode: phone access publishes its service on the tailnet; the link comes from opencode pair', async (t) => {
  const { agents, served, ran, tsStatus } = setup(t, {
    answers: { 'opencode.exe pair --url https://pc.tail1.ts.net:8443': { stdout: '  https://pc.tail1.ts.net:8443/auth/connect/ONE-TIME\n' } },
  });
  await agents.refresh();
  await assert.rejects(agents.phoneLink('opencode'), /Turn on phone access/);

  await agents.setRemote('opencode', true);
  assert.deepEqual(served, [[8443, 'http://127.0.0.1:28894']]);
  assert.equal(agents.get('opencode')!.remote.state, 'on');
  assert.deepEqual(agents.get('opencode')!.actions, ['refresh', 'remote-off', 'phone-link']);
  assert.equal(await agents.phoneLink('opencode'), 'https://pc.tail1.ts.net:8443/auth/connect/ONE-TIME');
  assert.ok(ran.includes('opencode.exe pair --url https://pc.tail1.ts.net:8443'));

  // The service moved to another port: the old address is flagged.
  tsStatus.proxies!['8443'] = 'http://127.0.0.1:1111';
  await agents.refresh(true);
  assert.equal(agents.get('opencode')!.remote.state, 'error');

  await agents.setRemote('opencode', false);
  assert.deepEqual(served.at(-1), [8443, undefined]);
  assert.equal(agents.get('opencode')!.remote.state, 'off');

  tsStatus.running = false;
  await assert.rejects(agents.setRemote('opencode', true), /Tailscale/);
});

test('folders: trusted by each agent, started from here, existing only, newest first', async (t) => {
  const { agents, cfg, dir } = setup(t);
  const mk = (name: string) => {
    const p = path.join(dir, name);
    fs.mkdirSync(p, { recursive: true });
    return p;
  };
  const both = mk('Both');
  const claudeOnly = mk('claude-only');
  const agyOnly = mk('agy-only');
  const launched = mk('launched');
  fs.writeFileSync(
    cfg.paths.claudeJson,
    JSON.stringify({
      projects: {
        [both.replace(/\\/g, '/')]: { hasTrustDialogAccepted: true, lastStartTime: 2000 },
        [claudeOnly]: { hasTrustDialogAccepted: true, lastStartTime: 1000 },
        [mk('untrusted')]: { hasTrustDialogAccepted: false },
        [path.join(dir, 'gone')]: { hasTrustDialogAccepted: true },
        'relative/path': { hasTrustDialogAccepted: true },
      },
    }),
  );
  fs.mkdirSync(cfg.paths.codexHome, { recursive: true });
  fs.writeFileSync(path.join(cfg.paths.codexHome, 'config.toml'), `[projects.'${both.toLowerCase()}']\ntrust_level = "trusted"\n`);
  fs.mkdirSync(cfg.paths.agyHome, { recursive: true });
  fs.writeFileSync(path.join(cfg.paths.agyHome, 'settings.json'), JSON.stringify({ trustedWorkspaces: [agyOnly] }));

  const list = agents.folders();
  assert.deepEqual(
    list.map((f) => [f.name, f.trustedBy]),
    [
      ['Both', ['claude', 'codex']],
      ['claude-only', ['claude']],
      ['agy-only', ['antigravity']],
    ],
  );
  assert.equal(list[0].path, both, 'the folder name as it is on disk, not as a config lower-cased it');

  agents.rememberFolder(launched);
  const after = agents.folders();
  assert.equal(after[0].path, launched, 'started from here just now: first');
  assert.deepEqual(after[0].trustedBy, []);
});

// ---------------------------------------------------------------- updates

const settle = () => new Promise((r) => setTimeout(r, 20));

test('updates: a newer version is offered; the newest one is not; Antigravity can only check for itself', async (t) => {
  const { agents, asked } = setup(t, { latest: { '@openai/codex@latest': '0.180.0' } });
  await agents.refresh();
  await settle();
  const codex = agents.get('codex')!;
  assert.deepEqual(codex.update, { latest: '0.180.0', available: true, state: 'idle' });
  assert.ok(codex.actions.includes('update'));
  assert.equal(agents.get('claude')!.update!.available, false);
  assert.ok(!agents.get('claude')!.actions.includes('update'), 'nothing to do');
  const agy = agents.get('antigravity')!;
  assert.deepEqual([agy.update!.latest, agy.update!.available], [undefined, false]);
  assert.ok(agy.actions.includes('update'), 'its own updater is the check');
  assert.deepEqual(asked.sort(), ['@anthropic-ai/claude-code@latest', '@openai/codex@latest', '@opencode/cli@latest']);
  await agents.refresh();
  assert.equal(asked.length, 3, 'not asked again on every check');
});

test('updates: Claude Code follows its own channel; a failed lookup breaks nothing; lookups can be turned off', async (t) => {
  const a = setup(t, { latest: { '@anthropic-ai/claude-code@stable': '2.1.400', '@openai/codex@latest': new Error('offline') } });
  a.cfg.paths.claudeHome = path.join(a.dir, 'claude-home');
  fs.mkdirSync(a.cfg.paths.claudeHome);
  fs.writeFileSync(path.join(a.cfg.paths.claudeHome, 'settings.json'), JSON.stringify({ autoUpdatesChannel: 'stable' }));
  await a.agents.refresh();
  await settle();
  assert.equal(a.agents.get('claude')!.update!.latest, '2.1.400');
  assert.equal(a.agents.get('codex')!.update!.latest, undefined);
  assert.equal(a.agents.get('codex')!.problem, undefined);

  const b = setup(t);
  b.cfg.checkUpdates = false;
  await b.agents.refresh(true);
  await settle();
  assert.deepEqual(b.asked, []);
});

test('updating runs the vendor’s own command, shows it running, and reports the version change once', async (t) => {
  let installed = '0.160.0';
  let finish = () => {};
  const { agents, ran, answers } = setup(t, { latest: { '@openai/codex@latest': '0.180.0' }, answers: { 'codex.exe --version': () => ({ stdout: `codex-cli ${installed}` }) } });
  await agents.refresh();
  await settle();
  const changes: VersionChange[] = [];
  agents.on('version-changed', (c: VersionChange) => changes.push(c));
  let staleDone = false;
  agents.on('update', () => (staleDone ||= agents.get('codex')!.update!.state === 'done' && agents.get('codex')!.version !== '0.180.0'));
  const gate = new Promise<void>((r) => (finish = r));
  answers['codex.exe update'] = { stdout: 'Update ran successfully!' };
  const run = agents['runUpdate'];
  (agents as any).runUpdate = async (file: string, args: string[]) => {
    const r = await run(file, args);
    await gate;
    installed = '0.180.0';
    return r;
  };
  const work = agents.update('codex');
  await settle();
  assert.equal(agents.get('codex')!.update!.state, 'running');
  assert.ok(!agents.get('codex')!.actions.includes('update'));
  await assert.rejects(agents.update('codex'), /already being updated/);
  await agents.refresh();
  assert.equal(agents.get('codex')!.update!.state, 'running', 'a check meanwhile does not hide it');
  finish();
  assert.equal(await work, 'Codex was updated from 0.160.0 to 0.180.0.');
  const codex = agents.get('codex')!;
  assert.deepEqual([codex.version, codex.update!.state, codex.update!.available], ['0.180.0', 'done', false]);
  assert.ok(!codex.actions.includes('update'));
  assert.deepEqual(changes, [{ id: 'codex', name: 'Codex', from: '0.160.0', to: '0.180.0' }]);
  assert.equal(staleDone, false, 'never "done" next to the old version');
  assert.equal(ran.filter((r) => r === 'codex.exe update').length, 1);
});

test('updating: an error, no change, and "already the newest" each say so', async (t) => {
  const { agents, answers } = setup(t, { latest: { '@openai/codex@latest': '0.180.0' }, answers: { 'agy.exe update': { stdout: 'Already up to date' } } });
  await agents.refresh();
  await settle();
  answers['codex.exe update'] = { code: 1, stderr: '\u001b[31mError:\u001b[0m no route to host' };
  await assert.rejects(agents.update('codex'), /could not be updated: Error: no route to host.*codex update/);
  answers['codex.exe update'] = { code: null, stdout: 'Downloading 40%', error: 'it is still not finished after 20 minutes', stillRunning: true };
  await assert.rejects(agents.update('codex'), (e: Error) => /still running, so wait/.test(e.message) && !/could not be updated/.test(e.message));
  assert.equal(agents.get('codex')!.update!.state, 'failed');
  assert.ok(agents.get('codex')!.actions.includes('update'), 'can be tried again');
  answers['codex.exe update'] = { code: 0, stdout: 'Nothing to do' };
  await assert.rejects(agents.update('codex'), /still 0\.160\.0.*Nothing to do/);
  assert.equal(await agents.update('antigravity'), 'Antigravity 1.5.27 is already the newest version.');
});

test('a version that changed outside Agent Monitor is noticed too', async (t) => {
  const { agents, answers, cfg } = setup(t);
  await agents.refresh();
  const changes: VersionChange[] = [];
  agents.on('version-changed', (c: VersionChange) => changes.push(c));
  answers['claude.exe --version'] = { stdout: '2.1.400 (Claude Code)' };
  fs.utimesSync(cfg.agents.claude!.command!, new Date(), new Date(Date.now() + 60_000)); // a new file
  await agents.refresh();
  assert.deepEqual(changes, [{ id: 'claude', name: 'Claude Code', from: '2.1.328', to: '2.1.400' }]);
});

test('looking up a version: only the package name is sent, and only a real version is accepted', async (t) => {
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    if (req.url!.includes('moved')) return res.writeHead(302, { Location: 'http://127.0.0.1:1/' }).end();
    if (req.url!.includes('missing')) return res.writeHead(404).end('{}');
    res.end(JSON.stringify({ latest: '0.180.0', beta: '1.0.0-beta.2', odd: '1.0.0; rm -rf', list: ['1.0.0'] }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  assert.equal(await fetchLatest(base, '@openai/codex', 'latest'), '0.180.0');
  assert.equal(seen[0], 'GET /-/package/@openai%2Fcodex/dist-tags');
  assert.equal(await fetchLatest(base, 'x', 'beta'), '1.0.0-beta.2');
  for (const tag of ['odd', 'list', 'none']) assert.equal(await fetchLatest(base, 'x', tag), undefined, tag);
  await assert.rejects(fetchLatest(base, 'missing', 'latest'), /404/);
  await assert.rejects(fetchLatest(base, 'moved', 'latest'));
  await assert.rejects(fetchLatest('http://registry.example.com', 'x', 'latest'), /https/);
});

test('an updater that asks a question gets no input, one that hangs is reported and not killed', async () => {
  const node = process.execPath;
  const asks = await runUpdater(node, ['-e', "process.stdin.on('data',()=>{}).on('end',()=>{console.log('no answer');process.exit(3)})"]);
  assert.deepEqual([asks.code, asks.stdout.trim()], [3, 'no answer']);
  const slow = await runUpdater(node, ['-e', "setTimeout(()=>{},1500)"], 200);
  assert.equal(slow.code, null);
  assert.match(slow.error!, /still not finished/);
  assert.match((await runUpdater('C:\\nope\\missing.exe', [])).error!, /ENOENT/);
  assert.equal(lastLines({ stdout: 'a\r\u001b[32m50%\u001b[0m\r100%\nDone   now\n', stderr: '' }, 2), '100% Done now');
});
