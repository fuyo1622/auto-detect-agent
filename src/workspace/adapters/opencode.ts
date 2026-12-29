// opencode through its official ACP server (`opencode acp`, https://opencode.ai/docs/acp), with the sign-ins opencode
// already has. The server is a private one: opencode's background service and its settings files are not touched. The
// workspace's own rules are given to this process only (OPENCODE_CONFIG_CONTENT) and come after everything else:
// - agent: opencode asks before every tool. Reading inside the folder (and changing files there, if the profile allows
//   it) is answered here after checking the real path; the user gets the rest;
// - chat: an agent whose every tool is denied.
// Settings, plugins and MCP servers that come with a project are not loaded: opencode starts them without a question.
import fs from 'node:fs';
import path from 'node:path';
import { EFFORT_RE } from '../../agents/efforts.ts';
import { parseOpencodeAuth } from '../../agents/parse.ts';
import { runCli } from '../../launch.ts';
import type { Logger } from '../../log.ts';
import { AcpClient } from '../acp/client.ts';
import { AcpError, cleanLine } from '../acp/errors.ts';
import { allowedUnasked } from '../acp/guard.ts';
import { listConversations, readConversation } from '../acp/history.ts';
import { permissionOutcome, toPermissionRequest } from '../acp/permissions.ts';
import { RuntimePool, type AcpRuntime } from '../acp/pool.ts';
import type { Spawner } from '../acp/transport.ts';
import { AcpTurn } from '../acp/turn.ts';
import type { AcpPermissionRequest, AcpSessionInfo, AcpTimeouts, AcpToolCall } from '../acp/types.ts';
import type { ImportedConversation } from '../importers.ts';
import { profileEnv } from '../profiles.ts';
import { PROVIDERS } from '../providers.ts';
import type { Capabilities, Mode, Profile, Question } from '../types.ts';
import { form } from './codex-ask.ts';
import type { LocalList } from './local.ts';
import { AdapterError, type AccountStatus, type AgentAdapter, type ModelInfo, type RunInput, type RunResult } from './types.ts';

const AGENT: Record<Mode, string> = { agent: 'am-agent', chat: 'am-chat' };
const CHAT_PROMPT = `You are answering in a chat window. You have no tools: you can't read or change files, run commands or open web pages.
Answer conversationally in Markdown. If something needs files or commands, say that the conversation has to be switched to agent mode.`;

type Rule = { action: string; resource: string; effect: 'allow' | 'ask' | 'deny' };
const rule = (action: string, effect: Rule['effect'], resource = '*'): Rule => ({ action, resource, effect });

/**
 * The files in which a project tells agents about itself, from the folder up to its repository. opencode skips them
 * together with the project's settings; but they are only text, so they are given to it by name.
 */
export function projectInstructions(cwd: string): string[] {
  const dirs = [path.resolve(cwd)];
  while (!fs.existsSync(path.join(dirs[0], '.git'))) {
    const parent = path.dirname(dirs[0]);
    if (parent === dirs[0]) {
      dirs.splice(0, dirs.length - 1); // not in a repository: only the folder itself
      break;
    }
    dirs.unshift(parent);
  }
  return dirs.flatMap((d) => ['AGENTS.md', 'CLAUDE.md'].map((n) => path.join(d, n))).filter((f) => fs.existsSync(f));
}

/** What the workspace's opencode runs with. The last rule that fits decides, and these are the last ones. */
export function opencodeConfig(instructions: string[] = []): Record<string, unknown> {
  // Where a tool works is checked here, from the real path; asking about the folder as well would ask twice.
  // Helper agents have rules of their own, some looser, and go on in the background when the turn has ended.
  const agent = [rule('*', 'ask'), rule('external_directory', 'allow'), rule('question', 'allow'), rule('skill', 'allow'), rule('subagent', 'deny')];
  return {
    instructions,
    permissions: [rule('*', 'ask')],
    agents: {
      [AGENT.agent]: { mode: 'primary', permissions: agent },
      [AGENT.chat]: { mode: 'primary', system: CHAT_PROMPT, permissions: [rule('*', 'deny')] },
    },
  };
}

/**
 * Who pays for a model, from its provider. opencode doesn't say it, so whatever isn't known to be part of a plan, free
 * or on this PC counts as billed per use.
 */
export function opencodeBilling(model: string): 'plan' | 'free' | 'local' | 'metered' {
  const [provider, id = ''] = model.split('/', 2);
  if (provider === 'opencode') return id === 'big-pickle' || id.endsWith('-free') ? 'free' : 'metered';
  if (provider === 'opencode-go' || provider === 'github-copilot') return 'plan';
  if (provider === 'ollama' || provider === 'lmstudio' || provider === 'llama.cpp') return 'local';
  return 'metered';
}

/** A search without a folder works in the conversation's own; a pattern can still point out of it. */
export function searchesInside(t: AcpToolCall): boolean {
  if (t.name !== 'glob' && t.name !== 'grep') return false;
  const i = (t.rawInput ?? {}) as Record<string, unknown>;
  return !i.path && ['pattern', 'include', 'glob'].every((k) => (t.name === 'grep' && k === 'pattern') || i[k] === undefined || (typeof i[k] === 'string' && !/\.\.|^[\\/~]|^[a-z]:/i.test(i[k])));
}

/** The form of opencode's question tool: a field per question (q0, q1…), and next to it one for an answer in own words. */
export function questionForm(schema: any): ReturnType<typeof form> {
  const all = schema?.properties ?? {};
  const keys = Object.keys(all).filter((k) => !(k.endsWith('_custom') && all[k.slice(0, -7)]));
  if (!keys.length || !keys.every((k) => all[k].oneOf || all[k].items?.anyOf)) return form(schema);
  const choices = (k: string): { const: string; title?: string; description?: string }[] => all[k].oneOf ?? all[k].items.anyOf;
  const label = (c: { const: string; title?: string }) => c.title || c.const;
  return {
    questions: keys.map((k): Question => ({
      title: all[k].description || all[k].title || k,
      options: choices(k).map((c) => ({ label: label(c), ...(c.description ? { detail: c.description } : {}) })),
      ...(all[k].type === 'array' ? { many: true } : {}),
      ...(all[`${k}_custom`] ? { other: true } : {}),
      required: (schema.required ?? []).includes(k),
    })),
    content: (answers) => {
      const out: Record<string, unknown> = {};
      keys.forEach((k, i) => {
        const picked = choices(k).filter((c) => answers[i].includes(label(c)));
        const own = answers[i].filter((a) => !choices(k).some((c) => label(c) === a));
        if (picked.length) out[k] = all[k].type === 'array' ? picked.map((c) => c.const) : picked[0].const;
        if (own.length && all[`${k}_custom`]) out[`${k}_custom`] = own.join(', ');
      });
      return out;
    },
  };
}

interface Session {
  /** What it is set to now. */
  model?: string;
  effort?: string;
  /** What opencode chose for it. */
  defaultModel?: string;
  /** Its cost so far, in USD. Undefined: it is older than this process, so what a turn adds isn't known. */
  cost?: number;
}

interface Runtime extends AcpRuntime {
  sessions: Map<string, Session>;
}

export interface OpencodeOptions {
  /** The opencode program (plus leading arguments for a stand-in). Undefined: not installed. */
  command: () => string[] | undefined;
  /** An empty folder of the workspace for the process itself. */
  dataDir: string;
  log: Logger;
  version?: string;
  idleMs?: number;
  timeouts?: Partial<AcpTimeouts>;
  spawn?: Spawner;
}

export class OpencodeAdapter implements AgentAdapter {
  readonly providerId = 'opencode' as const;
  /** opencode ties a session to the folder it was started in, and chats have a folder of their own. */
  readonly modeBound = true;
  private readonly o: OpencodeOptions;
  private readonly pool: RuntimePool<Runtime>;
  private readonly turns = new Map<string, { turn: AcpTurn; client: AcpClient }>();
  private readonly models = new Map<string, { at: number; list: ModelInfo[] }>();
  /** Folders of the user's own conversations, from the last list: opencode opens one only with its folder. */
  private readonly folders = new Map<string, string>();

  constructor(o: OpencodeOptions) {
    this.o = o;
    this.pool = new RuntimePool(o.idleMs);
  }

  capabilities(): Capabilities {
    return PROVIDERS.opencode.capabilities;
  }

  // ------------------------------------------------------------------ process

  private command(): string[] {
    const cmd = this.o.command();
    if (!cmd?.length) throw new AdapterError('not_installed', 'opencode is not installed on this PC.');
    return cmd;
  }

  private env(profile: Profile, folder?: string): NodeJS.ProcessEnv {
    return {
      ...profileEnv(profile),
      OPENCODE_CONFIG_CONTENT: JSON.stringify(opencodeConfig(folder ? projectInstructions(folder) : [])),
      OPENCODE_DISABLE_PROJECT_CONFIG: '1',
      // Updates are made in Monitor, after a yes.
      OPENCODE_DISABLE_AUTOUPDATE: '1',
    };
  }

  /** One process for each project folder, because each has instructions of its own, and one for everything else. */
  private runtime(profile: Profile, folder?: string): Runtime {
    return this.pool.get(`${profile.id}:${folder ?? ''}`, (ended) => {
      const command = [...this.command(), 'acp'];
      fs.mkdirSync(this.o.dataDir, { recursive: true });
      const client: AcpClient = new AcpClient({
        name: 'opencode',
        command,
        env: this.env(profile, folder),
        cwd: this.o.dataDir,
        clientInfo: { name: 'agent-monitor', title: 'Agent Monitor', version: this.o.version ?? '0' },
        log: this.o.log,
        timeouts: this.o.timeouts,
        spawn: this.o.spawn,
        forms: true,
        onExit: (why) => {
          this.o.log.info(`opencode acp for profile ${profile.displayName} ended: ${cleanLine(why)}`);
          for (const line of client.diagnostics()) this.o.log.debug(`opencode acp: ${line}`);
          ended();
        },
      });
      return { client, sessions: new Map() };
    });
  }

  /** opencode was updated, or its sign-ins changed: use the new version from the next turn. */
  reload(): void {
    this.models.clear();
    this.pool.retireAll();
  }

  dispose(): void {
    this.pool.dispose();
  }

  forgetProfile(profile: Profile): void {
    this.models.delete(profile.id);
    void this.pool.close(`${profile.id}:`);
  }

  // ------------------------------------------------------------------ account

  async status(profile: Profile): Promise<AccountStatus> {
    const cmd = this.o.command();
    if (!cmd) return { installed: false, billing: 'unknown', problem: 'opencode is not installed on this PC.' };
    // A private server, so that the background service (with the user's normal sign-ins) is neither asked nor started.
    const r = await runCli(cmd[0], [...cmd.slice(1), 'auth', 'list', '--standalone'], 20_000, profileEnv(profile));
    const text = `${r.stdout}\n${r.stderr}`;
    const { signedIn, plan } = parseOpencodeAuth(text);
    if (r.code === null || (r.code !== 0 && signedIn === undefined)) return { installed: true, billing: 'unknown', problem: `The sign-in state could not be read (${cleanLine(r.error ?? text)}).` };
    const out: AccountStatus = { installed: true, signedIn: true, billing: 'subscription', plan: plan ?? 'Free models' };
    const others = (plan ?? '').split(', ').filter((p) => p && !/^(opencode go|github copilot)$/i.test(p));
    if (!plan) out.detail = 'No sign-in: only opencode’s free models can be used.';
    else if (others.length && !profile.settings.apiEnabled) out.detail = `Models of ${others.join(', ')} may be billed per use, so they are not offered. Allow that in the profile to use them.`;
    return out;
  }

  private usable(profile: Profile, model: string): boolean {
    return !!profile.settings.apiEnabled || opencodeBilling(model) !== 'metered';
  }

  /** Asked in a session of its own, which is deleted again. It takes no turn. */
  async listModels(profile: Profile): Promise<ModelInfo[]> {
    const c = this.models.get(profile.id);
    if (c && Date.now() - c.at < 3600_000) return this.offered(profile, c.list);
    if (!this.o.command()) return [];
    const rt = this.runtime(profile);
    return this.pool.use(rt, async () => {
      const s = await rt.client.newSession(this.o.dataDir);
      try {
        const list: ModelInfo[] = [];
        for (const m of s.models) {
          // Which levels there are depends on the model that is set.
          const at = await rt.client.setOption(s.sessionId, 'model', m.id);
          const efforts = (at.efforts ?? []).filter((e) => e !== 'default' && EFFORT_RE.test(e));
          list.push({ id: m.id, label: m.label, images: true, ...(efforts.length ? { efforts } : {}), ...(m.id === s.currentModel ? { isDefault: true } : {}) });
        }
        if (list.length) this.models.set(profile.id, { at: Date.now(), list });
        return this.offered(profile, list);
      } finally {
        await rt.client.deleteSession(s.sessionId).catch((e: Error) => this.o.log.debug(`opencode kept an empty session: ${cleanLine(e.message)}`));
      }
    });
  }

  private offered(profile: Profile, list: ModelInfo[]): ModelInfo[] {
    return list.filter((m) => this.usable(profile, m.id));
  }

  // ------------------------------------------------------------------ the user's own conversations

  async listLocal(profile: Profile): Promise<LocalList> {
    if (!this.o.command()) return { conversations: [], absent: true };
    const rt = this.runtime(profile);
    const list = await this.pool.use(rt, () => listConversations(rt.client));
    for (const c of list.conversations) if (c.folder) this.folders.set(c.id, c.folder);
    return list;
  }

  async readLocal(profile: Profile, id: string): Promise<ImportedConversation> {
    const folder = await this.folderOf(profile, id);
    const rt = this.runtime(profile);
    return this.pool.use(rt, async () => {
      const c = await readConversation(rt.client, id, folder);
      await rt.client.closeSession(id).catch(() => {});
      return c;
    });
  }

  private async folderOf(profile: Profile, id: string): Promise<string> {
    if (!this.folders.has(id)) await this.listLocal(profile);
    const folder = this.folders.get(id);
    if (!folder) throw new AcpError('session_not_found', 'That conversation is no longer there.');
    return folder;
  }

  // ------------------------------------------------------------------ turns

  /** Adds to the running turn, with opencode's own extension of ACP. */
  async steer(_profile: Profile, sessionId: string, text: string): Promise<boolean> {
    const t = this.turns.get(sessionId);
    if (!t?.turn.running) return false;
    const r = await t.client.request('_session/steering', { sessionId, prompt: [{ type: 'text', text }] });
    return r?.outcome === 'injected';
  }

  run(input: RunInput): Promise<RunResult> {
    const rt = this.runtime(input.profile, input.mode === 'agent' ? input.cwd : undefined);
    return this.pool.use(rt, () => this.turn(rt, input));
  }

  private async session(rt: Runtime, input: RunInput): Promise<{ id: string } | { lost: true }> {
    const known = input.nativeSessionId;
    if (known && !input.fork && rt.sessions.has(known)) return { id: known };
    let info: AcpSessionInfo;
    if (known) {
      try {
        info = input.fork ? await rt.client.forkSession(known, await this.folderOf(input.profile, known)) : await rt.client.openSession(known, input.cwd);
      } catch (e) {
        const err = e as AcpError;
        if (err.code === 'session_not_found' || err.code === 'unsupported' || (input.fork && err.code === 'agent_error')) {
          input.emit({ type: 'notice', text: `opencode could not reopen its session (${cleanLine(err.message)}).` });
          return { lost: true };
        }
        throw err;
      }
      input.emit({ type: input.fork ? 'session.created' : 'session.resumed', nativeSessionId: info.sessionId });
    } else {
      info = await rt.client.newSession(input.cwd);
      input.emit({ type: 'session.created', nativeSessionId: info.sessionId });
    }
    rt.sessions.set(info.sessionId, { model: info.currentModel, effort: info.currentEffort, defaultModel: info.currentModel, ...(known ? {} : { cost: 0 }) });
    // Said every time: these rules are what keeps the agent from acting without a question.
    await rt.client.setMode(info.sessionId, AGENT[input.mode]);
    return { id: info.sessionId };
  }

  /** Sets the model and level the user chose. Throws for a model that would cost money without a yes to that. */
  private async choose(rt: Runtime, id: string, input: RunInput): Promise<void> {
    const cur = rt.sessions.get(id)!;
    const model = input.model ?? cur.defaultModel;
    if (model && !this.usable(input.profile, model)) {
      throw new AdapterError('metered_model', `${model} may be billed per use. Pick another model, or allow paid models in the profile.`);
    }
    if (model && model !== cur.model) {
      const at = await rt.client.setOption(id, 'model', model);
      cur.model = model;
      cur.effort = at.currentEffort;
    }
    const effort = input.effort ?? 'default';
    if (cur.effort !== undefined && effort !== cur.effort) {
      const at = await rt.client.setOption(id, 'effort', effort);
      cur.effort = at.currentEffort ?? effort;
    }
  }

  private async turn(rt: Runtime, input: RunInput): Promise<RunResult> {
    let id: string;
    try {
      const s = await this.session(rt, input);
      if ('lost' in s) return { status: 'failed', sessionLost: true };
      id = s.id;
      await this.choose(rt, id, input);
    } catch (e) {
      if (e instanceof AdapterError) throw e;
      return this.fail(e as AcpError, input, input.nativeSessionId);
    }
    if (input.signal.aborted) return { status: 'interrupted', nativeSessionId: id };

    const cur = rt.sessions.get(id)!;
    let cost: number | undefined;
    const turn = new AcpTurn({
      client: rt.client,
      sessionId: id,
      input,
      permission: async (req, map) => {
        map.asked(req.toolCall);
        if (input.mode === 'chat') return permissionOutcome(req, 'deny');
        if (searchesInside(req.toolCall) || allowedUnasked(req.toolCall, input.cwd, input.profile.settings.agentApprovals === 'auto')) return permissionOutcome(req, 'allow');
        const decision = await input.requestPermission(toPermissionRequest(onceOnly(req), input.cwd));
        if (decision === 'deny') map.declined.add(req.toolCall.toolCallId);
        return permissionOutcome(req, decision);
      },
      form: (p) => this.form(p, input),
      update: (u) => {
        const total = u.sessionUpdate === 'usage_update' ? Number(u.cost?.amount) : NaN;
        if (!Number.isFinite(total)) return;
        if (cur.cost !== undefined) cost = Math.max(0, total - cur.cost) + (cost ?? 0);
        cur.cost = total;
      },
      using: () => ({ model: cur.model, ...(cur.effort && cur.effort !== 'default' ? { effort: cur.effort } : {}) }),
      cost: () => cost || undefined, // 0 says nothing: plans and free models are reported that way
      hidden: ['question'],
      declinedNote: 'opencode ends its turn when something is declined. Say what it should do instead, or “continue”.',
      failed: (e) => this.fail(e, input, id).status,
      stuck: () => {
        this.o.log.warn('opencode acp did not end a stopped turn in time');
        rt.sessions.delete(id);
        this.pool.giveUp(rt);
      },
    });
    this.turns.set(id, { turn, client: rt.client });
    try {
      return { status: await turn.run(), nativeSessionId: id };
    } finally {
      this.turns.delete(id);
    }
  }

  private async form(p: Record<string, any>, input: RunInput): Promise<unknown> {
    const f = p.requestedSchema ? questionForm(p.requestedSchema) : undefined;
    if (!f?.questions.length) return { action: 'cancel' };
    const text = typeof p.message === 'string' && !/^questions?$/i.test(p.message.trim()) ? p.message : undefined;
    const answers = await input.ask({ questions: f.questions, text, check: (a) => void f.content(a), signal: input.signal });
    return answers ? { action: 'accept', content: f.content(answers) } : { action: 'decline' };
  }

  private fail(e: AcpError, input: RunInput, nativeSessionId: string | undefined): RunResult {
    const message = cleanLine(e.message.replace(/^Internal error: /, '')) || 'opencode failed.';
    if (input.signal.aborted) return { status: 'interrupted', nativeSessionId };
    if (e.code === 'runtime_exited') input.emit({ type: 'runtime.disconnected', message });
    else if (e.code === 'auth') input.emit({ type: 'error', code: 'auth', message: 'opencode is not signed in to the provider of this model. Sign in on the PC (Agents & accounts → Sign in, or run opencode auth login), or pick another model.', retryable: true });
    else if (input.mode === 'chat' && /free usage limit/i.test(message)) {
      // Seen with 2.6.7: the free service turns down every request without tools with this message, used up or not.
      input.emit({ type: 'error', code: 'free_chat', message: 'opencode’s free models don’t answer in chat mode: they are only for work with tools. Switch the conversation to agent mode, or pick a model of a plan.', retryable: false });
    } else if (/quota|rate.?limit|usage limit|limit reached|\b429\b/i.test(message)) {
      // Another model may still work, so the profile isn't paused.
      input.emit({ type: 'error', code: 'limit_reached', message: `${message} Wait for the reset, or pick another model.`, retryable: true });
    } else input.emit({ type: 'error', code: e.code ?? 'opencode_error', message, retryable: e.code !== 'incompatible' });
    return { status: 'failed', nativeSessionId };
  }
}

/** opencode's "always" is kept for the project, also for opencode itself: more than "for this session" would say. */
function onceOnly(req: AcpPermissionRequest): AcpPermissionRequest {
  return { ...req, options: req.options.filter((o) => o.kind !== 'allow_always') };
}
