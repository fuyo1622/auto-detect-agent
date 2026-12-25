import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { Config } from '../src/config.ts';
import { closeWindow, openWindow, windowConfig, writeWindowConfig } from '../src/window.ts';
import { tempDir } from './helpers.ts';

const config = (data: string, windowExe: string) => ({ adminPort: 17499, paths: { data, windowExe } }) as Config;

test('the window is told where the agent answers and where to keep its data', (t) => {
  const dir = tempDir(t);
  const exe = path.join(dir, 'AgentMonitorApp.exe');
  const cfg = config(path.join(dir, 'data'), exe);
  writeWindowConfig(cfg);
  assert.equal(fs.existsSync(windowConfig(cfg)), false, 'nothing is written for a window that is not there');
  fs.writeFileSync(exe, 'stand-in');
  writeWindowConfig(cfg);
  assert.deepEqual(JSON.parse(fs.readFileSync(windowConfig(cfg), 'utf8')), {
    url: 'http://127.0.0.1:17499',
    data: path.join(dir, 'data', 'window'),
    agent: '', // from source there is no installed program to start
  });
});

test('without a window, or with one that cannot start, the page opens in the browser', async (t) => {
  const dir = tempDir(t);
  const opened: string[] = [];
  openWindow(config(dir, ''), '#pc', (url) => opened.push(url));
  openWindow(config(dir, path.join(dir, 'missing.exe')), '', (url) => opened.push(url));
  assert.deepEqual(opened, ['http://127.0.0.1:17499/#pc', 'http://127.0.0.1:17499/']);

  const broken = path.join(dir, 'broken.exe');
  fs.writeFileSync(broken, 'not a program');
  await new Promise<void>((resolve) => openWindow(config(dir, broken), '#agents', (url) => (opened.push(url), resolve())));
  assert.equal(opened[2], 'http://127.0.0.1:17499/#agents');
});

test('closing a window that is not there returns at once', async (t) => {
  const dir = tempDir(t);
  await closeWindow(config(dir, ''));
  await closeWindow(config(dir, path.join(dir, 'missing.exe')));
  const broken = path.join(dir, 'broken.exe');
  fs.writeFileSync(broken, 'not a program');
  writeWindowConfig(config(dir, broken));
  await closeWindow(config(dir, broken));
});
