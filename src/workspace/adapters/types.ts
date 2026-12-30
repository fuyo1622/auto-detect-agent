// The contract between the workspace engine and one provider integration.
// A run is one user turn: the adapter streams normalized AgentEvents and asks for permissions through callbacks.
// Interrupting is aborting the signal; each adapter does it the way its provider supports.
import type { ModelOption } from '../../types.ts';
import type { ImportedConversation } from '../importers.ts';
import type { AgentEvent, BillingType, Capabilities, Mode, PermissionDecision, Profile, ProviderId, Question, RateLimitSnapshot } from '../types.ts';
import type { LocalList } from './local.ts';

export interface ModelInfo extends ModelOption {
  images?: boolean;
  /** How many tokens it can read at a time. */
  contextTokens?: number;
}

export interface AccountStatus {
  /** The provider's program is on this PC (CLI providers only). */
  installed?: boolean;
  /** Undefined: could not tell. */
  signedIn?: boolean;
  plan?: string;
  /** What this login actually bills to, as the provider reports it ('unknown' if it can't be read). */
  billing: BillingType | 'unknown';
  detail?: string;
  problem?: string;
  rateLimits?: RateLimitSnapshot;
  version?: string;
}

export interface PermissionRequest {
  id: string;
  kind: 'command' | 'file_change' | 'tool' | 'permissions';
  title: string;
  detail?: string;
  cwd?: string;
  options: PermissionDecision[];
}

/** A question the agent stands still for. */
export interface AskRequest {
  questions: Question[];
  /** The MCP server that asks, if it isn't the agent itself. */
  from?: string;
  text?: string;
  /** Throws, with what is wrong, for answers the agent would not take: the user can correct them. */
  check?: (answers: string[][]) => void;
  /** The agent took the question back. */
  signal?: AbortSignal;
}

export interface RunImage {
  path: string;
  mime: string;
}

/** A PDF, for providers that read them (Capabilities.pdf is 'native'). */
export interface RunDocument extends RunImage {
  name: string;
}

/** What one message says: text files are part of the text already. */
export interface RunContent {
  text: string;
  images: RunImage[];
  documents: RunDocument[];
}

export interface HistoryTurn extends RunContent {
  role: 'user' | 'assistant';
}

export interface RunInput extends RunContent {
  conversationId: string;
  profile: Profile;
  mode: Mode;
  model?: string;
  /** Thinking level. Undefined: the provider's own default for the model. */
  effort?: string;
  /** Agent mode: the authorized project folder. Chat mode: an empty scratch folder owned by the workspace. */
  cwd: string;
  /** The user's message, with any handoff context already in front of it. */
  text: string;
  /** For stateless providers: earlier turns of this session, oldest first. */
  history: HistoryTurn[];
  /** The provider's session to continue, if there is one. */
  nativeSessionId?: string;
  /** That session is the user's own, from outside the workspace: continue a copy of it and leave it as it is. */
  fork?: boolean;
  /** With `fork`: the copy ends at this point (a RunResult.nativeRef), as if nothing had followed it. */
  forkAt?: string;
  signal: AbortSignal;
  emit: (e: AgentEvent) => void;
  requestPermission: (req: PermissionRequest) => Promise<PermissionDecision>;
  /** One list of answers per question. Undefined: the user would rather not answer. Rejects when the run is stopped. */
  ask: (req: AskRequest) => Promise<string[][] | undefined>;
  /** Decrypted API key for api_key profiles (only ever held in memory). */
  apiKey?: string;
}

export interface RunResult {
  status: 'completed' | 'interrupted' | 'failed';
  nativeSessionId?: string;
  /** The provider's id for the end of this turn, if its sessions can be continued from there. */
  nativeRef?: string;
  /** The native session could not be continued (deleted, unknown): the engine starts a new one with replayed context. */
  sessionLost?: boolean;
}

export interface AgentAdapter {
  readonly providerId: ProviderId;
  /** A native session keeps the mode it was started in: changing mode needs a new session, given the text so far. */
  readonly modeBound?: boolean;
  capabilities(profile: Profile): Capabilities;
  status(profile: Profile, apiKey?: string): Promise<AccountStatus>;
  listModels(profile: Profile, apiKey?: string): Promise<ModelInfo[]>;
  run(input: RunInput): Promise<RunResult>;
  /** Adds input to the turn that is running (Codex turn/steer). */
  steer?(profile: Profile, nativeSessionId: string, text: string): Promise<boolean>;
  /** Why this profile may not run at all right now (checked before a message is accepted), if anything. */
  blocked?(profile: Profile): { code: string; message: string } | undefined;
  /** Reads the plan limits again in the background (the usage page was opened, say), for a provider that doesn't report them by itself. */
  refreshLimits?(profile: Profile): void;
  /** The conversations the provider's program keeps on this PC for this login. Reading them uses no turn. */
  listLocal?(profile: Profile): Promise<LocalList>;
  /** The text of one of them. A session with that id can then be continued with `fork`. */
  readLocal?(profile: Profile, id: string): Promise<ImportedConversation>;
  /** When something was last added to one of them. Quick: nothing is read. */
  localChangedAt?(profile: Profile, id: string, folder: string): Promise<number | undefined>;
  /** The provider's program was updated: drop what was learned from the old one, and use the new one from the next turn. */
  reload?(): void;
  /** The profile was removed: close what runs for it and delete what the adapter kept for it. */
  forgetProfile?(profile: Profile): void;
  dispose(): void;
}

export class AdapterError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}
