// A stand-in for `codex app-server` (JSON lines over stdio) used by tests and the workspace e2e.
// What a turn does depends on words in the prompt:
//   "run"   asks to run a command, then runs it if allowed
//   "edit"  asks to change hello.txt in the working folder, then writes it if allowed
//   "limit" fails with the plan's usage limit
//   "slow"  streams slowly (for Stop); anything else streams a short reply.
// `--version`, `login status` and `update` answer like the real program: an update moves it from FAKE_CODEX_VERSION (0.1.0)
// to 0.2.0, which offers one more model. FAKE_CODEX_STATE=<file> is where it remembers that; a file next to it named <file>.how
// (fail | same) changes how the update goes.
// FAKE_CODEX_ACCOUNT=apikey|none changes the login it reports. FAKE_CODEX_LOG=<file> records every request.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const account = process.env.FAKE_CODEX_ACCOUNT ?? 'chatgpt';
const logFile = process.env.FAKE_CODEX_LOG;
const stateFile = process.env.FAKE_CODEX_STATE;
const version = stateFile && fs.existsSync(stateFile) ? fs.readFileSync(stateFile, 'utf8').trim() : (process.env.FAKE_CODEX_VERSION ?? '0.1.0');
const argv = process.argv.slice(2);
if (argv[0] === '--version') {
  console.log(`codex-cli ${version}`);
  process.exit(0);
}
if (argv[0] === 'login') {
  console.error('Logged in using ChatGPT');
  process.exit(0);
}
if (argv[0] === 'update') {
  const how = stateFile && fs.existsSync(`${stateFile}.how`) ? fs.readFileSync(`${stateFile}.how`, 'utf8').trim() : '';
  console.log(`\u001b[1m==>\u001b[0m Updating Codex CLI from ${version} to 0.2.0`);
  await new Promise((r) => setTimeout(r, 700));
  if (how === 'fail') {
    console.error('Error: download failed: no route to host');
    process.exit(1);
  }
  if (how !== 'same' && stateFile) fs.writeFileSync(stateFile, '0.2.0');
  console.log('Update ran successfully! Please restart Codex.');
  process.exit(0);
}
if (argv.includes('proxy')) {
  console.error('Error: failed to connect to socket');
  process.exit(1);
}

const threads = new Map(); // id -> { cwd }
const waiting = new Map(); // our request id -> resolve
const turns = new Map(); // turn id -> { interrupted }
let nextId = 1000;
let buf = '';

const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
const notify = (method, params) => send({ method, params });
const levels = (...names) => names.map((reasoningEffort) => ({ reasoningEffort, description: '' }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function ask(method, params) {
  const id = nextId++;
  send({ id, method, params });
  return new Promise((resolve) => waiting.set(id, resolve));
}
const later = Math.floor(Date.now() / 1000) + 3600;
const rateLimits = (used = 12) => ({
  primary: { usedPercent: used, windowDurationMins: 300, resetsAt: later },
  secondary: { usedPercent: 30, windowDurationMins: 10080, resetsAt: later + 86400 },
  planType: 'plus',
  credits: { hasCredits: false, unlimited: false },
});

process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buf += d;
  for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const m = JSON.parse(line);
    if (logFile) fs.appendFileSync(logFile, `${JSON.stringify({ method: m.method, params: m.params, id: m.id, result: m.result })}\n`);
    if (m.method === undefined && waiting.has(m.id)) {
      waiting.get(m.id)(m.result);
      waiting.delete(m.id);
    } else if (m.method !== undefined && m.id !== undefined) {
      void handle(m.id, m.method, m.params ?? {});
    }
  }
});
process.stdin.on('end', () => process.exit(0));

async function handle(id, method, p) {
  const ok = (result) => send({ id, result });
  switch (method) {
    case 'initialize':
      return ok({ userAgent: 'fake-codex/1.0' });
    case 'account/read':
      if (account === 'none') return ok({ account: null });
      if (account === 'apikey') return ok({ account: { type: 'apiKey' } });
      return ok({ account: { type: 'chatgpt', email: 'someone@example.com', planType: 'plus' } });
    case 'account/rateLimits/read':
      return ok({ rateLimits: rateLimits() });
    case 'model/list':
      return ok({ data: [
        { id: 'fake-model', displayName: 'Fake model', isDefault: true, inputModalities: ['text', 'image'], supportedReasoningEfforts: levels('low', 'medium', 'high', 'xhigh', 'ultra', 'persistent'), defaultReasoningEffort: 'low' },
        { id: 'fake-mini', displayName: 'Fake mini', inputModalities: ['text'], supportedReasoningEfforts: levels('low', 'high'), defaultReasoningEffort: 'low' },
        ...(version === '0.2.0' ? [{ id: 'fake-next', displayName: 'Fake next', inputModalities: ['text'] }] : []),
      ] });
    case 'config/read':
      return ok({ config: { model: null, model_reasoning_effort: 'medium' } });
    case 'thread/start': {
      const tid = randomUUID();
      threads.set(tid, { cwd: p.cwd });
      return ok({ thread: { id: tid }, reasoningEffort: 'medium' });
    }
    case 'thread/resume':
      if (!threads.has(p.threadId) && process.env.FAKE_CODEX_FORGET === '1') return send({ id, error: { code: -32600, message: `no rollout found for thread id ${p.threadId}` } });
      threads.set(p.threadId, { cwd: p.cwd });
      return ok({ thread: { id: p.threadId }, reasoningEffort: 'medium' });
    case 'turn/steer':
      notify('item/agentMessage/delta', { threadId: p.threadId, itemId: 'steer', delta: ` [steered: ${p.input?.[0]?.text ?? ''}]` });
      return ok({});
    case 'turn/interrupt': {
      const t = turns.get(p.turnId);
      if (t) t.interrupted = true;
      return ok({});
    }
    case 'turn/start': {
      const turnId = randomUUID();
      turns.set(turnId, { interrupted: false });
      ok({ turn: { id: turnId } });
      void turn(p, turnId);
      return;
    }
    default:
      return send({ id, error: { code: -32601, message: `fake codex does not know ${method}` } });
  }
}

async function turn(p, turnId) {
  const threadId = p.threadId;
  const text = String(p.input?.find((i) => i.type === 'text')?.text ?? '');
  const cwd = p.cwd ?? threads.get(threadId)?.cwd ?? process.cwd();
  const state = turns.get(turnId);
  const n = (method, params = {}) => notify(method, { threadId, turnId, ...params });
  const done = (status) => n('turn/completed', { turn: { id: turnId, status } });
  n('turn/started', { turn: { id: turnId } });
  await sleep(20);

  if (/\blimit\b/i.test(text)) {
    notify('account/rateLimits/updated', { rateLimits: rateLimits(100) });
    n('error', { error: { message: 'You have hit your usage limit.', codexErrorInfo: 'usageLimitExceeded' }, willRetry: false });
    return done('failed');
  }

  if (/\brun\b/i.test(text)) {
    const item = { id: 'cmd-1', type: 'commandExecution', command: 'echo hello-from-fake', cwd, status: 'inProgress' };
    n('item/started', { item });
    const r = await ask('item/commandExecution/requestApproval', { threadId, turnId, itemId: item.id, command: ['echo', 'hello-from-fake'], cwd, reason: 'The test asked to run a command.' });
    if (r?.decision === 'accept' || r?.decision === 'acceptForSession') {
      n('item/commandExecution/outputDelta', { itemId: item.id, delta: 'hello-from-fake\n' });
      n('item/completed', { item: { ...item, status: 'completed', aggregatedOutput: 'hello-from-fake\n', exitCode: 0 } });
    } else {
      n('item/completed', { item: { ...item, status: 'declined' } });
    }
  }

  if (/\bedit\b/i.test(text)) {
    const diff = '--- a/hello.txt\n+++ b/hello.txt\n@@ -0,0 +1 @@\n+hello from fake codex\n';
    const item = { id: 'edit-1', type: 'fileChange', changes: [{ path: 'hello.txt', kind: 'add', diff }], status: 'inProgress' };
    n('item/started', { item });
    const r = await ask('item/fileChange/requestApproval', { threadId, turnId, itemId: item.id, reason: 'The test asked to change a file.' });
    if (r?.decision === 'accept' || r?.decision === 'acceptForSession') {
      fs.writeFileSync(path.join(cwd, 'hello.txt'), 'hello from fake codex\n');
      n('item/completed', { item: { ...item, status: 'completed' } });
      n('turn/diff/updated', { diff });
    } else {
      n('item/completed', { item: { ...item, status: 'declined' } });
    }
  }

  const msg = { id: 'msg-1', type: 'agentMessage', text: '' };
  n('item/started', { item: msg });
  const words = /\bslow\b/i.test(text)
    ? Array.from({ length: 60 }, (_, i) => `word${i} `)
    : ['Hello ', 'from ', '**fake** ', 'Codex. ', `(got ${text.length} chars)`];
  let said = '';
  for (const w of words) {
    if (state.interrupted) {
      n('item/completed', { item: { ...msg, text: said } });
      return done('interrupted');
    }
    said += w;
    n('item/agentMessage/delta', { itemId: msg.id, delta: w });
    await sleep(/\bslow\b/i.test(text) ? 100 : 10);
  }
  n('item/completed', { item: { ...msg, text: said } });
  n('thread/tokenUsage/updated', { tokenUsage: { last: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 0 } } });
  notify('account/rateLimits/updated', { rateLimits: rateLimits(15) });
  done('completed');
}
