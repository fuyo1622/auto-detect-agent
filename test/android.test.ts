// The Android app is only built where its tools are (scripts/android.ts). What its sources have to agree on with each
// other and with the pages is checked here.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (f: string) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const java = ['MainActivity', 'PushService', 'BootReceiver', 'Settings'].map((n) => read(`android/src/app/agentmonitor/phone/${n}.java`)).join('\n');
const strings = (file: string) => new Map([...read(file).matchAll(/<string name="(\w+)">([\s\S]*?)<\/string>/g)].map((m) => [m[1], m[2]]));

test('the Android app has every text it uses, in both languages', () => {
  const en = strings('android/res/values/strings.xml');
  const zh = strings('android/res/values-zh-rTW/strings.xml');
  const used = new Set([...`${java}\n${read('android/AndroidManifest.xml')}`.matchAll(/(?:R\.string\.|@string\/)(\w+)/g)].map((m) => m[1]));
  assert.deepEqual([...used].sort(), [...en.keys()].sort());
  assert.deepEqual([...en.keys()].filter((k) => !zh.has(k)).sort(), ['app_name', 'setup_hint'], 'a name and an example');
  for (const [k, v] of zh) assert.equal(v.includes('%1$s'), en.get(k)!.includes('%1$s'), k);
});

test('the page calls only what the Android app offers', () => {
  const offered = new Set([...java.matchAll(/@JavascriptInterface\s+public \w+ (\w+)\(/g)].map((m) => m[1]));
  const called = new Set([...`${read('web/app.js')}\n${read('web/ws/api.js')}`.matchAll(/(?:nativeApp|AgentMonitorApp)\??\.(\w+)\(/g)].map((m) => m[1]));
  assert.deepEqual([...called].sort(), [...offered].sort());
  const event = /new Event\('(agentmonitor:[\w-]+)'\)/.exec(java)![1];
  assert.ok(read('web/app.js').includes(`addEventListener('${event}'`));
});
