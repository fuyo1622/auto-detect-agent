// Two complete Agent Monitors next to each other (their own data folders, databases, ports and agents), one working on
// the other through its real HTTP interface, with a network in between that can be cut. No mocks between the hosts.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { remoteOp, REMOTE_OPS } from '../src/hosts/allowlist.ts';
import { cleanEndpoint } from '../src/hosts/endpoint.ts';
import { fingerprint, identityProblem } from '../src/hosts/identity.ts';
import { Notifier } from '../src/notify.ts';
import { Pairing } from '../src/pairing.ts';
import { Servers, type ServerDeps } from '../src/server.ts';
import { Store } from '../src/store.ts';
import type { NotifyPayload } from '../src/workspace/engine.ts';
import { SecretStore, type Protector } from '../src/workspace/secrets.ts';
import { Workspace } from '../src/workspace/service.ts';
import { freePort, memoryLog, request, tempDir, type Reply } from './helpers.ts';

const FIXTURES = path.join(import.meta.dirname, 'fixtures');
const root = tempDir(undefined, 'hosts-test-');
const flip: Protector = { protect: async (b) => Buffer.from(b.map((x) => x ^ 0x5a)), unprotect: async (b) => Buffer.from(b.map((x) => x ^ 0x5a)) };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const H = { 'X-Agent-Client': 'test' };
const FAST = { request: 4000, silence: 3000, retryMin: 60, retryMax: 300, poll: 200, blocked: 60_000, hold: 150 };

async function until<T>(what: string, fn: () => Promise<T | undefined | false> | T | undefined | false, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(30);
  }
}

function repoFolder(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: dir, stdio: 'pipe' });
  git('init', '-q');
  fs.writeFileSync(path.join(dir, 'README.md'), '# test\n');
  git('add', '.');
  git('commit', '-qm', 'init');
  return dir;
}

/** One installation. `stop` and `start` are a restart: same folder, same ports. */
class Host {
  readonly name: string;
  readonly dir: string;
  readonly project: string;
  readonly log = memoryLog();
  admin = 0;
  phone = 0;
  store!: Store;
  pairing!: Pairing;
  ws!: Workspace;
  servers!: Servers;
  launched: unknown[] = [];
  /** What went to the phones. */
  pushes: NotifyPayload[] = [];

  constructor(name: string) {
    this.name = name;
    this.dir = path.join(root, name);
    this.project = repoFolder(path.join(this.dir, `project-${name}`));
  }

  async start(): Promise<this> {
    this.admin ||= await freePort();
    this.phone ||= await freePort();
    const cfg = loadConfig(path.join(this.dir, 'no-config.json'));
    cfg.paths.data = path.join(this.dir, 'data');
    fs.mkdirSync(cfg.paths.data, { recursive: true });
    cfg.adminPort = this.admin;
    cfg.phonePort = this.phone;
    cfg.agents = { codex: { command: path.join(FIXTURES, 'fake-codex.mjs') }, antigravity: { command: path.join(FIXTURES, 'fake-agy.mjs') } };
    this.store = new Store(path.join(this.dir, 'state.json'), cfg.defaults);
    const notifier = new Notifier(cfg, this.store, this.log);
    notifier.init();
    this.pairing = new Pairing(this.store);
    const folders = () => [{ path: this.project, name: 'project', trustedBy: ['codex'] }];
    const agents = Object.assign(new EventEmitter(), { exe: () => undefined, list: [], folders });
    this.ws = new Workspace({ cfg, log: this.log, agents: agents as never, version: '0.7.0', hostTimings: FAST, notify: (p) => void this.pushes.push(p), secrets: new SecretStore(path.join(cfg.paths.data, 'secrets'), flip) });
    this.ws.identity.rename(this.name);
    const off = { installed: false, running: false, serving: false, checkedAt: Date.now() };
    this.servers = new Servers({
      cfg, log: this.log, store: this.store, notifier, pairing: this.pairing,
      monitor: { sessions: [{ key: `${this.name}-1`, agent: 'claude', title: `Terminal on ${this.name}`, health: 'working', detail: 'busy', alive: true }], apps: [], refreshSoon() {} } as never,
      agents: { withSessions: () => [{ id: 'codex', name: 'Codex', installed: true, version: '1.0', models: [], launchModels: true }], folders, refreshed: 0, async refresh() {} } as never,
      actions: { history: [], start: async (input: unknown, req: unknown) => (this.launched.push([input, req]), { ok: true, message: 'started' }) } as never,
      tailscale: { status: off, async refresh() { return off; } } as never,
      awake: { active: false, async update() {} } as never,
      version: '0.7.0', startedAt: Date.now(), helperMode: () => 'ok', shutdown: () => {}, workspace: this.ws,
    } satisfies ServerDeps);
    await this.servers.listen();
    return this;
  }

  async stop(): Promise<void> {
    await this.servers.close();
  }

  api(method: string, p: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
    return request(this.admin, method, p, { headers: { ...H, ...headers }, body });
  }

  /** The same through the port that other devices reach. */
  remote(token: string, method: string, p: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
    return request(this.phone, method, p, { headers: { ...H, Authorization: `Bearer ${token}`, ...headers }, body });
  }

  async code(): Promise<string> {
    return (await this.api('POST', '/api/admin/pairing')).json.code;
  }
}

/** The network between two hosts: a TCP relay that can be cut, or lose the answer to one request. */
class Wire {
  port = 0;
  private readonly server: net.Server;
  private readonly socks = new Set<net.Socket>();
  private up = true;
  loseAnswerTo: RegExp | undefined;
  /** Requests that went through, as "POST /path". */
  seen: string[] = [];

  constructor(target: () => number) {
    this.server = net.createServer((a) => {
      if (!this.up) return void a.destroy();
      const b = net.connect(target(), '127.0.0.1');
      let lose = false;
      for (const s of [a, b]) {
        this.socks.add(s);
        s.on('error', () => {});
        s.on('close', () => {
          this.socks.delete(s);
          a.destroy();
          b.destroy();
        });
      }
      a.on('data', (d) => {
        const line = /^(\w+ \S+) HTTP/.exec(d.toString('latin1'))?.[1];
        if (line) {
          this.seen.push(line);
          if (this.loseAnswerTo?.test(line)) {
            lose = true;
            this.loseAnswerTo = undefined;
          }
        }
        b.write(d);
      });
      b.on('data', (d) => (lose ? a.destroy() : a.write(d)));
    });
  }
  async listen(): Promise<void> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.port = (this.server.address() as net.AddressInfo).port;
  }
  cut(): void {
    this.up = false;
    for (const s of this.socks) s.destroy();
  }
  mend(): void {
    this.up = true;
  }
  close(): void {
    this.cut();
    this.server.close();
  }
}

/** A browser tab's event stream on a host. */
function listen(port: number, headers: Record<string, string> = {}) {
  const events: any[] = [];
  let ended = false;
  const req = http.get({ host: '127.0.0.1', port, path: '/api/ws/events', headers }, (res) => {
    let buf = '';
    res.setEncoding('utf8');
    res.on('data', (d) => {
      buf += d;
      for (let i; (i = buf.indexOf('\n\n')) >= 0; buf = buf.slice(i + 2)) {
        const data = /^data: (.*)$/m.exec(buf.slice(0, i))?.[1];
        if (data) events.push(JSON.parse(data));
      }
    });
    res.on('close', () => (ended = true));
  });
  req.on('error', () => (ended = true));
  return { events, close: () => req.destroy(), ended: () => ended, remote: (hostId: string) => events.filter((e) => e.type === 'remote' && e.hostId === hostId).map((e) => e.event) };
}

const A = new Host('Laptop');
const B = new Host('Tower');
const wire = new Wire(() => B.phone);
let bId = '';
const onB = (method: string, p: string, body?: unknown, headers?: Record<string, string>) => A.api(method, `/api/hosts/${bId}${p}`, body, headers);
const endpoint = () => `http://127.0.0.1:${wire.port}`;
const hostB = async () => (await A.api('GET', '/api/hosts')).json.hosts.find((h: any) => h.id === bId);
const online = () => until('Tower to be online', async () => ((await hostB())?.status === 'online' ? hostB() : undefined));
const profileOn = async (h: Host, provider: string) => (await h.api('GET', '/api/ws/profiles')).json.profiles.find((p: any) => p.providerId === provider);
const finished = (id: string, get = onB) =>
  until('the reply', async () => {
    const c = (await get('GET', `/api/ws/conversations/${id}`)).json;
    const last = c?.messages.findLast((m: any) => m.role === 'assistant'); // after steering, the user's addition comes last
    return c?.running === false && last && last.status !== 'streaming' ? c : undefined;
  });
const textOf = (m: any) => m.content.filter((b: any) => b.type === 'text').map((b: any) => b.text).join('');
const waitingFor = (id: string) =>
  until('a permission request', async () => {
    const c = (await onB('GET', `/api/ws/conversations/${id}`)).json;
    return c?.messages?.at(-1)?.content.find((b: any) => b.type === 'permission' && b.state === 'pending');
  });

before(async () => {
  await Promise.all([A.start(), B.start(), wire.listen()]);
});
after(async () => {
  wire.close();
  await Promise.all([A.stop(), B.stop()]);
  await sleep(400);
  await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 40, retryDelay: 100 });
});

// ---------------------------------------------------------------- pure parts

test('endpoints: only encrypted addresses, nothing after the host name', () => {
  assert.equal(cleanEndpoint('home-desktop.example-tailnet.ts.net'), 'https://home-desktop.example-tailnet.ts.net');
  assert.equal(cleanEndpoint(' HTTPS://Home.Example.ts.net:8443/ '), 'https://home.example.ts.net:8443');
  assert.equal(cleanEndpoint('https://home.example.ts.net/#pair=123456'), 'https://home.example.ts.net');
  assert.equal(cleanEndpoint('http://127.0.0.1:7420'), 'http://127.0.0.1:7420');
  for (const bad of ['', 'http://home.example.ts.net', 'http://192.168.1.5:7420', 'ftp://x', 'file:///c:/x', 'https://user:pw@home.ts.net', 'https://home.ts.net/api', 'https://home.ts.net/?x=1', 'http://127.0.0.1.evil.example', 'javascript:alert(1)', 5, null]) {
    assert.throws(() => cleanEndpoint(bad), (e: any) => e.code === 'bad_endpoint', String(bad));
  }
});

test('the allowlist holds nothing that belongs to the computer’s own user', () => {
  const id = crypto.randomUUID();
  for (const [m, p] of [
    ['GET', '/api/admin/devices'], ['POST', '/api/admin/pairing'], ['POST', '/api/admin/shutdown'], ['PATCH', '/api/settings'], ['POST', '/api/agents/codex/update'], ['POST', '/api/agents/codex/remote-on'],
    ['POST', '/api/apps/claude-desktop/restart'], ['POST', '/api/ws/profiles'], ['PATCH', `/api/ws/profiles/${id}`], ['DELETE', `/api/ws/profiles/${id}`], ['PUT', `/api/ws/profiles/${id}/key`],
    ['POST', `/api/ws/profiles/${id}/login`], ['PATCH', '/api/ws/policy'], ['POST', '/api/ws/import'], ['GET', '/api/ws/audit'], ['GET', '/api/hosts'], ['POST', '/api/hosts/probe'],
    ['GET', `/api/hosts/${id}/api/ws/bootstrap`], ['POST', '/api/ws/bridge/permission'], ['POST', '/api/push/subscribe'], ['POST', '/api/pair'], ['PATCH', `/api/ws/projects/${id}`], ['DELETE', `/api/ws/projects/${id}`],
    ['GET', '/api/ws/backups'], ['POST', '/api/ws/backups'], ['POST', '/api/ws/backups/upload'], ['GET', '/api/ws/backups/x.backup'], ['POST', '/api/ws/backups/x.backup/restore'], ['PATCH', '/api/ws/settings'],
    ['GET', '/api/ws/conversations/../policy'], ['POST', `/api/ws/conversations/${id}/messages/`],
  ]) assert.equal(remoteOp(m, p), undefined, `${m} ${p}`);
  assert.equal(remoteOp('GET', `/api/ws/conversations/${id}/messages/${id}/prompt`)?.action, 'prompt.read');
  assert.equal(remoteOp('POST', `/api/ws/conversations/${id}/messages/${id}/answer`)?.write, true);
  assert.ok(REMOTE_OPS.every((o) => o.pattern.source.startsWith('^') && o.pattern.source.endsWith('$')));
});

test('identity: stable over restarts and renames, and can’t be faked or replayed', async () => {
  const id = A.ws.identity.id;
  const nonce = 'n'.repeat(24);
  const info = await A.ws.identity.answer(nonce);
  assert.equal(identityProblem(info, nonce), undefined);
  assert.match(identityProblem(info, 'm'.repeat(24))!, /not made for this request/);
  assert.match(identityProblem({ ...info, installationId: crypto.randomUUID() }, nonce)!, /could not prove/);
  assert.match(identityProblem({ ...info, publicKey: (await B.ws.identity.answer(nonce)).publicKey }, nonce)!, /could not prove/);
  assert.match(fingerprint(info.publicKey), /^([0-9A-F]{4} ){7}[0-9A-F]{4}$/);
  await A.stop();
  await A.start();
  assert.equal(A.ws.identity.id, id);
  assert.equal((await A.ws.identity.answer(nonce)).publicKey, info.publicKey);
  assert.equal((await A.api('GET', '/api/ws/bootstrap')).json.host.id, id);
  // Anyone may ask who this is, but learns nothing else.
  const open = await request(A.phone, 'GET', `/api/host/identity?nonce=${nonce}`);
  assert.deepEqual(Object.keys(open.json).sort(), ['installationId', 'minProtocolVersion', 'name', 'nonce', 'product', 'protocolVersion', 'publicKey', 'signature', 'version']);
  assert.equal((await request(A.phone, 'GET', '/api/ws/bootstrap')).status, 401);
});

// ---------------------------------------------------------------- pairing

test('pairing: who answers is confirmed first; wrong, expired and used codes fail; a computer can’t add itself', async () => {
  const probe = (await A.api('POST', '/api/hosts/probe', { endpoint: endpoint() })).json;
  assert.equal(probe.name, 'Tower');
  assert.equal(probe.known, false);
  assert.equal(probe.fingerprint, (await B.api('GET', '/api/hosts')).json.fingerprint, 'the same on both screens');
  bId = probe.hostId;
  assert.equal(bId, B.ws.identity.id);
  const add = (o: object) => A.api('POST', '/api/hosts', { endpoint: endpoint(), hostId: probe.hostId, fingerprint: probe.fingerprint, ...o });

  const self = await A.api('POST', '/api/hosts/probe', { endpoint: `http://127.0.0.1:${A.phone}` });
  assert.deepEqual([self.status, self.json.code], [409, 'self']);
  const direct = await request(A.phone, 'POST', '/api/pair', { headers: H, body: { code: await A.code(), name: 'me', kind: 'desktop', installationId: A.ws.identity.id } });
  assert.deepEqual([direct.status, direct.json.code], [409, 'self'], 'the asked side checks it too');

  const code = await B.code();
  assert.equal((await add({ code: code === '000000' ? '000001' : '000000' })).json.code, 'bad_code');
  assert.equal((await add({ code: 'abc' })).json.code, 'bad_code');
  assert.equal((await add({ code, fingerprint: '0000' })).json.code, 'identity_changed');
  (B.pairing as any).code.expiresAt = Date.now() - 1;
  assert.equal((await add({ code })).json.code, 'bad_code', 'expired');
  assert.equal((await A.api('GET', '/api/hosts')).json.hosts.length, 1, 'nothing was added');
  assert.equal((await A.api('POST', '/api/hosts/probe', { endpoint: 'http://127.0.0.1:1' })).json.code, 'unreachable');

  const fresh = await B.code();
  const ok = await add({ code: fresh });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.displayName, 'Tower');
  assert.equal((await add({ code: fresh })).json.code, 'bad_code', 'a code works once');
  const h = await online();
  assert.equal(h.appVersion, '0.7.0');
  assert.ok(h.platform && h.capabilities.includes('workspace'));
  const device = B.store.data.devices[0];
  assert.deepEqual([device.kind, device.name, device.installationId], ['desktop', 'Laptop', A.ws.identity.id]);
  const audit = (await B.api('GET', '/api/ws/audit')).json.entries.filter((e: any) => e.action === 'device.pair');
  assert.deepEqual(audit.filter((e: any) => e.outcome === 'ok').map((e: any) => [e.actorName, e.actorKind]), [['Laptop', 'desktop']]);
  assert.ok(audit.some((e: any) => /^refused/.test(e.outcome)), 'wrong codes are recorded too');
  assert.ok(!JSON.stringify(audit).includes(fresh));
});

test('the token stays in A’s sealed store: not in its database, its answers or its log', async () => {
  const row = A.ws.repo.getHost(bId)!;
  const token = (await A.ws.secrets.get(row.credentialRef))!;
  assert.ok(token.length > 30);
  A.ws.repo.db.exec('pragma wal_checkpoint(truncate)');
  for (const f of fs.readdirSync(path.join(A.dir, 'data'), { recursive: true }) as string[]) {
    const p = path.join(A.dir, 'data', f);
    if (fs.statSync(p).isFile()) assert.ok(!fs.readFileSync(p).includes(token), f);
  }
  const seen = JSON.stringify([(await A.api('GET', '/api/hosts')).json, (await A.api('GET', '/api/ws/bootstrap')).json]) + A.log.lines.join('\n');
  assert.ok(!seen.includes(token) && !seen.includes(row.credentialRef!));
  assert.ok(!fs.readFileSync(path.join(B.dir, 'state.json'), 'utf8').includes(token), 'B keeps only a hash');
});

test('pairing the same computer again renews its access instead of adding a second host', async () => {
  const before = await A.ws.secrets.get(A.ws.repo.getHost(bId)!.credentialRef);
  const p = (await A.api('POST', '/api/hosts/probe', { endpoint: endpoint() })).json;
  assert.equal(p.known, true);
  const r = await A.api('POST', '/api/hosts', { endpoint: endpoint(), hostId: p.hostId, fingerprint: p.fingerprint, code: await B.code() });
  assert.equal(r.status, 200, r.text);
  await online();
  assert.equal((await A.api('GET', '/api/hosts')).json.hosts.length, 2);
  assert.equal(B.store.data.devices.length, 1);
  assert.equal((await B.remote(before!, 'GET', '/api/whoami')).status, 401, 'the earlier token is gone');
  assert.equal((await A.api('PATCH', `/api/hosts/${bId}`, { displayName: 'Tower upstairs' })).json.displayName, 'Tower upstairs');
  assert.equal(B.ws.identity.name, 'Tower', 'a name given here changes nothing there');
});

// ---------------------------------------------------------------- working on the other host

test('a conversation runs on B: its profiles, its files, its history; A shows it live', async () => {
  const boot = (await onB('GET', '/api/ws/bootstrap')).json;
  assert.equal(boot.host.id, bId);
  assert.equal(boot.admin, false, 'A is not an administrator there');
  assert.equal(boot.hosts, undefined, 'and is not told about B’s own hosts');
  const agy = boot.profiles.find((p: any) => p.providerId === 'antigravity');
  assert.equal(agy.id, (await profileOn(B, 'antigravity')).id);
  assert.deepEqual((await onB('GET', '/api/folders')).json.map((f: any) => f.path), [B.project]);

  const tab = listen(A.admin);
  await until('the stream', () => tab.events.length > 0);
  const c = (await onB('POST', '/api/ws/conversations', { profileId: agy.id, title: 'On the tower' })).json;
  const sent = await onB('POST', `/api/ws/conversations/${c.id}/messages`, { text: 'Hi' });
  assert.equal(sent.status, 200, sent.text);
  const done = await finished(c.id);
  assert.equal(textOf(done.messages.at(-1)), 'Hello from **Antigravity** 你好 👋');
  const live = tab.remote(bId).filter((e) => e.conversationId === c.id);
  assert.equal(live.filter((e) => e.type === 'message.delta').map((e) => e.text).join(''), 'Hello from **Antigravity** 你好 👋');
  tab.close();
  // It belongs to B alone.
  assert.equal(A.ws.repo.getConversation(c.id), undefined);
  assert.equal((await A.api('GET', `/api/ws/conversations/${c.id}`)).status, 404);
  assert.equal((await B.api('GET', `/api/ws/conversations/${c.id}`)).json.conversation.title, 'On the tower');
  assert.equal((await onB('GET', `/api/ws/conversations/${c.id}/export`)).text.startsWith('# On the tower'), true);
});

test('approvals: asked on B, answered from A, carried out on B once; the second answer is refused', async () => {
  const agy = await profileOn(B, 'antigravity');
  const c = await onB('POST', '/api/ws/conversations', { profileId: agy.id, mode: 'agent', workingDir: B.project });
  assert.equal(c.status, 200, c.text);
  await onB('POST', `/api/ws/conversations/${c.json.id}/messages`, { text: 'run' });
  const perm = await waitingFor(c.json.id);
  const p = `/api/ws/conversations/${c.json.id}/permissions/${encodeURIComponent(perm.id)}`;
  // Two clients at the same moment: A's browser and B's own.
  const both = await Promise.all([onB('POST', p, { decision: 'allow' }), B.api('POST', p, { decision: 'allow' })]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  assert.equal(both.find((r) => r.status === 409)!.json.code, 'already_answered');
  await finished(c.json.id);
  assert.equal(fs.readFileSync(path.join(B.project, 'ran.txt'), 'utf8'), 'ran\n', 'ran once, on B');
  assert.ok(!fs.existsSync(path.join(A.project, 'ran.txt')));
  const diff = (await onB('GET', `/api/ws/conversations/${c.json.id}/diff`)).json;
  assert.match(diff.diff, /ran\.txt/);
  fs.rmSync(path.join(B.project, 'ran.txt'));
  const audit = (await B.api('GET', '/api/ws/audit')).json.entries;
  const actions = audit.filter((x: any) => x.actorName === 'Laptop').map((x: any) => x.action);
  assert.ok(actions.includes('conversation.create') && actions.includes('message.send') && actions.includes('permission.answer'));
});

test('files, editing, answering again and putting files back work on B from A, and B writes down who did it', async () => {
  const codex = await profileOn(B, 'codex');
  const c = (await onB('POST', '/api/ws/conversations', { profileId: codex.id, mode: 'agent', workingDir: B.project })).json;
  const up = await request(A.admin, 'POST', `/api/hosts/${bId}/api/ws/attachments?name=notes.txt&conversationId=${c.id}`, { headers: { 'X-Agent-Client': 'test', 'X-Request-Id': crypto.randomUUID(), 'Content-Type': 'text/plain' }, raw: Buffer.from('from A') });
  assert.equal(up.status, 200, up.text);
  assert.equal((await onB('GET', `/api/ws/attachments/${up.json.id}`)).text, 'from A');
  const before = fs.readFileSync(path.join(B.project, 'README.md'), 'utf8');
  const sent = await onB('POST', `/api/ws/conversations/${c.id}/messages`, { text: 'rework', attachmentIds: [up.json.id] });
  assert.equal(sent.status, 200, sent.text);
  const done = await finished(c.id);
  const change = done.messages.at(-1).content.find((b: any) => b.type === 'files');
  const look = (await onB('GET', `/api/ws/conversations/${c.id}/files/${change.id}?since=1`)).json;
  const undo = await onB('POST', `/api/ws/conversations/${c.id}/files/${change.id}/undo`, { files: look.files, since: true });
  assert.equal(undo.status, 200, undo.text);
  assert.equal(fs.readFileSync(path.join(B.project, 'README.md'), 'utf8'), before);
  assert.equal((await onB('POST', `/api/ws/conversations/${c.id}/messages/${done.messages[0].id}/edit`, { text: 'history' })).status, 200);
  const edited = await finished(c.id);
  assert.equal(textOf(edited.messages.at(-1)), 'I know: history');
  assert.equal((await onB('POST', `/api/ws/conversations/${c.id}/messages/${edited.messages.at(-1).id}/regenerate`)).status, 200);
  await finished(c.id);
  assert.equal((await onB('GET', `/api/ws/conversations/${c.id}/messages/${edited.messages[0].id}/versions`)).json.versions.length, 1);
  const actions = (await B.api('GET', '/api/ws/audit')).json.entries.filter((x: any) => x.actorName === 'Laptop').map((x: any) => x.action);
  for (const a of ['attachment.add', 'files.undo', 'message.edit', 'message.regenerate']) assert.ok(actions.includes(a), a);
});

test('a question of Codex on B is answered from A', async () => {
  const codex = await profileOn(B, 'codex');
  const c = (await onB('POST', '/api/ws/conversations', { profileId: codex.id })).json;
  await onB('POST', `/api/ws/conversations/${c.id}/messages`, { text: 'a quiz' });
  const q = await until('the question', async () => (await onB('GET', `/api/ws/conversations/${c.id}`)).json.messages.at(-1).content.find((b: any) => b.type === 'question'));
  assert.equal((await onB('POST', `/api/ws/conversations/${c.id}/questions/${q.id}`, { answers: [['Blue']] })).status, 200);
  const done = await finished(c.id);
  assert.match(textOf(done.messages.at(-1)), /heard: Blue/);
  assert.equal(done.messages.at(-1).content.find((b: any) => b.type === 'question').by, 'Laptop');
  assert.ok((await B.api('GET', '/api/ws/audit')).json.entries.some((x: any) => x.actorName === 'Laptop' && x.action === 'question.answer'));
});

test('stop, steering and folders: B’s own rules apply to a remote computer', async () => {
  process.env.FAKE_AGY_SLOW = '60';
  const agy = await profileOn(B, 'antigravity');
  const c = (await onB('POST', '/api/ws/conversations', { profileId: agy.id })).json;
  const sent = (await onB('POST', `/api/ws/conversations/${c.id}/messages`, { text: 'slow' })).json;
  await until('text', async () => textOf((await onB('GET', `/api/ws/conversations/${c.id}`)).json.messages.at(-1)).includes('part 2'));
  assert.equal((await onB('POST', `/api/ws/conversations/${c.id}/messages`, { text: 'again' })).json.code, 'busy');
  assert.equal((await onB('POST', `/api/ws/conversations/${c.id}/interrupt`, { messageId: crypto.randomUUID() })).json.ok, false);
  assert.equal((await onB('POST', `/api/ws/conversations/${c.id}/interrupt`, { messageId: sent.assistantMessage.id })).json.ok, true);
  assert.equal((await finished(c.id)).messages.at(-1).status, 'interrupted');

  const steer = onB('POST', `/api/ws/conversations/${c.id}/messages`, { text: 'slow' });
  await steer;
  await until('text', async () => textOf((await onB('GET', `/api/ws/conversations/${c.id}`)).json.messages.at(-1)).includes('part 1'));
  assert.equal((await onB('POST', `/api/ws/conversations/${c.id}/steer`, { text: 'use tabs' })).status, 200);
  assert.match(textOf((await finished(c.id)).messages.findLast((m: any) => m.role === 'assistant')), /noted: use tabs/);
  delete process.env.FAKE_AGY_SLOW;

  const elsewhere = path.join(B.dir, 'elsewhere');
  fs.mkdirSync(elsewhere, { recursive: true });
  const r = await onB('POST', '/api/ws/conversations', { profileId: agy.id, mode: 'agent', workingDir: elsewhere });
  assert.equal(r.json.code, 'bad_folder', 'only folders B already knows');
  assert.equal((await onB('POST', '/api/ws/projects', { path: elsewhere })).json.code, 'folders_off');
  assert.equal((await onB('POST', '/api/ws/projects', { path: 'Z:\\nowhere' })).json.code, 'folders_off', 'and doesn’t say what exists there');
  await onB('POST', '/api/launch', { agent: 'codex', cwd: B.project });
  assert.deepEqual((B.launched[0] as any)[1], { by: 'Laptop', admin: false, dryRun: false }, 'started as a paired device, not as the PC');
});

test('a new folder on B can be added from A once B allows it: never by A’s phones, and B’s blocked folders stay blocked', async () => {
  const laptop = (await B.api('GET', '/api/admin/devices')).json.find((d: any) => d.kind === 'desktop');
  assert.equal(laptop.folders, false);
  const fresh = path.join(B.dir, 'fresh');
  fs.mkdirSync(fresh);
  const add = (p: string) => onB('POST', '/api/ws/projects', { path: p });
  assert.equal((await onB('PATCH', `/api/admin/devices/${laptop.id}`, { folders: true })).status, 403, 'A can’t allow it to itself');
  assert.equal((await add(fresh)).status, 403);
  assert.equal((await B.api('PATCH', `/api/admin/devices/${laptop.id}`, { folders: true })).json.folders, true);

  const pair = await request(A.phone, 'POST', '/api/pair', { headers: H, body: { code: await A.code(), name: 'iPhone' } });
  await A.api('PATCH', `/api/admin/devices/${pair.json.device.id}`, { hosts: true });
  assert.equal((await A.api('PATCH', `/api/admin/devices/${pair.json.device.id}`, { folders: true })).status, 400, 'nothing a phone can be allowed');
  assert.equal((await A.remote(pair.json.token, 'POST', `/api/hosts/${bId}/api/ws/projects`, { path: fresh })).json.code, 'folders_off');
  await A.api('DELETE', `/api/admin/devices/${pair.json.device.id}`);

  assert.equal((await add(path.join(B.dir, 'data', 'workspace'))).json.code, 'bad_folder', 'Agent Monitor’s own data');
  assert.equal((await add(process.env.SystemRoot ?? 'C:\\Windows')).json.code, 'bad_folder');
  const made = await add(fresh);
  assert.equal(made.status, 200, made.text);
  const agy = await profileOn(B, 'antigravity');
  assert.equal((await onB('POST', '/api/ws/conversations', { profileId: agy.id, mode: 'agent', workingDir: made.json.path })).status, 200, 'now B knows it');
  assert.ok((await B.api('GET', '/api/ws/audit')).json.entries.some((x: any) => x.actorName === 'Laptop' && x.action === 'project.add'));
  assert.equal((await B.api('PATCH', `/api/admin/devices/${laptop.id}`, { folders: false })).json.folders, false);
  fs.mkdirSync(path.join(B.dir, 'later'));
  assert.equal((await add(path.join(B.dir, 'later'))).json.code, 'folders_off');
});

test('an approval on B is pushed by A as well, unless it was answered at once', async () => {
  A.pushes.length = 0;
  const agy = await profileOn(B, 'antigravity');
  const c = (await B.api('POST', '/api/ws/conversations', { profileId: agy.id, mode: 'agent', workingDir: B.project, title: 'On the tower' })).json;
  await B.api('POST', `/api/ws/conversations/${c.id}/messages`, { text: 'run' });
  const perm = await waitingFor(c.id);
  const push = await until('the push', () => A.pushes[0]);
  assert.deepEqual(push, {
    kind: 'host',
    title: { list: ['Approval needed', { name: A.ws.repo.getHost(bId)!.displayName }] },
    body: { list: [{ action: perm.title }, { name: 'On the tower' }] },
    tag: `host:${bId}:${c.id}`,
    url: `/#h=${bId}&c=${c.id}`,
  });
  await B.api('POST', `/api/ws/conversations/${c.id}/permissions/${encodeURIComponent(perm.id)}`, { decision: 'deny' });
  await finished(c.id);

  A.pushes.length = 0;
  await B.api('POST', `/api/ws/conversations/${c.id}/messages`, { text: 'run' });
  const quick = await waitingFor(c.id);
  await B.api('POST', `/api/ws/conversations/${c.id}/permissions/${encodeURIComponent(quick.id)}`, { decision: 'deny' });
  await finished(c.id);
  await sleep(FAST.hold * 3);
  assert.equal(A.pushes.length, 0, 'whoever answered didn’t need a phone');
  assert.ok(B.pushes.every((p) => p.kind !== 'host'), 'B pushes only its own');
});

test('administration stays on B, also for someone who has the token and skips A', async () => {
  const token = (await A.ws.secrets.get(A.ws.repo.getHost(bId)!.credentialRef))!;
  const p = await profileOn(B, 'codex');
  const forbidden: [string, string, unknown?][] = [
    ['POST', '/api/ws/profiles', { providerId: 'openai-api', displayName: 'x' }], ['PATCH', `/api/ws/profiles/${p.id}`, { settings: { apiEnabled: true }, confirm: true, admin: true }], ['PUT', `/api/ws/profiles/${p.id}/key`, { key: 'sk-12345678' }],
    ['POST', `/api/ws/profiles/${p.id}/login`], ['PATCH', '/api/ws/policy', {}], ['GET', '/api/ws/audit'], ['GET', '/api/admin/devices'], ['POST', '/api/admin/pairing'], ['POST', '/api/admin/shutdown'], ['PATCH', '/api/settings', { keepAwake: 'always' }], ['POST', '/api/language', { language: 'zh-TW' }],
    ['POST', '/api/agents/codex/update'], ['POST', '/api/apps/claude-desktop/restart'], ['GET', '/api/ws/backups'], ['POST', '/api/ws/backups', {}], ['PATCH', '/api/ws/settings', { keepFiles: false }], ['GET', '/api/hosts'], ['POST', '/api/hosts/probe', { endpoint: endpoint() }], ['GET', '/api/events'],
  ];
  for (const [m, path, body] of forbidden) {
    const direct = await B.remote(token, m, path, body ?? {}, { 'X-Admin': '1', 'X-Request-Id': crypto.randomUUID() });
    assert.ok([403, 404].includes(direct.status), `direct ${m} ${path}: ${direct.status}`);
    const via = await onB(m, path, m === 'GET' ? undefined : (body ?? {}));
    assert.ok([403, 404].includes(via.status), `via A ${m} ${path}: ${via.status}`);
  }
  assert.equal((await B.remote(token, 'POST', '/api/ws/conversations', {})).json.code, 'request_id_required');
  assert.equal((await onB('GET', '/api/ws/conversations/%2e%2e/policy')).status, 403);
  assert.equal(B.store.data.settings.keepAwake !== 'always', true);
});

test('no chains: B does not pass a paired computer on to its own hosts', async () => {
  // B is paired with A too, so B has a host it could forward to.
  const p = (await B.api('POST', '/api/hosts/probe', { endpoint: `http://127.0.0.1:${A.phone}` })).json;
  assert.equal((await B.api('POST', '/api/hosts', { ...p, code: await A.code() })).status, 200);
  const token = (await A.ws.secrets.get(A.ws.repo.getHost(bId)!.credentialRef))!;
  const chain = `/api/hosts/${A.ws.identity.id}/api/ws/bootstrap`;
  await until('B to reach A', async () => (await B.api('GET', chain)).status === 200);
  assert.equal((await B.remote(token, 'GET', chain)).json.code, 'not_remote');
  assert.equal((await onB('GET', chain)).json.code, 'not_remote');
  // Nor do B's events about its hosts reach A.
  const tab = listen(A.admin);
  await until('the stream', () => tab.events.length > 0);
  await B.api('PATCH', `/api/hosts/${A.ws.identity.id}`, { displayName: 'Laptop downstairs' });
  await B.api('POST', '/api/ws/conversations', { title: 'marker' });
  await until('the marker', () => tab.remote(bId).some((e) => e.conversation?.title === 'marker'));
  assert.ok(!tab.remote(bId).some((e) => /^(remote|hosts)/.test(e.type)));
  tab.close();
  assert.equal((await B.api('DELETE', `/api/hosts/${A.ws.identity.id}`)).json.revokedThere, true);
  assert.equal(A.store.data.devices.length, 0, 'removing a host gives its access back');
});

test('phones reach other hosts through A only when that is turned on for them', async () => {
  const pair = await request(A.phone, 'POST', '/api/pair', { headers: H, body: { code: await A.code(), name: 'iPhone' } });
  const phone = (m: string, p: string, body?: unknown) => A.remote(pair.json.token, m, p, body);
  const tab = listen(A.phone, { Authorization: `Bearer ${pair.json.token}` });
  await until('the stream', () => tab.events.length > 0);
  assert.equal((await phone('GET', '/api/hosts')).json.code, 'no_hosts');
  assert.equal((await phone('GET', `/api/hosts/${bId}/api/ws/bootstrap`)).status, 403);
  assert.equal((await phone('GET', '/api/ws/bootstrap')).json.hosts, undefined);
  await B.api('POST', '/api/ws/conversations', { title: 'unseen' });
  await sleep(200);
  assert.ok(!tab.events.some((e) => e.type === 'remote'));

  assert.equal((await A.api('PATCH', `/api/admin/devices/${pair.json.device.id}`, { hosts: true })).json.hosts, true);
  await until('the phone’s stream to end', () => tab.ended());
  assert.equal((await phone('GET', '/api/hosts')).json.hosts.length, 2);
  const c = await phone('POST', `/api/hosts/${bId}/api/ws/conversations`, { title: 'From the phone' });
  assert.equal(c.status, 200);
  assert.equal((await phone('DELETE', `/api/hosts/${bId}`)).status, 404, 'managing hosts stays on the PC');
  assert.equal((await phone('POST', '/api/hosts/probe', { endpoint: endpoint() })).status, 404);
  assert.ok((await B.api('GET', '/api/ws/audit')).json.entries.some((x: any) => x.actorName === 'iPhone via Laptop' && x.action === 'conversation.create'));
  await A.api('DELETE', `/api/admin/devices/${pair.json.device.id}`);
});

test('moving a conversation to B: the user sees the text, confirms, and only that text goes; the original stays on A', async () => {
  const mine = await profileOn(A, 'antigravity');
  const c = (await A.api('POST', '/api/ws/conversations', { profileId: mine.id, title: '整理專案', mode: 'agent', workingDir: A.project })).json;
  const secret = 'sk-' + 'a1b2c3d4'.repeat(5);
  await A.api('POST', `/api/ws/conversations/${c.id}/messages`, { text: `不能修改資料庫，也不要使用付費功能。 key ${secret}` });
  await finished(c.id, (m, p) => A.api(m, p));
  await A.api('POST', `/api/ws/conversations/${c.id}/pins`, { text: '用繁體中文回答' });
  fs.writeFileSync(path.join(A.project, 'uncommitted.txt'), 'only on A');
  const count = async () => (await onB('GET', '/api/ws/conversations')).json.conversations.length;
  const before = await count();
  const p = (await A.api('POST', `/api/ws/conversations/${c.id}/transfer/preview`, { strategy: 'checkpoint' })).json;
  assert.match(p.text, /不能修改資料庫，也不要使用付費功能。/);
  assert.ok(!p.text.includes(secret), 'keys are blanked out');
  assert.deepEqual(p.pins, ['用繁體中文回答']);
  assert.ok(p.warnings.some((w: string) => /uncommitted changes/.test(w)));

  const there = await profileOn(B, 'antigravity');
  const body = { title: p.title, text: `${p.text}\nEDITED`, pins: p.pins, strategy: p.strategy, fromHost: 'Laptop', profileId: there.id, mode: 'agent', workingDir: B.project };
  assert.equal((await onB('POST', '/api/ws/conversations/transfer', body)).json.code, 'needs_confirm');
  assert.equal((await onB('POST', '/api/ws/conversations/transfer', { ...body, confirm: true, workingDir: A.project })).json.code, 'bad_folder', 'the folder has to be one of B’s own');
  assert.equal((await onB('POST', '/api/ws/conversations/transfer', { ...body, confirm: true, profileId: mine.id })).json.code, 'bad_profile');
  assert.equal(await count(), before, 'nothing was created so far');
  const moved = await onB('POST', '/api/ws/conversations/transfer', { ...body, confirm: true });
  assert.equal(moved.status, 200, moved.text);
  const view = (await onB('GET', `/api/ws/conversations/${moved.json.id}`)).json;
  assert.deepEqual([view.conversation.source, view.pins.map((x: any) => x.text), view.messages[0].content[0].type], ['handoff:Laptop', ['用繁體中文回答'], 'handoff']);
  await onB('POST', `/api/ws/conversations/${moved.json.id}/messages`, { text: 'hi' });
  await finished(moved.json.id);
  await onB('POST', `/api/ws/conversations/${moved.json.id}/messages`, { text: 'recall' });
  const answer = textOf((await finished(moved.json.id)).messages.at(-1));
  assert.match(answer, /EDITED/, 'the first message carries the reviewed text');
  assert.ok(!fs.existsSync(path.join(B.project, 'uncommitted.txt')));
  const original = (await A.api('GET', `/api/ws/conversations/${c.id}`)).json;
  assert.equal(original.messages.length, 2, 'unchanged');
  fs.rmSync(path.join(A.project, 'uncommitted.txt'));
});

test('files of a conversation go along when the user picks them, and reach the model with the text', async () => {
  const mine = await profileOn(A, 'codex');
  const c = (await A.api('POST', '/api/ws/conversations', { profileId: mine.id, title: 'With files' })).json;
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const put = async (base: string, name: string, type: string, raw: Buffer) => {
    const r = await request(A.admin, 'POST', `${base}/api/ws/attachments?name=${name}`, { headers: { 'X-Agent-Client': 'test', 'X-Request-Id': crypto.randomUUID(), 'Content-Type': type }, raw });
    assert.equal(r.status, 200, r.text);
    return r.json.id as string;
  };
  const [notes, dot] = [await put('', 'notes.txt', 'text/plain', Buffer.from('REMEMBER THE MILK')), await put('', 'dot.png', 'image/png', png)];
  await A.api('POST', `/api/ws/conversations/${c.id}/messages`, { text: 'Look at these', attachmentIds: [notes, dot] });
  await finished(c.id, (m, p) => A.api(m, p));
  const pv = (await A.api('POST', `/api/ws/conversations/${c.id}/transfer/preview`, {})).json;
  assert.deepEqual(pv.files.map((f: any) => [f.name, f.mime, f.size]).sort(), [['dot.png', 'image/png', png.length], ['notes.txt', 'text/plain', 17]]);

  // What the page does: it takes each picked file from A and gives it to B, then starts the conversation there.
  const there = await profileOn(B, 'codex');
  const attachmentIds = [];
  for (const f of pv.files) attachmentIds.push(await put(`/api/hosts/${bId}`, f.name, f.mime, (await request(A.admin, 'GET', `/api/ws/attachments/${f.id}`, { headers: H })).raw));
  const body = { title: pv.title, text: pv.text, pins: [], strategy: pv.strategy, fromHost: 'Laptop', profileId: there.id, mode: 'chat', confirm: true };
  assert.equal((await onB('POST', '/api/ws/conversations/transfer', { ...body, attachmentIds: [crypto.randomUUID()] })).json.code, 'bad_attachment');
  const moved = await onB('POST', '/api/ws/conversations/transfer', { ...body, attachmentIds });
  assert.equal(moved.status, 200, moved.text);
  const event = (await onB('GET', `/api/ws/conversations/${moved.json.id}`)).json.messages[0];
  assert.deepEqual(event.content.map((b: any) => b.type).sort(), ['attachment', 'handoff', 'image']);
  assert.match(event.content[0].note, /The files below go with it/);
  await onB('POST', `/api/ws/conversations/${moved.json.id}/messages`, { text: 'how many pictures' });
  assert.equal(textOf((await finished(moved.json.id)).messages.at(-1)), '1 pictures');
  await onB('POST', `/api/ws/conversations/${moved.json.id}/messages`, { text: 'how many pictures' });
  assert.equal(textOf((await finished(moved.json.id)).messages.at(-1)), '0 pictures', 'only once');
});

// ---------------------------------------------------------------- broken connections

test('a change arrives once: repeated ids, a lost answer, and a request that never got there', async () => {
  const agy = await profileOn(B, 'antigravity');
  const c = (await onB('POST', '/api/ws/conversations', { profileId: agy.id })).json;
  const p = `/api/ws/conversations/${c.id}/messages`;
  const users = () => B.ws.repo.listMessages(c.id).filter((m) => m.role === 'user').map((m) => textOf(m));
  const rid = { 'X-Request-Id': crypto.randomUUID() };
  const [one, two] = await Promise.all([onB('POST', p, { text: 'one' }, rid), onB('POST', p, { text: 'one' }, rid)]);
  assert.deepEqual([one.status, two.status], [200, 200]);
  assert.equal(one.json.userMessage.id, two.json.userMessage.id);
  await finished(c.id);
  assert.equal((await onB('POST', p, { text: 'one' }, rid)).json.userMessage.id, one.json.userMessage.id, 'also later');
  assert.equal((await onB('POST', `/api/ws/conversations/${c.id}/retry`, {}, rid)).json.code, 'request_id_reused');
  assert.deepEqual(users(), ['one']);

  // The message arrives, the connection breaks before the answer: A asks B what happened instead of sending again.
  wire.loseAnswerTo = /^POST .*\/messages$/;
  const lost = await onB('POST', p, { text: 'two' });
  assert.equal(lost.status, 200, lost.text);
  assert.equal(textOf(lost.json.userMessage), 'two');
  await finished(c.id);
  assert.deepEqual(users(), ['one', 'two']);
  assert.equal(wire.seen.filter((x) => x.endsWith(`${c.id}/messages`)).length, 4, 'three times by the test, once for the lost one');

  // Asked about before it arrived: from then on it is refused, so "not received" can be trusted.
  const late = crypto.randomUUID();
  assert.deepEqual((await onB('POST', `/api/ws/requests/${late}/settle`)).json, { state: 'not_received' });
  assert.equal((await onB('POST', p, { text: 'three' }, { 'X-Request-Id': late })).json.code, 'expired_request');
  assert.deepEqual(users(), ['one', 'two']);
});

test('the network goes away mid-reply: B keeps working, A says offline, and shows everything once it is back', async () => {
  process.env.FAKE_AGY_SLOW = '25';
  const agy = await profileOn(B, 'antigravity');
  const c = (await onB('POST', '/api/ws/conversations', { profileId: agy.id })).json;
  const tab = listen(A.admin);
  await onB('POST', `/api/ws/conversations/${c.id}/messages`, { text: 'slow' });
  await until('live text', () => tab.remote(bId).filter((e) => e.type === 'message.delta').length > 5);
  wire.cut();
  const off = await until('offline', async () => ((await hostB()).status !== 'online' ? hostB() : undefined));
  assert.equal(off.status, 'offline');
  assert.ok(off.lastSeenAt > 0 && off.problem);
  const refused = await onB('POST', `/api/ws/conversations/${c.id}/interrupt`);
  assert.deepEqual([refused.status, refused.json.code], [503, 'host_offline']);
  await until('B to finish on its own', () => !B.ws.engine.isRunning(c.id));
  wire.mend();
  await online();
  await until('the missed events', () => tab.remote(bId).some((e) => e.type === 'message.updated' && e.message.status === 'complete' && e.conversationId === c.id));
  const text = tab.remote(bId).filter((e) => e.type === 'message.delta' && e.conversationId === c.id).map((e) => e.text).join('');
  assert.match(text, /^part 1 part 2 .*part 59 part 60 $/, 'nothing missing, nothing twice');
  assert.ok(!tab.events.some((e) => e.type === 'remote.reset'));
  tab.close();
  delete process.env.FAKE_AGY_SLOW;
});

test('B restarts: A reconnects, is told to load again, and the pairing and conversations are still there', async () => {
  const tab = listen(A.admin);
  await until('the stream', () => tab.events.length > 0);
  const before = (await onB('GET', '/api/ws/conversations')).json.conversations.length;
  await B.stop();
  await until('offline', async () => (await hostB()).status !== 'online');
  await B.start();
  await online();
  await until('the reset', () => tab.events.some((e) => e.type === 'remote.reset' && e.hostId === bId));
  assert.equal((await onB('GET', '/api/ws/conversations')).json.conversations.length, before);
  tab.close();
  // And A restarts: the host is still set up, under the name given to it.
  await A.stop();
  await A.start();
  assert.equal((await online()).displayName, 'Tower upstairs');
  await until('the overview', async () => (await hostB()).overview);
  const o = (await hostB()).overview;
  assert.deepEqual([o.agents[0].name, o.sessions[0].title], ['Codex', 'Terminal on Tower']);
  assert.equal((await A.api('POST', `/api/hosts/${bId}/test`)).json.ok, true);
});

test('another installation at the address gets nothing, not even the token', async () => {
  const C = await new Host('Stranger').start();
  const asked: string[] = [];
  const spy = http.createServer((req, res) => {
    asked.push(`${req.url?.split('?')[0]} ${req.headers.authorization ? 'with token' : ''}`.trim());
    http.get({ host: '127.0.0.1', port: C.phone, path: req.url }, (r) => (res.writeHead(r.statusCode!, r.headers), r.pipe(res)));
  });
  await new Promise<void>((r) => spy.listen(0, '127.0.0.1', r));
  const real = B.phone;
  B.phone = (spy.address() as net.AddressInfo).port; // the address now leads somewhere else
  wire.cut();
  wire.mend();
  const h = await until('the warning', async () => ((await hostB()).status === 'identity_changed' ? hostB() : undefined));
  assert.match(h.problem, /Stranger/);
  assert.deepEqual([...new Set(asked)], ['/api/host/identity']);
  assert.equal((await onB('GET', '/api/ws/bootstrap')).json.code, 'host_identity_changed');
  B.phone = real;
  wire.cut();
  wire.mend();
  await A.api('POST', `/api/hosts/${bId}/reconnect`);
  await online();
  spy.close();
  await C.stop();
});

test('B takes A’s access away: open streams end, nothing works any more; pairing again brings it back', async () => {
  const tab = listen(A.admin);
  const device = (await B.api('GET', '/api/admin/devices')).json.find((d: any) => d.kind === 'desktop');
  assert.equal((await B.api('PATCH', `/api/admin/devices/${device.id}`, { hosts: true })).status, 400);
  assert.equal((await B.api('DELETE', `/api/admin/devices/${device.id}`)).status, 200);
  assert.deepEqual((await B.api('GET', '/api/ws/audit')).json.entries.slice(0, 1).map((e: any) => [e.action, e.actorName]), [['device.remove', 'Laptop']]);
  const h = await until('unauthorized', async () => ((await hostB()).status === 'unauthorized' ? hostB() : undefined), 5000);
  assert.match(h.problem, /Pair it again/);
  const r = await onB('GET', '/api/ws/bootstrap');
  assert.deepEqual([r.status, r.json.code], [409, 'host_unauthorized'], 'not a 401: this browser is still paired with A');
  tab.close();
  const p = (await A.api('POST', '/api/hosts/probe', { endpoint: endpoint() })).json;
  assert.equal((await A.api('POST', '/api/hosts', { ...p, name: undefined, code: await B.code() })).status, 200);
  assert.equal((await online()).displayName, 'Tower upstairs');
});

test('guessing codes: after ten wrong ones even the right code is refused, for computers as for phones', async () => {
  const body = (code: string) => ({ code, name: 'Stranger', kind: 'desktop', installationId: '99999999-9999-4999-8999-999999999999' });
  const right = await B.code();
  const wrong = right === '123456' ? '654321' : '123456';
  let last;
  for (let i = 0; i < 11; i++) last = await request(B.phone, 'POST', '/api/pair', { headers: H, body: body(wrong) });
  assert.match(last!.json.error, /Too many wrong codes/);
  assert.equal((await request(B.phone, 'POST', '/api/pair', { headers: H, body: body(right) })).status, 403);
  assert.ok(!B.store.data.devices.some((d) => d.name === 'Stranger'));
});

test('whether Tailscale is needed here is known, also when the app closes while it is being asked', async () => {
  assert.equal((await A.api('GET', '/api/admin/tailscale')).json.used, true, 'a paired computer is reached through it');
  const C = await new Host('Closing').start();
  const before = (await C.api('GET', '/api/admin/tailscale')).json;
  let go = () => {};
  const asked = new Promise<void>((started) => {
    (C.servers as any).d.tailscale.refresh = async () => {
      started();
      await new Promise<void>((r) => (go = r));
      return { installed: true, running: false };
    };
  });
  const answer = C.api('GET', '/api/admin/tailscale').then((r) => r.status, () => 'connection closed');
  await asked;
  await C.ws.close(); // its database is gone now
  go();
  const status = await answer;
  await C.stop(); // before the checks: left running, it would keep the test from ending
  assert.equal(before.used, false);
  assert.equal(status, 200);
  assert.deepEqual(C.log.lines.filter((l) => l.startsWith('ERROR')), []);
});

test('no errors were logged on either side', () => {
  assert.deepEqual([...A.log.lines, ...B.log.lines].filter((l) => l.startsWith('ERROR')), []);
});
