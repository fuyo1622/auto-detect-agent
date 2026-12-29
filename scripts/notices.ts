// The licenses of what AgentMonitor.exe contains, which have to come with every copy of it. Microsoft's own files for
// the window bring theirs along (see window.ts).
import fs from 'node:fs';
import path from 'node:path';

const NODE = `Copyright Node.js contributors. All rights reserved.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to
deal in the Software without restriction, including without limitation the
rights to use, copy, modify, merge, publish, distribute, sublicense, and/or
sell copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS
IN THE SOFTWARE.`;

/** `inputs`: the files in the bundle, as esbuild lists them, relative to `root`. */
export function notices(root: string, inputs: string[]): string {
  const dirs = new Set(inputs.map((f) => /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(f)?.[1]).filter((d) => d !== undefined));
  const parts = [...dirs].map((dir) => {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, dir, 'package.json'), 'utf8')) as { name: string; version: string; license?: string };
    const files = fs.readdirSync(path.join(root, dir)).filter((f) => /^(licen[cs]e|notice|copying)/i.test(f)).sort();
    if (!files.length && !pkg.license) throw new Error(`${dir} doesn’t say what its license is.`);
    const text = files.map((f) => fs.readFileSync(path.join(root, dir, f), 'utf8').trim()).join('\n\n') || `License: ${pkg.license}`;
    return { title: `${pkg.name} ${pkg.version}`, text };
  });
  parts.sort((a, b) => a.title.localeCompare(b.title, 'en'));
  const node = `${NODE}\n\nNode.js itself contains other software, such as V8, OpenSSL, ICU and SQLite. Their licenses:\nhttps://github.com/nodejs/node/blob/${process.version}/LICENSE`;
  return ['Agent Monitor contains the following software.', ...[{ title: `Node.js ${process.version}`, text: node }, ...parts].map((p) => `${'='.repeat(78)}\n${p.title}\n${'='.repeat(78)}\n\n${p.text}`)].join('\n\n').replace(/\r?\n/g, '\r\n') + '\r\n';
}
