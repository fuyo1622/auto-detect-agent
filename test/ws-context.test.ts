// How long a conversation is, when a new session is suggested, and what the page shows for it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { contextState } from '../src/workspace/context.ts';
import type { AgentSession, Message } from '../src/workspace/types.ts';
import { contextText, freshBannerHtml, summaryOf, summaryRequest } from '../web/ws/fresh.js';

const session = (startSeq = 0, more: Partial<AgentSession> = {}) => ({ id: 's', status: 'idle', startSeq, ...more }) as AgentSession;
const msg = (seq: number, role: Message['role'], text: string, more: Partial<Message> = {}) => ({ id: `m${seq}`, seq, role, status: 'complete', content: [{ type: 'text', text }], ...more }) as Message;
const reply = (seq: number, used?: number, size?: number) => msg(seq, 'assistant', 'ok', used ? { usage: { context: { used, size } } } : {});

test('the context is what the last reply of this session reported', () => {
  const list = [msg(1, 'user', 'a'), reply(2, 150_000, 200_000), msg(3, 'user', 'b'), reply(4, 90_000, 200_000)];
  assert.deepEqual(contextState(list, session()), { used: 90_000, size: 200_000, long: false }, 'smaller again: the agent shortened it itself');
  assert.deepEqual(contextState(list.slice(0, 3), session())?.long, true);
  assert.equal(contextState(list, session(4)), undefined, 'a new session starts empty');
  assert.equal(contextState(list, undefined), undefined);
  assert.equal(contextState(list, session(0, { status: 'closed' })), undefined);
});

test('a very large context is long before it is nearly full; an unknown one counts by its tokens', () => {
  const long = (used: number, size?: number) => contextState([msg(1, 'user', 'a'), reply(2, used, size)], session())!.long;
  assert.deepEqual([long(199_000, 1_000_000), long(200_000, 1_000_000), long(2_900, 4_096), long(99_000), long(100_000)], [false, true, true, false, true]);
});

test('without a report the text is counted, with what was carried over', () => {
  const s = contextState([msg(1, 'user', 'x'.repeat(4000)), reply(2)], session(0, { seedContext: 'y'.repeat(400_000) }))!;
  assert.deepEqual([s.estimated, s.used > 101_000, s.long], [true, true, true]);
  assert.equal(contextState([msg(1, 'user', 'x')], session()), undefined, 'nothing before the first reply');
});

test('the suggestion: when long, not while a reply runs, and after "not now" only once it has grown', () => {
  const ctx = { used: 150_000, size: 200_000, long: true };
  assert.match(freshBannerHtml({ ctx }), /75% \(150k of 200k tokens\)/);
  assert.equal(freshBannerHtml({ ctx, running: true }), '');
  assert.equal(freshBannerHtml({ ctx: { ...ctx, long: false } }), '');
  assert.equal(freshBannerHtml({ ctx, not: '140000' }), '');
  assert.notEqual(freshBannerHtml({ ctx, not: '100000' }), '');
  assert.equal(contextText({ used: 1_500_000, long: true }), '1.5M tokens');
  assert.equal(contextText({ used: 900, estimated: true, long: false }), 'about 900 tokens (estimated)');
});

test('the model’s own summary is offered only while it is the last thing said', () => {
  const list = [msg(1, 'user', 'a'), reply(2), msg(3, 'user', summaryRequest()), msg(4, 'assistant', 'The summary')];
  assert.equal(summaryOf(list), 'The summary');
  assert.match(freshBannerHtml({ summary: 'x' }), /summary is ready/);
  assert.equal(summaryOf([...list.slice(0, 3), msg(4, 'assistant', 'Half', { status: 'interrupted' })]), '');
  assert.equal(summaryOf([...list, msg(5, 'user', 'more'), reply(6)]), '');
  assert.equal(summaryOf([...list, msg(5, 'event', '')]), '', 'the new session has started');
  assert.equal(summaryOf([]), '');
});
