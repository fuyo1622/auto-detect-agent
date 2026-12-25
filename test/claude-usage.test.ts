import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { type ClaudeUsageAnswer, ClaudeUsageReader, probeClaudeUsage } from '../src/agents/claude-usage.ts';
import { parseClaudeUsage } from '../src/agents/parse.ts';
import { ClaudeCodeAdapter, PermissionBridge } from '../src/workspace/adapters/claude-code.ts';
import type { Profile, RateLimitSnapshot } from '../src/workspace/types.ts';
import { memoryLog, tempDir } from './helpers.ts';

// Claude Code's plan limits: what its answer means, the exchange with a stand-in program, how often it is asked,
// and what the workspace is told.

const FAKE = path.join(import.meta.dirname, 'fixtures', 'fake-claude.mjs');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** What Claude Code 2.1.328 answered on a Pro plan (the parts that are read, and some that are not). */
const RECORDED = {
  session: { total_cost_usd: 0, model_usage: {} },
  subscription_type: 'pro',
  rate_limits_available: true,
  rate_limits: {
    five_hour: { utilization: 32, utilization_precise: 31.4, resets_at: '2026-12-25T16:10:00.417+00:00', limit_dollars: null, locked_reason: null },
    seven_day: { utilization: 5, utilization_precise: 4.2, resets_at: '2027-01-01T01:59:59.880+00:00' },
    seven_day_oauth_apps: null,
    seven_day_opus: null,
    seven_day_sonnet: null,
    extra_usage: { is_enabled: false, monthly_limit: null },
    limits: [{ kind: 'session', percent: 32 }],
  },
};

test('the 5-hour and weekly windows are read, with reset times to the minute', () => {
  assert.deepEqual(parseClaudeUsage(RECORDED), {
    quota: [
      { label: '5 hours', usedPercent: 32, resetsAt: Date.UTC(2026, 11, 25, 16, 10) },
      { label: 'Week', usedPercent: 5, resetsAt: Date.UTC(2027, 0, 1, 2, 0) },
    ],
    reached: false,
    extraUsage: 'none',
    noPlan: false,
  });
});

test('limits of single models are listed, but only the plan-wide ones count as reached', () => {
  const limits = (five: object, extra: object = {}) => parseClaudeUsage({ rate_limits_available: true, rate_limits: { five_hour: five, seven_day: { utilization: 60, resets_at: null }, ...extra } });
  const models = limits({ utilization: 20 }, { seven_day_opus: { utilization: 100, resets_at: null }, model_scoped: [{ display_name: 'Fable', utilization: 71, resets_at: null }, { display_name: 'Opus', utilization: 100 }, { display_name: 'New', utilization: null }] });
  assert.deepEqual(models.quota.map((q) => `${q.label} ${q.usedPercent}`), ['5 hours 20', 'Week 60', 'Opus · week 100', 'Fable · week 71']);
  assert.equal(models.reached, false);
  assert.equal(limits({ utilization: 100 }).reached, true);
  assert.equal(limits({ utilization: 100, utilization_precise: 99.2 }).reached, false, 'rounded up: there is a little left');
  assert.equal(limits({ utilization: 100, utilization_precise: 100 }, { extra_usage: { is_enabled: true } }).extraUsage, 'available');
});

test('an answer without limits, or in another shape, gives no numbers', () => {
  assert.equal(parseClaudeUsage({ rate_limits_available: false, rate_limits: null }).noPlan, true);
  for (const r of [undefined, null, 'x', {}, { rate_limits: null }, { rate_limits: { five_hour: null, seven_day: { utilization: '32%' }, model_scoped: 'x' } }]) {
    assert.deepEqual(parseClaudeUsage(r).quota, []);
    assert.equal(parseClaudeUsage(r).reached, false);
  }
});

test('the exchange with Claude Code: an answer, and every way it can fail', async () => {
  const cwd = import.meta.dirname;
  const ask = (mode: string, ms = 10_000) => probeClaudeUsage(FAKE, { ...process.env, FAKE_CLAUDE_USAGE: mode }, cwd, ms);
  const read = async (mode: string, ms?: number) => new ClaudeUsageReader(() => ask(mode, ms)).read('x');
  const started = Date.now();
  const [ok, key, unsupported, old, silent, missing] = await Promise.all([
    read('42,15'),
    read('api-key'),
    read('unsupported'),
    read('old'),
    read('silent', 1500),
    probeClaudeUsage(path.join(cwd, 'gone.exe'), process.env, cwd),
  ]);
  assert.deepEqual(ok.quota.map((q) => q.usedPercent), [42, 15]);
  assert.equal(ok.note, undefined);
  assert.equal(key.note, 'only a Claude plan has usage limits, not an API key.');
  assert.equal(unsupported.note, 'needs a newer Claude Code: update it.');
  assert.equal(old.note, 'needs a newer Claude Code: update it.');
  assert.equal(silent.note, 'could not be read (Claude Code did not answer in time)');
  assert.match(missing.error!, /ENOENT/);
  assert.ok(Date.now() - started < 9000);
});

test('one question at a time per login, and the answer is reused while it is fresh', async () => {
  const asked: string[] = [];
  let answer: ClaudeUsageAnswer = { response: RECORDED };
  const reader = new ClaudeUsageReader(async (_exe, env) => {
    asked.push(env.CLAUDE_CONFIG_DIR ?? 'default');
    await sleep(20);
    return answer;
  });
  const [a, b] = await Promise.all([reader.read('x', {}), reader.read('x', {})]);
  assert.equal(a, b);
  await reader.read('x', {});
  assert.deepEqual(asked, ['default']);
  await reader.read('x', { CLAUDE_CONFIG_DIR: 'D:\\p\\2' });
  assert.deepEqual(asked, ['default', 'D:\\p\\2'], 'another login has its own limits');

  await sleep(5);
  answer = { error: 'down' };
  const c = await reader.read('x', {}, 1);
  assert.deepEqual([c.quota, c.note], [[], 'could not be read (down)'], 'old numbers are not passed off as current');
  await reader.read('x', {});
  assert.equal(asked.length, 3, 'a failure is not asked again right away either');
  reader.forget();
  await reader.read('x', {});
  assert.equal(asked.length, 4);
});

function adapterWith(t: Parameters<typeof tempDir>[0], usage: ClaudeUsageReader) {
  const told: [string, RateLimitSnapshot][] = [];
  const adapter = new ClaudeCodeAdapter({
    exe: () => FAKE,
    log: memoryLog(),
    bridge: new PermissionBridge(() => 'http://127.0.0.1:1'),
    runsDir: path.join(tempDir(t), 'runs'),
    permissionServer: () => ({ command: 'x', args: [] }),
    usage,
    onRateLimits: (id, snap) => told.push([id, snap]),
  });
  return { adapter, told };
}
const profile = (extra: Partial<Profile> = {}) => ({ id: 'p1', providerId: 'claude-code', displayName: 'Claude Code', billingType: 'subscription', enabled: true, settings: {}, ...extra }) as Profile;

test('the workspace is told each reading once, and never for a login billed per token', async (t) => {
  let n = 0;
  const { adapter, told } = adapterWith(t, new ClaudeUsageReader(async () => (n++, { response: RECORDED })));
  const st = await adapter.status(profile());
  assert.equal(st.signedIn, true);
  await sleep(50);
  assert.equal(told.length, 1);
  assert.deepEqual([told[0][0], told[0][1].reached, told[0][1].windows.length], ['p1', false, 2]);
  adapter.refreshLimits(profile());
  await sleep(20);
  assert.equal(told.length, 1, 'a repeated reading does not undo a limit that was hit or resumed since');
  adapter.refreshLimits(profile({ id: 'p2', billingType: 'pay_as_you_go' }));
  await sleep(20);
  assert.equal(n, 1);
  adapter.dispose();
  adapter.refreshLimits(profile({ id: 'p3' }));
  await sleep(20);
  assert.equal(told.length, 1, 'nothing after the workspace closed');
});
