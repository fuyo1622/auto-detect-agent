// What Agent Monitor knows about each coding agent: where its program lives, how to start it with remote control,
// and which of its processes are sessions. Nothing here runs anything.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ProcInfo } from '../proc/helper.ts';
import type { AgentId, LaunchRequest, ModelOption, RemoteKind } from '../types.ts';
import { splitCommandLine } from '../util.ts';
import { CLAUDE_EFFORTS } from './efforts.ts';

export interface AgentDef {
  id: AgentId;
  name: string;
  vendor: string;
  /** Process image name, lower case. */
  image: string;
  remoteKind: RemoteKind;
  /** The vendor's own app or site where a remote session continues. */
  remoteApp?: { name: string; url: string };
  installUrl: string;
  /** Takes --model when launched. */
  launchModels: boolean;
  /** Where the program usually is, besides PATH. */
  candidates: () => string[];
  /** Subcommands that are not sessions (servers, one-off commands, Agent Monitor's own checks). */
  notSessions: ReadonlySet<string>;
  /** Flags that take a value, so the value isn't mistaken for a subcommand. */
  valueFlags: ReadonlySet<string>;
}

const LOCAL = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
const ROAMING = process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming');

export const AGENTS: Record<AgentId, AgentDef> = {
  claude: {
    id: 'claude',
    name: 'Claude Code',
    vendor: 'Anthropic',
    image: 'claude.exe',
    remoteKind: 'session',
    remoteApp: { name: 'Claude', url: 'https://claude.ai/code' },
    installUrl: 'https://code.claude.com/docs/en/setup',
    launchModels: true,
    candidates: () => [path.join(os.homedir(), '.local', 'bin', 'claude.exe')],
    // Sessions of Claude Code are found from its own session files (sources/claude.ts), not from this list.
    notSessions: new Set(),
    valueFlags: new Set(),
  },
  codex: {
    id: 'codex',
    name: 'Codex',
    vendor: 'OpenAI',
    image: 'codex.exe',
    remoteKind: 'daemon',
    remoteApp: { name: 'ChatGPT', url: 'https://chatgpt.com/codex' },
    installUrl: 'https://developers.openai.com/codex/cli',
    launchModels: true,
    candidates: () => [path.join(LOCAL, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe')],
    notSessions: new Set([
      'app-server', 'remote-control', 'exec-server', 'login', 'logout', 'mcp', 'mcp-server', 'plugin', 'app', 'completion',
      'update', 'doctor', 'sandbox', 'debug', 'apply', 'a', 'features', 'help', 'cloud', 'migrate-rollouts', 'archive',
      'unarchive', 'delete', 'queue', 'agents',
    ]),
    valueFlags: new Set([
      '-c', '--config', '--enable', '--disable', '--remote', '--remote-auth-token-env', '-i', '--image', '-m', '--model',
      '--local-provider', '-p', '--profile', '-s', '--sandbox', '-C', '--cd', '--add-dir', '-a', '--ask-for-approval',
    ]),
  },
  antigravity: {
    id: 'antigravity',
    name: 'Antigravity',
    vendor: 'Google',
    image: 'agy.exe',
    // `agy --remote-control` covers one session; the daemon (`agy remote-control start`) keeps the PC reachable from
    // the Antigravity site even with no session open, so that is the switch Agent Monitor shows.
    remoteKind: 'daemon',
    remoteApp: { name: 'Antigravity', url: 'https://antigravity.google.com' },
    installUrl: 'https://antigravity.google/docs/cli',
    launchModels: true,
    candidates: () => [path.join(LOCAL, 'agy', 'bin', 'agy.exe')],
    notSessions: new Set([
      'acp', 'agent', 'agents', 'changelog', 'conversations', 'help', 'install', 'mcp', 'mic-serve', 'models', 'plugin',
      'plugins', 'remote-control', 'update', 'usage', 'agentapi', 'daemon', 'serve', 'server', 'login', 'logout', 'agentview',
    ]),
    valueFlags: new Set([
      '--add-dir', '--agent', '--conversation', '-r', '--resume', '--effort', '--input-format', '--json-schema', '--log-file',
      '--mode', '--model', '--output-format', '--print-timeout', '--project', '--settings',
    ]),
  },
  opencode: {
    id: 'opencode',
    name: 'opencode',
    vendor: 'opencode',
    image: 'opencode.exe',
    remoteKind: 'phone-link',
    installUrl: 'https://opencode.ai/docs',
    launchModels: false,
    candidates: () => [
      path.join(ROAMING, 'npm', 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe'),
      path.join(ROAMING, 'npm', 'node_modules', 'opencode-ai', 'bin', 'opencode.exe'),
      path.join(os.homedir(), '.opencode', 'bin', 'opencode.exe'),
    ],
    notSessions: new Set([
      'serve', 'service', 'acp', 'api', 'debug', 'auth', 'mcp', 'plugin', 'models', 'stats', 'session', 'reload', 'pair',
      'upgrade', 'update', 'uninstall', 'web',
    ]),
    valueFlags: new Set(['--server', '--session', '-s', '--prompt', '--log-level', '--completions']),
  },
};

/** Claude Code's model aliases always point at the latest model of each family. Offered until Claude Code has listed its own. */
export const CLAUDE_MODELS: ModelOption[] = [
  { id: 'opus', label: 'Opus (latest)', efforts: CLAUDE_EFFORTS },
  { id: 'sonnet', label: 'Sonnet (latest)', efforts: CLAUDE_EFFORTS },
  { id: 'haiku', label: 'Haiku (latest)', efforts: CLAUDE_EFFORTS },
  { id: 'fable', label: 'Fable (latest)', efforts: CLAUDE_EFFORTS },
];

/** Finds the agent's program: the configured path, then its usual places, then PATH. */
export function findProgram(def: AgentDef, configured?: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (configured) return fs.existsSync(configured) ? configured : undefined;
  const onPath = (env.PATH ?? '')
    .split(';')
    .filter(Boolean)
    .map((d) => path.join(d.replace(/^"|"$/g, ''), def.image));
  return [...def.candidates(), ...onPath].find((p) => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  });
}

/** The command for a new session (the folder is set by the terminal tab). */
export function launchCommand(exe: string, req: Pick<LaunchRequest, 'agent' | 'model' | 'effort' | 'remote'>): string[] {
  const model = req.model?.trim();
  const effort = req.effort;
  switch (req.agent) {
    case 'claude':
      // --remote-control takes an optional name, so it goes last.
      return [exe, ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : []), ...(req.remote ? ['--remote-control'] : [])];
    case 'codex':
      // Remote control is the daemon's, not the session's: a session that joins the running daemon is reachable.
      // Otherwise --no-daemon: without it Codex tries to start the daemon itself, and before 0.157.1 it quits when
      // the window it runs in cannot detach one ("host Job Object prevents daemon detachment").
      // Codex has no flag of its own for the level.
      return [exe, ...(model ? ['-m', model] : []), ...(effort ? ['-c', `model_reasoning_effort=${effort}`] : []), ...(req.remote ? [] : ['--no-daemon'])];
    case 'antigravity':
      // The level is part of the model's id here (see efforts.ts); alone, it is for the default model.
      return [exe, ...(model ? ['--model', model] : effort ? ['--effort', effort] : []), ...(req.remote ? ['--remote-control'] : [])];
    case 'opencode':
      return [exe];
  }
}

/** The first argument that is a subcommand or prompt, skipping flags and their values. */
export function firstWord(args: string[], valueFlags: ReadonlySet<string>): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('-')) {
      if (!a.includes('=') && valueFlags.has(a)) i++;
      continue;
    }
    return a.toLowerCase();
  }
  return undefined;
}

/** A terminal session of this agent (not its background service, a one-off command, or an app's own copy). */
export function isSessionProcess(def: AgentDef, p: ProcInfo): boolean {
  if (p.name.toLowerCase() !== def.image) return false;
  // The Codex app and others ship their own copy inside WindowsApps for their internal servers.
  if (/\\WindowsApps\\/i.test(p.exe ?? '')) return false;
  const args = splitCommandLine(p.cmd ?? '').slice(1);
  if (args.some((a) => ['--version', '-V', '-v', '--help', '-h'].includes(a))) return false;
  const word = firstWord(args, def.valueFlags);
  return word === undefined || !def.notSessions.has(word);
}

export function hasFlag(cmd: string | undefined, flag: string): boolean {
  return splitCommandLine(cmd ?? '').some((a) => a === flag || a.startsWith(`${flag}=`));
}

/** "1.2.3" from version output like "codex-cli 0.157.0", "2.1.328 (Claude Code)" or "opencode v2.3.2". */
export function parseVersion(text: string): string | undefined {
  return /(?:^|[^\d.])(\d+\.\d+\.\d+(?:-[\w.]+)?)/.exec(text)?.[1];
}

/** a < b for dotted versions (non-numeric parts count as 0). */
export function versionLess(a: string, b: string): boolean {
  const pa = a.split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  const pb = b.split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d < 0;
  }
  return false;
}
