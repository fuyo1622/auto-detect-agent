// A message with pictures and PDFs as Claude takes it, in Claude Code as well as in the API.
import fs from 'node:fs';
import type { RunContent } from './types.ts';

export type ClaudeBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } }
  | { type: 'document'; source: { type: 'base64'; media_type: string; data: string }; title: string };

export function claudeContent(t: RunContent): string | ClaudeBlock[] {
  if (!t.images.length && !t.documents.length) return t.text;
  const source = (f: { path: string; mime: string }) => ({ type: 'base64' as const, media_type: f.mime, data: fs.readFileSync(f.path).toString('base64') });
  // The files first, the question last: that is the order Anthropic recommends.
  return [
    ...t.documents.map((d) => ({ type: 'document' as const, source: source(d), title: d.name })),
    ...t.images.map((i) => ({ type: 'image' as const, source: source(i) })),
    { type: 'text', text: t.text },
  ];
}
