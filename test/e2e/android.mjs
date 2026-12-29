// The Android app on an emulator (or a phone for tests: the app is installed anew), with a real copy of Agent Monitor from
// source on ports 17454/17455 and a stand-in Codex. Taps what a person taps: Android's own dialogs through uiautomator, the
// page through the web view's debug port. Runs on GitHub (.github/workflows/android.yml); needs adb and
// `node scripts/android.ts --test` before. `--shots <folder>` keeps pictures and Android's log. A few minutes.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const HERE = path.join(os.tmpdir(), 'agent-monitor-android-e2e');
const PROJECT = path.join(HERE, 'project');
const APK = path.join(ROOT, 'build', 'android', 'agent-monitor-test.apk');
const SHOTS = path.resolve(process.argv.includes('--shots') ? process.argv[process.argv.indexOf('--shots') + 1] : path.join(HERE, 'shots'));
const PKG = 'app.agentmonitor.phone';
const PORT = 17455;
const DEBUG = 17498;
const PC = `http://10.0.2.2:${PORT - 1}`; // how an emulator reaches 127.0.0.1 of the computer it runs on

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, extra = '') => {
  results.push(!!ok);
  console.log(`${ok ? '  PASS' : '  FAIL'}  ${name}${ok ? '' : `  (${String(extra).replace(/\s+/g, ' ').slice(0, 600)})`}`);
  if (!ok) shot(`failed-${results.length}`);
};
const step = (s) => console.log(`\n== ${new Date().toISOString().slice(11, 19)} ${s}`);

fs.rmSync(HERE, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
fs.mkdirSync(PROJECT, { recursive: true });
fs.mkdirSync(SHOTS, { recursive: true });
fs.writeFileSync(path.join(PROJECT, 'README.md'), '# e2e\n');

// ---------------------------------------------------------------- the phone

/** adb waits for ever when the emulator dies, so every call has a limit. */
const adbRaw = (args, ms = 60000) => execFileSync('adb', args, { timeout: ms, maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'] });
const adb = (...args) => adbRaw(args).toString().replace(/\r/g, '');
/** One command line for the phone's shell. Failing is an answer too. */
const sh = (line) => {
  try {
    return adb('shell', line);
  } catch (e) {
    return `${e.stdout ?? ''}${e.stderr ?? ''}`;
  }
};
function shot(name) {
  try {
    fs.writeFileSync(path.join(SHOTS, `${name}.png`), adbRaw(['exec-out', 'screencap', '-p']));
  } catch {
    /* the emulator is gone: the next call says so */
  }
}
const until = async (what, test, ms = 20000, every = 300) => {
  for (const end = Date.now() + ms; ; await sleep(every)) {
    const v = await test();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
  }
};
const unescape = (s) => s.replace(/&#10;/g, '\n').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
/** What is on the screen, outside of the page: { text, desc, id, cls, x, y }. */
function screen() {
  sh('rm -f /data/local/tmp/ui.xml; uiautomator dump /data/local/tmp/ui.xml');
  return [...sh('cat /data/local/tmp/ui.xml').matchAll(/<node [^>]*>/g)].map(([n]) => {
    const a = (name) => unescape(new RegExp(` ${name}="([^"]*)"`).exec(n)?.[1] ?? '');
    const [x1, y1, x2, y2] = (a('bounds').match(/\d+/g) ?? [0, 0, 0, 0]).map(Number);
    return { text: a('text'), desc: a('content-desc'), id: a('resource-id'), cls: a('class'), x: (x1 + x2) >> 1, y: (y1 + y2) >> 1 };
  });
}
const matches = (re) => (n) => re.test(n.text) || re.test(n.desc) || re.test(n.id);
const sees = (re, ms = 20000) => until(`${re} on the screen`, () => screen().find(matches(re)), ms).catch((e) => {
  throw new Error(`${e.message}: ${screen().map((n) => n.text || n.desc).filter(Boolean).join(' | ').slice(0, 500)}`);
});
const tap = async (re, ms) => {
  const n = await sees(re, ms);
  sh(`input tap ${n.x} ${n.y}`);
  return n;
};
/** The app's notifications that Android shows now, each as its dump. */
const posted = () => sh('dumpsys notification --noredact').split('NotificationRecord(').slice(1).filter((r) => r.includes(`pkg=${PKG}`));
const titles = (records) => records.map((r) => /android\.title=\S+ \((.*)\)/.exec(r)?.[1] ?? 'the heading').join(', ') || 'none';
const shows = (re, ms = 10000) => until(`a notification with ${re}`, () => posted().find((r) => re.test(r)), ms).then(Boolean, () => false);
const service = () => sh(`dumpsys activity services ${PKG}/.PushService`);
const listening = (ms = 15000) => shows(/Listening for messages/, ms);
const alarm = () => new RegExp(`Alarm\\{[^}\\n]*${PKG.replaceAll('.', '\\.')}\\}`).test(sh('dumpsys alarm'));
const start = (extra = '') => sh(`am start -W -n ${PKG}/.MainActivity ${extra}`);
const pid = () => sh(`pidof ${PKG}`).trim();

/** Pulls the notifications down. Right after waking up, a phone may not do it yet. */
const pullDown = async (re) => {
  for (let i = 0; i < 5; i++) {
    sh('input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard; cmd statusbar collapse');
    await sleep(1500);
    sh('cmd statusbar expand-notifications');
    await sleep(1500);
    if (screen().some(matches(re))) return;
  }
  await sees(re, 1000);
};
/** What is dark on the screen: the bar with the clock, and the page. */
const dark = () => {
  const raw = adbRaw(['exec-out', 'screencap']); // width, height, format, color space, then 4 bytes for each point
  const [w, h] = [raw.readUInt32LE(0), raw.readUInt32LE(4)];
  const at = (y) => 16 + (y * w + (w >> 1)) * 4;
  const isDark = (i) => raw[i] + raw[i + 1] + raw[i + 2] < 150;
  return { bar: isDark(at(6)), page: isDark(at(Math.round(h * 0.7))) };
};
/** The page inside the app. */
async function openDebugger() {
  sh('true');
  adb('forward', `tcp:${DEBUG}`, `localabstract:webview_devtools_remote_${pid()}`);
  const target = await until('the page in the web view', async () => {
    const list = await fetch(`http://127.0.0.1:${DEBUG}/json/list`, { signal: AbortSignal.timeout(3000) }).then((r) => r.json(), () => []);
    return list.find((t) => t.type === 'page' && t.url.startsWith(PC));
  });
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((ok, no) => {
    ws.onopen = ok;
    ws.onerror = () => no(new Error('no connection to the page'));
  });
  let id = 0;
  const waiting = new Map();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    waiting.get(m.id)?.(m);
    waiting.delete(m.id);
  };
  const run = async (expression, userGesture = false) => {
    const m = await new Promise((ok, no) => {
      const n = ++id;
      const timer = setTimeout(() => no(new Error(`the page did not answer: ${expression.slice(0, 120)}`)), 15000);
      waiting.set(n, (r) => (clearTimeout(timer), ok(r)));
      ws.send(JSON.stringify({ id: n, method: 'Runtime.evaluate', params: { expression, userGesture, awaitPromise: true, returnByValue: true } }));
    });
    if (m.error) throw new Error(m.error.message);
    if (m.result.exceptionDetails) throw new Error(m.result.exceptionDetails.exception?.description ?? m.result.exceptionDetails.text);
    return m.result.result.value;
  };
  const q = JSON.stringify;
  const has = (sel, ms) => until(`${sel} on the page`, () => run(`!!document.querySelector(${q(sel)})?.getClientRects().length`), ms);
  return {
    run,
    has,
    text: (sel) => run(`document.querySelector(${q(sel)})?.innerText ?? ''`),
    click: async (sel, ms) => {
      await has(sel, ms);
      return run(`document.querySelector(${q(sel)}).click()`, true);
    },
    close: () => ws.close(),
  };
}

// ---------------------------------------------------------------- the PC

fs.writeFileSync(path.join(HERE, 'config.json'), JSON.stringify({
  phonePort: PORT - 1, adminPort: PORT, dryRun: true, tray: false, checkUpdates: false,
  paths: { data: path.join(HERE, 'data'), claudeHome: path.join(HERE, 'claude-home'), claudeAppData: path.join(HERE, 'claude-appdata'), agyHome: path.join(HERE, 'agy'), tailscale: path.join(HERE, 'no-tailscale') },
  agents: { codex: { command: path.join(ROOT, 'test', 'fixtures', 'fake-codex.mjs') }, opencode: { enabled: false }, claude: { enabled: false }, antigravity: { enabled: false } },
}));
const api = async (method, p, body) => {
  const r = await fetch(`http://127.0.0.1:${PORT}${p}`, { method, headers: { 'Content-Type': 'application/json', 'X-Agent-Client': 'e2e' }, body: body && JSON.stringify(body) }).catch(() => undefined);
  return r && { status: r.status, json: await r.json().catch(() => ({})) };
};
let pc;
async function startPc() {
  pc = spawn(process.execPath, [path.join(ROOT, 'src', 'main.ts'), '--foreground'], { cwd: ROOT, env: { ...process.env, AGENT_MONITOR_CONFIG: path.join(HERE, 'config.json') } });
  for (const s of [pc.stdout, pc.stderr]) s.on('data', (d) => fs.appendFileSync(path.join(SHOTS, 'agent-monitor.txt'), d));
  await until('Agent Monitor', async () => (await api('GET', '/api/ws/bootstrap'))?.status === 200, 30000);
}
async function stopPc() {
  if (!pc || pc.exitCode !== null || pc.signalCode) return;
  const gone = new Promise((r) => pc.once('exit', r));
  pc.kill();
  await gone;
}
const pairing = async () => (await api('POST', '/api/admin/pairing', {})).json.code;
const link = (address) => sh(`am start -W -a android.intent.action.VIEW -d 'agentmonitor://open?url=${encodeURIComponent(address)}'`);
const testPush = () => api('POST', '/api/push/test', {});

// ---------------------------------------------------------------- the test

let page;
let log = '';
try {
  await startPc();
  adb('root'); // only the emulators for tests allow it; needed to end the web view's process
  await sleep(2000);
  adb('wait-for-device');
  sh('settings put global hide_error_dialogs 1');
  sh('settings put system screen_off_timeout 1800000');
  sh(`pm uninstall ${PKG}`);
  adb('install', '-r', APK);
  sh('logcat -c');
  const sdk = Number(sh('getprop ro.build.version.sdk'));
  console.log(`Android API ${sdk}, WebView ${/versionName=(\S+)/.exec(sh('dumpsys package com.google.android.webview'))?.[1]}`);

  step('the first start');
  start();
  await sees(/^Connect to your PC$/, 40000);
  shot('01-first-start');
  check('it asks for the PC’s address', screen().some((n) => n.cls === 'android.widget.EditText'));
  const field = screen().find((n) => n.cls === 'android.widget.EditText');
  sh(`input tap ${field.x} ${field.y}`);
  sh('input text ftp://my-pc');
  sh('input keyevent KEYCODE_BACK');
  await sleep(1000);
  await tap(/^Open$/);
  await sleep(1500);
  check('an address that isn’t of a page isn’t opened', screen().some(matches(/^Connect to your PC$/)));

  step('pairing with the link of the pairing page');
  link(`${PC}/#pair=${await pairing()}`);
  await sees(/^Use this computer\?$/);
  shot('02-use-this-computer');
  await tap(/^Cancel$/i);
  await sleep(1000);
  check('a link alone doesn’t choose a computer', screen().some(matches(/^Connect to your PC$/)));
  const code = await pairing();
  link(`${PC}/#pair=${code}`);
  await tap(/^Use it$/i);
  page = await openDebugger();
  await until('the code on the page', () => page.run(`document.querySelector('#pair-code')?.value.replace(/\\D/g, '')`));
  check('the page opens with the code filled in', (await page.run(`document.querySelector('#pair-code').value.replace(/\\D/g, '')`)) === code);
  shot('03-pairing');
  await page.click('#pair-form button');
  await page.has('[data-w=monitor]', 30000);
  await sleep(1500);
  shot('04-workspace');

  step('notifications');
  const toSettings = async () => {
    if (await page.run(`!!document.querySelector('[data-w=monitor]')?.getClientRects().length`)) await page.click('[data-w=monitor]');
    await page.click('[data-tab=settings]');
  };
  await toSettings();
  await page.click('[data-act=push-on]');
  if (sdk >= 33) {
    await sees(/permission_allow_button|^Allow$/);
    shot('05-may-notify');
    await tap(/permission_allow_button$/);
  }
  await sees(/run in the? ?background|always run|battery/i, 20000);
  shot('06-battery');
  await tap(/^Allow$/i);
  check('it listens for the PC, and says so', await listening(), titles(posted()));
  check('as a service that Android keeps', /isForeground=true/.test(service()), service());
  check('and may go on while the phone sleeps', sh('dumpsys deviceidle whitelist').includes(PKG));
  check('an alarm looks after it', alarm());
  await page.click('[data-act=push-test]');
  check('the test notification arrives', await shows(/Test notification from/), titles(posted()));
  shot('07-settings');

  step('an approval while the phone sleeps');
  sh('input keyevent KEYCODE_HOME');
  sh('input keyevent KEYCODE_SLEEP');
  sh('dumpsys battery unplug');
  const idle = sh('dumpsys deviceidle force-idle');
  check('the phone is in deep sleep', /forced in to deep idle/i.test(idle), idle);
  const { profiles } = (await api('GET', '/api/ws/bootstrap')).json;
  const codex = profiles.find((p) => p.providerId === 'codex');
  await api('POST', '/api/ws/projects', { path: PROJECT });
  const conv = (await api('POST', '/api/ws/conversations', { profileId: codex.id, mode: 'agent', workingDir: PROJECT })).json;
  const asked = Date.now();
  await api('POST', `/api/ws/conversations/${conv.id}/messages`, { text: 'Please run the tests' });
  check('the approval request arrives all the same', await shows(/Approval needed/, 20000), titles(posted()));
  sh('dumpsys deviceidle unforce');
  sh('dumpsys battery reset');
  await pullDown(/^Approval needed$/);
  shot('08-notifications');
  await tap(/^Approval needed$/);
  await page.has('[data-w=perm][data-d=allow]', 20000);
  check('a tap on it opens that conversation', /Please run the tests/.test(await page.text('#ws-msgs')));
  await sleep(1000);
  const left = () => posted().filter((r) => !/Listening for messages/.test(r));
  check('that notification is gone, the other one stays', left().some((r) => /Test notification from/.test(r)) && !left().some((r) => /Approval needed/.test(r)), titles(left()));
  await sleep(Math.max(1000, asked + 21_000 - Date.now())); // the PC announces only replies that took more than 20 seconds
  shot('09-approval');
  await page.click('[data-w=perm][data-d=allow]');
  await until('the reply', () => page.run(`!document.querySelector('[data-w=perm]')`), 30000);
  check('allowed on the phone, the agent goes on', /hello-from-fake/.test(await page.text('#ws-msgs')), await page.text('#ws-msgs'));

  check('a reply that took a while is announced', await shows(/Reply ready/), titles(posted()));
  await pullDown(/^Reply ready$/);
  await tap(/^Reply ready$/);
  await until('that one to go', () => !left().some((r) => /Reply ready/.test(r)), 5000).catch(() => undefined);
  await sleep(1000);
  check('opened, it goes, and the older one stays', left().some((r) => /Test notification from/.test(r)) && !left().some((r) => /Reply ready/.test(r)), titles(left()));
  await pullDown(/^Test notification from/);
  await tap(/^Test notification from/);
  await until('the last notification to go', () => !left().length, 5000).catch(() => undefined);
  check('after the last one nothing is left but the connection’s own', !left().length, titles(left()));

  step('files');
  fs.writeFileSync(path.join(HERE, 'notes.md'), 'Notes from the phone\n');
  adb('push', path.join(HERE, 'notes.md'), '/sdcard/Download/notes.md');
  sh('content call --uri content://media --method scan_volume --arg external_primary');
  await page.click('[data-w=attach]');
  await sees(/com\.google\.android\.documentsui|com\.android\.documentsui/);
  await sleep(1500);
  if (!screen().some(matches(/^notes\.md$/))) {
    await tap(/^Show roots$/);
    await tap(/^Downloads$/);
  }
  shot('10-file-picker');
  await tap(/^notes\.md$/);
  await until('the attached file', async () => /^(?!.*Uploading).*notes\.md/s.test(await page.text('#ws-attach-list')));
  check('a file of the phone can be attached', true);
  await page.click('[data-w=menu]');
  await page.click('[data-w=act-export]');
  const saved = await until('the saved file', () => sh('ls /sdcard/Download').split('\n').find((f) => /\.md$/.test(f) && f !== 'notes.md'), 15000).catch(() => '');
  check('an exported conversation lands in Downloads', saved && /hello-from-fake/.test(sh(`cat "/sdcard/Download/${saved}"`)), sh('ls -la /sdcard/Download'));
  shot('11-exported');

  step('opening it again, and a web view that Android ends');
  const first = pid();
  sh('input keyevent KEYCODE_HOME');
  start();
  await sleep(1500);
  await testPush();
  check('opened again, it still listens', (await shows(/Test notification from/)) && pid() === first);
  sh('input keyevent KEYCODE_HOME');
  await sleep(1000);
  page.close();
  const renderer = sh('ps -A -o PID,NAME').split('\n').filter((l) => /webview.*sandboxed_process|sandboxed_process.*webview/i.test(l)).map((l) => l.trim().split(/\s+/)[0]);
  sh(`kill -9 ${renderer.join(' ')}`);
  await sleep(3000);
  check('it survives the end of its web view', renderer.length > 0 && pid() === first && /isForeground=true/.test(service()), `${renderer} ${first} ${pid()}`);
  start();
  page = await openDebugger();
  await page.has('#ws-input, [data-tab=settings]', 30000);
  check('and shows the page again when it is opened', true);

  step('the PC is off');
  await stopPc();
  check('the notification says that the PC can’t be reached', await shows(/can’t be reached right now/, 20000), titles(posted()));
  page.close();
  sh(`am force-stop ${PKG}`);
  start();
  await sees(/^Try again$/, 30000);
  shot('12-pc-off');
  await startPc();
  await tap(/^Try again$/i);
  page = await openDebugger();
  await page.has('#ws-input, [data-tab=settings]', 30000);
  check('Try again shows the page, still paired', true);
  check('and it listens again', await listening(20000), titles(posted()));

  step('dark');
  const took = [];
  for (const night of [true, false, true, false, true, false]) {
    const from = Date.now();
    sh(`cmd uimode night ${night ? 'yes' : 'no'}`);
    let now;
    const same = () => (now = dark()).bar === night && now.page === night;
    const ok = await until('the colours', same, 10000).then(Boolean, () => false);
    const media = await page.run(`matchMedia('(prefers-color-scheme: dark)').matches`);
    took.push(`${night ? 'dark' : 'light'} ${ok ? '' : 'NOT '}after ${Date.now() - from} ms (bar ${now.bar}, page ${now.page}, media ${media})`);
    if (night && took.length === 1) shot('13-dark');
    await sleep(500);
  }
  console.log(`        ${took.join('; ')}`);
  check('the page and the bars follow the phone into the dark and back', !took.some((t) => t.includes('NOT')), took.join('; '));

  step('the phone restarts');
  page.close();
  log = adb('logcat', '-d'); // it starts anew with the phone
  sh('reboot');
  await sleep(10000);
  adbRaw(['wait-for-device'], 180000);
  await until('Android', () => sh('getprop sys.boot_completed').trim() === '1', 180000, 2000);
  check('it listens again by itself', await listening(90000), `${titles(posted())} ${service()}`);
  await testPush();
  check('and gets notifications', await shows(/Test notification from/));
  adb('root');
  await sleep(2000);
  adb('wait-for-device');

  step('turned off');
  sh('input keyevent KEYCODE_WAKEUP');
  sh('wm dismiss-keyguard');
  start();
  page = await openDebugger();
  await page.has('#ws-input, [data-tab=settings]', 60000);
  await toSettings();
  await page.click('[data-act=push-off]');
  const gone = () => !/ServiceRecord/.test(service()) && !posted().some((r) => /Listening|reached/.test(r)) && !alarm();
  await until('the service to end', gone, 15000).catch(() => undefined);
  check('it stops, with its notification and its alarm', gone(), `${service()} ${titles(posted())} ${alarm()}`);
} catch (e) {
  check('no error in the test', false, e.stack);
} finally {
  page?.close();
  try {
    log += adb('logcat', '-d');
    fs.writeFileSync(path.join(SHOTS, 'logcat.txt'), log);
  } catch {
    /* the emulator is gone */
  }
  const crashes = [...log.matchAll(/^.*(?:FATAL EXCEPTION|ANR in).*$[\s\S]{0,2500}/gm)].map((m) => m[0]).filter((c) => c.includes(PKG));
  check('the app never crashed', log && !crashes.length, crashes[0]);
  await stopPc();
}
const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} checks passed`);
process.exit(passed === results.length ? 0 : 1);
