// Workspace building blocks on their own: database upgrades, the Markdown sanitizer, secret redaction, profile
// isolation, the git diff of new files, and the two API adapters against local stand-in servers (no real API calls).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import Anthropic from '@anthropic-ai/sdk';
import { MIGRATIONS, NewerDatabaseError, openDb, SCHEMA_VERSION, userVersion } from '../src/workspace/db.ts';
import { cleanSettings, Repo } from '../src/workspace/repo.ts';
import { redact, redactText } from '../src/workspace/redact.ts';
import { profileEnv } from '../src/workspace/profiles.ts';
import { resetTime } from '../src/workspace/budget.ts';
import { gitState } from '../src/workspace/git.ts';
import { parseChatGPT, parseClaude, readZipEntries } from '../src/workspace/importers.ts';
import { AnthropicAdapter } from '../src/workspace/adapters/anthropic.ts';
import { OpenAICompatAdapter } from '../src/workspace/adapters/openai-compat.ts';
import type { RunInput } from '../src/workspace/adapters/types.ts';
import type { AgentEvent, Profile } from '../src/workspace/types.ts';
import { renderMarkdown } from '../web/ws/markdown.js';
import { tempDir } from './helpers.ts';

// ---------------------------------------------------------------- database

test('database: a fresh file gets the whole schema', (t) => {
  const dir = tempDir(t);
  const db = openDb(path.join(dir, 'w.db'));
  assert.equal(userVersion(db), SCHEMA_VERSION);
  const tables = (db.prepare("select name from sqlite_master where type='table'").all() as { name: string }[]).map((r) => r.name);
  for (const name of ['profiles', 'conversations', 'messages', 'agent_sessions', 'checkpoints', 'usage_events', 'attachments']) assert.ok(tables.includes(name), name);
  db.close();
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.includes('.bak-')), [], 'nothing to back up for a new file');
});

test('database: upgrading keeps every row and a copy of the old file; a newer file is left alone', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'w.db');
  const v1 = openDb(file, MIGRATIONS.slice(0, 1));
  const prof = new Repo(v1).createProfile({ providerId: 'codex', serviceId: 'codex', displayName: 'Mine', authType: 'external_cli', billingType: 'subscription', settings: {}, enabled: true } as never);
  // Written the way that version did it: today's code knows columns that were not there yet.
  const conv = { id: '11111111-1111-4111-8111-111111111111' };
  v1.prepare("insert into conversations(id, title, mode, active_profile_id, model, created_at, updated_at) values (?, 'Kept', 'chat', ?, 'gemini-4-neon-high', 1, 1)").run(conv.id, prof.id);
  v1.prepare("insert into messages(id, conversation_id, seq, role, content, status, created_at, updated_at) values ('m1', ?, 1, 'user', '[{\"type\":\"text\",\"text\":\"hello\"}]', 'complete', 1, 1)").run(conv.id);
  v1.close();

  const v2 = openDb(file);
  assert.equal(userVersion(v2), SCHEMA_VERSION);
  const after = new Repo(v2);
  assert.equal(after.getConversation(conv.id)?.title, 'Kept');
  assert.deepEqual([after.getConversation(conv.id)?.model, after.getConversation(conv.id)?.effort], ['gemini-4-neon-high', undefined]);
  assert.equal(after.listMessages(conv.id)[0].content[0].type, 'text');
  assert.equal(after.getProfile(prof.id)?.displayName, 'Mine');
  v2.close();
  const backup = path.join(dir, 'w.db.bak-v1');
  assert.ok(fs.existsSync(backup), 'the pre-upgrade copy is kept');
  const old = openDb(backup, MIGRATIONS.slice(0, 1));
  assert.equal(new Repo(old).getConversation(conv.id)?.title, 'Kept');
  old.close();

  const newer = openDb(file);
  newer.exec(`pragma user_version = ${SCHEMA_VERSION + 5}`);
  newer.close();
  const before = fs.readFileSync(file);
  assert.throws(() => openDb(file), NewerDatabaseError);
  assert.ok(fs.readFileSync(file).equals(before), 'a database from a newer version is not touched');
});

test('database: a failing migration rolls back and leaves the version as it was', (t) => {
  const file = path.join(tempDir(t), 'w.db');
  openDb(file, MIGRATIONS.slice(0, 1)).close();
  const broken = [...MIGRATIONS.slice(0, 1), { version: 2, name: 'broken', sql: 'create table x(a); this is not sql;' }];
  assert.throws(() => openDb(file, broken), /migration 2 \(broken\) failed/);
  const db = openDb(file, MIGRATIONS.slice(0, 1));
  assert.equal(userVersion(db), 1);
  assert.equal((db.prepare("select count(*) n from sqlite_master where name='x'").get() as { n: number }).n, 0);
  db.close();
});

test('database: transactions nest (the inner one joins the outer)', (t) => {
  const db = openDb(path.join(tempDir(t), 'w.db'));
  const repo = new Repo(db);
  assert.throws(() =>
    repo.tx(() => {
      repo.tx(() => repo.createProfile({ providerId: 'codex', serviceId: 'codex', displayName: 'Inner', authType: 'external_cli', billingType: 'subscription', settings: {}, enabled: true } as never));
      throw new Error('outer fails');
    }),
  );
  assert.equal(repo.listProfiles().length, 0, 'the inner write was rolled back with the outer one');
  db.close();
});

test('settings: only known, well-formed values are kept, never a key', () => {
  const s = cleanSettings({ baseUrl: 'javascript:alert(1)', apiKey: 'sk-secret', defaultModel: 'bad model name!', dailyBudgetUsd: -5, monthlyBudgetUsd: 20, models: ['ok-1', 'no spaces', 'ok-1'], pricing: { 'm-1': { input: 3, output: 15 }, 'bad id': { input: 1, output: 1 } }, allowHeadless: 'yes' } as never);
  assert.deepEqual(s, { monthlyBudgetUsd: 20, models: ['ok-1'], pricing: { 'm-1': { input: 3, output: 15 } } });
  assert.equal(cleanSettings({ baseUrl: 'https://api.example.com/v1' }).baseUrl, 'https://api.example.com/v1');
});

// ---------------------------------------------------------------- profiles

test('profile environment: its own config folder; a subscription profile never sees API keys', () => {
  const base = { PATH: 'x', OPENAI_API_KEY: 'sk-a', CODEX_API_KEY: 'sk-b', ANTHROPIC_API_KEY: 'sk-c', ANTHROPIC_AUTH_TOKEN: 't' };
  const codex = profileEnv({ providerId: 'codex', billingType: 'subscription', configDir: 'D:\\p\\codex-work' } as Profile, base);
  assert.equal(codex.CODEX_HOME, 'D:\\p\\codex-work');
  assert.equal(codex.OPENAI_API_KEY, undefined);
  assert.equal(codex.CODEX_API_KEY, undefined);
  const claude = profileEnv({ providerId: 'claude-code', billingType: 'subscription', configDir: 'D:\\p\\claude-2' } as Profile, base);
  assert.equal(claude.CLAUDE_CONFIG_DIR, 'D:\\p\\claude-2');
  assert.equal(claude.ANTHROPIC_API_KEY, undefined);
  assert.equal(claude.ANTHROPIC_AUTH_TOKEN, undefined);
  const plain = profileEnv({ providerId: 'claude-code', billingType: 'subscription' } as Profile, base);
  assert.equal(plain.CLAUDE_CONFIG_DIR, undefined, 'without its own folder the CLI keeps its normal settings');
  assert.equal(base.ANTHROPIC_API_KEY, 'sk-c', 'the caller’s environment is not changed');
});

// ---------------------------------------------------------------- redaction

test('redaction: keys, tokens and secret fields never survive', () => {
  const text = 'key sk-ant-api03-abcdefghijklmnop and sk-proj-ABCDEFGHIJKLMNOPQRST, Authorization: Bearer abc.def.ghijkl, ghp_abcdefghijklmnopqrstuvwxyz1234 "password": "hunter22"';
  const out = redactText(text);
  for (const s of ['abcdefghijklmnop', 'ABCDEFGHIJKLMNOPQRST', 'abc.def.ghijkl', 'ghp_abcdef', 'hunter22']) assert.ok(!out.includes(s), s);
  const obj = redact({ headers: { authorization: 'Bearer x', 'x-api-key': 'k' }, nested: [{ access_token: 'tok', text: 'sk-ant-api03-zzzzzzzzzzzz' }], ok: 'visible' });
  assert.deepEqual(obj, { headers: { authorization: '[redacted]', 'x-api-key': '[redacted]' }, nested: [{ access_token: '[redacted]', text: 'sk-ant-[redacted]' }], ok: 'visible' });
});

// ---------------------------------------------------------------- markdown

test('markdown: model output cannot inject HTML or script', () => {
  const evil = [
    '<script>alert(1)</script>',
    '<img src=x onerror=alert(1)>',
    '[click](javascript:alert(1))',
    '[x](data:text/html;base64,PHNjcmlwdD4=)',
    '![a](javascript:alert(1))',
    '`<b>`',
    '```html\n<script>alert(2)</script>\n```',
    '| a | <i onmouseover=x> |\n|---|---|\n| <svg/onload=1> | b |',
    '$<script>$',
    '> <iframe src=x>',
    '[ok](https://example.com" onclick="x)',
    '**<u>bold</u>**',
  ].join('\n\n');
  const html = renderMarkdown(evil);
  // Every tag in the output is one the renderer writes itself, with only its own attributes.
  const ALLOWED = new Set(['p', 'br', 'strong', 'em', 'del', 'code', 'pre', 'span', 'div', 'button', 'a', 'blockquote', 'ul', 'ol', 'li', 'input', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'math', 'semantics', 'annotation', 'mrow', 'mi', 'mn', 'mo', 'msup', 'msub', 'msubsup', 'mfrac', 'msqrt', 'mtext']);
  const ATTRS = new Set(['class', 'href', 'target', 'rel', 'type', 'data-w', 'data-code', 'aria-label', 'id', 'style', 'xmlns', 'display', 'encoding', 'disabled', 'checked']);
  for (const [, name, attrs] of html.matchAll(/<([a-z0-9]+)([^>]*)>/gi)) {
    assert.ok(ALLOWED.has(name.toLowerCase()), `unexpected <${name}>`);
    for (const [, attr] of attrs.matchAll(/\s([^\s=]+)(?:="[^"]*")?/g)) assert.ok(ATTRS.has(attr.toLowerCase()), `unexpected attribute ${attr} on <${name}>`);
  }
  for (const [, href] of html.matchAll(/href="([^"]*)"/g)) assert.match(href, /^(https?:|mailto:)/);
  for (const [, style] of html.matchAll(/style="([^"]*)"/g)) assert.match(style, /^text-align:(left|right|center)$/);
  assert.match(html, /&lt;script&gt;/);
});

test('markdown: the supported syntax renders', () => {
  const html = renderMarkdown('# Title\n\nSome **bold**, _it_, `code` and [a link](https://example.com).\n\n- [x] done\n- todo\n\n| a | b |\n|---|--:|\n| 1 | 2 |\n\n```py\ndef f(): return 1\n```\n\n$$x^2$$');
  assert.match(html, /<h\d>Title<\/h\d>/);
  assert.match(html, /<strong>bold<\/strong>/);
  assert.match(html, /<a href="https:\/\/example.com" target="_blank" rel="noopener noreferrer nofollow">a link<\/a>/);
  assert.match(html, /<table/);
  assert.match(html, /type="checkbox"[^>]*checked/);
  assert.match(html, /data-w="copy-code"/);
  assert.match(html, /<math /);
});

// ---------------------------------------------------------------- limits

test('limit reset time: the latest reset among full windows, or the one the provider gave', () => {
  assert.equal(resetTime({ windows: [{ label: '5h', usedPercent: 100, resetsAt: 10 }, { label: 'week', usedPercent: 100, resetsAt: 50 }, { label: 'x', usedPercent: 40, resetsAt: 99 }], updatedAt: 0 } as never), 50);
  assert.equal(resetTime({ windows: [], reached: true, reachedUntil: 77, updatedAt: 0 } as never), 77);
  assert.equal(resetTime({ windows: [{ label: '5h', usedPercent: 60, resetsAt: 10 }], reached: true, updatedAt: 0 } as never), undefined);
});

// ---------------------------------------------------------------- git

test('git: new files show in the diff with their content; binary, large and outside files do not', async (t) => {
  const dir = tempDir(t);
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: dir, stdio: 'pipe' });
  git('init', '-q');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  git('add', '.');
  git('commit', '-qm', 'init');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\ntwo\n');
  fs.writeFileSync(path.join(dir, 'new.txt'), 'brand new\n');
  fs.writeFileSync(path.join(dir, 'bin.dat'), Buffer.from([0, 1, 2, 0]));
  fs.writeFileSync(path.join(dir, 'big.txt'), 'x'.repeat(300_000));
  const s = await gitState(dir);
  assert.equal(s.repo, true);
  assert.deepEqual(s.changes.map((c) => c.path).sort(), ['a.txt', 'big.txt', 'bin.dat', 'new.txt']);
  assert.match(s.diff, /\+two/);
  assert.match(s.diff, /b\/new\.txt\nnew file[\s\S]*\+brand new/);
  assert.ok(!s.diff.includes('xxxxxxxxxx'), 'large files are listed, not inlined');
  assert.ok(!/bin\.dat[\s\S]*@@/.test(s.diff.split('new.txt')[0] ?? ''), 'binary files are not inlined');
  const none = await gitState(tempDir(t));
  assert.equal(none.repo, false);
});

// ---------------------------------------------------------------- import

test('ChatGPT recovers the newest branch by mapping key when current_node is stale', () => {
  const message = (parts: unknown, time: number) => ({
    author: { role: 'assistant' }, content: { content_type: 'text', parts }, create_time: time,
  });
  const mapping = {
    root: { message: message(['start'], 1) },
    old: { parent: 'root', message: message(['old'], 2) },
    malformed: { parent: 'root', message: message('broken', 5) },
    latest: { parent: 'malformed', message: message(['latest'], 3) },
    missing: null,
  };
  const [recovered, selected] = parseChatGPT([{ mapping, current_node: 'gone' }, { mapping, current_node: 'old' }]);
  assert.deepEqual(recovered.messages.map((entry) => entry.text), ['start', 'latest']);
  assert.deepEqual(selected.messages.map((entry) => entry.text), ['start', 'old']);
});

test('import: a Claude export keeps the active branch and text, and names attachments', () => {
  const list = [
    {
      uuid: 'c1',
      name: 'Branchy',
      created_at: '2026-01-01T00:00:00Z',
      chat_messages: [
        { uuid: 'm1', sender: 'human', parent_message_uuid: '00000000-0000-4000-8000-000000000000', created_at: '2026-01-01T00:00:01Z', content: [{ type: 'text', text: 'first' }] },
        { uuid: 'm2', sender: 'assistant', parent_message_uuid: 'm1', created_at: '2026-01-01T00:00:02Z', content: [{ type: 'text', text: 'old answer' }] },
        { uuid: 'm3', sender: 'assistant', parent_message_uuid: 'm1', created_at: '2026-01-01T00:00:03Z', content: [{ type: 'text', text: 'new answer' }], attachments: [{ file_name: 'notes.pdf' }] },
      ],
    },
  ];
  const [c] = parseClaude(list);
  assert.equal(c.title, 'Branchy');
  assert.deepEqual(c.messages.map((m) => m.text), ['first', 'new answer\n\n[attached: notes.pdf]']);
  assert.throws(() => readZipEntries(Buffer.from('PK nonsense'), () => true), /not a ZIP|damaged/);
});

// ---------------------------------------------------------------- API adapters

function apiProfile(providerId: 'openai-api' | 'anthropic-api', baseUrl: string, extra: Record<string, unknown> = {}): Profile {
  return { id: `p-${providerId}`, providerId, displayName: 'Test', authType: 'api_key', billingType: 'pay_as_you_go', settings: { apiEnabled: true, baseUrl, ...extra }, isDefault: false, enabled: true, createdAt: 0, updatedAt: 0 } as Profile;
}
function runInput(profile: Profile, events: AgentEvent[], extra: Partial<RunInput> = {}): RunInput {
  return { conversationId: 'c', profile, mode: 'chat', cwd: '.', text: 'Hi', images: [], documents: [], history: [{ role: 'user', text: 'earlier', images: [], documents: [] }, { role: 'assistant', text: 'reply', images: [], documents: [] }], signal: new AbortController().signal, emit: (e) => events.push(e), requestPermission: async () => 'deny', ask: async () => undefined, apiKey: 'sk-test-key-1234567890abcdef', ...extra };
}
type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders; body: any };
async function fakeServer(handler: (req: Seen, res: http.ServerResponse) => void): Promise<{ url: string; seen: Seen[]; close: () => void }> {
  const seen: Seen[] = [];
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const s = { method: req.method!, url: req.url!, headers: req.headers, body: raw ? JSON.parse(raw) : undefined };
      seen.push(s);
      handler(s, res);
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}`, seen, close: () => srv.close() };
}
const sse = (res: http.ServerResponse, events: [string | null, unknown][]) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const [name, data] of events) res.write(`${name ? `event: ${name}\n` : ''}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`);
  res.end();
};

test('OpenAI-compatible: streams text and usage, sends the history, and maps errors', async (t) => {
  let mode = 'ok';
  const srv = await fakeServer((req, res) => {
    if (mode === '401') return void res.writeHead(401, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: 'Incorrect API key provided: sk-test-****' } }));
    if (mode === '429') return void res.writeHead(429, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: 'Rate limit reached' } }));
    sse(res, [
      [null, { choices: [{ delta: { content: 'Hel' } }], model: 'gpt-test' }],
      [null, { choices: [{ delta: { content: 'lo' } }], model: 'gpt-test' }],
      [null, { choices: [], usage: { prompt_tokens: 12, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 4 } } }],
      [null, '[DONE]'],
    ]);
  });
  t.after(srv.close);
  const a = new OpenAICompatAdapter();
  const p = apiProfile('openai-api', `${srv.url}/v1`, { defaultModel: 'gpt-test' });
  const ev: AgentEvent[] = [];
  const r = await a.run(runInput(p, ev));
  assert.equal(r.status, 'completed');
  assert.equal(ev.filter((e) => e.type === 'message.delta').map((e: any) => e.text).join(''), 'Hello');
  const usage = ev.find((e) => e.type === 'usage.updated') as any;
  assert.equal(usage.usage.inputTokens, 12);
  assert.equal(usage.usage.outputTokens, 3);
  const req = srv.seen[0];
  assert.equal(req.url, '/v1/chat/completions');
  assert.equal(req.headers.authorization, 'Bearer sk-test-key-1234567890abcdef');
  assert.equal(req.body.stream, true);
  assert.deepEqual(req.body.messages.slice(-3).map((m: any) => m.role), ['user', 'assistant', 'user']);

  mode = '401';
  const e401: AgentEvent[] = [];
  assert.equal((await a.run(runInput(p, e401))).status, 'failed');
  const err = e401.find((e) => e.type === 'error') as any;
  assert.equal(err.code, 'auth');
  assert.equal(err.retryable, false);
  mode = '429';
  const e429: AgentEvent[] = [];
  await a.run(runInput(p, e429));
  assert.ok(e429.some((e) => e.type === 'rate_limit.reached'));

  await assert.rejects(a.run(runInput({ ...p, settings: { ...p.settings, apiEnabled: false } }, [])), /off/);
  const remote = apiProfile('openai-api', 'http://example.com/v1', { defaultModel: 'gpt-test' });
  await assert.rejects(a.run(runInput(remote, [])), /https/);
});

test('Anthropic API: streams through the official SDK with the server-side fallback on by default', async (t) => {
  let mode = 'ok';
  const srv = await fakeServer((req, res) => {
    if (mode === '429') return void res.writeHead(429, { 'Content-Type': 'application/json', 'retry-after': '0' }).end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'Too many requests' } }));
    if (mode === '401') return void res.writeHead(401, { 'Content-Type': 'application/json' }).end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }));
    const model = mode === 'fallback' ? 'claude-opus-4-8' : req.body.model;
    const stop = mode === 'refusal' ? 'refusal' : 'end_turn';
    sse(res, [
      ['message_start', { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 1, cache_read_input_tokens: 5 } } }],
      ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi ' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'there' } }],
      ['content_block_stop', { type: 'content_block_stop', index: 0 }],
      ['message_delta', { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null, ...(stop === 'refusal' ? { stop_details: { category: 'cyber' } } : {}) }, usage: { output_tokens: 7 } }],
      ['message_stop', { type: 'message_stop' }],
    ]);
  });
  t.after(srv.close);
  const a = new AnthropicAdapter({ client: ({ apiKey, baseURL }) => new Anthropic({ apiKey, authToken: null, baseURL, maxRetries: 0 }) });
  const p = apiProfile('anthropic-api', srv.url);
  const ev: AgentEvent[] = [];
  assert.equal((await a.run(runInput(p, ev))).status, 'completed');
  assert.equal(ev.filter((e) => e.type === 'message.delta').map((e: any) => e.text).join(''), 'Hi there');
  const usage = ev.find((e) => e.type === 'usage.updated') as any;
  assert.equal(usage.usage.inputTokens, 25);
  assert.equal(usage.usage.outputTokens, 7);
  const req = srv.seen[0];
  assert.equal(req.body.model, 'claude-opus-5-5');
  assert.equal(req.body.fallbacks, 'default');
  assert.match(String(req.headers['anthropic-beta']), /server-side-fallback-2026-07-01/);
  // SDK 1.23 sends the key as a bearer token; older ones used x-api-key.
  assert.ok(req.headers.authorization === 'Bearer sk-test-key-1234567890abcdef' || req.headers['x-api-key'] === 'sk-test-key-1234567890abcdef');
  assert.equal(req.body.temperature, undefined, 'no sampling parameters (refused from API version 2026-10-21)');

  const off: AgentEvent[] = [];
  await a.run(runInput(apiProfile('anthropic-api', srv.url, { serverFallback: false }), off));
  assert.equal(srv.seen.at(-1)!.body.fallbacks, undefined, 'the fallback can be turned off per profile');

  mode = 'fallback';
  const fb: AgentEvent[] = [];
  await a.run(runInput(p, fb));
  assert.ok(fb.some((e) => e.type === 'notice' && /claude-opus-4-8/.test((e as any).text)), 'a fallback answer is labelled');
  mode = 'refusal';
  const rf: AgentEvent[] = [];
  assert.equal((await a.run(runInput(p, rf))).status, 'failed');
  assert.equal((rf.find((e) => e.type === 'error') as any).code, 'refusal');
  mode = '429';
  const rl: AgentEvent[] = [];
  await a.run(runInput(p, rl));
  assert.ok(rl.some((e) => e.type === 'rate_limit.reached'));
  mode = '401';
  const au: AgentEvent[] = [];
  await a.run(runInput(p, au));
  assert.equal((au.find((e) => e.type === 'error') as any).code, 'auth');
  await assert.rejects(a.run(runInput(apiProfile('anthropic-api', 'http://example.com'), [])), /https/);
});
