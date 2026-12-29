// The workspace's own model: providers, accounts, profiles, conversations, messages, sessions and tasks.
// A conversation belongs to the workspace, not to any provider: one logical conversation can use several
// native sessions (a Codex thread, a Claude Code session, plain API calls) over its life.

/**
 * How a profile authenticates. `external_cli`: the official CLI owns the login; the workspace never sees it.
 * `web`: the user is signed in on the provider's own site, in their own browser.
 */
export type AuthType = 'oauth' | 'api_key' | 'external_cli' | 'web' | 'local';

/** Who pays. `subscription`: a plan's included usage. `api_credit` / `pay_as_you_go`: metered API billing. */
export type BillingType = 'subscription' | 'api_credit' | 'pay_as_you_go' | 'local';

export type ProviderId = 'codex' | 'claude-code' | 'antigravity' | 'opencode' | 'gemini-web' | 'ollama' | 'openai-api' | 'anthropic-api' | 'gemini-api';
export const PROVIDER_IDS: readonly ProviderId[] = ['codex', 'claude-code', 'antigravity', 'opencode', 'gemini-web', 'ollama', 'openai-api', 'anthropic-api', 'gemini-api'];

export type Mode = 'chat' | 'agent';

export interface Account {
  id: string;
  providerId: ProviderId;
  displayName: string;
  subscription?: string;
  createdAt: number;
}

/** Settings a profile can carry. Everything optional; unknown keys are dropped on save. */
export interface ProfileSettings {
  /** OpenAI-compatible endpoints: https://api.openai.com/v1 by default. */
  baseUrl?: string;
  defaultModel?: string;
  /** Extra model ids offered in the picker (API providers whose list can't be fetched). */
  models?: string[];
  /**
   * API profiles: metered billing must be switched on explicitly before anything is sent. opencode: models that may be
   * billed per use are offered too. Ollama: models that run in its cloud are offered too.
   */
  apiEnabled?: boolean;
  dailyBudgetUsd?: number;
  monthlyBudgetUsd?: number;
  /** USD per million tokens, entered by the user (never guessed). Needed for estimates and budgets. */
  pricing?: Record<string, { input: number; output: number }>;
  /** Ollama: how many tokens a model reads at a time. More needs more memory. */
  contextTokens?: number;
  /** Claude Code: the user opted in to running their own Claude Code headless inside the workspace. */
  allowHeadless?: boolean;
  /** Anthropic API: retry declined requests on another model server-side (beta). On unless set to false. */
  serverFallback?: boolean;
  /**
   * Agent mode of the CLI providers: 'ask' (the default) asks before every command that is not known to be read-only
   * (Codex "untrusted", Claude Code "default", Antigravity and opencode "ask" rules); 'auto' lets the agent work inside the chosen
   * folder on its own and asks only to go beyond it (Codex "on-request"; Claude Code "acceptEdits" and Antigravity
   * change files there without asking, but still ask before commands).
   */
  agentApprovals?: 'ask' | 'auto';
}

export interface Profile {
  id: string;
  providerId: ProviderId;
  accountId?: string;
  displayName: string;
  serviceId: string;
  authType: AuthType;
  billingType: BillingType;
  /** Isolated CODEX_HOME / CLAUDE_CONFIG_DIR. Missing: the CLI's own global config, used as it is. */
  configDir?: string;
  /** Key in the secret store (an encrypted file), never the secret itself. */
  credentialRef?: string;
  settings: ProfileSettings;
  enabled: boolean;
  isDefault: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface Project {
  id: string;
  name: string;
  path: string;
  defaultProfileId?: string;
  createdAt: number;
  lastUsedAt?: number;
}

export interface Conversation {
  id: string;
  title: string;
  projectId?: string;
  mode: Mode;
  activeProfileId?: string;
  model?: string;
  /** Thinking level. Undefined: the default of the model. */
  effort?: string;
  workingDir?: string;
  pinned: boolean;
  archived: boolean;
  /**
   * native, or what an imported copy was made of: "import:chatgpt:<id>" and "import:claude:<id>" from an export file,
   * "import:<provider>:<its session id>" from an agent on this PC.
   */
  source: string;
  createdAt: number;
  updatedAt: number;
}

/** Something the user marked as important: it goes into every checkpoint and handoff, word for word. */
export interface Pin {
  id: string;
  text: string;
  /** The message it was taken from, if any. */
  messageId?: string;
  createdAt: number;
}

export type Role = 'user' | 'assistant' | 'system' | 'event';
export type MessageStatus = 'pending' | 'streaming' | 'complete' | 'error' | 'interrupted';

export type ToolStatus = 'running' | 'completed' | 'failed' | 'declined';
export type PermissionDecision = 'allow' | 'allow-session' | 'deny';

export interface Question {
  title: string;
  detail?: string;
  options?: { label: string; detail?: string }[];
  /** Several options may be chosen. */
  many?: boolean;
  /** An answer in the user's own words is possible (always, without options). */
  other?: boolean;
  required?: boolean;
  /** What the answer looks like, as an example. */
  hint?: string;
  /** Chosen or filled in at first. */
  suggested?: string[];
  /** The options are this app's own Yes and No, so a page can show them in its language. */
  yesNo?: boolean;
  /** The answer is passed on but never kept. */
  secret?: boolean;
}

/** Structured message content. Never holds hidden model reasoning. */
export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'code'; language?: string; code: string }
  | { type: 'image'; attachmentId: string; mime: string; name?: string }
  /** A PDF or a text file. */
  | { type: 'attachment'; attachmentId: string; mime: string; name: string; size: number }
  | { type: 'tool_call'; id: string; tool: string; title: string; input?: string; status: ToolStatus; output?: string; exitCode?: number | null; files?: string[] }
  | { type: 'tool_result'; id: string; output: string; isError?: boolean }
  | {
      type: 'permission';
      id: string;
      kind: 'command' | 'file_change' | 'tool' | 'permissions';
      title: string;
      detail?: string;
      cwd?: string;
      state: 'pending' | 'allowed' | 'denied' | 'expired';
      decision?: PermissionDecision;
      /** The device that answered. */
      by?: string;
      options: PermissionDecision[];
    }
  | { type: 'error'; message: string; code?: string; retryable?: boolean }
  | {
      type: 'handoff';
      strategy: HandoffStrategy;
      fromProfileId?: string;
      toProfileId: string;
      fromLabel?: string;
      toLabel: string;
      newSession: boolean;
      contextChars: number;
      note: string;
    }
  /** A question for a provider's own web app: the user sends it there and pastes the answer, which follows as text. */
  | { type: 'web_prompt'; prompt: string; state: 'waiting' | 'answered' }
  /** Something the agent, or an MCP server of its (`from`), asks the user. */
  | {
      type: 'question';
      id: string;
      from?: string;
      text?: string;
      questions: Question[];
      state: 'pending' | 'answered' | 'skipped' | 'expired';
      /** The agent stands still until the answer. Otherwise it may go on by itself, and an answer after its turn is a new message. */
      waits: boolean;
      /** One list per question. Missing in an answered block: the user replied with a message instead. */
      answers?: string[][];
      by?: string;
    }
  /** Files that changed while the agent worked, or that were put back. `id`: the change that can be undone. */
  | { type: 'files'; id: string; files: FileChange[]; total: number; undid?: boolean }
  | { type: 'notice'; text: string };

export interface FileChange {
  path: string;
  change: 'added' | 'changed' | 'deleted';
}

export interface Message {
  id: string;
  conversationId: string;
  seq: number;
  role: Role;
  providerId?: ProviderId;
  profileId?: string;
  model?: string;
  /** The thinking level it was written at, where that is known. */
  effort?: string;
  sessionId?: string;
  content: ContentBlock[];
  status: MessageStatus;
  error?: string;
  usage?: TokenUsage;
  /** The provider's own id for the end of this reply: its session can be continued from here (see RunInput.forkAt). */
  nativeRef?: string;
  /** How many other versions there are of the conversation from here on (it was edited, or answered again). */
  versions?: number;
  createdAt: number;
  updatedAt: number;
}

/** What a conversation was like from some message on, before that was edited or answered again. */
export interface Version {
  id: string;
  createdAt: number;
  messages: Message[];
}

export interface TokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  /** Cost the provider itself reported (Claude Code's total_cost_usd), or one estimated from user prices. */
  costUsd?: number;
  costSource?: 'provider' | 'estimate';
  /** How full the model's context was after the turn, in tokens. `size`: what it can hold, where that is known. */
  context?: { used: number; size?: number };
}

export type SessionStatus = 'idle' | 'running' | 'closed' | 'error';

export interface AgentSession {
  id: string;
  conversationId: string;
  profileId: string;
  providerId: ProviderId;
  /** The provider's own id: Codex thread id, Claude Code session id. Missing for stateless API sessions. */
  nativeSessionId?: string;
  runtimeId?: string;
  workingDir?: string;
  mode: Mode;
  status: SessionStatus;
  capabilities: Partial<Capabilities>;
  /** Context transferred by a handoff, sent with the first turn of this session. */
  seedContext?: string;
  seedSent: boolean;
  /** Messages after this seq belong to this session (stateless API providers replay them). */
  startSeq: number;
  /** The next turn continues a copy of the native session that ends at this point of it (a Message.nativeRef). */
  forkAt?: string;
  createdAt: number;
  updatedAt: number;
}

export type TaskStatus = 'active' | 'completed' | 'failed' | 'paused';

export interface Checkpoint {
  /** What the user pinned, word for word. Missing in checkpoints from before 0.7.0. */
  pinned?: string[];
  objective: string;
  requirements: string[];
  constraints: string[];
  decisions: string[];
  completedWork: string[];
  failedAttempts: string[];
  remainingWork: string[];
  relevantFiles: string[];
  gitState?: string;
  testResults: string[];
  nextAction: string;
}

export interface Task {
  id: string;
  conversationId: string;
  objective: string;
  status: TaskStatus;
  createdAt: number;
  updatedAt: number;
}

export type HandoffStrategy = 'native' | 'replay' | 'checkpoint';

/** What one provider/runtime can do. Shown in the UI and used to gate actions; never assumed. */
export interface Capabilities {
  chat: boolean;
  agent: boolean;
  streaming: boolean;
  interrupt: boolean;
  steer: boolean;
  resume: boolean;
  fork: boolean;
  images: boolean;
  /** How a PDF gets there: as it is, or as pictures of its pages. Text files go as text everywhere. */
  pdf: 'native' | 'pages' | 'none';
  permissions: boolean;
  diff: boolean;
  usage: 'quota' | 'tokens' | 'cost' | 'none';
  models: 'live' | 'static' | 'manual';
}

/** Normalized events from a provider run (the engine turns them into stored content and live events). */
export type AgentEvent =
  | { type: 'session.created'; nativeSessionId: string }
  | { type: 'session.resumed'; nativeSessionId: string }
  | { type: 'message.started'; model?: string; effort?: string }
  | { type: 'message.delta'; text: string }
  | { type: 'message.completed'; text?: string }
  | { type: 'tool.started'; id: string; tool: string; title: string; input?: string }
  | { type: 'tool.output'; id: string; delta: string }
  | { type: 'tool.completed'; id: string; status: ToolStatus; output?: string; exitCode?: number | null; files?: string[] }
  | { type: 'diff.updated'; diff: string }
  | { type: 'usage.updated'; usage: TokenUsage; model?: string; effort?: string }
  | { type: 'rate_limit.updated'; snapshot: RateLimitSnapshot }
  | { type: 'rate_limit.reached'; message: string; resetsAt?: number }
  | { type: 'web.prompt'; text: string }
  /** A question the agent doesn't stand still for (see RunInput.ask for the others). */
  | { type: 'question'; questions: Question[] }
  | { type: 'notice'; text: string }
  | { type: 'error'; message: string; code?: string; retryable?: boolean }
  | { type: 'runtime.disconnected'; message: string };

export interface RateLimitWindow {
  label: string;
  usedPercent: number;
  resetsAt?: number;
}

export interface RateLimitSnapshot {
  windows: RateLimitWindow[];
  plan?: string;
  reached: boolean;
  /** When a reached limit resets, if the provider said so outside its windows. */
  reachedUntil?: number;
  /** Provider says extra usage / credits beyond the plan are available (Codex credits). */
  extraUsage?: 'available' | 'none' | 'unknown';
  updatedAt: number;
}

/** The workspace-wide usage policy. Defaults are the safe ones: nothing paid, nothing switched, nothing sent. */
export interface UsagePolicy {
  preferSubscription: boolean;
  notifyAtPercent: number;
  notifyOnExhausted: boolean;
  pauseOnExhausted: boolean;
  resumeAfterReset: boolean;
}

export const DEFAULT_POLICY: UsagePolicy = {
  preferSubscription: true,
  notifyAtPercent: 80,
  notifyOnExhausted: true,
  pauseOnExhausted: true,
  resumeAfterReset: false,
};
