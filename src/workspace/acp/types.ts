// Shared types of the ACP (Agent Client Protocol) client. Provider-neutral: nothing here knows Antigravity.
import type { AgentEvent } from '../types.ts';

/** What the agent said it can do in its `initialize` answer, plus what its sessions offered. */
export interface AcpCapabilities {
  protocolVersion: number;
  agentName?: string;
  agentVersion?: string;
  loadSession: boolean;
  resumeSession: boolean;
  listSessions: boolean;
  closeSession: boolean;
  deleteSession: boolean;
  forkSession: boolean;
  images: boolean;
  /** Sign-in methods the agent offers, by id. They are shown as information; the workspace never signs in for the user. */
  authMethods: { id: string; name: string }[];
}

export interface AcpModel {
  id: string;
  label: string;
}

/** What session/new, session/resume and session/load answer, reduced to what the workspace uses. */
export interface AcpSessionInfo {
  sessionId: string;
  models: AcpModel[];
  currentModel?: string;
  modes: string[];
  currentMode?: string;
  /** The thinking levels of the current model, for agents that have them as an option of the session. */
  efforts?: string[];
  currentEffort?: string;
  /** Untouched `_meta`, for the provider adapter (Antigravity puts the plan there). */
  meta?: Record<string, unknown>;
}

/** One entry of session/list. */
export interface AcpListedSession {
  sessionId: string;
  title?: string;
  cwd?: string;
  updatedAt?: number;
}

export type AcpStopReason = 'end_turn' | 'cancelled' | 'max_tokens' | 'max_turn_requests' | 'refusal' | string;

export interface AcpPromptResult {
  stopReason: AcpStopReason;
  usage?: { inputTokens?: number; outputTokens?: number; cachedTokens?: number };
}

export interface AcpPermissionOption {
  optionId: string;
  name?: string;
  kind: string;
}

/** A tool call as the agent describes it, in updates and in permission requests. */
export interface AcpToolCall {
  toolCallId: string;
  name?: string;
  title?: string;
  kind?: string;
  status?: string;
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: unknown;
  locations?: { path?: string }[];
}

export interface AcpPermissionRequest {
  sessionId: string;
  toolCall: AcpToolCall;
  options: AcpPermissionOption[];
}

export type AcpPermissionOutcome = { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' };

/** Receives everything the agent sends about one session while it is attached. */
export interface AcpSessionHandler {
  update(update: Record<string, any>): void;
  permission(req: AcpPermissionRequest): Promise<AcpPermissionOutcome>;
  /** A form for the user (elicitation/create). Only asked for when the client was started with `forms`. */
  form?(params: Record<string, any>): Promise<unknown>;
  /** The agent's process ended. */
  exit?(why: string): void;
}

export interface AcpTimeouts {
  /** The first answer after the process starts. */
  initialize: number;
  /** session/new, session/resume, session/load: these may contact the provider. */
  session: number;
  /** Every other request except prompts, which have no fixed limit (an agent may work for hours). */
  request: number;
  /** How long a stopped turn may take to end, and how long the process gets to exit by itself. */
  cancel: number;
  shutdown: number;
}

export const DEFAULT_TIMEOUTS: AcpTimeouts = { initialize: 30_000, session: 90_000, request: 30_000, cancel: 10_000, shutdown: 3_000 };

export type EmitEvent = (e: AgentEvent) => void;
