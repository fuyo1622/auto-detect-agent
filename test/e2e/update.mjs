// Agent Monitor updating itself, with the built dist\AgentMonitor.exe "installed" in a sandbox: its program folder, Start
// menu, Settings > Apps entry, data and ports (17430/17431) are stand-ins, and so is the place that publishes updates.
// It takes a signed update (asked for by a phone that may), refuses a changed one, replaces itself and answers again; then a version that can't start
// is taken back. The app's window opens for a moment. About two minutes. `npm run build` first, then `npm run e2e:update`.
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { exeVersion } from '../../scripts/release.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const BUILT = path.join(ROOT, 'dist', 'AgentMonitor.exe');
const HERE = path.join(os.tmpdir(), 'agent-monitor-update-e2e');
const LOCAL = path.join(HERE, 'local');
const INSTALLED = path.join(LOCAL, 'Programs', 'AgentMonitor', 'AgentMonitor.exe');
const UPDATES = path.join(LOCAL, 'AgentMonitor', 'updates');
const PROGRAMS = path.join(HERE, 'start-menu');
const ENTRY = 'HKCU:\\Software\\AgentMonitorTest-update-e2e';
const [PHONE, ADMIN] = [17430, 17431];
const results = [];
const check = (name, ok, extra = '') => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? '  PASS' : '  FAIL'}  ${name}${extra && !ok ? `  (${String(extra).slice(0, 400)})` : ''}`);
};
const step = (s) => console.log(`\n== ${s}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 30000) => {
  for (const end = Date.now() + ms; ; await sleep(200)) {
    const v = await fn();
    if (v || Date.now() > end) return v;
  }
};
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const ps = (script, extra = {}) => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', env: { ...process.env, ...extra } }).trim();

fs.rmSync(HERE, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
for (const d of [path.dirname(INSTALLED), PROGRAMS, path.join(HERE, 'no-tailscale')]) fs.mkdirSync(d, { recursive: true });
fs.copyFileSync(BUILT, INSTALLED);
const exe = fs.readFileSync(BUILT);
// The same program with a few bytes after its end: another file, and it still runs.
const next = Buffer.concat([exe, Buffer.from('newer')]);
const broken = Buffer.concat([exe, Buffer.from('newest')]);
const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
check('the release script reads the version of the exe', exeVersion(exe) === version, exeVersion(exe));

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const note = (file, version) => {
  const signed = JSON.stringify({ app: 'agent-monitor', version, url: 'AgentMonitor.exe', size: file.length, sha256: sha(file) });
  return JSON.stringify({ signed, signature: crypto.sign(null, Buffer.from(signed), privateKey).toString('base64') });
};
const published = {};
const feed = http.createServer((req, res) => (published[req.url] ? res.end(published[req.url]) : res.writeHead(404).end()));
await new Promise((r) => feed.listen(0, '127.0.0.1', r));
fs.writeFileSync(
  path.join(HERE, 'config.json'),
  JSON.stringify({
    phonePort: PHONE, adminPort: ADMIN, tray: false, checkUpdates: false,
    selfUpdate: { feed: `http://127.0.0.1:${feed.address().port}/update.json`, keys: [publicKey.export({ format: 'der', type: 'spki' }).toString('base64')] },
    paths: { data: path.join(HERE, 'data'), claudeHome: path.join(HERE, 'claude-home'), claudeAppData: path.join(HERE, 'claude-appdata'), tailscale: path.join(HERE, 'no-tailscale') },
    agents: { codex: { enabled: false }, claude: { enabled: false }, antigravity: { enabled: false }, opencode: { enabled: false } },
  }),
);
const env = { ...process.env, LOCALAPPDATA: LOCAL, AGENT_MONITOR_CONFIG: path.join(HERE, 'config.json'), AM_PROGRAMS: PROGRAMS, AM_UNINSTALL: ENTRY };
delete env.AGENT_MONITOR_CHILD;
const api = async (method, p, body) => {
  const r = await fetch(`http://127.0.0.1:${ADMIN}${p}`, { method, headers: { 'Content-Type': 'application/json', 'X-Agent-Client': 'e2e' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000) }).catch(() => undefined);
  return r && { status: r.status, json: await r.json().catch(() => ({})) };
};
/** The same from a paired phone. */
const phone = async (method, p, body) => {
  const r = await fetch(`http://127.0.0.1:${PHONE}${p}`, { method, headers: { 'Content-Type': 'application/json', 'X-Agent-Client': 'e2e', Authorization: `Bearer ${token}` }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000) }).catch(() => undefined);
  return r && { status: r.status, json: await r.json().catch(() => ({})) };
};
let token;
const update = async () => (await api('GET', '/api/admin/update'))?.json;
const startedAt = async () => (await api('GET', '/api/state'))?.json?.agent?.startedAt;
const last = () => { try { return JSON.parse(fs.readFileSync(path.join(UPDATES, 'last.json'), 'utf8')); } catch { return undefined; } };
const windowExe = path.join(LOCAL, 'AgentMonitor', 'app', 'window', 'AgentMonitorApp.exe');
const windows = () => Number(ps('@(Get-Process -Name AgentMonitorApp -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $env:WIN }).Count', { WIN: windowExe }));

let blocker;
try {
  step('an installed copy that finds an update');
  spawn(INSTALLED, ['--background'], { env, cwd: path.dirname(INSTALLED), stdio: 'ignore', windowsHide: true, detached: true }).unref();
  check('the installed copy runs, and can update itself', await until(async () => (await update())?.supported === true, 40000), JSON.stringify(await update()));
  check('nothing is published yet', (await api('POST', '/api/admin/update/check', {})).json.latest === undefined);
  check('and nothing to install is refused', (await api('POST', '/api/admin/update/install', {})).status === 409);
  published['/update.json'] = note(next, '98.0.0');
  published['/AgentMonitor.exe'] = broken; // not the file that was signed
  check('a newer version is found', (await api('POST', '/api/admin/update/check', {})).json.latest === '98.0.0');
  const first = await startedAt();

  step('a file that was changed on the way');
  await api('POST', '/api/admin/update/install', {});
  const refused = await until(async () => { const u = await update(); return u?.error && u.state === 'idle' && u; });
  check('is deleted, and this version keeps running', /isn’t the one that was published/.test(refused?.error ?? '') && !fs.readdirSync(UPDATES).some((f) => /exe|part/.test(f)) && (await startedAt()) === first, JSON.stringify(refused));

  step('the published file, from a phone');
  published['/AgentMonitor.exe'] = next;
  token = (await phone('POST', '/api/pair', { code: (await api('POST', '/api/admin/pairing')).json.code, name: 'Self-test phone' })).json.token;
  check('a phone may not do it by itself', (await phone('POST', '/api/update/install', {})).status === 403 && (await phone('POST', '/api/admin/update/install', {})).status === 404);
  await api('PATCH', `/api/admin/devices/${(await api('GET', '/api/admin/devices')).json[0].id}`, { updates: true });
  check('one that is allowed to sees the new version', (await phone('GET', '/api/update')).json.latest === '98.0.0');
  await phone('POST', '/api/update/install', {});
  const again = await until(async () => { const s = await startedAt(); return s && s !== first && s; }, 90000);
  check('the new version runs', !!again);
  check('from the program folder', sha(fs.readFileSync(INSTALLED)) === sha(next));
  check('and the phone gets its answer there', await until(async () => (await phone('GET', '/api/update'))?.status === 200, 10000));
  check('the installer finished', await until(() => last()?.ok === true, 60000), JSON.stringify(last()));
  check('its shortcut and its entry in Settings > Apps are the sandbox’s', fs.existsSync(path.join(PROGRAMS, 'Agent Monitor.lnk')) && ps('(Get-ItemProperty $env:K).DisplayName', { K: ENTRY }) === 'Agent Monitor');
  check('the window is open again', await until(() => windows() === 1, 20000));

  step('a version that can’t start here');
  published['/update.json'] = note(broken, '99.0.0');
  published['/AgentMonitor.exe'] = broken;
  await api('POST', '/api/admin/update/check', {});
  await api('POST', '/api/admin/update/install', {});
  // As soon as the running version has stopped, something else takes its port: the new one can't start.
  await until(async () => !(await api('GET', '/api/whoami')), 60000);
  blocker = net.createServer((s) => s.destroy());
  check('the new version is kept from starting', await until(() => new Promise((r) => { blocker.once('error', () => r(false)); blocker.listen(PHONE, '127.0.0.1', () => r(true)); }), 10000));
  const undone = await until(() => last()?.ok === false && last(), 100000);
  blocker.close();
  check('that is noticed', undone?.version && /was put back/.test(undone.error), JSON.stringify(last()));
  const back = await until(async () => { const u = await update(); return u?.error && u; }, 60000);
  check('the version from before runs again and says what happened', /was put back/.test(back?.error ?? ''), JSON.stringify(back));
  check('it is the same file as before', sha(fs.readFileSync(INSTALLED)) === sha(next));
} catch (e) {
  check(`unexpected failure: ${e.stack}`, false);
} finally {
  blocker?.close();
  feed.close();
  await api('POST', '/api/admin/shutdown');
  if (fs.existsSync(windowExe)) try { execFileSync(windowExe, ['--config', path.join(path.dirname(windowExe), 'window.json'), '--close'], { timeout: 12000 }); } catch { /* not open */ }
  await until(async () => !(await api('GET', '/api/whoami')), 15000);
  ps('Remove-Item -Path $env:K -Recurse -Force -ErrorAction SilentlyContinue', { K: ENTRY });
}
const logFile = path.join(HERE, 'data', 'agent.log');
const errors = (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '').split('\n').filter((l) => / ERROR /.test(l) && !/cannot listen on ports/.test(l));
check('no other errors in the log', errors.length === 0, errors.join(' | '));
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed${failed.length ? `; FAILED: ${failed.map((f) => f.name).join('; ')}` : ''}`);
process.exit(failed.length ? 1 : 0);
