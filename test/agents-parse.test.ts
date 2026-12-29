import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AGENTS, firstWord, isSessionProcess, launchCommand, parseVersion, versionLess } from '../src/agents/defs.ts';
import {
  codexRemoteState,
  parseAgyModels,
  parseAgyRemote,
  parseAgyUsage,
  parseClaudeAuth,
  parseCodexLogin,
  parseCodexModels,
  parseCodexRateLimits,
  parseOpencodeAuth,
  parseOpencodePair,
  parseOpencodeService,
  windowLabel,
} from '../src/agents/parse.ts';
import { codexTrusted } from '../src/agents/registry.ts';
import type { ProcInfo } from '../src/proc/helper.ts';
import { isLocalPort, parseServeProxies } from '../src/tailscale.ts';

// Output recorded from the real programs on a Windows PC (Dec 2026), with personal details removed.

test('versions are read from each agent’s --version output', () => {
  assert.equal(parseVersion('2.1.328 (Claude Code)'), '2.1.328');
  assert.equal(parseVersion('codex-cli 0.157.0'), '0.157.0');
  assert.equal(parseVersion('opencode v2.3.2'), '2.3.2');
  assert.equal(parseVersion('1.5.27\r\n'), '1.5.27');
  assert.equal(parseVersion('no version here'), undefined);
});

test('versionLess compares dotted versions numerically', () => {
  assert.equal(versionLess('0.157.0', '0.157.1'), true);
  assert.equal(versionLess('0.157.1', '0.157.1'), false);
  assert.equal(versionLess('0.177.3', '0.157.1'), false);
  assert.equal(versionLess('0.99.0', '0.157.1'), true);
  assert.equal(versionLess('1.0', '0.157.1'), false);
});

test('Claude: plan from `claude auth status`, never the e-mail', () => {
  const out = parseClaudeAuth(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'someone@example.com', subscriptionType: 'pro' }));
  assert.deepEqual(out, { signedIn: true, plan: 'Claude Pro' });
  assert.deepEqual(parseClaudeAuth(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' })), { signedIn: true, plan: 'Claude subscription' });
  assert.deepEqual(parseClaudeAuth(JSON.stringify({ loggedIn: true, authMethod: 'apiKey', apiProvider: 'firstParty' })), { signedIn: true, plan: 'API key' });
  assert.deepEqual(parseClaudeAuth(JSON.stringify({ loggedIn: false })), { signedIn: false });
  assert.deepEqual(parseClaudeAuth('not json'), {});
});

test('Codex: login status and the limits from app-server', () => {
  assert.deepEqual(parseCodexLogin('Logged in using ChatGPT\n'), { signedIn: true, plan: 'ChatGPT' });
  assert.deepEqual(parseCodexLogin('Logged in using an API key'), { signedIn: true, plan: 'API key' });
  assert.deepEqual(parseCodexLogin('Not logged in'), { signedIn: false });
  assert.deepEqual(parseCodexLogin(''), {});

  const reply = {
    rateLimits: {
      limitId: 'codex',
      primary: { usedPercent: 2, windowDurationMins: 300, resetsAt: 1797441932 },
      secondary: { usedPercent: 68.4, windowDurationMins: 10080, resetsAt: 1797663943 },
      planType: 'plus',
    },
  };
  assert.deepEqual(parseCodexRateLimits(reply), {
    quota: [
      { label: '5 hours', usedPercent: 2, resetsAt: 1797441932000 },
      { label: 'Week', usedPercent: 68, resetsAt: 1797663943000 },
    ],
    plan: 'ChatGPT Plus',
  });
  assert.deepEqual(parseCodexRateLimits({ rateLimits: { primary: null, secondary: null, planType: 'unknown' } }), { quota: [], plan: undefined });
  assert.deepEqual(parseCodexRateLimits(undefined), { quota: [] });
  assert.equal(windowLabel(60), '1 hours');
  assert.equal(windowLabel(2880), '2 days');
  assert.equal(windowLabel(45), '45 min');
});

test('Codex: remote-control status words', () => {
  assert.equal(codexRemoteState('connected'), 'on');
  assert.equal(codexRemoteState('connecting'), 'starting');
  assert.equal(codexRemoteState('errored'), 'error');
  assert.equal(codexRemoteState('disabled'), 'off');
  assert.equal(codexRemoteState(undefined), 'unknown');
});

test('Codex: models from models_cache.json, hidden ones left out, in picker order', () => {
  const text = JSON.stringify({
    models: [
      { slug: 'b', display_name: 'B', visibility: 'list', priority: 2 },
      { slug: 'hidden', display_name: 'Hidden', visibility: 'hide', priority: 0 },
      { slug: 'a', display_name: 'A', visibility: 'list', priority: 1, default_reasoning_level: 'low', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'ultra' }, { effort: '--x' }, {}] },
    ],
  });
  assert.deepEqual(parseCodexModels(text), [
    { id: 'a', label: 'A', efforts: ['low', 'ultra'] },
    { id: 'b', label: 'B' },
  ]);
  assert.deepEqual(parseCodexModels('{'), []);
});

test('Antigravity: `agy usage` rows become used percentages', () => {
  const text = [
    'Gemini Models\tWeekly Limit Remaining\t100%\t2026-12-23T03:40:40Z',
    'Gemini Models\tFive Hour Limit Remaining\t75%\t2026-12-16T17:02:08Z',
    'Claude and GPT models\tWeekly Limit Remaining\t40%\t',
    'garbage line',
  ].join('\r\n');
  assert.deepEqual(parseAgyUsage(text), [
    { label: 'Gemini · week', usedPercent: 0, resetsAt: Date.parse('2026-12-23T03:40:40Z') },
    { label: 'Gemini · 5 hours', usedPercent: 25, resetsAt: Date.parse('2026-12-16T17:02:08Z') },
    { label: 'Claude and GPT · week', usedPercent: 60, resetsAt: undefined },
  ]);
});

test('Antigravity: remote-control status and models', () => {
  assert.deepEqual(parseAgyRemote('Daemon status: not registered\nInstance name: not assigned yet; the daemon generates one on its first start.'), {
    state: 'off',
    detail: 'not registered',
    instance: undefined,
  });
  assert.equal(parseAgyRemote('Daemon status: running\nInstance name: devbox-swift-falcon').state, 'on');
  assert.equal(parseAgyRemote('Daemon status: running\nInstance name: devbox-swift-falcon').instance, 'devbox-swift-falcon');
  assert.equal(parseAgyRemote('Daemon status: running\nInstance name: devbox-swift-falcon (find it at https://antigravity.google.com)').instance, 'devbox-swift-falcon');
  assert.equal(parseAgyRemote('Daemon status: sign-in required').state, 'error');
  assert.equal(parseAgyRemote('Daemon status: starting').state, 'starting');
  assert.equal(parseAgyRemote('Daemon status: something new').state, 'unknown');
  assert.equal(parseAgyRemote('').state, 'unknown');
  assert.deepEqual(parseAgyModels('Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\nbad line\n'), [{ id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }]);
});

test('opencode: credentials, service address and the one-time link', () => {
  assert.deepEqual(parseOpencodeAuth('OpenCode Go  OpenCode Go 2               stored\nOpenCode Go  OpenCode Go                 stored\n'), {
    signedIn: true,
    plan: 'OpenCode Go',
  });
  assert.deepEqual(parseOpencodeAuth('No credentials stored'), { signedIn: false });
  assert.deepEqual(parseOpencodeService('http://127.0.0.1:28894\n'), { url: 'http://127.0.0.1:28894', port: 28894 });
  assert.deepEqual(parseOpencodeService('not running'), {});
  const pair = '\n  Open a link to connect. Links work once and expire in 5 minutes.\n\n  https://pc.tail1.ts.net:8443/auth/connect/AbC-123_x\n';
  assert.equal(parseOpencodePair(pair), 'https://pc.tail1.ts.net:8443/auth/connect/AbC-123_x');
  assert.equal(parseOpencodePair('nothing'), undefined);
});

test('launch commands: model and remote control flags per agent', () => {
  assert.deepEqual(launchCommand('claude.exe', { agent: 'claude', model: 'sonnet', remote: true }), ['claude.exe', '--model', 'sonnet', '--remote-control']);
  assert.deepEqual(launchCommand('claude.exe', { agent: 'claude', remote: false }), ['claude.exe']);
  assert.deepEqual(launchCommand('codex.exe', { agent: 'codex', model: ' gpt-x ', remote: true }), ['codex.exe', '-m', 'gpt-x']);
  assert.deepEqual(launchCommand('codex.exe', { agent: 'codex', remote: false }), ['codex.exe', '--no-daemon']);
  assert.deepEqual(launchCommand('agy.exe', { agent: 'antigravity', model: 'gemini', remote: true }), ['agy.exe', '--model', 'gemini', '--remote-control']);
  assert.deepEqual(launchCommand('opencode.exe', { agent: 'opencode', model: 'ignored', remote: true }), ['opencode.exe']);
});

const proc = (name: string, cmd: string, extra: Partial<ProcInfo> = {}): ProcInfo => ({ pid: 10, ppid: 1, name, cmd, exe: `C:\\bin\\${name}`, ...extra });

test('which processes are sessions: not servers, one-off commands, or app-internal copies', () => {
  const { codex, antigravity, opencode } = AGENTS;
  assert.equal(isSessionProcess(codex, proc('codex.exe', 'codex.exe')), true);
  assert.equal(isSessionProcess(codex, proc('codex.exe', 'codex.exe -m gpt-x "fix the bug"')), true);
  assert.equal(isSessionProcess(codex, proc('codex.exe', 'codex.exe resume --last')), true);
  assert.equal(isSessionProcess(codex, proc('codex.exe', 'codex.exe exec "run tests"')), true);
  assert.equal(isSessionProcess(codex, proc('codex.exe', 'codex.exe -c model="o3" app-server proxy')), false);
  assert.equal(isSessionProcess(codex, proc('codex.exe', 'codex.exe app-server')), false);
  assert.equal(isSessionProcess(codex, proc('codex.exe', 'codex.exe remote-control start')), false);
  assert.equal(isSessionProcess(codex, proc('codex.exe', 'codex.exe --version')), false);
  assert.equal(isSessionProcess(codex, proc('codex.exe', 'codex.exe', { exe: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1\\codex.exe' })), false);
  assert.equal(isSessionProcess(codex, proc('claude.exe', 'claude.exe')), false);

  assert.equal(isSessionProcess(antigravity, proc('agy.exe', 'agy.exe --remote-control --model gemini')), true);
  assert.equal(isSessionProcess(antigravity, proc('agy.exe', 'agy.exe -p "hi"')), true);
  assert.equal(isSessionProcess(antigravity, proc('agy.exe', 'agy.exe usage')), false);
  assert.equal(isSessionProcess(antigravity, proc('agy.exe', 'agy.exe remote-control status')), false);
  assert.equal(isSessionProcess(antigravity, proc('agy.exe', 'agy.exe --model x models')), false);

  assert.equal(isSessionProcess(opencode, proc('opencode.exe', 'opencode.exe')), true);
  assert.equal(isSessionProcess(opencode, proc('opencode.exe', 'opencode.exe D:\\work')), true);
  assert.equal(isSessionProcess(opencode, proc('opencode.exe', 'opencode.exe serve --service')), false);
  assert.equal(isSessionProcess(opencode, proc('opencode.exe', 'opencode.exe auth list')), false);
  assert.equal(isSessionProcess(opencode, proc('opencode.exe', 'opencode.exe --server http://x pair')), false);
});

test('firstWord skips flags and the values of flags that take one', () => {
  const vf = new Set(['-m', '--model']);
  assert.equal(firstWord(['-m', 'app-server', 'go'], vf), 'go');
  assert.equal(firstWord(['--model=x', 'Resume'], vf), 'resume');
  assert.equal(firstWord(['--yolo'], vf), undefined);
});

test('Codex trusted folders from config.toml', () => {
  const toml = [
    'model = "gpt-x"',
    "[projects.'C:\\Users\\me\\Desktop\\app']",
    'trust_level = "trusted"',
    '',
    '[projects."D:\\\\quoted \\"name\\""]',
    "trust_level = 'trusted'",
    "[projects.'D:\\untrusted']",
    'trust_level = "untrusted"',
    '[other]',
    'trust_level = "trusted"',
  ].join('\n');
  assert.deepEqual(codexTrusted(toml), ['C:\\Users\\me\\Desktop\\app', 'D:\\quoted "name"']);
});

test('tailscale serve status: HTTPS port -> local target', () => {
  const json = JSON.stringify({
    TCP: { '443': { HTTPS: true }, '8443': { HTTPS: true } },
    Web: {
      'pc.tail1.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:7420' } } },
      'pc.tail1.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:28894' } } },
      'pc.tail1.ts.net:10000': { Handlers: { '/files': { Path: 'C:\\x' } } },
    },
  });
  assert.deepEqual(parseServeProxies(json), { '443': 'http://127.0.0.1:7420', '8443': 'http://127.0.0.1:28894' });
  assert.deepEqual(parseServeProxies('{}'), {});
  assert.deepEqual(parseServeProxies('No serve config'), {});
  assert.equal(isLocalPort('http://127.0.0.1:7420', 7420), true);
  assert.equal(isLocalPort('localhost:7420/', 7420), true);
  assert.equal(isLocalPort('http://127.0.0.1:74200', 7420), false);
});
