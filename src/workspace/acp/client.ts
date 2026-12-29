// The ACP client: one agent process, its connection, and the sessions on it. Built on the official SDK
// (@agentclientprotocol/sdk), which does the JSON-RPC part (matching answers to requests, requests from the agent,
// notifications, broken lines). This adds what the SDK leaves to its user: the process, time limits, errors with a
// clear meaning, and routing of updates to the conversation they belong to.
import { client, methods, RequestError, type ClientConnection } from '@agentclientprotocol/sdk';
import type { Logger } from '../../log.ts';
import { readCapabilities, readSession, SUPPORTED_PROTOCOL } from './capabilities.ts';
import { AcpError, cleanLine, toAcpError } from './errors.ts';
import { AcpTransport, type Spawner } from './transport.ts';
import { DEFAULT_TIMEOUTS, type AcpCapabilities, type AcpListedSession, type AcpPermissionRequest, type AcpPromptResult, type AcpSessionHandler, type AcpSessionInfo, type AcpTimeouts } from './types.ts';

export interface AcpClientOptions {
  /** What to call the agent in messages, e.g. "Antigravity". */
  name: string;
  command: string[];
  env: NodeJS.ProcessEnv;
  /** Where the process itself runs (not where sessions work). */
  cwd: string;
  clientInfo: { name: string; title?: string; version: string };
  log: Logger;
  timeouts?: Partial<AcpTimeouts>;
  spawn?: Spawner;
  /** The user can be shown forms: they go to the session's `form` handler. */
  forms?: boolean;
  onExit?: (why: string) => void;
}

const isObject = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Only the routing fields are checked here: a newer agent may send update types this client doesn't know yet. */
function sessionParams(p: unknown): Record<string, any> & { sessionId: string } {
  if (!isObject(p) || typeof p.sessionId !== 'string') throw RequestError.invalidParams(undefined, 'sessionId is missing');
  return p as Record<string, any> & { sessionId: string };
}

export class AcpClient {
  readonly timeouts: AcpTimeouts;
  /** Settles when the agent has answered `initialize`; rejects if it can't be used. */
  readonly ready: Promise<AcpCapabilities>;
  private readonly o: AcpClientOptions;
  private readonly transport: AcpTransport;
  private readonly conn: ClientConnection;
  private readonly sessions = new Map<string, AcpSessionHandler>();
  private readonly failures = new Set<(e: AcpError) => void>();

  constructor(o: AcpClientOptions) {
    this.o = o;
    this.timeouts = { ...DEFAULT_TIMEOUTS, ...o.timeouts };
    this.transport = new AcpTransport({ name: o.name, command: o.command, env: o.env, cwd: o.cwd, shutdownMs: this.timeouts.shutdown, spawn: o.spawn });
    // No file or terminal access is offered: the agent uses its own tools, under its own permission rules, and asks.
    // Anything it still requests is answered with "method not found" by the SDK.
    const app = client({ name: o.clientInfo.name });
    if (o.forms) {
      app.onRequest(methods.client.elicitation.create, sessionParams, async ({ params }) => {
        const answer = await this.sessions.get(params.sessionId)?.form?.(params).catch(() => undefined);
        return (answer ?? { action: 'cancel' }) as { action: 'cancel' };
      });
    }
    this.conn = app
      .onNotification(methods.client.session.update, sessionParams, ({ params }) => {
        if (isObject(params.update)) this.sessions.get(params.sessionId)?.update(params.update);
      })
      .onRequest(methods.client.session.requestPermission, sessionParams, async ({ params }) => {
        const handler = this.sessions.get(params.sessionId);
        const req = permissionRequest(params);
        // Nobody is waiting for this session (its turn ended): never allow by accident.
        if (!handler || !req) return { outcome: { outcome: 'cancelled' as const } };
        try {
          return { outcome: await handler.permission(req) };
        } catch {
          return { outcome: { outcome: 'cancelled' as const } };
        }
      })
      .connect(this.transport.stream);
    void this.transport.exited.then((why) => {
      const err = new AcpError('runtime_exited', why);
      for (const fail of [...this.failures]) fail(err);
      const handlers = [...this.sessions.values()];
      this.sessions.clear();
      this.conn.close(err);
      for (const h of handlers) h.exit?.(why);
      o.onExit?.(why);
    });
    this.conn.closed.catch(() => {});
    this.ready = this.request('initialize', {
      protocolVersion: SUPPORTED_PROTOCOL,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, ...(o.forms ? { elicitation: { form: {} } } : {}) },
      clientInfo: o.clientInfo,
    }, this.timeouts.initialize).then(readCapabilities);
    this.ready.catch(() => {});
  }

  get exited(): boolean {
    return this.transport.ended !== undefined;
  }

  get pid(): number | undefined {
    return this.transport.pid;
  }

  diagnostics(): string[] {
    return this.transport.diagnostics();
  }

  /**
   * One request. It ends with the answer, an AcpError, or the time limit (0: none), whichever comes first; an answer
   * that arrives after the limit is dropped.
   */
  async request<T = any>(method: string, params: unknown, timeoutMs = this.timeouts.request): Promise<T> {
    if (this.transport.ended !== undefined) throw new AcpError('runtime_exited', this.transport.ended);
    const abort = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    let fail!: (e: AcpError) => void;
    const failed = new Promise<never>((_, reject) => (fail = reject));
    failed.catch(() => {});
    this.failures.add(fail);
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        fail(new AcpError('timeout', `${this.o.name} did not answer ${method} in time.`));
        abort.abort();
      }, timeoutMs);
    }
    const answer = this.conn.agent.request<T, unknown>(method, params, { cancellationSignal: abort.signal, stopWaitingOnCancel: true });
    answer.catch(() => {});
    try {
      return await Promise.race([answer, failed]);
    } catch (e) {
      // The connection closes a moment before the exit code is known; the exit is the better explanation.
      if (!(e instanceof AcpError) && this.conn.signal.aborted) {
        const why = await Promise.race([this.transport.exited, new Promise<undefined>((r) => setTimeout(() => r(undefined), 1000).unref())]);
        throw new AcpError('runtime_exited', why ?? `${this.o.name} closed the connection.`);
      }
      throw toAcpError(e, method);
    } finally {
      clearTimeout(timer);
      this.failures.delete(fail);
    }
  }

  private async notify(method: string, params: unknown): Promise<void> {
    if (this.exited) return;
    try {
      await this.conn.agent.notify(method, params);
    } catch (e) {
      this.o.log.debug(`${this.o.name}: ${method} was not delivered: ${cleanLine((e as Error).message)}`);
    }
  }

  // ------------------------------------------------------------------ sessions

  /** Routes a session's updates and permission requests to `handler` until the returned function is called. */
  attach(sessionId: string, handler: AcpSessionHandler): () => void {
    this.sessions.set(sessionId, handler);
    return () => {
      if (this.sessions.get(sessionId) === handler) this.sessions.delete(sessionId);
    };
  }

  async newSession(cwd: string): Promise<AcpSessionInfo> {
    await this.ready;
    return readSession(await this.request('session/new', { cwd, mcpServers: [] }, this.timeouts.session));
  }

  /** Continues a session of an earlier process, without its history being sent again when the agent can do that. */
  async openSession(sessionId: string, cwd: string): Promise<AcpSessionInfo> {
    const caps = await this.ready;
    if (!caps.resumeSession && !caps.loadSession) throw new AcpError('unsupported', `${this.o.name} can’t continue earlier sessions.`);
    // session/load replays the old messages as updates; nothing is attached yet, so they are dropped.
    const method = caps.resumeSession ? 'session/resume' : 'session/load';
    return readSession(await this.request(method, { sessionId, cwd, mcpServers: [] }, this.timeouts.session), sessionId);
  }

  /** The sessions the agent keeps, one page at a time. */
  async listSessions(cursor?: string): Promise<{ sessions: AcpListedSession[]; nextCursor?: string }> {
    const caps = await this.ready;
    if (!caps.listSessions) throw new AcpError('unsupported', `${this.o.name} can’t list its conversations. Update it and try again.`);
    const r = await this.request('session/list', cursor ? { cursor } : {});
    const text = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
    const sessions = (Array.isArray(r?.sessions) ? r.sessions : [])
      .filter((s: any) => typeof s?.sessionId === 'string')
      .map((s: any) => ({ sessionId: s.sessionId, title: text(s.title), cwd: text(s.cwd), updatedAt: Date.parse(s.updatedAt) || undefined }));
    return { sessions, nextCursor: text(r?.nextCursor) };
  }

  /** Opens a session with its history played back as updates, to whoever is attached to it. */
  async loadSession(sessionId: string, cwd: string): Promise<AcpSessionInfo> {
    const caps = await this.ready;
    if (!caps.loadSession) throw new AcpError('unsupported', `${this.o.name} can’t open earlier conversations. Update it and try again.`);
    return readSession(await this.request('session/load', { sessionId, cwd, mcpServers: [] }, this.timeouts.session), sessionId);
  }

  /** Starts a new session that goes on from where another one is now. */
  async forkSession(sessionId: string, cwd: string): Promise<AcpSessionInfo> {
    const caps = await this.ready;
    if (!caps.forkSession) throw new AcpError('unsupported', `${this.o.name} can’t copy a conversation. Update it and try again.`);
    return readSession(await this.request('session/fork', { sessionId, cwd, mcpServers: [] }, this.timeouts.session));
  }

  async setModel(sessionId: string, modelId: string): Promise<void> {
    await this.request('session/set_model', { sessionId, modelId });
  }

  async setMode(sessionId: string, modeId: string): Promise<void> {
    await this.request('session/set_mode', { sessionId, modeId });
  }

  /** Changes one option of a session. The answer has all of them: another model can have other levels. */
  async setOption(sessionId: string, configId: string, value: string): Promise<AcpSessionInfo> {
    return readSession(await this.request('session/set_config_option', { sessionId, configId, value }), sessionId);
  }

  async deleteSession(sessionId: string): Promise<void> {
    const caps = await this.ready;
    if (caps.deleteSession) await this.request('session/delete', { sessionId });
  }

  /** One user message. No time limit: it ends with the turn, with cancel(), or with the process. */
  async prompt(sessionId: string, prompt: Record<string, unknown>[]): Promise<AcpPromptResult> {
    const r = await this.request('session/prompt', { sessionId, prompt }, 0);
    const u = r?.usage;
    const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
    return {
      stopReason: String(r?.stopReason ?? 'end_turn'),
      usage: u && typeof u === 'object' ? { inputTokens: n(u.inputTokens), outputTokens: n(u.outputTokens), cachedTokens: n(u.cachedReadTokens) } : undefined,
    };
  }

  async cancel(sessionId: string): Promise<void> {
    await this.notify('session/cancel', { sessionId });
  }

  async closeSession(sessionId: string): Promise<void> {
    const caps = await this.ready;
    if (caps.closeSession) await this.request('session/close', { sessionId });
  }

  /** Ends the process: politely (stdin closes, a few seconds to exit) or at once. */
  close(force = false): Promise<void> {
    return this.transport.close(force);
  }
}

function permissionRequest(p: Record<string, any>): AcpPermissionRequest | undefined {
  if (!isObject(p.toolCall) || !Array.isArray(p.options)) return undefined;
  const options = p.options.filter((o: any) => typeof o?.optionId === 'string').map((o: any) => ({ optionId: o.optionId, name: typeof o.name === 'string' ? o.name : undefined, kind: String(o.kind ?? '') }));
  return { sessionId: p.sessionId, toolCall: { ...p.toolCall, toolCallId: String(p.toolCall.toolCallId ?? '') }, options };
}
