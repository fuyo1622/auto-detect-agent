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
