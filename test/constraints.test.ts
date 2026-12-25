// What the user said must not happen has to survive long conversations and handoffs, in Chinese as well as in English.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collectConstraints, findConstraints } from '../src/workspace/constraints.ts';

const texts = (s: string) => findConstraints(s).map((c) => c.text);

test('Traditional Chinese, Simplified Chinese and English limits are found word for word', () => {
  for (const s of [
    '不能修改資料庫，也不要使用付費功能。',
    '不能修改数据库，也不要使用付费功能。',
    '請勿刪除任何檔案。',
    '禁止上传到外部服务。',
    '所有變更都必須先問我。',
    '未經我的同意不得部署。',
    '务必保留原来的格式。',
    '別動 config 資料夾。',
    '别改接口。',
    '只能用 TypeScript！',
    '除非我說可以，否則不要推送。',
    '千萬不要把金鑰寫進程式碼。',
    '一定要通過所有測試。',
    '這個專案嚴禁使用 jQuery。',
    'Do not touch the database.',
    "Don't use paid features.",
    'Don’t push anything.',
    'You must ask me first.',
    'Never delete files.',
    'Leave the config alone.',
    'It should not need admin rights.',
  ]) assert.deepEqual(texts(s), [s], s);
});

test('ordinary sentences and questions are not taken for limits', () => {
  for (const s of [
    '幫我寫一個待辦清單。', '這個類別的名稱是什麼？', '特別好看的顏色', '請分別列出三個城市。', '別名設定在哪裡？', '為什麼不能編譯？', '为什么不能运行？', '這很不錯。', '不要緊，繼續吧。', '不可思議！',
    'Build a todo app.', 'Why must it be async?', 'What does this do?', 'Thanks, looks good.',
  ]) assert.deepEqual(texts(s), [], s);
});

test('sentences are split at Chinese punctuation, lists are unwrapped, pasted code is skipped', () => {
  assert.deepEqual(texts('先看一下程式碼。不要改 API；測試要跑過。只能動 src 資料夾！'), ['不要改 API；', '只能動 src 資料夾！']);
  assert.deepEqual(texts('Rules:\n- never commit\n2. 不要用 npm\n```js\n// do not edit\n```\nThanks'), ['never commit', '不要用 npm']);
  const long = `${'背景說明很長，'.repeat(80)}不能改資料庫，${'還有更多說明，'.repeat(20)}謝謝。`;
  assert.deepEqual(texts(long), ['不能改資料庫'], 'a huge sentence still gives up its limit');
});

test('an early limit is not pushed out by many later ones; what does not fit is counted', () => {
  const first = '不能修改資料庫，也不要使用付費功能。';
  const later = Array.from({ length: 200 }, (_, i) => `Keep item ${i} in the list.`);
  const out = collectConstraints([first, ...later]);
  assert.equal(out[0], first);
  assert.ok(out.length <= 61);
  assert.match(out.at(-1)!, /^\(141 more sentences/);
  assert.deepEqual(collectConstraints(['不要推送。', '不要推送！', '不要 推送']), ['不要推送。'], 'said three times, kept once');
});
