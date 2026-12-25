// Secrets must never reach logs, stored debug metadata or the browser. Redaction is applied to anything a provider
// sends back before it is kept, and to every workspace log line.

const SECRET_KEY = /^(api[-_]?key|apikey|authorization|access[-_]?token|refresh[-_]?token|id[-_]?token|token|secret|password|client[-_]?secret|cookie|x-api-key|session[-_]?token|credentials?)$/i;

const PATTERNS: [RegExp, string][] = [
  [/\bsk-ant-[A-Za-z0-9_-]{8,}/g, 'sk-ant-[redacted]'],
  [/\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{16,}/g, 'sk-[redacted]'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [redacted]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, '[redacted-jwt]'],
  [/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, '[redacted-token]'],
  [/\bAIza[A-Za-z0-9_-]{30,}/g, '[redacted-google-key]'],
  [/\bya29\.[A-Za-z0-9_-]{10,}/g, '[redacted-token]'],
  [/("?(?:api[_-]?key|access_token|refresh_token|password|secret)"?\s*[:=]\s*)"[^"]{4,}"/gi, '$1"[redacted]"'],
];

export function redactText(s: string): string {
  let out = s;
  for (const [re, rep] of PATTERNS) out = out.replace(re, rep);
  return out;
}

/** A copy with secret-looking fields and values replaced. Depth-limited so a huge payload can't stall it. */
export function redact<T>(value: T, depth = 0): T {
  if (depth > 8) return '[…]' as unknown as T;
  if (typeof value === 'string') return redactText(value) as unknown as T;
  if (Array.isArray(value)) return value.slice(0, 200).map((v) => redact(v, depth + 1)) as unknown as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SECRET_KEY.test(k) && v !== null && v !== undefined && v !== '' ? '[redacted]' : redact(v, depth + 1);
    }
    return out as T;
  }
  return value;
}
