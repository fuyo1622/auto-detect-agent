// "From this PC" on the import page: the conversations Codex, Claude Code, Antigravity and opencode keep here, to pick from.
// Only draws and keeps the choice; main.js asks the PC.
import { T, tr } from '../i18n/index.js';
import { esc } from './markdown.js';

/** So many per agent are shown until the user asks for all of them. */
const FEW = 15;

export const newLocal = () => ({ sources: null, query: '', picked: new Set(), all: new Set(), busy: null, result: null });

export const keyOf = (source, c) => `${source.profileId}|${c.id}`;

function matching(L, s) {
  const q = L.query.trim().toLowerCase();
  return q ? s.conversations.filter((c) => `${c.title}\n${c.folder ?? ''}`.toLowerCase().includes(q)) : s.conversations;
}

/** What a click on an agent's checkbox takes: everything that fits the search and isn't here yet. */
export const pickable = (L, s) => matching(L, s).filter((c) => !c.conversationId);

/** The chosen ones in the order they are listed. */
export const chosen = (L) => (L.sources ?? []).flatMap((s) => s.conversations.filter((c) => !c.conversationId && L.picked.has(keyOf(s, c))).map((c) => ({ profileId: s.profileId, id: c.id, title: c.title })));

export function localBarHtml(L) {
  const n = chosen(L).length;
  if (L.busy) return T`<button class="ws-btn primary" type="button" disabled>Importing…</button><progress max="${L.busy.total}" value="${L.busy.done}"></progress><span class="ws-muted ws-small" role="status">${L.busy.done} / ${L.busy.total}</span>`;
  return `<button class="ws-btn primary" type="button" data-w="local-import" ${n ? '' : 'disabled'}>${n ? T`Import ${n} selected` : tr('Import selected')}</button>`;
}

export function localListHtml(L, { ago, shortPath, logo, name }) {
  if (!L.sources) return T`<p class="ws-muted" role="status">Looking for conversations on this PC…</p>`;
  if (!L.sources.length) return T`<p class="ws-muted">No agent on this PC keeps conversations that can be copied.</p>`;
  return L.sources
    .map((s) => {
      const list = matching(L, s);
      const free = pickable(L, s);
      const show = L.all.has(s.profileId) || L.query.trim() ? list : list.slice(0, FEW);
      const picked = free.filter((c) => L.picked.has(keyOf(s, c))).length;
      const row = (c) => {
        const key = keyOf(s, c);
        const sub = [c.updatedAt ? ago(c.updatedAt) : null, c.folder ? shortPath(c.folder) : null].filter(Boolean).map(esc).join(' · ');
        const text = `<span class="ws-local-text"><span class="ws-local-title">${esc(c.title)}</span><span class="ws-muted ws-small" title="${esc(c.folder ?? '')}">${sub}</span></span>`;
        return c.conversationId
          ? T`<li class="ws-local here"><span class="ws-tag">Imported</span>${text}<button class="ws-btn sm" type="button" data-w="open" data-id="${esc(c.conversationId)}">Open</button></li>`
          : `<li class="ws-local"><label><input type="checkbox" data-w-change="local-pick" data-key="${esc(key)}" ${L.picked.has(key) ? 'checked' : ''} ${L.busy ? 'disabled' : ''}>${text}</label></li>`;
      };
      return T`<div class="ws-local-agent">
        <div class="ws-local-h">${free.length ? T`<label><input type="checkbox" data-w-change="local-all" data-id="${esc(s.profileId)}" ${picked === free.length ? 'checked' : ''} ${L.busy ? 'disabled' : ''} aria-label="Select all of ${esc(name(s.name))}">` : '<span>'}${logo(s.providerId)}<strong>${esc(name(s.name))}</strong>${free.length ? '</label>' : '</span>'}<span class="ws-muted ws-small">${list.length}</span></div>
        ${s.problem ? T`<div class="ws-callout warn">Its conversations could not be read: ${esc(s.problem)}</div>` : ''}
        ${!s.problem && !list.length ? T`<p class="ws-muted ws-small">${L.query.trim() ? tr('Nothing found.') : tr('No conversations.')}</p>` : ''}
        <ul class="ws-list">${show.map(row).join('')}</ul>
        ${show.length < list.length ? T`<button class="ws-btn sm" type="button" data-w="local-more" data-id="${esc(s.profileId)}">Show all ${list.length}</button>` : ''}
        ${s.more && show.length === list.length ? T`<p class="ws-muted ws-small">Older ones are not listed.</p>` : ''}
      </div>`;
    })
    .join('');
}

function resultHtml(r) {
  if (!r) return '';
  return T`<div class="ws-callout ${r.failed.length ? 'warn' : ''}" id="ws-local-result" role="status">${r.imported} conversation(s) imported.${r.empty ? T` ${r.empty} without any text skipped.` : ''}${r.last ? T` <button class="ws-link" type="button" data-w="open" data-id="${esc(r.last)}">${r.imported === 1 ? tr('Open it') : tr('Open the newest')}</button>` : ''}${r.failed.length ? T`<div>Not imported:</div><ul>${r.failed.map((f) => `<li>${esc(f.title)}: ${esc(f.message)}</li>`).join('')}</ul>` : ''}</div>`;
}

export function localHtml(L, h) {
  return T`<section class="ws-section"><div class="ws-section-h"><h2>From this PC</h2></div>
    <p>Copy conversations that Codex, Claude Code, Antigravity and opencode keep on this PC. The originals are only read, never changed.</p>
    <ul class="ws-small">
      <li>If the folder of a conversation is still there, your next message continues it there in agent mode, in a new session. The agent then reads the earlier conversation again, which counts toward your plan.</li>
      <li>Only the text is copied: no commands, file changes or images. Paired phones can see the copies, as with every conversation here.</li>
    </ul>
    ${L.sources?.length ? T`<div class="ws-local-find"><input class="ws-input" type="search" id="ws-local-search" placeholder="Search by title or folder" aria-label="Search by title or folder" value="${esc(L.query)}" autocomplete="off"></div>` : ''}
    <div id="ws-local-list">${localListHtml(L, h)}</div>
    ${L.sources?.some((s) => s.conversations.length) ? `<div class="ws-local-bar" id="ws-local-bar">${localBarHtml(L)}</div>` : ''}
    ${resultHtml(L.result)}
  </section>`;
}
