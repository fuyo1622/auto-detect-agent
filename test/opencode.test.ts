// The opencode adapter against a stand-in `opencode acp` (test/fixtures/fake-opencode.mjs) that follows the permission
// rules it is given: what it is started with, approvals, questions, models that cost money, sessions and their folders.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { parseOpencodeAuth } from '../src/agents/parse.ts';
import { allowedUnasked } from '../src/workspace/acp/guard.ts';
import { isNativeId } from '../src/workspace/adapters/local.ts';
import { OpencodeAdapter, opencodeBilling, opencodeConfig, projectInstructions, questionForm, searchesInside } from '../src/workspace/adapters/opencode.ts';
import type { AskRequest, PermissionRequest, RunInput, RunResult } from '../src/workspace/adapters/types.ts';
import type { AcpTimeouts } from '../src/workspace/acp/types.ts';
import type { AgentEvent, Mode, PermissionDecision, Profile } from '../src/workspace/types.ts';
import { memoryLog, tempDir, waitFor } from './helpers.ts';

const FAKE = path.join(import.meta.dirname, 'fixtures', 'fake-opencode.mjs');
const GO = 'opencode-go/glm-6';
const FREE = 'opencode/hy4-flash-free';

interface World {
  dir: string;
  cwd: string;
  profile: Profile;
  adapter: OpencodeAdapter;
  make(): OpencodeAdapter;
  sid: string | undefined;
  events: AgentEvent[];
  asked: PermissionRequest[];
  questions: AskRequest[];
  answer: (q: PermissionRequest) => Promise<PermissionDecision>;
  reply: (q: AskRequest) => Promise<string[][] | undefined>;
  abort: AbortController;
  turn(text: string, mode?: Mode, more?: Partial<RunInput>): Promise<RunResult>;
  said(): string;
  of<K extends AgentEvent['type']>(type: K): Extract<AgentEvent, { type: K }>[];
  requests(): any[];
}

function world(t: TestContext, opts: { settings?: Profile['settings']; env?: Record<string, string>; timeouts?: Partial<AcpTimeouts>; isolated?: boolean } = {}): World {
  const dir = tempDir(undefined, 'opencode-test-');
  const cwd = path.join(dir, 'project');
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(cwd, 'README.md'), 'A readme.');
  fs.writeFileSync(path.join(dir, 'outside.txt'), 'secret');
  const logFile = path.join(dir, 'requests.jsonl');
  const env: Record<string, string> = { FAKE_OPENCODE_LOG: logFile, OPENAI_API_KEY: 'x', OPENROUTER_API_KEY: 'x', FAKE_OPENCODE_ACCOUNT: 'go', ...opts.env };
  const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  const make = () => new OpencodeAdapter({ command: () => [process.execPath, FAKE], dataDir: path.join(dir, 'data'), log: memoryLog(), timeouts: opts.timeouts });
  const w: World = {
    dir, cwd, make, adapter: make(), sid: undefined, events: [], asked: [], questions: [], abort: new AbortController(),
    profile: { id: 'p1', providerId: 'opencode', displayName: 'opencode', billingType: 'subscription', authType: 'external_cli', enabled: true, settings: opts.settings ?? {}, ...(opts.isolated ? { configDir: path.join(dir, 'own') } : {}) } as unknown as Profile,
    answer: async () => 'allow',
    reply: async () => undefined,
    async turn(text, mode = 'agent', more = {}) {
      w.events = [];
      w.asked = [];
      w.questions = [];
      w.abort = new AbortController();
      const r = await w.adapter.run({
        conversationId: 'c1', profile: w.profile, mode, model: GO, cwd, text, images: [], documents: [], history: [], nativeSessionId: w.sid, signal: w.abort.signal,
        emit: (e) => {
          w.events.push(e);
          if (e.type === 'session.created' || e.type === 'session.resumed') w.sid = e.nativeSessionId;
        },
        requestPermission: (q) => {
          w.asked.push(q);
          return w.answer(q);
        },
        ask: (q) => {
          w.questions.push(q);
          return w.reply(q);
        },
        ...more,
      } as RunInput);
      return r;
    },
    said: () => w.events.map((e) => (e.type === 'message.delta' ? e.text : '')).join(''),
    of: (type) => w.events.filter((e) => e.type === type) as any,
    requests: () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []),
  };
  t.after(async () => {
    w.adapter.dispose();
    for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 40, retryDelay: 100 });
  });
  return w;
}
const methods = (w: World, m: string) => w.requests().filter((x) => x.method === m);

// ---------------------------------------------------------------- pure parts

test('opencode: which models are part of a plan, free, on this PC, or may cost money', () => {
  const kinds = ['opencode-go/glm-6', 'github-copilot/x', 'opencode/big-pickle', 'opencode/hy4-flash-free', 'opencode/gpt-6', 'openai/gpt-6', 'ollama/qwen3:8b', 'openrouter/a/b-free', 'anything'].map(opencodeBilling);
  assert.deepEqual(kinds, ['plan', 'plan', 'free', 'free', 'metered', 'metered', 'local', 'metered', 'metered']);
});

test('opencode: searches count as inside the folder only without a way out of it', () => {
  const call = (name: string, rawInput: unknown) => ({ toolCallId: 'x', name, kind: 'search', rawInput }) as any;
  const inside = (name: string, i: unknown) => searchesInside(call(name, i));
  assert.ok(inside('glob', { pattern: '**/*.ts' }) && inside('grep', { pattern: 'a..b|/x', include: '*.ts' }));
  for (const p of ['../*', 'a/../../b', '/etc/*', '\\\\server\\x', 'C:\\*', '~/x']) assert.ok(!inside('glob', { pattern: p }), p);
  assert.ok(!inside('grep', { pattern: 'x', include: '../*' }) && !inside('glob', { pattern: '*', path: 'C:\\' }) && !inside('glob', { pattern: ['*'] }) && !inside('webfetch', {}));
});

test('opencode: its own settings files are never changed without a question', () => {
  const dir = tempDir(undefined, 'opencode-guard-');
  const edit = (f: string) => allowedUnasked({ toolCallId: 'x', kind: 'edit', name: 'edit', locations: [{ path: path.join(dir, f) }] } as any, dir, true);
  assert.deepEqual(['a.txt', 'opencode.json', 'OpenCode.jsonc', '.opencode/plugins/x.js'].map(edit), [true, false, false, false]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('opencode: instructions are taken from the folder up to its repository, and from nowhere above', () => {
  const dir = tempDir(undefined, 'opencode-instr-');
  const deep = path.join(dir, 'repo', 'a', 'b');
  fs.mkdirSync(deep, { recursive: true });
  for (const f of ['AGENTS.md', 'repo/AGENTS.md', 'repo/a/CLAUDE.md', 'repo/a/b/AGENTS.md']) fs.writeFileSync(path.join(dir, f), 'x');
  assert.deepEqual(projectInstructions(deep), [path.join(deep, 'AGENTS.md')], 'without a repository: only the folder itself');
  fs.mkdirSync(path.join(dir, 'repo', '.git'));
  assert.deepEqual(projectInstructions(deep).map((f) => path.relative(dir, f).replaceAll('\\', '/')), ['repo/AGENTS.md', 'repo/a/CLAUDE.md', 'repo/a/b/AGENTS.md']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('opencode: question forms keep options, several choices and own answers apart', () => {
  const schema = {
    properties: {
      q0: { type: 'string', title: 'Colour', oneOf: [{ const: 'r', title: 'Red' }, { const: 'b', title: 'Blue', description: 'like the sky' }] },
      q0_custom: { type: 'string', title: 'Colour (other)' },
      q1: { type: 'array', description: 'Which fruits?', items: { anyOf: [{ const: 'Apple' }, { const: 'Kiwi' }, { const: 'Plum' }] } },
      q1_custom: { type: 'string' },
    },
    required: ['q0'],
  };
  const f = questionForm(schema)!;
  assert.deepEqual(f.questions, [
    { title: 'Colour', options: [{ label: 'Red' }, { label: 'Blue', detail: 'like the sky' }], other: true, required: true },
    { title: 'Which fruits?', options: [{ label: 'Apple' }, { label: 'Kiwi' }, { label: 'Plum' }], many: true, other: true, required: false },
  ]);
  assert.deepEqual(f.content([['Blue'], ['Kiwi', 'Plum', 'Mango']]), { q0: 'b', q1: ['Kiwi', 'Plum'], q1_custom: 'Mango' });
  assert.deepEqual(f.content([['Teal'], []]), { q0_custom: 'Teal' });
  // Another kind of form is read the general way.
  assert.equal(questionForm({ properties: { name: { type: 'string', title: 'Name' } } })!.questions[0].title, 'Name');
});

test('opencode: reads the sign-ins, session ids and who may be left out', () => {
  assert.deepEqual(parseOpencodeAuth('No authenticated integrations'), { signedIn: false });
  assert.ok(isNativeId('ses_d40adecfeffe3JkGIuoeG5gGXs') && !isNativeId('ses_../../x') && !isNativeId('ses_'));
  const c = opencodeConfig(['a']) as any;
  assert.equal(c.agents['am-agent'].permissions[0].effect, 'ask');
  assert.deepEqual(c.agents['am-chat'].permissions, [{ action: '*', resource: '*', effect: 'deny' }]);
});

// ---------------------------------------------------------------- turns

test('opencode: streams a turn, keeps reasoning out, continues the session, also after a restart', async (t) => {
  const w = world(t);
  const r = await w.turn('Hi there', 'agent', { effort: 'low' });
  assert.equal(r.status, 'completed');
  assert.equal(w.said(), 'Hello from **opencode** 你好 👋');
  assert.ok(!JSON.stringify(w.events).includes('HIDDEN REASONING'));
  assert.deepEqual(w.of('usage.updated').map((e) => [e.usage, e.model, e.effort]), [[{ inputTokens: 100, outputTokens: 20, cachedTokens: 5, context: { used: 120, size: 200000 } }, GO, 'low']]);
  await w.turn('recall');
  assert.equal(w.said(), 'Remembered: Hi there');
  assert.deepEqual([methods(w, 'session/new').length, methods(w, 'session/set_config_option').map((x) => [x.params.configId, x.params.value])], [1, [['effort', 'low'], ['effort', 'default']]]);
  w.adapter.dispose();
  w.adapter = w.make();
  await w.turn('recall', 'agent', { model: 'opencode/big-pickle' });
  assert.equal(w.of('session.resumed').length, 1);
  assert.match(w.said(), /Hi there \| recall/);
  assert.deepEqual(w.of('usage.updated').map((e) => [e.model, e.effort]), [['opencode/big-pickle', undefined]]);
});

test('opencode: runs by the workspace’s rules, without a project’s settings and without API keys', async (t) => {
  const w = world(t);
  fs.writeFileSync(path.join(w.cwd, 'AGENTS.md'), 'Use tabs.');
  await w.turn('env');
  const a = JSON.parse(w.said());
  assert.deepEqual([a.argv, a.noProject, a.noUpdate, a.keys, a.mode, a.cwd], [['acp'], '1', '1', [], 'am-agent', w.cwd]);
  assert.deepEqual(a.config, opencodeConfig([path.join(w.cwd, 'AGENTS.md')]));
  w.sid = undefined;
  await w.turn('env', 'chat');
  const chat = JSON.parse(w.said());
  assert.deepEqual([chat.mode, chat.config.instructions], ['am-chat', []], 'a chat has nothing to do with the folder');
  // With a yes to paid models, a sign-in through the environment works as well.
  w.adapter.dispose();
  w.adapter = w.make();
  w.profile = { ...w.profile, settings: { apiEnabled: true } };
  w.sid = undefined;
  await w.turn('env');
  assert.deepEqual(JSON.parse(w.said()).keys, ['OPENAI_API_KEY', 'OPENROUTER_API_KEY']);
});

test('opencode: chat mode never lets a tool run; free models say that they don’t do chats', async (t) => {
  const w = world(t);
  await w.turn('force', 'chat');
  assert.equal(w.asked.length, 0, 'the user is not even asked');
  assert.match(w.said(), /can’t run commands/);
  assert.ok(!fs.existsSync(path.join(w.cwd, 'ran.txt')));
  assert.equal((await w.turn('Hi', 'chat', { model: FREE })).status, 'failed');
  assert.deepEqual(w.of('error').map((e) => [e.code, e.retryable]), [['free_chat', false]]);
});

test('opencode: approvals: once or not at all, and a “no” ends the turn with a word about it', async (t) => {
  const w = world(t);
  await w.turn('read, search, edit, outside, run');
  assert.deepEqual(w.asked.map((q) => [q.kind, q.title]), [['tool', `Read ${path.join(w.dir, 'outside.txt')}`], ['file_change', 'Edit hello.txt'], ['command', 'Run echo ran > ran.txt']]);
  assert.match(w.asked[0].detail!, /^Outside the conversation’s folder/);
  assert.match(w.asked[1].detail!, /hello from opencode/);
  assert.ok(w.asked.every((q) => q.options.join() === 'allow,deny'), 'opencode’s “always” would last longer than this app says');
  const done = w.of('tool.completed');
  assert.deepEqual(done.map((e) => e.status), Array(6).fill('completed'));
  assert.deepEqual(w.of('tool.started').map((e) => e.title), ['Read README.md', `Read ${path.join(w.dir, 'outside.txt')}`, 'glob **/*.md', 'grep import .* from "\\.\\./', 'Edit hello.txt', 'echo ran > ran.txt']);
  assert.match(done.find((e) => e.files)!.output!, /\+hello from opencode/, 'the change stays visible after opencode’s own last word');
  assert.equal(done.at(-1)!.exitCode, 0);

  fs.rmSync(path.join(w.cwd, 'ran.txt'));
  w.answer = async () => 'deny';
  assert.equal((await w.turn('run')).status, 'completed');
  assert.ok(!fs.existsSync(path.join(w.cwd, 'ran.txt')));
  assert.deepEqual(w.of('tool.completed').map((e) => e.status), ['declined']);
  assert.match(w.of('notice')[0].text, /ends its turn/);
  assert.equal((await w.turn('recall')).status, 'completed');

  await w.turn('search-out');
  assert.equal(w.asked.length, 1, 'a search that leads out of the folder is asked for');
  w.answer = async () => 'allow';
  await w.turn('helper');
  assert.deepEqual([w.said(), w.asked.length], ['No helper.', 0], 'helpers would go on by other rules after the turn');
});

test('opencode: "auto" approvals cover file changes in the folder, nothing else', async (t) => {
  const w = world(t, { settings: { agentApprovals: 'auto' } });
  await w.turn('read, edit, outside, run');
  assert.deepEqual(w.asked.map((q) => q.kind), ['tool', 'command']);
  assert.ok(fs.existsSync(path.join(w.cwd, 'hello.txt')));
});

test('opencode: a question is shown once, with its options, and dismissing it ends the turn', async (t) => {
  const w = world(t);
  w.reply = async () => [['Blue'], ['Kiwi', 'Mango']];
  assert.equal((await w.turn('question')).status, 'completed');
  assert.deepEqual(w.questions[0].questions.map((q) => [q.title, q.options!.map((o) => o.label), !!q.many, q.other]), [['Which colour do you want?', ['Red', 'Blue', 'Green'], false, true], ['Which fruits do you like?', ['Apple', 'Kiwi', 'Plum'], true, true]]);
  assert.equal(w.questions[0].text, undefined, '“Questions” is not a text worth showing');
  assert.equal(w.said(), 'You chose: {"q0":"Blue","q1":["Kiwi"],"q1_custom":"Mango"}');
  assert.equal(w.of('tool.started').length, 0, 'the question card is enough');
  w.reply = async () => undefined;
  assert.equal((await w.turn('question')).status, 'interrupted');
  assert.equal(w.said(), '');
});

test('opencode: models that may cost money are hidden and refused until the profile allows them', async (t) => {
  const w = world(t, { env: { FAKE_OPENCODE_ACCOUNT: 'paid' } });
  const ids = async () => (await w.adapter.listModels(w.profile)).map((m) => m.id);
  assert.deepEqual(await ids(), [GO, 'opencode-go/kimi-k4', 'opencode/big-pickle', FREE]);
  await assert.rejects(w.turn('Hi', 'agent', { model: 'opencode/gpt-6' }), { code: 'metered_model' });
  await assert.rejects(w.turn('Hi', 'agent', { model: 'openrouter/some/model' }), { code: 'metered_model' });
  assert.equal(methods(w, 'session/prompt').length, 0, 'nothing was sent');
  const st = await w.adapter.status(w.profile);
  assert.deepEqual([st.signedIn, st.billing, st.plan], [true, 'subscription', 'OpenCode Go, OpenRouter']);
  assert.match(st.detail!, /Models of OpenRouter may be billed/);

  w.profile = { ...w.profile, settings: { apiEnabled: true } };
  assert.deepEqual((await ids()).slice(-2), ['opencode/gpt-6', 'openrouter/some/model']);
  w.sid = undefined;
  await w.turn('Hi', 'agent', { model: 'opencode/gpt-6' });
  await w.turn('Hi', 'agent', { model: 'opencode/gpt-6' });
  assert.deepEqual(w.of('usage.updated').map((e) => [e.model, e.usage.costUsd]), [['opencode/gpt-6', 0.0125]], 'what this turn added, not the session’s total');
  await w.turn('Hi');
  assert.equal(w.of('usage.updated')[0].usage.costUsd, undefined);
});

test('opencode: the account, models and levels are read without a turn, and no session is left behind', async (t) => {
  const w = world(t);
  const list = await w.adapter.listModels(w.profile);
  assert.deepEqual(list.map((m) => [m.id, m.efforts, m.isDefault]), [[GO, ['low', 'high', 'max'], true], ['opencode-go/kimi-k4', undefined, undefined], ['opencode/big-pickle', undefined, undefined], [FREE, ['none', 'high'], undefined]]);
  assert.equal((await w.adapter.listLocal(w.profile)).conversations.length, 0);
  assert.equal(methods(w, 'session/prompt').length, 0);
  assert.equal((await w.adapter.status(w.profile)).plan, 'OpenCode Go');
  const gone = new OpencodeAdapter({ command: () => undefined, dataDir: w.dir, log: memoryLog() });
  assert.deepEqual([(await gone.status(w.profile)).installed, await gone.listModels(w.profile), (await gone.listLocal(w.profile)).absent], [false, [], true]);
  await assert.rejects(async () => gone.run({ profile: w.profile, mode: 'agent', cwd: w.cwd } as any), { code: 'not_installed' });
});

test('opencode: a profile with its own login has its own sign-ins and sessions', async (t) => {
  const w = world(t, { isolated: true });
  const st = await w.adapter.status(w.profile);
  assert.deepEqual([st.signedIn, st.plan], [true, 'Free models']);
  assert.deepEqual((await w.adapter.listModels(w.profile)).map((m) => m.id), ['opencode/big-pickle', FREE]);
  await w.turn('env', 'agent', { model: FREE });
  assert.equal(JSON.parse(w.said()).xdg, path.join(w.dir, 'own'));
  assert.equal(fs.readdirSync(path.join(w.dir, 'own', 'fake-opencode')).length, 1);
});

test('opencode: the user’s conversations are listed, read, and continued in a copy', async (t) => {
  const w = world(t);
  const other = path.join(w.dir, 'other');
  fs.mkdirSync(other);
  await w.turn('First topic');
  const first = w.sid!;
  for (const text of ['Second', 'Third']) {
    w.sid = undefined;
    await w.turn(text, 'agent', { cwd: other });
  }
  const list = await w.adapter.listLocal(w.profile);
  assert.deepEqual(list.conversations.map((c) => [c.title, c.folder]).sort(), [['First topic', w.cwd], ['Second', other], ['Third', other]]);
  const c = await w.adapter.readLocal(w.profile, first);
  assert.deepEqual([c.title, c.messages.map((m) => [m.role, m.text])], ['First topic', [['user', 'First topic'], ['assistant', 'Hello from **opencode** 你好 👋']]]);
  await assert.rejects(w.adapter.readLocal(w.profile, 'ses_000000000000AAAAAAAAAAAAAA'), { code: 'session_not_found' });

  await w.turn('recall', 'agent', { nativeSessionId: first, fork: true });
  assert.match(w.said(), /First topic/);
  assert.notEqual(w.sid, first);
  assert.equal((await w.adapter.readLocal(w.profile, first)).messages.length, 2, 'the original is not touched');
  await w.turn('recall');
  assert.match(w.said(), /First topic \| recall/, 'and it goes on in the copy');
});

test('opencode: stop during streaming and during an approval, then go on; steering', async (t) => {
  const w = world(t, { env: { FAKE_OPENCODE_SLOW: '20' } });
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
  assert.equal(w.of('notice').length, 0, 'the user stopped it: nothing to explain');

  const steered = w.turn('slow');
  await waitFor(() => w.said().includes('part 2'), 5000);
  assert.equal(await w.adapter.steer(w.profile, w.sid!, 'use tabs'), true);
  assert.equal((await steered).status, 'completed');
  assert.match(w.said(), /\(noted: use tabs\) done\.$/);
  assert.equal(w.of('usage.updated').length, 1);
  assert.equal(await w.adapter.steer(w.profile, w.sid!, 'too late'), false);
});

test('opencode: crash, used-up limit, missing sign-in, unknown model and lost sessions are reported as what they are', async (t) => {
  const w = world(t);
  assert.equal((await w.turn('crash')).status, 'failed');
  assert.match(w.of('runtime.disconnected')[0].message, /exit code 3/);
  assert.equal((await w.turn('recall')).status, 'completed', 'the next turn starts the program again');
  await w.turn('quota');
  assert.equal(w.of('error')[0].code, 'limit_reached');
  assert.match(w.of('error')[0].message, /^Free usage limit reached.*another model\.$/);
  assert.equal(w.of('rate_limit.reached').length, 0, 'the profile is not paused for every model');
  await w.turn('signin');
  assert.equal(w.of('error')[0].code, 'auth');
  await w.turn('Hi', 'agent', { model: 'opencode/nope-free' });
  assert.match(w.of('error')[0].message, /model not found/);
  w.sid = 'ses_000000000000AAAAAAAAAAAAAA';
  assert.deepEqual(await w.turn('Hi'), { status: 'failed', sessionLost: true });
  // A session belongs to its folder: elsewhere, the conversation goes on in a new one.
  w.sid = undefined;
  await w.turn('Hi');
  w.adapter.dispose();
  w.adapter = w.make();
  assert.equal((await w.turn('Hi', 'agent', { cwd: w.dir })).sessionLost, true);
});
