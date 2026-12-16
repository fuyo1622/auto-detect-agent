// Live check with the real agents installed on this PC: start each one from Agent Monitor (remote control off),
// see it appear in the session list with its agent and folder, then close it and see it end.
//
//   npm run e2e:agents                 Codex, Antigravity and opencode
//   npm run e2e:agents -- --with-claude   also Claude Code
//
// Runs a separate copy of Agent Monitor on ports 17440/17441 with its own data folder and an empty fake Claude
// folder, so it cannot see or act on your real Claude sessions. Claude Code is left out by default because an
// installed Agent Monitor would see the test session end and may alert your phone. Windows Terminal is kept off the
// copy's PATH, so sessions open in console windows, which close by themselves when the test ends them.
// Nothing is sent to any agent: each one only starts and waits for input. Takes about a minute.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ADMIN = 17441;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-monitor-live-'));
const configFile = path.join(dir, 'config.json');
const withClaude = process.argv.includes('--with-claude');
fs.mkdirSync(path.join(dir, 'claude-home', 'sessions'), { recursive: true });
fs.writeFileSync(
  configFile,
  JSON.stringify({
    phonePort: 17440,
    adminPort: ADMIN,
    dryRun: false,
    tray: false,
    defaults: { keepAwake: 'off', autoReconnect: false },
    paths: { data: path.join(dir, 'data'), claudeHome: path.join(dir, 'claude-home'), claudeAppData: path.join(dir, 'claude-appdata') },
  }),
);
const work = ROOT; // a folder every agent can start in
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (ok, what) => {
  results.push({ ok, what });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}`);
};

function call(method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      { host: '127.0.0.1', port: ADMIN, method, path: p, headers: { 'X-Agent-Client': 'e2e', ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) }, timeout: 120000 },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(text));
          } catch {
            reject(new Error(`HTTP ${res.statusCode}: ${text.slice(0, 200)}`));
          }
        });
      },
    );
    req.on('error', reject);
    req.end(data);
  });
}

async function until(fn, ms, step = 1000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => undefined);
    if (v) return v;
    if (Date.now() > end) return undefined;
    await sleep(step);
  }
}

const env = {
  ...process.env,
  AGENT_MONITOR_CONFIG: configFile,
  PATH: (process.env.PATH ?? '').split(';').filter((d) => !/\\WindowsApps\\?$/i.test(d)).join(';'),
};
const agent = spawn(process.execPath, ['src/main.ts', '--no-tray'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
agent.stdout.on('data', (d) => fs.appendFileSync(path.join(dir, 'agent.out'), d));
agent.stderr.on('data', (d) => fs.appendFileSync(path.join(dir, 'agent.out'), d));
const started = Date.now();
const opened = [];

try {
  const ready = await until(() => call('GET', '/api/whoami').then((w) => w.admin), 30000);
  check(!!ready, 'Agent Monitor copy started');
  const st = await until(
    () => call('GET', '/api/state').then((s) => (s.agents?.length && s.agents.every((a) => !a.pending) ? s : undefined)),
    90000,
  );
  check(!!st, 'agents checked');
  const installed = (st?.agents ?? []).filter((a) => a.installed && (withClaude || a.id !== 'claude'));
  console.log(`      installed: ${installed.map((a) => `${a.name} ${a.version ?? '?'} (${a.signedIn === false ? 'not signed in' : (a.plan ?? 'signed in')})`).join(', ')}`);

  for (const a of installed) {
    const model = a.launchModels ? a.models[0]?.id : undefined;
    const r = await call('POST', '/api/launch', { agent: a.id, cwd: work, model, remote: false });
    check(r.ok, `${a.name}: started${model ? ` with model ${model}` : ''} (${r.message})`);
    if (!r.ok) continue;
    const s = await until(
      () =>
        call('GET', '/api/state').then((x) =>
          x.sessions.find((v) => v.agent === a.id && v.alive && v.pid && (v.startedAt ?? 0) >= started - 2000 && v.cwd?.toLowerCase() === work.toLowerCase() && !opened.includes(v.pid)),
        ),
      45000,
    );
    check(!!s, `${a.name}: listed as a session in ${path.basename(work)}${s ? ` (pid ${s.pid}, ${s.health})` : ''}`);
    if (s) {
      opened.push(s.pid);
      // Still running a few seconds later: the program accepted its arguments.
      await sleep(4000);
      const alive = await call('GET', '/api/state').then((x) => x.sessions.find((v) => v.key === s.key)?.alive);
      check(alive === true, `${a.name}: still running after 4 s (it accepted its arguments)`);
    }
  }

  const folders = await call('GET', '/api/folders');
  check(folders[0]?.path?.toLowerCase() === work.toLowerCase(), 'the folder is remembered first for next time');
} catch (e) {
  check(false, `error: ${e.message}`);
} finally {
  for (const pid of opened) spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
  if (opened.length) {
    const ended = await until(
      () => call('GET', '/api/state').then((x) => opened.every((pid) => !x.sessions.some((v) => v.pid === pid && v.alive))),
      20000,
    );
    check(!!ended, 'closed sessions are no longer shown as running');
  }
  await call('POST', '/api/admin/shutdown', {}).catch(() => {});
  await sleep(1000);
  agent.kill();
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed} of ${results.length} checks passed. Log: ${path.join(dir, 'agent.out')}`);
  process.exit(failed ? 1 : 0);
}
