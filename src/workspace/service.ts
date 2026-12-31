// The workspace as the servers see it: opens the database, builds the adapters and the engine, and serves /api/ws/*.
// Account administration (profiles, keys, budgets, imports, new folders) is PC-only. A paired phone can chat,
// answer permission requests and switch profiles of its conversations, as the PC can.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Agents, VersionChange } from '../agents/registry.ts';
import { NODE_FOR_SCRIPTS, PACKAGED, ROOT, type Config } from '../config.ts';
import { remoteOp } from '../hosts/allowlist.ts';
import type { HostTimings } from '../hosts/client.ts';
import { cleanName, HostIdentity } from '../hosts/identity.ts';
import { HostManager } from '../hosts/manager.ts';
import { hostRoutes, mayUseHosts } from '../hosts/routes.ts';
import { HttpError, need, type Ctx, type Route } from '../http-util.ts';
import { runInHiddenConsole } from '../launch.ts';
import type { Logger } from '../log.ts';
import { normPath } from '../util.ts';
import { AnthropicAdapter } from './adapters/anthropic.ts';
import { AntigravityAdapter } from './adapters/antigravity.ts';
import { ClaudeCodeAdapter, PermissionBridge } from './adapters/claude-code.ts';
import { CodexAdapter } from './adapters/codex.ts';
import { GeminiApiAdapter } from './adapters/gemini-api.ts';
import { GeminiWebAdapter } from './adapters/gemini-web.ts';
import { checkedUrl } from './adapters/http.ts';
import { OllamaAdapter } from './adapters/ollama.ts';
import { OpenAICompatAdapter } from './adapters/openai-compat.ts';
import { OpencodeAdapter } from './adapters/opencode.ts';
import type { AgentAdapter } from './adapters/types.ts';
import { BackupError, Backups, type BackupInfo } from './backup.ts';
import { cleanPolicy, getPolicy, startOfDay, startOfMonth } from './budget.ts';
import { ClaudeApp } from './claude-app.ts';
import { openDb } from './db.ts';
import { Engine, sessionView, WorkspaceError, type NotifyPayload, type Who, type WsEvent } from './engine.ts';
import { FolderError } from './folders.ts';
import { gitState } from './git.ts';
import { FileError } from './files.ts';
import { FileKeeper } from './keeper.ts';
import { ImportError, parseExport, saveImport } from './importers.ts';
import { LocalImport } from './local-import.ts';
import { createProfile, profileEnv, removeProfileDir } from './profiles.ts';
import { billingLabel, isCli, isLocal, isMetered, isWeb, PROVIDERS } from './providers.ts';
import { questionText } from './questions.ts';
import { cleanSettings, Repo } from './repo.ts';
import { requestId, RequestLog } from './requests.ts';
import { SecretStore } from './secrets.ts';
import { seedProfiles } from './profiles.ts';
import type { Conversation, HandoffStrategy, Message, Mode, Profile, ProviderId } from './types.ts';
import { PROVIDER_IDS } from './types.ts';
import type { AgentId } from '../types.ts';

export interface WorkspaceDeps {
  cfg: Config;
  log: Logger;
  agents: Agents;
  notify?: (p: NotifyPayload) => void;
  /** Tests: replace adapters. */
  adapters?: Partial<Record<ProviderId, AgentAdapter>>;
  secrets?: SecretStore;
  dbFile?: string;
  /** This copy's version, as other programs and hosts are told. */
  version?: string;
  /** Tests: shorter pauses between connection attempts to other hosts. */
  hostTimings?: Partial<HostTimings>;
  /** Whether the Claude app is installed on this PC. */
  claudeApp?: () => boolean;
  /** Tests: instead of really starting a program in a hidden console. */
  runHidden?: typeof runInHiddenConsole;
}

/** Only for devices that may use the other hosts. */
const HOST_EVENTS = new Set(['remote', 'remote.reset', 'hosts.updated']);

/** The workspace's name for an agent the monitor shows. */
const AGENT_PROVIDER: Record<AgentId, ProviderId> = { claude: 'claude-code', codex: 'codex', antigravity: 'antigravity', opencode: 'opencode' };

const ATTACH_LIMIT = 10 * 1024 * 1024;
const IMPORT_LIMIT = 300 * 1024 * 1024;
const BACKUP_LIMIT = 4 * 1024 ** 3;
const FILE_STATES = new Set(['ready', 'later', 'same', 'gone']);
const STRATEGIES = new Set<HandoffStrategy>(['native', 'replay', 'checkpoint']);
const BIG_JSON = 2 * 1024 * 1024;

function str(v: unknown, max: number, what: string, required = true): string | undefined {
  if (v === undefined || v === null || v === '') {
    if (required) throw new HttpError(400, `${what} is missing.`);
    return undefined;
  }
  if (typeof v !== 'string' || v.length > max) throw new HttpError(400, `${what} is not valid.`);
  return v;
}

function bool(v: unknown): boolean | undefined {
  return typeof v === 'boolean' ? v : undefined;
}

export class Workspace {
  readonly repo: Repo;
  readonly engine: Engine;
  private readonly local: LocalImport;
  readonly claudeApp: ClaudeApp;
  readonly secrets: SecretStore;
  readonly bridge: PermissionBridge;
  readonly dataDir: string;
  readonly profilesDir: string;
  private readonly d: WorkspaceDeps;
  readonly identity: HostIdentity;
  readonly hosts: HostManager;
  readonly requests: RequestLog;
  readonly backups: Backups;
  private readonly streams = new Map<http.ServerResponse, Ctx>();
  private readonly heartbeat: NodeJS.Timeout;
  private readonly unsubscribe: () => void;

  constructor(d: WorkspaceDeps) {
    this.d = d;
    const { cfg, log } = d;
    this.dataDir = path.join(cfg.paths.data, 'workspace');
    this.profilesDir = path.join(cfg.paths.data, 'profiles');
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.repo = new Repo(openDb(d.dbFile ?? path.join(cfg.paths.data, 'workspace.db')));
    seedProfiles(this.repo, cfg.geminiWeb);
    this.secrets = d.secrets ?? new SecretStore(path.join(cfg.paths.data, 'secrets'));
    this.identity = new HostIdentity(cfg.paths.data, this.secrets, d.version ?? '0.0.0');
    this.repo.setSetting('hostId', this.identity.id);
    this.requests = new RequestLog(this.repo);
    this.bridge = new PermissionBridge(() => `http://127.0.0.1:${cfg.adminPort}/api/ws/bridge/permission`);

    const claudeExe = () => {
      const c = cfg.agents.claude?.command;
      if (c && /\.m?js$/i.test(c)) return path.isAbsolute(c) ? c : path.resolve(ROOT, c);
      return d.agents.exe('claude');
    };
    let engine: Engine | undefined;
    const adapters: Partial<Record<ProviderId, AgentAdapter>> = d.adapters ?? {
      codex: new CodexAdapter({
        command: () => {
          const c = cfg.agents.codex?.command;
          // Tests and the dry-run copy may point Codex at another program, e.g. "node fake-codex.mjs".
          if (c && /\.m?js$/i.test(c)) return [NODE_FOR_SCRIPTS, path.isAbsolute(c) ? c : path.resolve(ROOT, c)];
          const exe = d.agents.exe('codex');
          return exe ? [exe] : undefined;
        },
        log,
        onRateLimits: (profileId, snap) => engine?.onRateLimits(profileId, snap),
      }),
      'claude-code': new ClaudeCodeAdapter({
        exe: claudeExe,
        log,
        bridge: this.bridge,
        usage: d.agents.claudeUsage,
        models: d.agents.claudeModels,
        onRateLimits: (profileId, snap) => engine?.onRateLimits(profileId, snap),
        runsDir: path.join(this.dataDir, 'runs'),
        home: cfg.paths.claudeHome,
        // As in Claude Code, a trusted folder covers what is in it; but not everything of the user's.
        trusted: (folder) => d.agents.folders().some((f) => f.trustedBy.includes('claude') && normPath(f.path) !== normPath(os.homedir()) && !/^\.\.|^[a-z]:/i.test(path.relative(f.path, folder))),
        permissionServer: () => (PACKAGED ? { command: process.execPath, args: ['mcp-permission'] } : { command: process.execPath, args: [path.join(ROOT, 'src', 'main.ts'), 'mcp-permission'] }),
      }),
      antigravity: new AntigravityAdapter({
        command: () => {
          const c = cfg.agents.antigravity?.command;
          if (c && /\.m?js$/i.test(c)) return [NODE_FOR_SCRIPTS, path.isAbsolute(c) ? c : path.resolve(ROOT, c)];
          const exe = d.agents.exe('antigravity');
          return exe ? [exe] : undefined;
        },
        dataDir: path.join(this.dataDir, 'antigravity'),
        home: cfg.paths.agyHome,
        log,
        version: d.version,
        quota: () => d.agents.list?.find((a) => a.id === 'antigravity')?.quota,
        onRateLimits: (profileId, snap) => engine?.onRateLimits(profileId, snap),
      }),
      opencode: new OpencodeAdapter({
        command: () => {
          const c = cfg.agents.opencode?.command;
          if (c && /\.m?js$/i.test(c)) return [NODE_FOR_SCRIPTS, path.isAbsolute(c) ? c : path.resolve(ROOT, c)];
          const exe = d.agents.exe('opencode');
          return exe ? [exe] : undefined;
        },
        dataDir: path.join(this.dataDir, 'opencode'),
        log,
        version: d.version,
      }),
      ...(cfg.geminiWeb ? { 'gemini-web': new GeminiWebAdapter() } : {}),
      ollama: new OllamaAdapter(),
      'openai-api': new OpenAICompatAdapter(),
      'anthropic-api': new AnthropicAdapter(),
      'gemini-api': new GeminiApiAdapter(),
    };
    engine = new Engine({
      repo: this.repo,
      secrets: this.secrets,
      adapters,
      log,
      dataDir: this.dataDir,
      appDataDir: cfg.paths.data,
      pdfScript: cfg.paths.pdfScript,
      keeper: new FileKeeper({ dir: path.join(this.dataDir, 'files'), log }),
      notify: (p) => {
        d.notify?.(p);
        // For the computers paired with this one, which push it to their own phones. Plan limits are the same everywhere.
        if (p.conversationId) this.engine.bus.publish('attention', { kind: p.kind, conversationId: p.conversationId, title: p.title, body: p.body });
      },
      knownFolders: () => d.agents.folders().map((f) => f.path),
      openElsewhere: (id) => this.claudeApp.isOpen(id),
    });
    this.engine = engine;
    this.claudeApp = new ClaudeApp({
      repo: this.repo,
      bus: () => this.engine.bus,
      adapter: () => this.engine.adapter('claude-code'),
      log,
      exe: claudeExe,
      version: () => d.agents.get('claude')?.version,
      run: d.runHidden ?? runInHiddenConsole,
      dryRun: cfg.dryRun,
    });
    this.local = new LocalImport({
      repo: this.repo,
      adapter: (id) => this.engine.adapter(id),
      checkFolder: (dir) => this.engine.checkFolder(dir, { admin: true, name: 'import' }),
      dataDir: this.dataDir,
    });
    this.backups = new Backups({
      repo: this.repo,
      dir: path.join(cfg.paths.data, 'backups'),
      dataDir: this.dataDir,
      profilesDir: this.profilesDir,
      log,
      version: d.version ?? '0.0.0',
      host: () => ({ id: this.identity.id, name: this.identity.name }),
      allowed: (dir) => {
        try {
          return !!this.engine.checkFolder(dir, { admin: true, name: 'restore' });
        } catch {
          return false;
        }
      },
    });
    this.backups.start();
    this.hosts = new HostManager({
      repo: this.repo,
      secrets: this.secrets,
      identity: this.identity,
      log,
      version: d.version ?? '0.0.0',
      publish: (type, data, bytes) => void this.engine.bus.publish(type, data, bytes),
      timings: d.hostTimings,
      notify: d.notify,
    });
    const stop = engine.bus.subscribe((e) => this.write(e));
    let shown = JSON.stringify(this.programs());
    const onAgents = () => {
      // Only the monitor reads Antigravity's limits.
      for (const p of this.repo.listProfiles()) if (p.enabled && p.providerId === 'antigravity') this.engine.adapter(p.providerId)?.refreshLimits?.(p);
      const programs = this.programs();
      const now = JSON.stringify(programs);
      if (now === shown) return;
      shown = now;
      this.engine.bus.publish('programs.updated', { programs });
    };
    const onVersion = (c: VersionChange) => this.programUpdated(c);
    d.agents.on?.('update', onAgents);
    d.agents.on?.('version-changed', onVersion);
    this.unsubscribe = () => {
      stop();
      d.agents.off?.('update', onAgents);
      d.agents.off?.('version-changed', onVersion);
    };
    this.heartbeat = setInterval(() => {
      for (const res of this.streams.keys()) res.write(`: ping ${Date.now()}\n\n`);
    }, 15000);
    this.heartbeat.unref();
  }

  /** The agents' programs on this PC, with their versions and whether a newer one exists. */
  private programs() {
    return (this.d.agents.list ?? [])
      .filter((a) => a.installed)
      .map(({ id, name, vendor, version, update, actions }) => ({ id, name, vendor, version, update, canUpdate: actions.includes('update') }));
  }

  /** An agent's program was updated, from here or in a terminal: use the new version and offer its models without a restart. */
  private programUpdated(c: VersionChange): void {
    const providerId = PROVIDER_IDS.find((id) => PROVIDERS[id].agentId === c.id);
    if (!providerId) return;
    this.d.log.info(`${c.name} changed from ${c.from} to ${c.to}: the workspace uses the new version from the next turn`);
    this.engine.adapter(providerId)?.reload?.();
    this.engine.forgetStatus();
    this.engine.bus.publish('models.updated', { providerId });
  }

  /** Every folder agents may work in and this PC knows: projects too. */
  knownFolders(): string[] {
    return [...new Set([...this.repo.listProjects().map((p) => p.path), ...this.safeFolders().map((f) => f.path)])];
  }

  /** Folders agents used recently, minus any agent mode would refuse (the home folder itself, system folders…). */
  safeFolders(): { path: string; name: string }[] {
    return this.d.agents.folders().filter((f) => {
      try {
        this.engine.checkFolder(f.path, { admin: true, name: 'PC' });
        return true;
      } catch {
        return false;
      }
    });
  }

  /** Stops running replies, lets them record that they were stopped (for at most a few seconds), then closes the database. */
  async close(): Promise<void> {
    clearInterval(this.heartbeat);
    this.unsubscribe();
    this.hosts.close();
    for (const res of this.streams.keys()) res.end();
    this.streams.clear();
    await this.engine.shutdown(3000);
    await this.backups.close();
    try {
      this.repo.db.close();
    } catch {
      /* already closed */
    }
  }

  private write(e: WsEvent): void {
    if (!this.streams.size) return;
    const data = `id: ${e.seq}\nevent: ws\ndata: ${JSON.stringify(e)}\n\n`;
    for (const [res, c] of this.streams) if (!HOST_EVENTS.has(e.type) || mayUseHosts(c)) res.write(data);
  }

  /** The device's access changed or ended: close its event streams (it comes back with what it may see now, or not at all). */
  dropDevice(id: string): void {
    for (const [res, c] of this.streams) {
      if (c.device?.id !== id) continue;
      this.streams.delete(res);
      res.end();
    }
  }

  /** For what happens outside a paired device's own requests: pairing and taking access away. */
  note(who: { id?: string; name: string; kind: string }, action: string, outcome: string): void {
    this.repo.audit({ actorId: who.id, actorName: who.name, actorKind: who.kind, action, outcome });
  }

  /** Who a request belongs to when it is repeated or asked about. */
  private actor(c: Ctx): string {
    return c.device?.id ?? 'pc';
  }

  /**
   * Runs a request's handler. A change with an X-Request-Id runs once, however often it arrives; changes from other
   * devices are written to the audit log.
   */
  async once(c: Ctx, handler: () => Promise<unknown>): Promise<unknown> {
    const method = c.req.method ?? 'GET';
    const op = remoteOp(method, c.url.pathname);
    if (!op?.write) return handler();
    const id = requestId(c.req.headers['x-request-id']);
    if (!id && c.device?.kind === 'desktop') throw new HttpError(400, 'Changes from another computer need a request id.', 'request_id_required');
    const run = async () => {
      const note = (outcome: string) => {
        if (c.device) this.repo.audit({ actorId: c.device.id, actorName: c.who, actorKind: c.device.kind ?? 'phone', action: op.action, target: c.params[0], outcome });
      };
      try {
        const out = await handler();
        note((out as { ok?: unknown })?.ok === false ? 'refused' : 'ok');
        return out;
      } catch (e) {
        note(e instanceof HttpError ? `refused (${e.code ?? e.status})` : 'failed');
        throw e;
      }
    };
    return id ? this.requests.run(this.actor(c), id, `${method} ${c.url.pathname}`, run) : run();
  }

  // ------------------------------------------------------------------ views

  publicProfile(p: Profile) {
    const { credentialRef, configDir, ...rest } = p;
    const def = PROVIDERS[p.providerId];
    return {
      ...rest,
      isolated: !!configDir,
      hasKey: this.secrets.has(credentialRef),
      providerName: def.name,
      billingLabel: billingLabel(p.billingType),
      metered: isMetered(p.billingType),
      capabilities: this.engine.adapter(p.providerId)?.capabilities(p) ?? def.capabilities,
      /** The last reading of the plan's limits; newer ones arrive as `rate_limits.updated`. */
      rateLimits: isMetered(p.billingType) ? undefined : this.repo.getRateLimits(p.id),
    };
  }

  private conversationView(conv: Conversation) {
    const sessions = this.repo.listSessions(conv.id).map(sessionView);
    const task = this.repo.getTask(conv.id);
    return {
      /** The last event this already contains: a client applies only later ones. */
      seq: this.engine.bus.lastSeq,
      conversation: conv,
      messages: this.engine.messages(conv.id),
      sessions,
      context: this.engine.context(conv.id),
      task,
      checkpoint: task ? this.repo.latestCheckpoint(task.id) : undefined,
      pins: this.repo.listPins(conv.id),
      running: this.engine.isRunning(conv.id),
    };
  }

  /** The Gemini web app is hidden unless the config turns it on, also when it has a profile from before. */
  private shown(id: ProviderId): boolean {
    return !isWeb(id) || this.d.cfg.geminiWeb;
  }

  private profiles(): Profile[] {
    return this.repo.listProfiles().filter((p) => this.shown(p.providerId));
  }

  private usage() {
    const now = Date.now();
    const policy = getPolicy(this.repo);
    return {
      policy,
      profiles: this.profiles().map((p) => ({
        profileId: p.id,
        name: p.displayName,
        providerId: p.providerId,
        billingType: p.billingType,
        metered: isMetered(p.billingType),
        apiEnabled: !!p.settings.apiEnabled,
        today: this.repo.usageSince(p.id, startOfDay(now)),
        month: this.repo.usageSince(p.id, startOfMonth(now)),
        dailyBudgetUsd: p.settings.dailyBudgetUsd,
        monthlyBudgetUsd: p.settings.monthlyBudgetUsd,
        rateLimits: this.repo.getRateLimits(p.id),
        usageKind: PROVIDERS[p.providerId].capabilities.usage,
      })),
    };
  }

  // ------------------------------------------------------------------ routes

  routes(): Route[] {
    const who = (c: Ctx): Who => ({ admin: c.admin, name: c.who });
    /** Said when it is saved, not only when the profile is used. */
    const address = (v: unknown) => {
      if (typeof v !== 'string' || !v) return;
      try {
        checkedUrl(v);
      } catch (e) {
        throw new HttpError(400, (e as Error).message, 'bad_base_url');
      }
    };
    const fileIds = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length <= 40).slice(0, 8) : []);
    const wrap =
      (fn: (c: Ctx) => unknown) =>
      async (c: Ctx): Promise<unknown> => {
        try {
          return await fn(c);
        } catch (e) {
          if (e instanceof WorkspaceError) throw new HttpError(e.status, e.message, e.code);
          if (e instanceof FileError) throw new HttpError(e.status, e.message, e.code);
          if (e instanceof FolderError || e instanceof ImportError || e instanceof BackupError) throw new HttpError(400, e.message);
          // It was still being answered when the app closed.
          if (!this.repo.db.isOpen) throw new HttpError(503, 'Agent Monitor is stopping.', 'stopping');
          throw e;
        }
      };
    const r = (method: string, pattern: RegExp, scope: Route['scope'], handler: (c: Ctx) => unknown, body?: Pick<Route, 'raw' | 'json' | 'file'>): Route => ({ method, pattern, scope, handler: wrap(handler), ...body });
    const conv = (id: string) => {
      const c = this.repo.getConversation(id);
      if (!c) throw new HttpError(404, 'That conversation no longer exists.');
      return c;
    };
    const profile = (id: string) => {
      const p = this.repo.getProfile(id);
      if (!p) throw new HttpError(404, 'That profile no longer exists.');
      return p;
    };
    const message = (c: Ctx) => {
      return { text: str(c.body?.text, 200_000, 'Message')!, attachmentIds: fileIds(c.body?.attachmentIds) };
    };
    const ID = '([0-9a-f-]{36})';

    return [
      r('GET', /^\/api\/ws\/bootstrap$/, 'any', (c) => ({
        epoch: this.engine.bus.epoch,
        seq: this.engine.bus.lastSeq,
        admin: c.admin,
        host: { id: this.identity.id, name: this.identity.name, version: this.d.version },
        hosts: mayUseHosts(c) ? this.hosts.list() : undefined,
        providers: PROVIDER_IDS.filter((id) => this.shown(id)).map((id) => {
          const def = PROVIDERS[id];
          return { id, name: def.name, vendor: def.vendor, about: def.about, limits: def.limits, billingType: def.billingType, authType: def.authType, capabilities: def.capabilities, officialApp: def.officialApp, cli: isCli(id), web: isWeb(id), local: isLocal(id), isolatedLogin: !!def.isolatedLogin, isolationNote: def.isolationNote, approvals: def.approvals, available: !!this.engine.adapter(id) };
        }),
        profiles: this.profiles().map((p) => this.publicProfile(p)),
        projects: this.repo.listProjects(),
        programs: this.programs(),
        policy: getPolicy(this.repo),
        keepFiles: this.engine.keepsFiles(),
        runs: this.engine.activeRuns(),
        dryRun: this.d.cfg.dryRun,
        claudeApp: !!this.d.claudeApp?.(),
      })),
      r('GET', /^\/api\/ws\/events$/, 'any', (c) => this.openStream(c)),
      // What became of a change whose answer got lost. One that never arrived is refused from now on.
      r('POST', new RegExp(`^/api/ws/requests/${ID}/settle$`), 'any', (c) => this.requests.settle(this.actor(c), c.params[0])),
      r('GET', /^\/api\/ws\/audit$/, 'admin', (c) => ({ entries: this.repo.listAudit(Number(c.url.searchParams.get('limit')) || 100) })),

      // ---------------------------------------------------------- conversations
      r('GET', /^\/api\/ws\/conversations$/, 'any', (c) => {
        const q = c.url.searchParams;
        const list = this.repo.listConversations({
          query: q.get('q')?.slice(0, 200) || undefined,
          projectId: q.get('projectId') || undefined,
          archived: q.get('archived') === '1',
          limit: Number(q.get('limit')) || 200,
        });
        return { seq: this.engine.bus.lastSeq, conversations: list, runs: this.engine.activeRuns() };
      }),
      r('POST', /^\/api\/ws\/conversations$/, 'any', (c) => {
        const b = c.body ?? {};
        return this.engine.createConversation(
          {
            title: str(b.title, 200, 'Title', false),
            projectId: str(b.projectId, 40, 'Project', false),
            profileId: str(b.profileId, 40, 'Profile', false),
            mode: b.mode === 'agent' ? 'agent' : 'chat',
            workingDir: str(b.workingDir, 1000, 'Folder', false),
            model: str(b.model, 100, 'Model', false),
            effort: str(b.effort, 20, 'Thinking level', false),
          },
          who(c),
        );
      }),
      r('GET', new RegExp(`^/api/ws/conversations/${ID}$`), 'any', async (c) => {
        conv(c.params[0]);
        await this.claudeApp.catchUp(c.params[0]); // what was written in the Claude app meanwhile
        return this.conversationView(conv(c.params[0]));
      }),
      // Opens a window on this PC, with a conversation the device can already read and go on with.
      r('POST', new RegExp(`^/api/ws/conversations/${ID}/claude-app$`), 'any', async (c) => {
        const out = await this.claudeApp.send(c.params[0]);
        if (c.device) this.note({ id: c.device.id, name: c.device.name, kind: c.device.kind ?? 'phone' }, 'conversation.claude-app', 'ok');
        return out;
      }),
      r('PATCH', new RegExp(`^/api/ws/conversations/${ID}$`), 'any', (c) => {
        const b = c.body ?? {};
        return this.engine.updateConversation(c.params[0], {
          title: str(b.title, 200, 'Title', false),
          pinned: bool(b.pinned),
          archived: bool(b.archived),
          projectId: b.projectId === null ? null : str(b.projectId, 40, 'Project', false),
          model: b.model === null ? null : str(b.model, 100, 'Model', false),
          effort: b.effort === null ? null : str(b.effort, 20, 'Thinking level', false),
          profileId: str(b.profileId, 40, 'Profile', false),
        });
      }),
      r('DELETE', new RegExp(`^/api/ws/conversations/${ID}$`), 'any', (c) => ({ ok: this.engine.deleteConversation(c.params[0]) })),
      r('POST', new RegExp(`^/api/ws/conversations/${ID}/messages$`), 'any', async (c) => {
        const input = { ...message(c), model: str(c.body?.model, 100, 'Model', false) };
        await this.claudeApp.ready(c.params[0], c.body?.ask === true);
        return this.engine.send(c.params[0], input, who(c));
      }, { json: BIG_JSON }),
      r('POST', new RegExp(`^/api/ws/conversations/${ID}/messages/${ID}/edit$`), 'any', async (c) => {
        const input = message(c);
        await this.claudeApp.ready(c.params[0], c.body?.ask === true);
        return this.engine.edit(c.params[0], c.params[1], input, who(c));
      }, { json: BIG_JSON }),
      r('POST', new RegExp(`^/api/ws/conversations/${ID}/messages/${ID}/regenerate$`), 'any', async (c) => {
        await this.claudeApp.ready(c.params[0], c.body?.ask === true);
        return this.engine.regenerate(c.params[0], c.params[1], who(c));
      }),
      r('GET', new RegExp(`^/api/ws/conversations/${ID}/messages/${ID}/versions$`), 'any', (c) => ({ versions: this.engine.versions(c.params[0], c.params[1]) })),
      r('POST', new RegExp(`^/api/ws/conversations/${ID}/messages/${ID}/versions/${ID}$`), 'any', async (c) => {
        await this.engine.bringBack(c.params[0], c.params[1], c.params[2]);
        return { ok: true };
      }),
      // Files an agent changed: what putting them back would do now, and doing it.
      r('GET', new RegExp(`^/api/ws/conversations/${ID}/files/${ID}$`), 'any', (c) => this.engine.fileChanges(c.params[0], c.params[1], c.url.searchParams.get('since') === '1')),
      r('POST', new RegExp(`^/api/ws/conversations/${ID}/files/${ID}/undo$`), 'any', (c) => {
        const list: unknown = c.body?.files;
        if (!Array.isArray(list) || !list.length || list.length > 20_000) throw new HttpError(400, 'Choose at least one file.');
        const files = list.map((f) => {
          if (!FILE_STATES.has(f?.state)) throw new HttpError(400, 'File is not valid.');
          return { path: str(f.path, 1000, 'File')!, state: f.state };
        });
        return this.engine.undoFiles(c.params[0], c.params[1], { files, since: c.body.since === true }, who(c));
      }, { json: 8 * 1024 * 1024 }),
      r('POST', new RegExp(`^/api/ws/conversations/${ID}/retry$`), 'any', async (c) => {
        await this.claudeApp.ready(c.params[0], c.body?.ask === true);
        return this.engine.retry(c.params[0], who(c));
      }),
      r('POST', new RegExp(`^/api/ws/conversations/${ID}/interrupt$`), 'any', (c) => ({ ok: this.engine.interrupt(c.params[0], str(c.body?.messageId, 40, 'Message', false)) })),
      r('POST', new RegExp(`^/api/ws/conversations/${ID}/steer$`), 'any', (c) => this.engine.steer(c.params[0], str(c.body?.text, 200_000, 'Message')!), { json: BIG_JSON }),
      r('POST', new RegExp(`^/api/ws/conversations/${ID}/permissions/([^/]{1,200})$`), 'any', (c) => {
        this.engine.decidePermission(c.params[0], c.params[1], c.body?.decision, who(c));
        return { ok: true };
      }),
      r('POST', new RegExp(`^/api/ws/conversations/${ID}/questions/([^/]{1,200})$`), 'any', async (c) => {
        await this.engine.answerQuestion(c.params[0], c.params[1], { answers: c.body?.skip === true ? undefined : (c.body?.answers ?? null) }, who(c));
        return { ok: true };
      }),
      r('GET', new RegExp(`^/api/ws/conversations/${ID}/messages/${ID}/prompt$`), 'any', (c) => ({ text: this.engine.fullPrompt(c.params[0], c.params[1]) })),
      r('POST', new RegExp(`^/api/ws/conversations/${ID}/messages/${ID}/answer$`), 'any', (c) => this.engine.answerPrompt(c.params[0], c.params[1], str(c.body?.text, 200_000, 'Answer')!), { json: BIG_JSON }),
      r('POST', new RegExp(`^/api/ws/conversations/${ID}/mode$`), 'any', (c) => {
        const b = c.body ?? {};
        if (b.mode !== 'chat' && b.mode !== 'agent') throw new HttpError(400, 'Mode must be chat or agent.');
        return this.engine.setMode(c.params[0], { mode: b.mode as Mode, workingDir: str(b.workingDir, 1000, 'Folder', false), confirm: b.confirm === true }, who(c));
      }),
      r('POST', new RegExp(`^/api/ws/conversations/${ID}/handoff/preview$`), 'any', (c) => {
        const b = c.body ?? {};
        const strategy = STRATEGIES.has(b.strategy) ? (b.strategy as HandoffStrategy) : undefined;
        return this.engine.previewSwitch(c.params[0], str(b.toProfileId, 40, 'Profile')!, strategy);
      }),
      r('POST', new RegExp(`^/api/ws/conversations/${ID}/handoff$`), 'any', (c) => {
        const b = c.body ?? {};
        const strategy = STRATEGIES.has(b.strategy) ? (b.strategy as HandoffStrategy) : undefined;
        return this.engine.switchProfile(
          c.params[0],
          { toProfileId: str(b.toProfileId, 40, 'Profile')!, strategy, text: str(b.text, 200_000, 'Context', false), model: str(b.model, 100, 'Model', false), effort: str(b.effort, 20, 'Thinking level', false), confirm: b.confirm === true },
          who(c),
        );
      }, { json: BIG_JSON }),
      r('POST', new RegExp(`^/api/ws/conversations/${ID}/pins$`), 'any', (c) => this.engine.addPin(c.params[0], str(c.body?.text, 4000, 'Text')!, str(c.body?.messageId, 40, 'Message', false))),
      r('DELETE', new RegExp(`^/api/ws/conversations/${ID}/pins/${ID}$`), 'any', (c) => ({ ok: this.engine.removePin(c.params[0], c.params[1]) })),
      // Moving to another computer: the text is made here, shown to the user, and received by a new conversation there.
      r('POST', new RegExp(`^/api/ws/conversations/${ID}/transfer/preview$`), 'any', (c) => this.engine.previewTransfer(c.params[0], STRATEGIES.has(c.body?.strategy) ? (c.body.strategy as HandoffStrategy) : undefined)),
      r('POST', /^\/api\/ws\/conversations\/transfer$/, 'any', (c) => {
        const b = c.body ?? {};
        const pins = Array.isArray(b.pins) ? b.pins.slice(0, 50).map((p: unknown) => str(p, 2000, 'Pin')!) : [];
        return this.engine.receiveTransfer(
          {
            title: str(b.title, 200, 'Title', false) ?? '', text: str(b.text, 200_000, 'Context')!, pins, attachmentIds: fileIds(b.attachmentIds), fromHost: cleanName(b.fromHost) || 'another computer',
            strategy: b.strategy === 'checkpoint' ? 'checkpoint' : 'replay', profileId: str(b.profileId, 40, 'Profile')!, mode: b.mode === 'agent' ? 'agent' : 'chat',
            workingDir: str(b.workingDir, 1000, 'Folder', false), model: str(b.model, 100, 'Model', false), confirm: b.confirm === true,
          },
          who(c),
        );
      }, { json: BIG_JSON }),
      r('GET', new RegExp(`^/api/ws/conversations/${ID}/diff$`), 'any', async (c) => {
        const cv = conv(c.params[0]);
        if (cv.mode !== 'agent' || !cv.workingDir) return { repo: false, changes: [], diff: '', truncated: false };
        return { ...(await gitState(cv.workingDir, c.url.searchParams.get('diff') !== '0')), undoProblem: this.engine.keepsFiles() ? this.engine.undoProblem(cv.workingDir) : undefined };
      }),
      r('GET', new RegExp(`^/api/ws/conversations/${ID}/export$`), 'any', (c) => {
        const cv = conv(c.params[0]);
        const md = exportMarkdown(cv, this.repo.listMessages(cv.id), (id) => this.repo.getProfile(id)?.displayName);
        c.res.writeHead(200, {
          'Content-Type': 'text/markdown; charset=utf-8',
          'Content-Disposition': `attachment; filename="${cv.title.replace(/[^\w .-]/g, '_').slice(0, 60) || 'conversation'}.md"`,
          'Cache-Control': 'no-store',
        });
        c.res.end(md);
        return undefined;
      }),

      // ---------------------------------------------------------- attachments
      r('POST', /^\/api\/ws\/attachments$/, 'any', (c) => {
        const mime = String(c.req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
        const name = (c.url.searchParams.get('name') ?? 'image').slice(0, 120);
        const convId = c.url.searchParams.get('conversationId') || undefined;
        if (convId && !/^[0-9a-f-]{36}$/.test(convId)) throw new HttpError(400, 'Bad conversation');
        if (!(c.body instanceof Buffer) || !c.body.length) throw new HttpError(400, 'The file is empty.');
        return this.engine.addAttachment(convId, name, mime, c.body);
      }, { raw: ATTACH_LIMIT }),
      r('GET', /^\/api\/ws\/attachments\/([0-9a-f-]{36})$/, 'any', (c) => {
        const a = this.repo.getAttachment(c.params[0]);
        if (!a) throw new HttpError(404, 'Not found');
        let data: Buffer;
        try {
          data = fs.readFileSync(a.path);
        } catch {
          throw new HttpError(404, 'Not found');
        }
        c.res.writeHead(200, { 'Content-Type': a.mime === 'text/plain' ? 'text/plain; charset=utf-8' : a.mime, 'Content-Length': data.length, 'Cache-Control': 'private, max-age=86400', 'Content-Disposition': 'inline' });
        c.res.end(data);
        return undefined;
      }),

      // ---------------------------------------------------------- profiles (status for all; changes on the PC only)
      r('GET', /^\/api\/ws\/profiles$/, 'any', async (c) => {
        const force = c.url.searchParams.get('refresh') === '1';
        const list = this.profiles();
        const out = await Promise.all(
          list.map(async (p) => {
            const status = p.enabled ? await this.engine.profileStatus(p, force) : { billing: 'unknown' as const, detail: 'Turned off.' };
            return { ...this.publicProfile(p), status };
          }),
        );
        return { profiles: out };
      }),
      r('GET', new RegExp(`^/api/ws/profiles/${ID}/models$`), 'any', async (c) => {
        const p = profile(c.params[0]);
        const a = this.engine.adapter(p.providerId);
        if (!a) return { models: [] };
        const key = p.credentialRef ? await this.secrets.get(p.credentialRef) : undefined;
        try {
          return { models: await a.listModels(p, key) };
        } catch (e) {
          return { models: [], error: (e as Error).message };
        }
      }),
      r('POST', /^\/api\/ws\/profiles$/, 'admin', (c) => {
        const b = c.body ?? {};
        if (!PROVIDER_IDS.includes(b.providerId) || !this.shown(b.providerId)) throw new HttpError(400, 'Unknown provider.');
        const def = PROVIDERS[b.providerId as ProviderId];
        if (b.isolated === true && isCli(b.providerId) && !def.isolatedLogin) throw new HttpError(400, def.isolationNote ?? 'This provider can’t have a second login.', 'no_isolation');
        address(b.settings?.baseUrl);
        const p = createProfile(this.repo, this.profilesDir, {
          providerId: b.providerId,
          displayName: str(b.displayName, 80, 'Name')!,
          isolated: b.isolated === true,
          // Whatever loosens a safety setting is switched on afterwards, with an explicit confirmation.
          settings: cleanSettings({ ...(b.settings ?? {}), apiEnabled: false, allowHeadless: false, agentApprovals: 'ask' }),
          accountName: str(b.accountName, 80, 'Account', false),
          subscription: str(b.subscription, 60, 'Plan', false),
        });
        this.engine.bus.publish('profiles.updated', {});
        return this.publicProfile(p);
      }),
      r('PATCH', new RegExp(`^/api/ws/profiles/${ID}$`), 'admin', (c) => {
        const p = profile(c.params[0]);
        const b = c.body ?? {};
        const patch: Parameters<Repo['updateProfile']>[1] = {};
        if (b.displayName !== undefined) patch.displayName = str(b.displayName, 80, 'Name')!.trim() || p.displayName;
        if (typeof b.enabled === 'boolean') patch.enabled = b.enabled;
        if (b.settings && typeof b.settings === 'object') {
          const merged: Record<string, unknown> = { ...p.settings };
          for (const [k, v] of Object.entries(b.settings)) {
            if (v === null) delete merged[k];
            else merged[k] = v;
          }
          address(b.settings.baseUrl);
          const next = cleanSettings(merged);
          const rejected = Object.entries(b.settings).filter(([k, v]) => v !== null && v !== '' && !(k in next)).map(([k]) => k);
          if (rejected.length) throw new HttpError(400, `Not a valid value for: ${rejected.join(', ')}.`, 'bad_setting');
          // Turning on per-token billing, or headless Claude Code, needs the user's explicit confirmation.
          if (next.apiEnabled && !p.settings.apiEnabled && b.confirm !== true) throw new HttpError(400, 'Confirm that this profile may use paid API usage.', 'needs_confirm');
          if (next.allowHeadless && !p.settings.allowHeadless && b.confirm !== true) throw new HttpError(400, 'Confirm that the workspace may run Claude Code headless with your login.', 'needs_confirm');
          if (next.agentApprovals === 'auto' && p.settings.agentApprovals !== 'auto' && b.confirm !== true) throw new HttpError(400, 'Confirm that agents may change files in the chosen folder without asking.', 'needs_confirm');
          if (next.agentApprovals && !PROVIDERS[p.providerId].approvals) delete next.agentApprovals;
          if (next.allowHeadless && p.providerId !== 'claude-code') delete next.allowHeadless;
          patch.settings = next;
        }
        const out = this.repo.updateProfile(p.id, patch)!;
        if (b.isDefault === true) this.repo.setDefaultProfile(p.id);
        this.engine.forgetStatus(p.id);
        this.engine.bus.publish('profiles.updated', {});
        return this.publicProfile(this.repo.getProfile(out.id)!);
      }),
      r('DELETE', new RegExp(`^/api/ws/profiles/${ID}$`), 'admin', (c) => {
        const p = profile(c.params[0]);
        if (this.engine.activeRuns().some((x) => x.profileId === p.id)) throw new HttpError(409, 'This profile is answering right now. Stop it first.');
        this.secrets.remove(p.credentialRef);
        removeProfileDir(p, this.profilesDir);
        this.engine.adapter(p.providerId)?.forgetProfile?.(p);
        this.repo.deleteProfile(p.id);
        this.engine.forgetStatus(p.id);
        this.engine.bus.publish('profiles.updated', {});
        return { ok: true };
      }),
      r('PUT', new RegExp(`^/api/ws/profiles/${ID}/key$`), 'admin', async (c) => {
        const p = profile(c.params[0]);
        if (p.authType !== 'api_key') throw new HttpError(400, p.authType === 'web' ? 'This profile has no key: you sign in on the website, in your own browser.' : 'This profile signs in through its own program, not with a key.');
        const key = str(c.body?.key, 500, 'Key')!.trim();
        if (/\s/.test(key) || key.length < 8) throw new HttpError(400, 'That does not look like an API key.');
        const ref = await this.secrets.put(key, p.credentialRef);
        this.repo.updateProfile(p.id, { credentialRef: ref });
        this.engine.forgetStatus(p.id);
        this.engine.bus.publish('profiles.updated', {});
        return { ok: true, hint: SecretStore.hint(key) };
      }),
      r('DELETE', new RegExp(`^/api/ws/profiles/${ID}/key$`), 'admin', (c) => {
        const p = profile(c.params[0]);
        this.secrets.remove(p.credentialRef);
        this.repo.updateProfile(p.id, { credentialRef: undefined });
        this.engine.forgetStatus(p.id);
        this.engine.bus.publish('profiles.updated', {});
        return { ok: true };
      }),
      r('POST', new RegExp(`^/api/ws/profiles/${ID}/login$`), 'admin', async (c) => {
        const p = profile(c.params[0]);
        return this.openLogin(p);
      }),
      // The user says a paused plan limit has reset. If it has not, the provider refuses the next turn and pauses it again.
      r('POST', new RegExp(`^/api/ws/profiles/${ID}/resume$`), 'any', (c) => {
        const p = profile(c.params[0]);
        const rl = this.repo.getRateLimits(p.id);
        if (rl?.reached) {
          const snap = { ...rl, reached: false, reachedUntil: undefined, updatedAt: Date.now() };
          this.repo.setRateLimits(p.id, snap);
          this.engine.bus.publish('rate_limits.updated', { profileId: p.id, snapshot: snap });
        }
        this.engine.forgetStatus(p.id);
        return { ok: true };
      }),

      // ---------------------------------------------------------- projects
      r('GET', /^\/api\/ws\/projects$/, 'any', () => ({ projects: this.repo.listProjects(), folders: this.safeFolders() })),
      r('POST', /^\/api\/ws\/projects$/, 'any', (c) => {
        const b = c.body ?? {};
        // Another computer may add a new folder only once this PC's user has allowed it, and never for one of its phones.
        const desktop = c.device?.kind === 'desktop';
        const allowed = desktop && c.device!.folders === true && c.req.headers['x-agent-phone'] !== '1';
        let dir: string;
        try {
          dir = this.engine.checkFolder(str(b.path, 1000, 'Folder'), { ...who(c), admin: c.admin || allowed });
        } catch (e) {
          if (!desktop || allowed || !(e instanceof WorkspaceError)) throw e;
          throw new HttpError(403, c.req.headers['x-agent-phone'] === '1' ? 'From a phone, pick one of the folders that computer already knows.' : 'That computer doesn’t let this one add folders yet. On it, open Workspace → Computers and allow it there for this computer.', 'folders_off');
        }
        const name = str(b.name, 80, 'Name', false)?.trim() || path.basename(dir);
        const p = this.repo.createProject(name, dir);
        this.engine.bus.publish('projects.updated', {});
        return p;
      }),
      r('PATCH', new RegExp(`^/api/ws/projects/${ID}$`), 'admin', (c) => {
        const b = c.body ?? {};
        if (!this.repo.getProject(c.params[0])) throw new HttpError(404, 'That project no longer exists.');
        const def = b.defaultProfileId === null ? null : str(b.defaultProfileId, 40, 'Profile', false);
        if (def && !this.repo.getProfile(def)) throw new HttpError(400, 'That profile no longer exists.');
        this.repo.updateProject(c.params[0], { name: str(b.name, 80, 'Name', false)?.trim() || undefined, defaultProfileId: def });
        this.engine.bus.publish('projects.updated', {});
        return this.repo.getProject(c.params[0]);
      }),
      r('DELETE', new RegExp(`^/api/ws/projects/${ID}$`), 'admin', (c) => {
        const ok = this.repo.deleteProject(c.params[0]);
        this.engine.bus.publish('projects.updated', {});
        return { ok };
      }),

      // ---------------------------------------------------------- usage and policy
      r('GET', /^\/api\/ws\/usage$/, 'any', () => {
        // New limits arrive as an event a few seconds later.
        for (const p of this.repo.listProfiles()) if (p.enabled) this.engine.adapter(p.providerId)?.refreshLimits?.(p);
        return this.usage();
      }),
      r('PATCH', /^\/api\/ws\/policy$/, 'admin', (c) => {
        const next = cleanPolicy({ ...getPolicy(this.repo), ...(c.body ?? {}) });
        this.repo.setSetting('usagePolicy', next);
        this.engine.bus.publish('usage.updated', {});
        return next;
      }),

      r('PATCH', /^\/api\/ws\/settings$/, 'admin', (c) => {
        const b = c.body ?? {};
        for (const k of ['keepFiles', 'autoBackup']) if (typeof b[k] === 'boolean') this.repo.setSetting(k, b[k]);
        return { keepFiles: this.engine.keepsFiles(), autoBackup: this.repo.getSetting('autoBackup', true) };
      }),

      // ---------------------------------------------------------- backups of everything (this PC only)
      r('GET', /^\/api\/ws\/backups$/, 'admin', () => ({ backups: this.backups.list(), folder: this.backups.dir, auto: this.repo.getSetting('autoBackup', true) })),
      r('POST', /^\/api\/ws\/backups$/, 'admin', (): Promise<BackupInfo> => this.backups.create('manual')),
      r('POST', /^\/api\/ws\/backups\/upload$/, 'admin', async (c) => {
        try {
          return await this.backups.upload(c.body);
        } finally {
          fs.rmSync(c.body, { force: true });
        }
      }, { file: { limit: BACKUP_LIMIT, dir: () => this.backups.dir } }),
      r('GET', /^\/api\/ws\/backups\/([\w.-]{1,80})\/preview$/, 'admin', (c) => this.backups.preview(c.params[0])),
      r('GET', /^\/api\/ws\/backups\/([\w.-]{1,80})$/, 'admin', async (c) => {
        const file = this.backups.file(c.params[0]);
        c.res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': fs.statSync(file).size, 'Content-Disposition': `attachment; filename="${path.basename(file)}"`, 'Cache-Control': 'no-store' });
        await pipeline(fs.createReadStream(file), c.res).catch(() => {}); // the download was cancelled
        return undefined;
      }),
      r('DELETE', /^\/api\/ws\/backups\/([\w.-]{1,80})$/, 'admin', (c) => {
        this.backups.remove(c.params[0]);
        return { ok: true };
      }),
      r('POST', /^\/api\/ws\/backups\/([\w.-]{1,80})\/restore$/, 'admin', async (c) => {
        const mode = c.body?.mode;
        if (mode !== 'add' && mode !== 'replace') throw new HttpError(400, 'Choose how to bring the backup back.');
        if (c.body.confirm !== true) throw new HttpError(400, 'Confirm that the backup should be brought back.', 'needs_confirm');
        const res = await this.engine.whileIdle(() => this.backups.restore(c.params[0], mode));
        this.engine.forgetStatus();
        this.engine.bus.publish('profiles.updated', {});
        this.engine.bus.publish('projects.updated', {});
        this.engine.bus.publish('workspace.restored', { mode });
        return res;
      }),

      // ---------------------------------------------------------- import (the user's own export file)
      r('POST', /^\/api\/ws\/import$/, 'admin', (c) => {
        if (!(c.body instanceof Buffer) || !c.body.length) throw new HttpError(400, 'Choose the export file first.');
        const { kind, conversations } = parseExport(c.body);
        const res = saveImport(this.repo, kind, conversations);
        this.engine.bus.publish('conversations.imported', { result: res });
        return res;
      }, { raw: IMPORT_LIMIT }),
      // ---------------------------------------------------------- import (what the agents keep on this PC)
      r('GET', /^\/api\/ws\/import\/local$/, 'any', (c) => {
        need(c, 'files');
        return this.local.list(this.profiles());
      }),
      // Going on here with a session the monitor shows, such as one in the Claude app: a copy of it as it stands.
      r('POST', /^\/api\/ws\/continue$/, 'any', async (c) => {
        need(c, 'files');
        const providerId = AGENT_PROVIDER[c.body?.agent as AgentId];
        // Sessions are kept per login; the monitor shows those of the program's own.
        const profile = this.profiles().filter((p) => p.providerId === providerId && p.enabled && !p.configDir).sort((a, b) => Number(b.isDefault) - Number(a.isDefault))[0];
        if (!profile) throw new HttpError(409, 'That agent has no profile in the workspace. Add one on the PC: Agents & accounts.', 'no_profile');
        if (providerId === 'claude-code' && !profile.settings.allowHeadless) throw new HttpError(409, 'Claude Code may not answer in the workspace yet. Allow it on the PC: Workspace → Agents & accounts → Claude Code → Edit.', 'headless_off');
        const id = String(c.body.id ?? '');
        // One that was sent there from here, or opened in a terminal: it goes on where it was.
        const own = providerId === 'claude-code' ? this.claudeApp.conversationOf(id) : undefined;
        if (own) {
          await this.claudeApp.catchUp(own);
          if (this.repo.getConversation(own)?.archived) this.engine.updateConversation(own, { archived: false });
          if (c.device) this.note({ id: c.device.id, name: c.device.name, kind: 'phone' }, 'conversation.continue', 'ok');
          return { result: 'duplicate', conversationId: own, folder: this.repo.getConversation(own)?.workingDir };
        }
        const res = await this.local.import(profile, id, true);
        if (res.result === 'empty') throw new HttpError(409, 'Nothing was asked in that conversation yet.', 'empty');
        if (res.result === 'imported') this.engine.bus.publish('conversations.imported', { result: res });
        if (c.device) this.note({ id: c.device.id, name: c.device.name, kind: 'phone' }, 'conversation.continue', 'ok');
        return res;
      }),
      r('POST', /^\/api\/ws\/import\/local$/, 'any', async (c) => {
        need(c, 'files');
        const profile = this.profiles().find((p) => p.id === c.body?.profileId);
        if (!profile) throw new HttpError(400, 'That profile no longer exists.');
        const res = await this.local.import(profile, String(c.body.id ?? ''));
        if (res.result === 'imported') this.engine.bus.publish('conversations.imported', { result: res });
        return res;
      }),

      // ---------------------------------------------------------- Claude Code permission prompts (this PC only)
      r('POST', /^\/api\/ws\/bridge\/permission$/, 'admin', async (c) => {
        const auth = String(c.req.headers.authorization ?? '');
        const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
        const out = token ? await this.bridge.handle(token, c.body) : undefined;
        if (!out) throw new HttpError(403, 'Unknown run');
        return out;
      }, { json: 16 * 1024 * 1024 }),

      // ---------------------------------------------------------- other computers
      ...hostRoutes({ hosts: this.hosts, identity: this.identity, repo: this.repo }),
    ];
  }

  private openStream(c: Ctx): undefined {
    const { res, req, url } = c;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const bus = this.engine.bus;
    const epoch = url.searchParams.get('epoch');
    const since = Number(url.searchParams.get('since') ?? req.headers['last-event-id']);
    res.write('retry: 2000\n\n');
    const replay = epoch === bus.epoch && Number.isFinite(since) ? bus.since(since) : undefined;
    if (replay) {
      for (const e of replay) if (!HOST_EVENTS.has(e.type) || mayUseHosts(c)) res.write(`id: ${e.seq}\nevent: ws\ndata: ${JSON.stringify(e)}\n\n`);
    } else {
      // A new server, or too far behind: the client reloads what it shows, then follows from here.
      res.write(`event: reset\ndata: ${JSON.stringify({ epoch: bus.epoch, seq: bus.lastSeq })}\n\n`);
    }
    this.streams.set(res, c);
    req.on('close', () => this.streams.delete(res));
    return undefined;
  }

  /** Opens the provider's own sign-in in a console window, with this profile's config folder. */
  private async openLogin(p: Profile): Promise<{ ok: boolean; message: string }> {
    const { agentId: id, loginArgs: args } = PROVIDERS[p.providerId];
    if (p.authType === 'web') throw new HttpError(400, 'You sign in on the website, in your own browser.');
    if (!id || !args) throw new HttpError(400, 'API profiles use a key: paste it in the profile instead.');
    const exe = this.d.agents.exe(id);
    if (!exe) throw new HttpError(400, `${PROVIDERS[p.providerId].name} is not installed on this PC.`);
    const label = `${path.basename(exe)} ${args.join(' ')}`;
    if (this.d.cfg.dryRun) return { ok: true, message: `Dry run: would open "${label}" for ${p.displayName}.` };
    const q = (s: string) => `"${s.replace(/"/g, '')}"`;
    // The window title is the only user text on this command line: plain characters only, so cmd can't expand or split it.
    const title = `Sign in: ${p.displayName}`.replace(/[^\p{L}\p{N} ._:()@-]/gu, ' ').slice(0, 100);
    const line = ['/c', 'start', q(title), '/D', q(this.dataDir), q(exe), ...args.map(q)].join(' ');
    await new Promise<void>((resolve, reject) => {
      const child = spawn('cmd.exe', [line], { detached: true, stdio: 'ignore', windowsHide: false, windowsVerbatimArguments: true, env: profileEnv(p), cwd: this.dataDir });
      child.once('error', reject);
      child.once('spawn', () => {
        child.unref();
        resolve();
      });
    });
    this.engine.forgetStatus(p.id);
    return { ok: true, message: `Opened ${PROVIDERS[p.providerId].name}'s own sign-in in a new window. Come back here when it says you're signed in.` };
  }
}

export function exportMarkdown(conv: Conversation, messages: Message[], profileName: (id: string) => string | undefined): string {
  const lines = [`# ${conv.title}`, '', `Exported from Agent Monitor on ${new Date().toISOString()}.${conv.source.startsWith('import:') ? ' This is a local copy of an imported conversation.' : ''}`, ''];
  for (const m of messages) {
    const who = m.role === 'user' ? 'You' : m.role === 'assistant' ? `${(m.profileId && profileName(m.profileId)) || 'Assistant'}${m.model ? ` · ${m.model}${m.effort ? ` (${m.effort})` : ''}` : ''}` : 'Event';
    lines.push(`## ${who} — ${new Date(m.createdAt).toISOString()}`, '');
    for (const b of m.content) {
      if (b.type === 'text') lines.push(b.text, '');
      else if (b.type === 'code') lines.push('```' + (b.language ?? ''), b.code, '```', '');
      else if (b.type === 'tool_call') lines.push(`> Tool: ${b.title} (${b.status})`, '');
      else if (b.type === 'permission') lines.push(`> Permission: ${b.title} — ${b.state}`, '');
      else if (b.type === 'error') lines.push(`> Error: ${b.message}`, '');
      else if (b.type === 'question') lines.push(...questionText(b).split('\n').map((l) => `> ${l}`), '');
      else if (b.type === 'web_prompt' && b.state === 'waiting') lines.push('> Waiting for the answer from the web app', '');
      else if (b.type === 'notice') lines.push(`> ${b.text}`, '');
      else if (b.type === 'handoff') lines.push(`> Switched from ${b.fromLabel ?? '?'} to ${b.toLabel} (${b.strategy})`, '');
      else if (b.type === 'image') lines.push(`> [image: ${b.name ?? b.attachmentId}]`, '');
      else if (b.type === 'attachment') lines.push(`> [file: ${b.name}]`, '');
      else if (b.type === 'files') lines.push(`> Files ${b.undid ? 'put back' : 'changed'}: ${b.files.map((f) => f.path).join(', ')}${b.total > b.files.length ? ` and ${b.total - b.files.length} more` : ''}`, '');
    }
  }
  return lines.join('\n');
}
