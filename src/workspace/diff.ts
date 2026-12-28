// The difference between two versions of a file, in the unified format the page shows.

const CONTEXT = 3;
/** Beyond this many changed lines, the changed part is shown as replaced in one piece. */
const MAX_STEPS = 1500;

type Op = { t: ' ' | '-' | '+'; s: string };

const linesOf = (text: string): string[] => (text ? text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n') : []);

/** The shortest way from a to b (Myers). */
function edits(a: string[], b: string[]): Op[] {
  const n = a.length;
  const m = b.length;
  const trace: Map<number, number>[] = [];
  let v = new Map<number, number>([[1, 0]]);
  for (let d = 0; d <= Math.min(n + m, MAX_STEPS); d++) {
    trace.push(new Map(v));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && (v.get(k - 1) ?? -1) < (v.get(k + 1) ?? -1)) ? v.get(k + 1)! : v.get(k - 1)! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) x++, y++;
      v.set(k, x);
      if (x < n || y < m) continue;
      // Back along the way that got here.
      const out: Op[] = [];
      for (let i = d; i >= 0; i--) {
        v = trace[i];
        const kk = x - y;
        const prev = kk === -i || (kk !== i && (v.get(kk - 1) ?? -1) < (v.get(kk + 1) ?? -1)) ? kk + 1 : kk - 1;
        const px = v.get(prev) ?? 0;
        const py = px - prev;
        while (x > px && y > py && x > 0 && y > 0) out.push({ t: ' ', s: a[--x] }), y--;
        if (i === 0) break;
        if (x === px) out.push({ t: '+', s: b[--y] });
        else out.push({ t: '-', s: a[--x] });
      }
      return out.reverse();
    }
  }
  return [...a.map((s): Op => ({ t: '-', s })), ...b.map((s): Op => ({ t: '+', s }))];
}

/** `before` or `after` is undefined where there was no file. */
export function unifiedDiff(file: string, before: string | undefined, after: string | undefined): string {
  const head = `diff --git a/${file} b/${file}\n${before === undefined ? 'new file mode 100644\n' : after === undefined ? 'deleted file mode 100644\n' : ''}--- ${before === undefined ? '/dev/null' : `a/${file}`}\n+++ ${after === undefined ? '/dev/null' : `b/${file}`}\n`;
  const a = linesOf(before ?? '');
  const b = linesOf(after ?? '');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const same = (s: string): Op => ({ t: ' ', s });
  const ops = [...a.slice(0, start).map(same), ...edits(a.slice(start, a.length - end), b.slice(start, b.length - end)), ...a.slice(a.length - end).map(same)];

  let out = '';
  let ai = 1;
  let bi = 1;
  for (let i = 0; i < ops.length; ) {
    if (ops[i].t === ' ') {
      i++, ai++, bi++;
      continue;
    }
    const from = Math.max(0, i - CONTEXT);
    let to = i;
    for (let j = i, gap = 0; j < ops.length && gap <= CONTEXT * 2; j++) {
      if (ops[j].t === ' ') gap++;
      else (gap = 0), (to = j);
    }
    to = Math.min(ops.length, to + 1 + CONTEXT);
    const hunk = ops.slice(from, to);
    const a0 = ai - (i - from);
    const b0 = bi - (i - from);
    const an = hunk.filter((o) => o.t !== '+').length;
    const bn = hunk.filter((o) => o.t !== '-').length;
    out += `@@ -${an ? a0 : a0 - 1},${an} +${bn ? b0 : b0 - 1},${bn} @@\n${hunk.map((o) => o.t + o.s).join('\n')}\n`;
    ai = a0 + an;
    bi = b0 + bn;
    i = to;
  }
  return out ? head + out : `${head}(only line endings or the end of the file changed)\n`;
}
