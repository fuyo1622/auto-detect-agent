// Makes small PDFs for the tests: one page per text. With a password, the text is encrypted as PDF 1.4 does it (RC4, 40 bit).
import crypto from 'node:crypto';

const PAD = Buffer.from('28BF4E5E4E758A4164004E56FFFA01082E2E00B6D0683E802F0CA9FE6453697A', 'hex');
const md5 = (...b) => crypto.createHash('md5').update(Buffer.concat(b)).digest();
const pad = (s) => Buffer.concat([Buffer.from(s, 'latin1'), PAD]).subarray(0, 32);

function rc4(key, data) {
  const s = Array.from({ length: 256 }, (_, i) => i);
  for (let i = 0, j = 0; i < 256; i++) {
    j = (j + s[i] + key[i % key.length]) & 255;
    [s[i], s[j]] = [s[j], s[i]];
  }
  let i = 0;
  let j = 0;
  return Buffer.from(data.map((b) => {
    i = (i + 1) & 255;
    j = (j + s[i]) & 255;
    [s[i], s[j]] = [s[j], s[i]];
    return b ^ s[(s[i] + s[j]) & 255];
  }));
}

export function pdf(pages, password) {
  const id = md5(Buffer.from(pages.join('|')));
  const flags = Buffer.from([0xfc, 0xff, 0xff, 0xff]);
  let key;
  let encrypt;
  if (password) {
    const o = rc4(md5(pad(password)).subarray(0, 5), pad(password));
    key = md5(pad(password), o, flags, id).subarray(0, 5);
    encrypt = `<< /Filter /Standard /V 1 /R 2 /O <${o.toString('hex')}> /U <${rc4(key, PAD).toString('hex')}> /P -4 >>`;
  }
  const objects = [];
  const add = (b) => objects.push(Buffer.isBuffer(b) ? b : Buffer.from(b, 'latin1'));
  const font = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const tree = 2 + pages.length * 2;
  const kids = pages.map((t) => {
    let s = Buffer.from(`BT /F1 28 Tf 72 700 Td (${t}) Tj ET`, 'latin1');
    const n = objects.length + 1;
    if (key) s = rc4(md5(key, Buffer.from([n & 255, n >> 8, 0, 0, 0])).subarray(0, 10), s);
    const content = add(Buffer.concat([Buffer.from(`<< /Length ${s.length} >>\nstream\n`), s, Buffer.from('\nendstream')]));
    return add(`<< /Type /Page /Parent ${tree} 0 R /MediaBox [0 0 612 792] /Contents ${content} 0 R /Resources << /Font << /F1 ${font} 0 R >> >> >>`);
  });
  add(`<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`);
  const root = add(`<< /Type /Catalog /Pages ${tree} 0 R >>`);
  const enc = encrypt && add(encrypt);
  let out = Buffer.from('%PDF-1.4\n');
  const at = objects.map((o, i) => {
    const start = out.length;
    out = Buffer.concat([out, Buffer.from(`${i + 1} 0 obj\n`), o, Buffer.from('\nendobj\n')]);
    return `${String(start).padStart(10, '0')} 00000 n \n`;
  });
  const hex = id.toString('hex');
  return Buffer.concat([out, Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${at.join('')}trailer << /Size ${objects.length + 1} /Root ${root} 0 R /ID [<${hex}> <${hex}>]${enc ? ` /Encrypt ${enc} 0 R` : ''} >>\nstartxref\n${out.length}\n%%EOF\n`)]);
}
