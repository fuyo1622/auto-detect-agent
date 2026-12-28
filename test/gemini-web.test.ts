// The Gemini web app as a provider: a question becomes a card, the user sends it in Gemini and pastes the answer back.
// Nothing is fetched here: the adapter never contacts Google.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { GeminiWebAdapter } from '../src/workspace/adapters/gemini-web.ts';
import type { AgentAdapter } from '../src/workspace/adapters/types.ts';
import { openDb } from '../src/workspace/db.ts';
import { Engine, plainText, WorkspaceError, type NotifyPayload } from '../src/workspace/engine.ts';
import { createProfile, seedProfiles } from '../src/workspace/profiles.ts';
import { PROVIDERS } from '../src/workspace/providers.ts';
import { Repo } from '../src/workspace/repo.ts';
import { SecretStore } from '../src/workspace/secrets.ts';
import type { ContentBlock, Message } from '../src/workspace/types.ts';
import { memoryLog, tempDir, waitFor } from './helpers.ts';

const PC = { admin: true, name: 'PC' };
const ONE_PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

function setup(t: test.TestContext) {
  const dir = tempDir(undefined);
  const notes: NotifyPayload[] = [];
  const asked: string[] = [];
  const codex: AgentAdapter = {
    providerId: 'codex',
    capabilities: () => PROVIDERS.codex.capabilities,
    status: async () => ({ installed: true, signedIn: true, billing: 'subscription' }),
    listModels: async () => [],
    run: async (i) => {
      asked.push(i.text);
      i.emit({ type: 'message.delta', text: 'Codex says hi' });
      return { status: 'completed', nativeSessionId: 'c1' };
    },
    dispose() {},
  };
  const open = () => {
    const repo = new Repo(openDb(path.join(dir, 'ws.db')));
    seedProfiles(repo, true);
    const engine = new Engine({
      repo,
      secrets: new SecretStore(path.join(dir, 'secrets'), { protect: async (b) => b, unprotect: async (b) => b }),
      adapters: { codex, 'gemini-web': new GeminiWebAdapter() },
      log: memoryLog(),
      dataDir: path.join(dir, 'ws'),
      appDataDir: path.join(dir, 'appdata'),
      notify: (n) => void notes.push(n),
      flushMs: 20,
    });
    const of = (id: string) => repo.listProfiles().find((p) => p.providerId === id)!;
    return { repo, engine, gemini: of('gemini-web'), codex: of('codex') };
  };
  const s = { dir, notes, asked, now: open(), restart: async () => {
    await s.now.engine.shutdown();
    s.now.repo.db.close();
    s.now = open();
  } };
  t.after(async () => {
    await s.now.engine.shutdown();
    s.now.repo.db.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  return s;
}

const card = (m: Message) => m.content.find((b): b is Extract<ContentBlock, { type: 'web_prompt' }> => b.type === 'web_prompt')!;

async function ask(engine: Engine, id: string, text: string): Promise<Message> {
  const { assistantMessage } = await engine.send(id, { text }, PC);
  await waitFor(() => !engine.isRunning(id), 5000, 5);
  return engine.messages(id).find((m) => m.id === assistantMessage.id)!;
}

const refused = (code: string) => (e: unknown) => e instanceof WorkspaceError && e.code === code;

test('a question waits as a card without anything running, and takes its answer after a restart', async (t) => {
  const s = setup(t);
  const conv = s.now.engine.createConversation({ profileId: s.now.gemini.id }, PC);
  const m = await ask(s.now.engine, conv.id, 'Why is the sky blue?');
  assert.equal(m.status, 'complete');
  assert.deepEqual(m.content, [{ type: 'web_prompt', prompt: 'Why is the sky blue?', state: 'waiting' }]);
  assert.deepEqual(s.now.engine.activeRuns(), [], 'a waiting question must not keep the PC awake');
  assert.deepEqual(s.notes, []);

  await s.restart();
  const events: string[] = [];
  s.now.engine.bus.subscribe((e) => void events.push(e.type));
  const out = s.now.engine.answerPrompt(conv.id, m.id, '  **Rayleigh** scattering.\r\n\r\nShort waves scatter more.\r\n');
  assert.equal(card(out).state, 'answered');
  assert.equal(plainText(out), '**Rayleigh** scattering.\n\nShort waves scatter more.');
  assert.deepEqual(events, ['message.updated', 'conversation.updated']);
  assert.deepEqual(s.now.engine.messages(conv.id).find((x) => x.id === m.id)!.content, out.content);
});

test('a wrong paste can be replaced; the question itself, nothing, or another conversation’s message is refused', async (t) => {
  const s = setup(t);
  const { engine, gemini } = s.now;
  const conv = engine.createConversation({ profileId: gemini.id }, PC);
  const m = await ask(engine, conv.id, 'Line one\nline two');
  assert.throws(() => engine.answerPrompt(conv.id, m.id, 'Line one\r\nline two\r\n'), refused('is_prompt'));
  assert.throws(() => engine.answerPrompt(conv.id, m.id, ' \r\n '), refused('empty'));
  assert.throws(() => engine.answerPrompt(conv.id, m.id, 'x'.repeat(200_001)), refused('too_long'));
  assert.equal(card(engine.messages(conv.id).find((x) => x.id === m.id)!).state, 'waiting');
  engine.answerPrompt(conv.id, m.id, 'wrong text');
  assert.equal(plainText(engine.answerPrompt(conv.id, m.id, 'the answer')), 'the answer');

  const other = engine.createConversation({ profileId: gemini.id }, PC);
  assert.throws(() => engine.answerPrompt(other.id, m.id, 'x'), refused('not_found'));
  assert.throws(() => engine.fullPrompt(other.id, m.id), refused('not_found'));
  const mine = engine.messages(conv.id).find((x) => x.role === 'user')!;
  assert.throws(() => engine.answerPrompt(conv.id, mine.id, 'x'), refused('not_found'));
});

test('a follow-up holds only the new question; for a new Gemini chat it comes with the conversation', async (t) => {
  const s = setup(t);
  const { engine, gemini } = s.now;
  const conv = engine.createConversation({ profileId: gemini.id }, PC);
  const first = await ask(engine, conv.id, 'Name a colour');
  assert.equal(engine.fullPrompt(conv.id, first.id), 'Name a colour', 'nothing came before it');
  engine.answerPrompt(conv.id, first.id, 'Teal');
  engine.addPin(conv.id, 'Answer in one word');
  const second = await ask(engine, conv.id, 'And another?');
  assert.equal(card(second).prompt, 'And another?');
  assert.equal(second.sessionId, first.sessionId, 'it belongs to the same Gemini chat');
  const full = engine.fullPrompt(conv.id, second.id);
  for (const part of ['Answer in one word', 'Name a colour', 'Teal']) assert.ok(full.includes(part), part);
  assert.ok(full.endsWith('---\n\nAnd another?'), full.slice(-60));
  assert.equal(full.split('And another?').length, 2, 'the question is in it once');
  assert.throws(() => engine.answerPrompt(conv.id, second.id, full), refused('is_prompt'));
});

test('a conversation moves to Gemini and back with its text, after consent', async (t) => {
  const s = setup(t);
  const { engine, gemini, codex } = s.now;
  const conv = engine.createConversation({ profileId: codex.id }, PC);
  await ask(engine, conv.id, 'Hello Codex');
  await assert.rejects(engine.switchProfile(conv.id, { toProfileId: gemini.id }, PC), refused('needs_confirm'));
  await engine.switchProfile(conv.id, { toProfileId: gemini.id, confirm: true }, PC);
  const m = await ask(engine, conv.id, 'What do you think?');
  assert.match(card(m).prompt, /Hello Codex[^]*Codex says hi[^]*---\n\nWhat do you think\?$/);
  assert.equal(engine.fullPrompt(conv.id, m.id), card(m).prompt, 'the context is not added twice');
  assert.throws(() => engine.answerPrompt(conv.id, m.id, card(m).prompt), refused('is_prompt'));
  engine.answerPrompt(conv.id, m.id, 'Gemini thinks so too');
  await engine.switchProfile(conv.id, { toProfileId: codex.id, confirm: true }, PC);
  await ask(engine, conv.id, 'Go on');
  assert.match(s.asked.at(-1)!, /Gemini thinks so too[^]*Go on$/);
});

test('it only chats, takes no images, costs nothing, and is never what a conversation starts with by itself', async (t) => {
  const s = setup(t);
  const { engine, gemini, repo, codex } = s.now;
  assert.equal(gemini.displayName, 'Gemini (web)');
  assert.equal(gemini.billingType, 'subscription');
  assert.equal(engine.defaultProfile()?.id, codex.id);
  const folder = path.join(s.dir, 'project');
  fs.mkdirSync(folder);
  assert.throws(() => engine.createConversation({ profileId: gemini.id, mode: 'agent', workingDir: folder }, PC), refused('no_agent'));
  const conv = engine.createConversation({ profileId: gemini.id }, PC);
  const image = engine.addAttachment(conv.id, 'a.png', 'image/png', ONE_PIXEL);
  await assert.rejects(engine.send(conv.id, { text: 'Look', attachmentIds: [image.id] }, PC), refused('no_images'));
  await ask(engine, conv.id, 'Hi');
  assert.equal(repo.usageSince(gemini.id, 0).events, 0);

  const second = createProfile(repo, path.join(s.dir, 'profiles'), { providerId: 'gemini-web', displayName: 'Work account', isolated: true, billingType: 'pay_as_you_go' });
  assert.equal(second.billingType, 'subscription');
  assert.equal(second.configDir, undefined);
  assert.equal(second.settings.apiEnabled, undefined);
});

test('an update from an earlier version adds the profile once; removed, it stays away', async (t) => {
  const s = setup(t);
  const count = () => s.now.repo.listProfiles().filter((p) => p.providerId === 'gemini-web').length;
  s.now.repo.deleteProfile(s.now.gemini.id);
  s.now.repo.setSetting('seededProviders', ['codex', 'claude-code', 'antigravity']); // as 0.10.4 left it
  await s.restart();
  assert.equal(count(), 1);
  s.now.repo.deleteProfile(s.now.gemini.id);
  await s.restart();
  assert.equal(count(), 0);
});
