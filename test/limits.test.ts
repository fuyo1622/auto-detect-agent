import assert from 'node:assert/strict';
import test from 'node:test';
import { shortLimits } from '../web/ws/limits.js';

const NOW = Date.parse('2026-12-26T12:00:00Z');
const LATER = NOW + 3600_000;
const short = (windows: unknown, model?: string) => shortLimits(windows, model, NOW).map((w: any) => [w.label, w.usedPercent]);

test('a plan’s own limits come before those of single models', () => {
  const claude = [
    { label: '5 hours', usedPercent: 32, resetsAt: LATER },
    { label: 'Week', usedPercent: 12, resetsAt: LATER },
    { label: 'Opus · week', usedPercent: 100, resetsAt: LATER },
  ];
  assert.deepEqual(short(claude), [['5 hours', 32], ['Week', 12]]);
  assert.deepEqual(short([{ label: '30 days', usedPercent: 5 }]), [['30 days', 5]]);
  assert.deepEqual(short([]), []);
  assert.deepEqual(short(undefined), []);
});

test('limits per group of models: the group of the chosen model, else the one used most', () => {
  const agy = [
    { label: 'Gemini · week', usedPercent: 10 },
    { label: 'Gemini · 5 hours', usedPercent: 25 },
    { label: 'Claude and GPT · week', usedPercent: 60 },
    { label: 'Claude and GPT · 5 hours', usedPercent: 0 },
  ];
  assert.deepEqual(short(agy), [['5 hours', 25], ['Week', 60]], 'the shorter window first');
  assert.deepEqual(short(agy, 'gemini-4-neon'), [['5 hours', 25], ['Week', 10]]);
  assert.deepEqual(short(agy, 'claude-opus-5-6'), [['5 hours', 0], ['Week', 60]]);
  assert.deepEqual(short(agy, 'brand-new'), [['5 hours', 25], ['Week', 60]], 'an unknown model and "and" match no group');
});

test('a window that has reset since the reading shows no old number', () => {
  const [five, week] = shortLimits([{ label: '5 hours', usedPercent: 97, resetsAt: NOW - 1 }, { label: 'Week', usedPercent: 40, resetsAt: LATER }], '', NOW);
  assert.deepEqual([five.usedPercent, five.resetsAt], [undefined, undefined]);
  assert.equal(week.usedPercent, 40);
});
