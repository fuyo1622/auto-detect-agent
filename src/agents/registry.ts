// The agents on this PC: installed or not, signed in, remote control, quotas, models and the folders they know.
// Everything is read through each agent's own commands and files; their logins are never read or reused.
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NODE_FOR_SCRIPTS, type Config } from '../config.ts';
import { runCli, type CliResult } from '../launch.ts';
import type { Logger } from '../log.ts';
import type { Store } from '../store.ts';
import type { TailscaleStatus } from '../tailscale.ts';
import { AGENT_IDS, type AgentAction, type AgentId, type AgentRemote, type AgentStatus, type AgentUpdate, type FolderOption, type ModelOption, type QuotaWindow, type SessionView } from '../types.ts';
import { baseName, normPath, readJsonFile } from '../util.ts';
import { probeCodex, type CodexProbe } from './codex-rpc.ts';
import { type ClaudeModelsProber, ClaudeModelsReader, probeClaudeModels } from './claude-models.ts';
import type { ClaudeServer, ClaudeServerStatus } from './claude-server.ts';
import { type ClaudeUsageProber, ClaudeUsageReader, probeClaudeUsage } from './claude-usage.ts';
import { groupLevels } from './efforts.ts';
import { AGENTS, findProgram, parseVersion, versionLess } from './defs.ts';
import {
  codexRemoteState,
  parseAgyModels,
  parseAgyRemote,
  parseAgyUsage,
  parseClaudeAuth,
  parseCodexLogin,
  parseCodexModels,
  parseCodexRateLimits,
  parseOpencodeAuth,
  parseOpencodePair,
  parseOpencodeService,
} from './parse.ts';
import { fetchLatest, lastLines, runUpdater, UPDATERS } from './updates.ts';

export type Runner = (file: string, args: string[], timeoutMs?: number) => Promise<CliResult>;
export type CodexProber = (exe: string, args: string[], timeoutMs?: number) => Promise<CodexProbe>;

/** The parts of Tailscale the opencode phone link needs. */
export interface TailscaleLike {
  readonly status: TailscaleStatus;
  refresh(force?: boolean): Promise<TailscaleStatus>;
  serveOther(httpsPort: number, target: string | undefined): Promise<{ ok: boolean; message: string }>;
}

export interface AgentsDeps {
  cfg: Config;
  store: Store;
  log: Logger;
  tailscale?: TailscaleLike;
  /** Live sessions, to count Claude sessions with Remote Control on. */
  sessions?: () => SessionView[];
  /** Claude Code's always-on remote control. */
  claudeServer?: ClaudeServer;
  /** The ChatGPT app (with Codex in it) is open on this PC. */
  codexAppOpen?: () => boolean;
  run?: Runner;
  probeCodex?: CodexProber;
  probeClaude?: ClaudeUsageProber;
  probeClaudeModels?: ClaudeModelsProber;
  /** Looks up the newest version of an npm package. */
  fetchLatest?: (pkg: string, tag: string) => Promise<string | undefined>;
  /** Folders not worth offering (temp and scratch folders). Tests replace it, since their folders are in temp. */
  isScratch?: (p: string) => boolean;
}

export interface RemoteChange {
  id: AgentId;
  name: string;
  from: AgentRemote['state'];
  to: AgentRemote['state'];
  detail?: string;
  /** Changed by an action from Agent Monitor (not worth an alert). */
  expected: boolean;
}

/** The installed version changed, by an update from here or by the user or the program itself. */
export interface VersionChange {
  id: AgentId;
  name: string;
  from: string;
  to: string;
}

/** Codex releases before this can't start the remote-control daemon on Windows (openai/codex#44503). */
export const CODEX_REMOTE_MIN = '0.157.1';
const CODEX_STANDBY = 'Codex remote control is on standby: the ChatGPT app on this PC has the connection.';
/** Antigravity's service notes every few seconds that it is alive. */
const AGY_BEAT_MS = 2 * 60_000;
const MODELS_TTL_MS = 6 * 3600_000;
const FOLDERS_TTL_MS = 30_000;
/** The refresh button asks Claude Code for its limits again when the last answer is older than this. */
const CLAUDE_USAGE_FORCED_MS = 60_000;
const EXPECT_CHANGE_MS = 3 * 60_000;
const LATEST_TTL_MS = 6 * 3600_000;
const LATEST_RETRY_MS = 30 * 60_000;

export class Agents extends EventEmitter {
  list: AgentStatus[] = [];
  /** Also used by the workspace, so both ask Claude Code for its limits only once. */
  readonly claudeUsage: ClaudeUsageReader;
  readonly claudeModels: ClaudeModelsReader;
  private readonly d: AgentsDeps;
  private readonly run: Runner;
  private readonly runUpdate: Runner;
  private readonly probe: CodexProber;
  private refreshing: Promise<void> | undefined;
  private again = false;
  private lastForcedAt = 0;
  private timer: NodeJS.Timeout | undefined;
  private readonly versions = new Map<string, string | undefined>();
  private readonly models = new Map<AgentId, { at: number; list: ModelOption[] }>();
  private folderCache: { at: number; list: FolderOption[] } | undefined;
  /** Agent -> until when a remote-control change is ours (from an action), not a drop. */
  private readonly expectChange = new Map<AgentId, number>();
  private opencodePort: number | undefined;
  /** Claude Code's version and what it said about its login, last time. */
  private claudeLogin = '';
  private readonly latest = new Map<AgentId, { at: number; version?: string }>();
  private readonly updates = new Map<AgentId, Pick<AgentUpdate, 'state' | 'message' | 'at'>>();

  constructor(d: AgentsDeps) {
    super();
    this.d = d;
    // A .js/.mjs program is a stand-in (tests and dry-run copies): run it with Node.
    this.run = d.run ?? ((file, args, ms) => runCli(...viaNode(file, args), ms));
    this.runUpdate = d.run ?? ((file, args, ms) => runUpdater(...viaNode(file, args), ms));
    this.probe = d.probeCodex ?? ((exe, args, ms) => probeCodex(...viaNode(exe, args), ms));
    const own = () => {
      fs.mkdirSync(d.cfg.paths.data, { recursive: true });
      return d.cfg.paths.data;
    };
    this.claudeUsage = new ClaudeUsageReader(d.probeClaude ?? ((exe, env) => probeClaudeUsage(exe, env, own())));
    this.claudeModels = new ClaudeModelsReader(d.probeClaudeModels ?? ((exe, env, cwd) => probeClaudeModels(exe, env, cwd ?? own())));
    this.list = this.enabled().map((id) => ({ ...blank(id, Date.now()), pending: true }));
  }

  start(): void {
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), Math.max(1, this.d.cfg.agentRefreshMinutes) * 60_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  get(id: AgentId): AgentStatus | undefined {
    return this.list.find((a) => a.id === id);
  }

  /** Path of the agent's program, when it is installed. */
  exe(id: AgentId): string | undefined {
    if (!this.enabled().includes(id)) return undefined;
    return findProgram(AGENTS[id], this.d.cfg.agents[id]?.command);
  }

  /** Re-check everything. Forced checks (the refresh button) run at most every 10 seconds. */
  async refresh(force = false): Promise<void> {
    if (force) {
      if (Date.now() - this.lastForcedAt < 10_000 && this.refreshing) return this.refreshing;
      this.lastForcedAt = Date.now();
    }
    void this.lookUpLatest(force);
    if (this.refreshing) {
      this.again = true;
      return this.refreshing;
    }
    this.refreshing = (async () => {
      try {
        do {
          this.again = false;
          await this.check();
        } while (this.again);
      } catch (e) {
        this.d.log.error('agent check failed:', e);
      } finally {
        this.refreshing = undefined;
      }
    })();
    return this.refreshing;
  }

  /** Remote control is about to change because of an action here: don't report it as dropped. */
  expect(id: AgentId): void {
    this.expectChange.set(id, Date.now() + EXPECT_CHANGE_MS);
  }

  /** Claude's state comes from the list of sessions and programs, which changes more often than agents are checked. */
  withSessions(sessions: SessionView[]): AgentStatus[] {
    return this.list.map((a) => (a.id === 'claude' && a.installed ? this.withClaudeRemote(a, sessions) : a));
  }

  private withClaudeRemote(a: AgentStatus, sessions: SessionView[]): AgentStatus {
    const server = this.d.claudeServer?.status();
    const actions: AgentAction[] = a.actions.filter((x) => x !== 'remote-on' && x !== 'remote-off');
    if (server?.running.length || server?.wanted) actions.push('remote-off');
    else if (server && a.signedIn !== false) actions.push('remote-on');
    return { ...a, remote: claudeRemote(sessions, server), actions };
  }

  // ------------------------------------------------------------- remote control

  /**
   * Turns the agent's always-on remote control on or off (Codex and Antigravity daemons, opencode's phone address, Claude
   * Code's own program for one folder).
   */
  async setRemote(id: AgentId, on: boolean, folder?: string): Promise<string> {
    const exe = this.exe(id);
    if (!exe) throw new Error(`${AGENTS[id].name} is not installed.`);
    this.expect(id);
    let message: string;
    if (id === 'codex' || id === 'antigravity') {
      const r = await this.run(exe, ['remote-control', on ? 'start' : 'stop'], 90_000);
      if (r.code !== 0) {
        // Codex starts its service and still fails when the ChatGPT app holds the connection: look what came of it.
        await this.refresh();
        if (on && id === 'codex' && this.get(id)?.remote.state === 'standby') return CODEX_STANDBY;
        // Codex also prints its steps, one JSON object per line.
        const out = clean(`${r.stdout}\n${r.stderr}`.replace(/^\s*\{".*$/gm, ''));
        throw new Error(out || r.error || `${AGENTS[id].name} could not ${on ? 'start' : 'stop'} remote control.`);
      }
      message = on ? `${AGENTS[id].name} remote control is starting.` : `${AGENTS[id].name} remote control is off.`;
    } else if (id === 'opencode') {
      const ts = this.d.tailscale;
      if (!ts) throw new Error('Tailscale is not available.');
      if (on) {
        if (!(await ts.refresh(true)).running) throw new Error('Turn on Tailscale on this PC first.');
        const port = this.opencodePort ?? (await this.opencodeService(exe)).port;
        if (!port) throw new Error('The opencode service is not running. Start an opencode session first.');
        const r = await ts.serveOther(this.d.cfg.opencodePhonePort, `http://127.0.0.1:${port}`);
        if (!r.ok) throw new Error(r.message);
        message = 'opencode can now be opened from your phone.';
      } else {
        const r = await ts.serveOther(this.d.cfg.opencodePhonePort, undefined);
        if (!r.ok) throw new Error(r.message);
        message = 'opencode is no longer reachable from your phone.';
      }
    } else {
      const server = this.d.claudeServer;
      if (!server) throw new Error('Claude Code turns Remote Control on per session: start a session with Remote Control on.');
      if (on && !folder) throw new Error('Choose a folder.');
      await (on ? server.start(folder!) : server.stop());
      message = on ? `${AGENTS[id].name} remote control is on.` : `${AGENTS[id].name} remote control is off.`;
    }
    await this.refresh();
    return on && id === 'codex' && this.get(id)?.remote.state === 'standby' ? CODEX_STANDBY : message;
  }

  /** A one-time link (5 minutes) that opens opencode's web app on the phone. */
  async phoneLink(id: AgentId): Promise<string> {
    if (id !== 'opencode') throw new Error('Only opencode uses a phone link.');
    const exe = this.exe(id);
    if (!exe) throw new Error('opencode is not installed.');
    const base = this.opencodeBase();
    if (!base) throw new Error('Turn on phone access for opencode first.');
    const r = await this.run(exe, ['pair', '--url', base], 30_000);
    const link = parseOpencodePair(`${r.stdout}\n${r.stderr}`);
    if (!link) throw new Error(clean(`${r.stdout}\n${r.stderr}`) || 'opencode did not print a link.');
    return link;
  }

  /** What Claude Code asks on the PC before its always-on remote control can run in this folder. */
  asksFirst(folder: string): 'consent' | 'trust' | undefined {
    return this.d.claudeServer?.asksFirst(folder);
  }

  // ------------------------------------------------------------- updates

  updating(id: AgentId): boolean {
    return this.updates.get(id)?.state === 'running';
  }

  /** Open terminal sessions of this agent: they keep the old version until they are restarted. */
  openSessions(id: AgentId): number {
    return (this.d.sessions?.() ?? []).filter((s) => s.agent === id && s.alive).length;
  }

  /** The vendor's own command, e.g. "codex update". */
  updateCommand(id: AgentId): string {
    return [AGENTS[id].image.replace('.exe', ''), ...UPDATERS[id].args].join(' ');
  }

  /** Runs the vendor's own updater and reports what changed. Throws when it did not work. */
  async update(id: AgentId): Promise<string> {
    const { name } = AGENTS[id];
    const exe = this.exe(id);
    if (!exe) throw new Error(`${name} is not installed.`);
    if (this.updating(id)) throw new Error(`${name} is already being updated.`);
    this.setUpdate(id, 'running', `Updating with ${this.updateCommand(id)}…`);
    let message: string;
    try {
      const from = await this.version(exe);
      const r = await this.runUpdate(exe, UPDATERS[id].args);
      this.versions.clear();
      const to = await this.version(this.exe(id) ?? exe);
      const latest = this.latest.get(id)?.version;
      const said = lastLines(r);
      if (from && to && from !== to) {
        message = `${name} was updated from ${from} to ${to}.`;
        if (id === 'codex' && this.get(id)?.remote.state === 'on') message += ' Turn its remote control off and on to use the new version there.';
      } else if (r.stillRunning) {
        throw new Error(`${name}: ${r.error}. Its updater is still running, so wait before you try again.`);
      } else if (r.code !== 0) {
        throw new Error(`${name} could not be updated${said ? `: ${said}` : '.'} You can also run "${this.updateCommand(id)}" in a terminal.`);
      } else if (to && latest && versionLess(to, latest)) {
        throw new Error(`The updater finished, but ${name} is still ${to}.${said ? ` It said: ${said}` : ''}`);
      } else {
        message = `${name}${to ? ` ${to}` : ''} is already the newest version.`;
      }
    } catch (e) {
      this.setUpdate(id, 'failed', (e as Error).message);
      void this.refresh();
      throw e;
    }
    // Checked again first, so "updated" never shows next to the old version.
    await this.refresh();
    this.setUpdate(id, 'done', message);
    return message;
  }

  private setUpdate(id: AgentId, state: AgentUpdate['state'], message: string): void {
    this.updates.set(id, { state, message, at: Date.now() });
    this.list = this.list.map((a) => (a.id === id ? this.withUpdate(a) : a));
    this.emit('update', this.list);
  }

  /** Adds what is known about newer versions, and the Update action when there is something to do. */
  private withUpdate(a: AgentStatus): AgentStatus {
    if (!a.installed) return a;
    const latest = this.latest.get(a.id)?.version;
    const available = !!(latest && a.version && versionLess(a.version, latest));
    const last = this.updates.get(a.id);
    const update: AgentUpdate = { latest, available, state: 'idle', ...last };
    const actions: AgentAction[] = a.actions.filter((x) => x !== 'update');
    // With no version to compare, the vendor's updater is the one that checks.
    if (update.state !== 'running' && (available || !latest)) actions.push('update');
    return { ...a, update, actions };
  }

  /** Asks for the newest versions when the last answer is old. Never delays or fails the other checks. */
  private async lookUpLatest(force: boolean): Promise<void> {
    if (!this.d.cfg.checkUpdates) return;
    const ask = this.d.fetchLatest ?? ((pkg, tag) => fetchLatest(this.d.cfg.updateRegistry, pkg, tag));
    const found = await Promise.all(
      this.enabled().map(async (id) => {
        const exe = this.exe(id);
        const src = exe && UPDATERS[id].source?.(exe, this.d.cfg);
        const c = this.latest.get(id);
        const ttl = force ? 60_000 : c?.version ? LATEST_TTL_MS : LATEST_RETRY_MS;
        if (!src || (c && Date.now() - c.at < ttl)) return false;
        this.latest.set(id, { at: Date.now(), version: c?.version }); // also keeps a second check from asking again
        try {
          const version = await ask(src.pkg, src.tag);
          if (version) this.latest.set(id, { at: Date.now(), version });
          return !!version && version !== c?.version;
        } catch (e) {
          this.d.log.info(`could not look up the newest ${AGENTS[id].name}: ${(e as Error).message}`);
          return false;
        }
      }),
    );
    if (!found.some(Boolean)) return;
    this.list = this.list.map((a) => this.withUpdate(a));
    this.emit('update', this.list);
  }

  // ------------------------------------------------------------- folders

  /** Folders to start agents in: the ones the agents trust, plus the ones started from here. Existing ones only. */
  folders(): FolderOption[] {
    if (this.folderCache && Date.now() - this.folderCache.at < FOLDERS_TTL_MS) return this.folderCache.list;
    const byKey = new Map<string, FolderOption>();
    const add = (p: string, agent?: AgentId, at?: number) => {
      if (!p || !path.isAbsolute(p) || (this.d.isScratch ?? isScratch)(p)) return;
      const key = normPath(p);
      let f = byKey.get(key);
      if (!f) {
        if (!isDir(p)) return;
        const real = realCase(p);
        f = { path: real, name: baseName(real) ?? real, trustedBy: [] };
        byKey.set(key, f);
      }
      if (agent && !f.trustedBy.includes(agent)) f.trustedBy.push(agent);
      if (at && (!f.lastUsedAt || at > f.lastUsedAt)) f.lastUsedAt = at;
    };
    const { paths } = this.d.cfg;

    // Claude Code: projects whose trust prompt was accepted.
    const claude = readJsonFile<any>(paths.claudeJson);
    for (const [p, v] of Object.entries<any>(claude?.projects ?? {})) {
      if (v?.hasTrustDialogAccepted) add(p.replace(/\//g, '\\'), 'claude', typeof v.lastStartTime === 'number' ? v.lastStartTime : undefined);
    }
    // Codex: [projects.'<path>'] with trust_level = "trusted".
    for (const p of codexTrusted(readText(path.join(paths.codexHome, 'config.toml')))) add(p, 'codex');
    // Antigravity CLI: trustedWorkspaces.
    const agy = readJsonFile<any>(path.join(paths.agyHome, 'settings.json'));
    for (const p of Array.isArray(agy?.trustedWorkspaces) ? agy.trustedWorkspaces : []) if (typeof p === 'string') add(p, 'antigravity');
    // Started from Agent Monitor before.
    for (const l of Object.values(this.d.store.data.launched)) add(l.path, undefined, l.at);

    // Claude Code trusts what is inside a folder it trusts: also a new one, which it has no record of yet.
    const trusted = [...byKey].filter(([, f]) => f.trustedBy.includes('claude')).map(([key]) => (key.endsWith('\\') ? key : `${key}\\`));
    for (const [key, f] of byKey) if (!f.trustedBy.includes('claude') && trusted.some((t) => key.startsWith(t))) f.trustedBy.push('claude');

    const list = [...byKey.values()].sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0) || a.name.localeCompare(b.name)).slice(0, 60);
    this.folderCache = { at: Date.now(), list };
    return list;
  }

  /** After a launch: remember the folder, so the phone can pick it next time. */
  rememberFolder(p: string): void {
    const launched = this.d.store.data.launched;
    launched[normPath(p)] = { path: p, at: Date.now() };
    const keys = Object.keys(launched).sort((a, b) => launched[b].at - launched[a].at);
    for (const k of keys.slice(40)) delete launched[k];
    this.d.store.save();
    this.folderCache = undefined;
  }

  // ------------------------------------------------------------- checks

  private enabled(): AgentId[] {
    return AGENT_IDS.filter((id) => this.d.cfg.agents[id]?.enabled !== false);
  }

  private async check(): Promise<void> {
    const now = Date.now();
    const next = await Promise.all(
      this.enabled().map(async (id) => {
        try {
          return await this.checkOne(id, now);
        } catch (e) {
          this.d.log.warn(`checking ${id} failed:`, (e as Error).message);
          return { ...(this.get(id) ?? blank(id, now)), problem: `Could not check: ${(e as Error).message}`, checkedAt: now };
        }
      }),
    );
    const before = new Map(this.list.map((a) => [a.id, a]));
    this.list = next.map((a) => this.withUpdate(a));
    for (const a of next) {
      const prev = before.get(a.id);
      if (prev?.version && a.version && prev.version !== a.version) {
        const change: VersionChange = { id: a.id, name: a.name, from: prev.version, to: a.version };
        this.emit('version-changed', change);
      }
      if (!prev || prev.pending || prev.remote.state === a.remote.state) continue;
      const until = this.expectChange.get(a.id) ?? 0;
      const change: RemoteChange = { id: a.id, name: a.name, from: prev.remote.state, to: a.remote.state, detail: a.remote.detail, expected: Date.now() < until };
      this.emit('remote-changed', change);
    }
    this.emit('update', this.list);
  }

  private async checkOne(id: AgentId, now: number): Promise<AgentStatus> {
    const def = AGENTS[id];
    const exe = this.exe(id);
    const status = blank(id, now);
    if (!exe) return status;
    status.installed = true;
    status.version = await this.version(exe);
    status.actions = ['refresh'];
    switch (id) {
      case 'claude':
        await this.checkClaude(exe, status);
        break;
      case 'codex':
        await this.checkCodex(exe, status);
        break;
      case 'antigravity':
        await this.checkAgy(exe, status);
        break;
      case 'opencode':
        await this.checkOpencode(exe, status);
        break;
    }
    if (status.signedIn === false && !status.problem) status.problem = `Not signed in. Run ${def.image.replace('.exe', '')} once in a terminal to sign in.`;
    return status;
  }

  private async version(exe: string): Promise<string | undefined> {
    let key = exe;
    try {
      key = `${exe}|${fs.statSync(exe).mtimeMs}`;
    } catch {
      /* checked again next time */
    }
    if (this.versions.has(key)) return this.versions.get(key);
    const r = await this.run(exe, ['--version'], 20_000);
    const v = parseVersion(`${r.stdout}\n${r.stderr}`);
    if (v) this.versions.set(key, v);
    return v;
  }

  private async checkClaude(exe: string, s: AgentStatus): Promise<void> {
    const r = await this.run(exe, ['auth', 'status'], 20_000);
    Object.assign(s, parseClaudeAuth(r.stdout));
    Object.assign(s, this.withClaudeRemote(s, this.d.sessions?.() ?? []));
    const login = `${s.version}\n${r.stdout}`;
    if (login !== this.claudeLogin) {
      this.claudeUsage.forget();
      this.claudeModels.forget();
    }
    this.claudeLogin = login;
    const models = await this.claudeModels.read(exe);
    if (models.error) this.d.log.debug(`could not read the models of Claude Code: ${models.error}`);
    s.models = models.list;
    if (s.signedIn === false) return;
    const usage = await this.claudeUsage.read(exe, process.env, Date.now() - this.lastForcedAt < 10_000 ? CLAUDE_USAGE_FORCED_MS : undefined);
    s.quota = usage.quota;
    s.quotaNote = usage.note;
  }

  private async checkCodex(exe: string, s: AgentStatus): Promise<void> {
    const login = await this.run(exe, ['login', 'status'], 20_000);
    Object.assign(s, parseCodexLogin(`${login.stdout}\n${login.stderr}`));
    s.models = parseCodexModels(readText(path.join(this.d.cfg.paths.codexHome, 'models_cache.json')));

    // The shared daemon is what remote control runs on. When it isn't running, ask a private server for the limits.
    let probe = await this.probe(exe, ['app-server', 'proxy'], 15_000);
    const { connected: daemon, silent } = probe;
    if (!daemon && s.signedIn !== false) probe = await this.probe(exe, ['app-server'], 20_000);
    if (probe.rateLimits) {
      const { quota, plan } = parseCodexRateLimits(probe.rateLimits);
      s.quota = quota;
      if (plan) s.plan = plan;
    } else if (s.signedIn !== false) {
      s.quotaNote = probe.error ? `could not be read (${probe.error})` : 'could not be read.';
    }

    const old = s.version && versionLess(s.version, CODEX_REMOTE_MIN);
    const remote: AgentRemote = { kind: 'daemon', state: 'off', url: AGENTS.codex.remoteApp!.url, app: 'ChatGPT' };
    if (daemon) {
      remote.state = codexRemoteState(probe.remoteStatus);
      // ChatGPT takes one connection per PC. While its app here has it, the service is refused ("Remote app server
      // already online"), says "errored" and keeps trying. Codex is reachable all the same, through the app.
      if (remote.state === 'error' && this.d.codexAppOpen?.()) remote.state = 'standby';
      remote.detail =
        remote.state === 'standby'
          ? 'The ChatGPT app open on this PC connects Codex to your phone. This connection takes over when that app closes.'
          : remote.state === 'on'
          ? `Connected${probe.serverName ? ` as ${probe.serverName}` : ''}. Open Codex in the ChatGPT app.`
          : remote.state === 'off'
            ? 'The Codex service runs without remote control.'
            : remote.state === 'starting'
              ? 'Connecting…'
              : remote.state === 'error'
                ? 'Remote control has an error. Turn it off and on again.'
                : `Status: ${probe.remoteStatus ?? 'unknown'}`;
    } else if (silent) {
      remote.state = 'unknown';
      remote.detail = 'The Codex service is running but did not answer.';
    } else {
      remote.detail = old
        ? `Off. Codex ${s.version} can’t start remote control on Windows: update it to ${CODEX_REMOTE_MIN} or later (codex update).`
        : this.d.codexAppOpen?.()
          ? 'Off. The ChatGPT app open on this PC can connect Codex to your phone by itself. Turn this on to reach Codex when that app is closed too.'
          : 'Off. Turn it on to reach Codex from the ChatGPT app.';
    }
    s.remote = remote;
    s.actions = ['refresh'];
    // Too old to start it: offer no button that is known to fail; the detail says to update.
    if (remote.state !== 'off') s.actions.push('remote-off');
    else if (!old || daemon) s.actions.push('remote-on');
  }

  private async checkAgy(exe: string, s: AgentStatus): Promise<void> {
    const [usage, rc] = await Promise.all([this.run(exe, ['usage'], 30_000), this.run(exe, ['remote-control', 'status'], 20_000)]);
    const quota = parseAgyUsage(usage.stdout);
    if (quota.length) {
      s.signedIn = true;
      s.plan = 'Google account';
      s.quota = quota;
    } else {
      const text = clean(`${usage.stdout}\n${usage.stderr}`);
      if (/sign|log ?in|auth/i.test(text)) s.signedIn = false;
      else s.quotaNote = text ? `could not be read (${text.split('\n')[0]})` : 'could not be read.';
    }
    const parsed = parseAgyRemote(`${rc.stdout}\n${rc.stderr}`);
    // Without administrator rights the service starts at sign-in instead of at boot, and `status` (which looks for the
    // boot task) says "not registered" while it runs. What the service itself writes down settles it.
    if (parsed.state === 'off' && agyServiceRuns(this.d.cfg.paths.agyHome)) parsed.state = 'on';
    s.remote = {
      kind: 'daemon',
      state: parsed.state,
      url: AGENTS.antigravity.remoteApp!.url,
      app: 'Antigravity',
      detail:
        parsed.state === 'on'
          ? `Always on${parsed.instance ? ` as ${parsed.instance}` : ''}. Start or continue sessions on antigravity.google.com.`
          : parsed.state === 'off'
            ? 'Off. Sessions started here still get remote control for themselves.'
            : parsed.detail,
    };
    s.actions = ['refresh', s.remote.state === 'off' ? 'remote-on' : 'remote-off'];
    s.models = await this.cachedModels('antigravity', async () => groupLevels(parseAgyModels((await this.run(exe, ['models'], 30_000)).stdout)));
  }

  private async checkOpencode(exe: string, s: AgentStatus): Promise<void> {
    const [auth, service] = await Promise.all([this.run(exe, ['auth', 'list'], 20_000), this.opencodeService(exe)]);
    Object.assign(s, parseOpencodeAuth(`${auth.stdout}\n${auth.stderr}`));
    s.quotaNote = 'not reported by opencode.';
    const ts = this.d.tailscale?.status;
    const target = ts?.proxies?.[String(this.d.cfg.opencodePhonePort)];
    const remote: AgentRemote = { kind: 'phone-link', state: 'off' };
    if (!service.port) {
      remote.detail = 'The opencode service is not running. It starts with an opencode session.';
    } else if (target === `http://127.0.0.1:${service.port}`) {
      remote.state = 'on';
      remote.detail = 'Open it on your phone with a one-time link.';
    } else if (target) {
      remote.state = 'error';
      remote.detail = 'The phone address points at an old opencode port. Turn it off and on again.';
    } else {
      remote.detail = ts?.running
        ? 'Off. Turn it on to open opencode from your phone (inside your tailnet only).'
        : ts?.installed
          ? 'Off. Start Tailscale on this PC first.'
          : 'Off. Needs Tailscale on this PC and your phone.';
    }
    s.remote = remote;
    s.actions = ['refresh'];
    if (service.port && ts?.running) s.actions.push(remote.state === 'off' ? 'remote-on' : 'remote-off');
    if (remote.state === 'on') s.actions.push('phone-link');
  }

  private async opencodeService(exe: string): Promise<{ url?: string; port?: number }> {
    const r = await this.run(exe, ['service', 'status'], 20_000);
    const s = parseOpencodeService(`${r.stdout}\n${r.stderr}`);
    this.opencodePort = s.port;
    return s;
  }

  private opencodeBase(): string | undefined {
    const ts = this.d.tailscale?.status;
    const port = this.d.cfg.opencodePhonePort;
    if (!ts?.dnsName || !ts.proxies?.[String(port)]) return undefined;
    return `https://${ts.dnsName}:${port}`;
  }

  private async cachedModels(id: AgentId, load: () => Promise<ModelOption[]>): Promise<ModelOption[]> {
    const c = this.models.get(id);
    if (c && Date.now() - c.at < MODELS_TTL_MS) return c.list;
    const list = await load();
    // A failed fetch keeps the last list and tries again next check.
    if (list.length) this.models.set(id, { at: Date.now(), list });
    return list.length ? list : (c?.list ?? []);
  }
}

/** Antigravity's remote-control service is alive: its process is there, and it said so moments ago. */
export function agyServiceRuns(home: string, now = Date.now()): boolean {
  const dir = path.join(home, 'daemon');
  const server = readJsonFile<{ pid?: number; mode?: string }>(path.join(dir, 'cli-server.json'));
  const claim = readJsonFile<{ ownerPid?: number; heartbeatAtNano?: number }>(path.join(dir, 'remote_control_v2.json'));
  if (server?.mode !== 'remote-control' || !server.pid || claim?.ownerPid !== server.pid) return false;
  if (!(now - (claim.heartbeatAtNano ?? 0) / 1e6 < AGY_BEAT_MS)) return false;
  try {
    process.kill(server.pid, 0); // only asks whether it exists
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function viaNode(file: string, args: string[]): [string, string[]] {
  return /\.m?js$/i.test(file) ? [NODE_FOR_SCRIPTS, [file, ...args]] : [file, args];
}

function blank(id: AgentId, now: number): AgentStatus {
  const def = AGENTS[id];
  return {
    id,
    name: def.name,
    vendor: def.vendor,
    installed: false,
    remote: { kind: def.remoteKind, state: 'unknown', url: def.remoteApp?.url, app: def.remoteApp?.name },
    quota: [] as QuotaWindow[],
    models: [],
    launchModels: def.launchModels,
    actions: [],
    checkedAt: now,
    installUrl: def.installUrl,
  };
}

function claudeRemote(sessions: SessionView[], server?: ClaudeServerStatus): AgentRemote {
  // Conversations end with the program they ran through; the list of sessions learns that a moment later.
  const ended = server && !server.running.length;
  const live = sessions.filter((s) => s.agent === 'claude' && s.alive && !(ended && s.viaServer));
  const on = live.filter((s) => s.rc.state === 'on').length;
  const remote: AgentRemote = { kind: 'session', state: on ? 'on' : 'off', url: AGENTS.claude.remoteApp!.url, app: 'Claude' };
  const reachable = on ? `${on} of ${live.length} session${live.length === 1 ? '' : 's'} reachable from the Claude app.` : '';
  const place = (folder?: string) => ({ folder, name: baseName(folder) ?? folder });

  if (server?.running.length) {
    const ready = server.running.filter((s) => s.ready);
    remote.always = server.running.map((s) => place(s.folder));
    if (!ready.length) return { ...remote, state: on ? 'on' : 'starting', detail: 'Connecting to Claude.' };
    const names = remote.always.map((f) => f.name).filter(Boolean).join(', ');
    return {
      ...remote,
      state: 'on',
      url: ready.find((s) => s.url)?.url ?? remote.url,
      detail: [names ? `Always on in ${names}.` : 'Always on.', 'Start new conversations there in the Claude app.', on ? `Sessions reachable now: ${on} of ${live.length}.` : ''].filter(Boolean).join(' '),
    };
  }
  if (server?.wanted) {
    const f = place(server.wanted);
    return { ...remote, always: [f], state: server.error ? 'error' : 'starting', detail: server.error ? `It should be on in ${f.name}, but it stopped. Agent Monitor keeps trying. ${server.error}` : 'Connecting to Claude.' };
  }
  const choice = server ? 'Turn it on for a folder to start conversations there from the Claude app.' : '';
  return {
    ...remote,
    detail: on
      ? [reachable, choice].filter(Boolean).join(' ')
      : choice || (live.length ? 'No session has Remote Control on. Start one with it on, or reconnect one.' : 'Each session turns it on for itself. Start one with Remote Control on.'),
  };
}

/** Codex's config.toml: [projects.'<path>'] (or "<path>") tables with trust_level = "trusted". */
export function codexTrusted(toml: string): string[] {
  const out: string[] = [];
  let current: string | undefined;
  for (const raw of toml.split(/\r?\n/)) {
    const line = raw.trim();
    const table = /^\[projects\.(?:'([^']+)'|"((?:[^"\\]|\\.)+)")\]$/.exec(line);
    if (table) {
      current = table[1] ?? table[2].replace(/\\\\/g, '\\').replace(/\\"/g, '"');
      continue;
    }
    if (line.startsWith('[')) current = undefined;
    else if (current && /^trust_level\s*=\s*["']trusted["']/.test(line)) out.push(current);
  }
  return out;
}

/** Claude app's scratch folders and temp folders aren't places to start a session in. */
export function isScratch(p: string): boolean {
  const n = normPath(p);
  const tmp = normPath(os.tmpdir());
  return n.startsWith(tmp + '\\') || n === tmp || /\\appdata\\((roaming|local)\\claude.*\\scratch-workspaces|local\\temp)\\/.test(n);
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** The folder's name as it is on disk (configs often store it lower-cased). */
function realCase(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return p;
  }
}

function readText(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function clean(s: string): string {
  return s
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .join('\n')
    .slice(0, 600);
}
