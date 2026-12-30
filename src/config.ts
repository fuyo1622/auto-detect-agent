import os from 'node:os';
import path from 'node:path';
import { isSea } from 'node:sea';
import { fileURLToPath } from 'node:url';
import { UPDATE_KEYS } from './update-keys.ts';
import { readJsonFile } from './util.ts';
import type { AgentId, Settings } from './types.ts';

/** Running as the single AgentMonitor.exe (Node single executable application), not from source. */
export const PACKAGED = isSea();

/** Runs a .js/.mjs stand-in program (tests and dry-run copies only). The packaged exe is not a plain Node, so it uses the one on PATH. */
export const NODE_FOR_SCRIPTS = PACKAGED ? 'node' : process.execPath;

/** Source mode: the project folder. Packaged: the folder of AgentMonitor.exe. */
export const ROOT = PACKAGED ? path.dirname(process.execPath) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Where settings, pairings and logs live: the project folder from source, %LOCALAPPDATA%\AgentMonitor when packaged. */
export const HOME = PACKAGED ? path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'AgentMonitor') : ROOT;

export interface Config {
  /** Port the phone reaches (through `tailscale serve`). Needs a paired-device token. */
  phonePort: number;
  /** Port for this PC only: dashboard, pairing, tray. Never expose it. */
  adminPort: number;
  /** Where the phone port listens. Keep 127.0.0.1 when using `tailscale serve`. */
  listenHost: string;
  pollIntervalMs: number;
  /** A problem must last this long before a push notification goes out. */
  alertDelaySeconds: number;
  /** Sessions whose process vanished without cleanup are listed this long. */
  staleRetentionHours: number;
  /** Sessions that closed normally stay visible this long. */
  endedRetentionMinutes: number;
  /** Used when the original Claude executable no longer exists. */
  claudeCommand: string;
  /** Only Claude Code programs at `claudeCommand` count. For tests, which must neither see nor end what runs on this PC. */
  onlyThisClaude: boolean;
  tray: boolean;
  /** Phone URL, e.g. https://my-pc.tailnet.ts.net. Empty = detect from Tailscale. */
  publicUrl: string;
  vapidSubject: string;
  /** Plan actions but never kill or launch anything. */
  dryRun: boolean;
  /** Starting values for the settings the phone can change. */
  defaults: Settings;
  /** How often agents' sign-in, remote control and quotas are checked. */
  agentRefreshMinutes: number;
  /** Per agent: `command` = path to its program (default: found automatically), `enabled: false` hides it. */
  agents: Partial<Record<AgentId, { command?: string; enabled?: boolean }>>;
  /** Look up whether newer versions of the agents (asks `updateRegistry`) and of Agent Monitor (`selfUpdate`) exist. Sends nothing else. */
  checkUpdates: boolean;
  /** The npm registry that is asked. */
  updateRegistry: string;
  /** Where Agent Monitor's own newest version is announced, and the public keys that may sign it. No key: it doesn't look. */
  selfUpdate: { feed: string; keys: string[] };
  /** HTTPS port on the tailnet for opencode's web app (Agent Monitor itself uses 443). */
  opencodePhonePort: number;
  /** Shows web pages of this PC to phones: port here, and HTTPS port on the tailnet (opened when a phone first uses it). */
  pagesPort: number;
  pagesPhonePort: number;
  /** Address phones reach `pagesPort` at. Empty = through Tailscale. */
  pagesUrl: string;
  /** Offer the Gemini web app in the workspace. Off: every question and answer has to be copied by hand. */
  geminiWeb: boolean;
  paths: {
    data: string;
    web: string;
    /** C# source of the process helper; empty when packaged (the helper comes prebuilt). */
    helperSource: string;
    helperExe: string;
    trayScript: string;
    pdfScript: string;
    /** The app's own window. Empty: open the page in the default browser instead. */
    windowExe: string;
    claudeHome: string;
    /** Claude Code's main settings file (its list of projects). */
    claudeJson: string;
    claudeAppData: string;
    codexHome: string;
    /** Antigravity CLI's folder (settings, conversations). */
    agyHome: string;
    /** Folder of Tailscale's programs. Empty: found automatically. */
    tailscale: string;
  };
}

const DEFAULTS: Omit<Config, 'paths'> = {
  phonePort: 7420,
  adminPort: 7421,
  listenHost: '127.0.0.1',
  pollIntervalMs: 5000,
  alertDelaySeconds: 30,
  staleRetentionHours: 24,
  endedRetentionMinutes: 30,
  claudeCommand: 'claude',
  onlyThisClaude: false,
  tray: true,
  publicUrl: '',
  vapidSubject: 'mailto:auto-detect-agent@example.com',
  dryRun: false,
  defaults: { keepAwake: 'off', autoReconnect: false, startTailscale: false },
  agentRefreshMinutes: 5,
  agents: {},
  checkUpdates: true,
  updateRegistry: 'https://registry.npmjs.org',
  selfUpdate: { feed: 'https://github.com/fuyo1622/auto-detect-agent/releases/latest/download/update.json', keys: UPDATE_KEYS },
  opencodePhonePort: 8443,
  pagesPort: 7422,
  pagesPhonePort: 8444,
  pagesUrl: '',
  geminiWeb: false,
};

/** AGENT_MONITOR_CONFIG points at another config file (`npm run dev` uses it to run a dry-run copy). */
export function loadConfig(file = path.resolve(HOME, process.env.AGENT_MONITOR_CONFIG || 'config.json')): Config {
  const user = readJsonFile<Partial<Config>>(file) ?? {};
  const home = os.homedir();
  const appData = process.env.APPDATA ?? path.join(home, 'AppData', 'Roaming');
  const app = path.join(HOME, 'app'); // packaged: files unpacked from the exe
  const defaultPaths: Config['paths'] = {
    data: path.join(HOME, 'data'),
    web: PACKAGED ? path.join(app, 'web') : path.join(ROOT, 'web'),
    helperSource: PACKAGED ? '' : path.join(ROOT, 'helper', 'ProcHelper.cs'),
    helperExe: PACKAGED ? path.join(app, 'proc-helper.exe') : path.join(ROOT, 'bin', 'proc-helper.exe'),
    trayScript: PACKAGED ? path.join(app, 'tray.ps1') : path.join(ROOT, 'scripts', 'tray.ps1'),
    pdfScript: PACKAGED ? path.join(app, 'pdf-pages.ps1') : path.join(ROOT, 'scripts', 'pdf-pages.ps1'),
    windowExe: path.join(PACKAGED ? app : path.join(ROOT, 'bin'), 'window', 'AgentMonitorApp.exe'), // from source: npm run window
    claudeHome: process.env.CLAUDE_CONFIG_DIR ?? path.join(home, '.claude'),
    claudeJson: process.env.CLAUDE_CONFIG_DIR ? path.join(process.env.CLAUDE_CONFIG_DIR, '.claude.json') : path.join(home, '.claude.json'),
    claudeAppData: path.join(appData, 'Claude'),
    codexHome: process.env.CODEX_HOME ?? path.join(home, '.codex'),
    agyHome: path.join(home, '.gemini', 'antigravity-cli'),
    tailscale: '',
  };
  const defaults = { ...DEFAULTS.defaults, ...(user.defaults ?? {}) };
  return {
    ...DEFAULTS,
    ...user,
    defaults: { keepAwake: defaults.keepAwake, autoReconnect: defaults.autoReconnect, startTailscale: defaults.startTailscale },
    agents: { ...(user.agents ?? {}) },
    selfUpdate: { ...DEFAULTS.selfUpdate, ...(user.selfUpdate ?? {}) },
    // Relative paths in config.json are relative to the project folder (or the AgentMonitor folder when packaged).
    paths: Object.fromEntries(Object.entries({ ...defaultPaths, ...(user.paths ?? {}) }).map(([k, v]) => [k, v && path.resolve(HOME, v)])) as Config['paths'],
  };
}
