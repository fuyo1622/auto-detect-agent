// Agent Monitor's own updates, on this PC only: the note in the sidebar and the lines under Settings → About. Only HTML
// from data here; state and actions are in main.js.
import { esc } from './markdown.js';
import { fromPC, LOCALE, T, tr } from '../i18n/index.js';
import { sizeText } from './files.js';

function progress(u) {
  const part = u.state === 'downloading' && u.size ? Math.min(100, Math.round(((u.done ?? 0) / u.size) * 100)) : undefined;
  return u.state === 'installing' ? tr('Installing. Agent Monitor closes and opens again by itself.') : T`Downloading ${esc(u.latest)}… ${part ?? 0}%`;
}

const busy = (u) => u.state === 'downloading' || u.state === 'installing';

/** `hidden`: the version whose note the user has put away. */
export function updateNoteHtml(u, hidden) {
  if (!u?.supported || (!busy(u) && (!u.latest || u.latest === hidden))) return '';
  if (busy(u)) return `<div class="ws-net" role="status"><span class="ws-dot run"></span><span class="ws-net-text">${progress(u)}</span></div>`;
  return T`<div class="ws-net" role="status"><span class="ws-net-text">Agent Monitor ${esc(u.latest)} is ready to install</span><button class="ws-btn sm" data-w="update-go">Update</button><button class="ws-icon-btn" data-w="update-not" aria-label="Not now" title="Not now">✕</button></div>`;
}

export function updateHtml(u) {
  if (!u) return '';
  const checked = u.checkedAt ? T`Checked ${new Date(u.checkedAt).toLocaleString(LOCALE, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}.` : '';
  const name = `<span>Agent Monitor ${esc(u.version)}</span>`;
  return T`<div class="ws-row">${name}${!u.supported ? '' : busy(u) ? `<span class="ws-muted" role="status">${progress(u)}</span>`
    : u.latest ? T`<button class="ws-btn sm primary" data-w="update-go">Update to ${esc(u.latest)}</button><span class="ws-muted ws-small">${esc(sizeText(u.size))}</span>${u.page ? T`<a href="${esc(u.page)}" target="_blank" rel="noopener noreferrer">What’s new</a>` : ''}`
      : T`<button class="ws-btn sm" data-w="update-check" ${u.state === 'checking' ? 'disabled' : ''}>${u.state === 'checking' ? tr('Checking…') : tr('Check for updates')}</button><span class="ws-muted ws-small">${u.checkedAt ? T`This is the newest version. ${checked}` : ''}</span>`}</div>
    ${u.error ? `<div class="ws-callout warn">${esc(fromPC(u.error))}</div>` : ''}
    ${u.supported ? '' : T`<p class="ws-muted ws-small">This copy can’t update itself. A newer AgentMonitor.exe is installed by opening it; everything here is kept.</p>`}`;
}
