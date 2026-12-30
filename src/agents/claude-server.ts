// Claude Code's own always-on remote control: `claude remote-control` stays running in one folder, and the Claude app
// starts and continues conversations there. It has no service of its own (Codex and Antigravity do), so this starts it
// in the background, finds the ones that run, stops them, and starts it again when it went away although it should be
// on: after a restart of the PC, or a long network outage, which it gives up on after about 10 minutes.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Config } from '../config.ts';
import { isAlive, killTree, runCli } from '../launch.ts';
import type { Logger } from '../log.ts';
import type { ProcInfo } from '../proc/helper.ts';
import { projectSlug } from '../sources/claude.ts';
import type { Store, StoreData } from '../store.ts';
import type { SessionView } from '../types.ts';
import { baseName, normPath, readJsonFile, sleep } from '../util.ts';

/** Every conversation in the folder itself. Without it Claude Code uses what was last chosen in a terminal. */
export const SERVER_ARGS = ['remote-control', '--spawn', 'same-dir'];

/** Conversations through it run on the subscription, never on an API key that happens to be set. */
const NOT_PASSED_ON = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID', 'AGENT_MONITOR_CHILD'];

/** How long a start may take until Claude has answered. It goes on connecting after that. */
const READY_MS = 25_000;
/** Without a word from Claude about it, a server that has run this long counts as connected. */
const ASSUME_READY_MS = 30_000;
const RETRY_MS = [0, 60_000, 120_000, 300_000, 600_000];
/** Tell the user when it could not be started again this many times. */
const ALERT_AFTER = 3;

export interface ClaudeServerStatus {
  /** The ones that run: from here, or in a terminal of the user's. */
  running: { pid: number; folder?: string; url?: string; ready: boolean }[];
  /** The folder it should be on in, as chosen here. */
  wanted?: string;
  /** Why it is not on although it should be. */
  error?: string;
}

/** What Claude asks at the PC before it runs in the background: once at all, and once per folder. */
export type FirstTime = 'consent' | 'trust';

export interface ClaudeServerDeps {
  cfg: Config;
  store: Store;
  log: Logger;
  exe: () => string | undefined;
  /** The `claude remote-control` processes of the last scan. */
  scan: () => ProcInfo[];
  sessions?: () => SessionView[];
  /** A session is about to be closed on purpose: it is not a crash. */
  markStopped?: (key: string) => void;
  /** A .js program is a stand-in: how to run it. */
  via?: (file: string, args: string[]) => [string, string[]];
  alive?: (pid: number) => boolean;
  kill?: (pid: number) => Promise<boolean>;
  now?: () => number;
  readyMs?: number;
}

export class ClaudeServer {
  /** It should be on and could not be started again, several times in a row. */
  onLost: (reason: string) => void = () => {};
  private readonly d: ClaudeServerDeps;
  private readonly alive: (pid: number) => boolean;
  private readonly kill: (pid: number) => Promise<boolean>;
  private readonly now: () => number;
  /** Started from here; the scan sees it a few seconds later. */
  private own: { pid: number; folder: string; startMs: number } | undefined;
  private busy = false;
  private failures = 0;
  private nextTry = 0;
  private error: string | undefined;
  /** Claude Code was updated: start again with the new version once nothing works through this one. */
  private outdated = false;

  constructor(d: ClaudeServerDeps) {
    this.d = d;
    this.alive = d.alive ?? isAlive;
    this.kill = d.kill ?? ((pid) => killTree(pid));
    this.now = d.now ?? Date.now;
  }

  status(): ClaudeServerStatus {
    const running = this.running().map((s) => {
      const url = this.address(s.pid, s.folder);
      return { pid: s.pid, folder: s.folder, url, ready: !!url || (s.startMs !== undefined && this.now() - s.startMs > ASSUME_READY_MS) };
    });
    return { running, wanted: this.wanted?.folder, error: running.length ? undefined : this.error };
  }

  /** What Claude would ask first. It can only be answered in a terminal on the PC. */
  asksFirst(folder: string): FirstTime | undefined {
    const c = readJsonFile<any>(this.d.cfg.paths.claudeJson);
    if (c?.remoteDialogSeen !== true) return 'consent';
    const key = normPath(folder);
    // Trusting a folder covers the ones inside it.
    const trusted = Object.entries<any>(c.projects ?? {}).some(([p, v]) => {
      const t = normPath(p.replace(/\//g, '\\'));
      return v?.hasTrustDialogAccepted && (key === t || key.startsWith(t.endsWith('\\') ? t : `${t}\\`));
    });
    return trusted ? undefined : 'trust';
  }

  /** Turns it on in this folder, and keeps it on. Throws with Claude's own words when it did not start. */
  async start(folder: string): Promise<void> {
    if (this.busy) throw new Error('Already on it. Give it a few seconds.');
    this.busy = true;
    try {
      const running = this.running();
      if (!running.some((s) => s.folder && normPath(s.folder) === normPath(folder))) {
        await this.close(); // one folder at a time
        await this.launch(folder);
      }
      this.want({ folder, pid: this.own?.pid, at: this.now() });
      this.failures = 0;
      this.nextTry = 0;
      this.error = undefined;
    } finally {
      this.busy = false;
    }
  }

  /** Turns it off, also one that was started in a terminal. */
  async stop(): Promise<void> {
    this.want(undefined);
    this.error = undefined;
    await this.close();
  }

  private async close(): Promise<void> {
    // The conversations close with it, and come back when it runs again.
    for (const s of this.conversations()) this.d.markStopped?.(s.key);
    for (const s of this.running()) if (!(await this.kill(s.pid))) throw new Error(`Process ${s.pid} did not close.`);
    this.own = undefined;
    this.outdated = false;
  }

  /** The ones started from the Claude app that are open now. */
  private conversations(): SessionView[] {
    return (this.d.sessions?.() ?? []).filter((s) => s.viaServer && s.alive);
  }

  /** After each scan: starts it again when it should be on and is not. */
  async keep(): Promise<void> {
    const wanted = this.wanted;
    if (!wanted || this.busy || this.d.cfg.dryRun || this.now() < this.nextTry) return;
    const running = this.running().length > 0;
    if (running && !(this.outdated && !this.conversations().some((s) => s.busy))) return;
    this.busy = true;
    try {
      if (running) await this.close();
      if (!fs.existsSync(wanted.folder)) throw new Error(`The folder ${wanted.folder} does not exist on the PC.`);
      this.d.log.info(`Claude Code remote control is not running: starting it again in ${baseName(wanted.folder)}`);
      await this.launch(wanted.folder);
      if (!this.wanted) return void (await this.stop()); // turned off meanwhile
      this.want({ ...wanted, pid: this.own?.pid });
      this.failures = 0;
      this.error = undefined;
    } catch (e) {
      this.error = (e as Error).message;
      this.failures++;
      this.nextTry = this.now() + RETRY_MS[Math.min(this.failures, RETRY_MS.length - 1)];
      this.d.log.warn('Claude Code remote control could not be started again:', this.error);
      if (this.failures === ALERT_AFTER) this.onLost(this.error);
    } finally {
      this.busy = false;
    }
  }

  /** Claude Code has a new version. The running one needs its own program file, which the update replaced. */
  renew(): void {
    this.outdated = true;
  }

  /** The PC woke up or is back online: don't wait for the next try. */
  retryNow(): void {
    this.nextTry = 0;
  }

  private get wanted(): StoreData['claudeRemote'] {
    return this.d.store.data.claudeRemote;
  }

  private want(w: StoreData['claudeRemote']): void {
    this.d.store.data.claudeRemote = w;
    this.d.store.save();
  }

  private running(): { pid: number; folder?: string; startMs?: number }[] {
    const seen = this.d.scan().filter((p) => this.alive(p.pid));
    const list: { pid: number; folder?: string; startMs?: number }[] = seen.map((p) => ({ pid: p.pid, folder: p.cwd, startMs: p.startMs }));
    if (this.own && !this.alive(this.own.pid)) this.own = undefined;
    const own = this.own;
    if (own) {
      const same = list.find((s) => s.pid === own.pid);
      if (same) same.folder = own.folder;
      else list.push(own);
    }
    return list;
  }

  /** Where it is reached. Claude Code notes the address in the folder's own record once it is connected. */
  private address(pid: number, folder: string | undefined): string | undefined {
    if (!folder) return undefined;
    const note = readJsonFile<any>(path.join(this.d.cfg.paths.claudeHome, 'projects', projectSlug(folder), 'bridge-pointer.json'));
    if (note?.pid !== pid || typeof note.environmentId !== 'string' || !/^env_\w+$/.test(note.environmentId)) return undefined;
    return `https://claude.ai/code?environment=${note.environmentId}`;
  }

  private async launch(folder: string): Promise<void> {
    const exe = this.d.exe();
    if (!exe) throw new Error('Claude Code is not installed.');
    const [file, args] = this.d.via?.(exe, SERVER_ARGS) ?? [exe, SERVER_ARGS];
    const env = { ...process.env };
    for (const k of NOT_PASSED_ON) delete env[k];
    // Only what it says when it fails is kept: the rest names conversations.
    const said = path.join(this.d.cfg.paths.data, 'claude-remote.txt');
    fs.mkdirSync(path.dirname(said), { recursive: true });
    const out = fs.openSync(said, 'w');
    let gone = false;
    let pid: number;
    try {
      // Detached: it goes on when Agent Monitor restarts to update itself.
      const child = spawn(file, args, { cwd: folder, env, detached: true, windowsHide: true, stdio: ['ignore', 'ignore', out] });
      child.once('exit', () => (gone = true));
      await new Promise<void>((resolve, reject) => child.once('spawn', resolve).once('error', reject));
      child.unref();
      pid = child.pid!;
    } finally {
      fs.closeSync(out);
    }
    const startMs = this.now();
    this.own = { pid, folder, startMs };
    const end = Date.now() + (this.d.readyMs ?? READY_MS);
    while (Date.now() < end && !gone && !this.address(pid, folder)) await sleep(250);
    if (!gone) return;
    this.own = undefined;
    throw new Error(reason(fs.readFileSync(said, 'utf8')));
  }
}

/** What Claude Code said before it ended, short enough for the phone. */
export function reason(said: string): string {
  const text = said
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-3)
    .join(' ')
    .replace(/^Error:\s*/, '')
    .slice(0, 300);
  return text ? `Claude Code said: ${text}` : 'Claude Code ended right after it started.';
}

/** For the uninstaller: stops the one that was turned on from here, so nothing stays reachable without Agent Monitor. */
export async function stopLeftServer(dataDir: string): Promise<void> {
  const pid = readJsonFile<Partial<StoreData>>(path.join(dataDir, 'state.json'))?.claudeRemote?.pid;
  if (!pid || !Number.isInteger(pid) || !isAlive(pid)) return;
  // The number may belong to another program by now.
  const r = await runCli('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`], 20_000);
  if (/claude(\.exe)?"?\s+remote-control\b/i.test(r.stdout)) await killTree(pid);
}
