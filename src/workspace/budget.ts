// Usage policy: what may be sent, and when to warn. Metered (API) profiles need API usage switched on, and a budget
// can only be enforced with prices the user entered. Subscription profiles pause when the provider says the plan's
// limit is reached. Nothing here ever switches to another profile or billing type: that is always the user's call.
import { isMetered } from './providers.ts';
import type { Repo } from './repo.ts';
import { DEFAULT_POLICY, type Profile, type RateLimitSnapshot, type TokenUsage, type UsagePolicy } from './types.ts';

export interface Gate {
  ok: boolean;
  code?: 'api_disabled' | 'budget_exhausted' | 'no_pricing' | 'limit_reached' | 'disabled';
  message?: string;
  warning?: string;
}

export function getPolicy(repo: Repo): UsagePolicy {
  const p = repo.getSetting<Partial<UsagePolicy>>('usagePolicy', {});
  return cleanPolicy({ ...DEFAULT_POLICY, ...p });
}

export function cleanPolicy(p: any): UsagePolicy {
  const b = (v: unknown, d: boolean) => (typeof v === 'boolean' ? v : d);
  const pct = Number(p?.notifyAtPercent);
  return {
    preferSubscription: b(p?.preferSubscription, DEFAULT_POLICY.preferSubscription),
    notifyAtPercent: Number.isFinite(pct) && pct >= 1 && pct <= 100 ? Math.round(pct) : DEFAULT_POLICY.notifyAtPercent,
    notifyOnExhausted: b(p?.notifyOnExhausted, DEFAULT_POLICY.notifyOnExhausted),
    pauseOnExhausted: b(p?.pauseOnExhausted, DEFAULT_POLICY.pauseOnExhausted),
    resumeAfterReset: b(p?.resumeAfterReset, DEFAULT_POLICY.resumeAfterReset),
  };
}

export function startOfDay(now = Date.now()): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function startOfMonth(now = Date.now()): number {
  const d = new Date(now);
  d.setDate(1);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** Cost from the user's own prices (USD per million tokens). Undefined when there is no price for the model. */
export function estimateCost(profile: Profile, model: string | undefined, usage: TokenUsage): number | undefined {
  const price = model ? profile.settings.pricing?.[model] : undefined;
  if (!price) return undefined;
  return ((usage.inputTokens ?? 0) * price.input + (usage.outputTokens ?? 0) * price.output) / 1e6;
}

/** May this profile send a turn now? */
export function checkGate(repo: Repo, profile: Profile, model: string | undefined, now = Date.now()): Gate {
  if (!profile.enabled) return { ok: false, code: 'disabled', message: `${profile.displayName} is turned off.` };
  const policy = getPolicy(repo);
  let warning: string | undefined;

  if (isMetered(profile.billingType)) {
    if (!profile.settings.apiEnabled) {
      return { ok: false, code: 'api_disabled', message: `${profile.displayName} is billed per token and API usage is off. Switch it on in Agents & accounts to use it.` };
    }
    const s = profile.settings;
    if (s.dailyBudgetUsd !== undefined || s.monthlyBudgetUsd !== undefined) {
      if (!model || !s.pricing?.[model]) {
        return { ok: false, code: 'no_pricing', message: `A budget is set for ${profile.displayName}, so enter the price of ${model ?? 'this model'} (per million tokens) before using it.` };
      }
      for (const [limit, since, label] of [
        [s.dailyBudgetUsd, startOfDay(now), 'daily'],
        [s.monthlyBudgetUsd, startOfMonth(now), 'monthly'],
      ] as const) {
        if (limit === undefined) continue;
        const spent = repo.usageSince(profile.id, since).costUsd;
        if (spent >= limit) {
          return { ok: false, code: 'budget_exhausted', message: `The ${label} budget of $${limit.toFixed(2)} for ${profile.displayName} is used up ($${spent.toFixed(2)} estimated).` };
        }
        if (limit > 0 && (spent / limit) * 100 >= policy.notifyAtPercent) {
          warning = `${Math.round((spent / limit) * 100)}% of the ${label} budget for ${profile.displayName} is used.`;
        }
      }
    }
  } else {
    const rl = repo.getRateLimits(profile.id);
    if (rl?.reached && policy.pauseOnExhausted) {
      const next = resetTime(rl);
      const passed = next !== undefined && next <= now;
      if (!passed) {
        const when = next ? ` It resets ${new Date(next).toLocaleString()}.` : ' Its reset time is unknown: resume it under Usage once it has reset.';
        return { ok: false, code: 'limit_reached', message: `${profile.displayName} has reached its plan's usage limit.${when} Wait, or switch this conversation to another profile yourself.` };
      }
      if (!policy.resumeAfterReset) {
        return {
          ok: false,
          code: 'limit_reached',
          message: `${profile.displayName} reached its plan's usage limit, which should have reset at ${new Date(next).toLocaleString()}. Resume it under Usage (or let profiles resume by themselves in the usage policy).`,
        };
      }
    }
    const top = rl?.windows.reduce((m, w) => Math.max(m, w.usedPercent), 0) ?? 0;
    if (top >= policy.notifyAtPercent) warning = `${profile.displayName} has used ${Math.round(top)}% of a usage window.`;
  }
  return { ok: true, warning };
}

/** When a reached plan limit lifts: the latest reset among the full windows, or the time the provider gave. */
export function resetTime(rl: RateLimitSnapshot): number | undefined {
  const times = rl.windows.filter((w) => w.usedPercent >= 100 && w.resetsAt).map((w) => w.resetsAt!);
  if (rl.reachedUntil) times.push(rl.reachedUntil);
  return times.sort((a, b) => b - a)[0];
}
