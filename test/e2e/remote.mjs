// Browser test of Claude Code's always-on remote control: a paired phone (headless Edge) turns it on for a folder, it
// comes back after it ended, outlives Agent Monitor, and is turned off again. claude.exe is a stand-in (FakeClaude.cs)
// with a ~/.claude of its own; ports 17444/17445. Nothing reaches a real account. Under a minute.
// `npm run e2e:remote` tests the source, `npm run e2e:remote:exe` the built dist\AgentMonitor.exe. `--shots <folder>`
// also saves pictures.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { connectBrowser, openPage, ownEdge, sleep, startEdge, stopEdge } from './cdp.mjs';

ownEdge(17495);

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const EXE = process.argv.includes('--exe') ? path.join(ROOT, 'dist', 'AgentMonitor.exe') : undefined;
if (EXE && !fs.existsSync(EXE)) throw new Error(`${EXE} not found. Build it first: npm run build`);
const SHOTS = process.argv.includes('--shots') ? process.argv[process.argv.indexOf('--shots') + 1] : undefined;
const HERE = path.join(os.tmpdir(), 'agent-monitor-remote-e2e');
const [PHONE, ADMIN] = [17444, 17445].map((p) => `http://127.0.0.1:${p}`);
const BIN = path.join(HERE, 'fakebin');
const FAKE = path.join(BIN, 'claude.exe');
const CLAUDE_HOME = path.join(HERE, 'claude-home');
const CLAUDE_JSON = path.join(HERE, 'claude.json');
// Folders in %TEMP% are not offered. The stand-in only waits in this one.
const FOLDER = path.join(ROOT, 'docs');

const results = [];
const check = (name, ok, extra = '') => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? '  PASS' : '  FAIL'}  ${name}${extra && !ok ? `  (${String(extra).replace(/\s+/g, ' ').slice(0, 400)})` : ''}`);
};
const step = (s) => console.log(`\n== ${s}`);

fs.rmSync(HERE, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
fs.mkdirSync(BIN, { recursive: true });
execFileSync('C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe', ['-nologo', `-out:${FAKE}`, path.join(import.meta.dirname, 'FakeClaude.cs')]);
const claudeJson = (o) => fs.writeFileSync(CLAUDE_JSON, JSON.stringify({ projects: { [FOLDER.replace(/\\/g, '/')]: { hasTrustDialogAccepted: true } }, ...o }));
claudeJson({});
fs.writeFileSync(
  path.join(HERE, 'config.json'),
  JSON.stringify({
    phonePort: 17444, adminPort: 17445, dryRun: false, checkUpdates: false, tray: false, pollIntervalMs: 2000, alertDelaySeconds: 1, claudeCommand: FAKE,
    onlyThisClaude: true, // the remote control that runs on this PC for real is neither shown nor turned off
    defaults: { keepAwake: 'off', autoReconnect: false },
    paths: { data: path.join(HERE, 'data'), claudeHome: CLAUDE_HOME, claudeJson: CLAUDE_JSON, claudeAppData: path.join(HERE, 'claude-appdata') },
    agents: { claude: { command: FAKE }, codex: { enabled: false }, antigravity: { enabled: false }, opencode: { enabled: false } },
  }),
);

const launches = () => {
  const f = path.join(BIN, 'launches.txt');
  const lines = fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split(/\r?\n/).map((l) => l.split('\t')) : [];
  return lines.filter((l) => l[3].startsWith('remote-control')).map(([, pid, cwd, args]) => ({ pid: Number(pid), cwd, args }));
};
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};
const end = (pid) => {
  if (alive(pid)) execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
};
const windowOf = (pid) => execFileSync('powershell.exe', ['-NoProfile', '-Command', `(Get-Process -Id ${pid}).MainWindowHandle`], { encoding: 'utf8' }).trim();
async function until(fn, ms = 20000) {
  for (const stop = Date.now() + ms; ; await sleep(200)) {
    const v = await fn();
    if (v || Date.now() > stop) return v;
  }
}

let app;
async function start() {
  const env = { ...process.env, AGENT_MONITOR_CONFIG: path.join(HERE, 'config.json'), ...(EXE ? { LOCALAPPDATA: path.join(HERE, 'localappdata') } : {}) };
  app = EXE
    ? spawn(EXE, ['--foreground'], { cwd: path.dirname(EXE), env, stdio: ['ignore', 'pipe', 'pipe'] })
    : spawn(process.execPath, [path.join(ROOT, 'src', 'main.ts'), '--foreground'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const s of [app.stdout, app.stderr]) s.on('data', (d) => fs.appendFileSync(path.join(HERE, 'console.txt'), d));
  await until(async () => (await api('GET', '/api/whoami'))?.status === 200, 30000);
}
async function stop() {
  await api('POST', '/api/admin/shutdown');
  if (!(await until(() => app.exitCode !== null, 10000))) app.kill();
}
async function api(method, p, body, base = ADMIN) {
  const r = await fetch(`${base}${p}`, { method, headers: { 'Content-Type': 'application/json', 'X-Agent-Client': 'e2e' }, body: body ? JSON.stringify(body) : undefined }).catch(() => undefined);
  return r && { status: r.status, json: await r.json().catch(() => ({})) };
}
const through = async () => (await api('GET', '/api/state'))?.json.sessions?.filter((s) => s.viaServer) ?? [];

let browser;
let page;
const CARD = '#agent-claude';
const click = (sel) => page.evaluate(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) throw new Error('no ' + ${JSON.stringify(sel)}); e.click(); return true; })()`);
const text = (sel) => page.evaluate(`document.querySelector(${JSON.stringify(sel)})?.innerText ?? ''`);
const shows = (sel, re, ms = 20000) => page.waitFor(`${re}.test(document.querySelector(${JSON.stringify(sel)})?.innerText ?? '')`, ms).then(() => true, () => false);
const press = (label) => page.evaluate(`(() => { const e = [...document.querySelectorAll('.sheet button')].find((b) => b.innerText.trim() === ${JSON.stringify(label)}); if (!e) throw new Error('no button ' + ${JSON.stringify(label)}); e.click(); return true; })()`);
const shot = async (name) => {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  fs.writeFileSync(path.join(SHOTS, `${name}.png`), Buffer.from((await page.page('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
};
/** The way a person goes: the button on the card, the folder, "Turn on". */
async function turnOn() {
  await click(`${CARD} [data-action="remote-on"]`);
  await page.waitFor(`!!document.querySelector('#o-folder')`);
  const offered = await page.evaluate(`[...document.querySelectorAll('#o-folder option')].map((o) => o.value)`);
  await page.evaluate(`(() => { const e = document.querySelector('#o-folder'); e.value = ${JSON.stringify(FOLDER)}; e.dispatchEvent(new Event('change', { bubbles: true })); return e.value; })()`);
  await shot(`folder-${launches().length}`);
  await press('Turn on');
  return offered;
}

try {
  step(EXE ? 'start the packaged app, and a paired phone' : 'start the app, and a paired phone');
  await Promise.all([start(), startEdge()]);
  // The real Claude Code of this PC must never be what the button starts.
  const version = await until(async () => (await api('GET', '/api/state')).json.agents?.find((a) => a.id === 'claude')?.version);
  if (version !== '9.9.9') throw new Error(`SAFETY STOP: Claude Code ${version} is not the stand-in`);
  const code = (await api('POST', '/api/admin/pairing')).json.code;
  const token = (await api('POST', '/api/pair', { code, name: 'Self-test phone' }, PHONE)).json.token;
  browser = await connectBrowser();
  page = await openPage(browser, 'about:blank', { own: true });
  await page.page('Emulation.setDeviceMetricsOverride', { deviceScaleFactor: 1, mobile: false, width: 375, height: 812 });
  await page.navigate(`${PHONE}/`);
  await page.evaluate(`localStorage.setItem('agentMonitor.token', ${JSON.stringify(token)}), localStorage.setItem('ws.surface', 'monitor'), localStorage.setItem('ws.language', 'en'), true`);
  await page.reload();
  await page.waitFor(`!!document.querySelector('[data-act=tab][data-tab=agents]')`);
  await click('[data-act=tab][data-tab=agents]');
  check('the card offers it, and it is off', (await shows(CARD, '/Turn it on for a folder/')) && /Off/.test(await text(CARD)), await text(CARD));

  step('before Claude Code was asked on the PC');
  const offered = await turnOn();
  check('the known folder is offered', offered.includes(FOLDER), offered.join(', '));
  check('the phone says that the first time is on the PC', await shows('body', '/asks on the PC whether to turn on Remote Control/'));
  check('and nothing was started', launches().length === 0);

  step('turn it on from the phone');
  claudeJson({ remoteDialogSeen: true });
  await page.reload();
  await page.waitFor(`!!document.querySelector('${CARD} [data-action="remote-on"]')`).catch(() => click('[data-act=tab][data-tab=agents]'));
  await page.waitFor(`!!document.querySelector('${CARD} [data-action="remote-on"]')`);
  await turnOn();
  check('it says so, with the way there', await shows('.sheet', '/remote control is on in docs/'), await text('.sheet'));
  const first = launches()[0];
  check('claude remote-control runs in that folder, without a window', first?.args === 'remote-control --spawn same-dir' && first.cwd === FOLDER && windowOf(first.pid) === '0', JSON.stringify(first));
  check('the card: on, in that folder', (await shows(CARD, '/Always on in docs/')) && /\bOn\b/.test(await text(CARD)), await text(CARD));
  check('its address leads to this PC', (await page.evaluate(`[...document.querySelectorAll('${CARD} a')].map((a) => a.href).join(' ')`)).includes('https://claude.ai/code?environment=env_01SELFTEST'));
  check('no sideways scrolling on the phone', !(await page.evaluate(`document.documentElement.scrollWidth > innerWidth + 1`)));
  await shot('on');
  const [session] = (await until(async () => ((await through()).length ? through() : undefined))) ?? [];
  check('its conversation is listed as reachable, and not as a session of the Claude app or a terminal', session?.host === 'cli' && session.rc.state === 'on' && session.actions.length === 0, JSON.stringify(session));

  step('it ended by itself');
  end(first.pid);
  await until(() => launches().length > 1);
  const second = launches()[1];
  check('it is started again in the same folder', second?.cwd === FOLDER && alive(second.pid));
  check('the conversation is there once, not also as a crash', await until(async () => { const l = await through(); return l.length === 1 && l[0].alive; }), JSON.stringify(await through()));

  step('Agent Monitor ends and starts again');
  await stop();
  check('remote control goes on without it', alive(second.pid));
  await start();
  await page.waitFor(`document.querySelector('#hdr')?.innerText.includes('Live')`, 20000);
  check('it is recognised', await until(async () => (await api('GET', '/api/state')).json.agents?.find((a) => a.id === 'claude')?.remote.always?.length === 1));
  await sleep(4500); // two more scans
  check('and not started twice', launches().length === 2);

  step('turn it off from the phone');
  await shows(CARD, '/Always on in docs/');
  await click(`${CARD} [data-action="remote-off"]`);
  check('it asks first', await shows('.sheet', '/Turn off Claude Code remote control/'));
  await press('Turn off');
  check('it has ended, with the conversation in it', await until(() => !alive(second.pid) && !alive(session?.pid)));
  check('the card: off', (await shows(CARD, '/Turn it on for a folder/')) && !/\bOn\b/.test((await text(CARD)).split('Turn it on')[0]), await text(CARD));
  await until(async () => (await through()).every((s) => !s.alive));
  const after = await through();
  check('its conversation is closed, not crashed', after.length === 1 && after[0].health === 'ended', JSON.stringify(after.map((s) => [s.health, s.detail])));
  await sleep(4500);
  check('it stays off', launches().length === 2);

  step('Claude Code refuses');
  fs.writeFileSync(path.join(BIN, 'fail.txt'), 'Error: You must be logged in to use Remote Control.');
  await turnOn();
  check('the phone shows its own words', await shows('body', '/Claude Code said: (Error: )?You must be logged in to use Remote Control/'));
  await sleep(2500);
  check('and it is not tried again', launches().length === 3 && /Turn it on for a folder/.test(await text(CARD)), await text(CARD));

  const errors = page.consoleErrors.filter((x) => !/Failed to load resource/.test(x));
  check('no script errors on the phone', errors.length === 0, errors.join(' ; '));
} catch (e) {
  check(`unexpected failure: ${e.message}`, false);
  if (page) await shot('error').catch(() => undefined);
  if (page) console.log(`page: ${(await text('body').catch(() => ''))?.replace(/\s+/g, ' ').slice(0, 900)}`);
} finally {
  browser?.close();
  await Promise.all([stopEdge(), stop()]);
  for (const l of launches()) end(l.pid);
}
const log = fs.readFileSync(path.join(HERE, 'data', 'agent.log'), 'utf8');
const bad = log.split('\n').filter((l) => / ERROR /.test(l));
check('no errors in the log', bad.length === 0, bad.join(' | '));
check('nothing of it was reported as a crash', !/stopped unexpectedly|-> dead/i.test(log));
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed${failed.length ? `; FAILED: ${failed.map((f) => f.name).join('; ')}` : ''}`);
process.exitCode = failed.length ? 1 : 0;
