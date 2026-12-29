// A stand-in for `codex app-server` (JSON lines over stdio) used by tests and the workspace e2e.
// What a turn does depends on words in the prompt:
//   "run"   asks to run a command, then runs it if allowed
//   "edit"  asks to change hello.txt in the working folder, then writes it if allowed
//   "limit" fails with the plan's usage limit
//   "slow"  streams slowly (for Stop); anything else streams a short reply.
// `--version`, `login status` and `update` answer like the real program: an update moves it from FAKE_CODEX_VERSION (0.1.0)
// to 0.2.0, which offers one more model. FAKE_CODEX_STATE=<file> is where it remembers that; a file next to it named <file>.how
// (fail | same) changes how the update goes.
// It has threads of its own from elsewhere (thread/list, thread/read), one of them in FAKE_CODEX_FOLDER; a turn with "recall" in
// it says which thread this one was copied from.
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

const threads = new Map(); // id -> { cwd, copyOf, turns: [{ id, text }] }
const outside = [
  { id: '0198c0de-0000-7000-8000-000000000001', name: 'Fix the login page', preview: 'The login page is blank', cwd: process.env.FAKE_CODEX_FOLDER ?? process.cwd(), originator: 'codex-tui', updatedAt: 1766900000 },
  { id: '0198c0de-0000-7000-8000-000000000002', name: null, preview: 'Which index does this query need?\nIt is slow.', cwd: 'Z:\\no\\such\\folder', originator: 'Codex Desktop', updatedAt: 1766800000 },
  { id: '0198c0de-0000-7000-8000-000000000003', name: 'Started here', preview: 'x', cwd: process.cwd(), originator: 'agent-monitor', updatedAt: 1766950000 },
  { id: '0198c0de-0000-7000-8000-000000000004', name: 'Part of another', preview: 'x', cwd: process.cwd(), originator: 'codex-tui', parentThreadId: '0198c0de-0000-7000-8000-000000000001', updatedAt: 1766940000 },
  { id: '0198c0de-0000-7000-8000-000000000005', name: 'Morning check', preview: 'Check the build every morning', cwd: process.cwd(), originator: 'Codex Desktop', scheduled: true, updatedAt: 1766700000 },
].map((t) => ({ parentThreadId: null, createdAt: t.updatedAt - 600, ...t }));
const waiting = new Map(); // our request id -> resolve
const steers = new Map(); // thread id -> resolve, while a question asked in passing is open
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
      threads.set(tid, { cwd: p.cwd, turns: [] });
      return ok({ thread: { id: tid }, reasoningEffort: 'medium' });
    }
    case 'thread/resume':
      if (!threads.has(p.threadId) && process.env.FAKE_CODEX_FORGET === '1') return send({ id, error: { code: -32600, message: `no rollout found for thread id ${p.threadId}` } });
      threads.set(p.threadId, { ...threads.get(p.threadId), cwd: p.cwd });
      return ok({ thread: { id: p.threadId }, reasoningEffort: 'medium' });
    case 'thread/list': {
      const from = Number(p.cursor ?? 0); // two on a page
      return ok({ data: outside.slice(from, from + 2), nextCursor: from + 2 < outside.length ? String(from + 2) : null });
    }
    case 'thread/read': {
      const t = outside.find((x) => x.id === p.threadId);
      if (!t) return send({ id, error: { code: -32600, message: `thread not found: ${p.threadId}` } });
      const at = t.updatedAt - 300;
      if (t.scheduled) return ok({ thread: { ...t, turns: [{ id: 't1', startedAt: at, completedAt: at + 60, items: [{ type: 'functionCallOutput', id: 'i1' }, { type: 'agentMessage', id: 'i2', text: 'All green.' }] }] } });
      return ok({ thread: { ...t, turns: [
        { id: 't1', startedAt: at, completedAt: at + 60, items: [
          { type: 'userMessage', id: 'i1', content: [{ type: 'text', text: t.preview }, { type: 'localImage', path: 'C:\\secret\\shot.png' }] },
          { type: 'reasoning', id: 'i2', summary: ['HIDDEN REASONING'], content: [] },
          { type: 'agentMessage', id: 'i3', text: 'I will look at the code first.', phase: 'commentary' },
          { type: 'commandExecution', id: 'i4', command: 'type secret.txt', aggregatedOutput: 'HIDDEN OUTPUT', status: 'completed' },
          { type: 'agentMessage', id: 'i5', text: 'A script was **missing**. Fixed.', phase: 'final_answer' },
        ] },
        { id: 't2', startedAt: at + 100, completedAt: at + 120, items: [
          { type: 'userMessage', id: 'i6', content: [{ type: 'text', text: 'Thanks' }] },
          { type: 'agentMessage', id: 'i7', text: 'You are welcome.', phase: 'final_answer' },
        ] },
      ] } });
    }
    case 'thread/fork': {
      const own = threads.get(p.threadId)?.turns ?? [];
      const at = own.findIndex((x) => x.id === p.lastTurnId);
      if (p.lastTurnId && at < 0) return send({ id, error: { code: -32600, message: `no rollout found for turn ${p.lastTurnId}` } });
      if ((!own.length && !outside.some((x) => x.id === p.threadId)) || process.env.FAKE_CODEX_FORGET === '1') return send({ id, error: { code: -32600, message: `no rollout found for thread id ${p.threadId}` } });
      const tid = randomUUID();
      threads.set(tid, { cwd: p.cwd, copyOf: p.threadId, turns: p.lastTurnId ? own.slice(0, at + 1) : [...own] });
      return ok({ thread: { id: tid }, reasoningEffort: 'medium' });
    }
    case 'turn/steer':
      if (steers.has(p.threadId)) {
        ok({});
        steers.get(p.threadId)(p.input?.[0]?.text ?? '');
        return;
      }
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
  const thread = threads.get(threadId);
  if (thread) (thread.turns ??= []).push({ id: turnId, text });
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

  // Changes one file, deletes one and adds one in a new folder, as far as they are there.
  if (/\brework\b/i.test(text)) {
    fs.appendFileSync(path.join(cwd, 'README.md'), `reworked ${turnId}\n`);
    fs.rmSync(path.join(cwd, 'old.txt'), { force: true });
    fs.mkdirSync(path.join(cwd, 'made'), { recursive: true });
    fs.writeFileSync(path.join(cwd, 'made', 'new.txt'), `new ${turnId}\n`);
  }

  // Like Codex 0.180: the question is a message with the options, and the answer comes as input to the running turn.
  if (/\bquiz\b/i.test(text)) {
    const questions = [{ title: 'Which colour?', options: ['Red', 'Blue'] }, ...(/\bdouble\b/i.test(text) ? [{ title: 'Which size?', options: ['Small', 'Large'] }, { title: 'Anything else', options: null }] : [])];
    const item = { id: 'ask-1', type: 'agentMessage', phase: 'final_answer', delivery: 'async', questions, text: questions.map((q) => [q.title, ...(q.options ?? []).map((o) => `- ${o}`)].join('\n')).join('\n\n') };
    const answer = new Promise((resolve) => steers.set(threadId, resolve));
    n('item/started', { item });
    n('item/completed', { item });
    if (/\blater\b/i.test(text)) {
      steers.delete(threadId);
      return done('completed');
    }
    if (/\bmeanwhile\b/i.test(text)) {
      void (async () => { // it goes on working while the question is open
        for (let i = 1; steers.has(threadId) && !state.interrupted; i++) {
          const look = { id: `look-${i}`, type: 'commandExecution', command: `look ${i}`, cwd, status: 'inProgress' };
          n('item/started', { item: look });
          n('item/completed', { item: { ...look, status: 'completed', aggregatedOutput: '', exitCode: 0 } });
          await sleep(300);
        }
      })();
    }
    const got = await Promise.race([answer, (async () => { while (!state.interrupted) await sleep(50); })()]);
    steers.delete(threadId);
    if (got === undefined) return done('interrupted');
    n('item/agentMessage/delta', { itemId: 'heard', delta: `[heard: ${got}] ` });
  }

  if (/\bsurvey\b/i.test(text)) {
    const request = ask('item/tool/requestUserInput', { threadId, turnId, itemId: 'ask-2', isBlocking: true, autoResolutionMs: null, questions: [
      { id: 'db', header: 'Database', question: 'Which database?', isOther: true, isSecret: false, options: [{ label: 'SQLite', description: 'One file, no server' }, { label: 'Postgres', description: 'A server of its own' }] },
      { id: 'pw', header: 'Password', question: 'Which password?', isOther: false, isSecret: true, options: null },
    ] });
    if (/\bwithdraw\b/i.test(text)) setTimeout(() => notify('serverRequest/resolved', { threadId, requestId: nextId - 1 }), 300);
    const r = await Promise.race([request, sleep(/\bwithdraw\b/i.test(text) ? 600 : 600000)]);
    n('item/agentMessage/delta', { itemId: 'heard', delta: `[heard: ${r?.answers?.db?.answers?.join('+') ?? 'nothing'}, password of ${r?.answers?.pw?.answers?.[0]?.length ?? 0}] ` });
  }

  if (/\bmcpform\b/i.test(text)) {
    const r = await ask('mcpServer/elicitation/request', { threadId, turnId, serverName: 'mini', mode: 'form', _meta: null, message: 'Details of the booking', requestedSchema: { type: 'object', required: ['name', 'guests'], properties: {
      name: { type: 'string', title: 'Your name', minLength: 2 },
      guests: { type: 'integer', title: 'Guests', minimum: 1, maximum: 8 },
      window: { type: 'boolean', title: 'Window seat', default: true },
      day: { type: 'string', title: 'Day', enum: ['fri', 'sat'], enumNames: ['Friday', 'Saturday'] },
      extras: { type: 'array', title: 'Extras', items: { type: 'string', enum: ['menu', 'cake', 'music'] } },
    } } });
    n('item/agentMessage/delta', { itemId: 'heard', delta: `[heard: ${JSON.stringify(r)}] ` });
  }

  if (/\bmcptool\b/i.test(text)) {
    const r = await ask('mcpServer/elicitation/request', { threadId, turnId, serverName: 'mini', mode: 'form', message: 'Allow the mini MCP server to run tool "save_note"?', requestedSchema: { type: 'object', properties: {} },
      _meta: { codex_approval_kind: 'mcp_tool_call', persist: ['session', 'always'], tool_name: 'save_note', tool_description: 'Saves a note', tool_params: { text: 'hello' } } });
    n('item/agentMessage/delta', { itemId: 'heard', delta: `[heard: ${JSON.stringify(r)}] ` });
  }

  const msg = { id: 'msg-1', type: 'agentMessage', text: '' };
  n('item/started', { item: msg });
  const words = /\bslow\b/i.test(text)
    ? Array.from({ length: 60 }, (_, i) => `word${i} `)
    : /\brecall\b/i.test(text)
    ? [`copy of ${threads.get(threadId)?.copyOf ?? 'nothing'}`]
    : /\bhistory\b/i.test(text)
    ? [`I know: ${(thread?.turns ?? []).map((x) => x.text).join(' | ')}`]
    : /\bpictures\b/i.test(text)
    ? [`${p.input.filter((i) => i.type === 'localImage' && fs.existsSync(i.path)).length} pictures`]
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
  n('thread/tokenUsage/updated', { tokenUsage: { last: { inputTokens: /\bfill-up\b/.test(text) ? 150_000 : 100, outputTokens: 20, cachedInputTokens: 0 }, modelContextWindow: 200_000 } });
  notify('account/rateLimits/updated', { rateLimits: rateLimits(15) });
  done('completed');
}
