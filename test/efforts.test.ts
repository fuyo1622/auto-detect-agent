import assert from 'node:assert/strict';
import { test } from 'node:test';
import { groupLevels, joinLevel, levelsOf as levelsOnPC, splitLevel } from '../src/agents/efforts.ts';
import { parseAgyModels } from '../src/agents/parse.ts';
import { chosenLevel, keepLevel, levelName, levelsOf } from '../web/efforts.js';

// As `agy models` printed it on 2026-12-25 (shortened).
const AGY = [
  'gemini-4-neon-high\tGemini Neon (High)', 'gemini-4-neon-xhigh\tGemini Neon (XHigh)', 'gemini-4-neon-medium\tGemini Neon (Medium)', 'gemini-4-neon-low\tGemini Neon (Low)',
  'gemini-pro-orchestrator-neon\tOrchestrator (Neon)', 'gemini-pro-orchestrator\tOrchestrator (Carbon)',
  'claude-opus-5-5-low\tClaude Opus 5.5 (Low)', 'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
].join('\n');

test('Antigravity’s list is taken apart into models and levels, and put together again', () => {
  const flat = parseAgyModels(AGY);
  const models = groupLevels(flat);
  assert.deepEqual(models, [
    { id: 'gemini-4-neon', label: 'Gemini Neon', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium' },
    { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
    { id: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)' },
    { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', efforts: ['low', 'high'], defaultEffort: 'low' },
  ]);
  for (const { id } of flat) {
    const { model, effort } = splitLevel(models, id);
    assert.equal(joinLevel(models, model, effort), id, 'every id survives the round trip');
  }
  assert.equal(joinLevel(models, 'gemini-4-neon'), 'gemini-4-neon-medium');
  assert.equal(joinLevel(models, 'gemini-4-neon', 'max'), 'gemini-4-neon-medium', 'a level it doesn’t have');
  assert.equal(joinLevel(models, 'gemini-4-neon-high', 'low'), 'gemini-4-neon-high', 'an id with a level stays as it is');
  assert.equal(joinLevel([], 'anything', 'low'), 'anything');
});

test('only what is a level by id and label is taken for one', () => {
  const same = [
    { id: 'x-high', label: 'X High' }, // the label doesn't say so
    { id: 'y-high', label: 'Y (Fast)' },
    { id: 'z-turbo', label: 'Z (Turbo)' }, // not a level
    { id: 'w', label: 'W' }, { id: 'w-low', label: 'W (Low)' }, // "w" is a model of its own
  ];
  assert.deepEqual(groupLevels(same), same);
  const [m] = groupLevels([{ id: 'v-low', label: 'V (Low)' }, { id: 'v-high', label: 'V (High)', isDefault: true }]);
  assert.deepEqual(m, { id: 'v', label: 'V', efforts: ['low', 'high'], isDefault: true, defaultEffort: 'high' });
});

test('pages: the levels offered are those of the chosen model', () => {
  const models = [
    { id: 'a', label: 'A', efforts: ['low', 'high', 'max'], defaultEffort: 'high' },
    { id: 'b', label: 'B', efforts: ['low', 'high'] },
  ];
  assert.deepEqual(levelsOf(models, 'a'), { efforts: ['low', 'high', 'max'], byDefault: 'high' });
  assert.deepEqual(levelsOf(models, ''), { efforts: ['low', 'high'] }, 'no model chosen, none marked as default: what all of them take');
  assert.deepEqual(levelsOf([{ ...models[0], isDefault: true }, models[1]], ''), { efforts: ['low', 'high', 'max'], byDefault: 'high' });
  assert.deepEqual(levelsOf([...models, { id: 'c', label: 'C' }], ''), { efforts: ['low', 'high'] }, 'one without levels (an orchestrator) doesn’t take the choice away');
  assert.deepEqual(levelsOf([{ id: 'c', label: 'C' }], ''), { efforts: [] });
  assert.deepEqual(levelsOf([...models, { id: 'c', label: 'C', isDefault: true }], ''), { efforts: [], byDefault: undefined }, 'unless it is the default');
  const lists = [models, [], [...models, { id: 'c', label: 'C' }], [{ id: 'c', label: 'C' }], [{ ...models[0], isDefault: true }, models[1]], [...models, { id: 'c', label: 'C', isDefault: true }]];
  for (const l of lists) for (const m of ['', 'a', 'c', 'gone']) assert.deepEqual(levelsOnPC(l, m), levelsOf(l, m).efforts, 'the PC accepts what the pages offer');
  assert.deepEqual(levelsOf(models, 'gone'), { efforts: [], byDefault: undefined });
  assert.deepEqual(levelsOf([], ''), { efforts: [], byDefault: undefined });
  assert.equal(keepLevel(models, 'b', 'high'), 'high');
  assert.equal(keepLevel(models, 'b', 'max'), '', 'B has no max: back to its default');
  assert.deepEqual(chosenLevel(models, 'a-max', undefined), { model: 'a', effort: 'max' }, 'both in one id, from before');
  assert.deepEqual(chosenLevel(models, 'a', 'low'), { model: 'a', effort: 'low' });
  assert.deepEqual(chosenLevel(models, undefined, undefined), { model: '', effort: '' });
  assert.equal(levelName('xhigh'), 'Extra high');
  assert.equal(levelName('turbo'), 'Turbo');
  assert.equal(levelName('constructor'), 'Constructor');
});
