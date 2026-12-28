// Backups of the whole workspace, in Settings on the PC itself. Only draws; main.js talks to the PC.
import { LOCALE, T, tr } from '../i18n/index.js';
import { sizeText } from './files.js';
import { esc } from './markdown.js';

const KIND = { auto: tr('Automatic'), manual: tr('Made by you'), restore: tr('Before going back'), uploaded: tr('From a file') };
const when = (t) => new Date(t).toLocaleString(LOCALE, { dateStyle: 'medium', timeStyle: 'short' });
const count = (n) => (n === 1 ? tr('1 conversation') : T`${n} conversations`);

/** `B`: { list, folder, auto, busy } or undefined while it loads. */
export function backupsHtml(B) {
  const intro = T`<p class="ws-small">One file with all conversations, their attached files, projects and profiles. API keys, sign-ins, paired phones and other computers are never in it. Anyone who has the file can read the conversations in it.</p>`;
  if (!B) return `${intro}${T`<p class="ws-muted">Loading…</p>`}`;
  if (B.error) return `${intro}<p class="ws-bad">${esc(B.error)}</p>`;
  return T`${intro}
    <div class="ws-row"><button class="ws-btn primary ${B.busy ? 'busy' : ''}" data-w="backup-now">Back up now</button>
      <button class="ws-btn ${B.busy ? 'busy' : ''}" data-w="backup-pick">Open a backup file…</button><input type="file" id="ws-backup-file" accept=".backup" hidden aria-label="Backup file">
      <span class="ws-muted ws-small" id="ws-backup-progress" role="status">${esc(B.busy ?? '')}</span></div>
    <label class="ws-check"><input type="checkbox" data-w-change="auto-backup" ${B.auto ? 'checked' : ''}> Back up by itself every day, if something changed. The last 7 are kept.</label>
    ${B.list.length ? `<ul class="ws-backups">${B.list.map(rowHtml).join('')}</ul>` : T`<p class="ws-muted">No backup yet.</p>`}
    <p class="ws-muted ws-small">They are in <code class="ws-break">${esc(B.folder)}</code>, on the same drive as the conversations. Download one now and then and keep it somewhere else.</p>`;
}

function rowHtml(b) {
  const name = esc(b.name);
  return T`<li><span class="ws-backup-text"><strong>${esc(when(b.createdAt))}</strong><span class="ws-muted ws-small">${KIND[b.kind] ?? ''} · ${count(Number(b.conversations))} · ${sizeText(Number(b.size))}</span></span>
    <span class="ws-backup-do"><button class="ws-btn sm" data-w="backup-open" data-name="${name}">Restore…</button><a class="ws-btn sm" href="/api/ws/backups/${name}" download="${name}">Download</a><button class="ws-btn sm danger" data-w="backup-delete" data-name="${name}" aria-label="Delete the backup of ${esc(when(b.createdAt))}">Delete</button></span></li>`;
}

export function restoreModal(m) {
  const p = m.preview;
  if (!p) return T`<h2 id="ws-modal-title">Restore a backup</h2><p class="ws-muted">Checking the backup…</p><div class="ws-modal-actions"><button class="ws-btn" data-w="modal-close">Cancel</button></div>`;
  const option = (mode, title, text, off) => `<label class="ws-radio ${m.mode === mode ? 'on' : ''}"><input type="radio" name="ws-restore" value="${mode}" ${m.mode === mode ? 'checked' : ''} ${off ? 'disabled' : ''} data-w-change="restore-mode"><span><strong>${title}</strong><span class="ws-small ws-restore-text">${text}</span></span></label>`;
  const changes = [
    p.missing ? T`${count(p.missing)} will come back.` : '',
    p.changed ? T`${count(p.changed)} will lose what was added or changed since then.` : '',
    p.onlyHere ? T`${count(p.onlyHere)} not in the backup will be removed.` : '',
  ].filter(Boolean);
  return T`<h2 id="ws-modal-title">Restore a backup</h2>
    <p>${esc(when(p.createdAt))}${p.from ? T`, from the computer “${esc(p.from)}”` : ''}<br><span class="ws-muted ws-small">${count(p.conversations)} · ${p.messages === 1 ? tr('1 message') : T`${p.messages} messages`} · ${p.files === 1 ? tr('1 attached file') : T`${p.files} attached files`}</span></p>
    <div class="ws-radio-list" role="radiogroup" aria-label="How to restore">
      ${option('add', tr('Add what is missing here'), p.missing ? T`${count(p.missing)} will come back. Everything that is here stays as it is.` : tr('Nothing is missing: all conversations in the backup are here.'), !p.missing)}
      ${option('replace', tr('Go back to this backup'), changes.length ? T`${changes.join(LOCALE === 'zh-TW' ? '' : ' ')} Today’s state is kept as a backup first.` : tr('Nothing has changed since this backup.'), !changes.length)}
    </div>
    <p class="ws-muted ws-small">Profiles, sign-ins, keys and settings on this PC stay as they are. Files in your project folders are not touched.</p>
    <div class="ws-modal-actions"><button class="ws-btn" data-w="modal-close">Cancel</button><button class="ws-btn ${m.mode === 'replace' ? 'danger' : 'primary'}" data-w="restore-go" ${m.mode ? '' : 'disabled'}>${m.mode === 'replace' ? tr('Go back') : tr('Restore')}</button></div>`;
}
