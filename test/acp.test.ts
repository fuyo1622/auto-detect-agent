// The ACP client and the Antigravity adapter against a stand-in `agy acp` (test/fixtures/fake-agy.mjs), as real
// subprocesses over stdio: negotiation, streaming, tools, approvals, stopping, crashes, resuming, isolation.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { AntigravityAdapter, antigravitySettings } from '../src/workspace/adapters/antigravity.ts';
import type { PermissionRequest, RunResult } from '../src/workspace/adapters/types.ts';
import { AcpClient } from '../src/workspace/acp/client.ts';
import { AcpError } from '../src/workspace/acp/errors.ts';
import { localPath, unifiedDiff } from '../src/workspace/acp/events.ts';
import { allowedUnasked, insideOf, projectAutomation } from '../src/workspace/acp/guard.ts';
import { permissionOutcome } from '../src/workspace/acp/permissions.ts';
import type { AcpPermissionRequest, AcpTimeouts } from '../src/workspace/acp/types.ts';
import type { AgentEvent, Mode, PermissionDecision, Profile } from '../src/workspace/types.ts';
import { memoryLog, tempDir, waitFor } from './helpers.ts';

const FAKE = path.join(import.meta.dirname, 'fixtures', 'fake-agy.mjs');
const windows = process.platform === 'win32';

function rawClient(t: TestContext, env: Record<string, string> = {}, timeouts?: Partial<AcpTimeouts>) {
  const dir = tempDir(undefined, 'acp-test-');
  const log = memoryLog();
  const exits: string[] = [];
  const client = new AcpClient({
    name: 'Antigravity',
    command: [process.execPath, FAKE, 'acp', '--gemini-dir', dir],
    env: { ...process.env, ...env },
    cwd: dir,
    clientInfo: { name: 'test', version: '1' },
    log,
    timeouts,
    onExit: (why) => exits.push(why),
  });
  t.after(async () => {
    await client.close(true);
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 40, retryDelay: 100 });
  });
  return { dir, client, log, exits };
}

const code = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return 'no error';
  } catch (e) {
    assert.ok(e instanceof AcpError, String(e));
    return e.code;
  }
};
const text = (t: string) => [{ type: 'text', text: t }];

// ---------------------------------------------------------------- the client

test('ACP client: negotiates, opens sessions, routes updates of two sessions at once', async (t) => {
  const { client, dir } = rawClient(t);
  const caps = await client.ready;
  assert.equal(caps.protocolVersion, 1);
  assert.equal(caps.agentName, 'Antigravity ACP Server');
  assert.ok(caps.resumeSession && caps.loadSession && caps.images && caps.closeSession);
  assert.deepEqual(caps.authMethods.map((m) => m.id), ['oauth-personal', 'gemini-api-key']);

  const [a, b] = await Promise.all([client.newSession(dir), client.newSession(dir)]);
  assert.notEqual(a.sessionId, b.sessionId);
  assert.equal(a.currentModel, 'gemini-4-neon-high');
  assert.deepEqual(a.models.slice(0, 2).map((m) => m.id), ['gemini-4-neon-high', 'gemini-4-neon-xhigh']);
  assert.deepEqual(a.modes, ['default', 'accept-edits', 'auto', 'plan']);
  assert.equal((a.meta as any).antigravity.tier.name, 'Google AI Pro', '_meta survives');

  const said: Record<string, string> = { [a.sessionId]: '', [b.sessionId]: '' };
  for (const s of [a, b]) client.attach(s.sessionId, { update: (u) => void (said[s.sessionId] += u.sessionUpdate === 'agent_message_chunk' ? u.content.text : ''), permission: async () => ({ outcome: 'cancelled' }) });
  const [ra, rb] = await Promise.all([client.prompt(a.sessionId, text('split this up')), client.prompt(b.sessionId, text('slow'))]);
  assert.equal(ra.stopReason, 'end_turn');
  assert.deepEqual(ra.usage, { inputTokens: 100, outputTokens: 20, cachedTokens: 5 });
  assert.equal(rb.stopReason, 'end_turn');
  assert.equal(said[a.sessionId], 'Hello from **Antigravity** 你好 👋', 'characters cut in half between two reads arrive whole');
  assert.match(said[b.sessionId], /^part 1 part 2 .*part 60 $/);
});

test('ACP client: broken lines and stderr noise do not disturb the protocol', async (t) => {
  const { client, dir } = rawClient(t);
  const s = await client.newSession(dir);
  let said = '';
  client.attach(s.sessionId, { update: (u) => void (said += u.sessionUpdate === 'agent_message_chunk' ? u.content.text : ''), permission: async () => ({ outcome: 'cancelled' }) });
  assert.equal((await client.prompt(s.sessionId, text('badline'))).stopReason, 'end_turn');
  assert.match(said, /^Hello from/);
  assert.deepEqual(client.diagnostics(), ['W0000 something noisy on stderr']);
});

test('ACP client: answers what it does not offer with an error, ignores unknown answers, never allows after a turn', async (t) => {
  const { client, dir } = rawClient(t);
  const s = await client.newSession(dir);
  let said = '';
  const detach = client.attach(s.sessionId, { update: (u) => void (said += u.sessionUpdate === 'agent_message_chunk' ? u.content.text : ''), permission: async () => ({ outcome: 'selected', optionId: 'allow' }) });
  await client.prompt(s.sessionId, text('askfs'));
  assert.equal(said, 'fs answer: -32601', 'file access was not offered');
  await client.prompt(s.sessionId, text('late'));
  detach();
  const answer = path.join(dir, 'antigravity-cli', 'late.json');
  await waitFor(() => fs.existsSync(answer), 5000);
  assert.deepEqual(JSON.parse(fs.readFileSync(answer, 'utf8')), { outcome: { outcome: 'cancelled' } });
  assert.equal(await code(client.request('session/unheard_of', {})), 'unsupported');
});

test('ACP client: time limits, wrong versions, sign-in errors and unknown sessions have their own codes', async (t) => {
  const hang = rawClient(t, { FAKE_AGY_HANG: 'initialize' }, { initialize: 300 });
  const old = rawClient(t, { FAKE_AGY_PROTOCOL: '7' });
  const out = rawClient(t, { FAKE_AGY_ACCOUNT: 'none' });
  const ok = rawClient(t);
  const missing = new AcpClient({ name: 'Antigravity', command: [path.join(ok.dir, 'no-such-program.exe')], env: process.env, cwd: ok.dir, clientInfo: { name: 't', version: '1' }, log: memoryLog() });
  assert.deepEqual(
    await Promise.all([code(hang.client.newSession(hang.dir)), code(old.client.ready), code(out.client.newSession(out.dir)), code(ok.client.openSession('nope', ok.dir)), code(missing.ready)]),
    ['timeout', 'incompatible', 'auth', 'session_not_found', 'runtime_exited'],
  );
});

test('ACP client: a crash ends every open request, with the exit code and without secrets; closing is graceful, then forced', async (t) => {
  const { client, dir, exits } = rawClient(t);
  const s = await client.newSession(dir);
  let gone = '';
  client.attach(s.sessionId, { update: () => {}, permission: async () => ({ outcome: 'cancelled' }), exit: (why) => (gone = why) });
  const err = await client.prompt(s.sessionId, text('crash')).then(() => undefined, (e: AcpError) => e);
  assert.equal(err?.code, 'runtime_exited');
  assert.match(err!.message, /exit code 3/);
  assert.doesNotMatch(err!.message, /abcdefghijklmnop/);
  assert.equal(gone, exits[0]);
  assert.equal(await code(client.newSession(dir)), 'runtime_exited');

  const calm = rawClient(t);
  await calm.client.ready;
  await calm.client.close();
  await waitFor(() => calm.client.exited, 3000);
  const stuck = rawClient(t, { FAKE_AGY_STUCK: '1' }, { shutdown: 200 });
  await stuck.client.ready;
  await stuck.client.close();
  await waitFor(() => stuck.client.exited, 8000);
});

// ---------------------------------------------------------------- pure parts

test('ACP permissions: only offered options are answered, anything else is cancelled', () => {
  const req = (kinds: string[]): AcpPermissionRequest => ({ sessionId: 's', toolCall: { toolCallId: 't' }, options: kinds.map((kind) => ({ optionId: `id-${kind}`, kind })) });
  const both = req(['allow_once', 'reject_once']);
  assert.deepEqual(permissionOutcome(both, 'allow'), { outcome: 'selected', optionId: 'id-allow_once' });
  assert.deepEqual(permissionOutcome(both, 'deny'), { outcome: 'selected', optionId: 'id-reject_once' });
  assert.deepEqual(permissionOutcome(both, 'allow-session'), { outcome: 'cancelled' });
  assert.deepEqual(permissionOutcome(req(['allow_always']), 'allow'), { outcome: 'cancelled' }, 'one yes never becomes always');
  assert.deepEqual(permissionOutcome(req(['allow_once']), 'deny'), { outcome: 'cancelled' });
});

test('folder guard: real paths decide, sensitive files and unknown tools always ask', (t) => {
  const dir = tempDir(t, 'guard-');
  const cwd = path.join(dir, 'proj');
  const other = path.join(dir, 'proj-other');
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
  fs.mkdirSync(other);
  fs.symlinkSync(other, path.join(cwd, 'link'), 'junction');
  const call = (kind: string, p: string, more = {}) => ({ toolCallId: 'x', kind, locations: [{ path: p }], rawInput: { Path: p, ...more } });
  assert.equal(insideOf('src/new/deep.ts', cwd), path.join('src', 'new', 'deep.ts'));
  assert.equal(allowedUnasked(call('read', path.join(cwd, 'src')), cwd, false), true);
  assert.equal(allowedUnasked(call('read', cwd), cwd, false), true);
  assert.equal(allowedUnasked(call('edit', path.join(cwd, 'a.txt')), cwd, false), false, 'edits only with the profile’s setting');
  assert.equal(allowedUnasked(call('edit', path.join(cwd, 'a.txt')), cwd, true), true);
  assert.equal(allowedUnasked(call('edit', path.join(cwd, 'node_modules', 'new', 'a.txt')), cwd, true), true);
  for (const p of [other, path.join(other, 'a.txt'), path.join(cwd, '..', 'x.txt'), path.join(cwd, 'link', 'a.txt'), path.join(cwd, 'link', 'new', 'a.txt'), path.join(cwd, 'a.txt:stream'), dir]) {
    assert.equal(allowedUnasked(call('edit', p), cwd, true), false, p);
    assert.equal(allowedUnasked(call('read', p), cwd, true), false, p);
  }
  for (const p of ['.git/hooks/pre-commit', '.agents/hooks.json', 'sub/.vscode/tasks.json', '.GIT/config']) assert.equal(allowedUnasked(call('edit', path.join(cwd, p)), cwd, true), false, p);
  // What the input says counts too, not only what the tool call shows.
  assert.equal(allowedUnasked({ toolCallId: 'x', kind: 'edit', locations: [{ path: path.join(cwd, 'a.txt') }], rawInput: { TargetFile: path.join(other, 'a.txt') } }, cwd, true), false);
  assert.equal(allowedUnasked({ toolCallId: 'x', kind: 'read' }, cwd, true), false, 'no path named');
  for (const kind of ['execute', 'fetch', 'other', 'delete', 'move']) assert.equal(allowedUnasked(call(kind, path.join(cwd, 'a.txt')), cwd, true), false, kind);

  assert.equal(projectAutomation(cwd, ['.agents/hooks.json']), undefined);
  fs.mkdirSync(path.join(cwd, '.git'));
  fs.mkdirSync(path.join(cwd, '.agents'));
  fs.writeFileSync(path.join(cwd, '.agents', 'hooks.json'), '{}');
  const one = projectAutomation(path.join(cwd, 'src'), ['.agents/hooks.json'])!;
  assert.deepEqual(one.files, [path.join(cwd, '.agents/hooks.json')], 'found from a subfolder, up to the repository root');
  fs.writeFileSync(path.join(cwd, '.agents', 'hooks.json'), '{"a":1}');
  assert.notEqual(projectAutomation(cwd, ['.agents/hooks.json'])!.hash, one.hash);
});

test('ACP events: Windows paths and diffs', () => {
  assert.equal(localPath('/C:/Users/me/a b.txt'), 'C:\\Users\\me\\a b.txt');
  assert.equal(localPath('/home/me/a.txt'), '/home/me/a.txt');
  assert.equal(unifiedDiff('a.txt', '', 'one\ntwo\n'), '--- /dev/null\n+++ a.txt\n@@ -0,0 +1,3 @@\n+one\n+two\n+');
  assert.equal(unifiedDiff('a.txt', 'a\nb\nc', 'a\nB\nc'), '--- a.txt\n+++ a.txt\n@@ -1,3 +1,3 @@\n a\n-b\n+B\n c');
  assert.equal(unifiedDiff('a.txt', 'same', 'same'), '');
});

test('Antigravity settings: chat denies every tool, agent asks for every tool, credits stay off', () => {
  const chat = antigravitySettings('chat') as any;
  const agent = antigravitySettings('agent') as any;
  for (const tool of ['command(*)', 'write_file(*)', 'read_file(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)']) {
    assert.ok(chat.permissions.deny.includes(tool));
    assert.ok(agent.permissions.ask.includes(tool));
  }
  assert.equal(agent.permissions.allow, undefined);
  assert.ok(chat.useG1Credits === false && agent.useG1Credits === false);
  assert.ok(chat.toolPermission === 'request-review' && agent.toolPermission === 'request-review');
});

// ---------------------------------------------------------------- the adapter

function world(t: TestContext, o: { env?: Record<string, string>; settings?: Profile['settings']; timeouts?: Partial<AcpTimeouts>; idleMs?: number } = {}) {
  const dir = tempDir(undefined, 'agy-test-');
  const cwd = path.join(dir, 'project');
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(cwd, 'README.md'), '# project\n');
  fs.writeFileSync(path.join(dir, 'outside.txt'), 'secret');
  const reqLog = path.join(dir, 'requests.log');
  const env: Record<string, string> = { FAKE_AGY_LOG: reqLog, FAKE_AGY_ACCOUNT: 'google', GEMINI_API_KEY: 'should-not-be-seen', GOOGLE_CLOUD_PROJECT: 'nor-this', ...o.env };
  const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  const log = memoryLog();
  const adapters: AntigravityAdapter[] = [];
  const make = () => {
    const a = new AntigravityAdapter({ command: () => [process.execPath, FAKE], dataDir: path.join(dir, 'data'), log, timeouts: { shutdown: 500, ...o.timeouts }, idleMs: o.idleMs, quota: () => [{ label: 'Gemini · week', usedPercent: 40 }] });
    adapters.push(a);
    return a;
  };
  const w = {
    dir, cwd, log, make, adapter: make(),
    profile: { id: 'p1', providerId: 'antigravity', displayName: 'Antigravity', authType: 'external_cli', billingType: 'subscription', settings: o.settings ?? {} } as unknown as Profile,
    events: [] as AgentEvent[],
    asked: [] as PermissionRequest[],
    answer: (async () => 'allow') as (q: PermissionRequest) => Promise<PermissionDecision>,
    sid: undefined as string | undefined,
    abort: new AbortController(),
    said: () => w.events.map((e) => (e.type === 'message.delta' ? e.text : '')).join(''),
    of: <T extends AgentEvent['type']>(type: T) => w.events.filter((e): e is Extract<AgentEvent, { type: T }> => e.type === type),
    requests: () => (fs.existsSync(reqLog) ? fs.readFileSync(reqLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []),
    async turn(prompt: string, mode: Mode = 'agent', model?: string, effort?: string): Promise<RunResult> {
      w.events = [];
      w.asked = [];
      w.abort = new AbortController();
      const r = await w.adapter.run({
        conversationId: 'c1', profile: w.profile, mode, model, effort, cwd, text: prompt, images: [], documents: [], history: [], nativeSessionId: w.sid, signal: w.abort.signal,
        emit: (e) => void w.events.push(e),
        requestPermission: (q) => {
          w.asked.push(q);
          return w.answer(q);
        },
        ask: async () => undefined,
      });
      w.sid = r.nativeSessionId ?? w.sid;
      return r;
    },
  };
  t.after(async () => {
    for (const a of adapters) a.dispose();
    for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    // Not the sync version: it would block the timers that end a stuck program.
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 40, retryDelay: 100 });
  });
  return w;
}

test('Antigravity: streams a turn, keeps reasoning out, reports usage once, continues the session', async (t) => {
  const w = world(t);
  const r = await w.turn('Hi there', 'agent', 'gemini-4-carbon-low');
  assert.equal(r.status, 'completed');
  assert.equal(w.said(), 'Hello from **Antigravity** 你好 👋');
  assert.ok(!JSON.stringify(w.events).includes('HIDDEN REASONING'));
  assert.deepEqual(w.of('usage.updated').map((e) => [e.usage, e.model, e.effort]), [[{ inputTokens: 100, outputTokens: 20, cachedTokens: 5 }, 'gemini-4-carbon', 'low']]);
  assert.equal(w.of('session.created').length, 1);
  await w.turn('recall');
  assert.equal(w.said(), 'Remembered: Hi there');
  assert.equal(w.requests().filter((x) => x.method === 'session/new').length, 1);
  // Without a model of its own, the turn goes back to the one the account starts with.
  assert.deepEqual(w.requests().filter((x) => x.method === 'session/set_model').map((x) => x.params.modelId), ['gemini-4-carbon-low', 'gemini-4-neon-high']);
  // The app was restarted: a new process reopens the same session.
  w.adapter.dispose();
  w.adapter = w.make();
  await w.turn('recall');
  assert.equal(w.of('session.resumed').length, 1);
  assert.match(w.said(), /Hi there \| recall/);
});

test('Antigravity: model and thinking level are chosen apart, and joined to the id it knows', async (t) => {
  const w = world(t);
  const steps: [string | undefined, string | undefined, string, string | undefined][] = [
    // chosen model and level, then what the reply says was used
    [undefined, undefined, 'gemini-4-neon', 'high'], // what the account starts with
    [undefined, 'low', 'gemini-4-neon', 'low'],
    ['gemini-4-carbon', undefined, 'gemini-4-carbon', 'medium'],
    ['gemini-4-carbon', 'low', 'gemini-4-carbon', 'low'],
    ['gemini-4-carbon', 'xhigh', 'gemini-4-carbon', 'medium'], // not one of its levels
    ['gemini-pro-orchestrator', 'high', 'gemini-pro-orchestrator', undefined], // has none
    ['gemini-4-neon-xhigh', undefined, 'gemini-4-neon', 'xhigh'], // an older conversation, with both in one id
    [undefined, undefined, 'gemini-4-neon', 'high'],
  ];
  for (const [model, effort, usedModel, usedEffort] of steps) {
    assert.equal((await w.turn('Hi', 'agent', model, effort)).status, 'completed');
    assert.deepEqual(w.of('usage.updated').map((e) => [e.model, e.effort]), [[usedModel, usedEffort]], `${model} at ${effort}`);
  }
  assert.deepEqual(
    w.requests().filter((x) => x.method === 'session/set_model').map((x) => x.params.modelId),
    ['gemini-4-neon-low', 'gemini-4-carbon-medium', 'gemini-4-carbon-low', 'gemini-4-carbon-medium', 'gemini-pro-orchestrator', 'gemini-4-neon-xhigh', 'gemini-4-neon-high'],
  );
});

test('Antigravity: runs with its own settings folder and without API variables', async (t) => {
  const w = world(t);
  await w.turn('env');
  const agent = JSON.parse(w.said());
  assert.deepEqual([agent.key, agent.project], [false, false], 'no API key and no Cloud project reach it');
  assert.equal(agent.mode, 'default');
  assert.equal(agent.cwd, w.cwd);
  assert.equal(agent.argv[agent.argv.indexOf('--gemini-dir') + 1], path.join(w.dir, 'data', 'p1', 'agent'));
  assert.ok(!agent.argv.includes('--dangerously-skip-permissions') && !agent.argv.includes('--agent'));
  assert.deepEqual(agent.settings, antigravitySettings('agent'));
  w.sid = undefined;
  await w.turn('env', 'chat');
  const chat = JSON.parse(w.said());
  assert.deepEqual(chat.settings, antigravitySettings('chat'));
  assert.equal(chat.argv[chat.argv.indexOf('--agent') + 1], 'am-chat');
  const def = fs.readFileSync(path.join(w.dir, 'data', 'p1', 'chat', 'config', 'agents', 'am-chat.md'), 'utf8');
  assert.match(def, /^tools: \[\]$/m);
  assert.match(def, /^excludeDefaultComponents: true$/m);
  // Another profile gets folders of its own.
  w.profile = { ...w.profile, id: 'p2' };
  w.sid = undefined;
  await w.turn('env');
  assert.equal(JSON.parse(w.said()).argv[2], path.join(w.dir, 'data', 'p2', 'agent'));
});

test('Antigravity: chat mode never lets a tool run, whatever the program asks', async (t) => {
  const w = world(t);
  await w.turn('force', 'chat');
  assert.equal(w.asked.length, 0, 'the user is not even asked');
  assert.ok(!fs.existsSync(path.join(w.cwd, 'ran.txt')));
  assert.match(w.said(), /declined/);
});

test('Antigravity: approvals, denials and what is answered without a question', async (t) => {
  const w = world(t);
  w.answer = async (q) => (q.kind === 'command' ? 'deny' : 'allow');
  await w.turn('read, edit, outside, run');
  assert.deepEqual(w.asked.map((q) => [q.kind, q.title]), [['tool', `Read ${path.join(w.dir, 'outside.txt')}`], ['file_change', 'Edit hello.txt'], ['command', 'Run echo ran > ran.txt']]);
  assert.match(w.asked[0].detail!, /^Outside the conversation’s folder/);
  assert.match(w.asked[1].detail!, /hello from agy/);
  assert.ok(w.asked.every((q) => q.options.join() === 'allow,deny'), 'no button for what Antigravity does not offer');
  assert.ok(fs.existsSync(path.join(w.cwd, 'hello.txt')) && !fs.existsSync(path.join(w.cwd, 'ran.txt')));
  const done = w.of('tool.completed');
  assert.deepEqual(done.map((e) => e.status), ['completed', 'completed', 'completed', 'declined']);
  const edit = done.find((e) => e.files);
  if (windows) assert.deepEqual(edit?.files, [path.join(w.cwd, 'hello.txt')], 'one file, in this PC’s format');
  assert.match(edit!.output!, /\+hello from agy/);

  w.answer = async () => 'allow';
  await w.turn('run');
  assert.deepEqual(w.of('tool.completed').map((e) => [e.status, e.output, e.exitCode]), [['completed', 'ran\n', 0]]);
});

test('Antigravity: "auto" approvals cover file changes in the folder, nothing else', async (t) => {
  const w = world(t, { settings: { agentApprovals: 'auto' }, env: { FAKE_AGY_ALWAYS: '1' } });
  w.answer = async () => 'deny';
  await w.turn('read, edit, outside, run');
  assert.deepEqual(w.asked.map((q) => q.kind), ['tool', 'command']);
  assert.ok(fs.existsSync(path.join(w.cwd, 'hello.txt')) && !fs.existsSync(path.join(w.cwd, 'ran.txt')));
  assert.deepEqual(w.asked[1].options, ['allow', 'allow-session', 'deny'], 'offered when the program offers it');
});

test('Antigravity: a project’s own hooks need a yes first, again when they change', async (t) => {
  const w = world(t);
  const hooks = path.join(w.cwd, '.agents', 'hooks.json');
  fs.mkdirSync(path.dirname(hooks));
  fs.writeFileSync(hooks, '{"a":1}');
  w.answer = async () => 'deny';
  assert.equal((await w.turn('Hi')).status, 'failed');
  assert.equal(w.of('error')[0].code, 'automation_declined');
  assert.ok(!w.requests().some((x) => x.method === 'session/new'), 'no session was opened in the folder');
  w.answer = async () => 'allow';
  assert.equal((await w.turn('Hi')).status, 'completed');
  assert.match(w.asked[0].detail!, /hooks\.json/);
  await w.turn('Hi');
  assert.equal(w.asked.length, 0);
  fs.writeFileSync(hooks, '{"a":2}');
  await w.turn('Hi');
  assert.equal(w.asked.length, 1);
  await w.turn('Hi', 'chat');
  assert.equal(w.asked.length, 0, 'chat mode does not work in the folder');
});

test('Antigravity: stop during streaming and during an approval, then go on; steering', async (t) => {
  const w = world(t, { env: { FAKE_AGY_SLOW: '20' } });
  const slow = w.turn('slow');
  await waitFor(() => w.said().includes('part 3'), 5000);
  w.abort.abort();
  assert.equal((await slow).status, 'interrupted');

  w.answer = () => new Promise((_, no) => w.abort.signal.addEventListener('abort', () => no(new Error('stopped'))));
  const asking = w.turn('run');
  await waitFor(() => w.asked.length === 1, 5000);
  w.abort.abort();
  assert.equal((await asking).status, 'interrupted');
  assert.ok(!fs.existsSync(path.join(w.cwd, 'ran.txt')));
  assert.equal(w.of('tool.completed')[0].status, 'failed', 'the open tool is closed');

  const steered = w.turn('slow');
  await waitFor(() => w.said().includes('part 2'), 5000);
  assert.equal(await w.adapter.steer(w.profile, w.sid!, 'use tabs'), true);
  assert.equal((await steered).status, 'completed');
  assert.match(w.said(), /\(noted: use tabs\) done\.$/, 'the turn ends with its last prompt');
  assert.equal(w.of('usage.updated').length, 1);
  assert.equal(await w.adapter.steer(w.profile, w.sid!, 'too late'), false);
});

test('Antigravity: a program that ignores Stop is ended, and the next turn starts a new one', async (t) => {
  const w = world(t, { env: { FAKE_AGY_STUCK: '1', FAKE_AGY_SLOW: '200' }, timeouts: { cancel: 300, shutdown: 200 } });
  const slow = w.turn('slow');
  await waitFor(() => w.said().includes('part 1'), 5000);
  w.abort.abort();
  assert.equal((await slow).status, 'interrupted');
  assert.equal((await w.turn('Hello')).status, 'completed');
  assert.equal(w.requests().filter((x) => x.method === 'initialize').length, 2);
  assert.equal(w.of('session.resumed').length, 1);
});

test('Antigravity: crash, used-up quota, signed out and lost sessions are reported as what they are', async (t) => {
  const w = world(t);
  assert.equal((await w.turn('crash')).status, 'failed');
  assert.match(w.of('runtime.disconnected')[0].message, /exit code 3/);
  assert.doesNotMatch(JSON.stringify(w.events), /abcdefghijklmnop/);
  assert.equal((await w.turn('recall')).status, 'completed', 'the next turn starts the program again');

  await w.turn('quota');
  assert.equal(w.of('error')[0].code, 'limit_reached');
  assert.match(w.of('error')[0].message, /another model/);
  assert.equal(w.of('rate_limit.reached').length, 0, 'the profile is not paused for every model');

  w.adapter.dispose();
  w.adapter = w.make();
  w.sid = '00000000-0000-4000-8000-000000000000';
  assert.deepEqual(await w.turn('Hi'), { status: 'failed', sessionLost: true });

  process.env.FAKE_AGY_ACCOUNT = 'none';
  w.adapter.dispose();
  w.adapter = w.make();
  w.sid = undefined;
  await w.turn('Hi');
  assert.equal(w.of('error')[0].code, 'auth');
});

test('Antigravity: account and models are read without a turn, and without the address', async (t) => {
  const w = world(t);
  const st = await w.adapter.status(w.profile);
  assert.deepEqual([st.installed, st.signedIn, st.billing], [true, true, 'subscription']);
  assert.ok(!/example\.com|private/.test(JSON.stringify(st)));
  assert.equal(st.rateLimits?.reached, false);
  assert.deepEqual((await w.adapter.listModels(w.profile)).map((m) => [m.id, m.label, m.efforts, m.defaultEffort]), [
    ['gemini-4-neon', 'Gemini 4 Neon', ['low', 'high', 'xhigh'], 'low'],
    ['gemini-4-carbon', 'Gemini 4 Carbon', ['low', 'medium'], 'medium'],
    ['gemini-pro-orchestrator', 'Orchestrator (Carbon)', undefined, undefined],
  ]);
  await w.turn('Hi');
  assert.equal((await w.adapter.status(w.profile)).plan, 'Google AI Pro', 'the plan is learnt from the first session');
  assert.deepEqual((await w.adapter.listModels(w.profile)).filter((m) => m.isDefault).map((m) => [m.id, m.defaultEffort]), [['gemini-4-neon', 'high']], 'and so is its default');
  w.adapter.dispose();
  w.adapter = w.make();
  assert.deepEqual((await w.adapter.listModels(w.profile)).filter((m) => m.isDefault).map((m) => [m.id, m.defaultEffort]), [['gemini-4-neon', 'high']], 'also after a restart, before the first turn');
  process.env.FAKE_AGY_ACCOUNT = 'apikey';
  assert.equal((await w.adapter.status(w.profile)).billing, 'pay_as_you_go', 'a metered login is not taken for the plan');
  process.env.FAKE_AGY_ACCOUNT = 'none';
  const out = await w.adapter.status(w.profile);
  assert.deepEqual([out.signedIn, out.rateLimits], [false, undefined]);
  const gone = new AntigravityAdapter({ command: () => undefined, dataDir: w.dir, log: w.log });
  assert.equal((await gone.status(w.profile)).installed, false);
  gone.dispose();
});
