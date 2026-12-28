// Browser test of the AI workspace: the real app from source in headless Edge, with stand-in programs for Codex and
// Claude Code (test/fixtures), its own data folder and ports 17440/17441. Nothing reaches a real provider or account.
// It checks a chat reply, agent mode with an approval and a file change, Stop, provider switching with consent,
// attached files, changing a message and answering again, putting files back, backups, a question for the Gemini web app (copying and opening are caught), updating a program (a stand-in registry and updater), the phone view, the monitor switch, starting Tailscale (a stand-in
// too, the real one is not touched), and that the page logs no errors. About a minute. `npm run e2e:workspace` tests the
// source, `npm run e2e:workspace:exe` the built dist\AgentMonitor.exe (it unpacks into a sandbox, not the installed copy).
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { CLAUDE_ID, writeLocal } from '../fixtures/local.mjs';
import { pdf } from '../fixtures/pdf.mjs';
import { connectBrowser, openPage, ownEdge, sleep, startEdge, stopEdge } from './cdp.mjs';

ownEdge(17498);

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const EXE = process.argv.includes('--exe') ? path.join(ROOT, 'dist', 'AgentMonitor.exe') : undefined;
const HERE = path.join(os.tmpdir(), 'agent-monitor-ws-e2e');
const DATA = path.join(HERE, 'data');
const PROJECT = path.join(HERE, 'project');
const ADMIN = 'http://127.0.0.1:17441';
const results = [];
const check = (name, ok, extra = '') => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? '  PASS' : '  FAIL'}  ${name}${extra ? `  (${String(extra).slice(0, 300)})` : ''}`);
};
const step = (s) => console.log(`\n== ${s}`);

fs.rmSync(HERE, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
fs.mkdirSync(PROJECT, { recursive: true });
const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: PROJECT, stdio: 'pipe' });
git('init', '-q');
fs.writeFileSync(path.join(PROJECT, 'README.md'), '# e2e\n');
fs.copyFileSync(path.join(ROOT, 'test', 'fixtures', 'fake-codex.mjs'), path.join(HERE, 'fake-codex.mjs')); // a copy, so it can look updated
git('add', '.');
git('commit', '-qm', 'init');
// Conversations the agents had on this PC before, to import.
const CLAUDE_HOME = path.join(HERE, 'claude-home');
writeLocal({ claudeHome: CLAUDE_HOME, agyHome: path.join(HERE, 'gemini', 'antigravity-cli'), folder: PROJECT });
// A stand-in for Tailscale's two programs, compiled here. It is off until its app is opened.
const TAILSCALE = path.join(HERE, 'tailscale');
const ts = (name) => path.join(TAILSCALE, 'state', name);
fs.mkdirSync(path.join(TAILSCALE, 'state'), { recursive: true });
for (const [name, target] of [['tailscale.exe', 'exe'], ['tailscale-ipn.exe', 'winexe']])
  execFileSync('C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe', ['-nologo', `-target:${target}`, `-out:${path.join(TAILSCALE, name)}`, path.join(ROOT, 'test', 'fixtures', 'FakeTailscale.cs')]);
fs.writeFileSync(ts('daemon-down'), '1');
fs.writeFileSync(ts('slow'), '1');
fs.writeFileSync(ts('serving'), 'http://127.0.0.1:17440');
// The version list Agent Monitor asks (a stand-in for the npm registry).
const lookups = [];
const registry = http.createServer((req, res) => {
  lookups.push(req.url);
  res.end(JSON.stringify({ latest: req.url.includes('codex') ? '0.2.0' : '2.0.0', stable: '2.0.0' }));
});
await new Promise((r) => registry.listen(0, '127.0.0.1', r));
const CODEX_STATE = path.join(HERE, 'codex-version.txt');
fs.writeFileSync(
  path.join(HERE, 'config.json'),
  JSON.stringify({
    phonePort: 17440,
    adminPort: 17441,
    dryRun: false, // the update really runs, on the stand-in; the real agents are off or replaced below
    updateRegistry: `http://127.0.0.1:${registry.address().port}`,
    tray: false,
    geminiWeb: true, // hidden by default
    paths: { data: DATA, claudeHome: CLAUDE_HOME, agyHome: path.join(HERE, 'gemini', 'antigravity-cli'), claudeAppData: path.join(HERE, 'claude-appdata'), tailscale: TAILSCALE },
    agents: { codex: { command: path.join(HERE, 'fake-codex.mjs') }, claude: { command: path.join(ROOT, 'test', 'fixtures', 'fake-claude.mjs') }, antigravity: { enabled: false, command: path.join(ROOT, 'test', 'fixtures', 'fake-agy.mjs') }, opencode: { enabled: false } },
  }),
);

step(EXE ? 'start the packaged app' : 'start the app from source');
const logFile = path.join(HERE, 'console.txt');
const env = { ...process.env, FAKE_CODEX_STATE: CODEX_STATE, FAKE_CODEX_FOLDER: PROJECT, AGENT_MONITOR_CONFIG: path.join(HERE, 'config.json'), ...(EXE ? { LOCALAPPDATA: path.join(HERE, 'localappdata') } : {}) };
const startApp = () => {
  const p = EXE
    ? spawn(EXE, ['--foreground'], { cwd: path.dirname(EXE), env, stdio: ['ignore', 'pipe', 'pipe'] })
    : spawn(process.execPath, [path.join(ROOT, 'src', 'main.ts'), '--foreground'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  p.stdout.on('data', (d) => fs.appendFileSync(logFile, d));
  p.stderr.on('data', (d) => fs.appendFileSync(logFile, d));
  return p;
};
let app = startApp();
const api = async (method, p, body) => {
  const r = await fetch(ADMIN + p, { method, headers: { 'Content-Type': 'application/json', 'X-Agent-Client': 'e2e' }, body: body ? JSON.stringify(body) : undefined }).catch(() => undefined);
  return r && { status: r.status, json: await r.json().catch(() => ({})) };
};
for (let i = 0; i < 100 && (await api('GET', '/api/ws/bootstrap'))?.status !== 200; i++) await sleep(200);
check('the workspace answers', (await api('GET', '/api/ws/bootstrap'))?.status === 200);

let page;
let browser;
try {
  await startEdge();
  browser = await connectBrowser();
  page = await openPage(browser, 'about:blank');
  await page.page('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await page.navigate(`${ADMIN}/`);
  const $text = (sel) => page.evaluate(`document.querySelector(${JSON.stringify(sel)})?.innerText ?? ''`);
  const click = (sel) => page.evaluate(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) throw new Error('no ' + ${JSON.stringify(sel)}); e.click(); return true; })()`);
  const type = (sel, text) => page.evaluate(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.value = ${JSON.stringify(text)}; e.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  const sendText = async (text) => {
    await type('#ws-input', text);
    await click('#ws-composer button[type=submit]');
  };
  const lastReply = () => page.evaluate(`[...document.querySelectorAll('#ws-msgs .ws-msg')].at(-1)?.innerText ?? ''`);
  const idle = () => page.waitFor(`!document.querySelector('[data-w=stop]') || document.querySelector('[data-w=stop]').hidden`, 20000);

  step('chat with Codex (stand-in)');
  await page.waitFor(`!!document.querySelector('#ws-input') && !document.body.classList.contains('v-monitor')`);
  check('the workspace is the default view', await page.evaluate(`getComputedStyle(document.querySelector('#app')).display === 'none'`));
  const side = await $text('#ws-side');
  check('the sidebar has new conversation, search and accounts', /\bNew\b/.test(side) && !!(await page.evaluate(`!!document.querySelector('#ws-search')`)) && /Agents|Accounts/i.test(side), side.replace(/\s+/g, ' ').slice(0, 200));
  const checked = await page.evaluate(`document.querySelector('input[name=ws-new-profile]:checked')?.getAttribute('aria-label')`);
  check('the default profile is preselected', /Codex/i.test(checked ?? ''), checked);
  await sendText('Say hello please');
  await page.waitFor(`[...document.querySelectorAll('#ws-msgs .ws-msg')].at(-1)?.innerText.includes('Hello from fake Codex')`, 20000);
  await idle();
  const reply = await lastReply();
  check('the reply arrives, rendered as Markdown', await page.evaluate(`!![...document.querySelectorAll('#ws-msgs .ws-msg')].at(-1)?.querySelector('strong')`), reply.slice(0, 120));
  check('the reply says which model and that it is the subscription', /fake-model/.test(reply) && /Subscription/i.test(reply), reply.replace(/\s+/g, ' ').slice(0, 200));
  const title = await page.evaluate(`document.querySelector('#ws-title')?.value ?? document.querySelector('#ws-title')?.innerText`);
  check('the conversation is named after the first message', /Say hello/.test(title ?? ''), title);
  check('it is listed in the sidebar', /Say hello/.test(await $text('#ws-side')));

  step('model and thinking level, chosen apart');
  const options = (sel) => page.evaluate(`[...document.querySelectorAll('${sel} option')].map(o => (o.selected ? '*' : '') + o.textContent.trim()).join(', ')`);
  const pick = (sel, value) => page.evaluate(`(() => { const s = document.querySelector('${sel}'); s.value = ${JSON.stringify('VALUE')}; s.dispatchEvent(new Event('change', { bubbles: true })); return s.value; })()`.replace('VALUE', value));
  check('the levels of the default model are offered, with its own default named', (await options('#ws-effort')) === '*Thinking: default (Medium), Thinking: Low, Thinking: Medium, Thinking: High, Thinking: Extra high', await options('#ws-effort'));
  await pick('#ws-effort', 'high');
  await page.waitFor(`/High/.test(document.querySelector('.ws-prof')?.innerText ?? '')`, 10000);
  await sendText('Say hello again');
  await page.waitFor(`/fake-model · High/.test([...document.querySelectorAll('#ws-msgs .ws-msg')].at(-1)?.innerText ?? '')`, 20000).catch(() => undefined);
  await idle();
  check('the reply says at which level it was written', /fake-model · High/.test(await lastReply()), (await lastReply()).replace(/\s+/g, ' ').slice(0, 160));
  await pick('#ws-model', 'fake-mini');
  await page.waitFor(`document.querySelectorAll('#ws-effort option').length === 3`, 10000).catch(() => undefined);
  check('another model brings its own levels and keeps the chosen one if it has it', (await options('#ws-effort')) === 'Thinking: default (Low), Thinking: Low, *Thinking: High', await options('#ws-effort'));

  step('agent mode in a project folder, with approvals');
  await click('[data-w=new]');
  await page.waitFor(`!!document.querySelector('input[name=ws-new-mode][value=agent]')`);
  await page.evaluate(`(() => { const r = document.querySelector('input[name=ws-new-mode][value=agent]'); r.checked = true; r.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await page.waitFor(`!!document.querySelector('#ws-new-path')`);
  await type('#ws-new-path', PROJECT);
  await click('[data-w=add-folder]');
  await page.waitFor(`[...document.querySelectorAll('#ws-new-folder option')].some(o => o.selected && o.value === ${JSON.stringify(PROJECT)})`, 10000).catch(() => undefined);
  const folderOk = await page.evaluate(`document.querySelector('#ws-new-folder')?.value === ${JSON.stringify(PROJECT)}`);
  check('a typed project folder is accepted and selected', folderOk);
  await sendText('run the tests then edit the file');
  await page.waitFor(`!!document.querySelector('[data-w=perm][data-d=allow]')`, 20000);
  const card = await page.evaluate(`document.querySelector('[data-w=perm]').closest('.ws-perm, .ws-block, div').parentElement.innerText`);
  check('a command approval card shows what will run', /echo hello-from-fake/.test(card), card.replace(/\s+/g, ' ').slice(0, 200));
  check('the sidebar shows it needs approval', /Needs approval/i.test(await $text('#ws-side')));
  await click('[data-w=perm][data-d=allow]');
  await page.waitFor(`document.querySelectorAll('[data-w=perm][data-d=allow]').length === 1 && /hello\\.txt/.test(document.querySelector('[data-w=perm]').closest('div').parentElement.innerText)`, 20000).catch(() => undefined);
  await page.waitFor(`!!document.querySelector('[data-w=perm][data-d=allow]')`, 20000);
  await click('[data-w=perm][data-d=allow]');
  await idle();
  await sleep(300);
  check('the allowed change was made', fs.existsSync(path.join(PROJECT, 'hello.txt')));
  const msgs = await page.evaluate(`document.querySelector('#ws-msgs').innerText`);
  check('the command output is shown', /hello-from-fake/.test(msgs));
  await page.evaluate(`document.body.classList.contains('ws-panel-open') || document.querySelector('[data-w=panel]').click(), true`);
  await page.waitFor(`!!document.querySelector('[data-w=panel-tab][data-tab=changes]')`);
  await click('[data-w=panel-tab][data-tab=changes]');
  await page.waitFor(`/hello\\.txt/.test(document.querySelector('#ws-panel').innerText)`, 10000).catch(() => undefined);
  const panel = await $text('#ws-panel');
  check('the Changes panel lists the new file and its diff', /hello\.txt/.test(panel) && /hello from fake codex/.test(panel), panel.replace(/\s+/g, ' ').slice(0, 200));
  await click('[data-w=panel-tab][data-tab=task]');
  await page.waitFor(`/Next|Remaining|Objective/i.test(document.querySelector('#ws-panel').innerText)`, 10000).catch(() => undefined);
  check('the Task panel shows the checkpoint', /Objective|Next/i.test(await $text('#ws-panel')));

  step('Stop a slow reply');
  await sendText('something slow');
  await page.waitFor(`/word3/.test([...document.querySelectorAll('#ws-msgs .ws-msg')].at(-1)?.innerText ?? '')`, 15000);
  await click('[data-w=stop]');
  await idle();
  const stopped = await lastReply();
  check('Stop keeps what arrived and marks it interrupted', /word3/.test(stopped) && !/word59/.test(stopped) && /Interrupted|Stopped/i.test(stopped), stopped.replace(/\s+/g, ' ').slice(-120));

  step('Codex asks a question with options');
  await sendText('a meanwhile quiz');
  await page.waitFor(`!!document.querySelector('.ws-ask.st-pending')`, 15000);
  const ask = await $text('.ws-ask.st-pending');
  check('the question shows with its options and room for an own answer', /Codex asks/.test(ask) && /Which colour\?/.test(ask) && (await page.evaluate(`document.querySelectorAll('.ws-ask .ws-ask-opt').length === 2 && !!document.querySelector('.ws-ask [data-own]')`)), ask.replace(/\s+/g, ' '));
  check('the sidebar says that it has a question', /Has a question/.test(await $text('#ws-side')));
  await page.waitFor(`document.querySelector('#ws-ask-jump')?.hidden === false`, 15000).catch(() => undefined);
  await click('#ws-ask-jump');
  await page.evaluate(`(() => { const f = document.querySelector('.ws-ask [data-own]'); f.focus(); window.askField = f; return true; })()`);
  await page.page('Input.insertText', { text: 'dark ' });
  const steps = await page.evaluate(`document.querySelectorAll('.ws-tool').length`);
  await page.waitFor(`document.querySelectorAll('.ws-tool').length > ${steps} + 1`, 10000).catch(() => undefined);
  await page.page('Input.insertText', { text: 'green' });
  const typing = await page.evaluate(`(() => { const f = document.querySelector('.ws-ask [data-own]'); const b = document.querySelector('#ws-msgs').getBoundingClientRect(); const r = f.getBoundingClientRect(); return { same: f === window.askField && f === document.activeElement, value: f.value, seen: r.top >= b.top && r.bottom <= b.bottom, steps: document.querySelectorAll('.ws-tool').length }; })()`);
  check('typing goes on undisturbed while the agent works below it', typing.same && typing.value === 'dark green' && typing.seen && typing.steps > steps, JSON.stringify(typing));
  await click('.ws-ask [data-w=ask-send]');
  await idle();
  await page.waitFor(`/heard: dark green/.test([...document.querySelectorAll('#ws-msgs .ws-msg')].at(-1)?.innerText ?? '')`, 10000).catch(() => undefined);
  check('the answer reaches the running turn, and Codex goes on', /heard: dark green/.test(await lastReply()) && /Answered by PC/.test(await lastReply()), (await lastReply()).replace(/\s+/g, ' ').slice(-200));
  await sendText('a double quiz');
  await page.waitFor(`!!document.querySelector('.ws-ask.st-pending')`, 15000);
  await page.evaluate(`(() => { const o = [...document.querySelectorAll('.ws-ask.st-pending .ws-ask-opt')]; o[1].click(); o[2].click(); return true; })()`);
  await click('.ws-ask.st-pending [data-w=ask-send]');
  await idle();
  await page.waitFor(`/heard:/.test([...document.querySelectorAll('#ws-msgs .ws-msg')].at(-1)?.innerText ?? '')`, 10000).catch(() => undefined);
  check('several questions are answered together', /heard: Which colour\? Blue\s+Which size\? Small\]/.test(await lastReply()), (await lastReply()).replace(/\s+/g, ' ').slice(-200));

  step('switch the conversation to Claude Code (stand-in) with consent');
  const claude = (await api('GET', '/api/ws/profiles')).json.profiles.find((p) => p.providerId === 'claude-code');
  await api('PATCH', `/api/ws/profiles/${claude.id}`, { settings: { allowHeadless: true }, confirm: true });
  await click('[data-w=switch]');
  await page.waitFor(`!!document.querySelector('#ws-sw-profile')`);
  await page.evaluate(`(() => { const s = document.querySelector('#ws-sw-profile'); s.value = ${JSON.stringify(claude.id)}; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await page.waitFor(`(document.querySelector('#ws-sw-text')?.value ?? '').length > 20`, 10000);
  const preview = await page.evaluate(`document.querySelector('#ws-sw-text').value`);
  check('the handoff preview shows the context that will be sent', /hello/i.test(preview), preview.slice(0, 120));
  await click('[data-w=sw-go]');
  await sleep(500);
  const convId = await page.evaluate(`localStorage.getItem('ws.current')`);
  const before = (await api('GET', `/api/ws/conversations/${convId}`))?.json?.conversation;
  check('without consent nothing is switched', !!before && before.activeProfileId !== claude.id && !!(await page.evaluate(`!!document.querySelector('#ws-sw-text')`)));
  await page.evaluate(`(() => { const c = document.querySelector('#ws-sw-consent'); if (c) { c.checked = true; c.dispatchEvent(new Event('change', { bubbles: true })); } return true; })()`);
  await click('[data-w=sw-go]');
  await page.waitFor(`!document.querySelector('#ws-sw-text')`, 10000);
  // The handed-over context mentions "run", so the Claude Code stand-in asks to run a command first.
  await sendText('and now?');
  await page.waitFor(`!!document.querySelector('[data-w=perm][data-d=allow]')`, 20000);
  const opts = await page.evaluate(`[...document.querySelectorAll('[data-w=perm]')].map(b => b.dataset.d).join(',')`);
  check('Claude Code asks through the permission server, with Allow once and Deny only', opts === 'allow,deny', opts);
  await click('[data-w=perm][data-d=allow]');
  await page.waitFor(`/Hi from fake Claude/.test([...document.querySelectorAll('#ws-msgs .ws-msg')].at(-1)?.innerText ?? '')`, 20000);
  await idle();
  const after = await page.evaluate(`document.querySelector('#ws-msgs').innerText`);
  check('Claude Code answers after the switch, and the handoff is recorded', /Hi from fake Claude/.test(after) && /hi-from-fake-claude/.test(after) && /Switched|handoff|Handed/i.test(after), after.replace(/\s+/g, ' ').slice(-200));

  step('a version of Claude Code’s model');
  const versions = await options('#ws-model');
  check('every version is offered, with the default named', /^\*Default model, Opus 5\.6 \(latest\) \(default\), .*Opus 5\.5, .*Haiku 4\.5, Opus 4\.6$/.test(versions), versions);
  const saved = async (model) => {
    for (let i = 0; i < 50 && (await api('GET', `/api/ws/conversations/${convId}`)).json.conversation.model !== model; i++) await sleep(100);
  };
  const levelAsked = async (n) => {
    await sendText('which level?');
    const said = `(document.querySelector('#ws-msgs').innerText.match(/model=\\S+ effort=\\S+/g) ?? [])`;
    await page.waitFor(`${said}.length >= ${n}`, 20000).catch(() => undefined);
    await idle();
    return page.evaluate(`${said}.at(-1) ?? ''`);
  };
  await pick('#ws-model', 'claude-haiku-4-5-20251001');
  await saved('claude-haiku-4-5-20251001');
  await sleep(300);
  check('a version without thinking levels has no menu for them', !(await page.evaluate(`!!document.querySelector('#ws-effort')`)));
  await pick('#ws-model', 'claude-opus-5-5');
  await saved('claude-opus-5-5');
  await page.waitFor(`document.querySelectorAll('#ws-effort option').length === 6`, 10000).catch(() => undefined);
  const chosen = await levelAsked(1);
  check('the chosen version answers', chosen === 'model=claude-opus-5-5 effort=none', chosen);
  await pick('#ws-model', '');
  await saved(undefined);
  await sleep(300);
  const usual = await levelAsked(2);
  check('and after going back to the default model, the default one', usual === 'model=claude-opus-5-6 effort=none', usual);

  step('plan limits of Claude Code');
  await page.evaluate(`document.querySelector('[data-w=view][data-view=accounts]').click(), true`);
  const account = `[...document.querySelectorAll('.ws-card')].find(c => /Claude Code/.test(c.innerText))?.querySelector('[data-limits]')?.innerText.replace(/\\s+/g, ' ') ?? ''`;
  await page.waitFor(`/15%/.test(${account})`, 15000).catch(() => undefined);
  check('the account card shows them without a visit to the usage page', /^5 hours 42% · resets .+ Week 15% · resets /.test(await page.evaluate(account)), await page.evaluate(account));
  await click('#ws-side .ws-conv[aria-current=true]');
  await page.waitFor(`!!document.querySelector('#ws-composer')`);
  const plans = `[...document.querySelectorAll('.ws-side-limit')].map(b => b.innerText.replace(/\\s+/g, ' ')).join(' | ')`;
  check('next to a conversation, the sidebar shows every plan', /^C 5 hours 42% Week 15% \| X 5 hours 1[25]% Week 30%$/.test(await page.evaluate(plans)) /* 15 after a reply */ && !(await page.evaluate(`document.querySelector('#ws-line-limits').offsetHeight`)), await page.evaluate(plans));
  await page.evaluate(`document.querySelector('[data-w=view][data-view=usage]').click(), true`);
  const claudeCard = `[...document.querySelectorAll('.ws-card')].find(c => /Claude Code/.test(c.innerText))?.innerText.replace(/\\s+/g, ' ') ?? ''`;
  await page.waitFor(`/15%/.test(${claudeCard})`, 15000).catch(() => undefined);
  const limits = await page.evaluate(claudeCard);
  check('the usage page shows the 5-hour and the weekly limit', /5 hours 42% · resets .+ Week 15% · resets /.test(limits), limits);
  const agent = await (async () => {
    for (const end = Date.now() + 15000; ; await sleep(300)) {
      const a = (await api('GET', '/api/state')).json.agents.find((x) => x.id === 'claude');
      if (a?.quota.length || Date.now() > end) return a;
    }
  })();
  check('the monitor has the same limits', agent?.quota.map((q) => `${q.label} ${q.usedPercent}`).join() === '5 hours 42,Week 15', JSON.stringify(agent?.quota ?? agent));

  step('a project gets its own profile');
  await page.evaluate(`document.querySelector('[data-w=view][data-view=accounts]').click(), true`);
  await page.waitFor(`!!document.querySelector('[data-w-change=project-profile]')`, 10000);
  await page.evaluate(`(() => { const s = document.querySelector('[data-w-change=project-profile]'); s.value = ${JSON.stringify(claude.id)}; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await sleep(500);
  const proj = (await api('GET', '/api/ws/projects')).json.projects.find((p) => p.path === PROJECT);
  check('choosing a profile for a project saves it', proj?.defaultProfileId === claude.id, JSON.stringify(proj));
  await click('[data-w=new]');
  await page.waitFor(`!!document.querySelector('input[name=ws-new-mode][value=agent]')`);
  await page.evaluate(`(() => { const r = document.querySelector('input[name=ws-new-mode][value=agent]'); r.checked = true; r.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await page.waitFor(`!!document.querySelector('#ws-new-folder')`);
  await page.evaluate(`(() => { const s = document.querySelector('#ws-new-folder'); s.value = ${JSON.stringify(PROJECT)}; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await sleep(300);
  const picked = await page.evaluate(`document.querySelector('input[name=ws-new-profile]:checked')?.value`);
  check('picking that folder preselects its profile', picked === claude.id, picked);
  await click(`[data-w=open][data-id="${convId}"]`);
  await page.waitFor(`/Hi from fake Claude/.test(document.querySelector('#ws-msgs')?.innerText ?? '')`, 10000);

  step('Gemini web app, by hand');
  await page.evaluate(`navigator.clipboard.writeText = async (t) => { window.copied = t; }, window.open = (u) => { window.opened = u; return null; }, true`);
  await click('[data-w=new]');
  await page.waitFor(`!!document.querySelector('input[name=ws-new-profile][aria-label="Gemini (web)"]')`);
  await click('input[name=ws-new-profile][aria-label="Gemini (web)"]');
  await page.waitFor(`/choose the model there/.test(document.querySelector('#ws-composer-bar').innerText)`);
  check('it has no model menu and no agent mode', await page.evaluate(`!document.querySelector('#ws-model') && document.querySelector('input[name=ws-new-mode][value=agent]').disabled`));
  await sendText('Why is the sky blue?');
  await page.waitFor(`!!document.querySelector('[data-w=web-open]')`, 10000);
  check('a question waits as a card, and nothing is running', /Ask this in Gemini\s+Waiting for the answer/.test(await lastReply()) && (await api('GET', '/api/ws/bootstrap')).json.runs.length === 0, (await lastReply()).replace(/\s+/g, ' ').slice(0, 160));
  await click('[data-w=web-open]');
  await page.waitFor(`!!window.opened`);
  check('one button copies it and opens Gemini', (await page.evaluate(`window.copied + ' > ' + window.opened`)) === 'Why is the sky blue? > https://gemini.google.com/app', await page.evaluate(`window.copied + ' > ' + window.opened`));
  const paste = (text) => page.evaluate(`(() => { const d = new DataTransfer(); d.setData('text/plain', ${JSON.stringify('TEXT')}); document.querySelector('[data-web-answer]').dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true })); return true; })()`.replace('"TEXT"', JSON.stringify(text)));
  await paste('Why is the sky blue?');
  await page.waitFor(`/That is the question, not the answer/.test(document.querySelector('#ws-toast').innerText)`, 8000).catch(() => undefined);
  check('pasting the question by mistake is noticed', /That is the question/.test(await $text('#ws-toast')) && (await page.evaluate(`document.querySelector('[data-web-answer]').value`)) === '', await $text('#ws-toast'));
  await paste('Short waves **scatter** more. <img src=x onerror="window.hurt=1">');
  await page.waitFor(`!document.querySelector('.ws-web')`, 8000).catch(() => undefined);
  check('the pasted answer becomes the reply, as harmless Markdown', await page.evaluate(`[...document.querySelectorAll('#ws-msgs .ws-msg')].at(-1).querySelector('.md strong')?.innerText === 'scatter' && !document.querySelector('#ws-msgs .md img') && !window.hurt`), (await lastReply()).replace(/\s+/g, ' ').slice(0, 160));
  await sendText('And at sunset?');
  await page.waitFor(`!!document.querySelector('[data-w=web-new]')`, 10000);
  await click('[data-w=web-copy]');
  await page.waitFor(`window.copied === 'And at sunset?'`, 5000).catch(() => undefined);
  check('a follow-up copies only the new question', (await page.evaluate('window.copied')) === 'And at sunset?', await page.evaluate('window.copied'));
  await click('[data-w=web-new]');
  await page.waitFor(`window.copied.length > 60`, 5000).catch(() => undefined);
  const whole = await page.evaluate('window.copied');
  check('for a new Gemini chat the conversation comes along', /Why is the sky blue\?[^]*scatter[^]*And at sunset\?$/.test(whole), whole.replace(/\s+/g, ' ').slice(0, 200));
  await click('[data-w=view][data-view=accounts]');
  await page.waitFor(`[...document.querySelectorAll('.ws-card')].some((c) => /Gemini \\(web\\)/.test(c.innerText))`, 8000);
  const webCard = await page.evaluate(`[...document.querySelectorAll('.ws-card')].find((c) => /Gemini \\(web\\)/.test(c.innerText)).innerText.replace(/\\s+/g, ' ')`);
  check('its card asks for no key and says where the usage is', /Only Gemini shows it/.test(webCard) && !/Key|API usage|Sign in…/.test(webCard), webCard);
  await click(`[data-w=open][data-id="${convId}"]`);
  await page.waitFor(`/Hi from fake Claude/.test(document.querySelector('#ws-msgs')?.innerText ?? '')`, 10000);

  step('import conversations from this PC');
  const original = path.join(CLAUDE_HOME, 'projects', PROJECT.replace(/[^a-zA-Z0-9]/g, '-'), `${CLAUDE_ID}.jsonl`);
  const before2 = fs.readFileSync(original, 'utf8');
  const rows = () => page.evaluate(`[...document.querySelectorAll('.ws-local-agent')].map((a) => a.querySelector('strong').innerText.split(' (')[0] + ': ' + [...a.querySelectorAll('.ws-local')].map((r) => (r.classList.contains('here') ? '+' : '') + r.querySelector('.ws-local-title').innerText).join(', ')).map((t) => t.trim()).join(' | ')`);
  const tick = (sel) => page.evaluate(`(() => { const e = [...document.querySelectorAll('.ws-local-agent label')].find((l) => l.innerText.includes(${JSON.stringify('SEL')})); e.querySelector('input').click(); return true; })()`.replace('"SEL"', JSON.stringify(sel)));
  await click('[data-w=view][data-view=import]');
  await page.waitFor(`document.querySelectorAll('.ws-local').length === 6`, 15000).catch(() => undefined);
  check('the conversations of each agent are listed', (await rows()) === 'Antigravity: Plan the database move | Claude Code: Dark theme and print view, What does this regex do? | Codex: Fix the login page, Which index does this query need?, Morning check', await rows());
  await type('#ws-local-search', 'REGEX');
  check('the search narrows them down', (await rows()) === 'Antigravity: | Claude Code: What does this regex do? | Codex:' && /Nothing found/.test(await $text('#ws-local-list')), await rows());
  await type('#ws-local-search', '');
  check('nothing is chosen at first', await page.evaluate(`document.querySelector('[data-w=local-import]').disabled`));
  await tick('Claude Code');
  await tick('Fix the login page');
  check('an agent’s box takes all of its conversations', (await $text('#ws-local-bar')) === 'Import 3 selected', await $text('#ws-local-bar'));
  await click('[data-w=local-import]');
  await page.waitFor(`!!document.querySelector('#ws-local-result')`, 20000).catch(() => undefined);
  check('they are imported and marked', /^3 conversation\(s\) imported\. Open the newest$/.test(await $text('#ws-local-result')) && (await rows()) === 'Antigravity: Plan the database move | Claude Code: +Dark theme and print view, +What does this regex do? | Codex: +Fix the login page, Which index does this query need?, Morning check', `${await $text('#ws-local-result')} ${await rows()}`);
  const openCopy = async (title) => {
    await page.evaluate(`[...document.querySelectorAll('#ws-side [data-w=open]')].find((e) => e.innerText.includes(${JSON.stringify(title)})).click(), true`);
    await page.waitFor(`document.querySelector('#ws-title')?.value === ${JSON.stringify(title)} && [...document.querySelectorAll('#ws-msgs .ws-msg')].at(-1)?.innerText.includes('This is a copy')`, 10000);
  };
  await openCopy('What does this regex do?');
  check('without its folder a copy is text only, and nothing is sent before a profile is chosen', /choose a profile first/.test(await lastReply()) && /Review what to share/.test(await $text('#ws-composer')), (await $text('#ws-composer')).replace(/\s+/g, ' '));
  await openCopy('Dark theme and print view');
  const copy = await $text('#ws-msgs');
  check('a copy has the text of both sides and none of what the agent was told besides', /Add a dark theme[^]*The theme is ready[^]*The print view works too/.test(copy) && !/HIDDEN/.test(copy) && copy.includes(PROJECT), copy.replace(/\s+/g, ' ').slice(0, 300));
  await sendText('recall');
  await page.waitFor(`[...document.querySelectorAll('#ws-msgs .ws-msg')].at(-1).innerText.includes('copy of ${CLAUDE_ID}')`, 20000).catch(() => undefined);
  check('the next message goes on from a copy of the agent’s session', (await lastReply()).includes(`copy of ${CLAUDE_ID}`), (await lastReply()).replace(/\s+/g, ' '));
  await idle();
  await page.evaluate(`document.body.classList.contains('ws-panel-open') || document.querySelector('[data-w=panel]').click(), true`);
  await click('[data-w=panel-tab][data-tab=session]');
  await sendText('where');
  await page.waitFor(`((t) => /claude-fake/.test(t) && t.includes(${JSON.stringify(PROJECT)}))([...document.querySelectorAll('#ws-msgs .ws-msg')].at(-1).innerText)`, 20000).catch(() => undefined);
  check('Claude Code works in the folder of the conversation', /claude-fake/.test(await lastReply()) && (await lastReply()).includes(PROJECT), (await lastReply()).replace(/\s+/g, ' '));
  await idle();
  const shownSession = await page.evaluate(`document.querySelector('#ws-panel .ws-break')?.innerText ?? ''`);
  check('the side panel shows the new session, and the original is as it was', /^[0-9a-f-]{36}$/.test(shownSession) && shownSession !== CLAUDE_ID && fs.readFileSync(original, 'utf8') === before2, shownSession);
  await click(`[data-w=open][data-id="${convId}"]`);
  await page.waitFor(`/Hi from fake Claude/.test(document.querySelector('#ws-msgs')?.innerText ?? '')`, 10000);

  step('attach a picture, a PDF and a text file');
  const newChat = async (who, agent) => {
    await click('[data-w=new]');
    await page.waitFor(`!!document.querySelector('input[name=ws-new-profile]')`);
    const pick = () => page.evaluate(`(() => { const r = [...document.querySelectorAll('input[name=ws-new-profile]')].find(x => x.getAttribute('aria-label').startsWith(${JSON.stringify(who)})); r.click(); return true; })()`);
    await pick();
    if (!agent) return;
    await page.waitFor(`!document.querySelector('input[name=ws-new-mode][value=agent]').disabled`);
    await click('input[name=ws-new-mode][value=agent]');
    await page.waitFor(`!!document.querySelector('#ws-new-folder')`);
    await page.evaluate(`(() => { const s = document.querySelector('#ws-new-folder'); s.value = ${JSON.stringify(PROJECT)}; s.dispatchEvent(new Event('change', { bubbles: true })); return s.value; })()`);
    await pick(); // the folder came with its own profile
  };
  /** Through the file button, dropped, or pasted: the way a person gives files to the page. */
  const giveFiles = async (how, list) => {
    await page.evaluate(`(() => {
      const dt = new DataTransfer();
      for (const [name, type, data] of ${JSON.stringify(list.map(([name, type, data]) => [name, type, Buffer.from(data).toString('base64')]))}) dt.items.add(new File([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], name, { type }));
      const on = document.querySelector(${JSON.stringify({ button: '#ws-file', drop: '#ws-composer', paste: '#ws-input' }[how])});
      if (${how === 'button'}) { on.files = dt.files; on.dispatchEvent(new Event('change', { bubbles: true })); }
      else if (${how === 'drop'}) for (const t of ['dragover', 'drop']) on.dispatchEvent(new DragEvent(t, { bubbles: true, cancelable: true, dataTransfer: dt }));
      else on.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
      return true;
    })()`);
    await sleep(100);
    await page.waitFor(`!/Uploading/.test(document.querySelector('#ws-attach-list').innerText)`, 10000);
  };
  const chips = async () => (await $text('#ws-attach-list')).replace(/\s+/g, ' ').trim();
  const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  await newChat('Claude Code');
  await giveFiles('button', [['plan.pdf', 'application/pdf', pdf(['One', 'Two'])], ['report.docx', '', Buffer.from([80, 75, 3, 4, 0, 0, 1, 2, 3])]]);
  check('a Word file is refused with a reason', /saved as PDF or text first/.test(await $text('#ws-toast')), await $text('#ws-toast'));
  await giveFiles('drop', [['notes.txt', 'text/plain', 'Line one\nLine <b>two</b>']]);
  await giveFiles('paste', [['image.png', 'image/png', PNG]]);
  check('files come in through the button, dropped and pasted', (await chips()) === 'plan.pdf × notes.txt × image.png ×', await chips());
  await sendText('what did you get?');
  await page.waitFor(`/files: /.test(document.querySelector('#ws-msgs')?.innerText ?? '')`, 20000);
  await idle();
  check('Claude Code gets the picture and the PDF as they are', /files: .*pdf/.test(await lastReply()) && /image/.test(await lastReply()), (await lastReply()).replace(/\s+/g, ' '));
  check('the message shows them', (await page.evaluate(`document.querySelectorAll('.ws-msg.r-user .ws-file').length`)) === 2 && (await page.waitFor(`document.querySelector('.ws-msg.r-user .ws-img img')?.naturalWidth === 1`, 5000).catch(() => false)));
  await click('.ws-file[data-name="notes.txt"]');
  await page.waitFor(`!!document.querySelector('.ws-text-file')`, 5000);
  check('a text file opens in the page, as plain text', (await $text('.ws-text-file')) === 'Line one\nLine <b>two</b>', await $text('.ws-text-file'));
  await click('#ws-modal .ws-btn[data-w=modal-close]');

  step('put back what an agent changed');
  await newChat('Codex', true);
  const readme = () => fs.readFileSync(path.join(PROJECT, 'README.md'), 'utf8');
  const readmeBefore = readme();
  await giveFiles('button', [['plan.pdf', 'application/pdf', pdf(['One', 'Two', 'Three'])]]);
  await sendText('rework it, with these pictures');
  await page.waitFor(`!!document.querySelector('.ws-changes [data-w=undo]')`, 40000);
  await idle();
  check('Codex gets the PDF as pictures of its pages', /3 pictures/.test(await lastReply()), (await lastReply()).replace(/\s+/g, ' ').slice(0, 200));
  check('the reply lists the files it changed', /2 files changed/.test(await lastReply()) && readme() !== readmeBefore, await $text('.ws-changes'));
  const reworkId = await page.evaluate(`document.querySelector('.ws-msg.r-user').dataset.mid`);
  await click('.ws-changes [data-w=undo]');
  await page.waitFor(`!!document.querySelector('.ws-undo')`, 10000);
  const undoText = (await $text('#ws-modal')).replace(/\s+/g, ' ');
  check('it says what happens to each file', /README\.md gets its earlier content made\/new\.txt is removed/.test(undoText) && /Put back 2 files/.test(undoText), undoText);
  check('and shows the changes', await page.evaluate(`/^\\+reworked /m.test(document.querySelector('.ws-undo-diff .ws-diff').textContent)`));
  await page.evaluate(`document.querySelectorAll('.ws-undo input')[1].click(), true`);
  await click('[data-w=undo-go]');
  await page.waitFor(`/1 file put back/.test(document.querySelector('#ws-msgs').innerText)`, 10000);
  check('only the ticked file is put back', readme() === readmeBefore && fs.existsSync(path.join(PROJECT, 'made', 'new.txt')));

  step('change a sent message, answer again, go back');
  await type('#ws-input', 'not sent yet');
  await click(`[data-mid="${reworkId}"] [data-w=edit]`);
  check('the message is in the box again, with its file', (await page.evaluate(`document.querySelector('#ws-input').value`)) === 'rework it, with these pictures' && (await chips()) === 'plan.pdf ×' && /Changing an earlier message/.test(await $text('#ws-editing')), `${await chips()} ${await $text('#ws-editing')}`);
  await click('#ws-attach-list button');
  await sendText('history please');
  await page.waitFor(`/I know: history please/.test(document.querySelector('#ws-msgs').innerText)`, 20000);
  await idle();
  check('the new version is answered in place of the old one', !/rework it/.test(await $text('#ws-msgs')) && (await page.evaluate(`document.querySelectorAll('#ws-msgs .ws-msg').length`)) === 2, (await $text('#ws-msgs')).replace(/\s+/g, ' ').slice(0, 200));
  check('what was being typed is back', (await page.evaluate(`document.querySelector('#ws-input').value`)) === 'not sent yet');
  await click('[data-w=again]');
  await page.waitFor(`!!document.querySelector('.ws-msg.r-assistant [data-w=versions]')`, 20000);
  await idle();
  check('another answer to the same message replaces the first', (await page.evaluate(`document.querySelectorAll('#ws-msgs .ws-msg').length`)) === 2 && /I know: history please/.test(await lastReply()) && /1 earlier version/.test(await lastReply()), (await lastReply()).replace(/\s+/g, ' '));
  await click('.ws-msg.r-user [data-w=versions]');
  await page.waitFor(`!!document.querySelector('.ws-version')`, 10000);
  check('the earlier version can be read', /rework it, with these pictures[^]*3 pictures[^]*1 file put back/.test(await $text('.ws-version')), (await $text('.ws-version')).replace(/\s+/g, ' ').slice(0, 300));
  await click('[data-w=version-go]');
  await page.waitFor(`/rework it/.test(document.querySelector('#ws-msgs').innerText)`, 10000);
  check('and brought back', !/history please/.test(await $text('#ws-msgs')) && /rework it/.test(await page.evaluate(`document.querySelector('#ws-title').value`)), await page.evaluate(`document.querySelector('#ws-title').value`));
  await type('#ws-input', '');

  step('back up everything and restore it');
  const titles = async () => (await api('GET', '/api/ws/conversations')).json.conversations.map((c) => c.title).sort().join(' | ');
  const allBefore = await titles();
  await click('[data-w=view][data-view=settings]');
  await page.waitFor(`!!document.querySelector('[data-w=backup-now]')`, 10000);
  await click('[data-w=backup-now]');
  await page.waitFor(`/Made by you/.test(document.querySelector('.ws-backups')?.innerText ?? '')`, 20000);
  const backupName = await page.evaluate(`[...document.querySelectorAll('.ws-backups li')].find(x => /Made by you/.test(x.innerText)).querySelector('a').getAttribute('download')`);
  const inBackup = fs.readFileSync(path.join(DATA, 'backups', backupName)).toString('latin1');
  check('the backup is a file in the data folder, with the conversations', inBackup.includes('rework it, with these pictures'), backupName);
  const goneId = (await api('GET', '/api/ws/conversations')).json.conversations.find((c) => /rework it/.test(c.title)).id;
  await api('DELETE', `/api/ws/conversations/${goneId}`);
  await api('POST', '/api/ws/conversations', { title: 'Made later', mode: 'chat' });
  const restore = async (mode) => {
    await click(`[data-w=backup-open][data-name="${backupName}"]`);
    await page.waitFor(`!!document.querySelector('[name=ws-restore]')`, 20000);
    await click(`[name=ws-restore][value=${mode}]`);
    const said = (await $text('#ws-modal')).replace(/\s+/g, ' ');
    await click('[data-w=restore-go]');
    await page.waitFor(`!document.querySelector('#ws-modal').innerHTML`, 20000);
    return said;
  };
  const saidAdd = await restore('add');
  check('adding what is missing brings the deleted conversation back and keeps the new one', /1 conversation will come back/.test(saidAdd) && (await titles()) === [...allBefore.split(' | '), 'Made later'].sort().join(' | '), `${saidAdd} ${await titles()}`);
  await restore('replace');
  check('going back leaves what was there at the time', (await titles()) === allBefore, await titles());
  check('and keeps the state before it as a backup', await page.waitFor(`/Before going back/.test(document.querySelector('.ws-backups')?.innerText ?? '')`, 10000).catch(() => false), (await $text('.ws-backups')).replace(/\s+/g, ' '));
  await click(`[data-w=open][data-id="${goneId}"]`);
  await page.waitFor(`!!document.querySelector('.ws-file[data-name="plan.pdf"]')`, 10000);
  const pdfId = await page.evaluate(`document.querySelector('.ws-file[data-name="plan.pdf"]').dataset.id`);
  check('attached files came back too', Buffer.from(await (await fetch(`${ADMIN}/api/ws/attachments/${pdfId}`)).arrayBuffer()).equals(Buffer.from(pdf(['One', 'Two', 'Three']))));

  step('update Codex from the app (stand-in updater)');
  const program = async () => (await api('GET', '/api/ws/bootstrap')).json.programs.find((p) => p.id === 'codex');
  const row = () => page.evaluate(`[...document.querySelectorAll('#ws-programs tbody tr')].find(r => /Codex/.test(r.innerText))?.innerText.replace(/\\s+/g, ' ') ?? ''`);
  const modelNames = () => page.evaluate(`[...document.querySelectorAll('#ws-model option')].map(o => o.textContent.trim()).join(',')`);
  const pickCodex = async () => {
    await click('[data-w=new]');
    await page.waitFor(`!!document.querySelector('input[name=ws-new-profile]')`);
    await page.evaluate(`(() => { const r = [...document.querySelectorAll('input[name=ws-new-profile]')].find(x => /^Codex/.test(x.getAttribute('aria-label'))); r.checked = true; r.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    await page.waitFor(`/Fake mini/.test(document.querySelector('#ws-composer select')?.innerText ?? '')`, 10000);
  };
  await pickCodex();
  check('before the update its new model is not offered', !/Fake next/.test(await modelNames()), await modelNames());
  check('the sidebar says an update is waiting', /Agents & accounts\s+Update/.test(await $text('.ws-side-nav')), await $text('.ws-side-nav'));
  await click('[data-w=view][data-view=accounts]');
  await page.waitFor(`!!document.querySelector('[data-w=update-program][data-id=codex]')`);
  check('installed and newest versions are shown with an Update button', /0\.1\.0 0\.2\.0 Update to 0\.2\.0/.test(await row()), await row());
  check('only the packages were looked up', lookups.length > 0 && lookups.every((u) => /^\/-\/package\/@(openai%2Fcodex|anthropic-ai%2Fclaude-code)\/dist-tags$/.test(u)), lookups.join(' '));
  const modal = `[...document.querySelectorAll('[role=dialog]')].at(-1)`;
  const confirmUpdate = async () => {
    await click('[data-w=update-program][data-id=codex]');
    await page.waitFor(`/Update Codex/.test(${modal}?.innerText ?? '')`, 10000);
    const text = await page.evaluate(`${modal}.innerText`);
    await page.evaluate(`[...${modal}.querySelectorAll('button')].find(b => b.textContent.trim() === 'Update').click()`);
    return text;
  };
  fs.writeFileSync(`${CODEX_STATE}.how`, 'fail');
  const asked = await confirmUpdate();
  check('it asks first, naming the versions and the command', /from 0\.1\.0 to 0\.2\.0/.test(asked) && /codex update/.test(asked), asked.replace(/\s+/g, ' '));
  await page.waitFor(`/could not be updated/.test(document.querySelector('#ws-programs')?.innerText ?? '')`, 15000);
  check('a failed update says why and can be tried again', /no route to host/.test(await row()) && /Update to 0\.2\.0/.test(await row()), await row());
  fs.rmSync(`${CODEX_STATE}.how`);
  await confirmUpdate();
  await page.waitFor(`/Updating…/.test(document.querySelector('#ws-programs')?.innerText ?? '')`, 10000);
  check('it shows that it is updating', (await program()).update.state === 'running');
  await page.waitFor(`/was updated from 0\\.1\\.0 to 0\\.2\\.0/.test(document.querySelector('#ws-programs')?.innerText ?? '')`, 15000);
  check('then the new version, with nothing left to do', /0\.2\.0 0\.2\.0 Up to date/.test(await row()) && !/Update$/m.test((await $text('.ws-side-nav')).split('\n')[0]), await row());
  check('Tailscale is off, but no phone is paired yet: nothing is said about it', (await api('GET', '/api/admin/tailscale')).json.running === false && (await $text('#ws-side-net')) === '');
  await pickCodex();
  await page.waitFor(`/Fake next/.test(document.querySelector('#ws-composer select')?.innerText ?? '')`, 10000).catch(() => undefined);
  check('its new model is offered without a restart or reload', /Fake next/.test(await modelNames()), await modelNames());
  const code = (await api('POST', '/api/admin/pairing', {})).json.code;
  const phoneApi = (p, body, token) => fetch(`http://127.0.0.1:17440${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Agent-Client': 'e2e', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) }).then((r) => r.json());
  const { token } = await phoneApi('/api/pair', { code, name: 'e2e phone' });
  fs.writeFileSync(CODEX_STATE, '0.1.0');
  fs.utimesSync(path.join(HERE, 'fake-codex.mjs'), new Date(), new Date());
  await phoneApi('/api/agents/refresh', {}, token);
  const fromPhone = await phoneApi('/api/agents/codex/update', { force: true }, token);
  check('a phone cannot start an update', fromPhone.ok === false && /on the PC/.test(fromPhone.message) && fs.readFileSync(CODEX_STATE, 'utf8') === '0.1.0', JSON.stringify(fromPhone));
  await click(`[data-w=open][data-id="${convId}"]`);
  await page.waitFor(`!!document.querySelector('#ws-msgs .ws-msg')`, 10000);

  step('phone layout');
  await page.page('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
  await sleep(600);
  const mobile = await page.evaluate(`(() => { const s = document.querySelector('#ws-side'); const r = s.getBoundingClientRect(); return { sideHidden: r.right <= 0 || getComputedStyle(s).visibility === 'hidden' || r.left >= innerWidth, overflow: document.documentElement.scrollWidth > innerWidth + 1, input: getComputedStyle(document.querySelector('#ws-input')).fontSize }; })()`);
  check('on a phone the sidebar is a drawer and nothing overflows sideways', mobile.sideHidden && !mobile.overflow, JSON.stringify(mobile));
  check('inputs use 16px text on a phone (no zoom on focus)', mobile.input === '16px', mobile.input);
  const line = await page.evaluate(`(() => { const e = document.querySelector('#ws-line-limits'); return e.offsetHeight ? e.innerText.replace(/\\s+/g, ' ') : ''; })()`);
  check('there the message box shows the plan that answers', /^5 hours \d+% Week \d+%$/.test(line), line);
  await click('[data-w=view][data-view=import]');
  await page.waitFor(`document.querySelectorAll('.ws-local').length === 6`, 15000).catch(() => undefined);
  check('the list to import from fits too', await page.evaluate(`document.querySelector('.ws-page').scrollWidth <= innerWidth && ![...document.querySelectorAll('.ws-page *')].some((e) => e.getBoundingClientRect().right > innerWidth + 1)`));
  await click(`[data-w=open][data-id="${convId}"]`);
  await page.waitFor(`!!document.querySelector('#ws-msgs .ws-msg')`, 10000);
  await click('[data-w=drawer]');
  await sleep(400);
  check('the drawer opens', await page.evaluate(`(() => { const r = document.querySelector('#ws-side').getBoundingClientRect(); return r.left >= 0 && r.right > 100; })()`));
  await click('.ws-scrim');
  await page.page('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });

  step('monitor switch and reload');
  await click('[data-w=monitor]');
  await sleep(300);
  await page.evaluate(`location.hash = '#agents', true`);
  await page.waitFor(`!!document.querySelector('#agent-codex')`, 10000).catch(() => undefined);
  const agentCard = await $text('#agent-codex');
  check('the monitor’s Codex card shows the version and offers the update too', /0\.1\.0/.test(agentCard) && /Update to 0\.2\.0/.test(agentCard), agentCard.replace(/\s+/g, ' ').slice(0, 250));
  check('the monitor view opens', await page.evaluate(`document.body.classList.contains('v-monitor') && getComputedStyle(document.querySelector('#app')).display !== 'none'`));
  await page.evaluate(`document.querySelector('[data-ws-open]')?.click(), true`);
  await sleep(300);
  check('and back to the workspace', await page.evaluate(`!document.body.classList.contains('v-monitor')`));
  await page.reload();
  await page.waitFor(`!!document.querySelector('#ws-msgs .ws-msg')`, 15000);
  check('after a reload the conversation is still there', /Hi from fake Claude/.test(await page.evaluate(`document.querySelector('#ws-msgs').innerText`)));
  await page.page('Network.enable');
  await page.page('Network.setBypassServiceWorker', { bypass: true });
  await page.page('Network.setBlockedURLs', { urls: ['*/api/ws/bootstrap'] });
  await page.reload();
  await sleep(1000);
  await page.page('Network.setBlockedURLs', { urls: [] });
  check('when its first request fails, it tries again and does not end up in the monitor', await page.waitFor(`!!document.querySelector('#ws-msgs .ws-msg') && !document.body.classList.contains('v-monitor')`, 12000).catch(() => false));

  step('Tailscale (stand-in), started from the app');
  await page.waitFor(`!!document.querySelector('[data-w=tailscale]')`, 15000).catch(() => undefined);
  check('with a paired phone the sidebar says that it is off', /Tailscale is off, so your phone can’t reach this PC/.test(await $text('#ws-side-net')), await $text('#ws-side-net'));
  await page.evaluate(`(() => { const b = document.querySelector('[data-w=tailscale]'); b.click(); b.click(); return true; })()`);
  check('it shows that it is starting', /Starting Tailscale…/.test(await $text('#ws-side-net')) && !(await page.evaluate(`!!document.querySelector('[data-w=tailscale]')`)));
  check('once it is connected the line is gone', await page.waitFor(`document.querySelector('#ws-side-net').innerText === ''`, 30000).catch(() => false), await $text('#ws-toast'));
  const net = (await api('GET', '/api/admin/tailscale')).json;
  check('its app was opened once, and the phone address is back', net.running && net.url === 'https://my-pc.tail1234.ts.net' && fs.readFileSync(ts('opened.txt'), 'utf8').trim() === 'opened', JSON.stringify(net));
  check('a phone cannot start it', (await fetch('http://127.0.0.1:17440/api/admin/tailscale/start', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Agent-Client': 'e2e', Authorization: `Bearer ${token}` }, body: '{}' })).status === 404);
  fs.writeFileSync(ts('daemon-down'), '1');
  await api('POST', '/api/admin/pairing', {}); // looks again
  await click('[data-w=monitor]');
  await page.evaluate(`location.hash = '#pc', true`);
  await page.waitFor(`!!document.querySelector('[data-act=pc-tailscale]')`, 10000).catch(() => undefined);
  check('the phone setup page has the button too', /Tailscale is off[^]*Start Tailscale/.test(await $text('#main')), (await $text('#main')).replace(/\s+/g, ' ').slice(0, 200));
  await click('[data-act=pc-tailscale]');
  check('and shows the phone address afterwards', await page.waitFor(`/Phone address is on: https:\\/\\/my-pc\\.tail1234\\.ts\\.net/.test(document.querySelector('#main').innerText)`, 30000).catch(() => false), (await $text('#main')).replace(/\s+/g, ' ').slice(0, 200));

  await page.evaluate(`document.querySelector('[data-act=tab][data-tab=settings]').click(), true`);
  await page.waitFor(`!!document.querySelector('[data-act=start-tailscale]')`, 10000).catch(() => undefined);
  check('starting it with the app is an option, off at first', (await page.evaluate(`document.querySelector('[data-act=start-tailscale]')?.checked`)) === false);
  await click('[data-act=start-tailscale]');
  await page.waitFor(`/Saved/.test(document.body.innerText)`, 5000).catch(() => undefined);
  const phoneSets = await fetch('http://127.0.0.1:17440/api/settings', { method: 'PATCH', headers: { 'Content-Type': 'application/json', 'X-Agent-Client': 'e2e', Authorization: `Bearer ${token}` }, body: '{"startTailscale":false}' });
  check('a phone cannot change it', phoneSets.status === 403 && (await api('GET', '/api/state')).json.agent.settings.startTailscale === true, phoneSets.status);
  await api('POST', '/api/admin/shutdown');
  for (let i = 0; i < 50 && app.exitCode === null; i++) await sleep(200);
  const times = () => fs.readFileSync(ts('opened.txt'), 'utf8').trim().split('\n').length;
  const openedBefore = times();
  fs.writeFileSync(ts('daemon-down'), '1');
  app = startApp();
  let again;
  for (let i = 0; i < 100 && !again?.running; i++, await sleep(200)) again = (await api('GET', '/api/admin/tailscale'))?.json;
  check('started again, the app opens Tailscale by itself, once', again?.running && times() === openedBefore + 1, `${JSON.stringify(again)} opened ${times() - openedBefore}x`);
  await page.waitFor(`document.querySelector('[data-act=start-tailscale]')?.checked === true && !/Can’t reach your PC/.test(document.body.innerText)`, 15000).catch(() => undefined);
  check('and the setting is still on', await page.evaluate(`document.querySelector('[data-act=start-tailscale]')?.checked === true`));

  check('no errors in the page console', page.consoleErrors.length === 0, page.consoleErrors.join(' ; '));
} catch (e) {
  check(`unexpected failure: ${e.message}`, false);
} finally {
  registry.close();
  browser?.close();
  await stopEdge();
  await api('POST', '/api/admin/shutdown');
  for (let i = 0; i < 50 && app.exitCode === null; i++) await sleep(200);
  if (app.exitCode === null) app.kill();
}
const logText = fs.existsSync(path.join(DATA, 'agent.log')) ? fs.readFileSync(path.join(DATA, 'agent.log'), 'utf8') : '';
const errors = logText.split('\n').filter((l) => / ERROR /.test(l));
check('no errors in the app log', errors.length === 0, errors.join(' | '));
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed${failed.length ? `; FAILED: ${failed.map((f) => f.name).join('; ')}` : ''}`);
process.exitCode = failed.length ? 1 : 0;
