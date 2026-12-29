// For the tests of the API providers: a local server that answers as told, and the input of a turn.
import http from 'node:http';
import type { RunInput } from '../src/workspace/adapters/types.ts';
import { PROVIDERS } from '../src/workspace/providers.ts';
import type { AgentEvent, Profile, ProviderId } from '../src/workspace/types.ts';

export function apiProfile(providerId: ProviderId, baseUrl: string, extra: Record<string, unknown> = {}): Profile {
  return { id: `p-${providerId}`, providerId, displayName: 'Test', authType: PROVIDERS[providerId].authType, billingType: PROVIDERS[providerId].billingType, settings: { apiEnabled: true, baseUrl, ...extra }, isDefault: false, enabled: true, createdAt: 0, updatedAt: 0 } as Profile;
}
export function runInput(profile: Profile, events: AgentEvent[], extra: Partial<RunInput> = {}): RunInput {
  return { conversationId: 'c', profile, mode: 'chat', cwd: '.', text: 'Hi', images: [], documents: [], history: [{ role: 'user', text: 'earlier', images: [], documents: [] }, { role: 'assistant', text: 'reply', images: [], documents: [] }], signal: new AbortController().signal, emit: (e) => events.push(e), requestPermission: async () => 'deny', ask: async () => undefined, apiKey: 'sk-test-key-1234567890abcdef', ...extra };
}
export type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders; body: any };
export async function fakeServer(handler: (req: Seen, res: http.ServerResponse) => void): Promise<{ url: string; seen: Seen[]; close: () => void }> {
  const seen: Seen[] = [];
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const s = { method: req.method!, url: req.url!, headers: req.headers, body: raw ? JSON.parse(raw) : undefined };
      seen.push(s);
      handler(s, res);
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}`, seen, close: () => srv.close() };
}
export const sse = (res: http.ServerResponse, events: [string | null, unknown][]) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const [name, data] of events) res.write(`${name ? `event: ${name}\n` : ''}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`);
  res.end();
};
