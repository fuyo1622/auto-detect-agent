// Claude Code through its documented headless mode: `claude -p --output-format stream-json`, one process per turn,
// continuing the same session with --resume. The program is the user's own unmodified Claude Code with its own login;
// nothing here reads or passes on Claude credentials. Permission prompts go through --permission-prompt-tool to a small
// MCP server (permission-mcp.ts) that asks the workspace user and answers allow or deny.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ClaudeModelsReader } from '../../agents/claude-models.ts';
import type { ClaudeUsageReader } from '../../agents/claude-usage.ts';
import { CLAUDE_MODELS } from '../../agents/defs.ts';
import { parseClaudeAuth } from '../../agents/parse.ts';
import { runCli, type CliResult } from '../../launch.ts';
import { NODE_FOR_SCRIPTS } from '../../config.ts';
import type { Logger } from '../../log.ts';
import type { ImportedConversation } from '../importers.ts';
import { projectAutomation } from '../acp/guard.ts';
import { profileEnv } from '../profiles.ts';
import { PROVIDERS } from '../providers.ts';
import { redactText } from '../redact.ts';
import type { Capabilities, PermissionDecision, Profile, RateLimitSnapshot } from '../types.ts';
import { claudeContent } from './claude-content.ts';
import { claudeSessionChangedAt, listClaudeSessions, readClaudeSession } from './claude-local.ts';
import type { LocalList } from './local.ts';
import { AdapterError, type AccountStatus, type AgentAdapter, type ModelInfo, type PermissionRequest, type RunInput, type RunResult } from './types.ts';

type Json = any;
type Spawner = (file: string, args: string[], env: NodeJS.ProcessEnv, cwd: string) => ChildProcessWithoutNullStreams;
type Runner = (file: string, args: string[], timeoutMs?: number, env?: NodeJS.ProcessEnv) => Promise<CliResult>;

/** "workspace" is a reserved MCP server name in Claude Code. */
export const MCP_SERVER = 'agentmonitor';
export const PERMISSION_TOOL = `mcp__${MCP_SERVER}__approve`;

const CHAT_PROMPT =
  'You are being used as a general-purpose chat assistant from the Agent Monitor workspace (chat mode). No tools are available. ' +
  'Answer conversationally in Markdown.';

/** What a project brings along for Claude Code. */
const PROJECT_SETTINGS = ['.claude/settings.json', '.claude/settings.local.json', '.mcp.json'];

/** After a turn the limits are read again when the last reading is older than this. */
const USAGE_AFTER_TURN_MS = 2 * 60_000;

export type PermissionAnswer = { behavior: 'allow'; updatedInput: Json } | { behavior: 'deny'; message: string };

/** Connects the MCP permission server of a run back to that run, with a one-time token per run. */
export class PermissionBridge {
  private readonly handlers = new Map<string, (toolName: string, input: Json, toolUseId?: string) => Promise<PermissionAnswer>>();
  readonly url: () => string;

  constructor(url: () => string) {
    this.url = url;
  }

  register(handler: (toolName: string, input: Json, toolUseId?: string) => Promise<PermissionAnswer>): string {
    const token = crypto.randomBytes(32).toString('base64url');
    this.handlers.set(token, handler);
    return token;
  }

  unregister(token: string): void {
    this.handlers.delete(token);
  }

  /** Undefined: no run has this token (the caller gets a 403). */
  async handle(token: string, body: Json): Promise<PermissionAnswer | undefined> {
    const h = this.handlers.get(token);
    if (!h) return undefined;
    const toolName = typeof body?.tool_name === 'string' ? body.tool_name : 'a tool';
    const input = body?.input && typeof body.input === 'object' ? body.input : {};
    return h(toolName, input, typeof body?.tool_use_id === 'string' ? body.tool_use_id : undefined);
  }
}

export interface ClaudeOptions {
  exe: () => string | undefined;
  log: Logger;
  /** Starts permission-mcp.ts: the AgentMonitor program (or node with src/main.ts) plus the subcommand. */
  permissionServer: () => { command: string; args: string[] };
  bridge: PermissionBridge;
  /** Per-run files (the MCP config). */
  runsDir: string;
  /** Asks Claude Code for the plan limits; shared with the monitor. */
  usage?: Pick<ClaudeUsageReader, 'read'>;
  /** Asks Claude Code which models it offers; shared with the monitor. */
  models?: Pick<ClaudeModelsReader, 'read'>;
  onRateLimits?: (profileId: string, snap: RateLimitSnapshot) => void;
  /** Claude Code's config folder for profiles without one of their own. */
  home?: string;
  /** The user accepted Claude Code's own trust question for this folder. */
  trusted?: (folder: string) => boolean;
  spawn?: Spawner;
  run?: Runner;
}

/** A .js/.mjs "program" is a stand-in run with node (tests and the dry-run copy point Claude Code at one). */
function viaNode(file: string, args: string[]): [string, string[]] {
  return /\.m?js$/i.test(file) ? [NODE_FOR_SCRIPTS, [file, ...args]] : [file, args];
}

const defaultSpawn: Spawner = (file, args, env, cwd) => spawn(...viaNode(file, args), { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });

function runWithEnv(file: string, args: string[], timeoutMs = 20000, env?: NodeJS.ProcessEnv): Promise<CliResult> {
  if (!env && !/\.m?js$/i.test(file)) return runCli(file, args, timeoutMs);
  const [cmd, argv] = viaNode(file, args);
  return new Promise((resolve) => {
    import('node:child_process').then(({ execFile }) =>
      execFile(cmd, argv, { env, windowsHide: true, timeout: timeoutMs, maxBuffer: 4 << 20 }, (err, stdout, stderr) => {
        const e = err as (NodeJS.ErrnoException & { code?: number | string }) | null;
        resolve({ code: e ? (typeof e.code === 'number' ? e.code : null) : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), error: e?.message });
      }),
    );
  });
}

export class ClaudeCodeAdapter implements AgentAdapter {
  readonly providerId = 'claude-code' as const;
  private readonly o: ClaudeOptions;
  private readonly statusCache = new Map<string, { at: number; status: AccountStatus }>();
  /** Profile -> time of the reading it was last given. */
  private readonly limitsAt = new Map<string, number>();
  /** Session -> whether its last turn ran with a model that was chosen for it. */
  private readonly chosen = new Map<string, boolean>();
  /** Folders whose own settings the user agreed to here, with the content they agreed to. */
  private readonly agreed = new Map<string, string>();
  private disposed = false;

  constructor(o: ClaudeOptions) {
    this.o = o;
  }

  capabilities(): Capabilities {
    return PROVIDERS['claude-code'].capabilities;
  }

  dispose(): void {
    this.disposed = true;
  }

  refreshLimits(profile: Profile, maxAgeMs?: number): void {
    const exe = this.o.exe();
    if (!exe || !this.o.usage || profile.billingType !== 'subscription') return;
    this.o.usage
      .read(exe, profileEnv(profile), maxAgeMs)
      .then((u) => {
        // The same reading twice must not undo what happened since (a limit that was hit, or resumed by the user).
        if (this.disposed || !u.quota.length || this.limitsAt.get(profile.id) === u.at) return;
        this.limitsAt.set(profile.id, u.at);
        this.o.onRateLimits?.(profile.id, { windows: u.quota, reached: u.reached, extraUsage: u.extraUsage, updatedAt: u.at });
      })
      .catch((e: Error) => this.o.log.warn(`could not store Claude Code's limits: ${e.message}`));
  }

  async listModels(profile: Profile): Promise<ModelInfo[]> {
    const exe = this.o.exe();
    return exe && this.o.models ? (await this.o.models.read(exe, profileEnv(profile))).list : CLAUDE_MODELS;
  }

  /**
   * Claude Code continues a session with the model it last used, also when that one was chosen for it and the
   * conversation has gone back to the default since. Then the default has to be named, as it is set for this folder.
   */
  private async modelFor(exe: string, input: RunInput): Promise<string | undefined> {
    const before = input.nativeSessionId ? this.chosen.get(input.nativeSessionId) : false;
    if (input.model || before === false) return input.model;
    const usual = (await this.o.models?.read(exe, profileEnv(input.profile), input.cwd))?.model;
    return usual ?? (before ? 'default' : undefined);
  }

  async status(profile: Profile): Promise<AccountStatus> {
    const exe = this.o.exe();
    if (!exe) return { installed: false, billing: 'unknown', problem: 'Claude Code is not installed on this PC.' };
    const c = this.statusCache.get(profile.id);
    if (c && Date.now() - c.at < 60_000) return c.status;
    const r = await (this.o.run ?? runWithEnv)(exe, ['auth', 'status'], 20000, profileEnv(profile));
    const status = claudeAuthStatus(r.stdout);
    status.installed = true;
    // In the background: a turn that is about to start doesn't wait for it.
    if (status.signedIn && status.billing === 'subscription') this.refreshLimits(profile);
    if (!profile.settings.allowHeadless) {
      status.detail = 'Headless use is off for this profile. Turn it on in Agents & accounts, or open conversations in the Claude Code terminal.';
    }
    this.statusCache.set(profile.id, { at: Date.now(), status });
    return status;
  }

  private home(profile: Profile): string {
    return profile.configDir ?? this.o.home ?? process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude');
  }

  listLocal(profile: Profile): Promise<LocalList> {
    return listClaudeSessions(this.home(profile));
  }

  readLocal(profile: Profile, id: string): Promise<ImportedConversation> {
    return readClaudeSession(this.home(profile), id);
  }

  localChangedAt(profile: Profile, id: string, folder: string): Promise<number | undefined> {
    return claudeSessionChangedAt(this.home(profile), id, folder);
  }

  blocked(profile: Profile): { code: string; message: string } | undefined {
    if (profile.settings.allowHeadless) return undefined;
    return { code: 'headless_not_allowed', message: 'Claude Code headless use is off for this profile. Turn it on in Agents & accounts, or use Open in Claude Code (terminal).' };
  }

  /**
   * A project's settings can start programs (hooks) and allow commands without a question. Claude Code asks once per
   * folder whether to trust it, but not when it runs headless: so that question is asked here.
   */
  private async settingsAgreed(input: RunInput): Promise<boolean> {
    if (this.o.trusted?.(input.cwd)) return true;
    const a = projectAutomation(input.cwd, PROJECT_SETTINGS, os.homedir());
    if (!a || this.agreed.get(input.cwd) === a.hash) return true;
    try {
      const answer = await input.requestPermission({
        id: `settings-${a.hash.slice(0, 16)}`,
        kind: 'command',
        title: 'Let this project use its own Claude Code settings (hooks, allowed commands, MCP servers)',
        detail: `These files can make Claude Code start programs without asking about each one:\n${a.files.join('\n')}\n\nAllow this only for a project you trust.`,
        cwd: input.cwd,
        options: ['allow', 'deny'],
      });
      if (answer === 'deny') return false;
    } catch {
      return false; // stopped while the question was open
    }
    this.agreed.set(input.cwd, a.hash);
    return true;
  }

  async run(input: RunInput): Promise<RunResult> {
    const { emit, profile } = input;
    if (!profile.settings.allowHeadless) {
      throw new AdapterError('headless_not_allowed', 'Claude Code headless use is off for this profile. Turn it on in Agents & accounts, or use Open in Claude Code (terminal).');
    }
    const exe = this.o.exe();
    if (!exe) throw new AdapterError('not_installed', 'Claude Code is not installed on this PC.');
    const chat = input.mode === 'chat';
    if (!chat && !(await this.settingsAgreed(input))) {
      if (input.signal.aborted) return { status: 'interrupted', nativeSessionId: input.nativeSessionId };
      emit({ type: 'error', code: 'automation_declined', message: 'Not started: Claude Code would use this project’s own settings as soon as it works in the folder.', retryable: true });
      return { status: 'failed', nativeSessionId: input.nativeSessionId };
    }
    const sessionId = input.nativeSessionId;
    const newId = sessionId && !input.fork ? undefined : crypto.randomUUID();

    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages'];
    // Pictures and PDFs only fit in a structured message.
    const files = input.images.length + input.documents.length > 0;
    if (files) args.push('--input-format', 'stream-json');
    const model = await this.modelFor(exe, input);
    if (model) args.push('--model', model);
    if (input.effort) args.push('--effort', input.effort);
    if (sessionId) args.push('--resume', sessionId);
    if (sessionId && input.fork) args.push('--fork-session');
    if (sessionId && input.fork && input.forkAt) args.push('--resume-session-at', input.forkAt);
    if (newId) args.push('--session-id', newId);

    let token: string | undefined;
    let mcpFile: string | undefined;
    if (chat) {
      // No built-in tools and no MCP servers: a conversation, nothing that touches the PC.
      args.push('--tools', '', '--strict-mcp-config', '--append-system-prompt', CHAT_PROMPT, '--permission-mode', 'default');
    } else {
      token = this.o.bridge.register((tool, toolInput, toolUseId) => this.ask(input, tool, toolInput, toolUseId));
      const srv = this.o.permissionServer();
      fs.mkdirSync(this.o.runsDir, { recursive: true });
      mcpFile = path.join(this.o.runsDir, `mcp-${crypto.randomUUID()}.json`);
      fs.writeFileSync(
        mcpFile,
        JSON.stringify({
          mcpServers: {
            [MCP_SERVER]: {
              type: 'stdio',
              command: srv.command,
              args: srv.args,
              env: { AGENT_MONITOR_PERMISSION_URL: this.o.bridge.url(), AGENT_MONITOR_PERMISSION_TOKEN: token },
            },
          },
        }),
      );
      const mode = profile.settings.agentApprovals === 'auto' ? 'acceptEdits' : 'default';
      args.push('--permission-mode', mode, '--mcp-config', mcpFile, '--permission-prompt-tool', PERMISSION_TOOL);
    }

    const env = profileEnv(profile);
    if (input.effort) delete env.CLAUDE_CODE_EFFORT_LEVEL; // it would win over the level chosen here
    env.MCP_TOOL_TIMEOUT = String(6 * 3600_000); // a permission prompt waits for the user, however long that takes
    const child = (this.o.spawn ?? defaultSpawn)(exe, args, { ...env, CLAUDE_CODE_ENTRYPOINT: env.CLAUDE_CODE_ENTRYPOINT ?? 'sdk-cli' }, input.cwd);
    child.stdin.on('error', () => {});
    child.stdin.end(files ? JSON.stringify({ type: 'user', message: { role: 'user', content: claudeContent(input) } }) + '\n' : input.text);

    // Until Claude Code has made the copy, it is still the user's own session that has to be copied.
    let native = input.fork ? undefined : (sessionId ?? newId);
    /** The last message of the reply: a later turn can be started again from there. */
    let last: string | undefined;
    let lastCall: { model: string; used: number } | undefined;
    let stderr = '';
    let buf = '';
    let sawResult = false;
    let errored = false;
    let lost = false;
    let streamedText = false;
    let messageOpen = false;
    const tools = new Map<string, { name: string }>();
    let aborted = false;

    const onAbort = () => {
      aborted = true;
      child.kill();
    };
    input.signal.addEventListener('abort', onAbort, { once: true });
    if (input.signal.aborted) onAbort();

    const handle = (m: Json) => {
      switch (m.type) {
        case 'system':
          if (m.subtype === 'init') {
            if (typeof m.session_id === 'string') native = m.session_id;
            emit(sessionId && !input.fork ? { type: 'session.resumed', nativeSessionId: native! } : { type: 'session.created', nativeSessionId: native! });
            if (profile.billingType === 'subscription' && !profile.settings.apiEnabled && m.apiKeySource && m.apiKeySource !== 'none') {
              errored = true;
              emit({ type: 'error', code: 'api_key_in_use', retryable: false, message: `Claude Code is set to use an API key (${m.apiKeySource}), which is billed per token. Stopped before sending anything. Remove the key, or allow API usage for this profile.` });
              child.kill();
            }
          } else if (m.subtype === 'api_retry') {
            emit({ type: 'notice', text: `Claude Code is retrying (attempt ${m.attempt ?? '?'})${m.error ? `: ${redactText(String(m.error)).slice(0, 200)}` : ''}` });
          }
          break;
        case 'stream_event': {
          const ev = m.event;
          if (m.parent_tool_use_id) break; // subagent output: shown as part of its tool call
          if (ev?.type === 'message_start') {
            messageOpen = false;
          } else if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && typeof ev.delta.text === 'string') {
            if (!messageOpen) {
              messageOpen = true;
              emit({ type: 'message.started', model: input.model });
            }
            streamedText = true;
            emit({ type: 'message.delta', text: ev.delta.text });
          }
          break;
        }
        case 'assistant': {
          if (m.parent_tool_use_id) break;
          if (typeof m.uuid === 'string' && m.message?.model !== '<synthetic>') last = m.uuid;
          if (m.message?.usage && m.message.model !== '<synthetic>') lastCall = { model: m.message.model, used: tokensIn(m.message.usage) + num(m.message.usage.output_tokens) };
          for (const b of m.message?.content ?? []) {
            if (b.type === 'text' && !streamedText && typeof b.text === 'string' && b.text) {
              // No partial messages arrived (older CLI): use the complete block.
              emit({ type: 'message.started', model: m.message?.model });
              emit({ type: 'message.delta', text: b.text });
            } else if (b.type === 'tool_use' && b.id && !tools.has(b.id)) {
              tools.set(b.id, { name: b.name });
              emit({ type: 'tool.started', id: b.id, tool: String(b.name), title: toolTitle(b.name, b.input), input: toolInput(b.input) });
            }
          }
          if (m.message?.model && m.message.model !== '<synthetic>') emit({ type: 'usage.updated', usage: {}, model: m.message.model });
          streamedText = false;
          messageOpen = false;
          break;
        }
        case 'user': {
          for (const b of Array.isArray(m.message?.content) ? m.message.content : []) {
            if (b.type !== 'tool_result' || !b.tool_use_id) continue;
            const t = tools.get(b.tool_use_id);
            const out = typeof b.content === 'string' ? b.content : Array.isArray(b.content) ? b.content.map((c: Json) => c.text ?? '').join('\n') : '';
            emit({
              type: 'tool.completed',
              id: b.tool_use_id,
              status: b.is_error ? (/denied|declined|not allowed|rejected/i.test(out) ? 'declined' : 'failed') : 'completed',
              output: out.slice(0, 50000),
              files: t && /^(Write|Edit|MultiEdit|NotebookEdit)$/.test(t.name) ? undefined : undefined,
            });
          }
          break;
        }
        case 'result': {
          sawResult = true;
          const failure = redactText(String(m.result ?? (Array.isArray(m.errors) && m.errors.length ? m.errors.join('\n') : (m.subtype ?? 'Claude Code reported an error.'))));
          if (m.is_error && (m.startup_failure_reason === 'resume_target_not_found' || /no conversation found|session .* not found|no message found with/i.test(failure))) {
            lost = true; // nothing was sent; the engine starts a new session and says so
            break;
          }
          const u = m.usage ?? {};
          emit({
            type: 'usage.updated',
            usage: {
              inputTokens: tokensIn(u),
              outputTokens: num(u.output_tokens),
              cachedTokens: num(u.cache_read_input_tokens),
              // `usage` adds up all calls of the turn; what the context holds is what the last one read and wrote.
              ...(lastCall ? { context: { used: lastCall.used, size: num(contextOf(m.modelUsage, lastCall.model)) || undefined } } : {}),
              ...(typeof m.total_cost_usd === 'number' ? { costUsd: m.total_cost_usd, costSource: 'provider' as const } : {}),
            },
          });
          if (m.is_error || (typeof m.subtype === 'string' && m.subtype.startsWith('error'))) {
            errored = true;
            const auth = /authenticate|log ?in|sign ?in/i.test(failure);
            emit({ type: 'error', message: failure, code: auth ? 'auth' : String(m.subtype ?? 'error'), retryable: !auth });
          }
          emit({ type: 'message.completed' });
          break;
        }
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d: string) => {
      buf += d;
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        try {
          handle(JSON.parse(line));
        } catch {
          /* not JSON: ignore */
        }
      }
    });
    child.stderr.on('data', (d: Buffer) => (stderr = (stderr + d.toString('utf8')).slice(-4000)));

    const code = await new Promise<number | null>((resolve) => {
      child.on('error', (e) => {
        stderr += e.message;
        resolve(null);
      });
      child.on('close', (c) => resolve(c));
    });
    input.signal.removeEventListener('abort', onAbort);
    if (token) this.o.bridge.unregister(token);
    if (mcpFile) fs.rmSync(mcpFile, { force: true });
    this.refreshLimits(profile, USAGE_AFTER_TURN_MS);

    if (native) this.chosen.set(native, !!input.model);
    if (aborted) return { status: 'interrupted', nativeSessionId: native };
    if (lost) return { status: 'failed', sessionLost: true };
    if (!sawResult && !errored) {
      const why = redactText(stderr.trim().split(/\r?\n/).pop() ?? '') || `Claude Code exited (code ${code ?? '?'}).`;
      emit({ type: 'error', message: why, code: 'exited', retryable: true });
      return { status: 'failed', nativeSessionId: native };
    }
    return { status: errored ? 'failed' : 'completed', nativeSessionId: native, nativeRef: errored ? undefined : last };
  }

  private async ask(input: RunInput, tool: string, toolInputValue: Json, toolUseId?: string): Promise<PermissionAnswer> {
    const req: PermissionRequest = {
      id: `claude:${toolUseId ?? crypto.randomUUID()}`,
      kind: /^(Write|Edit|MultiEdit|NotebookEdit)$/.test(tool) ? 'file_change' : /^(Bash|PowerShell)$/.test(tool) ? 'command' : 'tool',
      title: toolTitle(tool, toolInputValue),
      detail: toolInput(toolInputValue)?.slice(0, 4000),
      cwd: input.cwd,
      // Claude Code's prompt tool answers one call at a time: there is no "for the session" answer to give back.
      options: ['allow', 'deny'],
    };
    let d: PermissionDecision;
    try {
      d = await input.requestPermission(req);
    } catch {
      return { behavior: 'deny', message: 'The workspace run was stopped.' };
    }
    return d === 'deny' ? { behavior: 'deny', message: 'The user declined this in the Agent Monitor workspace.' } : { behavior: 'allow', updatedInput: toolInputValue };
  }
}

/** What a call read, however it was billed. */
const tokensIn = (u: Json): number => num(u.input_tokens) + num(u.cache_read_input_tokens) + num(u.cache_creation_input_tokens);

/** The size of a model's context, from the list of models a turn used. Its keys can carry an ending ("[1m]"). */
function contextOf(used: Json, model: string): unknown {
  const all = Object.entries(used ?? {}) as [string, Json][];
  return (all.find(([k]) => k === model) ?? all.find(([k]) => k.startsWith(model)))?.[1]?.contextWindow;
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

export function toolTitle(name: string, input: Json): string {
  const i = input ?? {};
  switch (name) {
    case 'Bash':
    case 'PowerShell':
      return `Run ${String(i.command ?? '').slice(0, 300)}`;
    case 'Read':
      return `Read ${i.file_path ?? ''}`;
    case 'Write':
      return `Write ${i.file_path ?? ''}`;
    case 'Edit':
    case 'MultiEdit':
      return `Edit ${i.file_path ?? ''}`;
    case 'Glob':
    case 'Grep':
      return `${name} ${i.pattern ?? ''}`;
    case 'WebFetch':
      return `Fetch ${i.url ?? ''}`;
    case 'WebSearch':
      return `Search ${i.query ?? ''}`;
    default:
      return name;
  }
}

function toolInput(input: Json): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  try {
    return JSON.stringify(input, null, 2).slice(0, 20000);
  } catch {
    return undefined;
  }
}

/** `claude auth status` JSON, including what the login bills to and whether it has run out. */
export function claudeAuthStatus(text: string, now = Date.now()): AccountStatus {
  const base = parseClaudeAuth(text);
  const out: AccountStatus = { billing: 'unknown', signedIn: base.signedIn, plan: base.plan };
  let j: Json;
  try {
    j = JSON.parse(text);
  } catch {
    return out;
  }
  if (j.loggedIn !== true) {
    out.problem = 'Not signed in. Run claude auth login in a terminal.';
    return out;
  }
  if (j.authMethod === 'claude.ai') out.billing = 'subscription';
  else if (j.apiProvider && j.apiProvider !== 'firstParty') out.billing = 'pay_as_you_go';
  else out.billing = 'pay_as_you_go';
  const exp = Date.parse(String(j.loginExpiresAt ?? ''));
  if (Number.isFinite(exp) && exp < now) {
    out.signedIn = false;
    out.problem = `Claude Code’s login expired on ${new Date(exp).toLocaleDateString()}. Run claude auth login in a terminal.`;
  }
  return out;
}
