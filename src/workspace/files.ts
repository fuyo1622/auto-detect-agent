// Files a message can carry: pictures, PDFs and text files. Text files go to every agent as text. A PDF goes as it is
// to the ones that read PDFs, and as pictures of its pages to the ones that only take pictures.
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type FileKind = 'image' | 'pdf' | 'text';

export class FileError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Characters of text files one message can carry: about 100,000 tokens. */
export const MAX_FILE_TEXT = 400_000;
export const MAX_PDF_PAGES = 40;

const IMAGES: Record<string, { ext: string; is: (b: Buffer) => boolean }> = {
  'image/png': { ext: 'png', is: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  'image/jpeg': { ext: 'jpg', is: (b) => b[0] === 0xff && b[1] === 0xd8 },
  'image/gif': { ext: 'gif', is: (b) => b.subarray(0, 4).toString('latin1') === 'GIF8' },
  'image/webp': { ext: 'webp', is: (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' },
};
const PDF = 'application/pdf';

export const kindOf = (mime: string): FileKind => (mime in IMAGES ? 'image' : mime === PDF ? 'pdf' : 'text');

/** What a file really is, whatever it is called. Text comes back as UTF-8. */
export function readUpload(name: string, mime: string, data: Buffer, locale = Intl.DateTimeFormat().resolvedOptions().locale): { mime: string; ext: string; data: Buffer } {
  const image = Object.entries(IMAGES).find(([, x]) => x.is(data));
  if (image) return { mime: image[0], ext: image[1].ext, data };
  if (mime in IMAGES) throw new FileError(415, 'bad_type', 'That file is not the image type it says it is.');
  if (data.subarray(0, 1024).includes('%PDF-')) return { mime: PDF, ext: 'pdf', data };
  if (/^image\//.test(mime) || /\.(heic|heif|tiff?|bmp|avif|psd)$/i.test(name)) throw new FileError(415, 'bad_type', 'Attach pictures as PNG, JPEG, GIF or WebP.');
  const text = decodeText(data, locale);
  if (text === undefined) throw new FileError(415, 'bad_type', 'Attach a picture, a PDF or a text file. Word, Excel and other files have to be saved as PDF or text first.');
  if (text.length > MAX_FILE_TEXT) throw new FileError(413, 'too_long', `That text file is too long (${text.length.toLocaleString('en-US')} characters, at most ${MAX_FILE_TEXT.toLocaleString('en-US')}). Attach the part that matters.`);
  return { mime: 'text/plain', ext: 'txt', data: Buffer.from(text, 'utf8') };
}

/** The encoding text files without a mark have on a PC of that language, if they are not UTF-8. */
function oldEncoding(locale: string): string {
  if (/^zh-(TW|HK|MO|Hant)/i.test(locale)) return 'big5';
  if (/^zh/i.test(locale)) return 'gb18030';
  if (/^ja/i.test(locale)) return 'shift_jis';
  if (/^ko/i.test(locale)) return 'euc-kr';
  return 'windows-1252';
}

/** The text of a file, or undefined if it isn't text. */
export function decodeText(data: Buffer, locale = 'en'): string | undefined {
  const as = (encoding: string): string | undefined => {
    try {
      const t = new TextDecoder(encoding, { fatal: true }).decode(data);
      // Control characters other than tab, line breaks, form feed and escape (colours in logs) mean it is something else.
      return /[\u0000-\u0008\u000b\u000e-\u001a\u001c-\u001f]/.test(t) ? undefined : t;
    } catch {
      return undefined;
    }
  };
  if (data[0] === 0xff && data[1] === 0xfe) return as('utf-16le');
  if (data[0] === 0xfe && data[1] === 0xff) return as('utf-16be');
  return as('utf-8') ?? as(oldEncoding(locale)) ?? as('windows-1252');
}

/** A text file as part of a message. The fence is longer than any in the file, so the file can't end it. */
export function fileText(name: string, text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`{3,}/g)].map((m) => m[0].length));
  const fence = '`'.repeat(longest + 1);
  return `Attached file “${name}”:\n\n${fence}\n${text.replace(/\r\n?/g, '\n').replace(/\n$/, '')}\n${fence}`;
}

export interface PdfPages {
  /** Pictures of the first pages, in order. */
  images: string[];
  /** How many pages the PDF has. */
  pages: number;
}

/** Draws the pages of a PDF, once: they are kept next to it. */
export async function pdfPages(file: string, script: string, max = MAX_PDF_PAGES): Promise<PdfPages> {
  const dir = `${file}.pages`;
  const done = path.join(dir, 'pages.json');
  const read = (): PdfPages | undefined => {
    try {
      const { pages, made } = JSON.parse(fs.readFileSync(done, 'utf8')) as { pages: number; made: number };
      const images = Array.from({ length: made }, (_, i) => path.join(dir, `${String(i + 1).padStart(3, '0')}.jpg`));
      return images.every((f) => fs.existsSync(f)) ? { images, pages } : undefined;
    } catch {
      return undefined;
    }
  };
  const before = read();
  if (before) return before;
  // Drawn in a folder of its own, so that a run that is cut off leaves nothing that looks finished.
  const tmp = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.mkdirSync(tmp, { recursive: true });
  try {
    const out = await new Promise<string>((resolve) => {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-File', file, '-Out', tmp, '-Max', String(max)],
        { windowsHide: true, timeout: 90_000 },
        (_e, stdout) => resolve(String(stdout)),
      );
    });
    let r: { pages?: number; made?: number; error?: string } = {};
    try {
      r = JSON.parse(out.trim().split(/\r?\n/).pop() ?? '');
    } catch {
      /* PowerShell could not run the script at all */
    }
    if (!r.made) {
      if (r.error === 'password' || (r.error && fs.readFileSync(file).includes('/Encrypt'))) throw new FileError(415, 'bad_pdf', 'That PDF is protected with a password. Save a copy without one first.');
      throw new FileError(415, 'bad_pdf', r.error ? 'That PDF could not be read. It may be damaged.' : 'The pages of the PDF could not be drawn on this PC.');
    }
    fs.writeFileSync(path.join(tmp, 'pages.json'), JSON.stringify({ pages: r.pages, made: r.made }));
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(tmp, dir);
    return read()!;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** Removes an attachment and what was made from it. */
export function removeFile(file: string): void {
  fs.rmSync(file, { force: true });
  fs.rmSync(`${file}.pages`, { recursive: true, force: true });
}
