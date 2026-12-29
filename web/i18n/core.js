// How the interface is translated. English is written in the code; a dictionary (zh-TW.js) maps it to another language.
//
//   T`<p>Hello <b>${name}</b></p>`   HTML or text: the text between the tags is looked up as "Hello <b>{0}</b>".
//                                    What is filled in (names, messages) is never translated.
//   tr('Close')                      a plain text; tr('{0} files', n) fills in values
//   fromPC(message)                  a sentence that the PC wrote, like an error. The PC always writes English, because
//                                    the same message can go to devices in different languages.
//   action(title), reason(text)      what an agent asks to do, like "Run {0}", and the explanation with it. Only words
//                                    that Agent Monitor adds are translated, never a command: people approve these.
//   note(line)                       a line of a checkpoint, like "Declined: Run {0}"
//
// In a translation of the last four, `{0!}` means that the value is a phrase from the same place, and `{0#}` that it has
// to be a number.
//
// Pure functions without page or Node parts: the pages, the PC (push messages, tray icon) and the tests use the same.

const MARK = '\u0001'; // stands around the number of a filled-in value while a template is taken apart
const INLINE = new Set(['a', 'b', 'strong', 'em', 'i', 'code', 'kbd', 'br']);
const SHOWN = String.raw`(\s(?:title|placeholder|aria-label|alt|label)=")([^"]*)(")`; // attributes that people read or hear
const hasShown = (tag) => new RegExp(SHOWN).test(tag);
const hasWords = (s) => !/^https?:\S+$/.test(s) && /\p{L}{2}/u.test(s.replace(/\{\d+\}/g, '').replace(/<[^>]*>/g, ''));
const CLOSE_UP = /^[，。；：（、]/; // Chinese punctuation has its own room: no space before it
const nameOf = (tag) => /^<\/?([a-z][a-z0-9]*)/i.exec(tag)[1].toLowerCase();

/** The index of the tag that belongs to the one at `i`, or -1. `step`: 1 looks for the closing tag, -1 for the opening one. */
function partner(pieces, i, step) {
  const name = nameOf(pieces[i].tag);
  let depth = 0;
  for (let j = i; j >= 0 && j < pieces.length; j += step) {
    const tag = pieces[j].tag;
    if (!tag || nameOf(tag) !== name) continue;
    depth += tag.startsWith('</') ? -step : step;
    if (depth === 0) return j;
  }
  return -1;
}

/** Takes the fixed parts of a template apart: markup to copy, and texts to look up. */
export function parse(strings) {
  let html = strings[0];
  for (let i = 1; i < strings.length; i++) html += `${MARK}${i - 1}${MARK}${strings[i]}`;
  const out = [];
  const raw = (s) => (typeof out.at(-1) === 'string' ? (out[out.length - 1] += s) : out.push(s));
  let run = [];

  /** A text to look up. `pieces`: strings and { tag } for inline tags. */
  const text = (pieces) => {
    // Tags at the edges belong to the markup, unless they stand around a part of the text only.
    const before = [];
    const after = [];
    while (pieces.length) {
      const first = pieces[0];
      const last = pieces.at(-1);
      if (first.tag) {
        const end = first.tag.startsWith('</') || nameOf(first.tag) === 'br' ? -1 : partner(pieces, 0, 1);
        if (end < 0 || end === pieces.length - 1) {
          if (end > 0) after.unshift(pieces.pop().tag);
          before.push(pieces.shift().tag);
          continue;
        }
      } else if (!first.trim()) {
        before.push(pieces.shift());
        continue;
      }
      if (last.tag ? !last.tag.startsWith('</') || partner(pieces, pieces.length - 1, -1) < 0 : !last.trim()) {
        after.unshift(last.tag ?? last);
        pieces.pop();
        continue;
      }
      break;
    }
    raw(before.join(''));
    if (pieces.length) {
      const values = [];
      const tags = {};
      let key = '';
      for (const p of pieces) {
        if (typeof p === 'string') key += p.replace(new RegExp(`${MARK}(\\d+)${MARK}`, 'g'), (_, n) => `{${values.push(Number(n)) - 1}}`);
        else {
          const name = nameOf(p.tag);
          const closing = p.tag.startsWith('</');
          if (!closing) (tags[name] ??= []).push(p.tag);
          key += `<${closing ? '/' : ''}${name}>`;
        }
      }
      raw(/^\s*/.exec(key)[0]);
      const trail = /\s*$/.exec(key)[0];
      key = key.trim().replace(/\s+/g, ' ');
      if (hasWords(key)) out.push({ key, values, tags });
      else raw(pieces.map((p) => p.tag ?? p).join('').trim());
      raw(trail);
    }
    raw(after.join(''));
  };
  const flush = () => {
    if (run.length) text(run);
    run = [];
  };

  for (let i = 0; i < html.length; ) {
    const tag = html[i] === '<' && /^<(!--[\s\S]*?--|\/?([a-z][a-z0-9]*)(?:"[^"]*"|'[^']*'|[^>"'])*)>/i.exec(html.slice(i));
    if (!tag) {
      const next = html.indexOf('<', i + 1);
      const s = html.slice(i, next < 0 ? undefined : next);
      if (typeof run.at(-1) === 'string') run[run.length - 1] += s;
      else run.push(s);
      i += s.length;
      continue;
    }
    i += tag[0].length;
    if (tag[2] && INLINE.has(tag[2].toLowerCase()) && !hasShown(tag[0])) {
      run.push({ tag: tag[0] });
      continue;
    }
    flush();
    let last = 0;
    for (const m of tag[0].matchAll(new RegExp(SHOWN, 'g'))) {
      raw(tag[0].slice(last, m.index) + m[1]);
      text([m[2]]);
      raw(m[3]);
      last = m.index + m[0].length;
    }
    raw(tag[0].slice(last));
  }
  flush();
  return out;
}

/** The texts a template would look up (for the test that finds missing translations). */
export const keysOf = (strings) => parse(strings).filter((p) => typeof p !== 'string').map((p) => p.key);

const HAN = String.raw`[\p{Script=Han}，。；：、（）「」！？]`;
const INLINE_TAGS = String.raw`(?:</?(?:a|b|em|i|small|span|strong)\b[^<>]*>)*`;
const [BEFORE, AFTER, FIRST, LAST] = [`${HAN} $`, `^ (?=${INLINE_TAGS}${HAN})`, `^${HAN}`, `${HAN}$`].map((s) => new RegExp(s, 'u'));
/** Puts fixed texts and values together. Chinese has spaces around "Codex", not around a value that is Chinese too. */
function weave(pieces) {
  let s = '';
  for (const [i, { text, value }] of pieces.entries()) {
    let next = text;
    const end = s.slice(-3); // not all of it: a value can be a whole conversation
    if (i && LAST.test(end)) next = next.replace(AFTER, '');
    if (value && FIRST.test(next) && BEFORE.test(end)) s = s.slice(0, -1);
    s += next;
  }
  return s;
}

/** No space after "。" or before "（", also with <strong> or <span> in between: they are as wide as a character already. */
const AFTER_STOP = new RegExp(String.raw`([，。；：、！？]${INLINE_TAGS})\s+(${INLINE_TAGS}[\p{Script=Han}「（])`, 'gu');
const BEFORE_OPEN = new RegExp(String.raw`(\p{Script=Han}${INLINE_TAGS})\s+(${INLINE_TAGS}（)`, 'gu');
const closeUp = (s) => s.replace(AFTER_STOP, '$1$2').replace(BEFORE_OPEN, '$1$2');

const fill = (s, values) => s.replace(/\{(\d+)\}/g, (all, n) => (n < values.length ? String(values[n]) : all));

/** How much of a text is translated, and how many sentences are looked up together. */
const LONGEST = 2000;
const TOGETHER = 6;

/** Builds these functions for one language. `dict`: { ui, pc, actions, reasons, notes }, or nothing for English. */
export function translator(dict) {
  /** What was asked for and has no translation, for the tests. */
  const missing = new Set();
  if (!dict) {
    return {
      T: (strings, ...values) => strings.reduce((a, s, i) => a + String(values[i - 1]) + s),
      tr: (s, ...values) => fill(s, values),
      fromPC: (s) => s,
      action: (s) => s,
      reason: (s) => s,
      note: (s) => s,
      missing,
    };
  }

  const look = (key) => {
    if (Object.hasOwn(dict.ui, key)) return dict.ui[key];
    missing.add(key);
    return key;
  };
  const numbered = (s) => s.split(MARK).map((x, i) => (i % 2 ? Number(x) : x));
  /** A template with its texts already replaced: fixed strings and numbers of values, in the new order. */
  const prepare = (strings) => {
    const out = [];
    for (const p of parse(strings)) {
      if (typeof p === 'string') {
        out.push(...numbered(p));
        continue;
      }
      const tags = Object.fromEntries(Object.entries(p.tags).map(([k, v]) => [k, [...v]]));
      const said = look(p.key).replace(/<([a-z]+)>/g, (all, name) => tags[name]?.shift() ?? all);
      if (CLOSE_UP.test(said) && typeof out.at(-1) === 'string') out.push(out.pop().trimEnd());
      for (const [i, s] of said.split(/\{(\d+)\}/).entries()) {
        if (i % 2) out.push(p.values[Number(s)]);
        else out.push(...numbered(s)); // a value can be inside a tag, like href="…"
      }
    }
    // One string between two values, so that a text and the next one are looked at together.
    const joined = [];
    for (const x of out) {
      if (typeof x === 'string' && typeof joined.at(-1) === 'string') joined[joined.length - 1] += x;
      else joined.push(x);
    }
    return joined.map((x) => (typeof x === 'string' ? closeUp(x) : x)).filter((x) => x !== '');
  };
  const prepared = new WeakMap();
  const T = (strings, ...values) => {
    let p = prepared.get(strings);
    if (!p) prepared.set(strings, (p = prepare(strings)));
    return weave(p.map((x) => (typeof x === 'number' ? { text: String(values[x]), value: true } : { text: x })));
  };
  const put = (s, values) => weave(s.split(/\{(\d+)\}/).map((x, i) => (i % 2 ? { text: x < values.length ? String(values[x]) : `{${x}}`, value: true } : { text: x })));
  const tr = (s, ...values) => {
    const key = s.trim();
    if (key === s) return put(look(s), values);
    const said = s.replace(key, () => look(key));
    return put(CLOSE_UP.test(look(key)) ? said.trimStart() : said, values);
  };

  // ---------------------------------------------------------------- sentences of the PC

  /**
   * A function that gives the translation of a whole text, or undefined. `phrase` translates the values marked `{0!}`;
   * `anything`: a value may be more than one sentence.
   */
  const matcher = (table, phrase, anything) => {
    const patterns = Object.entries(table)
      .filter(([key]) => /\{\d+\}/.test(key))
      .map(([key, said]) => {
        const parts = key.split(/\{\d+\}/);
        const slots = [...key.matchAll(/\{(\d+)\}/g)].map((m) => m[1]);
        return {
          slots,
          // Behind a full stop only another sentence can be filled in, so a stop inside a name is not taken for that one.
          re: new RegExp(`^${parts.map((p, i) => p.replace(/[.*+?^$()|[\]\\{}]/g, '\\$&') + (i === parts.length - 1 ? '' : said.includes(`{${slots[i]}#}`) ? '(\\d+)' : /[.!?]$/.test(p) ? '((?:\\s[\\s\\S]*?)?)' : '([\\s\\S]*?)')).join('')}$`),
          // A value is a name, a number or a path. Only behind a colon or a bracket, or where it is marked as a phrase, it
          // may be more than one sentence.
          free: parts.slice(0, -1).map((p, i) => /[:(“"·\n]\s*$/.test(p) || said.includes(`{${slots[i]}!}`)),
          said,
          fixed: parts.join('').length + (parts[0] ? 1000 : 0),
        };
      })
      .sort((a, b) => b.fixed - a.fixed); // the most specific one first, and one with a known beginning before the others
    return (s) => {
      if (Object.hasOwn(table, s)) return table[s];
      for (const p of patterns) {
        const m = p.re.exec(s);
        if (!m || (!anything && p.free.some((free, i) => !free && /[.!?…]\s+\p{Lu}/u.test(m[i + 1])))) continue;
        const values = {};
        if (!p.slots.every((n, i) => (values[n] ??= m[i + 1]) === m[i + 1])) continue; // {0} twice: the same both times
        const said = p.said.split(/\{(\d+)([!#]?)\}/);
        const pieces = [{ text: said[0] }];
        for (let i = 1; i < said.length; i += 3) pieces.push({ text: said[i + 1] === '!' ? phrase(values[said[i]]) : values[said[i]], value: true }, { text: said[i + 2] });
        return weave(pieces);
      }
      return undefined;
    };
  };
  /**
   * Only the beginning of a very long text is looked at, the rest follows as it is: a message can end with pages of what
   * a program wrote, and comparing all of that with every pattern would stop the page.
   */
  const beginning = (f) => (s) => (typeof s === 'string' && s.length > LONGEST ? f(s.slice(0, LONGEST)) + s.slice(LONGEST) : f(s));
  const whole = (table, phrase) => {
    const match = matcher(table, phrase, true);
    return beginning((s) => (typeof s === 'string' ? (match(s) ?? s) : s));
  };
  const action = whole(dict.actions, (s) => s);
  const known = matcher(dict.pc, (s) => sentences(s, false), false);
  // Each agent starts with a profile named "Codex (your Codex login)", the web app with "Gemini (web)". People see and
  // can change that name.
  const NAMES = new RegExp(String.raw`((Claude Code|Codex|Antigravity|opencode) \(your \2 login\)|Gemini \(web\))( (?=${HAN}))?`, 'gu');
  const named = (s) => s.replace(NAMES, (_, name) => known(name) ?? name);
  /** `strict`: remember what has no translation. A value that is filled in can be a name, which has none. */
  const sentences = (message, strict) => {
    const [, lead, body, trail] = /^(\s*)([\s\S]*?)(\s*)$/.exec(message);
    let said = known(body);
    if (said === undefined) {
      // Several sentences: as many as possible together. One that is unknown stays English by itself.
      const parts = body.split(/((?<=[.!?…”])\s+)/);
      said = '';
      for (let i = 0; i < parts.length; ) {
        let hit;
        let n = Math.min(parts.length, i + 2 * TOGETHER - 1);
        if (n % 2 === 0) n--;
        for (; n > i; n -= 2) if (parts.length > 1 && (hit = known(parts.slice(i, n).join(''))) !== undefined) break;
        if (hit === undefined) {
          if (strict) missing.add(parts[i]);
          said += parts[i] + (parts[i + 1] ?? '');
          i += 2;
        } else {
          said += hit + (/\n/.test(parts[n] ?? '') || !/[。！？）]$/.test(hit) ? (parts[n] ?? '') : ''); // no space after 。
          i = n + 1;
        }
      }
    }
    return (CLOSE_UP.test(said) ? '' : lead) + said + trail;
  };
  const done = new Map();
  const fromPC = beginning((message) => {
    if (typeof message !== 'string' || !/\p{L}/u.test(message)) return message;
    let said = done.get(message);
    if (said === undefined) {
      said = named(sentences(message, true));
      if (done.size > 500) done.clear();
      done.set(message, said);
    }
    return said;
  });
  return { T, tr, fromPC, action, reason: whole(dict.reasons, (s) => s), note: whole(dict.notes, action), missing };
}

/** The language to use: 'en' or 'zh-TW'. `chosen` is what the user picked, `system` the languages of the device. */
export function pick(chosen, system) {
  if (chosen === 'en' || chosen === 'zh-TW') return chosen;
  return /^zh/i.test(system?.[0] ?? '') ? 'zh-TW' : 'en';
}
