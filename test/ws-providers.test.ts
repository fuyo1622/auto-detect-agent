// The Gemini API and Ollama adapters against local servers that answer like the real ones.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { GeminiApiAdapter, geminiEfforts } from '../src/workspace/adapters/gemini-api.ts';
import { OllamaAdapter, ollamaBase, readDetails } from '../src/workspace/adapters/ollama.ts';
import { openDb } from '../src/workspace/db.ts';
import { checkGate } from '../src/workspace/budget.ts';
import { createProfile } from '../src/workspace/profiles.ts';
import { cleanSettings, Repo } from '../src/workspace/repo.ts';
import { estimateTokens } from '../src/workspace/tokens.ts';
import type { AgentEvent } from '../src/workspace/types.ts';
import { apiProfile, fakeServer, runInput, sse } from './api-server.ts';
import { tempDir } from './helpers.ts';

const said = (ev: AgentEvent[]) => ev.map((e) => (e.type === 'message.delta' ? e.text : '')).join('');
const of = <K extends AgentEvent['type']>(ev: AgentEvent[], type: K) => ev.filter((e) => e.type === type) as Extract<AgentEvent, { type: K }>[];
const json = (res: any, status: number, body: unknown) => void res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));

test('token estimate: about four letters, or a little more than one Chinese character, per token', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens('a'.repeat(400)), 100);
  assert.equal(estimateTokens('對話'.repeat(50)), 80);
});

// ---------------------------------------------------------------- Gemini API

test('Gemini API: streams text without thoughts, sends history, files and level, and never puts the key in the address', async (t) => {
  const dir = tempDir(t, 'gemini-');
  fs.writeFileSync(path.join(dir, 'a.png'), 'png');
  fs.writeFileSync(path.join(dir, 'b.pdf'), 'pdf');
  const srv = await fakeServer((req, res) => {
    if (req.url.startsWith('/models?')) {
      const second = req.url.includes('pageToken=p2');
      const m = (name: string, more: object = {}) => ({ name: `models/${name}`, displayName: name.toUpperCase(), supportedGenerationMethods: ['generateContent', 'countTokens'], inputTokenLimit: 1000, thinking: true, ...more });
      return json(res, 200, second ? { models: [m('gemini-3.8-flash'), m('gemini-3.8-flash-image'), m('gemini-embedding-2', { supportedGenerationMethods: ['embedContent'] })] } : { models: [m('gemini-4-neon', { inputTokenLimit: 1048576 }), m('gemma-5', { thinking: false })], nextPageToken: 'p2' });
    }
    sse(res, [
      [null, { candidates: [{ content: { role: 'model', parts: [{ text: 'HIDDEN', thought: true }, { text: 'Hel' }] } }], modelVersion: 'gemini-3.8-flash-001' }],
      [null, { candidates: [{ content: { parts: [{ text: 'lo', thoughtSignature: 'x' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 700, candidatesTokenCount: 5, thoughtsTokenCount: 40, cachedContentTokenCount: 100, totalTokenCount: 745 } }],
    ]);
  });
  t.after(srv.close);
  const a = new GeminiApiAdapter();
  const p = apiProfile('gemini-api', srv.url);
  assert.deepEqual((await a.listModels(p, 'key')).map((m) => [m.id, m.label, m.efforts, m.isDefault]), [
    ['gemini-4-neon', 'GEMINI-4-NEON', ['low', 'medium', 'high', 'xhigh'], undefined],
    ['gemma-5', 'GEMMA-5', undefined, undefined],
    ['gemini-3.8-flash', 'GEMINI-3.8-FLASH', ['low', 'medium', 'high'], true],
  ]);
  const ev: AgentEvent[] = [];
  const r = await a.run(runInput(p, ev, { effort: 'low', images: [{ path: path.join(dir, 'a.png'), mime: 'image/png' }], documents: [{ path: path.join(dir, 'b.pdf'), mime: 'application/pdf', name: 'b.pdf' }] }));
  assert.equal(r.status, 'completed');
  assert.equal(said(ev), 'Hello');
  assert.deepEqual(of(ev, 'usage.updated').map((e) => [e.model, e.effort, e.usage]), [['gemini-3.8-flash-001', 'low', { inputTokens: 700, outputTokens: 45, cachedTokens: 100, context: { used: 705, size: 1000 } }]]);
  const req = srv.seen.at(-1)!;
  assert.equal(req.url, '/models/gemini-3.8-flash:streamGenerateContent?alt=sse');
  assert.equal(req.headers['x-goog-api-key'], 'sk-test-key-1234567890abcdef');
  assert.ok(srv.seen.every((s) => !s.url.includes('key=')));
  assert.deepEqual(req.body.contents.map((c: any) => c.role), ['user', 'model', 'user']);
  assert.deepEqual(req.body.contents.at(-1).parts, [{ inlineData: { mimeType: 'application/pdf', data: 'cGRm' } }, { inlineData: { mimeType: 'image/png', data: 'cG5n' } }, { text: 'Hi' }]);
  assert.deepEqual(req.body.generationConfig, { thinkingConfig: { thinkingLevel: 'LOW' } });
  assert.match(req.body.systemInstruction.parts[0].text, /Markdown/);
});

test('Gemini API: refused keys, limits, blocked messages and cut answers are told apart', async (t) => {
  let answer: (res: any) => void = () => {};
  const srv = await fakeServer((_, res) => answer(res));
  t.after(srv.close);
  const a = new GeminiApiAdapter();
  const p = apiProfile('gemini-api', srv.url);
  const turn = async (fn: (res: any) => void, more: object = {}) => {
    answer = fn;
    const ev: AgentEvent[] = [];
    const r = await a.run(runInput(p, ev, more));
    return { status: r.status, ev, error: of(ev, 'error')[0] };
  };
  // As the real API answered an invalid key on 2026-12-29: status 400, and an event stream that holds plain JSON.
  const bad = await turn((res) => void res.writeHead(400, { 'Content-Type': 'text/event-stream' }).end(JSON.stringify({ error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID' }] } }, null, 2)));
  assert.deepEqual([bad.status, bad.error.code, bad.error.retryable], ['failed', 'auth', false]);
  assert.match(bad.error.message, /API key not valid/);
  assert.equal((await turn((res) => json(res, 403, { error: { code: 403, message: 'Permission denied' } }))).error.code, 'auth');
  assert.equal((await turn((res) => json(res, 402, { error: { code: 402, message: 'Prepay balance is empty' } }))).error.code, 'no_credit');
  assert.deepEqual(of((await turn((res) => json(res, 429, [{ error: { code: 429, message: 'Quota exceeded', status: 'RESOURCE_EXHAUSTED' } }]))).ev, 'rate_limit.reached').map((e) => e.message), ['Quota exceeded']);
  const busy = await turn((res) => json(res, 503, { error: { code: 503, message: 'overloaded' } }));
  assert.deepEqual([busy.error.code, busy.error.retryable], ['http_503', true]);
  assert.equal((await turn((res) => json(res, 400, { error: { code: 400, message: 'Unknown field' } }))).error.retryable, false);

  const blocked = await turn((res) => sse(res, [[null, { promptFeedback: { blockReason: 'SAFETY' } }]]));
  assert.deepEqual([blocked.status, blocked.error.code], ['failed', 'blocked']);
  const cut = await turn((res) => sse(res, [[null, { candidates: [{ content: { parts: [{ text: 'Half' }] }, finishReason: 'MAX_TOKENS' }] }]]));
  assert.deepEqual([cut.status, said(cut.ev), of(cut.ev, 'notice').length], ['completed', 'Half', 1]);
  const none = await turn((res) => sse(res, [[null, { candidates: [{ finishReason: 'SAFETY', finishMessage: 'no' }] }]]));
  assert.deepEqual([none.status, none.error.message], ['failed', 'Gemini stopped this answer (SAFETY: no).']);
  const late = await turn((res) => sse(res, [[null, { candidates: [{ content: { parts: [{ text: 'a' }] } }] }], [null, { error: { code: 500, message: 'broke' } }]]));
  assert.deepEqual([late.status, late.error.message], ['failed', 'broke']);

  await assert.rejects(a.run(runInput({ ...p, settings: { ...p.settings, apiEnabled: false } }, [])), { code: 'api_disabled' });
  await assert.rejects(a.run(runInput(p, [], { apiKey: undefined })), { code: 'no_key' });
  await assert.rejects(a.run(runInput(p, [], { model: '../x' })), { code: 'no_model' });
  await assert.rejects(a.run(runInput(apiProfile('gemini-api', 'http://example.com'), [])), { code: 'bad_base_url' });
  assert.deepEqual((await a.listModels(p)).filter((m) => m.isDefault).map((m) => m.id), ['gemini-3.8-flash'], 'a list without a key');
  assert.deepEqual([geminiEfforts('gemini-helium'), geminiEfforts('gemini-9')], [['minimal', 'low', 'medium', 'high', 'xhigh'], ['low', 'medium', 'high']]);
  const stop = new AbortController();
  answer = (res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"candidates":[{"content":{"parts":[{"text":"a"}]}}]}\n\n');
    setTimeout(() => stop.abort(), 30);
  };
  assert.equal((await a.run(runInput(p, [], { signal: stop.signal }))).status, 'interrupted');
});

// ---------------------------------------------------------------- Ollama

const SHOW: Record<string, unknown> = {
  'qwen3:8b': { capabilities: ['completion', 'tools', 'thinking'], thinking: { values: [false, true], default: true } },
  'gpt-oss:20b': { capabilities: ['completion', 'thinking'], thinking: { values: ['low', 'medium', 'high'], default: 'medium' } },
  'gemma4:latest': { capabilities: ['completion', 'vision'], thinking: { values: [false] } },
  'nomic-embed-text:latest': { capabilities: ['embedding'] },
  'gemma4:cloud': { capabilities: ['completion'], remote_host: 'https://ollama.com:443', remote_model: 'gemma4' },
};
type Handler = (req: { url: string; body: any }, res: any) => boolean | void;
async function ollama(t: any, chat: Handler, context = 4096) {
  const srv = await fakeServer((req, res) => {
    if (req.url === '/api/version') return json(res, 200, { version: '0.20.1' });
    if (req.url === '/api/tags') return json(res, 200, { models: Object.entries(SHOW).map(([name, s], i) => ({ name, model: name, digest: `d${i}`, size: 1, details: { parameter_size: '8B' }, ...((s as any).remote_host ? { remote_host: (s as any).remote_host } : {}) })) });
    if (req.url === '/api/show') return SHOW[req.body.model] ? json(res, 200, SHOW[req.body.model]) : json(res, 404, { error: `model '${req.body.model}' not found` });
    if (req.url === '/api/ps') return json(res, 200, { models: [{ name: 'qwen3:8b', model: 'qwen3:8b', context_length: context }] });
    chat(req, res);
  });
  t.after(srv.close);
  return srv;
}
const ndjson = (res: any, list: unknown[]) => {
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
  res.end(list.map((x) => `${JSON.stringify(x)}\n`).join(''));
};
const answered = (res: any) => ndjson(res, [
  { model: 'qwen3:8b', message: { role: 'assistant', content: '', thinking: 'HIDDEN' }, done: false },
  { model: 'qwen3:8b', message: { role: 'assistant', content: 'Hel' }, done: false },
  { model: 'qwen3:8b', message: { role: 'assistant', content: 'lo' }, done: false },
  { model: 'qwen3:8b', message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 40, eval_count: 6 },
]);

test('Ollama: lists the models on this PC with their levels; those in the cloud only when allowed', async (t) => {
  const srv = await ollama(t, (_, res) => answered(res));
  const a = new OllamaAdapter();
  const p = apiProfile('ollama', srv.url, { apiEnabled: false });
  assert.deepEqual((await a.listModels(p)).map((m) => [m.id, m.label, m.efforts, m.images, m.isDefault]), [
    ['qwen3:8b', 'qwen3:8b (8B)', ['none'], false, true],
    ['gpt-oss:20b', 'gpt-oss:20b (8B)', ['low', 'medium', 'high'], false, undefined],
    ['gemma4:latest', 'gemma4 (8B)', undefined, true, undefined],
  ]);
  assert.deepEqual(await a.status(p), { billing: 'local', signedIn: true, version: '0.20.1' });
  await assert.rejects(a.run(runInput(p, [], { model: 'gemma4:cloud' })), { code: 'cloud_model' });
  assert.ok(!srv.seen.some((s) => s.url === '/api/chat'), 'nothing was sent');
  const open = { ...p, settings: { ...p.settings, apiEnabled: true } };
  assert.equal((await a.listModels(open)).at(-1)!.label, 'gemma4 (8B, cloud)'.replace('gemma4', 'gemma4:cloud'));
  assert.equal((await a.run(runInput(open, [], { model: 'gemma4:cloud' }))).status, 'completed');
  assert.ok(readDetails(undefined, { name: 'x:120b-cloud' }).cloud && readDetails({ remote_model: 'x' }).cloud && !readDetails(undefined, { name: 'cloudy:8b' }).cloud);
  assert.deepEqual([ollamaBase({}), ollamaBase({ OLLAMA_HOST: '0.0.0.0:12000' }), ollamaBase({ OLLAMA_HOST: 'http://127.0.0.1:9000/' })], ['http://127.0.0.1:11434', 'http://127.0.0.1:12000', 'http://127.0.0.1:9000']);
});

test('Ollama: streams without thoughts or a key, with level, context length and pictures', async (t) => {
  const srv = await ollama(t, (_, res) => answered(res));
  const dir = tempDir(t, 'ollama-');
  fs.writeFileSync(path.join(dir, 'a.png'), 'png');
  const images = [{ path: path.join(dir, 'a.png'), mime: 'image/png' }];
  const a = new OllamaAdapter();
  const p = apiProfile('ollama', srv.url, { apiEnabled: false, contextTokens: 8192 });
  const ev: AgentEvent[] = [];
  assert.equal((await a.run(runInput(p, ev, { effort: 'none', apiKey: undefined }))).status, 'completed');
  assert.equal(said(ev), 'Hello');
  assert.deepEqual(of(ev, 'usage.updated').map((e) => [e.usage.inputTokens, e.usage.outputTokens, e.usage.context]), [[40, 6, { used: 46, size: 4096 }]]);
  assert.equal(of(ev, 'notice').length, 0);
  const chat = () => srv.seen.filter((s) => s.url === '/api/chat').at(-1)!;
  assert.deepEqual([chat().body.model, chat().body.think, chat().body.options, chat().headers.authorization], ['qwen3:8b', false, { num_ctx: 8192 }, undefined]);
  assert.deepEqual(chat().body.messages.map((m: any) => m.role), ['system', 'user', 'assistant', 'user']);

  await a.run(runInput(p, [], { model: 'gpt-oss:20b', effort: 'high' }));
  assert.equal(chat().body.think, 'high');
  await a.run(runInput(p, [], { model: 'gemma4:latest', effort: 'high', images }));
  assert.equal('think' in chat().body, false, 'a level this model does not have is not sent: Ollama would refuse it');
  assert.deepEqual(chat().body.messages.at(-1).images, ['cG5n']);
  await assert.rejects(a.run(runInput(p, [], { model: 'qwen3:8b', images })), { code: 'no_vision' });
  await a.run(runInput(p, [], { model: 'qwen3:8b', history: [{ role: 'user', text: 'see', images, documents: [] }, { role: 'assistant', text: 'ok', images: [], documents: [] }] }));
  assert.deepEqual([chat().body.messages[1].images, /can’t see them/.test(chat().body.messages[1].content)], [undefined, true]);
});

test('Ollama: says when the oldest messages no longer fit, and what went wrong', async (t) => {
  let chat: Handler = (_, res) => answered(res);
  const srv = await ollama(t, (req, res) => chat(req, res), 2048);
  const a = new OllamaAdapter();
  const p = apiProfile('ollama', srv.url, { apiEnabled: false });
  const turn = async (more: object = {}) => {
    const ev: AgentEvent[] = [];
    const r = await a.run(runInput(p, ev, more));
    return { status: r.status, ev, error: of(ev, 'error')[0] };
  };
  const long = await turn({ history: [{ role: 'user', text: 'long '.repeat(3000), images: [], documents: [] }] });
  assert.equal(long.status, 'completed');
  assert.match(of(long.ev, 'notice')[0].text, /longer than the 2048 tokens/);
  assert.ok(of(long.ev, 'usage.updated')[0].usage.context!.used > 3000, 'the estimate counts, not what was left of it');

  assert.deepEqual((await turn({ model: 'nope' })).error?.code, undefined);
  chat = (_, res) => json(res, 404, { error: "model 'nope' not found" });
  const gone = await turn({ model: 'nope' });
  assert.deepEqual([gone.status, gone.error.code], ['failed', 'no_model']);
  assert.match(gone.error.message, /ollama pull nope/);
  chat = (_, res) => ndjson(res, [{ message: { content: 'Ha' }, done: false }, { error: 'out of memory' }]);
  const broke = await turn();
  assert.deepEqual([broke.status, broke.error.message, said(broke.ev)], ['failed', 'out of memory', 'Ha']);
  chat = (_, res) => ndjson(res, [{ message: { content: 'Ha' }, done: false }]);
  assert.equal((await turn()).error.code, 'stream', 'an answer without its end is not complete');
  chat = (_, res) => json(res, 401, { error: 'unauthorized', signin_url: 'x' });
  assert.equal((await turn()).error.code, 'auth');
  srv.close();
  const off = apiProfile('ollama', 'http://127.0.0.1:9', { apiEnabled: false });
  const st = await a.status(off);
  assert.deepEqual([st.signedIn, st.billing], [undefined, 'local']);
  assert.match(st.problem!, /doesn’t answer at http:\/\/127\.0\.0\.1:9\. Start Ollama/);
  assert.deepEqual(await a.listModels(off), []);
  await assert.rejects(a.run(runInput(off, [])), { code: 'no_model' });
  const ev: AgentEvent[] = [];
  assert.equal((await a.run(runInput(off, ev, { model: 'qwen3:8b' }))).status, 'failed');
  assert.deepEqual(of(ev, 'error').map((e) => [e.code, e.retryable]), [['network', true]]);
  await assert.rejects(a.run(runInput(apiProfile('ollama', 'http://192.168.0.9:11434'), [], { model: 'x' })), { code: 'bad_base_url' }, 'texts don’t cross the network unprotected');
});

test('an Ollama profile is local: nothing to switch on, no budget, and clean settings', (t) => {
  const dir = tempDir(t, 'ollama-db-');
  const db = openDb(path.join(dir, 'x.db'));
  const repo = new Repo(db);
  const p = createProfile(repo, dir, { providerId: 'ollama', displayName: 'Ollama', settings: { apiEnabled: true, contextTokens: 16384 } });
  assert.deepEqual([p.billingType, p.authType, p.settings.apiEnabled, p.settings.contextTokens, p.configDir], ['local', 'local', false, 16384, undefined]);
  assert.deepEqual(checkGate(repo, p, 'qwen3:8b'), { ok: true, warning: undefined });
  const g = createProfile(repo, dir, { providerId: 'gemini-api', displayName: 'Gemini', settings: { apiEnabled: true } });
  assert.deepEqual([g.billingType, checkGate(repo, g, 'x').code], ['pay_as_you_go', 'api_disabled']);
  assert.deepEqual(['8192', 100, 1.5, 9e9].map((contextTokens) => cleanSettings({ contextTokens }).contextTokens), [undefined, undefined, undefined, undefined]);
  db.close();
});
