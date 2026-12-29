// Browser test with two complete Agent Monitors on this PC ("Laptop" on ports 17460/17461 and "Tower" on 17470/17471,
// each with its own data) and a network between them that can be cut. The page of Laptop pairs Tower, works on it with
// a stand-in Antigravity, loses the connection in the middle of a reply and gets it back; a phone paired with Laptop
// watches the same conversation; then Tower takes the access away. Nothing reaches a real provider. About a minute.
// `npm run e2e:hosts` tests the source, `npm run e2e:hosts:exe` the built dist\AgentMonitor.exe. `--shots <folder>`
// also saves pictures of the pages.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { connectBrowser, openPage, ownEdge, sleep, startEdge, stopEdge } from './cdp.mjs';

ownEdge(17499);

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const EXE = process.argv.includes('--exe') ? path.join(ROOT, 'dist', 'AgentMonitor.exe') : undefined;
const SHOTS = process.argv.includes('--shots') ? process.argv[process.argv.indexOf('--shots') + 1] : undefined;
const HERE = path.join(os.tmpdir(), 'agent-monitor-hosts-e2e');
const results = [];
const check = (name, ok, extra = '') => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? '  PASS' : '  FAIL'}  ${name}${extra && !ok ? `  (${String(extra).replace(/\s+/g, ' ').slice(0, 400)})` : ''}`);
};
const step = (s) => console.log(`\n== ${s}`);

fs.rmSync(HERE, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });

class Host {
  constructor(name, admin) {
    Object.assign(this, { name, admin, phone: admin - 1, dir: path.join(HERE, name), project: path.join(HERE, name, `project-${name.toLowerCase()}`) });
    fs.mkdirSync(this.project, { recursive: true });
    const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: this.project, stdio: 'pipe' });
    git('init', '-q');
    fs.writeFileSync(path.join(this.project, 'README.md'), `# ${name}\n`);
    git('add', '.');
    git('commit', '-qm', 'init');
    fs.writeFileSync(
      path.join(this.dir, 'config.json'),
      JSON.stringify({
        phonePort: this.phone, adminPort: admin, dryRun: true, tray: false,
        paths: { data: path.join(this.dir, 'data'), claudeHome: path.join(this.dir, 'claude-home'), claudeAppData: path.join(this.dir, 'claude-appdata') },
        agents: { codex: { command: path.join(ROOT, 'test', 'fixtures', 'fake-codex.mjs') }, claude: { command: path.join(ROOT, 'test', 'fixtures', 'fake-claude.mjs') }, antigravity: { command: path.join(ROOT, 'test', 'fixtures', 'fake-agy.mjs') }, opencode: { enabled: false } },
      }),
    );
  }
  async start() {
    const env = { ...process.env, AGENT_MONITOR_CONFIG: path.join(this.dir, 'config.json'), FAKE_AGY_SLOW: '110', ...(EXE ? { LOCALAPPDATA: path.join(this.dir, 'localappdata') } : {}) };
    this.app = EXE
      ? spawn(EXE, ['--foreground'], { cwd: path.dirname(EXE), env, stdio: ['ignore', 'pipe', 'pipe'] })
      : spawn(process.execPath, [path.join(ROOT, 'src', 'main.ts'), '--foreground'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const s of [this.app.stdout, this.app.stderr]) s.on('data', (d) => fs.appendFileSync(path.join(this.dir, 'console.txt'), d));
    for (let i = 0; i < 150 && (await this.api('GET', '/api/ws/bootstrap'))?.status !== 200; i++) await sleep(200);
    return this;
  }
  async api(method, p, body) {
    const r = await fetch(`http://127.0.0.1:${this.admin}${p}`, { method, headers: { 'Content-Type': 'application/json', 'X-Agent-Client': 'e2e' }, body: body ? JSON.stringify(body) : undefined }).catch(() => undefined);
    return r && { status: r.status, json: await r.json().catch(() => ({})) };
  }
  async stop() {
    if (!this.app) return;
    await this.api('POST', '/api/admin/shutdown');
    for (let i = 0; i < 50 && this.app.exitCode === null; i++) await sleep(200);
    if (this.app.exitCode === null) this.app.kill();
  }
  log() {
    const f = path.join(this.dir, 'data', 'agent.log');
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
  }
}

const A = new Host('Laptop', 17461);
const B = new Host('Tower', 17471);

// The network between them.
const socks = new Set();
let up = true;
const wire = net.createServer((a) => {
  if (!up) return a.destroy();
  const b = net.connect(B.phone, '127.0.0.1');
  for (const s of [a, b]) {
    socks.add(s);
    s.on('error', () => {});
    s.on('close', () => (socks.delete(s), a.destroy(), b.destroy()));
  }
  a.pipe(b).pipe(a);
});
await new Promise((r) => wire.listen(0, '127.0.0.1', r));
const ADDRESS = `http://127.0.0.1:${wire.address().port}`;
const cut = () => {
  up = false;
  for (const s of socks) s.destroy();
};

/** One browser page with short helpers. */
async function open(browser, url, size) {
  const page = await openPage(browser, 'about:blank', { own: true });
  await page.page('Emulation.setDeviceMetricsOverride', { deviceScaleFactor: 1, mobile: false, ...size });
  await page.navigate(url);
  const q = JSON.stringify;
  return Object.assign(page, {
    text: (sel) => page.evaluate(`document.querySelector(${q(sel)})?.innerText ?? ''`),
    click: (sel) => page.evaluate(`(() => { const e = document.querySelector(${q(sel)}); if (!e) throw new Error('no ' + ${q(sel)}); e.click(); return true; })()`),
    type: (sel, v) => page.evaluate(`(() => { const e = document.querySelector(${q(sel)}); if (!e) throw new Error('no ' + ${q(sel)}); e.value = ${q(v)}; e.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`),
    pick: (sel, v) => page.evaluate(`(() => { const e = document.querySelector(${q(sel)}); if (!e) throw new Error('no ' + ${q(sel)}); if (e.type === 'radio' || e.type === 'checkbox') e.checked = ${v === undefined ? 'true' : `${q(v)} !== false`}; else e.value = ${q(v ?? '')}; e.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`),
    until: (sel, re, ms = 15000) => page.waitFor(`${re}.test(document.querySelector(${q(sel)})?.innerText ?? '')`, ms),
    has: (sel, ms = 15000) => page.waitFor(`!!document.querySelector(${q(sel)})`, ms),
    overflow: () => page.evaluate(`document.documentElement.scrollWidth > innerWidth + 1`),
    shot: async (name) => {
      if (!SHOTS) return;
      fs.mkdirSync(SHOTS, { recursive: true });
      const r = await page.page('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(SHOTS, `${name}.png`), Buffer.from(r.data, 'base64'));
    },
  });
}
const send = async (p, text) => {
  await p.type('#ws-input', text);
  await p.click('#ws-composer button[type=submit]');
};

let browser;
let page;
let tower;
let phone;
try {
  step(EXE ? 'start both packaged apps' : 'start both apps');
  await Promise.all([A.start(), B.start(), startEdge()]);
  for (const h of [A, B]) await h.api('PATCH', `/api/hosts/${(await h.api('GET', '/api/ws/bootstrap')).json.host.id}`, { displayName: h.name });
  const idA = (await A.api('GET', '/api/ws/bootstrap')).json.host.id;
  const idB = (await B.api('GET', '/api/ws/bootstrap')).json.host.id;
  check('two installations with their own identity', idA && idB && idA !== idB);
  browser = await connectBrowser();
  const DESKTOP = { width: 1280, height: 860 };
  page = await open(browser, `http://127.0.0.1:${A.admin}/`, DESKTOP);
  tower = await open(browser, `http://127.0.0.1:${B.admin}/#hosts`, DESKTOP);
  await page.has('#ws-input');
  check('with one computer there is no host selector', !(await page.evaluate(`!!document.querySelector('#ws-host')`)));
  await page.has('input[name=ws-new-profile]');
  check('the Gemini web app is not offered unless the config turns it on', !(await page.evaluate(`/Gemini \\(web\\)/.test(document.body.innerText)`)));

  step('pair Tower from Laptop’s page');
  await tower.has('[data-w=host-code]');
  await tower.click('[data-w=host-code]');
  await tower.has('.ws-code-big', 40000); // the first time, Tower makes its key first: up to 30 s on a busy PC
  const code = (await tower.text('.ws-code-big')).replace(/\D/g, '');
  const printB = await tower.evaluate(`document.querySelector('.ws-callout .ws-print').innerText`);
  check('Tower shows a code and its fingerprint', /^\d{6}$/.test(code) && /^([0-9A-F]{4} ){7}[0-9A-F]{4}$/.test(printB), `${code} ${printB}`);
  await page.click('[data-w=view][data-view=hosts]');
  await page.has('[data-w=host-add]');
  await page.click('[data-w=host-add]');
  await page.has('#ha-endpoint');
  await page.type('#ha-endpoint', 'http://192.168.1.20:7420');
  await page.type('#ha-code', code);
  await page.click('#ws-modal [type=submit]');
  await page.until('#ws-modal', '/https/i');
  check('an unencrypted address is refused', /https/i.test(await page.text('#ws-modal .ws-error')));
  await page.type('#ha-endpoint', ADDRESS);
  await page.click('#ws-modal [type=submit]');
  await page.has('#ha-name');
  check('before anything is sent, it shows who answers, with the same fingerprint', (await page.evaluate(`document.querySelector('#ws-modal .ws-print').innerText`)) === printB && /Tower/.test(await page.text('#ws-modal')));
  await page.shot('1-confirm-host');
  await page.pick('#ws-modal [name=same]');
  await page.click('#ws-modal [type=submit]');
  await page.until(`.ws-card[data-host="${idB}"]`, '/Online[^]*Antigravity/', 40000);
  check('Tower is listed as online with its system, version and agents', /Windows|Linux|macOS/.test(await page.text('#ws-main')) && /Antigravity/.test(await page.text(`.ws-card[data-host="${idB}"]`)), await page.text(`.ws-card[data-host="${idB}"]`));
  await page.shot('2-computers');
  // The list was asked for, then something changes, then the older answer arrives: it must not undo the change.
  await page.evaluate(`(() => { const f = window.fetch; window.fetch = async (...a) => { if (String(a[0]).includes('/api/admin/devices')) { window.fetch = f; window.asked = true; await new Promise((r) => (window.goOn = r)); } return f(...a); }; return true; })()`);
  await page.click('[data-w=view][data-view=settings]');
  await page.click('[data-w=view][data-view=hosts]');
  await page.waitFor(`window.asked === true`);
  await sleep(500);
  await A.api('PATCH', `/api/hosts/${idB}`, { displayName: 'Tower B' });
  await page.until('#ws-side', '/Tower B/');
  await page.evaluate(`window.goOn(), true`);
  await sleep(1000);
  check('an older list of computers doesn’t undo a newer change', /Tower B/.test(await page.text(`.ws-card[data-host="${idB}"]`)), await page.text(`.ws-card[data-host="${idB}"]`));
  await A.api('PATCH', `/api/hosts/${idB}`, { displayName: 'Tower' });
  await page.waitFor(`!/Tower B/.test(document.body.innerText)`);
  await tower.click('[data-w=view][data-view=settings]');
  await tower.click('[data-w=view][data-view=hosts]');
  await tower.until('#ws-main', '/Laptop/');
  check('Tower lists Laptop among the computers that may use it', /Laptop[\s\S]*Remove access/.test(await tower.text('#ws-main')));
  await tower.shot('3-tower-computers');

  step('work on Tower with Antigravity');
  await page.has('#ws-host');
  await page.pick('#ws-host', idB);
  await page.until('#ws-main', '/Start a conversation/');
  await page.waitFor(`!!document.querySelector('input[name=ws-new-profile][aria-label^=Antigravity]')`, 15000);
  check('the new conversation says that it runs on Tower', /The agent runs on Tower/.test(await page.text('#ws-main')) && (await page.evaluate(`document.querySelector('#ws-new-host').selectedOptions[0].text`)) === 'Tower');
  await page.pick('input[name=ws-new-profile][aria-label^=Antigravity]');
  await page.pick('input[name=ws-new-mode][value=agent]');
  await page.has('#ws-new-folder');
  await page.type('#ws-new-path', B.project);
  await page.click('[data-w=add-folder]');
  await page.until('#ws-toast', '/doesn’t let this one add folders yet/');
  check('a folder Tower doesn’t know can’t be added from Laptop', (await B.api('GET', '/api/ws/projects')).json.projects.length === 0);
  await tower.has('[data-w-change=device-folders]');
  await tower.pick('[data-w-change=device-folders]');
  await tower.until('#ws-toast', '/may add folders of this computer now/');
  await tower.shot('3b-tower-folders');
  await page.type('#ws-new-path', B.project);
  await page.click('[data-w=add-folder]');
  check('until Tower allows it', true);
  await page.waitFor(`[...document.querySelectorAll('#ws-new-folder option')].some((o) => o.value === ${JSON.stringify(B.project)})`, 15000);
  await page.pick('#ws-new-folder', B.project);
  await page.shot('4-new-on-tower');
  await send(page, 'run the check');
  await page.has('[data-w=perm][data-d=allow]', 20000);
  check('Tower’s permission request shows on Laptop, and the conversation says where it runs', /ran\.txt|echo|Run a command/i.test(await page.text('.ws-perm')) && /Tower/.test(await page.text('#ws-chat-hdr')));
  check('nothing ran before the answer', !fs.existsSync(path.join(B.project, 'ran.txt')));
  await page.shot('5-approval');
  const conv = await page.evaluate(`localStorage.getItem('ws.current@${idB}')`);
  await tower.evaluate(`location.hash = '#c=${conv}', true`);
  await tower.has('[data-w=perm][data-d=allow]');
  await page.click('[data-w=perm][data-d=allow]');
  await page.until('#ws-msgs', '/Allowed by/');
  await tower.until('#ws-msgs', '/Allowed by/');
  // The page says so before the agent has run it.
  for (let i = 0; i < 50 && !fs.existsSync(path.join(B.project, 'ran.txt')); i++) await sleep(100);
  check('approved on Laptop, it ran on Tower only', fs.existsSync(path.join(B.project, 'ran.txt')) && !fs.existsSync(path.join(A.project, 'ran.txt')));
  check('Tower’s own page shows who allowed it', /Allowed by .*Laptop/.test(await tower.text('.ws-perm')), await tower.text('.ws-perm'));
  if (!(await page.evaluate(`document.body.classList.contains('ws-panel-open')`))) await page.click('[data-w=panel]');
  await page.click('[data-w=panel-tab][data-tab=changes]');
  await page.until('#ws-panel', '/ran\\.txt/');
  check('Tower’s git changes show on Laptop', true);

  step('a phone watches the same conversation through Laptop');
  const paired = await fetch(`http://127.0.0.1:${A.phone}/api/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Agent-Client': 'e2e' }, body: JSON.stringify({ code: (await A.api('POST', '/api/admin/pairing', {})).json.code, name: 'iPhone' }) }).then((r) => r.json());
  phone = await open(browser, `http://127.0.0.1:${A.phone}/icons/favicon-32.png`, { width: 390, height: 844, mobile: true });
  await phone.evaluate(`localStorage.setItem('agentMonitor.token', ${JSON.stringify(paired.token)}), true`);
  await phone.navigate(`http://127.0.0.1:${A.phone}/`);
  await phone.has('#ws-input');
  check('a phone does not get the other computers by itself', !(await phone.evaluate(`!!document.querySelector('#ws-host')`)));
  await page.click('[data-w=view][data-view=hosts]');
  await page.has(`[data-w-change=device-hosts][data-id="${paired.device.id}"]`);
  await page.pick(`[data-w-change=device-hosts][data-id="${paired.device.id}"]`);
  await page.until('#ws-toast', '/may use the other computers/');
  await phone.has('#ws-host'); // without a reload
  await phone.evaluate(`location.hash = '#h=${idB}&c=${conv}', true`);
  await phone.until('#ws-msgs', '/run the check/');
  check('once allowed on the PC, it opens the conversation on Tower', /Tower/.test(await phone.text('#ws-chat-hdr')));

  step('the connection breaks in the middle of a reply');
  await page.click(`[data-w=open][data-id="${conv}"]`);
  await page.until('#ws-msgs', '/run the check/');
  await send(page, 'now a slow one');
  await page.until('#ws-msgs', '/part 4 /', 20000);
  await phone.until('#ws-msgs', '/part 4 /');
  check('both see the reply being written', true);
  await phone.shot('6-phone');
  check('nothing overflows sideways on the phone', !(await phone.overflow()));
  cut();
  await page.until('#ws-host-note', '/can’t be reached/', 20000);
  const frozen = await page.text('#ws-msgs');
  await page.shot('7-offline');
  check('Laptop says that Tower can’t be reached and keeps what it showed', /part 4 /.test(frozen) && !/part 60\b/.test(frozen));
  await send(page, 'typed while offline').catch(() => undefined);
  await sleep(300);
  check('a message is not accepted while it is offline, and stays in the box', (await page.evaluate(`document.querySelector('#ws-input').value`)) === 'typed while offline');
  await page.type('#ws-input', '');
  await tower.until('#ws-msgs', '/part 60\\b/', 20000);
  check('Tower finished the reply on its own', true);
  up = true;
  await page.click('[data-w=host-reconnect]').catch(() => undefined);
  await page.until('#ws-msgs', '/part 60\\b/', 30000);
  const whole = await page.evaluate(`[...document.querySelectorAll('#ws-msgs .r-assistant')].at(-1).querySelector('.md').innerText`);
  check('Laptop catches up by itself, nothing missing and nothing twice', whole.replace(/\s+/g, ' ').trim() === Array.from({ length: 60 }, (_, i) => `part ${i + 1}`).join(' '), whole);
  await phone.until('#ws-msgs', '/part 60\\b/', 20000);
  const users = (await B.api('GET', `/api/ws/conversations/${conv}`)).json.messages.filter((m) => m.role === 'user').length;
  check('no message was sent twice', users === 2, users);
  await page.waitFor(`document.querySelector('#ws-host-note').hidden`, 10000);
  await page.reload();
  await page.until('#ws-msgs', '/part 60\\b/', 20000);
  check('after a reload the page is on Tower again, in the same conversation', (await page.evaluate(`document.querySelector('#ws-host').value`)) === idB);

  step('stop from the phone, all computers together');
  await send(phone, 'slow again');
  await page.until('#ws-msgs', '/slow again/');
  await page.has('[data-w=stop]');
  await phone.has('[data-w=stop]');
  await phone.click('[data-w=stop]');
  await page.until('#ws-msgs', '/Interrupted/');
  check('stopped on the phone, both show it', /Interrupted/.test(await phone.waitFor(`/Interrupted/.test(document.querySelector('#ws-msgs').innerText)`, 10000).then(() => phone.text('#ws-msgs'))));
  await A.api('POST', '/api/ws/conversations', { title: 'Only on the laptop' });
  await page.pick('#ws-host', 'all');
  await page.until('.ws-side-scroll', '/Only on the laptop/');
  const side = await page.text('.ws-side-scroll');
  check('“All computers” lists both, each with its computer, none twice', /run the check[\s\S]*Tower/.test(side) && /Only on the laptop[\s\S]*Laptop/.test(side) && side.match(/Only on the laptop/g).length === 1 && side.match(/run the check/g).length === 1, side);
  await page.click('[data-w=view][data-view=active]');
  await page.until('#ws-main', '/Nothing is running|Workspace/');
  await page.shot('8-all-computers');
  await page.evaluate(`[...document.querySelectorAll('.ws-conv')].find((e) => /Only on the laptop/.test(e.innerText)).click(), true`);
  await page.waitFor(`document.querySelector('#ws-title')?.value === 'Only on the laptop'`, 10000);
  check('opening one of the other computer switches there', /Laptop/.test(await page.text('#ws-chat-hdr')));

  step('move a conversation from Laptop to Tower');
  const agyA = (await A.api('GET', '/api/ws/profiles')).json.profiles.find((p) => p.providerId === 'antigravity');
  const mine = (await A.api('POST', '/api/ws/conversations', { title: 'Tidy up', profileId: agyA.id })).json;
  const attach = async (name, type, data) => (await (await fetch(`http://127.0.0.1:${A.admin}/api/ws/attachments?name=${name}`, { method: 'POST', headers: { 'Content-Type': type, 'X-Agent-Client': 'e2e' }, body: data })).json()).id;
  const attachmentIds = [await attach('plan.txt', 'text/plain', 'The plan: tidy up'), await attach('secret.txt', 'text/plain', 'stays here')];
  await A.api('POST', `/api/ws/conversations/${mine.id}/messages`, { text: '不能修改資料庫，也不要使用付費功能。', attachmentIds });
  await page.evaluate(`location.hash = '#c=${mine.id}', true`);
  await page.until('#ws-msgs', '/Hello from/');
  await page.click('[data-w=pin-text][data-id]');
  await page.has('#ws-modal textarea[name=value]');
  await page.click('#ws-modal [type=submit]');
  await page.until('#ws-toast', '/Kept/');
  await page.click('[data-w=menu]');
  await page.click('[data-w=move]');
  await page.has('#mv-text');
  await page.has('#mv-profile');
  check('it shows exactly what will be sent, with the Chinese limit and the pin', /不能修改資料庫，也不要使用付費功能。/.test(await page.evaluate(`document.querySelector('#mv-text').value`)) && /Pinned requirements/.test(await page.text('#ws-modal')));
  check('its files are listed, ticked at first', (await page.evaluate(`document.querySelectorAll('[data-w-change=mv-file]:checked').length`)) === 2 && /and 2 files/.test(await page.text('#ws-modal')), await page.text('#ws-modal'));
  await page.shot('9-move');
  await page.evaluate(`[...document.querySelectorAll('.ws-move-files label')].find((l) => /secret/.test(l.innerText)).querySelector('input').click(), true`);
  await page.until('#ws-modal', '/and 1 file /');
  const count = async () => (await B.api('GET', '/api/ws/conversations')).json.conversations.length;
  const before = await count();
  await page.click('[data-w=move-go]');
  await sleep(400);
  check('without the tick nothing is sent', (await count()) === before);
  await page.pick('#mv-consent');
  await page.click('[data-w=move-go]');
  await page.until('#ws-msgs', '/from Laptop/', 15000);
  const moved = (await B.api('GET', '/api/ws/conversations')).json.conversations.find((c) => c.title === 'Tidy up');
  const came = (await B.api('GET', `/api/ws/conversations/${moved.id}`)).json.messages[0].content.filter((b) => b.attachmentId);
  check('the picked file came along, the other one didn’t', came.length === 1 && came[0].name === 'plan.txt' && /plan\.txt/.test(await page.text('#ws-msgs')), JSON.stringify(came));
  check('a new conversation starts on Tower; the original stays', /Tower/.test(await page.text('#ws-chat-hdr')) && (await count()) === before + 1 && (await A.api('GET', `/api/ws/conversations/${mine.id}`)).json.messages.length === 2);

  step('Tower needs an answer: Laptop’s phones hear of it');
  // The stand-in for a phone: the Android app's own connection, so nothing goes to a push service.
  const as = { Authorization: `Bearer ${paired.token}`, 'X-Agent-Client': 'e2e', 'Content-Type': 'application/json' };
  const phoneApi = (p, init) => fetch(`http://127.0.0.1:${A.phone}${p}`, { headers: as, ...init });
  await phoneApi('/api/push/subscribe', { method: 'POST', body: '{"app":true}' });
  const listening = await phoneApi('/api/push/stream');
  let heard = '';
  const reading = (async () => { for await (const part of listening.body.pipeThrough(new TextDecoderStream())) heard += part; })().catch(() => undefined);
  await B.api('POST', `/api/ws/conversations/${conv}/messages`, { text: 'run it once more' });
  for (let i = 0; i < 80 && !/data:/.test(heard); i++) await sleep(150);
  const push = JSON.parse(/^data: (.*)$/m.exec(heard)?.[1] ?? '{}');
  check('the push names the computer and leads to the conversation there', push.title === 'Approval needed · Tower' && push.url === `/#h=${idB}&c=${conv}`, heard);
  const { permissions = [] } = (await B.api('GET', `/api/ws/conversations/${conv}`)).json;
  for (const x of permissions.filter((x) => x.status === 'pending')) await B.api('POST', `/api/ws/conversations/${conv}/permissions/${encodeURIComponent(x.id)}`, { decision: 'deny' });
  await phoneApi('/api/push/unsubscribe', { method: 'POST' });
  await reading;

  step('phone layout of the new pages');
  await phone.evaluate(`document.querySelector('[data-w=drawer]').click(), true`);
  await sleep(300);
  check('the host selector is in the drawer', await phone.evaluate(`(() => { const r = document.querySelector('#ws-host').getBoundingClientRect(); return r.width > 100 && r.left >= 0 && r.right <= innerWidth; })()`));
  await phone.shot('10-phone-drawer');
  for (const v of ['hosts', 'active', 'accounts']) {
    await phone.evaluate(`document.querySelector('[data-w=view][data-view=${v}]').click(), true`);
    await sleep(400);
    check(`nothing overflows sideways: ${v}`, !(await phone.overflow()));
    await phone.shot(`11-phone-${v}`);
  }
  check('a phone can’t manage computers', !(await phone.evaluate(`!!document.querySelector('[data-w=host-add], [data-w=host-remove], [data-w=host-code]')`)));

  step('Tower takes the access away');
  await tower.evaluate(`document.querySelector('[data-w=view][data-view=hosts]').click(), true`);
  await tower.has('[data-w=device-remove]');
  await tower.click('[data-w=device-remove]');
  await tower.has('[data-w=modal-ok]');
  await tower.click('[data-w=modal-ok]');
  await page.click('[data-w=view][data-view=hosts]');
  await page.until('#ws-main', '/Access was removed/', 15000);
  check('Laptop shows that its access was removed, and offers to pair again', /Pair again/.test(await page.text(`.ws-card[data-host="${idB}"]`)));
  await page.shot('12-revoked');
  const refused = await A.api('GET', `/api/hosts/${idB}/api/ws/conversations`);
  check('and nothing on Tower can be read any more', refused.status === 409 && refused.json.code === 'host_unauthorized', JSON.stringify(refused));
  await page.click(`[data-w=host-remove][data-id="${idB}"]`);
  await page.has('[data-w=modal-ok]');
  await page.click('[data-w=modal-ok]');
  await page.waitFor(`!document.querySelector('#ws-host')`, 10000);
  check('removed here, Laptop is on its own again', /Only on the laptop/.test(await page.waitFor(`/Only on the laptop/.test(document.querySelector('#ws-side').innerText)`, 10000).then(() => page.text('#ws-side'))));

  // Refused requests (400, 403…) are shown in the console by the browser itself; they are part of this test.
  for (const [name, p] of Object.entries({ page, tower, phone })) {
    const errors = p.consoleErrors.filter((x) => !/Failed to load resource/.test(x));
    check(`no script errors on the ${name}`, errors.length === 0, errors.join(' ; '));
  }
} catch (e) {
  check(`unexpected failure: ${e.message}`, false);
  await page?.shot('error-page').catch(() => undefined);
  await phone?.shot('error-phone').catch(() => undefined);
  console.log(`page: ${(await page?.text('#ws').catch(() => ''))?.replace(/\s+/g, ' ').slice(0, 900)}`);
} finally {
  browser?.close();
  wire.close();
  cut();
  await Promise.all([stopEdge(), A.stop(), B.stop()]);
}
for (const h of [A, B]) {
  const errors = h.log().split('\n').filter((l) => / ERROR /.test(l));
  check(`no errors in ${h.name}’s log`, errors.length === 0, errors.join(' | '));
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed${failed.length ? `; FAILED: ${failed.map((f) => f.name).join('; ')}` : ''}`);
process.exitCode = failed.length ? 1 : 0;
