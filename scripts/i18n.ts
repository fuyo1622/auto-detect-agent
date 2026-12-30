// Finds the texts of the interface in the source, for the test that checks their translations.
// `node scripts/i18n.ts` lists the ones that have none, and translations that nothing uses any more.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { keysOf, translator } from '../web/i18n/core.js';
import zhTW from '../web/i18n/zh-TW.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export interface Literal {
  kind: 'string' | 'template';
  /** Where the literal starts and ends in the source, with its quotes. */
  start: number;
  end: number;
  line: number;
  /** The fixed parts: one for a string, one more than there are ${…} for a template. */
  parts: string[];
  /** The code right before it: `T` for T`…`, `t(` for t('…'). */
  before: string;
  after: string;
}

/** All string and template literals of a JavaScript or TypeScript file. Knows comments and regular expressions. */
export function literals(src: string): Literal[] {
  const out: Literal[] = [];
  const cook = (s: string) => {
    try {
      return JSON.parse(`"${s.replace(/\\(?=['`$])/g, '').replace(/(?<!\\)"/g, '\\"').replace(/\\x([0-9a-f]{2})/gi, '\\u00$1').replace(/\\0/g, '\\u0000').replace(/\n/g, '\\n').replace(/\t/g, '\\t').replace(/\r/g, '')}"`) as string;
    } catch {
      return s;
    }
  };
  let last = ''; // the last piece of code that is not a space or a comment
  const code = (from: number, close: string | undefined): number => {
    let depth = 0;
    for (let i = from; i < src.length; ) {
      const c = src[i]!;
      if (/\s/.test(c)) i++;
      else if (src.startsWith('//', i)) i = src.indexOf('\n', i) < 0 ? src.length : src.indexOf('\n', i);
      else if (src.startsWith('/*', i)) i = src.indexOf('*/', i) + 2;
      else if (c === "'" || c === '"') {
        let j = i + 1;
        while (src[j] !== c) j += src[j] === '\\' ? 2 : 1;
        add('string', i, j + 1, [cook(src.slice(i + 1, j))]);
        i = j + 1;
        last = 'x';
      } else if (c === '`') i = template(i);
      else if (c === '/' && (/^$|[(,=:[!&|?{};+\-*%~^<>]$/.test(last) || /^(return|typeof|case|in|of|do|else)$/.test(last))) {
        let j = i + 1;
        for (let set = false; src[j] !== '/' || set; j++) {
          if (src[j] === '\\') j++;
          else if (src[j] === '[') set = true;
          else if (src[j] === ']') set = false;
        }
        i = j + 1;
        last = 'x';
      } else {
        if (c === '{') depth++;
        if (c === '}' && depth-- === 0 && close === '}') return i;
        const word = /^[\w$]+/.exec(src.slice(i, i + 60))?.[0];
        last = word ?? c;
        i += (word ?? c).length;
      }
    }
    return src.length;
  };
  const template = (from: number): number => {
    const parts: string[] = [];
    const slot = out.length;
    out.push(undefined as never); // the outer one first
    const before = src.slice(Math.max(0, from - 60), from);
    let i = from + 1;
    let start = i;
    for (;;) {
      if (src[i] === '\\') i += 2;
      else if (src[i] === '`') break;
      else if (src.startsWith('${', i)) {
        parts.push(cook(src.slice(start, i)));
        last = '{';
        i = code(i + 2, '}') + 1;
        start = i;
      } else i++;
    }
    parts.push(cook(src.slice(start, i)));
    out[slot] = { kind: 'template', start: from, end: i + 1, line: lineOf(from), parts, before, after: src.slice(i + 1, i + 40) };
    last = 'x';
    return i + 1;
  };
  const lineOf = (i: number) => src.slice(0, i).split('\n').length;
  const add = (kind: 'string', start: number, end: number, parts: string[]) => out.push({ kind, start, end, line: lineOf(start), parts, before: src.slice(Math.max(0, start - 60), start), after: src.slice(end, end + 40) });
  code(0, undefined);
  return out;
}

const read = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const files = (dir: string, end: RegExp): string[] =>
  fs.readdirSync(path.join(ROOT, dir), { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile() && end.test(f.name))
    .map((f) => path.relative(ROOT, path.join(f.parentPath, f.name)).replaceAll('\\', '/'))
    .sort();

export interface Found {
  text: string;
  /** "web/app.js:120" */
  at: string;
}

/** What the pages look up: T`…`, tr('…') and the few texts of index.html. */
export function pageTexts(): Found[] {
  const out: Found[] = [];
  for (const file of files('web', /\.js$/).filter((f) => !f.startsWith('web/i18n/'))) {
    for (const l of literals(read(file))) {
      const at = `${file}:${l.line}`;
      if (l.kind === 'template' ? /(^|[^\w$.])T$/.test(l.before) : false) out.push(...keysOf(l.parts).map((text: string) => ({ text, at })));
      else if (/(^|[^\w$.])tr\($/.test(l.before)) out.push({ text: l.parts[0]!.trim(), at });
    }
  }
  const body = read('web/index.html').replace(/^[\s\S]*<body[^>]*>/, '').replace(/<script[\s\S]*?<\/script>/g, '');
  return [...out, ...keysOf([body]).map((text: string) => ({ text, at: 'web/index.html' }))];
}

/** Files of src/ whose texts are not for the pages, the phone or the tray icon: console, log, SQL, prompts. */
const NOT_SHOWN_FILES = new Set([
  'cli.ts', 'config.ts', 'http-util.ts', 'i18n.ts', 'log.ts', 'main.ts', 'store.ts', 'types.ts', 'version.ts', 'window.ts', 'proc/helper.ts', 'hosts/allowlist.ts',
  'workspace/constraints.ts', 'workspace/db.ts', 'workspace/permission-mcp.ts', 'workspace/redact.ts', 'workspace/repo.ts', 'workspace/secrets.ts',
].map((f) => `src/${f}`));
/** The same for single texts: by the code before them, or by what they are. */
const NOT_SHOWN_AFTER = /\blog\.(info|warn|error|debug)\((?:[^()]|\([^()]*\))*$|\bdescribe: $|\bfrom $|\bcase $|===? $|\b(import|spawn|Buffer\.from)\($|\bNAMES[^\n]*$/;
const NOT_SHOWN_TEXT = [
  /^(Host|Upgrade|Connection|Sec-WebSocket-[A-Za-z]+): \S+$/, // the head of a WebSocket handshake
  /^\$ErrorActionPreference|^@\(Get-CimInstance|^C:\\|^\n(\$ErrorActionPreference|foreach \()|^\/d \/c "/, // PowerShell and folders
  /^\(?(select|insert into|update|delete from|vacuum into|pragma|create (temp )?table|attach database|detach database|where) |^, conversation_id$/, // SQL
  /^(new|deleted) file mode |^(\[“\{0\}” was attached here|pictures? \{0\}|the first \{0\}$|them, in order$| and others$)/, // in a diff, and for the models
  /^(Bearer |no-cache|private, |: ping |default-src |id: |event: |bytes \{0\}|HTTP\/1\.1 403 |<!doctype html>)/, // headers and events
  /^(You are |---\nname: |This thread is driven |\(chat mode\), answer |When it runs with |Context from earlier |Pinned by the user|Limits the user set |Requirements \(from |Decisions made$|Completed work$|Failed attempts$|Where the last reply |Relevant files$|Test results$|## |You are being used |Answer conversationally |diff --git )/, // for the models
  /^> |^put back$|^ and \{0\} more$|This is a local copy of an imported|^Exported from |\[(attached|file|image)[: ]|^# Created by /, // in exported or imported files
  /^(could not unpack |HTTP \{0\}$|Publish opencode on|Remove opencode's|initialize failed|account\/rateLimits|updateRegistry must|the version list|run ended$|Unknown run$|sessionId is missing| \(its access could not)/, // log and code
  /^(keeping the PC awake|could not keep the PC|PC may sleep again|retry: |select 1 from )/, // log, events, SQL
  /^agent-monitor host identity$|^Sign in: \{0\}$|^Claude \{0\}$|^ChatGPT \{0\}$|^in \{0\}$/, // signed text, a window title, plan names, a folder
  /^(The user declined this|The workspace run was stopped|Agent Monitor does not (handle|support) |I’d rather not answer that|\nAnswer: |\nNo answer)/, // answers to the agents
];

/** What the PC says to people. `{0}` stands for a value. */
export function pcTexts(): Found[] {
  const out: Found[] = [];
  for (const file of files('src', /\.ts$/).filter((f) => !NOT_SHOWN_FILES.has(f))) {
    for (const l of literals(read(file))) {
      const text = l.parts.reduce((a, p, i) => `${a}{${i - 1}}${p}`);
      // Single words ("Closed", "Plus") are too common in code to tell which are shown; a unit test names those that are.
      const sentence = /[\p{L}\d,’':)”.}] [a-z{(]/u.test(text) && /\p{L}{3}/u.test(text.replace(/\{\d+\}/g, ''));
      if (!sentence || NOT_SHOWN_AFTER.test(l.before) || NOT_SHOWN_TEXT.some((re) => re.test(text))) continue;
      out.push({ text, at: `${file}:${l.line}` });
    }
  }
  return out;
}

/** Parts of a sentence that the code puts together: what comes out instead of each. */
const COMPOSED: Record<string, string[]> = {
  'This runs {0} own updater ({1}), which downloads and installs it.': ['This runs its own updater (agy update), which downloads and installs it.', 'This runs OpenAI’s own updater (codex update), which downloads and installs it.'],
  's keep': ['2 open sessions keep the old version until restarted.', '1 open session keeps the old version until restarted.'],
  's are': ['2 Claude app sessions are still working. Restart the app anyway?', '1 Claude app session is still working. Restart the app anyway?'],
  ' Nothing was sent.': ['Home did not answer: it did not answer in time. Nothing was sent.', 'Home did not answer: nothing answers at its address.'],
  ', {0} need{1} attention': ['1 session running, 1 needs attention.', '3 sessions running, 2 need attention.', '3 sessions running, 1 needs attention.', '0 sessions running.'],
  'exit code {0}': ['Antigravity stopped (exit code 3).', 'Antigravity stopped (exit code 3): Some error', 'Antigravity stopped (SIGTERM).'],
  'network access': ['Allow network access', 'Allow network access and extra file system access'],
  'extra file system access': ['Allow extra file system access'],
  'Allow {0}': ['Allow extra permissions'],
  ' from {0}': ['Already answered: denied from iPhone.', 'Already answered: allowed from PC.', 'Already answered: denied.', 'Already answered: allowed.'],
  'A checkpoint summary': ['A checkpoint summary (1,234 characters) will be sent with the next message. Nothing else was carried over.', 'A checkpoint summary (99 characters) from Home will be sent with the next message. No files came along, and the original conversation stays there.'],
  'The recent conversation text': ['The recent conversation text (1,234 characters) will be sent with the next message. Nothing else was carried over.'],
  'The conversation text': ['The conversation text (99 characters) from Home will be sent with the next message. No files came along, and the original conversation stays there.'],
  ' ({0} characters) will be sent with the next message. Nothing else was carried over.': [],
  'no uncommitted changes': ['main @ abc123 Fix it; no uncommitted changes', 'main; 1 changed file: M a.ts', 'main; 3 changed files: M a.ts, M b.ts, D c.ts'],
  ' (exit {0})': ['npm test → failed (exit 1)', 'npm test → completed (exit 0)', 'npm test → declined', 'npm test → completed'],
  ', {0} need attention': ['Agent Monitor: 2 running, 1 need attention', 'Agent Monitor: 2 running, 1 need attention (awake)', 'Agent Monitor: 0 running (awake)'],
};

/** Tries a text of the PC with values that could be filled in; true when all of it is translated for one of them. */
function known(text: string, t: ReturnType<typeof translator>): boolean {
  const n = new Set(text.match(/\{\d+\}/g)).size;
  const values = ['Xy', '7', '', 's', '.', ' Xy', ': Xy'];
  const tries = values.length ** Math.min(n, 4);
  for (let i = 0; i < tries; i++) {
    const s = text.replace(/\{(\d+)\}/g, (_, k) => values[Math.floor(i / values.length ** Number(k)) % values.length]!).trim();
    if (!s) continue;
    if (t.action(s) !== s || t.reason(s) !== s || t.note(s) !== s) return true;
    const before = t.missing.size;
    t.fromPC(s);
    if (t.missing.size === before) return true;
  }
  return false;
}

export function check(): { missing: Found[]; unused: string[]; placeholders: string[] } {
  const page = pageTexts();
  const used = new Set(page.map((f) => f.text));
  const missing = page.filter((f) => !Object.hasOwn(zhTW.ui, f.text));
  for (const f of pcTexts()) {
    if (Object.hasOwn(zhTW.ui, f.text)) continue; // a page looks this one up by itself, like "New conversation"
    for (const text of COMPOSED[f.text] ?? [f.text]) if (!known(text, translator(zhTW))) missing.push({ text, at: f.at });
  }
  const unused = Object.keys(zhTW.ui).filter((k) => !used.has(k));
  const slots = (s: string) => [...new Set(s.match(/\{\d+/g))].sort().join();
  const placeholders = Object.values(zhTW).flatMap((table) => Object.entries(table).filter(([k, v]) => slots(k) !== slots(v)).map(([k]) => k));
  return { missing, unused, placeholders };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { missing, unused, placeholders } = check();
  for (const f of missing) console.log(`no translation   ${f.at}   ${JSON.stringify(f.text)}`);
  for (const k of unused) console.log(`not used         ${JSON.stringify(k)}`);
  for (const k of placeholders) console.log(`other values     ${JSON.stringify(k)}`);
  console.log(`${missing.length} without a translation, ${unused.length} not used, ${placeholders.length} with other values.`);
  process.exitCode = missing.length + unused.length ? 1 : 0;
}
