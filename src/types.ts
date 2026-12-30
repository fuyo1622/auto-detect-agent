import type { Lang } from './i18n.ts';

export type Host = 'cli' | 'desktop';

/** The coding agents Agent Monitor knows. Each runs through its own official program and subscription. */
export type AgentId = 'claude' | 'codex' | 'antigravity' | 'opencode';
export const AGENT_IDS: readonly AgentId[] = ['claude', 'codex', 'antigravity', 'opencode'];

/**
 * What the phone shows for a session, worst first. `running` is for agents whose busy/idle state can't be read
 * (everything but Claude Code): the process is there, nothing more is known.
 */
export type Health = 'dead' | 'rc-lost' | 'working' | 'waiting' | 'running' | 'ended';

export const PROBLEM_HEALTHS: ReadonlySet<Health> = new Set<Health>(['dead', 'rc-lost']);

export type RcState = 'on' | 'off' | 'unknown' | 'n/a';
export type Phase = 'busy' | 'idle' | 'unknown';

export type SessionAction =
  | 'reconnect' // restart a terminal session in Windows Terminal with Remote Control on
  | 'resume' // the terminal session is gone: open it again with Remote Control on
  | 'restart-app' // restart the Claude app (the fix for its sessions)
  | 'start-app' // start the Claude app again
  | 'dismiss'; // hide a closed session from the list

export type AppId = 'claude-desktop';
export type AppAction = 'restart' | 'start';

/** How to bring a session back in a terminal. */
export interface ResumeSpec {
  cwd: string;
  /** Executable plus arguments. */
  command: string[];
  title: string;
}

/** Everything known about one session, before health is derived. */
export interface SessionFacts {
  key: string;
  /** Missing means Claude Code. */
  agent?: AgentId;
  host: Host;
  title: string;
  cwd?: string;
  pid?: number;
  procStartMs?: number;
  sessionId?: string;
  alive: boolean;
  phase: Phase;
  startedAt?: number;
  lastActivityAt?: number;
  /** Whether Claude's own session registry still lists this process. */
  registered: boolean;
  /** A record says the session existed but its process is gone. */
  staleRecord: boolean;
  /** For gone sessions: was it working when it went away? */
  lastKnownBusy: boolean;
  /** Gone because it was closed from here (Reconnect, app restart), so it is not a crash. */
  stoppedByUser?: boolean;
  rcExpected: boolean;
  rcState: RcState;
  rcUrl?: string;
  resume?: ResumeSpec;
  appRunning?: boolean;
  /** Started from the Claude app, through `claude remote-control`: that program runs it, not a terminal. */
  viaServer?: boolean;
}

export interface SessionView {
  key: string;
  agent: AgentId;
  host: Host;
  title: string;
  folder?: string;
  cwd?: string;
  pid?: number;
  sessionId?: string;
  /** The conversation of the workspace that goes on in this session, if it is one of those. */
  conversationId?: string;
  /** Started from the Claude app, through Claude Code's always-on remote control. */
  viaServer?: boolean;
  alive: boolean;
  busy: boolean;
  /** Known to be idle (Claude's own status says so), so it is safe to restart. */
  idle: boolean;
  health: Health;
  detail: string;
  healthSince: number;
  /** Whether the current state is worth a push notification. */
  notify: boolean;
  startedAt?: number;
  lastActivityAt?: number;
  /** `app`: where the session continues remotely ("Claude", "ChatGPT", "Antigravity"). */
  rc: { expected: boolean; state: RcState; url?: string; app?: string };
  actions: SessionAction[];
}

export interface AppStatus {
  id: AppId;
  name: string;
  installed: boolean;
  running: boolean;
  pid?: number;
  actions: AppAction[];
}

export interface ActionLogEntry {
  at: number;
  target: string;
  action: string;
  ok: boolean;
  message: string;
  by: string;
}

export interface PublicState {
  agent: {
    version: string;
    host: string;
    startedAt: number;
    now: number;
    publicUrl?: string;
    awake: boolean;
    lastWakeAt?: number;
    helper: 'ok' | 'fallback' | 'down';
    settings: Settings;
  };
  apps: AppStatus[];
  agents: AgentStatus[];
  sessions: SessionView[];
  activity: ActionLogEntry[];
}

/** One usage window of a subscription, e.g. "5 hours: 12% used, resets at 14:00". */
export interface QuotaWindow {
  label: string;
  usedPercent: number;
  /** Unix ms. */
  resetsAt?: number;
}

/**
 * How the agent's own remote control works:
 * - session: each session turns it on for itself (Claude Code, Antigravity `--remote-control`). Claude Code can also
 *   be on for a folder: `always`
 * - daemon: one background service carries every session (Codex, Antigravity `remote-control start`)
 * - phone-link: the agent serves its own web app; the phone opens a one-time link to it (opencode)
 */
export type RemoteKind = 'session' | 'daemon' | 'phone-link';
/** standby: this service waits because another program on the PC already holds the agent's connection (Codex: the ChatGPT app). */
export type RemoteState = 'on' | 'standby' | 'off' | 'starting' | 'error' | 'unknown';

export type AgentAction = 'remote-on' | 'remote-off' | 'phone-link' | 'refresh' | 'update';

/** Whether a newer version of the agent's program exists, and how its last update from here went. */
export interface AgentUpdate {
  /** The newest version the vendor publishes, when it can be looked up. */
  latest?: string;
  /** `latest` is newer than the installed version. */
  available: boolean;
  state: 'idle' | 'running' | 'done' | 'failed';
  message?: string;
  /** When `state` last changed. */
  at?: number;
}

export interface AgentRemote {
  kind: RemoteKind;
  state: RemoteState;
  /** One line for the phone, e.g. "Connected as DESKTOP-1", "Update Codex first". */
  detail?: string;
  /** Where the phone continues: the vendor's app or site. */
  url?: string;
  /** Name of that app or site, e.g. "ChatGPT", "Claude". */
  app?: string;
  /** Claude Code: the folders its always-on remote control runs in, or should run in. */
  always?: { folder?: string; name?: string }[];
}

export interface ModelOption {
  id: string;
  label: string;
  /** Thinking levels this model takes, lowest first. None: there is nothing to choose. */
  efforts?: string[];
  /** The level it uses when none is chosen, where that is known. */
  defaultEffort?: string;
  /** The agent uses this one when none is chosen. */
  isDefault?: boolean;
}

export interface AgentStatus {
  id: AgentId;
  name: string;
  vendor: string;
  installed: boolean;
  version?: string;
  update?: AgentUpdate;
  /** Signed in to the subscription (undefined: could not tell). */
  signedIn?: boolean;
  /** Plan or login kind, e.g. "Claude Pro", "ChatGPT Plus", "Google account". */
  plan?: string;
  remote: AgentRemote;
  quota: QuotaWindow[];
  /** Why there is no quota, e.g. "not reported by opencode." */
  quotaNote?: string;
  models: ModelOption[];
  /** Launching a session takes a model choice (otherwise the agent picks its default). */
  launchModels: boolean;
  actions: AgentAction[];
  /** Something to fix, e.g. "Not signed in: run codex login". */
  problem?: string;
  checkedAt: number;
  /** Not checked yet (just after Agent Monitor started). */
  pending?: boolean;
  installUrl: string;
}

/** A folder an agent can be started in. */
export interface FolderOption {
  path: string;
  name: string;
  /** Agents that already trust this folder (no trust prompt in the terminal). */
  trustedBy: AgentId[];
  lastUsedAt?: number;
}

export interface LaunchRequest {
  agent: AgentId;
  cwd: string;
  model?: string;
  /** Thinking level, one of the model's `efforts`. */
  effort?: string;
  /** Start with the agent's remote control on (where the agent turns it on per session). */
  remote: boolean;
}

export type KeepAwake = 'off' | 'while-working' | 'always';

export interface Settings {
  keepAwake: KeepAwake;
  autoReconnect: boolean;
  /** Open Tailscale when Agent Monitor starts and it is off. Changed on the PC only. */
  startTailscale: boolean;
  /** Where phones make new folders. Missing: where most of the known ones are. Changed on the PC only. */
  newFoldersIn?: string;
  /** The language of the pages on this PC, for the tray icon. Missing: that of Windows. */
  language?: Lang;
}

export interface NotifyPrefs {
  /** Remote Control lost, or a session stopped unexpectedly. */
  problems: boolean;
  /** The PC woke up or came back online. */
  system: boolean;
  /** Workspace: an agent needs approval, a long reply finished, a usage limit was reached. Missing: on. */
  workspace?: boolean;
  /** The same on the other computers this PC is paired with. Only for phones that may use them. Missing: on. */
  hosts?: boolean;
}
