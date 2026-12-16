import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { CodexProbe } from '../src/agents/codex-rpc.ts';
import { Agents, type RemoteChange, type TailscaleLike } from '../src/agents/registry.ts';
import { loadConfig } from '../src/config.ts';
import type { CliResult } from '../src/launch.ts';
import { Store } from '../src/store.ts';
import type { TailscaleStatus } from '../src/tailscale.ts';
import type { AgentId } from '../src/types.ts';
import { baseView, memoryLog, tempDir } from './helpers.ts';

// The agent registry with fake agent programs: every command an agent would be asked is answered from a table,
// so what is shown for each agent, and what is run to change it, can be checked without the real programs.

type Answer = Partial<CliResult> | ((args: string[]) => Partial<CliResult>);

function setup(t: Parameters<typeof tempDir>[0], opts: { answers?: Record<string, Answer>; probes?: (args: string[]) => CodexProbe; missing?: AgentId[]; disabled?: AgentId[] } = {}) {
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
  const agents = new Agents({ cfg, store, log: memoryLog(), tailscale, sessions: () => sessions, run, probeCodex, isScratch: () => false });
  return { agents, cfg, dir, ran, probed, served, tsStatus, answers, store };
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
  assert.ok(byId.claude.models.some((m) => m.id === 'opus'));
  assert.deepEqual(byId.claude.actions, ['refresh']);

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

test('Codex: versions with the Windows daemon bug are told to update', async (t) => {
  const { agents, probed } = setup(t, { answers: { 'codex.exe --version': { stdout: 'codex-cli 0.157.0' } } });
  await agents.refresh();
  assert.deepEqual(probed, [['app-server', 'proxy'], ['app-server']]);
  assert.match(agents.get('codex')!.remote.detail!, /update it to 0\.157\.1/);
  assert.deepEqual(agents.get('codex')!.actions, ['refresh'], 'no Turn on button that would fail');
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
