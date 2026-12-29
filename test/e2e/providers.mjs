// Browser test of the providers that came later: opencode (stand-in program), Ollama and the Gemini API (stand-in
// servers), a conversation that becomes too long, and the note about a new version of Agent Monitor. The real app from
// source in headless Edge, with its own data folder and ports 17434/17435. Nothing reaches a real provider.
// About a minute. `npm run e2e:providers` tests the source, `npm run e2e:providers:exe` the built dist\AgentMonitor.exe.
// `--shots <folder>` also saves pictures of the pages, some in Chinese and as on a phone.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { connectBrowser, openPage, ownEdge, sleep, startEdge, stopEdge } from './cdp.mjs';

ownEdge(17493);

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const EXE = process.argv.includes('--exe') ? path.join(ROOT, 'dist', 'AgentMonitor.exe') : undefined;
const SHOTS = process.argv.includes('--shots') ? process.argv[process.argv.indexOf('--shots') + 1] : undefined;
const HERE = path.join(os.tmpdir(), 'agent-monitor-providers-e2e');
const PROJECT = path.join(HERE, 'project');
const PORT = 17435;
const ADMIN = `http://127.0.0.1:${PORT}`;
const results = [];
const check = (name, ok, extra = '') => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? '  PASS' : '  FAIL'}  ${name}${extra && !ok ? `  (${String(extra).replace(/\s+/g, ' ').slice(0, 400)})` : ''}`);
};
const step = (s) => console.log(`\n== ${s}`);
const fixture = (name) => path.join(ROOT, 'test', 'fixtures', name);

fs.rmSync(HERE, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
fs.mkdirSync(PROJECT, { recursive: true });
fs.writeFileSync(path.join(PROJECT, 'README.md'), '# e2e\n');

/** What each stand-in server was asked: { url, headers, body }. */
const asked = { ollama: [], gemini: [] };
async function server(list, answer) {
  const s = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const q = { url: req.url, headers: req.headers, body: raw ? JSON.parse(raw) : undefined };
      list?.push(q);
      answer(q, res);
    });
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  return Object.assign(s, { at: `http://127.0.0.1:${s.address().port}` });
}
const json = (res, body, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
const local = { 'qwen3:8b': { capabilities: ['completion', 'thinking'], thinking: { values: [false, true], default: true } }, 'gemma4:cloud': { capabilities: ['completion'], remote_host: 'https://ollama.com:443', remote_model: 'gemma4' } };
const ollama = await server(asked.ollama, ({ url, body }, res) => {
  if (url === '/api/version') return json(res, { version: '0.20.1' });
  if (url === '/api/tags') return json(res, { models: Object.entries(local).map(([name, s], i) => ({ name, model: name, digest: `d${i}`, size: 1, details: { parameter_size: '8B' }, ...(s.remote_host ? { remote_host: s.remote_host } : {}) })) });
  if (url === '/api/show') return json(res, local[body.model] ?? { error: 'not found' }, local[body.model] ? 200 : 404);
  if (url === '/api/ps') return json(res, { models: [{ name: 'qwen3:8b', model: 'qwen3:8b', context_length: 32768 }] });
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
  for (const m of [{ message: { role: 'assistant', content: 'Hello from **this PC**' }, done: false }, { message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 30, eval_count: 6 }]) res.write(`${JSON.stringify({ model: 'qwen3:8b', ...m })}\n`);
  res.end();
});
const gemini = await server(asked.gemini, ({ url }, res) => {
  if (url.startsWith('/models?')) return json(res, { models: [{ name: 'models/gemini-3.8-flash', displayName: 'Gemini 3.8 Flash', inputTokenLimit: 1048576, supportedGenerationMethods: ['generateContent'], thinking: true }] });
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.end(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Hello from Gemini' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 100, totalTokenCount: 1100 }, modelVersion: 'gemini-3.8-flash' })}\n\n`);
});
// A newer version of Agent Monitor. This copy is a dry run: it downloads and checks it, and installs nothing.
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const newer = Buffer.alloc(3_000_000, 'newer ');
const signed = JSON.stringify({ app: 'agent-monitor', version: '99.0.0', url: 'AgentMonitor.exe', size: newer.length, sha256: crypto.createHash('sha256').update(newer).digest('hex'), page: 'https://example.com/v99' });
const releases = await server(undefined, ({ url }, res) => (url === '/update.json' ? json(res, { signed, signature: crypto.sign(null, Buffer.from(signed), privateKey).toString('base64') }) : res.end(newer)));

const log = path.join(HERE, 'opencode.log');
fs.writeFileSync(
  path.join(HERE, 'config.json'),
  JSON.stringify({
    phonePort: PORT - 1, adminPort: PORT, dryRun: true, tray: false, checkUpdates: false,
    selfUpdate: { feed: `${releases.at}/update.json`, keys: [publicKey.export({ format: 'der', type: 'spki' }).toString('base64')] },
    paths: { data: path.join(HERE, 'data'), claudeHome: path.join(HERE, 'claude-home'), claudeAppData: path.join(HERE, 'claude-appdata'), agyHome: path.join(HERE, 'agy'), tailscale: path.join(HERE, 'no-tailscale') },
    agents: { codex: { command: fixture('fake-codex.mjs') }, opencode: { command: fixture('fake-opencode.mjs') }, claude: { enabled: false }, antigravity: { enabled: false } },
  }),
);
const env = { ...process.env, AGENT_MONITOR_CONFIG: path.join(HERE, 'config.json'), XDG_DATA_HOME: path.join(HERE, 'xdg'), FAKE_OPENCODE_LOG: log, ...(EXE ? { LOCALAPPDATA: path.join(HERE, 'localappdata') } : {}) };
fs.mkdirSync(env.XDG_DATA_HOME, { recursive: true });
fs.writeFileSync(path.join(env.XDG_DATA_HOME, 'signed-in'), '');
const app = spawn(...(EXE ? [EXE, ['--foreground'], { cwd: path.dirname(EXE), env }] : [process.execPath, [path.join(ROOT, 'src', 'main.ts'), '--foreground'], { cwd: ROOT, env }]));
for (const s of [app.stdout, app.stderr]) s.on('data', (d) => fs.appendFileSync(path.join(HERE, 'console.txt'), d));
const api = async (method, p, body) => {
  const r = await fetch(ADMIN + p, { method, headers: { 'Content-Type': 'application/json', 'X-Agent-Client': 'e2e' }, body: body ? JSON.stringify(body) : undefined }).catch(() => undefined);
  return r && { status: r.status, json: await r.json().catch(() => ({})) };
};
for (let i = 0; i < 150 && (await api('GET', '/api/ws/bootstrap'))?.status !== 200; i++) await sleep(200);

let page;
let browser;
try {
  await startEdge();
  browser = await connectBrowser();
  page = await openPage(browser, 'about:blank');
  const size = (width, height, mobile = false) => page.page('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
  await size(1280, 860);
  await page.navigate(`${ADMIN}/`);
  const q = JSON.stringify;
  const text = (sel) => page.evaluate(`document.querySelector(${q(sel)})?.innerText ?? ''`);
  const click = (sel) => page.evaluate(`(() => { const e = document.querySelector(${q(sel)}); if (!e) throw new Error('no ' + ${q(sel)}); e.click(); return true; })()`);
  const type = (sel, v) => page.evaluate(`(() => { const e = document.querySelector(${q(sel)}); if (!e) throw new Error('no ' + ${q(sel)}); e.value = ${q(v)}; e.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  const pick = (sel, v) => page.evaluate(`(() => { const e = document.querySelector(${q(sel)}); if (!e) throw new Error('no ' + ${q(sel)}); if (e.type === 'radio' || e.type === 'checkbox') e.checked = true; else e.value = ${q(v ?? '')}; e.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  const has = (sel, ms = 15000) => page.waitFor(`!!document.querySelector(${q(sel)})`, ms);
  const until = (sel, re, ms = 20000) => page.waitFor(`${re}.test(document.querySelector(${q(sel)})?.innerText ?? '')`, ms).catch(async () => { throw new Error(`${sel} doesn't show ${re}: ${(await text(sel)).slice(0, 300)}`); });
  const overflow = () => page.evaluate(`document.documentElement.scrollWidth > innerWidth + 1 || [...document.querySelectorAll('#ws-modal *')].some((e) => e.getBoundingClientRect().right > innerWidth + 1)`);
  const shot = async (name) => {
    if (!SHOTS) return;
    fs.mkdirSync(SHOTS, { recursive: true });
    fs.writeFileSync(path.join(SHOTS, `${name}.png`), Buffer.from((await page.page('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  };
  const say = async (t) => {
    await type('#ws-input', t);
    await click('#ws-composer button[type=submit]');
  };
  const idle = () => page.waitFor(`!document.querySelector('[data-w=stop]') || document.querySelector('[data-w=stop]').hidden`, 20000);
  const fresh = async (name) => {
    await click('[data-w=new]');
    await has(`input[name=ws-new-profile][aria-label^=${q(name)}]`);
    await pick(`input[name=ws-new-profile][aria-label^=${q(name)}]`);
    await sleep(300);
  };
  await has('#ws-input');

  step('opencode (stand-in) in a project folder');
  await fresh('opencode');
  await pick('input[name=ws-new-mode][value=agent]');
  await has('#ws-new-path');
  await type('#ws-new-path', PROJECT);
  await click('[data-w=add-folder]');
  await page.waitFor(`document.querySelector('#ws-new-folder')?.value === ${q(PROJECT)}`, 10000);
  await type('#ws-new-path', 'D:\\half');
  await pick('input[name=ws-new-mode][value=agent]'); // draws the page again, as news from the PC does
  check('a folder path that is being typed stays when the page is drawn again', (await page.evaluate(`document.querySelector('#ws-new-path').value`)) === 'D:\\half');
  await page.waitFor(`document.querySelectorAll('#ws-model option').length > 1`, 15000);
  const offered = await text('#ws-model');
  check('it offers the plan’s and the free models, not those billed per use', /GLM 6/.test(offered) && /Big Pickle/.test(offered) && !/GPT-6/.test(offered), offered);
  await say('run the check');
  await has('[data-w=perm][data-d=allow]', 20000);
  check('it asks before it runs a command, and has not run it', !fs.existsSync(path.join(PROJECT, 'ran.txt')) && /ran\.txt|echo/i.test(await text('.ws-perm')), await text('.ws-perm'));
  await shot('1-opencode-approval');
  await click('[data-w=perm][data-d=allow]');
  await idle();
  check('allowed, it runs it', fs.existsSync(path.join(PROJECT, 'ran.txt')));
  await say('question please');
  await has('.ws-ask', 20000);
  await shot('2-opencode-question');
  check('its question has options to pick', (await page.evaluate(`document.querySelectorAll('.ws-ask input').length`)) > 2, await text('.ws-ask'));
  await click('[data-w=stop]');
  await idle();

  step('Ollama (stand-in server)');
  await click('[data-w=view][data-view=accounts]');
  await has('[data-w=add-profile]');
  await click('[data-w=add-profile]');
  await has('#pf-provider');
  await pick('#pf-provider', 'ollama');
  await has('#pf-ctx');
  check('its dialog asks for no key', !(await page.evaluate(`!!document.querySelector('#pf-key')`)));
  await type('#pf-name', 'My PC');
  await type('#pf-base', 'http://192.168.1.9:11434');
  await click('#ws-modal [type=submit]');
  await until('#ws-toast', '/https/');
  check('an unencrypted address elsewhere is refused, and nothing is added', !(await api('GET', '/api/ws/profiles')).json.profiles.some((p) => p.providerId === 'ollama'));
  await type('#pf-base', ollama.at);
  await type('#pf-ctx', '16384');
  await shot('3-ollama-dialog');
  await click('#ws-modal [type=submit]');
  await until('#ws-main', '/My PC[^]*None needed\\. Running · 0\\.20\\.1/');
  check('it is running and needs no sign-in', true);
  await page.evaluate(`[...document.querySelectorAll('#ws-main .ws-card')].find((e) => /My PC/.test(e.innerText)).scrollIntoView({ block: 'center' }), true`);
  await shot('4-ollama-card');
  check('nothing there speaks of a key or of costs per token', !/Ollama · API key/.test(await text('#ws-main')));
  await fresh('My PC');
  await page.waitFor(`/qwen3/.test(document.querySelector('#ws-model')?.innerText ?? '')`, 15000);
  check('only models on this PC are offered', !/cloud/.test(await text('#ws-model')), await text('#ws-model'));
  await say('Hi there');
  await until('#ws-msgs', '/Hello from this PC/');
  await idle();
  const chat = asked.ollama.filter((x) => x.url === '/api/chat').at(-1).body;
  check('the model gets the context length that was set', chat.options.num_ctx === 16384 && chat.model === 'qwen3:8b', JSON.stringify(chat));
  check('the reply says that it ran locally', /Local/i.test(await text('#ws-msgs')), await text('#ws-msgs'));

  step('Gemini API (stand-in server)');
  await click('[data-w=view][data-view=accounts]');
  await has('[data-w=add-profile]');
  await click('[data-w=add-profile]');
  await has('#pf-provider');
  await pick('#pf-provider', 'gemini-api');
  await has('#pf-key');
  await type('#pf-name', 'Gemini key');
  await type('#pf-key', 'AIzaTESTKEYTESTKEYTESTKEY');
  await shot('5-gemini-dialog');
  await click('#ws-modal [type=submit]');
  await page.waitFor(`!document.querySelector('#pf-key')`, 30000); // encrypting the key takes a moment
  const profile = (await api('GET', '/api/ws/profiles')).json.profiles.find((p) => p.providerId === 'gemini-api');
  check('it is off until usage that costs money is allowed', profile.settings.apiEnabled !== true && !JSON.stringify(profile).includes('AIzaTEST'));
  await api('PATCH', `/api/ws/profiles/${profile.id}`, { settings: { baseUrl: gemini.at, apiEnabled: true, pricing: { 'gemini-3.8-flash': { input: 1, output: 10 } } }, confirm: true });
  await page.reload();
  await has('#ws-side');
  await fresh('Gemini key');
  await say('Hi Gemini');
  await until('#ws-msgs', '/Hello from Gemini/');
  await idle();
  check('the reply shows what it cost', /<\$0\.01/.test(await text('#ws-msgs')), await text('#ws-msgs'));
  check('the key went in a header, never in an address', asked.gemini.some((x) => x.headers['x-goog-api-key'] === 'AIzaTESTKEYTESTKEYTESTKEY') && asked.gemini.every((x) => !x.url.includes('AIza')));

  step('a conversation becomes long');
  await fresh('Codex');
  await say('Plan the move to the new server, and never touch the database');
  await until('#ws-msgs', '/Hello from/');
  await idle();
  check('a short one gets no suggestion', await page.evaluate(`!document.querySelector('#ws-fresh .ws-editing')`));
  await say('fill-up');
  await until('#ws-fresh', '/has become long/');
  check('a long one says how full the model’s context is', /75% \(150k of 200k tokens\)/.test(await text('#ws-fresh')), await text('#ws-fresh'));
  await shot('6-long');
  await click('[data-w=panel]');
  await size(390, 844, true);
  await sleep(500);
  const wide = await page.evaluate(`document.querySelector('#ws-fresh .ws-editing > div').offsetWidth`);
  check('the suggestion fits on a phone, and its text is not squeezed', !(await overflow()) && wide > 250, wide);
  await shot('7-long-phone');
  await click('#ws-fresh [data-w=fresh]');
  await page.waitFor(`document.querySelector('#ws-sw-text')?.value.length > 20`, 15000);
  check('so does its dialog', !(await overflow()));
  await shot('8-fresh-phone');
  await size(1280, 860);
  const carried = await page.evaluate(`document.querySelector('#ws-sw-text').value`);
  check('it shows the text the new session gets, with the limit the user set', /never touch the database/.test(carried), carried);
  await click('[data-w=fresh-go]');
  await until('#ws-msgs', '/A new session starts here/');
  await page.waitFor(`!document.querySelector('#ws-fresh .ws-editing')`, 10000);
  check('a new session starts in the same conversation, and the suggestion is gone', true);
  await say('what now');
  await idle();
  await sleep(300);
  check('and it goes on', (await page.evaluate(`document.querySelectorAll('#ws-msgs .r-assistant').length`)) === 3);

  step('a new version of Agent Monitor');
  await click('[data-w=view][data-view=settings]');
  await has('[data-w=update-check]');
  await click('[data-w=update-check]');
  await until('#ws-update', '/Update to 99\\.0\\.0/');
  await until('#ws-side-net', '/99\\.0\\.0 is ready to install/');
  check('checking finds it, in Settings and in the sidebar', true);
  const toUpdate = () => page.evaluate(`document.querySelector('#ws-update').scrollIntoView({ block: 'center' }), true`);
  await toUpdate();
  await shot('9-update');
  await click('[data-w=update-not]');
  await page.waitFor(`document.querySelector('#ws-side-net').innerText === ''`, 5000);
  check('the note can be put away; Settings still has it', /Update to 99/.test(await text('#ws-update')));
  await click('#ws-update [data-w=update-go]');
  await has('[data-w=modal-ok]');
  check('it asks first', /takes the place of this version/.test(await text('#ws-modal')), await text('#ws-modal'));
  await click('[data-w=modal-ok]');
  const updates = path.join(EXE ? path.join(HERE, 'localappdata', 'AgentMonitor') : ROOT, 'updates');
  await page.waitFor(`!document.querySelector('[data-w=modal-ok]')`, 10000);
  for (let i = 0; i < 50 && (await api('GET', '/api/admin/update')).json.state !== 'idle'; i++) await sleep(100);
  const after = (await api('GET', '/api/admin/update')).json;
  check('a dry run downloads and checks it, and installs nothing', after.state === 'idle' && !after.error && !fs.readdirSync(updates).some((f) => /\.exe$/.test(f)), JSON.stringify(after));
  if (!EXE) fs.rmSync(updates, { recursive: true, force: true });

  step('the phone page in the Android app (stand-in for its bridge)');
  const phone = await openPage(browser, 'about:blank', { own: true });
  await phone.page('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36' });
  await phone.page('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  const phoneText = (sel) => phone.evaluate(`document.querySelector(${q(sel)})?.innerText ?? ''`);
  const phoneShot = async (name) => SHOTS && fs.writeFileSync(path.join(SHOTS, `${name}.png`), Buffer.from((await phone.page('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  const code = (await api('POST', '/api/admin/pairing', {})).json.code;
  const at = `http://127.0.0.1:${PORT - 1}/`;
  const apk = path.join(ROOT, 'web', 'agent-monitor.apk');
  if (fs.existsSync(apk)) {
    const got = await fetch(`${at}agent-monitor.apk`);
    check('the PC hands out the Android app', got.headers.get('content-type') === 'application/vnd.android.package-archive' && fs.readFileSync(apk).equals(Buffer.from(await got.arrayBuffer())), `${got.status} ${got.headers.get('content-type')}`);
  }
  // This build may not hold the app: the page is told that it does.
  const { identifier } = await phone.page('Page.addScriptToEvaluateOnNewDocument', { source: `{ const f = window.fetch; window.fetch = (u, o) => (u === '/agent-monitor.apk' ? Promise.resolve(new Response('')) : f(u, o)); }` });
  await phone.navigate(`${at}#pair=${code}`);
  await phone.waitFor(`!!document.querySelector('.pair-app a[href^="agentmonitor:"]')`);
  const link = new URL(await phone.evaluate(`document.querySelector('.pair-app a[href^="agentmonitor:"]').href`));
  check('in a browser on Android, the pairing page offers the app and hands over address and code', link.searchParams.get('url') === `${at}#pair=${code}` && (await phone.evaluate(`document.querySelector('#pair-name').value`)) === 'Android', link);
  await phoneShot('11-pair-android');
  await phone.page('Page.removeScriptToEvaluateOnNewDocument', { identifier });
  await phone.page('Page.addScriptToEvaluateOnNewDocument', { source: `window.calls = []; window.may = 'asking'; window.AgentMonitorApp = { mayNotify: () => (calls.push('ask'), may), listen: (t) => void calls.push('listen ' + t), stop: () => void calls.push('stop'), save: (n, m, b) => void calls.push('save ' + n + ' ' + m + ' ' + b.length) };` });
  await phone.navigate('about:blank');
  await phone.navigate(`${at}#pair=${code}`);
  await phone.waitFor(`document.querySelector('#pair-code')?.value.length >= 6`);
  check('in the app it doesn’t offer the app again', !(await phone.evaluate(`!!document.querySelector('.pair-app')`)));
  await phone.evaluate(`document.querySelector('#pair-form button').click(), true`);
  await phone.waitFor(`!!document.querySelector('[data-w=monitor]')`);
  await phone.evaluate(`document.querySelector('[data-w=monitor]').click(), true`);
  await phone.waitFor(`!!document.querySelector('[data-tab=settings]')?.offsetWidth`);
  await phone.evaluate(`document.querySelector('[data-tab=settings]').click(), true`);
  await phone.waitFor(`!!document.querySelector('[data-act=push-on]')`);
  await phone.evaluate(`document.querySelector('[data-act=push-on]').click(), true`);
  await sleep(300);
  check('it waits while Android asks about notifications', (await phone.evaluate(`calls.at(-1)`)) === 'ask' && !(await phone.evaluate(`calls.some((c) => c.startsWith('listen'))`)), await phone.evaluate(`calls.join()`));
  await phone.evaluate(`(window.may = 'yes', dispatchEvent(new Event('agentmonitor:may-notify')), true)`);
  await phone.waitFor(`calls.some((c) => c.startsWith('listen '))`);
  await phone.waitFor(`!!document.querySelector('[data-act=push-test]')`);
  const token = (await phone.evaluate(`calls.find((c) => c.startsWith('listen '))`)).slice(7);
  await phoneShot('12-android-settings');
  // What the app does with it: it listens, and the PC sends the notification there.
  const stream = await fetch(`${at}api/push/stream`, { headers: { Authorization: `Bearer ${token}` } });
  let heard = '';
  const reading = (async () => { for await (const part of stream.body.pipeThrough(new TextDecoderStream())) heard += part; })().catch(() => undefined);
  await phone.evaluate(`document.querySelector('[data-act=push-test]').click(), true`);
  for (let i = 0; i < 50 && !/^data:/m.test(heard); i++) await sleep(100);
  check('allowed, the app listens with this phone’s token and gets a test notification', /^data: .*"title"/m.test(heard), heard);
  await phone.evaluate(`document.querySelector('[data-act=push-off]').click(), true`);
  await phone.waitFor(`!!document.querySelector('[data-act=push-on]')`);
  await reading;
  check('turned off, the app and the PC both stop', (await phone.evaluate(`calls.at(-1)`)) === 'stop' && (await fetch(`${at}api/push/stream`, { headers: { Authorization: `Bearer ${token}` } })).status !== 200);
  check('no errors in the phone’s console', phone.consoleErrors.filter((x) => !/Failed to load resource/.test(x)).length === 0, phone.consoleErrors.join(' ; '));

  step('in Chinese');
  await page.evaluate(`document.querySelector('input[name=ws-language][value=zh-TW]').click(), true`);
  await until('#ws-update', '/99\\.0\\.0/');
  check('the update is described in Chinese', /更新到 99\.0\.0/.test(await text('#ws-update')), await text('#ws-update'));
  await toUpdate();
  await shot('10-settings-zh');
  check('no errors in the page console', page.consoleErrors.filter((x) => !/Failed to load resource/.test(x)).length === 0, page.consoleErrors.join(' ; '));
} catch (e) {
  check(`unexpected failure: ${e.message}`, false);
  const r = await page?.page('Page.captureScreenshot', { format: 'png' }).catch(() => undefined);
  if (r) fs.writeFileSync(path.join(HERE, 'failed.png'), Buffer.from(r.data, 'base64'));
} finally {
  browser?.close();
  for (const s of [ollama, gemini, releases]) s.close();
  await stopEdge();
  await api('POST', '/api/admin/shutdown');
  for (let i = 0; i < 50 && app.exitCode === null; i++) await sleep(200);
  if (app.exitCode === null) app.kill();
}
const logFile = path.join(HERE, 'data', 'agent.log');
const logText = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
const errors = logText.split('\n').filter((l) => / ERROR /.test(l));
check('no errors in the app log, and no key', errors.length === 0 && !logText.includes('AIzaTEST'), errors.join(' | '));
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed${failed.length ? `; FAILED: ${failed.map((f) => f.name).join('; ')}` : ''}`);
process.exit(failed.length ? 1 : 0);
