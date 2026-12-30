// Files on the PC and web pages that run there: looking only, nothing here changes a file. Only HTML from data here;
// state and requests are in main.js.
import { fromPC, LOCALE, T, tr } from '../i18n/index.js';
import { sizeText } from './files.js';
import { esc, highlight, renderMarkdown } from './markdown.js';

const svg = (d) => `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const DIR = svg('<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>');
const FILE = svg('<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>');
const PAGE = svg('<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>');
const PICTURE = svg('<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="M21 16l-5-5L5 20"/>');
const LOCK = svg('<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>');
const iconOf = (e) => (e.locked ? LOCK : e.dir ? DIR : e.kind === 'page' ? PAGE : e.kind === 'image' ? PICTURE : FILE);

const when = (at) => (at ? new Date(at).toLocaleString(LOCALE, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');
const join = (dir, name) => (dir.endsWith('\\') ? dir + name : `${dir}\\${name}`);
const nameOf = (p) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;

/** What can be opened as a page of its own, in the browser. */
const opens = (kind) => ['page', 'pdf', 'media'].includes(kind);

const row = (icon, title, sub, attrs, end = '') => `<li><button type="button" class="ws-frow" ${attrs}>${icon}<span class="ws-frow-text"><span>${esc(title)}</span>${sub ? `<span class="ws-muted ws-small">${sub}</span>` : ''}</span>${end}</button></li>`;

function pagesHtml(F) {
  const list = !F.pages
    ? T`<p class="ws-muted ws-small" role="status">Looking for pages…</p>`
    : F.pages.length
      ? `<ul class="ws-flist">${F.pages.map((p) => row(PAGE, p.title || nameOf(p.folder), T`${esc(nameOf(p.folder))} · port ${p.port}`, `data-w="page-open" data-port="${Number(p.port)}"`, T`<span class="ws-btn sm">Open</span>`)).join('')}</ul>`
      : T`<p class="ws-muted ws-small">None right now. A page shows up here while it runs in one of the folders below, for example after “npm run dev”.</p>`;
  return T`<section class="ws-section"><div class="ws-section-h"><h2>Web pages running on the PC</h2></div>${list}</section>`;
}

function homeHtml(F) {
  const folders = !F.folders
    ? T`<p class="ws-muted ws-small" role="status">Loading folders…</p>`
    : F.folders.length
      ? `<ul class="ws-flist">${F.folders.map((f) => row(DIR, f.name, esc(f.path), `data-w="files-open" data-path="${esc(f.path)}"`)).join('')}</ul>`
      : T`<p class="ws-muted ws-small">The PC doesn’t know a folder yet. Start an agent in one first.</p>`;
  return T`${pagesHtml(F)}<section class="ws-section"><div class="ws-section-h"><h2>Folders</h2></div>${folders}</section>`;
}

function crumbs(F, dir, file) {
  return T`<div class="ws-fbar"><button type="button" class="ws-btn sm" data-w="files-open" data-path="${esc(file ? dir : F.list?.up ?? '')}">← ${esc(file ? nameOf(dir) : F.list?.up ? nameOf(F.list.up) : tr('All folders'))}</button>
    <button type="button" class="ws-btn sm" data-w="files-again">Refresh</button></div>
    <p class="ws-muted ws-small ws-fpath"><code>${esc(file ?? dir)}</code></p>`;
}

function listHtml(F) {
  const l = F.list;
  const item = (e) => e.locked
    ? `<li><div class="ws-frow off">${LOCK}<span class="ws-frow-text"><span>${esc(e.name)}</span><span class="ws-muted ws-small">${tr('Only on the PC')}</span></span></div></li>`
    : row(iconOf(e), e.name, [e.dir ? '' : sizeText(e.size), when(e.at)].filter(Boolean).map(esc).join(' · '), `data-w="${e.dir ? 'files-open' : 'files-read'}" data-path="${esc(join(l.dir, e.name))}"`);
  const locked = l.entries.some((e) => e.locked);
  return `${crumbs(F, l.dir)}
    ${l.entries.length ? `<ul class="ws-flist">${l.entries.map(item).join('')}</ul>` : T`<p class="ws-muted">This folder is empty.</p>`}
    ${l.more ? T`<p class="ws-muted ws-small">There are more files than can be listed here.</p>` : ''}
    ${locked ? T`<p class="ws-muted ws-small">What usually holds keys or passwords is not shown here.</p>` : ''}`;
}

function fileHtml(F) {
  const f = F.file;
  const source = f.kind === 'markdown' && F.source;
  let body;
  if (f.kind === 'image' && !F.source) body = F.url ? `<img class="ws-fimg" src="${esc(F.url)}" alt="${esc(f.name)}">` : F.urlError ? `<div class="ws-callout warn">${esc(F.urlError)}</div>` : T`<p class="ws-muted" role="status">Loading…</p>`;
  else if (f.kind === 'markdown' && f.text !== undefined && !source) body = `<div class="md ws-fmd">${renderMarkdown(f.text)}</div>`;
  else if (f.text !== undefined) body = `<pre class="ws-text-file ws-ftext" tabindex="0">${f.text.length < 60_000 ? highlight(f.text, f.name.split('.').pop().toLowerCase()) : esc(f.text)}</pre>`;
  else body = T`<p class="ws-muted">This file can’t be shown here. You can save it to this device.</p>`;
  return `${crumbs(F, f.dir, f.path)}
    <div class="ws-row">${opens(f.kind) ? `<button type="button" class="ws-btn sm primary" data-w="page-open" data-path="${esc(f.path)}">${f.kind === 'page' ? tr('Open as a page') : tr('Open')}</button>` : ''}
      <button type="button" class="ws-btn sm" data-w="files-save" data-path="${esc(f.path)}" data-name="${esc(f.name)}">${tr('Save')}</button>
      ${f.kind === 'markdown' || (f.kind === 'image' && f.text !== undefined) ? `<button type="button" class="ws-btn sm" data-w="files-source">${F.source ? tr('Formatted') : tr('Source')}</button>` : ''}
      <span class="ws-muted ws-small">${esc([sizeText(f.size), when(f.at)].filter(Boolean).join(' · '))}</span></div>
    ${f.hidden ? T`<div class="ws-callout">What looks like keys or passwords is hidden in this view.</div>` : ''}
    ${body}
    ${f.cut ? T`<p class="ws-muted ws-small">Only the beginning is shown.</p>` : ''}`;
}

export function filesHtml(F) {
  if (F.error) return `${F.list || F.path ? crumbs(F, F.path ?? '') : ''}<div class="ws-callout warn" role="alert">${esc(fromPC(F.error))}</div>`;
  if (F.busy) return T`<p class="ws-muted" role="status">Loading…</p>`;
  return F.file ? fileHtml(F) : F.list ? listHtml(F) : homeHtml(F);
}

/** The link comes from the PC and works once. A tap on it opens the browser: that has to come from the finger, not from here. */
export function pageModal(m) {
  return T`<h2 id="ws-modal-title">${esc(m.title)}</h2>
    ${m.error ? `<div class="ws-callout warn" role="alert">${esc(m.error)}</div>` : m.url ? T`<p>The page opens in your browser. The link works once, on this device, and only while Agent Monitor may show pages here.</p>` : T`<p class="ws-muted" role="status">Getting the page ready…</p>`}
    <div class="ws-modal-actions"><button class="ws-btn" data-w="modal-close">${m.url ? tr('Cancel') : tr('Close')}</button>${m.url ? `<a class="ws-btn primary" href="${esc(m.url)}" target="_blank" rel="noopener" data-w="page-opened">${tr('Open')}</a>` : ''}</div>`;
}
