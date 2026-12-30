// What a phone may do on the PC only after it was allowed there: new folders, updates, files and web pages.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { ActionRequest } from '../src/actions.ts';
import { loadConfig, ROOT } from '../src/config.ts';
import { DevServers, parseNetstat } from '../src/dev-servers.ts';
import { FileView, isPrivate } from '../src/file-view.ts';
import { checkPlace, folderName, usualPlace } from '../src/new-folders.ts';
import { Notifier } from '../src/notify.ts';
import { pagesAddress, Pages } from '../src/pages.ts';
import { Pairing } from '../src/pairing.ts';
import { ProcHelper } from '../src/proc/helper.ts';
import { Servers, type ServerDeps } from '../src/server.ts';
import { Store } from '../src/store.ts';
import type { FolderOption } from '../src/types.ts';
import { freePort, memoryLog, request, tempDir } from './helpers.ts';

const dir = fs.realpathSync.native(tempDir(undefined, 'phone-rights-'));
const code = path.join(dir, 'code');
const project = path.join(code, 'shop');
const outside = path.join(dir, 'outside');
for (const d of [path.join(project, 'site', 'img'), path.join(project, '.git'), outside]) fs.mkdirSync(d, { recursive: true });
const put = (rel: string, text: string | Buffer, root = project) => fs.writeFileSync(path.join(root, rel), text);
put('README.md', '# Shop\n');
put('notes.txt', '中文筆記\n');
put('old.txt', Buffer.from([0x41, 0, 1, 2, 0x42]));
put('.env', 'API_KEY=1234567890\n');
put('.env.example', 'API_KEY=\n');
put('server.pem', 'x');
put('config.js', 'export const key = "sk-ant-abcdefghijklmnop";\n');
put('.git/config', '[core]');
put('site/index.html', '<!doctype html><title>Shop</title><script src="app.js"></script>');
put('site/app.js', 'document.title = "ready";');
put('site/data.json', '{"a":1}');
put('site/credentials.json', '{"a":1}');
put('site/tool.py', 'print(1)');
put('site/img/dot.png', Buffer.from('89504e470d0a1a0a', 'hex'));
put('secret.txt', 'outside', outside);
fs.symlinkSync(outside, path.join(project, 'site', 'way-out'), 'junction');

const cfg = loadConfig(path.join(dir, 'no-config.json'));
cfg.paths.data = path.join(dir, 'data');
const log = memoryLog();
const store = new Store(path.join(dir, 'state.json'), cfg.defaults);
const notifier = new Notifier(cfg, store, log);
notifier.init();
const folders: FolderOption[] = [{ path: project, name: 'shop', trustedBy: ['claude'] }];
const asked: { args: unknown[]; req: ActionRequest }[] = [];
const notes: string[] = [];
let installs = 0;
let serve: Record<string, string> = {};
const served: [number, string | undefined][] = [];
const tailscale = {
  get status() {
    return { installed: true, running: true, serving: true, dnsName: 'my-pc.tail1234.ts.net', url: 'https://my-pc.tail1234.ts.net', proxies: serve, checkedAt: Date.now() };
  },
  async refresh() {
    return this.status;
  },
  async serveOther(port: number, target: string | undefined) {
    served.push([port, target]);
    if (target) serve = { ...serve, [port]: target };
    else delete serve[port];
    return { ok: true, message: 'Done.' };
  },
};

const helper = new ProcHelper({ exe: path.join(dir, 'proc-helper.exe'), source: path.join(ROOT, 'helper', 'ProcHelper.cs'), log });
const known = () => folders.map((f) => f.path);
const files = new FileView(known, path.join(dir, 'home'));
const devServers = new DevServers({ byIds: (p) => helper.byIds(p), known, notPorts: () => [cfg.phonePort, cfg.adminPort, cfg.pagesPort] });
let pages: Pages;
let servers: Servers;
let ADMIN = 0;
let PHONE = 0;
let PAGES = 0;
let token = '';
let phoneId = '';
const H = { 'X-Agent-Client': 'test' };
const admin = (method: string, p: string, body?: unknown) => request(ADMIN, method, p, { headers: H, body });
const phone = (method: string, p: string, body?: unknown) => request(PHONE, method, p, { headers: { ...H, Authorization: `Bearer ${token}` }, body });
const allow = (rights: Record<string, boolean>) => admin('PATCH', `/api/admin/devices/${phoneId}`, rights);

// A page "being worked on": a program of its own that runs in the project.
let dev: ChildProcess;
let DEV = 0;
const DEV_SOURCE = `
const http = require('http'), crypto = require('crypto');
const s = http.createServer((q, r) => {
  if (q.url === '/go') { r.writeHead(302, { Location: 'http://localhost:' + s.address().port + '/there?x=1' }); return r.end(); }
  if (q.url === '/headers') { r.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': ['theme=dark; Domain=localhost; Path=/', 'agent-monitor-page=stolen; Path=/'] }); return r.end(JSON.stringify(q.headers)); }
  if (q.method === 'POST') { let b = ''; q.on('data', d => b += d); return q.on('end', () => { r.writeHead(201); r.end('got ' + b); }); }
  r.writeHead(200, { 'Content-Type': 'text/html' }); r.end('<title>Shop &amp; dev</title>dev page ' + q.url);
});
s.on('upgrade', (q, k) => {
  const a = crypto.createHash('sha1').update(q.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  k.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: ' + a + '\\r\\nX-Origin: ' + q.headers.origin + '\\r\\n\\r\\n');
  k.write(Buffer.from([0x81, 5, 104, 101, 108, 108, 111]));
});
s.listen(0, '127.0.0.1', () => console.log(s.address().port));`;

before(async () => {
  cfg.adminPort = ADMIN = await freePort();
  cfg.phonePort = PHONE = await freePort();
  cfg.pagesPort = PAGES = await freePort();
  await helper.start();
  dev = spawn(process.execPath, ['-e', DEV_SOURCE], { cwd: project, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  DEV = Number(await new Promise<string>((r) => dev.stdout!.once('data', (d) => r(String(d)))));
  pages = new Pages({ port: PAGES, files, servers: devServers, log, allowed: (id) => id === undefined || !!store.data.devices.find((d) => d.id === id)?.files, publish: () => pagesAddress(cfg, tailscale as never) });
  servers = new Servers({
    cfg, log, store, notifier, tailscale,
    pairing: new Pairing(store),
    monitor: { sessions: [], apps: [], refreshSoon() {} },
    agents: { withSessions: () => [], folders: () => folders, async refresh() {}, rememberFolder: (p: string) => folders.push({ path: p, name: path.basename(p), trustedBy: [] }) },
    actions: { history: [], async agent(...args: any[]) { asked.push({ args: args.slice(0, 2), req: args[2] }); return { ok: true, message: 'ok' }; } },
    awake: { active: false, async update() {} },
    version: '1.0.0', startedAt: Date.now(), helperMode: () => 'ok', shutdown() {},
    updater: { get: () => ({ supported: true, version: '1.0.0', state: 'idle', latest: '1.0.1' }), check: async () => ({ supported: true, version: '1.0.0', state: 'idle', latest: '1.0.1' }), async install() { installs++; } },
    look: { files, servers: devServers, pages },
    workspace: { routes: () => [], close: async () => {}, once: (_c: unknown, h: () => unknown) => h(), dropDevice() {}, identity: { id: 'x' }, hosts: { changed() {}, hasPaired: () => false }, note: (_w: unknown, action: string) => notes.push(action), engine: { activeRuns: () => [] } },
  } as unknown as ServerDeps);
  await servers.listen();
  const p = await request(ADMIN, 'POST', '/api/admin/pairing', { headers: H });
  const r = await request(PHONE, 'POST', '/api/pair', { body: { code: p.json.code, name: 'Test iPhone' } });
  token = r.json.token;
  phoneId = r.json.device.id;
});
after(async () => {
  await servers.close();
  // It runs in the folder that is removed next.
  const ended = new Promise((r) => dev.once('exit', r));
  if (dev.kill()) await ended;
  helper.stop();
  // Its program lies in there too, and takes a moment to end.
  for (let i = 0; ; i++) {
    try {
      return fs.rmSync(dir, { recursive: true, force: true });
    } catch (e) {
      if (i === 50) throw e;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
});

test('a new phone may do none of it, and can’t allow itself', async () => {
  const who = (await phone('GET', '/api/whoami')).json.device;
  assert.deepEqual([who.folders, who.updates, who.files], [false, false, false]);
  for (const [method, p, body] of [
    ['POST', '/api/new-folder', { name: 'x' }],
    ['GET', '/api/update'],
    ['POST', '/api/update/check', {}],
    ['POST', '/api/update/install', {}],
    ['GET', '/api/files/folders'],
    ['GET', `/api/files/list?path=${encodeURIComponent(project)}`],
    ['GET', `/api/files/read?path=${encodeURIComponent(path.join(project, 'README.md'))}`],
    ['GET', `/api/files/raw?path=${encodeURIComponent(path.join(project, 'README.md'))}`],
    ['GET', '/api/pages'],
    ['POST', '/api/pages/open', { port: DEV }],
  ] as [string, string, unknown?][]) {
    const r = await phone(method, p, body);
    assert.deepEqual([r.status, r.json.code], [403, 'not_allowed'], `${method} ${p}`);
    assert.equal((await request(PHONE, method, p, { headers: H, body })).status, 401, `${method} ${p} without a key`);
  }
  assert.equal((await phone('PATCH', `/api/admin/devices/${phoneId}`, { files: true, updates: true, folders: true })).status, 404);
  assert.equal((await phone('PATCH', '/api/settings', { newFoldersIn: dir })).status, 403);
  assert.deepEqual((await phone('GET', '/api/new-folder')).json, { allowed: false });
  await phone('POST', '/api/agents/codex/update', {});
  assert.equal(asked.at(-1)!.req.updates, false);
  assert.equal(installs, 0);
});

test('another computer can’t get the rights of a phone', async () => {
  const d = store.data.devices[0];
  d.kind = 'desktop';
  try {
    assert.equal((await allow({ files: true })).status, 400);
    assert.equal((await allow({ updates: true })).status, 400);
    Object.assign(d, { files: true, updates: true, folders: true });
    for (const [m, p] of [['GET', '/api/files/folders'], ['GET', '/api/update'], ['POST', '/api/new-folder'], ['POST', '/api/pages/open']]) assert.equal((await phone(m, p, m === 'POST' ? {} : undefined)).status, 403, p);
  } finally {
    delete d.kind;
    for (const r of ['files', 'updates', 'folders'] as const) delete d[r];
  }
});

test('names for new folders', () => {
  assert.equal(folderName('  my-app 2 '), 'my-app 2');
  assert.equal(folderName('購物清單'), '購物清單');
  for (const bad of ['', ' ', '..', '.', '.ssh', 'a.', 'a/b', 'a\\b', 'C:', 'a:b', 'con', 'NUL.txt', 'com1', 'a\u0000', 'a\u202eb', 'x'.repeat(81), 'a*', undefined, 7]) assert.throws(() => folderName(bad), /name/i, String(bad));
});

test('where new folders go: most known folders share it, unless the PC chose another place', () => {
  const f = (p: string, lastUsedAt = 0) => ({ path: p, name: '', trustedBy: [], lastUsedAt });
  assert.equal(usualPlace([f('D:\\a'), f('D:\\b'), f('C:\\work\\c', 9)]), 'D:\\');
  assert.equal(usualPlace([f('D:\\x\\a', 1), f('C:\\work\\c', 9)]), 'C:\\work');
  assert.equal(usualPlace([]), undefined);
  assert.equal(checkPlace(path.parse(dir).root, cfg.paths.data), path.parse(dir).root);
  for (const bad of ['', 'code', '\\\\server\\share', path.join(dir, 'nowhere'), process.env.SystemRoot, 5]) assert.throws(() => checkPlace(bad, cfg.paths.data), Error, String(bad));
});

test('new folder: made where the PC says, known from then on, never over something', async () => {
  assert.equal((await allow({ folders: true })).json.folders, true);
  // No place yet: the known folders are in a temporary folder here, which is no place for projects.
  assert.deepEqual((await phone('GET', '/api/new-folder')).json, { allowed: true });
  assert.equal((await phone('POST', '/api/new-folder', { name: 'a' })).json.code, 'no_place');
  await admin('PATCH', '/api/settings', { newFoldersIn: code });
  assert.deepEqual((await phone('GET', '/api/new-folder')).json, { allowed: true, place: code });
  const r = await phone('POST', '/api/new-folder', { name: 'new-app' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.path, path.join(code, 'new-app'));
  assert.ok(fs.statSync(r.json.path).isDirectory());
  assert.ok(folders.some((f) => f.path === r.json.path));
  assert.ok(notes.includes('folder.new'));
  const again = await phone('POST', '/api/new-folder', { name: 'new-app' });
  assert.deepEqual([again.status, again.json.code], [400, 'bad_folder']);
  for (const name of ['..\\x', '../x', 'C:\\x', '']) assert.equal((await phone('POST', '/api/new-folder', { name })).status, 400, name);
  // Nothing else opens with it.
  assert.equal((await phone('GET', '/api/files/folders')).status, 403);
  // Another place, chosen on the PC.
  assert.equal((await admin('PATCH', '/api/settings', { newFoldersIn: path.join(dir, 'nowhere') })).status, 400);
  assert.equal((await admin('PATCH', '/api/settings', { newFoldersIn: outside })).status, 200);
  assert.equal((await phone('POST', '/api/new-folder', { name: 'b' })).json.path, path.join(outside, 'b'));
  await admin('PATCH', '/api/settings', { newFoldersIn: '' });
  folders.splice(1);
  await allow({ folders: false });
  assert.equal((await phone('POST', '/api/new-folder', { name: 'c' })).status, 403);
});

test('updates: a phone that may gets the same as the PC, at its own address', async () => {
  await allow({ updates: true });
  assert.equal((await phone('GET', '/api/update')).json.latest, '1.0.1');
  assert.equal((await phone('GET', '/api/admin/update')).status, 404);
  assert.equal((await phone('POST', '/api/update/check', {})).status, 200);
  assert.equal((await phone('POST', '/api/update/install', {})).status, 200);
  assert.equal(installs, 1);
  await phone('POST', '/api/agents/codex/update', {});
  assert.deepEqual([asked.at(-1)!.args, asked.at(-1)!.req.updates, asked.at(-1)!.req.admin], [['codex', 'update'], true, false]);
  assert.ok(notes.includes('app.update') && notes.includes('agent.update'));
  await allow({ updates: false });
  assert.equal((await phone('POST', '/api/update/install', {})).status, 403);
  assert.equal(installs, 1);
});

test('names that usually hold keys', () => {
  for (const n of ['.env', '.env.local', '.git', '.ssh', '.npmrc', 'id_rsa', 'id_ed25519.bak', 'a.PEM', 'x.pfx', 'credentials.json', '.credentials.json', 'secrets.yml', 'auth.json', 'client_secret_12.json', 'my-credentials.json', 'prod.tfvars', 'token.txt', 'release.key.bak']) assert.ok(isPrivate(n), n);
  for (const n of ['.env.example', 'id_rsa.pub', 'secrets.ts', 'auth.ts', 'tokens.css', 'README.md', 'key.html', 'authors.txt', '.gitignore', '.github', 'environment.md', 'package.json']) assert.ok(!isPrivate(n), n);
});

test('files: known folders only, read-only, and nothing that holds keys', async () => {
  await allow({ files: true });
  const list = async (p: string) => phone('GET', `/api/files/list?path=${encodeURIComponent(p)}`);
  const read = async (p: string) => phone('GET', `/api/files/read?path=${encodeURIComponent(p)}`);
  const raw = async (p: string) => phone('GET', `/api/files/raw?path=${encodeURIComponent(p)}`);
  assert.deepEqual((await phone('GET', '/api/files/folders')).json, [{ path: project, name: 'shop' }]);
  const top = (await list(project)).json;
  assert.equal(top.up, undefined);
  assert.deepEqual(top.entries.filter((e: any) => e.locked).map((e: any) => e.name), ['.git', '.env', 'server.pem']);
  assert.deepEqual(top.entries.filter((e: any) => e.dir).map((e: any) => e.name), ['.git', 'site']);
  assert.equal((await list(path.join(project, 'site'))).json.up, project);

  assert.deepEqual([(await read(path.join(project, 'README.md'))).json.kind, (await read(path.join(project, 'notes.txt'))).json.text], ['markdown', '中文筆記\n']);
  assert.deepEqual([(await read(path.join(project, 'old.txt'))).json.kind, (await read(path.join(project, 'old.txt'))).json.text], ['other', undefined]);
  const js = (await read(path.join(project, 'config.js'))).json;
  assert.ok(js.hidden && !js.text.includes('abcdefgh'), js.text);
  assert.equal((await raw(path.join(project, 'config.js'))).status, 403);
  const png = await raw(path.join(project, 'site', 'img', 'dot.png'));
  assert.deepEqual([png.status, png.headers['content-type']], [200, 'image/png']);
  assert.match(String(png.headers['content-disposition']), /^attachment/);

  const way = path.join(project, 'site');
  for (const p of [
    path.join(project, '.env'), path.join(project, '.git'), path.join(project, '.git', 'config'), path.join(project, 'server.pem'), path.join(way, 'credentials.json'), `${project}\\.env.`, `${project}\\.ENV `,
    code, dir, outside, `${project}\\..\\..\\outside\\secret.txt`, path.join(way, 'way-out'), path.join(way, 'way-out', 'secret.txt'), `${path.join(project, 'README.md')}::$DATA`, `${project}\\.env::$DATA`, `\\\\?\\${project}`, `\\\\localhost\\c$\\Windows\\win.ini`,
    path.join(project, 'gone.txt'), 'README.md', '', 'C:\\Windows\\win.ini', os.homedir(), '/',
  ]) for (const get of [list, read, raw]) {
    const r = await get(p);
    assert.ok([403, 404].includes(r.status), `${get === list ? 'list' : get === read ? 'read' : 'raw'} ${p} -> ${r.status} ${r.text.slice(0, 100)}`);
    assert.doesNotMatch(r.text, /1234567890|outside/);
  }
  // Nothing here changes a file.
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) assert.equal((await phone(method, `/api/files/raw?path=${encodeURIComponent(path.join(project, 'README.md'))}`, {})).status, 404);
});

test('files: settings folders of programs stay closed even when an agent worked there', () => {
  const home = path.join(dir, 'home');
  for (const d of ['.claude', 'AppData\\Local\\x', 'work']) fs.mkdirSync(path.join(home, d), { recursive: true });
  const v = new FileView(() => [path.join(home, '.claude'), path.join(home, 'AppData', 'Local', 'x'), path.join(home, 'work')], home);
  assert.deepEqual(v.folders().map((f) => f.name), ['work']);
  assert.throws(() => v.list(path.join(home, '.claude')), /no longer there/);
});

test('files: a long file is cut without breaking a character', () => {
  put('long.txt', '測'.repeat(200_000));
  const r = files.read(path.join(project, 'long.txt'));
  assert.equal(r.cut, true);
  assert.match(r.text!, /^測+$/);
  fs.rmSync(path.join(project, 'long.txt'));
});

// ---------------------------------------------------------------- web pages

const HOST = 'my-pc.tail1234.ts.net:8444';
const get = (p: string, headers: Record<string, string> = {}, method = 'GET', body?: string) => new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }>((resolve, reject) => {
  const r = http.request({ host: '127.0.0.1', port: PAGES, path: p, method, headers: { Host: HOST, ...headers } }, (res) => {
    const parts: Buffer[] = [];
    res.on('data', (d) => parts.push(d));
    res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, text: Buffer.concat(parts).toString('utf8') }));
  });
  r.on('error', reject);
  r.end(body);
});
/** Follows the link the phone got, like a browser. */
async function enter(what: { path?: string; port?: number }, had?: string) {
  const o = await phone('POST', '/api/pages/open', what);
  assert.equal(o.status, 200, o.text);
  const url = new URL(o.json.url);
  assert.equal(url.origin, `https://${HOST}`);
  const r = await get(url.pathname + url.search, had ? { Cookie: had } : {});
  assert.equal(r.status, 303, r.text);
  return { link: url.pathname + url.search, r, cookie: r.headers['set-cookie']![0].split(';')[0], start: r.headers.location! };
}

test('a page and what lies next to it: with a one-time link, and only what a page is made of', async () => {
  const { link, r, cookie, start } = await enter({ path: path.join(project, 'site', 'index.html') });
  assert.match(r.headers['set-cookie']![0], /; HttpOnly; SameSite=Lax; Max-Age=\d+; Secure$/);
  assert.equal(r.headers['clear-site-data'], '"cache", "storage"');
  assert.deepEqual(served, [[8444, `http://127.0.0.1:${PAGES}`]]);
  assert.match((await get(start, { Cookie: cookie })).text, /<title>Shop<\/title>/);
  assert.equal((await get('/', { Cookie: cookie })).status, 200);
  const js = await get('/app.js', { Cookie: cookie });
  assert.deepEqual([js.status, js.headers['content-type']], [200, 'text/javascript; charset=utf-8']);
  assert.equal((await get('/data.json', { Cookie: cookie })).status, 200);
  const part = await get('/app.js', { Cookie: cookie, Range: 'bytes=0-7' });
  assert.deepEqual([part.status, part.text, part.headers['content-range']], [206, 'document', 'bytes 0-7/25']);
  assert.equal((await get('/app.js', { Cookie: cookie, Range: 'bytes=99-' })).status, 416);

  for (const p of ['/tool.py', '/credentials.json', '/..%2fREADME.md', '/../README.md', '/..%5cconfig.js', '/way-out/secret.txt', '/%2e%2e/config.js', '/C:%5cWindows%5cwin.ini', '/img', '/%zz', '/gone.html']) assert.equal((await get(p, { Cookie: cookie })).status, 404, p);
  assert.equal((await get('/', { Cookie: cookie }, 'POST', 'x')).status, 405);
  assert.equal((await get('/app.js', { Cookie: cookie, 'Service-Worker': 'script' })).status, 403);

  // The phone's browser shows these by itself.
  for (const [name, type] of [['menu.pdf', 'application/pdf'], ['tour.mp4', 'video/mp4'], ['bell.mp3', 'audio/mpeg']]) {
    fs.writeFileSync(path.join(project, 'site', name), 'x'.repeat(40));
    const media = await enter({ path: path.join(project, 'site', name) }, cookie);
    const seen = await get(media.start, { Cookie: media.cookie, Range: 'bytes=0-9' });
    assert.deepEqual([seen.status, seen.headers['content-type'], seen.text.length], [206, type, 10], name);
    fs.rmSync(path.join(project, 'site', name));
  }

  // Without the browser that opened it, or with the link again: nothing.
  assert.equal((await get(link)).status, 403);
  assert.equal((await get('/index.html')).status, 403);
  assert.equal((await get('/index.html', { Cookie: 'agent-monitor-page=guess' })).status, 403);
  // What it stored stays when the same page is opened again, not when another one is.
  assert.equal((await enter({ path: path.join(project, 'site', 'index.html') }, cookie)).r.headers['clear-site-data'], undefined);
  assert.ok((await enter({ port: DEV }, cookie)).r.headers['clear-site-data']);

  for (const body of [{ path: path.join(project, 'README.md') }, { path: path.join(outside, 'secret.txt') }, { port: 445 }, { port: ADMIN }, { port: PHONE }, { port: String(DEV) }, { port: DEV + 0.5 }, {}]) assert.ok([400, 403, 404].includes((await phone('POST', '/api/pages/open', body)).status), JSON.stringify(body));
});

test('this PC opens pages at its own address, without Tailscale', async () => {
  const n = served.length;
  const r = await admin('POST', '/api/pages/open', { path: path.join(project, 'site', 'index.html') });
  assert.match(r.json.url, new RegExp(`^http://127\\.0\\.0\\.1:${PAGES}/\\.agent-monitor/open\\?t=`));
  const u = new URL(r.json.url);
  assert.doesNotMatch((await get(u.pathname + u.search)).headers['set-cookie']![0], /Secure/);
  assert.equal(served.length, n);
});

test('a page that runs here: found by its folder, passed on as if it was asked from here', async () => {
  const found = (await phone('GET', '/api/pages')).json;
  assert.deepEqual(found.map((p: any) => [p.port, p.title, p.folder, p.program]), [[DEV, 'Shop & dev', project, 'node']]);
  const { cookie, start } = await enter({ port: DEV });
  assert.match((await get(start, { Cookie: cookie })).text, /dev page \/$/);

  const h = await get('/headers', { Cookie: `a=1; ${cookie}; b=2`, Origin: `https://${HOST}`, Referer: `https://${HOST}/x?y`, 'X-Forwarded-For': '100.1.2.3', 'Tailscale-User-Login': 'someone@example.com' });
  const seen = JSON.parse(h.text);
  assert.deepEqual([seen.host, seen.origin, seen.referer, seen.cookie], [`localhost:${DEV}`, `http://localhost:${DEV}`, `http://localhost:${DEV}/x?y`, 'a=1; b=2']);
  assert.ok(!JSON.stringify(seen).includes('someone@example.com') && !seen['x-forwarded-for']);
  assert.deepEqual(h.headers['set-cookie'], ['theme=dark; Path=/']);
  assert.equal((await get('/go', { Cookie: cookie })).headers.location, '/there?x=1');
  assert.deepEqual(await get('/form', { Cookie: cookie, Origin: `https://${HOST}` }, 'POST', 'hi').then((r) => [r.status, r.text]), [201, 'got hi']);
  assert.equal((await get('/form', { Cookie: cookie, Origin: 'https://evil.example' }, 'POST', 'hi')).status, 403);
});

/** A live connection: what comes back until the first message, or until it is closed. */
const live = (cookie: string, origin = `https://${HOST}`) => new Promise<string>((resolve) => {
  const s = net.connect(PAGES, '127.0.0.1', () => s.write(`GET /ws HTTP/1.1\r\nHost: ${HOST}\r\nOrigin: ${origin}\r\nCookie: ${cookie}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`));
  let out = '';
  s.on('data', (d) => {
    out += d.toString('latin1');
    if (out.includes('hello')) s.destroy();
  });
  s.on('error', () => {});
  s.on('close', () => resolve(out));
});

test('live reloading works through it, but not for another website', async () => {
  const { cookie } = await enter({ port: DEV });
  const ok = await live(cookie);
  assert.match(ok, /^HTTP\/1\.1 101 /);
  assert.match(ok, new RegExp(`X-Origin: http://localhost:${DEV}\\r\\n[\\s\\S]*hello`));
  assert.match(await live(cookie, 'https://evil.example'), /^HTTP\/1\.1 403 /);
  assert.match(await live('x=1'), /^HTTP\/1\.1 403 /);
});

test('Agent Monitor itself is never shown as a page, not even another copy of it', async () => {
  for (const port of [ADMIN, PHONE]) {
    const r = await request(port, 'GET', '/api/state', { headers: { ...H, Host: `localhost:${port}`, Authorization: `Bearer ${token}`, 'X-Agent-Monitor-Page': '1' } });
    assert.equal(r.status, 403);
  }
});

test('when the phone may no longer, open pages close and the address goes', async () => {
  const { cookie } = await enter({ port: DEV });
  assert.equal((await get('/', { Cookie: cookie })).status, 200);
  await allow({ files: false });
  assert.equal((await get('/', { Cookie: cookie })).status, 403);
  assert.match(await live(cookie), /403/);
  assert.deepEqual(served.at(-1), [8444, undefined]);
  await allow({ files: true });
  assert.equal((await get('/', { Cookie: cookie })).status, 403, 'it has to be opened again');
});

test('the address for pages: somebody else’s port is left alone, and what is missing is said', async () => {
  const ts = (status: object) => ({ status, async refresh() { return status; }, async serveOther() { throw new Error('must not be asked'); } }) as never;
  await assert.rejects(pagesAddress(cfg, ts({ running: true, dnsName: 'x.ts.net', proxies: { 8444: 'http://127.0.0.1:3000' } })), /belongs to something else/);
  await assert.rejects(pagesAddress(cfg, ts({ running: false })), /not connected/);
  await assert.rejects(pagesAddress({ ...cfg, dryRun: true }, ts({ running: true, dnsName: 'x.ts.net', proxies: {} })), /Dry run/);
  assert.equal(await pagesAddress({ ...cfg, pagesUrl: 'https://pc.example:9' }, ts({})), 'https://pc.example:9');
});

test('netstat in another language, and only what listens on this PC', () => {
  const out = `
使用中連線

  協定   本機位址               外部位址               狀態            PID
  TCP    0.0.0.0:3000           0.0.0.0:0              LISTENING       11
  TCP    127.0.0.1:5173         0.0.0.0:0              ABHÖREN         12
  TCP    127.0.0.1:5174         127.0.0.1:61000        ESTABLISHED     13
  TCP    100.64.0.1:443         0.0.0.0:0              LISTENING       14
  TCP    [::]:3000              [::]:0                 LISTENING       11
  TCP    [::1]:4321             [::]:0                 LISTENING       15
`;
  assert.deepEqual(parseNetstat(out), [{ port: 3000, pid: 11, host: '127.0.0.1' }, { port: 5173, pid: 12, host: '127.0.0.1' }, { port: 4321, pid: 15, host: '::1' }]);
});
