// The workspace engine with a scripted fake provider: streaming into stored messages, ordering, permissions,
// interrupt, crash recovery, usage policy (API off, budgets, plan limits), handoffs, and lost native sessions.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { AdapterError, type AccountStatus, type AgentAdapter, type RunInput, type RunResult } from '../src/workspace/adapters/types.ts';
import { openDb } from '../src/workspace/db.ts';
import { buildReplay } from '../src/workspace/handoff.ts';
import { Engine, EventBus, WorkspaceError, type NotifyPayload, type WsEvent } from '../src/workspace/engine.ts';
import { createProfile } from '../src/workspace/profiles.ts';
import { PROVIDERS } from '../src/workspace/providers.ts';
import { Repo } from '../src/workspace/repo.ts';
import { SecretStore, type Protector } from '../src/workspace/secrets.ts';
import type { Capabilities, Profile, ProviderId } from '../src/workspace/types.ts';
import { memoryLog, tempDir, waitFor } from './helpers.ts';

type Script = (input: RunInput) => Promise<RunResult>;

class FakeAdapter implements AgentAdapter {
  readonly providerId: ProviderId;
  runs: RunInput[] = [];
  script: Script = async (i) => {
    i.emit({ type: 'session.created', nativeSessionId: 'native-1' });
    i.emit({ type: 'message.started', model: 'fake-model' });
    i.emit({ type: 'message.delta', text: 'Hello' });
    i.emit({ type: 'message.delta', text: ' world' });
    i.emit({ type: 'usage.updated', usage: { inputTokens: 100, outputTokens: 20 } });
    i.emit({ type: 'message.completed' });
    return { status: 'completed', nativeSessionId: 'native-1' };
  };
  statusValue: AccountStatus = { installed: true, signedIn: true, billing: 'subscription' };
  caps: Capabilities;
  steered: string[] = [];
  constructor(providerId: ProviderId, caps?: Partial<Capabilities>) {
    this.providerId = providerId;
    this.caps = { ...PROVIDERS[providerId].capabilities, ...caps };
  }
  capabilities() {
    return this.caps;
  }
  async status() {
    return this.statusValue;
  }
  async listModels() {
    return [{ id: 'fake-model', label: 'Fake', isDefault: true }];
  }
  run(input: RunInput) {
    this.runs.push(input);
    return this.script(input);
  }
  async steer(_p: Profile, _n: string, text: string) {
    this.steered.push(text);
    return true;
  }
  dispose() {}
}

const plain: Protector = { protect: async (b) => Buffer.from(b), unprotect: async (b) => Buffer.from(b) };

function setup(t: test.TestContext, file = ':memory:') {
  const dir = tempDir(undefined);
  const repo = new Repo(openDb(file === ':memory:' ? file : path.join(dir, file)));
  const codex = new FakeAdapter('codex');
  const claude = new FakeAdapter('claude-code');
  const api = new FakeAdapter('openai-api');
  const notes: NotifyPayload[] = [];
  const events: WsEvent[] = [];
  const project = path.join(dir, 'project');
  fs.mkdirSync(project);
  const engine = new Engine({
    repo,
    secrets: new SecretStore(path.join(dir, 'secrets'), plain),
    adapters: { codex, 'claude-code': claude, 'openai-api': api },
    log: memoryLog(),
    dataDir: path.join(dir, 'ws'),
    appDataDir: path.join(dir, 'appdata'),
    notify: (n) => void notes.push(n),
    flushMs: 20,
  });
  engine.bus.subscribe((e) => void events.push(e));
  const profiles = path.join(dir, 'profiles');
  const codexProfile = createProfile(repo, profiles, { providerId: 'codex', displayName: 'Codex personal' });
  const claudeProfile = createProfile(repo, profiles, { providerId: 'claude-code', displayName: 'Claude work', settings: { allowHeadless: true } });
  const apiProfile = createProfile(repo, profiles, { providerId: 'openai-api', displayName: 'OpenAI key' });
  t.after(async () => {
    engine.dispose(); // as at shutdown: stop what still runs, let it record that, then close
    await engine.settle(2000);
    repo.db.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  return { dir, repo, engine, codex, claude, api, notes, events, project, codexProfile, claudeProfile, apiProfile };
}

/** An adapter whose native sessions keep the mode they were started in, like Antigravity's. */
class ModeBoundAdapter extends FakeAdapter {
  readonly modeBound = true;
}

const PC = { admin: true, name: 'PC' };
const PHONE = { admin: false, name: 'iPhone' };

async function done(engine: Engine, id: string) {
  await waitFor(() => !engine.isRunning(id), 5000, 10);
}

test('a turn streams into one stored assistant message, in order', async (t) => {
  const s = setup(t);
  const conv = s.engine.createConversation({ profileId: s.codexProfile.id }, PC);
  const { userMessage, assistantMessage } = await s.engine.send(conv.id, { text: 'Hi there' }, PC);
  assert.equal(userMessage.seq, 1);
  assert.equal(assistantMessage.seq, 2);
  await done(s.engine, conv.id);
  const msgs = s.repo.listMessages(conv.id);
  assert.deepEqual(msgs.map((m) => [m.role, m.status]), [['user', 'complete'], ['assistant', 'complete']]);
  assert.deepEqual(msgs[1].content, [{ type: 'text', text: 'Hello world' }]);
  assert.equal(msgs[1].model, 'fake-model');
  assert.deepEqual(msgs[1].usage, { inputTokens: 100, outputTokens: 20 });
  assert.equal(s.repo.getConversation(conv.id)!.title, 'Hi there');
  // Native session id is kept for the next turn.
  assert.equal(s.repo.currentSession(conv.id)!.nativeSessionId, 'native-1');
  await s.engine.send(conv.id, { text: 'again' }, PC);
  await done(s.engine, conv.id);
  assert.equal(s.codex.runs[1].nativeSessionId, 'native-1');
  // Live events: deltas carry the block index and arrive between created and the final update.
  const types = s.events.filter((e) => e.conversationId === conv.id).map((e) => e.type);
  assert.ok(types.indexOf('message.delta') > types.indexOf('message.created'));
  const seqs = s.events.map((e) => e.seq);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), 'event numbers only go up');
  const delta = s.events.find((e) => e.type === 'message.delta')!;
  assert.equal(delta.index, 0);
  // Usage is recorded per profile.
  assert.equal(s.repo.usageSince(s.codexProfile.id, 0).inputTokens, 200);
});

test('chat mode declines tool approvals without asking; agent mode asks and waits', async (t) => {
  const s = setup(t);
  s.codex.script = async (i) => {
    const d = await i.requestPermission({ id: 'p1', kind: 'command', title: 'Run rm -rf build', options: ['allow', 'allow-session', 'deny'] });
    i.emit({ type: 'message.delta', text: `decision=${d}` });
    return { status: 'completed' };
  };
  const chat = s.engine.createConversation({ profileId: s.codexProfile.id }, PC);
  await s.engine.send(chat.id, { text: 'clean up' }, PC);
  await done(s.engine, chat.id);
  const reply = s.repo.listMessages(chat.id)[1];
  assert.ok(reply.content.some((b) => b.type === 'notice' && /Chat mode/.test(b.text)));
  assert.ok(reply.content.some((b) => b.type === 'text' && b.text === 'decision=deny'));
  assert.equal(s.notes.length, 0, 'nothing to approve in chat mode');

  const agent = s.engine.createConversation({ profileId: s.codexProfile.id, mode: 'agent', workingDir: s.project }, PC);
  await s.engine.send(agent.id, { text: 'clean up' }, PC);
  const perm = await waitFor(() => {
    const m = s.events.filter((e) => e.type === 'message.updated' && e.conversationId === agent.id).pop() as any;
    return m?.message.content.find((b: any) => b.type === 'permission' && b.state === 'pending');
  });
  assert.equal(perm.title, 'Run rm -rf build');
  assert.ok(s.notes.some((n) => n.kind === 'approval'));
  assert.throws(() => s.engine.decidePermission(agent.id, perm.id, 'yes please', PHONE), WorkspaceError);
  s.engine.decidePermission(agent.id, perm.id, 'allow', PHONE);
  assert.throws(() => s.engine.decidePermission(agent.id, perm.id, 'deny', PC), /Already answered: allowed from iPhone/);
  assert.throws(() => s.engine.decidePermission(agent.id, 'made-up', 'allow', PC), /no longer waiting/);
  await done(s.engine, agent.id);
  const out = s.repo.listMessages(agent.id)[1];
  assert.ok(out.content.some((b) => b.type === 'permission' && b.state === 'allowed' && b.decision === 'allow'));
  assert.ok(out.content.some((b) => b.type === 'text' && b.text === 'decision=allow'));
  const log = s.repo.db.prepare('select decision, decided_by from permission_log').all() as any[];
  assert.deepEqual(log.map((r) => [r.decision, r.decided_by]), [['allow', 'iPhone']]);
});

test('opening a conversation in the middle of a reply shows all of it so far, and the event number to go on from', async (t) => {
  const s = setup(t);
  let go!: () => void;
  s.codex.script = async (i) => {
    i.emit({ type: 'message.started', model: 'fake-model' });
    i.emit({ type: 'message.delta', text: 'one ' });
    await new Promise<void>((r) => (go = r));
    i.emit({ type: 'message.delta', text: 'two' });
    i.emit({ type: 'message.completed' });
    return { status: 'completed' };
  };
  const conv = s.engine.createConversation({ profileId: s.codexProfile.id }, PC);
  await s.engine.send(conv.id, { text: 'count' }, PC);
  await waitFor(() => s.events.some((e) => e.type === 'message.delta'));
  // Taken together, as the server does: what is shown, and everything after it.
  const seq = s.engine.bus.lastSeq;
  const shown = (s.engine.messages(conv.id)[1].content[0] as any).text;
  assert.equal(shown, 'one ');
  go();
  await done(s.engine, conv.id);
  const later = s.engine.bus.since(seq)!.filter((e) => e.type === 'message.delta').map((e: any) => e.text ?? e.delta).join('');
  assert.equal(shown + later, (s.repo.listMessages(conv.id)[1].content[0] as any).text, 'nothing missing, nothing twice');
});

test('events passed on from other computers are kept up to a size, and a client that missed too much is told', () => {
  const bus = new EventBus(5000, 1000);
  for (let i = 0; i < 10; i++) bus.publish('remote', { i }, 300);
  assert.deepEqual(bus.since(7)!.map((e) => e.seq), [8, 9, 10]);
  assert.equal(bus.since(3), undefined, 'reload instead');
  bus.publish('remote', { big: true }, 5000);
  assert.deepEqual(bus.since(10)!.map((e) => e.seq), [11], 'the newest one stays, however large');
  bus.publish('local');
  assert.deepEqual(bus.since(11)!.map((e) => e.seq), [12]);
});

test('deleting a conversation also forgets the answers kept for repeated requests', async (t) => {
  const s = setup(t);
  const conv = s.engine.createConversation({ profileId: s.codexProfile.id }, PC);
  const id = '11111111-1111-4111-8111-111111111111';
  s.repo.startRequest('pc', id, `POST /api/ws/conversations/${conv.id}/messages`);
  s.repo.finishRequest('pc', id, 'done', 200, JSON.stringify({ conversationId: conv.id, text: 'private words' }));
  assert.equal(s.repo.deleteConversation(conv.id), true);
  const kept = s.repo.getRequest('pc', id)!;
  assert.deepEqual([kept.state, kept.result], ['done', undefined], 'still known as done, so it can’t run again');
});

test('interrupt stops the run, expires a pending approval and keeps what arrived', async (t) => {
  const s = setup(t);
  s.codex.script = (i) =>
    new Promise((resolve) => {
      i.emit({ type: 'message.delta', text: 'partial' });
      i.requestPermission({ id: 'p', kind: 'command', title: 'Run x', options: ['allow', 'deny'] }).catch(() => {});
      i.signal.addEventListener('abort', () => resolve({ status: 'interrupted' }));
    });
  const conv = s.engine.createConversation({ profileId: s.codexProfile.id, mode: 'agent', workingDir: s.project }, PC);
  await s.engine.send(conv.id, { text: 'go' }, PC);
  await waitFor(() => s.engine.activeRuns()[0]?.waiting === 1);
  await assert.rejects(s.engine.send(conv.id, { text: 'another' }, PC), /still running/);
  assert.equal(s.engine.interrupt(conv.id), true);
  await done(s.engine, conv.id);
  const m = s.repo.listMessages(conv.id)[1];
  assert.equal(m.status, 'interrupted');
  assert.equal((m.content[0] as any).text, 'partial');
  assert.ok(m.content.some((b) => b.type === 'permission' && b.state === 'expired'));
});

test('a restart marks replies that were streaming as interrupted', async (t) => {
  const s = setup(t, 'ws.db');
  s.codex.script = (i) => new Promise(() => i.emit({ type: 'message.delta', text: 'half an ans' }));
  const conv = s.engine.createConversation({ profileId: s.codexProfile.id }, PC);
  await s.engine.send(conv.id, { text: 'go' }, PC);
  await waitFor(() => (s.repo.listMessages(conv.id)[1].content[0] as any)?.text === 'half an ans');
  // A new engine on the same database (what happens after a crash or reboot).
  const repo2 = new Repo(openDb(path.join(s.dir, 'ws.db')));
  new Engine({ repo: repo2, secrets: new SecretStore(path.join(s.dir, 's2'), plain), adapters: {}, log: memoryLog(), dataDir: s.dir, appDataDir: s.dir });
  const m = repo2.listMessages(conv.id)[1];
  repo2.db.close();
  assert.equal(m.status, 'interrupted');
  assert.equal((m.content[0] as any).text, 'half an ans');
  assert.ok(m.content.some((b) => b.type === 'notice'));
});

test('API profiles send nothing until API usage is on; budgets need prices and stop at the limit', async (t) => {
  const s = setup(t);
  const conv = s.engine.createConversation({ profileId: s.apiProfile.id }, PC);
  await assert.rejects(s.engine.send(conv.id, { text: 'hi' }, PC), (e: any) => e.code === 'api_disabled');
  assert.equal(s.api.runs.length, 0);
  assert.equal(s.repo.listMessages(conv.id).length, 0, 'a refused turn leaves no message');

  s.repo.updateProfile(s.apiProfile.id, { settings: { apiEnabled: true, dailyBudgetUsd: 1, defaultModel: 'gpt-x' } });
  await assert.rejects(s.engine.send(conv.id, { text: 'hi' }, PC), (e: any) => e.code === 'no_pricing');

  s.repo.updateProfile(s.apiProfile.id, { settings: { apiEnabled: true, dailyBudgetUsd: 1, defaultModel: 'gpt-x', pricing: { 'gpt-x': { input: 2000, output: 10000 } } } });
  s.api.script = async (i) => {
    i.emit({ type: 'message.delta', text: 'ok' });
    i.emit({ type: 'usage.updated', usage: { inputTokens: 300, outputTokens: 50 } }); // 0.6 + 0.5 = $1.10
    return { status: 'completed' };
  };
  await s.engine.send(conv.id, { text: 'hi' }, PC);
  await done(s.engine, conv.id);
  const u = s.repo.usageSince(s.apiProfile.id, 0);
  assert.ok(Math.abs(u.costUsd - 1.1) < 1e-9);
  assert.equal(s.repo.listMessages(conv.id)[1].usage?.costSource, 'estimate');
  await assert.rejects(s.engine.send(conv.id, { text: 'more' }, PC), (e: any) => e.code === 'budget_exhausted');
});

test('stateless providers get the session history, alternating and without failed replies', async (t) => {
  const s = setup(t);
  s.repo.updateProfile(s.apiProfile.id, { settings: { apiEnabled: true } });
  let n = 0;
  s.api.script = async (i) => {
    n++;
    if (n === 2) {
      i.emit({ type: 'error', message: 'boom' });
      return { status: 'failed' };
    }
    i.emit({ type: 'message.delta', text: `answer ${n}` });
    return { status: 'completed' };
  };
  const conv = s.engine.createConversation({ profileId: s.apiProfile.id }, PC);
  for (const text of ['one', 'two', 'three']) {
    await s.engine.send(conv.id, { text }, PC);
    await done(s.engine, conv.id);
  }
  const last = s.api.runs[2];
  assert.deepEqual(last.history, [
    { role: 'user', text: 'one' },
    { role: 'assistant', text: 'answer 1' },
  ]);
  assert.equal(last.text, 'two\n\nthree', 'the unanswered turn travels with the next one');
  assert.equal(s.repo.listMessages(conv.id)[3].status, 'error');
});

test('a plan limit pauses the profile and notifies once; nothing switches by itself', async (t) => {
  const s = setup(t);
  s.codex.script = async (i) => {
    i.emit({ type: 'rate_limit.updated', snapshot: { windows: [{ label: '5h', usedPercent: 85, resetsAt: Date.now() + 3600_000 }], reached: false, updatedAt: Date.now() } });
    i.emit({ type: 'rate_limit.reached', message: 'You have hit your usage limit.' });
    return { status: 'failed' };
  };
  const conv = s.engine.createConversation({ profileId: s.codexProfile.id }, PC);
  await s.engine.send(conv.id, { text: 'hi' }, PC);
  await done(s.engine, conv.id);
  assert.equal(s.repo.listMessages(conv.id)[1].status, 'error');
  assert.equal(s.notes.filter((n) => n.kind === 'limit').length, 2, 'near the limit, then reached');
  await assert.rejects(s.engine.send(conv.id, { text: 'again' }, PC), (e: any) => e.code === 'limit_reached');
  assert.equal(s.repo.getConversation(conv.id)!.activeProfileId, s.codexProfile.id, 'still on the same profile');
  assert.equal(s.claude.runs.length + s.api.runs.length, 0);
});

test('a CLI signed in with an API key is refused for a subscription profile', async (t) => {
  const s = setup(t);
  s.codex.statusValue = { installed: true, signedIn: true, billing: 'pay_as_you_go' };
  const conv = s.engine.createConversation({ profileId: s.codexProfile.id }, PC);
  await assert.rejects(s.engine.send(conv.id, { text: 'hi' }, PC), (e: any) => e.code === 'billing_mismatch');
  s.codex.statusValue = { installed: true, signedIn: false, billing: 'unknown', problem: 'Not signed in' };
  s.engine.forgetStatus();
  await assert.rejects(s.engine.send(conv.id, { text: 'hi' }, PC), (e: any) => e.code === 'signed_out');
  assert.equal(s.codex.runs.length, 0);
});

test('switching profile needs consent, sends exactly the previewed text once, and records the handoff', async (t) => {
  const s = setup(t);
  const conv = s.engine.createConversation({ profileId: s.codexProfile.id }, PC);
  await s.engine.send(conv.id, { text: 'Build a todo app. It must not use jQuery.' }, PC);
  await done(s.engine, conv.id);

  const preview = await s.engine.previewSwitch(conv.id, s.claudeProfile.id);
  assert.equal(preview.strategy, 'replay');
  assert.equal(preview.crossProvider, true);
  assert.ok(preview.text.includes('Build a todo app'));
  assert.ok(preview.warnings.some((w) => /hidden reasoning/.test(w)));
  await assert.rejects(s.engine.switchProfile(conv.id, { toProfileId: s.claudeProfile.id }, PC), (e: any) => e.code === 'needs_confirm');

  await s.engine.switchProfile(conv.id, { toProfileId: s.claudeProfile.id, strategy: 'replay', text: 'EDITED CONTEXT', confirm: true }, PHONE);
  const msgs = s.repo.listMessages(conv.id);
  const hand = msgs[msgs.length - 1].content[0] as any;
  assert.equal(hand.type, 'handoff');
  assert.equal(hand.toLabel, 'Claude work');
  assert.equal(hand.contextChars, 'EDITED CONTEXT'.length);

  await s.engine.send(conv.id, { text: 'continue' }, PC);
  await done(s.engine, conv.id);
  assert.ok(s.claude.runs[0].text.includes('EDITED CONTEXT'));
  assert.ok(s.claude.runs[0].text.endsWith('continue'));
  assert.equal(s.claude.runs[0].nativeSessionId, undefined, 'a new native session');
  await s.engine.send(conv.id, { text: 'next' }, PC);
  await done(s.engine, conv.id);
  assert.equal(s.claude.runs[1].text, 'next', 'the context is sent only once');

  // Checkpoint strategy builds a structured summary and stores it.
  const back = await s.engine.previewSwitch(conv.id, s.codexProfile.id, 'checkpoint');
  assert.ok(back.text.startsWith('# Checkpoint'));
  assert.ok(back.checkpoint!.constraints.some((c) => /must not use jQuery/.test(c)));
  await s.engine.switchProfile(conv.id, { toProfileId: s.codexProfile.id, strategy: 'checkpoint', confirm: true }, PC);
  const task = s.repo.getTask(conv.id)!;
  assert.ok(s.repo.latestCheckpoint(task.id));
});

test('an early Chinese limit and a pin survive more than 20 messages, in checkpoints and in cut transcripts', async (t) => {
  const s = setup(t);
  const conv = s.engine.createConversation({ profileId: s.codexProfile.id }, PC);
  const limit = '不能修改資料庫，也不要使用付費功能。';
  await s.engine.send(conv.id, { text: `幫我整理這個專案。${limit}` }, PC);
  await done(s.engine, conv.id);
  for (let i = 0; i < 14; i++) {
    await s.engine.send(conv.id, { text: `第 ${i + 1} 步：please continue with part ${i + 1}` }, PC);
    await done(s.engine, conv.id);
  }
  assert.ok(s.repo.listMessages(conv.id).length > 20);
  const pin = s.engine.addPin(conv.id, '回覆一律用繁體中文');
  assert.equal(s.engine.addPin(conv.id, '回覆一律用繁體中文').id, pin.id, 'the same pin is kept once');
  assert.throws(() => s.engine.addPin(conv.id, '  '), (e: any) => e.code === 'empty');

  const preview = await s.engine.previewSwitch(conv.id, s.claudeProfile.id);
  assert.equal(preview.strategy, 'checkpoint', 'the default for a long conversation');
  assert.ok(preview.checkpoint!.constraints.includes(limit));
  assert.deepEqual(preview.checkpoint!.pinned, ['回覆一律用繁體中文']);
  assert.ok(preview.checkpoint!.requirements[0].startsWith('幫我整理這個專案'), 'the first request is kept too');
  await s.engine.switchProfile(conv.id, { toProfileId: s.claudeProfile.id, strategy: 'checkpoint', confirm: true }, PC);
  await s.engine.send(conv.id, { text: '繼續' }, PC);
  await done(s.engine, conv.id);
  assert.ok(s.claude.runs[0].text.includes(limit) && s.claude.runs[0].text.includes('回覆一律用繁體中文'), 'it really reaches the next model');

  // A transcript that has to be cut keeps both as well.
  const cut = buildReplay(s.repo.listMessages(conv.id), ['回覆一律用繁體中文'], 200);
  assert.ok(cut.includes(limit) && cut.startsWith('Pinned by the user'));
  assert.ok(!buildReplay(s.repo.listMessages(conv.id)).includes('Limits the user set earlier'), 'nothing extra when it all fits');

  assert.equal(s.engine.removePin(conv.id, pin.id), true);
  assert.equal(s.engine.removePin(conv.id, pin.id), false);
  s.engine.addPin(conv.id, 'x');
  s.engine.deleteConversation(conv.id);
  assert.deepEqual(s.repo.listPins(conv.id), [], 'pins go with the conversation');
});

test('a lost native session is replaced once, seeded with the conversation so far', async (t) => {
  const s = setup(t);
  const conv = s.engine.createConversation({ profileId: s.codexProfile.id }, PC);
  await s.engine.send(conv.id, { text: 'remember 42' }, PC);
  await done(s.engine, conv.id);
  let calls = 0;
  s.codex.script = async (i) => {
    calls++;
    if (calls === 1) return { status: 'failed', sessionLost: true };
    i.emit({ type: 'message.delta', text: 'fresh' });
    return { status: 'completed', nativeSessionId: 'native-2' };
  };
  await s.engine.send(conv.id, { text: 'what number?' }, PC);
  await done(s.engine, conv.id);
  const second = s.codex.runs[s.codex.runs.length - 1];
  assert.equal(second.nativeSessionId, undefined);
  assert.ok(second.text.includes('remember 42'));
  assert.equal(s.repo.currentSession(conv.id)!.nativeSessionId, 'native-2');
  const m = s.repo.listMessages(conv.id).pop()!;
  assert.equal(m.status, 'complete');
  assert.ok(m.content.some((b) => b.type === 'notice'));
});

test('agent mode needs a safe folder and confirmation; a phone may only use known folders', async (t) => {
  const s = setup(t);
  const conv = s.engine.createConversation({ profileId: s.codexProfile.id }, PC);
  assert.throws(() => s.engine.setMode(conv.id, { mode: 'agent', workingDir: s.project }, PC), (e: any) => e.code === 'needs_confirm');
  assert.throws(() => s.engine.setMode(conv.id, { mode: 'agent', workingDir: 'relative\\dir', confirm: true }, PC), (e: any) => e.code === 'bad_folder');
  assert.throws(() => s.engine.setMode(conv.id, { mode: 'agent', workingDir: 'C:\\', confirm: true }, PC), /whole drive/);
  assert.throws(() => s.engine.setMode(conv.id, { mode: 'agent', workingDir: process.env.SystemRoot ?? 'C:\\Windows', confirm: true }, PC), /system folders/);
  assert.throws(() => s.engine.setMode(conv.id, { mode: 'agent', workingDir: s.project, confirm: true }, PHONE), /already knows/);
  s.repo.createProject('proj', s.project);
  const out = s.engine.setMode(conv.id, { mode: 'agent', workingDir: s.project, confirm: true }, PHONE);
  assert.equal(out.mode, 'agent');
  assert.equal(out.workingDir!.toLowerCase(), fs.realpathSync.native(s.project).toLowerCase());
  // API providers are chat only.
  assert.throws(() => s.engine.updateConversation(conv.id, { profileId: s.apiProfile.id }), (e: any) => e.code === 'no_agent');
});

test('steer adds input to a running turn when the provider supports it', async (t) => {
  const s = setup(t);
  let release!: () => void;
  s.codex.script = (i) =>
    new Promise((resolve) => {
      i.emit({ type: 'session.created', nativeSessionId: 'n1' });
      release = () => resolve({ status: 'completed', nativeSessionId: 'n1' });
    });
  const conv = s.engine.createConversation({ profileId: s.codexProfile.id }, PC);
  await s.engine.send(conv.id, { text: 'start' }, PC);
  await waitFor(() => release);
  await s.engine.steer(conv.id, 'also do this');
  assert.deepEqual(s.codex.steered, ['also do this']);
  release();
  await done(s.engine, conv.id);
  await assert.rejects(s.engine.steer(conv.id, 'late'), (e: any) => e.code === 'not_running');
});

test('adapter errors become error blocks; secrets are redacted from what is stored', async (t) => {
  const s = setup(t);
  s.codex.script = async (i) => {
    i.emit({ type: 'tool.started', id: 't1', tool: 'command', title: 'Run curl -H "Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456"' });
    i.emit({ type: 'tool.output', id: 't1', delta: 'key=sk-proj-abcdefghijklmnopqrstuvwxyz0123456789\n' });
    i.emit({ type: 'tool.completed', id: 't1', status: 'completed', exitCode: 0 });
    throw new AdapterError('boom', 'It broke with sk-ant-abcdefghijklmnopqrstuvwxyz0123456789');
  };
  const conv = s.engine.createConversation({ profileId: s.codexProfile.id }, PC);
  await s.engine.send(conv.id, { text: 'go' }, PC);
  await done(s.engine, conv.id);
  const m = s.repo.listMessages(conv.id)[1];
  assert.equal(m.status, 'error');
  const raw = JSON.stringify(m);
  assert.ok(!raw.includes('abcdefghijklmnopqrstuvwxyz0123456789'), raw);
  assert.ok(!raw.includes('abcdefghijklmnopqrstuvwxyz123456'), raw);
  assert.ok(m.content.some((b) => b.type === 'error' && b.code === 'boom'));
});

test('images are checked: real image bytes only, and only for providers that take images', async (t) => {
  const s = setup(t);
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  assert.throws(() => s.engine.addAttachment(undefined, 'x.png', 'image/png', Buffer.from('not a png')), /not the image type/);
  assert.throws(() => s.engine.addAttachment(undefined, 'x.svg', 'image/svg+xml', Buffer.from('<svg/>')), /PNG, JPEG/);
  const a = s.engine.addAttachment(undefined, '..\\..\\evil.png', 'image/png', png);
  assert.equal(a.name, '.._.._evil.png');
  const claudeConv = s.engine.createConversation({ profileId: s.claudeProfile.id }, PC);
  await assert.rejects(s.engine.send(claudeConv.id, { text: 'look', attachmentIds: [a.id] }, PC), (e: any) => e.code === 'no_images');
  const codexConv = s.engine.createConversation({ profileId: s.codexProfile.id }, PC);
  await s.engine.send(codexConv.id, { text: 'look', attachmentIds: [a.id] }, PC);
  await done(s.engine, codexConv.id);
  assert.equal(s.codex.runs[0].images.length, 1);
});

test('two messages at the same moment start one turn; a late Stop only hits the reply it was meant for', async (t) => {
  const s = setup(t);
  // The account check is where the first request waits while the second one arrives.
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  s.codex.status = async () => (await gate, s.codex.statusValue);
  const conv = s.engine.createConversation({ profileId: s.codexProfile.id }, PC);
  const both = Promise.allSettled([s.engine.send(conv.id, { text: 'one' }, PC), s.engine.send(conv.id, { text: 'two' }, PHONE), s.engine.retry(conv.id, PC)]);
  assert.throws(() => s.engine.setMode(conv.id, { mode: 'chat' }, PC), /Wait for the reply/);
  release();
  const r = await both;
  assert.deepEqual(r.map((x) => x.status), ['fulfilled', 'rejected', 'rejected']);
  await done(s.engine, conv.id);
  assert.deepEqual(s.repo.listMessages(conv.id).map((m) => m.role), ['user', 'assistant']);

  s.codex.script = (i) => new Promise((res) => i.signal.addEventListener('abort', () => res({ status: 'interrupted' })));
  const first = s.repo.listMessages(conv.id)[1];
  const { assistantMessage } = await s.engine.send(conv.id, { text: 'three' }, PC);
  assert.equal(s.engine.interrupt(conv.id, first.id), false);
  assert.equal(s.engine.isRunning(conv.id), true);
  assert.equal(s.engine.interrupt(conv.id, assistantMessage.id), true);
  await done(s.engine, conv.id);
});

test('a provider whose sessions keep their mode gets a new session, with the text so far, when the mode or folder changes', async (t) => {
  const s = setup(t);
  const agy = new ModeBoundAdapter('antigravity');
  let n = 0;
  agy.script = async (i) => {
    const id = i.nativeSessionId ?? `agy-${++n}`;
    if (!i.nativeSessionId) i.emit({ type: 'session.created', nativeSessionId: id });
    i.emit({ type: 'message.delta', text: `Answer in ${i.mode}` });
    return { status: 'completed', nativeSessionId: id };
  };
  (s.engine as any).d.adapters.antigravity = agy;
  const profile = createProfile(s.repo, path.join(s.dir, 'profiles'), { providerId: 'antigravity', displayName: 'Antigravity' });
  assert.throws(() => createProfile(s.repo, path.join(s.dir, 'profiles'), { providerId: 'antigravity', displayName: 'Second', isolated: true }), /one login per Windows user/);
  const conv = s.engine.createConversation({ profileId: profile.id }, PC);
  const say = async (text: string) => {
    await s.engine.send(conv.id, { text }, PC);
    await done(s.engine, conv.id);
    return agy.runs.at(-1)!;
  };
  await say('Plan it');
  assert.equal((await say('More')).nativeSessionId, 'agy-1');
  s.engine.setMode(conv.id, { mode: 'agent', workingDir: s.project, confirm: true }, PC);
  const moved = await say('Do it');
  assert.equal(moved.nativeSessionId, undefined, 'the chat session is not reused with tools');
  assert.match(moved.text, /Plan it[\s\S]*Answer in chat[\s\S]*Do it$/);
  assert.equal((await say('Go on')).nativeSessionId, 'agy-2');
  const other = path.join(s.dir, 'other');
  fs.mkdirSync(other);
  s.engine.setMode(conv.id, { mode: 'agent', workingDir: other, confirm: true }, PC);
  assert.equal((await say('Here')).nativeSessionId, undefined, 'nor in another folder');
  s.engine.setMode(conv.id, { mode: 'chat' }, PC);
  assert.equal((await say('Back')).nativeSessionId, undefined);
  assert.equal((await say('Again')).nativeSessionId, 'agy-4');
});
