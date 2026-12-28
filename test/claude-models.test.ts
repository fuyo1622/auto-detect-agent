// Which models Claude Code offers: asked from the program itself, and what happens when it can't say.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { type ClaudeModelsProber, ClaudeModelsReader, parseClaudeModels, probeClaudeModels } from '../src/agents/claude-models.ts';
import { CLAUDE_MODELS } from '../src/agents/defs.ts';
import { ClaudeCodeAdapter, PermissionBridge } from '../src/workspace/adapters/claude-code.ts';
import type { Profile } from '../src/workspace/types.ts';
import { memoryLog, tempDir } from './helpers.ts';

const FAKE = path.join(import.meta.dirname, 'fixtures', 'fake-claude.mjs');
const ALL = ['low', 'medium', 'high', 'xhigh', 'max'];
/** As Claude Code 2.1.358 answers, with fewer versions. */
const row = (value: string, resolvedModel: string, displayName: string, levels: string[] | undefined = ALL) => ({ value, resolvedModel, displayName, description: 'x', ...(levels ? { supportsEffort: true, supportedEffortLevels: levels } : {}) });
const RECORDED = {
  models: [
    row('default', 'claude-opus-5-6', 'Default (recommended)'),
    row('opus', 'claude-opus-5-6', 'Opus 5.6'),
    row('haiku', 'claude-haiku-5-5', 'Haiku 5.5'),
    row('claude-opus-5-5', 'claude-opus-5-5', 'Opus 5.5'),
    row('claude-opus-4-6', 'claude-opus-4-6', 'Opus 4.6', ['low', 'medium', 'high', 'max']),
    { value: 'claude-haiku-4-5-20251001', resolvedModel: 'claude-haiku-4-5-20251001', displayName: 'Haiku 4.5', description: 'x' },
  ],
};

test('every version is listed, each with its own levels, and the one used by default is marked', () => {
  const { list, model } = parseClaudeModels(RECORDED, { applied: { model: 'claude-opus-5-6', effort: 'medium' } });
  assert.equal(model, 'claude-opus-5-6');
  assert.deepEqual(list, [
    { id: 'opus', label: 'Opus 5.6 (latest)', efforts: ALL, isDefault: true, defaultEffort: 'medium' },
    { id: 'haiku', label: 'Haiku 5.5 (latest)', efforts: ALL },
    { id: 'claude-opus-5-5', label: 'Opus 5.5', efforts: ALL },
    { id: 'claude-opus-4-6', label: 'Opus 4.6', efforts: ['low', 'medium', 'high', 'max'] },
    { id: 'claude-haiku-4-5-20251001', label: 'Haiku 4.5' },
  ]);
  const own = parseClaudeModels(RECORDED, { applied: { model: 'claude-opus-5-5', effort: null } });
  assert.deepEqual(own.list.filter((m) => m.isDefault).map((m) => [m.id, m.defaultEffort]), [['claude-opus-5-5', undefined]], 'the user set another one in Claude Code');
  assert.equal(parseClaudeModels(RECORDED).model, 'claude-opus-5-6', 'without the settings: what the menu calls the default');
  const custom = parseClaudeModels(RECORDED, { applied: { model: 'my-gateway/model' } });
  assert.deepEqual([custom.model, custom.list.some((m) => m.isDefault)], ['my-gateway/model', false]);
});

test('an answer in another shape gives no models, and nothing odd gets into the list', () => {
  for (const r of [undefined, null, 'x', {}, { models: null }, { models: 'x' }, { models: [null, 1, {}, { value: 5 }] }]) assert.deepEqual(parseClaudeModels(r).list, []);
  const { list } = parseClaudeModels({ models: [row('--dangerously-skip-permissions', 'x', 'Flag'), row('a b', 'a b', 'Space'), row('ok', 'ok', 'Two\nlines'), row('ok', 'ok', 'Again'), row('e', 'e', '', ['low', '--x', 3 as never])] });
  assert.deepEqual(list, [{ id: 'ok', label: 'Two lines', efforts: ALL }, { id: 'e', label: 'e', efforts: ['low'] }]);
});

test('the exchange with Claude Code, and the names that always work when it fails', async () => {
  const cwd = import.meta.dirname;
  const read = (exe: string, env: object = {}, ms?: number) => new ClaudeModelsReader((x, e) => probeClaudeModels(x, e, cwd, ms)).read(exe, { ...process.env, ...env });
  const [ok, old, silent, missing] = await Promise.all([
    read(FAKE),
    read(FAKE, { FAKE_CLAUDE_USAGE: 'old' }),
    read(FAKE, { FAKE_CLAUDE_USAGE: 'silent' }, 1500),
    read(path.join(cwd, 'gone.exe')),
  ]);
  assert.equal(ok.error, undefined);
  assert.equal(ok.model, 'claude-opus-5-6');
  assert.ok(ok.list.some((m) => m.id === 'claude-opus-5-5' && m.label === 'Opus 5.5'));
  for (const r of [old, silent, missing]) {
    assert.ok(r.error);
    assert.deepEqual(r.list, CLAUDE_MODELS);
  }
});

test('asked once per login, program and folder; again after an update; a failure keeps the last list', async (t) => {
  const exe = path.join(tempDir(t), 'claude.exe');
  fs.writeFileSync(exe, '1');
  const asked: string[] = [];
  let answer: Awaited<ReturnType<ClaudeModelsProber>> = { init: { response: RECORDED }, settings: {} };
  const reader = new ClaudeModelsReader(async (_exe, env, cwd) => {
    asked.push(`${env.CLAUDE_CONFIG_DIR ?? ''}|${cwd ?? ''}`);
    return answer;
  });
  const [a, b] = await Promise.all([reader.read(exe, {}), reader.read(exe, {})]);
  assert.equal(a, b);
  await reader.read(exe, {});
  await reader.read(exe, { CLAUDE_CONFIG_DIR: 'D:\\p2' });
  await reader.read(exe, {}, 'D:\\work');
  assert.deepEqual(asked, ['|', 'D:\\p2|', '|D:\\work']);
  fs.utimesSync(exe, new Date(), new Date(Date.now() + 60_000));
  await reader.read(exe, {});
  assert.equal(asked.length, 4, 'an update may bring new models');
  reader.forget();
  answer = { init: { error: 'down' }, settings: {} };
  assert.deepEqual((await reader.read(exe, {})).list, CLAUDE_MODELS);
  await reader.read(exe, {});
  assert.equal(asked.length, 5, 'a failure is not asked again right away');
});

test('going back to the default model names it, since Claude Code continues a session with the model it last used', async (t) => {
  const dir = tempDir(t);
  const project = path.join(dir, 'project');
  fs.mkdirSync(path.join(project, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(project, '.claude', 'settings.json'), JSON.stringify({ model: 'claude-sonnet-5-5' }));
  const make = (models?: ClaudeModelsReader) =>
    new ClaudeCodeAdapter({
      exe: () => FAKE,
      log: memoryLog(),
      bridge: new PermissionBridge(() => 'http://127.0.0.1:1'),
      runsDir: path.join(dir, 'runs'),
      permissionServer: () => ({ command: 'x', args: [] }),
      models,
    });
  let asked = 0;
  const reader = () => new ClaudeModelsReader((exe, env, cwd) => (asked++, probeClaudeModels(exe, env, cwd ?? dir)));
  const profile = { id: 'p1', providerId: 'claude-code', displayName: 'Claude Code', billingType: 'pay_as_you_go', enabled: true, settings: { allowHeadless: true } } as unknown as Profile;
  const turn = async (adapter: ClaudeCodeAdapter, nativeSessionId: string | undefined, model?: string, cwd = dir) => {
    let text = '';
    const r = await adapter.run({
      conversationId: 'c1', profile, mode: 'chat', model, cwd, text: 'which level?', images: [], documents: [], history: [], nativeSessionId, signal: new AbortController().signal,
      emit: (e) => void (e.type === 'message.delta' && (text += e.text)),
      requestPermission: async () => 'deny',
      ask: async () => undefined,
    });
    return { id: r.nativeSessionId!, model: /model=(\S+)/.exec(text)![1] };
  };

  const a = make(reader());
  const first = await turn(a, undefined);
  assert.equal(first.model, 'none', 'a new conversation: Claude Code picks');
  assert.equal((await turn(a, first.id)).model, 'none', 'and stays with it');
  assert.equal(asked, 0, 'nothing had to be asked for that');
  assert.equal((await turn(a, first.id, 'claude-opus-5-5')).model, 'claude-opus-5-5');
  assert.equal((await turn(a, first.id)).model, 'claude-opus-5-6', 'back to the default');
  assert.equal((await turn(a, first.id)).model, 'none');

  const later = make(reader()); // after a restart it isn't known what the last turn ran with
  assert.equal((await turn(later, first.id)).model, 'claude-opus-5-6');
  assert.equal((await turn(later, '5e1f7e57-0000-4000-8000-0000000000aa', undefined, project)).model, 'claude-sonnet-5-5', 'the default of this folder');

  const alone = make();
  const s = await turn(alone, undefined, 'claude-opus-5-5');
  assert.equal((await turn(alone, s.id)).model, 'default');
});
