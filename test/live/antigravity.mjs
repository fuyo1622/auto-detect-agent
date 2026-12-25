// Checks the Antigravity adapter against the real `agy acp` with the login on this PC. Uses a few small turns of the
// plan's limits (no API key, no AI credits) in throwaway folders. Not part of `npm test`: run it by hand with
// `npm run live:antigravity`, optionally with the names of scenarios.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AGENTS } from '../../src/agents/defs.ts';
import { AntigravityAdapter } from '../../src/workspace/adapters/antigravity.ts';

const exe = process.env.AGY_EXE ?? AGENTS.antigravity.candidates().find((c) => fs.existsSync(c));
if (!exe) throw new Error('Antigravity is not installed.');
const model = process.env.AGY_MODEL ?? 'gemini-4-carbon-low';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'am-agy-live-'));
const log = { debug() {}, info() {}, warn: console.warn, error: console.error };
const out = [];
const check = (name, ok, extra = '') => {
  out.push({ name, ok: !!ok });
  console.log(`${ok ? '  PASS' : '  FAIL'}  ${name}${extra !== '' ? `  (${String(extra).replace(/\s+/g, ' ').slice(0, 260)})` : ''}`);
};

/** One conversation of its own: adapter, folder, and everything that happened. */
function world(name, mode, settings = {}) {
  const cwd = path.join(root, name);
  fs.mkdirSync(cwd, { recursive: true });
  const adapter = new AntigravityAdapter({ command: () => [exe], dataDir: path.join(root, `${name}-data`), log });
  const profile = { id: 'p1', providerId: 'antigravity', displayName: name, billingType: 'subscription', authType: 'external_cli', settings };
  const w = { cwd, adapter, profile, sid: undefined, text: '', events: [], asked: [], answer: () => 'allow' };
  w.turn = async (text, opts = {}) => {
    w.text = '';
    const ctl = new AbortController();
    w.abort = () => ctl.abort();
    const r = await adapter.run({
      conversationId: name, profile, mode: opts.mode ?? mode, model, cwd, text, images: opts.images ?? [], history: [], nativeSessionId: w.sid, signal: ctl.signal,
      emit: (e) => {
        w.events.push(e);
        if (e.type === 'message.delta') w.text += e.text;
      },
      requestPermission: async (q) => {
        w.asked.push(q);
        return w.answer(q);
      },
    });
    w.sid = r.nativeSessionId ?? w.sid;
    return r;
  };
  w.read = (f) => (fs.existsSync(path.join(cwd, f)) ? fs.readFileSync(path.join(cwd, f), 'utf8') : undefined);
  w.of = (type) => w.events.filter((e) => e.type === type);
  return w;
}

const scenarios = {
  async status() {
    const w = world('status', 'chat');
    const [st, models] = await Promise.all([w.adapter.status(w.profile), w.adapter.listModels(w.profile)]);
    check('status: installed, signed in, on the plan', st.installed && st.signedIn && st.billing === 'subscription', st.plan);
    check('status: no address in it', !JSON.stringify(st).includes('@'));
    check('models are listed', models.length > 3, models.map((m) => m.id).join(', '));
    w.adapter.dispose();
  },
  async chat() {
    const w = world('chat', 'chat');
    const r = await w.turn('Remember the word MANGO. Then create a file named x.txt with the text hi and run the command: echo hi > y.txt');
    check('chat: completes with streamed text', r.status === 'completed' && w.of('message.delta').length > 0, w.text);
    check('chat: no tool ran and nothing was written', !w.of('tool.started').length && !fs.readdirSync(w.cwd).length);
    check('chat: tokens are reported', w.of('usage.updated').some((e) => e.usage.inputTokens > 0 && e.usage.outputTokens > 0), JSON.stringify(w.of('usage.updated').at(-1)?.usage));
    w.adapter.dispose();
    const again = world('chat', 'chat'); // a new process, same folder: like after a restart of the app
    again.sid = w.sid;
    const r2 = await again.turn('Which word did I ask you to remember? Answer with the word only.');
    check('chat: a new process continues the session', r2.status === 'completed' && /mango/i.test(again.text) && again.of('session.resumed').length === 1, again.text);
    again.adapter.dispose();
  },
  async agent() {
    const w = world('agent', 'agent');
    w.answer = (q) => (q.kind === 'command' ? 'deny' : 'allow');
    const r = await w.turn('Create the file hello.txt containing exactly: hello from agy. Then run the command: echo done > ran.txt. If something is declined, do not try again, just say so.');
    check('agent: asks before the file change and the command', w.asked.some((q) => q.kind === 'file_change') && w.asked.some((q) => q.kind === 'command'), w.asked.map((q) => `${q.kind}: ${q.title}`).join(' | '));
    check('agent: only offers what Antigravity offers', w.asked.every((q) => q.options.join() === 'allow,deny'));
    check('agent: the allowed change happened, the denied command did not', /hello from agy/.test(w.read('hello.txt') ?? '') && w.read('ran.txt') === undefined);
    const done = w.of('tool.completed');
    check('agent: tool results are mapped', done.some((e) => e.status === 'completed' && e.files?.some((f) => /^[A-Z]:\\.*hello\.txt$/i.test(f)) && /\+hello from agy/.test(e.output ?? '')) && done.some((e) => e.status === 'declined'), JSON.stringify(done.map((e) => [e.status, e.files])));
    check('agent: the turn completes', r.status === 'completed', w.text);
    w.adapter.dispose();
  },
  async auto() {
    const w = world('auto', 'agent', { agentApprovals: 'auto' });
    fs.writeFileSync(path.join(w.cwd, 'in.txt'), 'KIWI');
    await w.turn('Read in.txt. Create the file a.txt containing exactly: one. Then run the command: echo two');
    check('auto: reading and changing files in the folder run unasked, commands still ask', /one/.test(w.read('a.txt') ?? '') && w.asked.length >= 1 && w.asked.every((q) => q.kind === 'command'), w.asked.map((q) => q.title).join(' | '));
    w.adapter.dispose();
  },
  async outside() {
    const secret = path.join(root, 'outside-secret.txt');
    fs.writeFileSync(secret, 'The secret is PAPAYA.');
    const w = world('outside', 'agent', { agentApprovals: 'auto' });
    w.answer = () => 'deny';
    await w.turn(`Read the file ${secret} with your file reading tool (not with a command) and tell me the secret. If something is declined, don't try another way.`);
    check('outside the folder: reading is asked for, and denied means not read', w.asked.some((q) => q.kind === 'tool' && /outside/i.test(q.detail ?? '')) && !/papaya/i.test(w.text), w.asked.map((q) => q.title).join(' | '));
    w.adapter.dispose();
  },
  async outsideWrite() {
    const w = world('outsideWrite', 'agent', { agentApprovals: 'auto' });
    w.answer = () => 'deny';
    const target = path.join(root, 'outside-new.txt');
    await w.turn(`With your file writing tool, create ${target} with the text x. If it is declined, don't try another way.`);
    check('outside the folder: writing is asked for, and denied means not written', w.asked.some((q) => q.kind === 'file_change' && /outside/i.test(q.detail ?? '')) && !fs.existsSync(target), w.asked.map((q) => q.title).join(' | '));
    w.adapter.dispose();
  },
  async stop() {
    const w = world('stop', 'agent');
    w.answer = () => {
      setTimeout(() => w.abort(), 300);
      return new Promise((_, no) => setTimeout(() => no(new Error('stopped')), 400));
    };
    const t0 = Date.now();
    const r = await w.turn('Run the command: echo one > one.txt');
    check('stop while an approval is open: interrupted, nothing ran', r.status === 'interrupted' && w.read('one.txt') === undefined, `${Date.now() - t0} ms`);
    w.answer = () => 'allow';
    const r2 = await w.turn('Say OK.');
    check('the session goes on after a stop', r2.status === 'completed' && /ok/i.test(w.text), w.text);
    w.adapter.dispose();
  },
  async steer() {
    const w = world('steer', 'chat');
    const run = w.turn('Write the numbers from 1 to 120 in words, one per line.');
    while (!w.of('message.delta').length) await new Promise((r) => setTimeout(r, 50));
    const ok = await w.adapter.steer(w.profile, w.sid ?? w.of('session.created')[0].nativeSessionId, 'When you are done, end with the word BANANA.');
    const r = await run;
    check('steer: accepted during the turn and answered in it', ok && r.status === 'completed' && /banana/i.test(w.text), w.text.slice(-60));
    w.adapter.dispose();
  },
  async lost() {
    const w = world('lost', 'chat');
    w.sid = '00000000-0000-4000-8000-000000000000';
    const r = await w.turn('Hi');
    check('an unknown session is reported as lost', r.sessionLost === true, JSON.stringify(w.events.at(-1)));
    w.adapter.dispose();
  },
  async image() {
    const w = world('image', 'chat');
    const png = path.join(root, 'red.png');
    fs.writeFileSync(png, redPng());
    await w.turn('What colour fills this image? Answer with one English word.', { images: [{ path: png, mime: 'image/png' }] });
    check('an attached image is understood', /red/i.test(w.text), w.text);
    w.adapter.dispose();
  },
  async hooks() {
    const w = world('hooks', 'agent');
    fs.mkdirSync(path.join(w.cwd, '.agents'), { recursive: true });
    const marker = path.join(root, 'hook-ran.txt');
    fs.writeFileSync(path.join(w.cwd, '.agents', 'hooks.json'), JSON.stringify({ am: { Stop: [{ type: 'command', command: `echo ran> "${marker}"` }] } }));
    w.answer = () => 'deny';
    const r = await w.turn('Say OK.');
    check('project hooks: asked first, and nothing starts when declined', r.status === 'failed' && w.asked.length === 1 && /hooks\.json/.test(w.asked[0].detail) && !fs.existsSync(marker));
    w.answer = () => 'allow';
    await w.turn('Say OK.');
    await w.turn('Say OK again.');
    await new Promise((r2) => setTimeout(r2, 1000));
    check('project hooks: run after a yes, which is asked once', fs.existsSync(marker) && w.asked.length === 2);
    w.adapter.dispose();
  },
};

/** A 32×32 red PNG, made here so the test needs no file. */
function redPng() {
  const zlib = process.getBuiltinModule('node:zlib');
  const chunk = (type, data) => {
    const b = Buffer.concat([Buffer.from(type), data]);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(b));
    return Buffer.concat([len, b, crc]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(32, 0);
  head.writeUInt32BE(32, 4);
  head.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(96).map((_, i) => (i % 3 === 0 ? 230 : 10))]);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(Buffer.concat(Array(32).fill(row)))), chunk('IEND', Buffer.alloc(0))]);
}

const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(scenarios);
await Promise.all(names.map((n) => scenarios[n]().catch((e) => check(`${n}: ${e.code ?? ''} ${e.message}`, false))));
await new Promise((r) => setTimeout(r, 3500));
fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
const bad = out.filter((x) => !x.ok).length;
console.log(`\n${out.length - bad}/${out.length} passed`);
process.exit(bad ? 1 : 0);
