// The Android app's connection to the PC: the app's own compiled PushService in plain Java, with stand-ins for the
// classes of Android (test/fixtures/android), against a real copy of Agent Monitor from source on ports 17444/17445.
// Needs the tools the app is built with: npm run live:android -- --jdk <folder> --sdk <folder>. Under a minute.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const HERE = path.join(os.tmpdir(), 'agent-monitor-android-live');
const STAND_INS = path.join(ROOT, 'test', 'fixtures', 'android');
const arg = (flag, variable) => (process.argv.includes(flag) ? process.argv[process.argv.indexOf(flag) + 1] : process.env[variable]);
const jdk = arg('--jdk', 'JAVA_HOME');
const sdk = arg('--sdk', 'ANDROID_HOME');
const EXE = process.platform === 'win32' ? '.exe' : '';
const PORT = 17445;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
let failed = 0;
const check = (name, ok, extra = '') => {
  ok ? passed++ : failed++;
  console.log(`${ok ? '  PASS' : '  FAIL'}  ${name}${ok ? '' : `  (${extra})`}`);
};

fs.rmSync(HERE, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
fs.mkdirSync(path.join(HERE, 'stand-ins'), { recursive: true });
execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'android.ts'), '--test', '--jdk', jdk, '--sdk', sdk], { stdio: ['ignore', 'ignore', 'ignore'] });
const classes = path.join(ROOT, 'build', 'android', 'classes');
const platforms = path.join(sdk, 'platforms');
const androidJar = path.join(platforms, fs.readdirSync(platforms).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).at(-1), 'android.jar');
const sources = fs.readdirSync(STAND_INS, { recursive: true }).filter((f) => f.endsWith('.java')).map((f) => path.join(STAND_INS, f));
execFileSync(path.join(jdk, 'bin', `javac${EXE}`), ['-encoding', 'UTF-8', '-d', path.join(HERE, 'stand-ins'), '-classpath', [classes, androidJar].join(path.delimiter), ...sources], { stdio: 'inherit' });

fs.writeFileSync(path.join(HERE, 'config.json'), JSON.stringify({
  phonePort: PORT - 1, adminPort: PORT, dryRun: true, tray: false, checkUpdates: false,
  paths: { data: path.join(HERE, 'data'), claudeHome: path.join(HERE, 'claude-home'), claudeAppData: path.join(HERE, 'claude-appdata'), agyHome: path.join(HERE, 'agy'), tailscale: path.join(HERE, 'no-tailscale') },
  agents: { codex: { enabled: false }, opencode: { enabled: false }, claude: { enabled: false }, antigravity: { enabled: false } },
}));
const PHONE = `http://127.0.0.1:${PORT - 1}`;
const ask = async (base, method, p, body, token) => {
  const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', 'X-Agent-Client': 'live', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body) }).catch(() => undefined);
  return r && { status: r.status, json: await r.json().catch(() => ({})) };
};
const admin = (...a) => ask(`http://127.0.0.1:${PORT}`, ...a);
let pc;
async function startPc() {
  pc = spawn(process.execPath, [path.join(ROOT, 'src', 'main.ts'), '--foreground'], { cwd: ROOT, env: { ...process.env, AGENT_MONITOR_CONFIG: path.join(HERE, 'config.json') }, stdio: 'ignore' });
  for (let i = 0; i < 150 && (await admin('GET', '/api/state'))?.status !== 200; i++) await sleep(200);
}
async function stopPc() {
  const gone = new Promise((r) => pc.once('exit', r));
  pc.kill();
  await gone;
}

let phone;
try {
  await startPc();
  const { code } = (await admin('POST', '/api/admin/pairing', {})).json;
  const { token, device } = (await ask(PHONE, 'POST', '/api/pair', { code, name: 'Android' })).json;
  const push = () => ask(PHONE, 'POST', '/api/push/test', {}, token);
  await ask(PHONE, 'POST', '/api/push/subscribe', { app: true }, token);

  phone = spawn(path.join(jdk, 'bin', `java${EXE}`), ['-cp', [path.join(HERE, 'stand-ins'), classes, androidJar].join(path.delimiter), 'Phone', PHONE], { stdio: ['pipe', 'pipe', 'pipe'] });
  let errors = '';
  phone.stderr.setEncoding('utf8').on('data', (d) => (errors += d));
  const said = [];
  let rest = '';
  phone.stdout.setEncoding('utf8').on('data', (d) => {
    const lines = (rest + d).split(/\r?\n/);
    rest = lines.pop();
    said.push(...lines);
  });
  const tell = (line) => phone.stdin.write(`${line}\n`);
  let from = 0;
  /** The next line that starts like this, or undefined. */
  const hears = async (start, ms = 4000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) {
      const i = said.findIndex((l, n) => n >= from && l.startsWith(start));
      if (i >= 0) return said[(from = i + 1) - 1];
    }
  };
  const all = () => said.slice(-6).join(' / ');
  /** Sends one message, which the phone must show once. */
  const arrives = async (ms) => {
    const sent = Date.now();
    await push();
    const shown = await hears('MESSAGE', ms);
    return shown && { shown, after: Date.now() - sent };
  };

  tell(`token ${token}`);
  tell('start');
  check('it connects and says so', await hears('ONGOING listening'), all());
  await sleep(1500); // Android reports the network right after the start, and it connects again
  let m = await arrives();
  check('a message is shown at once, and opens its page', m?.after < 1500 && /MESSAGE .+ \| .+ \| \//.test(m.shown), `${JSON.stringify(m)} ${all()}`);
  check('and so does the heading over several', / \| \/$/.test(await hears('ONGOING heading')), all());

  tell('network');
  await sleep(1500);
  m = await arrives(2000);
  check('after a change of network it listens again without waiting', m, all());

  for (let i = 0; i < 300 && !errors; i++) {
    tell('network');
    await sleep(i % 8); // closes the new connection at every stage of being made
  }
  await sleep(1500);
  m = await arrives(3000);
  check('nor do many changes in a row end it', m && !errors, `${errors.slice(0, 400)} ${all()}`);

  tell('start'); // what opening the app does
  await sleep(1500);
  m = await arrives(2000);
  check('opening the app doesn’t lose the connection', m, all());

  const lastStatus = () => said.filter((l) => /^ONGOING (?!heading)/.test(l)).at(-1);
  tell('stop');
  tell('state');
  check('stopped, it asks for no more alarms', /alarm=false stopped=true/.test(await hears('STATE')), all());
  await push();
  check('and shows nothing', !(await hears('MESSAGE', 1500)) && /gone/.test(lastStatus()), all());
  tell('start');
  check('started again, it gets what it missed', await hears('MESSAGE', 4000), all());
  check('but not what it showed before', !(await hears('MESSAGE', 1500)), all());

  await stopPc();
  check('when the PC is gone it says that it waits', await hears('ONGOING waiting', 8000), all());
  await startPc();
  check('and finds it again by itself', await hears('ONGOING listening', 25000), all());
  m = await arrives();
  check('messages come again', m, all());

  await stopPc();
  await hears('ONGOING waiting', 8000);
  await sleep(6000); // the next try fails too, so the pause is 10 seconds or more
  await startPc();
  tell('asleep 600000');
  tell('start check'); // the alarm
  check('the alarm ends a pause that slept with the phone', await hears('ONGOING listening', 2500), all());
  tell('state');
  check('and is set again', /alarm=true stopped=false/.test(await hears('STATE')), all());

  await ask(PHONE, 'POST', '/api/push/unsubscribe', {}, token);
  await sleep(6500);
  tell('state');
  check('turned off on the PC, the app forgets its access and stops', /token=null alarm=false stopped=true/.test(await hears('STATE')) && /gone/.test(lastStatus()), all());
  // The app is told to stop just when the PC ends the connection.
  for (let i = 0; i < 10; i++) {
    await ask(PHONE, 'POST', '/api/push/subscribe', { app: true }, token);
    tell(`token ${token}`);
    tell('start');
    await hears('ONGOING listening');
    await sleep(500);
    await ask(PHONE, 'POST', '/api/push/unsubscribe', {}, token);
    tell('stop');
    await hears('OK stop');
  }
  await sleep(300);
  check('stopped at that moment, it leaves no notification behind', /gone/.test(lastStatus()), all());

  await ask(PHONE, 'POST', '/api/push/subscribe', { app: true }, token);
  tell(`token ${token}`);
  tell('start');
  await hears('ONGOING listening');
  await sleep(1500);
  await admin('DELETE', `/api/admin/devices/${device.id}`);
  await sleep(6500);
  tell('state');
  check('unpaired on the PC, too', /token=null alarm=false stopped=true/.test(await hears('STATE')), all());
  check('nothing in it failed on the way', !errors, errors.slice(0, 600));
} catch (e) {
  check('no error in the test', false, e.stack);
} finally {
  phone?.kill();
  if (pc?.exitCode === null) await stopPc();
}
console.log(`\n${passed}/${passed + failed} checks passed`);
process.exitCode = failed ? 1 : 0;
