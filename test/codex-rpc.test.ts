import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { probeCodex } from '../src/agents/codex-rpc.ts';
import { tempDir } from './helpers.ts';

// probeCodex against small stand-ins for `codex app-server`, run with this Node: the JSON-RPC exchange the real
// server has (status notification, initialize, initialized, account/rateLimits/read), and the ways it can fail.

function fakeServer(t: Parameters<typeof tempDir>[0], body: string): string {
  const file = path.join(tempDir(t), 'fake-app-server.mjs');
  fs.writeFileSync(file, body);
  return file;
}

const SERVER = `
import readline from 'node:readline';
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
const seen = [];
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  seen.push(m.method);
  if (m.method === 'initialize') {
    if (!m.params?.clientInfo?.name) return out({ id: m.id, error: { message: 'clientInfo missing' } });
    out({ method: 'remoteControl/status/changed', params: { status: 'connected', serverName: 'PC-1', installationId: 'x' } });
    out({ id: m.id, result: { userAgent: 'fake' } });
  } else if (m.method === 'account/rateLimits/read') {
    if (!seen.includes('initialized')) return out({ id: m.id, error: { message: 'not initialized' } });
    out({ id: m.id, result: { rateLimits: { primary: { usedPercent: 5, windowDurationMins: 300 } } } });
  }
});
`;

test('reads the remote-control status and the rate limits, then hangs up', async (t) => {
  const r = await probeCodex(process.execPath, [fakeServer(t, SERVER)], 10000);
  assert.deepEqual(r, {
    connected: true,
    remoteStatus: 'connected',
    serverName: 'PC-1',
    rateLimits: { rateLimits: { primary: { usedPercent: 5, windowDurationMins: 300 } } },
  });
});

// `codex app-server proxy` passes bytes to the daemon's socket, which speaks WebSocket. Node has no server for it, so the
// stand-in does by hand what is needed: the handshake, masked frames in, and frames out in pieces with a ping between.
const WS_SERVER = `
import crypto from 'node:crypto';
let buf = Buffer.alloc(0), open = false, ponged = false, asked;
const frame = (op, s, fin = true) => {
  const b = Buffer.from(s);
  const size = b.length < 126 ? Buffer.from([b.length]) : Buffer.from([126, b.length >> 8, b.length & 255]);
  return Buffer.concat([Buffer.from([(fin ? 128 : 0) | op]), size, b]);
};
const out = (m) => process.stdout.write(frame(1, JSON.stringify(m)));
const limits = () => ponged && asked && out({ id: asked, result: { rateLimits: { primary: { usedPercent: 5, windowDurationMins: 300 } }, padding: 'é'.repeat(300) } });
const message = (m) => {
  if (m.method === 'initialize') {
    const s = JSON.stringify({ method: 'remoteControl/status/changed', params: { status: 'errored', serverName: 'PC-1' } });
    process.stdout.write(Buffer.concat([frame(1, s.slice(0, 20), false), frame(9, 'hi'), frame(0, s.slice(20))]));
    out({ id: m.id, result: {} });
  } else if (m.method === 'account/rateLimits/read') { asked = m.id; limits(); }
};
process.stdin.on('data', (d) => {
  buf = Buffer.concat([buf, d]);
  if (!open) {
    const end = buf.indexOf('\\r\\n\\r\\n');
    if (end < 0) return;
    const key = /sec-websocket-key: (.+)/i.exec(buf.toString('latin1', 0, end))[1].trim();
    const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    process.stdout.write('HTTP/1.1 101 Switching Protocols\\r\\nupgrade: websocket\\r\\nconnection: upgrade\\r\\nsec-websocket-accept: ' + accept + '\\r\\n\\r\\n');
    open = true;
    buf = buf.subarray(end + 4);
  }
  while (buf.length >= 6) {
    if (!(buf[1] & 128)) process.exit(3); // a client must mask
    let n = buf[1] & 127, at = 2;
    if (n === 126) { n = buf.readUInt16BE(2); at = 4; }
    if (buf.length < at + 4 + n) return;
    const mask = buf.subarray(at, at + 4);
    const body = Buffer.from(buf.subarray(at + 4, at + 4 + n).map((b, i) => b ^ mask[i & 3]));
    const op = buf[0] & 15;
    buf = buf.subarray(at + 4 + n);
    if (op === 10) { ponged = body.toString() === 'hi'; limits(); }
    else message(JSON.parse(body.toString()));
  }
});
`;

test('the shared daemon is asked over WebSocket', async (t) => {
  const r = await probeCodex(process.execPath, [fakeServer(t, WS_SERVER), 'proxy'], 10000);
  assert.equal(r.connected, true, r.error);
  assert.equal(r.remoteStatus, 'errored', 'a message in two frames, with a ping between them');
  assert.equal(r.serverName, 'PC-1');
  assert.equal((r.rateLimits as any).padding.length, 300, 'a longer message, sent after the ping was answered');
});

test('a daemon that takes lines instead of WebSocket is still understood', async (t) => {
  // It answers the handshake with an error line, as a server that expects JSON does.
  const lines = SERVER.replace('const m = JSON.parse(line);', "let m; try { m = JSON.parse(line); } catch { return out({ error: { message: 'not JSON' } }); }");
  const r = await probeCodex(process.execPath, [fakeServer(t, lines), 'proxy'], 10000);
  assert.equal(r.connected, true, r.error);
  assert.equal(r.remoteStatus, 'connected');
});

test('a daemon that never answers is not taken for one that isn’t there', async (t) => {
  const r = await probeCodex(process.execPath, [fakeServer(t, 'setInterval(() => {}, 1000);'), 'proxy'], 1000);
  assert.equal(r.connected, false);
  assert.equal(r.silent, true);
  const none = await probeCodex(process.execPath, [fakeServer(t, "console.error('Error: failed to connect to socket'); process.exit(1);"), 'proxy'], 10000);
  assert.equal(none.silent, undefined);
  assert.match(none.error!, /failed to connect/);
});

test('no daemon to proxy to: the error Codex prints is returned', async (t) => {
  const file = fakeServer(t, `console.error('Error: failed to connect to socket at C:\\\\x.sock'); console.error(''); console.error('Caused by: down'); process.exit(0);`);
  const r = await probeCodex(process.execPath, [file], 10000);
  assert.equal(r.connected, false);
  assert.match(r.error!, /^Error: failed to connect to socket/);
});

test('a server that never answers times out', async (t) => {
  const file = fakeServer(t, 'setInterval(() => {}, 1000);');
  const started = Date.now();
  const r = await probeCodex(process.execPath, [file], 800);
  assert.equal(r.connected, false);
  assert.match(r.error!, /did not start in time/);
  assert.ok(Date.now() - started < 5000);
});

test('a missing program is an error, not a crash', async () => {
  const r = await probeCodex('C:\\no\\such\\codex.exe', ['app-server'], 5000);
  assert.equal(r.connected, false);
  assert.ok(r.error);
});
