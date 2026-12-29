// Codex through its app server (`codex app-server`: OpenAI's documented JSON-RPC protocol over stdio).
// One long-lived server per profile (its own CODEX_HOME for isolated profiles), started on first use and closed
// after a while without turns. Threads are Codex's own sessions: they resume natively and show up in the Codex app.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { CODEX_TERMINAL_ONLY, EFFORT_RE } from '../../agents/efforts.ts';
import { windowLabel } from '../../agents/parse.ts';
import type { Logger } from '../../log.ts';
import type { ImportedConversation, ImportedMessage } from '../importers.ts';
import { profileEnv } from '../profiles.ts';
import { PROVIDERS } from '../providers.ts';
import { redactText } from '../redact.ts';
import type { AgentEvent, Capabilities, PermissionDecision, Profile, RateLimitSnapshot, ToolStatus } from '../types.ts';
import { form, messageQuestions, requestedInput, toolApproval } from './codex-ask.ts';
import { firstLine, isNativeId, LOCAL_LIMIT, mergeReplies, type LocalConversation, type LocalList } from './local.ts';
import { AdapterError, type AccountStatus, type AgentAdapter, type ModelInfo, type RunInput, type RunResult } from './types.ts';

type Json = any;
type Spawner = (file: string, args: string[], env: NodeJS.ProcessEnv) => ChildProcessWithoutNullStreams;

const CLIENT_INFO = { name: 'agent-monitor', title: 'Agent Monitor', version: '1' };
const PLAN_NAMES: Record<string, string> = { plus: 'Plus', pro: 'Pro', prolite: 'Pro Lite', go: 'Go', free: 'Free', team: 'Team', business: 'Business', enterprise: 'Enterprise', edu: 'Edu' };

/** Shared by chat and agent mode (a thread can move from one to the other), so it describes both. */
const DEVELOPER_INSTRUCTIONS =
  'This thread is driven from the Agent Monitor workspace, a chat UI on the user’s PC. When a turn runs with a read-only sandbox ' +
  '(chat mode), answer conversationally in Markdown and do not try to run commands or edit files unless the user asks for it. ' +
  'When it runs with workspace write access (agent mode), work in the given folder as usual.';

/** Line-delimited JSON-RPC over a child's stdio. */
class RpcProcess {
  private readonly child: ChildProcessWithoutNullStreams;
  private buf = '';
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void; timer?: NodeJS.Timeout }>();
  stderr = '';
  exited = false;
  onNotification: (method: string, params: Json) => void = () => {};
  onRequest: (id: number | string, method: string, params: Json) => void = () => {};
  onExit: (why: string) => void = () => {};

  constructor(child: ChildProcessWithoutNullStreams) {
    this.child = child;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d: string) => this.read(d));
    child.stderr.on('data', (d: Buffer) => {
      this.stderr = (this.stderr + d.toString('utf8')).slice(-4000);
    });
    const done = (why: string) => {
      if (this.exited) return;
      this.exited = true;
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(new AdapterError('runtime_exited', why));
      }
      this.pending.clear();
      this.onExit(why);
    };
    child.on('error', (e) => done(`Codex could not start: ${e.message}`));
    child.on('exit', (code) => done(lastLine(this.stderr) || `Codex stopped (exit code ${code ?? '?'}).`));
    child.stdin.on('error', () => {});
  }

  private read(d: string): void {
    this.buf += d;
    for (let i = this.buf.indexOf('\n'); i >= 0; i = this.buf.indexOf('\n')) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let m: Json;
      try {
        m = JSON.parse(line);
      } catch {
        continue;
      }
      if (m.method !== undefined && m.id !== undefined) this.onRequest(m.id, m.method, m.params);
      else if (m.method !== undefined) this.onNotification(m.method, m.params);
      else if (m.id !== undefined) {
        const p = this.pending.get(m.id);
        if (!p) continue;
        this.pending.delete(m.id);
        clearTimeout(p.timer);
        if (m.error) p.reject(new AdapterError(`rpc_${m.error.code ?? 'error'}`, String(m.error.message ?? 'Codex returned an error')));
        else p.resolve(m.result);
      }
    }
  }

  private write(m: Json): void {
    if (this.exited) return;
    try {
      this.child.stdin.write(`${JSON.stringify(m)}\n`);
    } catch {
      /* reported by the exit handler */
    }
  }

  request(method: string, params: Json, timeoutMs = 60000): Promise<Json> {
    if (this.exited) return Promise.reject(new AdapterError('runtime_exited', 'Codex is not running.'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new AdapterError('timeout', `Codex did not answer ${method} in time.`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.write({ id, method, params });
    });
  }

  notify(method: string, params?: Json): void {
    this.write(params === undefined ? { method } : { method, params });
  }

  respond(id: number | string, result: Json): void {
    this.write({ id, result });
  }

  respondError(id: number | string, code: number, message: string): void {
    this.write({ id, error: { code, message } });
  }

  kill(): void {
    try {
      this.child.stdin.end();
    } catch {
      /* gone */
    }
    this.child.kill();
  }
}

interface ThreadListener {
  notify(method: string, params: Json): void;
  request(id: number | string, method: string, params: Json): void;
}

class Runtime {
  readonly rpc: RpcProcess;
  readonly ready: Promise<Json>;
  /** Threads this process has open, with the thinking level each is set to (it stays set for later turns). */
  readonly loaded = new Map<string, string | undefined>();
  readonly threads = new Map<string, ThreadListener>();
  rateLimits?: RateLimitSnapshot;
  onRateLimits: (s: RateLimitSnapshot) => void = () => {};
  active = 0;
  lastUsed = Date.now();

  constructor(rpc: RpcProcess) {
    this.rpc = rpc;
    rpc.onNotification = (method, params) => {
      if (method === 'account/rateLimits/updated') {
        const snap = rateLimitSnapshot({ rateLimits: params?.rateLimits });
        if (snap) {
          this.rateLimits = snap;
          this.onRateLimits(snap);
          for (const l of this.threads.values()) l.notify(method, params);
        }
        return;
      }
      const tid = params?.threadId ?? params?.thread?.id;
      if (tid) this.threads.get(tid)?.notify(method, params);
    };
    rpc.onRequest = (id, method, params) => {
      const l = params?.threadId ? this.threads.get(params.threadId) : undefined;
      if (l) l.request(id, method, params);
      else rpc.respondError(id, -32601, `Agent Monitor does not handle ${method} here.`);
    };
    this.ready = rpc.request('initialize', { clientInfo: CLIENT_INFO, capabilities: { experimentalApi: false } }, 30000).then((r) => {
      rpc.notify('initialized');
      return r;
    });
  }
}

export interface CodexOptions {
  /** The command that starts the app server: the codex program plus arguments. Undefined: Codex is not installed. */
  command: () => string[] | undefined;
  log: Logger;
  idleMs?: number;
  spawn?: Spawner;
  /** Called with every rate-limit update, so the usage dashboard and policies see it. */
  onRateLimits?: (profileId: string, snap: RateLimitSnapshot) => void;
}

const defaultSpawn: Spawner = (file, args, env) => spawn(file, args, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });

export class CodexAdapter implements AgentAdapter {
  readonly providerId = 'codex' as const;
  private readonly o: CodexOptions;
  private readonly runtimes = new Map<string, Runtime>();
  /** Still finishing a turn on a Codex that has since been updated; closed when the turn ends. */
  private readonly retired = new Set<Runtime>();
  private readonly sweeper: NodeJS.Timeout;
  private readonly modelCache = new Map<string, { at: number; list: ModelInfo[] }>();

  constructor(o: CodexOptions) {
    this.o = o;
    this.sweeper = setInterval(() => this.sweep(), 30000);
    this.sweeper.unref();
  }

  capabilities(): Capabilities {
    return PROVIDERS.codex.capabilities;
  }

  private runtime(profile: Profile): Runtime {
    const existing = this.runtimes.get(profile.id);
    if (existing && !existing.rpc.exited) {
      existing.lastUsed = Date.now();
      return existing;
    }
    const cmd = this.o.command();
    if (!cmd?.length) throw new AdapterError('not_installed', 'Codex is not installed on this PC.');
    const child = (this.o.spawn ?? defaultSpawn)(cmd[0], [...cmd.slice(1), 'app-server'], profileEnv(profile));
    const rpc = new RpcProcess(child);
    const rt = new Runtime(rpc);
    rt.onRateLimits = (s) => this.o.onRateLimits?.(profile.id, s);
    rpc.onExit = (why) => {
      this.o.log.info(`codex app-server for profile ${profile.displayName} exited: ${redactText(why)}`);
      for (const l of rt.threads.values()) l.notify('agentmonitor/runtimeExited', { message: why });
      if (this.runtimes.get(profile.id) === rt) this.runtimes.delete(profile.id);
    };
    rt.ready.catch(() => {});
    this.runtimes.set(profile.id, rt);
    return rt;
  }

  /** Codex was updated: forget its models, and start the new version for the next turn. Running turns finish on the old one. */
  reload(): void {
    this.modelCache.clear();
    for (const [id, rt] of this.runtimes) {
      this.runtimes.delete(id);
      if (rt.active > 0) this.retired.add(rt);
      else rt.rpc.kill();
    }
  }

  /** Runs something on a runtime, which isn't closed as idle or outdated meanwhile. */
  private async use<T>(rt: Runtime, fn: () => Promise<T>): Promise<T> {
    rt.active++;
    try {
      return await fn();
    } finally {
      rt.active--;
      rt.lastUsed = Date.now();
      if (rt.active === 0 && this.retired.delete(rt)) rt.rpc.kill();
    }
  }

  private sweep(): void {
    const idle = this.o.idleMs ?? 10 * 60_000;
    for (const [id, rt] of this.runtimes) {
      if (rt.active === 0 && Date.now() - rt.lastUsed > idle) {
        rt.rpc.kill();
        this.runtimes.delete(id);
      }
    }
  }

  dispose(): void {
    clearInterval(this.sweeper);
    for (const rt of [...this.runtimes.values(), ...this.retired]) rt.rpc.kill();
    this.runtimes.clear();
    this.retired.clear();
  }

  async status(profile: Profile): Promise<AccountStatus> {
    if (!this.o.command()) return { installed: false, billing: 'unknown', problem: 'Codex is not installed on this PC.' };
    try {
      const rt = this.runtime(profile);
      return await this.use(rt, () => this.readStatus(rt, profile));
    } catch (e) {
      return { installed: true, billing: 'unknown', problem: (e as Error).message };
    }
  }

  private async readStatus(rt: Runtime, profile: Profile): Promise<AccountStatus> {
    await rt.ready;
    const out: AccountStatus = { installed: true, billing: 'unknown' };
    try {
      const r = await rt.rpc.request('account/read', { refreshToken: false }, 20000);
      const acct = r?.account;
      if (!acct) {
        out.signedIn = false;
        out.problem = profile.configDir ? 'Not signed in. Use Sign in on this profile.' : 'Not signed in. Run codex login in a terminal.';
      } else if (acct.type === 'chatgpt') {
        out.signedIn = true;
        out.billing = 'subscription';
        out.plan = `ChatGPT ${PLAN_NAMES[acct.planType] ?? acct.planType ?? ''}`.trim();
      } else if (acct.type === 'apiKey') {
        out.signedIn = true;
        out.billing = 'pay_as_you_go';
        out.plan = 'OpenAI API key';
        out.detail = 'Codex is signed in with an API key: its turns are billed to that API account.';
      } else {
        out.signedIn = true;
        out.plan = String(acct.type);
      }
    } catch (e) {
      out.problem = (e as Error).message;
    }
    if (out.signedIn) {
      try {
        const rl = await rt.rpc.request('account/rateLimits/read', undefined, 20000);
        const snap = rateLimitSnapshot(rl);
        if (snap) {
          out.rateLimits = snap;
          rt.rateLimits = snap;
          this.o.onRateLimits?.(profile.id, snap);
        }
      } catch {
        /* the dashboard shows "unavailable" */
      }
    }
    return out;
  }

  async listModels(profile: Profile): Promise<ModelInfo[]> {
    const c = this.modelCache.get(profile.id);
    if (c && Date.now() - c.at < 3600_000) return c.list;
    const rt = this.runtime(profile);
    const r = await this.use(rt, async () => {
      await rt.ready;
      const [models, own] = await Promise.all([rt.rpc.request('model/list', {}, 30000), configuredEffort(rt)]);
      return { data: models?.data, own };
    });
    const list: ModelInfo[] = (Array.isArray(r?.data) ? r.data : [])
      .filter((m: Json) => !m.hidden && typeof m.id === 'string')
      .map((m: Json) => {
        const efforts: string[] = (Array.isArray(m.supportedReasoningEfforts) ? m.supportedReasoningEfforts : []).map((e: Json) => e?.reasoningEffort).filter((e: unknown) => typeof e === 'string' && EFFORT_RE.test(e));
        const defaultEffort = r.own && efforts.includes(r.own) ? r.own : m.defaultReasoningEffort;
        return {
          id: m.id, label: m.displayName || m.id, isDefault: !!m.isDefault, images: Array.isArray(m.inputModalities) && m.inputModalities.includes('image'),
          ...(efforts.length ? { efforts: efforts.filter((e) => !CODEX_TERMINAL_ONLY.has(e)), defaultEffort: typeof defaultEffort === 'string' ? defaultEffort : undefined } : {}),
        };
      });
    // Not from a Codex that was updated while it answered.
    if (list.length && this.runtimes.get(profile.id) === rt) this.modelCache.set(profile.id, { at: Date.now(), list });
    return list;
  }

  async steer(profile: Profile, threadId: string, text: string): Promise<boolean> {
    const rt = [this.runtimes.get(profile.id), ...this.retired].find((r) => r?.threads.has(threadId));
    const turnId = rt && activeTurns.get(threadId);
    if (!rt || !turnId) return false;
    await rt.rpc.request('turn/steer', { threadId, expectedTurnId: turnId, input: [{ type: 'text', text, text_elements: [] }] }, 30000);
    return true;
  }

  // ------------------------------------------------------------------ the user's own threads

  async listLocal(profile: Profile): Promise<LocalList> {
    const rt = this.runtime(profile);
    return this.use(rt, async () => {
      await rt.ready;
      const conversations: LocalConversation[] = [];
      let cursor: string | undefined;
      do {
        const r = await rt.rpc.request('thread/list', { limit: 100, sortKey: 'updated_at', cursor }, 30000);
        for (const t of Array.isArray(r?.data) ? r.data : []) {
          // Not what the workspace started itself, and not what another thread started for a part of its work.
          if (!isNativeId(t?.id) || t.originator === CLIENT_INFO.name || t.parentThreadId) continue;
          const title = firstLine(String(t.name || t.preview || ''));
          if (!title) continue;
          conversations.push({ id: t.id, title, folder: typeof t.cwd === 'string' ? t.cwd : undefined, updatedAt: ms(t.updatedAt) });
        }
        cursor = typeof r?.nextCursor === 'string' ? r.nextCursor : undefined;
      } while (cursor && conversations.length < LOCAL_LIMIT);
      return { conversations: conversations.slice(0, LOCAL_LIMIT), more: !!cursor || conversations.length > LOCAL_LIMIT };
    });
  }

  async readLocal(profile: Profile, id: string): Promise<ImportedConversation> {
    const rt = this.runtime(profile);
    return this.use(rt, async () => {
      await rt.ready;
      const t = (await rt.rpc.request('thread/read', { threadId: id, includeTurns: true }, 60000)).thread;
      const messages: ImportedMessage[] = [];
      for (const turn of Array.isArray(t.turns) ? t.turns : []) {
        for (const item of Array.isArray(turn?.items) ? turn.items : []) {
          let role: ImportedMessage['role'] = 'assistant';
          let text = '';
          if (item?.type === 'userMessage') {
            role = 'user';
            text = (Array.isArray(item.content) ? item.content : [])
              .map((c: Json) => (c?.type === 'text' ? c.text : c?.type === 'image' || c?.type === 'localImage' ? '[image]' : ''))
              .filter(Boolean)
              .join('\n\n');
          } else if (item?.type === 'agentMessage') text = String(item.text ?? '');
          if (text.trim()) messages.push({ role, text: text.trim(), createdAt: ms(role === 'user' ? turn.startedAt : (turn.completedAt ?? turn.startedAt)) });
        }
      }
      // What a scheduled task started has no message of the user's in it; its preview is what Codex was told to do.
      if (messages.length && !messages.some((m) => m.role === 'user') && t.preview) messages.unshift({ role: 'user', text: String(t.preview), createdAt: ms(t.createdAt) });
      return { externalId: id, title: firstLine(String(t.name || t.preview || '')) || 'Untitled', createdAt: ms(t.createdAt), updatedAt: ms(t.updatedAt), messages: mergeReplies(messages) };
    });
  }

  async run(input: RunInput): Promise<RunResult> {
    const rt = this.runtime(input.profile);
    return this.use(rt, async () => {
      await rt.ready;
      return this.runTurn(rt, input);
    });
  }

  /** The level Codex uses by itself: the one in the user's config.toml if the model takes it, else the model's own. */
  private async defaultEffort(rt: Runtime, input: RunInput, model: string | undefined): Promise<string | undefined> {
    try {
      const m = (await this.listModels(input.profile)).find((x) => x.id === model);
      const own = await configuredEffort(rt, input.cwd);
      return own && (!m?.efforts || m.efforts.includes(own) || CODEX_TERMINAL_ONLY.has(own)) ? own : m?.defaultEffort;
    } catch {
      return undefined; // Codex keeps the one the thread has
    }
  }

  private async runTurn(rt: Runtime, input: RunInput): Promise<RunResult> {
    const { emit } = input;
    const agent = input.mode === 'agent';
    const sandbox = agent ? 'workspace-write' : 'read-only';
    // Ask before anything not known to be read-only, unless the user chose "auto in this folder" for the profile.
    const approvalPolicy = agent && input.profile.settings.agentApprovals === 'auto' ? 'on-request' : 'untrusted';
    const sandboxPolicy = agent
      ? { type: 'workspaceWrite', writableRoots: [input.cwd], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false }
      : { type: 'readOnly', networkAccess: false };
    let model = input.model;
    if (!model) {
      // Codex's own configured default can be one the login can't use; take the default it lists instead.
      try {
        model = (await this.listModels(input.profile)).find((m) => m.isDefault)?.id;
      } catch {
        /* let Codex pick */
      }
    }

    let threadId = input.nativeSessionId;
    if (threadId && input.fork) {
      try {
        const r = await rt.rpc.request('thread/fork', { threadId, ...(input.forkAt ? { lastTurnId: input.forkAt } : {}), cwd: input.cwd, sandbox, approvalPolicy, model, developerInstructions: DEVELOPER_INSTRUCTIONS, excludeTurns: true }, 90000);
        threadId = String(r.thread.id);
        rt.loaded.set(threadId, r.reasoningEffort ?? undefined);
        emit({ type: 'session.created', nativeSessionId: threadId });
      } catch (e) {
        if ((e as AdapterError).code === 'runtime_exited') throw e;
        emit({ type: 'notice', text: `Codex could not copy its thread (${cleanError((e as Error).message)}).` });
        return { status: 'failed', sessionLost: true };
      }
    } else if (threadId && !rt.loaded.has(threadId)) {
      try {
        const r = await rt.rpc.request('thread/resume', { threadId, cwd: input.cwd, sandbox, approvalPolicy, model, developerInstructions: DEVELOPER_INSTRUCTIONS, excludeTurns: true }, 90000);
        rt.loaded.set(threadId, r?.reasoningEffort ?? undefined);
        emit({ type: 'session.resumed', nativeSessionId: threadId });
      } catch (e) {
        if ((e as AdapterError).code === 'runtime_exited') throw e;
        emit({ type: 'notice', text: `Codex could not reopen its thread (${cleanError((e as Error).message)}).` });
        return { status: 'failed', sessionLost: true };
      }
    } else if (!threadId) {
      const r = await rt.rpc.request('thread/start', { model, cwd: input.cwd, sandbox, approvalPolicy, developerInstructions: DEVELOPER_INSTRUCTIONS, serviceName: 'Agent Monitor' }, 90000);
      threadId = String(r.thread.id);
      rt.loaded.set(threadId, r.reasoningEffort ?? undefined);
      emit({ type: 'session.created', nativeSessionId: threadId });
    }
    const tid = threadId;
    // A level set for one turn stays for the ones after it, so going back to the default has to be said.
    const effort = input.effort ?? (await this.defaultEffort(rt, input, model));
    const setEffort = effort !== undefined && effort !== rt.loaded.get(tid);

    const fileChanges = new Map<string, string[]>();
    const pendingApprovals = new Map<number | string, string>();
    /** Requests of Codex that wait for an answer here. */
    const asked = new Map<number | string, AbortController>();
    /** Messages that are shown as a question, not as text. */
    const questionItems = new Set<string>();
    let turnId: string | undefined;
    let failed = false;
    let finish!: (s: RunResult['status']) => void;
    const done = new Promise<RunResult['status']>((r) => (finish = r));

    rt.threads.set(tid, {
      notify: (method, p) => {
        switch (method) {
          case 'turn/started':
            turnId = p.turn?.id;
            if (turnId) activeTurns.set(tid, turnId);
            break;
          case 'item/started':
            onItem(p.item, false);
            break;
          case 'item/completed':
            onItem(p.item, true);
            break;
          case 'item/agentMessage/delta':
            if (typeof p.delta === 'string' && !questionItems.has(p.itemId)) emit({ type: 'message.delta', text: p.delta });
            break;
          case 'item/commandExecution/outputDelta':
            if (typeof p.delta === 'string') emit({ type: 'tool.output', id: p.itemId, delta: p.delta });
            break;
          case 'serverRequest/resolved': // also after an answer from here: then nothing is left to withdraw
            asked.get(p.requestId)?.abort();
            break;
          case 'turn/diff/updated':
            if (typeof p.diff === 'string') emit({ type: 'diff.updated', diff: p.diff });
            break;
          case 'thread/tokenUsage/updated': {
            const last = p.tokenUsage?.last ?? p.tokenUsage?.total;
            if (last) emit({ type: 'usage.updated', usage: { inputTokens: last.inputTokens, outputTokens: last.outputTokens, cachedTokens: last.cachedInputTokens, context: { used: (last.inputTokens ?? 0) + (last.outputTokens ?? 0), size: p.tokenUsage.modelContextWindow ?? undefined } } });
            break;
          }
          case 'account/rateLimits/updated': {
            const snap = rt.rateLimits;
            if (snap) emit({ type: 'rate_limit.updated', snapshot: snap });
            break;
          }
          case 'error': {
            const msg = cleanError(p.error?.message ?? 'Codex reported an error.');
            const info = p.error?.codexErrorInfo;
            if (p.willRetry) {
              emit({ type: 'notice', text: `Codex is retrying: ${msg}` });
              break;
            }
            failed = true;
            if (info === 'usageLimitExceeded' || info === 'rateLimitExceeded') {
              const reset = rt.rateLimits?.windows.map((w) => w.resetsAt ?? 0).filter(Boolean).sort((a, b) => b - a)[0];
              emit({ type: 'rate_limit.reached', message: msg, resetsAt: reset || undefined });
              break; // shown once, as the limit
            }
            emit({ type: 'error', message: msg, code: typeof info === 'string' ? info : 'codex_error', retryable: info !== 'unauthorized' });
            break;
          }
          case 'turn/completed': {
            const st = p.turn?.status;
            if (st === 'failed' && !failed && p.turn?.error?.message) emit({ type: 'error', message: cleanError(p.turn.error.message), code: 'turn_failed', retryable: true });
            finish(st === 'completed' ? 'completed' : st === 'interrupted' ? 'interrupted' : 'failed');
            break;
          }
          case 'agentmonitor/runtimeExited':
            emit({ type: 'runtime.disconnected', message: cleanError(p.message) });
            finish('failed');
            break;
        }
      },
      request: (id, method, p) => {
        void handleRequest(id, method, p);
      },
    });

    const onItem = (item: Json, completed: boolean) => {
      if (!item?.type) return;
      switch (item.type) {
        case 'agentMessage':
          if (messageQuestions(item)) {
            questionItems.add(item.id);
            if (completed) emit({ type: 'question', questions: messageQuestions(item)! });
          } else if (!completed) emit({ type: 'message.started', model, effort });
          else emit({ type: 'message.completed', text: typeof item.text === 'string' ? item.text : undefined });
          break;
        case 'commandExecution': {
          const title = String(item.command ?? 'command');
          if (!completed) emit({ type: 'tool.started', id: item.id, tool: 'command', title, input: item.cwd ? `in ${item.cwd}` : undefined });
          else emit({ type: 'tool.completed', id: item.id, status: toolStatus(item.status), output: item.aggregatedOutput ?? undefined, exitCode: item.exitCode ?? null });
          break;
        }
        case 'fileChange': {
          const changes: Json[] = Array.isArray(item.changes) ? item.changes : [];
          const files = changes.map((c) => String(c.path));
          fileChanges.set(item.id, files);
          if (!completed) emit({ type: 'tool.started', id: item.id, tool: 'file_change', title: `Edit ${files.length === 1 ? files[0] : `${files.length} files`}` });
          else emit({ type: 'tool.completed', id: item.id, status: toolStatus(item.status), output: changes.map((c) => c.diff).filter(Boolean).join('\n').slice(0, 200_000), files });
          break;
        }
        case 'mcpToolCall':
          if (!completed) emit({ type: 'tool.started', id: item.id, tool: 'mcp', title: `${item.server ?? 'mcp'}: ${item.tool ?? ''}`, input: safeJson(item.arguments) });
          else emit({ type: 'tool.completed', id: item.id, status: toolStatus(item.status), output: safeJson(item.result ?? item.error) });
          break;
        case 'webSearch':
          if (!completed) emit({ type: 'tool.started', id: item.id, tool: 'web_search', title: `Web search: ${item.query ?? ''}` });
          else emit({ type: 'tool.completed', id: item.id, status: 'completed' });
          break;
        case 'plan':
          if (completed && item.text) emit({ type: 'notice', text: `Plan: ${String(item.text).slice(0, 2000)}` });
          break;
        // reasoning items are the model's hidden thinking: not shown, not stored.
      }
    };

    const handleRequest = async (id: number | string, method: string, p: Json) => {
      const reqId = `codex:${tid}:${String(id)}`;
      pendingApprovals.set(id, method);
      const withdrawn = new AbortController();
      asked.set(id, withdrawn);
      try {
        if (method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval') {
          const command = Array.isArray(p.command) ? p.command.join(' ') : (p.command ?? 'a command');
          const d = await input.requestPermission({
            id: reqId,
            kind: 'command',
            title: `Run ${String(command)}`,
            detail: p.reason ?? undefined,
            cwd: p.cwd ?? undefined,
            options: ['allow', 'allow-session', 'deny'],
          });
          rt.rpc.respond(id, { decision: codexDecision(d) });
        } else if (method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval') {
          const files = fileChanges.get(p.itemId) ?? [];
          const d = await input.requestPermission({
            id: reqId,
            kind: 'file_change',
            title: files.length ? `Change ${files.join(', ')}` : 'Change files',
            detail: [p.reason, p.grantRoot ? `Asks for write access to ${p.grantRoot} for the rest of the session.` : ''].filter(Boolean).join(' ') || undefined,
            options: ['allow', 'allow-session', 'deny'],
          });
          rt.rpc.respond(id, { decision: codexDecision(d) });
        } else if (method === 'item/permissions/requestApproval') {
          const perms = p.permissions ?? {};
          const d = await input.requestPermission({
            id: reqId,
            kind: 'permissions',
            title: describePermissions(perms),
            detail: p.reason ?? undefined,
            cwd: p.cwd ?? undefined,
            options: ['allow', 'allow-session', 'deny'],
          });
          const granted = d === 'deny' ? {} : { ...(perms.network ? { network: perms.network } : {}), ...(perms.fileSystem ? { fileSystem: perms.fileSystem } : {}) };
          rt.rpc.respond(id, { permissions: granted, scope: d === 'allow-session' ? 'session' : 'turn' });
        } else if (method === 'mcpServer/elicitation/request') {
          const tool = toolApproval(p);
          const fields = p.mode === 'form' && !tool ? form(p.requestedSchema) : undefined;
          if (tool) {
            const d = await input.requestPermission({ id: reqId, kind: 'tool', title: tool.title, detail: tool.detail, options: tool.canKeep ? ['allow', 'allow-session', 'deny'] : ['allow', 'deny'] });
            rt.rpc.respond(id, { action: d === 'deny' ? 'decline' : 'accept', content: d === 'deny' ? null : {}, _meta: d === 'allow-session' ? { persist: 'session' } : null });
          } else if (fields) {
            const from = String(p.serverName ?? 'MCP');
            let ok = true;
            let content = {};
            if (fields.questions.length) {
              const answers = await input.ask({ from, text: String(p.message ?? ''), questions: fields.questions, check: (a) => void fields.content(a), signal: withdrawn.signal });
              ok = !!answers;
              if (answers) content = fields.content(answers);
            } else ok = (await input.requestPermission({ id: reqId, kind: 'tool', title: `${from}: ${String(p.message ?? '')}`, options: ['allow', 'deny'] })) !== 'deny';
            rt.rpc.respond(id, { action: ok ? 'accept' : 'decline', content: ok ? content : null, _meta: null });
          } else {
            rt.rpc.respond(id, { action: 'decline', content: null, _meta: null });
            emit({ type: 'notice', text: `The MCP server “${String(p.serverName ?? '?')}” asked for something the workspace can’t show. It was declined.` });
          }
        } else if (method === 'item/tool/requestUserInput') {
          const { questions, result } = requestedInput(p);
          const answers = questions.length ? await input.ask({ questions, signal: withdrawn.signal }) : undefined;
          rt.rpc.respond(id, answers ? result(answers) : { answers: {} });
        } else {
          rt.rpc.respondError(id, -32601, `Agent Monitor does not support ${method}.`);
        }
      } catch {
        if (withdrawn.signal.aborted) return; // Codex itself took it back
        // Aborted while waiting for the user: cancel the action.
        if (method.endsWith('requestApproval') || method === 'execCommandApproval' || method === 'applyPatchApproval') {
          if (method === 'item/permissions/requestApproval') rt.rpc.respond(id, { permissions: {}, scope: 'turn' });
          else rt.rpc.respond(id, { decision: 'cancel' });
        } else if (method === 'mcpServer/elicitation/request') rt.rpc.respond(id, { action: 'cancel', content: null, _meta: null });
        else if (method === 'item/tool/requestUserInput') rt.rpc.respond(id, { answers: {} });
      } finally {
        pendingApprovals.delete(id);
        asked.delete(id);
      }
    };

    const onAbort = () => {
      if (turnId) rt.rpc.request('turn/interrupt', { threadId: tid, turnId }, 15000).catch(() => finish('interrupted'));
      else finish('interrupted');
    };
    input.signal.addEventListener('abort', onAbort, { once: true });

    try {
      const images = input.images.map((i) => ({ type: 'localImage', path: i.path }));
      const r = await rt.rpc.request(
        'turn/start',
        { threadId: tid, input: [{ type: 'text', text: input.text, text_elements: [] }, ...images], model, ...(setEffort ? { effort } : {}), cwd: input.cwd, approvalPolicy, sandboxPolicy },
        90000,
      );
      if (setEffort) rt.loaded.set(tid, effort);
      turnId ??= r?.turn?.id;
      if (turnId) activeTurns.set(tid, turnId);
      if (input.signal.aborted) onAbort();
      const status = await done;
      return { status, nativeSessionId: tid, nativeRef: status === 'completed' ? turnId : undefined };
    } catch (e) {
      const err = e as AdapterError;
      if (err.code === 'runtime_exited') emit({ type: 'runtime.disconnected', message: cleanError(err.message) });
      else emit({ type: 'error', message: cleanError(err.message), code: err.code ?? 'codex_error', retryable: true });
      return { status: 'failed', nativeSessionId: tid };
    } finally {
      input.signal.removeEventListener('abort', onAbort);
      rt.threads.delete(tid);
      activeTurns.delete(tid);
    }
  }
}

const activeTurns = new Map<string, string>();

async function configuredEffort(rt: Runtime, cwd?: string): Promise<string | undefined> {
  try {
    const v = (await rt.rpc.request('config/read', { cwd }, 15000))?.config?.model_reasoning_effort;
    return typeof v === 'string' && EFFORT_RE.test(v) ? v : undefined;
  } catch {
    return undefined; // a Codex without config/read
  }
}

function codexDecision(d: PermissionDecision): string {
  return d === 'allow' ? 'accept' : d === 'allow-session' ? 'acceptForSession' : 'decline';
}

function toolStatus(s: unknown): ToolStatus {
  return s === 'failed' ? 'failed' : s === 'declined' ? 'declined' : s === 'inProgress' ? 'running' : 'completed';
}

function describePermissions(p: Json): string {
  const parts: string[] = [];
  if (p?.network) parts.push('network access');
  if (p?.fileSystem) parts.push('extra file system access');
  return parts.length ? `Allow ${parts.join(' and ')}` : 'Allow extra permissions';
}

/** Codex wraps API errors as JSON text; show the human part. */
export function cleanError(message: string): string {
  const s = String(message ?? '').trim();
  try {
    const j = JSON.parse(s);
    const inner = j?.error?.message ?? j?.message;
    if (typeof inner === 'string') return redactText(inner);
  } catch {
    /* plain text */
  }
  return redactText(s.split(/\r?\n/)[0].slice(0, 500));
}

function lastLine(s: string): string {
  return (
    s
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !/^WARNING: proceeding/.test(l))
      .pop() ?? ''
  );
}

function safeJson(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  try {
    return (typeof v === 'string' ? v : JSON.stringify(v, null, 2)).slice(0, 20000);
  } catch {
    return undefined;
  }
}

/** Codex gives times in seconds. */
function ms(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 1000) : undefined;
}

/** account/rateLimits/read (or the updated notification) to a snapshot. Returns undefined when there is nothing. */
export function rateLimitSnapshot(r: Json): RateLimitSnapshot | undefined {
  const rl = r?.rateLimits;
  if (!rl || typeof rl !== 'object') return undefined;
  const windows = [rl.primary, rl.secondary]
    .filter((w) => w && typeof w.usedPercent === 'number')
    .map((w) => ({ label: windowLabel(w.windowDurationMins ?? undefined), usedPercent: Math.max(0, Math.min(100, w.usedPercent)), resetsAt: typeof w.resetsAt === 'number' ? w.resetsAt * 1000 : undefined }));
  const plan = typeof rl.planType === 'string' && rl.planType !== 'unknown' ? `ChatGPT ${PLAN_NAMES[rl.planType] ?? rl.planType}` : undefined;
  const credits = rl.credits;
  return {
    windows,
    plan,
    reached: !!rl.rateLimitReachedType || windows.some((w) => w.usedPercent >= 100) || r?.ordinaryUsageAllowed === false,
    extraUsage: credits ? (credits.hasCredits || credits.unlimited ? 'available' : 'none') : 'unknown',
    updatedAt: Date.now(),
  };
}

export type { AgentEvent };
