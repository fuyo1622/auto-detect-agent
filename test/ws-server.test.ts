// The AI workspace through its HTTP API, end to end: real servers, database, engine, Windows key encryption and
// permission bridge, with stand-in programs for Codex (app-server protocol), Claude Code (stream-json + MCP) and
// Antigravity (Agent Client Protocol).
// Nothing here reaches a real provider or spends anything.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { after, before, test } from 'node:test';
import { ClaudeModelsReader, probeClaudeModels } from '../src/agents/claude-models.ts';
import { ClaudeUsageReader, probeClaudeUsage } from '../src/agents/claude-usage.ts';
import { loadConfig } from '../src/config.ts';
import { Notifier } from '../src/notify.ts';
import { Pairing } from '../src/pairing.ts';
import { Servers, type ServerDeps } from '../src/server.ts';
import { Store } from '../src/store.ts';
import type { NotifyPayload } from '../src/workspace/engine.ts';
import { Workspace } from '../src/workspace/service.ts';
import { pdf } from './fixtures/pdf.mjs';
import { AGY_ID, CLAUDE_GONE_ID, CLAUDE_ID, writeLocal } from './fixtures/local.mjs';
import { freePort, memoryLog, request, tempDir, type Reply } from './helpers.ts';

const FIXTURES = path.join(import.meta.dirname, 'fixtures');
const dir = tempDir(undefined, 'ws-server-test-');

const cfg = loadConfig(path.join(dir, 'no-config.json'));
cfg.paths.data = path.join(dir, 'data');
cfg.paths.claudeHome = path.join(dir, 'claude-home');
cfg.paths.agyHome = path.join(dir, 'gemini', 'antigravity-cli');
fs.mkdirSync(cfg.paths.data, { recursive: true });
cfg.agents = { codex: { command: path.join(FIXTURES, 'fake-codex.mjs') }, claude: { command: path.join(FIXTURES, 'fake-claude.mjs') }, antigravity: { command: path.join(FIXTURES, 'fake-agy.mjs') }, opencode: { command: path.join(FIXTURES, 'fake-opencode.mjs') } };
const log = memoryLog();
const store = new Store(path.join(dir, 'state.json'), cfg.defaults);
const notifier = new Notifier(cfg, store, log);
notifier.init();
const pairing = new Pairing(store);

// A git repository the agent may work in.
const project = path.join(dir, 'project');
fs.mkdirSync(project);
const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: project, stdio: 'pipe' });
git('init', '-q');
fs.writeFileSync(path.join(project, 'README.md'), '# test\n');
git('add', '.');
git('commit', '-qm', 'init');
process.env.FAKE_CODEX_FOLDER = project; // where one of its own threads worked
writeLocal({ claudeHome: cfg.paths.claudeHome, agyHome: cfg.paths.agyHome, folder: project });

const notes: NotifyPayload[] = [];
const codexLog = path.join(dir, 'codex-requests.log');
process.env.FAKE_CODEX_LOG = codexLog; // the stand-in records what Codex is asked to do
const tailscaleOff = { installed: false, running: false, serving: false, checkedAt: Date.now() };
let ws: Workspace;
let claudeVersion = '2.1.358';
let hiddenCode = 0;
const hidden: { file: string; args: string[]; cwd: string }[] = [];
let agents: EventEmitter & { list: unknown[]; exe: () => undefined; folders: () => { path: string; name: string; trustedBy: string[] }[] };
const codexState = path.join(dir, 'codex-version.txt');
process.env.FAKE_CODEX_STATE = codexState; // which version the stand-in says it is
const codexProgram = (version: string, latest: string) => ({
  id: 'codex', name: 'Codex', vendor: 'OpenAI', installed: true, version, actions: version === latest ? ['refresh'] : ['refresh', 'update'],
  update: { latest, available: version !== latest, state: 'idle' }, problem: 'kept to the monitor',
});
let servers: Servers;
let ADMIN = 0;
let PHONE = 0;
let phoneToken = '';
const H = { 'X-Agent-Client': 'test' };

before(async () => {
  cfg.adminPort = ADMIN = await freePort();
  cfg.phonePort = PHONE = await freePort();
  cfg.geminiWeb = true; // hidden unless turned on: see its tests
  agents = Object.assign(new EventEmitter(), {
    exe: () => undefined,
    get: () => ({ version: claudeVersion }),
    list: [codexProgram('0.1.0', '0.2.0')],
    claudeUsage: new ClaudeUsageReader((exe, env) => probeClaudeUsage(exe, env, cfg.paths.data)),
    claudeModels: new ClaudeModelsReader((exe, env, cwd) => probeClaudeModels(exe, env, cwd ?? cfg.paths.data)),
    folders: () => [
      { path: project, name: 'project', trustedBy: ['codex'] },
      { path: os.homedir(), name: 'home', trustedBy: ['claude'] },
    ],
  });
  ws = new Workspace({
    cfg, log, agents: agents as never, notify: (p) => notes.push(p), claudeApp: () => true,
    async runHidden(file, args, cwd) {
      hidden.push({ file: path.basename(file), args, cwd });
      return hiddenCode;
    },
  });
  const deps: ServerDeps = {
    cfg,
    log,
    store,
    notifier,
    pairing,
    monitor: { sessions: [], apps: [], lastWakeAt: undefined, refreshSoon() {} } as never,
    agents: { withSessions: () => [], folders: agents.folders, refreshed: 0, async refresh() {} } as never,
    actions: { history: [], async start() { return { ok: true, message: 'started' }; } } as never,
    tailscale: { status: tailscaleOff, async refresh() { return tailscaleOff; } } as never,
    awake: { active: false, async update() {} } as never,
    version: '0.0.0-test',
    startedAt: Date.now(),
    helperMode: () => 'ok',
    shutdown: () => {},
    workspace: ws,
  };
  servers = new Servers(deps);
  await servers.listen();
  const p = await request(ADMIN, 'POST', '/api/admin/pairing', { headers: H });
  const r = await request(PHONE, 'POST', '/api/pair', { body: { code: p.json.code, name: 'Test iPhone' } });
  phoneToken = r.json.token;
});
after(async () => {
  await ws.engine.settle();
  await servers.close();
  await sleep(300); // let the stand-in programs exit before their folder goes
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
});

const admin = (method: string, p: string, body?: unknown) => request(ADMIN, method, p, { headers: H, body });
const phone = (method: string, p: string, body?: unknown) => request(PHONE, method, p, { headers: { ...H, Authorization: `Bearer ${phoneToken}` }, body });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, fn: () => Promise<T | undefined | false>, ms = 15000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}
const conv = async (id: string) => (await admin('GET', `/api/ws/conversations/${id}`)).json;
const settled = (id: string) => until(`conversation ${id} to finish`, async () => {
  const c = await conv(id);
  return !c.running && c.messages.at(-1)?.role === 'assistant' && c.messages.at(-1).status !== 'streaming' ? c : undefined;
});
const lastText = (c: any) => (c.messages.at(-1)?.content ?? []).filter((b: any) => b.type === 'text').map((b: any) => b.text).join('');
const profileOf = async (providerId: string) => (await admin('GET', '/api/ws/profiles')).json.profiles.find((p: any) => p.providerId === providerId);
const pendingPermission = (id: string) => until('a permission request', async () => {
  const c = await conv(id);
  for (const m of c.messages) for (const b of m.content) if (b.type === 'permission' && b.state === 'pending') return b;
  return undefined;
});

// ---------------------------------------------------------------- access

test('bootstrap: the PC sees admin rights; a paired phone does not; an unpaired one is refused', async () => {
  const a = await admin('GET', '/api/ws/bootstrap');
  assert.equal(a.status, 200);
  assert.equal(a.json.admin, true);
  assert.deepEqual(a.json.profiles.map((p: any) => p.providerId).sort(), ['antigravity', 'claude-code', 'codex', 'gemini-web', 'opencode']);
  const p = await phone('GET', '/api/ws/bootstrap');
  assert.equal(p.status, 200);
  assert.equal(p.json.admin, false);
  const anon = await request(PHONE, 'GET', '/api/ws/bootstrap');
  assert.equal(anon.status, 401);
});

test('Gemini web is hidden unless the config turns it on, also with a profile from before', async () => {
  const gemini = await profileOf('gemini-web');
  cfg.geminiWeb = false;
  try {
    for (const ask of [admin, phone]) {
      const boot = (await ask('GET', '/api/ws/bootstrap')).json;
      assert.ok(boot.profiles.length === 4 && !JSON.stringify([boot.profiles, boot.providers]).includes('gemini-web'));
      assert.ok(!(await ask('GET', '/api/ws/profiles')).text.includes('gemini-web'));
      assert.ok(!(await ask('GET', '/api/ws/usage')).text.includes(gemini.id));
    }
    const add = await admin('POST', '/api/ws/profiles', { providerId: 'gemini-web', displayName: 'Mine' });
    assert.deepEqual([add.status, /Unknown provider/.test(add.text)], [400, true]);
    // A fresh installation doesn't get the profile either, and nothing can be sent with it.
    const other = new Workspace({ cfg, log, agents: { exe: () => undefined, folders: () => [] } as never, dbFile: path.join(dir, 'no-gemini.db') });
    assert.deepEqual(other.repo.listProfiles().map((p) => p.providerId).sort(), ['antigravity', 'claude-code', 'codex', 'opencode']);
    assert.equal(other.engine.adapter('gemini-web'), undefined);
    await other.close();
  } finally {
    cfg.geminiWeb = true;
  }
});

test('Gemini web: a phone sends the question, reads it back and brings the answer', async () => {
  const gemini = await profileOf('gemini-web');
  const provider = (await admin('GET', '/api/ws/bootstrap')).json.providers.find((p: any) => p.id === 'gemini-web');
  assert.deepEqual([provider.web, provider.cli, provider.available], [true, false, true]);
  assert.deepEqual((await admin('GET', `/api/ws/profiles/${gemini.id}/models`)).json, { models: [] });
  const conv = (await phone('POST', '/api/ws/conversations', { profileId: gemini.id })).json;
  const sent = await phone('POST', `/api/ws/conversations/${conv.id}/messages`, { text: 'A question' });
  assert.equal(sent.status, 200, sent.text);
  const at = `/api/ws/conversations/${conv.id}/messages/${sent.json.assistantMessage.id}`;
  assert.deepEqual((await phone('GET', `${at}/prompt`)).json, { text: 'A question' });
  assert.match((await admin('GET', `/api/ws/conversations/${conv.id}/export`)).text, /Waiting for the answer/);
  const wrong = await phone('POST', `${at}/answer`, { text: 'A question' });
  assert.deepEqual([wrong.status, wrong.json.code], [400, 'is_prompt']);
  assert.equal((await request(PHONE, 'POST', `${at}/answer`, { headers: H, body: { text: 'x' } })).status, 401);
  const r = await phone('POST', `${at}/answer`, { text: 'An answer' });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.content, [{ type: 'web_prompt', prompt: 'A question', state: 'answered' }, { type: 'text', text: 'An answer' }]);
  const text = (await admin('GET', `/api/ws/conversations/${conv.id}/export`)).text;
  assert.ok(text.includes('An answer') && !text.includes('Waiting for the answer'), text);
  // It has no key and no program to sign in to.
  assert.match((await admin('PUT', `/api/ws/profiles/${gemini.id}/key`, { key: 'AIza-not-a-key' })).text, /no key/);
  assert.match((await admin('POST', `/api/ws/profiles/${gemini.id}/login`, {})).text, /on the website/);
  await admin('DELETE', `/api/ws/conversations/${conv.id}`);
});

test('account administration is PC-only; the PC port still needs the app header for changes', async () => {
  // The phone port does not serve these routes at all.
  const body = { providerId: 'openai-api', displayName: 'From phone' };
  const refused = (r: Reply) => assert.ok(r.status === 403 || r.status === 404, `${r.status} ${r.text}`);
  refused(await phone('POST', '/api/ws/profiles', body));
  const codex = await profileOf('codex');
  refused(await phone('PATCH', `/api/ws/profiles/${codex.id}`, { displayName: 'x' }));
  refused(await phone('PUT', `/api/ws/profiles/${codex.id}/key`, { key: 'sk-x' }));
  refused(await phone('POST', '/api/ws/import', {}));
  refused(await phone('GET', '/api/ws/import/local'));
  refused(await phone('POST', '/api/ws/import/local', { profileId: codex.id, id: CLAUDE_ID }));
  refused(await phone('PATCH', '/api/ws/policy', { notifyAtPercent: 5 }));
  const noHeader = await request(ADMIN, 'POST', '/api/ws/conversations', { body: {} });
  assert.equal(noHeader.status, 403);
});

test('the permission bridge only answers on the PC port and only with a live run token', async () => {
  const p = await phone('POST', '/api/ws/bridge/permission', { tool_name: 'Bash', input: {} });
  assert.ok(p.status === 403 || p.status === 404, String(p.status));
  const r = await request(ADMIN, 'POST', '/api/ws/bridge/permission', { headers: { ...H, Authorization: 'Bearer not-a-token' }, body: { tool_name: 'Bash', input: {} } });
  assert.ok(r.status >= 400 && r.status < 500, String(r.status));
});

test('the folder list leaves out folders agent mode would refuse', async () => {
  const r = await admin('GET', '/api/ws/projects');
  const paths = r.json.folders.map((f: any) => f.path);
  assert.ok(paths.includes(project));
  assert.ok(!paths.includes(os.homedir()));
});

// ---------------------------------------------------------------- Codex

test('Codex chat: a reply streams in, live and replayable, with usage and the plan label', async () => {
  const codex = await profileOf('codex');
  assert.equal(codex.status.signedIn, true);
  assert.equal(codex.status.plan, 'ChatGPT Plus');
  assert.ok(codex.status.rateLimits.windows.length === 2);
  const models = (await admin('GET', `/api/ws/profiles/${codex.id}/models`)).json.models;
  assert.equal(models.find((m: any) => m.isDefault).id, 'fake-model');

  const c = (await admin('POST', '/api/ws/conversations', { profileId: codex.id })).json;
  const boot = (await admin('GET', '/api/ws/bootstrap')).json;
  const events = collectEvents(`/api/ws/events`);
  await sleep(100);
  const sent = await admin('POST', `/api/ws/conversations/${c.id}/messages`, { text: 'Say hello' });
  assert.equal(sent.status, 200, sent.text);
  const done = await settled(c.id);
  assert.match(lastText(done), /Hello from \*\*fake\*\* Codex\. \(got \d+ chars\)/);
  const reply = done.messages.at(-1);
  assert.equal(reply.status, 'complete');
  assert.equal(reply.model, 'fake-model');
  assert.equal(reply.usage.inputTokens, 100);
  assert.equal(reply.usage.outputTokens, 20);
  const live = await events.stop();
  assert.ok(live.some((e) => e.type === 'message.delta' && e.conversationId === c.id), 'deltas arrive live');

  // A client that missed events gets them again; one from another epoch is told to reload.
  const replay = await readEvents(`/api/ws/events?epoch=${boot.epoch}&since=${boot.seq}`, (list) => list.some((e) => e.type === 'message.updated'));
  assert.ok(replay.some((e) => e.type === 'message.delta' && e.conversationId === c.id));
  const reset = await readRaw(`/api/ws/events?epoch=stale&since=5`, (t) => t.includes('event: reset'));
  assert.match(reset, /event: reset/);

  const usage = (await admin('GET', '/api/ws/usage')).json.profiles.find((p: any) => p.profileId === codex.id);
  assert.equal(usage.today.inputTokens >= 100, true);
  assert.equal(usage.today.unknownCost, usage.today.events, 'Codex reports no cost: unknown, not $0');
});

test('Codex agent mode: the phone approves a command, denies a file change; changes show in the diff', async () => {
  const codex = await profileOf('codex');
  const proj = (await admin('POST', '/api/ws/projects', { path: project })).json;
  const c = (await phone('POST', '/api/ws/conversations', { profileId: codex.id, projectId: proj.id, mode: 'agent', workingDir: project })).json;
  assert.equal(c.mode, 'agent');
  await phone('POST', `/api/ws/conversations/${c.id}/messages`, { text: 'Please run the tests and edit the file' });

  const cmd = await pendingPermission(c.id);
  assert.equal(cmd.kind, 'command');
  assert.match(cmd.title, /echo hello-from-fake/);
  const runs = (await admin('GET', '/api/ws/conversations')).json.runs;
  assert.equal(runs.find((r: any) => r.conversationId === c.id).waiting, 1, 'the run shows as waiting for an answer');
  assert.ok(notes.some((n) => n.kind === 'approval' && n.url.includes(c.id)), 'a push notification asked for approval');
  assert.equal((await phone('POST', `/api/ws/conversations/${c.id}/permissions/${encodeURIComponent(cmd.id)}`, { decision: 'maybe' })).status, 400);
  assert.equal((await phone('POST', `/api/ws/conversations/${c.id}/permissions/${encodeURIComponent(cmd.id)}`, { decision: 'allow' })).status, 200);

  const edit = await until('the file change request', async () => {
    const v = await conv(c.id);
    for (const m of v.messages) for (const b of m.content) if (b.type === 'permission' && b.kind === 'file_change' && b.state === 'pending') return b;
    return undefined;
  });
  await phone('POST', `/api/ws/conversations/${c.id}/permissions/${encodeURIComponent(edit.id)}`, { decision: 'deny' });
  const done = await settled(c.id);
  const blocks = done.messages.at(-1).content;
  const tool = blocks.find((b: any) => b.type === 'tool_call' && b.tool === 'command');
  assert.equal(tool.status, 'completed');
  assert.match(tool.output, /hello-from-fake/);
  assert.equal(blocks.find((b: any) => b.type === 'tool_call' && b.tool === 'file_change').status, 'declined');
  assert.equal(fs.existsSync(path.join(project, 'hello.txt')), false, 'a denied change is not made');

  // Allowed this time: the file appears, and the diff shows its content.
  await phone('POST', `/api/ws/conversations/${c.id}/messages`, { text: 'edit it now' });
  const again = await pendingPermission(c.id);
  await admin('POST', `/api/ws/conversations/${c.id}/permissions/${encodeURIComponent(again.id)}`, { decision: 'allow-session' });
  await settled(c.id);
  const turns = fs.readFileSync(codexLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((m) => m.method === 'turn/start');
  assert.ok(turns.length >= 2);
  for (const t of turns.slice(-2)) {
    assert.equal(t.params.approvalPolicy, 'untrusted', 'agent mode asks before anything not read-only by default');
    assert.equal(t.params.sandboxPolicy.type, 'workspaceWrite');
    assert.deepEqual(t.params.sandboxPolicy.writableRoots, [project]);
    assert.equal(t.params.sandboxPolicy.networkAccess, false);
  }
  const auto = await admin('PATCH', `/api/ws/profiles/${codex.id}`, { settings: { agentApprovals: 'auto' } });
  assert.equal(auto.json.code, 'needs_confirm', 'loosening approvals needs confirmation');
  const diff = (await phone('GET', `/api/ws/conversations/${c.id}/diff`)).json;
  assert.equal(diff.repo, true);
  assert.deepEqual(diff.changes, [{ path: 'hello.txt', status: '??' }]);
  assert.match(diff.diff, /\+hello from fake codex/);
  await ws.engine.settle();
  const withTask = await conv(c.id);
  assert.ok(withTask.checkpoint?.data.relevantFiles.includes('hello.txt'), 'the checkpoint lists the changed file');
});

const openQuestion = (id: string) => until('a question', async () => {
  const c = await conv(id);
  for (const m of c.messages) for (const b of m.content) if (b.type === 'question' && b.state === 'pending') return b;
  return undefined;
});
const replyDone = (id: string, count = 1) => until('the reply', async () => {
  const c = await conv(id);
  const replies = c.messages.filter((m: any) => m.role === 'assistant' && m.status !== 'streaming');
  return replies.length === count && replies.at(-1);
});
const startWith = async (text: string, mode = 'chat') => {
  const codex = await profileOf('codex');
  const c = (await admin('POST', '/api/ws/conversations', { profileId: codex.id, mode, ...(mode === 'agent' ? { workingDir: project } : {}) })).json;
  assert.ok((await admin('POST', `/api/ws/conversations/${c.id}/messages`, { text })).status < 300);
  return c.id as string;
};
const questionOf = (m: any) => m.content.find((b: any) => b.type === 'question');
const textOf = (m: any) => m.content.filter((b: any) => b.type === 'text').map((b: any) => b.text).join('');

test('Codex asks in passing: the phone answers, Codex goes on at once, and a second answer is refused', async () => {
  notes.length = 0;
  const id = await startWith('a double quiz');
  const q = await openQuestion(id);
  assert.deepEqual(q.questions.map((x: any) => [x.title, x.options?.map((o: any) => o.label), x.other]), [['Which colour?', ['Red', 'Blue'], true], ['Which size?', ['Small', 'Large'], true], ['Anything else', undefined, true]]);
  assert.equal(q.waits, false);
  assert.ok(!textOf((await conv(id)).messages.at(-1)).includes('Which colour?'), 'not a second time as text');
  const run = (await admin('GET', '/api/ws/bootstrap')).json.runs.find((r: any) => r.conversationId === id);
  assert.deepEqual([run.waiting, run.asking], [1, 1]);
  assert.ok(notes.some((n) => n.kind === 'approval' && JSON.stringify(n).includes('Which colour?')), 'the phone is told');

  const url = `/api/ws/conversations/${id}/questions/${encodeURIComponent(q.id)}`;
  for (const [answers, why] of [
    [undefined, /Unknown/], ['Red', /Unknown/], [[['Red']], /Unknown/], [[['Red', 'Blue'], [], []], /Only one/], [[[], [' '], []], /Choose or type/], [[['x'.repeat(5000)], [], []], /too long/], [[[1], [], []], /Unknown/],
  ] as [unknown, RegExp][]) {
    const r = await phone('POST', url, { answers });
    assert.equal(r.status, 400, JSON.stringify(answers)?.slice(0, 40));
    assert.match(r.json.error, why);
  }
  assert.equal((await request(PHONE, 'POST', url, { headers: H, body: { answers: [['Red'], [], []] } })).status, 401);

  const both = await Promise.all([phone('POST', url, { answers: [['Blue'], [], ['no hurry']] }), phone('POST', url, { answers: [['Red'], [], []] })]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  const m = await replyDone(id);
  assert.equal(m.status, 'complete');
  const b = questionOf(m);
  assert.equal(b.state, 'answered');
  assert.ok(b.by && b.by !== 'PC');
  const said = textOf(m);
  assert.ok(/\[heard: Which colour\? (Blue\nAnything else: no hurry|Red)\]/.test(said), said);
  assert.equal((await phone('POST', url, { answers: [['Red'], [], []] })).status, 409);
  const md = (await admin('GET', `/api/ws/conversations/${id}/export?format=md`)).text;
  assert.match(md, /> Question: Which colour\? \(Red \/ Blue\)\n> Answer: /);
});

test('Codex asks in passing: skipping, answering in a message, stopping, and an answer after its turn', async () => {
  const skip = await startWith('a quiz');
  const q1 = await openQuestion(skip);
  assert.equal((await phone('POST', `/api/ws/conversations/${skip}/questions/${q1.id}`, { skip: true })).status, 200);
  const m1 = await replyDone(skip);
  assert.equal(questionOf(m1).state, 'skipped');
  assert.match(textOf(m1), /heard: I’d rather not answer/);

  const typed = await startWith('a quiz');
  await openQuestion(typed);
  assert.ok((await phone('POST', `/api/ws/conversations/${typed}/steer`, { text: 'green, please' })).status < 300);
  const m2 = await replyDone(typed);
  assert.equal(questionOf(m2).state, 'answered');
  assert.match(textOf(m2), /heard: green, please/);

  const stop = await startWith('a quiz');
  const q3 = await openQuestion(stop);
  await admin('POST', `/api/ws/conversations/${stop}/interrupt`, {});
  const m3 = await replyDone(stop);
  assert.equal(questionOf(m3).state, 'expired');
  assert.equal((await phone('POST', `/api/ws/conversations/${stop}/questions/${q3.id}`, { answers: [['Red']] })).status, 410);

  // Codex ended its turn without waiting: the answer is the next message, in the same session.
  const later = await startWith('a quiz for later');
  await replyDone(later);
  const q4 = await openQuestion(later);
  assert.equal((await phone('POST', `/api/ws/conversations/${later}/questions/${q4.id}`, { answers: [['Blue']] })).status, 200);
  await replyDone(later, 2);
  const c = await conv(later);
  assert.deepEqual(c.messages.map((m: any) => m.role), ['user', 'assistant', 'user', 'assistant']);
  assert.equal(questionOf(c.messages[1]).state, 'answered');
  assert.equal(textOf(c.messages[2]), 'Blue');
  assert.equal(c.messages[1].sessionId, c.messages[3].sessionId);
});

test('Codex stands still for a question: descriptions, own words, a password that is never kept, and taking it back', async () => {
  const id = await startWith('a survey', 'agent');
  const q = await openQuestion(id);
  assert.equal(q.waits, true);
  assert.deepEqual(q.questions[0].options[0], { label: 'SQLite', detail: 'One file, no server' });
  assert.equal(q.questions[1].secret, true);
  const url = `/api/ws/conversations/${id}/questions/${q.id}`;
  assert.equal((await phone('POST', url, { answers: [['MariaDB'], ['correct-horse']] })).status, 200);
  const m = await replyDone(id);
  assert.match(textOf(m), /heard: MariaDB, password of 13/);
  assert.deepEqual(questionOf(m).answers, [['MariaDB'], ['•••']]);
  const everything = fs.readdirSync(cfg.paths.data, { recursive: true, withFileTypes: true }).filter((f) => f.isFile() && /\.(db|sqlite|db-wal|log|json|jsonl)$/.test(f.name));
  assert.ok(everything.length);
  for (const f of everything) assert.ok(!fs.readFileSync(path.join(f.parentPath, f.name)).includes('correct-horse'), f.name);

  const back = await startWith('a survey to withdraw', 'agent');
  const q2 = await openQuestion(back);
  const m2 = await replyDone(back);
  assert.equal(questionOf(m2).state, 'expired');
  assert.equal((await phone('POST', `/api/ws/conversations/${back}/questions/${q2.id}`, { answers: [['SQLite'], []] })).status, 410);
});

test('Codex passes on an MCP server’s form, checked before it is sent, and asks before an MCP tool runs', async () => {
  const id = await startWith('an mcpform', 'agent');
  const q = await openQuestion(id);
  assert.deepEqual([q.from, q.text], ['mini', 'Details of the booking']);
  assert.deepEqual(q.questions.map((x: any) => [x.title, x.required, !!x.many, x.suggested]), [['Your name', true, false, undefined], ['Guests', true, false, undefined], ['Window seat', false, false, ['Yes']], ['Day', false, false, undefined], ['Extras', false, true, undefined]]);
  const url = `/api/ws/conversations/${id}/questions/${q.id}`;
  for (const [answers, why] of [
    [[['Ann'], [], [], [], []], /“Guests” needs an answer/],
    [[['A'], ['2'], [], [], []], /at least 2 characters/],
    [[['Ann'], ['two'], [], [], []], /whole number/],
    [[['Ann'], ['9'], [], [], []], /at most 8/],
    [[['Ann'], ['2'], [], ['Monday'], []], /isn’t offered/],
  ] as [string[][], RegExp][]) {
    const r = await phone('POST', url, { answers });
    assert.equal(r.status, 400);
    assert.match(r.json.error, why);
  }
  assert.equal((await phone('POST', url, { answers: [['Ann'], ['2'], ['No'], ['Saturday'], ['menu', 'music']] })).status, 200);
  assert.ok(textOf(await replyDone(id)).includes('[heard: {"action":"accept","content":{"name":"Ann","guests":2,"window":false,"day":"sat","extras":["menu","music"]},"_meta":null}]'));

  const no = await startWith('an mcpform', 'agent');
  const q2 = await openQuestion(no);
  await phone('POST', `/api/ws/conversations/${no}/questions/${q2.id}`, { skip: true });
  assert.ok(textOf(await replyDone(no)).includes('{"action":"decline","content":null'));

  const tool = await startWith('an mcptool', 'agent');
  const p = await pendingPermission(tool);
  assert.deepEqual([p.kind, p.title, p.options], ['tool', 'mini: save_note', ['allow', 'allow-session', 'deny']]);
  assert.match(p.detail, /Saves a note[^]*"text": "hello"/);
  await phone('POST', `/api/ws/conversations/${tool}/permissions/${encodeURIComponent(p.id)}`, { decision: 'allow-session' });
  assert.ok(textOf(await replyDone(tool)).includes('{"action":"accept","content":{},"_meta":{"persist":"session"}}'));
  // A chat only talks: no tool runs from there.
  assert.ok(textOf(await replyDone(await startWith('an mcptool'))).includes('{"action":"decline"'));
});

test('Codex: reaching the plan limit pauses the profile once; resuming lets it run again', async () => {
  const codex = await profileOf('codex');
  const c = (await admin('POST', '/api/ws/conversations', { profileId: codex.id })).json;
  await admin('POST', `/api/ws/conversations/${c.id}/messages`, { text: 'hit the limit' });
  const done = await settled(c.id);
  const errors = done.messages.at(-1).content.filter((b: any) => b.type === 'error');
  assert.equal(errors.length, 1, 'shown once');
  assert.equal(errors[0].code, 'limit_reached');
  const refused = await admin('POST', `/api/ws/conversations/${c.id}/messages`, { text: 'again' });
  assert.equal(refused.status, 409);
  assert.equal(refused.json.code, 'limit_reached');
  assert.match(refused.json.error, /resets/);
  assert.equal((await phone('POST', `/api/ws/profiles/${codex.id}/resume`, {})).status, 200);
  const ok = await admin('POST', `/api/ws/conversations/${c.id}/messages`, { text: 'fine now' });
  assert.equal(ok.status, 200, ok.text);
  await settled(c.id);
});

test('Codex: Stop interrupts a streaming reply and keeps what arrived', async () => {
  const codex = await profileOf('codex');
  const c = (await admin('POST', '/api/ws/conversations', { profileId: codex.id })).json;
  await admin('POST', `/api/ws/conversations/${c.id}/messages`, { text: 'something slow' });
  await until('some output', async () => lastText(await conv(c.id)).length > 10 || undefined);
  assert.equal((await phone('POST', `/api/ws/conversations/${c.id}/interrupt`, {})).status, 200);
  const done = await settled(c.id);
  assert.equal(done.messages.at(-1).status, 'interrupted');
  assert.match(lastText(done), /word0/);
  assert.ok(!lastText(done).includes('word59'));
});

// ---------------------------------------------------------------- Claude Code

test('opening the usage page brings Claude Code’s plan limits, without a turn', async () => {
  const claude = await profileOf('claude-code');
  const limits = await until('the limits', async () => (await phone('GET', '/api/ws/usage')).json.profiles.find((p: any) => p.profileId === claude.id).rateLimits);
  assert.deepEqual(limits.windows.map((w: any) => [w.label, w.usedPercent]), [['5 hours', 42], ['Week', 15]]);
  assert.ok(limits.windows.every((w: any) => w.resetsAt > Date.now()));
  assert.equal(limits.reached, false);
  const usage = (await admin('GET', '/api/ws/usage')).json.profiles.find((p: any) => p.profileId === claude.id);
  assert.equal(usage.usageKind, 'quota');
  assert.equal(usage.today.events, 0, 'asking is not a turn');
  // The sidebar and the account cards have them from the start, without the usage page.
  for (const p of ['/api/ws/bootstrap', '/api/ws/profiles']) {
    const list = (await phone('GET', p)).json.profiles;
    assert.deepEqual(list.find((x: any) => x.id === claude.id).rateLimits, usage.rateLimits, p);
  }
});

test('Antigravity’s limits, which only the monitor reads, reach the workspace as soon as they are read', async () => {
  const agy = await profileOf('antigravity');
  const known = async () => (await phone('GET', '/api/ws/bootstrap')).json.profiles.find((p: any) => p.id === agy.id).rateLimits;
  assert.equal(await known(), undefined);
  const quota = [{ label: 'Gemini · 5 hours', usedPercent: 25 }];
  agents.list = [...agents.list, { id: 'antigravity', installed: false, quota }];
  agents.emit('update', agents.list);
  const first = await known();
  assert.deepEqual([first.windows, first.reached], [quota, false]);
  agents.emit('update', agents.list);
  assert.equal((await known()).updatedAt, first.updatedAt, 'the same numbers are not news');
  agents.list = agents.list.filter((a: any) => a.id !== 'antigravity');
  agents.emit('update', agents.list);
});

test('Claude Code headless needs an explicit opt-in, then chats through the user’s own CLI', async () => {
  const claude = await profileOf('claude-code');
  const c = (await admin('POST', '/api/ws/conversations', { profileId: claude.id })).json;
  const off = await admin('POST', `/api/ws/conversations/${c.id}/messages`, { text: 'hi' });
  assert.equal(off.status, 400);
  assert.match(off.json.error, /headless/i);

  const noConfirm = await admin('PATCH', `/api/ws/profiles/${claude.id}`, { settings: { allowHeadless: true } });
  assert.equal(noConfirm.status, 400);
  assert.equal(noConfirm.json.code, 'needs_confirm');
  assert.notEqual((await phone('PATCH', `/api/ws/profiles/${claude.id}`, { settings: { allowHeadless: true }, confirm: true })).status, 200);
  assert.equal((await admin('PATCH', `/api/ws/profiles/${claude.id}`, { settings: { allowHeadless: true }, confirm: true })).status, 200);

  await admin('POST', `/api/ws/conversations/${c.id}/messages`, { text: 'hi' });
  const done = await settled(c.id);
  assert.equal(lastText(done), 'Hi from fake Claude.');
  const reply = done.messages.at(-1);
  assert.equal(reply.usage.costUsd, 0.0123);
  assert.equal(reply.usage.costSource, 'provider');
  assert.equal(done.sessions.at(-1).nativeSessionId.length, 36);
});

test('Claude Code agent mode asks through the permission server, and the answer reaches the CLI', async () => {
  const claude = await profileOf('claude-code');
  const c = (await admin('POST', '/api/ws/conversations', { profileId: claude.id, mode: 'agent', workingDir: project })).json;
  await admin('POST', `/api/ws/conversations/${c.id}/messages`, { text: 'run something' });
  const perm = await pendingPermission(c.id);
  assert.equal(perm.kind, 'command');
  assert.deepEqual(perm.options, ['allow', 'deny']);
  await phone('POST', `/api/ws/conversations/${c.id}/permissions/${encodeURIComponent(perm.id)}`, { decision: 'allow' });
  const done = await settled(c.id);
  const tool = done.messages.at(-1).content.find((b: any) => b.type === 'tool_call');
  assert.equal(tool.status, 'completed');
  assert.equal(tool.output, 'hi-from-fake-claude');

  await admin('POST', `/api/ws/conversations/${c.id}/messages`, { text: 'run it again' });
  const second = await pendingPermission(c.id);
  await admin('POST', `/api/ws/conversations/${c.id}/permissions/${encodeURIComponent(second.id)}`, { decision: 'deny' });
  const after2 = await settled(c.id);
  assert.equal(after2.messages.at(-1).content.find((b: any) => b.type === 'tool_call').status, 'declined');
});

test('Claude Code works in the chosen folder, and a project’s own settings need a yes first, again when they change', async () => {
  const claude = await profileOf('claude-code');
  const folder = path.join(dir, 'with-settings');
  const own = path.join(folder, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(own), { recursive: true });
  const start = async (mode: string) => (await admin('POST', '/api/ws/conversations', { profileId: claude.id, mode, ...(mode === 'agent' ? { workingDir: folder } : {}) })).json.id as string;
  const where = async (id: string) => assert.equal((await admin('POST', `/api/ws/conversations/${id}/messages`, { text: 'where' })).status, 200);
  const chat = await start('chat');
  await where(chat);
  assert.equal(lastText(await settled(chat)), path.join(cfg.paths.data, 'workspace', 'scratch', chat));

  const id = await start('agent');
  await where(id);
  assert.equal(lastText(await settled(id)), fs.realpathSync.native(folder));

  const answer = async (decision: string) => {
    const q = await pendingPermission(id);
    assert.match(q.title, /own Claude Code settings/);
    assert.ok(q.detail.includes(own), q.detail);
    await admin('POST', `/api/ws/conversations/${id}/permissions/${encodeURIComponent(q.id)}`, { decision });
    return settled(id);
  };
  fs.writeFileSync(own, '{"hooks":{}}');
  await where(id);
  const no = (await answer('deny')).messages.at(-1);
  assert.deepEqual([no.status, no.content.find((b: any) => b.type === 'error').code], ['error', 'automation_declined']);
  await where(id);
  assert.equal(lastText(await answer('allow')), fs.realpathSync.native(folder));
  await where(id);
  assert.equal(lastText(await settled(id)), fs.realpathSync.native(folder), 'asked once');
  fs.writeFileSync(own, '{"hooks":{"Stop":[]}}');
  await where(id);
  await answer('allow');
  // Trusted in Claude Code itself: nothing to ask.
  const folders = agents.folders;
  agents.folders = () => [{ path: folder, name: 'x', trustedBy: ['claude'] }];
  try {
    fs.writeFileSync(own, '{}');
    await where(id);
    assert.equal((await settled(id)).messages.at(-1).status, 'complete');
  } finally {
    agents.folders = folders;
  }
});

test('Claude Code with an API key behind a subscription profile is stopped before anything is sent', async () => {
  const claude = await profileOf('claude-code');
  const c = (await admin('POST', '/api/ws/conversations', { profileId: claude.id })).json;
  process.env.FAKE_CLAUDE_KEY_SOURCE = 'ANTHROPIC_API_KEY';
  try {
    await admin('POST', `/api/ws/conversations/${c.id}/messages`, { text: 'hi' });
    const done = await settled(c.id);
    const err = done.messages.at(-1).content.find((b: any) => b.type === 'error');
    assert.equal(err.code, 'api_key_in_use');
    assert.ok(!lastText(done).includes('Hi from fake Claude'));
  } finally {
    delete process.env.FAKE_CLAUDE_KEY_SOURCE;
  }
});

// ---------------------------------------------------------------- handoff

test('Antigravity: chat, then agent mode with an approval from the phone, a diff, and its account on the PC only', async () => {
  const p = await profileOf('antigravity');
  assert.equal(p.status.signedIn, true);
  assert.equal(p.status.billing, 'subscription');
  assert.ok(!JSON.stringify(p).includes('example.com'), 'the address stays out of the app');
  assert.equal((await admin('POST', '/api/ws/profiles', { providerId: 'antigravity', displayName: 'Second', isolated: true })).status, 400);
  assert.equal((await admin('PATCH', `/api/ws/profiles/${p.id}`, { settings: { agentApprovals: 'auto' } })).json.code, 'needs_confirm');

  const c = (await phone('POST', '/api/ws/conversations', { profileId: p.id })).json;
  await phone('POST', `/api/ws/conversations/${c.id}/messages`, { text: 'Hi' });
  assert.equal(lastText(await settled(c.id)), 'Hello from **Antigravity** 你好 👋');
  await phone('POST', `/api/ws/conversations/${c.id}/messages`, { text: 'force' });
  const chat = await settled(c.id);
  assert.match(lastText(chat), /declined/);
  assert.ok(!chat.messages.at(-1).content.some((b: any) => b.type === 'permission'));

  const on = await phone('POST', `/api/ws/conversations/${c.id}/mode`, { mode: 'agent', workingDir: project, confirm: true });
  assert.equal(on.status, 200, on.text);
  await phone('POST', `/api/ws/conversations/${c.id}/messages`, { text: 'read and edit' });
  const perm = await pendingPermission(c.id);
  assert.equal(perm.title, 'Edit hello.txt');
  assert.deepEqual(perm.options, ['allow', 'deny']);
  assert.equal((await phone('POST', `/api/ws/conversations/${c.id}/permissions/${encodeURIComponent(perm.id)}`, { decision: 'allow-session' })).status, 400, 'not offered, not accepted');
  assert.equal((await phone('POST', `/api/ws/conversations/${c.id}/permissions/${encodeURIComponent(perm.id)}`, { decision: 'allow' })).status, 200);
  const again = await admin('POST', `/api/ws/conversations/${c.id}/permissions/${encodeURIComponent(perm.id)}`, { decision: 'deny' });
  assert.equal(again.json.code, 'already_answered');
  const done = await settled(c.id);
  assert.match(lastText(done), /Wrote hello\.txt/);
  assert.equal(done.messages.at(-1).content.find((b: any) => b.type === 'permission').by, 'Test iPhone');
  const diff = await phone('GET', `/api/ws/conversations/${c.id}/diff`);
  assert.match(JSON.stringify(diff.json), /hello\.txt/);
  fs.rmSync(path.join(project, 'hello.txt'));
  assert.deepEqual((await phone('GET', `/api/ws/profiles/${p.id}/models`)).json.models.map((m: any) => m.id), ['gemini-4-neon', 'gemini-4-carbon', 'gemini-pro-orchestrator']);
});

test('opencode: chat, then agent mode with an approval from the phone, and a question with answers', async () => {
  const p = await profileOf('opencode');
  assert.deepEqual([p.billingType, p.metered, p.status.signedIn], ['subscription', false, true]);
  assert.equal((await admin('PATCH', `/api/ws/profiles/${p.id}`, { settings: { apiEnabled: true } })).json.code, 'needs_confirm', 'models that may be billed need a yes');
  const { models } = (await phone('GET', `/api/ws/profiles/${p.id}/models`)).json;
  const model = models.find((m: any) => m.isDefault).id;

  const c = (await phone('POST', '/api/ws/conversations', { profileId: p.id, mode: 'agent', workingDir: project, model })).json;
  assert.equal(c.mode, 'agent', JSON.stringify(c));
  await phone('POST', `/api/ws/conversations/${c.id}/messages`, { text: 'please edit' });
  const perm = await pendingPermission(c.id);
  assert.equal((await phone('POST', `/api/ws/conversations/${c.id}/permissions/${encodeURIComponent(perm.id)}`, { decision: 'allow' })).status, 200);
  const done = await settled(c.id);
  assert.equal(done.messages.at(-1).status, 'complete');
  assert.equal(done.messages.at(-1).content.find((b: any) => b.type === 'permission').by, 'Test iPhone');
  assert.deepEqual([done.context.used > 0, done.context.size, done.context.long], [true, 200000, false]);
});

test('Ollama: a profile without a key or a budget, answered by the program on this PC', async (t) => {
  const seen: any[] = [];
  const { fakeServer } = await import('./api-server.ts');
  const srv = await fakeServer((req, res) => {
    const json = (b: unknown) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(b));
    if (req.url === '/api/version') return json({ version: '0.20.1' });
    if (req.url === '/api/tags') return json({ models: [{ name: 'tiny:1b', model: 'tiny:1b', digest: 'a' }] });
    if (req.url === '/api/show') return json({ capabilities: ['completion'] });
    if (req.url === '/api/ps') return json({ models: [{ model: 'tiny:1b', context_length: 4096 }] });
    seen.push(req.body);
    res.writeHead(200).end(`${JSON.stringify({ message: { content: 'From this PC' }, done: false })}\n${JSON.stringify({ message: { content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 3000, eval_count: 4 })}\n`);
  });
  t.after(srv.close);
  const made = await admin('POST', '/api/ws/profiles', { providerId: 'ollama', displayName: 'On this PC', settings: { baseUrl: srv.url, contextTokens: 4096 } });
  assert.equal(made.status, 200, made.text);
  const p = made.json;
  assert.deepEqual([p.metered, p.billingType, p.billingLabel], [false, 'local', 'Local']);
  assert.equal((await admin('PATCH', `/api/ws/profiles/${p.id}`, { settings: { apiEnabled: true } })).json.code, 'needs_confirm', 'cloud models need a yes');
  const c = (await phone('POST', '/api/ws/conversations', { profileId: p.id })).json;
  await phone('POST', `/api/ws/conversations/${c.id}/messages`, { text: 'Hi' });
  const v = await settled(c.id);
  assert.equal(lastText(v), 'From this PC');
  assert.deepEqual(v.context, { used: 3004, size: 4096, long: true });
  assert.deepEqual([seen[0].model, seen[0].options], ['tiny:1b', { num_ctx: 4096 }]);
  const u = (await admin('GET', '/api/ws/usage')).json.profiles.find((x: any) => x.profileId === p.id);
  assert.deepEqual([u.billingType, u.metered, u.today.inputTokens], ['local', false, 3000]);
  await admin('DELETE', `/api/ws/profiles/${p.id}`);
});

// ---------------------------------------------------------------- long conversations

test('a long conversation is noticed, and goes on in a new session of the same profile with the text the user saw', async () => {
  const codex = await profileOf('codex');
  const c = (await phone('POST', '/api/ws/conversations', { profileId: codex.id })).json;
  const say = async (text: string) => {
    await phone('POST', `/api/ws/conversations/${c.id}/messages`, { text });
    return settled(c.id);
  };
  assert.deepEqual((await say('Never use tabs.')).context, { used: 120, size: 200000, long: false });
  const full = await say('now fill-up');
  assert.deepEqual(full.context, { used: 150020, size: 200000, long: true });
  const before = full.sessions.at(-1);

  const pv = (await phone('POST', `/api/ws/conversations/${c.id}/handoff/preview`, { toProfileId: codex.id, strategy: 'checkpoint' })).json;
  assert.deepEqual([pv.strategy, pv.crossProvider, pv.crossAccount], ['checkpoint', false, false]);
  assert.match(pv.text, /Never use tabs/);
  const go = { toProfileId: codex.id, strategy: 'checkpoint', text: 'KEY POINTS' };
  assert.equal((await phone('POST', `/api/ws/conversations/${c.id}/handoff`, go)).json.code, 'needs_confirm');
  assert.equal((await phone('POST', `/api/ws/conversations/${c.id}/handoff`, { ...go, confirm: true })).status, 200);
  const fresh = (await phone('GET', `/api/ws/conversations/${c.id}`)).json;
  assert.equal(fresh.context, undefined);
  assert.equal(fresh.sessions.filter((s: any) => s.status !== 'closed').length, 1);
  const next = await say('and now?');
  assert.notEqual(next.sessions.at(-1).nativeSessionId, before.nativeSessionId);
  assert.deepEqual(next.context, { used: 120, size: 200000, long: false });
  const chars = Number(/got (\d+) chars/.exec(lastText(next))![1]);
  assert.ok(chars > 'KEY POINTSand now?'.length && chars < 1000, 'the text went along, and nothing else');
});

// ---------------------------------------------------------------- model and thinking level

test('the versions of Claude Code’s models are offered, and one can be chosen and given up again', async () => {
  const claude = await profileOf('claude-code');
  const { models } = (await phone('GET', `/api/ws/profiles/${claude.id}/models`)).json;
  assert.deepEqual(models.find((m: any) => m.isDefault), { id: 'opus', label: 'Opus 5.6 (latest)', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], isDefault: true, defaultEffort: 'medium' });
  assert.ok(models.some((m: any) => m.id === 'claude-opus-5-5' && m.label === 'Opus 5.5'));
  const c = (await phone('POST', '/api/ws/conversations', { profileId: claude.id, model: 'claude-opus-5-5' })).json;
  const ask = async () => {
    await phone('POST', `/api/ws/conversations/${c.id}/messages`, { text: 'which level?' });
    return lastText(await settled(c.id));
  };
  assert.match(await ask(), /^model=claude-opus-5-5 effort=none/);
  await phone('PATCH', `/api/ws/conversations/${c.id}`, { model: null });
  assert.match(await ask(), /^model=claude-opus-5-6 effort=none/, 'the default is named, or Claude Code would stay with the last one');
  assert.match(await ask(), /^model=none/);
});

test('the thinking level is chosen apart from the model, kept with the conversation and shown on the reply', async () => {
  const claude = await profileOf('claude-code');
  process.env.CLAUDE_CODE_EFFORT_LEVEL = 'low'; // would win over the flag
  try {
    const c = (await phone('POST', '/api/ws/conversations', { profileId: claude.id, model: 'opus', effort: 'max' })).json;
    assert.deepEqual([c.model, c.effort], ['opus', 'max']);
    await phone('POST', `/api/ws/conversations/${c.id}/messages`, { text: 'which level?' });
    let v = await settled(c.id);
    assert.equal(lastText(v), 'model=opus effort=max env=none');
    assert.equal(v.messages.at(-1).effort, 'max');

    const only = (await phone('PATCH', `/api/ws/conversations/${c.id}`, { effort: 'high' })).json;
    assert.deepEqual([only.model, only.effort], ['opus', 'high'], 'the level alone');
    const both = (await phone('PATCH', `/api/ws/conversations/${c.id}`, { model: 'sonnet', effort: 'low' })).json;
    assert.deepEqual([both.model, both.effort], ['sonnet', 'low']);
    const model = (await phone('PATCH', `/api/ws/conversations/${c.id}`, { model: 'haiku' })).json;
    assert.deepEqual([model.model, model.effort], ['haiku', undefined], 'another model starts at its own default');
    await phone('POST', `/api/ws/conversations/${c.id}/messages`, { text: 'which level?' });
    v = await settled(c.id);
    assert.equal(lastText(v), 'model=haiku effort=none env=low', 'nothing chosen: Claude Code’s own setting counts');
    assert.equal(v.messages.at(-1).effort, undefined);

    const md = await phone('GET', `/api/ws/conversations/${c.id}/export`);
    assert.match(md.text, /\(max\)/);
    for (const effort of ['--dangerously-skip-permissions', 'High', 'a b', 5]) {
      assert.equal((await phone('PATCH', `/api/ws/conversations/${c.id}`, { effort })).status, 400, String(effort));
      assert.equal((await phone('POST', '/api/ws/conversations', { profileId: claude.id, effort })).status, 400, String(effort));
    }
  } finally {
    delete process.env.CLAUDE_CODE_EFFORT_LEVEL;
  }
});

test('Codex: the level is set for a turn only when it changes, and back to the user’s own setting', async () => {
  const codex = await profileOf('codex');
  const models = (await phone('GET', `/api/ws/profiles/${codex.id}/models`)).json.models;
  assert.deepEqual(models.map((m: any) => [m.id, m.efforts, m.defaultEffort]).slice(0, 2), [
    ['fake-model', ['low', 'medium', 'high', 'xhigh'], 'medium'], // "medium" is from config.toml
    ['fake-mini', ['low', 'high'], 'low'], // which this model doesn't take
  ]);
  const c = (await phone('POST', '/api/ws/conversations', { profileId: codex.id })).json;
  const used: unknown[] = [];
  for (const patch of [{}, { effort: 'xhigh' }, {}, { effort: null }, { model: 'fake-mini', effort: null }]) {
    if (Object.keys(patch).length) assert.equal((await phone('PATCH', `/api/ws/conversations/${c.id}`, patch)).status, 200);
    await phone('POST', `/api/ws/conversations/${c.id}/messages`, { text: 'Hello' });
    used.push((await settled(c.id)).messages.at(-1).effort);
  }
  assert.deepEqual(used, ['medium', 'xhigh', 'xhigh', 'medium', 'low']);
  const all = fs.readFileSync(codexLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.deepEqual(all.filter((m) => m.method === 'turn/start').slice(-5).map((m) => m.params.effort), [undefined, 'xhigh', undefined, 'medium', 'low']);
});

test('switching provider: preview, consent, and exactly the previewed text goes to the new provider once', async () => {
  const codex = await profileOf('codex');
  const claude = await profileOf('claude-code');
  const c = (await admin('POST', '/api/ws/conversations', { profileId: codex.id })).json;
  await admin('POST', `/api/ws/conversations/${c.id}/messages`, { text: 'remember the word PELICAN' });
  await settled(c.id);
  const pv = (await admin('POST', `/api/ws/conversations/${c.id}/handoff/preview`, { toProfileId: claude.id })).json;
  assert.equal(pv.crossProvider, true);
  assert.equal(pv.needsConsent, true);
  assert.match(pv.text, /PELICAN/);
  const refused = await admin('POST', `/api/ws/conversations/${c.id}/handoff`, { toProfileId: claude.id, strategy: pv.strategy, text: pv.text });
  assert.equal(refused.status, 400);
  const ok = await admin('POST', `/api/ws/conversations/${c.id}/handoff`, { toProfileId: claude.id, strategy: pv.strategy, text: 'EDITED CONTEXT', confirm: true });
  assert.equal(ok.status, 200, ok.text);
  const v = await conv(c.id);
  assert.equal(v.conversation.activeProfileId, claude.id);
  assert.ok(v.messages.some((m: any) => m.content.some((b: any) => b.type === 'handoff')));
});

// ---------------------------------------------------------------- API keys

test('API keys: stored encrypted, never returned, never in the database; API usage is off until confirmed', { skip: process.platform !== 'win32' }, async () => {
  const created = await admin('POST', '/api/ws/profiles', { providerId: 'openai-api', displayName: 'Test API', settings: { apiEnabled: true } });
  assert.equal(created.status, 200, created.text);
  assert.equal(created.json.settings.apiEnabled, false, 'a new API profile never starts with billing on');
  const id = created.json.id;
  const key = 'sk-test-' + 'x'.repeat(40);
  const put = await admin('PUT', `/api/ws/profiles/${id}/key`, { key });
  assert.equal(put.status, 200, put.text);
  assert.ok(!put.text.includes(key));
  const all = await admin('GET', '/api/ws/profiles');
  assert.ok(!all.text.includes(key) && !all.text.includes('credentialRef') && !all.text.includes('configDir'));
  assert.equal(all.json.profiles.find((p: any) => p.id === id).hasKey, true);
  ws.repo.db.exec('pragma wal_checkpoint(full)');
  const files = [...walk(cfg.paths.data)];
  for (const f of files) assert.ok(!fs.readFileSync(f).includes(key), `${path.relative(cfg.paths.data, f)} must not contain the key`);

  const bad = await admin('PATCH', `/api/ws/profiles/${id}`, { settings: { baseUrl: 'javascript:alert(1)' } });
  assert.equal(bad.status, 400);
  const c = (await admin('POST', '/api/ws/conversations', { profileId: id })).json;
  const off = await admin('POST', `/api/ws/conversations/${c.id}/messages`, { text: 'hi' });
  assert.equal(off.json.code, 'api_disabled');
  assert.equal((await admin('PATCH', `/api/ws/profiles/${id}`, { settings: { apiEnabled: true } })).json.code, 'needs_confirm');
});

// ---------------------------------------------------------------- import and validation

test('import: a ChatGPT export (zip) becomes local copies, once', async () => {
  const exportJson = JSON.stringify([
    {
      id: 'chat-1',
      title: 'Trip plans',
      create_time: 1700000000,
      current_node: 'n2',
      mapping: {
        n0: { id: 'n0', message: null, parent: null, children: ['n1'] },
        n1: { id: 'n1', parent: 'n0', children: ['n2'], message: { author: { role: 'user' }, create_time: 1700000001, content: { content_type: 'text', parts: ['Plan a trip <script>x</script>'] } } },
        n2: { id: 'n2', parent: 'n1', children: [], message: { author: { role: 'assistant' }, create_time: 1700000002, content: { content_type: 'text', parts: ['Sure.'] } } },
      },
    },
  ]);
  const zip = makeZip([{ name: 'conversations.json', data: Buffer.from(exportJson) }]);
  const r1 = await request(ADMIN, 'POST', '/api/ws/import', { headers: { ...H, 'Content-Type': 'application/zip' }, raw: zip });
  assert.equal(r1.status, 200, r1.text);
  assert.equal(r1.json.kind, 'chatgpt');
  assert.equal(r1.json.imported, 1);
  const r2 = await request(ADMIN, 'POST', '/api/ws/import', { headers: { ...H, 'Content-Type': 'application/zip' }, raw: zip });
  assert.equal(r2.json.imported, 0);
  assert.equal(r2.json.duplicates, 1);
  const found = (await admin('GET', '/api/ws/conversations?q=Trip')).json.conversations;
  assert.equal(found.length, 1);
  assert.equal(found[0].source, 'import:chatgpt:chat-1');
  const route = `/api/ws/conversations/${found[0].id}`;
  const blocked = await admin('POST', `${route}/messages`, { text: 'continue' });
  assert.equal(blocked.status, 400);
  assert.match(blocked.json.error, /choose an agent/i);
  const toProfileId = (await profileOf('codex')).id;
  const preview = (await admin('POST', `${route}/handoff/preview`, { toProfileId })).json;
  assert.match(preview.text, /Plan a trip/);
  assert.match(preview.text, /Sure\./);
  const handoff = await admin('POST', `${route}/handoff`, { toProfileId, strategy: preview.strategy, text: preview.text, confirm: true });
  assert.equal(handoff.status, 200, handoff.text);
  assert.equal((await conv(found[0].id)).conversation.activeProfileId, toProfileId);
  const bad = await request(ADMIN, 'POST', '/api/ws/import', { headers: { ...H, 'Content-Type': 'application/zip' }, raw: Buffer.from('not a zip') });
  assert.equal(bad.status, 400);
});

/** Every file below a folder with its content, to show that nothing in it changed. */
const contents = (root: string) => Object.fromEntries((fs.readdirSync(root, { recursive: true }) as string[]).filter((f) => fs.statSync(path.join(root, f)).isFile()).sort().map((f) => [f, fs.readFileSync(path.join(root, f), 'utf8')]));
const local = async () => (await admin('GET', '/api/ws/import/local')).json as { profileId: string; providerId: string; conversations: any[]; problem?: string }[];
const texts = (c: any) => c.messages.filter((m: any) => m.role !== 'event').map((m: any) => `${m.role}: ${m.content.map((b: any) => b.text).join('')}`);

test('import from this PC: lists what the agents keep, without the workspace’s own, and copies only the text', async () => {
  const before = [contents(cfg.paths.claudeHome), contents(cfg.paths.agyHome)];
  const list = await local();
  const of = (id: string) => list.find((s) => s.providerId === id)!;
  assert.deepEqual(list.map((s) => [s.providerId, s.problem]).sort(), [['antigravity', undefined], ['claude-code', undefined], ['codex', undefined], ['opencode', undefined]]);
  // Not the workspace's own thread, nor one that is a part of another.
  assert.deepEqual(of('codex').conversations.map((c) => [c.title, c.folder]), [['Fix the login page', project], ['Which index does this query need?', 'Z:\\no\\such\\folder'], ['Morning check', process.cwd()]]);
  assert.deepEqual(of('claude-code').conversations.map((c) => c.title), ['Dark theme and print view', 'What does this regex do?']);
  assert.deepEqual(of('antigravity').conversations.map((c) => [c.id, c.title, c.folder]), [[AGY_ID, 'Plan the database move', project]]);
  assert.ok(list.every((s) => s.conversations.every((c) => c.updatedAt > 1.7e12 && c.conversationId === undefined)));

  const take = async (provider: string, id: string) => {
    const r = await admin('POST', '/api/ws/import/local', { profileId: of(provider).profileId, id });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.result, 'imported');
    return conv(r.json.conversationId);
  };
  const claude = await take('claude-code', CLAUDE_ID);
  assert.deepEqual(texts(claude), [
    'user: Add a dark theme',
    'assistant: I will look at the styles.\n\nThe theme is **ready**.',
    'user: Now the print view\n\n[image]',
    'assistant: The print view works too.',
  ]);
  const codex = await take('codex', of('codex').conversations[0].id);
  assert.deepEqual(texts(codex), ['user: The login page is blank\n\n[image]', 'assistant: I will look at the code first.\n\nA script was **missing**. Fixed.', 'user: Thanks', 'assistant: You are welcome.']);
  const scheduled = await take('codex', of('codex').conversations[2].id);
  assert.deepEqual(texts(scheduled), ['user: Check the build every morning', 'assistant: All green.']);
  await admin('DELETE', `/api/ws/conversations/${scheduled.conversation.id}`);
  const agy = await take('antigravity', AGY_ID);
  assert.deepEqual(texts(agy), ['user: How do we move the database?', 'assistant: First a backup.\n\nThen the copy.', 'user: And the risk?', 'assistant: Small.']);
  for (const c of [claude, codex, agy]) {
    assert.ok(!/HIDDEN|ABANDONED|secret/.test(JSON.stringify(c)), JSON.stringify(c));
    // It goes on in its folder, with the profile it came from, and keeps its place in the list.
    assert.deepEqual([c.conversation.mode, c.conversation.workingDir], ['agent', fs.realpathSync.native(project)]);
    assert.match(c.messages.at(-1).content[0].text, /continues it in .*, in a new session/);
    assert.ok(c.conversation.updatedAt < Date.now() - 1000 * 60);
  }
  assert.equal(claude.conversation.activeProfileId, of('claude-code').profileId);
  assert.equal(claude.task?.objective ?? claude.task?.title, 'Add a dark theme');

  // Listed as already here; asking again changes nothing.
  const again = await local();
  assert.deepEqual(again.flatMap((s) => s.conversations).filter((c) => c.conversationId).map((c) => c.conversationId).sort(), [claude, codex, agy].map((c) => c.conversation.id).sort());
  const twice = await admin('POST', '/api/ws/import/local', { profileId: of('claude-code').profileId, id: CLAUDE_ID });
  assert.deepEqual(twice.json, { result: 'duplicate', conversationId: claude.conversation.id });
  assert.deepEqual([contents(cfg.paths.claudeHome), contents(cfg.paths.agyHome)], before);
  // Taken again right away, although the copy it was read from is still open.
  await admin('DELETE', `/api/ws/conversations/${agy.conversation.id}`);
  const agyAgain = await take('antigravity', AGY_ID);
  assert.deepEqual(texts(agyAgain), texts(agy));
  assert.equal((await local()).find((s) => s.providerId === 'antigravity')!.conversations[0].conversationId, agyAgain.conversation.id);
});

test('import from this PC: the next message goes on in a copy of the session, the ones after that in the same copy', async () => {
  const before = [contents(cfg.paths.claudeHome), contents(cfg.paths.agyHome)];
  const claudeProfile = await profileOf('claude-code');
  await admin('PATCH', `/api/ws/profiles/${claudeProfile.id}`, { settings: { allowHeadless: true }, confirm: true });
  const imported = (await local()).flatMap((s) => s.conversations.filter((c) => c.conversationId).map((c) => ({ ...c, providerId: s.providerId })));
  assert.equal(imported.length, 3);
  for (const c of imported) {
    const say = async (text: string) => {
      const r = await admin('POST', `/api/ws/conversations/${c.conversationId}/messages`, { text });
      assert.equal(r.status, 200, r.text);
      const done = await settled(c.conversationId);
      assert.equal(done.messages.at(-1).status, 'complete', JSON.stringify(done.messages.at(-1)));
      return done;
    };
    const first = await say('recall please');
    const copy = first.sessions.at(-1).nativeSessionId;
    assert.ok(copy && copy !== c.id, `${c.providerId}: ${copy}`);
    const second = await say('recall once more');
    assert.equal(second.sessions.at(-1).nativeSessionId, copy);
    const want: Record<string, RegExp[]> = {
      codex: [new RegExp(`copy of ${c.id}`), new RegExp(`copy of ${c.id}`)],
      'claude-code': [new RegExp(`^copy of ${c.id}`), new RegExp(`^session ${copy}`)],
      antigravity: [/Remembered: How do we move the database\? \| And the risk\?/, /Remembered: How do we move the database\? \| And the risk\? \| recall please/],
    };
    const [a, b] = want[c.providerId];
    assert.match(lastText(first), a);
    assert.match(lastText(second), b);
  }
  assert.deepEqual([contents(cfg.paths.claudeHome), contents(cfg.paths.agyHome)], before);
  // What Antigravity's was copied through is gone; its own copy is with the workspace's sessions.
  const agyDir = path.join(cfg.paths.data, 'workspace', 'antigravity', (await profileOf('antigravity')).id);
  await until('the copies to go', async () => !fs.readdirSync(agyDir).some((f) => f.startsWith('copy-') && fs.readdirSync(path.join(agyDir, f, 'antigravity-cli', 'conversations')).length > 1));
  assert.ok(!fs.readdirSync(path.join(agyDir, 'agent', 'antigravity-cli', 'conversations')).some((f) => f.includes(AGY_ID)));
  // The copies are the workspace's own sessions: they are not offered for import.
  assert.equal((await local()).flatMap((s) => s.conversations).length, 6);
});

test('going on with a session from a phone: only when it may, with what the session has by now, and the session stays as it is', async () => {
  const claudeProfile = await profileOf('claude-code');
  const refusedYet = await phone('POST', '/api/ws/continue', { agent: 'claude', id: CLAUDE_ID });
  assert.deepEqual([refusedYet.status, refusedYet.json.code], [403, 'not_allowed']);
  store.data.devices[0].files = true;
  try {
    await admin('PATCH', `/api/ws/profiles/${claudeProfile.id}`, { settings: { allowHeadless: false } });
    const off = await phone('POST', '/api/ws/continue', { agent: 'claude', id: CLAUDE_ID });
    assert.deepEqual([off.status, off.json.code], [409, 'headless_off']);
    await admin('PATCH', `/api/ws/profiles/${claudeProfile.id}`, { settings: { allowHeadless: true }, confirm: true });

    // The copy from the test above goes as far as the session does: that one is opened.
    const before = contents(cfg.paths.claudeHome);
    const first = await phone('POST', '/api/ws/continue', { agent: 'claude', id: CLAUDE_ID });
    assert.equal(first.json.result, 'duplicate', first.text);

    // The session went on in the meantime.
    const file = (fs.readdirSync(cfg.paths.claudeHome, { recursive: true }) as string[]).map((f) => path.join(cfg.paths.claudeHome, f)).find((f) => f.endsWith(`${CLAUDE_ID}.jsonl`))!;
    const original = fs.readFileSync(file, 'utf8');
    const entries = original.trim().split('\n').map((l) => { try { return JSON.parse(l); } catch { return {}; } });
    const last = entries.findLast((e) => e.type === 'assistant' && !e.isSidechain);
    const at = new Date(Date.now() - 1000).toISOString();
    fs.appendFileSync(file, `${JSON.stringify({ type: 'user', uuid: 'aaaaaaaa-0000-4000-8000-000000000001', parentUuid: last.uuid, cwd: project, sessionId: CLAUDE_ID, timestamp: at, message: { role: 'user', content: 'And a footer' } })}\n${JSON.stringify({ type: 'assistant', uuid: 'aaaaaaaa-0000-4000-8000-000000000002', parentUuid: 'aaaaaaaa-0000-4000-8000-000000000001', cwd: project, sessionId: CLAUDE_ID, timestamp: at, message: { role: 'assistant', model: 'claude-x', content: [{ type: 'text', text: 'The footer is there.' }] } })}\n`);
    try {
      const now = await phone('POST', '/api/ws/continue', { agent: 'claude', id: CLAUDE_ID });
      assert.equal(now.json.result, 'imported', now.text);
      assert.notEqual(now.json.conversationId, first.json.conversationId);
      const c = (await phone('GET', `/api/ws/conversations/${now.json.conversationId}`)).json;
      assert.equal(texts(c).at(-1), 'assistant: The footer is there.');
      assert.deepEqual([c.conversation.mode, c.conversation.activeProfileId], ['agent', claudeProfile.id]);
      // The earlier copy had been written in: it stays where it is. Asking again opens the new one.
      assert.equal((await conv(first.json.conversationId)).conversation.archived, false);
      assert.deepEqual((await phone('POST', '/api/ws/continue', { agent: 'claude', id: CLAUDE_ID })).json.conversationId, now.json.conversationId);

      const sent = await phone('POST', `/api/ws/conversations/${now.json.conversationId}/messages`, { text: 'recall please' });
      assert.equal(sent.status, 200, sent.text);
      const done = await settled(now.json.conversationId);
      assert.equal(done.messages.at(-1).status, 'complete');
      assert.notEqual(done.sessions.at(-1).nativeSessionId, CLAUDE_ID);
      const audit = (await admin('GET', '/api/ws/audit?limit=50')).json;
      assert.ok((audit.entries ?? audit).some((a: any) => a.action === 'conversation.continue' && a.actorName === 'Test iPhone'), JSON.stringify(audit).slice(0, 300));
      await admin('DELETE', `/api/ws/conversations/${now.json.conversationId}`);
    } finally {
      fs.writeFileSync(file, original);
    }
    assert.deepEqual(contents(cfg.paths.claudeHome)[path.relative(cfg.paths.claudeHome, file)], before[path.relative(cfg.paths.claudeHome, file)]);
    for (const body of [{ agent: 'nobody', id: CLAUDE_ID }, { agent: 'claude', id: '..\\..\\state' }, {}]) assert.ok([400, 409].includes((await phone('POST', '/api/ws/continue', body)).status));
  } finally {
    delete store.data.devices[0].files;
  }
});

test('a conversation goes to the Claude app and back: one session, never two programs in it, and nothing twice', async () => {
  const claudeProfile = await profileOf('claude-code');
  await admin('PATCH', `/api/ws/profiles/${claudeProfile.id}`, { settings: { allowHeadless: true }, confirm: true });
  const real = fs.realpathSync.native(project);
  const view = (id: string, more = {}) => ({ agent: 'claude', host: 'desktop', alive: true, busy: false, sessionId: id, lastActivityAt: Date.now(), ...more }) as never;
  const send = (id: string, ask = admin) => ask('POST', `/api/ws/conversations/${id}/claude-app`);
  assert.equal((await phone('GET', '/api/ws/bootstrap')).json.claudeApp, true);
  const c = (await admin('POST', '/api/ws/conversations', { profileId: claudeProfile.id, mode: 'agent', workingDir: project })).json;
  const say = async (text: string) => {
    const r = await admin('POST', `/api/ws/conversations/${c.id}/messages`, { text });
    assert.equal(r.status, 200, r.text);
    const done = await settled(c.id);
    assert.equal(done.messages.at(-1).status, 'complete', JSON.stringify(done.messages.at(-1)));
    return done;
  };
  try {
    // Before anything was said, for a chat, and for another agent there is nothing to send.
    assert.deepEqual((await send(c.id)).json.code, 'nothing_new');
    const chat = (await admin('POST', '/api/ws/conversations', { profileId: claudeProfile.id })).json;
    assert.deepEqual((await send(chat.id)).json.code, 'not_claude');
    await admin('DELETE', `/api/ws/conversations/${chat.id}`);

    const native = (await say('recall please')).sessions.at(-1).nativeSessionId;
    hidden.length = 0;
    claudeVersion = '2.1.200';
    assert.deepEqual((await send(c.id)).json.code, 'too_old');
    claudeVersion = '2.1.358';
    hiddenCode = 1;
    assert.deepEqual([(await send(c.id)).status, (await send(c.id)).json.code], [502, 'not_opened']);
    hiddenCode = 0;
    hidden.length = 0;
    assert.deepEqual((await send(c.id, phone)).json, { ok: true });
    assert.deepEqual(hidden, [{ file: 'fake-claude.mjs', args: ['--desktop', '--resume', native], cwd: real }]);
    assert.match((await conv(c.id)).messages.at(-1).content[0].text, /^Sent to the Claude app on the PC/);
    const audit = (await admin('GET', '/api/ws/audit?limit=50')).json;
    assert.ok(audit.entries.some((a: any) => a.action === 'conversation.claude-app' && a.actorName === 'Test iPhone'));

    // Written there: it appears here, once, also while the phone looks at it.
    const dirOf = path.join(cfg.paths.claudeHome, 'projects', real.replace(/[^a-zA-Z0-9]/g, '-'));
    let session = native;
    let parent: string | null = null;
    let n = 0;
    const write = (role: 'user' | 'assistant', text: string, at = Date.now()) => {
      const uuid = `bbbbbbbb-0000-4000-8000-${String(++n).padStart(12, '0')}`;
      fs.appendFileSync(path.join(dirOf, `${session}.jsonl`), `${JSON.stringify({ type: role, uuid, parentUuid: parent, cwd: real, sessionId: session, timestamp: new Date(at).toISOString(), message: { role, content: role === 'user' ? text : [{ type: 'text', text }] } })}\n`);
      parent = uuid;
      return uuid;
    };
    const early = (await conv(c.id)).messages[0].createdAt;
    write('user', 'recall please', early + 5);
    write('assistant', 'the reply from here', early + 10);
    const untouched = texts(await conv(c.id));
    assert.ok(!untouched.includes('assistant: the reply from here'), 'what came from here is not taken again');
    write('user', 'From the app');
    write('assistant', 'Half a rep');
    ws.claudeApp.seen([view(native, { busy: true })]);
    const half = await conv(c.id);
    assert.deepEqual(texts(half), untouched, 'not before the reply is complete');
    const refused = await admin('POST', `/api/ws/conversations/${c.id}/messages`, { text: 'me too' });
    assert.deepEqual([refused.status, refused.json.code], [409, 'busy_elsewhere']);
    write('assistant', 'ly, now complete.');
    ws.claudeApp.seen([view(native)]);
    await until('the reply from the app', async () => ws.repo.listMessages(c.id).some((m) => JSON.stringify(m.content).includes('now complete')));
    const both = await Promise.all([conv(c.id), conv(c.id)]);
    for (const x of both) assert.deepEqual(texts(x).slice(untouched.length), ['user: From the app', 'assistant: Half a rep\n\nly, now complete.']);
    assert.match(both[0].messages.at(-3).content[0].text, /^What follows was written in Claude Code outside this workspace/);

    // Read while a reply had only begun, because the monitor had not looked yet: the rest of it follows.
    write('user', 'And more?');
    write('assistant', 'It begins');
    assert.equal(texts(await conv(c.id)).at(-1), 'assistant: It begins');
    write('assistant', 'and ends.');
    assert.deepEqual(texts(await conv(c.id)).slice(untouched.length + 2), ['user: And more?', 'assistant: It begins\n\nand ends.']);
    assert.equal((await conv(c.id)).messages.filter((m: any) => /^What follows/.test(m.content[0].text)).length, 1, 'said once');

    // It is open there already: nothing is started again. In a terminal it has to be closed first.
    hidden.length = 0;
    assert.deepEqual((await send(c.id)).json, { ok: true, already: true });
    ws.claudeApp.seen([view(native, { host: 'cli' })]);
    assert.deepEqual((await send(c.id)).json.code, 'open_elsewhere');
    assert.equal(hidden.length, 0);

    // The monitor's button opens this conversation, not a copy of it.
    ws.claudeApp.seen([view(native)]);
    store.data.devices[0].files = true;
    await admin('PATCH', `/api/ws/conversations/${c.id}`, { archived: true });
    const back = await phone('POST', '/api/ws/continue', { agent: 'claude', id: native });
    assert.deepEqual([back.json.result, back.json.conversationId], ['duplicate', c.id]);
    assert.equal((await conv(c.id)).conversation.archived, false);

    // A device that asks first is told, for every way to go on, and nothing is written. One that doesn't goes on as before.
    const sofar = texts(await conv(c.id));
    const last = (await conv(c.id)).messages.findLast((m: any) => m.role === 'assistant').id;
    const first = (await conv(c.id)).messages[0].id;
    for (const [way, body] of [['messages', { text: 'me too' }], [`messages/${first}/edit`, { text: 'me too' }], [`messages/${last}/regenerate`, {}], ['retry', {}]] as const) {
      const asked = await phone('POST', `/api/ws/conversations/${c.id}/${way}`, { ...body, ask: true });
      assert.deepEqual([asked.status, asked.json.code], [409, 'would_copy'], way);
    }
    assert.deepEqual(texts(await conv(c.id)), sofar);

    // Written here while the app has it open: in a copy, and the reply says so. The next one goes on in that copy.
    const forked = await say('recall please');
    const copy = forked.sessions.at(-1).nativeSessionId;
    assert.notEqual(copy, native);
    assert.match(forked.messages.at(-1).content[0].text, /goes on here in a copy/);
    assert.match(lastText(forked), new RegExp(`copy of ${native}`));
    const next = await say('recall once more');
    assert.match(lastText(next), new RegExp(`^session ${copy}`));
    assert.ok(!JSON.stringify(next.messages.at(-1).content).includes('in a copy'));
    // What goes on in the app's session now is another conversation.
    write('user', 'Only in the app');
    write('assistant', 'Yes.');
    ws.claudeApp.seen([view(native)]);
    assert.ok(!texts(await conv(c.id)).includes('user: Only in the app'));
    const other = (await phone('POST', '/api/ws/continue', { agent: 'claude', id: native })).json;
    assert.equal(other.result, 'imported');
    assert.notEqual(other.conversationId, c.id);
    assert.deepEqual(texts(await conv(other.conversationId)).slice(-2), ['user: Only in the app', 'assistant: Yes.']);
    await admin('DELETE', `/api/ws/conversations/${other.conversationId}`);

    // Closed in the app, and nothing written there: the same session goes on.
    await send(c.id);
    ws.claudeApp.seen([]);
    assert.equal((await admin('POST', `/api/ws/conversations/${c.id}/messages`, { text: 'recall please', ask: true })).status, 200, 'closed there: nothing to ask');
    const same = await settled(c.id);
    assert.equal(same.sessions.at(-1).nativeSessionId, copy);
    assert.match(lastText(same), new RegExp(`^session ${copy}`));

    // A reply that came from there can be had again: from right before it.
    session = copy;
    parent = null;
    write('user', 'One more in the app');
    const end = write('assistant', 'Here it is.');
    write('user', 'recall in the app');
    write('assistant', 'To be replaced');
    const got = await conv(c.id);
    assert.deepEqual(texts(got).slice(-4), ['user: One more in the app', 'assistant: Here it is.', 'user: recall in the app', 'assistant: To be replaced']);
    const redo = await admin('POST', `/api/ws/conversations/${c.id}/messages/${got.messages.at(-1).id}/regenerate`);
    assert.equal(redo.status, 200, redo.text);
    assert.match(lastText(await settled(c.id)), new RegExp(`copy of ${copy} at ${end}`));
  } finally {
    delete store.data.devices[0].files;
    ws.claudeApp.seen([]);
    hiddenCode = 0;
    await admin('DELETE', `/api/ws/conversations/${c.id}`);
  }
});

test('import from this PC: without its folder only the text comes, and a profile has to be chosen', async () => {
  const list = await local();
  const claude = list.find((s) => s.providerId === 'claude-code')!;
  const r = await admin('POST', '/api/ws/import/local', { profileId: claude.profileId, id: CLAUDE_GONE_ID });
  assert.deepEqual([r.json.result, r.json.folder], ['imported', undefined]);
  const c = await conv(r.json.conversationId);
  assert.deepEqual([c.conversation.mode, c.conversation.activeProfileId, c.sessions.length], ['chat', undefined, 0]);
  assert.deepEqual(texts(c), ['user: What does this regex do?\nIt has three groups.', 'assistant: It matches a date.']);
  assert.match(c.messages.at(-1).content[0].text, /choose a profile first/);
  const send = await admin('POST', `/api/ws/conversations/${c.conversation.id}/messages`, { text: 'go on' });
  assert.deepEqual([send.status, send.json.code], [400, 'no_profile']);
  // Ids are checked: nothing else on the disk can be asked for.
  for (const id of ['..\\..\\state', '../../state', '', 'c1a0de00-0000-4000-8000-00000000ffff']) {
    const bad = await admin('POST', '/api/ws/import/local', { profileId: claude.profileId, id });
    assert.equal(bad.status, 400, `${id}: ${bad.text}`);
  }
  assert.equal((await admin('POST', '/api/ws/import/local', { profileId: 'nope', id: CLAUDE_ID })).status, 400);
});

test('import from this PC: when the agent no longer has the session, the text goes along instead', async () => {
  const claude = (await local()).find((s) => s.providerId === 'claude-code')!;
  const old = claude.conversations.find((c) => c.id === CLAUDE_ID).conversationId;
  await admin('DELETE', `/api/ws/conversations/${old}`);
  const id = (await admin('POST', '/api/ws/import/local', { profileId: claude.profileId, id: CLAUDE_ID })).json.conversationId;
  await admin('PATCH', `/api/ws/profiles/${claude.profileId}`, { settings: { allowHeadless: true }, confirm: true });
  process.env.FAKE_CLAUDE_LOST = '1';
  try {
    assert.equal((await admin('POST', `/api/ws/conversations/${id}/messages`, { text: 'go on' })).status, 200);
    const c = await settled(id);
    assert.equal(c.messages.at(-1).status, 'complete', JSON.stringify(c.messages.at(-1)));
    assert.match(JSON.stringify(c.messages.at(-1).content), /a new one was started with this conversation’s text/);
  } finally {
    delete process.env.FAKE_CLAUDE_LOST;
  }
});

test('inputs are checked: unknown ids, bad modes, unsafe folders, wrong image bytes', async () => {
  assert.equal((await admin('GET', '/api/ws/conversations/00000000-0000-4000-8000-000000000000')).status, 404);
  const c = (await admin('POST', '/api/ws/conversations', {})).json;
  assert.equal((await admin('POST', `/api/ws/conversations/${c.id}/mode`, { mode: 'root' })).status, 400);
  const sys = await admin('POST', `/api/ws/conversations/${c.id}/mode`, { mode: 'agent', workingDir: process.env.SystemRoot ?? 'C:\\Windows', confirm: true });
  assert.equal(sys.status, 400);
  const home = await admin('POST', `/api/ws/conversations/${c.id}/mode`, { mode: 'agent', workingDir: os.homedir(), confirm: true });
  assert.equal(home.status, 400);
  const fromPhone = await phone('POST', `/api/ws/conversations/${c.id}/mode`, { mode: 'agent', workingDir: dir, confirm: true });
  assert.ok(fromPhone.status === 400 || fromPhone.status === 403, 'a phone can only pick folders the PC already knows');
  assert.match(fromPhone.json.error, /phone|known|this PC/i);
  const notImage = await request(ADMIN, 'POST', `/api/ws/attachments?name=x.png&conversationId=${c.id}`, { headers: { ...H, 'Content-Type': 'image/png' }, raw: Buffer.from('<svg onload=alert(1)>') });
  assert.ok(notImage.status === 400 || notImage.status === 415, String(notImage.status));
  const tooLong = await admin('POST', `/api/ws/conversations/${c.id}/messages`, { text: 'x'.repeat(200_001) });
  assert.equal(tooLong.status, 400);
});

test('an updated Codex: a running reply finishes on the old one, then its new models are there without a restart', async () => {
  const boot = (await phone('GET', '/api/ws/bootstrap')).json;
  assert.deepEqual(boot.programs, [{ id: 'codex', name: 'Codex', vendor: 'OpenAI', version: '0.1.0', update: { latest: '0.2.0', available: true, state: 'idle' }, canUpdate: true }]);
  const codex = await profileOf('codex');
  const models = async () => (await admin('GET', `/api/ws/profiles/${codex.id}/models`)).json.models.map((m: any) => m.id);
  assert.deepEqual(await models(), ['fake-model', 'fake-mini']);
  const c = (await admin('POST', '/api/ws/conversations', { profileId: codex.id })).json;
  await admin('POST', `/api/ws/conversations/${c.id}/messages`, { text: 'a slow answer please' });
  await until('the reply to start', async () => ws.engine.isRunning(c.id));
  const seen: string[] = [];
  const stop = ws.engine.bus.subscribe((e) => seen.push(e.type));
  await sleep(300);

  fs.writeFileSync(codexState, '0.2.0');
  agents.list = [codexProgram('0.2.0', '0.2.0')];
  agents.emit('version-changed', { id: 'codex', name: 'Codex', from: '0.1.0', to: '0.2.0' });
  agents.emit('update', agents.list);
  agents.emit('update', agents.list);
  assert.deepEqual(await models(), ['fake-model', 'fake-mini', 'fake-next'], 'asked the new program');
  assert.ok(ws.engine.isRunning(c.id), 'the reply was not cut off');
  const done = await settled(c.id);
  stop();
  assert.equal(done.messages.at(-1).status, 'complete');
  assert.equal(seen.filter((t) => t === 'programs.updated').length, 1, 'told once, not on every check');
  assert.equal(seen.filter((t) => t === 'models.updated').length, 1);
  await admin('POST', `/api/ws/conversations/${c.id}/messages`, { text: 'and hello again' });
  assert.equal((await settled(c.id)).messages.at(-1).status, 'complete', 'the conversation goes on with the new program');
});

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const attach = async (name: string, type: string, data: Buffer, conversationId?: string) =>
  request(PHONE, 'POST', `/api/ws/attachments?name=${encodeURIComponent(name)}${conversationId ? `&conversationId=${conversationId}` : ''}`, { headers: { ...H, Authorization: `Bearer ${phoneToken}`, 'Content-Type': type }, raw: data });
const say = async (id: string, text: string, attachmentIds: string[] = []) => {
  const r = await phone('POST', `/api/ws/conversations/${id}/messages`, { text, attachmentIds });
  assert.equal(r.status, 200, r.text);
  return settled(id);
};

test('attachments: Claude Code gets pictures and PDFs as they are, Codex gets pictures of the pages, text goes to both', { skip: process.platform !== 'win32' }, async () => {
  const claude = await profileOf('claude-code');
  assert.deepEqual([claude.capabilities.images, claude.capabilities.pdf], [true, 'native']);
  const c = (await phone('POST', '/api/ws/conversations', { profileId: claude.id })).json;
  const paper = pdf(['One', 'Two']);
  const ids = [];
  for (const [name, type, data] of [['p.png', 'image/png', PNG], ['論文.pdf', 'application/pdf', paper], ['notes.md', 'text/markdown', Buffer.from('# note')]] as const) {
    const r = await attach(name, type, data, c.id);
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.name, name);
    ids.push(r.json.id);
  }
  const done = await say(c.id, 'what is this', ids);
  assert.equal(lastText(done), `files: document application/pdf 論文.pdf ${paper.length}, image image/png ${PNG.length}`);
  assert.deepEqual(done.messages[0].content.map((b: any) => b.type), ['text', 'image', 'attachment', 'attachment']);
  const back = await phone('GET', `/api/ws/attachments/${ids[2]}`);
  assert.deepEqual([back.headers['content-type'], back.text], ['text/plain; charset=utf-8', '# note']);
  assert.match((await admin('GET', `/api/ws/conversations/${c.id}/export`)).text, /\[file: 論文\.pdf\]/);
  assert.equal((await attach('x.docx', 'application/octet-stream', Buffer.from('504b0304000000', 'hex'))).status, 415);

  const codex = await profileOf('codex');
  assert.equal(codex.capabilities.pdf, 'pages');
  const d = (await phone('POST', '/api/ws/conversations', { profileId: codex.id })).json;
  const p = (await attach('a.pdf', 'application/pdf', paper)).json;
  assert.equal(lastText(await say(d.id, 'how many pictures', [p.id])), '2 pictures');
  const locked = (await attach('locked.pdf', 'application/pdf', pdf(['x'], 'secret'), d.id)).json;
  const no = await phone('POST', `/api/ws/conversations/${d.id}/messages`, { text: 'read', attachmentIds: [locked.id] });
  assert.deepEqual([no.status, no.json.code], [415, 'bad_pdf']);
  assert.equal((await conv(d.id)).messages.length, 2, 'nothing was sent');
});

test('editing and answering again: Codex and Claude Code go on in a copy of their session up to there', async () => {
  const codex = await profileOf('codex');
  const c = (await phone('POST', '/api/ws/conversations', { profileId: codex.id })).json;
  await say(c.id, 'alpha');
  const before = await say(c.id, 'beta');
  const e = await phone('POST', `/api/ws/conversations/${c.id}/messages/${before.messages[2].id}/edit`, { text: 'history please' });
  assert.equal(e.status, 200, e.text);
  let now = await settled(c.id);
  assert.equal(lastText(now), 'I know: alpha | history please');
  assert.equal(now.messages.length, 4);
  const r = await phone('POST', `/api/ws/conversations/${c.id}/messages/${now.messages[3].id}/regenerate`);
  assert.equal(r.status, 200, r.text);
  now = await settled(c.id);
  assert.equal(lastText(now), 'I know: alpha | history please', 'the first answer is not part of it');
  assert.equal(now.messages[3].versions, 1);
  const { versions } = (await phone('GET', `/api/ws/conversations/${c.id}/messages/${now.messages[2].id}/versions`)).json;
  assert.equal(versions[0].messages[0].id, before.messages[2].id);
  assert.equal((await phone('POST', `/api/ws/conversations/${c.id}/messages/${now.messages[2].id}/versions/${versions[0].id}`)).status, 200);
  assert.deepEqual((await conv(c.id)).messages.map((m: any) => m.id), before.messages.map((m: any) => m.id));
  assert.equal(lastText(await say(c.id, 'history now')), 'I know: alpha | beta | history now');

  const claude = await profileOf('claude-code');
  const d = (await phone('POST', '/api/ws/conversations', { profileId: claude.id })).json;
  const first = await say(d.id, 'alpha');
  const second = await say(d.id, 'beta');
  await phone('POST', `/api/ws/conversations/${d.id}/messages/${second.messages[2].id}/edit`, { text: 'recall' });
  const ref = ws.repo.getMessage(first.messages[1].id)!.nativeRef;
  assert.match(ref!, /^[0-9a-f-]{36}$/);
  assert.equal(lastText(await settled(d.id)), `copy of ${first.sessions.at(-1).nativeSessionId} at ${ref}`);
});

test('an agent’s file changes: the phone looks at them, puts them back, and can take that back too', async () => {
  const codex = await profileOf('codex');
  const c = (await admin('POST', '/api/ws/conversations', { profileId: codex.id, mode: 'agent', workingDir: project })).json;
  const readme = path.join(project, 'README.md');
  const start = fs.readFileSync(readme, 'utf8');
  fs.writeFileSync(path.join(project, 'old.txt'), 'old\n');
  const done = await say(c.id, 'rework it');
  const b = done.messages.at(-1).content.find((x: any) => x.type === 'files');
  assert.deepEqual(b.files, [{ path: 'README.md', change: 'changed' }, { path: 'made/new.txt', change: 'added' }, { path: 'old.txt', change: 'deleted' }]);
  const look = (await phone('GET', `/api/ws/conversations/${c.id}/files/${b.id}`)).json;
  assert.deepEqual(look.files.map((f: any) => f.state), ['ready', 'ready', 'ready']);
  assert.match(look.diff, /\+reworked/);
  const undo = (files: unknown) => phone('POST', `/api/ws/conversations/${c.id}/files/${b.id}/undo`, { files });
  assert.equal((await undo([])).status, 400);
  assert.equal((await undo([{ path: '..\\x', state: 'ready' }])).status, 409);
  const r = await undo(look.files);
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([fs.readFileSync(readme, 'utf8'), fs.readFileSync(path.join(project, 'old.txt'), 'utf8'), fs.existsSync(path.join(project, 'made'))], [start, 'old\n', false]);
  const undone = r.json.content[0];
  const again = (await phone('GET', `/api/ws/conversations/${c.id}/files/${undone.id}`)).json;
  assert.equal((await phone('POST', `/api/ws/conversations/${c.id}/files/${undone.id}/undo`, { files: again.files })).status, 200);
  assert.match(fs.readFileSync(readme, 'utf8'), /reworked/);
  assert.equal((await undo(look.files)).status, 200);
  fs.rmSync(path.join(project, 'old.txt'));
  assert.equal((await phone('PATCH', '/api/ws/settings', { keepFiles: false })).status, 404, 'the setting is the PC’s');
});

test('backups: made, downloaded, checked and brought back on the PC only', async () => {
  for (const [m, p] of [['GET', ''], ['POST', ''], ['POST', '/upload'], ['GET', '/x.backup'], ['DELETE', '/x.backup'], ['GET', '/x.backup/preview'], ['POST', '/x.backup/restore']]) assert.equal((await phone(m, `/api/ws/backups${p}`, m === 'POST' ? {} : undefined)).status, 404, `${m} ${p}`);
  const codex = await profileOf('codex');
  const c = (await admin('POST', '/api/ws/conversations', { profileId: codex.id })).json;
  await say(c.id, 'keep this');
  const b = (await admin('POST', '/api/ws/backups')).json;
  assert.match(b.name, /-manual\.backup$/);
  const res = await fetch(`http://127.0.0.1:${ADMIN}/api/ws/backups/${b.name}`, { headers: H });
  const data = Buffer.from(await res.arrayBuffer());
  assert.equal(data.length, b.size);
  assert.match(res.headers.get('content-disposition')!, /attachment; filename="agent-monitor-[\w-]+\.backup"/);
  await admin('DELETE', `/api/ws/conversations/${c.id}`);

  const send = (raw: Buffer) => request(ADMIN, 'POST', '/api/ws/backups/upload', { headers: { ...H, 'Content-Type': 'application/octet-stream' }, raw });
  const bad = await send(Buffer.from('something else'));
  assert.deepEqual([bad.status, bad.json.error], [400, 'This is not a backup made by Agent Monitor.']);
  const up = (await send(data)).json;
  assert.deepEqual([up.kind, up.missing], ['uploaded', 1]);
  assert.equal((await admin('POST', `/api/ws/backups/${up.name}/restore`, { mode: 'add' })).json.code, 'needs_confirm');
  assert.deepEqual((await admin('POST', `/api/ws/backups/${up.name}/restore`, { mode: 'add', confirm: true })).json, { conversations: 1 });
  assert.equal((await conv(c.id)).messages.length, 2);
  assert.equal(lastText(await say(c.id, 'history')), 'I know: keep this | history', 'its session goes on');
  for (const x of (await admin('GET', '/api/ws/backups')).json.backups) assert.equal((await admin('DELETE', `/api/ws/backups/${x.name}`)).status, 200);
  assert.deepEqual(fs.readdirSync(path.join(cfg.paths.data, 'backups')), []);
  assert.equal((await admin('GET', `/api/ws/backups/${encodeURIComponent('../workspace.db')}`)).status, 404);
});

test('closing the workspace during a reply records it as interrupted, without errors', async () => {
  const codex = await profileOf('codex');
  const file = path.join(dir, 'close-test.db');
  const other = new Workspace({ cfg, log, agents: { exe: () => undefined, folders: () => [] } as never, dbFile: file });
  const c = other.engine.createConversation({ profileId: other.repo.listProfiles().find((p) => p.providerId === 'codex')!.id }, { admin: true, name: 'PC' });
  await other.engine.send(c.id, { text: 'something slow' }, { admin: true, name: 'PC' });
  await until('streaming', async () => (other.repo.listMessages(c.id)[1]?.content[0] as any)?.text?.includes('word2') || undefined);
  const t0 = Date.now();
  await other.close();
  assert.ok(Date.now() - t0 < 3500, 'close waits a few seconds at most');
  const { openDb } = await import('../src/workspace/db.ts');
  const { Repo } = await import('../src/workspace/repo.ts');
  const db = openDb(file);
  const m = new Repo(db).listMessages(c.id)[1];
  db.close();
  assert.equal(m.status, 'interrupted');
  assert.ok(codex);
});

test('a chat can be deleted while a program still uses its folder, which goes at the next start', async () => {
  const id = (await admin('POST', '/api/ws/conversations', { profileId: (await profileOf('codex')).id })).json.id as string;
  const scratch = path.join(cfg.paths.data, 'workspace', 'scratch');
  const kept = path.join(scratch, 'not-empty');
  fs.mkdirSync(path.join(scratch, id), { recursive: true });
  fs.mkdirSync(kept, { recursive: true });
  fs.writeFileSync(path.join(kept, 'a.txt'), 'a');
  const user = spawn(process.execPath, ['-e', 'console.log(1); setTimeout(() => {}, 60000)'], { cwd: path.join(scratch, id) });
  await new Promise((r) => user.stdout.once('data', r));
  const del = await admin('DELETE', `/api/ws/conversations/${id}`);
  assert.equal(del.status, 200, del.text);
  assert.equal((await admin('GET', `/api/ws/conversations/${id}`)).status, 404);
  await sleep(1000);
  if (process.platform === 'win32') assert.ok(fs.existsSync(path.join(scratch, id)), 'in use');
  user.kill();
  await new Promise((r) => user.once('exit', r));
  const next = new Workspace({ cfg, log, agents: { exe: () => undefined, folders: () => [] } as never });
  await until('the folder to go', async () => !fs.existsSync(path.join(scratch, id)));
  await next.close();
  assert.ok(fs.existsSync(path.join(kept, 'a.txt')), 'a folder with files stays');
  fs.rmSync(kept, { recursive: true });
});

test('a question that is still open when the workspace closes is refused, and is not an error', async () => {
  const other = new Workspace({ cfg, log, agents: { exe: () => undefined, folders: () => [] } as never, dbFile: path.join(dir, 'close-test-2.db') });
  const route = other.routes().find((r) => r.method === 'GET' && r.pattern.test('/api/ws/profiles'))!;
  const answer = Promise.resolve(route.handler({ url: new URL('http://x/api/ws/profiles'), admin: true, params: [], who: 'PC' } as never)).then(() => 200, (e) => e.status);
  await other.close();
  assert.equal(await answer, 503);
});

test('no errors were logged', () => {
  const errors = log.lines.filter((l) => l.startsWith('ERROR'));
  assert.deepEqual(errors, []);
});

// ---------------------------------------------------------------- helpers

function* walk(d: string): Generator<string> {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) yield* walk(p);
    else yield p;
  }
}

function makeZip(entries: { name: string; data: Buffer }[]): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const comp = zlib.deflateRawSync(e.data);
    const name = Buffer.from(e.name);
    const crc = zlib.crc32(e.data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(e.data.length, 22);
    lh.writeUInt16LE(name.length, 26);
    locals.push(lh, name, comp);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(e.data.length, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(offset, 42);
    central.push(ch, name);
    offset += 30 + name.length + comp.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

function parseSse(text: string): any[] {
  const out: any[] = [];
  for (const block of text.split('\n\n')) {
    const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('');
    if (block.includes('event: ws') && data) out.push(JSON.parse(data));
  }
  return out;
}

function readRaw(p: string, done: (text: string) => boolean, ms = 5000): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = '';
    const req = http.get({ host: '127.0.0.1', port: ADMIN, path: p, headers: { Host: `127.0.0.1:${ADMIN}` } }, (res) => {
      res.setEncoding('utf8');
      res.on('data', (c) => {
        text += c;
        if (done(text)) {
          req.destroy();
          resolve(text);
        }
      });
    });
    req.on('error', (e) => (text ? resolve(text) : reject(e)));
    setTimeout(() => {
      req.destroy();
      resolve(text);
    }, ms);
  });
}

function readEvents(p: string, done: (list: any[]) => boolean): Promise<any[]> {
  return readRaw(p, (t) => done(parseSse(t))).then(parseSse);
}

function collectEvents(p: string): { stop: () => Promise<any[]> } {
  let text = '';
  const req = http.get({ host: '127.0.0.1', port: ADMIN, path: p, headers: { Host: `127.0.0.1:${ADMIN}` } }, (res) => {
    res.setEncoding('utf8');
    res.on('data', (c) => (text += c));
  });
  req.on('error', () => {});
  return {
    stop: async () => {
      await sleep(50);
      req.destroy();
      return parseSse(text);
    },
  };
}
