import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import { NODE_FOR_SCRIPTS } from './config.ts';
import type { Logger } from './log.ts';
import type { ResumeSpec } from './types.ts';
import { sleep } from './util.ts';

export interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
  error?: string;
  /** Waiting for it stopped, but the program itself was left running. */
  stillRunning?: boolean;
}

export function runCli(file: string, args: string[], timeoutMs = 60000, env?: NodeJS.ProcessEnv): Promise<CliResult> {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, ...(env ? { env } : {}) }, (err, stdout, stderr) => {
      const e = err as (NodeJS.ErrnoException & { code?: number | string }) | null;
      resolve({
        code: e ? (typeof e.code === 'number' ? e.code : null) : 0,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
        error: e ? e.message : undefined,
      });
    });
  });
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (!isAlive(pid)) return true;
    await sleep(250);
  }
  return !isAlive(pid);
}

/** Ends a process and everything it started. */
export async function killTree(pid: number, timeoutMs = 10000): Promise<boolean> {
  if (!isAlive(pid)) return true;
  await runCli('taskkill.exe', ['/PID', String(pid), '/T', '/F'], 20000);
  return waitForExit(pid, timeoutMs);
}

/** Windows Terminal treats `;` as a command separator. */
function wtEscape(s: string): string {
  return s.replace(/[\r\n]+/g, ' ').replace(/;/g, '\\;');
}

export function windowsTerminalArgs(spec: ResumeSpec): string[] {
  return ['-w', '0', 'new-tab', '--title', wtEscape(spec.title), '-d', wtEscape(spec.cwd), ...spec.command.map(wtEscape)];
}

export function describeLaunch(spec: ResumeSpec): string {
  const quote = (a: string) => (/\s/.test(a) ? `"${a}"` : a);
  return `In ${spec.cwd}: ${spec.command.map(quote).join(' ')}`;
}

/** Opens the command in a new Windows Terminal tab (or a console window if WT is missing). */
export async function launchInTerminal(spec: ResumeSpec, log: Logger): Promise<void> {
  if (!fs.existsSync(spec.cwd)) throw new Error(`Folder not found: ${spec.cwd}`);
  try {
    await spawnDetached('wt.exe', windowsTerminalArgs(spec));
    log.info('launched in Windows Terminal:', describeLaunch(spec));
    return;
  } catch (e) {
    log.warn('Windows Terminal launch failed, using a console window:', (e as Error).message);
  }
  // cmd's `start` has its own quoting rules, so build its command line by hand.
  const q = (s: string) => `"${s.replace(/"/g, '')}"`;
  const line = ['/c', 'start', q(spec.title), '/D', q(spec.cwd), ...spec.command.map(q)].join(' ');
  await spawnDetached('cmd.exe', [line], spec.cwd, true);
  log.info('launched in console window:', describeLaunch(spec));
}

// ShellExecute gives the program a console of its own, and the window style keeps that off the screen.
const HIDDEN_CONSOLE = `$ErrorActionPreference='Stop';${[
  '$i=New-Object Diagnostics.ProcessStartInfo',
  '$i.FileName=$env:AM_RUN_FILE;$i.Arguments=$env:AM_RUN_ARGS;$i.WorkingDirectory=$env:AM_RUN_CWD',
  "$i.UseShellExecute=$true;$i.WindowStyle='Hidden'",
  '$env:AM_RUN_FILE=$env:AM_RUN_ARGS=$env:AM_RUN_CWD=$null',
  '$p=[Diagnostics.Process]::Start($i)',
  'if(-not $p.WaitForExit([int]$args0)){try{$p.Kill()}catch{};exit 124}',
  'exit $p.ExitCode',
].join(';')}`;

/**
 * Runs a program that only works in a console (not with its output redirected) without showing one. For programs that
 * end by themselves: one that asks something is ended after `timeoutMs`. Returns its exit code, 124 after that time.
 */
export async function runInHiddenConsole(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env, timeoutMs = 30000): Promise<number | undefined> {
  if (!fs.existsSync(cwd)) throw new Error(`Folder not found: ${cwd}`);
  // Only plain arguments: nothing in here needs quotes.
  if (args.some((a) => !/^[\w:.\\/-]+$/.test(a))) throw new Error('These arguments can’t be passed on.');
  const [cmd, argv] = /\.m?js$/i.test(file) ? [NODE_FOR_SCRIPTS, [`"${file}"`, ...args]] : [file, args];
  const r = await runCli('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', HIDDEN_CONSOLE.replace('$args0', String(timeoutMs))], timeoutMs + 15000, {
    ...env, AM_RUN_FILE: cmd, AM_RUN_ARGS: argv.join(' '), AM_RUN_CWD: cwd,
  });
  return r.code ?? undefined;
}

function spawnDetached(file: string, args: string[], cwd?: string, verbatim = false): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { detached: true, stdio: 'ignore', windowsHide: false, cwd, windowsVerbatimArguments: verbatim });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

/** Opens a program like a double click does. Explorer starts it, so it is not tied to this process. */
export function openProgram(file: string): Promise<void> {
  return spawnDetached('explorer.exe', [file]);
}

/** Starts an MSIX app by its AppUserModelID (e.g. Claude_pzs8sxrjxfjjc!Claude). */
export function launchPackagedApp(aumid: string): Promise<void> {
  return spawnDetached('explorer.exe', [`shell:AppsFolder\\${aumid}`]);
}

/** Looks up the Claude app's AppUserModelID (e.g. Claude_pzs8sxrjxfjjc!Claude), if it is installed. */
export async function detectClaudeAppId(): Promise<string | undefined> {
  const script =
    "$ErrorActionPreference='SilentlyContinue';$p=Get-AppxPackage -Name Claude|Select-Object -First 1;" +
    'if($p){$apps=@(($p|Get-AppxPackageManifest).Package.Applications.Application);' +
    "$a=$apps|Where-Object{$_.Executable -match 'Claude\\.exe$'}|Select-Object -First 1;if(-not $a){$a=$apps[0]};" +
    "$p.PackageFamilyName+'!'+$a.Id}";
  const r = await runCli('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], 30000);
  const id = r.stdout.trim();
  return /^[\w.-]+_\w+![\w.-]+$/.test(id) ? id : undefined;
}
