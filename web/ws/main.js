// The AI workspace: conversations with Codex, Claude Code and API providers, in chat or agent mode.
// Plain modules, no framework. Everything shown comes from the PC; nothing here talks to a provider directly.
import { api, ApiError, blobUrl, download, LiveStream, token, upload } from './api.js';
import { esc, renderMarkdown } from './markdown.js';

const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];
const store = {
  get(k, d = null) {
    try {
      const v = localStorage.getItem(k);
      return v === null ? d : v;
    } catch {
      return d;
    }
  },
  set(k, v) {
    try {
      if (v === null || v === undefined || v === '') localStorage.removeItem(k);
      else localStorage.setItem(k, v);
    } catch {
      /* private mode */
    }
  },
};

const W = {
  ready: false,
  admin: false,
  boot: null,
  view: store.get('ws.view', 'chat'),
  list: [],
  query: '',
  project: '',
  archived: false,
  current: null,
  conv: null,
  runs: [],
  statuses: new Map(),
  models: new Map(),
  folders: [],
  panel: store.get('ws.panel', 'session'),
  panelOpen: store.get('ws.panelOpen', matchMedia('(min-width: 1200px)').matches ? '1' : '') === '1',
  diff: null,
  usage: null,
  log: [],
  logOpen: false,
  drawer: false,
  modal: null,
  attachments: [],
  stick: true,
  conn: 'connecting',
  newForm: { profileId: '', mode: 'chat', folder: '', model: '' },
  importResult: null,
};

const ICON = {
  plus: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
  menu: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M4 7h16M4 12h16M4 17h16"/></svg>',
  panel: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/></svg>',
  dots: '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>',
  clip: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21 11-8.5 8.5a5 5 0 0 1-7-7L14 4a3.5 3.5 0 0 1 5 5l-8.5 8.5a2 2 0 0 1-3-3L15 7"/></svg>',
  close: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>',
  down: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M6 13l6 6 6-6"/></svg>',
};
const LOGO = { codex: 'X', 'claude-code': 'C', 'openai-api': 'O', 'anthropic-api': 'A' };
const PROVIDER_NAME = { codex: 'Codex', 'claude-code': 'Claude Code', 'openai-api': 'OpenAI API', 'anthropic-api': 'Anthropic API' };
const OFFICIAL_APPS = [
  { name: 'ChatGPT', url: 'https://chatgpt.com/', note: 'OpenAI’s web app, with your ChatGPT history and memory.' },
  { name: 'Claude', url: 'https://claude.ai/', note: 'Anthropic’s web app, with your claude.ai projects and history.' },
  { name: 'Codex (cloud)', url: 'https://chatgpt.com/codex', note: 'Codex tasks that run in OpenAI’s cloud.' },
  { name: 'Gemini', url: 'https://gemini.google.com/', note: 'Google’s web app (no workspace integration yet).' },
];

// ------------------------------------------------------------------ helpers

function ago(t) {
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 60) return 'now';
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)}d`;
  return new Date(t).toLocaleDateString();
}
function clock(t) {
  const d = new Date(t);
  const today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}
function num(n) {
  return n == null ? '—' : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}k` : String(n);
}
function usd(n) {
  return n == null ? '—' : n < 0.01 && n > 0 ? '<$0.01' : `$${n.toFixed(2)}`;
}
function logo(pid) {
  return `<span class="ws-logo p-${esc(pid)}" aria-hidden="true">${LOGO[pid] ?? '?'}</span>`;
}
function profileById(id) {
  return W.boot?.profiles.find((p) => p.id === id);
}
function runOf(cid) {
  return W.runs.find((r) => r.conversationId === cid);
}
function isMobile() {
  return matchMedia('(max-width: 899px)').matches;
}

let toastTimer;
function toast(text, kind = 'ok') {
  const el = $('#ws-toast');
  el.innerHTML = `<div class="ws-toast ${kind}" role="status">${esc(text)}</div>`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.innerHTML = ''), kind === 'error' ? 6000 : 3000);
}
function fail(e) {
  toast(e instanceof ApiError || e instanceof Error ? e.message : String(e), 'error');
}
function announce(text) {
  const el = $('#ws-live');
  if (el) el.textContent = text;
}

// ------------------------------------------------------------------ boot and data

async function boot() {
  try {
    W.boot = await api('/api/ws/bootstrap');
  } catch (e) {
    if (e.status === 401 || (e.status === 0 && !token())) return showMonitor();
    if (e.status === 404) return showMonitor(); // this PC runs without the workspace
    $('#ws-main').innerHTML = `<div class="ws-empty"><h2>Can’t reach the PC</h2><p>${esc(e.message)}</p><button class="ws-btn" data-w="reload">Try again</button></div>`;
    setTimeout(boot, 5000);
    return;
  }
  W.admin = W.boot.admin;
  W.runs = W.boot.runs;
  W.ready = true;
  document.body.classList.toggle('ws-phone', !W.admin);
  applyTheme();
  live.start(W.boot.epoch, W.boot.seq);
  await loadList();
  const hashConv = takeHash();
  if (!hashConv && W.view === 'chat') {
    const last = store.get('ws.current');
    if (last && W.list.some((c) => c.id === last)) await openConv(last, false);
  }
  render();
  void loadStatuses();
  void loadFolders();
}

async function loadList() {
  const q = new URLSearchParams();
  if (W.query) q.set('q', W.query);
  if (W.project) q.set('projectId', W.project);
  if (W.archived) q.set('archived', '1');
  const r = await api(`/api/ws/conversations?${q}`);
  W.list = r.conversations;
  W.runs = r.runs;
}

async function loadStatuses(force = false) {
  try {
    const r = await api(`/api/ws/profiles${force ? '?refresh=1' : ''}`);
    for (const p of r.profiles) W.statuses.set(p.id, p.status);
    W.boot.profiles = r.profiles.map(({ status, ...p }) => p);
    renderMainSoft();
    if (W.panelOpen && W.panel === 'session') renderPanel();
  } catch {
    /* shown where needed */
  }
}

async function loadFolders() {
  try {
    const r = await api('/api/ws/projects');
    W.boot.projects = r.projects;
    W.folders = r.folders;
  } catch {
    W.folders = [];
  }
}

async function loadModels(profileId) {
  if (!profileId || W.models.has(profileId)) return W.models.get(profileId) ?? [];
  W.models.set(profileId, []);
  try {
    const r = await api(`/api/ws/profiles/${profileId}/models`);
    W.models.set(profileId, r.models ?? []);
  } catch {
    W.models.delete(profileId);
  }
  renderMainSoft();
  return W.models.get(profileId) ?? [];
}

async function openConv(id, push = true) {
  W.view = 'chat';
  store.set('ws.view', 'chat');
  W.current = id;
  W.diff = null;
  W.attachments = [];
  W.stick = true;
  store.set('ws.current', id);
  W.drawer = false;
  try {
    W.conv = await api(`/api/ws/conversations/${id}`);
  } catch (e) {
    W.conv = null;
    W.current = null;
    store.set('ws.current', null);
    if (push) fail(e);
  }
  if (W.conv) void loadModels(W.conv.conversation.activeProfileId);
  render();
  scrollToEnd(true);
  if (W.panelOpen && W.panel === 'changes') void loadDiff();
  if (!isMobile()) $('#ws-input')?.focus();
}

function newConversation() {
  W.view = 'chat';
  W.current = null;
  W.conv = null;
  W.attachments = [];
  store.set('ws.current', null);
  W.drawer = false;
  const def = defaultProfile();
  if (!W.newForm.profileId || !profileById(W.newForm.profileId)) W.newForm.profileId = def?.id ?? '';
  render();
  void loadModels(W.newForm.profileId);
  $('#ws-input')?.focus();
}

function defaultProfile() {
  const usable = (W.boot?.profiles ?? []).filter((p) => p.enabled && (!p.metered || p.settings.apiEnabled));
  return usable.find((p) => p.isDefault && p.providerId === 'codex') ?? usable.find((p) => p.isDefault) ?? usable[0];
}

// ------------------------------------------------------------------ live events

const live = new LiveStream({
  onEvent: (e) => onEvent(e),
  onReset: () => void resync(),
  onState: (s) => {
    W.conn = s;
    const el = $('#ws-conn');
    if (el) {
      el.className = `ws-conn ${s}`;
      el.title = s === 'live' ? 'Live' : s === 'connecting' ? 'Connecting…' : 'Offline: retrying';
    }
    if (s === 'unauthorized') showMonitor();
  },
});

async function resync() {
  if (!W.ready) return;
  try {
    W.boot = { ...W.boot, ...(await api('/api/ws/bootstrap')) };
    await loadList();
    if (W.current) W.conv = await api(`/api/ws/conversations/${W.current}`);
  } catch {
    /* the stream retries */
  }
  render();
}

let frame = 0;
const dirtyBlocks = new Set();
function scheduleBlocks() {
  if (frame) return;
  frame = requestAnimationFrame(() => {
    frame = 0;
    for (const key of dirtyBlocks) renderBlockInPlace(key);
    dirtyBlocks.clear();
    afterContent();
  });
}

function onEvent(e) {
  W.log.push(e);
  if (W.log.length > 400) W.log.splice(0, W.log.length - 400);
  if (W.logOpen) renderLog();
  const mine = W.conv && e.conversationId === W.conv.conversation.id;
  switch (e.type) {
    case 'conversation.updated': {
      const i = W.list.findIndex((c) => c.id === e.conversationId);
      if (e.conversation) {
        if (i >= 0) W.list[i] = e.conversation;
        else if (!W.query && !W.archived && (!W.project || W.project === e.conversation.projectId)) W.list.unshift(e.conversation);
        W.list.sort((a, b) => b.pinned - a.pinned || b.updatedAt - a.updatedAt);
      }
      if (mine && e.conversation) {
        const profileChanged = W.conv.conversation.activeProfileId !== e.conversation.activeProfileId;
        W.conv.conversation = e.conversation;
        if (profileChanged) void loadModels(e.conversation.activeProfileId);
        renderHeaderOnly();
        renderComposerBar();
      }
      renderSide();
      break;
    }
    case 'conversation.deleted':
      W.list = W.list.filter((c) => c.id !== e.conversationId);
      if (W.current === e.conversationId) newConversation();
      renderSide();
      break;
    case 'message.created':
      if (mine && !W.conv.messages.some((m) => m.id === e.message.id)) {
        W.conv.messages.push(e.message);
        appendMessage(e.message);
      }
      break;
    case 'message.updated':
      if (mine) {
        const i = W.conv.messages.findIndex((m) => m.id === e.message.id);
        if (i >= 0) W.conv.messages[i] = e.message;
        else W.conv.messages.push(e.message);
        renderMessageInPlace(e.message);
        if (e.message.status !== 'streaming' && e.message.role === 'assistant') announce('Reply finished.');
      }
      break;
    case 'block.added':
      if (mine) {
        const m = W.conv.messages.find((x) => x.id === e.messageId);
        if (m) {
          m.content[e.index] = e.block;
          renderMessageInPlace(m);
        }
      }
      break;
    case 'message.delta':
      if (mine) {
        const m = W.conv.messages.find((x) => x.id === e.messageId);
        const b = m?.content[e.index];
        if (b?.type === 'text') {
          b.text += e.text;
          dirtyBlocks.add(`${m.id}:${e.index}`);
          scheduleBlocks();
        } else if (m) void refreshConv();
      }
      break;
    case 'tool.output':
      if (mine) {
        const m = W.conv.messages.find((x) => x.id === e.messageId);
        const b = m?.content[e.index];
        if (b?.type === 'tool_call') {
          b.output = (b.output ?? '') + e.delta;
          const pre = $(`[data-mid="${m.id}"] [data-bi="${e.index}"] .ws-tool-out`);
          if (pre) {
            pre.textContent = b.output.slice(-20000);
            pre.hidden = false;
            pre.scrollTop = pre.scrollHeight;
          }
          afterContent();
        }
      }
      break;
    case 'runs.updated':
      W.runs = e.runs;
      renderSide();
      if (W.conv) {
        W.conv.running = !!runOf(W.conv.conversation.id);
        renderComposerBar();
      }
      break;
    case 'checkpoint.updated':
      if (mine) {
        void api(`/api/ws/conversations/${W.current}`).then((r) => {
          if (W.conv?.conversation.id !== r.conversation.id) return;
          W.conv.task = r.task;
          W.conv.checkpoint = r.checkpoint;
          W.conv.sessions = r.sessions;
          if (W.panelOpen && (W.panel === 'task' || W.panel === 'changes')) {
            if (W.panel === 'changes') W.diff = null;
            renderPanel();
          }
        });
      }
      break;
    case 'diff.updated':
      if (mine) {
        W.liveDiff = e.diff;
        if (W.panelOpen && W.panel === 'changes') void loadDiff();
      }
      break;
    case 'profiles.updated':
      void loadStatuses();
      W.models.clear();
      break;
    case 'programs.updated': {
      const before = new Map((W.boot.programs ?? []).map((p) => [p.id, p.update?.state]));
      W.boot.programs = e.programs;
      for (const p of e.programs) {
        if (before.get(p.id) !== 'running' || p.update?.state === 'running') continue;
        toast(p.update.message, p.update.state === 'failed' ? 'warn' : 'ok');
      }
      renderSide();
      if (W.view === 'accounts') renderMain();
      break;
    }
    case 'models.updated': {
      for (const p of W.boot.profiles ?? []) if (p.providerId === e.providerId) W.models.delete(p.id);
      const id = W.conv ? W.conv.conversation.activeProfileId : W.newForm.profileId;
      if (profileById(id)?.providerId === e.providerId) void loadModels(id);
      void loadStatuses();
      break;
    }
    case 'projects.updated':
      void loadFolders().then(() => {
        renderSide();
        if (W.view === 'accounts') renderMain();
      });
      break;
    case 'usage.updated':
    case 'rate_limits.updated':
      if (W.view === 'usage' || (W.panelOpen && W.panel === 'usage')) void loadUsage();
      break;
    case 'usage.warning':
      toast(e.message, 'warn');
      break;
    case 'conversations.imported':
      void loadList().then(renderSide);
      break;
  }
}

let refreshing = false;
async function refreshConv() {
  if (refreshing || !W.current) return;
  refreshing = true;
  try {
    W.conv = await api(`/api/ws/conversations/${W.current}`);
    renderMessages();
  } finally {
    refreshing = false;
  }
}

// ------------------------------------------------------------------ rendering: shell

function render() {
  if (!W.ready) return;
  document.body.classList.toggle('ws-drawer', W.drawer);
  document.body.classList.toggle('ws-panel-open', W.panelOpen && W.view === 'chat' && !!W.conv);
  renderSide();
  renderMain();
  renderPanel();
  renderModal();
  renderLog();
}

/** Re-renders the main area only where it can't disturb typing. */
function renderMainSoft() {
  if (!W.ready) return;
  const typing = document.activeElement && ['TEXTAREA', 'INPUT', 'SELECT'].includes(document.activeElement.tagName);
  if (W.view === 'accounts' && !typing) renderMain();
  else if (W.view === 'chat') {
    if (W.conv) {
      renderHeaderOnly();
      renderComposerBar();
    } else if (!typing) renderMain();
  }
}

function renderSide() {
  const el = $('#ws-side');
  if (!el || !W.ready) return;
  const runs = new Map(W.runs.map((r) => [r.conversationId, r]));
  const item = (c) => {
    const r = runs.get(c.id);
    const p = profileById(c.activeProfileId);
    const sub = [p ? p.displayName : 'No profile', c.mode === 'agent' ? 'Agent' : null, c.source.startsWith('import:') ? 'Imported' : null].filter(Boolean).join(' · ');
    return `<li><button class="ws-conv ${c.id === W.current && W.view === 'chat' ? 'on' : ''}" data-w="open" data-id="${c.id}" ${c.id === W.current ? 'aria-current="true"' : ''}>
      <span class="ws-conv-title">${c.pinned ? '<span class="ws-pin" aria-label="Pinned">•</span>' : ''}${esc(c.title)}</span>
      <span class="ws-conv-sub">${r ? `<span class="ws-dot ${r.waiting ? 'wait' : 'run'}"></span>${r.waiting ? 'Needs approval' : 'Working…'}` : esc(sub)}<span class="ws-conv-time">${ago(c.updatedAt)}</span></span>
    </button></li>`;
  };
  const active = W.list.filter((c) => runs.has(c.id));
  const pinned = W.list.filter((c) => c.pinned && !runs.has(c.id));
  const rest = W.list.filter((c) => !c.pinned && !runs.has(c.id));
  const projects = W.boot.projects ?? [];
  const section = (title, list) => (list.length ? `<h3 class="ws-side-h">${title}</h3><ul class="ws-list">${list.map(item).join('')}</ul>` : '');
  el.innerHTML = `
    <div class="ws-side-top">
      <span class="ws-brand"><span id="ws-conn" class="ws-conn ${W.conn}" title="${W.conn}"></span>Workspace</span>
      <button class="ws-btn primary sm" data-w="new" title="New conversation (Alt+N)">${ICON.plus}<span>New</span></button>
      <button class="ws-icon-btn ws-mobile-only" data-w="drawer-close" aria-label="Close menu">${ICON.close}</button>
    </div>
    <div class="ws-search"><input id="ws-search" type="search" placeholder="Search (Ctrl+K)" value="${esc(W.query)}" aria-label="Search conversations" autocomplete="off"></div>
    ${projects.length ? `<div class="ws-chips" role="group" aria-label="Project filter">
      <button class="ws-chip ${!W.project ? 'on' : ''}" data-w="project" data-id="">All</button>
      ${projects.map((p) => `<button class="ws-chip ${W.project === p.id ? 'on' : ''}" data-w="project" data-id="${p.id}" title="${esc(p.path)}">${esc(p.name)}</button>`).join('')}
    </div>` : ''}
    <div class="ws-side-scroll">
      ${section('Active', active)}
      ${section('Pinned', pinned)}
      ${section(W.archived ? 'Archived' : W.query ? 'Results' : 'Recent', rest)}
      ${!W.list.length ? `<p class="ws-muted ws-pad">${W.query ? 'Nothing matches.' : W.archived ? 'No archived conversations.' : 'No conversations yet.'}</p>` : ''}
      <button class="ws-link ws-pad" data-w="archived">${W.archived ? '← Back to conversations' : 'Archived conversations'}</button>
    </div>
    <nav class="ws-side-nav" aria-label="Workspace">
      ${navBtn('accounts', 'Agents & accounts', (W.boot.programs ?? []).filter((p) => p.update?.available).length ? '<span class="ws-tag">Update</span>' : '')}
      ${navBtn('usage', 'Usage')}
      ${W.admin ? navBtn('import', 'Import') : ''}
      ${navBtn('settings', 'Settings')}
      <button class="ws-nav" data-w="monitor">Monitor <span class="ws-muted">sessions on this PC</span></button>
    </nav>`;
}

function navBtn(view, label, extra = '') {
  return `<button class="ws-nav ${W.view === view ? 'on' : ''}" data-w="view" data-view="${view}" ${W.view === view ? 'aria-current="page"' : ''}>${label}${extra ? ` ${extra}` : ''}</button>`;
}

function renderMain() {
  const el = $('#ws-main');
  if (!el) return;
  if (W.view === 'accounts') el.innerHTML = topBar('Agents & accounts') + `<div class="ws-scroll"><div class="ws-page">${accountsHtml()}</div></div>`;
  else if (W.view === 'usage') {
    el.innerHTML = topBar('Usage') + `<div class="ws-scroll"><div class="ws-page">${usageHtml()}</div></div>`;
    if (!W.usage) void loadUsage();
  } else if (W.view === 'import') el.innerHTML = topBar('Import conversations') + `<div class="ws-scroll"><div class="ws-page">${importHtml()}</div></div>`;
  else if (W.view === 'settings') el.innerHTML = topBar('Settings') + `<div class="ws-scroll"><div class="ws-page">${settingsHtml()}</div></div>`;
  else if (W.conv) {
    const prev = $('#ws-msgs');
    const keep = prev && W.current === prev.dataset.conv ? prev.scrollTop : null;
    el.innerHTML = `<header class="ws-chat-hdr" id="ws-chat-hdr">${chatHeaderHtml()}</header>
      <div class="ws-msgs" id="ws-msgs" tabindex="-1" data-conv="${W.conv.conversation.id}"><div class="ws-msgs-inner" id="ws-msgs-inner">${W.conv.messages.map(messageHtml).join('') || emptyConvHtml()}</div>
        <button class="ws-jump" id="ws-jump" data-w="jump" hidden>${ICON.down} Latest</button></div>
      ${composerHtml()}`;
    hydrate();
    bindScroll();
    if (W.stick || keep === null) scrollToEnd(keep === null);
    else $('#ws-msgs').scrollTop = keep;
  } else {
    if (!profileById(W.newForm.profileId)) {
      W.newForm.profileId = defaultProfile()?.id ?? '';
      void loadModels(W.newForm.profileId);
    }
    el.innerHTML = topBar('New conversation') +`<div class="ws-scroll"><div class="ws-page ws-new">${newConvHtml()}</div></div>${composerHtml(true)}`;
  }
  const input = $('#ws-input');
  if (input) {
    input.value = store.get(draftKey(), '');
    autosize(input);
  }
}

function topBar(title) {
  return `<header class="ws-chat-hdr"><button class="ws-icon-btn ws-mobile-only" data-w="drawer" aria-label="Open menu">${ICON.menu}</button><h1 class="ws-h1">${esc(title)}</h1></header>`;
}

// ------------------------------------------------------------------ chat view

function profileLabel(p, model) {
  if (!p) return '<span class="ws-muted">Choose a profile</span>';
  const tag = p.metered ? `<span class="ws-tag warn">${esc(p.billingLabel)}</span>` : `<span class="ws-tag">${esc(p.billingLabel)}</span>`;
  return `${logo(p.providerId)}<span class="ws-prof-name">${esc(p.displayName)}</span>${model ? `<span class="ws-muted">· ${esc(model)}</span>` : ''}${tag}`;
}

function chatHeaderHtml() {
  const c = W.conv.conversation;
  const p = profileById(c.activeProfileId);
  const imported = c.source.startsWith('import:');
  return `
    <button class="ws-icon-btn ws-mobile-only" data-w="drawer" aria-label="Open menu">${ICON.menu}</button>
    <input class="ws-title" id="ws-title" value="${esc(c.title)}" aria-label="Conversation title" maxlength="200">
    ${imported ? `<span class="ws-tag" title="A local copy from your export file. It is not synced with ${c.source.includes('chatgpt') ? 'ChatGPT' : 'Claude'}.">Imported copy</span>` : ''}
    <button class="ws-mode ${c.mode}" data-w="mode" title="${c.mode === 'agent' ? `Agent mode in ${esc(c.workingDir ?? '')}. Click to go back to chat mode.` : 'Chat mode: no commands, no file changes. Click to switch to agent mode.'}">
      ${c.mode === 'agent' ? `Agent · ${esc(shortPath(c.workingDir))}` : 'Chat'}</button>
    <button class="ws-prof" data-w="switch" title="Switch to another profile or model">${profileLabel(p, c.model)}</button>
    <button class="ws-icon-btn" data-w="menu" aria-label="More actions" aria-haspopup="menu">${ICON.dots}</button>
    <button class="ws-icon-btn" data-w="panel" aria-label="Toggle side panel (Ctrl+/)" aria-pressed="${W.panelOpen}">${ICON.panel}</button>`;
}

function shortPath(p) {
  if (!p) return '';
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts.length > 2 ? `…\\${parts.slice(-2).join('\\')}` : p;
}

function renderHeaderOnly() {
  const el = $('#ws-chat-hdr');
  if (!el || !W.conv) return;
  if (document.activeElement?.id === 'ws-title') return;
  el.innerHTML = chatHeaderHtml();
}

function emptyConvHtml() {
  return `<div class="ws-empty"><p>Say something to start.</p></div>`;
}

function messageHtml(m) {
  const p = profileById(m.profileId);
  const lastAssistant = [...W.conv.messages].reverse().find((x) => x.role === 'assistant');
  let meta;
  if (m.role === 'user') meta = `<span>You</span>`;
  else if (m.role === 'assistant') {
    const u = m.usage;
    const usage = u ? `<span class="ws-muted" title="Tokens in / out${u.costUsd != null ? (u.costSource === 'provider' ? ', cost reported by the provider' : ', cost estimated from your prices') : ''}">${num(u.inputTokens)} in · ${num(u.outputTokens)} out${u.costUsd != null ? ` · ${usd(u.costUsd)}${p && !p.metered ? ' (API-equivalent, not billed on a plan)' : ''}` : ''}</span>` : '';
    meta = `${logo(m.providerId ?? p?.providerId)}<span>${esc(p?.displayName ?? PROVIDER_NAME[m.providerId] ?? 'Assistant')}</span>${m.model ? `<span class="ws-muted">${esc(m.model)}</span>` : ''}${p ? `<span class="ws-tag ${p.metered ? 'warn' : ''}">${esc(p.billingLabel)}</span>` : ''}${usage}`;
  } else meta = '';
  const status = m.status === 'streaming' ? '<span class="ws-typing" aria-label="Writing">●●●</span>' : m.status === 'interrupted' ? '<span class="ws-tag">Interrupted</span>' : m.status === 'error' ? '<span class="ws-tag bad">Failed</span>' : '';
  const body = m.content.map((b, i) => blockHtml(m, b, i)).join('');
  const canRetry = m.role === 'assistant' && m.id === lastAssistant?.id && (m.status === 'error' || m.status === 'interrupted') && !runOf(m.conversationId);
  const actions =
    m.role === 'event'
      ? ''
      : `<div class="ws-msg-actions">
          <button class="ws-mini" data-w="copy-msg" data-id="${m.id}">Copy</button>
          ${canRetry ? `<button class="ws-mini" data-w="retry">Retry</button>` : ''}
        </div>`;
  return `<article class="ws-msg r-${m.role}" data-mid="${m.id}" aria-label="${m.role === 'user' ? 'You' : m.role === 'assistant' ? 'Reply' : 'Event'}">
    ${meta ? `<div class="ws-msg-meta">${meta}<span class="ws-time" title="${new Date(m.createdAt).toLocaleString()}">${clock(m.createdAt)}</span>${status}</div>` : ''}
    <div class="ws-msg-body">${body || (m.status === 'streaming' ? '' : '')}</div>
    ${actions}
  </article>`;
}

function blockHtml(m, b, i) {
  const attrs = `data-bi="${i}"`;
  switch (b.type) {
    case 'text':
      return m.role === 'user' ? `<div class="ws-user-text" ${attrs}>${esc(b.text)}</div>` : `<div class="md" ${attrs}>${renderMarkdown(b.text, { idPrefix: `m${m.seq}b${i}c` })}</div>`;
    case 'code':
      return `<div class="md" ${attrs}>${renderMarkdown('```' + (b.language ?? '') + '\n' + b.code + '\n```', { idPrefix: `m${m.seq}b${i}c` })}</div>`;
    case 'image':
      return `<figure class="ws-img" ${attrs}><img data-att="${esc(b.attachmentId)}" alt="${esc(b.name ?? 'Attached image')}"></figure>`;
    case 'attachment':
      return `<div class="ws-notice" ${attrs}>Attachment: ${esc(b.name)}</div>`;
    case 'tool_call': {
      const st = { running: 'Running', completed: 'Done', failed: 'Failed', declined: 'Declined' }[b.status] ?? b.status;
      const open = b.status === 'running' ? 'open' : '';
      return `<details class="ws-tool s-${b.status}" ${attrs} ${open}>
        <summary><span class="ws-tool-kind">${esc(b.tool)}</span><span class="ws-tool-title">${esc(b.title)}</span><span class="ws-tool-st">${st}${b.exitCode != null ? ` · exit ${b.exitCode}` : ''}</span></summary>
        ${b.input ? `<pre class="ws-tool-in">${esc(b.input)}</pre>` : ''}
        <pre class="ws-tool-out" ${b.output ? '' : 'hidden'}>${esc((b.output ?? '').slice(-20000))}</pre>
        ${b.files?.length ? `<div class="ws-tool-files">${b.files.map((f) => `<code>${esc(f)}</code>`).join(' ')}</div>` : ''}
      </details>`;
    }
    case 'tool_result':
      return `<pre class="ws-tool-out" ${attrs}>${esc(b.output)}</pre>`;
    case 'permission': {
      const label = { allow: 'Allow once', 'allow-session': 'Allow for this session', deny: 'Deny' };
      const state = { pending: 'Waiting for you', allowed: b.decision === 'allow-session' ? 'Allowed for this session' : 'Allowed', denied: 'Denied', expired: 'No longer needed' }[b.state];
      return `<div class="ws-perm st-${b.state}" ${attrs} role="group" aria-label="Permission request">
        <div class="ws-perm-head"><strong>${b.kind === 'command' ? 'Run a command?' : b.kind === 'file_change' ? 'Change files?' : b.kind === 'permissions' ? 'More access?' : 'Use a tool?'}</strong><span class="ws-tag ${b.state === 'pending' ? 'warn' : ''}">${state}</span></div>
        <div class="ws-perm-title">${esc(b.title)}</div>
        ${b.cwd ? `<div class="ws-muted ws-small">in ${esc(b.cwd)}</div>` : ''}
        ${b.detail ? `<details><summary>Details</summary><pre>${esc(b.detail)}</pre></details>` : ''}
        ${b.state === 'pending' ? `<div class="ws-perm-actions">${b.options.map((o) => `<button class="ws-btn ${o === 'deny' ? '' : o === 'allow' ? 'primary' : ''}" data-w="perm" data-pid="${esc(b.id)}" data-d="${o}">${label[o]}</button>`).join('')}</div>` : ''}
      </div>`;
    }
    case 'error':
      return `<div class="ws-error" ${attrs} role="alert"><strong>${b.code === 'limit_reached' ? 'Usage limit' : b.code === 'auth' ? 'Sign-in problem' : 'Error'}</strong> ${esc(b.message)}</div>`;
    case 'notice':
      return `<div class="ws-notice" ${attrs}>${esc(b.text)}</div>`;
    case 'handoff':
      return `<div class="ws-handoff" ${attrs}><strong>Switched to ${esc(b.toLabel)}</strong>${b.fromLabel ? ` from ${esc(b.fromLabel)}` : ''} · ${b.strategy === 'checkpoint' ? 'checkpoint summary' : b.strategy === 'replay' ? 'recent conversation' : 'same session'}<div class="ws-muted ws-small">${esc(b.note)}</div></div>`;
    default:
      return '';
  }
}

function hydrate(root = document) {
  for (const img of $$('img[data-att]', root)) {
    if (img.src) continue;
    img.addEventListener('load', () => W.stick && scrollToEnd(), { once: true });
    blobUrl(`/api/ws/attachments/${img.dataset.att}`).then((u) => (img.src = u)).catch(() => (img.alt = 'Image unavailable'));
  }
}

function renderMessages() {
  const inner = $('#ws-msgs-inner');
  if (!inner || !W.conv) return;
  inner.innerHTML = W.conv.messages.map(messageHtml).join('') || emptyConvHtml();
  hydrate(inner);
  afterContent();
}

function appendMessage(m) {
  const inner = $('#ws-msgs-inner');
  if (!inner) return;
  if (inner.querySelector('.ws-empty')) inner.innerHTML = '';
  inner.insertAdjacentHTML('beforeend', messageHtml(m));
  // The previous reply may lose its Retry button.
  for (const el of $$('.ws-msg.r-assistant', inner).slice(-3, -1)) {
    const msg = W.conv.messages.find((x) => x.id === el.dataset.mid);
    if (msg) el.outerHTML = messageHtml(msg);
  }
  hydrate(inner);
  afterContent();
}

function renderMessageInPlace(m) {
  const el = $(`[data-mid="${m.id}"]`);
  if (!el) return appendMessage(m);
  // Keep open/closed state of tool cards the user toggled.
  const open = new Map($$('details[data-bi]', el).map((d) => [d.dataset.bi, d.open]));
  el.outerHTML = messageHtml(m);
  const fresh = $(`[data-mid="${m.id}"]`);
  for (const d of $$('details[data-bi]', fresh)) if (open.has(d.dataset.bi) && m.content[d.dataset.bi]?.status !== 'running') d.open = open.get(d.dataset.bi);
  hydrate(fresh);
  afterContent();
}

function renderBlockInPlace(key) {
  const [mid, idx] = key.split(':');
  const m = W.conv?.messages.find((x) => x.id === mid);
  if (!m) return;
  const el = $(`[data-mid="${mid}"] [data-bi="${idx}"]`);
  if (!el) return renderMessageInPlace(m);
  const b = m.content[idx];
  el.innerHTML = renderMarkdown(b.text, { idPrefix: `m${m.seq}b${idx}c` });
}

function bindScroll() {
  const box = $('#ws-msgs');
  if (!box) return;
  box.addEventListener('scroll', () => {
    W.stick = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
    $('#ws-jump').hidden = W.stick;
  });
}

function afterContent() {
  if (W.stick) scrollToEnd();
  else {
    const j = $('#ws-jump');
    if (j) j.hidden = false;
  }
}

function scrollToEnd(force = false) {
  const box = $('#ws-msgs');
  if (!box) return;
  if (force) W.stick = true;
  box.scrollTop = box.scrollHeight;
  const j = $('#ws-jump');
  if (j) j.hidden = true;
}

// ------------------------------------------------------------------ composer

function draftKey() {
  return `ws.draft.${W.conv?.conversation.id ?? 'new'}`;
}

function composerHtml(isNew = false) {
  const c = W.conv?.conversation;
  const p = profileById(c?.activeProfileId ?? W.newForm.profileId);
  const name = p?.displayName ?? 'the assistant';
  const disabled = c?.source?.startsWith('import:') && !c.activeProfileId ? '' : '';
  return `<form class="ws-composer" id="ws-composer" data-w-form="send" ${disabled}>
    <div class="ws-attach-list" id="ws-attach-list">${attachHtml()}</div>
    <label class="ws-sr" for="ws-input">Message</label>
    <textarea id="ws-input" rows="1" placeholder="Message ${esc(name)}…" aria-describedby="ws-hint"></textarea>
    <div class="ws-composer-bar" id="ws-composer-bar">${composerBarHtml(isNew)}</div>
    <div id="ws-hint" class="ws-sr">Enter sends, Shift+Enter adds a line.</div>
  </form>`;
}

function composerBarHtml(isNew = false) {
  const c = W.conv?.conversation;
  const pid = c?.activeProfileId ?? W.newForm.profileId;
  const p = profileById(pid);
  const running = c && runOf(c.id);
  const models = W.models.get(pid) ?? [];
  const model = c ? c.model ?? '' : W.newForm.model;
  const canImg = p?.capabilities?.images;
  const status = W.statuses.get(pid);
  const warn = !p
    ? 'Add or choose a profile first.'
    : p.metered && !p.settings.apiEnabled
      ? 'API usage is off for this profile.'
      : p.providerId === 'claude-code' && !p.settings.allowHeadless
        ? 'Claude Code headless is off for this profile.'
        : status?.problem
          ? status.problem
          : '';
  return `
    ${canImg ? `<button type="button" class="ws-icon-btn" data-w="attach" aria-label="Attach an image">${ICON.clip}</button><input type="file" id="ws-file" accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden>` : ''}
    <label class="ws-sr" for="ws-model">Model</label>
    <select id="ws-model" class="ws-select sm" data-w-change="${isNew ? 'new-model' : 'model'}" ${!p ? 'disabled' : ''}>
      <option value="">${p ? 'Default model' : '—'}</option>
      ${models.map((m) => `<option value="${esc(m.id)}" ${m.id === model ? 'selected' : ''}>${esc(m.label || m.id)}${m.isDefault ? ' (default)' : ''}</option>`).join('')}
      ${model && !models.some((m) => m.id === model) ? `<option value="${esc(model)}" selected>${esc(model)}</option>` : ''}
    </select>
    ${warn ? `<span class="ws-warn-text" title="${esc(warn)}">${esc(warn)}</span>` : '<span class="ws-grow"></span>'}
    ${running
      ? `${p?.capabilities?.steer ? '<button type="button" class="ws-btn" data-w="steer" title="Send this to the running turn">Add to turn</button>' : ''}<button type="button" class="ws-btn danger" data-w="stop" title="Stop (Esc)">Stop</button>`
      : `<button type="submit" class="ws-btn primary" ${!p ? 'disabled' : ''}>Send</button>`}`;
}

function renderComposerBar() {
  const el = $('#ws-composer-bar');
  if (el) el.innerHTML = composerBarHtml(!W.conv);
  const input = $('#ws-input');
  const p = profileById(W.conv?.conversation.activeProfileId ?? W.newForm.profileId);
  if (input) input.placeholder = `Message ${p?.displayName ?? 'the assistant'}…`;
}

function attachHtml() {
  return W.attachments
    .map((a, i) => `<span class="ws-attach">${a.uploading ? 'Uploading… ' : ''}${esc(a.name)}<button type="button" data-w="unattach" data-i="${i}" aria-label="Remove ${esc(a.name)}">×</button></span>`)
    .join('');
}

function autosize(t) {
  t.style.height = 'auto';
  t.style.height = `${Math.min(t.scrollHeight, Math.round(innerHeight * 0.4))}px`;
}

async function send() {
  const input = $('#ws-input');
  const text = input.value.trim();
  if (!text) return;
  if (W.attachments.some((a) => a.uploading)) return toast('Wait for the image to finish uploading.', 'warn');
  const btn = $('#ws-composer button[type=submit]');
  btn?.classList.add('busy');
  try {
    let id = W.conv?.conversation.id;
    if (!id) {
      const f = W.newForm;
      if (f.mode === 'agent' && !f.folder) throw new Error('Choose the folder the agent works in.');
      const conv = await api('/api/ws/conversations', { method: 'POST', body: { profileId: f.profileId || undefined, mode: f.mode, workingDir: f.mode === 'agent' ? f.folder : undefined, model: f.model || undefined } });
      store.set('ws.draft.new', null);
      id = conv.id;
      W.current = id;
      W.conv = { conversation: conv, messages: [], sessions: [], running: false };
      store.set('ws.current', id);
      render();
    }
    await api(`/api/ws/conversations/${id}/messages`, { method: 'POST', body: { text, attachmentIds: W.attachments.map((a) => a.id) } });
    W.attachments = [];
    const fresh = $('#ws-input');
    if (fresh) {
      fresh.value = '';
      autosize(fresh);
    }
    store.set(`ws.draft.${id}`, null);
    $('#ws-attach-list') && ($('#ws-attach-list').innerHTML = '');
    scrollToEnd(true);
    if (!isMobile()) $('#ws-input')?.focus();
  } catch (e) {
    if (e.code === 'needs_confirm' && W.newForm.mode === 'agent') return fail(e);
    fail(e);
  } finally {
    btn?.classList.remove('busy');
  }
}

async function attachFiles(files) {
  for (const file of files) {
    if (!/^image\/(png|jpeg|gif|webp)$/.test(file.type)) {
      toast(`${file.name}: attach PNG, JPEG, GIF or WebP images.`, 'error');
      continue;
    }
    if (file.size > 10 * 1024 * 1024) {
      toast(`${file.name} is larger than 10 MB.`, 'error');
      continue;
    }
    const entry = { name: file.name, uploading: true };
    W.attachments.push(entry);
    $('#ws-attach-list').innerHTML = attachHtml();
    try {
      const cid = W.conv?.conversation.id;
      const r = await upload(`/api/ws/attachments?name=${encodeURIComponent(file.name)}${cid ? `&conversationId=${cid}` : ''}`, file);
      entry.id = r.id;
      entry.uploading = false;
    } catch (e) {
      W.attachments = W.attachments.filter((a) => a !== entry);
      fail(e);
    }
    $('#ws-attach-list').innerHTML = attachHtml();
  }
}

// ------------------------------------------------------------------ new conversation

function newConvHtml() {
  const profiles = (W.boot.profiles ?? []).filter((p) => p.enabled);
  const f = W.newForm;
  const p = profileById(f.profileId);
  const canAgent = p?.capabilities?.agent;
  const folders = folderOptions();
  if (!profiles.length) {
    return `<div class="ws-empty"><h2>No profiles yet</h2><p>Add Codex, Claude Code or an API key in <button class="ws-link" data-w="view" data-view="accounts">Agents & accounts</button>.</p></div>`;
  }
  const claudeOff = p?.providerId === 'claude-code' && !p.settings.allowHeadless;
  return `
    <h2 class="ws-h2">Start a conversation</h2>
    <div class="ws-field">
      <span class="ws-label">Who answers</span>
      <div class="ws-radio-list" role="radiogroup" aria-label="Profile">
        ${profiles
          .map((x) => {
            const st = W.statuses.get(x.id);
            const off = x.metered && !x.settings.apiEnabled;
            return `<label class="ws-radio ${f.profileId === x.id ? 'on' : ''}">
              <input type="radio" name="ws-new-profile" value="${x.id}" aria-label="${esc(x.displayName)}" ${f.profileId === x.id ? 'checked' : ''} data-w-change="new-profile">
              ${logo(x.providerId)}<span><strong>${esc(x.displayName)}</strong><span class="ws-muted ws-small"> ${esc(PROVIDER_NAME[x.providerId])} · ${esc(x.billingLabel)}${off ? ' · API usage off' : ''}${st?.plan ? ` · ${esc(st.plan)}` : ''}${st?.problem ? ` · ${esc(st.problem)}` : st?.signedIn === false ? ' · not signed in' : ''}</span></span>
            </label>`;
          })
          .join('')}
      </div>
    </div>
    ${claudeOff ? `<div class="ws-callout">Claude Code headless use is off for this profile. Turn it on in <button class="ws-link" data-w="view" data-view="accounts">Agents & accounts</button>, or open Claude Code in a terminal in a folder (with Remote Control, so it also shows up in Monitor).
      ${folders.length ? `<div class="ws-row"><select class="ws-select" id="ws-term-folder">${folders.map((d) => `<option value="${esc(d.path)}">${esc(d.name)} — ${esc(d.path)}</option>`).join('')}</select><button class="ws-btn" data-w="claude-terminal">Open in Claude Code (terminal)</button></div>` : ''}</div>` : ''}
    <div class="ws-field">
      <span class="ws-label">Mode</span>
      <div class="ws-seg" role="radiogroup" aria-label="Mode">
        <label class="${f.mode === 'chat' ? 'on' : ''}"><input type="radio" name="ws-new-mode" value="chat" ${f.mode === 'chat' ? 'checked' : ''} data-w-change="new-mode"> Chat</label>
        <label class="${f.mode === 'agent' ? 'on' : ''} ${canAgent ? '' : 'disabled'}"><input type="radio" name="ws-new-mode" value="agent" ${f.mode === 'agent' ? 'checked' : ''} ${canAgent ? '' : 'disabled'} data-w-change="new-mode"> Agent</label>
      </div>
      <p class="ws-muted ws-small">${f.mode === 'agent' ? 'The agent can read and change files and run commands in the folder below. It asks before running commands or changing files.' : 'Chat mode: no project needed, no commands and no file changes.'}${canAgent ? '' : ' This profile can only chat.'}</p>
    </div>
    ${f.mode === 'agent' ? `<div class="ws-field">
      <label class="ws-label" for="ws-new-folder">Folder</label>
      <select id="ws-new-folder" class="ws-select" data-w-change="new-folder">
        <option value="">Choose a folder…</option>
        ${folders.map((d) => `<option value="${esc(d.path)}" ${f.folder === d.path ? 'selected' : ''}>${esc(d.name)} — ${esc(d.path)}</option>`).join('')}
      </select>
      ${W.admin ? `<div class="ws-row"><input id="ws-new-path" class="ws-input" placeholder="Or type a folder path, like D:\\code\\my-app" value="${esc(folders.some((d) => d.path === f.folder) ? '' : f.folder)}"><button class="ws-btn" data-w="add-folder">Use</button></div>` : '<p class="ws-muted ws-small">From a phone you can pick folders this PC already knows.</p>'}
    </div>` : ''}
    ${p && p.metered ? `<div class="ws-callout warn">${esc(p.displayName)} is billed per token by the API account${p.settings.apiEnabled ? '' : ', and API usage is off for it. Switch it on in Agents & accounts to use it'}.</div>` : ''}`;
}

function folderOptions() {
  const seen = new Set();
  const out = [];
  for (const p of W.boot.projects ?? []) {
    const k = p.path.toLowerCase();
    if (!seen.has(k)) seen.add(k), out.push({ path: p.path, name: p.name });
  }
  for (const f of W.folders ?? []) {
    const k = f.path.toLowerCase();
    if (!seen.has(k)) seen.add(k), out.push({ path: f.path, name: f.name });
  }
  return out;
}

// ------------------------------------------------------------------ right panel

function renderPanel() {
  const el = $('#ws-panel');
  if (!el) return;
  if (!W.panelOpen || W.view !== 'chat' || !W.conv) {
    el.innerHTML = '';
    return;
  }
  const tab = (id, label) => `<button role="tab" class="ws-tab ${W.panel === id ? 'on' : ''}" data-w="panel-tab" data-tab="${id}" aria-selected="${W.panel === id}">${label}</button>`;
  el.innerHTML = `<div class="ws-panel-top"><div class="ws-tabs" role="tablist">${tab('session', 'Session')}${tab('changes', 'Changes')}${tab('task', 'Task')}${tab('usage', 'Usage')}</div>
    <button class="ws-icon-btn" data-w="panel" aria-label="Close panel">${ICON.close}</button></div>
    <div class="ws-panel-body" role="tabpanel">${panelBody()}</div>`;
}

function panelBody() {
  const c = W.conv.conversation;
  const p = profileById(c.activeProfileId);
  const st = W.statuses.get(c.activeProfileId);
  if (W.panel === 'session') {
    const cur = W.conv.sessions.filter((s) => s.status !== 'closed').pop();
    const caps = p?.capabilities ?? {};
    const capList = ['chat', 'agent', 'streaming', 'interrupt', 'steer', 'resume', 'images', 'permissions', 'diff'].map((k) => `<span class="ws-cap ${caps[k] ? 'yes' : 'no'}">${k}</span>`).join('');
    return `<dl class="ws-dl">
      <dt>Profile</dt><dd>${p ? `${logo(p.providerId)} ${esc(p.displayName)}` : '—'}</dd>
      <dt>Provider</dt><dd>${esc(PROVIDER_NAME[p?.providerId] ?? '—')}</dd>
      <dt>Billing</dt><dd>${esc(p?.billingLabel ?? '—')}${st?.billing && st.billing !== 'unknown' && p && st.billing !== p.billingType ? ` <span class="ws-tag bad">login bills ${esc(st.billing)}</span>` : ''}</dd>
      <dt>Login</dt><dd>${st ? (st.signedIn ? `Signed in${st.plan ? ` · ${esc(st.plan)}` : ''}` : st.signedIn === false ? 'Not signed in' : 'Unknown') : '…'}${st?.problem ? `<div class="ws-small ws-bad">${esc(st.problem)}</div>` : ''}</dd>
      <dt>Model</dt><dd>${esc(c.model || 'Default')}</dd>
      <dt>Mode</dt><dd>${c.mode === 'agent' ? `Agent in <code>${esc(c.workingDir)}</code>` : 'Chat'}</dd>
      <dt>Native session</dt><dd>${cur?.nativeSessionId ? `<code class="ws-break">${esc(cur.nativeSessionId)}</code>` : '<span class="ws-muted">Not started yet</span>'}</dd>
      <dt>Sessions</dt><dd>${W.conv.sessions.length ? W.conv.sessions.map((s) => `<div class="ws-small">${esc(profileById(s.profileId)?.displayName ?? s.providerId)} · ${s.status}${s.seedChars ? ` · ${s.seedChars.toLocaleString()} chars carried over` : ''}</div>`).join('') : '<span class="ws-muted">None</span>'}</dd>
      <dt>Can</dt><dd class="ws-caps">${capList}</dd>
    </dl>
    ${p?.providerId === 'claude-code' && c.workingDir ? `<button class="ws-btn sm" data-w="claude-terminal" data-folder="${esc(c.workingDir)}">Open this folder in Claude Code (terminal)</button>` : ''}`;
  }
  if (W.panel === 'changes') {
    if (c.mode !== 'agent') return '<p class="ws-muted">Changes to files show here in agent mode.</p>';
    const d = W.diff;
    if (!d) {
      void loadDiff();
      return '<p class="ws-muted">Loading…</p>';
    }
    if (!d.repo) return `<p class="ws-muted">${esc(c.workingDir)} is not a git repository, so changes can’t be listed.</p>${W.liveDiff ? diffHtml(W.liveDiff) : ''}`;
    return `<div class="ws-row"><span class="ws-muted ws-small">${esc(d.branch ?? '')} ${d.head ? `@ ${esc(d.head)}` : ''}</span><span class="ws-grow"></span><button class="ws-btn sm" data-w="diff-refresh">Refresh</button></div>
      ${d.changes.length ? `<ul class="ws-files">${d.changes.map((f) => `<li><span class="ws-fst">${esc(f.status)}</span> <code>${esc(f.path)}</code></li>`).join('')}</ul>` : '<p class="ws-muted">No uncommitted changes.</p>'}
      ${d.diff ? diffHtml(d.diff) : ''}${d.truncated ? '<p class="ws-muted ws-small">The diff is too long to show in full.</p>' : ''}`;
  }
  if (W.panel === 'task') {
    const t = W.conv.task;
    const cp = W.conv.checkpoint?.data;
    if (!t && !cp) return '<p class="ws-muted">In agent mode, the task and a checkpoint (what was done, what failed, what’s next) are kept here and updated after each reply.</p>';
    const list = (title, items) => (items?.length ? `<h4>${title}</h4><ul>${items.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>` : '');
    return `<div class="ws-task">${t ? `<h4>Objective</h4><p>${esc(t.objective)}</p>` : ''}
      ${cp ? `${list('Requirements', cp.requirements)}${list('Constraints', cp.constraints)}${list('Decisions', cp.decisions)}${list('Completed', cp.completedWork)}${list('Failed attempts', cp.failedAttempts)}${list('Relevant files', cp.relevantFiles)}${cp.gitState ? `<h4>Git</h4><p class="ws-small">${esc(cp.gitState)}</p>` : ''}${list('Tests', cp.testResults)}<h4>Next</h4><p>${esc(cp.nextAction)}</p>
      <p class="ws-muted ws-small">Checkpoint from ${clock(W.conv.checkpoint.createdAt)}. Built from the conversation and git, not by a model.</p>` : ''}</div>`;
  }
  if (W.panel === 'usage') {
    if (!W.usage) {
      void loadUsage();
      return '<p class="ws-muted">Loading…</p>';
    }
    const u = W.usage.profiles.find((x) => x.profileId === c.activeProfileId);
    return u ? usageCard(u) : '<p class="ws-muted">No usage yet.</p>';
  }
  return '';
}

function diffHtml(diff) {
  const lines = diff.split('\n').slice(0, 4000);
  return `<pre class="ws-diff">${lines
    .map((l) => {
      const cls = l.startsWith('+++') || l.startsWith('---') ? 'f' : l.startsWith('@@') ? 'h' : l.startsWith('+') ? 'a' : l.startsWith('-') ? 'd' : l.startsWith('diff ') ? 'f' : '';
      return `<span class="${cls}">${esc(l)}</span>`;
    })
    .join('\n')}</pre>`;
}

async function loadDiff() {
  if (!W.conv) return;
  try {
    W.diff = await api(`/api/ws/conversations/${W.conv.conversation.id}/diff`);
  } catch (e) {
    W.diff = { repo: false, changes: [], diff: '', error: e.message };
  }
  if (W.panel === 'changes') renderPanel();
}

async function loadUsage() {
  try {
    W.usage = await api('/api/ws/usage');
  } catch (e) {
    W.usage = { profiles: [], policy: {}, error: e.message };
  }
  if (W.view === 'usage') renderMain();
  if (W.panelOpen && W.panel === 'usage') renderPanel();
}

// ------------------------------------------------------------------ accounts

function accountsHtml() {
  const profiles = W.boot.profiles ?? [];
  const byProvider = (W.boot.providers ?? []).map((prov) => {
    const list = profiles.filter((p) => p.providerId === prov.id);
    return `<section class="ws-section">
      <div class="ws-section-h">${logo(prov.id)}<h2>${esc(prov.name)}</h2><span class="ws-muted ws-small">${esc(prov.vendor)} · ${prov.billingType === 'subscription' ? 'uses your plan through the official program' : 'API key, billed per token'}</span></div>
      <p class="ws-small">${esc(prov.about)}</p>
      <details class="ws-limits"><summary>Limits of this integration</summary><ul>${prov.limits.map((l) => `<li>${esc(l)}</li>`).join('')}</ul></details>
      ${list.map(profileCard).join('') || '<p class="ws-muted">No profile.</p>'}
    </section>`;
  });
  return `
    <p class="ws-muted">A profile is one way to use a provider: an account, its login, and who pays. Keep personal and work accounts in separate profiles. Nothing is ever switched or billed without you choosing it.</p>
    <div class="ws-row"><button class="ws-btn" data-w="statuses">Check sign-in again</button>${W.admin ? '<button class="ws-btn primary" data-w="add-profile">Add profile</button>' : '<span class="ws-muted ws-small">Profiles, keys and budgets can be changed on the PC.</span>'}</div>
    ${programsHtml()}
    ${byProvider.join('')}
    ${projectsHtml()}
    <section class="ws-section"><div class="ws-section-h"><h2>Official web apps</h2></div>
      <p class="ws-small">These open the provider’s own site in your browser. Conversations there stay there: they are not synced into the workspace (you can import an export file instead).</p>
      <ul class="ws-apps">${OFFICIAL_APPS.map((a) => `<li><a href="${a.url}" target="_blank" rel="noopener noreferrer">${esc(a.name)} ↗</a><span class="ws-muted ws-small">${esc(a.note)}</span></li>`).join('')}</ul>
    </section>`;
}

/** A project with its own profile preselects it for new conversations in that folder. */
function useProjectProfile(folder) {
  const pr = (W.boot.projects ?? []).find((x) => x.path.toLowerCase() === String(folder).toLowerCase());
  const prof = pr?.defaultProfileId && profileById(pr.defaultProfileId);
  if (!prof || !prof.enabled || prof.id === W.newForm.profileId || !prof.capabilities?.agent) return false;
  W.newForm.profileId = prof.id;
  W.newForm.model = '';
  void loadModels(prof.id);
  return true;
}

/** The agents' programs on this PC: installed and newest version, and the vendor's own updater behind a button. */
function programsHtml() {
  const programs = W.boot.programs ?? [];
  if (!programs.length) return '';
  const rows = programs.map((p) => {
    const u = p.update ?? { state: 'idle' };
    const running = u.state === 'running';
    const recent = u.message && u.state !== 'idle' && Date.now() - (u.at ?? 0) < 15 * 60_000;
    const label = u.available ? `Update to ${esc(u.latest)}` : 'Check for update';
    const action = running
      ? '<button class="ws-btn sm busy" disabled>Updating…</button>'
      : p.canUpdate && W.admin
        ? `<button class="ws-btn sm ${u.available ? 'primary' : ''}" data-w="update-program" data-id="${esc(p.id)}" aria-label="${label}: ${esc(p.name)}">${label}</button>`
        : u.available
          ? '<span class="ws-muted ws-small">Update it on the PC</span>'
          : '<span class="ws-muted ws-small">Up to date</span>';
    return `<tr>
      <td><strong>${esc(p.name)}</strong>${recent ? `<div class="ws-small ${u.state === 'failed' ? 'ws-bad' : 'ws-muted'}" role="status">${esc(u.message)}</div>` : ''}</td>
      <td>${esc(p.version ?? 'unknown')}</td>
      <td>${u.latest ? esc(u.latest) : '<span class="ws-muted" title="Only its own updater can tell">unknown</span>'}</td>
      <td>${W.admin || u.available || running ? action : '<span class="ws-muted ws-small">—</span>'}</td>
    </tr>`;
  });
  return `<section class="ws-section" id="ws-programs"><div class="ws-section-h"><h2>Programs on this PC</h2></div>
    <p class="ws-small">Updating runs the vendor’s own updater. New versions often bring new models, which appear here without a restart. Nothing is updated until you say so.</p>
    <table class="ws-table"><thead><tr><th>Program</th><th>Installed</th><th>Newest</th><th></th></tr></thead><tbody>${rows.join('')}</tbody></table></section>`;
}

async function updateProgram(id, el) {
  const p = (W.boot.programs ?? []).find((x) => x.id === id);
  if (!p) return;
  const run = (force) => api(`/api/agents/${id}/update`, { method: 'POST', body: { force } });
  const r = await act(() => run(false), el);
  if (!r) return;
  if (!r.needsConfirm) return toast(r.message, r.ok ? 'ok' : 'warn');
  openModal({ type: 'confirm', title: `Update ${p.name}?`, text: r.message, ok: 'Update', onOk: async () => {
    const done = await run(true);
    toast(done.message, done.ok ? 'ok' : 'warn');
  } });
}

function projectsHtml() {
  const projects = W.boot.projects ?? [];
  const profiles = (W.boot.profiles ?? []).filter((p) => p.enabled);
  const name = (id) => profileById(id)?.displayName ?? 'the default profile';
  const rows = projects.map((pr) => `<tr>
      <td><strong>${esc(pr.name)}</strong><div class="ws-small ws-muted"><code>${esc(pr.path)}</code></div></td>
      <td>${W.admin
        ? `<select class="ws-select sm" data-w-change="project-profile" data-id="${pr.id}" aria-label="Profile for ${esc(pr.name)}">
            <option value="">Default profile</option>
            ${profiles.map((p) => `<option value="${p.id}" ${pr.defaultProfileId === p.id ? 'selected' : ''}>${esc(p.displayName)}</option>`).join('')}
          </select>`
        : esc(pr.defaultProfileId ? name(pr.defaultProfileId) : 'Default profile')}</td>
      ${W.admin ? `<td><button class="ws-btn sm" data-w="remove-project" data-id="${pr.id}" aria-label="Remove ${esc(pr.name)}">Remove</button></td>` : ''}
    </tr>`);
  return `<section class="ws-section"><div class="ws-section-h"><h2>Projects</h2></div>
    <p class="ws-small">A project is a folder agents may work in. Give one its own profile (a work account for a work repository, say) and new conversations there start with it. You can still pick another each time.</p>
    ${rows.length ? `<table class="ws-table"><thead><tr><th>Folder</th><th>New conversations use</th>${W.admin ? '<th></th>' : ''}</tr></thead><tbody>${rows.join('')}</tbody></table>` : '<p class="ws-muted ws-small">No projects yet: they are added when you start an agent conversation in a folder.</p>'}
  </section>`;
}

function profileCard(p) {
  const st = W.statuses.get(p.id);
  const login = !st ? 'Checking…' : st.installed === false ? 'Not installed' : st.signedIn ? `Signed in${st.plan ? ` · ${esc(st.plan)}` : ''}` : st.signedIn === false ? 'Not signed in' : 'Unknown';
  const mismatch = st && st.billing !== 'unknown' && st.billing !== p.billingType;
  const rl = st?.rateLimits;
  const s = p.settings;
  const cli = p.providerId === 'codex' || p.providerId === 'claude-code';
  return `<article class="ws-card" data-pid="${p.id}">
    <header class="ws-card-h"><strong>${esc(p.displayName)}</strong>${p.isDefault ? '<span class="ws-tag">Default</span>' : ''}${p.enabled ? '' : '<span class="ws-tag bad">Off</span>'}<span class="ws-tag ${p.metered ? 'warn' : ''}">${esc(p.billingLabel)}</span></header>
    <dl class="ws-dl">
      <dt>Login</dt><dd>${login}${st?.problem ? `<div class="ws-small ws-bad">${esc(st.problem)}</div>` : ''}${st?.detail ? `<div class="ws-small ws-muted">${esc(st.detail)}</div>` : ''}</dd>
      ${mismatch ? `<dt>Billing</dt><dd class="ws-bad">This login bills ${esc(st.billing)}, but the profile is set to ${esc(p.billingLabel)}. Turns are refused until that matches or you allow API usage.</dd>` : ''}
      ${cli ? `<dt>Config</dt><dd>${p.isolated ? 'Its own config folder and login (separate from your other profiles)' : `Your normal ${esc(PROVIDER_NAME[p.providerId])} login, used as it is (never changed by the workspace)`}</dd>` : `<dt>Key</dt><dd>${p.hasKey ? 'Saved (encrypted for your Windows account)' : 'None'}</dd>`}
      ${!cli ? `<dt>API usage</dt><dd>${s.apiEnabled ? 'On' : 'Off: nothing is sent'}</dd>` : ''}
      ${s.baseUrl ? `<dt>Endpoint</dt><dd><code>${esc(s.baseUrl)}</code></dd>` : ''}
      ${s.dailyBudgetUsd != null || s.monthlyBudgetUsd != null ? `<dt>Budget</dt><dd>${s.dailyBudgetUsd != null ? `${usd(s.dailyBudgetUsd)}/day ` : ''}${s.monthlyBudgetUsd != null ? `${usd(s.monthlyBudgetUsd)}/month` : ''}</dd>` : ''}
      ${cli ? `<dt>Approvals</dt><dd>${s.agentApprovals === 'auto' ? 'Auto inside the chosen folder' : 'Asks before each command or change that is not read-only'}</dd>` : ''}
      ${p.providerId === 'claude-code' ? `<dt>Headless</dt><dd>${s.allowHeadless ? 'On: the workspace runs your Claude Code with claude -p' : 'Off: use the terminal instead'}</dd>` : ''}
      ${rl?.windows?.length ? `<dt>Limits</dt><dd>${rl.windows.map((w) => bar(w.label, w.usedPercent, w.resetsAt)).join('')}</dd>` : ''}
    </dl>
    ${W.admin ? `<div class="ws-card-actions">
      ${cli ? `<button class="ws-btn sm" data-w="login" data-id="${p.id}">Sign in…</button>` : ''}
      <button class="ws-btn sm" data-w="edit-profile" data-id="${p.id}">Edit</button>
      ${p.isDefault ? '' : `<button class="ws-btn sm" data-w="default-profile" data-id="${p.id}">Make default</button>`}
      <button class="ws-btn sm" data-w="toggle-profile" data-id="${p.id}">${p.enabled ? 'Turn off' : 'Turn on'}</button>
      <button class="ws-btn sm danger" data-w="remove-profile" data-id="${p.id}">Remove</button>
    </div>` : ''}
  </article>`;
}

function bar(label, pct, resetsAt) {
  const v = Math.max(0, Math.min(100, pct ?? 0));
  const cls = v >= 100 ? 'bad' : v >= (W.usage?.policy?.notifyAtPercent ?? W.boot?.policy?.notifyAtPercent ?? 80) ? 'warn' : '';
  return `<div class="ws-bar-row"><span class="ws-small">${esc(label)}</span><span class="ws-bar ${cls}" role="progressbar" aria-valuenow="${Math.round(v)}" aria-valuemin="0" aria-valuemax="100"><span style="width:${v}%"></span></span><span class="ws-small">${Math.round(v)}%${resetsAt ? ` · resets ${clock(resetsAt)}` : ''}</span></div>`;
}

// ------------------------------------------------------------------ usage

function usageCard(u) {
  const budget = (spent, limit, label) => (limit != null ? bar(`${label} budget ${usd(limit)}`, limit > 0 ? (spent / limit) * 100 : 100) : '');
  const kind = u.usageKind;
  const costNote = u.metered
    ? u.month.unknownCost
      ? `${u.month.unknownCost} turn(s) this month have no price, so they are not counted`
      : 'estimated from your prices or reported by the provider'
    : u.providerId === 'claude-code'
      ? 'not billed per token on a plan; Claude Code reports what the same use would cost on the API'
      : 'not billed per token on a plan; the provider reports no cost (unavailable)';
  const cost = (p) => (p.events && p.unknownCost < p.events ? `${usd(p.costUsd)}${p.unknownCost ? '+' : ''}` : '—');
  return `<article class="ws-card">
    <header class="ws-card-h">${logo(u.providerId)}<strong>${esc(u.name)}</strong><span class="ws-tag ${u.metered ? 'warn' : ''}">${u.metered ? (u.apiEnabled ? 'API on' : 'API off') : 'Subscription'}</span></header>
    <table class="ws-table"><thead><tr><th></th><th>Input</th><th>Output</th><th>Cost</th><th>Turns</th></tr></thead><tbody>
      <tr><td>Today</td><td>${num(u.today.inputTokens)}</td><td>${num(u.today.outputTokens)}</td><td>${cost(u.today)}</td><td>${u.today.events}</td></tr>
      <tr><td>This month</td><td>${num(u.month.inputTokens)}</td><td>${num(u.month.outputTokens)}</td><td>${cost(u.month)}</td><td>${u.month.events}</td></tr>
    </tbody></table>
    <p class="ws-muted ws-small">Cost: ${esc(costNote)}.</p>
    ${budget(u.today.costUsd, u.dailyBudgetUsd, 'Daily')}${budget(u.month.costUsd, u.monthlyBudgetUsd, 'Monthly')}
    ${u.rateLimits?.windows?.length ? u.rateLimits.windows.map((w) => bar(w.label, w.usedPercent, w.resetsAt)).join('') : kind === 'quota' ? '<p class="ws-muted ws-small">Plan limits show after the first turn or a sign-in check.</p>' : '<p class="ws-muted ws-small">This provider does not report plan limits: unavailable.</p>'}
    ${u.rateLimits?.reached ? `<div class="ws-row"><span class="ws-bad ws-small">Limit reached: new turns on this profile are paused.</span><button class="ws-btn sm" data-w="resume-profile" data-id="${u.profileId}">It has reset: resume</button></div>` : ''}
  </article>`;
}

function usageHtml() {
  if (!W.usage) return '<p class="ws-muted">Loading…</p>';
  const pol = W.usage.policy;
  return `
    <div class="ws-grid">${W.usage.profiles.map(usageCard).join('')}</div>
    <section class="ws-section"><div class="ws-section-h"><h2>Policy</h2></div>
      <form class="ws-form" data-w-form="policy">
        <label class="ws-check"><input type="checkbox" name="preferSubscription" ${pol.preferSubscription ? 'checked' : ''} ${W.admin ? '' : 'disabled'}> Prefer subscription profiles for new conversations</label>
        <label class="ws-check"><input type="checkbox" name="pauseOnExhausted" ${pol.pauseOnExhausted ? 'checked' : ''} ${W.admin ? '' : 'disabled'}> Pause a profile when its plan limit is reached</label>
        <label class="ws-check"><input type="checkbox" name="resumeAfterReset" ${pol.resumeAfterReset ? 'checked' : ''} ${W.admin ? '' : 'disabled'}> Allow it again by itself once the limit resets (otherwise: after you check again)</label>
        <label class="ws-check"><input type="checkbox" name="notifyOnExhausted" ${pol.notifyOnExhausted ? 'checked' : ''} ${W.admin ? '' : 'disabled'}> Notify when a limit is reached</label>
        <label class="ws-field-inline">Warn at <input type="number" name="notifyAtPercent" min="1" max="100" value="${pol.notifyAtPercent}" class="ws-input sm" ${W.admin ? '' : 'disabled'}> % of a limit or budget</label>
        <p class="ws-muted ws-small">The workspace never moves a conversation to another profile, account or paid API by itself when a limit is reached. Switching is always your choice.</p>
        ${W.admin ? '<button class="ws-btn primary" type="submit">Save policy</button>' : ''}
      </form>
    </section>`;
}

// ------------------------------------------------------------------ import and settings

function importHtml() {
  const r = W.importResult;
  return `
    <p>Bring in conversations from the data export that ChatGPT or Claude lets you download. They become <strong>local copies</strong> here: searchable, readable, and you can continue them with any profile. They are not synced with the web app, and nothing here signs in to it.</p>
    <ul class="ws-small">
      <li>ChatGPT: Settings → Data controls → Export data. You get an email with a .zip.</li>
      <li>Claude: Settings → Privacy → Export data. You get an email with a .zip.</li>
    </ul>
    <form class="ws-form" data-w-form="import">
      <label class="ws-label" for="ws-import-file">Export file (.zip or conversations.json)</label>
      <input type="file" id="ws-import-file" accept=".zip,.json,application/zip,application/json" required>
      <div class="ws-row"><button class="ws-btn primary" type="submit">Import</button><span id="ws-import-progress" class="ws-muted ws-small"></span></div>
    </form>
    ${r ? `<div class="ws-callout">${r.imported} conversation(s) imported from ${r.kind === 'chatgpt' ? 'ChatGPT' : 'Claude'}${r.duplicates ? `, ${r.duplicates} already here` : ''}${r.empty ? `, ${r.empty} empty skipped` : ''}.</div>` : ''}`;
}

function settingsHtml() {
  const theme = store.get('ws.theme', 'auto');
  return `
    <section class="ws-section"><div class="ws-section-h"><h2>Appearance</h2></div>
      <div class="ws-seg" role="radiogroup" aria-label="Theme">
        ${['auto', 'light', 'dark'].map((t) => `<label class="${theme === t ? 'on' : ''}"><input type="radio" name="ws-theme" value="${t}" ${theme === t ? 'checked' : ''} data-w-change="theme"> ${t === 'auto' ? 'Match system' : t[0].toUpperCase() + t.slice(1)}</label>`).join('')}
      </div>
    </section>
    <section class="ws-section"><div class="ws-section-h"><h2>Notifications</h2></div>
      <p class="ws-small">On the iPhone app, approvals, finished replies and usage limits arrive as push notifications. Turn them on in <button class="ws-link" data-w="monitor">Monitor → Settings</button> (the “Workspace” category is on unless you turn it off).</p>
    </section>
    <section class="ws-section"><div class="ws-section-h"><h2>Keyboard</h2></div>${shortcutsHtml()}</section>
    <section class="ws-section"><div class="ws-section-h"><h2>About</h2></div>
      <p class="ws-small">Everything runs on this PC: conversations are stored in a local database next to Agent Monitor’s settings. API keys are encrypted for your Windows account and never sent to this page.${W.boot.dryRun ? ' <strong>This copy runs in dry-run mode.</strong>' : ''}</p>
    </section>`;
}

function shortcutsHtml() {
  const rows = [
    ['Enter', 'Send'],
    ['Shift+Enter', 'New line'],
    ['Esc', 'Close a dialog or the menu; otherwise stop the running reply'],
    ['Ctrl+K', 'Search conversations'],
    ['Alt+N', 'New conversation'],
    ['Alt+↑ / Alt+↓', 'Previous / next conversation'],
    ['Ctrl+/', 'Side panel'],
    ['Ctrl+J', 'Event log'],
    ['?', 'This list'],
  ];
  return `<table class="ws-table ws-keys"><tbody>${rows.map(([k, v]) => `<tr><td><kbd>${esc(k)}</kbd></td><td>${esc(v)}</td></tr>`).join('')}</tbody></table>`;
}

function applyTheme() {
  const t = store.get('ws.theme', 'auto');
  if (t === 'auto') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', t);
}

// ------------------------------------------------------------------ log panel

function renderLog() {
  const el = $('#ws-log');
  if (!el) return;
  el.hidden = !W.logOpen;
  if (!W.logOpen) return;
  const rows = W.log
    .slice(-200)
    .reverse()
    .map((e) => {
      const conv = W.list.find((c) => c.id === e.conversationId);
      const detail = e.type === 'message.delta' ? `+${e.text.length} chars` : e.type === 'tool.output' ? `+${e.delta.length} chars output` : e.message?.status ?? e.message ?? '';
      return `<tr><td>${e.seq}</td><td>${esc(e.type)}</td><td>${esc(conv?.title ?? '')}</td><td>${esc(typeof detail === 'string' ? detail : '')}</td></tr>`;
    })
    .join('');
  el.innerHTML = `<div class="ws-log-h"><strong>Event log</strong><span class="ws-muted ws-small">Live events from the PC (secrets are removed before they are stored or sent).</span><span class="ws-grow"></span><button class="ws-icon-btn" data-w="log" aria-label="Close event log">${ICON.close}</button></div>
    <div class="ws-log-body"><table class="ws-table"><tbody>${rows || '<tr><td>No events yet.</td></tr>'}</tbody></table></div>`;
}

// ------------------------------------------------------------------ modals

function openModal(m) {
  W.modal = m;
  renderModal();
  setTimeout(() => $('#ws-modal [autofocus], #ws-modal textarea, #ws-modal input, #ws-modal button.primary')?.focus(), 0);
}
function closeModal() {
  W.modal = null;
  renderModal();
}

function renderModal() {
  const el = $('#ws-modal');
  if (!el) return;
  const m = W.modal;
  if (!m) {
    el.innerHTML = '';
    return;
  }
  let body = '';
  if (m.type === 'confirm') {
    body = `<h2 id="ws-modal-title">${esc(m.title)}</h2><p>${esc(m.text)}</p>
      <div class="ws-modal-actions"><button class="ws-btn" data-w="modal-close">Cancel</button><button class="ws-btn ${m.danger ? 'danger' : 'primary'}" data-w="modal-ok" autofocus>${esc(m.ok ?? 'OK')}</button></div>`;
  } else if (m.type === 'menu') {
    const c = W.conv.conversation;
    body = `<h2 id="ws-modal-title" class="ws-sr">Conversation actions</h2><div class="ws-menu" role="menu">
      <button role="menuitem" data-w="act-pin">${c.pinned ? 'Unpin' : 'Pin'}</button>
      <button role="menuitem" data-w="act-archive">${c.archived ? 'Move out of archive' : 'Archive'}</button>
      <button role="menuitem" data-w="act-export">Export as Markdown</button>
      <button role="menuitem" data-w="switch">Switch profile or model…</button>
      <button role="menuitem" data-w="mode">${c.mode === 'agent' ? 'Back to chat mode' : 'Agent mode…'}</button>
      <button role="menuitem" data-w="log">Event log</button>
      <button role="menuitem" class="danger" data-w="act-delete">Delete…</button>
    </div>`;
  } else if (m.type === 'switch') body = switchModalHtml(m);
  else if (m.type === 'agent') body = agentModalHtml(m);
  else if (m.type === 'profile') body = profileModalHtml(m);
  else if (m.type === 'keys') body = `<h2 id="ws-modal-title">Keyboard shortcuts</h2>${shortcutsHtml()}<div class="ws-modal-actions"><button class="ws-btn primary" data-w="modal-close">Close</button></div>`;
  el.innerHTML = `<div class="ws-backdrop" data-w="modal-close"></div><div class="ws-modal ${m.type === 'menu' ? 'menu' : ''}" role="dialog" aria-modal="true" aria-labelledby="ws-modal-title">${body}</div>`;
}

function switchModalHtml(m) {
  const profiles = (W.boot.profiles ?? []).filter((p) => p.enabled);
  const pv = m.preview;
  const to = profileById(m.toProfileId);
  const models = W.models.get(m.toProfileId) ?? [];
  const needsCheck = pv && (pv.crossProvider || pv.crossAccount);
  return `<h2 id="ws-modal-title">Switch profile or model</h2>
    <div class="ws-field"><label class="ws-label" for="ws-sw-profile">Continue with</label>
      <select id="ws-sw-profile" class="ws-select" data-w-change="sw-profile">
        ${profiles.map((p) => `<option value="${p.id}" ${p.id === m.toProfileId ? 'selected' : ''}>${esc(p.displayName)} — ${esc(PROVIDER_NAME[p.providerId])} · ${esc(p.billingLabel)}</option>`).join('')}
      </select></div>
    <div class="ws-field"><label class="ws-label" for="ws-sw-model">Model</label>
      <select id="ws-sw-model" class="ws-select" data-w-change="sw-model"><option value="">Default model</option>${models.map((x) => `<option value="${esc(x.id)}" ${x.id === m.model ? 'selected' : ''}>${esc(x.label || x.id)}</option>`).join('')}</select></div>
    ${!pv ? '<p class="ws-muted">Preparing what would be sent…</p>' : pv.strategy === 'native' ? '<p>Same profile: the conversation continues in its own session. Only the model changes.</p>' : `
      <div class="ws-field"><span class="ws-label">What the new session gets</span>
        <div class="ws-seg" role="radiogroup">${pv.strategies.filter((s) => s !== 'native').map((s) => `<label class="${pv.strategy === s ? 'on' : ''}"><input type="radio" name="ws-sw-strategy" value="${s}" ${pv.strategy === s ? 'checked' : ''} data-w-change="sw-strategy"> ${s === 'replay' ? 'Recent conversation' : 'Checkpoint summary'}</label>`).join('')}</div>
      </div>
      <ul class="ws-warnings">${pv.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>
      <label class="ws-label" for="ws-sw-text">Exactly this text is sent with your next message (you can edit it)</label>
      <textarea id="ws-sw-text" class="ws-textarea" rows="12">${esc(m.text ?? pv.text)}</textarea>
      <div class="ws-muted ws-small" id="ws-sw-count">${(m.text ?? pv.text).length.toLocaleString()} characters</div>
      ${needsCheck ? `<label class="ws-check"><input type="checkbox" id="ws-sw-consent"> I want to send this conversation content to ${esc(to?.displayName ?? 'the other profile')}${pv.crossProvider ? ' (a different provider)' : ' (a different account)'}.</label>` : ''}`}
    <div class="ws-modal-actions"><button class="ws-btn" data-w="modal-close">Cancel</button><button class="ws-btn primary" data-w="sw-go" ${pv ? '' : 'disabled'}>Switch</button></div>`;
}

function agentModalHtml(m) {
  const folders = folderOptions();
  return `<h2 id="ws-modal-title">Agent mode</h2>
    <p>In agent mode, ${esc(profileById(W.conv.conversation.activeProfileId)?.displayName ?? 'the agent')} can read files, change files and run commands in one folder. It asks you before running commands or changing files; you can allow once, allow for the session, or deny. The conversation so far stays.</p>
    <div class="ws-field"><label class="ws-label" for="ws-ag-folder">Folder</label>
      <select id="ws-ag-folder" class="ws-select"><option value="">Choose a folder…</option>${folders.map((d) => `<option value="${esc(d.path)}" ${d.path === m.folder ? 'selected' : ''}>${esc(d.name)} — ${esc(d.path)}</option>`).join('')}</select>
      ${W.admin ? '<input id="ws-ag-path" class="ws-input" placeholder="Or type a folder path on this PC">' : '<p class="ws-muted ws-small">From a phone you can pick folders this PC already knows.</p>'}
    </div>
    <div class="ws-modal-actions"><button class="ws-btn" data-w="modal-close">Cancel</button><button class="ws-btn primary" data-w="agent-go">Allow agent mode</button></div>`;
}

function profileModalHtml(m) {
  const p = m.id ? profileById(m.id) : null;
  const providerId = p?.providerId ?? m.providerId ?? 'codex';
  const cli = providerId === 'codex' || providerId === 'claude-code';
  const s = p?.settings ?? {};
  const prices = Object.entries(s.pricing ?? {}).map(([k, v]) => `${k} ${v.input} ${v.output}`).join('\n');
  return `<h2 id="ws-modal-title">${p ? `Edit ${esc(p.displayName)}` : 'Add profile'}</h2>
    <form class="ws-form" data-w-form="profile">
      ${p ? '' : `<label class="ws-label" for="pf-provider">Provider</label><select id="pf-provider" name="providerId" class="ws-select" data-w-change="pf-provider">${(W.boot.providers ?? []).map((x) => `<option value="${x.id}" ${x.id === providerId ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select>`}
      <label class="ws-label" for="pf-name">Name</label>
      <input id="pf-name" name="displayName" class="ws-input" required maxlength="80" value="${esc(p?.displayName ?? '')}" placeholder="e.g. ${esc(PROVIDER_NAME[providerId] ?? 'Profile')} — ${cli ? 'work account' : 'personal key'}">
      ${!p && cli ? `<label class="ws-check"><input type="checkbox" name="isolated" checked> Separate login (its own config folder). Leave on to keep this account apart from your normal ${esc(PROVIDER_NAME[providerId])} login.</label>` : ''}
      ${!cli ? `
        <label class="ws-label" for="pf-key">API key ${p?.hasKey ? '(saved — leave empty to keep it)' : ''}</label>
        <input id="pf-key" name="key" type="password" class="ws-input" autocomplete="off" spellcheck="false" placeholder="${providerId === 'anthropic-api' ? 'sk-ant-…' : 'sk-…'}">
        <p class="ws-muted ws-small">Stored encrypted for your Windows account (DPAPI), never in the database and never sent back to this page.</p>
        ${providerId === 'openai-api' ? `<label class="ws-label" for="pf-base">Endpoint (OpenAI-compatible)</label><input id="pf-base" name="baseUrl" class="ws-input" value="${esc(s.baseUrl ?? '')}" placeholder="https://api.openai.com/v1">` : ''}
        <label class="ws-label" for="pf-model">Default model</label><input id="pf-model" name="defaultModel" class="ws-input" value="${esc(s.defaultModel ?? '')}" placeholder="${providerId === 'anthropic-api' ? 'claude-opus-5-5' : 'a model id'}">
        <label class="ws-check"><input type="checkbox" name="apiEnabled" ${s.apiEnabled ? 'checked' : ''}> Allow API usage (billed per token to this key’s account)</label>
        ${providerId === 'anthropic-api' ? `<label class="ws-check"><input type="checkbox" name="serverFallback" ${s.serverFallback !== false ? 'checked' : ''}> If the model declines a request, let Anthropic retry it on a fallback model (beta; the reply shows which model answered)</label>` : ''}
        <div class="ws-row"><label class="ws-field-inline">Daily budget $<input name="dailyBudgetUsd" type="number" min="0" step="0.01" class="ws-input sm" value="${s.dailyBudgetUsd ?? ''}"></label>
        <label class="ws-field-inline">Monthly budget $<input name="monthlyBudgetUsd" type="number" min="0" step="0.01" class="ws-input sm" value="${s.monthlyBudgetUsd ?? ''}"></label></div>
        <label class="ws-label" for="pf-prices">Prices (one model per line: <code>model input output</code>, USD per million tokens)</label>
        <textarea id="pf-prices" name="pricing" class="ws-textarea" rows="3" placeholder="model-id 2.00 10.00">${esc(prices)}</textarea>
        <p class="ws-muted ws-small">Budgets are enforced from these prices. With a budget and no price for a model, that model is not used. Check prices on the provider’s pricing page.</p>` : ''}
      ${providerId === 'claude-code' ? `<label class="ws-check"><input type="checkbox" name="allowHeadless" ${s.allowHeadless ? 'checked' : ''}> Let the workspace run my Claude Code headless (claude -p) with its own login</label>
        <p class="ws-muted ws-small">Your unmodified Claude Code runs on this PC; the workspace never sees its credentials. With a claude.ai plan, Anthropic says this usage counts against your plan limits. Anthropic does not allow third-party apps to offer claude.ai login or route requests through plan credentials, which is why this is off by default and the terminal is offered instead.</p>` : ''}
      ${providerId === 'codex' && p ? `<label class="ws-check"><input type="checkbox" name="apiEnabled" ${s.apiEnabled ? 'checked' : ''}> Also allow Codex when it is signed in with an API key (billed per token)</label>` : ''}
      ${cli ? `<span class="ws-label">Agent mode approvals</span>
        <div class="ws-radio-list" role="radiogroup" aria-label="Agent mode approvals">
          <label class="ws-radio"><input type="radio" name="agentApprovals" value="ask" ${s.agentApprovals !== 'auto' ? 'checked' : ''}> <span>Ask before each command or change that is not read-only <span class="ws-muted ws-small">(recommended)</span></span></label>
          <label class="ws-radio"><input type="radio" name="agentApprovals" value="auto" ${s.agentApprovals === 'auto' ? 'checked' : ''}> <span>${providerId === 'codex' ? 'Let Codex work inside the chosen folder on its own (no network); ask only to go beyond it' : 'Let Claude Code edit files in the chosen folder on its own; still ask before commands'}</span></label>
        </div>` : ''}
      <div class="ws-modal-actions"><button type="button" class="ws-btn" data-w="modal-close">Cancel</button><button type="submit" class="ws-btn primary">${p ? 'Save' : 'Add'}</button></div>
    </form>`;
}

// ------------------------------------------------------------------ actions

async function act(fn, el) {
  el?.classList.add('busy');
  try {
    return await fn();
  } catch (e) {
    fail(e);
  } finally {
    el?.classList.remove('busy');
  }
}

async function openSwitch() {
  const c = W.conv.conversation;
  const m = { type: 'switch', toProfileId: c.activeProfileId ?? defaultProfile()?.id, model: c.model ?? '', preview: null, text: null };
  openModal(m);
  void loadModels(m.toProfileId).then(() => W.modal === m && renderModal());
  await refreshPreview(m);
}

async function refreshPreview(m, strategy) {
  m.preview = null;
  m.text = null;
  renderModal();
  try {
    m.preview = await api(`/api/ws/conversations/${W.conv.conversation.id}/handoff/preview`, { method: 'POST', body: { toProfileId: m.toProfileId, strategy } });
  } catch (e) {
    fail(e);
    closeModal();
    return;
  }
  if (W.modal === m) renderModal();
}

async function switchGo(el) {
  const m = W.modal;
  const pv = m.preview;
  const text = $('#ws-sw-text')?.value;
  if (pv.strategy !== 'native' && (pv.crossProvider || pv.crossAccount) && !$('#ws-sw-consent')?.checked) return toast('Tick the box to confirm sending this content.', 'warn');
  await act(async () => {
    await api(`/api/ws/conversations/${W.conv.conversation.id}/handoff`, { method: 'POST', body: { toProfileId: m.toProfileId, strategy: pv.strategy, text, model: m.model || undefined, confirm: true } });
    closeModal();
    toast(pv.strategy === 'native' ? 'Model changed.' : 'Switched. The context goes with your next message.');
  }, el);
}

async function modeToggle() {
  const c = W.conv.conversation;
  if (c.mode === 'agent') {
    await act(() => api(`/api/ws/conversations/${c.id}/mode`, { method: 'POST', body: { mode: 'chat' } }));
    return;
  }
  const p = profileById(c.activeProfileId);
  if (p && !p.capabilities.agent) return toast(`${p.displayName} can only chat. Switch to Codex or Claude Code first.`, 'warn');
  openModal({ type: 'agent', folder: c.workingDir ?? '' });
}

async function agentGo(el) {
  const folder = ($('#ws-ag-path')?.value ?? '').trim() || $('#ws-ag-folder').value;
  if (!folder) return toast('Choose a folder.', 'warn');
  await act(async () => {
    await api(`/api/ws/conversations/${W.conv.conversation.id}/mode`, { method: 'POST', body: { mode: 'agent', workingDir: folder, confirm: true } });
    closeModal();
  }, el);
}

function parsePrices(text) {
  const out = {};
  for (const line of String(text || '').split('\n')) {
    const [model, i, o] = line.trim().split(/\s+/);
    if (!model) continue;
    const input = Number(i);
    const output = Number(o);
    if (!Number.isFinite(input) || !Number.isFinite(output)) throw new Error(`Prices: “${line.trim()}” needs a model id and two numbers.`);
    out[model] = { input, output };
  }
  return out;
}

async function saveProfile(form) {
  const m = W.modal;
  const fd = new FormData(form);
  const p = m.id ? profileById(m.id) : null;
  const providerId = p?.providerId ?? fd.get('providerId');
  const cli = providerId === 'codex' || providerId === 'claude-code';
  const settings = {};
  if (!cli) {
    settings.baseUrl = fd.get('baseUrl') || null;
    settings.defaultModel = fd.get('defaultModel') || null;
    settings.apiEnabled = fd.get('apiEnabled') === 'on';
    settings.dailyBudgetUsd = fd.get('dailyBudgetUsd') === '' ? null : Number(fd.get('dailyBudgetUsd'));
    settings.monthlyBudgetUsd = fd.get('monthlyBudgetUsd') === '' ? null : Number(fd.get('monthlyBudgetUsd'));
    settings.pricing = parsePrices(fd.get('pricing'));
    if (providerId === 'anthropic-api') settings.serverFallback = fd.get('serverFallback') === 'on';
  }
  if (providerId === 'claude-code') settings.allowHeadless = fd.get('allowHeadless') === 'on';
  if (cli) settings.agentApprovals = fd.get('agentApprovals') === 'auto' ? 'auto' : 'ask';
  if (providerId === 'codex' && p) settings.apiEnabled = fd.get('apiEnabled') === 'on';
  const turningOn = (k) => settings[k] && !(p?.settings?.[k]);
  const confirmText = turningOn('apiEnabled')
    ? 'This profile may then send requests that are billed per token to the API account. Continue?'
    : turningOn('allowHeadless')
      ? 'The workspace will run your own Claude Code (claude -p) with its own login. With a claude.ai plan this counts against your plan limits. Continue?'
      : settings.agentApprovals === 'auto' && p?.settings?.agentApprovals !== 'auto'
        ? 'In agent mode this profile will then change files in the chosen folder without asking first. Continue?'
        : null;
  if (confirmText && !confirm(confirmText)) return;
  let id = p?.id;
  if (!p) {
    const created = await api('/api/ws/profiles', { method: 'POST', body: { providerId, displayName: fd.get('displayName'), isolated: fd.get('isolated') === 'on', settings: { ...settings, apiEnabled: false, allowHeadless: false, agentApprovals: 'ask' } } });
    id = created.id;
  }
  const key = String(fd.get('key') ?? '').trim();
  if (key) await api(`/api/ws/profiles/${id}/key`, { method: 'PUT', body: { key } });
  await api(`/api/ws/profiles/${id}`, { method: 'PATCH', body: { displayName: fd.get('displayName'), settings, confirm: !!confirmText } });
  closeModal();
  await loadStatuses(true);
  W.models.delete(id);
  render();
  toast(p ? 'Saved.' : 'Profile added.');
}

// ------------------------------------------------------------------ events

document.addEventListener('click', async (e) => {
  if (e.target.closest('[data-ws-open]')) {
    showWorkspace();
    return;
  }
  const el = e.target.closest('[data-w]');
  if (!el || !document.getElementById('ws')?.contains(el)) return;
  const d = el.dataset;
  switch (d.w) {
    case 'new':
      newConversation();
      break;
    case 'open':
      await openConv(d.id);
      break;
    case 'drawer':
      W.drawer = true;
      render();
      break;
    case 'drawer-close':
      W.drawer = false;
      render();
      break;
    case 'project':
      W.project = d.id;
      await loadList();
      renderSide();
      break;
    case 'archived':
      W.archived = !W.archived;
      await loadList();
      renderSide();
      break;
    case 'view':
      W.view = d.view;
      store.set('ws.view', d.view);
      W.drawer = false;
      if (d.view === 'usage') W.usage = null;
      render();
      if (d.view === 'accounts') void loadStatuses();
      break;
    case 'monitor':
      showMonitor(true);
      break;
    case 'reload':
      location.reload();
      break;
    case 'panel':
      W.panelOpen = !W.panelOpen;
      store.set('ws.panelOpen', W.panelOpen ? '1' : '');
      render();
      break;
    case 'panel-tab':
      W.panel = d.tab;
      store.set('ws.panel', d.tab);
      if (d.tab === 'usage') W.usage = null;
      if (d.tab === 'changes') W.diff = null;
      renderPanel();
      break;
    case 'diff-refresh':
      W.diff = null;
      renderPanel();
      break;
    case 'jump':
      scrollToEnd(true);
      break;
    case 'copy-code': {
      const code = document.getElementById(d.code)?.textContent ?? '';
      await copy(code);
      el.textContent = 'Copied';
      setTimeout(() => (el.textContent = 'Copy'), 1500);
      break;
    }
    case 'copy-msg': {
      const m = W.conv?.messages.find((x) => x.id === d.id);
      if (m) await copy(m.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n\n'));
      toast('Copied.');
      break;
    }
    case 'retry':
      await act(() => api(`/api/ws/conversations/${W.conv.conversation.id}/retry`, { method: 'POST', body: {} }), el);
      break;
    case 'stop':
      await act(() => api(`/api/ws/conversations/${W.conv.conversation.id}/interrupt`, { method: 'POST', body: {} }), el);
      break;
    case 'steer': {
      const input = $('#ws-input');
      const text = input.value.trim();
      if (!text) return toast('Type what to add first.', 'warn');
      await act(async () => {
        await api(`/api/ws/conversations/${W.conv.conversation.id}/steer`, { method: 'POST', body: { text } });
        input.value = '';
        store.set(draftKey(), null);
      }, el);
      break;
    }
    case 'perm': {
      if (d.d === 'allow-session' && !confirm('Allow this kind of action for the rest of this session, without asking again?')) return;
      await act(() => api(`/api/ws/conversations/${W.conv.conversation.id}/permissions/${encodeURIComponent(d.pid)}`, { method: 'POST', body: { decision: d.d } }), el);
      break;
    }
    case 'attach':
      $('#ws-file')?.click();
      break;
    case 'unattach':
      W.attachments.splice(Number(d.i), 1);
      $('#ws-attach-list').innerHTML = attachHtml();
      break;
    case 'switch':
      if (W.conv) await openSwitch();
      break;
    case 'mode':
      if (W.modal?.type === 'menu') closeModal();
      await modeToggle();
      break;
    case 'menu':
      openModal({ type: 'menu' });
      break;
    case 'log':
      if (W.modal) closeModal();
      W.logOpen = !W.logOpen;
      renderLog();
      break;
    case 'act-pin':
      closeModal();
      await act(() => api(`/api/ws/conversations/${W.conv.conversation.id}`, { method: 'PATCH', body: { pinned: !W.conv.conversation.pinned } }));
      break;
    case 'act-archive':
      closeModal();
      await act(() => api(`/api/ws/conversations/${W.conv.conversation.id}`, { method: 'PATCH', body: { archived: !W.conv.conversation.archived } }));
      await loadList();
      renderSide();
      break;
    case 'act-export': {
      closeModal();
      const c = W.conv.conversation;
      await act(() => download(`/api/ws/conversations/${c.id}/export`, `${c.title.replace(/[^\w .-]/g, '_').slice(0, 60) || 'conversation'}.md`));
      break;
    }
    case 'act-delete':
      openModal({ type: 'confirm', title: 'Delete this conversation?', text: 'It is removed from this PC, with its messages. This can’t be undone. (Native Codex or Claude Code sessions are not deleted.)', ok: 'Delete', danger: true, onOk: async () => {
        await api(`/api/ws/conversations/${W.conv.conversation.id}`, { method: 'DELETE' });
        newConversation();
      } });
      break;
    case 'modal-close':
      closeModal();
      break;
    case 'modal-ok': {
      const m = W.modal;
      await act(async () => {
        await m.onOk?.();
        if (W.modal === m) closeModal();
      }, el);
      break;
    }
    case 'sw-go':
      await switchGo(el);
      break;
    case 'agent-go':
      await agentGo(el);
      break;
    case 'add-folder': {
      const v = $('#ws-new-path').value.trim();
      if (!v) return;
      await act(async () => {
        const proj = await api('/api/ws/projects', { method: 'POST', body: { path: v } });
        await loadFolders();
        W.newForm.folder = proj.path;
        useProjectProfile(proj.path);
        renderMain();
      }, el);
      break;
    }
    case 'claude-terminal': {
      const folder = d.folder || $('#ws-term-folder')?.value;
      if (!folder) return toast('Choose a folder.', 'warn');
      await act(async () => {
        const r = await api('/api/launch', { method: 'POST', body: { agent: 'claude', cwd: folder, remote: true } });
        toast(r.message || (r.ok ? 'Started.' : 'Could not start.'), r.ok ? 'ok' : 'error');
      }, el);
      break;
    }
    case 'resume-profile':
      await act(async () => {
        await api(`/api/ws/profiles/${d.id}/resume`, { method: 'POST', body: {} });
        W.usage = null;
        await loadUsage();
        toast('Resumed. If the limit has not reset yet, the next message is refused and it pauses again.');
      }, el);
      break;
    case 'statuses':
      await act(() => loadStatuses(true), el);
      render();
      break;
    case 'update-program':
      await updateProgram(d.id, el);
      break;
    case 'add-profile':
      openModal({ type: 'profile', providerId: 'codex' });
      break;
    case 'edit-profile':
      openModal({ type: 'profile', id: d.id });
      break;
    case 'login':
      await act(async () => {
        const r = await api(`/api/ws/profiles/${d.id}/login`, { method: 'POST', body: {} });
        toast(r.message);
      }, el);
      break;
    case 'default-profile':
      await act(() => api(`/api/ws/profiles/${d.id}`, { method: 'PATCH', body: { isDefault: true } }), el);
      break;
    case 'toggle-profile': {
      const p = profileById(d.id);
      await act(() => api(`/api/ws/profiles/${d.id}`, { method: 'PATCH', body: { enabled: !p.enabled } }), el);
      break;
    }
    case 'remove-project': {
      const pr = (W.boot.projects ?? []).find((x) => x.id === d.id);
      if (!pr) return;
      openModal({ type: 'confirm', title: `Remove ${pr.name}?`, text: 'It leaves the project list. The folder and its conversations are not touched.', ok: 'Remove', onOk: async () => {
        await api(`/api/ws/projects/${d.id}`, { method: 'DELETE' });
      } });
      break;
    }
    case 'remove-profile': {
      const p = profileById(d.id);
      openModal({ type: 'confirm', title: `Remove ${p.displayName}?`, text: p.isolated ? 'Its own config folder, with its login, is deleted from this PC. Conversations stay.' : 'The profile is removed from the workspace. Your normal CLI login is not touched. Conversations stay.', ok: 'Remove', danger: true, onOk: async () => {
        await api(`/api/ws/profiles/${d.id}`, { method: 'DELETE' });
      } });
      break;
    }
  }
});

document.addEventListener('change', async (e) => {
  const el = e.target;
  if (!document.getElementById('ws')?.contains(el)) return;
  const k = el.dataset.wChange;
  if (el.id === 'ws-file') {
    await attachFiles([...el.files]);
    el.value = '';
    return;
  }
  if (!k) return;
  switch (k) {
    case 'model':
      await act(() => api(`/api/ws/conversations/${W.conv.conversation.id}`, { method: 'PATCH', body: { model: el.value || null } }));
      break;
    case 'new-model':
      W.newForm.model = el.value;
      break;
    case 'new-profile':
      W.newForm.profileId = el.value;
      W.newForm.model = '';
      if (!profileById(el.value)?.capabilities?.agent) W.newForm.mode = 'chat';
      renderMain();
      void loadModels(el.value);
      break;
    case 'new-mode':
      W.newForm.mode = el.value;
      renderMain();
      break;
    case 'new-folder':
      W.newForm.folder = el.value;
      if (useProjectProfile(el.value)) renderMain();
      break;
    case 'sw-profile':
      W.modal.toProfileId = el.value;
      W.modal.model = '';
      void loadModels(el.value).then(() => W.modal?.type === 'switch' && renderModal());
      await refreshPreview(W.modal);
      break;
    case 'sw-model':
      W.modal.model = el.value;
      break;
    case 'sw-strategy':
      await refreshPreview(W.modal, el.value);
      break;
    case 'project-profile':
      await act(() => api(`/api/ws/projects/${el.dataset.id}`, { method: 'PATCH', body: { defaultProfileId: el.value || null } }));
      break;
    case 'theme':
      store.set('ws.theme', el.value === 'auto' ? null : el.value);
      applyTheme();
      renderMain();
      break;
    case 'pf-provider':
      W.modal.providerId = el.value;
      renderModal();
      break;
  }
});

document.addEventListener('input', (e) => {
  const el = e.target;
  if (el.id === 'ws-input') {
    autosize(el);
    store.set(draftKey(), el.value);
  } else if (el.id === 'ws-search') {
    W.query = el.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(async () => {
      await loadList();
      renderSide();
      const s = $('#ws-search');
      s?.focus();
      s?.setSelectionRange(s.value.length, s.value.length);
    }, 250);
  } else if (el.id === 'ws-sw-text') {
    W.modal.text = el.value;
    const c = $('#ws-sw-count');
    if (c) c.textContent = `${el.value.length.toLocaleString()} characters`;
  }
});
let searchTimer;

document.addEventListener('focusout', async (e) => {
  if (e.target.id === 'ws-title' && W.conv) {
    const v = e.target.value.trim();
    if (v && v !== W.conv.conversation.title) await act(() => api(`/api/ws/conversations/${W.conv.conversation.id}`, { method: 'PATCH', body: { title: v } }));
  }
});

document.addEventListener('submit', async (e) => {
  const form = e.target;
  const k = form.dataset?.wForm;
  if (!k) return;
  e.preventDefault();
  if (k === 'send') await send();
  else if (k === 'profile') await act(() => saveProfile(form), form.querySelector('[type=submit]'));
  else if (k === 'policy') {
    const fd = new FormData(form);
    await act(async () => {
      W.usage.policy = await api('/api/ws/policy', {
        method: 'PATCH',
        body: {
          preferSubscription: fd.get('preferSubscription') === 'on',
          pauseOnExhausted: fd.get('pauseOnExhausted') === 'on',
          resumeAfterReset: fd.get('resumeAfterReset') === 'on',
          notifyOnExhausted: fd.get('notifyOnExhausted') === 'on',
          notifyAtPercent: Number(fd.get('notifyAtPercent')),
        },
      });
      toast('Policy saved.');
    }, form.querySelector('[type=submit]'));
  } else if (k === 'import') {
    const file = $('#ws-import-file').files[0];
    if (!file) return;
    const prog = $('#ws-import-progress');
    await act(async () => {
      W.importResult = await upload('/api/ws/import', file, (f) => (prog.textContent = f < 1 ? `Uploading ${Math.round(f * 100)}%` : 'Reading the export…'));
      prog.textContent = '';
      await loadList();
      render();
    }, form.querySelector('[type=submit]'));
  }
});

document.addEventListener('keydown', async (e) => {
  if (document.body.classList.contains('v-monitor') || !W.ready) return;
  const typing = ['TEXTAREA', 'INPUT', 'SELECT'].includes(document.activeElement?.tagName);
  if (e.key === 'Escape') {
    if (W.modal) return closeModal();
    if (W.drawer) {
      W.drawer = false;
      return render();
    }
    if ((document.activeElement?.id === 'ws-input' || !typing) && W.view === 'chat' && W.conv && runOf(W.conv.conversation.id)) {
      e.preventDefault();
      await act(() => api(`/api/ws/conversations/${W.conv.conversation.id}/interrupt`, { method: 'POST', body: {} }));
    }
    return;
  }
  if (e.target.id === 'ws-input' && e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    if (W.conv && runOf(W.conv.conversation.id)) return toast('A reply is running. Stop it, or use “Add to turn”.', 'warn');
    return send();
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    W.drawer = isMobile();
    if (isMobile()) render();
    $('#ws-search')?.focus();
  } else if (e.altKey && e.key.toLowerCase() === 'n') {
    e.preventDefault();
    newConversation();
  } else if ((e.ctrlKey || e.metaKey) && e.key === '/') {
    e.preventDefault();
    W.panelOpen = !W.panelOpen;
    store.set('ws.panelOpen', W.panelOpen ? '1' : '');
    render();
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'j') {
    e.preventDefault();
    W.logOpen = !W.logOpen;
    renderLog();
  } else if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
    e.preventDefault();
    const i = W.list.findIndex((c) => c.id === W.current);
    const next = W.list[Math.max(0, Math.min(W.list.length - 1, i + (e.key === 'ArrowUp' ? -1 : 1)))];
    if (next) await openConv(next.id);
  } else if (e.key === '?' && !typing) {
    openModal({ type: 'keys' });
  } else if (e.key === 'Tab' && W.modal) {
    // Keep focus inside the dialog.
    const items = $$('#ws-modal button, #ws-modal input, #ws-modal select, #ws-modal textarea').filter((x) => !x.disabled);
    if (!items.length) return;
    const i = items.indexOf(document.activeElement);
    if (e.shiftKey && i <= 0) {
      e.preventDefault();
      items[items.length - 1].focus();
    } else if (!e.shiftKey && i === items.length - 1) {
      e.preventDefault();
      items[0].focus();
    }
  }
});

document.addEventListener('paste', async (e) => {
  if (e.target.id !== 'ws-input') return;
  const files = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith('image/'));
  if (!files.length) return;
  const p = profileById(W.conv?.conversation.activeProfileId ?? W.newForm.profileId);
  if (!p?.capabilities?.images) return toast(`${p?.displayName ?? 'This profile'} can’t take images.`, 'warn');
  e.preventDefault();
  await attachFiles(files);
});

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const t = document.createElement('textarea');
    t.value = text;
    document.body.append(t);
    t.select();
    document.execCommand('copy');
    t.remove();
  }
}

// ------------------------------------------------------------------ workspace vs monitor, links

/** Shows the session monitor; `remember` makes it the view the app opens with next time. */
function showMonitor(remember = false) {
  document.body.classList.add('v-monitor');
  if (remember) {
    store.set('ws.surface', 'monitor');
    window.scrollTo(0, 0);
  }
}

function showWorkspace() {
  document.body.classList.remove('v-monitor');
  store.set('ws.surface', 'workspace');
  if (!W.ready) void boot();
  else render();
}

/** Workspace links: #c=<conversation>, #usage, #accounts, #new. Returns true if it opened a conversation. */
function takeHash() {
  const h = location.hash.slice(1);
  if (!h) return false;
  const params = new URLSearchParams(h);
  let opened = false;
  if (params.get('c')) {
    showWorkspace();
    void openConv(params.get('c'));
    opened = true;
  } else if (h === 'usage' || h === 'accounts' || h === 'import' || h === 'settings') {
    showWorkspace();
    W.view = h;
    render();
  } else if (h === 'new') {
    showWorkspace();
    newConversation();
  } else if (h === 'monitor') showMonitor(true);
  else return false;
  history.replaceState(null, '', location.pathname + location.search);
  return opened;
}

addEventListener('hashchange', () => {
  if (W.ready) takeHash();
});
addEventListener('agentmonitor:paired', () => {
  showWorkspace();
});
addEventListener('agentmonitor:unpaired', () => {
  live.stop();
  W.ready = false;
  W.boot = null;
  showMonitor();
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && W.ready && W.conn !== 'live') live.reconnectNow();
});
addEventListener('online', () => W.ready && live.reconnectNow());
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data?.type !== 'open' || !e.data.url) return;
    const u = new URL(e.data.url, location.origin);
    if (u.hash && /^#(c=|usage|accounts|new)/.test(u.hash)) {
      history.replaceState(null, '', u.pathname + u.hash);
      takeHash();
    }
  });
}
addEventListener('resize', () => {
  if (!isMobile() && W.drawer) {
    W.drawer = false;
    render();
  }
});

// Start: the workspace unless the user last chose the monitor (or the page was opened for it).
const wantsMonitor = /^#(pc|agents|pair=|s=|monitor)/.test(location.hash) || (store.get('ws.surface') === 'monitor' && !/^#(c=|usage|accounts|new)/.test(location.hash));
if (wantsMonitor) showMonitor();
else document.body.classList.remove('v-monitor');
void boot();
