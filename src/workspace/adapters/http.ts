// What the adapters that talk to a web API share: the address of a profile's endpoint, and reading a streamed answer.
import type { Profile } from '../types.ts';
import { AdapterError } from './types.ts';

const HERE = /^(127\.0\.0\.1|localhost|\[::1\])$/;

/** The profile's own endpoint or the usual one, without a slash at the end. Keys and texts never go over plain http. */
export function endpoint(profile: Profile, usual: string): string {
  return checkedUrl(profile.settings.baseUrl || usual);
}

export function checkedUrl(text: string): string {
  const raw = text.trim().replace(/\/+$/, '');
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new AdapterError('bad_base_url', 'The endpoint URL of this profile is not valid.');
  }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && HERE.test(u.hostname))) {
    throw new AdapterError('bad_base_url', 'Endpoints must use https (plain http only on this PC).');
  }
  return raw;
}

/** The lines of a streamed answer, as they come in. Empty ones are left out. */
export async function* lines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    buf += decoder.decode(chunk, { stream: true });
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) yield line;
    }
  }
  buf += decoder.decode();
  if (buf.trim()) yield buf.trim();
}
