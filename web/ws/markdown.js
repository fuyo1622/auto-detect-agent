// A small, safe Markdown renderer for model output. Everything is escaped first; the only HTML produced is what this
// file writes itself. No raw HTML passes through, links must be http(s) or mailto, and nothing can run script.
// Supports: headings, paragraphs, emphasis, inline code, fenced code (with light highlighting and a copy button),
// lists (nested, task items), block quotes, tables, rules, links, and TeX math ($…$, $$…$$) as MathML.

import { T } from '../i18n/index.js';

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function safeUrl(u) {
  const url = String(u).trim();
  if (/^(https?:\/\/|mailto:)/i.test(url)) return url;
  return null;
}

// ------------------------------------------------------------------ inline

const PH = '\u0000';

export function inline(src) {
  const slots = [];
  const keep = (html) => `${PH}${slots.push(html) - 1}${PH}`;
  let s = String(src);
  // Code spans first: nothing inside them is formatted.
  s = s.replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, (_, _t, code) => keep(`<code>${esc(code.trim() ? code.replace(/^ (.*) $/, '$1') : code)}</code>`));
  // Math.
  s = s.replace(/\$\$([^$]+?)\$\$/g, (_, tex) => keep(mathml(tex, true)));
  s = s.replace(/\\\((.+?)\\\)/g, (_, tex) => keep(mathml(tex, false)));
  s = s.replace(/(^|[^\\$\w])\$(?!\s)([^$\n]+?)(?<!\s)\$(?![\w$])/g, (_, pre, tex) => pre + keep(mathml(tex, false)));
  // Links and autolinks.
  s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_, alt, url) => {
    const u = safeUrl(url);
    return keep(u ? T`<a href="${esc(u)}" target="_blank" rel="noopener noreferrer nofollow">[image: ${esc(alt || u)}]</a>` : esc(T`[image: ${alt}]`));
  });
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (m, text, url) => {
    const u = safeUrl(url);
    return u ? keep(`<a href="${esc(u)}" target="_blank" rel="noopener noreferrer nofollow">${inlineText(text)}</a>`) : keep(esc(m));
  });
  s = s.replace(/<(https?:\/\/[^\s>]+)>/g, (_, url) => keep(`<a href="${esc(url)}" target="_blank" rel="noopener noreferrer nofollow">${esc(url)}</a>`));
  s = s.replace(/(^|[\s(])(https?:\/\/[^\s<>()"']+[^\s<>()"'.,;:!?])/g, (_, pre, url) => pre + keep(`<a href="${esc(url)}" target="_blank" rel="noopener noreferrer nofollow">${esc(url)}</a>`));
  return restore(inlineText(s, true), slots);
}

function inlineText(s, raw = false) {
  let out = raw ? escKeep(s) : esc(s);
  out = out.replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/(^|[^\w])__(?=\S)([\s\S]*?\S)__(?=[^\w]|$)/g, '$1<strong>$2</strong>');
  out = out.replace(/(^|[^*\w])\*(?=[^\s*])([^*]*?[^\s*])\*(?!\*)/g, '$1<em>$2</em>');
  out = out.replace(/(^|[^\w])_(?=[^\s_])([^_]*?[^\s_])_(?=[^\w]|$)/g, '$1<em>$2</em>');
  out = out.replace(/~~(?=\S)([\s\S]*?\S)~~/g, '<del>$1</del>');
  out = out.replace(/ {2,}\n|\\\n/g, '<br>');
  return out;
}

/** Escapes but keeps placeholder markers intact. */
function escKeep(s) {
  return s
    .split(PH)
    .map((part, i) => (i % 2 ? part : esc(part)))
    .join(PH);
}

function restore(s, slots) {
  // Slots can hold earlier placeholders (a code span inside link text): restore those too.
  return s.replace(new RegExp(`${PH}(\\d+)${PH}`, 'g'), (_, i) => restore(slots[Number(i)] ?? '', slots));
}

// ------------------------------------------------------------------ blocks

export function renderMarkdown(src, opts = {}) {
  const lines = String(src ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let i = 0;
  let codeId = 0;
  const para = [];
  const flush = () => {
    if (para.length) out.push(`<p>${inline(para.join('\n'))}</p>`);
    para.length = 0;
  };

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code (an unclosed fence runs to the end: that's how a streaming answer looks).
    const fence = /^(\s{0,3})(`{3,}|~{3,})\s*([\w+#.-]*)[^\n]*$/.exec(line);
    if (fence) {
      flush();
      const marker = fence[2];
      const lang = fence[3].toLowerCase();
      const body = [];
      i++;
      while (i < lines.length && !new RegExp(`^\\s{0,3}${marker[0]}{${marker.length},}\\s*$`).test(lines[i])) body.push(lines[i++]);
      const closed = i < lines.length;
      i++;
      const code = body.join('\n');
      if (lang === 'math' || lang === 'latex' || lang === 'tex') {
        out.push(`<div class="md-math">${mathml(code, true)}</div>`);
        continue;
      }
      const id = `${opts.idPrefix ?? 'c'}${codeId++}`;
      out.push(
        `<div class="md-code"><div class="md-code-bar"><span>${esc(lang || 'text')}</span>` +
          T`<button type="button" class="md-copy" data-w="copy-code" data-code="${id}" aria-label="Copy code">Copy</button></div>` +
          `<pre><code id="${id}" class="lang-${esc(lang)}">${highlight(code, lang)}</code></pre>${closed ? '' : ''}</div>`,
      );
      continue;
    }

    // Display math.
    if (/^\s*\$\$/.test(line)) {
      flush();
      const first = line.replace(/^\s*\$\$/, '');
      if (/\$\$\s*$/.test(first) && first.trim() !== '') {
        out.push(`<div class="md-math">${mathml(first.replace(/\$\$\s*$/, ''), true)}</div>`);
        i++;
        continue;
      }
      const body = [first];
      i++;
      while (i < lines.length && !/\$\$\s*$/.test(lines[i])) body.push(lines[i++]);
      if (i < lines.length) body.push(lines[i].replace(/\$\$\s*$/, ''));
      i++;
      out.push(`<div class="md-math">${mathml(body.join('\n'), true)}</div>`);
      continue;
    }

    if (/^\s*$/.test(line)) {
      flush();
      i++;
      continue;
    }

    const h = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (h) {
      flush();
      const level = Math.min(6, h[1].length + 1); // h1 in a message would shout: start at h2
      out.push(`<h${level}>${inline(h[2])}</h${level}>`);
      i++;
      continue;
    }

    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flush();
      out.push('<hr>');
      i++;
      continue;
    }

    if (/^\s{0,3}>/.test(line)) {
      flush();
      const body = [];
      while (i < lines.length && /^\s{0,3}>/.test(lines[i])) body.push(lines[i++].replace(/^\s{0,3}>\s?/, ''));
      out.push(`<blockquote>${renderMarkdown(body.join('\n'), { ...opts, idPrefix: `${opts.idPrefix ?? 'c'}q${codeId++}` })}</blockquote>`);
      continue;
    }

    // Tables: a header row, then a separator row.
    if (line.includes('|') && i + 1 < lines.length && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(lines[i + 1])) {
      flush();
      const cells = (l) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
      const head = cells(line);
      const align = cells(lines[i + 1]).map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : ''));
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) rows.push(cells(lines[i++]));
      const td = (tag, c, k) => `<${tag}${align[k] ? ` style="text-align:${align[k]}"` : ''}>${inline(c)}</${tag}>`;
      out.push(
        `<div class="md-table"><table><thead><tr>${head.map((c, k) => td('th', c, k)).join('')}</tr></thead><tbody>` +
          rows.map((r) => `<tr>${head.map((_, k) => td('td', r[k] ?? '', k)).join('')}</tr>`).join('') +
          '</tbody></table></div>',
      );
      continue;
    }

    const li = /^(\s*)([-*+]|\d{1,9}[.)])\s+/.exec(line);
    if (li) {
      flush();
      const [html, next] = list(lines, i, opts, () => codeId++);
      out.push(html);
      i = next;
      continue;
    }

    para.push(line);
    i++;
  }
  flush();
  return out.join('');
}

function list(lines, start, opts, nextId) {
  const first = /^(\s*)([-*+]|\d{1,9}[.)])\s+/.exec(lines[start]);
  const indent = first[1].length;
  const ordered = /\d/.test(first[2]);
  const startNum = ordered ? parseInt(first[2], 10) : 1;
  const items = [];
  let i = start;
  while (i < lines.length) {
    const m = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/.exec(lines[i]);
    if (!m || m[1].length < indent) {
      if (/^\s*$/.test(lines[i]) && i + 1 < lines.length && /^(\s*)([-*+]|\d{1,9}[.)])\s+/.exec(lines[i + 1])?.[1].length >= indent) {
        i++;
        continue;
      }
      break;
    }
    if (m[1].length > indent) break;
    if (/\d/.test(m[2]) !== ordered) break; // a different kind of list starts here
    const body = [m[3]];
    i++;
    while (i < lines.length && !/^\s*$/.test(lines[i]) && !(/^(\s*)([-*+]|\d{1,9}[.)])\s+/.exec(lines[i]) && /^(\s*)/.exec(lines[i])[1].length <= indent)) {
      body.push(lines[i].replace(new RegExp(`^\\s{0,${indent + 4}}`), ''));
      i++;
    }
    let text = body.join('\n');
    let check = '';
    const task = /^\[([ xX])\]\s+/.exec(text);
    if (task) {
      check = `<input type="checkbox" disabled${task[1] !== ' ' ? ' checked' : ''}> `;
      text = text.slice(task[0].length);
    }
    const inner = renderMarkdown(text, { ...opts, idPrefix: `${opts.idPrefix ?? 'c'}l${nextId()}` });
    items.push(`<li>${check}${inner.replace(/^<p>([\s\S]*?)<\/p>/, '$1')}</li>`);
  }
  const tag = ordered ? 'ol' : 'ul';
  return [`<${tag}${ordered && startNum !== 1 ? ` start="${startNum}"` : ''}>${items.join('')}</${tag}>`, i];
}

// ------------------------------------------------------------------ syntax highlighting (light, token based)

const KEYWORDS = {
  js: 'async await break case catch class const continue default delete do else export extends false finally for from function if import in instanceof let new null of return static super switch this throw true try typeof undefined var void while yield interface type enum implements readonly private public protected as',
  py: 'and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return True try while with yield self',
  sh: 'if then else elif fi for while do done case esac in function return export local echo exit set unset',
  go: 'break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var nil true false',
  rs: 'as async await break const continue crate else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while',
  c: 'auto break case char const continue default do double else enum extern float for goto if int long register return short signed sizeof static struct switch typedef union unsigned void volatile while class public private protected namespace new delete template typename using virtual bool true false nullptr',
  sql: 'select from where and or not insert into values update set delete create table index drop alter join left right inner outer on group by order having limit as distinct null is like in exists union',
};
const ALIAS = { javascript: 'js', jsx: 'js', ts: 'js', tsx: 'js', typescript: 'js', mjs: 'js', json: 'js', python: 'py', bash: 'sh', shell: 'sh', zsh: 'sh', powershell: 'sh', ps1: 'sh', golang: 'go', rust: 'rs', cpp: 'c', 'c++': 'c', cs: 'c', csharp: 'c', java: 'c', kotlin: 'c', swift: 'c', php: 'c' };

export function highlight(code, lang) {
  const key = ALIAS[lang] ?? lang;
  const kw = KEYWORDS[key];
  if (!kw) return esc(code);
  const words = new Set(kw.split(' ').map((w) => (key === 'sql' ? w.toLowerCase() : w)));
  const comment = key === 'py' || key === 'sh' ? '#[^\\n]*' : key === 'sql' ? '--[^\\n]*' : '\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/';
  const re = new RegExp(`(${comment})|("(?:\\\\.|[^"\\\\\\n])*"|'(?:\\\\.|[^'\\\\\\n])*'|\`(?:\\\\.|[^\`\\\\])*\`)|(\\b\\d[\\d_.]*(?:e[+-]?\\d+)?\\b|\\b0x[0-9a-f]+\\b)|([A-Za-z_$][\\w$]*)`, 'gi');
  let out = '';
  let last = 0;
  for (let m; (m = re.exec(code)); ) {
    out += esc(code.slice(last, m.index));
    last = re.lastIndex;
    if (m[1]) out += `<span class="tk-c">${esc(m[1])}</span>`;
    else if (m[2]) out += `<span class="tk-s">${esc(m[2])}</span>`;
    else if (m[3]) out += `<span class="tk-n">${esc(m[3])}</span>`;
    else if (m[4]) out += words.has(key === 'sql' ? m[4].toLowerCase() : m[4]) ? `<span class="tk-k">${esc(m[4])}</span>` : esc(m[4]);
  }
  return out + esc(code.slice(last));
}

// ------------------------------------------------------------------ TeX to MathML (a practical subset)

const SYMBOLS = {
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε', zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'ϑ', iota: 'ι', kappa: 'κ', lambda: 'λ', mu: 'μ',
  nu: 'ν', xi: 'ξ', pi: 'π', rho: 'ρ', sigma: 'σ', tau: 'τ', upsilon: 'υ', phi: 'φ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω', Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ',
  Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π', Sigma: 'Σ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω', infty: '∞', partial: '∂', nabla: '∇', hbar: 'ℏ', ell: 'ℓ', emptyset: '∅',
};
const OPERATORS = {
  times: '×', cdot: '⋅', div: '÷', pm: '±', mp: '∓', le: '≤', leq: '≤', ge: '≥', geq: '≥', ne: '≠', neq: '≠', approx: '≈', equiv: '≡', sim: '∼', propto: '∝',
  to: '→', rightarrow: '→', leftarrow: '←', Rightarrow: '⇒', Leftarrow: '⇐', leftrightarrow: '↔', iff: '⟺', implies: '⟹', mapsto: '↦', in: '∈', notin: '∉',
  subset: '⊂', subseteq: '⊆', supset: '⊃', cup: '∪', cap: '∩', forall: '∀', exists: '∃', neg: '¬', land: '∧', lor: '∨', wedge: '∧', vee: '∨', circ: '∘',
  sum: '∑', prod: '∏', int: '∫', oint: '∮', lim: 'lim', log: 'log', ln: 'ln', sin: 'sin', cos: 'cos', tan: 'tan', exp: 'exp', max: 'max', min: 'min', det: 'det',
  ldots: '…', cdots: '⋯', dots: '…', langle: '⟨', rangle: '⟩', mid: '∣', parallel: '∥', perp: '⊥', angle: '∠', degree: '°',
};
const FUNCS = new Set(['lim', 'log', 'ln', 'sin', 'cos', 'tan', 'exp', 'max', 'min', 'det']);

export function mathml(tex, display) {
  try {
    const p = { s: String(tex).trim(), i: 0 };
    const body = parseRow(p, null);
    return `<math xmlns="http://www.w3.org/1998/Math/MathML"${display ? ' display="block"' : ''}><semantics><mrow>${body}</mrow><annotation encoding="application/x-tex">${esc(tex)}</annotation></semantics></math>`;
  } catch {
    return `<code class="md-tex">${esc(tex)}</code>`;
  }
}

function parseRow(p, end) {
  let out = '';
  let guard = 0;
  while (p.i < p.s.length) {
    if (++guard > 5000) throw new Error('too long');
    const c = p.s[p.i];
    if (end && c === end) {
      p.i++;
      return out;
    }
    if (c === '\\' && /^\\right\b/.test(p.s.slice(p.i)) && end === '\\right') {
      p.i += 6;
      const d = p.s[p.i++] ?? '';
      return out + `<mo>${esc(d === '.' ? '' : d)}</mo>`;
    }
    let atom = parseAtom(p);
    if (atom === null) continue;
    // Scripts.
    let sub = null;
    let sup = null;
    for (;;) {
      if (p.s[p.i] === '_') {
        p.i++;
        sub = parseAtom(p) ?? '';
      } else if (p.s[p.i] === '^') {
        p.i++;
        sup = parseAtom(p) ?? '';
      } else if (p.s[p.i] === "'") {
        p.i++;
        sup = (sup ?? '') + '<mo>′</mo>';
      } else break;
    }
    if (sub !== null && sup !== null) atom = `<msubsup>${atom}<mrow>${sub}</mrow><mrow>${sup}</mrow></msubsup>`;
    else if (sub !== null) atom = `<msub>${atom}<mrow>${sub}</mrow></msub>`;
    else if (sup !== null) atom = `<msup>${atom}<mrow>${sup}</mrow></msup>`;
    out += atom;
  }
  if (end && end !== '\\right') throw new Error('unclosed');
  return out;
}

function group(p) {
  while (p.s[p.i] === ' ') p.i++;
  if (p.s[p.i] === '{') {
    p.i++;
    return `<mrow>${parseRow(p, '}')}</mrow>`;
  }
  return parseAtom(p) ?? '';
}

function parseAtom(p) {
  const c = p.s[p.i];
  if (c === undefined) return null;
  if (c === ' ' || c === '\n' || c === '\t') {
    p.i++;
    return null;
  }
  if (c === '{') {
    p.i++;
    return `<mrow>${parseRow(p, '}')}</mrow>`;
  }
  if (c === '}') throw new Error('unexpected }');
  if (c === '\\') {
    const m = /^\\([A-Za-z]+|.)/.exec(p.s.slice(p.i));
    const name = m[1];
    p.i += m[0].length;
    if (name === 'frac' || name === 'dfrac' || name === 'tfrac') return `<mfrac>${group(p)}${group(p)}</mfrac>`;
    if (name === 'sqrt') {
      if (p.s[p.i] === '[') {
        const close = p.s.indexOf(']', p.i);
        const idx = renderInner(p.s.slice(p.i + 1, close));
        p.i = close + 1;
        return `<mroot>${group(p)}<mrow>${idx}</mrow></mroot>`;
      }
      return `<msqrt>${group(p)}</msqrt>`;
    }
    if (name === 'text' || name === 'mathrm' || name === 'textbf' || name === 'operatorname') {
      while (p.s[p.i] === ' ') p.i++;
      if (p.s[p.i] !== '{') return '';
      const close = matchBrace(p.s, p.i);
      const t = p.s.slice(p.i + 1, close);
      p.i = close + 1;
      return name === 'operatorname' ? `<mi>${esc(t)}</mi>` : `<mtext>${esc(t)}</mtext>`;
    }
    if (name === 'mathbf' || name === 'boldsymbol') return `<mstyle mathvariant="bold">${group(p)}</mstyle>`;
    if (name === 'mathbb') return `<mstyle mathvariant="double-struck">${group(p)}</mstyle>`;
    if (name === 'mathcal') return `<mstyle mathvariant="script">${group(p)}</mstyle>`;
    if (name === 'hat' || name === 'bar' || name === 'vec' || name === 'tilde' || name === 'dot' || name === 'overline') {
      const accent = { hat: '^', bar: '¯', vec: '→', tilde: '~', dot: '˙', overline: '¯' }[name];
      return `<mover accent="true">${group(p)}<mo>${accent}</mo></mover>`;
    }
    if (name === 'left') {
      const d = p.s[p.i++] ?? '';
      return `<mrow><mo>${esc(d === '.' ? '' : d === '\\' ? p.s[p.i++] : d)}</mo>${parseRow(p, '\\right')}</mrow>`;
    }
    if (name === ',' || name === ';' || name === 'quad' || name === 'qquad' || name === ' ' || name === '!') return name === '!' ? '' : '<mspace width="0.3em"/>';
    if (name === '\\') return '<mspace linebreak="newline"/>';
    if (name === '{' || name === '}' || name === '%' || name === '$' || name === '#' || name === '&' || name === '_') return `<mo>${esc(name)}</mo>`;
    if (SYMBOLS[name]) return `<mi>${SYMBOLS[name]}</mi>`;
    if (OPERATORS[name]) return FUNCS.has(name) ? `<mi>${OPERATORS[name]}</mi>` : `<mo>${OPERATORS[name]}</mo>`;
    return `<mtext>\\${esc(name)}</mtext>`;
  }
  p.i++;
  if (/[0-9.]/.test(c)) {
    let n = c;
    while (/[0-9.]/.test(p.s[p.i] ?? '')) n += p.s[p.i++];
    return `<mn>${esc(n)}</mn>`;
  }
  if (/[A-Za-z]/.test(c)) return `<mi>${esc(c)}</mi>`;
  if (c === '&') return '<mspace width="1em"/>';
  return `<mo>${esc(c)}</mo>`;
}

function renderInner(s) {
  return parseRow({ s, i: 0 }, null);
}

function matchBrace(s, i) {
  let depth = 0;
  for (let k = i; k < s.length; k++) {
    if (s[k] === '{') depth++;
    else if (s[k] === '}' && --depth === 0) return k;
  }
  throw new Error('unclosed');
}
