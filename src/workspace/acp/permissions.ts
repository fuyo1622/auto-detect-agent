// ACP permission requests as the workspace's own approval cards, and the user's answer back as one of the options the
// agent offered. Fails closed: with no matching option, the answer is "cancelled", never an option the user didn't pick.
import type { PermissionRequest } from '../adapters/types.ts';
import type { PermissionDecision } from '../types.ts';
import { redactText } from '../redact.ts';
import type { AcpPermissionOutcome, AcpPermissionRequest, AcpToolCall } from './types.ts';
import { localPath, toolTitle } from './events.ts';
import { insideOf, namedPaths } from './guard.ts';

const KIND_OF: Record<PermissionDecision, string[]> = { allow: ['allow_once'], 'allow-session': ['allow_always'], deny: ['reject_once', 'reject_always'] };

export function permissionOutcome(req: AcpPermissionRequest, decision: PermissionDecision): AcpPermissionOutcome {
  for (const kind of KIND_OF[decision]) {
    const o = req.options.find((x) => x.kind === kind);
    if (o) return { outcome: 'selected', optionId: o.optionId };
  }
  return { outcome: 'cancelled' };
}

/** The answers the user can give: only what the agent offers, so no button promises something that isn't there. */
export function offeredDecisions(req: AcpPermissionRequest): PermissionDecision[] {
  const out: PermissionDecision[] = [];
  if (req.options.some((o) => o.kind === 'allow_once')) out.push('allow');
  if (req.options.some((o) => o.kind === 'allow_always')) out.push('allow-session');
  out.push('deny');
  return out;
}

export function toPermissionRequest(req: AcpPermissionRequest, cwd: string): PermissionRequest {
  const t = req.toolCall;
  const outside = namedPaths(t).filter((f) => insideOf(f, cwd) === undefined);
  const kind = t.kind === 'execute' ? 'command' : t.kind === 'edit' || t.kind === 'delete' || t.kind === 'move' ? 'file_change' : 'tool';
  const title = kind === 'command' ? `Run ${commandOf(t) ?? t.title ?? 'a command'}` : toolTitle(t, cwd);
  const detail = [
    outside.length ? `Outside the conversation’s folder: ${outside.join(', ')}` : '',
    kind === 'file_change' ? diffPreview(t) : kind === 'tool' ? inputPreview(t.rawInput) : '',
  ].filter(Boolean).join('\n\n');
  return { id: t.toolCallId, kind, title: redactText(title), detail: detail || undefined, cwd, options: offeredDecisions(req) };
}

/** The command line, from the input fields agents use for it. */
export function commandOf(t: AcpToolCall): string | undefined {
  const i = t.rawInput as Record<string, unknown> | undefined;
  for (const k of ['command', 'CommandLine', 'commandLine', 'cmd']) {
    const v = i?.[k];
    if (typeof v === 'string' && v.trim()) return v;
    if (Array.isArray(v) && v.length) return v.join(' ');
  }
  return undefined;
}

function diffPreview(t: AcpToolCall): string {
  const parts: string[] = [];
  for (const c of Array.isArray(t.content) ? (t.content as any[]) : []) {
    if (c?.type !== 'diff' || typeof c.newText !== 'string') continue;
    parts.push(`${localPath(String(c.path ?? ''))}\n${c.newText.slice(0, 8000)}`);
  }
  return parts.join('\n\n') || inputPreview(t.rawInput);
}

function inputPreview(v: unknown): string {
  if (v === undefined || v === null) return '';
  try {
    return (typeof v === 'string' ? v : JSON.stringify(v, null, 2)).slice(0, 8000);
  } catch {
    return '';
  }
}
