// Browser test of what a phone can be allowed to do on the PC: make folders, update programs, and see files, web pages
// and the agents' own conversations. The PC's page turns each on, a paired phone (375 px wide) uses it, and it is taken
// away again. Codex and Claude Code are stand-ins, folders and settings are its own (build/e2e-phone), ports 17504 to
// 17507. Nothing reaches a real account. Under a minute. `npm run e2e:phone` tests the source, `npm run e2e:phone:exe`
// the built dist\AgentMonitor.exe. `--shots <folder>` also saves pictures, `--zh` in Chinese.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { CLAUDE_ID, writeLocal } from '../fixtures/local.mjs';
import { connectBrowser, openPage, ownEdge, sleep, startEdge, stopEdge } from './cdp.mjs';

ownEdge(17493);

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const EXE = process.argv.includes('--exe') ? path.join(ROOT, 'dist', 'AgentMonitor.exe') : undefined;
if (EXE && !fs.existsSync(EXE)) throw new Error(`${EXE} not found. Build it first: npm run build`);
const SHOTS = process.argv.includes('--shots') ? process.argv[process.argv.indexOf('--shots') + 1] : undefined;
const LANG = process.argv.includes('--zh') ? 'zh-TW' : 'en';
const HERE = path.join(ROOT, 'build', 'e2e-phone'); // folders in %TEMP% and in AppData are not offered
const PROJECTS = path.join(HERE, 'projects');
const PROJECT = path.join(PROJECTS, 'shop');
const CLAUDE_HOME = path.join(HERE, 'claude-home');
const FAKE = path.join(HERE, 'bin', 'claude.exe');
const [PHONE_PORT, ADMIN_PORT, PAGES_PORT, SITE_PORT] = [17504, 17505, 17506, 17507];
const [PHONE, ADMIN, PAGES] = [PHONE_PORT, ADMIN_PORT, PAGES_PORT].map((p) => `http://127.0.0.1:${p}`);

const results = [];
const check = (name, ok, extra = '') => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? '  PASS' : '  FAIL'}  ${name}${extra && !ok ? `  (${String(extra).replace(/\s+/g, ' ').slice(0, 400)})` : ''}`);
};
const step = (s) => console.log(`\n== ${s}`);
async function until(fn, ms = 20000) {
  for (const stop = Date.now() + ms; ; await sleep(200)) {
    const v = await fn();
    if (v || Date.now() > stop) return v;
  }
}

fs.rmSync(HERE, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
for (const d of [PROJECT, path.join(PROJECT, 'site'), path.join(HERE, 'bin'), path.join(CLAUDE_HOME, 'sessions'), path.join(HERE, 'codex-home')]) fs.mkdirSync(d, { recursive: true });
execFileSync('C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe', ['-nologo', `-out:${FAKE}`, path.join(import.meta.dirname, 'FakeClaude.cs')]);
fs.copyFileSync(path.join(ROOT, 'test', 'fixtures', 'fake-codex.mjs'), path.join(HERE, 'fake-codex.mjs'));
fs.writeFileSync(path.join(PROJECT, 'README.md'), '# The shop\n\nIt sells **tea**.\n\n<script>window.bad = 1</script>\n');
fs.writeFileSync(path.join(PROJECT, 'prices.js'), `const tea = 4;\nconst apiKey = 'sk-ant-api03-${'x'.repeat(40)}';\n`);
fs.writeFileSync(path.join(PROJECT, '.env'), 'PASSWORD=hunter2\n');
fs.writeFileSync(path.join(PROJECT, 'site', 'index.html'), '<!doctype html><title>Tea</title><link rel="stylesheet" href="style.css"><h1>Tea shop</h1>');
fs.writeFileSync(path.join(PROJECT, 'site', 'style.css'), 'h1 { color: rgb(1, 2, 3); }');
fs.copyFileSync(path.join(ROOT, 'web', 'icons', 'icon-192.png'), path.join(PROJECT, 'logo.png'));
fs.writeFileSync(path.join(PROJECT, 'serve.mjs'), `import http from 'node:http';
http.createServer((q, r) => { r.setHeader('content-type', 'text/html'); r.end('<!doctype html><title>Tea, live</title><h1>Live ' + q.url + '</h1>'); }).listen(${SITE_PORT}, '127.0.0.1');\n`);
const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: PROJECT, stdio: 'pipe' });
git('init', '-q');
git('add', 'README.md');
git('commit', '-qm', 'init');
writeLocal({ claudeHome: CLAUDE_HOME, agyHome: path.join(HERE, 'agy-home'), folder: PROJECT });
fs.writeFileSync(path.join(HERE, 'claude.json'), JSON.stringify({ projects: { [PROJECT.replace(/\\/g, '/')]: { hasTrustDialogAccepted: true } } }));
fs.writeFileSync(path.join(HERE, 'codex-home', 'config.toml'), `[projects.'${PROJECT}']\ntrust_level = "trusted"\n`);
const registry = http.createServer((_, res) => res.end(JSON.stringify({ latest: '0.2.0', stable: '0.2.0' })));
await new Promise((r) => registry.listen(0, '127.0.0.1', r));
fs.writeFileSync(
  path.join(HERE, 'config.json'),
  JSON.stringify({
    phonePort: PHONE_PORT, adminPort: ADMIN_PORT, pagesPort: PAGES_PORT, pagesUrl: PAGES, tray: false, pollIntervalMs: 2000,
    updateRegistry: `http://127.0.0.1:${registry.address().port}`, selfUpdate: { feed: '', keys: [] },
    paths: { data: path.join(HERE, 'data'), claudeHome: CLAUDE_HOME, claudeJson: path.join(HERE, 'claude.json'), claudeAppData: path.join(HERE, 'claude-appdata'), codexHome: path.join(HERE, 'codex-home'), agyHome: path.join(HERE, 'agy-home'), tailscale: path.join(HERE, 'no-tailscale') },
    agents: { codex: { command: path.join(HERE, 'fake-codex.mjs') }, claude: { command: path.join(ROOT, 'test', 'fixtures', 'fake-claude.mjs') }, antigravity: { enabled: false, command: path.join(ROOT, 'test', 'fixtures', 'fake-agy.mjs') }, opencode: { enabled: false } },
  }),
);

const mine = [];
const DESKTOP = path.join(HERE, 'desktop.json');
const env = { ...process.env, FAKE_CLAUDE_VERSION: '2.1.999', FAKE_CLAUDE_DESKTOP: DESKTOP, FAKE_CODEX_STATE: path.join(HERE, 'codex-version.txt'), FAKE_CODEX_FOLDER: PROJECT, AGENT_MONITOR_CONFIG: path.join(HERE, 'config.json'), ...(EXE ? { LOCALAPPDATA: path.join(HERE, 'localappdata') } : {}) };
const app = EXE
  ? spawn(EXE, ['--foreground'], { cwd: path.dirname(EXE), env, stdio: ['ignore', 'pipe', 'pipe'] })
  : spawn(process.execPath, [path.join(ROOT, 'src', 'main.ts'), '--foreground'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
for (const s of [app.stdout, app.stderr]) s.on('data', (d) => fs.appendFileSync(path.join(HERE, 'console.txt'), d));
async function api(method, p, body, base = ADMIN, headers = {}) {
  const r = await fetch(`${base}${p}`, { method, headers: { 'Content-Type': 'application/json', 'X-Agent-Client': 'e2e', ...headers }, body: body ? JSON.stringify(body) : undefined }).catch(() => undefined);
  return r && { status: r.status, json: await r.json().catch(() => ({})) };
}

/** What both pages can do. `t` puts a text of the page into the language of this run. */
function drive(page, name) {
  const q = JSON.stringify;
  const self = {
    page,
    t: (s) => page.evaluate(`import('/i18n/index.js').then((m) => (m.tr(${q(s)}) === ${q(s)} ? m.fromPC(${q(s)}) : m.tr(${q(s)})))`),
    has: (sel) => page.evaluate(`!!document.querySelector(${q(sel)})`),
    text: (sel = 'body') => page.evaluate(`document.querySelector(${q(sel)})?.innerText ?? ''`),
    click: (sel) => page.evaluate(`(() => { const e = document.querySelector(${q(sel)}); if (!e) throw new Error('no ' + ${q(sel)}); e.click(); return true; })()`),
    type: (sel, text) => page.evaluate(`(() => { const e = document.querySelector(${q(sel)}); e.value = ${q(text)}; e.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`),
    see: (sel, ms = 15000) => page.waitFor(`!!document.querySelector(${q(sel)})`, ms).then(() => true, () => false),
    shows: async (text, sel = 'body', ms = 15000) => page.waitFor(`document.querySelector(${q(sel)})?.innerText.includes(${q(await self.t(text))})`, ms).then(() => true, () => false),
    wide: () => page.evaluate(`document.documentElement.scrollWidth > innerWidth + 1 ? document.documentElement.scrollWidth : 0`),
    shot: async (what) => {
      if (!SHOTS) return;
      fs.mkdirSync(SHOTS, { recursive: true });
      await sleep(250);
      fs.writeFileSync(path.join(SHOTS, `${name}-${what}.png`), Buffer.from((await page.page('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
    },
  };
  return self;
}

let browser;
try {
  step(EXE ? 'the packaged app, the PC’s page and a paired phone' : 'the app, the PC’s page and a paired phone');
  await Promise.all([startEdge(), until(async () => (await api('GET', '/api/ws/bootstrap'))?.status === 200, 40000)]);
  const claudeVersion = await until(async () => (await api('GET', '/api/state')).json.agents?.find((a) => a.id === 'claude')?.version);
  if (claudeVersion !== '2.1.999') throw new Error(`SAFETY STOP: Claude Code ${claudeVersion} is not the stand-in`);
  const code = (await api('POST', '/api/admin/pairing')).json.code;
  const token = (await api('POST', '/api/pair', { code, name: 'Self-test phone' }, PHONE)).json.token;
  const auth = { Authorization: `Bearer ${token}` };
  const profiles = (await api('GET', '/api/ws/bootstrap')).json.profiles;
  await api('PATCH', `/api/ws/profiles/${profiles.find((p) => p.providerId === 'claude-code').id}`, { settings: { allowHeadless: true }, confirm: true });
  // A session of the Claude app: a program that waits, and Claude's own note about it.
  const inClaudeApp = (sessionId, name, more = {}) => {
    const session = spawn(FAKE, ['--input-format', 'stream-json'], { cwd: PROJECT, stdio: 'ignore', windowsHide: true });
    mine.push(session);
    const started = execFileSync('powershell.exe', ['-NoProfile', '-Command', `(Get-Process -Id ${session.pid}).StartTime.ToFileTimeUtc()`], { encoding: 'utf8' }).trim();
    const record = path.join(CLAUDE_HOME, 'sessions', `${session.pid}.json`);
    const say = (status) => fs.writeFileSync(record, JSON.stringify({ pid: session.pid, sessionId, cwd: PROJECT, startedAt: Date.now(), procStart: started, kind: 'interactive', entrypoint: 'claude-desktop', name, status, updatedAt: Date.now(), statusUpdatedAt: Date.now(), ...more }));
    say('idle');
    return { say, close: () => (session.kill(), fs.rmSync(record, { force: true })) };
  };
  inClaudeApp(CLAUDE_ID, 'Dark theme');
  mine.push(spawn(process.execPath, ['serve.mjs'], { cwd: PROJECT, stdio: 'ignore', windowsHide: true }));

  browser = await connectBrowser();
  const pcPage = await openPage(browser, 'about:blank', { own: true });
  const phonePage = await openPage(browser, 'about:blank', { own: true });
  await pcPage.page('Emulation.setDeviceMetricsOverride', { width: 1100, height: 900, deviceScaleFactor: 1, mobile: false });
  await phonePage.page('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 1, mobile: false });
  const pc = drive(pcPage, 'pc');
  const phone = drive(phonePage, 'phone');
  for (const [p, base, more] of [[pcPage, ADMIN, ''], [phonePage, PHONE, `localStorage.setItem('agentMonitor.token', ${JSON.stringify(token)}),`]]) {
    await p.navigate(`${base}/`);
    await p.evaluate(`${more} localStorage.setItem('ws.surface', 'monitor'), localStorage.setItem('ws.language', ${JSON.stringify(LANG)}), true`);
    await p.reload();
    await p.waitFor(`!!document.querySelector('[data-act=tab]')`);
  }
  // Sessions that run on this PC for real are listed too: only this one is ever touched.
  const card = `.card [data-act=open][data-key="claude:${CLAUDE_ID}"]`;
  const copy = `.card [data-act=take-over][data-key="claude:${CLAUDE_ID}"]`;
  check('the phone lists the session of the Claude app', await phone.see(card), await phone.text());

  step('before anything is allowed');
  await phone.click(card);
  check('the session says where to turn it on', await phone.shows('You can’t continue it from this phone yet. On the PC, turn on “See files, pages and conversations” for this phone: Monitor → Phone setup → Paired devices.', '#sheet'), await phone.text('#sheet'));
  check('and offers neither files nor a copy', !(await phone.has('#sheet [data-act=take-over]')) && !(await phone.has('#sheet [href^="#files"]')));
  await phone.shot('01-not-allowed');
  await phone.click('#sheet [data-act=close]');
  await phone.click('[data-act=tab][data-tab=agents]');
  await phone.see('#agent-codex [data-act=new]');
  check('no agent can be updated from it', !(await phone.has('[data-action=update]')));
  await phone.click('#agent-codex [data-act=new]');
  await phone.see('#l-folder');
  check('and no folder made', !(await phone.has('[data-act=newf]')));
  await phone.click('#sheet [data-act=close]');

  step('the PC allows it');
  await pc.click('[data-act=tab][data-tab=pc]');
  await pc.see('[data-act=pc-right]');
  check('three switches for the phone, all off', (await pcPage.evaluate(`[...document.querySelectorAll('[data-act=pc-right]')].map((e) => e.checked).join()`)) === 'false,false,false');
  for (const right of ['folders', 'updates', 'files']) {
    await pc.click(`[data-act=pc-right][data-right=${right}]`);
    await until(async () => (await api('GET', '/api/admin/devices')).json[0][right] === true, 5000);
  }
  check('all three are on', (await pcPage.waitFor(`[...document.querySelectorAll('[data-act=pc-right]')].every((e) => e.checked)`, 5000).catch(() => false)) === true);
  await pc.see('#place');
  check('the place for new folders is where the others are', (await pcPage.evaluate(`document.querySelector('#place').placeholder`)) === PROJECTS, await pcPage.evaluate(`document.querySelector('#place').placeholder`));
  await pcPage.evaluate(`document.querySelector('#place-form').scrollIntoView({ block: 'end' }), true`);
  await pc.shot('02-rights');
  await pc.type('#place', path.join(HERE, 'data'));
  await pc.click('#place-form button');
  await sleep(600);
  check('Agent Monitor’s own folder is refused', !(await api('GET', '/api/state')).json.agent.settings.newFoldersIn);
  await pc.type('#place', PROJECTS);
  await pc.click('#place-form button');
  check('another place is kept', await until(async () => (await api('GET', '/api/state')).json.agent.settings.newFoldersIn === PROJECTS, 5000));

  step('a new folder');
  // The phone was not reloaded: it learned what it may do by itself.
  await phone.see('[data-action=update]');
  await phone.click('#agent-codex [data-act=new]');
  check('the phone offers it without being opened again', await phone.see('[data-act=newf]'), await phone.text('#sheet'));
  await phone.click('[data-act=newf]');
  await phone.type('#newf-name', '..\\..\\evil');
  await phone.click('[data-act=newf-go]');
  check('a path is not a name', (await phone.shows('That name can’t be used for a folder. Letters, numbers, spaces, - and _ are fine.')) || !fs.existsSync(path.join(HERE, 'evil')));
  await phone.type('#newf-name', 'Tea blog');
  await phone.shot('03-new-folder');
  await phone.click('[data-act=newf-go]');
  check('it is made on the PC', await until(() => fs.existsSync(path.join(PROJECTS, 'Tea blog')), 5000));
  check('and chosen', await phonePage.waitFor(`document.querySelector('#l-folder')?.value === ${JSON.stringify(path.join(PROJECTS, 'Tea blog'))}`, 5000).catch(() => false), await phonePage.evaluate(`document.querySelector('#l-folder')?.value`));
  await phone.click('#sheet [data-act=close]');

  step('updating an agent');
  await api('POST', '/api/agents/refresh', {});
  check('the phone sees that Codex has a new version', await phonePage.waitFor(`/0\\.2\\.0/.test(document.querySelector('#agent-codex [data-action=update]')?.innerText ?? '')`, 20000).catch(() => false), await phone.text('#agent-codex'));
  await phone.click('#agent-codex [data-action=update]');
  check('it asks first', await phone.see('#sheet [data-act=confirm]'), await phone.text('#sheet'));
  await phone.shot('04-update');
  await phone.click('#sheet [data-act=confirm]');
  check('and updates it', await until(async () => (await api('GET', '/api/state')).json.agents.find((a) => a.id === 'codex').version === '0.2.0', 30000), JSON.stringify((await api('GET', '/api/state')).json.agents.find((a) => a.id === 'codex').update));

  step('going on with a session of the Claude app');
  await phone.click('[data-act=tab][data-tab=sessions]');
  await phone.see(card);
  check('the card offers it', await phone.see(copy), await phone.text('#main'));
  await phone.shot('05-session');
  await phone.click(copy);
  check('it says what happens first', await phone.shows('A copy with the whole conversation opens in the workspace, and you go on there, in the same folder. The original stays as it is: what you write in the copy does not show up in it.', '#sheet'));
  await phone.shot('06-continue');
  await phone.click('#sheet [data-act=confirm]');
  check('the conversation opens in the workspace', await phonePage.waitFor(`!document.body.classList.contains('v-monitor') && /print view works too/.test(document.querySelector('#ws-msgs')?.innerText ?? '')`, 20000).catch(() => false), await phone.text());
  await phone.shot('07-copy');
  await phone.type('#ws-input', 'recall please');
  await phone.click('#ws-composer button[type=submit]');
  check('Claude Code goes on from there, in a session of its own', await phonePage.waitFor(`${JSON.stringify(CLAUDE_ID)} && new RegExp(${JSON.stringify(CLAUDE_ID)}).test([...document.querySelectorAll('#ws-msgs .ws-msg')].at(-1)?.innerText ?? '')`, 20000).catch(() => false), await phone.text('#ws-msgs'));

  step('back to the Claude app, and here again');
  const mineNow = async () => {
    const c = (await api('GET', '/api/ws/conversations')).json.conversations.find((x) => x.source === `import:claude-code:${CLAUDE_ID}`);
    return { id: c.id, ...(await api('GET', `/api/ws/conversations/${c.id}`)).json };
  };
  // Its reply can still be on the way to its end: until then there is only a note to wait.
  check('the reply ends', await phonePage.waitFor(`!document.querySelector('[data-w=stop]')`, 15000).catch(() => false));
  const { id: convId, sessions } = await mineNow();
  const native = sessions.at(-1).nativeSessionId;
  const button = '#ws-msgs .ws-msg-actions [data-w=claude-app]';
  check('below the reply is a button that sends it there', (await phone.see(button)) && (await phonePage.evaluate(`document.querySelector(${JSON.stringify(button)}).offsetHeight >= 24 && document.querySelectorAll(${JSON.stringify(button)}).length === 1`)), await phone.text('#ws-msgs'));
  await phonePage.evaluate(`document.querySelector(${JSON.stringify(button)}).scrollIntoView({ block: 'end' }), true`);
  await phone.shot('07a-button');
  await phone.click('[data-w=menu]');
  check('so does the menu', await phone.see('#ws-modal [data-w=claude-app]'), await phone.text('#ws-modal'));
  await phone.shot('07b-menu');
  await phone.click('#ws-modal [data-w=modal-close]');
  await phone.click(button);
  const opened = await until(() => fs.existsSync(DESKTOP) && JSON.parse(fs.readFileSync(DESKTOP, 'utf8') || 'null'), 20000);
  check('Claude Code opens this session in the app, in its folder', opened?.args.join(' ') === `--desktop --resume ${native}` && opened.cwd.toLowerCase() === PROJECT.toLowerCase(), JSON.stringify(opened));
  check('the conversation says so', await phone.shows('Sent to the Claude app on the PC. What you write there also appears here. What you write here from now on is only there after you send it again.', '#ws-msgs'), await phone.text('#ws-msgs'));
  check('and the button is gone', await phonePage.waitFor(`!document.querySelector(${JSON.stringify(button)})`, 5000).catch(() => false));
  const there = inClaudeApp(native, 'Dark theme', { bridgeSessionId: 'session_01E2E' });
  const own = `.card [data-act=take-over][data-key="claude:${native}"]`;
  await pc.click('[data-act=tab][data-tab=sessions]');
  check('the PC’s page links to the app', await pc.see('.card a[href*="session_01E2E"]', 20000), await pc.text('#main'));
  await pc.click('[data-act=tab][data-tab=pc]');
  const transcript = path.join(CLAUDE_HOME, 'projects', PROJECT.replace(/[^a-zA-Z0-9]/g, '-'), `${native}.jsonl`);
  const lines = [['user', 'Written in the app'], ['assistant', 'Answered in the app']].map(([role, text], i) => JSON.stringify({ type: role, uuid: `e2e${i}`, parentUuid: i ? 'e2e0' : null, cwd: PROJECT, sessionId: native, timestamp: new Date().toISOString(), message: { role, content: [{ type: 'text', text }] } }));
  there.say('busy');
  await sleep(2500);
  fs.appendFileSync(transcript, `${lines.join('\n')}\n`);
  there.say('idle');
  check('what is written in the app appears on the phone by itself', await phonePage.waitFor(`/Written in the app[\\s\\S]*Answered in the app/.test(document.querySelector('#ws-msgs')?.innerText ?? '')`, 20000).catch(() => false), await phone.text('#ws-msgs'));
  await phone.shot('07c-from-the-app');
  await phonePage.evaluate(`location.hash = 'monitor', true`);
  await phone.click('[data-act=tab][data-tab=sessions]');
  check('on the phone the way back into the workspace comes first', (await phone.see(own)) && !(await phone.has('.card a[href*="session_01E2E"]')), await phone.text('#main'));
  check('the list fits the phone', (await phone.wide()) === 0, await phone.wide());
  await phone.shot('07d-sessions');
  await phone.click(own);
  check('it opens the same conversation, not a copy', (await phonePage.waitFor(`!document.body.classList.contains('v-monitor') && /Answered in the app/.test(document.querySelector('#ws-msgs')?.innerText ?? '')`, 20000).catch(() => false)) && (await api('GET', '/api/ws/conversations')).json.conversations.length === 1);
  await phone.type('#ws-input', 'recall please');
  await phone.click('#ws-composer button[type=submit]');
  check('while the app has it open, the phone asks before it makes a copy', await phone.shows('Go on in a copy?', '#ws-modal'), await phone.text('#ws-modal'));
  await phone.shot('07e-ask-copy');
  await phone.click('#ws-modal [data-w=modal-close]');
  check('Cancel sends nothing and keeps the text', (await phonePage.evaluate(`document.querySelector('#ws-input').value`)) === 'recall please' && (await mineNow()).sessions.at(-1).nativeSessionId === native && !(await mineNow()).running);
  await phone.click('#ws-composer button[type=submit]');
  await phone.see('#ws-modal [data-w=modal-ok]');
  await phone.click('#ws-modal [data-w=modal-ok]');
  check('after a yes it goes on in a copy and says so', (await phone.shows('This conversation is open in Claude Code outside this workspace, so it goes on here in a copy. What you write here is only there after you send it again.', '#ws-msgs')) && (await until(async () => (await mineNow()).sessions.at(-1).nativeSessionId !== native, 15000)));
  await until(async () => !(await mineNow()).running, 15000);
  there.close();

  step('the PC was updated while the page was open');
  const version = await phonePage.evaluate(`document.querySelector('meta[name=agent-monitor]').content`);
  check('the page knows its version', version === (await api('GET', '/api/state')).json.agent.version, version);
  // As a page from before the update; it hears from the PC again when the connection comes back.
  const old = async (p) => {
    await p.evaluate(`window.before = 1, sessionStorage.removeItem('agentMonitor.renewed'), document.querySelector('meta[name=agent-monitor]').content = '0.0.1', dispatchEvent(new Event('online')), true`);
  };
  await phonePage.waitFor(`!document.querySelector('[data-w=stop]')`, 15000).catch(() => undefined);
  await phone.click('[data-w=menu]');
  await phone.type('#ws-input', 'half a thought');
  await old(phonePage);
  await sleep(6000);
  check('it waits while something is open', await phonePage.evaluate(`window.before === 1`));
  await phone.click('#ws-modal [data-w=modal-close]');
  check('then it loads itself again', await phonePage.waitFor(`window.before === undefined && document.querySelector('meta[name=agent-monitor]')?.content === ${JSON.stringify(version)}`, 15000).catch(() => false));
  check('in the same conversation, with the text that was being written', await phonePage.waitFor(`document.querySelector('#ws-input')?.value === 'half a thought' && /Answered in the app/.test(document.querySelector('#ws-msgs')?.innerText ?? '')`, 15000).catch(() => false), await phone.text());
  check('and says so', (await phone.text('#ws-toast')).includes(version), await phone.text('#ws-toast'));
  await phone.shot('07g-renewed');
  await phonePage.evaluate(`window.before = 1, true`);
  await sleep(3000);
  check('once', await phonePage.evaluate(`window.before === 1`));
  await phone.type('#ws-input', '');
  await old(pcPage);
  check('the PC’s own page does the same', await pcPage.waitFor(`window.before === undefined && !!document.querySelector('[data-act=tab]')`, 15000).catch(() => false));
  await pc.click('[data-act=tab][data-tab=pc]');
  await pc.see('[data-act=pc-right]');

  step('a new conversation from the monitor');
  await phonePage.evaluate(`location.hash = 'monitor', true`);
  await phone.see('a[href="#new=agent"]');
  await phone.click('[data-act=tab][data-tab=agents]');
  await phone.see('#agent-claude a[href="#new=claude"]');
  await phone.shot('07e-agents');
  check('the agents fit the phone', (await phone.wide()) === 0, await phone.wide());
  await phone.click('#agent-claude a[href="#new=claude"]');
  const form = `(() => { const v = (n) => document.querySelector('input[name=' + n + ']:checked'); return [v('ws-new-profile')?.getAttribute('aria-label'), v('ws-new-mode')?.value, !!document.querySelector('#ws-new-folder option[value]:not([value=""])')].join('|'); })()`;
  check('it starts in the workspace, with that agent in a folder', await phonePage.waitFor(`/^Claude.*\\|agent\\|true$/.test(${form})`, 15000).catch(() => false), await phonePage.evaluate(form));
  await phone.shot('07f-new');
  await phonePage.evaluate(`location.hash = 'c=${convId}', true`);
  await phonePage.waitFor(`/Answered in the app/.test(document.querySelector('#ws-msgs')?.innerText ?? '')`, 15000).catch(() => undefined);

  step('files');
  await phone.click('[data-w=menu]');
  await phone.see('[data-w=files-here]');
  await phone.click('[data-w=files-here]');
  check('from the conversation to the files of its folder', await phone.see(`[data-w=files-read][data-path$="README.md"]`), await phone.text('#ws-main'));
  check('what holds passwords is only named', /\.env/.test(await phone.text('#ws-files')) && !(await phone.has('[data-path$=".env"]')));
  check('the list fits the phone', (await phone.wide()) === 0, await phone.wide());
  await phone.shot('08-list');
  await phone.click('[data-w=files-read][data-path$="README.md"]');
  check('a Markdown file is shown with its headings, and nothing in it runs', (await phonePage.waitFor(`document.querySelector('#ws-files .md strong')?.innerText === 'tea'`, 5000).catch(() => false)) && !(await phonePage.evaluate(`window.bad`)));
  await phone.shot('09-markdown');
  await phone.click('[data-w=files-source]');
  check('or as it is written', /\*\*tea\*\*/.test(await phone.text('#ws-files pre')));
  await phone.click('.ws-fbar [data-w=files-open]');
  await phone.see('[data-w=files-read][data-path$="prices.js"]');
  await phone.click('[data-w=files-read][data-path$="prices.js"]');
  await phone.see('#ws-files pre');
  const source = await phone.text('#ws-files');
  check('a key in a file is hidden', /const tea = 4/.test(source) && !/sk-ant-api03-x/.test(source) && (await phone.shows('What looks like keys or passwords is hidden in this view.')), source);
  await phone.click('.ws-fbar [data-w=files-open]');
  await phone.see('[data-w=files-read][data-path$="logo.png"]');
  await phone.click('[data-w=files-read][data-path$="logo.png"]');
  check('a picture is shown', await phonePage.waitFor(`document.querySelector('.ws-fimg')?.naturalWidth === 192`, 5000).catch(() => false));
  await phone.shot('10-picture');

  step('web pages');
  /** Follows the link in the dialog, in a tab of its own like the phone's browser would. */
  const visit = async () => {
    await phone.see('a[data-w=page-opened]');
    const link = await phonePage.evaluate(`document.querySelector('a[data-w=page-opened]')?.href`);
    const tab = await openPage(browser, 'about:blank', { own: true });
    await tab.page('Page.navigate', { url: link });
    await tab.waitFor(`document.readyState === 'complete' && !!document.querySelector('h1')`, 10000).catch(() => undefined);
    return { tab, link, title: await tab.evaluate(`document.querySelector('h1')?.innerText`) };
  };
  await phone.click('.ws-fbar [data-w=files-open]');
  await phone.see('[data-w=files-open][data-path$="site"]');
  await phone.click('[data-w=files-open][data-path$="site"]');
  await phone.see('[data-w=files-read][data-path$="index.html"]');
  await phone.click('[data-w=files-read][data-path$="index.html"]');
  await phone.see('#ws-files [data-w=page-open]:not([data-port])');
  await phone.shot('11-html');
  await phone.click('#ws-files [data-w=page-open]:not([data-port])');
  await phone.see('a[data-w=page-opened]');
  await phone.shot('12-link');
  const still = await visit();
  check('an HTML file opens as a page, with its style', still.title === 'Tea shop' && (await still.tab.evaluate(`getComputedStyle(document.querySelector('h1')).color`)) === 'rgb(1, 2, 3)', `${still.title} ${await still.tab.evaluate('location.href')}`);
  check('the link does not work twice', (await fetch(still.link)).status === 403);
  await phone.click('[data-w=modal-close]');
  await phonePage.evaluate(`location.hash = 'files', true`);
  await phone.click('.ws-nav[data-view=files]');
  check('a page that runs on the PC is found', await phone.see(`[data-w=page-open][data-port="${SITE_PORT}"]`, 20000), await phone.text('#ws-files'));
  check('Agent Monitor itself is not one of them', !(await phone.has(`[data-port="${PHONE_PORT}"],[data-port="${ADMIN_PORT}"],[data-port="${PAGES_PORT}"]`)));
  await phone.shot('13-start');
  await phone.click(`[data-w=page-open][data-port="${SITE_PORT}"]`);
  const live = await visit();
  check('and opens', live.title === 'Live /', live.title);
  await live.tab.page('Page.navigate', { url: `${PAGES}/cart?x=1` });
  check('also its other addresses', await live.tab.waitFor(`document.querySelector('h1')?.innerText === 'Live /cart?x=1'`, 5000).catch(() => false));
  await phone.click('[data-w=modal-close]');

  step('the agents’ earlier conversations');
  await phone.click('.ws-nav[data-view=import]');
  check('the phone can choose from them', await phone.see('#ws-local-list input[type=checkbox]'), await phone.text('#ws-main'));
  check('but not send an export file', !(await phone.has('#ws-main input[type=file]')));
  await phonePage.reload();
  check('the page is the same after opening it again', await phone.see('#ws-local-list input[type=checkbox]'), await phone.text('#ws-main'));

  step('a new folder in the workspace');
  await phone.click('.ws-side [data-w=new]').catch(() => phone.click('[data-w=new]'));
  await phonePage.waitFor(`!!document.querySelector('input[name=ws-new-mode]')`, 10000).catch(() => undefined);
  await phonePage.evaluate(`(() => { const e = document.querySelector('input[name=ws-new-mode][value=agent]'); e.click(); return true; })()`);
  check('the new conversation offers it', await phone.see('#ws-main [data-w=newf]'), await phone.text('#ws-main'));
  await phone.click('[data-w=newf]');
  await phone.type('#ws-newf-name', 'Tea news');
  await phone.shot('14-new-conversation');
  await phone.click('[data-w=newf-go]');
  check('and makes and chooses it', (await until(() => fs.existsSync(path.join(PROJECTS, 'Tea news')), 5000)) && (await phonePage.waitFor(`document.querySelector('#ws-new-folder')?.value === ${JSON.stringify(path.join(PROJECTS, 'Tea news'))}`, 5000).catch(() => false)), await phonePage.evaluate(`document.querySelector('#ws-new-folder')?.value`));
  check('the page fits the phone', (await phone.wide()) === 0, await phone.wide());

  step('the PC takes it back');
  await phone.click('.ws-nav[data-view=files]');
  await phone.see('#ws-files');
  for (const right of ['folders', 'updates', 'files']) {
    await pc.click(`[data-act=pc-right][data-right=${right}]`);
    await until(async () => !(await api('GET', '/api/admin/devices')).json[0][right], 5000);
  }
  check('the phone leaves the files by itself', await phonePage.waitFor(`!document.querySelector('#ws-files') && !document.querySelector('.ws-nav[data-view=files]')`, 10000).catch(() => false), await phone.text('#ws-side'));
  await live.tab.page('Page.navigate', { url: `${PAGES}/` });
  check('the page it had open is closed', await live.tab.waitFor(`!/Live/.test(document.querySelector('h1')?.innerText ?? 'Live')`, 5000).catch(() => false), await live.tab.evaluate(`document.body.innerText`));
  const refused = await Promise.all([['GET', '/api/files/folders'], ['GET', '/api/pages'], ['POST', '/api/new-folder'], ['GET', '/api/update'], ['POST', '/api/ws/continue']].map(([m, p]) => api(m, p, m === 'POST' ? { name: 'x', agent: 'claude', id: CLAUDE_ID } : undefined, PHONE, auth)));
  check('and every request is refused', refused.every((r) => r.status === 403), refused.map((r) => r.status).join());

  const errors = [...pcPage.consoleErrors, ...phonePage.consoleErrors];
  check('no errors in the page consoles', errors.length === 0, errors.join(' ; '));
} catch (e) {
  check(`unexpected failure: ${e.stack}`, false);
} finally {
  registry.close();
  browser?.close();
  await stopEdge();
  await api('POST', '/api/admin/shutdown');
  if (!(await until(() => app.exitCode !== null, 10000))) app.kill();
  for (const p of mine) p.kill();
}
const logFile = path.join(HERE, 'data', 'agent.log');
const errors = (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '').split('\n').filter((l) => / ERROR /.test(l));
check('no errors in the app log', errors.length === 0, errors.join(' | '));
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed${failed.length ? `; FAILED: ${failed.map((f) => f.name).join('; ')}` : ''}`);
process.exit(failed.length ? 1 : 0);
