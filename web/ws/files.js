// Files in a conversation: what can be attached to a message, and putting back what an agent changed in its folder.
// Only draws and answers questions about them; main.js talks to the PC.
import { fromPC, T, tr } from '../i18n/index.js';
import { esc } from './markdown.js';

export const MAX_FILES = 8;
export const MAX_SIZE = 10 * 1024 * 1024;
const IMAGE = /^image\/(png|jpeg|gif|webp)$/;
// iPhones turn their photos into JPEG only if the types are listed. Which file is text is decided by its content.
const PICTURES = 'image/png,image/jpeg,image/gif,image/webp';
const TEXTS = 'text/*,.txt,.md,.csv,.tsv,.log,.json,.jsonl,.xml,.yaml,.yml,.toml,.ini,.cfg,.conf,.env,.html,.css,.js,.mjs,.ts,.tsx,.jsx,.vue,.svelte,.py,.rb,.php,.go,.rs,.java,.kt,.swift,.c,.h,.cpp,.hpp,.cs,.sql,.sh,.ps1,.bat,.tex,.srt,.diff,.patch';

export function sizeText(n) {
  if (n < 1024) return `${n} B`;
  const [v, unit] = n < 1024 ** 2 ? [n / 1024, 'KB'] : n < 1024 ** 3 ? [n / 1024 ** 2, 'MB'] : [n / 1024 ** 3, 'GB'];
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${unit}`;
}

/** What this profile takes. A computer with an earlier version says nothing about PDFs: it takes only pictures. */
export function takes(p) {
  const c = p?.capabilities ?? {};
  return { images: !!c.images, pdf: !!c.pdf && c.pdf !== 'none', text: c.pdf !== undefined };
}

export const takesAny = (p) => Object.values(takes(p)).some(Boolean);
export const accepted = (p) => {
  const t = takes(p);
  return [t.images && PICTURES, t.pdf && 'application/pdf,.pdf', t.text && TEXTS].filter(Boolean).join(',');
};

/** Why this file can't be attached, or undefined. The PC looks at its content too. */
export function refusal(p, file) {
  const t = takes(p);
  const who = p?.displayName ?? tr('This profile');
  if (file.type.startsWith('image/') && file.type !== 'image/svg+xml') {
    if (!t.images) return T`${who} can’t take images.`;
    if (!IMAGE.test(file.type)) return T`${file.name}: attach PNG, JPEG, GIF or WebP images.`;
  } else if (file.type === 'application/pdf' || /\.pdf$/i.test(file.name)) {
    if (!t.pdf) return T`${who} can’t take PDFs.`;
  } else if (!t.text) return T`${file.name}: attach PNG, JPEG, GIF or WebP images.`;
  if (!file.size) return T`${file.name} is empty.`;
  if (file.size > MAX_SIZE) return T`${file.name} is larger than 10 MB.`;
  return undefined;
}

const PAPER = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h6"/></svg>';

/** An attached PDF or text file in a message. */
export function attachmentHtml(b, attrs) {
  const text = /^text\//.test(b.mime ?? '');
  const size = Number(b.size) ? sizeText(Number(b.size)) : '';
  if (!b.attachmentId) return T`<div class="ws-notice" ${attrs}>Attachment: ${esc(b.name)}</div>`;
  return `<button type="button" class="ws-file" ${attrs} data-w="open-file" data-id="${esc(b.attachmentId)}" data-name="${esc(b.name ?? '')}" data-text="${text ? 1 : ''}" title="${text ? tr('Open') : tr('Download')}">${PAPER}<span class="ws-file-name">${esc(b.name ?? tr('File'))}</span><span class="ws-muted ws-small">${esc([b.mime === 'application/pdf' ? 'PDF' : '', size].filter(Boolean).join(' · '))}</span></button>`;
}

export function textFileModal(m) {
  return T`<h2 id="ws-modal-title">${esc(m.name)}</h2>
    ${m.text === undefined ? T`<p class="ws-muted">Loading…</p>` : `<pre class="ws-text-file" tabindex="0">${esc(m.text)}</pre>`}
    <div class="ws-modal-actions"><button class="ws-btn" data-w="save-file" data-id="${esc(m.id)}" data-name="${esc(m.name)}">Download</button><button class="ws-btn primary" data-w="modal-close" autofocus>Close</button></div>`;
}

export function diffHtml(diff) {
  const lines = diff.split('\n').slice(0, 4000);
  return `<pre class="ws-diff">${lines
    .map((l) => {
      const cls = l.startsWith('+++') || l.startsWith('---') ? 'f' : l.startsWith('@@') ? 'h' : l.startsWith('+') ? 'a' : l.startsWith('-') ? 'd' : l.startsWith('diff ') ? 'f' : '';
      return `<span class="${cls}">${esc(l)}</span>`;
    })
    .join('\n')}</pre>`;
}

// ------------------------------------------------------------------ what an agent changed

const SIGN = { added: ['A', tr('New')], changed: ['M', tr('Changed')], deleted: ['D', tr('Deleted')] };
const ROWS = 500;

/** The files that a reply changed, or that were put back. `canUndo`: false in a version that is only looked at. */
export function changesHtml(b, attrs, canUndo) {
  const n = Number(b.total);
  const title = b.undid ? (n === 1 ? tr('1 file put back') : T`${n} files put back`) : n === 1 ? tr('1 file changed') : T`${n} files changed`;
  return `<div class="ws-changes" ${attrs}><details><summary>${title}</summary>
      <ul class="ws-files">${b.files.map((f) => `<li><span class="ws-fst" title="${SIGN[f.change]?.[1] ?? ''}">${SIGN[f.change]?.[0] ?? ''}</span> <code>${esc(f.path)}</code></li>`).join('')}</ul>
      ${n > b.files.length ? T`<p class="ws-muted ws-small">and ${n - b.files.length} more</p>` : ''}</details>
    ${canUndo ? `<button type="button" class="ws-btn sm" data-w="undo" data-id="${esc(b.id)}">${b.undid ? tr('Undo this…') : tr('Put back…')}</button>` : ''}</div>`;
}

/** The files that are ticked to begin with: those that nobody has changed since. */
export const readyFiles = (data) => new Set(data.files.filter((f) => f.state === 'ready').map((f) => f.path));

const canPick = (f) => f.state === 'ready' || f.state === 'later';

export function undoModal(m) {
  const d = m.data;
  const head = T`<h2 id="ws-modal-title">Put files back</h2>`;
  if (!d) {
    return `${head}${m.error ? `<p class="ws-bad" role="alert">${esc(m.error)}</p>` : T`<p class="ws-muted">Comparing the files…</p>`}
      <div class="ws-modal-actions"><button class="ws-btn" data-w="modal-close">${m.error ? tr('Close') : tr('Cancel')}</button></div>`;
  }
  const open = d.files.filter(canPick);
  const picked = d.files.filter((f) => m.picked.has(f.path));
  const later = open.filter((f) => f.state === 'later').length;
  const does = { delete: tr('is removed'), restore: tr('comes back'), change: tr('gets its earlier content') };
  const why = { later: tr('changed since then'), same: tr('already as before'), gone: tr('its copy is no longer kept') };
  const row = (f) => `<li><label class="ws-check"><input type="checkbox" data-w-change="undo-file" data-path="${esc(f.path)}" ${m.picked.has(f.path) ? 'checked' : ''} ${canPick(f) ? '' : 'disabled'}><span><code>${esc(f.path)}</code> <span class="ws-muted ws-small">${canPick(f) ? does[f.undo] ?? '' : ''}</span>${f.state === 'ready' ? '' : ` <span class="ws-tag ${f.state === 'later' ? 'warn' : ''}">${why[f.state] ?? ''}</span>`}</span></label></li>`;
  return T`${head}
    <p class="ws-small">In <code>${esc(d.folder)}</code>. The files get the content they had before, also where you or another program changed them while the agent was working. Files that Git ignores are not included.</p>
    ${d.later ? T`<div class="ws-seg" role="radiogroup" aria-label="How far back">
      <label class="${m.since ? '' : 'on'}"><input type="radio" name="ws-undo-since" value="" ${m.since ? '' : 'checked'} data-w-change="undo-since"> Only this step</label>
      <label class="${m.since ? 'on' : ''}"><input type="radio" name="ws-undo-since" value="1" ${m.since ? 'checked' : ''} data-w-change="undo-since"> This and all later steps</label></div>` : ''}
    ${later ? T`<div class="ws-callout warn">Some files were changed again after that. They are not ticked: putting them back also takes away the later changes.</div>` : ''}
    ${open.length > 3 ? T`<label class="ws-check ws-undo-all"><input type="checkbox" data-w-change="undo-all" ${open.every((f) => m.picked.has(f.path)) ? 'checked' : ''}> <strong>All files</strong></label>` : ''}
    ${d.files.length ? `<ul class="ws-undo">${d.files.slice(0, ROWS).map(row).join('')}</ul>` : ''}
    ${d.files.length > ROWS ? T`<p class="ws-muted ws-small">and ${d.files.length - ROWS} more, ticked if they have not changed since then</p>` : ''}
    ${open.length ? '' : T`<p>There is nothing to put back.</p>`}
    ${d.diff ? `<details class="ws-undo-diff" ${m.open ? 'open' : ''}><summary>${tr('What was changed')}</summary>${diffHtml(d.diff)}${d.truncated ? T`<p class="ws-muted ws-small">The diff is too long to show in full.</p>` : ''}</details>` : ''}
    <div class="ws-modal-actions"><button class="ws-btn" data-w="modal-close">Cancel</button><button class="ws-btn primary" data-w="undo-go" ${picked.length ? '' : 'disabled'}>${picked.length === 1 ? tr('Put back 1 file') : T`Put back ${picked.length} files`}</button></div>`;
}

/** Said in the side panel when changes in that folder can't be undone. */
export const undoProblemHtml = (why) => (why ? T`<div class="ws-callout warn">What the agent changes here can’t be put back: ${esc(fromPC(why))}</div>` : '');
