// Test of the app's own window (helper/AppWindow.cs): the real program and Windows' real web view, with stand-in agents,
// its own data folder and ports 17480/17481. It shows a window on the screen for about half a minute.
// `npm run e2e:window` tests the source (it builds bin\window first), `npm run e2e:window:exe` the built
// dist\AgentMonitor.exe, which unpacks into a sandbox and not into the installed copy.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { connectBrowser, DEBUG_PORT, openPage, ownEdge, sleep } from './cdp.mjs';

ownEdge(17496); // the port the web view is debugged on, only in this test

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const EXE = process.argv.includes('--exe') ? path.join(ROOT, 'dist', 'AgentMonitor.exe') : undefined;
const HERE = path.join(os.tmpdir(), 'agent-monitor-window-e2e');
const DATA = path.join(HERE, 'data');
const ADMIN = 'http://127.0.0.1:17481';
const LOCAL = path.join(HERE, 'localappdata');
const LINKS = path.join(HERE, 'links.txt');
const DOWNLOADS = path.join(HERE, 'downloads');
const WINDOW = EXE ? path.join(LOCAL, 'AgentMonitor', 'app', 'window', 'AgentMonitorApp.exe') : path.join(ROOT, 'bin', 'window', 'AgentMonitorApp.exe');
const CONFIG = EXE ? path.join(path.dirname(WINDOW), 'window.json') : path.join(DATA, 'window', 'window.json');
const STATE = path.join(DATA, 'window', 'window.txt');
const results = [];
const check = (name, ok, extra = '') => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? '  PASS' : '  FAIL'}  ${name}${extra ? `  (${String(extra).slice(0, 300)})` : ''}`);
};
const step = (s) => console.log(`\n== ${s}`);
const until = async (fn, ms = 15000) => {
  for (const end = Date.now() + ms; ; await sleep(150)) {
    const v = await fn();
    if (v || Date.now() > end) return v;
  }
};

if (!EXE) execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'window.ts')], { stdio: 'inherit' });
fs.rmSync(HERE, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
fs.mkdirSync(DOWNLOADS, { recursive: true });
fs.mkdirSync(path.join(HERE, 'claude-home', 'sessions'), { recursive: true });
fs.writeFileSync(
  path.join(HERE, 'config.json'),
  JSON.stringify({
    phonePort: 17480,
    adminPort: 17481,
    dryRun: true,
    checkUpdates: false,
    tray: false,
    geminiWeb: true, // hidden by default
    paths: { data: DATA, claudeHome: path.join(HERE, 'claude-home'), claudeAppData: path.join(HERE, 'claude-appdata') },
    agents: { codex: { command: path.join(ROOT, 'test', 'fixtures', 'fake-codex.mjs') }, claude: { enabled: false }, antigravity: { enabled: false }, opencode: { enabled: false } },
  }),
);
const env = {
  ...process.env,
  AGENT_MONITOR_CONFIG: path.join(HERE, 'config.json'),
  AM_WINDOW_LINKS: LINKS,
  WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${DEBUG_PORT} --lang=en-US --accept-lang=en-US`,
  ...(EXE ? { LOCALAPPDATA: LOCAL } : {}),
};
const [program, ...first] = EXE ? [EXE] : [process.execPath, path.join(ROOT, 'src', 'main.ts')];
const logFile = path.join(HERE, 'console.txt');
let app;
const startAgent = () => {
  app = spawn(program, [...first, '--foreground'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  app.stdout.on('data', (d) => fs.appendFileSync(logFile, d));
  app.stderr.on('data', (d) => fs.appendFileSync(logFile, d));
};
const answers = () => fetch(`${ADMIN}/api/whoami`, { signal: AbortSignal.timeout(1500) }).then((r) => r.ok, () => false);
const stopAgent = () => fetch(`${ADMIN}/api/admin/shutdown`, { method: 'POST', headers: { 'X-Agent-Client': 'e2e' } }).catch(() => undefined);
/** Starts the window program; resolves with its exit code and how long it ran. */
const run = (...args) => {
  const started = Date.now();
  // The Start menu gives no arguments: then the packaged window finds its settings next to itself.
  const child = spawn(WINDOW, [...(EXE ? [] : ['--config', CONFIG]), ...args], { env, stdio: 'ignore' });
  child.done = new Promise((resolve) => child.on('exit', (code) => resolve({ code, ms: Date.now() - started })));
  return child;
};
const ended = (child, ms = 12000) => Promise.race([child.done, sleep(ms)]);
const windowTitle = (pid) => execFileSync('powershell.exe', ['-NoProfile', '-Command', `(Get-Process -Id ${pid}).MainWindowTitle`], { encoding: 'utf8' }).trim();
const saved = () => Object.fromEntries(fs.readFileSync(STATE, 'utf8').trim().split(/\r?\n/).map((l) => l.split('=')));
const debugging = () => fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`, { signal: AbortSignal.timeout(1000) }).then((r) => r.json(), () => undefined);
/** Connects to the page in the window once it shows Agent Monitor. */
const attach = async () => {
  if (!(await until(async () => (await debugging())?.some((t) => t.type === 'page' && t.url.startsWith(ADMIN)), 30000))) throw new Error('the window did not show the page');
  const browser = await connectBrowser();
  return { browser, page: await openPage(browser) };
};
const site = http.createServer((req, res) => res.end('<title>elsewhere</title>elsewhere')); // "another site"
await new Promise((r) => site.listen(0, '127.0.0.1', r));
const ELSEWHERE = `http://127.0.0.1:${site.address().port}/`;

let win;
let browser;
try {
  if (await debugging()) throw new Error(`port ${DEBUG_PORT} is in use`);

  step(EXE ? 'the packaged app sets the window up' : 'the app sets the window up');
  startAgent();
  check('the app answers', await until(answers, 40000));
  const config = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
  check('the window knows the address and its own data folder', config.url === ADMIN && path.resolve(config.data) === path.join(DATA, 'window'), JSON.stringify(config));
  if (EXE) check('Microsoft’s license comes with its web view files', fs.existsSync(path.join(path.dirname(WINDOW), 'WebView2-LICENSE.txt')));
  if (EXE) check('and those of Node and the packages inside', /Node\.js v24[\s\S]*web-push/.test(fs.readFileSync(path.join(path.dirname(WINDOW), 'THIRD-PARTY-NOTICES.txt'), 'utf8')));

  step('opening');
  win = run();
  let page;
  ({ browser, page } = await attach());
  await page.waitFor(`!!document.querySelector('#ws-input')`, 20000).catch(async (e) => {
    const shows = await page.evaluate(`({ url: location.href, state: document.readyState, body: document.body?.className, text: document.body?.innerText.slice(0, 300), loaded: performance.getEntriesByType('resource').map((r) => [r.name.replace(location.origin, ''), r.responseStatus, Math.round(r.startTime), Math.round(r.duration)].join(' ')) })`).catch((x) => String(x));
    throw new Error(`${e.message}; it shows ${JSON.stringify(shows)}; ${page.consoleErrors.join(' ; ')}`);
  });
  check('the page is shown in a window of its own', (await until(() => windowTitle(win.pid))) === 'Agent Monitor', windowTitle(win.pid));
  check('it is the PC’s own page, with the PC’s rights', await page.evaluate(`fetch('/api/whoami').then(r => r.json()).then(w => w.admin === true)`));
  check('its web data is kept with Agent Monitor, not in a browser’s profile', fs.existsSync(path.join(DATA, 'window', 'webview', 'EBWebView')));
  await page.evaluate(`(() => { const e = document.querySelector('#ws-input'); e.value = 'Say hello please'; e.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#ws-composer button[type=submit]').click(); return true; })()`);
  check('a conversation works in it', await page.waitFor(`[...document.querySelectorAll('#ws-msgs .ws-msg')].at(-1)?.innerText.includes('Hello from fake Codex')`, 20000).catch(() => false));

  step('links, dialogs and files');
  const clickAt = async (expression) => {
    const { x, y } = await page.evaluate(`(() => { const e = ${expression}; e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    for (const type of ['mousePressed', 'mouseReleased']) await page.page('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
  };
  const links = () => (fs.existsSync(LINKS) ? fs.readFileSync(LINKS, 'utf8').trim().split('\n') : []);
  const pages = async () => (await debugging()).filter((t) => t.type === 'page').map((t) => t.url);
  await page.evaluate(`location.hash = '#accounts', true`);
  await page.waitFor(`!!document.querySelector('.ws-apps a[target=_blank]')`, 8000);
  const official = await page.evaluate(`document.querySelector('.ws-apps a[target=_blank]').href`);
  await clickAt(`document.querySelector('.ws-apps a[target=_blank]')`);
  await until(() => links().length);
  check('a link to another site opens in the default browser', links().length === 1 && links()[0] === official, links().join(' '));
  const link = (href) => page.evaluate(`(() => { document.querySelector('#e2e-link')?.remove(); const a = document.createElement('a'); a.id = 'e2e-link'; a.href = ${JSON.stringify(href)}; a.textContent = 'a test link'; a.style = 'position:fixed;top:60px;left:50%;z-index:99999;background:#fff'; document.body.append(a); return true; })()`);
  await link(ELSEWHERE);
  await clickAt(`document.querySelector('#e2e-link')`);
  await until(() => links().length === 2);
  check('also one that would replace the page', links()[1] === ELSEWHERE && (await page.evaluate('location.origin')) === ADMIN, links().join(' '));
  await link('ms-settings:about');
  await clickAt(`document.querySelector('#e2e-link')`);
  await link('file:///C:/Windows/win.ini');
  await clickAt(`document.querySelector('#e2e-link')`);
  await page.waitFor('!navigator.userActivation.isActive', 8000); // a page may open something in the seconds after a click
  await page.evaluate(`document.querySelector('#e2e-link').remove(), window.open(${JSON.stringify(ELSEWHERE)}), location.href = ${JSON.stringify(ELSEWHERE)}, true`).catch(() => undefined);
  await sleep(700);
  check('other programs, local files and pages nobody clicked are not opened', links().length === 2 && (await pages()).length === 1 && (await pages())[0].startsWith(ADMIN), `${links().join(' ')} | ${(await pages()).join(' ')}`);

  // A question for the Gemini web app: one click copies it and opens Gemini outside. (Nothing is sent there.)
  await page.evaluate(`document.querySelector('[data-w=new]').click(), true`);
  await page.waitFor(`!!document.querySelector('input[name=ws-new-profile][aria-label="Gemini (web)"]')`, 8000);
  await page.evaluate(`document.querySelector('input[name=ws-new-profile][aria-label="Gemini (web)"]').click(), true`);
  await page.evaluate(`(() => { const e = document.querySelector('#ws-input'); e.value = 'A question for Gemini'; e.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#ws-composer button[type=submit]').click(); return true; })()`);
  await page.waitFor(`!!document.querySelector('[data-w=web-open]')`, 10000);
  await page.evaluate(`navigator.clipboard.writeText = async (t) => { window.copied = t; }, true`); // the user's own clipboard stays as it is
  await clickAt(`document.querySelector('[data-w=web-open]')`);
  await until(() => links().length === 3);
  check('the Gemini button opens Gemini in the default browser', links()[2] === 'https://gemini.google.com/app' && (await page.evaluate('window.copied')) === 'A question for Gemini', links().join(' '));
  check('and the answer box is ready for the paste', await page.evaluate(`!!document.activeElement?.dataset.webAnswer`));

  const dialog = new Promise((resolve) => browser.on((m) => m.method === 'Page.javascriptDialogOpening' && resolve(m.params)));
  const answer = page.evaluate(`confirm('Really?')`);
  const asked = await Promise.race([dialog, sleep(5000)]);
  await page.page('Page.handleJavaScriptDialog', { accept: true }).catch(() => undefined);
  check('questions the page asks are shown', asked?.message === 'Really?' && (await answer) === true);
  await browser.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: DOWNLOADS }).catch(() => page.page('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: DOWNLOADS }));
  await page.evaluate(`(() => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(['exported'])); a.download = 'export.md'; a.click(); return true; })()`);
  check('an export is saved as a file', await until(() => fs.existsSync(path.join(DOWNLOADS, 'export.md')) && fs.readFileSync(path.join(DOWNLOADS, 'export.md'), 'utf8') === 'exported', 8000), fs.readdirSync(DOWNLOADS).join(' '));
  check('camera, microphone and location stay off', await page.evaluate(`navigator.permissions.query({ name: 'geolocation' }).then(() => new Promise(r => navigator.geolocation.getCurrentPosition(() => r(false), (e) => r(e.code === 1), { timeout: 4000 })))`));

  step('opening it again');
  const again = run('--page', '#pc');
  const second = await ended(again);
  check('a second start hands over to the open window and ends', second?.code === 0 && win.exitCode === null, JSON.stringify(second));
  check('which goes to the page that was asked for', await page.waitFor(`document.body.classList.contains('v-monitor') && /Phone setup/.test(document.querySelector('#hdr')?.innerText ?? '')`, 8000).catch(() => false), await page.evaluate(`document.querySelector('#hdr')?.innerText`));
  await ended(run('--page', `#x');document.title='changed'//`));
  await sleep(300);
  check('anything that is not a page of the app is ignored', (await page.evaluate('document.title')) === 'Agent Monitor' && (await page.evaluate('location.hash')) === '');
  check('there is still one window', (await pages()).length === 1);

  step('closing, and coming back the same');
  await page.evaluate(`location.hash = '#settings', true`);
  await page.waitFor(`!!document.querySelector('input[name=ws-theme][value=dark]')`);
  await page.evaluate(`document.querySelector('input[name=ws-theme][value=dark]').click(), true`);
  await page.waitFor(`document.documentElement.getAttribute('data-theme') === 'dark'`);
  // In Chinese, until it is open again below.
  const pick = async (lang) => {
    await page.evaluate(`location.hash = '#settings', true`);
    await page.waitFor(`!!document.querySelector('input[name=ws-language][value=${lang}]')`);
    await page.evaluate(`setTimeout(() => document.querySelector('input[name=ws-language][value=${lang}]').click(), 50), true`);
    await page.waitFor(`document.documentElement.lang.startsWith('${lang.slice(0, 2)}') && !!document.querySelector('#ws-side .ws-side-nav')`, 20000);
  };
  const tip = () => fetch(`${ADMIN}/api/summary`).then((r) => r.json()).then((s) => s.texts.tip);
  await pick('zh-TW');
  await page.evaluate(`location.hash = '#accounts', true`);
  check('the page is in Chinese', await page.waitFor(`/代理與帳號/.test(document.querySelector('#ws-main')?.innerText) && /工作區/.test(document.querySelector('#ws-side')?.innerText)`));
  const left = await page.evaluate(`import('/i18n/index.js').then((m) => [...m.missing].filter((t) => !/^(Fake |ChatGPT |Claude (Pro|Max))/.test(t)))`);
  check('nothing on it is left without a translation', left.length === 0, left.join(' | '));
  check('the tray icon follows', /執行中/.test(await until(async () => /執行中/.test(await tip()) && tip())), await tip());
  check('no errors in the page console', page.consoleErrors.length === 0, page.consoleErrors.join(' ; '));
  await sleep(300);
  browser.close();
  const closing = await ended(run('--close'));
  check('it closes when asked, and is gone by then', closing?.code === 0 && win.exitCode === 0, JSON.stringify(closing));
  check('the app keeps running without it', await answers());
  check('it remembers its size and that the page is dark', saved().theme === 'dark' && Number(saved().w) > 300, JSON.stringify(saved()));
  check('and that it is in Chinese, for its own messages', saved().lang === 'zh-TW', JSON.stringify(saved()));
  check('closing it when it is not open does nothing', (await ended(run('--close')))?.code === 0);
  fs.writeFileSync(STATE, fs.readFileSync(STATE, 'utf8').replace(/^w=.*$/m, 'w=1000').replace(/^h=.*$/m, 'h=700'));
  await until(async () => !(await debugging()));
  win = run();
  ({ browser, page } = await attach());
  await page.waitFor(`!!document.querySelector('#ws-side .ws-side-nav')`, 20000); // the page's script has run
  const size = await page.evaluate(`({ w: Math.round(innerWidth * devicePixelRatio), inner: innerWidth, outer: outerWidth, ratio: devicePixelRatio, dark: document.documentElement.getAttribute('data-theme') })`);
  check('it opens in that size, with the page’s settings', size.w > 940 && size.w <= 1000 && size.dark === 'dark', JSON.stringify(size));
  check('and in Chinese', await page.evaluate(`document.documentElement.lang === 'zh-Hant-TW' && /工作區/.test(document.querySelector('#ws-side').textContent)`)); // hidden in a window this narrow
  await pick('en');
  check('English again when that is picked', (await page.waitFor(`/Workspace/.test(document.querySelector('#ws-side')?.textContent)`)) && /running/.test((await until(async () => /running/.test(await tip()) && tip())) || ''), await tip());
  browser.close();

  step('with the app stopped');
  await stopAgent();
  check('stopping the app closes its window', !!(await ended(win)) && !!(await until(() => app.exitCode !== null)), `${win.exitCode} ${app.exitCode}`);
  // The window starts the installed program; here that is a copy in the sandbox, or from source a script that starts it.
  let agent = path.join(HERE, 'start agent.cmd');
  if (EXE) {
    agent = path.join(LOCAL, 'Programs', 'AgentMonitor', 'AgentMonitor.exe');
    fs.mkdirSync(path.dirname(agent), { recursive: true });
    fs.copyFileSync(EXE, agent);
  } else fs.writeFileSync(agent, `@"${process.execPath}" "${path.join(ROOT, 'src', 'main.ts')}" %1\r\n`);
  fs.writeFileSync(CONFIG, JSON.stringify({ ...config, agent }));
  await until(async () => !(await debugging()));
  win = run();
  ({ browser, page } = await attach());
  check('opening the window starts it again', (await answers()) && (await page.waitFor(`!!document.querySelector('#ws-side .ws-side-nav')`, 20000)));
  browser.close();
  await stopAgent();
  await ended(win);
  check('and it closes with it', win.exitCode === 0, String(win.exitCode));
} catch (e) {
  check(`unexpected failure: ${e.message}`, false);
} finally {
  site.close();
  try {
    browser?.close();
  } catch {}
  await stopAgent();
  if (fs.existsSync(WINDOW) && fs.existsSync(CONFIG)) await ended(run('--close'));
  await until(async () => !(await answers()));
  if (app && app.exitCode === null) app.kill();
}
const agentLog = path.join(DATA, 'agent.log');
const errors = (fs.existsSync(agentLog) ? fs.readFileSync(agentLog, 'utf8') : '').split('\n').filter((l) => / (ERROR|WARN) /.test(l));
check('no errors in the app log', errors.length === 0, errors.join(' | '));
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed${failed.length ? `; FAILED: ${failed.map((f) => f.name).join('; ')}` : ''}`);
process.exitCode = failed.length ? 1 : 0;
