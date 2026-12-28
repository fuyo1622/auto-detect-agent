// Google Antigravity through its official ACP server (`agy acp`, https://antigravity.google/docs/ide/extensions/acp),
// with the login Antigravity already has. The workspace runs it with settings folders of its own (`--gemini-dir`), so
// the user's Antigravity settings are neither changed nor able to loosen the rules below:
// - chat: an agent definition without any tools, plus deny rules for every kind of tool;
// - agent: Antigravity asks before every file access, command, web request and MCP tool. Reading inside the folder (and
//   changing files there, if the profile allows it) is answered here after checking the real path; the user gets the rest.
// One process per profile and mode, started on first use and closed after a while without turns.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { groupLevels, joinLevel, splitLevel } from '../../agents/efforts.ts';
import { parseAgyModels } from '../../agents/parse.ts';
import { runCli } from '../../launch.ts';
import type { Logger } from '../../log.ts';
import { AcpClient } from '../acp/client.ts';
import { AcpError, cleanLine } from '../acp/errors.ts';
import { TurnMapper } from '../acp/events.ts';
import { allowedUnasked, projectAutomation } from '../acp/guard.ts';
import { permissionOutcome, toPermissionRequest } from '../acp/permissions.ts';
import type { Spawner } from '../acp/transport.ts';
import type { AcpSessionInfo, AcpTimeouts } from '../acp/types.ts';
import type { ImportedConversation } from '../importers.ts';
import { profileEnv } from '../profiles.ts';
import { PROVIDERS } from '../providers.ts';
import type { Capabilities, Mode, Profile, RateLimitSnapshot, RateLimitWindow } from '../types.ts';
import { copyConversation, listConversations, readConversation } from './antigravity-local.ts';
import type { LocalList } from './local.ts';
import { AdapterError, type AccountStatus, type AgentAdapter, type ModelInfo, type RunInput, type RunResult } from './types.ts';

const CHAT_AGENT = 'am-chat';
/** Start of the names of folders that only exist while a conversation of the user's is being copied. */
const COPIES = 'copy-';
/** Antigravity starts what these project files say without asking, and has no switch for it under ACP. */
const AUTOMATION = ['.agents/hooks.json', '.agents/mcp_config.json', '.agents/plugins', '.agents/plugins.json'];
const TOOLS = ['command(*)', 'write_file(*)', 'read_file(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)'];

const CHAT_AGENT_FILE = `---
name: ${CHAT_AGENT}
description: Conversation without tools, for the chat mode of the Agent Monitor workspace.
tools: []
excludeDefaultComponents: true
---

You are answering in a chat window. You have no tools: you can't read or change files, run commands or open web pages.
Answer conversationally in Markdown. If something needs files or commands, say that the conversation has to be switched to agent mode.
`;

/** Antigravity's own settings file for one of the workspace's folders. Never the user's. */
export function antigravitySettings(mode: Mode): Record<string, unknown> {
  // AI credits are paid extra usage on top of the plan: never spent from here.
  const base = { toolPermission: 'request-review', useG1Credits: false };
  return { ...base, permissions: mode === 'chat' ? { deny: TOOLS } : { ask: TOOLS } };
}

interface Runtime {
  client: AcpClient;
  /** Folders whose own automation (hooks, MCP servers) the user agreed to, with the content they agreed to. */
  automation: Map<string, string>;
  /** Sessions this process has open, with the model each is set to. */
  sessions: Map<string, { model?: string; defaultModel?: string }>;
  active: number;
  lastUsed: number;
}

/** Plays back copies of the user's conversations, in a folder of its own. */
interface Reader {
  client: AcpClient;
  dir: string;
  opened: Set<string>;
  timer?: NodeJS.Timeout;
}

interface Turn {
  rt: Runtime;
  /** Prompts sent for this turn that have no answer yet; steering adds one. */
  open: number;
  add: (text: string) => void;
}

export interface AntigravityOptions {
  /** The agy program (plus leading arguments for a stand-in). Undefined: not installed. */
  command: () => string[] | undefined;
  /** Folder for the workspace's own Antigravity settings and conversations. */
  dataDir: string;
  /** The user's own Antigravity CLI folder, whose conversations can be imported. */
  home?: string;
  log: Logger;
  version?: string;
  /** Plan usage, as the monitor reads it with `agy usage`. */
  quota?: () => RateLimitWindow[] | undefined;
  onRateLimits?: (profileId: string, snap: RateLimitSnapshot) => void;
  idleMs?: number;
  timeouts?: Partial<AcpTimeouts>;
  spawn?: Spawner;
}

export class AntigravityAdapter implements AgentAdapter {
  readonly providerId = 'antigravity' as const;
  /** A session keeps the tools (or lack of them) it was started with. */
  readonly modeBound = true;
  private readonly o: AntigravityOptions;
  private readonly runtimes = new Map<string, Runtime>();
  /** Finishing a turn with an older program or older settings; closed when the turn ends. */
  private readonly retired = new Set<Runtime>();
  private readonly turns = new Map<string, Turn>();
  private readonly readers = new Map<string, Reader>();
  private readonly sweeper: NodeJS.Timeout;
  private models: { at: number; list: ModelInfo[] } | undefined;
  /** What a new session uses when no model is chosen (gemini-4-neon-high). `agy models` doesn't say it. */
  private usual: string | undefined;
  private plan: string | undefined;
  /** Profile -> the limits it was last given. */
  private readonly limitsGiven = new Map<string, string>();

  constructor(o: AntigravityOptions) {
    this.o = o;
    this.usual = readUsual(this.usualFile());
    this.removeLeftCopies();
    this.sweeper = setInterval(() => this.sweep(), 30_000);
    this.sweeper.unref();
  }

  capabilities(): Capabilities {
    return PROVIDERS.antigravity.capabilities;
  }

  // ------------------------------------------------------------------ processes

  private dir(profile: Profile, mode: Mode): string {
    return path.join(this.o.dataDir, profile.id, mode);
  }

  /** Writes the settings this mode runs with, before each start: whatever changed them, the rules are back in place. */
  private prepare(profile: Profile, mode: Mode, dir = this.dir(profile, mode)): string {
    fs.mkdirSync(path.join(dir, 'antigravity-cli'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'antigravity-cli', 'settings.json'), JSON.stringify(antigravitySettings(mode), null, 2));
    if (mode === 'chat') {
      fs.mkdirSync(path.join(dir, 'config', 'agents'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'config', 'agents', `${CHAT_AGENT}.md`), CHAT_AGENT_FILE);
    }
    return dir;
  }

  private connect(profile: Profile, what: string, cwd: string, args: string[], onExit?: () => void): AcpClient {
    const cmd = this.o.command();
    if (!cmd?.length) throw new AdapterError('not_installed', 'Antigravity is not installed on this PC.');
    const client: AcpClient = new AcpClient({
      name: 'Antigravity',
      command: [...cmd, 'acp', ...args],
      env: profileEnv(profile),
      cwd,
      clientInfo: { name: 'agent-monitor', title: 'Agent Monitor', version: this.o.version ?? '0' },
      log: this.o.log,
      timeouts: this.o.timeouts,
      spawn: this.o.spawn,
      onExit: (why) => {
        this.o.log.info(`agy acp (${what}) for profile ${profile.displayName} ended: ${cleanLine(why)}`);
        for (const line of client.diagnostics()) this.o.log.debug(`agy acp: ${line}`);
        onExit?.();
      },
    });
    return client;
  }

  private runtime(profile: Profile, mode: Mode): Runtime {
    const key = `${profile.id}:${mode}`;
    const existing = this.runtimes.get(key);
    if (existing && !existing.client.exited) {
      existing.lastUsed = Date.now();
      return existing;
    }
    const dir = this.prepare(profile, mode);
    const args = ['--gemini-dir', dir, ...(mode === 'chat' ? ['--agent', CHAT_AGENT] : [])];
    const client = this.connect(profile, mode, dir, args, () => {
      if (this.runtimes.get(key)?.client === client) this.runtimes.delete(key);
    });
    const rt: Runtime = { client, automation: new Map(), sessions: new Map(), active: 0, lastUsed: Date.now() };
    this.runtimes.set(key, rt);
    return rt;
  }

  private retire(key: string, rt: Runtime): void {
    if (this.runtimes.get(key) === rt) this.runtimes.delete(key);
    if (rt.active > 0) this.retired.add(rt);
    else void rt.client.close();
  }

  /** Antigravity was updated: forget its models, and use the new version from the next turn. */
  reload(): void {
    this.models = undefined;
    for (const [key, rt] of [...this.runtimes]) this.retire(key, rt);
    for (const id of [...this.readers.keys()]) this.closeReader(id);
  }

  private sweep(): void {
    const idle = this.o.idleMs ?? 10 * 60_000;
    for (const [key, rt] of [...this.runtimes]) if (rt.active === 0 && Date.now() - rt.lastUsed > idle) this.retire(key, rt);
  }

  dispose(): void {
    clearInterval(this.sweeper);
    for (const id of [...this.readers.keys()]) this.closeReader(id);
    for (const rt of [...this.runtimes.values(), ...this.retired]) void rt.client.close();
    this.runtimes.clear();
    this.retired.clear();
  }

  /** The profile is gone: close its programs and delete the workspace's own Antigravity folder for it. */
  forgetProfile(profile: Profile): void {
    this.closeReader(profile.id);
    const own = [...this.runtimes].filter(([k]) => k.startsWith(`${profile.id}:`));
    for (const [k] of own) this.runtimes.delete(k);
    void Promise.all(own.map(([, rt]) => rt.client.close())).then(() => {
      fs.rm(path.join(this.o.dataDir, profile.id), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }, () => {});
    });
  }

  // ------------------------------------------------------------------ account

  async status(profile: Profile): Promise<AccountStatus> {
    const cmd = this.o.command();
    if (!cmd) return { installed: false, billing: 'unknown', problem: 'Antigravity is not installed on this PC.' };
    // `agy login --status` only looks at the saved login: no turn is used.
    const r = await runCli(cmd[0], [...cmd.slice(1), 'login', '--status'], 20_000, profileEnv(profile));
    const text = `${r.stdout}\n${r.stderr}`;
    const out: AccountStatus = { installed: true, billing: 'unknown' };
    const signed = /signed in(?: as [^\n(]*)?(?:\(([^)\n]*)\))?/i.exec(text);
    if (r.code === 0 && signed && !/not signed in/i.test(text)) {
      // The answer names the account's address; only how it signs in is kept.
      const how = (signed[1] ?? '').trim();
      out.signedIn = true;
      if (/api key|vertex|agent platform|cloud project/i.test(how)) {
        out.billing = 'pay_as_you_go';
        out.plan = how;
        out.detail = 'Antigravity is signed in with a metered login: its turns are billed to that API or Cloud account.';
      } else {
        out.billing = 'subscription';
        out.plan = this.plan ?? 'Google account';
      }
    } else if (r.code !== null) {
      out.signedIn = false;
      out.problem = 'Not signed in. Use Sign in on this profile, or run agy login in a terminal.';
    } else out.problem = `The sign-in state could not be read (${cleanLine(r.error ?? text)}).`;
    if (out.signedIn) out.rateLimits = this.limits(out.plan);
    return out;
  }

  /** Antigravity's limits are per group of models, so a full one doesn't pause the whole profile. */
  private limits(plan = this.plan): RateLimitSnapshot | undefined {
    const windows = this.o.quota?.();
    return windows?.length ? { windows, plan, reached: false, extraUsage: 'unknown', updatedAt: Date.now() } : undefined;
  }

  /** Passes on what the monitor has read since. */
  refreshLimits(profile: Profile): void {
    if (profile.billingType !== 'subscription') return;
    const snap = this.limits();
    const now = JSON.stringify(snap?.windows);
    if (!snap || this.limitsGiven.get(profile.id) === now) return;
    this.limitsGiven.set(profile.id, now);
    this.o.onRateLimits?.(profile.id, snap);
  }

  async listModels(profile: Profile): Promise<ModelInfo[]> {
    if (this.models && Date.now() - this.models.at < 3600_000) return this.models.list;
    const cmd = this.o.command();
    if (!cmd) return [];
    const r = await runCli(cmd[0], [...cmd.slice(1), 'models'], 30_000, profileEnv(profile));
    const list = this.grouped(parseAgyModels(r.stdout));
    if (list.length) this.models = { at: Date.now(), list };
    return list;
  }

  private grouped(flat: { id: string; label: string }[]): ModelInfo[] {
    return groupLevels(flat.map((m) => ({ id: m.id, label: m.label, images: true, ...(m.id === this.usual ? { isDefault: true } : {}) })));
  }

  private usualFile(): string {
    return path.join(this.o.dataDir, 'default-model.txt');
  }

  /** What a new or reopened session says about the plan and the models is newer than any cached list. */
  private learn(info: AcpSessionInfo, isNew: boolean): void {
    if (isNew && info.currentModel && info.currentModel !== this.usual) {
      this.usual = info.currentModel;
      // Kept for the next start: the page offers the levels of the default model before the first turn.
      try {
        fs.writeFileSync(this.usualFile(), info.currentModel);
      } catch (e) {
        this.o.log.debug(`could not keep Antigravity's default model: ${(e as Error).message}`);
      }
    }
    if (info.models.length) this.models = { at: Date.now(), list: this.grouped(info.models) };
    const tier = (info.meta?.antigravity as { tier?: { name?: unknown } } | undefined)?.tier?.name;
    if (typeof tier === 'string') this.plan = tier.slice(0, 60);
  }

  // ------------------------------------------------------------------ the user's own conversations

  /** Asked in the user's own Antigravity folder. No session is opened there. */
  async listLocal(profile: Profile): Promise<LocalList> {
    if (!this.o.home || !fs.existsSync(path.join(this.o.home, 'conversations'))) return { conversations: [] };
    fs.mkdirSync(this.o.dataDir, { recursive: true });
    const client = this.connect(profile, 'list', this.o.dataDir, ['--gemini-dir', path.dirname(this.o.home)]);
    try {
      return await listConversations(client);
    } finally {
      void client.close();
    }
  }

  /** Read from a copy, which is deleted soon after. Reading a dozen of them takes one process. */
  async readLocal(profile: Profile, id: string): Promise<ImportedConversation> {
    if (this.readers.get(profile.id)?.opened.has(id)) this.closeReader(profile.id); // it keeps the file of the last time open
    let r = this.readers.get(profile.id);
    if (!r || r.client.exited) this.readers.set(profile.id, (r = this.reader(profile)));
    clearTimeout(r.timer);
    r.timer = setTimeout(() => this.closeReader(profile.id), 15_000).unref();
    this.copy(id, this.o.home, r.dir);
    r.opened.add(id);
    return readConversation(r.client, id, r.dir);
  }

  private copy(id: string, home: string | undefined, dir: string): void {
    if (!home || !copyConversation(home, id, dir)) throw new AcpError('session_not_found', 'That conversation is no longer there.');
  }

  /** A process with an empty Antigravity folder of its own, for copies of the user's conversations. */
  private reader(profile: Profile): Reader {
    const dir = this.prepare(profile, 'chat', path.join(this.o.dataDir, profile.id, `${COPIES}${crypto.randomUUID()}`));
    return { client: this.connect(profile, 'copy', dir, ['--gemini-dir', dir]), dir, opened: new Set() };
  }

  private closeReader(profileId: string, r = this.readers.get(profileId)): void {
    if (!r) return;
    if (this.readers.get(profileId) === r) this.readers.delete(profileId);
    clearTimeout(r.timer);
    void r.client.close().then(() => fs.rm(r.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }, () => {}));
  }

  /** Copies of conversations that were being read when the PC or the app stopped. */
  private removeLeftCopies(): void {
    try {
      for (const p of fs.readdirSync(this.o.dataDir)) {
        for (const f of fs.readdirSync(path.join(this.o.dataDir, p))) if (f.startsWith(COPIES)) fs.rmSync(path.join(this.o.dataDir, p, f), { recursive: true, force: true });
      }
    } catch {
      /* nothing there yet, or still in use: next time */
    }
  }

  /** Makes a session of the workspace that goes on from the user's own one, and returns its id. */
  private async fork(input: RunInput, id: string): Promise<string> {
    const r = this.reader(input.profile);
    try {
      this.copy(id, this.o.home, r.dir);
      const { sessionId } = await r.client.forkSession(id, r.dir);
      this.copy(sessionId, path.join(r.dir, 'antigravity-cli'), this.dir(input.profile, input.mode));
      return sessionId;
    } finally {
      this.closeReader(input.profile.id, r);
    }
  }

  // ------------------------------------------------------------------ turns

  /** Adds to the running turn: Antigravity treats a second prompt during a turn as steering. */
  async steer(_profile: Profile, sessionId: string, text: string): Promise<boolean> {
    const t = this.turns.get(sessionId);
    if (!t || t.open < 1) return false;
    t.add(text);
    return true;
  }

  async run(input: RunInput): Promise<RunResult> {
    const rt = this.runtime(input.profile, input.mode);
    rt.active++;
    try {
      return await this.turn(rt, input);
    } finally {
      rt.active--;
      rt.lastUsed = Date.now();
      if (rt.active === 0 && this.retired.delete(rt)) void rt.client.close();
    }
  }

  /** Hooks and MCP servers that come with a project run without a question, so the user is asked once about them. */
  private async automationAgreed(rt: Runtime, input: RunInput): Promise<boolean> {
    const a = projectAutomation(input.cwd, AUTOMATION);
    if (!a || rt.automation.get(input.cwd) === a.hash) return true;
    try {
      const answer = await input.requestPermission({
        id: `automation-${a.hash.slice(0, 16)}`,
        kind: 'command',
        title: 'Let this project run its own automation (hooks or MCP servers)',
        detail: `These files make Antigravity start programs without asking about each one:\n${a.files.join('\n')}\n\nAllow this only for a project you trust.`,
        cwd: input.cwd,
        options: ['allow', 'deny'],
      });
      if (answer === 'deny') return false;
    } catch {
      return false; // stopped while the question was open
    }
    rt.automation.set(input.cwd, a.hash);
    return true;
  }

  private async session(rt: Runtime, input: RunInput): Promise<{ id: string } | { lost: true }> {
    const known = input.nativeSessionId;
    if (known && !input.fork && rt.sessions.has(known)) return { id: known };
    let info: AcpSessionInfo;
    if (known) {
      try {
        info = await rt.client.openSession(input.fork ? await this.fork(input, known) : known, input.cwd);
      } catch (e) {
        const err = e as AcpError;
        if (err.code === 'session_not_found' || err.code === 'unsupported' || (input.fork && err.code === 'agent_error')) {
          input.emit({ type: 'notice', text: `Antigravity could not reopen its session (${cleanLine(err.message)}).` });
          return { lost: true };
        }
        throw err;
      }
      input.emit({ type: input.fork ? 'session.created' : 'session.resumed', nativeSessionId: info.sessionId });
    } else {
      info = await rt.client.newSession(input.cwd);
      input.emit({ type: 'session.created', nativeSessionId: info.sessionId });
    }
    this.learn(info, !known);
    rt.sessions.set(info.sessionId, { model: info.currentModel, defaultModel: this.usual ?? info.currentModel });
    // "default" asks according to the settings above. Said explicitly, in case a session remembers a looser mode.
    if (info.modes.includes('default') && info.currentMode !== 'default') await rt.client.setMode(info.sessionId, 'default');
    return { id: info.sessionId };
  }

  private async turn(rt: Runtime, input: RunInput): Promise<RunResult> {
    const { emit, signal } = input;
    if (input.mode === 'agent' && !(await this.automationAgreed(rt, input))) {
      if (signal.aborted) return { status: 'interrupted', nativeSessionId: input.nativeSessionId };
      emit({ type: 'error', code: 'automation_declined', message: 'Not started: Antigravity would run this project’s own automation as soon as it works in the folder.', retryable: true });
      return { status: 'failed', nativeSessionId: input.nativeSessionId };
    }
    let id: string;
    try {
      const s = await this.session(rt, input);
      if ('lost' in s) return { status: 'failed', sessionLost: true };
      id = s.id;
      const cur = rt.sessions.get(id)!;
      let model = cur.defaultModel;
      if (input.model || (input.effort && model)) {
        const models = this.models?.list ?? (await this.listModels(input.profile));
        model = joinLevel(models, input.model ?? splitLevel(models, model!).model, input.effort);
      }
      if (model && model !== cur.model) {
        await rt.client.setModel(id, model);
        cur.model = model;
      }
    } catch (e) {
      return this.fail(e as AcpError, input, input.nativeSessionId);
    }
    if (signal.aborted) return { status: 'interrupted', nativeSessionId: id };

    const { client } = rt;
    const map = new TurnMapper(emit, input.cwd);
    let finish!: (r: RunResult['status']) => void;
    const done = new Promise<RunResult['status']>((r) => (finish = r));
    let stopped = false;
    const turn: Turn = { rt, open: 0, add: () => {} };
    const send = (blocks: Record<string, unknown>[]) => {
      turn.open++;
      client.prompt(id, blocks).then(
        (r) => {
          turn.open--;
          if (r.usage) emit({ type: 'usage.updated', usage: r.usage, ...this.using(rt, id) });
          if (r.stopReason === 'cancelled') stopped = true;
          if (turn.open > 0) return; // a steered turn ends with its last prompt
          if (r.stopReason === 'refusal') emit({ type: 'notice', text: 'The model declined to answer this.' });
          else if (r.stopReason === 'max_tokens' || r.stopReason === 'max_turn_requests') emit({ type: 'notice', text: 'The reply stopped at a length limit. Send “continue” to go on.' });
          finish(stopped ? 'interrupted' : 'completed');
        },
        (e: AcpError) => {
          turn.open--;
          if (signal.aborted) return finish('interrupted');
          if (turn.open > 0 && e.code !== 'runtime_exited') {
            emit({ type: 'notice', text: `The added input was not accepted: ${cleanLine(e.message)}` });
            return;
          }
          finish(this.fail(e, input, id).status);
        },
      );
    };
    turn.add = (text) => send([{ type: 'text', text }]);

    const detach = client.attach(id, {
      update: (u) => map.handle(u),
      permission: async (req) => {
        if (input.mode === 'chat') return permissionOutcome(req, 'deny');
        if (allowedUnasked(req.toolCall, input.cwd, input.profile.settings.agentApprovals === 'auto')) return permissionOutcome(req, 'allow');
        const decision = await input.requestPermission(toPermissionRequest(req, input.cwd));
        if (decision === 'deny') map.declined.add(req.toolCall.toolCallId);
        return permissionOutcome(req, decision);
      },
    });
    this.turns.set(id, turn);

    let giveUp: NodeJS.Timeout | undefined;
    const onAbort = () => {
      void client.cancel(id);
      // It must really stop: if the turn doesn't end soon, the program is ended (once no other conversation uses it).
      giveUp = setTimeout(() => {
        this.o.log.warn('agy acp did not end a stopped turn in time');
        rt.sessions.delete(id);
        const key = [...this.runtimes].find(([, x]) => x === rt)?.[0];
        if (key && rt.active > 1) this.retire(key, rt);
        else {
          if (key) this.runtimes.delete(key); // the next turn must not pick a program that is being ended
          void client.close(true);
        }
        finish('interrupted');
      }, client.timeouts.cancel);
    };
    try {
      const images = input.images.map((i) => ({ type: 'image', mimeType: i.mime, data: fs.readFileSync(i.path).toString('base64') }));
      send([{ type: 'text', text: input.text }, ...images]);
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
      return { status: await done, nativeSessionId: id };
    } finally {
      clearTimeout(giveUp);
      signal.removeEventListener('abort', onAbort);
      map.finish();
      detach();
      this.turns.delete(id);
    }
  }

  /** The model and level a session is set to, for the reply. */
  private using(rt: Runtime, id: string): { model?: string; effort?: string } {
    const model = rt.sessions.get(id)?.model;
    return model ? splitLevel(this.models?.list ?? [], model) : {};
  }

  private fail(e: AcpError, input: RunInput, nativeSessionId: string | undefined): RunResult {
    const message = cleanLine(e.message) || 'Antigravity failed.';
    if (input.signal.aborted) return { status: 'interrupted', nativeSessionId };
    if (e.code === 'runtime_exited') input.emit({ type: 'runtime.disconnected', message });
    else if (e.code === 'auth') input.emit({ type: 'error', code: 'auth', message: 'Antigravity is not signed in. Sign in on the PC (Agents & accounts → Sign in, or run agy login), then retry.', retryable: true });
    else if (/quota|rate.?limit|resource.?exhausted|usage limit|\b429\b/i.test(message)) {
      // Limits are per group of models: another model may still work, so the profile isn't paused.
      input.emit({ type: 'error', code: 'limit_reached', message: `${message} Antigravity’s limits are per group of models: wait for the reset, or pick another model.`, retryable: true });
    } else input.emit({ type: 'error', code: e.code ?? 'antigravity_error', message, retryable: e.code !== 'incompatible' });
    return { status: 'failed', nativeSessionId };
  }
}

function readUsual(file: string): string | undefined {
  try {
    const id = fs.readFileSync(file, 'utf8').trim();
    return /^[\w.:/@[\]-]{1,100}$/.test(id) ? id : undefined;
  } catch {
    return undefined; // not known yet
  }
}
