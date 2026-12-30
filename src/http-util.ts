// Shared pieces of the HTTP servers: route and request types, errors, and body readers.
import crypto from 'node:crypto';
import fs from 'node:fs';
import type http from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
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

/** What a phone may do here only after it was turned on for it at the PC. */
export type PhoneRight = 'folders' | 'updates' | 'files';

/** The PC itself, or a phone with that right. Never another computer, nor a phone that comes through one. */
export function may(c: Pick<Ctx, 'admin' | 'device'>, right: PhoneRight): boolean {
  return c.admin || (!!c.device && c.device.kind !== 'desktop' && c.device[right] === true);
}

export function need(c: Pick<Ctx, 'admin' | 'device'>, right: PhoneRight): void {
  if (!may(c, right)) throw new HttpError(403, 'This phone may not do that yet. Allow it on the PC: Monitor → Phone setup → Paired devices.', 'not_allowed');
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
  /** Takes a large file: written to this folder first, `body` is its path. The handler moves or removes it. */
  file?: { limit: number; dir: () => string };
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

export async function readToFile(req: http.IncomingMessage, limit: number, dir: string): Promise<string> {
  const tooLarge = () => new HttpError(413, 'Request too large');
  if (Number(req.headers['content-length']) > limit) {
    req.resume();
    throw tooLarge();
  }
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `.upload-${crypto.randomUUID()}`);
  let size = 0;
  try {
    await pipeline(
      req,
      async function* (source: AsyncIterable<Buffer>) {
        for await (const c of source) {
          size += c.length;
          if (size > limit) throw tooLarge();
          yield c;
        }
      },
      fs.createWriteStream(file, { flags: 'wx' }),
    );
    return file;
  } catch (e) {
    fs.rmSync(file, { force: true });
    throw e;
  }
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
