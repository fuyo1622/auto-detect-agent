// The pages about other computers: the list and pairing, what runs everywhere, and moving a conversation. Only HTML
// from data here; state and actions are in main.js.
import { MAX_FILES, refusal, sizeText } from './files.js';
import { esc } from './markdown.js';
import { fromPC, LOCALE, T, tr } from '../i18n/index.js';

export const STATUS = {
  online: { label: tr('Online'), cls: 'live' },
  connecting: { label: tr('Connecting…'), cls: 'connecting' },
  offline: { label: tr('Offline'), cls: 'offline' },
  unauthorized: { label: tr('Access was removed'), cls: 'offline' },
  incompatible: { label: tr('Needs an update'), cls: 'offline' },
  identity_changed: { label: tr('Not the same computer'), cls: 'offline' },
};

const when = (t) => (t ? new Date(t).toLocaleString(LOCALE, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : tr('never'));

function platformName(p) {
  if (!p) return tr('unknown');
  const [os, release = ''] = String(p).split(' ');
  const name = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' }[os] ?? os;
  return os === 'win32' && Number(release.split('.')[2]) >= 22000 ? `Windows 11 (${release})` : `${name} ${release}`;
}

function dot(status) {
  return `<span class="ws-conn ${STATUS[status]?.cls ?? ''}" aria-hidden="true"></span>`;
}

const print = (f) => `<code class="ws-print">${esc(f)}</code>`;

/**
 * @param o hosts, admin, info {fingerprint}, devices, pairing (a code being shown), audit, dryRun
 */
export function hostsHtml(o) {
  const local = o.hosts.find((h) => h.type === 'local');
  const remotes = o.hosts.filter((h) => h.type === 'remote');
  return T`
    <p class="ws-muted">Work on another computer from here. Each computer keeps its own agents, logins, projects and conversations: this one only shows them and passes on what you do. A task there goes on when this computer disconnects.</p>
    <section class="ws-section"><div class="ws-section-h"><h2>Other computers</h2><span class="ws-grow"></span>${o.admin ? T`<button class="ws-btn primary sm" data-w="host-add">Add a computer</button>` : ''}</div>
      ${remotes.map((h) => hostCard(h, o.admin)).join('') || T`<p class="ws-muted">None yet.${o.admin ? tr(' Install Agent Monitor on the other computer, open Computers there and choose “Show a code”.') : ''}</p>`}
    </section>
    ${o.admin && local ? localHtml(local, o) : ''}`;
}

function hostCard(h, admin) {
  const s = STATUS[h.status] ?? STATUS.offline;
  const v = h.overview;
  const agents = (v?.agents ?? []).filter((a) => a.installed);
  const live = v?.sessions?.length ?? 0;
  const next = h.status === 'offline' && h.nextRetryAt ? T` Next try ${new Date(h.nextRetryAt).toLocaleTimeString(LOCALE, { hour: '2-digit', minute: '2-digit', second: '2-digit' })}.` : '';
  const stale = h.status !== 'online' && v ? T` <span class="ws-muted ws-small">(as of ${when(v.at)})</span>` : '';
  return T`<article class="ws-card" data-host="${esc(h.id)}">
    <header class="ws-card-h">${dot(h.status)}<strong>${esc(h.displayName)}</strong><span class="ws-tag ${h.status === 'online' ? '' : 'bad'}">${s.label}</span></header>
    ${h.problem && h.status !== 'online' ? `<p class="ws-small ws-bad" role="status">${esc(fromPC(h.problem))}${next}</p>` : ''}
    <dl class="ws-dl">
      <dt>System</dt><dd>${esc(platformName(h.platform))}</dd>
      <dt>Agent Monitor</dt><dd>${esc(h.appVersion ?? tr('unknown'))}</dd>
      <dt>Address</dt><dd><code>${esc(h.endpoint)}</code></dd>
      <dt>Last seen</dt><dd>${h.status === 'online' ? tr('now') : when(h.lastSeenAt)}</dd>
      <dt>Agents</dt><dd>${agents.length ? agents.map((a) => `${esc(a.name)}${a.version ? ` ${esc(a.version)}` : ''}${a.signedIn === false ? tr(' (not signed in)') : ''}`).join(', ') + stale : v ? tr('none found') : '—'}</dd>
      <dt>Sessions</dt><dd>${v ? T`${live} outside the workspace${stale}` : '—'}</dd>
    </dl>
    <details class="ws-limits"><summary>Fingerprint</summary>${print(h.fingerprint ?? '')}</details>
    <div class="ws-card-actions">
      <button class="ws-btn sm primary" data-w="host-open" data-id="${esc(h.id)}" ${h.status === 'online' ? '' : 'disabled'}>Work on it</button>
      ${h.status === 'online' ? '' : T`<button class="ws-btn sm" data-w="host-reconnect" data-id="${esc(h.id)}">Reconnect now</button>`}
      ${admin ? T`<button class="ws-btn sm" data-w="host-test" data-id="${esc(h.id)}">Test connection</button>
      ${['unauthorized', 'identity_changed'].includes(h.status) ? T`<button class="ws-btn sm" data-w="host-add" data-endpoint="${esc(h.endpoint)}">Pair again</button>` : ''}
      <button class="ws-btn sm" data-w="host-rename" data-id="${esc(h.id)}">Rename</button>
      <button class="ws-btn sm danger" data-w="host-remove" data-id="${esc(h.id)}">Remove</button>` : ''}
    </div>
  </article>`;
}

function localHtml(local, o) {
  const desktops = (o.devices ?? []).filter((d) => d.kind === 'desktop');
  const phones = (o.devices ?? []).filter((d) => d.kind !== 'desktop');
  const p = o.pairing;
  const code = p ? `${p.code.slice(0, 3)} ${p.code.slice(3)}` : '';
  return T`<section class="ws-section"><div class="ws-section-h"><h2>This computer</h2></div>
      <article class="ws-card"><header class="ws-card-h">${dot('online')}<strong>${esc(local.displayName)}</strong><button class="ws-btn sm" data-w="host-rename" data-id="${esc(local.id)}">Rename</button></header>
        <p class="ws-small">To let another computer work on this one, show a code here and enter it there under Computers → Add a computer. It can then use the agents and folders this computer already has. It can’t change logins, keys, budgets or settings, and it can’t reach the computers this one is paired with.</p>
        ${p
          ? T`<div class="ws-callout"><dl class="ws-dl">
              <dt>Address</dt><dd>${p.url ? `<code>${esc(p.url)}</code>` : T`<span class="ws-bad">Not on yet. Turn on the phone address in Monitor → Phone setup first: it needs Tailscale on both computers.</span>`}</dd>
              <dt>Code</dt><dd><strong class="ws-code-big">${esc(code)}</strong> <span class="ws-muted ws-small">works once, until ${new Date(p.expiresAt).toLocaleTimeString(LOCALE, { hour: '2-digit', minute: '2-digit' })}</span></dd>
              <dt>Fingerprint</dt><dd>${print(o.info?.fingerprint ?? tr('not available'))}<div class="ws-muted ws-small">The other computer shows this too before it connects. If it differs, stop there.</div></dd>
            </dl></div>`
          : ''}
        <div class="ws-card-actions"><button class="ws-btn sm" data-w="host-code">${p ? tr('New code') : tr('Show a code')}</button></div>
      </article>
      <h3 class="ws-h3">Computers that may work on this one</h3>
      ${desktops.length ? `<table class="ws-table"><tbody>${desktops.map((d) => T`<tr><td><strong>${esc(d.name)}</strong><div class="ws-muted ws-small">Last seen ${when(d.lastSeenAt)}</div><label class="ws-check"><input type="checkbox" data-w-change="device-folders" data-id="${esc(d.id)}" ${d.folders ? 'checked' : ''}> May add folders of this computer</label></td><td class="ws-td-btn"><button class="ws-btn sm danger" data-w="device-remove" data-id="${esc(d.id)}" data-name="${esc(d.name)}">Remove access</button></td></tr>`).join('')}</tbody></table>` : T`<p class="ws-muted ws-small">None.</p>`}
      ${phones.length ? T`<h3 class="ws-h3">Phones that may use the other computers through this one</h3>
        ${phones.map((d) => `<label class="ws-check"><input type="checkbox" data-w-change="device-hosts" data-id="${esc(d.id)}" ${d.hosts ? 'checked' : ''}> ${esc(d.name)}</label>`).join('')}` : ''}
      <details class="ws-limits" data-w-toggle="audit"><summary>What other devices did here</summary>${auditHtml(o.audit)}</details>
    </section>`;
}

function auditHtml(entries) {
  if (!entries) return T`<p class="ws-muted ws-small">Loading…</p>`;
  if (!entries.length) return T`<p class="ws-muted ws-small">Nothing yet.</p>`;
  return T`<div class="ws-scroll-x"><table class="ws-table"><thead><tr><th>When</th><th>Who</th><th>What</th><th>Result</th></tr></thead><tbody>${entries
    .map((e) => `<tr><td>${when(e.at)}</td><td>${esc(e.actorName)}</td><td>${esc(fromPC(e.action))}</td><td>${esc(fromPC(e.outcome))}</td></tr>`)
    .join('')}</tbody></table></div>`;
}

export function addHostModal(m) {
  if (!m.probe) {
    return T`<h2 id="ws-modal-title">Add a computer</h2>
      <p class="ws-small">On the other computer, open Agent Monitor → Computers → <strong>Show a code</strong>. Enter what it shows.</p>
      <form class="ws-form" data-w-form="host-probe">
        <label class="ws-label" for="ha-endpoint">Address</label>
        <input id="ha-endpoint" name="endpoint" class="ws-input" required autocomplete="off" spellcheck="false" placeholder="https://home-desktop.example-tailnet.ts.net" value="${esc(m.endpoint ?? '')}" ${m.endpoint ? '' : 'autofocus'}>
        <label class="ws-label" for="ha-code">Code</label>
        <input id="ha-code" name="code" class="ws-input ws-code-input" required inputmode="numeric" autocomplete="off" maxlength="7" placeholder="000 000" value="${esc(m.code ?? '')}" ${m.endpoint ? 'autofocus' : ''}>
        ${m.error ? `<p class="ws-error" role="alert">${esc(m.error)}</p>` : ''}
        <div class="ws-modal-actions"><button type="button" class="ws-btn" data-w="modal-close">Cancel</button><button type="submit" class="ws-btn primary">Next</button></div>
      </form>`;
  }
  const p = m.probe;
  return T`<h2 id="ws-modal-title">Is this the right computer?</h2>
    <form class="ws-form" data-w-form="host-pair">
      <dl class="ws-dl"><dt>Name</dt><dd><strong>${esc(p.name)}</strong></dd><dt>Address</dt><dd><code>${esc(p.endpoint)}</code></dd><dt>Agent Monitor</dt><dd>${esc(p.version)}</dd><dt>Fingerprint</dt><dd>${print(p.fingerprint)}</dd></dl>
      ${p.keyChanged ? T`<div class="ws-callout warn">This computer has a new key since you paired it. That is normal after Agent Monitor was installed again there. If it was not, stop here.</div>` : ''}
      ${p.known ? T`<p class="ws-small">It is already set up here: going on renews its access.</p>` : ''}
      <label class="ws-check"><input type="checkbox" name="same" required> The other computer shows the same fingerprint.</label>
      <label class="ws-label" for="ha-name">Name it here</label>
      <input id="ha-name" name="name" class="ws-input" maxlength="60" value="${esc(p.knownName ?? p.name)}">
      ${m.error ? `<p class="ws-error" role="alert">${esc(m.error)}</p>` : ''}
      <div class="ws-modal-actions"><button type="button" class="ws-btn" data-w="host-back">Back</button><button type="submit" class="ws-btn primary">Connect</button></div>
    </form>`;
}

/** Everything that runs, on every computer. Workspace replies can be opened; other sessions are only shown. */
export function activeHtml(rows) {
  if (!rows.length) return T`<p class="ws-muted">Nothing is running on any computer that can be reached.</p>`;
  return T`<p class="ws-muted">“Workspace” replies were started here and can be opened, stopped and approved. The others were started in a terminal or an app on that computer: they are shown, not controlled.</p>
    <div class="ws-scroll-x"><table class="ws-table ws-active"><thead><tr><th>Computer</th><th>Session</th><th>State</th><th></th></tr></thead><tbody>${rows
      .map(
        (r) => `<tr>
        <td><span class="ws-tag host">${esc(r.host)}</span></td>
        <td><strong>${esc(r.title)}</strong><div class="ws-muted ws-small">${r.managed ? tr('Workspace') : tr('Terminal or app')}${r.agent ? ` · ${esc(r.agent)}` : ''}${r.folder ? ` · ${esc(r.folder)}` : ''}</div></td>
        <td>${r.waiting ? T`<span class="ws-dot wait"></span> ` : r.managed ? T`<span class="ws-dot run"></span> ` : ''}${esc(r.state)}${r.stale ? T` <span class="ws-muted ws-small">(host offline)</span>` : ''}</td>
        <td class="ws-td-btn">${r.managed ? T`<button class="ws-btn sm ${r.waiting ? 'primary' : ''}" data-w="open" data-id="${esc(r.id)}" data-host="${esc(r.key)}">Open</button>` : r.key === '' ? T`<button class="ws-btn sm" data-w="monitor">Monitor</button>` : ''}</td></tr>`,
      )
      .join('')}</tbody></table></div>`;
}

/** Why a file can't go along, or undefined. */
export const cantMove = (m, f) => (!m.dest?.files ? tr('Update Agent Monitor there first') : refusal(m.dest.profiles.find((x) => x.id === m.profileId), { name: f.name, type: f.mime, size: f.size }));

/** The files that go along: those the user ticked, or at first the newest ones the profile there takes. */
export function moveFiles(m) {
  const can = (m.preview?.files ?? []).filter((f) => !cantMove(m, f));
  return (m.picked ? can.filter((f) => m.picked.has(f.id)) : can).slice(0, MAX_FILES);
}

function moveFilesHtml(m) {
  const files = m.preview.files ?? [];
  if (!files.length || !m.dest) return '';
  const on = new Set(moveFiles(m).map((f) => f.id));
  return T`<div class="ws-field"><span class="ws-label">Files that go along (at most ${MAX_FILES})</span>
    <div class="ws-move-files">${files.map((f) => {
      const no = cantMove(m, f);
      return `<label class="ws-check ${no ? 'disabled' : ''}"><input type="checkbox" data-w-change="mv-file" data-id="${esc(f.id)}" ${on.has(f.id) ? 'checked' : ''} ${no ? 'disabled' : ''}> <span>${esc(f.name)} <span class="ws-muted ws-small">${esc(sizeText(f.size))}${no ? ` · ${esc(no)}` : ''}</span></span></label>`;
    }).join('')}</div></div>`;
}

/** Moving a conversation: m.hosts, m.to, m.dest {profiles, folders}, m.mode, m.profileId, m.folder, m.preview */
export function moveModal(m, from) {
  const dest = m.dest;
  const p = dest?.profiles.find((x) => x.id === m.profileId);
  const pv = m.preview;
  const files = pv ? moveFiles(m).length : 0;
  return T`<h2 id="ws-modal-title">Move to another computer</h2>
    <p class="ws-small">This starts a new conversation there with what you see below. The one on ${esc(from)} stays as it is.</p>
    <div class="ws-field"><label class="ws-label" for="mv-host">Computer</label>
      <select id="mv-host" class="ws-select" data-w-change="mv-host">${m.hosts.map((h) => `<option value="${esc(h.key)}" ${h.key === m.to ? 'selected' : ''}>${esc(h.name)}</option>`).join('')}</select></div>
    ${!dest ? `<p class="ws-muted">${m.error ? esc(m.error) : tr('Asking what it has…')}</p>` : T`
      <div class="ws-field"><label class="ws-label" for="mv-profile">Who answers there</label>
        <select id="mv-profile" class="ws-select" data-w-change="mv-profile">${dest.profiles.map((x) => `<option value="${esc(x.id)}" ${x.id === m.profileId ? 'selected' : ''}>${esc(x.displayName)} · ${esc(fromPC(x.billingLabel))}</option>`).join('')}</select></div>
      <div class="ws-field"><span class="ws-label">Mode</span><div class="ws-seg" role="radiogroup">
        <label class="${m.mode === 'chat' ? 'on' : ''}"><input type="radio" name="mv-mode" value="chat" ${m.mode === 'chat' ? 'checked' : ''} data-w-change="mv-mode"> Chat</label>
        <label class="${m.mode === 'agent' ? 'on' : ''} ${p?.capabilities?.agent ? '' : 'disabled'}"><input type="radio" name="mv-mode" value="agent" ${m.mode === 'agent' ? 'checked' : ''} ${p?.capabilities?.agent ? '' : 'disabled'} data-w-change="mv-mode"> Agent</label></div></div>
      ${m.mode === 'agent' ? T`<div class="ws-field"><label class="ws-label" for="mv-folder">Folder there</label>
        <select id="mv-folder" class="ws-select" data-w-change="mv-folder"><option value="">Choose a folder…</option>${dest.folders.map((d) => `<option value="${esc(d.path)}" ${d.path === m.folder ? 'selected' : ''}>${esc(d.name)} — ${esc(d.path)}</option>`).join('')}</select>
        ${m.admin ? T`<input id="mv-path" class="ws-input" placeholder="Or type a folder path on that computer" value="${esc(m.path ?? '')}"><p class="ws-muted ws-small">A folder it doesn’t know yet works once it is allowed there: Computers → May add folders.</p>` : ''}</div>` : ''}`}
    ${!pv ? T`<p class="ws-muted">Preparing the text…</p>` : T`
      <div class="ws-field"><span class="ws-label">What it gets</span><div class="ws-seg" role="radiogroup">${pv.strategies.map((s) => `<label class="${pv.strategy === s ? 'on' : ''}"><input type="radio" name="mv-strategy" value="${esc(s)}" ${pv.strategy === s ? 'checked' : ''} data-w-change="mv-strategy"> ${s === 'replay' ? tr('Recent conversation') : tr('Checkpoint summary')}</label>`).join('')}</div></div>
      <ul class="ws-warnings">${pv.warnings.map((w) => `<li>${esc(fromPC(w))}</li>`).join('')}</ul>
      ${pv.pins.length ? T`<p class="ws-small">Pinned requirements that go along: ${pv.pins.map((x) => `“${esc(x)}”`).join(', ')}</p>` : ''}
      ${moveFilesHtml(m)}
      <label class="ws-label" for="mv-text">Exactly this text goes to the other computer (you can edit it)</label>
      <textarea id="mv-text" class="ws-textarea" rows="10">${esc(m.text ?? pv.text)}</textarea>
      <label class="ws-check"><input type="checkbox" id="mv-consent"> I want to send this text${files ? (files === 1 ? tr(' and 1 file') : T` and ${files} files`) : ''} to ${esc(m.hosts.find((h) => h.key === m.to)?.name ?? tr('that computer'))}${p ? T` and, with my next message there, to ${esc(p.displayName)}` : ''}.</label>`}
    <div class="ws-modal-actions"><button class="ws-btn" data-w="modal-close">Cancel</button><button class="ws-btn primary" data-w="move-go" ${dest && pv ? '' : 'disabled'}>Move</button></div>`;
}
