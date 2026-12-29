// A stand-in for opencode: `acp` (Agent Client Protocol, JSON lines over stdio), `auth list` and `--version`. Written
// against the messages recorded from the real program (2.6.7). It follows the permission rules it is given in
// OPENCODE_CONFIG_CONTENT, as the real one does. What a turn does depends on words in the prompt:
//   "run"      asks to run a command, then writes ran.txt if allowed        "edit"     writes hello.txt, asking first
//   "read"     reads README.md, asking first                                "outside"  reads a file outside the folder
//   "search"   uses glob and grep in the folder, "search-out" outside it    "question" asks which colour and which fruits
//   "slow"     streams slowly (for Stop and steering)                       "crash"    dies in the middle of a reply
//   "quota"    fails with a used-up limit                                   "signin"   fails for a missing sign-in
//   "helper"   tries to start a helper agent                                "env"      reports what it was started with
//   "recall"   says what the session remembers                              "force"    asks for a command in any mode
// FAKE_OPENCODE_ACCOUNT=go|none|paid, FAKE_OPENCODE_LOG=<file> records requests. Its sessions are kept in XDG_DATA_HOME,
// or else in the folder it is started in: never where the real opencode has them.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const data = process.env.XDG_DATA_HOME ?? process.cwd();
const account = process.env.XDG_DATA_HOME && !fs.existsSync(path.join(data, 'signed-in')) ? 'none' : (process.env.FAKE_OPENCODE_ACCOUNT ?? 'go');
const EFFORTS = { 'opencode-go/glm-6': ['low', 'high', 'max'], 'opencode/hy4-flash-free': ['none', 'high'] };
const MODELS = [
  ...(account === 'none' ? [] : [['opencode-go/glm-6', 'OpenCode Go / GLM 6'], ['opencode-go/kimi-k4', 'OpenCode Go / Kimi K4']]),
  ['opencode/big-pickle', 'OpenCode / Big Pickle'], ['opencode/hy4-flash-free', 'OpenCode / Hy4 Flash Free'],
  ...(account === 'none' ? [] : [['opencode/gpt-6', 'OpenCode / GPT-6']]),
  ...(account === 'paid' ? [['openrouter/some/model', 'OpenRouter / Some model']] : []),
];
if (argv[0] === '--version') {
  console.log('opencode v2.6.7');
  process.exit(0);
}
if (argv[0] === 'auth' && argv[1] === 'list') {
  if (account === 'none') console.log('No authenticated integrations');
  else console.log(`OpenCode Go  OpenCode Go  stored${account === 'paid' ? '\nOpenRouter  API key  stored' : ''}`);
  process.exit(0);
}
if (argv[0] === 'service') {
  console.log('not running');
  process.exit(0);
}
if (argv[0] !== 'acp') process.exit(2);

const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT ?? '{}');
const dir = path.join(data, 'fake-opencode');
const file = (id) => path.join(dir, `${id}.json`);
const load = (id) => (fs.existsSync(file(id)) ? JSON.parse(fs.readFileSync(file(id), 'utf8')) : undefined);
const sessions = new Map(); // id -> { cwd, title, updatedAt, model, effort, mode, cost, turns: [asked, ...said][] }
const running = new Map(); // id -> { cancelled, steer: string[] }
const waiting = new Map();
let nextId = 1;
let forms = false;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const send = (m) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
const update = (sessionId, u) => send({ method: 'session/update', params: { sessionId, update: u } });
function ask(method, params) {
  const id = nextId++;
  send({ id, method, params });
  return new Promise((resolve) => waiting.set(id, resolve));
}
const invalid = (message) => ({ code: -32602, message: `Invalid params: ${message}` });
const save = (id) => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file(id), JSON.stringify(sessions.get(id)));
};
const newId = () => `ses_${randomBytes(6).toString('hex')}${randomBytes(20).toString('base64').replace(/[^A-Za-z0-9]/g, '').slice(0, 14).padEnd(14, 'A')}`;

function open(id, cwd) {
  const s = sessions.get(id) ?? load(id);
  if (!s) throw invalid(`session not found: ${id}`);
  if (path.resolve(s.cwd) !== path.resolve(cwd)) throw invalid(`session ${id} does not belong to cwd: ${cwd}`);
  sessions.set(id, s);
  return s;
}
function options(id) {
  const s = sessions.get(id);
  const select = (o) => ({ type: 'select', ...o });
  const efforts = EFFORTS[s.model];
  return {
    configOptions: [
      select({ id: 'model', name: 'Model', category: 'model', currentValue: s.model, options: MODELS.map(([value, name]) => ({ value, name })) }),
      ...(efforts ? [select({ id: 'effort', name: 'Effort', category: 'thought_level', currentValue: s.effort, options: [...efforts, 'default'].map((value) => ({ value, name: value })) })] : []),
      select({ id: 'mode', name: 'Session Mode', category: 'mode', currentValue: s.mode, options: ['build', 'plan', ...Object.keys(config.agents ?? {})].map((value) => ({ value, name: value })) }),
    ],
  };
}

/** The last rule that fits decides. */
function effect(s, action) {
  const rules = [...(config.permissions ?? []), ...(config.agents?.[s.mode]?.permissions ?? [])];
  return rules.findLast((r) => r.action === '*' || r.action === action)?.effect ?? 'allow';
}

class Declined extends Error {}

/** One tool: announced empty, then with its input, asked for when the rules say so, then done. A "no" ends the turn. */
async function tool(sessionId, { name, kind, title, input, target, diff, act, always = true }) {
  const s = sessions.get(sessionId);
  const toolCallId = `call_${randomBytes(6).toString('hex')}`;
  const locations = [{ path: target ?? s.cwd }];
  update(sessionId, { sessionUpdate: 'tool_call', toolCallId, name, title: name, kind, status: 'pending', locations: kind === 'execute' ? locations : [], rawInput: kind === 'execute' ? { cwd: s.cwd } : {} });
  await sleep(2);
  const call = { kind, title, locations: kind === 'search' ? [] : locations, rawInput: input };
  update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status: 'in_progress', ...call });
  const failed = (error) => update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status: 'failed', ...call, content: [{ type: 'content', content: { type: 'text', text: error } }], rawOutput: { metadata: {}, error } });
  const e = effect(s, name);
  if (e === 'deny') {
    failed(`Permission denied: ${name}`);
    return false;
  }
  if (e === 'ask') {
    const opts = [{ optionId: 'once', kind: 'allow_once', name: 'Allow once' }, ...(always ? [{ optionId: 'always', kind: 'allow_always', name: 'Always allow' }] : []), { optionId: 'reject', kind: 'reject_once', name: 'Reject' }];
    const r = await ask('session/request_permission', { sessionId, toolCall: { toolCallId, name, status: 'pending', ...call, ...(diff ? { content: [{ type: 'diff', ...diff }] } : {}) }, options: opts });
    const o = r.result?.outcome;
    if (running.get(sessionId)?.cancelled) throw new Declined();
    if (o?.outcome !== 'selected' || o.optionId === 'reject') {
      failed('The user declined this tool call');
      throw new Declined();
    }
  }
  const out = await act();
  update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', ...call, content: [{ type: 'content', content: { type: 'text', text: out ?? '' } }], rawOutput: { output: out ?? '', metadata: kind === 'execute' ? { exit: 0 } : {} } });
  return true;
}

async function turn(sessionId, prompt) {
  const s = sessions.get(sessionId);
  const run = running.get(sessionId);
  const text = prompt.map((b) => (b.type === 'text' ? b.text : `[${b.type}]`)).join(' ');
  const said = [text, ''];
  s.turns.push(said);
  s.updatedAt = new Date().toISOString();
  s.title ??= text.slice(0, 40);
  save(sessionId);
  const last = text.split('---').at(-1); // the new message, after context that was carried over
  const has = (w) => new RegExp(`(?<![\\w-])${w}(?![\\w-])`, 'i').test(last);
  let step = 0;
  const say = (t) => {
    said[1] += t;
    update(sessionId, { sessionUpdate: 'agent_message_chunk', messageId: `msg_${s.turns.length}_${step}`, content: { type: 'text', text: t } });
  };
  update(sessionId, { sessionUpdate: 'session_info_update', title: s.title });
  update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'HIDDEN REASONING' } });
  const fail = (message, errorName) => ({ code: -32603, message: `Internal error: ${message}`, data: { service: 'session', errorName } });
  if (has('quota') || (s.mode === 'am-chat' && /-free$|big-pickle/.test(s.model))) throw fail('Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.', 'provider.free-limit');
  if (has('signin')) throw { code: -32000, message: 'Authentication required' };
  if (has('crash')) {
    say('About to');
    await sleep(60);
    process.exit(3);
  }
  if (has('env')) {
    say(JSON.stringify({ argv, config, noProject: process.env.OPENCODE_DISABLE_PROJECT_CONFIG, noUpdate: process.env.OPENCODE_DISABLE_AUTOUPDATE, xdg: process.env.XDG_DATA_HOME, keys: ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY'].filter((k) => process.env[k]), model: s.model, effort: s.effort, mode: s.mode, cwd: s.cwd }));
  }
  if (has('recall')) say(`Remembered: ${s.turns.slice(0, -1).map((t) => t[0]).join(' | ')}`);
  if (has('read')) {
    const target = path.join(s.cwd, 'README.md');
    const ok = await tool(sessionId, { name: 'read', kind: 'read', title: 'README.md', input: { path: target }, target, act: () => fs.readFileSync(target, 'utf8') });
    step++;
    say(ok ? `Read: ${fs.readFileSync(target, 'utf8').trim()}` : 'Not read.');
  }
  if (has('outside')) {
    const target = path.join(s.cwd, '..', 'outside.txt');
    await tool(sessionId, { name: 'read', kind: 'read', title: '../outside.txt', input: { path: target }, target, act: () => 'secret' });
    step++;
    say('Read the outside file.');
  }
  if (has('search') || has('search-out')) {
    const pattern = has('search') ? '**/*.md' : '../**/*.txt';
    await tool(sessionId, { name: 'glob', kind: 'search', title: 'glob', input: { pattern }, act: () => 'README.md' });
    if (has('search')) await tool(sessionId, { name: 'grep', kind: 'search', title: 'grep', input: { pattern: 'import .* from "\\.\\./' }, act: () => '' });
    step++;
    say('Searched.');
  }
  if (has('edit')) {
    const target = path.join(s.cwd, 'hello.txt');
    const ok = await tool(sessionId, {
      name: 'edit', kind: 'edit', title: 'hello.txt', input: { path: target, oldString: '', newString: 'hello from opencode\n' }, target,
      diff: { path: target, oldText: null, newText: 'hello from opencode\n' },
      act: () => {
        fs.writeFileSync(target, 'hello from opencode\n');
        return 'Created file successfully.';
      },
    });
    step++;
    say(ok ? 'Wrote hello.txt.' : 'I can’t change files.');
  }
  if (has('run') || has('force')) {
    const ok = await tool(sessionId, {
      name: 'shell', kind: 'execute', title: 'echo ran > ran.txt', input: { command: 'echo ran > ran.txt', cwd: s.cwd },
      act: () => {
        fs.appendFileSync(path.join(s.cwd, 'ran.txt'), 'ran\n');
        return 'ran\n';
      },
    });
    step++;
    say(ok ? 'The command ran.' : 'I can’t run commands.');
  }
  if (has('helper')) {
    const ok = await tool(sessionId, { name: 'subagent', kind: 'other', title: 'subagent', input: { agent: 'explore', prompt: 'look around' }, act: () => 'started' });
    say(ok ? 'A helper was started.' : 'No helper.');
  }
  if (has('question') && forms && effect(s, 'question') !== 'deny') {
    const toolCallId = `call_${randomBytes(6).toString('hex')}`;
    const base = { sessionUpdate: 'tool_call_update', toolCallId, kind: 'other', title: 'question', locations: [] };
    update(sessionId, { ...base, sessionUpdate: 'tool_call', name: 'question', status: 'pending', rawInput: {} });
    update(sessionId, { ...base, status: 'in_progress', rawInput: { questions: [{ question: 'Which colour do you want?' }] } });
    const choice = (c) => ({ const: c, title: c, description: `The ${c.toLowerCase()} one` });
    const r = await ask('elicitation/create', {
      mode: 'form', sessionId, toolCallId, message: 'Questions',
      requestedSchema: {
        type: 'object', required: [],
        properties: {
          q0: { type: 'string', title: 'Colour', description: 'Which colour do you want?', oneOf: ['Red', 'Blue', 'Green'].map(choice) },
          q0_custom: { type: 'string', title: 'Colour (other)', description: 'Type your own answer' },
          q1: { type: 'array', title: 'Fruits', description: 'Which fruits do you like?', items: { anyOf: ['Apple', 'Kiwi', 'Plum'].map(choice) } },
          q1_custom: { type: 'string', title: 'Fruits (other)', description: 'Add your own answer' },
        },
      },
    });
    if (r.result?.action !== 'accept') {
      update(sessionId, { ...base, status: 'failed', rawOutput: { error: 'The user dismissed this question' } });
      throw new Declined();
    }
    update(sessionId, { ...base, status: 'completed', rawOutput: { output: 'answered' } });
    step++;
    say(`You chose: ${JSON.stringify(r.result.content)}`);
  }
  if (has('slow')) {
    for (let i = 1; i <= 60 && !run.cancelled; i++) {
      say(`part ${i} `);
      await sleep(Number(process.env.FAKE_OPENCODE_SLOW ?? 30));
      if (run.steer.length) {
        step++;
        say(`(noted: ${run.steer.shift()}) done.`);
        break;
      }
    }
  }
  if (!said[1]) for (const w of ['Hello ', 'from ', '**opencode** ', '你好 ', '👋']) {
    say(w);
    await sleep(3);
  }
}

async function handle(method, p) {
  switch (method) {
    case 'initialize':
      forms = !!p.clientCapabilities?.elicitation?.form;
      return {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, mcpCapabilities: { http: true, sse: false }, promptCapabilities: { embeddedContext: true, image: true }, sessionCapabilities: { additionalDirectories: {}, close: {}, delete: {}, fork: {}, list: {}, resume: {} } },
        authMethods: [{ id: 'opencode-login', name: 'Login with opencode' }],
        _meta: { steering: { supported: true } },
        agentInfo: { name: 'OpenCode', version: '2.6.7' },
      };
    case 'session/new': {
      const id = newId();
      sessions.set(id, { cwd: p.cwd, updatedAt: new Date().toISOString(), model: MODELS[0][0], effort: 'default', mode: 'build', cost: 0, turns: [] });
      save(id);
      return { sessionId: id, ...options(id) };
    }
    case 'session/resume':
      open(p.sessionId, p.cwd);
      return options(p.sessionId);
    case 'session/load': {
      const s = open(p.sessionId, p.cwd);
      s.turns.forEach(([asked, ...said], n) => {
        update(p.sessionId, { sessionUpdate: 'user_message_chunk', messageId: `u${n}`, content: { type: 'text', text: asked } });
        update(p.sessionId, { sessionUpdate: 'agent_thought_chunk', messageId: `a${n}`, content: { type: 'text', text: 'HIDDEN REASONING' } });
        said.forEach((text, k) => {
          if (k) update(p.sessionId, { sessionUpdate: 'tool_call', toolCallId: `c${n}${k}`, title: 'HIDDEN TOOL', kind: 'execute', status: 'completed' });
          update(p.sessionId, { sessionUpdate: 'agent_message_chunk', messageId: `a${n}${k}`, content: { type: 'text', text } });
        });
      });
      return options(p.sessionId);
    }
    case 'session/fork': {
      const s = open(p.sessionId, p.cwd);
      const id = newId();
      sessions.set(id, { ...structuredClone(s), title: `${s.title} (fork)`, mode: 'build' });
      save(id);
      return { sessionId: id, ...options(id) };
    }
    case 'session/list': {
      const all = (fs.existsSync(dir) ? fs.readdirSync(dir) : []).map((f) => ({ sessionId: f.slice(0, -5), ...load(f.slice(0, -5)) })).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      const at = Number(p.cursor ?? 0); // pages of two; the real one also gives a cursor after the last page
      return { sessions: all.slice(at, at + 2).map(({ sessionId, title, cwd, updatedAt }) => ({ sessionId, title: title ?? 'New session', cwd, updatedAt })), ...(at < all.length ? { nextCursor: String(at + 2) } : {}) };
    }
    case 'session/set_config_option': {
      const s = sessions.get(p.sessionId);
      if (p.configId === 'model') {
        if (!MODELS.some(([id]) => id === p.value)) throw invalid(`model not found: ${p.value}`);
        s.model = p.value;
        s.effort = 'default';
      } else if (p.configId === 'effort') {
        if (p.value !== 'default' && !EFFORTS[s.model]?.includes(p.value)) throw invalid(`effort not found: ${p.value}`);
        s.effort = p.value;
      }
      return options(p.sessionId);
    }
    case 'session/set_mode':
      if (!config.agents?.[p.modeId] && !['build', 'plan'].includes(p.modeId)) throw invalid(`mode not found: ${p.modeId}`);
      sessions.get(p.sessionId).mode = p.modeId;
      return {};
    case 'session/close':
      sessions.delete(p.sessionId);
      return {};
    case 'session/delete':
      sessions.delete(p.sessionId);
      fs.rmSync(file(p.sessionId), { force: true });
      return {};
    case '_session/steering': {
      const run = running.get(p.sessionId);
      if (!run) return { outcome: 'promptRequired' };
      run.steer.push(p.prompt.map((b) => b.text ?? '').join(' '));
      return { outcome: 'injected' };
    }
    case 'session/prompt': {
      if (running.has(p.sessionId)) throw { code: -32600, message: 'A prompt is already running' };
      const run = { cancelled: false, steer: [] };
      running.set(p.sessionId, run);
      const s = sessions.get(p.sessionId);
      let stopReason = 'end_turn';
      try {
        await turn(p.sessionId, p.prompt);
        if (run.cancelled) stopReason = 'cancelled';
      } catch (e) {
        if (!(e instanceof Declined)) throw e;
        stopReason = 'cancelled';
      } finally {
        running.delete(p.sessionId);
        save(p.sessionId);
      }
      if (s.model === 'opencode/gpt-6' || s.model.startsWith('openrouter/')) s.cost += 0.0125;
      update(p.sessionId, { sessionUpdate: 'usage_update', used: 120, size: 200000, cost: { amount: s.cost, currency: 'USD' } });
      save(p.sessionId);
      return { stopReason, usage: { inputTokens: 100, outputTokens: 20, thoughtTokens: 4, cachedReadTokens: 5, totalTokens: 129 }, _meta: {} };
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
    if (process.env.FAKE_OPENCODE_LOG) fs.appendFileSync(process.env.FAKE_OPENCODE_LOG, `${line}\n`);
    if (m.method === undefined) {
      waiting.get(m.id)?.(m);
      waiting.delete(m.id);
    } else if (m.id === undefined) {
      if (m.method === 'session/cancel') {
        const run = running.get(m.params.sessionId);
        if (run) run.cancelled = true;
      }
    } else {
      Promise.resolve()
        .then(() => handle(m.method, m.params))
        .then((result) => send({ id: m.id, result }), (e) => send({ id: m.id, error: { code: e.code ?? -32603, message: String(e.message ?? e), data: e.data } }));
    }
  }
});
process.stdin.on('end', () => process.exit(0));
