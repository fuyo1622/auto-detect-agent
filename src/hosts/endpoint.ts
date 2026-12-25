// Addresses of other hosts: HTTPS only (Tailscale Serve, or the user's own reverse proxy). Plain HTTP is accepted for
// this computer itself, which is how two copies are tested next to each other.
import { HostError } from './types.ts';

export function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(hostname);
}

/** Checks what the user typed and returns the origin, e.g. "https://home-desktop.example-tailnet.ts.net". */
export function cleanEndpoint(input: unknown): string {
  const bad = (message: string) => new HostError(400, 'bad_endpoint', message);
  if (typeof input !== 'string' || !input.trim() || input.length > 300) throw bad('Enter the address of the other computer.');
  let raw = input.trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = `https://${raw}`;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw bad('That is not a web address. It looks like https://home-desktop.example-tailnet.ts.net');
  }
  if (url.username || url.password) throw bad('Leave the user name and password out of the address.');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url.hostname))) throw bad('Use an https:// address. The connection has to be encrypted.');
  // A pairing link pasted whole ("…/#pair=123456") is fine; any other path is not an Agent Monitor.
  if (url.pathname !== '/' || url.search || (url.hash && !/^#pair=\d{6}$/.test(url.hash))) throw bad('Enter only the address, without anything after the host name.');
  return url.origin;
}
