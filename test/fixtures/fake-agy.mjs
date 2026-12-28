// A stand-in for the Antigravity CLI: `acp` (Agent Client Protocol, JSON lines over stdio), `login --status`, `models`
// and `--version`. Written against the messages recorded from the real program (1.6.4), without the ACP SDK, so the
// client is not tested against its own library. What a turn does depends on words in the prompt:
//   "run"      asks to run a command, then writes ran.txt if allowed        "edit"    writes hello.txt, asking first
//   "read"     reads README.md, asking first                                "outside" reads a file outside the folder
//   "slow"     streams slowly (for Stop and steering)                       "crash"   dies in the middle of a reply
//   "quota"    fails with a used-up limit                                   "badline" prints broken lines on stdout first
//   "split"    sends its messages in pieces that cut characters in half     "askfs"   asks the client for a file (not offered)
//   "late"     answers an unknown request id, and asks after the turn       "recall"  says what the session remembers
//   "env"      reports the flags and the API variables it can see           "force"   asks for a command even in chat mode
// FAKE_AGY_ACCOUNT=google|none|apikey, FAKE_AGY_LOG=<file> records requests, FAKE_AGY_HANG=<method> never answers it,
// FAKE_AGY_PROTOCOL=<n>, FAKE_AGY_ALWAYS=1 also offers "always allow".
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const argv = process.argv.slice(2);
const account = process.env.FAKE_AGY_ACCOUNT ?? 'google';
const MODELS = [
  ['gemini-4-neon-high', 'Gemini 4 Neon (High)'], ['gemini-4-neon-xhigh', 'Gemini 4 Neon (XHigh)'], ['gemini-4-neon-low', 'Gemini 4 Neon (Low)'],
  ['gemini-4-carbon-medium', 'Gemini 4 Carbon (Medium)'], ['gemini-4-carbon-low', 'Gemini 4 Carbon (Low)'], ['gemini-pro-orchestrator', 'Orchestrator (Carbon)'],
];
if (argv[0] === '--version') {
  console.log('1.6.4');
  process.exit(0);
}
if (argv[0] === 'login') {
  if (account === 'none') console.log('Not signed in.');
  else console.log(account === 'apikey' ? 'Signed in as (Gemini API key).' : 'Signed in as someone.private@example.com (Google OAuth).');
  process.exit(account === 'none' ? 1 : 0);
}
if (argv[0] === 'usage') {
  if (account === 'none') console.log('Not signed in.');
  else {
    const at = (h) => new Date(Date.now() + h * 3600_000).toISOString();
    for (const [group, week, five] of [['Gemini Models', 90, 75], ['Claude and GPT models', 40, 100]]) {
      console.log(`${group}\tWeekly Limit Remaining\t${week}%\t${at(60)}`);
      console.log(`${group}\tFive Hour Limit Remaining\t${five}%\t${at(3)}`);
    }
  }
  process.exit(0);
}
if (argv[0] === 'models') {
  for (const [id, label] of MODELS) console.log(`${id}\t${label}`);
  process.exit(0);
}
if (argv[0] !== 'acp') process.exit(2);

const flag = (n) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined);
const home = path.join(flag('--gemini-dir') ?? '.gemini', 'antigravity-cli');
const settings = fs.existsSync(path.join(home, 'settings.json')) ? JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8')) : {};
const file = (id) => path.join(home, 'conversations', `${id}.json`);
const dbFile = (id) => path.join(home, 'conversations', `${id}.db`); // the user's own: written by test/fixtures/local.mjs
const sessions = new Map(); // id -> { cwd, model, mode, turns: string[] }
const running = new Map(); // id -> { cancelled, steer: string[], open: (r) => void }
const waiting = new Map();
let nextId = 1;
let split = false;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const queue = [];
let writing = false;

async function drain() {
  if (writing) return;
  writing = true;
  while (queue.length) {
    const b = queue.shift();
    if (!split) process.stdout.write(b);
    else for (let i = 0; i < b.length; i += 7) {
      process.stdout.write(b.subarray(i, i + 7));
      if (i % 70 === 0) await sleep(1);
    }
  }
  writing = false;
}
const raw = (s) => {
  queue.push(Buffer.from(s));
  void drain();
};
const send = (m) => raw(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
const update = (sessionId, u) => send({ method: 'session/update', params: { sessionId, update: u } });
function ask(method, params) {
  const id = `srv-${nextId++}`;
  send({ id, method, params });
  return new Promise((resolve) => waiting.set(id, resolve));
}
const winPath = (p) => (process.platform === 'win32' ? `/${p.replaceAll('\\', '/')}` : p);

function describe(id) {
  const s = sessions.get(id);
  return {
    models: { currentModelId: s.model, availableModels: MODELS.map(([modelId, name]) => ({ modelId, name })) },
    modes: { currentModeId: s.mode, availableModes: ['default', 'accept-edits', 'auto', 'plan'].map((m) => ({ id: m, name: m })) },
    _meta: { antigravity: { tier: { name: 'Google AI Pro', id: 'g1-pro-tier' } } },
  };
}
const save = (id) => {
  fs.mkdirSync(path.dirname(file(id)), { recursive: true });
  fs.writeFileSync(file(id), JSON.stringify(sessions.get(id)));
};

/** One tool: announced, asked for when its rule says so, then done. Resolves to whether it ran. */
async function tool(sessionId, { name, kind, title, input, target, content, act }) {
  const toolCallId = `call_${randomUUID().slice(0, 8)}`;
  const call = { toolCallId, name, args: input, kind, title, rawInput: input, ...(target ? { locations: [{ path: target }] } : {}), ...(content ? { content } : {}) };
  update(sessionId, { sessionUpdate: 'tool_call', status: 'pending', ...call });
  const options = [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }];
  if (process.env.FAKE_AGY_ALWAYS) options.splice(1, 0, { optionId: 'always', name: 'Always allow', kind: 'allow_always' });
  const r = await ask('session/request_permission', { sessionId, toolCall: { ...call, status: 'pending' }, options });
  const outcome = r.result?.outcome;
  if (running.get(sessionId)?.cancelled) return false;
  if (outcome?.outcome !== 'selected' || outcome.optionId === 'deny') {
    update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status: 'failed', rawOutput: 'User denied permission' });
    return false;
  }
  update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status: 'in_progress' });
  const out = act();
  update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, name, kind, title, status: 'completed', ...(target ? { locations: [{ path: winPath(target) }] } : {}), ...(content ? { content: content.map((c) => ({ ...c, path: winPath(c.path) })) } : {}), ...(out ? { rawOutput: out } : {}) });
  return true;
}

async function turn(sessionId, prompt) {
  const s = sessions.get(sessionId);
  const run = running.get(sessionId);
  const text = prompt.map((b) => (b.type === 'text' ? b.text : `[${b.type}]`)).join(' ');
  s.turns.push(text);
  save(sessionId);
  const last = text.split('---').at(-1); // the new message, after context that was carried over
  const has = (w) => new RegExp(`\\b${w}\\b`, 'i').test(last);
  let step = 0;
  const say = (t) => update(sessionId, { sessionUpdate: 'agent_message_chunk', messageId: `step-${step}`, content: { type: 'text', text: t } });
  update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'HIDDEN REASONING' } });
  if (has('badline')) {
    process.stderr.write('W0000 something noisy on stderr\n');
    raw('this is not json\n{"jsonrpc":"2.0","method":\n\n');
  }
  if (has('split')) split = true;
  if (has('quota')) throw { code: -32603, message: 'RESOURCE_EXHAUSTED: You have exhausted your quota for Gemini. Resets in 2h.' };
  if (has('crash')) {
    say('About to');
    await sleep(80);
    process.stderr.write('fatal: token sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789 rejected\n');
    process.exitCode = 3;
    setTimeout(() => process.exit(3), 30);
    return new Promise(() => {});
  }
  if (has('env')) say(JSON.stringify({ argv, key: !!process.env.GEMINI_API_KEY, project: !!process.env.GOOGLE_CLOUD_PROJECT, settings, model: s.model, mode: s.mode, cwd: s.cwd }));
  if (has('recall')) say(`Remembered: ${s.turns.slice(0, -1).join(' | ')}`);
  if (has('askfs')) {
    const r = await ask('fs/read_text_file', { sessionId, path: path.join(s.cwd, 'README.md') });
    say(`fs answer: ${r.error?.code ?? 'content'}`);
  }
  if (has('late')) {
    send({ id: 987654, result: { nothing: true } });
    say('Late.');
    setTimeout(async () => {
      const r = await ask('session/request_permission', { sessionId, toolCall: { toolCallId: 'late', name: 'run_command', kind: 'execute', title: 'late', rawInput: { CommandLine: 'echo late' } }, options: [{ optionId: 'allow', kind: 'allow_once' }] });
      fs.writeFileSync(path.join(home, 'late.json'), JSON.stringify(r.result));
    }, 150);
  }
  if (has('read')) {
    const target = path.join(s.cwd, 'README.md');
    const ok = await tool(sessionId, { name: 'read_file', kind: 'read', title: 'File README.md', input: { Path: target }, target, act: () => undefined });
    step++;
    say(ok ? `Read: ${fs.readFileSync(target, 'utf8').trim()}` : 'Not read.');
  }
  if (has('outside')) {
    const target = path.join(s.cwd, '..', 'outside.txt');
    const ok = await tool(sessionId, { name: 'read_file', kind: 'read', title: 'File outside.txt', input: { Path: target }, target, act: () => undefined });
    step++;
    say(ok ? 'Read the outside file.' : 'Not read.');
  }
  if (has('edit')) {
    const target = path.join(s.cwd, 'hello.txt');
    const ok = await tool(sessionId, {
      name: 'write_file', kind: 'edit', title: 'File hello.txt', input: { Path: target, Content: 'hello from agy\n', Overwrite: true }, target,
      content: [{ type: 'diff', path: target, newText: 'hello from agy\n' }], act: () => void fs.writeFileSync(target, 'hello from agy\n'),
    });
    step++;
    say(ok ? 'Wrote hello.txt.' : 'You declined the change.');
  }
  if (has('run') || has('force')) {
    const ok = await tool(sessionId, {
      name: 'run_command', kind: 'execute', title: 'Run echo ran', input: { CommandLine: 'echo ran > ran.txt', Cwd: s.cwd },
      act: () => {
        fs.appendFileSync(path.join(s.cwd, 'ran.txt'), 'ran\n');
        return { output: 'ran\n', exit_code: 0 };
      },
    });
    step++;
    say(ok ? 'The command ran.' : 'You declined the command.');
  }
  if (has('slow')) {
    for (let i = 1; i <= 60 && !run.cancelled; i++) {
      say(`part ${i} `);
      await sleep(Number(process.env.FAKE_AGY_SLOW ?? 40));
      if (run.steer.length) {
        step++;
        say(`(noted: ${run.steer.shift()}) done.`);
        break;
      }
    }
  }
  if (!/\b(env|recall|askfs|late|read|outside|edit|run|force|slow)\b/i.test(last)) for (const w of ['Hello ', 'from ', '**Antigravity** ', '你好 ', '👋']) {
    say(w);
    await sleep(3);
  }
}

const usage = { inputTokens: 100, outputTokens: 20, cachedReadTokens: 5, totalTokens: 120 };
async function handle(method, p) {
  switch (method) {
    case 'initialize':
      return {
        protocolVersion: Number(process.env.FAKE_AGY_PROTOCOL ?? 1),
        agentInfo: { name: 'antigravity', title: 'Antigravity ACP Server', version: '1.6.4' },
        agentCapabilities: { loadSession: true, promptCapabilities: { image: true, embeddedContext: true }, sessionCapabilities: { resume: {}, close: {}, list: {}, fork: {} } },
        authMethods: [{ id: 'oauth-personal', name: 'Continue with Google' }, { id: 'gemini-api-key', name: 'Gemini API key' }],
      };
    case 'session/new': {
      if (account === 'none') throw { code: -32000, message: 'Authentication required' };
      const id = randomUUID();
      sessions.set(id, { cwd: p.cwd, model: MODELS[0][0], mode: 'default', turns: [] });
      save(id);
      return { sessionId: id, ...describe(id) };
    }
    case 'session/resume':
      if (!fs.existsSync(file(p.sessionId)) && fs.existsSync(dbFile(p.sessionId))) {
        const s = JSON.parse(fs.readFileSync(dbFile(p.sessionId), 'utf8'));
        fs.writeFileSync(file(p.sessionId), JSON.stringify({ ...s, turns: s.turns.map((x) => x[0]) }));
      }
      if (!fs.existsSync(file(p.sessionId))) throw { code: -32603, message: `Failed to read session ${p.sessionId}; retry, or load it with session/load` };
      sessions.set(p.sessionId, { ...JSON.parse(fs.readFileSync(file(p.sessionId), 'utf8')), cwd: p.cwd });
      return describe(p.sessionId);
    case 'session/list': {
      const all = fs.readdirSync(path.join(home, 'conversations')).filter((f) => f.endsWith('.db')).map((f) => ({ sessionId: f.slice(0, -3), ...JSON.parse(fs.readFileSync(path.join(home, 'conversations', f), 'utf8')) }));
      return { sessions: all.map(({ sessionId, title, cwd, updatedAt }) => ({ sessionId, title, cwd, updatedAt })) };
    }
    case 'session/load': {
      if (!fs.existsSync(dbFile(p.sessionId))) throw { code: -32603, message: `Failed to read session ${p.sessionId}` };
      const s = JSON.parse(fs.readFileSync(dbFile(p.sessionId), 'utf8'));
      s.turns.forEach(([asked, ...said], n) => {
        for (const part of [asked.slice(0, 5), asked.slice(5)]) update(p.sessionId, { sessionUpdate: 'user_message_chunk', messageId: `u${n}`, content: { type: 'text', text: part } });
        update(p.sessionId, { sessionUpdate: 'agent_thought_chunk', messageId: `t${n}`, content: { type: 'text', text: 'HIDDEN REASONING' } });
        said.forEach((text, k) => {
          if (k) update(p.sessionId, { sessionUpdate: 'tool_call', toolCallId: `c${n}${k}`, title: 'HIDDEN TOOL', kind: 'execute', status: 'completed' });
          update(p.sessionId, { sessionUpdate: 'agent_message_chunk', messageId: `a${n}${k}`, content: { type: 'text', text } });
        });
      });
      sessions.set(p.sessionId, { cwd: p.cwd, model: MODELS[0][0], mode: 'default', turns: s.turns.map((t) => t[0]) });
      return describe(p.sessionId);
    }
    case 'session/fork': {
      if (!fs.existsSync(dbFile(p.sessionId))) throw { code: -32603, message: `Failed to read session ${p.sessionId}` };
      const id = randomUUID();
      sessions.set(id, { cwd: p.cwd, model: MODELS[0][0], mode: 'default', turns: JSON.parse(fs.readFileSync(dbFile(p.sessionId), 'utf8')).turns.map((t) => t[0]) });
      fs.writeFileSync(dbFile(id), JSON.stringify({ ...sessions.get(id), turns: sessions.get(id).turns.map((x) => [x]) }));
      return { sessionId: id, ...describe(id) };
    }
    case 'session/set_model':
      if (!MODELS.some(([id]) => id === p.modelId)) throw { code: -32602, message: `Unknown model ${p.modelId}` };
      sessions.get(p.sessionId).model = p.modelId;
      return {};
    case 'session/set_mode':
      sessions.get(p.sessionId).mode = p.modeId;
      return {};
    case 'session/close':
      return {};
    case 'session/prompt': {
      const cur = running.get(p.sessionId);
      if (cur) {
        // A second prompt during a turn steers it: the first request ends now, the turn goes on under this one.
        cur.finish({ stopReason: 'end_turn' });
        cur.steer.push(p.prompt.map((b) => b.text ?? '').join(' '));
        return new Promise((resolve) => (cur.finish = resolve));
      }
      const run = { cancelled: false, steer: [], finish: undefined };
      running.set(p.sessionId, run);
      return new Promise((resolve, reject) => {
        run.finish = resolve;
        turn(p.sessionId, p.prompt).then(
          () => {
            running.delete(p.sessionId);
            run.finish(run.cancelled ? { stopReason: 'cancelled' } : { stopReason: 'end_turn', usage });
          },
          (e) => {
            running.delete(p.sessionId);
            reject(e);
          },
        );
      });
    }
    default:
      throw { code: -32601, message: `"Method not found": ${method}` };
  }
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buf += d;
  for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
    const line = buf.slice(0, i).trim();
    if (!line) continue;
    const m = JSON.parse(line);
    if (process.env.FAKE_AGY_LOG) fs.appendFileSync(process.env.FAKE_AGY_LOG, `${line}\n`);
    if (m.method === undefined) {
      waiting.get(m.id)?.(m);
      waiting.delete(m.id);
    } else if (m.id === undefined) {
      if (m.method === 'session/cancel') {
        const run = running.get(m.params.sessionId);
        if (run && !process.env.FAKE_AGY_STUCK) run.cancelled = true;
      }
    } else if (process.env.FAKE_AGY_HANG !== m.method) {
      Promise.resolve()
        .then(() => handle(m.method, m.params))
        .then((result) => send({ id: m.id, result }), (e) => send({ id: m.id, error: { code: e.code ?? -32603, message: String(e.message ?? e) } }));
    }
  }
});
process.stdin.on('end', () => {
  if (!process.env.FAKE_AGY_STUCK) process.exit(0);
});
if (process.env.FAKE_AGY_STUCK) setInterval(() => {}, 1000);
