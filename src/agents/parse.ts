// Reading what each agent's own commands print. Pure functions, so tests can feed them recorded output.
import type { ModelOption, QuotaWindow, RemoteState } from '../types.ts';
import { EFFORT_RE } from './efforts.ts';

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** `claude auth status` prints JSON. */
export function parseClaudeAuth(text: string): { signedIn?: boolean; plan?: string } {
  try {
    const j = JSON.parse(text);
    if (j.loggedIn !== true) return { signedIn: false };
    const sub = typeof j.subscriptionType === 'string' ? j.subscriptionType : typeof j.planTier === 'string' ? j.planTier : undefined;
    if (sub) return { signedIn: true, plan: `Claude ${cap(sub)}` };
    if (j.authMethod === 'claude.ai') return { signedIn: true, plan: 'Claude subscription' };
    return { signedIn: true, plan: j.apiProvider && j.apiProvider !== 'firstParty' ? String(j.apiProvider) : 'API key' };
  } catch {
    return {};
  }
}

/** `codex login status`: "Logged in using ChatGPT", "Logged in using an API key", "Not logged in". */
export function parseCodexLogin(text: string): { signedIn?: boolean; plan?: string } {
  if (/not logged in/i.test(text)) return { signedIn: false };
  const m = /logged in using (?:an? )?(.+)/i.exec(text);
  if (!m) return {};
  const how = m[1].trim().replace(/[.\s]+$/, '');
  return { signedIn: true, plan: /chatgpt/i.test(how) ? 'ChatGPT' : how };
}

const PLAN_NAMES: Record<string, string> = { plus: 'Plus', pro: 'Pro', prolite: 'Pro Lite', go: 'Go', free: 'Free', team: 'Team', business: 'Business', enterprise: 'Enterprise', edu: 'Edu' };

export function windowLabel(mins: number | undefined): string {
  if (!mins) return 'Limit';
  if (mins === 10080) return 'Week';
  if (mins % 1440 === 0) return `${mins / 1440} days`;
  if (mins % 60 === 0) return `${mins / 60} hours`;
  return `${mins} min`;
}

/** The answer to Codex app-server's `account/rateLimits/read`. */
export function parseCodexRateLimits(result: any): { quota: QuotaWindow[]; plan?: string } {
  const rl = result?.rateLimits;
  if (!rl || typeof rl !== 'object') return { quota: [] };
  const quota: QuotaWindow[] = [];
  for (const w of [rl.primary, rl.secondary]) {
    if (!w || typeof w.usedPercent !== 'number') continue;
    quota.push({
      label: windowLabel(w.windowDurationMins),
      usedPercent: clampPct(w.usedPercent),
      resetsAt: typeof w.resetsAt === 'number' ? w.resetsAt * 1000 : undefined,
    });
  }
  const type = typeof rl.planType === 'string' ? rl.planType : undefined;
  const plan = type && type !== 'unknown' ? `ChatGPT ${PLAN_NAMES[type] ?? cap(type.replace(/_/g, ' '))}` : undefined;
  return { quota, plan };
}

export type ExtraUsage = 'available' | 'none' | 'unknown';

/**
 * The answer to Claude Code's `get_usage`: a 5-hour and a weekly window for the whole plan, and on some plans weekly
 * windows for single models. `reached` looks at the first two only, since a full model leaves the others usable.
 */
export function parseClaudeUsage(r: any): { quota: QuotaWindow[]; reached: boolean; extraUsage: ExtraUsage; noPlan: boolean } {
  const quota: QuotaWindow[] = [];
  const out = { quota, reached: false, extraUsage: 'unknown' as ExtraUsage, noPlan: r?.rate_limits_available === false };
  const rl = r?.rate_limits;
  if (!rl || typeof rl !== 'object') return out;
  const add = (label: string, w: any): boolean => {
    if (typeof w?.utilization !== 'number' || quota.some((q) => q.label === label)) return false;
    const resets = Date.parse(String(w.resets_at ?? ''));
    // To the minute: the same window must not look like a new one because its reset time moved by a fraction of a second.
    quota.push({ label, usedPercent: clampPct(w.utilization), resetsAt: Number.isFinite(resets) ? Math.round(resets / 60_000) * 60_000 : undefined });
    // The percentage shown is rounded up, so 99.2 already reads 100.
    return (typeof w.utilization_precise === 'number' ? w.utilization_precise : w.utilization) >= 100;
  };
  const session = add('5 hours', rl.five_hour);
  const week = add('Week', rl.seven_day);
  out.reached = session || week;
  add('Opus · week', rl.seven_day_opus);
  add('Sonnet · week', rl.seven_day_sonnet);
  for (const m of Array.isArray(rl.model_scoped) ? rl.model_scoped : []) {
    if (typeof m?.display_name === 'string' && m.display_name) add(`${m.display_name.slice(0, 40)} · week`, m);
  }
  if (typeof rl.extra_usage?.is_enabled === 'boolean') out.extraUsage = rl.extra_usage.is_enabled ? 'available' : 'none';
  return out;
}

/** Codex's remote-control status ("disabled", "connecting", "connected", "errored"). */
export function codexRemoteState(status: string | undefined): RemoteState {
  switch (status) {
    case 'connected':
      return 'on';
    case 'connecting':
      return 'starting';
    case 'errored':
      return 'error';
    case 'disabled':
      return 'off';
    default:
      return 'unknown';
  }
}

/**
 * `agy usage` prints tab-separated rows: group, window, remaining, reset time, e.g.
 * "Gemini Models\tWeekly Limit Remaining\t100%\t2026-12-23T03:40:40Z".
 */
export function parseAgyUsage(text: string): QuotaWindow[] {
  const out: QuotaWindow[] = [];
  for (const line of text.split(/\r?\n/)) {
    const cols = line.split('\t').map((c) => c.trim());
    if (cols.length < 3) continue;
    const pct = /^(\d+(?:\.\d+)?)%$/.exec(cols[2]);
    if (!pct) continue;
    const window = /week/i.test(cols[1]) ? 'week' : /five hour|5 ?h/i.test(cols[1]) ? '5 hours' : cols[1].replace(/\s*limit remaining\s*/i, '').toLowerCase();
    const group = cols[0].replace(/\s+models?$/i, '');
    const remaining = /remaining/i.test(cols[1]);
    const value = Number(pct[1]);
    const resets = cols[3] ? Date.parse(cols[3]) : NaN;
    out.push({
      label: `${group} · ${window}`,
      usedPercent: clampPct(remaining ? 100 - value : value),
      resetsAt: Number.isFinite(resets) ? resets : undefined,
    });
  }
  return out;
}

/** `agy remote-control status`: "Daemon status: not registered", "Instance name: ...". */
export function parseAgyRemote(text: string): { state: RemoteState; detail?: string; instance?: string } {
  const status = /daemon status:\s*(.+)/i.exec(text)?.[1]?.trim();
  // "pc-swift-falcon (find it at https://antigravity.google.com)"
  const instanceRaw = /instance name:\s*(.+)/i.exec(text)?.[1]?.replace(/\s+\(.*$/, '').trim();
  const instance = instanceRaw && !/not assigned/i.test(instanceRaw) ? instanceRaw : undefined;
  if (!status) return { state: 'unknown', detail: text.trim().split(/\r?\n/)[0] || undefined, instance };
  let state: RemoteState = 'unknown';
  if (/not registered|stopped|not running|inactive|disabled|unregistered/i.test(status)) state = 'off';
  else if (/sign|auth|error|fail/i.test(status)) state = 'error';
  else if (/starting|connecting|pending/i.test(status)) state = 'starting';
  else if (/running|active|connected|online|registered|started/i.test(status)) state = 'on';
  return { state, detail: status, instance };
}

/** `agy models`: one "id\tlabel" per line (plus a "Fetching..." line on stderr). */
export function parseAgyModels(text: string): ModelOption[] {
  const out: ModelOption[] = [];
  for (const line of text.split(/\r?\n/)) {
    const [id, label] = line.split('\t').map((c) => c?.trim());
    if (id && label && /^[\w.:/-]+$/.test(id)) out.push({ id, label });
  }
  return out;
}

/** ~/.codex/models_cache.json: models the Codex picker lists, in its order, with the thinking levels of each. */
export function parseCodexModels(text: string): ModelOption[] {
  try {
    const j = JSON.parse(text);
    return (Array.isArray(j.models) ? j.models : [])
      .filter((m: any) => typeof m?.slug === 'string' && (m.visibility === undefined || m.visibility === 'list'))
      .sort((a: any, b: any) => (a.priority ?? 999) - (b.priority ?? 999))
      .map((m: any) => {
        const efforts = (Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels : []).map((l: any) => l?.effort).filter((e: unknown) => typeof e === 'string' && EFFORT_RE.test(e));
        return { id: m.slug, label: typeof m.display_name === 'string' ? m.display_name : m.slug, ...(efforts.length ? { efforts } : {}) };
      });
  } catch {
    return [];
  }
}

/** `opencode auth list`: "OpenCode Go  OpenCode Go 2  stored" per credential. */
export function parseOpencodeAuth(text: string): { signedIn?: boolean; plan?: string } {
  const providers = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const cols = line.trim().split(/\s{2,}/);
    if (cols.length >= 2 && /stored|oauth|api|env|active/i.test(cols[cols.length - 1])) providers.add(cols[0]);
  }
  if (!providers.size) return /no (authenticated integrations|credentials|providers)|not (logged|signed) in/i.test(text) ? { signedIn: false } : {};
  return { signedIn: true, plan: [...providers].join(', ') };
}

/** `opencode service status` prints the service URL when it runs. */
export function parseOpencodeService(text: string): { url?: string; port?: number } {
  const m = /(https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]|[\w.-]+):(\d+))\/?/i.exec(text);
  return m ? { url: m[1], port: Number(m[2]) } : {};
}

/** `opencode pair` prints one-time links; the one to open is the .../auth/connect/... link. */
export function parseOpencodePair(text: string): string | undefined {
  return /(https?:\/\/\S+\/auth\/connect\/\S+)/i.exec(text)?.[1];
}

function clampPct(n: number): number {
  return Math.max(0, Math.min(100, Math.round(n)));
}
