// Updating the agents' own programs: which command each vendor provides for it, and where the newest version number is
// published. Agent Monitor downloads nothing itself. It looks up a version number and, when asked, runs the vendor's updater.
import { spawn } from 'node:child_process';
import path from 'node:path';
import type { Config } from '../config.ts';
import type { CliResult } from '../launch.ts';
import type { AgentId } from '../types.ts';
import { readJsonFile } from '../util.ts';

export interface UpdaterDef {
  /** The vendor's own update command, after the program's name. */
  args: string[];
  /** npm package whose dist-tags name the newest version. Undefined: only the updater itself can tell. */
  source?: (exe: string, cfg: Config) => { pkg: string; tag: string };
}

export const UPDATERS: Record<AgentId, UpdaterDef> = {
  claude: {
    args: ['update'],
    // Claude Code follows the channel chosen in its settings: "latest" unless set to "stable".
    source: (_exe, cfg) => {
      const s = readJsonFile<{ autoUpdatesChannel?: unknown }>(path.join(cfg.paths.claudeHome, 'settings.json'));
      return { pkg: '@anthropic-ai/claude-code', tag: s?.autoUpdatesChannel === 'stable' ? 'stable' : 'latest' };
    },
  },
  codex: { args: ['update'], source: () => ({ pkg: '@openai/codex', tag: 'latest' }) },
  antigravity: { args: ['update'] },
  opencode: {
    args: ['upgrade'],
    // The package was renamed; the installed copy says which one it came from.
    source: (exe) => ({ pkg: /[\\/]opencode-ai[\\/]/i.test(exe) ? 'opencode-ai' : '@opencode/cli', tag: 'latest' }),
  },
};

/** An updater may download hundreds of MB on a slow line. */
export const UPDATE_TIMEOUT_MS = 20 * 60_000;
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[\w.]+)?$/;
const MAX_BODY = 2 * 1024 * 1024;

/** The newest version from the npm registry's public list of tags. Sends nothing but the package's name. */
export async function fetchLatest(registry: string, pkg: string, tag: string, timeoutMs = 10_000): Promise<string | undefined> {
  const base = new URL(registry);
  if (base.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname)) throw new Error('updateRegistry must be an https address');
  const res = await fetch(`${base.href.replace(/\/+$/, '')}/-/package/${pkg.replace('/', '%2F')}/dist-tags`, {
    headers: { Accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`the version list answered ${res.status}`);
  const text = await res.text();
  if (text.length > MAX_BODY) throw new Error('the version list is too long');
  const v = (JSON.parse(text) as Record<string, unknown>)?.[tag];
  return typeof v === 'string' && VERSION_RE.test(v) ? v : undefined;
}

/** Runs an updater without a window and with no input, so one that asks a question fails instead of waiting forever. */
export function runUpdater(file: string, args: string[], timeoutMs = UPDATE_TIMEOUT_MS): Promise<CliResult> {
  return new Promise((resolve) => {
    const child = spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (r: Pick<CliResult, 'code' | 'error' | 'stillRunning'>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...r, stdout, stderr });
    };
    // Not killed when it takes too long: stopping an installer halfway could leave a broken program.
    const timer = setTimeout(() => finish({ code: null, error: `it is still not finished after ${Math.round(timeoutMs / 60_000)} minutes`, stillRunning: true }), timeoutMs);
    timer.unref();
    const keep = (s: string, d: Buffer) => (s + d.toString('utf8')).slice(-20_000);
    child.stdout.on('data', (d) => (stdout = keep(stdout, d)));
    child.stderr.on('data', (d) => (stderr = keep(stderr, d)));
    child.once('error', (e) => finish({ code: null, error: e.message }));
    child.once('close', (code) => finish({ code }));
  });
}

/** The last lines an updater printed, without colors and control characters. */
export function lastLines(r: Pick<CliResult, 'stdout' | 'stderr' | 'error'>, count = 3): string {
  const text = `${r.stdout}\n${r.stderr}`
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, '')
    .replace(/[^\S\r\n]+/g, ' ');
  const lines = text
    .split(/[\r\n]+/)
    .map((l) => l.replace(/[\u0000-\u001f]/g, '').trim())
    .filter(Boolean);
  return (lines.slice(-count).join(' ') || r.error || '').slice(0, 400);
}
