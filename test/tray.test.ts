// The tray icon's script (scripts/tray.ps1), run by the real PowerShell without showing the icon.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-tray-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('tray menu: English to begin with, then the language of the PC', { skip: process.platform !== 'win32' }, () => {
  const source = fs.readFileSync(path.join(import.meta.dirname, '..', 'scripts', 'tray.ps1'), 'utf8');
  const [setup, rest] = source.split('$timer.Start()');
  assert.ok(rest, 'the script starts its timer');
  const script = path.join(dir, 'tray.ps1');
  const texts = { open: '開啟 Agent Monitor', pair: '配對手機...', log: '開啟記錄檔', remove: '解除安裝 Agent Monitor...', quit: '結束 Agent Monitor', gone: 'Agent Monitor：沒有回應' };
  // Like the shipped file: UTF-8 with BOM, or Windows PowerShell reads it as ANSI.
  fs.writeFileSync(script, `﻿${setup.replace(/^﻿/, '').replace('$tray.Visible = $true', '$tray.Visible = $false')}
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
function Show-Menu { ($menu.Items | Where-Object { $_.Text } | ForEach-Object { $_.Text }) -join '|' }
Show-Menu
Set-Texts ('${JSON.stringify(texts)}' | ConvertFrom-Json)
Show-Menu
$script:texts.gone
Set-Texts ('{"open":"Open Agent Monitor"}' | ConvertFrom-Json)
Show-Menu
Set-Texts $null
Show-Menu
$tray.Dispose()
`);
  const out = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-LogPath', 'x.log', '-ExePath', 'x.exe'], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
  const lines = out.trim().split(/\r?\n/);
  assert.equal(lines[0], 'Open Agent Monitor|Pair a phone...|Open log|Uninstall Agent Monitor...|Quit Agent Monitor');
  assert.equal(lines[1], [texts.open, texts.pair, texts.log, texts.remove, texts.quit].join('|'));
  assert.equal(lines[2], texts.gone);
  assert.equal(lines[3], ['Open Agent Monitor', texts.pair, texts.log, texts.remove, texts.quit].join('|'), 'what an answer leaves out stays');
  assert.equal(lines[4], lines[3], 'an agent of an older version sends no texts');
});
