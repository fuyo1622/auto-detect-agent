// Shared pieces of the HTTP servers: route and request types, errors, and body readers.
import type http from 'node:http';
import type { Device } from './store.ts';

export interface Ctx {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  url: URL;
  admin: boolean;
  device?: Device;
  params: string[];
  /** Parsed JSON, or the raw bytes for routes that take a file. */
  body: any;
  who: string;
}

export type Handler = (c: Ctx) => Promise<unknown> | unknown;

export interface Route {
  method: string;
  pattern: RegExp;
  /** any: PC or paired phone. admin: the PC only. device: a paired phone only. public: no sign-in. */
  scope: 'any' | 'admin' | 'device' | 'public';
  handler: Handler;
  /** Takes a raw body of at most this many bytes instead of JSON. */
  raw?: number;
  /** A JSON body limit other than JSON_LIMIT. */
  json?: number;
}

export class HttpError extends Error {
  status: number;
  code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const JSON_LIMIT = 64 * 1024;

export function readJson(req: http.IncomingMessage, limit = JSON_LIMIT): Promise<any> {
  return readRaw(req, limit).then((buf) => {
    if (!buf.length) return {};
    try {
      return JSON.parse(buf.toString('utf8'));
    } catch {
      throw new HttpError(400, 'Invalid JSON');
    }
  });
}

export function readRaw(req: http.IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) {
      reject(new HttpError(413, 'Request too large'));
      req.resume();
      return;
    }
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new HttpError(413, 'Request too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
