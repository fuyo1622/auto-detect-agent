// Installing AgentMonitor.exe for the current user: no admin rights, no installer program.
// Program:  %LOCALAPPDATA%\Programs\AgentMonitor\AgentMonitor.exe
// Data:     %LOCALAPPDATA%\AgentMonitor (settings, paired phones, log; the files the exe carries go in app\)
// Also: a Start menu shortcut to the app's window, an entry in Settings > Apps for uninstalling, and a sign-in shortcut
// when that is turned on in Settings.
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { getAsset, getAssetKeys } from 'node:sea';
import { HOME, PACKAGED, type Config } from './config.ts';
import { stopLeftServer } from './agents/claude-server.ts';
import { BUILD, VERSION } from './version.ts';
import { normPath, sleep } from './util.ts';
import { recordUpdate, updatesDir } from './update.ts';
import { closeWindow, openWindow } from './window.ts';

const LOCAL_APP_DATA = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
export const INSTALL_DIR = path.join(LOCAL_APP_DATA, 'Programs', 'AgentMonitor');
export const INSTALLED_EXE = path.join(INSTALL_DIR, 'AgentMonitor.exe');

/** This process is the installed copy (as opposed to a downloaded AgentMonitor.exe). */
export function isInstalledCopy(): boolean {
  return normPath(process.execPath) === normPath(INSTALLED_EXE);
}

/** Packaged: writes the files the exe carries (web app, window, tray script, process helper), once per build. */
export function unpackAssets(cfg: Config, log: (...a: unknown[]) => void): void {
  if (!PACKAGED) return;
  const appDir = path.join(HOME, 'app');
  const stamp = path.join(appDir, '.build');
  const id = `${VERSION} ${BUILD}`;
  try {
    if (fs.readFileSync(stamp, 'utf8') === id && fs.existsSync(cfg.paths.helperExe)) return;
  } catch {
    /* first run */
  }
  let complete = true;
  for (const key of getAssetKeys()) {
    const target = path.join(appDir, key);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    try {
      fs.writeFileSync(target, Buffer.from(getAsset(key)));
    } catch (e) {
      log(`could not unpack ${key}:`, (e as Error).message); // e.g. still in use; the old copy keeps working until the next start
      complete = false;
    }
  }
  if (complete) fs.writeFileSync(stamp, id);
}

function powershell(script: string, env: Record<string, string> = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true, timeout: 60000, env: { ...process.env, ...env } },
      (err, stdout, stderr) => (err ? reject(new Error(String(stderr || err.message).trim())) : resolve(String(stdout))),
    );
  });
}

/** Asks a running Agent Monitor (any version) to stop, and waits until it has. */
export async function stopRunning(adminPort: number, timeoutMs = 20000): Promise<boolean> {
  const answering = () =>
    new Promise<boolean>((resolve) => {
      const req = http.get({ host: '127.0.0.1', port: adminPort, path: '/api/whoami', timeout: 1500 }, (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      });
      req.on('error', () => resolve(false));
      req.on('timeout', () => (req.destroy(), resolve(false)));
    });
  if (!(await answering())) return false;
  await new Promise<void>((resolve) => {
    const req = http.request(
      { host: '127.0.0.1', port: adminPort, path: '/api/admin/shutdown', method: 'POST', headers: { 'X-Agent-Client': 'installer', 'Content-Length': 0 } },
      (res) => (res.resume(), resolve()),
    );
    req.on('error', () => resolve());
    req.end();
  });
  const end = Date.now() + timeoutMs;
  while (Date.now() < end && (await answering())) await sleep(300);
  await sleep(1000); // let its process exit and release the exe
  return true;
}

function adminPost(adminPort: number, urlPath: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: adminPort, path: urlPath, method: 'POST', headers: { 'X-Agent-Client': 'installer', 'Content-Length': 0 }, timeout: 90000 },
      (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(body));
          } catch {
            reject(new Error(`HTTP ${res.statusCode}`));
          }
        });
      },
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.end();
  });
}

export async function waitForAgent(adminPort: number, timeoutMs: number): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const ok = await new Promise<boolean>((resolve) => {
      const req = http.get({ host: '127.0.0.1', port: adminPort, path: '/api/whoami', timeout: 1500 }, (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      });
      req.on('error', () => resolve(false));
      req.on('timeout', () => (req.destroy(), resolve(false)));
    });
    if (ok) return true;
    await sleep(400);
  }
  return false;
}

/** Opens a page in the default browser (see window.ts for the app's own window). */
export function openUrl(url: string): void {
  spawn('explorer.exe', [url], { detached: true, stdio: 'ignore' }).unref();
}

/** Starts the installed copy in the background (it relaunches itself without a window). */
export function startInstalled(): void {
  spawn(INSTALLED_EXE, ['--background'], { detached: true, stdio: 'ignore', windowsHide: true, cwd: INSTALL_DIR }).unref();
}

// AM_PROGRAMS, AM_STARTUP, AM_APPROVED and AM_UNINSTALL stand in for the real folders and registry keys in tests.
const SHORTCUT = `
$ErrorActionPreference = 'Stop'
$programs = $(if ($env:AM_PROGRAMS) { $env:AM_PROGRAMS } else { [Environment]::GetFolderPath('Programs') })
$s = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $programs 'Agent Monitor.lnk'))
$s.TargetPath = $env:AM_EXE
$s.Arguments = ''
$s.WorkingDirectory = $env:AM_DIR
$s.WindowStyle = 1
$s.IconLocation = "$env:AM_EXE,0"
$s.Description = 'Your AI coding agents in one place'
$s.Save()
`;

// Starting at sign-in (off unless turned on in Settings) is a shortcut in the Startup folder. Windows can switch it off
// too (Settings > Apps > Startup): it then keeps a value under StartupApproved whose first byte is odd. AM_SET is on,
// off, or empty to only check. Prints whether Agent Monitor starts at sign-in.
const START_AT_SIGN_IN = `
$ErrorActionPreference = 'Stop'
$startup = $(if ($env:AM_STARTUP) { $env:AM_STARTUP } else { [Environment]::GetFolderPath('Startup') })
$approved = $(if ($env:AM_APPROVED) { $env:AM_APPROVED } else { 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\StartupFolder' })
$lnk = Join-Path $startup 'Agent Monitor.lnk'
if ($env:AM_SET -eq 'on') {
  $s = (New-Object -ComObject WScript.Shell).CreateShortcut($lnk)
  $s.TargetPath = $env:AM_EXE
  $s.Arguments = '--background'
  $s.WorkingDirectory = $env:AM_DIR
  $s.WindowStyle = 7
  $s.IconLocation = "$env:AM_EXE,0"
  $s.Description = 'Agent Monitor: keeps Claude Code Remote Control reachable from your phone'
  $s.Save()
} elseif ($env:AM_SET -eq 'off' -and (Test-Path -LiteralPath $lnk)) {
  Remove-Item -LiteralPath $lnk -Force
}
if ($env:AM_SET) { Remove-ItemProperty -Path $approved -Name 'Agent Monitor.lnk' -ErrorAction SilentlyContinue }
$flag = (Get-ItemProperty -Path $approved -Name 'Agent Monitor.lnk' -ErrorAction SilentlyContinue).'Agent Monitor.lnk'
(Test-Path -LiteralPath $lnk) -and -not ($flag -and ($flag[0] -band 1))
`;

const UNINSTALL_ENTRY = `
$ErrorActionPreference = 'Stop'
$k = $(if ($env:AM_UNINSTALL) { $env:AM_UNINSTALL } else { 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\AgentMonitor' })
New-Item -Path $k -Force | Out-Null
Set-ItemProperty -Path $k -Name DisplayName -Value 'Agent Monitor'
Set-ItemProperty -Path $k -Name DisplayVersion -Value $env:AM_VERSION
Set-ItemProperty -Path $k -Name Publisher -Value 'Agent Monitor'
Set-ItemProperty -Path $k -Name InstallLocation -Value $env:AM_DIR
Set-ItemProperty -Path $k -Name DisplayIcon -Value "$env:AM_EXE,0"
Set-ItemProperty -Path $k -Name UninstallString -Value ('"' + $env:AM_EXE + '" uninstall')
Set-ItemProperty -Path $k -Name QuietUninstallString -Value ('"' + $env:AM_EXE + '" uninstall --quiet')
New-ItemProperty -Path $k -Name NoModify -Value 1 -PropertyType DWord -Force | Out-Null
New-ItemProperty -Path $k -Name NoRepair -Value 1 -PropertyType DWord -Force | Out-Null
New-ItemProperty -Path $k -Name EstimatedSize -Value ([int]$env:AM_SIZE_KB) -PropertyType DWord -Force | Out-Null
`;

const REMOVE_SHORTCUTS_AND_ENTRY = `
foreach ($place in 'Startup', 'Programs') {
  $f = Join-Path ([Environment]::GetFolderPath($place)) 'Agent Monitor.lnk'
  if (Test-Path $f) { Remove-Item $f -Force }
}
Remove-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\StartupFolder' -Name 'Agent Monitor.lnk' -ErrorAction SilentlyContinue
Remove-Item -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\AgentMonitor' -Recurse -Force -ErrorAction SilentlyContinue
`;

/** Adds the Start menu shortcut to AM_EXE: the app's window, which starts the agent when it isn't running. */
export function writeShortcut(env: Record<string, string>): Promise<string> {
  return powershell(SHORTCUT, env);
}

/** Whether the installed copy starts when you sign in, after turning that on or off when `on` is given. */
export async function startAtSignIn(on?: boolean, env: Record<string, string> = {}): Promise<boolean> {
  const set = on === undefined ? '' : on ? 'on' : 'off';
  const out = await powershell(START_AT_SIGN_IN, { AM_EXE: INSTALLED_EXE, AM_DIR: INSTALL_DIR, AM_SET: set, ...env });
  return out.trim() === 'True';
}

/**
 * Copies this exe into place, adds the Start menu shortcut and the Settings > Apps entry, and starts it. Starting at
 * sign-in stays as it was: off for a new install.
 */
export async function install(cfg: Config, say: (s: string) => void, openPage = true, waitMs = 30000): Promise<void> {
  if (!PACKAGED) throw new Error('Only AgentMonitor.exe can be installed. Build it with: npm run build');
  if (await stopRunning(cfg.adminPort)) say('Stopped the running Agent Monitor.');
  await closeWindow(cfg); // still open when the agent had stopped by itself
  fs.mkdirSync(INSTALL_DIR, { recursive: true });
  if (!isInstalledCopy()) {
    for (let attempt = 1; ; attempt++) {
      try {
        fs.copyFileSync(process.execPath, INSTALLED_EXE);
        break;
      } catch (e) {
        if (attempt >= 10) throw new Error(`Could not copy AgentMonitor.exe into ${INSTALL_DIR}: ${(e as Error).message}`);
        await sleep(500); // the old copy may still be closing
      }
    }
  }
  await powershell(UNINSTALL_ENTRY, {
    AM_EXE: INSTALLED_EXE,
    AM_DIR: INSTALL_DIR,
    AM_VERSION: VERSION,
    AM_SIZE_KB: String(Math.round(fs.statSync(INSTALLED_EXE).size / 1024)),
  });
  say(`Installed Agent Monitor ${VERSION} in ${INSTALL_DIR}.`);
  startInstalled();
  const running = await waitForAgent(cfg.adminPort, waitMs); // by then the window is unpacked
  const app = fs.existsSync(cfg.paths.windowExe) ? cfg.paths.windowExe : INSTALLED_EXE;
  await writeShortcut({ AM_EXE: app, AM_DIR: path.dirname(app) });
  if (!running) throw new Error(`Agent Monitor did not start. See the log in ${path.join(HOME, 'data', 'agent.log')}`);
  // With Tailscale already signed in, turn on the phone address right away (only your own devices can open it).
  const serve = await adminPost(cfg.adminPort, '/api/admin/tailscale/serve').catch(() => undefined);
  if (serve?.ok) say(serve.message);
  say('Agent Monitor is running (tray icon, maybe under ^).');
  if (!openPage) return;
  say('Opening Agent Monitor...');
  openWindow(cfg, '#pc');
}

/** Ends what still runs from the installed exe: a version that started but doesn't answer would keep the file in use. */
const END_INSTALLED = `
$ErrorActionPreference = 'Stop'
Get-Process -Name AgentMonitor -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $env:AM_EXE } | Stop-Process -Force
`;

const updateSteps = {
  install: (cfg: Config, say: (s: string) => void) => install(cfg, say, false, 60000),
  version: async (cfg: Config) => ((await fetch(`http://127.0.0.1:${cfg.adminPort}/api/whoami`).then((r) => r.json())) as { version?: string }).version,
  stop: async (cfg: Config) => {
    await stopRunning(cfg.adminPort);
    await powershell(END_INSTALLED, { AM_EXE: INSTALLED_EXE });
    await sleep(500);
  },
  start: async (cfg: Config) => {
    startInstalled();
    await waitForAgent(cfg.adminPort, 60000);
  },
  open: (cfg: Config) => openWindow(cfg),
};

/**
 * What a downloaded update does: it takes the installed copy's place, like a copy started by hand. If it can't, or
 * doesn't run afterwards, the version from before is put back. What happened is left for whichever runs in the end.
 */
export async function installUpdate(cfg: Config, say: (s: string) => void, steps: Partial<typeof updateSteps> = {}, target = INSTALLED_EXE, dir = updatesDir()): Promise<boolean> {
  const s = { ...updateSteps, ...steps };
  const previous = path.join(dir, 'previous.exe');
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(target, previous);
  try {
    await s.install(cfg, say);
    const runs = await s.version(cfg);
    if (runs !== VERSION) throw new Error('Agent Monitor did not start.');
    recordUpdate(dir, { version: VERSION, ok: true, at: Date.now() });
    s.open(cfg);
    return true;
  } catch (e) {
    say((e as Error).message);
    // Written first: the version from before reads it when it starts.
    recordUpdate(dir, { version: VERSION, ok: false, at: Date.now(), error: `Version ${VERSION} didn’t start on this PC, so the version from before was put back.` });
    await s.stop(cfg).catch(() => {});
    if (!fs.readFileSync(target).equals(fs.readFileSync(previous))) fs.copyFileSync(previous, target);
    await s.start(cfg);
    s.open(cfg);
    return false;
  }
}

/** Removes the program, shortcuts, Settings > Apps entry and the phone address. Keeps paired phones unless purge. */
export async function uninstall(cfg: Config, opts: { purge: boolean }, say: (s: string) => void): Promise<void> {
  if (!PACKAGED) throw new Error('Only AgentMonitor.exe can be uninstalled this way.');
  await stopRunning(cfg.adminPort);
  await closeWindow(cfg);
  await stopLeftServer(cfg.paths.data).catch(() => {});
  await turnOffPhoneAddress(cfg).catch(() => {});
  await powershell(REMOVE_SHORTCUTS_AND_ENTRY);
  // The web view's own processes let go of their files a moment after the window has closed.
  fs.rmSync(path.join(HOME, opts.purge ? '' : 'app'), { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  if (fs.existsSync(INSTALL_DIR)) removeFolderWhenFree(INSTALL_DIR);
  say(opts.purge ? 'Agent Monitor was removed, with its settings and paired phones.' : `Agent Monitor was removed. Paired phones and settings are kept in ${HOME} (delete that folder to remove them).`);
}

/**
 * Deletes a folder as soon as nothing holds it: the program folder holds this running exe until it exits, which can
 * be a while when a message box is still open. Tries every second for 10 minutes.
 */
export function removeFolderWhenFree(dir: string): ChildProcess {
  // Passed to cmd.exe as is: Node would escape the quotes as \", which cmd does not understand. (A detached
  // powershell.exe cannot do this job: without a console it exits at once.)
  const q = `"${dir}"`;
  const line = `/d /c "for /l %i in (1,1,600) do @(ping -n 2 127.0.0.1 >nul & rmdir /s /q ${q} 2>nul & if not exist ${q} exit 0)"`;
  const child = spawn('cmd.exe', [line], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    cwd: os.tmpdir(), // a working folder inside `dir` would keep it from being deleted
    windowsVerbatimArguments: true,
  });
  child.unref();
  return child;
}

/** Stops `tailscale serve` from publishing the phone port and the pages (only when they point at Agent Monitor). */
async function turnOffPhoneAddress({ phonePort, pagesPort, pagesPhonePort }: Config): Promise<void> {
  const exe = [path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Tailscale', 'tailscale.exe')].find((f) => fs.existsSync(f));
  if (!exe) return;
  const run = (args: string[]) =>
    new Promise<string>((resolve) => execFile(exe, args, { windowsHide: true, timeout: 20000 }, (_e, out) => resolve(String(out ?? ''))));
  const status = (await run(['serve', 'status', '--json'])).replace(/\s/g, '');
  if (status.includes(`127.0.0.1:${phonePort}`)) await run(['serve', '--https=443', 'off']);
  if (status.includes(`127.0.0.1:${pagesPort}`)) await run(['serve', `--https=${pagesPhonePort}`, 'off']);
}

/** A Windows message box, for messages that must be seen when there is no console to read. */
export function messageBox(text: string, title = 'Agent Monitor'): Promise<void> {
  return powershell(
    'Add-Type -AssemblyName System.Windows.Forms; [void][System.Windows.Forms.MessageBox]::Show($env:AM_TEXT, $env:AM_TITLE)',
    { AM_TEXT: text, AM_TITLE: title },
  )
    .then(() => {})
    .catch(() => {});
}
