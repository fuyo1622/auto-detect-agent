// The translations: that nothing is missing, and that names, commands and paths come through unchanged.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { check, literals, pageTexts, pcTexts } from '../scripts/i18n.ts';
import { say, speak } from '../src/i18n.ts';
import { keysOf, pick, translator } from '../web/i18n/core.js';
import zhTW from '../web/i18n/zh-TW.js';

const zh = translator(zhTW);
const { T, tr, fromPC, action, reason, note } = zh;
/** What fromPC answers, and that all of it was known. */
const pc = (s: string) => {
  const t = translator(zhTW);
  const said = t.fromPC(s);
  assert.deepEqual([...t.missing], [], `not translated: ${s}`);
  return said;
};

test('every text of the pages and of the PC has a translation, and none is left over', () => {
  const { missing, unused, placeholders } = check();
  assert.deepEqual(missing, []);
  assert.deepEqual(unused, []);
  assert.deepEqual(placeholders, ['{0} session{1} attention'], 'a translation fills in the same values');
  // The check itself still finds texts.
  assert.ok(pageTexts().length > 800, `${pageTexts().length} on the pages`);
  assert.ok(pcTexts().length > 350, `${pcTexts().length} from the PC`);
});

test('the translations are Chinese, with full-width punctuation', () => {
  const same = new Set(['Agent Monitor', 'Git', 'QR code', 'model-id 2.00 10.00', 'Agent Monitor {0} on {1}{2}', 'by {0}']);
  for (const [name, table] of Object.entries(zhTW)) {
    for (const [key, said] of Object.entries(table as Record<string, string>)) {
      if (!same.has(key)) assert.match(said, /\p{Script=Han}/u, `${name}: ${key}`);
      assert.doesNotMatch(said, /\p{Script=Han}[,;:?!]|\p{Script=Han}\.(?!\.)(\s|$)/u, `${name}: ${said}`);
      assert.doesNotMatch(said, /[账设备连终线启动时间错误网络选项应对话执关闭请输码见转储权]/u, `simplified characters in ${name}: ${said}`);
    }
  }
});

test('literals: finds strings and templates, not comments and regular expressions', () => {
  const src = "// 'no'\nconst a = 'one', b = `two ${x ? 'three' : `four ${y}`} five`; /* `no` */ const re = /['\"`]/g; const c = a / b / 'six'.length;";
  assert.deepEqual(literals(src).map((l) => [l.kind, l.parts, l.line]), [
    ['string', ['one'], 2], ['template', ['two ', ' five'], 2], ['string', ['three'], 2], ['template', ['four ', ''], 2], ['string', ['six'], 2],
  ]);
});

test('templates: the text is looked up, the markup and the values stay', () => {
  const t = translator({ ui: { 'Hello <b>{0}</b>, you have {1}': '有 {1}，<b>{0}</b> 你好', Close: '關閉', 'by {0}': '，{0}' }, pc: {}, actions: {}, reasons: {}, notes: {} });
  const name = '<i>Close</i>';
  assert.equal(t.T`<p class="x" title="Close">Hello <b class="n">${name}</b>, you have ${2}</p>`, '<p class="x" title="關閉">有 2，<b class="n"><i>Close</i></b> 你好</p>');
  assert.equal(t.T`<button data-id="${'Close'}">Close</button>${'Close'}`, '<button data-id="Close">關閉</button>Close');
  assert.equal(t.T`<div>x1</div> by ${'Ann'}`, '<div>x1</div>，Ann', 'no space before Chinese punctuation');
  const zhT = (ui: Record<string, string>) => translator({ ...zhTW, ui });
  const some = zhT({ 'None yet.{0}': '還沒有。{0}', 'Add one.': '請加入。', '(recommended)': '（建議）', '{0} <span>(recommended)</span>': '{0} <span>（建議）</span>' });
  assert.equal(some.T`<p>None yet.${some.tr(' Add one.')}</p>`, '<p>還沒有。請加入。</p>');
  assert.equal(some.T`<label>${'詢問'} <span class="m">(recommended)</span></label>`, '<label>詢問<span class="m">（建議）</span></label>');
  assert.equal(t.T`<p>Unknown text</p>`, '<p>Unknown text</p>');
  assert.deepEqual([...t.missing], ['Unknown text']);
  assert.deepEqual(keysOf(['<li><strong>', '</strong> is on</li>']), ['<strong>{0}</strong> is on']);
  assert.equal(translator().T`<p title="Close">Hello ${name}</p>`, '<p title="Close">Hello <i>Close</i></p>', 'English is what the code says');
});

test('messages of the PC: whole, by sentence, with phrases inside', () => {
  assert.equal(pc('Started Codex in my.app. Continue it in the ChatGPT app (Codex).'), '已在 my.app 啟動 Codex。可在 ChatGPT 應用程式（Codex）中繼續。');
  assert.equal(pc('The other computer could not be reached: its name was not found. Is Tailscale connected on both computers?.'), '連不上另一台電腦：找不到它的名稱（兩台電腦都連上 Tailscale 了嗎？）。');
  assert.equal(pc('A budget is set for Work, so enter the price of this model (per million tokens) before using it.'), 'Work 已設定預算，使用前請先輸入這個模型的價格（每百萬 token）。');
  assert.equal(pc('Message is missing.'), '缺少訊息。');
  assert.equal(pc('Codex: usage limit reached'), 'Codex：已達用量上限');
  assert.equal(pc('opencode (your opencode login) has used 81% of a usage window.'), 'opencode（你的 opencode 登入）已使用某個用量週期的 81%。');
  assert.equal(pc('Codex (your Codex login) has used 81% of a usage window.'), 'Codex（你的 Codex 登入）已使用某個用量週期的 81%。');
  assert.match(pc('Gemini (web) can’t take images here.'), /^Gemini（網頁）\p{Script=Han}/u);
  for (const s of ['Stopped', 'Closed', 'Working', 'Limit', 'Week', '5 hours', 'Gemini · week', 'Gemini · 5 hours', 'Opus (latest)', 'refused (wrong or old code)', 'refused (409)', 'message.send', 'whoami', 'ok', 'reconnect · Fix the bug. Then test', 'start · Claude Code · my-app', 'restart · claude-desktop', 'Subscription', 'API key', 'It was asleep for 2 h 5 min. 3 sessions running, 1 needs attention.', 'Stopped unexpectedly. Stopped while it was working', 'Agent Monitor: 2 running, 1 need attention (awake)']) pc(s);
});

test('setting up and removing: paths stay whole', () => {
  assert.equal(pc('Installed Agent Monitor 0.9.0 in C:\\Users\\a. b\\Programs.'), '已將 Agent Monitor 0.9.0 安裝到 C:\\Users\\a. b\\Programs。');
  assert.match(pc('Agent Monitor was removed. Paired phones and settings are kept in C:\\Users\\x (delete that folder to remove them).'), /保留在 C:\\Users\\x（/);
  assert.equal(pc('Setting up Agent Monitor 0.9.0...'), '正在安裝 Agent Monitor 0.9.0...');
  assert.equal(pc('Agent Monitor is running (tray icon, maybe under ^).'), 'Agent Monitor 正在執行（系統匣圖示，可能收在 ^ 裡）。');
});

test('messages of the PC: what is unknown stays as it is', () => {
  const t = translator(zhTW);
  assert.equal(t.fromPC('Error 429: Too many requests from org-1.'), 'Error 429: Too many requests from org-1.');
  assert.equal(t.fromPC('Stopped. The model said no.'), '已停止。The model said no.');
  assert.equal(t.fromPC(''), '');
  assert.equal(t.fromPC(undefined as never), undefined);
  assert.equal(fromPC('已經是中文。'), '已經是中文。');
});

test('very long texts: the beginning is translated, all of it comes through, and it does not take long', () => {
  const started = performance.now();
  for (const filler of ['line of output. ', 'It failed (exit code 1): see x, y in z. Retry? ', 'a: b (c) “d” · ', 'A. ', '內容，']) {
    const long = filler.repeat(Math.ceil(300_000 / filler.length)).trim();
    assert.ok([`執行 ${long}`, `執行${long}`].includes(action(`Run ${long}`)), filler); // no space before Chinese
    const said = fromPC(`Codex: usage limit reached. ${long}`);
    assert.ok(said.endsWith(long.slice(-250_000)), filler);
    assert.equal(T`<p>${long} is connected.</p>`.length > 290_000, true);
  }
  assert.ok(performance.now() - started < 20_000, `${Math.round(performance.now() - started)} ms`);
  // The most sentences that belong together in the dictionary fit into what is looked up at once.
  const most = Math.max(...Object.keys(zhTW.pc).map((k) => k.split(/(?<=[.!?…”])\s+/).length));
  assert.ok(most <= 6, `${most} sentences`);
});

test('what an agent asks for: the command and the path are never changed', () => {
  assert.equal(action('Run rm -rf Close && echo "Edit files"'), '執行 rm -rf Close && echo "Edit files"');
  assert.equal(action('Run git commit -m "Done. Stopped."\nRun x'), '執行 git commit -m "Done. Stopped."\nRun x');
  assert.equal(action('Edit 3 files'), '編輯 3 個檔案');
  assert.equal(action('Edit D:\\my files'), '編輯 D:\\my files', 'not a number of files');
  assert.equal(action('npm test'), 'npm test');
  assert.equal(reason('Needs the network. Asks for write access to D:\\x for the rest of the session.'), 'Needs the network. 要求在這個工作階段接下來都能寫入 D:\\x。');
  assert.equal(reason('Run Close.'), 'Run Close.');
  assert.equal(note('Declined: Run npm publish'), '拒絕：執行 npm publish');
  assert.equal(note('Moved from another profile to Work (replay)'), '從其他設定檔移到 Work（最近的對話內容）');
});

test('tr: spaces around a text and values', () => {
  assert.equal(tr('Remove {0}', 'Close'), '移除 Close');
  assert.equal(tr('Remove {0}', '小明的電腦'), '移除小明的電腦', 'no space between Chinese and Chinese');
  assert.equal(T`${'小明的電腦'} is connected.`, '小明的電腦已連線。');
  assert.equal(tr(' (default)'), ' （預設）'.trimStart());
  assert.equal(T`${'x'} needs your approval`, 'x 需要你核准');
});

test('the language: what was picked, else that of the system', () => {
  assert.equal(pick('auto', ['zh-TW', 'en-US']), 'zh-TW');
  assert.equal(pick('auto', ['zh-Hant-HK']), 'zh-TW');
  assert.equal(pick('auto', ['en-US', 'zh-TW']), 'en');
  assert.equal(pick('auto', []), 'en');
  assert.equal(pick('en', ['zh-TW']), 'en');
  assert.equal(pick('zh-TW', ['en-US']), 'zh-TW');
  assert.equal(pick('fr', ['de']), 'en');
});

test('push texts: names stay, the rest is in the language of the phone', () => {
  const body = { list: [{ action: 'Run npm test' }, { name: 'Closed' }] };
  assert.equal(say(body, 'zh-TW'), '執行 npm test · Closed');
  assert.equal(say(body), 'Run npm test · Closed');
  assert.equal(say({ list: [{ name: 'Fix it' }, { name: 'Codex (your Codex login)' }] }, 'zh-TW'), 'Fix it · Codex（你的 Codex 登入）');
  assert.equal(say('Approval needed', 'zh-TW'), '需要核准');
  assert.equal(speak('en').fromPC('Approval needed'), 'Approval needed');
});
