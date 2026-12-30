import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { runInHiddenConsole } from '../src/launch.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-monitor hidden '));
after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
const FAKE = path.join(import.meta.dirname, 'fixtures', 'fake-claude.mjs');

test('a program that only works in a console gets one, in its folder, and its exit code comes back', { skip: process.platform !== 'win32' }, async () => {
  const file = path.join(dir, 'called.json');
  const id = 'c1a0de00-0000-4000-8000-000000000001';
  assert.equal(await runInHiddenConsole(FAKE, ['--desktop', '--resume', id], dir, { ...process.env, FAKE_CLAUDE_DESKTOP: file }), 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { args: ['--desktop', '--resume', id], cwd: dir });
  assert.notEqual(await runInHiddenConsole(path.join(dir, 'missing.exe'), ['--desktop'], dir), 0);
  await assert.rejects(runInHiddenConsole(FAKE, ['a" & calc'], dir), /can’t be passed on/);
  await assert.rejects(runInHiddenConsole(FAKE, ['--desktop'], path.join(dir, 'gone')), /Folder not found/);
});

test('one that waits for an answer is ended', { skip: process.platform !== 'win32' }, async () => {
  const file = path.join(dir, 'waits.mjs');
  fs.writeFileSync(file, 'setInterval(() => {}, 1000);');
  assert.equal(await runInHiddenConsole(file, [], dir, process.env, 1500), 124);
});
