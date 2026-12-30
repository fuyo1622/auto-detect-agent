// Reading Claude Code's own session files: long ones, damaged ones, and ones without a title.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { encodeFolder, listClaudeSessions, promptText, readClaudeSession } from '../src/workspace/adapters/claude-local.ts';
import { firstLine, isNativeId, mergeReplies } from '../src/workspace/adapters/local.ts';
import { tempDir } from './helpers.ts';

const ID = 'c1a0de00-0000-4000-8000-00000000000a';
const user = (uuid: string, parentUuid: string | null, content: unknown, more = {}) => ({ type: 'user', uuid, parentUuid, cwd: 'D:\\code\\my app', message: { role: 'user', content }, timestamp: '2025-12-20T10:00:00Z', ...more });
const reply = (uuid: string, parentUuid: string, text: string, more = {}) => ({ type: 'assistant', uuid, parentUuid, message: { model: 'm', content: [{ type: 'text', text }] }, timestamp: '2025-12-20T10:01:00Z', ...more });

function home(t: Parameters<typeof tempDir>[0], lines: unknown[], id = ID): string {
  const dir = tempDir(t, 'claude-local-');
  const project = path.join(dir, 'projects', encodeFolder('D:\\code\\my app'));
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, `${id}.jsonl`), lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n'));
  return dir;
}

test('a long session: title and folder come from its two ends, the text from all of it', async (t) => {
  const lines: unknown[] = [user('q0', null, 'The first question')];
  let prev = 'q0';
  for (let i = 1; i < 400; i++) {
    lines.push(reply(`a${i}`, prev, `answer ${i} ${'x'.repeat(500)}`), user(`q${i}`, `a${i}`, `question ${i}`));
    prev = `q${i}`;
  }
  lines.push({ type: 'custom-title', customTitle: 'My own title' });
  const dir = home(t, lines);
  const { conversations, more } = await listClaudeSessions(dir);
  assert.deepEqual([conversations.length, more, conversations[0].title, conversations[0].folder], [1, false, 'My own title', 'D:\\code\\my app']);
  const c = await readClaudeSession(dir, ID);
  assert.deepEqual([c.title, c.folder, c.messages.length, c.messages.at(-1)?.text], ['My own title', 'D:\\code\\my app', 799, 'question 399']);
});

test('missing links and compaction do not cut the conversation off; going back does leave the old branch out', async (t) => {
  const c = await readClaudeSession(home(t, [
    user('q1', null, 'one'),
    reply('a1', 'q1', 'first'),
    user('q2', 'a1', 'two'),
    '{"type":"assistant","uuid":"a2","parentUuid":"q2","mess', // its answer was cut off
    user('q3', 'a2', 'three'),
    { type: 'system', subtype: 'compact_boundary', uuid: 'b', parentUuid: null },
    user('s', 'b', 'summary', { isCompactSummary: true }),
    reply('a3', 's', 'left out'),
    reply('a4', 's', 'last'),
    reply('e', 'a4', 'API Error: 500', { isApiErrorMessage: true }),
  ]), ID);
  assert.deepEqual(c.messages.map((m) => m.text), ['one', 'first', 'two', 'three', 'last']);
  assert.ok(c.messages.every((m) => (m.role === 'assistant') === !!m.ref), 'where each reply ends');
  assert.equal(c.title, 'one');
});

test('a loop of links ends, and a session without any question is not listed', async (t) => {
  const looped = await readClaudeSession(home(t, [user('q1', 'a1', 'one'), reply('a1', 'q1', 'first')]), ID);
  assert.deepEqual(looped.messages.map((m) => m.text), ['one', 'first']);
  assert.deepEqual((await listClaudeSessions(home(t, [{ type: 'mode' }, reply('a', 'x', 'hello')]))).conversations, []);
  assert.deepEqual((await listClaudeSessions(path.join(tempDir(t, 'claude-local-'), 'nothing'))).conversations, []);
  await assert.rejects(readClaudeSession(home(t, []), ID.replace('a', 'b')), /no longer there/);
  await assert.rejects(readClaudeSession(home(t, []), '../../secrets'), /no longer there/);
});

test('only what the user wrote counts as a question', () => {
  const text = (content: unknown, more = {}) => promptText(user('q', null, content, more));
  assert.equal(text('hello'), 'hello');
  assert.equal(text('<system-reminder>x</system-reminder>\nhello', { origin: { kind: 'human' } }), 'hello');
  assert.equal(text('<b>bold</b> is HTML'), '<b>bold</b> is HTML');
  for (const s of ['<command-name>/clear</command-name>', '<local-command-stdout>x</local-command-stdout>', '[Request interrupted by user]', '<task-notification>x</task-notification>', '<system-reminder>x</system-reminder>', '  ']) assert.equal(text(s), undefined, s);
  assert.equal(text('x', { origin: { kind: 'task-notification' } }), undefined);
  assert.equal(text('x', { turnOrigin: 'scheduled' }), undefined);
  assert.equal(text([{ type: 'tool_result', content: 'x' }]), undefined);
  assert.equal(text([{ type: 'text', text: 'look' }, { type: 'image' }]), 'look\n\n[image]');
});

test('titles, ids and merged replies', () => {
  assert.equal(firstLine('  one\ntwo'), 'one');
  assert.equal(firstLine('x'.repeat(100)).length, 80);
  assert.deepEqual([isNativeId(ID), isNativeId(`${ID}/..`), isNativeId('agent-abc'), isNativeId(undefined)], [true, false, false, false]);
  const list = [{ role: 'assistant' as const, text: 'a' }, { role: 'assistant' as const, text: 'b' }];
  assert.deepEqual(mergeReplies(list), [{ role: 'assistant', text: 'a\n\nb' }]);
  assert.equal(list[0].text, 'a');
});
