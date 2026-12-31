// The AI workspace: conversations with Codex, Claude Code, Antigravity and API providers, in chat or agent mode.
// Plain modules, no framework. Everything shown comes from the PC; nothing here talks to a provider directly.
//
// One computer is viewed at a time (W.hostId, empty for the PC that serves this page). hapi() and at() address it; what
// belongs to another computer reaches this page through the PC, never directly.
import { api, ApiError, blobUrl, download, fetchBlob, fetchText, hostPath, LiveStream, profileName, settle, token, upload } from './api.js';
import { answersOf, applyInput, askHtml, newDraft } from './ask.js';
import { backupsHtml, restoreModal } from './backups.js';
import { filesHtml, pageModal } from './browse.js';
import { accepted, attachmentHtml, changesHtml, diffHtml, MAX_FILES, readyFiles, refusal, takesAny, textFileModal, undoModal, undoProblemHtml } from './files.js';
import { contextText, freshBannerHtml, freshModal, summaryOf, summaryRequest } from './fresh.js';
import { activeHtml, addHostModal, hostsHtml, moveFiles, moveModal, STATUS } from './hosts.js';
import { chosen as chosenLocal, keyOf as localKey, localBarHtml, localHtml, localListHtml, newLocal, pickable } from './import.js';
import { shortLimits } from './limits.js';
import { esc, renderMarkdown } from './markdown.js';
import { chosenLevel, keepLevel, levelName, levelsOf } from '../efforts.js';
import { updateHtml, updateNoteHtml } from './update.js';
import { holdPage, justRenewed } from '../version.js';
import { action, choose, chosen, fromPC, LANGUAGES, LOCALE, note, reason, T, tr } from '../i18n/index.js';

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
  /** May the viewed computer be administered from here? Only the PC itself, never a remote one. */
  admin: false,
  localAdmin: false,
  /** What this phone may do on the PC beyond conversations. Turned on there; everything on the PC itself. */
  may: { folders: false, updates: false, files: false },
  files: null,
  newFolder: null,
  /** The agents' own conversations on this PC, on the Import page. */
  toImport: null,
  /** The PC that serves this page, and every computer it knows (undefined list: this device may not use others). */
  local: null,
  hosts: [],
  hostId: '',
  /** Show the conversations of all computers in the sidebar. */
  all: store.get('ws.all') === '1',
  /** Conversations and running replies of the computers not being viewed. In memory only. */
  others: new Map(),
  /** Why the viewed computer can't be shown at all. */
  down: null,
  load: 0,
  /** Questions for a web app: answers being typed or pasted, answered ones that are open again, and questions with the whole conversation. */
  /** Answers in the making, per question card. */
  askDrafts: new Map(),
  webDrafts: new Map(),
  webOpen: new Set(),
  webFull: new Map(),
  /** Messages whose arrival is not certain: { key, requestId, conv, text } */
  unsure: [],
  sending: false,
  info: null,
  devices: null,
  pairing: null,
  /** Counts the updates of `hosts` that the PC sent by itself. */
  hostsNews: 0,
  audit: null,
  external: null,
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
  /** Profile -> the newest reading of its plan's limits. */
  limits: new Map(),
  limitsAt: 0,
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
  /** The earlier message that is being changed: { id, text, before: attachments of the message that was being written }. */
  editing: null,
  /** Backups of this PC (Settings). */
  backups: null,
  stick: true,
  conn: 'connecting',
  newForm: { profileId: '', mode: 'chat', folder: '', model: '', effort: '' },
  importResult: null,
  /** The conversations the agents keep on this PC, and which of them are chosen (see import.js). */
  local: null,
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
const LOGO = { codex: 'X', 'claude-code': 'C', antigravity: 'G', opencode: 'o', 'gemini-web': '✦', ollama: '◍', 'openai-api': 'O', 'anthropic-api': 'A', 'gemini-api': 'g' };
const PROVIDER_NAME = { codex: 'Codex', 'claude-code': 'Claude Code', antigravity: 'Antigravity', opencode: 'opencode', 'gemini-web': tr('Gemini (web)'), ollama: 'Ollama', 'openai-api': 'OpenAI API', 'anthropic-api': 'Anthropic API', 'gemini-api': 'Gemini API' };
const AGENT_NAME = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity', opencode: 'opencode' };
/** What a profile can do, by the names the PC uses. */
const CAPS = { chat: tr('chat'), agent: tr('agent'), streaming: tr('streaming'), interrupt: tr('interrupt'), steer: tr('steer'), resume: tr('resume'), images: tr('images'), pdf: tr('PDFs'), permissions: tr('permissions'), diff: tr('diff') };
const SESSION_STATUS = { idle: tr('idle'), running: tr('running'), closed: tr('closed') };
const BILLING = { subscription: tr('Subscription'), api_credit: tr('API credits'), pay_as_you_go: tr('API (pay as you go)'), local: tr('Local') };
/** Web apps that answer by the user's own hands. The address is fixed here: it never comes from another computer. */
const WEB_APP = { 'gemini-web': { name: 'Gemini', url: 'https://gemini.google.com/app' } };
const OFFICIAL_APPS = [
  { name: 'ChatGPT', url: 'https://chatgpt.com/', note: tr('OpenAI’s web app, with your ChatGPT history and memory.') },
  { name: 'Claude', url: 'https://claude.ai/', note: tr('Anthropic’s web app, with your claude.ai projects and history.') },
  { name: 'Codex (cloud)', url: 'https://chatgpt.com/codex', note: tr('Codex tasks that run in OpenAI’s cloud.') },
  { name: 'Antigravity', url: 'https://antigravity.google/', note: tr('Google’s own app and Remote Control. Conversations started there stay there.') },
  { name: 'Gemini', url: 'https://gemini.google.com/', note: tr('Google’s chat app, separate from Antigravity.') },
];

// ------------------------------------------------------------------ helpers

function ago(t) {
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 60) return tr('now');
  if (s < 3600) return tr('{0}m', Math.floor(s / 60));
  if (s < 86400) return tr('{0}h', Math.floor(s / 3600));
  if (s < 86400 * 7) return tr('{0}d', Math.floor(s / 86400));
  return new Date(t).toLocaleDateString(LOCALE);
}
function clock(t) {
  const d = new Date(t);
  const today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString(LOCALE, { hour: '2-digit', minute: '2-digit' }) : d.toLocaleString(LOCALE, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}
function num(n) {
  if (n != null) n = Number(n);
  return n == null ? '—' : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}k` : String(n);
}
function usd(n) {
  if (n != null) n = Number(n);
  return n == null ? '—' : n < 0.01 && n > 0 ? '<$0.01' : `$${n.toFixed(2)}`;
}
function logo(pid) {
  return `<span class="ws-logo p-${esc(pid)}" aria-hidden="true">${LOGO[pid] ?? '?'}</span>`;
}
/** The titles that the PC gives by itself; any other title is shown as it is. */
const convTitle = (title) => (title === 'New conversation' ? tr('New conversation') : title === 'Untitled' ? tr('Untitled') : title);
function profileById(id) {
  return W.boot?.profiles.find((p) => p.id === id);
}
function runOf(cid) {
  return W.runs.find((r) => r.conversationId === cid);
}
/** A path on the computer being viewed. */
function at(path, key = W.hostId) {
  return hostPath(key, path);
}
function hapi(path, opts) {
  return api(at(path), opts);
}
/** Is an answer that was asked for before still wanted, or is another computer being viewed by now? */
function sameHost() {
  const n = W.load;
  return () => n === W.load;
}
const multi = () => W.hosts.length > 1;
const keyOf = (h) => (h.type === 'local' ? '' : h.id);
function hostOf(key = W.hostId) {
  return W.hosts.find((h) => keyOf(h) === key);
}
function hostName(key = W.hostId) {
  return hostOf(key)?.displayName ?? (key ? tr('the other computer') : (W.local?.name ?? tr('This PC')));
}
/** "this PC", or the name of the computer being viewed. */
const place = () => (W.hostId ? hostName() : tr('this PC'));
function hostTag(key = W.hostId) {
  return multi() ? T`<span class="ws-tag host" title="Runs on ${esc(hostName(key))}">${esc(hostName(key))}</span>` : '';
}
function providerOf(pid) {
  return W.boot?.providers?.find((p) => p.id === pid);
}
/** Profiles worth offering: not those whose program is missing on that computer. */
function offered(profiles, keep) {
  return profiles.filter((p) => p.enabled && (p.id === keep || W.statuses.get(p.id)?.installed !== false));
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
  if (e?.code === 'no_hosts' && W.hosts.length) {
    // The PC no longer lets this device use the others.
    W.hosts = [];
    W.others.clear();
    if (W.hostId) void viewHost('');
    else render();
  }
  toast(e instanceof ApiError || e instanceof Error ? e.message : String(e), 'error');
}
function announce(text) {
  const el = $('#ws-live');
  if (el) el.textContent = text;
}

// ------------------------------------------------------------------ boot and data

async function loadRights() {
  const before = JSON.stringify(W.may);
  try {
    const d = W.localAdmin ? undefined : (await api('/api/whoami')).device;
    W.may = Object.fromEntries(['folders', 'updates', 'files'].map((r) => [r, W.localAdmin || !!d?.[r]]));
  } catch {
    return; // asked again with the next connection
  }
  if (!W.may.files && (W.view === 'files' || (W.view === 'import' && !W.localAdmin))) W.view = 'chat';
  if (!W.may.files) W.files = null;
  if (JSON.stringify(W.may) === before) return;
  if (W.ready) void loadFolders(), void checkNet(), render();
}

/** Those are for this PC only, not for the computers it is paired with. */
const mayHere = (right) => !W.hostId && W.may[right];

holdPage(
  () => W.ready && (W.sending || !!W.editing || W.attachments.length > 0 || !!W.modal || W.unsure.length > 0 || !!W.newFolder || !!W.toImport?.busy || (W.view === 'chat' && !W.conv && !!store.get('ws.draft.new'))),
);

async function boot() {
  try {
    W.boot = await api('/api/ws/bootstrap');
  } catch (e) {
    // Without an answer a phone that is not paired gets the monitor's page about that. The PC's own page needs no token: it tries again.
    const own = ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname);
    if (e.status === 401 || (e.status === 0 && !token() && !own)) return showMonitor();
    if (e.status === 404) return showMonitor(); // this PC runs without the workspace
    $('#ws-main').innerHTML = T`<div class="ws-empty"><h2>Can’t reach the PC</h2><p>${esc(e.message)}</p><button class="ws-btn" data-w="reload">Try again</button></div>`;
    setTimeout(boot, 5000);
    return;
  }
  W.admin = W.localAdmin = W.boot.admin;
  await loadRights();
  W.local = W.boot.host ?? null;
  W.hosts = W.boot.hosts ?? [];
  W.hostId = '';
  W.runs = W.boot.runs;
  W.ready = true;
  learnLimits(W.boot.profiles);
  document.body.classList.toggle('ws-phone', !W.localAdmin);
  live.start(W.boot.epoch, W.boot.seq);
  if (!multi()) W.all = false;
  if (takeHash()) return void (loadOthers(), checkNet());
  const last = store.get('ws.host', '');
  if (last && W.hosts.some((h) => h.id === last)) await viewHost(last);
  else {
    await loadList();
    await openLast();
    render();
    void loadStatuses();
    void loadFolders();
  }
  void loadOthers();
  void checkNet();
}

async function openLast() {
  if (W.view !== 'chat') return;
  const last = store.get(currentKey());
  if (last && W.list.some((c) => c.id === last)) await openConv(last, false);
}

const currentKey = (key = W.hostId) => (key ? `ws.current@${key}` : 'ws.current');

/** Events that change lists. Applying one twice does no harm. */
const LIST_EVENTS = new Set(['conversation.updated', 'conversation.deleted', 'runs.updated', 'workspace.restored']);

async function loadList() {
  const same = sameHost();
  const q = new URLSearchParams();
  if (W.query) q.set('q', W.query);
  if (W.project && !W.all) q.set('projectId', W.project);
  if (W.archived) q.set('archived', '1');
  const r = await hapi(`/api/ws/conversations?${q}`);
  if (!same()) return;
  W.list = r.conversations;
  W.runs = r.runs;
  // What happened while the list was on its way.
  for (const e of W.log.filter((x) => x.seq > r.seq && LIST_EVENTS.has(x.type))) onEvent(e, true);
}

// ------------------------------------------------------------------ computers

/** Shows another computer: everything on the page is loaded from it. `then` opens something there. */
async function viewHost(key, then = {}) {
  W.load++;
  const same = sameHost();
  store.set('ws.host', key || null);
  if (then.conv) store.set(currentKey(key), then.conv); // also when it can only be opened later
  Object.assign(W, {
    hostId: key, down: null, admin: key ? false : W.localAdmin, list: [], runs: [], current: null, conv: null, folders: [], project: '', archived: false,
    diff: null, liveDiff: null, usage: null, log: [], attachments: [], editing: null, modal: null, drawer: false, stick: true,
  });
  W.statuses.clear();
  W.limits.clear();
  W.models.clear();
  W.newForm = { profileId: '', mode: 'chat', folder: '', model: '', effort: '' };
  if (key && ['import', 'files', 'hosts', 'active'].includes(W.view)) W.view = 'chat';
  if (then.view) W.view = then.view;
  W.boot = { profiles: [], providers: W.boot?.providers ?? [], projects: [], programs: [], runs: [] };
  const h = hostOf(key);
  if (key && h?.status !== 'online') {
    W.down = fromPC(h?.problem) ?? STATUS[h?.status]?.label ?? tr('It is not connected.');
    return render();
  }
  W.down = '…';
  render();
  try {
    const b = await hapi('/api/ws/bootstrap');
    if (!same()) return;
    W.boot = b;
    W.admin = key ? false : b.admin;
    learnLimits(b.profiles);
    W.runs = b.runs;
    await loadList();
  } catch (e) {
    if (!same()) return;
    W.down = e.message;
    return render();
  }
  if (!same()) return;
  W.down = null;
  if (then.conv) await openConv(then.conv);
  else if (!then.fresh) await openLast();
  if (!same()) return;
  render();
  void loadStatuses();
  void loadFolders();
  scheduleOthers();
}

/** The other computers' conversations: for "All computers", and to say when one needs an answer. */
async function loadOthers() {
  clearTimeout(othersTimer);
  if (!multi()) return;
  const q = W.all && W.query ? `?q=${encodeURIComponent(W.query)}` : '';
  await Promise.all(
    W.hosts.map(async (h) => {
      const key = keyOf(h);
      if (key === W.hostId || h.status !== 'online') return;
      try {
        const r = await api(at(`/api/ws/conversations${q}`, key));
        W.others.set(key, { list: r.conversations, runs: r.runs });
      } catch {
        /* the next event asks again */
      }
    }),
  );
  if (!W.ready) return;
  renderSide();
  if (W.view === 'active') renderMain();
}
let othersTimer;
let netTimer;
function scheduleOthers() {
  clearTimeout(othersTimer);
  othersTimer = setTimeout(() => void loadOthers(), 700);
}

/** What the computers that are not being viewed are doing. */
function noteOther(key, e) {
  if (key === W.hostId || !LIST_EVENTS.has(e.type)) return;
  if (e.type === 'runs.updated') {
    const o = W.others.get(key) ?? { list: [], runs: [] };
    const say = async (id, text, kind) => {
      const title = () => W.others.get(key)?.list.find((c) => c.id === id)?.title;
      if (!title()) await loadOthers(); // it was just started
      if (key !== W.hostId) toast(text(hostName(key), convTitle(title() ?? 'New conversation')), kind);
    };
    for (const r of e.runs) if (r.waiting && !o.runs.find((x) => x.conversationId === r.conversationId)?.waiting) void say(r.conversationId, (host, title) => (r.asking === r.waiting ? T`${host}: “${title}” has a question for you` : T`${host}: “${title}” needs your approval`), 'warn');
    for (const r of o.runs) if (!e.runs.some((x) => x.conversationId === r.conversationId)) void say(r.conversationId, (host, title) => T`${host}: “${title}” has finished`);
    W.others.set(key, { ...o, runs: e.runs });
    renderSide();
    if (W.view === 'active') renderMain();
  }
  scheduleOthers();
}

function hostsUpdated(hosts) {
  const before = new Map(W.hosts.map((h) => [keyOf(h), h.status]));
  W.hosts = hosts;
  W.hostsNews++;
  for (const k of W.others.keys()) if (!hosts.some((h) => keyOf(h) === k)) W.others.delete(k); // a removed computer leaves nothing behind
  if (!multi()) W.all = false;
  const mine = hostOf();
  if (!mine && !W.hostId) return renderSide(); // this device may not use other computers
  if (!mine) {
    toast(tr('That computer was removed here.'), 'warn');
    void viewHost('');
    return;
  }
  const back = mine.status === 'online' && before.get(W.hostId) !== 'online';
  if (back) void recheck();
  if (back && W.down) void viewHost(W.hostId);
  else if (W.down && mine.status !== 'online') {
    W.down = fromPC(mine.problem) ?? STATUS[mine.status]?.label;
    render();
  } else {
    renderSide();
    renderHostNote();
    if (!isTyping() && (W.view === 'hosts' || W.view === 'active')) renderMain();
  }
  if (hosts.some((h) => h.status === 'online' && before.get(keyOf(h)) !== 'online')) scheduleOthers();
}

/** Asks what became of messages whose answer got lost. */
async function recheck() {
  for (const u of [...W.unsure]) {
    const s = await settle(u.key ? `/api/hosts/${u.key}` : '', u.requestId);
    if (!s || s.state === 'running') continue;
    W.unsure = W.unsure.filter((x) => x !== u);
    if (s.state === 'done') {
      if (store.get(`ws.draft.${u.conv}`) === u.text) store.set(`ws.draft.${u.conv}`, null);
      const input = $('#ws-input');
      if (W.current === u.conv && input?.value.trim() === u.text) {
        input.value = '';
        autosize(input);
      }
      toast(tr('Your message did arrive.'));
    } else toast(s.state === 'failed' ? fromPC(s.error) : s.state === 'not_received' ? tr('Your message did not arrive. It is still in the box: send it again.') : tr('That computer restarted meanwhile. Check the conversation before you send your message again.'), 'warn');
  }
}

function isTyping() {
  return !!document.activeElement && ['TEXTAREA', 'INPUT', 'SELECT'].includes(document.activeElement.tagName);
}

/** Says when what is on the page may be old, because the computer it belongs to can't be reached. */
function hostNoteHtml() {
  const h = hostOf();
  if (!W.hostId || W.down || !h || h.status === 'online') return '';
  return T`<strong>${esc(h.displayName)} can’t be reached.</strong> What you see may be old. Replies there go on, and this page catches up by itself. <button class="ws-link" data-w="host-reconnect" data-id="${esc(h.id)}">Try now</button>`;
}
function renderHostNote() {
  const el = $('#ws-host-note');
  if (!el) return;
  el.innerHTML = hostNoteHtml();
  el.hidden = !el.innerHTML;
}

const LIMITS_EVERY_MS = 5 * 60_000;

async function loadStatuses(force = false) {
  const same = sameHost();
  try {
    const r = await hapi(`/api/ws/profiles${force ? '?refresh=1' : ''}`);
    if (!same()) return;
    for (const p of r.profiles) W.statuses.set(p.id, p.status);
    W.boot.profiles = r.profiles.map(({ status, ...p }) => p);
    learnLimits(r.profiles);
    W.limitsAt = Date.now();
    renderMainSoft();
    paintLimits();
    if (W.panelOpen && W.panel === 'session') renderPanel();
  } catch {
    /* shown where needed */
  }
}

/** Plan limits also change outside the workspace (in a terminal, on the phone), so they are read again while the page is looked at. No turn is used. */
async function refreshLimits(maxAgeMs) {
  if (!W.ready || W.down || document.visibilityState !== 'visible' || Date.now() - W.limitsAt < maxAgeMs) return;
  W.limitsAt = Date.now();
  const same = sameHost();
  const r = await hapi('/api/ws/profiles').catch(() => undefined); // the next time asks again
  if (!r || !same()) return;
  for (const p of r.profiles) W.statuses.set(p.id, p.status);
  learnLimits(r.profiles);
  paintLimits();
}
setInterval(() => void refreshLimits(LIMITS_EVERY_MS - 5000), LIMITS_EVERY_MS);

async function loadFolders() {
  const same = sameHost();
  try {
    const r = await hapi('/api/ws/projects');
    if (!same()) return;
    W.boot.projects = r.projects;
    W.folders = r.folders;
    if (mayHere('folders')) W.place = (await api('/api/new-folder')).place ?? '';
  } catch {
    W.folders ??= [];
  }
}

async function loadModels(profileId) {
  if (!profileId || W.models.has(profileId)) return W.models.get(profileId) ?? [];
  const same = sameHost();
  W.models.set(profileId, []);
  try {
    const r = await hapi(`/api/ws/profiles/${profileId}/models`);
    if (!same()) return [];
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
  W.editing = null;
  W.stick = true;
  store.set(currentKey(), id);
  W.drawer = false;
  const wanted = sameHost();
  try {
    const v = await hapi(`/api/ws/conversations/${id}`);
    if (!wanted() || W.current !== id) return;
    showConv(v);
  } catch (e) {
    if (!wanted() || W.current !== id) return;
    W.conv = null;
    W.current = null;
    if (e.status === 404) store.set(currentKey(), null);
    if (push) fail(e);
  }
  if (W.conv) void loadModels(W.conv.conversation.activeProfileId);
  render();
  scrollToEnd(true);
  if (W.panelOpen && W.panel === 'changes') void loadDiff();
  if (!isMobile()) $('#ws-input')?.focus();
}

/** Takes a conversation as the PC sent it, plus what has happened since: the live events may have been faster. */
function showConv(v) {
  W.conv = v;
  for (const e of W.log.filter((x) => x.conversationId === v.conversation.id && x.seq > v.seq)) onEvent(e, true);
}

/** `agent`: from the monitor, to work with this one (or with any, for "agent") in a folder. */
function newConversation(agent) {
  W.view = 'chat';
  W.current = null;
  W.conv = null;
  W.attachments = [];
  W.editing = null;
  store.set(currentKey(), null);
  W.drawer = false;
  const def = defaultProfile();
  if (agent) {
    const able = (W.boot?.profiles ?? []).filter((p) => p.enabled && p.capabilities?.agent && (!p.metered || p.settings.apiEnabled));
    const of = able.filter((p) => p.providerId === (agent === 'claude' ? 'claude-code' : agent));
    const prof = of.find((p) => p.isDefault) ?? of[0] ?? able.find((p) => p.id === def?.id) ?? able[0];
    if (prof) {
      W.newForm = { profileId: prof.id, mode: 'agent', folder: '', model: '', effort: '' };
      void loadFolders().then(() => !W.conv && W.view === 'chat' && render());
    }
  }
  if (!W.newForm.profileId || !profileById(W.newForm.profileId)) W.newForm.profileId = def?.id ?? '';
  render();
  void loadModels(W.newForm.profileId);
  $('#ws-input')?.focus();
}

/** The open conversation is no longer there. Settings, say, stay open. */
function convGone() {
  if (W.view === 'chat') return newConversation();
  W.current = W.conv = W.editing = null;
  store.set(currentKey(), null);
}

function defaultProfile() {
  const usable = (W.boot?.profiles ?? []).filter((p) => p.enabled && (!p.metered || p.settings.apiEnabled));
  return usable.find((p) => p.isDefault && p.providerId === 'codex') ?? usable.find((p) => p.isDefault) ?? usable[0];
}

// ------------------------------------------------------------------ live events

const connTitle = (s) => (s === 'live' ? tr('Live') : s === 'connecting' ? tr('Connecting…') : tr('Offline: retrying'));

const live = new LiveStream({
  onEvent: (e) => onLive(e),
  onReset: () => void resync(true),
  onState: (s) => {
    if (s === 'live' && W.ready && !W.localAdmin) void loadRights(); // the PC ends the connection when it changes them
    W.conn = s;
    const el = $('#ws-conn');
    if (el) {
      el.className = `ws-conn ${s}`;
      el.title = connTitle(s);
    }
    if (s === 'unauthorized') showMonitor();
    if (s === 'live' && W.unsure.length) void recheck();
  },
});

/** Events of this PC and, wrapped, of the computers it is connected to. */
function onLive(e) {
  if (e.type === 'hosts.updated') return hostsUpdated(e.hosts);
  if (e.type === 'remote.reset') {
    if (e.hostId === W.hostId) void resync();
    return scheduleOthers();
  }
  if (e.type === 'remote') {
    noteOther(e.hostId, e.event);
    if (e.hostId === W.hostId) onEvent(e.event);
    return;
  }
  noteOther('', e);
  if (!W.hostId) onEvent(e);
}

/** Loads again what is shown. `everything`: the connection to this PC itself missed events. */
async function resync(everything = false) {
  if (!W.ready) return;
  const same = sameHost();
  W.log = [];
  try {
    if (everything) {
      const local = await api('/api/ws/bootstrap');
      hostsUpdated(local.hosts ?? []);
    }
    if (!same()) return;
    const b = await hapi('/api/ws/bootstrap');
    if (!same()) return;
    W.boot = { ...W.boot, ...b };
    await loadList();
    const id = W.current;
    if (id) {
      const v = await hapi(`/api/ws/conversations/${id}`).catch((e) => {
        if (e.status !== 404) throw e;
        return undefined; // deleted, or not in the backup that was restored
      });
      if (!same() || W.current !== id) return;
      if (!v) convGone();
      else {
        showConv(v);
        checkEditing();
      }
    }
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

/** `again`: an event from the log, applied to something that was loaded after it. */
function onEvent(e, again = false) {
  if (!again) {
    W.log.push(e);
    if (W.log.length > 600) W.log.splice(0, W.log.length - 600);
    if (W.logOpen) renderLog();
  }
  // An event that the loaded conversation already contains is not applied to it a second time.
  const mine = W.conv && e.conversationId === W.conv.conversation.id && !(e.seq <= W.conv.seq);
  switch (e.type) {
    case 'conversation.updated': {
      const i = W.list.findIndex((c) => c.id === e.conversationId);
      if (e.conversation) {
        if (i >= 0) W.list[i] = e.conversation;
        else if (!W.query && !W.archived && (!W.project || W.project === e.conversation.projectId)) W.list.unshift(e.conversation);
        W.list.sort((a, b) => b.pinned - a.pinned || b.updatedAt - a.updatedAt);
      }
      if (mine && e.sessions) W.conv.sessions = e.sessions;
      if (mine && 'context' in e) W.conv.context = e.context;
      if (mine && e.conversation) {
        const profileChanged = W.conv.conversation.activeProfileId !== e.conversation.activeProfileId;
        W.conv.conversation = e.conversation;
        if (profileChanged) void loadModels(e.conversation.activeProfileId);
        renderHeaderOnly();
        renderComposerBar();
        if (e.sessions && W.panelOpen && W.panel === 'session') renderPanel();
      }
      renderSide();
      break;
    }
    case 'conversation.deleted':
      W.list = W.list.filter((c) => c.id !== e.conversationId);
      if (W.current === e.conversationId) convGone();
      renderSide();
      break;
    case 'conversation.rewritten': // it went back: messages are gone, or others are there instead
      if (mine) void refreshConv();
      break;
    case 'workspace.restored':
      void resync();
      break;
    case 'message.created':
      if (mine && !W.conv.messages.some((m) => m.id === e.message.id)) {
        W.conv.messages.push(e.message);
        appendMessage(e.message);
        // Once it was sent there, the reply before it no longer offers that.
        const reply = e.message.role === 'event' && W.conv.messages.findLast((m) => m.role === 'assistant');
        if (reply) renderMessageInPlace(reply);
      }
      break;
    case 'message.updated':
      if (mine) {
        W.webFull.clear(); // an answer that came in belongs in it
        const i = W.conv.messages.findIndex((m) => m.id === e.message.id);
        const asks = (m) => (m?.content ?? []).filter((b) => b.type === 'question' && b.state === 'pending').length;
        if (asks(e.message) > asks(W.conv.messages[i])) announce(tr('A question for you'));
        if (i >= 0) W.conv.messages[i] = e.message;
        else W.conv.messages.push(e.message);
        renderMessageInPlace(e.message);
        if (e.message.status !== 'streaming' && e.message.role === 'assistant') announce(e.message.content.some((b) => b.type === 'web_prompt' && b.state === 'waiting') ? tr('The question is ready to copy.') : tr('Reply finished.'));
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
        $('#ws-msgs')?.classList.toggle('running', W.conv.running);
        renderComposerBar();
      }
      break;
    case 'checkpoint.updated':
      if (mine) {
        void hapi(`/api/ws/conversations/${W.current}`).then((r) => {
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
    case 'pins.updated':
      if (mine) {
        W.conv.pins = e.pins;
        if (W.panelOpen && W.panel === 'task') renderPanel();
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
        toast(fromPC(p.update.message), p.update.state === 'failed' ? 'warn' : 'ok');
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
        renderMainSoft(); // also the folder list of a new conversation
      });
      break;
    case 'usage.updated':
    case 'rate_limits.updated':
      if (e.snapshot) {
        setLimits(e.profileId, e.snapshot);
        paintLimits();
      }
      if (W.view === 'usage' || (W.panelOpen && W.panel === 'usage')) void loadUsage();
      break;
    case 'usage.warning':
      toast(fromPC(e.message), 'warn');
      break;
    case 'conversations.imported': // one event for each when a dozen are imported
      clearTimeout(importedTimer);
      importedTimer = setTimeout(() => void loadList().then(renderSide), 400);
      break;
  }
}

let importedTimer;
let refreshing = false;
let refreshAgain = false;
async function refreshConv() {
  if (!W.current) return;
  refreshAgain = true; // also when one is on its way: that may have been read before the change
  if (refreshing) return;
  refreshing = true;
  try {
    while (refreshAgain) {
      refreshAgain = false;
      const same = sameHost();
      const id = W.current;
      const v = id && (await hapi(`/api/ws/conversations/${id}`));
      if (!v || !same() || W.current !== id) continue;
      showConv(v);
      checkEditing();
      renderMessages();
      renderHeaderOnly();
      renderComposerBar();
      renderPanel();
    }
  } catch {
    /* the stream brings it up to date once it is connected again */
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
  const typing = isTyping();
  if (W.view === 'accounts' && !typing) renderMain();
  else if (W.view === 'chat') {
    if (W.conv) {
      renderHeaderOnly();
      renderComposerBar();
    } else if (!typing) renderMain();
    else if (!$('#ws-composer-bar')?.contains(document.activeElement)) renderComposerBar(); // a list of models came in
  }
}

function renderSide() {
  const el = $('#ws-side');
  if (!el || !W.ready) return;
  const all = W.all && multi();
  const list = sideList();
  const runs = new Map([...W.runs, ...(all ? [...W.others.values()].flatMap((o) => o.runs) : [])].map((r) => [r.conversationId, r]));
  const item = (c) => {
    const r = runs.get(c.id);
    const p = profileById(c.activeProfileId);
    const key = c.key ?? W.hostId;
    const sub = [all ? null : p ? p.displayName : tr('No profile'), c.mode === 'agent' ? tr('Agent') : all ? tr('Chat') : null, c.source.startsWith('import:') ? tr('Imported') : null, c.source.startsWith('handoff:') ? tr('Moved here') : null, all && hostOf(key)?.status !== 'online' ? tr('offline') : null].filter(Boolean).join(' · ');
    return `<li><button class="ws-conv ${c.id === W.current && W.view === 'chat' ? 'on' : ''}" data-w="open" data-id="${esc(c.id)}" data-host="${esc(key)}" ${c.id === W.current ? 'aria-current="true"' : ''}>
      <span class="ws-conv-title">${c.pinned ? T`<span class="ws-pin" aria-label="Pinned">•</span>` : ''}${esc(convTitle(c.title))}</span>
      <span class="ws-conv-sub">${all ? hostTag(key) : ''}${r ? `<span class="ws-dot ${r.waiting ? 'wait' : 'run'}"></span>${r.waiting ? waitsFor(r) : tr('Working…')}` : esc(sub)}<span class="ws-conv-time">${ago(c.updatedAt)}</span></span>
    </button></li>`;
  };
  const active = list.filter((c) => runs.has(c.id));
  const pinned = list.filter((c) => c.pinned && !runs.has(c.id));
  const rest = list.filter((c) => !c.pinned && !runs.has(c.id));
  const projects = all ? [] : (W.boot.projects ?? []);
  const waiting = all ? [] : [...W.others].filter(([, o]) => o.runs.some((r) => r.waiting));
  const running = W.runs.length + [...W.others.values()].reduce((n, o) => n + o.runs.length, 0);
  const section = (title, list) => (list.length ? `<h3 class="ws-side-h">${title}</h3><ul class="ws-list">${list.map(item).join('')}</ul>` : '');
  el.innerHTML = T`
    <div class="ws-side-top">
      <span class="ws-brand"><span id="ws-conn" class="ws-conn ${W.conn}" title="${connTitle(W.conn)}"></span>Workspace</span>
      <button class="ws-btn primary sm" data-w="new" title="New conversation (Alt+N)">${ICON.plus}<span>New</span></button>
      <button class="ws-icon-btn ws-mobile-only" data-w="drawer-close" aria-label="Close menu">${ICON.close}</button>
    </div>
    ${multi() ? T`<div class="ws-host-pick"><label class="ws-sr" for="ws-host">Computer</label><select id="ws-host" class="ws-select" data-w-change="host">
      <option value="all" ${all ? 'selected' : ''}>All computers</option>
      ${W.hosts.map((h) => `<option value="${esc(keyOf(h))}" ${!all && keyOf(h) === W.hostId ? 'selected' : ''}>${esc(h.displayName)}${h.type === 'local' ? tr(' (this PC)') : h.status === 'online' ? '' : ` (${STATUS[h.status]?.label.toLowerCase() ?? 'offline'})`}</option>`).join('')}
    </select></div>` : ''}
    ${waiting.map(([k, o]) => `<button class="ws-attn" data-w="host-open" data-id="${esc(k)}"><span class="ws-dot wait"></span>${o.runs.every((r) => !r.waiting || r.asking === r.waiting) ? T`${esc(hostName(k))} has a question for you` : T`${esc(hostName(k))} needs your approval`}</button>`).join('')}
    <div class="ws-search"><input id="ws-search" type="search" placeholder="Search (Ctrl+K)" value="${esc(W.query)}" aria-label="Search conversations" autocomplete="off"></div>
    ${projects.length ? T`<div class="ws-chips" role="group" aria-label="Project filter">
      <button class="ws-chip ${!W.project ? 'on' : ''}" data-w="project" data-id="">All</button>
      ${projects.map((p) => `<button class="ws-chip ${W.project === p.id ? 'on' : ''}" data-w="project" data-id="${esc(p.id)}" title="${esc(p.path)}">${esc(p.name)}</button>`).join('')}
    </div>` : ''}
    <div class="ws-side-scroll">
      ${section(tr('Active'), active)}
      ${section(tr('Pinned'), pinned)}
      ${section(W.archived ? tr('Archived') : W.query ? tr('Results') : tr('Recent'), rest)}
      ${!list.length ? `<p class="ws-muted ws-pad">${W.down ? tr('Its conversations show here when it is back.') : W.query ? tr('Nothing matches.') : W.archived ? tr('No archived conversations.') : tr('No conversations yet.')}</p>` : ''}
      ${all || W.down ? '' : `<button class="ws-link ws-pad" data-w="archived">${W.archived ? tr('← Back to conversations') : tr('Archived conversations')}</button>`}
    </div>
    <div id="ws-side-net">${netHtml()}${updateNote()}</div>
    <div id="ws-side-limits" class="ws-side-limits">${sideLimitsHtml()}</div>
    <nav class="ws-side-nav" aria-label="Workspace">
      ${multi() ? navBtn('active', tr('Running now'), running ? `<span class="ws-tag">${running}</span>` : '') : ''}
      ${navBtn('accounts', tr('Agents & accounts'), (W.boot.programs ?? []).filter((p) => p.update?.available).length ? T`<span class="ws-tag">Update</span>` : '')}
      ${navBtn('usage', tr('Usage'))}
      ${mayHere('files') ? navBtn('files', tr('Files & pages')) : ''}
      ${W.admin || mayHere('files') ? navBtn('import', tr('Import')) : ''}
      ${W.localAdmin || multi() ? navBtn('hosts', tr('Computers')) : ''}
      ${navBtn('settings', tr('Settings'))}
      <button class="ws-nav" data-w="monitor">Monitor <span class="ws-muted">sessions on this PC</span></button>
    </nav>`;
}

/** On this PC only: says when Tailscale is off although a phone or another computer needs it, and starts it. */
function netHtml() {
  const n = W.net;
  if (!W.localAdmin || !n?.installed || n.running || !n.used) return '';
  const busy = n.starting || W.netStarting;
  const [text, button] = {
    login: [tr('Tailscale needs you to sign in'), tr('Open')],
    approval: [tr('This PC still has to be approved in the Tailscale admin console'), ''],
  }[n.needs] ?? [tr('Tailscale is off, so your phone can’t reach this PC'), tr('Start')];
  return `<div class="ws-net" role="status"><span class="ws-dot ${busy ? 'run' : 'wait'}"></span><span class="ws-net-text">${busy ? tr('Starting Tailscale…') : text}</span>${button && !busy ? `<button class="ws-btn sm" data-w="tailscale">${button}</button>` : ''}</div>`;
}

function paintNet() {
  const el = $('#ws-side-net');
  const html = netHtml() + updateNote();
  if (el && el.innerHTML !== html) el.innerHTML = html;
}

/** Asked again once a minute, and more often while it is off: it may be turned on outside the app too. */
async function checkNet() {
  clearTimeout(netTimer);
  if (!W.may.updates) return;
  if (document.visibilityState === 'visible') {
    try {
      [W.net, W.update] = await Promise.all([W.localAdmin ? api('/api/admin/tailscale') : null, api(updatePath())]);
      paintUpdate();
      if (['downloading', 'installing'].includes(W.update.state)) void followUpdate(); // started before this page was opened
    } catch {
      /* the page says by itself when the PC doesn't answer */
    }
  }
  clearTimeout(netTimer);
  netTimer = setTimeout(checkNet, W.net?.installed && !W.net.running ? 10_000 : 60_000);
}

/** A phone that may update has an address of its own for it: the PC's is only there on the PC. */
const updatePath = (rest = '') => `/api/${W.localAdmin ? 'admin/' : ''}update${rest}`;
const updateNote = () => updateNoteHtml(W.may.updates ? W.update : null, store.get('ws.update', ''));

function paintUpdate() {
  const el = $('#ws-update');
  if (el) el.innerHTML = updateHtml(W.update);
  paintNet();
}

async function checkUpdate() {
  W.update = { ...W.update, state: 'checking' };
  paintUpdate();
  try {
    W.update = await api(updatePath('/check'), { method: 'POST', body: {} });
  } catch (e) {
    W.update = { ...W.update, state: 'idle' };
    fail(e);
  }
  paintUpdate();
}

function askUpdate() {
  const n = W.runs.length;
  openModal({
    type: 'confirm',
    title: T`Update to Agent Monitor ${W.update.latest}?`,
    text: `${tr('It is downloaded, checked, and takes the place of this version. Agent Monitor closes and opens again. Conversations, settings and paired phones stay.')}${n ? ` ${n === 1 ? tr('One reply is running and is stopped.') : T`${n} replies are running and are stopped.`}` : ''}`,
    ok: tr('Update'),
    danger: n > 0,
    onOk: async () => {
      W.update = await api(updatePath('/install'), { method: 'POST', body: { stopRuns: n > 0 } });
      paintUpdate();
      void followUpdate();
    },
  });
}

/** While an update is downloaded and installed. In a browser the page stays open: it loads again once the new version answers. */
async function followUpdate() {
  if (W.updating) return;
  W.updating = true;
  let gone = false;
  while (['downloading', 'installing'].includes(W.update.state) || gone) {
    await new Promise((r) => setTimeout(r, 700));
    try {
      W.update = await api(updatePath());
      if (gone) return location.reload();
    } catch {
      gone ||= W.update.state === 'installing';
    }
    paintUpdate();
  }
  W.updating = false;
  if (W.update.error) toast(fromPC(W.update.error), 'error');
}

async function startTailscale() {
  if (W.netStarting) return;
  W.netStarting = true;
  paintNet();
  try {
    const r = await api('/api/admin/tailscale/start', { method: 'POST', body: {} });
    toast(fromPC(r.message), r.ok ? 'ok' : 'error');
  } catch (e) {
    fail(e);
  } finally {
    W.netStarting = false;
    await checkNet();
    paintNet();
  }
}

/** The conversations in the sidebar, newest first; with `key` set for those of other computers. */
function sideList() {
  if (!W.all || !multi()) return W.list;
  const others = [...W.others].filter(([k]) => k !== W.hostId).flatMap(([key, o]) => o.list.map((c) => ({ ...c, key })));
  return [...W.list, ...others].sort((a, b) => b.pinned - a.pinned || b.updatedAt - a.updatedAt);
}

function navBtn(view, label, extra = '') {
  return `<button class="ws-nav ${W.view === view ? 'on' : ''}" data-w="view" data-view="${view}" ${W.view === view ? 'aria-current="page"' : ''}>${label}${extra ? ` ${extra}` : ''}</button>`;
}

function renderMain() {
  const el = $('#ws-main');
  if (!el) return;
  // The same page drawn again (new data came in) stays where it was scrolled to.
  const shown = `${W.hostId}:${W.view}`;
  const top = el.dataset.shown === shown ? ($('.ws-scroll', el)?.scrollTop ?? 0) : 0;
  el.dataset.shown = shown;
  drawMain(el);
  const page = $('.ws-scroll', el);
  if (page && top) page.scrollTop = top;
}

function drawMain(el) {
  if (W.view === 'hosts') {
    el.innerHTML = topBar(tr('Computers'), false) + `<div class="ws-scroll"><div class="ws-page">${hostsHtml({ hosts: W.hosts.length ? W.hosts : [{ ...W.local, displayName: W.local?.name, type: 'local', status: 'online' }], admin: W.localAdmin, info: W.info, devices: W.devices, pairing: W.pairing, audit: W.audit })}</div></div>`;
    if (!W.info) void loadHosts();
  } else if (W.view === 'active') {
    el.innerHTML = topBar(tr('Running now'), false) + `<div class="ws-scroll"><div class="ws-page">${activeHtml(activeRows())}</div></div>`;
    if (!W.external) void loadExternal();
  } else if (W.down) {
    const h = hostOf();
    el.innerHTML = topBar(hostName(), false) + (W.down === '…'
      ? T`<div class="ws-empty"><p>Loading from ${esc(hostName())}…</p></div>`
      : T`<div class="ws-empty"><h2>${esc(hostName())} can’t be shown</h2><p>${esc(W.down)}</p><p>What runs there goes on. This page opens it by itself as soon as it can be reached.</p>
        <div class="ws-row ws-center"><button class="ws-btn primary" data-w="host-retry" data-id="${esc(h?.id ?? '')}">Try now</button><button class="ws-btn" data-w="host-open" data-id="">Back to this PC</button></div></div>`);
  } else if (W.view === 'accounts') el.innerHTML = topBar(tr('Agents & accounts')) + `<div class="ws-scroll"><div class="ws-page">${accountsHtml()}</div></div>`;
  else if (W.view === 'usage') {
    el.innerHTML = topBar(tr('Usage')) + `<div class="ws-scroll"><div class="ws-page">${usageHtml()}</div></div>`;
    if (!W.usage) void loadUsage();
  } else if (W.view === 'import') {
    if (!W.toImport) void loadLocal();
    el.innerHTML = topBar(tr('Import conversations')) + `<div class="ws-scroll"><div class="ws-page">${importHtml()}</div></div>`;
  } else if (W.view === 'files') {
    if (!W.files) void openFiles('');
    el.innerHTML = topBar(tr('Files & pages')) + `<div class="ws-scroll"><div class="ws-page" id="ws-files">${filesHtml(W.files ?? {})}</div></div>`;
  } else if (W.view === 'settings') {
    if (W.admin && !W.backups) void loadBackups();
    el.innerHTML = topBar(tr('Settings')) + `<div class="ws-scroll"><div class="ws-page">${settingsHtml()}</div></div>`;
  } else if (W.conv) {
    const prev = $('#ws-msgs');
    const keep = prev && W.current === prev.dataset.conv ? prev.scrollTop : null;
    el.innerHTML = T`<header class="ws-chat-hdr" id="ws-chat-hdr">${chatHeaderHtml()}</header>
      <div class="ws-host-note" id="ws-host-note" role="status" ${hostNoteHtml() ? '' : 'hidden'}>${hostNoteHtml()}</div>
      <div class="ws-msgs ${runOf(W.conv.conversation.id) ? 'running' : ''}" id="ws-msgs" tabindex="-1" data-conv="${esc(W.conv.conversation.id)}"><div class="ws-msgs-inner" id="ws-msgs-inner">${W.conv.messages.map((m) => messageHtml(m)).join('') || emptyConvHtml()}</div>
        <div class="ws-jumps"><button class="ws-jump" id="ws-ask-jump" data-w="ask-show" hidden><span class="ws-dot wait"></span> To the question</button><button class="ws-jump" id="ws-jump" data-w="jump" hidden>${ICON.down} Latest</button></div></div>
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
    el.innerHTML = topBar(tr('New conversation')) +`<div class="ws-scroll"><div class="ws-page ws-new">${newConvHtml()}</div></div>${composerHtml(true)}`;
  }
  const input = $('#ws-input');
  if (input) {
    input.value = W.editing?.text ?? store.get(draftKey(), '');
    autosize(input);
  }
}

/** `own`: the page is about the computer being viewed, so it says which. */
function topBar(title, own = true) {
  return T`<header class="ws-chat-hdr"><button class="ws-icon-btn ws-mobile-only" data-w="drawer" aria-label="Open menu">${ICON.menu}</button><h1 class="ws-h1">${esc(title)}</h1>${own ? hostTag() : ''}</header>`;
}

// ------------------------------------------------------------------ chat view

function profileLabel(p, model) {
  if (!p) return T`<span class="ws-muted">Choose a profile</span>`;
  const tag = p.metered ? `<span class="ws-tag warn">${esc(fromPC(p.billingLabel))}</span>` : `<span class="ws-tag">${esc(fromPC(p.billingLabel))}</span>`;
  return `${logo(p.providerId)}<span class="ws-prof-name">${esc(p.displayName)}</span>${model ? `<span class="ws-muted">· ${esc(model)}</span>` : ''}${tag}`;
}

function importedFrom(source) {
  const kind = source.split(':')[1];
  if (kind === 'chatgpt' || kind === 'claude') return T`A local copy from your export file. It is not synced with ${kind === 'chatgpt' ? 'ChatGPT' : 'Claude'}.`;
  return T`A copy of a ${PROVIDER_NAME[kind] ?? esc(kind)} conversation from the same computer. The original stays as it is.`;
}

function chatHeaderHtml() {
  const c = W.conv.conversation;
  const p = profileById(c.activeProfileId);
  const imported = c.source.startsWith('import:');
  const sel = chosenLevel(W.models.get(c.activeProfileId) ?? [], c.model, c.effort);
  return T`
    <button class="ws-icon-btn ws-mobile-only" data-w="drawer" aria-label="Open menu">${ICON.menu}</button>
    <input class="ws-title" id="ws-title" value="${esc(convTitle(c.title))}" aria-label="Conversation title" maxlength="200">
    ${imported ? T`<span class="ws-tag" title="${importedFrom(c.source)}">Imported copy</span>` : ''}
    ${hostTag()}
    <button class="ws-mode ${c.mode === 'agent' ? 'agent' : 'chat'}" data-w="mode" title="${c.mode === 'agent' ? T`Agent mode in ${esc(c.workingDir ?? '')}. Click to go back to chat mode.` : tr('Chat mode: no commands, no file changes. Click to switch to agent mode.')}">
      ${c.mode === 'agent' ? T`Agent · ${esc(shortPath(c.workingDir))}` : tr('Chat')}</button>
    <button class="ws-prof" data-w="switch" title="Switch to another profile or model">${profileLabel(p, [sel.model, sel.effort && levelName(sel.effort)].filter(Boolean).join(' · '))}</button>
    <button class="ws-icon-btn" data-w="menu" aria-label="More actions" aria-haspopup="menu">${ICON.dots}</button>
    <button class="ws-icon-btn" data-w="panel" aria-label="Toggle side panel (Ctrl+/)" aria-pressed="${W.panelOpen}">${ICON.panel}</button>`;
}

function shortPath(p) {
  if (!p) return '';
  const sep = p.includes('\\') ? '\\' : '/'; // as the computer it is on writes it
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts.length > 2 ? `…${sep}${parts.slice(-2).join(sep)}` : p;
}

function renderHeaderOnly() {
  const el = $('#ws-chat-hdr');
  if (!el || !W.conv) return;
  if (document.activeElement?.id === 'ws-title') return;
  el.innerHTML = chatHeaderHtml();
}

function emptyConvHtml() {
  return T`<div class="ws-empty"><p>Say something to start.</p></div>`;
}

/** `old`: from an earlier version, only to look at. */
function messageHtml(m, old = false) {
  const p = profileById(m.profileId);
  const lastAssistant = [...W.conv.messages].reverse().find((x) => x.role === 'assistant');
  let meta;
  if (m.role === 'user') meta = T`<span>You</span>`;
  else if (m.role === 'assistant') {
    const u = m.usage;
    const usage = u ? T`<span class="ws-muted" title="Tokens in / out${u.costUsd != null ? (u.costSource === 'provider' ? tr(', cost reported by the provider') : tr(', cost estimated from your prices')) : ''}">${num(u.inputTokens)} in · ${num(u.outputTokens)} out${u.costUsd != null ? ` · ${usd(u.costUsd)}${p && !p.metered && p.providerId !== 'opencode' ? tr(' (API-equivalent, not billed on a plan)') : ''}` : ''}</span>` : '';
    const from = W.conv.conversation.source?.split(':')[1]; // a copy knows whose conversation it was
    const pid = m.providerId ?? p?.providerId ?? (PROVIDER_NAME[from] ? from : undefined);
    meta = `${logo(pid)}<span>${esc(p?.displayName ?? PROVIDER_NAME[pid] ?? tr('Assistant'))}</span>${m.model ? `<span class="ws-muted">${esc(m.model)}${m.effort ? ` · ${esc(levelName(m.effort))}` : ''}</span>` : ''}${p ? `<span class="ws-tag ${p.metered ? 'warn' : ''}">${esc(fromPC(p.billingLabel))}</span>` : ''}${usage}`;
  } else meta = '';
  const status = m.status === 'streaming' ? T`<span class="ws-typing" aria-label="Writing">●●●</span>` : m.status === 'interrupted' ? T`<span class="ws-tag">Interrupted</span>` : m.status === 'error' ? T`<span class="ws-tag bad">Failed</span>` : '';
  const body = m.content.map((b, i) => blockHtml(m, b, i, old)).join('');
  const canRetry = m.role === 'assistant' && m.id === lastAssistant?.id && (m.status === 'error' || m.status === 'interrupted') && !runOf(m.conversationId);
  const web = m.content.find((b) => b.type === 'web_prompt');
  const canEdit = m.role === 'user' && canRewrite() && !wasAdded(m);
  const canAnswer = m.role === 'assistant' && m.id === lastAssistant?.id && m.status === 'complete' && !web && canRewrite() && !W.conv.messages.some((x) => x.seq > m.seq && (x.role === 'user' ? !wasAdded(x) : x.content.some((b) => b.type === 'handoff')));
  const versions = Number(m.versions) || 0;
  const actions =
    old || m.role === 'event' || web?.state === 'waiting'
      ? ''
      : T`<div class="ws-msg-actions">
          <button class="ws-mini" data-w="copy-msg" data-id="${esc(m.id)}">Copy</button>
          ${web && !W.webOpen.has(m.id) ? T`<button class="ws-mini" data-w="web-again" data-id="${esc(m.id)}">Replace the answer</button>` : ''}
          ${m.role === 'user' ? T`<button class="ws-mini" data-w="pin-text" data-id="${esc(m.id)}" title="Keep a requirement: it always goes along when the conversation is handed over">Keep in mind…</button>` : ''}
          ${canEdit ? T`<button class="ws-mini ws-idle" data-w="edit" data-id="${esc(m.id)}" title="Change this message and send it again">Edit</button>` : ''}
          ${canRetry ? T`<button class="ws-mini" data-w="retry">Retry</button>` : ''}
          ${m.id === lastAssistant?.id && m.status === 'complete' && canSendToClaude() && writtenHere(m) ? T`<button class="ws-mini on ws-idle" data-w="claude-app" title="Go on in the Claude app on the PC, in the same conversation">Send to the Claude app</button>` : ''}
          ${canAnswer ? T`<button class="ws-mini ws-idle" data-w="again" data-id="${esc(m.id)}" title="Ask for another answer to the same message">Answer again</button>` : ''}
          ${versions ? `<button class="ws-mini on" data-w="versions" data-id="${esc(m.id)}">${versions === 1 ? tr('1 earlier version') : T`${versions} earlier versions`}</button>` : ''}
        </div>`;
  return `<article class="ws-msg r-${esc(m.role)} ${W.editing?.id === m.id ? 'editing' : ''}" data-mid="${esc(m.id)}" aria-label="${m.role === 'user' ? tr('You') : m.role === 'assistant' ? tr('Reply') : tr('Event')}">
    ${meta ? `<div class="ws-msg-meta">${meta}<span class="ws-time" title="${new Date(m.createdAt).toLocaleString(LOCALE)}">${clock(m.createdAt)}</span>${status}</div>` : ''}
    <div class="ws-msg-body">${body || (m.status === 'streaming' ? '' : '')}</div>
    ${actions}
  </article>`;
}

/** Is that computer's version new enough for going back in a conversation? While a reply runs, the styles hide the buttons. */
const canRewrite = () => W.boot.keepFiles !== undefined && !needsImportProfile();
/** Sent to a reply that was being written, so it belongs to the message before it. */
const wasAdded = (m) => m.content.some((b) => b.type === 'notice' && b.text === 'Added while the agent was working.');

/** The first change to files after a message, if nothing was put back since. */
function filesAfter(seq) {
  const blocks = W.conv.messages.filter((m) => m.seq >= seq).flatMap((m) => m.content.filter((b) => b.type === 'files'));
  return blocks.some((b) => b.undid) ? undefined : blocks[0];
}

function blockHtml(m, b, i, old = false) {
  const attrs = `data-bi="${i}"`;
  switch (b.type) {
    case 'text':
      return m.role === 'user' ? `<div class="ws-user-text" ${attrs}>${esc(b.text)}</div>` : `<div class="md" ${attrs}>${renderMarkdown(b.text, { idPrefix: `m${Number(m.seq)}b${i}c` })}</div>`;
    case 'code':
      return `<div class="md" ${attrs}>${renderMarkdown('```' + (b.language ?? '') + '\n' + b.code + '\n```', { idPrefix: `m${Number(m.seq)}b${i}c` })}</div>`;
    case 'image':
      return `<figure class="ws-img" ${attrs}><img data-att="${esc(b.attachmentId)}" alt="${esc(b.name ?? tr('Attached image'))}"></figure>`;
    case 'attachment':
      return attachmentHtml(b, attrs);
    case 'files':
      return changesHtml(b, attrs, !old);
    case 'tool_call': {
      const st = { running: tr('Running'), completed: tr('Done'), failed: tr('Failed'), declined: tr('Declined') }[b.status] ?? esc(b.status);
      const open = b.status === 'running' ? 'open' : '';
      return `<details class="ws-tool s-${esc(b.status)}" ${attrs} ${open}>
        <summary><span class="ws-tool-kind">${esc(action(b.tool))}</span><span class="ws-tool-title">${esc(action(b.title))}</span><span class="ws-tool-st">${st}${b.exitCode != null ? T` · exit ${Number(b.exitCode)}` : ''}</span></summary>
        ${b.input ? `<pre class="ws-tool-in">${esc(b.tool === 'command' && b.input.startsWith('in ') ? tr('in {0}', b.input.slice(3)) : b.input)}</pre>` : ''}
        <pre class="ws-tool-out" ${b.output ? '' : 'hidden'}>${esc((b.output ?? '').slice(-20000))}</pre>
        ${b.files?.length ? `<div class="ws-tool-files">${b.files.map((f) => `<code>${esc(f)}</code>`).join(' ')}</div>` : ''}
      </details>`;
    }
    case 'tool_result':
      return `<pre class="ws-tool-out" ${attrs}>${esc(b.output)}</pre>`;
    case 'permission': {
      const label = { allow: tr('Allow once'), 'allow-session': tr('Allow for this session'), deny: tr('Deny') };
      const state = { pending: tr('Waiting for you'), allowed: b.decision === 'allow-session' ? tr('Allowed for this session') : tr('Allowed'), denied: tr('Denied'), expired: tr('No longer needed') }[b.state];
      return T`<div class="ws-perm st-${esc(b.state)}" ${attrs} role="group" aria-label="Permission request">
        <div class="ws-perm-head"><strong>${b.kind === 'command' ? tr('Run a command?') : b.kind === 'file_change' ? tr('Change files?') : b.kind === 'permissions' ? tr('More access?') : tr('Use a tool?')}</strong><span class="ws-tag ${b.state === 'pending' ? 'warn' : ''}">${state}${b.by && b.state !== 'pending' && b.state !== 'expired' ? T` by ${esc(b.by === 'PC' ? tr('PC') : b.by)}` : ''}</span></div>
        <div class="ws-perm-title">${esc(action(b.title))}</div>
        ${b.cwd ? T`<div class="ws-muted ws-small">in ${esc(b.cwd)}</div>` : ''}
        ${b.detail ? T`<details><summary>Details</summary><pre>${esc(reason(b.detail))}</pre></details>` : ''}
        ${b.state === 'pending' ? `<div class="ws-perm-actions">${b.options.map((o) => `<button class="ws-btn ${o === 'deny' ? '' : o === 'allow' ? 'primary' : ''}" data-w="perm" data-pid="${esc(b.id)}" data-d="${esc(o)}">${label[o] ?? esc(o)}</button>`).join('')}</div>` : ''}
      </div>`;
    }
    case 'question':
      return askHtml(b, attrs, { draft: askDraft(b), ended: m.status !== 'streaming', who: PROVIDER_NAME[m.providerId] ?? tr('The agent'), by: (x) => (x === 'PC' ? tr('PC') : x) });
    case 'web_prompt':
      return old ? '' : webPromptHtml(m, b, attrs);
    case 'error':
      return `<div class="ws-error" ${attrs} role="alert"><strong>${b.code === 'limit_reached' ? tr('Usage limit') : b.code === 'auth' ? tr('Sign-in problem') : tr('Error')}</strong> ${esc(fromPC(b.message))}</div>`;
    case 'notice':
      return `<div class="ws-notice" ${attrs}>${esc(fromPC(b.text))}</div>`;
    case 'handoff':
      if (b.fromProfileId && b.fromProfileId === b.toProfileId) return T`<div class="ws-handoff" ${attrs}><strong>A new session starts here</strong> · ${b.strategy === 'checkpoint' ? tr('with the key points') : tr('with the recent conversation')}<div class="ws-muted ws-small">${esc(fromPC(b.note))}</div></div>`;
      return T`<div class="ws-handoff" ${attrs}><strong>Switched to ${esc(profileName(b.toLabel))}</strong>${b.fromLabel ? T` from ${esc(profileName(b.fromLabel))}` : ''} · ${b.strategy === 'checkpoint' ? tr('checkpoint summary') : b.strategy === 'replay' ? tr('recent conversation') : tr('same session')}<div class="ws-muted ws-small">${esc(fromPC(b.note))}</div></div>`;
    default:
      return '';
  }
}

const findAsk = (id) => {
  for (const m of W.conv?.messages ?? []) for (const b of m.content) if (b.type === 'question' && b.id === id) return b;
  return undefined;
};

function askDraft(b) {
  if (b.state !== 'pending') W.askDrafts.delete(b.id);
  else if (!W.askDrafts.has(b.id)) W.askDrafts.set(b.id, newDraft(b));
  return W.askDrafts.get(b.id);
}

async function askSend(id, body, el) {
  const card = document.getElementById(id);
  if (!card || card.classList.contains('busy')) return; // a second click while the first is on its way
  card.classList.add('busy');
  try {
    await act(() => hapi(`/api/ws/conversations/${W.conv.conversation.id}/questions/${encodeURIComponent(id)}`, { method: 'POST', body }), el);
  } finally {
    card.classList.remove('busy');
  }
}

/** What a waiting run waits for: an answer, or a yes to something it wants to do. */
const waitsFor = (r) => (r.asking && r.asking === r.waiting ? tr('Has a question') : tr('Needs approval'));

/** The Gemini chat this question belongs to has had others from here already. */
function webFollowUp(m) {
  return W.conv.messages.some((x) => x.seq < m.seq && x.sessionId === m.sessionId && x.content.some((b) => b.type === 'web_prompt'));
}

/** A question the user sends in the provider's web app, and the place for the answer. */
function webPromptHtml(m, b, attrs) {
  const app = WEB_APP[m.providerId];
  const waiting = b.state === 'waiting';
  if (!app || (!waiting && !W.webOpen.has(m.id))) return '';
  const id = esc(m.id);
  const more = webFollowUp(m);
  const open = `<a href="${app.url}" target="_blank" rel="noopener noreferrer">${T`Open ${app.name}`} ↗</a>`;
  return T`<div class="ws-web ${waiting ? 'st-waiting' : ''}" ${attrs} role="group" aria-label="Question for ${app.name}">
    <div class="ws-perm-head"><strong>Ask this in ${app.name}</strong><span class="ws-tag ${waiting ? 'warn' : ''}">${waiting ? tr('Waiting for the answer') : tr('Answered')}</span></div>
    <ol>
      <li>${more
        ? T`<button type="button" class="ws-btn primary" data-w="web-copy" data-id="${id}">Copy the question</button> <span class="ws-small">and paste it into the ${app.name} chat you already have open. ${open}</span>
          <div class="ws-small ws-web-alt"><button type="button" class="ws-link" data-w="web-new" data-id="${id}">Start a new ${app.name} chat instead</button> (copies the whole conversation so far)</div>`
        : T`<button type="button" class="ws-btn primary" data-w="web-open" data-id="${id}">Copy the question and open ${app.name}</button> <span class="ws-small">${open}</span>`}</li>
      <li>Send it there, then use the copy button below the answer.</li>
      <li><label for="ws-web-${id}">Paste the answer here. It is saved right away.</label>
        <textarea id="ws-web-${id}" class="ws-textarea" rows="3" data-web-answer="${id}">${esc(W.webDrafts.get(m.id) ?? '')}</textarea>
        <div class="ws-perm-actions"><button type="button" class="ws-btn" data-w="web-save" data-id="${id}">Save the answer</button>${waiting ? '' : T`<button type="button" class="ws-btn" data-w="web-close" data-id="${id}">Cancel</button>`}</div></li>
    </ol>
    <details><summary>Show the question (${b.prompt.length.toLocaleString()} characters)</summary><pre>${esc(b.prompt)}</pre></details>
  </div>`;
}

/** Copies a question; `open` also opens the web app, in the user's own browser. */
async function webCopy(id, { full = false, open = false } = {}) {
  const m = W.conv?.messages.find((x) => x.id === id);
  const app = WEB_APP[m?.providerId];
  const b = m?.content.find((x) => x.type === 'web_prompt');
  if (!app || !b) return;
  const text = full ? (W.webFull.get(id) ?? (await loadFull(id))) : b.prompt;
  await copy(text);
  if (open) window.open(app.url, '_blank', 'noopener,noreferrer');
  toast(T`Copied. Paste it in ${app.name}.`);
  // Back here, Ctrl+V is all that is left to do. On a phone this would only bring up the keyboard.
  if (!isMobile()) $(`[data-web-answer="${id}"]`)?.focus({ preventScroll: true });
}

/** The question with the conversation before it. Fetched when the card shows: a browser copies only right after a click. */
async function loadFull(id) {
  const { text } = await hapi(`/api/ws/conversations/${W.conv.conversation.id}/messages/${id}/prompt`);
  W.webFull.set(id, text);
  return text;
}

async function webSave(id, el) {
  const text = (W.webDrafts.get(id) ?? '').trim();
  if (!text) return toast(tr('Paste the answer first.'), 'warn');
  const cid = W.conv.conversation.id;
  const saved = await act(async () => {
    const m = await hapi(`/api/ws/conversations/${cid}/messages/${id}/answer`, { method: 'POST', body: { text } }).catch((e) => {
      if (e.code === 'is_prompt') {
        // The question was still in the clipboard: make room for the answer.
        W.webDrafts.delete(id);
        const box = $(`[data-web-answer="${id}"]`);
        if (box) box.value = '';
      }
      throw e;
    });
    W.webDrafts.delete(id);
    W.webOpen.delete(id);
    return m;
  }, el);
  const i = saved && W.conv?.conversation.id === cid ? W.conv.messages.findIndex((x) => x.id === id) : -1;
  if (i < 0) return;
  W.conv.messages[i] = saved;
  renderMessageInPlace(saved);
  toast(tr('Answer saved.'));
  if (!isMobile()) $('#ws-input')?.focus({ preventScroll: true });
}

function hydrate(root = document) {
  for (const el of $$('[data-w="web-new"]', root)) if (!W.webFull.has(el.dataset.id)) loadFull(el.dataset.id).catch(() => {}); // asked for again on the click
  for (const img of $$('img[data-att]', root)) {
    if (img.src) continue;
    img.addEventListener('load', () => W.stick && scrollToEnd(), { once: true });
    blobUrl(at(`/api/ws/attachments/${img.dataset.att}`)).then((u) => (img.src = u)).catch(() => (img.alt = tr('Image unavailable')));
  }
}

function renderMessages() {
  const inner = $('#ws-msgs-inner');
  if (!inner || !W.conv) return;
  inner.innerHTML = W.conv.messages.map((m) => messageHtml(m)).join('') || emptyConvHtml();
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
  if (!renderAround(el, messageHtml(m))) el.outerHTML = messageHtml(m);
  const fresh = $(`[data-mid="${m.id}"]`);
  for (const d of $$('details[data-bi]', fresh)) if (open.has(d.dataset.bi) && m.content[d.dataset.bi]?.status !== 'running') d.open = open.get(d.dataset.bi);
  hydrate(fresh);
  afterContent();
}

/** Renews a message without touching the question card the user is just filling in, or typing would be cut off. */
function renderAround(el, html) {
  const card = document.activeElement?.closest?.('.ws-ask');
  if (!card || !el.contains(card)) return false;
  const t = document.createElement('template');
  t.innerHTML = html;
  const next = t.content.firstElementChild;
  const twin = card.id && next.querySelector(`.ws-ask#${CSS.escape(card.id)}`);
  if (!twin) return false; // answered in the meantime
  for (let old = card, fresh = twin; old !== el; old = old.parentElement, fresh = fresh.parentElement) {
    for (const x of [...old.parentElement.childNodes]) if (x !== old) x.remove();
    for (const x of [...fresh.parentElement.childNodes].slice(0, [...fresh.parentElement.childNodes].indexOf(fresh))) old.before(x);
    old.after(...[...fresh.parentElement.childNodes].slice([...fresh.parentElement.childNodes].indexOf(fresh) + 1));
  }
  return true;
}

function renderBlockInPlace(key) {
  const [mid, idx] = key.split(':');
  const m = W.conv?.messages.find((x) => x.id === mid);
  if (!m) return;
  const el = $(`[data-mid="${mid}"] [data-bi="${idx}"]`);
  if (!el) return renderMessageInPlace(m);
  const b = m.content[idx];
  el.innerHTML = renderMarkdown(b.text, { idPrefix: `m${Number(m.seq)}b${idx}c` });
}

function bindScroll() {
  const box = $('#ws-msgs');
  if (!box) return;
  box.addEventListener('scroll', () => {
    const jump = $('#ws-jump');
    if (!jump) return; // another view is shown by now
    W.stick = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
    jump.hidden = W.stick;
    showAskJump();
  });
}

function afterContent() {
  // An answer that is being typed stays where it is while the agent goes on below it.
  if (W.stick && !document.activeElement?.closest?.('.ws-ask')) scrollToEnd();
  else {
    const j = $('#ws-jump');
    if (j) j.hidden = false;
  }
  showAskJump();
}

/** An agent can go on working below its open question: then this leads back to it. */
function showAskJump() {
  const j = $('#ws-ask-jump');
  const box = $('#ws-msgs');
  if (!j || !box) return;
  const card = $$('.ws-ask.st-pending', box).at(-1);
  const at = card?.getBoundingClientRect();
  const view = box.getBoundingClientRect();
  j.hidden = !card || (at.bottom > view.top + 40 && at.top < view.bottom - 40);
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
  return `ws.draft.${W.conv?.conversation.id ?? 'new'}`; // a new message keeps its text when another computer is chosen
}

function needsImportProfile() {
  const conversation = W.conv?.conversation;
  return conversation?.source.startsWith('import:') && !profileById(conversation.activeProfileId);
}

function composerHtml(isNew = false) {
  const c = W.conv?.conversation;
  const p = needsImportProfile() ? undefined : profileById(c?.activeProfileId ?? W.newForm.profileId);
  const name = p?.displayName ?? tr('the assistant');
  return T`<form class="ws-composer" id="ws-composer" data-w-form="send">
    <div id="ws-line-limits" class="ws-line-limits">${lineLimitsHtml()}</div>
    <div id="ws-fresh">${freshHtml()}</div>
    <div id="ws-editing">${editingHtml()}</div>
    <div class="ws-attach-list" id="ws-attach-list">${attachHtml()}</div>
    <label class="ws-sr" for="ws-input">Message</label>
    <textarea id="ws-input" rows="1" placeholder="Message ${esc(name)}…" aria-describedby="ws-hint"></textarea>
    <div class="ws-composer-bar" id="ws-composer-bar">${composerBarHtml(isNew)}</div>
    <div id="ws-hint" class="ws-sr">Enter sends, Shift+Enter adds a line.</div>
  </form>`;
}

/** The options of a thinking level select. `line` says what it is, where no label does. */
function levelOptions(levels, effort, line = (x) => x) {
  const byDefault = levels.byDefault ? T`default (${levelName(levels.byDefault)})` : tr('default');
  return `<option value="">${esc(line(byDefault))}</option>${[...levels.efforts, ...(effort && !levels.efforts.includes(effort) ? [effort] : [])]
    .map((e) => `<option value="${esc(e)}" ${e === effort ? 'selected' : ''}>${esc(line(levelName(e)))}</option>`)
    .join('')}`;
}

/** Above the message box when the conversation has become long: the suggestion to go on with the key points. */
function freshHtml() {
  const id = W.conv?.conversation.id;
  if (!id || W.editing || needsImportProfile() || WEB_APP[profileById(W.conv.conversation.activeProfileId)?.providerId]) return '';
  return freshBannerHtml({ ctx: W.conv.context, summary: summaryOf(W.conv.messages), not: store.get(`ws.fresh.${id}`), running: runOf(id) });
}

/** Above the message box while an earlier message is being changed. */
function editingHtml() {
  const target = W.editing && W.conv?.messages.find((m) => m.id === W.editing.id);
  if (!target) return '';
  const later = W.conv.messages.filter((m) => m.seq > target.seq);
  const moved = later.some((m) => m.content.some((b) => b.type === 'handoff')) && target.profileId !== W.conv.conversation.activeProfileId && profileById(target.profileId);
  const files = filesAfter(target.seq);
  return T`<div class="ws-editing"><div><div><strong>Changing an earlier message.</strong> What came after it is replaced by the new answer. You can go back to it later.</div>
      ${moved ? T`<div>It goes to ${esc(moved.displayName)} again, as it did then.</div>` : ''}
      ${files ? T`<div>The files that were changed after it stay as they are now. <button type="button" class="ws-link" data-w="undo" data-id="${esc(files.id)}" data-since="1">Put them back first…</button></div>` : ''}</div>
    <button type="button" class="ws-btn sm" data-w="edit-cancel">Cancel</button></div>`;
}

function renderEditing() {
  const el = $('#ws-editing');
  if (el) el.innerHTML = editingHtml();
  paintFresh();
  const list = $('#ws-attach-list');
  if (list) list.innerHTML = attachHtml();
  $$('.ws-msg.editing').forEach((x) => x.classList.remove('editing'));
  if (W.editing) $(`[data-mid="${W.editing.id}"]`)?.classList.add('editing');
}

function startEdit(id) {
  const m = W.conv.messages.find((x) => x.id === id);
  if (!m) return;
  const names = { image: tr('Image'), attachment: tr('File') };
  W.editing = { id, text: m.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n\n'), before: W.editing?.before ?? W.attachments };
  W.attachments = m.content.filter((b) => b.type in names).map((b) => ({ id: b.attachmentId, name: b.name ?? names[b.type] }));
  renderEditing();
  renderComposerBar();
  const input = $('#ws-input');
  input.value = W.editing.text;
  autosize(input);
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
}

/** Leaves the change of an earlier message; what was being written before is there again. */
function endEdit() {
  if (!W.editing) return;
  W.attachments = W.editing.before.filter((a) => a.id || a.uploading);
  W.editing = null;
  renderEditing();
  renderComposerBar();
  const input = $('#ws-input');
  if (!input) return;
  input.value = store.get(draftKey(), '');
  autosize(input);
}

/** The message that is being changed can disappear, when the conversation goes back on another device. */
function checkEditing() {
  if (!W.editing || W.sending) return;
  if (W.conv.messages.some((m) => m.id === W.editing.id)) return renderEditing();
  const { text } = W.editing;
  endEdit();
  if (!store.get(draftKey())) {
    store.set(draftKey(), text); // what was typed is not lost
    const input = $('#ws-input');
    if (input) input.value = text;
  }
  toast(tr('That message is no longer here.'), 'warn');
}

function composerBarHtml(isNew = false) {
  if (needsImportProfile()) return T`<span class="ws-muted ws-small ws-grow">Review what to share before continuing.</span>
    <button type="button" class="ws-btn primary" data-w="switch">Choose a profile</button>`;
  const c = W.conv?.conversation;
  const pid = c?.activeProfileId ?? W.newForm.profileId;
  const p = profileById(pid);
  const running = c && runOf(c.id);
  const models = W.models.get(pid) ?? [];
  const { model, effort } = chosenLevel(models, c ? c.model : W.newForm.model, c ? c.effort : W.newForm.effort);
  const levels = levelsOf(models, model);
  const status = W.statuses.get(pid);
  const warn = !p
    ? tr('Add or choose a profile first.')
    : p.metered && !p.settings.apiEnabled
      ? tr('API usage is off for this profile.')
      : p.providerId === 'claude-code' && !p.settings.allowHeadless
        ? tr('Claude Code headless is off for this profile.')
        : status?.problem
          ? fromPC(status.problem)
          : '';
  return T`
    ${takesAny(p) ? T`<button type="button" class="ws-icon-btn" data-w="attach" title="Attach files" aria-label="Attach files">${ICON.clip}</button><input type="file" id="ws-file" accept="${accepted(p)}" multiple hidden>` : ''}
    ${WEB_APP[p?.providerId] ? T`<span class="ws-muted ws-small ws-web-note">You send it in ${WEB_APP[p.providerId].name} and choose the model there.</span>` : T`<label class="ws-sr" for="ws-model">Model</label>
    <select id="ws-model" class="ws-select sm" data-w-change="${isNew ? 'new-model' : 'model'}" ${!p ? 'disabled' : ''}>
      <option value="">${p ? tr('Default model') : '—'}</option>
      ${models.map((m) => `<option value="${esc(m.id)}" ${m.id === model ? 'selected' : ''}>${esc(fromPC(m.label) || m.id)}${m.isDefault ? tr(' (default)') : ''}</option>`).join('')}
      ${model && !models.some((m) => m.id === model) ? `<option value="${esc(model)}" selected>${esc(model)}</option>` : ''}
    </select>`}
    ${levels.efforts.length || effort ? T`<label class="ws-sr" for="ws-effort">Thinking level</label>
    <select id="ws-effort" class="ws-select sm" data-w-change="${isNew ? 'new-effort' : 'effort'}" title="How long the model thinks before it answers. More thinking uses more of the plan.">${levelOptions(levels, effort, (x) => T`Thinking: ${x}`)}</select>` : ''}
    ${warn ? `<span class="ws-warn-text" title="${esc(warn)}">${esc(warn)}</span>` : T`<span class="ws-grow"></span>`}
    ${running
      ? T`${p?.capabilities?.steer ? T`<button type="button" class="ws-btn" data-w="steer" title="Send this to the running turn">Add to turn</button>` : ''}<button type="button" class="ws-btn danger" data-w="stop" title="Stop (Esc)">Stop</button>`
      : `<button type="submit" class="ws-btn primary" ${!p ? 'disabled' : ''}>${W.editing ? tr('Send again') : tr('Send')}</button>`}`;
}

function paintFresh() {
  const el = $('#ws-fresh');
  const html = el ? freshHtml() : '';
  if (el && el.innerHTML !== html) el.innerHTML = html;
}

function renderComposerBar() {
  const el = $('#ws-composer-bar');
  if (el) el.innerHTML = composerBarHtml(!W.conv);
  paintFresh();
  paintLimits();
  const input = $('#ws-input');
  const p = needsImportProfile() ? undefined : profileById(W.conv?.conversation.activeProfileId ?? W.newForm.profileId);
  if (input) input.placeholder = T`Message ${p?.displayName ?? tr('the assistant')}…`;
}

function attachHtml() {
  return W.attachments
    .map((a, i) => T`<span class="ws-attach">${a.uploading ? tr('Uploading… ') : ''}${esc(a.name)}<button type="button" data-w="unattach" data-i="${i}" aria-label="Remove ${esc(a.name)}">×</button></span>`)
    .join('');
}

function autosize(t) {
  t.style.height = 'auto';
  t.style.height = `${Math.min(t.scrollHeight, Math.round(innerHeight * 0.4))}px`;
}

async function send(copy = { ask: true }) {
  if (needsImportProfile()) return openSwitch();
  const input = $('#ws-input');
  const text = input.value.trim();
  if (!text) return;
  if (W.attachments.some((a) => a.uploading)) return toast(tr('Wait for the file to finish uploading.'), 'warn');
  if (W.sending) return;
  if (W.unsure.some((u) => u.conv === W.current && u.text === text)) {
    await recheck();
    if (W.unsure.some((u) => u.conv === W.current && u.text === text)) return toast(tr('It is still being checked whether this message arrived.'), 'warn');
    if (!$('#ws-input')?.value.trim()) return;
  }
  W.sending = true;
  // The message belongs to the computer viewed now, also if another one is chosen before it is sent.
  const key = W.hostId;
  const same = sameHost();
  const btn = $('#ws-composer button[type=submit]');
  btn?.classList.add('busy');
  try {
    const attachmentIds = W.attachments.map((a) => a.id);
    let id = W.conv?.conversation.id;
    if (!id) {
      const f = W.newForm;
      if (f.mode === 'agent' && !f.folder) throw new Error(tr('Choose the folder the agent works in.'));
      const conv = await api(at('/api/ws/conversations', key), { method: 'POST', body: { profileId: f.profileId || undefined, mode: f.mode, workingDir: f.mode === 'agent' ? f.folder : undefined, model: f.model || undefined, effort: f.effort || undefined } });
      store.set('ws.draft.new', null);
      id = conv.id;
      store.set(currentKey(key), id);
      store.set(`ws.draft.${id}`, text);
      if (same()) {
        W.current = id;
        W.conv = { conversation: conv, messages: [], sessions: [], pins: [], running: false };
        render();
      }
    }
    if (W.editing) {
      await api(at(`/api/ws/conversations/${id}/messages/${W.editing.id}/edit`, key), { method: 'POST', body: { text, attachmentIds, ...copy } });
      if (!same() || W.current !== id) return;
      endEdit();
      return scrollToEnd(true);
    }
    try {
      await api(at(`/api/ws/conversations/${id}/messages`, key), { method: 'POST', body: { text, attachmentIds, ...copy } });
    } catch (e) {
      if (e.code === 'uncertain' && e.requestId) W.unsure.push({ key, requestId: e.requestId, conv: id, text });
      throw e;
    }
    if (!same()) return store.set(`ws.draft.${id}`, null);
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
    if (e.code === 'would_copy' && same() && W.current === W.conv?.conversation.id) askCopy(() => send({}));
    else fail(e);
  } finally {
    W.sending = false;
    btn?.classList.remove('busy');
  }
}

async function attachFiles(files) {
  const p = profileById(W.conv?.conversation.activeProfileId ?? W.newForm.profileId);
  const list = () => $('#ws-attach-list') && ($('#ws-attach-list').innerHTML = attachHtml());
  for (const file of files) {
    if (W.attachments.length >= MAX_FILES) return toast(T`At most ${MAX_FILES} files fit in one message.`, 'warn');
    const no = refusal(p, file);
    if (no) {
      toast(no, 'error');
      continue;
    }
    const entry = { name: file.name, uploading: true };
    W.attachments.push(entry);
    list();
    try {
      const cid = W.conv?.conversation.id;
      const r = await upload(at(`/api/ws/attachments?name=${encodeURIComponent(file.name)}${cid ? `&conversationId=${cid}` : ''}`), file);
      entry.id = r.id;
      entry.uploading = false;
    } catch (e) {
      W.attachments = W.attachments.filter((a) => a !== entry);
      fail(e);
    }
    list();
  }
}

// ------------------------------------------------------------------ new conversation

function newConvHtml() {
  const f = W.newForm;
  const profiles = offered(W.boot.profiles ?? [], f.profileId);
  const p = profileById(f.profileId);
  const canAgent = p?.capabilities?.agent;
  const folders = folderOptions();
  if (!profiles.length) {
    return T`<div class="ws-empty"><h2>No profiles yet</h2><p>Add Codex, Claude Code or an API key in <button class="ws-link" data-w="view" data-view="accounts">Agents & accounts</button>.</p></div>`;
  }
  const claudeOff = p?.providerId === 'claude-code' && !p.settings.allowHeadless;
  return T`
    <h2 class="ws-h2">Start a conversation</h2>
    ${multi() ? T`<div class="ws-field"><label class="ws-label" for="ws-new-host">Runs on</label>
      <select id="ws-new-host" class="ws-select" data-w-change="new-host">${W.hosts.map((h) => `<option value="${esc(keyOf(h))}" ${keyOf(h) === W.hostId ? 'selected' : ''} ${h.status === 'online' ? '' : 'disabled'}>${esc(h.displayName)}${h.type === 'local' ? tr(' (this PC)') : h.status === 'online' ? '' : tr(' (offline)')}</option>`).join('')}</select>
      ${W.hostId ? T`<p class="ws-muted ws-small">The agent runs on ${esc(hostName())}, with its login and its files. The conversation is kept there.</p>` : ''}</div>` : ''}
    <div class="ws-field">
      <span class="ws-label">Who answers</span>
      <div class="ws-radio-list" role="radiogroup" aria-label="Profile">
        ${profiles
          .map((x) => {
            const st = W.statuses.get(x.id);
            const off = x.metered && !x.settings.apiEnabled;
            return `<label class="ws-radio ${f.profileId === x.id ? 'on' : ''}">
              <input type="radio" name="ws-new-profile" value="${esc(x.id)}" aria-label="${esc(x.displayName)}" ${f.profileId === x.id ? 'checked' : ''} data-w-change="new-profile">
              ${logo(x.providerId)}<span><strong>${esc(x.displayName)}</strong><span class="ws-muted ws-small"> ${esc(PROVIDER_NAME[x.providerId])} · ${esc(fromPC(x.billingLabel))}${off ? tr(' · API usage off') : ''}${st?.plan ? ` · ${esc(fromPC(st.plan))}` : ''}${st?.problem ? ` · ${esc(fromPC(st.problem))}` : st?.signedIn === false ? tr(' · not signed in') : ''}</span></span>
            </label>`;
          })
          .join('')}
      </div>
    </div>
    ${WEB_APP[p?.providerId] ? T`<div class="ws-callout">You ask ${WEB_APP[p.providerId].name} yourself: each question gets a button that copies it and opens ${WEB_APP[p.providerId].name} in your browser, and you paste the answer back here. It uses the limits of the ${WEB_APP[p.providerId].name} app.</div>` : ''}
    ${claudeOff ? T`<div class="ws-callout">Claude Code headless use is off for this profile. Turn it on in <button class="ws-link" data-w="view" data-view="accounts">Agents & accounts</button>, or open Claude Code in a terminal in a folder (with Remote Control, so it also shows up in Monitor).
      ${folders.length ? T`<div class="ws-row"><select class="ws-select" id="ws-term-folder">${folders.map((d) => `<option value="${esc(d.path)}">${esc(d.name)} — ${esc(d.path)}</option>`).join('')}</select><button class="ws-btn" data-w="claude-terminal">Open in Claude Code (terminal)</button></div>` : ''}</div>` : ''}
    <div class="ws-field">
      <span class="ws-label">Mode</span>
      <div class="ws-seg" role="radiogroup" aria-label="Mode">
        <label class="${f.mode === 'chat' ? 'on' : ''}"><input type="radio" name="ws-new-mode" value="chat" ${f.mode === 'chat' ? 'checked' : ''} data-w-change="new-mode"> Chat</label>
        <label class="${f.mode === 'agent' ? 'on' : ''} ${canAgent ? '' : 'disabled'}"><input type="radio" name="ws-new-mode" value="agent" ${f.mode === 'agent' ? 'checked' : ''} ${canAgent ? '' : 'disabled'} data-w-change="new-mode"> Agent</label>
      </div>
      <p class="ws-muted ws-small">${f.mode === 'agent' ? tr('The agent can read and change files and run commands in the folder below. It asks before running commands or changing files.') : tr('Chat mode: no project needed, no commands and no file changes.')}${canAgent ? '' : tr(' This profile can only chat.')}</p>
    </div>
    ${f.mode === 'agent' ? T`<div class="ws-field">
      <label class="ws-label" for="ws-new-folder">Folder${W.hostId ? T` on ${esc(hostName())}` : ''}</label>
      <select id="ws-new-folder" class="ws-select" data-w-change="new-folder">
        <option value="">Choose a folder…</option>
        ${folders.map((d) => `<option value="${esc(d.path)}" ${f.folder === d.path ? 'selected' : ''}>${esc(d.name)} — ${esc(d.path)}</option>`).join('')}
      </select>
      ${W.localAdmin ? T`<div class="ws-row"><input id="ws-new-path" class="ws-input" placeholder="Or type a folder path, like D:\\code\\my-app" value="${esc(f.typed ?? (folders.some((d) => d.path === f.folder) ? '' : f.folder))}"><button class="ws-btn" data-w="add-folder">Use</button></div>${W.hostId ? T`<p class="ws-muted ws-small">A folder it doesn’t know yet works once it is allowed there: Computers → May add folders.</p>` : ''}` : mayHere('folders') ? '' : T`<p class="ws-muted ws-small">From here you can pick folders ${esc(place())} already knows. Add others on ${W.hostId ? tr('that computer') : tr('the PC')} itself.</p>`}
      ${newFolderHtml()}
    </div>` : ''}
    ${p && p.metered ? T`<div class="ws-callout warn">${esc(p.displayName)} is billed per token by the API account${p.settings.apiEnabled ? '' : tr(', and API usage is off for it. Switch it on in Agents & accounts to use it')}.</div>` : ''}`;
}

/** A new folder is made by name, in the place the PC has for them. */
function newFolderHtml() {
  if (!mayHere('folders')) return '';
  if (!W.place) return W.localAdmin ? '' : T`<p class="ws-muted ws-small">New folders can’t be made yet: choose on the PC where they go (Monitor → Phone setup → Paired devices).</p>`;
  if (!W.newFolder) return T`<button type="button" class="ws-btn sm ws-newf" data-w="newf">New folder…</button>`;
  return T`<div class="ws-row"><input id="ws-newf-name" class="ws-input" placeholder="Name of the new folder" aria-label="Name of the new folder" maxlength="80" autocomplete="off" spellcheck="false" value="${esc(W.newFolder.name)}"><button type="button" class="ws-btn primary" data-w="newf-go">Create</button><button type="button" class="ws-btn" data-w="newf-not">Cancel</button></div>
    <p class="ws-muted ws-small">It is made in ${esc(W.place)} on the PC.</p>`;
}

async function makeFolder(el) {
  const name = $('#ws-newf-name')?.value.trim();
  if (!name) return $('#ws-newf-name')?.focus();
  await act(async () => {
    const made = await api('/api/new-folder', { method: 'POST', body: { name } });
    W.newFolder = null;
    await loadFolders();
    if (!folderOptions().some((f) => f.path === made.path)) (W.folders ??= []).unshift({ path: made.path, name: made.name });
    if (W.modal?.type === 'agent') W.modal.folder = made.path;
    else {
      W.newForm.folder = made.path;
      W.newForm.typed = undefined;
    }
    redrawFolders();
    toast(T`${made.name} is ready.`);
  }, el);
}

/** Where the choice of a folder is right now: the dialog, or the page for a new conversation. */
function redrawFolders() {
  if (W.modal?.type === 'agent') renderModal();
  else renderMain();
  $('#ws-newf-name')?.focus();
}

// ------------------------------------------------------------------ files and pages of the PC

function paintFiles() {
  const el = $('#ws-files');
  if (el && W.view === 'files') el.innerHTML = filesHtml(W.files ?? {});
}

/** A folder or a file, or (without a path) the start: the known folders and the pages that run now. */
async function openFiles(path, isFile = false) {
  const F = (W.files = { path, isFile, busy: !!path });
  paintFiles();
  const now = () => W.files === F;
  try {
    if (!path) {
      const pages = api('/api/pages').then((p) => (F.pages = p), (e) => (F.pages = [], now() && fail(e))).then(() => now() && paintFiles());
      F.folders = await api('/api/files/folders');
      paintFiles();
      return void (await pages);
    }
    const q = `?path=${encodeURIComponent(path)}`;
    if (!isFile) F.list = await api(`/api/files/list${q}`);
    else {
      F.file = await api(`/api/files/read${q}`);
      if (F.file.kind === 'image') {
        fetchBlob(`/api/files/raw${q}`)
          .then((b) => (F.url = URL.createObjectURL(b)), (e) => (F.urlError = e.message))
          .then(() => now() && paintFiles());
      }
    }
  } catch (e) {
    F.error = e.message;
  }
  F.busy = false;
  if (!now()) return;
  paintFiles();
  $('.ws-scroll')?.scrollTo(0, 0);
}

function showFiles(path, isFile) {
  W.view = 'files';
  W.drawer = false;
  store.set('ws.view', 'files');
  void openFiles(path, isFile);
  render();
}

async function openPage(what, title) {
  const m = { type: 'page', title };
  openModal(m);
  try {
    m.url = (await api('/api/pages/open', { method: 'POST', body: what })).url;
  } catch (e) {
    m.error = e.message;
  }
  if (W.modal === m) renderModal();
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
  el.innerHTML = T`<div class="ws-panel-top"><div class="ws-tabs" role="tablist">${tab('session', tr('Session'))}${tab('changes', tr('Changes'))}${tab('task', tr('Task'))}${tab('usage', tr('Usage'))}</div>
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
    const models = W.models.get(c.activeProfileId) ?? [];
    const sel = chosenLevel(models, c.model, c.effort);
    const levels = levelsOf(models, sel.model);
    const capList = Object.entries(CAPS).map(([k, label]) => `<span class="ws-cap ${caps[k] && caps[k] !== 'none' ? 'yes' : 'no'}">${label}</span>`).join('');
    return T`<dl class="ws-dl">
      ${multi() ? T`<dt>Runs on</dt><dd>${esc(hostName())}</dd>` : ''}
      <dt>Profile</dt><dd>${p ? `${logo(p.providerId)} ${esc(p.displayName)}` : '—'}</dd>
      <dt>Provider</dt><dd>${esc(PROVIDER_NAME[p?.providerId] ?? '—')}</dd>
      <dt>Billing</dt><dd>${esc(fromPC(p?.billingLabel) ?? '—')}${st?.billing && st.billing !== 'unknown' && p && st.billing !== p.billingType ? T` <span class="ws-tag bad">login bills ${esc(BILLING[st.billing] ?? st.billing)}</span>` : ''}</dd>
      <dt>Login</dt><dd>${st ? (st.signedIn ? T`Signed in${st.plan ? ` · ${esc(fromPC(st.plan))}` : ''}` : st.signedIn === false ? tr('Not signed in') : tr('Unknown')) : '…'}${st?.problem ? `<div class="ws-small ws-bad">${esc(fromPC(st.problem))}</div>` : ''}</dd>
      <dt>Model</dt><dd>${esc(sel.model ? fromPC(models.find((x) => x.id === sel.model)?.label) || sel.model : tr('Default'))}</dd>
      ${levels.efforts.length || sel.effort ? T`<dt>Thinking level</dt><dd>${esc(sel.effort ? levelName(sel.effort) : levels.byDefault ? T`Default (${levelName(levels.byDefault)})` : tr('Default'))}</dd>` : ''}
      <dt>Mode</dt><dd>${c.mode === 'agent' ? T`Agent in <code>${esc(c.workingDir)}</code>` : tr('Chat')}</dd>
      ${W.conv.context ? T`<dt>Context</dt><dd>${esc(contextText(W.conv.context))}${W.conv.context.long ? T` <button class="ws-link" data-w="fresh">Go on with the key points…</button>` : ''}</dd>` : ''}
      <dt>Native session</dt><dd>${cur?.nativeSessionId ? `<code class="ws-break">${esc(cur.nativeSessionId)}</code>` : T`<span class="ws-muted">Not started yet</span>`}</dd>
      <dt>Sessions</dt><dd>${W.conv.sessions.length ? W.conv.sessions.map((s) => `<div class="ws-small">${esc(profileById(s.profileId)?.displayName ?? s.providerId)} · ${esc(SESSION_STATUS[s.status] ?? s.status)}${s.seedChars ? T` · ${Number(s.seedChars).toLocaleString()} chars carried over` : ''}</div>`).join('') : T`<span class="ws-muted">None</span>`}</dd>
      <dt>Can</dt><dd class="ws-caps">${capList}</dd>
    </dl>
    ${p?.providerId === 'claude-code' && c.workingDir ? T`<button class="ws-btn sm" data-w="claude-terminal" data-folder="${esc(c.workingDir)}">Open this folder in Claude Code (terminal)</button>` : ''}
    ${canSendToClaude() ? T`<button class="ws-btn sm" data-w="claude-app">Send to the Claude app on the PC</button>` : ''}`;
  }
  if (W.panel === 'changes') {
    if (c.mode !== 'agent') return T`<p class="ws-muted">Changes to files show here in agent mode.</p>`;
    const d = W.diff;
    if (!d) {
      void loadDiff();
      return T`<p class="ws-muted">Loading…</p>`;
    }
    const cannot = undoProblemHtml(d.undoProblem);
    if (!d.repo) return T`${cannot}<p class="ws-muted">${esc(c.workingDir)} is not a git repository, so changes can’t be listed.</p>${W.liveDiff ? diffHtml(W.liveDiff) : ''}`;
    return T`${cannot}<div class="ws-row"><span class="ws-muted ws-small">${esc(d.branch ?? '')} ${d.head ? `@ ${esc(d.head)}` : ''}</span><span class="ws-grow"></span><button class="ws-btn sm" data-w="diff-refresh">Refresh</button></div>
      ${d.changes.length ? `<ul class="ws-files">${d.changes.map((f) => `<li><span class="ws-fst">${esc(f.status)}</span> <code>${esc(f.path)}</code></li>`).join('')}</ul>` : T`<p class="ws-muted">No uncommitted changes.</p>`}
      ${d.diff ? diffHtml(d.diff) : ''}${d.truncated ? T`<p class="ws-muted ws-small">The diff is too long to show in full.</p>` : ''}`;
  }
  if (W.panel === 'task') {
    const t = W.conv.task;
    const cp = W.conv.checkpoint?.data;
    const pins = pinsHtml();
    if (!t && !cp) return pins + T`<p class="ws-muted">In agent mode, the task and a checkpoint (what was done, what failed, what’s next) are kept here and updated after each reply.</p>`;
    const list = (title, items) => (items?.length ? `<h4>${title}</h4><ul>${items.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>` : '');
    return pins + `<div class="ws-task">${t ? T`<h4>Objective</h4><p>${esc(t.objective)}</p>` : ''}
      ${cp ? T`${list(tr('Requirements'), cp.requirements)}${list(tr('Constraints'), cp.constraints)}${list(tr('Decisions'), cp.decisions?.map(note))}${list(tr('Completed'), cp.completedWork?.map(action))}${list(tr('Failed attempts'), cp.failedAttempts?.map(note))}${list(tr('Relevant files'), cp.relevantFiles)}${cp.gitState ? T`<h4>Git</h4><p class="ws-small">${esc(note(cp.gitState))}</p>` : ''}${list(tr('Tests'), cp.testResults?.map(note))}<h4>Next</h4><p>${esc(note(cp.nextAction))}</p>
      <p class="ws-muted ws-small">Checkpoint from ${clock(W.conv.checkpoint.createdAt)}. Built from the conversation and git, not by a model.</p>` : ''}</div>`;
  }
  if (W.panel === 'usage') {
    if (!W.usage) {
      void loadUsage();
      return T`<p class="ws-muted">Loading…</p>`;
    }
    const u = W.usage.profiles.find((x) => x.profileId === c.activeProfileId);
    return u ? usageCard(u) : T`<p class="ws-muted">No usage yet.</p>`;
  }
  return '';
}

function pinsHtml() {
  const pins = W.conv.pins ?? [];
  return T`<div class="ws-task"><h4>Always keep in mind</h4>
    ${pins.length ? `<ul class="ws-pins">${pins.map((x) => T`<li><span>${esc(x.text)}</span><button class="ws-mini" data-w="pin-remove" data-id="${esc(x.id)}" aria-label="Remove: ${esc(x.text.slice(0, 60))}">Remove</button></li>`).join('')}</ul>` : T`<p class="ws-muted ws-small">Requirements you add here go along, word for word, whenever this conversation is handed to another model or computer.</p>`}
    <button class="ws-btn sm" data-w="pin-text">Add a requirement…</button></div>`;
}

async function loadDiff() {
  if (!W.conv) return;
  const same = sameHost();
  const id = W.conv.conversation.id;
  let d;
  try {
    d = await hapi(`/api/ws/conversations/${id}/diff`);
  } catch (e) {
    d = { repo: false, changes: [], diff: '', error: e.message };
  }
  if (!same() || W.current !== id) return;
  W.diff = d;
  if (W.panel === 'changes') renderPanel();
}

async function loadUsage() {
  const same = sameHost();
  let u;
  try {
    u = await hapi('/api/ws/usage');
  } catch (e) {
    u = { profiles: [], policy: {}, error: e.message };
  }
  if (!same()) return;
  const cards = JSON.stringify(W.usage?.policy) === JSON.stringify(u.policy) ? $('#ws-usage-cards') : null;
  W.usage = u;
  // New numbers don't touch the policy form below, which may be in the middle of a change.
  if (W.view === 'usage' && cards) cards.innerHTML = u.profiles.map(usageCard).join('');
  else if (W.view === 'usage') renderMain();
  if (W.panelOpen && W.panel === 'usage') renderPanel();
}

// ------------------------------------------------------------------ accounts

function accountsHtml() {
  const profiles = W.boot.profiles ?? [];
  const byProvider = (W.boot.providers ?? []).map((prov) => {
    const list = profiles.filter((p) => p.providerId === prov.id);
    return T`<section class="ws-section">
      <div class="ws-section-h">${logo(prov.id)}<h2>${esc(profileName(prov.name))}</h2><span class="ws-muted ws-small">${esc(prov.vendor)} · ${prov.web ? tr('you ask on its website and paste the answers') : prov.local ? tr('runs on this PC, no costs') : prov.billingType === 'subscription' ? tr('uses your plan through the official program') : tr('API key, billed per token')}</span></div>
      <p class="ws-small">${esc(fromPC(prov.about))}</p>
      <details class="ws-limits"><summary>Limits of this integration</summary><ul>${prov.limits.map((l) => `<li>${esc(fromPC(l))}</li>`).join('')}</ul></details>
      ${list.map(profileCard).join('') || T`<p class="ws-muted">No profile.</p>`}
    </section>`;
  });
  return T`
    <p class="ws-muted">A profile is one way to use a provider: an account, its login, and who pays. Keep personal and work accounts in separate profiles. Nothing is ever switched or billed without you choosing it.</p>
    <div class="ws-row"><button class="ws-btn" data-w="statuses">Check sign-in again</button>${W.admin ? T`<button class="ws-btn primary" data-w="add-profile">Add profile</button>` : T`<span class="ws-muted ws-small">Profiles, logins, keys and budgets can only be changed on that computer itself.</span>`}</div>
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
  W.newForm.model = W.newForm.effort = '';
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
    const label = u.available ? T`Update to ${esc(u.latest)}` : tr('Check for update');
    const action = running
      ? T`<button class="ws-btn sm busy" disabled>Updating…</button>`
      : p.canUpdate && (W.admin || mayHere('updates'))
        ? `<button class="ws-btn sm ${u.available ? 'primary' : ''}" data-w="update-program" data-id="${esc(p.id)}" aria-label="${label}: ${esc(p.name)}">${label}</button>`
        : u.available
          ? T`<span class="ws-muted ws-small">Update it on that computer</span>`
          : T`<span class="ws-muted ws-small">Up to date</span>`;
    return `<tr>
      <td><strong>${esc(p.name)}</strong>${recent ? `<div class="ws-small ${u.state === 'failed' ? 'ws-bad' : 'ws-muted'}" role="status">${esc(fromPC(u.message))}</div>` : ''}</td>
      <td>${esc(p.version ?? tr('unknown'))}</td>
      <td>${u.latest ? esc(u.latest) : T`<span class="ws-muted" title="Only its own updater can tell">unknown</span>`}</td>
      <td>${W.admin || mayHere('updates') || u.available || running ? action : T`<span class="ws-muted ws-small">—</span>`}</td>
    </tr>`;
  });
  return T`<section class="ws-section" id="ws-programs"><div class="ws-section-h"><h2>Programs on ${esc(place())}</h2></div>
    <p class="ws-small">Updating runs the vendor’s own updater. New versions often bring new models, which appear here without a restart. Nothing is updated until you say so.</p>
    <table class="ws-table"><thead><tr><th>Program</th><th>Installed</th><th>Newest</th><th></th></tr></thead><tbody>${rows.join('')}</tbody></table></section>`;
}

async function updateProgram(id, el) {
  const p = (W.boot.programs ?? []).find((x) => x.id === id);
  if (!p) return;
  const run = (force) => api(`/api/agents/${id}/update`, { method: 'POST', body: { force } });
  const r = await act(() => run(false), el);
  if (!r) return;
  if (!r.needsConfirm) return toast(fromPC(r.message), r.ok ? 'ok' : 'warn');
  openModal({ type: 'confirm', title: T`Update ${p.name}?`, text: fromPC(r.message), ok: tr('Update'), onOk: async () => {
    const done = await run(true);
    toast(fromPC(done.message), done.ok ? 'ok' : 'warn');
  } });
}

function projectsHtml() {
  const projects = W.boot.projects ?? [];
  const profiles = (W.boot.profiles ?? []).filter((p) => p.enabled);
  const name = (id) => profileById(id)?.displayName ?? tr('the default profile');
  const rows = projects.map((pr) => `<tr>
      <td><strong>${esc(pr.name)}</strong><div class="ws-small ws-muted"><code>${esc(pr.path)}</code></div></td>
      <td>${W.admin
        ? T`<select class="ws-select sm" data-w-change="project-profile" data-id="${esc(pr.id)}" aria-label="Profile for ${esc(pr.name)}">
            <option value="">Default profile</option>
            ${profiles.map((p) => `<option value="${esc(p.id)}" ${pr.defaultProfileId === p.id ? 'selected' : ''}>${esc(p.displayName)}</option>`).join('')}
          </select>`
        : esc(pr.defaultProfileId ? name(pr.defaultProfileId) : tr('Default profile'))}</td>
      ${W.admin ? T`<td><button class="ws-btn sm" data-w="remove-project" data-id="${esc(pr.id)}" aria-label="Remove ${esc(pr.name)}">Remove</button></td>` : ''}
    </tr>`);
  return T`<section class="ws-section"><div class="ws-section-h"><h2>Projects</h2></div>
    <p class="ws-small">A project is a folder agents may work in. Give one its own profile (a work account for a work repository, say) and new conversations there start with it. You can still pick another each time.</p>
    ${rows.length ? T`<table class="ws-table"><thead><tr><th>Folder</th><th>New conversations use</th>${W.admin ? '<th></th>' : ''}</tr></thead><tbody>${rows.join('')}</tbody></table>` : T`<p class="ws-muted ws-small">No projects yet: they are added when you start an agent conversation in a folder.</p>`}
  </section>`;
}

function profileCard(p) {
  const st = W.statuses.get(p.id);
  const prov = providerOf(p.providerId);
  const login = prov?.web ? tr('In your own browser: the workspace can’t see it') : prov?.local ? (!st ? tr('Checking…') : st.signedIn ? T`None needed. Running${st.version ? ` · ${esc(st.version)}` : ''}` : tr('None needed. Not running')) : !st ? tr('Checking…') : st.installed === false ? tr('Not installed') : st.signedIn ? T`Signed in${st.plan ? ` · ${esc(fromPC(st.plan))}` : ''}` : st.signedIn === false ? tr('Not signed in') : tr('Unknown');
  const mismatch = st && st.billing !== 'unknown' && st.billing !== p.billingType;
  const s = p.settings;
  const cli = !!prov?.cli;
  const keyed = !cli && !prov?.web && !prov?.local;
  return T`<article class="ws-card" data-pid="${esc(p.id)}">
    <header class="ws-card-h"><strong>${esc(p.displayName)}</strong>${p.isDefault ? T`<span class="ws-tag">Default</span>` : ''}${p.enabled ? '' : T`<span class="ws-tag bad">Off</span>`}<span class="ws-tag ${p.metered ? 'warn' : ''}">${esc(fromPC(p.billingLabel))}</span></header>
    <dl class="ws-dl">
      <dt>Login</dt><dd>${login}${st?.problem ? `<div class="ws-small ws-bad">${esc(fromPC(st.problem))}</div>` : ''}${st?.detail ? `<div class="ws-small ws-muted">${esc(fromPC(st.detail))}</div>` : ''}</dd>
      ${mismatch ? T`<dt>Billing</dt><dd class="ws-bad">This login bills ${esc(BILLING[st.billing] ?? st.billing)}, but the profile is set to ${esc(fromPC(p.billingLabel))}. Turns are refused until that matches or you allow API usage.</dd>` : ''}
      ${cli ? T`<dt>Config</dt><dd>${p.isolated ? tr('Its own config folder and login (separate from your other profiles)') : T`Your normal ${esc(PROVIDER_NAME[p.providerId])} login, used as it is (never changed by the workspace)`}${prov.isolationNote ? `<div class="ws-small ws-muted">${esc(fromPC(prov.isolationNote))}</div>` : ''}</dd>` : ''}
      ${keyed ? T`<dt>Key</dt><dd>${p.hasKey ? tr('Saved (encrypted for your Windows account)') : tr('None')}</dd>` : ''}
      ${keyed ? T`<dt>API usage</dt><dd>${s.apiEnabled ? tr('On') : tr('Off: nothing is sent')}</dd>` : ''}
      ${prov?.local ? T`<dt>Context length</dt><dd>${s.contextTokens ? T`${num(s.contextTokens)} tokens` : tr('As set in Ollama')}</dd>` : ''}
      ${s.baseUrl ? T`<dt>Endpoint</dt><dd><code>${esc(s.baseUrl)}</code></dd>` : ''}
      ${s.dailyBudgetUsd != null || s.monthlyBudgetUsd != null ? T`<dt>Budget</dt><dd>${s.dailyBudgetUsd != null ? T`${usd(s.dailyBudgetUsd)}/day ` : ''}${s.monthlyBudgetUsd != null ? T`${usd(s.monthlyBudgetUsd)}/month` : ''}</dd>` : ''}
      ${cli ? T`<dt>Approvals</dt><dd>${esc((s.agentApprovals === 'auto' ? fromPC(prov.approvals?.auto) : fromPC(prov.approvals?.ask)) ?? tr('Asks first'))}</dd>` : ''}
      ${p.providerId === 'claude-code' ? T`<dt>Headless</dt><dd>${s.allowHeadless ? tr('On: the workspace runs your Claude Code with claude -p') : tr('Off: use the terminal instead')}</dd>` : ''}
      ${WEB_APP[p.providerId] ? T`<dt>Usage</dt><dd>${webUsageHtml(p.providerId)}</dd>` : ''}
      ${hasPlan(p) ? T`<dt>Usage</dt><dd data-limits="${esc(p.id)}">${cardLimitsHtml(p)}</dd>` : ''}
    </dl>
    ${W.admin ? T`<div class="ws-card-actions">
      ${cli ? T`<button class="ws-btn sm" data-w="login" data-id="${esc(p.id)}">Sign in…</button>` : ''}
      <button class="ws-btn sm" data-w="edit-profile" data-id="${esc(p.id)}">Edit</button>
      ${p.isDefault ? '' : T`<button class="ws-btn sm" data-w="default-profile" data-id="${esc(p.id)}">Make default</button>`}
      <button class="ws-btn sm" data-w="toggle-profile" data-id="${esc(p.id)}">${p.enabled ? tr('Turn off') : tr('Turn on')}</button>
      <button class="ws-btn sm danger" data-w="remove-profile" data-id="${esc(p.id)}">Remove</button>
    </div>` : ''}
  </article>`;
}

const levelOfUse = (v) => (v >= 100 ? 'bad' : v >= (W.usage?.policy?.notifyAtPercent ?? W.boot?.policy?.notifyAtPercent ?? 80) ? 'warn' : '');

function bar(label, pct, resetsAt) {
  const v = Math.max(0, Math.min(100, pct ?? 0));
  const cls = levelOfUse(v);
  return `<div class="ws-bar-row"><span class="ws-small">${esc(label)}</span><span class="ws-bar ${cls}" role="progressbar" aria-valuenow="${Math.round(v)}" aria-valuemin="0" aria-valuemax="100"><span style="width:${v}%"></span></span><span class="ws-small">${Math.round(v)}%${resetsAt ? T` · resets ${clock(resetsAt)}` : ''}</span></div>`;
}

// ------------------------------------------------------------------ plan limits, wherever they show

/** Readings come with the profiles and as events, in any order: the newest one counts. */
function setLimits(id, snap) {
  if (snap?.windows && (snap.updatedAt ?? 0) >= (W.limits.get(id)?.updatedAt ?? 0)) W.limits.set(id, snap);
}

function learnLimits(profiles) {
  for (const p of profiles ?? []) {
    setLimits(p.id, p.rateLimits);
    setLimits(p.id, p.status?.rateLimits);
  }
}

/** A plan with limits, as far as is known, and signed in to. */
function hasPlan(p) {
  const st = W.statuses.get(p.id);
  return !!p.enabled && !p.metered && p.capabilities?.usage === 'quota' && st?.installed !== false && st?.signedIn !== false;
}

const pctText = (w) => (w.usedPercent == null ? '–' : `${Math.round(w.usedPercent)}%`);

function limitCells(windows) {
  return windows
    .map((w) => `<span class="ws-lim"><span>${esc(fromPC(w.label))} <b>${pctText(w)}</b></span><span class="ws-bar ${levelOfUse(w.usedPercent ?? 0)}"><span style="width:${Math.min(100, w.usedPercent ?? 0)}%"></span></span></span>`)
    .join('');
}

/** When it gets tight, the time it resets matters too. */
function limitResets(windows, snap) {
  const reached = snap.reached ? T`<span class="ws-lim-reset ws-bad">Limit reached</span>` : '';
  return reached + windows
    .filter((w) => w.resetsAt && levelOfUse(w.usedPercent ?? 0))
    .map((w) => `<span class="ws-lim-reset">${T`${esc(fromPC(w.label))}: resets ${clock(w.resetsAt)}`}</span>`)
    .join('');
}

/** All windows with their reset times, for the tooltip and for screen readers. */
function limitsTitle(p, windows) {
  return [p.displayName, ...windows.map((w) => `${fromPC(w.label)} ${Math.round(w.usedPercent)}%${w.resetsAt ? T` · resets ${clock(w.resetsAt)}` : ''}`)].join('\n');
}

/** Every plan, in the sidebar. */
function sideLimitsHtml() {
  const list = (W.boot?.profiles ?? []).filter((p) => hasPlan(p) && W.limits.get(p.id)?.windows.length);
  return list
    .map((p) => {
      const snap = W.limits.get(p.id);
      const all = snap.windows;
      const short = shortLimits(all);
      const twin = list.some((x) => x !== p && x.providerId === p.providerId);
      const title = esc(limitsTitle(p, all));
      return `<button class="ws-side-limit" data-w="view" data-view="usage" title="${title}" aria-label="${title}">${logo(p.providerId)}<span class="ws-lims">${twin ? `<span class="ws-lim-name">${esc(p.displayName)}</span>` : ''}${limitCells(short)}${limitResets(short, snap)}</span></button>`;
    })
    .join('');
}

/** The plan that answers here, above the message box where the sidebar is hidden. */
function lineLimitsHtml() {
  if (needsImportProfile()) return '';
  const c = W.conv?.conversation;
  const p = profileById(c?.activeProfileId ?? W.newForm.profileId);
  const snap = p && hasPlan(p) ? W.limits.get(p.id) : undefined;
  const all = snap?.windows;
  if (!all?.length) return '';
  const short = shortLimits(all, (c ? c.model : W.newForm.model) ?? '');
  const title = esc(limitsTitle(p, all));
  return `<button type="button" class="ws-lims" data-w="view" data-view="usage" title="${title}" aria-label="${title}">${limitCells(short)}${limitResets(short, snap)}</button>`;
}

/** Only the web app knows how much of its limits is used. */
function webUsageHtml(pid) {
  const app = WEB_APP[pid];
  return T`Only ${app.name} shows it: open <a href="${app.url}" target="_blank" rel="noopener noreferrer">${app.name} ↗</a>, then Settings → Usage limits.`;
}

function cardLimitsHtml(p) {
  const windows = W.limits.get(p.id)?.windows ?? [];
  return windows.map((w) => bar(fromPC(w.label), w.usedPercent, w.resetsAt)).join('') || T`<span class="ws-muted ws-small">Plan limits show after the first turn or a sign-in check.</span>`;
}

/** Shows new readings where they are, without touching the rest of the page. */
function paintLimits() {
  const side = $('#ws-side-limits');
  if (side) side.innerHTML = sideLimitsHtml();
  const line = $('#ws-line-limits');
  if (line) line.innerHTML = lineLimitsHtml();
  for (const el of $$('[data-limits]')) {
    const p = profileById(el.dataset.limits);
    if (p) el.innerHTML = cardLimitsHtml(p);
  }
}

// ------------------------------------------------------------------ usage

function usageCard(u) {
  if (WEB_APP[u.providerId]) {
    return T`<article class="ws-card">
      <header class="ws-card-h">${logo(u.providerId)}<strong>${esc(u.name)}</strong><span class="ws-tag">Subscription</span></header>
      <p class="ws-small">${webUsageHtml(u.providerId)}</p>
    </article>`;
  }
  const budget = (spent, limit, label) => (limit != null ? bar(T`${label} budget ${usd(limit)}`, limit > 0 ? (spent / limit) * 100 : 100) : '');
  const kind = u.usageKind;
  const costNote = u.metered
    ? u.month.unknownCost
      ? T`${Number(u.month.unknownCost)} turn(s) this month have no price, so they are not counted`
      : tr('estimated from your prices or reported by the provider')
    : u.billingType === 'local'
      ? tr('it runs on this PC, so nothing is billed')
      : u.providerId === 'opencode'
        ? tr('plans and free models are not billed per use; for other models, opencode reports the cost')
        : u.providerId === 'claude-code'
      ? tr('not billed per token on a plan; Claude Code reports what the same use would cost on the API')
      : tr('not billed per token on a plan; the provider reports no cost (unavailable)');
  const cost = (p) => (p.events && p.unknownCost < p.events ? `${usd(p.costUsd)}${p.unknownCost ? '+' : ''}` : '—');
  return T`<article class="ws-card">
    <header class="ws-card-h">${logo(u.providerId)}<strong>${esc(u.name)}</strong><span class="ws-tag ${u.metered ? 'warn' : ''}">${u.metered ? (u.apiEnabled ? tr('API on') : tr('API off')) : (BILLING[u.billingType] ?? tr('Subscription'))}</span></header>
    <table class="ws-table"><thead><tr><th></th><th>Input</th><th>Output</th><th>Cost</th><th>Turns</th></tr></thead><tbody>
      <tr><td>Today</td><td>${num(u.today.inputTokens)}</td><td>${num(u.today.outputTokens)}</td><td>${cost(u.today)}</td><td>${Number(u.today.events)}</td></tr>
      <tr><td>This month</td><td>${num(u.month.inputTokens)}</td><td>${num(u.month.outputTokens)}</td><td>${cost(u.month)}</td><td>${Number(u.month.events)}</td></tr>
    </tbody></table>
    <p class="ws-muted ws-small">Cost: ${esc(costNote)}.</p>
    ${budget(u.today.costUsd, u.dailyBudgetUsd, tr('Daily'))}${budget(u.month.costUsd, u.monthlyBudgetUsd, tr('Monthly'))}
    ${u.rateLimits?.windows?.length ? u.rateLimits.windows.map((w) => bar(fromPC(w.label), w.usedPercent, w.resetsAt)).join('') : u.billingType === 'local' ? '' : kind === 'quota' ? T`<p class="ws-muted ws-small">Plan limits show after the first turn or a sign-in check.</p>` : T`<p class="ws-muted ws-small">This provider does not report plan limits: unavailable.</p>`}
    ${u.rateLimits?.reached ? T`<div class="ws-row"><span class="ws-bad ws-small">Limit reached: new turns on this profile are paused.</span><button class="ws-btn sm" data-w="resume-profile" data-id="${esc(u.profileId)}">It has reset: resume</button></div>` : ''}
  </article>`;
}

function usageHtml() {
  if (!W.usage) return T`<p class="ws-muted">Loading…</p>`;
  const pol = W.usage.policy;
  return T`
    <div class="ws-grid" id="ws-usage-cards">${W.usage.profiles.map(usageCard).join('')}</div>
    <section class="ws-section"><div class="ws-section-h"><h2>Policy</h2></div>
      <form class="ws-form" data-w-form="policy">
        <label class="ws-check"><input type="checkbox" name="preferSubscription" ${pol.preferSubscription ? 'checked' : ''} ${W.admin ? '' : 'disabled'}> Prefer subscription profiles for new conversations</label>
        <label class="ws-check"><input type="checkbox" name="pauseOnExhausted" ${pol.pauseOnExhausted ? 'checked' : ''} ${W.admin ? '' : 'disabled'}> Pause a profile when its plan limit is reached</label>
        <label class="ws-check"><input type="checkbox" name="resumeAfterReset" ${pol.resumeAfterReset ? 'checked' : ''} ${W.admin ? '' : 'disabled'}> Allow it again by itself once the limit resets (otherwise: after you check again)</label>
        <label class="ws-check"><input type="checkbox" name="notifyOnExhausted" ${pol.notifyOnExhausted ? 'checked' : ''} ${W.admin ? '' : 'disabled'}> Notify when a limit is reached</label>
        <label class="ws-field-inline">Warn at <input type="number" name="notifyAtPercent" min="1" max="100" value="${Number(pol.notifyAtPercent)}" class="ws-input sm" ${W.admin ? '' : 'disabled'}> % of a limit or budget</label>
        <p class="ws-muted ws-small">The workspace never moves a conversation to another profile, account or paid API by itself when a limit is reached. Switching is always your choice.</p>
        ${W.admin ? T`<button class="ws-btn primary" type="submit">Save policy</button>` : ''}
      </form>
    </section>`;
}

// ------------------------------------------------------------------ import and settings

const localHelpers = { ago, shortPath, logo, name: profileName };

async function loadLocal() {
  const L = (W.toImport = newLocal());
  try {
    L.sources = await api('/api/ws/import/local');
    for (const s of L.sources) if (s.problem) s.problem = fromPC(s.problem);
  } catch (e) {
    L.sources = [];
    fail(e);
  }
  if (W.toImport === L && W.view === 'import') renderMain();
}

/** Only the list: the search box keeps its place. */
function renderLocal() {
  const list = $('#ws-local-list');
  if (list) list.innerHTML = localListHtml(W.toImport, localHelpers);
  renderLocalBar();
}

function renderLocalBar() {
  const bar = $('#ws-local-bar');
  if (bar) bar.innerHTML = localBarHtml(W.toImport);
}

/** One after the other: a long conversation takes a moment to read, and one that fails doesn't stop the rest. */
async function importLocal() {
  const L = W.toImport;
  const list = chosenLocal(L);
  if (!list.length || L.busy) return;
  const r = { imported: 0, empty: 0, failed: [], last: '' };
  let newest = -1;
  L.busy = { done: 0, total: list.length };
  L.result = null;
  renderMain();
  for (const { profileId, id, title } of list) {
    try {
      const one = await api('/api/ws/import/local', { method: 'POST', body: { profileId, id } });
      if (one.result === 'empty') r.empty++;
      else {
        const c = L.sources.find((s) => s.profileId === profileId).conversations.find((x) => x.id === id);
        c.conversationId = one.conversationId;
        if (one.result === 'imported') r.imported++;
        if ((c.updatedAt ?? 0) > newest) {
          newest = c.updatedAt ?? 0;
          r.last = one.conversationId;
        }
      }
      L.picked.delete(`${profileId}|${id}`);
    } catch (e) {
      r.failed.push({ title, message: e.message });
    }
    L.busy.done++;
    renderLocalBar();
  }
  L.busy = null;
  L.result = r;
  await loadList().catch(fail);
  render();
  if (W.view === 'import') $('#ws-local-result')?.scrollIntoView({ block: 'nearest' });
}

function importHtml() {
  const r = W.importResult;
  return T`${localHtml(W.toImport, localHelpers)}
    ${W.admin ? exportHtml(r) : ''}`;
}

function exportHtml(r) {
  return T`<section class="ws-section"><div class="ws-section-h"><h2>From ChatGPT or Claude</h2></div>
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
    ${r ? T`<div class="ws-callout">${r.imported} conversation(s) imported from ${r.kind === 'chatgpt' ? 'ChatGPT' : 'Claude'}${r.duplicates ? T`, ${r.duplicates} already here` : ''}${r.empty ? T`, ${r.empty} empty skipped` : ''}.</div>` : ''}</section>`;
}

function settingsHtml() {
  const theme = store.get('ws.theme', 'auto');
  const seg = (name, now, options) => Object.entries(options).map(([v, label]) => `<label class="${now === v ? 'on' : ''}"><input type="radio" name="ws-${name}" value="${v}" ${now === v ? 'checked' : ''} data-w-change="${name}"> ${label}</label>`).join('');
  return T`
    <section class="ws-section"><div class="ws-section-h"><h2>Appearance</h2></div>
      <div class="ws-seg" role="radiogroup" aria-label="Theme">
        ${seg('theme', theme, { auto: tr('Match system'), light: tr('Light'), dark: tr('Dark') })}
      </div>
    </section>
    <section class="ws-section"><div class="ws-section-h"><h2>Language</h2></div>
      <div class="ws-seg" role="radiogroup" aria-label="Language">
        ${seg('language', chosen, { auto: tr('Match system'), en: LANGUAGES.en, 'zh-TW': LANGUAGES['zh-TW'] })}
      </div>
      <p class="ws-muted ws-small">For this device. What the agents write is not translated.</p>
    </section>
    <section class="ws-section"><div class="ws-section-h"><h2>Notifications</h2></div>
      <p class="ws-small">On your phone, approvals, finished replies and usage limits arrive as push notifications, also from computers you added. Turn them on in <button class="ws-link" data-w="monitor">Monitor → Settings</button> (the “Workspace” category is on unless you turn it off).</p>
    </section>
    ${W.admin ? T`<section class="ws-section"><div class="ws-section-h"><h2>Files that agents change</h2></div>
      <label class="ws-check"><input type="checkbox" data-w-change="keep-files" ${W.boot.keepFiles ? 'checked' : ''}> <span>Keep a copy of the files as they were before each reply in agent mode, so you can put them back.<span class="ws-muted ws-small ws-block">The copies stay on this PC, next to the conversations, for 30 days. Files that Git ignores and files over 10 MB are left out.</span></span></label>
    </section>
    <section class="ws-section"><div class="ws-section-h"><h2>Backup and restore</h2></div><div id="ws-backups">${backupsHtml(W.backups)}</div></section>` : ''}
    <section class="ws-section"><div class="ws-section-h"><h2>Keyboard</h2></div>${shortcutsHtml()}</section>
    <section class="ws-section"><div class="ws-section-h"><h2>About</h2></div>
      ${mayHere('updates') ? `<div id="ws-update">${updateHtml(W.update)}</div>` : ''}
      <p class="ws-small">${W.hostId ? T`You are looking at ${esc(hostName())}. ` : ''}Everything runs on the computer it was started on: conversations are stored in a local database next to Agent Monitor’s settings. API keys are encrypted for your Windows account and never sent to this page.${W.boot.dryRun ? T` <strong>This copy runs in dry-run mode.</strong>` : ''}</p>
    </section>`;
}

function shortcutsHtml() {
  const rows = [
    ['Enter', tr('Send')],
    ['Shift+Enter', tr('New line')],
    ['Esc', tr('Close a dialog or the menu; otherwise stop the running reply')],
    ['Ctrl+K', tr('Search conversations')],
    ['Alt+N', tr('New conversation')],
    ['Alt+↑ / Alt+↓', tr('Previous / next conversation')],
    ['Ctrl+/', tr('Side panel')],
    ['Ctrl+J', tr('Event log')],
    ['?', tr('This list')],
  ];
  return `<table class="ws-table ws-keys"><tbody>${rows.map(([k, v]) => `<tr><td><kbd>${esc(k)}</kbd></td><td>${esc(v)}</td></tr>`).join('')}</tbody></table>`;
}

function applyTheme() {
  const t = store.get('ws.theme', 'auto');
  if (t === 'auto') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', t);
  // In the app's own window, its title bar follows.
  const dark = t === 'dark' || (t === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
  window.chrome?.webview?.postMessage(`theme:${dark ? 'dark' : 'light'}`);
}
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);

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
      const detail = e.type === 'message.delta' ? T`+${e.text.length} chars` : e.type === 'tool.output' ? T`+${e.delta.length} chars output` : e.message?.status ?? e.message ?? '';
      return `<tr><td>${e.seq}</td><td>${esc(e.type)}</td><td>${esc(conv?.title ?? '')}</td><td>${esc(typeof detail === 'string' ? fromPC(detail) : '')}</td></tr>`;
    })
    .join('');
  el.innerHTML = T`<div class="ws-log-h"><strong>Event log</strong><span class="ws-muted ws-small">Live events from the PC (secrets are removed before they are stored or sent).</span><span class="ws-grow"></span><button class="ws-icon-btn" data-w="log" aria-label="Close event log">${ICON.close}</button></div>
    <div class="ws-log-body"><table class="ws-table"><tbody>${rows || T`<tr><td>No events yet.</td></tr>`}</tbody></table></div>`;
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
  if (m?.type === 'undo') m.open = $('.ws-undo-diff', el)?.open ?? m.open;
  if (!m) {
    el.innerHTML = '';
    return;
  }
  let body = '';
  if (m.type === 'confirm') {
    body = T`<h2 id="ws-modal-title">${esc(m.title)}</h2><p>${esc(m.text)}</p>
      <div class="ws-modal-actions"><button class="ws-btn" data-w="modal-close">Cancel</button><button class="ws-btn ${m.danger ? 'danger' : 'primary'}" data-w="modal-ok" autofocus>${esc(m.ok ?? tr('OK'))}</button></div>`;
  } else if (m.type === 'menu') {
    const c = W.conv.conversation;
    body = T`<h2 id="ws-modal-title" class="ws-sr">Conversation actions</h2><div class="ws-menu" role="menu">
      <button role="menuitem" data-w="act-pin">${c.pinned ? tr('Unpin') : tr('Pin')}</button>
      <button role="menuitem" data-w="act-archive">${c.archived ? tr('Move out of archive') : tr('Archive')}</button>
      <button role="menuitem" data-w="act-export">Export as Markdown</button>
      ${c.workingDir && mayHere('files') ? T`<button role="menuitem" data-w="files-here" data-path="${esc(c.workingDir)}">Files in its folder</button>` : ''}
      <button role="menuitem" data-w="switch">Switch profile or model…</button>
      ${canFresh() ? T`<button role="menuitem" data-w="fresh">Go on in a new session…</button>` : ''}
      ${canSendToClaude() ? T`<button role="menuitem" data-w="claude-app">Send to the Claude app on the PC</button>` : ''}
      ${multi() ? T`<button role="menuitem" data-w="move">Move to another computer…</button>` : ''}
      <button role="menuitem" data-w="pin-text">Keep something in mind…</button>
      <button role="menuitem" data-w="mode">${c.mode === 'agent' ? tr('Back to chat mode') : tr('Agent mode…')}</button>
      <button role="menuitem" data-w="log">Event log</button>
      <button role="menuitem" class="danger" data-w="act-delete">Delete…</button>
    </div>`;
  } else if (m.type === 'switch') body = switchModalHtml(m);
  else if (m.type === 'fresh') body = freshModal(m, profileById(W.conv.conversation.activeProfileId));
  else if (m.type === 'agent') body = agentModalHtml(m);
  else if (m.type === 'host-add') body = addHostModal(m);
  else if (m.type === 'move') body = moveModal(m, hostName());
  else if (m.type === 'text') {
    body = T`<h2 id="ws-modal-title">${esc(m.title)}</h2>${m.text ? `<p class="ws-small">${esc(m.text)}</p>` : ''}
      <form class="ws-form" data-w-form="text">${m.long ? `<textarea name="value" class="ws-textarea" rows="4" maxlength="2000" required autofocus aria-labelledby="ws-modal-title">${esc(m.value ?? '')}</textarea>` : `<input name="value" class="ws-input" maxlength="60" required autofocus aria-labelledby="ws-modal-title" value="${esc(m.value ?? '')}">`}
      <div class="ws-modal-actions"><button type="button" class="ws-btn" data-w="modal-close">Cancel</button><button type="submit" class="ws-btn primary">${esc(m.ok ?? tr('Save'))}</button></div></form>`;
  }
  else if (m.type === 'file') body = textFileModal(m);
  else if (m.type === 'page') body = pageModal(m);
  else if (m.type === 'undo') body = undoModal(m);
  else if (m.type === 'versions') body = versionsModal(m);
  else if (m.type === 'backup') body = restoreModal(m);
  else if (m.type === 'again') body = T`<h2 id="ws-modal-title">Answer again?</h2><p>This reply changed files. They stay as they are now, and the new answer starts from them. To begin where this reply began, put them back first.</p>
      <div class="ws-modal-actions"><button class="ws-btn" data-w="modal-close">Cancel</button><button class="ws-btn" data-w="undo" data-id="${esc(m.files)}" data-since="1">Put back…</button><button class="ws-btn primary" data-w="again-go" data-id="${esc(m.id)}" autofocus>Answer again</button></div>`;
  else if (m.type === 'profile') body = profileModalHtml(m);
  else if (m.type === 'keys') body = T`<h2 id="ws-modal-title">Keyboard shortcuts</h2>${shortcutsHtml()}<div class="ws-modal-actions"><button class="ws-btn primary" data-w="modal-close">Close</button></div>`;
  const top = el.dataset.type === m.type ? ($('.ws-modal', el)?.scrollTop ?? 0) : 0; // drawn again: it stays where it was scrolled to
  el.dataset.type = m.type;
  el.innerHTML = `<div class="ws-backdrop" data-w="modal-close"></div><div class="ws-modal ${m.type === 'menu' ? 'menu' : ''}" role="dialog" aria-modal="true" aria-labelledby="ws-modal-title">${body}</div>`;
  $('.ws-modal', el).scrollTop = top;
  if (m.type === 'versions') hydrate(el);
}

// ------------------------------------------------------------------ files, earlier versions, backups

async function openFile(id, name, isText) {
  const path = at(`/api/ws/attachments/${id}`);
  if (!isText) return act(() => download(path, name || tr('File')));
  const m = { type: 'file', id, name };
  openModal(m);
  try {
    m.text = await fetchText(path);
  } catch (e) {
    fail(e);
    if (W.modal === m) closeModal();
  }
  if (W.modal === m) renderModal();
}

function openUndo(id, since) {
  const m = { type: 'undo', conv: W.conv.conversation.id, id, since, data: null, picked: new Set(), open: false };
  openModal(m);
  return loadUndo(m);
}

async function loadUndo(m) {
  m.data = m.error = null;
  if (W.modal === m) renderModal();
  const { since } = m;
  try {
    const data = await hapi(`/api/ws/conversations/${m.conv}/files/${m.id}${since ? '?since=1' : ''}`);
    if (m.since !== since) return; // another choice in the meantime
    m.data = data;
    m.picked = readyFiles(data);
  } catch (e) {
    m.error = e.message;
  }
  if (W.modal === m) renderModal();
}

async function undoGo(m, el) {
  const files = m.data.files.filter((f) => m.picked.has(f.path)).map(({ path, state }) => ({ path, state }));
  await act(async () => {
    try {
      await hapi(`/api/ws/conversations/${m.conv}/files/${m.id}/undo`, { method: 'POST', body: { files, since: m.since } });
    } catch (e) {
      if (e.code === 'moved_on') void loadUndo(m);
      throw e;
    }
    if (W.modal === m) closeModal();
    W.diff = null;
    if (W.panelOpen && W.panel === 'changes') renderPanel();
    if (W.editing) renderEditing();
    toast(files.length === 1 ? tr('1 file put back.') : T`${files.length} files put back.`);
  }, el);
}

async function answerAgain(id, el) {
  await act(async () => {
    await orCopy((body) => hapi(`/api/ws/conversations/${W.conv.conversation.id}/messages/${id}/regenerate`, { method: 'POST', body }));
    if (W.modal?.type === 'again') closeModal();
    scrollToEnd(true);
  }, el);
}

async function openVersions(id) {
  const m = { type: 'versions', conv: W.conv.conversation.id, id, list: null, at: 0 };
  openModal(m);
  try {
    m.list = (await hapi(`/api/ws/conversations/${m.conv}/messages/${id}/versions`)).versions.reverse();
  } catch (e) {
    fail(e);
    if (W.modal === m) closeModal();
  }
  if (W.modal === m) renderModal();
}

function versionsModal(m) {
  const v = m.list?.[m.at];
  return T`<h2 id="ws-modal-title">Earlier versions</h2>
    ${!m.list ? T`<p class="ws-muted">Loading…</p>` : v ? T`${m.list.length > 1 ? T`<div class="ws-field"><label class="ws-label" for="ws-version">Replaced</label><select id="ws-version" class="ws-select" data-w-change="version">${m.list.map((x, i) => `<option value="${i}" ${i === m.at ? 'selected' : ''}>${esc(clock(x.createdAt))}</option>`).join('')}</select></div>` : T`<p class="ws-muted ws-small">Replaced ${esc(clock(v.createdAt))}</p>`}
      <div class="ws-version">${v.messages.map((x) => messageHtml(x, true)).join('')}</div>
      <p class="ws-muted ws-small">The conversation goes on from the end of the version you choose. What is there now is kept as a version too. Files are not changed.</p>` : T`<p>That version is no longer here.</p>`}
    <div class="ws-modal-actions"><button class="ws-btn" data-w="modal-close">Close</button>${v ? T`<button class="ws-btn primary" data-w="version-go" ${runOf(m.conv) ? 'disabled title="' + esc(tr('A reply is still running. Stop it first.')) + '"' : ''}>Go back to this version</button>` : ''}</div>`;
}

async function loadBackups() {
  let B;
  try {
    const r = await api('/api/ws/backups');
    B = { list: r.backups, folder: r.folder, auto: r.auto };
  } catch (e) {
    B = { list: [], error: e.message };
  }
  W.backups = { ...B, busy: W.backups?.busy };
  paintBackups();
}

function paintBackups() {
  const el = $('#ws-backups');
  if (el) el.innerHTML = backupsHtml(W.backups);
}

async function busyWithBackup(text, fn) {
  if (W.backups?.busy) return;
  W.backups = { ...W.backups, busy: text };
  paintBackups();
  await act(fn);
  if (W.backups) W.backups.busy = '';
  await loadBackups();
}

function openRestore(name, preview) {
  const m = { type: 'backup', name, preview: null, mode: '' };
  const show = (p) => {
    m.preview = p;
    m.mode = p.missing ? 'add' : '';
    if (W.modal === m) renderModal();
  };
  openModal(m);
  if (preview) return show(preview);
  return api(`/api/ws/backups/${name}/preview`).then(show, (e) => {
    fail(e);
    if (W.modal === m) closeModal();
  });
}

async function restoreGo(m, el) {
  await act(async () => {
    const r = await api(`/api/ws/backups/${m.name}/restore`, { method: 'POST', body: { mode: m.mode, confirm: true } });
    if (W.modal === m) closeModal();
    toast(m.mode === 'replace' ? tr('The conversations are as they were in the backup.') : r.conversations === 1 ? tr('1 conversation came back.') : T`${r.conversations} conversations came back.`);
    await loadBackups();
  }, el);
}

function switchLevelHtml(m) {
  const models = W.models.get(m.toProfileId) ?? [];
  const { model, effort } = chosenLevel(models, m.model, m.effort);
  const levels = levelsOf(models, model);
  if (!levels.efforts.length) return '';
  return T`<div class="ws-field"><label class="ws-label" for="ws-sw-effort">Thinking level</label>
      <select id="ws-sw-effort" class="ws-select" data-w-change="sw-effort">${levelOptions(levels, effort, (x) => x.charAt(0).toUpperCase() + x.slice(1))}</select></div>`;
}

function switchModalHtml(m) {
  const profiles = offered(W.boot.profiles ?? [], m.toProfileId);
  const pv = m.preview;
  const to = profileById(m.toProfileId);
  const models = W.models.get(m.toProfileId) ?? [];
  const needsCheck = pv && (pv.crossProvider || pv.crossAccount);
  const { model } = chosenLevel(models, m.model, m.effort);
  return T`<h2 id="ws-modal-title">Switch profile or model</h2>
    <div class="ws-field"><label class="ws-label" for="ws-sw-profile">Continue with</label>
      <select id="ws-sw-profile" class="ws-select" data-w-change="sw-profile">
        ${profiles.map((p) => `<option value="${esc(p.id)}" ${p.id === m.toProfileId ? 'selected' : ''}>${esc(p.displayName)} — ${esc(PROVIDER_NAME[p.providerId])} · ${esc(fromPC(p.billingLabel))}</option>`).join('')}
      </select></div>
    ${WEB_APP[to?.providerId] ? '' : T`<div class="ws-field"><label class="ws-label" for="ws-sw-model">Model</label>
      <select id="ws-sw-model" class="ws-select" data-w-change="sw-model"><option value="">Default model</option>${models.map((x) => `<option value="${esc(x.id)}" ${x.id === model ? 'selected' : ''}>${esc(fromPC(x.label) || x.id)}</option>`).join('')}</select></div>`}
    <div id="ws-sw-level">${switchLevelHtml(m)}</div>
    ${!pv ? T`<p class="ws-muted">Preparing what would be sent…</p>` : pv.strategy === 'native' ? T`<p>Same profile: the conversation continues in its own session. Only the model and the thinking level change.</p>` : T`
      <div class="ws-field"><span class="ws-label">What the new session gets</span>
        <div class="ws-seg" role="radiogroup">${pv.strategies.filter((s) => s !== 'native').map((s) => `<label class="${pv.strategy === s ? 'on' : ''}"><input type="radio" name="ws-sw-strategy" value="${esc(s)}" ${pv.strategy === s ? 'checked' : ''} data-w-change="sw-strategy"> ${s === 'replay' ? tr('Recent conversation') : tr('Checkpoint summary')}</label>`).join('')}</div>
      </div>
      <ul class="ws-warnings">${pv.warnings.map((w) => `<li>${esc(fromPC(w))}</li>`).join('')}</ul>
      <label class="ws-label" for="ws-sw-text">Exactly this text is sent with your next message (you can edit it)</label>
      <textarea id="ws-sw-text" class="ws-textarea" rows="12">${esc(m.text ?? pv.text)}</textarea>
      <div class="ws-muted ws-small" id="ws-sw-count">${(m.text ?? pv.text).length.toLocaleString()} characters</div>
      ${needsCheck ? T`<label class="ws-check"><input type="checkbox" id="ws-sw-consent"> I want to send this conversation content to ${esc(to?.displayName ?? tr('the other profile'))}${pv.crossProvider ? tr(' (a different provider)') : tr(' (a different account)')}.</label>` : ''}`}
    <div class="ws-modal-actions"><button class="ws-btn" data-w="modal-close">Cancel</button><button class="ws-btn primary" data-w="sw-go" ${pv ? '' : 'disabled'}>Switch</button></div>`;
}

function agentModalHtml(m) {
  const folders = folderOptions();
  return T`<h2 id="ws-modal-title">Agent mode</h2>
    <p>In agent mode, ${esc(profileById(W.conv.conversation.activeProfileId)?.displayName ?? tr('the agent'))} can read files, change files and run commands in one folder. It asks you before running commands or changing files; you can allow once, allow for the session, or deny. The conversation so far stays.</p>
    <div class="ws-field"><label class="ws-label" for="ws-ag-folder">Folder</label>
      <select id="ws-ag-folder" class="ws-select"><option value="">Choose a folder…</option>${folders.map((d) => `<option value="${esc(d.path)}" ${d.path === m.folder ? 'selected' : ''}>${esc(d.name)} — ${esc(d.path)}</option>`).join('')}</select>
      ${W.admin ? T`<input id="ws-ag-path" class="ws-input" placeholder="Or type a folder path on this PC">` : W.localAdmin ? T`<input id="ws-ag-path" class="ws-input" placeholder="Or type a folder path on that computer"><p class="ws-muted ws-small">A folder it doesn’t know yet works once it is allowed there: Computers → May add folders.</p>` : mayHere('folders') ? '' : T`<p class="ws-muted ws-small">From here you can pick folders ${esc(place())} already knows.</p>`}
      ${newFolderHtml()}
    </div>
    <div class="ws-modal-actions"><button class="ws-btn" data-w="modal-close">Cancel</button><button class="ws-btn primary" data-w="agent-go">Allow agent mode</button></div>`;
}

function profileModalHtml(m) {
  const p = m.id ? profileById(m.id) : null;
  const providerId = p?.providerId ?? m.providerId ?? 'codex';
  const prov = providerOf(providerId);
  const cli = !!prov?.cli;
  const keyed = !cli && !prov?.web && !prov?.local;
  const s = p?.settings ?? {};
  const prices = Object.entries(s.pricing ?? {}).map(([k, v]) => `${k} ${v.input} ${v.output}`).join('\n');
  return T`<h2 id="ws-modal-title">${p ? T`Edit ${esc(p.displayName)}` : tr('Add profile')}</h2>
    <form class="ws-form" data-w-form="profile">
      ${p ? '' : T`<label class="ws-label" for="pf-provider">Provider</label><select id="pf-provider" name="providerId" class="ws-select" data-w-change="pf-provider">${(W.boot.providers ?? []).map((x) => `<option value="${esc(x.id)}" ${x.id === providerId ? 'selected' : ''}>${esc(profileName(x.name))}</option>`).join('')}</select>`}
      <label class="ws-label" for="pf-name">Name</label>
      <input id="pf-name" name="displayName" class="ws-input" required maxlength="80" value="${esc(p?.displayName ?? '')}" placeholder="e.g. ${esc(PROVIDER_NAME[providerId] ?? tr('Profile'))} — ${keyed ? tr('personal key') : tr('work account')}">
      ${!p && cli && !prov.isolatedLogin ? `<div class="ws-callout">${esc(fromPC(prov.isolationNote) ?? '')}</div>` : ''}
      ${!p && cli && prov.isolatedLogin ? T`<label class="ws-check"><input type="checkbox" name="isolated" checked> Separate login (its own config folder). Leave on to keep this account apart from your normal ${esc(PROVIDER_NAME[providerId])} login.</label>` : ''}
      ${keyed ? T`
        <label class="ws-label" for="pf-key">API key ${p?.hasKey ? tr('(saved — leave empty to keep it)') : ''}</label>
        <input id="pf-key" name="key" type="password" class="ws-input" autocomplete="off" spellcheck="false" placeholder="${providerId === 'anthropic-api' ? 'sk-ant-…' : providerId === 'gemini-api' ? 'AIza…' : 'sk-…'}">
        <p class="ws-muted ws-small">Stored encrypted for your Windows account (DPAPI), never in the database and never sent back to this page.</p>
        ${providerId === 'openai-api' ? T`<label class="ws-label" for="pf-base">Endpoint (OpenAI-compatible)</label><input id="pf-base" name="baseUrl" class="ws-input" value="${esc(s.baseUrl ?? '')}" placeholder="https://api.openai.com/v1">` : ''}
        <label class="ws-label" for="pf-model">Default model</label><input id="pf-model" name="defaultModel" class="ws-input" value="${esc(s.defaultModel ?? '')}" placeholder="${providerId === 'anthropic-api' ? 'claude-opus-5-5' : providerId === 'gemini-api' ? 'gemini-3.8-flash' : tr('a model id')}">
        <label class="ws-check"><input type="checkbox" name="apiEnabled" ${s.apiEnabled ? 'checked' : ''}> Allow API usage (billed per token to this key’s account)</label>
        ${providerId === 'anthropic-api' ? T`<label class="ws-check"><input type="checkbox" name="serverFallback" ${s.serverFallback !== false ? 'checked' : ''}> If the model declines a request, let Anthropic retry it on a fallback model (beta; the reply shows which model answered)</label>` : ''}
        <div class="ws-row"><label class="ws-field-inline">Daily budget $<input name="dailyBudgetUsd" type="number" min="0" step="0.01" class="ws-input sm" value="${s.dailyBudgetUsd ?? ''}"></label>
        <label class="ws-field-inline">Monthly budget $<input name="monthlyBudgetUsd" type="number" min="0" step="0.01" class="ws-input sm" value="${s.monthlyBudgetUsd ?? ''}"></label></div>
        <label class="ws-label" for="pf-prices">Prices (one model per line: <code>model input output</code>, USD per million tokens)</label>
        <textarea id="pf-prices" name="pricing" class="ws-textarea" rows="3" placeholder="model-id 2.00 10.00">${esc(prices)}</textarea>
        <p class="ws-muted ws-small">Budgets are enforced from these prices. With a budget and no price for a model, that model is not used. Check prices on the provider’s pricing page.</p>` : ''}
      ${prov?.local ? T`
        <label class="ws-label" for="pf-base">Address of Ollama</label><input id="pf-base" name="baseUrl" class="ws-input" value="${esc(s.baseUrl ?? '')}" placeholder="http://127.0.0.1:11434">
        <label class="ws-label" for="pf-ctx">Context length in tokens (empty: as set in Ollama)</label><input id="pf-ctx" name="contextTokens" type="number" min="2048" max="2000000" step="1" class="ws-input" value="${s.contextTokens ?? ''}" placeholder="e.g. 32768">
        <p class="ws-muted ws-small">How much of a conversation the model reads at a time. More needs more memory, and makes it slower when the graphics card runs out.</p>
        ${p ? T`<label class="ws-check"><input type="checkbox" name="apiEnabled" ${s.apiEnabled ? 'checked' : ''}> Also offer models that run in Ollama’s cloud (your text leaves this PC)</label>` : ''}` : ''}
      ${providerId === 'claude-code' ? T`<label class="ws-check"><input type="checkbox" name="allowHeadless" ${s.allowHeadless ? 'checked' : ''}> Let the workspace run my Claude Code headless (claude -p) with its own login</label>
        <p class="ws-muted ws-small">Your unmodified Claude Code runs on this PC; the workspace never sees its credentials. With a claude.ai plan, Anthropic says this usage counts against your plan limits. Anthropic does not allow third-party apps to offer claude.ai login or route requests through plan credentials, which is why this is off by default and the terminal is offered instead.</p>` : ''}
      ${providerId === 'codex' && p ? T`<label class="ws-check"><input type="checkbox" name="apiEnabled" ${s.apiEnabled ? 'checked' : ''}> Also allow Codex when it is signed in with an API key (billed per token)</label>` : ''}
      ${providerId === 'opencode' && p ? T`<label class="ws-check"><input type="checkbox" name="apiEnabled" ${s.apiEnabled ? 'checked' : ''}> Also offer models that may be billed per use (OpenCode Zen, API keys)</label>` : ''}
      ${cli ? T`<span class="ws-label">Agent mode approvals</span>
        <div class="ws-radio-list" role="radiogroup" aria-label="Agent mode approvals">
          <label class="ws-radio"><input type="radio" name="agentApprovals" value="ask" ${s.agentApprovals !== 'auto' ? 'checked' : ''}> <span>${esc(fromPC(prov.approvals?.ask) ?? tr('Ask first'))} <span class="ws-muted ws-small">(recommended)</span></span></label>
          <label class="ws-radio"><input type="radio" name="agentApprovals" value="auto" ${s.agentApprovals === 'auto' ? 'checked' : ''}> <span>${esc(fromPC(prov.approvals?.auto) ?? '')}</span></label>
        </div>` : ''}
      <div class="ws-modal-actions"><button type="button" class="ws-btn" data-w="modal-close">Cancel</button><button type="submit" class="ws-btn primary">${p ? tr('Save') : tr('Add')}</button></div>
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
  const m = { type: 'switch', toProfileId: c.activeProfileId ?? defaultProfile()?.id, model: c.model ?? '', effort: c.effort ?? '', preview: null, text: null };
  openModal(m);
  void loadModels(m.toProfileId).then(() => W.modal === m && renderModal());
  await refreshPreview(m);
}

async function refreshPreview(m, strategy) {
  const request = Symbol();
  m.previewRequest = request;
  m.preview = null;
  m.text = null;
  renderModal();
  try {
    const preview = await hapi(`/api/ws/conversations/${W.conv.conversation.id}/handoff/preview`, { method: 'POST', body: { toProfileId: m.toProfileId, strategy } });
    if (m.previewRequest !== request) return;
    m.preview = preview;
  } catch (e) {
    if (W.modal !== m || m.previewRequest !== request) return;
    fail(e);
    closeModal();
    return;
  }
  if (W.modal === m) renderModal();
}

// ------------------------------------------------------------------ going on in a new session

/** The Claude app on this PC goes on with a Claude Code conversation, in the same session. */
function canSendToClaude() {
  const c = W.conv?.conversation;
  const p = profileById(c?.activeProfileId);
  return !W.hostId && !!W.boot?.claudeApp && c?.mode === 'agent' && p?.providerId === 'claude-code' && !p.isolated && !p.metered && W.conv.messages.some((m) => m.role === 'assistant');
}

/** This reply was written here, and was not sent there since. What came from the Claude app has no model. */
const writtenHere = (m) => !!m.model && !W.conv.messages.some((x) => x.seq > m.seq && x.role === 'event' && x.content[0]?.text?.startsWith('Sent to the Claude app on the PC.'));

/** While the Claude app has the conversation open, going on here makes a copy: `run` is asked for that only after a yes. */
async function orCopy(run) {
  try {
    await run({ ask: true });
  } catch (e) {
    if (e.code !== 'would_copy') throw e;
    askCopy(() => run({}));
  }
}

function askCopy(onOk) {
  openModal({
    type: 'confirm',
    title: tr('Go on in a copy?'),
    text: tr('This conversation is still open on the PC, in the Claude app or in a terminal. If you go on here, it becomes a copy: from then on, each side only has what is written there. To keep one conversation, choose Cancel and close it on the PC first.'),
    ok: tr('Go on in a copy'),
    onOk,
  });
}

function canFresh() {
  const p = profileById(W.conv?.conversation.activeProfileId);
  return !!p && !WEB_APP[p.providerId] && W.conv.messages.some((m) => m.role === 'assistant');
}

async function openFresh() {
  if (runOf(W.conv.conversation.id)) return toast(tr('Wait for the reply to finish, or stop it.'), 'warn');
  const summary = summaryOf(W.conv.messages);
  const m = { type: 'fresh', summary, source: summary ? 'summary' : 'checkpoint', preview: null, text: null };
  openModal(m);
  await loadFresh(m);
}

/** The text of the chosen source. What the user pinned always goes along. */
async function loadFresh(m) {
  const source = m.source;
  m.preview = m.text = null;
  renderModal();
  try {
    const c = W.conv.conversation;
    const preview = await hapi(`/api/ws/conversations/${c.id}/handoff/preview`, { method: 'POST', body: { toProfileId: c.activeProfileId, strategy: source === 'replay' ? 'replay' : 'checkpoint' } });
    if (W.modal !== m || m.source !== source) return;
    const pins = (W.conv.pins ?? []).map((p) => `- ${p.text}`).join('\n');
    m.preview = preview;
    m.text = source === 'summary' ? `${pins ? `Pinned by the user (always applies):\n${pins}\n\n` : ''}${m.summary}` : preview.text;
  } catch (e) {
    if (W.modal !== m || m.source !== source) return;
    fail(e);
    return closeModal();
  }
  renderModal();
}

async function freshGo(el) {
  const m = W.modal;
  const c = W.conv.conversation;
  if (!m.preview) return;
  const text = $('#ws-sw-text').value;
  if (!text.trim()) return toast(tr('The new session needs a text to start from.'), 'warn');
  await act(async () => {
    await hapi(`/api/ws/conversations/${c.id}/handoff`, { method: 'POST', body: { toProfileId: c.activeProfileId, strategy: m.preview.strategy, text, model: c.model || undefined, effort: c.effort || undefined, confirm: true } });
    store.set(`ws.fresh.${c.id}`, null);
    closeModal();
    toast(tr('A new session starts with your next message. The key points go with it.'));
  }, el);
}

async function freshAsk(el) {
  const c = W.conv.conversation;
  await act(async () => {
    await hapi(`/api/ws/conversations/${c.id}/messages`, { method: 'POST', body: { text: summaryRequest() } });
    closeModal();
    scrollToEnd(true);
  }, el);
}

async function switchGo(el) {
  const m = W.modal;
  const pv = m.preview;
  if (!pv) return;
  const text = $('#ws-sw-text')?.value;
  if (pv.strategy !== 'native' && (pv.crossProvider || pv.crossAccount) && !$('#ws-sw-consent')?.checked) return toast(tr('Tick the box to confirm sending this content.'), 'warn');
  const { model, effort } = chosenLevel(W.models.get(m.toProfileId) ?? [], m.model, m.effort);
  await act(async () => {
    await hapi(`/api/ws/conversations/${W.conv.conversation.id}/handoff`, { method: 'POST', body: { toProfileId: m.toProfileId, strategy: pv.strategy, text, model: model || undefined, effort: effort || undefined, confirm: true } });
    closeModal();
    toast(pv.strategy === 'native' ? tr('Changed. It applies to your next message.') : tr('Switched. The context goes with your next message.'));
  }, el);
}

async function modeToggle() {
  const c = W.conv.conversation;
  if (c.mode === 'agent') {
    await act(() => hapi(`/api/ws/conversations/${c.id}/mode`, { method: 'POST', body: { mode: 'chat' } }));
    return;
  }
  const p = profileById(c.activeProfileId);
  if (p && !p.capabilities.agent) return toast(T`${p.displayName} can only chat. Switch to a coding agent first.`, 'warn');
  openModal({ type: 'agent', folder: c.workingDir ?? '' });
}

async function agentGo(el) {
  const path = ($('#ws-ag-path')?.value ?? '').trim();
  if (!path && !$('#ws-ag-folder').value) return toast(tr('Choose a folder.'), 'warn');
  await act(async () => {
    // On another computer a new folder is added first: whether this one may do that is decided there.
    const folder = path && W.hostId ? (await hapi('/api/ws/projects', { method: 'POST', body: { path } })).path : path || $('#ws-ag-folder')?.value;
    await hapi(`/api/ws/conversations/${W.conv.conversation.id}/mode`, { method: 'POST', body: { mode: 'agent', workingDir: folder, confirm: true } });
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
    if (!Number.isFinite(input) || !Number.isFinite(output)) throw new Error(T`Prices: “${line.trim()}” needs a model id and two numbers.`);
    out[model] = { input, output };
  }
  return out;
}

async function saveProfile(form) {
  const m = W.modal;
  const fd = new FormData(form);
  const p = m.id ? profileById(m.id) : null;
  const providerId = p?.providerId ?? fd.get('providerId');
  const prov = providerOf(providerId);
  const cli = !!prov?.cli;
  const settings = {};
  if (prov?.local) {
    settings.baseUrl = fd.get('baseUrl') || null;
    settings.contextTokens = fd.get('contextTokens') ? Number(fd.get('contextTokens')) : null;
    if (p) settings.apiEnabled = fd.get('apiEnabled') === 'on';
  } else if (!cli && !prov?.web) {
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
  if ((providerId === 'codex' || providerId === 'opencode') && p) settings.apiEnabled = fd.get('apiEnabled') === 'on';
  const turningOn = (k) => settings[k] && !(p?.settings?.[k]);
  const confirmText = turningOn('apiEnabled')
    ? providerId === 'opencode'
      ? tr('Models billed per use can then be picked in this profile. They are paid by the accounts opencode is signed in to. Continue?')
      : prov?.local
        ? tr('Ollama’s cloud models can then be picked in this profile. What you write to them is sent to Ollama, and counts against your plan or credits there. Continue?')
        : tr('This profile may then send requests that are billed per token to the API account. Continue?')
    : turningOn('allowHeadless')
      ? tr('The workspace will run your own Claude Code (claude -p) with its own login. With a claude.ai plan this counts against your plan limits. Continue?')
      : settings.agentApprovals === 'auto' && p?.settings?.agentApprovals !== 'auto'
        ? tr('In agent mode this profile will then change files in the chosen folder without asking first. Continue?')
        : null;
  if (confirmText && !confirm(confirmText)) return;
  let id = p?.id;
  const typed = String(fd.get('displayName') ?? '');
  const displayName = p && typed === p.displayName ? p.storedName : typed;
  if (!p) {
    const created = await hapi('/api/ws/profiles', { method: 'POST', body: { providerId, displayName, isolated: fd.get('isolated') === 'on', settings: { ...settings, apiEnabled: false, allowHeadless: false, agentApprovals: 'ask' } } });
    id = created.id;
  }
  const key = String(fd.get('key') ?? '').trim();
  if (key) await hapi(`/api/ws/profiles/${id}/key`, { method: 'PUT', body: { key } });
  await hapi(`/api/ws/profiles/${id}`, { method: 'PATCH', body: { displayName, settings, confirm: !!confirmText } });
  closeModal();
  W.models.delete(id); // before the wait: somebody quick may have opened a new conversation with it by the end of it
  await loadStatuses(true);
  render();
  toast(p ? tr('Saved.') : tr('Profile added.'));
}

// ------------------------------------------------------------------ other computers: pairing, overview, moving

async function loadHosts() {
  const get = (p) => api(p).catch(() => undefined);
  const news = W.hostsNews;
  const [info, devices, audit] = await Promise.all([get('/api/hosts'), W.localAdmin ? get('/api/admin/devices') : undefined, W.localAdmin ? get('/api/ws/audit?limit=100') : undefined]);
  W.info = info ?? { hosts: [] };
  // An update that came in meanwhile is newer than this answer, and it isn't sent again.
  if (info?.hosts && news === W.hostsNews) W.hosts = info.hosts;
  W.devices = devices ?? [];
  W.audit = audit?.entries ?? [];
  renderSide();
  if (W.view === 'hosts') renderMain();
}

/** Sessions of this PC outside the workspace (the other computers send theirs along). */
async function loadExternal() {
  const s = await api('/api/state').catch(() => undefined);
  W.external = s?.sessions ?? [];
  if (W.view === 'active') renderMain();
}
setInterval(() => {
  if (W.view === 'active' && document.visibilityState === 'visible' && !document.body.classList.contains('v-monitor')) void loadExternal();
}, 10_000);

function activeRows() {
  const rows = [];
  for (const h of W.hosts.length ? W.hosts : [{ type: 'local', displayName: hostName(''), status: 'online' }]) {
    const key = keyOf(h);
    const o = key === W.hostId ? { list: W.list, runs: W.runs } : (W.others.get(key) ?? { list: [], runs: [] });
    const stale = h.status !== 'online';
    for (const r of o.runs) {
      const c = o.list.find((x) => x.id === r.conversationId);
      rows.push({ managed: true, key, host: h.displayName, id: r.conversationId, title: convTitle(c?.title ?? 'New conversation'), folder: shortPath(c?.workingDir), waiting: r.waiting > 0, state: r.waiting ? waitsFor(r) : tr('Working…'), stale });
    }
    for (const x of (key ? h.overview?.sessions : W.external) ?? []) {
      rows.push({ managed: false, key, host: h.displayName, title: x.title || x.folder || tr('Session'), agent: AGENT_NAME[x.agent] ?? x.agent, folder: shortPath(x.cwd ?? x.folder), state: fromPC(x.detail || x.health), stale });
    }
  }
  return rows.sort((a, b) => b.waiting - a.waiting || b.managed - a.managed);
}

async function probeHost(form) {
  const m = W.modal;
  const fd = new FormData(form);
  m.endpoint = String(fd.get('endpoint'));
  m.code = String(fd.get('code'));
  m.error = null;
  const btn = form.querySelector('[type=submit]');
  btn.classList.add('busy');
  try {
    m.probe = await api('/api/hosts/probe', { method: 'POST', body: { endpoint: m.endpoint } });
  } catch (e) {
    m.error = e.message;
  }
  if (W.modal === m) renderModal();
}

async function pairHost(form) {
  const m = W.modal;
  const fd = new FormData(form);
  const btn = form.querySelector('[type=submit]');
  btn.classList.add('busy');
  try {
    const h = await api('/api/hosts', { method: 'POST', body: { endpoint: m.probe.endpoint, hostId: m.probe.hostId, fingerprint: m.probe.fingerprint, code: m.code, name: fd.get('name') } });
    closeModal();
    toast(T`${h.displayName} is connected.`);
    await loadHosts();
  } catch (e) {
    m.error = e.message;
    if (e.code === 'bad_code') m.probe = null;
    if (W.modal === m) renderModal();
  }
}

async function openMove() {
  const hosts = W.hosts.filter((h) => keyOf(h) !== W.hostId && h.status === 'online').map((h) => ({ key: keyOf(h), name: h.displayName }));
  if (!hosts.length) {
    closeModal();
    return toast(tr('No other computer can be reached right now.'), 'warn');
  }
  const c = W.conv.conversation;
  const m = { type: 'move', id: c.id, hosts, to: hosts[0].key, dest: null, mode: c.mode, profileId: '', folder: '', path: '', admin: W.localAdmin, picked: null, preview: null, text: null };
  openModal(m);
  await Promise.all([loadDest(m), movePreview(m)]);
}

const keepMoveText = () => {
  const t = $('#mv-text');
  if (t && W.modal) W.modal.text = t.value;
  const p = $('#mv-path');
  if (p && W.modal) W.modal.path = p.value;
};

async function loadDest(m) {
  keepMoveText();
  const to = m.to;
  m.dest = null;
  m.error = null;
  renderModal();
  try {
    const [b, pr] = await Promise.all([api(at('/api/ws/bootstrap', to)), api(at('/api/ws/projects', to))]);
    if (W.modal !== m || m.to !== to) return;
    const seen = new Set();
    const folders = [...b.projects, ...pr.folders].filter((f) => !seen.has(f.path.toLowerCase()) && seen.add(f.path.toLowerCase()));
    m.dest = { profiles: b.profiles.filter((p) => p.enabled && (!p.metered || p.settings.apiEnabled)), folders, files: !!(to ? hostOf(to) : W.hosts.find((h) => h.type === 'local'))?.capabilities?.includes('transfer-files') };
    const same = profileById(W.conv?.conversation.activeProfileId)?.providerId;
    const pick = m.dest.profiles.find((p) => p.providerId === same) ?? m.dest.profiles[0];
    m.profileId = pick?.id ?? '';
    m.folder = m.path = '';
    if (!pick?.capabilities?.agent) m.mode = 'chat';
  } catch (e) {
    if (W.modal !== m) return;
    m.error = e.message;
  }
  keepMoveText();
  renderModal();
}

async function movePreview(m, strategy) {
  m.preview = null;
  m.text = null;
  if (W.modal === m) renderModal();
  try {
    m.preview = await hapi(`/api/ws/conversations/${m.id}/transfer/preview`, { method: 'POST', body: { strategy } });
  } catch (e) {
    fail(e);
    if (W.modal === m) closeModal();
    return;
  }
  if (W.modal === m) renderModal();
}

async function moveGo(el) {
  const m = W.modal;
  keepMoveText();
  if (!m.profileId) return toast(tr('That computer has no profile to continue with.'), 'warn');
  const path = m.mode === 'agent' ? (m.path ?? '').trim() : '';
  if (m.mode === 'agent' && !m.folder && !path) return toast(tr('Choose the folder the agent works in there.'), 'warn');
  if (!$('#mv-consent')?.checked) return toast(tr('Tick the box to confirm sending this text.'), 'warn');
  await act(async () => {
    const pv = m.preview;
    const files = moveFiles(m);
    const from = W.hostId;
    const workingDir = path ? (await api(at('/api/ws/projects', m.to), { method: 'POST', body: { path } })).path : m.mode === 'agent' ? m.folder : undefined;
    const attachmentIds = [];
    for (const f of files) {
      const data = await fetchBlob(at(`/api/ws/attachments/${f.id}`, from));
      attachmentIds.push((await upload(at(`/api/ws/attachments?name=${encodeURIComponent(f.name)}`, m.to), new Blob([data], { type: f.mime }))).id);
    }
    const c = await api(at('/api/ws/conversations/transfer', m.to), { method: 'POST', body: { title: pv.title, text: m.text, pins: pv.pins, attachmentIds, strategy: pv.strategy, fromHost: hostName(), profileId: m.profileId, mode: m.mode, workingDir, confirm: true } });
    closeModal();
    toast(files.length ? T`Moved to ${hostName(m.to)}. The text and the files go to the model with your next message.` : T`Moved to ${hostName(m.to)}. The text goes to the model with your next message.`);
    await viewHost(m.to, { conv: c.id, view: 'chat' });
  }, el);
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
      if (d.host !== undefined && d.host !== W.hostId) await viewHost(d.host, { conv: d.id, view: 'chat' });
      else await openConv(d.id);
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
      if (d.view === 'files') W.files = null;
      if (d.view === 'import' && !W.toImport?.busy) W.toImport = null;
      if (d.view === 'hosts') W.info = W.audit = W.pairing = null;
      if (d.view === 'active') W.external = null;
      render();
      if (d.view === 'accounts') void loadStatuses();
      break;
    case 'tailscale':
      void startTailscale();
      break;
    case 'update-go':
      askUpdate();
      break;
    case 'update-not':
      store.set('ws.update', W.update.latest);
      paintNet();
      break;
    case 'update-check':
      void checkUpdate();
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
      el.textContent = tr('Copied');
      setTimeout(() => (el.textContent = tr('Copy')), 1500);
      break;
    }
    case 'copy-msg': {
      const m = W.conv?.messages.find((x) => x.id === d.id);
      if (m) await copy(m.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n\n'));
      toast(tr('Copied.'));
      break;
    }
    case 'web-open':
      await act(() => webCopy(d.id, { open: true }));
      break;
    case 'web-copy':
      await act(() => webCopy(d.id));
      break;
    case 'web-new':
      await act(() => webCopy(d.id, { full: true, open: true }));
      break;
    case 'web-save':
      await webSave(d.id, el);
      break;
    case 'web-again':
    case 'web-close': {
      if (d.w === 'web-again') W.webOpen.add(d.id);
      else {
        W.webOpen.delete(d.id);
        W.webDrafts.delete(d.id);
      }
      const m = W.conv?.messages.find((x) => x.id === d.id);
      if (m) renderMessageInPlace(m);
      break;
    }
    case 'edit':
      startEdit(d.id);
      break;
    case 'edit-cancel':
      endEdit();
      break;
    case 'again': {
      const files = filesAfter(W.conv.messages.find((x) => x.id === d.id)?.seq ?? Infinity);
      if (files) openModal({ type: 'again', id: d.id, files: files.id });
      else await answerAgain(d.id, el);
      break;
    }
    case 'again-go':
      await answerAgain(d.id, el);
      break;
    case 'versions':
      await openVersions(d.id);
      break;
    case 'version-go': {
      const m = W.modal;
      await act(async () => {
        await hapi(`/api/ws/conversations/${m.conv}/messages/${m.id}/versions/${m.list[m.at].id}`, { method: 'POST', body: {} });
        if (W.modal === m) closeModal();
      }, el);
      break;
    }
    case 'open-file':
      await openFile(d.id, d.name, !!d.text);
      break;
    case 'save-file':
      await act(() => download(at(`/api/ws/attachments/${d.id}`), d.name || tr('File')), el);
      break;
    case 'undo':
      await openUndo(d.id, !!d.since);
      break;
    case 'undo-go':
      await undoGo(W.modal, el);
      break;
    case 'backup-now':
      await busyWithBackup(tr('Backing up…'), async () => {
        await api('/api/ws/backups', { method: 'POST', body: {} });
        toast(tr('Backed up.'));
      });
      break;
    case 'backup-pick':
      $('#ws-backup-file')?.click();
      break;
    case 'backup-open':
      await openRestore(d.name);
      break;
    case 'backup-delete':
      openModal({ type: 'confirm', title: tr('Delete this backup?'), text: tr('The file is deleted from this PC. Conversations are not affected.'), ok: tr('Delete'), danger: true, onOk: async () => {
        await api(`/api/ws/backups/${d.name}`, { method: 'DELETE' });
        await loadBackups();
      } });
      break;
    case 'restore-go':
      await restoreGo(W.modal, el);
      break;
    case 'retry':
      await act(() => orCopy((body) => hapi(`/api/ws/conversations/${W.conv.conversation.id}/retry`, { method: 'POST', body })), el);
      break;
    case 'stop':
      await act(() => hapi(`/api/ws/conversations/${W.conv.conversation.id}/interrupt`, { method: 'POST', body: {} }), el);
      break;
    case 'steer': {
      const input = $('#ws-input');
      const text = input.value.trim();
      if (!text) return toast(tr('Type what to add first.'), 'warn');
      await act(async () => {
        await hapi(`/api/ws/conversations/${W.conv.conversation.id}/steer`, { method: 'POST', body: { text } });
        input.value = '';
        store.set(draftKey(), null);
      }, el);
      break;
    }
    case 'perm': {
      if (d.d === 'allow-session' && !confirm(tr('Allow this kind of action for the rest of this session, without asking again?'))) return;
      await act(() => hapi(`/api/ws/conversations/${W.conv.conversation.id}/permissions/${encodeURIComponent(d.pid)}`, { method: 'POST', body: { decision: d.d } }), el);
      break;
    }
    case 'ask-show': {
      const card = $$('.ws-ask.st-pending').at(-1);
      card?.scrollIntoView({ block: 'center' });
      card?.querySelector('button, input')?.focus({ preventScroll: true });
      break;
    }
    case 'ask-pick':
      await askSend(d.ask, { answers: [[findAsk(d.ask).questions[0].options[Number(d.o)].label]] }, el);
      break;
    case 'ask-send': {
      const answers = answersOf(W.askDrafts.get(d.id) ?? []);
      if (!answers.some((a) => a.length) && !findAsk(d.id)?.questions.some((q) => q.required !== undefined)) return toast(tr('Choose or type an answer first.'), 'warn');
      await askSend(d.id, { answers }, el);
      break;
    }
    case 'ask-skip':
      await askSend(d.id, { skip: true }, el);
      break;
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
    case 'fresh':
      if (W.conv) await openFresh();
      break;
    case 'fresh-not':
      store.set(`ws.fresh.${W.conv.conversation.id}`, W.conv.context.used);
      paintFresh();
      break;
    case 'fresh-ask':
      await freshAsk(el);
      break;
    case 'fresh-go':
      await freshGo(el);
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
      await act(() => hapi(`/api/ws/conversations/${W.conv.conversation.id}`, { method: 'PATCH', body: { pinned: !W.conv.conversation.pinned } }));
      break;
    case 'act-archive':
      closeModal();
      await act(() => hapi(`/api/ws/conversations/${W.conv.conversation.id}`, { method: 'PATCH', body: { archived: !W.conv.conversation.archived } }));
      await loadList();
      renderSide();
      break;
    case 'act-export': {
      closeModal();
      const c = W.conv.conversation;
      await act(() => download(at(`/api/ws/conversations/${c.id}/export`), `${c.title.replace(/[^\w .-]/g, '_').slice(0, 60) || 'conversation'}.md`));
      break;
    }
    case 'act-delete':
      openModal({ type: 'confirm', title: tr('Delete this conversation?'), text: T`It is removed from ${place()}, with its messages. This can’t be undone. (The agents’ own session files are not deleted.)`, ok: tr('Delete'), danger: true, onOk: async () => {
        await hapi(`/api/ws/conversations/${W.conv.conversation.id}`, { method: 'DELETE' });
        newConversation();
      } });
      break;
    case 'pin-text': {
      const m = W.conv?.messages.find((x) => x.id === d.id);
      const text = m ? m.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').slice(0, 2000) : '';
      const id = W.conv.conversation.id;
      openModal({ type: 'text', long: true, title: tr('Always keep in mind'), text: tr('It goes along word for word whenever this conversation is handed to another model or computer. Shorten it to what matters.'), value: text, ok: tr('Keep'), onOk: async (value) => {
        await hapi(`/api/ws/conversations/${id}/pins`, { method: 'POST', body: { text: value, messageId: d.id } });
        toast(tr('Kept. See the Task tab in the side panel.'));
      } });
      break;
    }
    case 'local-import':
      await importLocal();
      break;
    case 'local-more':
      W.toImport.all.add(d.id);
      renderLocal();
      break;
    case 'pin-remove':
      await act(() => hapi(`/api/ws/conversations/${W.conv.conversation.id}/pins/${d.id}`, { method: 'DELETE' }), el);
      break;
    case 'move':
      await openMove();
      break;
    case 'move-go':
      await moveGo(el);
      break;
    case 'host-open':
      W.all = false;
      store.set('ws.all', null);
      if (d.id === W.hostId && !W.down) {
        W.view = 'chat';
        render();
      } else await viewHost(d.id, { view: 'chat' });
      break;
    case 'host-retry':
      await act(() => api(`/api/hosts/${d.id}/reconnect`, { method: 'POST', body: {} }), el);
      if (hostOf()?.status === 'online') await viewHost(W.hostId);
      break;
    case 'host-reconnect':
      await act(() => api(`/api/hosts/${d.id}/reconnect`, { method: 'POST', body: {} }), el);
      break;
    case 'host-test':
      await act(async () => {
        const r = await api(`/api/hosts/${d.id}/test`, { method: 'POST', body: {} });
        toast(fromPC(r.message) + (r.ms ? ` (${r.ms} ms)` : ''), r.ok ? 'ok' : 'warn');
      }, el);
      break;
    case 'host-rename': {
      const h = W.hosts.find((x) => x.id === d.id) ?? { displayName: W.local?.name };
      openModal({ type: 'text', title: tr('Rename computer'), text: d.id === W.local?.id ? tr('Other computers see this name when they connect.') : tr('Only the name shown here changes.'), value: h.displayName, onOk: async (value) => {
        await api(`/api/hosts/${d.id}`, { method: 'PATCH', body: { displayName: value } });
        if (d.id === W.local?.id) W.local.name = value;
        await loadHosts();
      } });
      break;
    }
    case 'host-remove': {
      const h = W.hosts.find((x) => x.id === d.id);
      openModal({ type: 'confirm', title: T`Remove ${h.displayName}?`, text: tr('This PC forgets it and gives its access back. Its conversations stay there, and whatever runs there goes on.'), ok: tr('Remove'), danger: true, onOk: async () => {
        const r = await api(`/api/hosts/${d.id}`, { method: 'DELETE' });
        toast(r.revokedThere ? tr('Removed.') : T`Removed here. ${h.displayName} could not be told: also remove this PC there, under Computers.`, r.revokedThere ? 'ok' : 'warn');
      } });
      break;
    }
    case 'host-add':
      openModal({ type: 'host-add', endpoint: d.endpoint });
      break;
    case 'host-back':
      W.modal.probe = null;
      W.modal.error = null;
      renderModal();
      break;
    case 'host-code':
      await act(async () => {
        // The code is never shown without the fingerprint: making the key takes a moment the first time.
        if (!W.info?.fingerprint) await loadHosts();
        if (!W.info?.fingerprint) throw new Error(tr('This computer’s key could not be read, so it can’t prove who it is. Try again in a moment.'));
        W.pairing = await api('/api/admin/pairing', { method: 'POST', body: {} });
        renderMain();
      }, el);
      break;
    case 'device-remove':
      openModal({ type: 'confirm', title: T`Remove the access of ${d.name}?`, text: tr('It is disconnected at once and can’t work on this computer any more until it is paired again. Replies that are running go on.'), ok: tr('Remove access'), danger: true, onOk: async () => {
        await api(`/api/admin/devices/${encodeURIComponent(d.id)}`, { method: 'DELETE' });
        await loadHosts();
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
    case 'newf':
    case 'newf-not':
      if (W.modal?.type === 'agent') W.modal.folder = $('#ws-ag-folder').value;
      W.newFolder = d.w === 'newf' ? { name: '' } : null;
      redrawFolders();
      break;
    case 'newf-go':
      await makeFolder(el);
      break;
    case 'files-open':
    case 'files-read':
      void openFiles(d.path, d.w === 'files-read');
      break;
    case 'files-again':
      void openFiles(W.files?.path ?? '', !!W.files?.isFile);
      break;
    case 'files-source':
      W.files.source = !W.files.source;
      paintFiles();
      break;
    case 'files-save':
      await act(() => download(`/api/files/raw?path=${encodeURIComponent(d.path)}`, d.name), el);
      break;
    case 'files-here':
      closeModal();
      showFiles(d.path);
      break;
    case 'page-open':
      await openPage(d.port ? { port: Number(d.port) } : { path: d.path }, d.port ? tr('Web page') : (W.files?.file?.name ?? tr('Web page')));
      break;
    case 'page-opened':
      setTimeout(closeModal, 300); // the link itself opens the page
      break;
    case 'add-folder': {
      const v = $('#ws-new-path').value.trim();
      if (!v) return;
      await act(async () => {
        const proj = await hapi('/api/ws/projects', { method: 'POST', body: { path: v } });
        await loadFolders();
        W.newForm.folder = proj.path;
        W.newForm.typed = undefined;
        useProjectProfile(proj.path);
        renderMain();
      }, el);
      break;
    }
    case 'claude-app': {
      const { id } = W.conv.conversation;
      closeModal();
      if (runOf(id)) return toast(tr('Wait for the reply to finish, or stop it.'), 'warn');
      toast(tr('Opening it in the Claude app on the PC…'));
      await act(async () => {
        const r = await api(`/api/ws/conversations/${id}/claude-app`, { method: 'POST', body: {} });
        toast(r.already ? tr('It is already open in the Claude app on the PC.') : tr('It is open in the Claude app on the PC now.'), 'ok');
      }, el);
      break;
    }
    case 'claude-terminal': {
      const folder = d.folder || $('#ws-term-folder')?.value;
      if (!folder) return toast(tr('Choose a folder.'), 'warn');
      await act(async () => {
        const r = await hapi('/api/launch', { method: 'POST', body: { agent: 'claude', cwd: folder, remote: true } });
        toast(fromPC(r.message) || (r.ok ? tr('Started.') : tr('Could not start.')), r.ok ? 'ok' : 'error');
      }, el);
      break;
    }
    case 'resume-profile':
      await act(async () => {
        await hapi(`/api/ws/profiles/${d.id}/resume`, { method: 'POST', body: {} });
        W.usage = null;
        await loadUsage();
        toast(tr('Resumed. If the limit has not reset yet, the next message is refused and it pauses again.'));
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
        const r = await hapi(`/api/ws/profiles/${d.id}/login`, { method: 'POST', body: {} });
        toast(fromPC(r.message));
      }, el);
      break;
    case 'default-profile':
      await act(() => hapi(`/api/ws/profiles/${d.id}`, { method: 'PATCH', body: { isDefault: true } }), el);
      break;
    case 'toggle-profile': {
      const p = profileById(d.id);
      await act(() => hapi(`/api/ws/profiles/${d.id}`, { method: 'PATCH', body: { enabled: !p.enabled } }), el);
      break;
    }
    case 'remove-project': {
      const pr = (W.boot.projects ?? []).find((x) => x.id === d.id);
      if (!pr) return;
      openModal({ type: 'confirm', title: T`Remove ${pr.name}?`, text: tr('It leaves the project list. The folder and its conversations are not touched.'), ok: tr('Remove'), onOk: async () => {
        await hapi(`/api/ws/projects/${d.id}`, { method: 'DELETE' });
      } });
      break;
    }
    case 'remove-profile': {
      const p = profileById(d.id);
      openModal({ type: 'confirm', title: T`Remove ${p.displayName}?`, text: p.isolated ? tr('Its own config folder, with its login, is deleted from this PC. Conversations stay.') : tr('The profile is removed from the workspace. Your normal CLI login is not touched. Conversations stay.'), ok: tr('Remove'), danger: true, onOk: async () => {
        await hapi(`/api/ws/profiles/${d.id}`, { method: 'DELETE' });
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
  if (el.id === 'ws-backup-file') {
    const file = el.files[0];
    el.value = '';
    if (!file) return;
    await busyWithBackup(tr('Opening the file…'), async () => {
      const p = await upload('/api/ws/backups/upload', file, (f) => {
        const said = $('#ws-backup-progress');
        if (said) said.textContent = f < 1 ? T`Reading ${Math.round(f * 100)}%` : tr('Checking the backup…');
      });
      void openRestore(p.name, p);
    });
    return;
  }
  if (!k) return;
  switch (k) {
    case 'undo-file':
      W.modal.picked[el.checked ? 'add' : 'delete'](el.dataset.path);
      renderModal();
      $(`#ws-modal [data-path="${CSS.escape(el.dataset.path)}"]`)?.focus({ preventScroll: true });
      break;
    case 'undo-all':
      W.modal.picked = new Set(el.checked ? W.modal.data.files.filter((f) => f.state === 'ready' || f.state === 'later').map((f) => f.path) : []);
      renderModal();
      $('#ws-modal [data-w-change="undo-all"]')?.focus({ preventScroll: true });
      break;
    case 'undo-since':
      W.modal.since = !!el.value;
      await loadUndo(W.modal);
      break;
    case 'version':
      W.modal.at = Number(el.value);
      renderModal();
      $('#ws-version')?.focus();
      break;
    case 'restore-mode':
      W.modal.mode = el.value;
      renderModal();
      $(`#ws-modal [name="ws-restore"][value="${el.value}"]`)?.focus();
      break;
    case 'keep-files':
    case 'auto-backup': {
      const key = k === 'keep-files' ? 'keepFiles' : 'autoBackup';
      const now = await act(() => api('/api/ws/settings', { method: 'PATCH', body: { [key]: el.checked } }));
      if (!now) el.checked = !el.checked;
      else {
        W.boot.keepFiles = now.keepFiles;
        if (W.backups) W.backups.auto = now.autoBackup;
        toast(tr('Saved.'));
      }
      break;
    }
    case 'local-pick':
      W.toImport.picked[el.checked ? 'add' : 'delete'](el.dataset.key);
      renderLocal();
      $(`[data-key="${CSS.escape(el.dataset.key)}"]`)?.focus();
      break;
    case 'local-all': {
      const s = W.toImport.sources.find((x) => x.profileId === el.dataset.id);
      for (const c of pickable(W.toImport, s)) W.toImport.picked[el.checked ? 'add' : 'delete'](localKey(s, c));
      renderLocal();
      $(`[data-w-change=local-all][data-id="${CSS.escape(el.dataset.id)}"]`)?.focus();
      break;
    }
    case 'host':
      W.all = el.value === 'all';
      store.set('ws.all', W.all ? '1' : null);
      if (W.all) {
        W.project = '';
        W.archived = false;
        await act(loadList);
        await loadOthers();
      } else if (el.value !== W.hostId || W.down) await viewHost(el.value);
      else {
        await act(loadList);
        renderSide();
      }
      break;
    case 'new-host':
      await viewHost(el.value, { view: 'chat', fresh: true });
      break;
    case 'mv-file': {
      keepMoveText();
      const m = W.modal;
      const picked = new Set(moveFiles(m).map((f) => f.id));
      if (el.checked && picked.size >= MAX_FILES) toast(T`At most ${MAX_FILES} files fit in one message.`, 'warn');
      else if (el.checked) picked.add(el.dataset.id);
      else picked.delete(el.dataset.id);
      m.picked = picked;
      renderModal();
      break;
    }
    case 'device-folders':
      await act(async () => {
        await api(`/api/admin/devices/${encodeURIComponent(el.dataset.id)}`, { method: 'PATCH', body: { folders: el.checked } });
        toast(el.checked ? tr('It may add folders of this computer now.') : tr('It may no longer add folders.'));
      });
      await loadHosts();
      break;
    case 'device-hosts':
      await act(async () => {
        await api(`/api/admin/devices/${encodeURIComponent(el.dataset.id)}`, { method: 'PATCH', body: { hosts: el.checked } });
        toast(el.checked ? tr('It may use the other computers now.') : tr('It may no longer use the other computers.'));
      });
      await loadHosts();
      break;
    case 'mv-host':
      W.modal.to = el.value;
      await loadDest(W.modal);
      break;
    case 'mv-profile':
      keepMoveText();
      W.modal.profileId = el.value;
      if (!W.modal.dest.profiles.find((p) => p.id === el.value)?.capabilities?.agent) W.modal.mode = 'chat';
      renderModal();
      break;
    case 'mv-mode':
      keepMoveText();
      W.modal.mode = el.value;
      renderModal();
      break;
    case 'mv-folder':
      W.modal.folder = el.value;
      break;
    case 'mv-strategy':
      await movePreview(W.modal, el.value);
      break;
    case 'model':
    case 'effort': {
      // Always the two together, as they show on the page: a level only means something with its model.
      const model = $('#ws-model').value;
      const models = W.models.get(W.conv.conversation.activeProfileId) ?? [];
      const effort = keepLevel(models, model, $('#ws-effort')?.value);
      await act(() => hapi(`/api/ws/conversations/${W.conv.conversation.id}`, { method: 'PATCH', body: { model: model || null, effort: effort || null } }));
      break;
    }
    case 'new-model':
      W.newForm.effort = keepLevel(W.models.get(W.newForm.profileId) ?? [], el.value, W.newForm.effort);
      W.newForm.model = el.value;
      renderComposerBar();
      $('#ws-model')?.focus();
      break;
    case 'new-effort':
      W.newForm.effort = el.value;
      break;
    case 'new-profile':
      W.newForm.profileId = el.value;
      W.newForm.model = W.newForm.effort = '';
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
      W.modal.model = W.modal.effort = '';
      void loadModels(el.value).then(() => W.modal?.type === 'switch' && renderModal());
      await refreshPreview(W.modal);
      break;
    case 'sw-model':
      W.modal.effort = keepLevel(W.models.get(W.modal.toProfileId) ?? [], el.value, $('#ws-sw-effort')?.value);
      W.modal.model = el.value;
      $('#ws-sw-level').innerHTML = switchLevelHtml(W.modal); // not the whole dialog: the text may have been edited
      break;
    case 'sw-effort':
      Object.assign(W.modal, { model: $('#ws-sw-model').value, effort: el.value });
      break;
    case 'fresh-source':
      W.modal.source = el.value;
      await loadFresh(W.modal);
      break;
    case 'sw-strategy':
      await refreshPreview(W.modal, el.value);
      break;
    case 'project-profile':
      await act(() => hapi(`/api/ws/projects/${el.dataset.id}`, { method: 'PATCH', body: { defaultProfileId: el.value || null } }));
      break;
    case 'language':
      choose(el.value);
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
    if (W.editing) W.editing.text = el.value;
    else store.set(draftKey(), el.value);
  } else if (el.dataset?.ask) {
    const b = findAsk(el.dataset.ask);
    if (b && W.askDrafts.has(b.id)) applyInput(b, W.askDrafts.get(b.id), el);
  } else if (el.dataset?.webAnswer) {
    W.webDrafts.set(el.dataset.webAnswer, el.value);
  } else if (el.id === 'ws-newf-name') {
    if (W.newFolder) W.newFolder.name = el.value;
  } else if (el.id === 'ws-new-path') {
    W.newForm.typed = el.value; // the page may be drawn again before it is used
  } else if (el.id === 'ws-search') {
    W.query = el.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(async () => {
      await Promise.all([act(loadList), W.all ? loadOthers() : undefined]);
      renderSide();
      const s = $('#ws-search');
      s?.focus();
      s?.setSelectionRange(s.value.length, s.value.length);
    }, 250);
  } else if (el.id === 'ws-local-search') {
    W.toImport.query = el.value;
    renderLocal();
  } else if (el.id === 'ws-sw-text') {
    W.modal.text = el.value;
    const c = $('#ws-sw-count');
    if (c) c.textContent = T`${el.value.length.toLocaleString()} characters`;
  }
});
let searchTimer;

document.addEventListener('focusout', async (e) => {
  if (e.target.id === 'ws-title' && W.conv) {
    const v = e.target.value.trim();
    if (v && v !== W.conv.conversation.title) await act(() => hapi(`/api/ws/conversations/${W.conv.conversation.id}`, { method: 'PATCH', body: { title: v } }));
  }
});

document.addEventListener('submit', async (e) => {
  const form = e.target;
  const k = form.dataset?.wForm;
  if (!k) return;
  e.preventDefault();
  if (k === 'send') await send();
  else if (k === 'text') {
    const m = W.modal;
    await act(async () => {
      await m.onOk(String(new FormData(form).get('value')).trim());
      if (W.modal === m) closeModal();
    }, form.querySelector('[type=submit]'));
  } else if (k === 'host-probe') await probeHost(form);
  else if (k === 'host-pair') await pairHost(form);
  else if (k === 'profile') await act(() => saveProfile(form), form.querySelector('[type=submit]'));
  else if (k === 'policy') {
    const fd = new FormData(form);
    await act(async () => {
      W.usage.policy = await hapi('/api/ws/policy', {
        method: 'PATCH',
        body: {
          preferSubscription: fd.get('preferSubscription') === 'on',
          pauseOnExhausted: fd.get('pauseOnExhausted') === 'on',
          resumeAfterReset: fd.get('resumeAfterReset') === 'on',
          notifyOnExhausted: fd.get('notifyOnExhausted') === 'on',
          notifyAtPercent: Number(fd.get('notifyAtPercent')),
        },
      });
      toast(tr('Policy saved.'));
    }, form.querySelector('[type=submit]'));
  } else if (k === 'import') {
    const file = $('#ws-import-file').files[0];
    if (!file) return;
    const prog = $('#ws-import-progress');
    await act(async () => {
      W.importResult = await upload('/api/ws/import', file, (f) => (prog.textContent = f < 1 ? T`Uploading ${Math.round(f * 100)}%` : tr('Reading the export…')));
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
    if (W.editing) return endEdit();
    if ((document.activeElement?.id === 'ws-input' || !typing) && W.view === 'chat' && W.conv && runOf(W.conv.conversation.id)) {
      e.preventDefault();
      await act(() => hapi(`/api/ws/conversations/${W.conv.conversation.id}/interrupt`, { method: 'POST', body: {} }));
    }
    return;
  }
  if (e.target.dataset?.own !== undefined && e.key === 'Enter' && !e.isComposing) {
    e.preventDefault();
    return document.getElementById(e.target.dataset.ask)?.querySelector('[data-w="ask-send"]')?.click();
  }
  if (e.target.id === 'ws-input' && e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    if (W.conv && runOf(W.conv.conversation.id)) return toast(tr('A reply is running. Stop it, or use “Add to turn”.'), 'warn');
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
    const list = sideList();
    const i = list.findIndex((c) => c.id === W.current);
    const next = list[Math.max(0, Math.min(list.length - 1, i + (e.key === 'ArrowUp' ? -1 : 1)))];
    if (next && next.key !== undefined && next.key !== W.hostId) await viewHost(next.key, { conv: next.id });
    else if (next) await openConv(next.id);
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
  const mid = e.target.dataset?.webAnswer;
  if (mid) {
    const text = e.clipboardData?.getData('text/plain') ?? '';
    if (!text.trim() || e.target.value.trim()) return; // added to what is there: saved with the button
    e.preventDefault();
    e.target.value = text;
    W.webDrafts.set(mid, text);
    await webSave(mid, e.target.closest('li')?.querySelector('[data-w="web-save"]'));
    return;
  }
  if (e.target.id !== 'ws-input') return;
  if (needsImportProfile()) return;
  const files = [...(e.clipboardData?.files ?? [])];
  // Copied from Word or a web page, there is a picture of the text next to it: then the text is meant.
  if (!files.length || e.clipboardData.getData('text/plain')) return;
  e.preventDefault();
  await attachFiles(files);
});

// Files can be dropped anywhere on the conversation. Dropped elsewhere, they don't replace the page.
const dropsFiles = (e) => [...(e.dataTransfer?.types ?? [])].includes('Files');
const dropBox = () => (W.view === 'chat' && !W.modal && !needsImportProfile() && $('#ws-composer') ? $('#ws-main') : null);
document.addEventListener('dragover', (e) => {
  if (document.body.classList.contains('v-monitor') || !dropsFiles(e)) return;
  e.preventDefault();
  const box = dropBox()?.contains(e.target) ? dropBox() : null;
  e.dataTransfer.dropEffect = box ? 'copy' : 'none';
  $('#ws-main')?.classList.toggle('drop', !!box);
});
document.addEventListener('dragleave', (e) => {
  if (!e.relatedTarget) $('#ws-main')?.classList.remove('drop');
});
document.addEventListener('drop', async (e) => {
  if (document.body.classList.contains('v-monitor') || !dropsFiles(e)) return;
  e.preventDefault();
  $('#ws-main')?.classList.remove('drop');
  if (dropBox()?.contains(e.target)) await attachFiles([...e.dataTransfer.files]);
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

/** Workspace links: #c=<conversation>, #h=<computer>&c=<conversation>, #usage, #accounts, #hosts, #new, #new=<agent>. True if it loads the page itself. */
function takeHash() {
  const h = location.hash.slice(1);
  if (!h) return false;
  const params = new URLSearchParams(h);
  let opened = false;
  if (params.get('c')) {
    showWorkspace();
    const host = params.get('h');
    void viewHost(host && host !== W.local?.id ? host : '', { conv: params.get('c'), view: 'chat' });
    opened = true;
  } else if (params.has('files')) {
    if (W.may.files) {
      showWorkspace();
      showFiles(params.get('files'));
    }
  } else if (h === 'usage' || h === 'accounts' || h === 'import' || h === 'settings' || h === 'hosts') {
    showWorkspace();
    W.view = h;
    render();
  } else if (params.has('new')) {
    showWorkspace();
    if (params.get('new')) {
      void viewHost('', { view: 'chat', fresh: true }).then(() => newConversation(params.get('new')));
      opened = true;
    } else newConversation();
  } else if (h === 'monitor') showMonitor(true);
  else return false;
  history.replaceState(null, '', location.pathname + location.search);
  return opened;
}

addEventListener('hashchange', (e) => {
  // The monitor's links: app.js has read this one already, and taken it out of the address.
  if (/#(pc|agents|pair=|s=)/.test(e.newURL)) showMonitor();
  else if (W.ready) takeHash();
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
  void refreshLimits(60_000);
  if (document.visibilityState === 'visible' && W.ready) void checkNet();
});
addEventListener('online', () => W.ready && live.reconnectNow());
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data?.type !== 'open' || !e.data.url) return;
    const u = new URL(e.data.url, location.origin);
    if (u.hash && /^#(c=|h=|files=|usage|accounts|import|settings|hosts|new)/.test(u.hash)) {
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
const wantsMonitor = /^#(pc|agents|pair=|s=|monitor)/.test(location.hash) || (store.get('ws.surface') === 'monitor' && !/^#(c=|h=|files=|usage|accounts|import|settings|hosts|new)/.test(location.hash));
applyTheme();
const renewed = justRenewed();
if (renewed) toast(T`Agent Monitor was updated to ${renewed}.`);
if (wantsMonitor) showMonitor();
else document.body.classList.remove('v-monitor');
void boot();
