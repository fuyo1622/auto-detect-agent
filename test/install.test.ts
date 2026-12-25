import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { removeFolderWhenFree, startAtSignIn, writeShortcut } from '../src/install.ts';
import { normPath } from '../src/util.ts';
import { tempDir } from './helpers.ts';

function ps(script: string, env: Record<string, string> = {}): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, ...env }, windowsHide: true }, (err, out, stderr) =>
      err ? reject(new Error(String(stderr || err.message))) : resolve(String(out)),
    ),
  );
}

/** Reads a .lnk file with the same COM object the installer writes it with. */
async function readShortcut(file: string): Promise<{ TargetPath: string; Arguments: string; WorkingDirectory: string }> {
  const script = '$s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:LNK); @{ TargetPath = $s.TargetPath; Arguments = $s.Arguments; WorkingDirectory = $s.WorkingDirectory } | ConvertTo-Json';
  return JSON.parse(await ps(script, { LNK: file }));
}

/** Stands in for the value Windows keeps when a startup app is switched on (2) or off (3) in Settings > Apps > Startup. */
function windowsSwitch(key: string, first: number): Promise<string> {
  const script = `New-Item -Path $env:KEY -Force | Out-Null; New-ItemProperty -Path $env:KEY -Name 'Agent Monitor.lnk' -PropertyType Binary -Value ([byte[]](${first},0,0,0,0,0,0,0,0,0,0,0)) -Force | Out-Null`;
  return ps(script, { KEY: key });
}

test('installing adds a Start menu shortcut that opens the dashboard', { timeout: 60000 }, async (t) => {
  const root = tempDir(t);
  const programs = path.join(root, 'Programs');
  fs.mkdirSync(programs);
  const exe = path.join(root, 'AgentMonitor.exe');
  fs.writeFileSync(exe, 'stand-in');

  await writeShortcut({ AM_EXE: exe, AM_DIR: root, AM_PROGRAMS: programs });
  assert.deepEqual(fs.readdirSync(programs), ['Agent Monitor.lnk']);
  const lnk = await readShortcut(path.join(programs, 'Agent Monitor.lnk'));
  assert.equal(normPath(lnk.TargetPath), normPath(exe));
  assert.equal(lnk.Arguments, '');
  assert.equal(normPath(lnk.WorkingDirectory), normPath(root));
});

test('start at sign-in is off until turned on, follows the switch in Windows, and turns off again', { timeout: 120000 }, async (t) => {
  const root = tempDir(t);
  const startup = path.join(root, 'Startup');
  fs.mkdirSync(startup);
  fs.writeFileSync(path.join(startup, 'Another app.lnk'), 'not ours');
  const exe = path.join(root, 'AgentMonitor.exe');
  fs.writeFileSync(exe, 'stand-in');
  // A key of its own stands in for StartupApproved\StartupFolder.
  const key = `HKCU:\\Software\\AgentMonitorTest-${path.basename(root)}`;
  t.after(() => ps('Remove-Item -Path $env:KEY -Recurse -Force -ErrorAction SilentlyContinue', { KEY: key }));
  const env = { AM_EXE: exe, AM_DIR: root, AM_STARTUP: startup, AM_APPROVED: key };
  const file = path.join(startup, 'Agent Monitor.lnk');

  assert.equal(await startAtSignIn(undefined, env), false);
  assert.equal(await startAtSignIn(true, env), true);
  const lnk = await readShortcut(file);
  assert.equal(normPath(lnk.TargetPath), normPath(exe));
  assert.equal(lnk.Arguments, '--background');
  assert.equal(normPath(lnk.WorkingDirectory), normPath(root));

  await windowsSwitch(key, 3);
  assert.equal(await startAtSignIn(undefined, env), false, 'switched off in Windows, shortcut still there');
  await windowsSwitch(key, 2);
  assert.equal(await startAtSignIn(undefined, env), true, 'switched back on in Windows');
  await windowsSwitch(key, 3);
  assert.equal(await startAtSignIn(true, env), true, 'turning it on here switches it on in Windows too');

  assert.equal(await startAtSignIn(false, env), false);
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(fs.readdirSync(startup), ['Another app.lnk'], 'other startup apps are left alone');
  assert.equal(await startAtSignIn(false, env), false, 'turning it off twice is fine');
});

test('uninstall deletes the program folder once the process holding it has exited', { timeout: 30000 }, async (t) => {
  // Spaces and & in the path: an earlier version broke on quoting and left the folder behind.
  const dir = path.join(tempDir(t), 'Agent Monitor & co (test)');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'AgentMonitor.exe'), 'stand-in');
  // Like the running exe, this process keeps the folder from being deleted (it is its working folder).
  const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 2500)'], { cwd: dir, stdio: 'ignore' });
  await once(holder, 'spawn');

  const cleanup = removeFolderWhenFree(dir);
  cleanup.ref();
  const [code] = await once(cleanup, 'exit');

  assert.equal(code, 0);
  assert.notEqual(holder.exitCode, null, 'the folder went only after the holder exited');
  assert.equal(fs.existsSync(dir), false);
});

test('the tray icon opens the app’s window at the right page, or the browser when there is none', { timeout: 30000 }, async (t) => {
  const root = tempDir(t);
  const dir = path.join(root, 'a folder');
  fs.mkdirSync(dir);
  const seen = path.join(dir, 'seen.txt');
  const exe = path.join(dir, 'window.cmd');
  fs.writeFileSync(exe, `@echo %*>>"${seen}"\r\n`);
  const cfg = path.join(dir, 'window.json');
  fs.writeFileSync(cfg, '{}');
  // Only the function from the real script, with Start-Process for the browser replaced by a note.
  const script = `
$ast = [System.Management.Automation.Language.Parser]::ParseFile($env:TRAY, [ref]$null, [ref]$null)
$fn = $ast.Find({ $args[0] -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $args[0].Name -eq 'Open-AgentMonitor' }, $true)
. ([scriptblock]::Create($fn.Extent.Text))
function Start-Process { param([Parameter(Position=0)]$FilePath, $ArgumentList)
  if ($ArgumentList) { Microsoft.PowerShell.Management\\Start-Process -FilePath $FilePath -ArgumentList $ArgumentList -WindowStyle Hidden -Wait } else { "browser $FilePath" } }
$AdminUrl = 'http://127.0.0.1:1'; $WindowExe = $env:EXE; $WindowConfig = $env:CFG
Open-AgentMonitor
Open-AgentMonitor '#pc'
$WindowExe = "$env:EXE.missing"
Open-AgentMonitor '#pc'
$WindowExe = ''
Open-AgentMonitor`;
  const out = await ps(script, { TRAY: path.join(import.meta.dirname, '..', 'scripts', 'tray.ps1'), EXE: exe, CFG: cfg });
  assert.deepEqual(fs.readFileSync(seen, 'utf8').trim().split(/\r?\n/).map((l) => l.trim()), [`--config "${cfg}"`, `--config "${cfg}" --page "#pc"`]);
  assert.deepEqual(out.trim().split(/\r?\n/), ['browser http://127.0.0.1:1/#pc', 'browser http://127.0.0.1:1/']);
});
