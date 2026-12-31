// Agent Monitor: the iPhone app, and the dashboard at http://127.0.0.1:7421 on the PC.
import { keepLevel, levelName, levelsOf } from './efforts.js';
import { holdPage, pcRuns } from './version.js';
import { choose, chosen, fromPC, lang, LANGUAGES, LOCALE, T, tr } from './i18n/index.js';

const TOKEN_KEY = 'agentMonitor.token';
const STATE_KEY = 'agentMonitor.lastState';

const $ = (sel) => document.querySelector(sel);
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function storeGet(k) {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
}
function storeSet(k, v) {
  try {
    if (v == null) localStorage.removeItem(k);
    else localStorage.setItem(k, v);
  } catch {
    /* storage unavailable: the app still works for this visit */
  }
}

const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isAndroid = /Android/.test(navigator.userAgent);
/** Set inside the Android app (see android/): it shows notifications and saves files for the page. */
const nativeApp = window.AgentMonitorApp;
const isStandalone = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;

const S = {
  token: storeGet(TOKEN_KEY),
  who: null,
  state: null,
  skew: 0,
  conn: 'connecting',
  lastOk: 0,
  tab: 'sessions',
  filter: 'all',
  sheet: null,
  sheetId: 0,
  renderedSheetId: -1,
  toast: null,
  pairCode: '',
  pairHere: false,
  pc: null,
  devices: null,
  signIn: null, // PC only: { available, on } for "Start when you sign in"
  tailscale: false, // PC only: Tailscale is installed
  folders: null, // folders a new session can start in (loaded when the New session sheet opens)
  launch: null, // the New session sheet's choices: { agent, cwd, custom, model, remote }
  always: null, // where to turn Claude Code's always-on remote control on: { cwd, custom }
  busy: new Set(),
  sig: '',
};

const ICON = {
  refresh:
    '<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/></svg>',
  pulse:
    '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12h4l3-7 4 14 3-7h6"/></svg>',
  sliders:
    '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1"/><circle cx="15" cy="6" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="18" r="2"/></svg>',
  pc: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>',
  agents:
    '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round"><rect x="3.5" y="3.5" width="7" height="7" rx="2"/><rect x="13.5" y="3.5" width="7" height="7" rx="2"/><rect x="3.5" y="13.5" width="7" height="7" rx="2"/><rect x="13.5" y="13.5" width="7" height="7" rx="2"/></svg>',
  plus: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
  ext: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M7 17 17 7"/><path d="M8 7h9v9"/></svg>',
  more: '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>',
  share:
    '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-3px"><path d="M12 3v12"/><path d="m8 7 4-4 4 4"/><path d="M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7"/></svg>',
  close:
    '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>',
};

const HEALTH = {
  dead: tr('Stopped unexpectedly'),
  'rc-lost': tr('Remote Control lost'),
  working: tr('Working'),
  waiting: tr('Waiting for you'),
  running: tr('Running'),
  ended: tr('Closed'),
};
const AGENT = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity', opencode: 'opencode' };
const LOGO = { claude: 'C', codex: 'X', antigravity: 'A', opencode: 'O' };
const REMOTE_STATE = { on: tr('On'), standby: tr('Standby'), off: tr('Off'), starting: tr('Connecting…'), error: tr('Error'), unknown: tr('Unknown') };
const PROBLEMS = new Set(['dead', 'rc-lost']);
const BANNER_TEXT = { 'rc-lost': tr('lost Remote Control'), dead: tr('stopped unexpectedly') };

// ---------------------------------------------------------------- utilities

function now() {
  return Date.now() + S.skew;
}

function ago(t, base = now()) {
  if (!t) return '';
  const s = Math.max(0, (base - t) / 1000);
  if (s < 45) return tr('just now');
  if (s < 3600) return T`${Math.round(s / 60)} min ago`;
  if (s < 86400) return T`${Math.floor(s / 3600)} h ago`;
  return T`${Math.floor(s / 86400)} d ago`;
}

function clock(t) {
  if (!t) return '—';
  const d = new Date(t);
  const today = new Date(now()).toDateString() === d.toDateString();
  const time = d.toLocaleTimeString(LOCALE, { hour: '2-digit', minute: '2-digit' });
  return today ? time : `${d.toLocaleDateString(LOCALE, { month: 'short', day: 'numeric' })} ${time}`;
}

function whereLabel(v) {
  if (v.host !== 'cli') return tr('Claude app');
  if (v.viaServer) return T`${AGENT.claude} · Remote Control`;
  return T`${AGENT[v.agent] || AGENT.claude} · Terminal`;
}

function isClaude(v) {
  return !v.agent || v.agent === 'claude';
}

function logo(id) {
  return `<span class="logo a-${esc(id)}" aria-hidden="true">${LOGO[id] || '?'}</span>`;
}

async function api(path, { method = 'GET', body } = {}) {
  const headers = { 'X-Agent-Client': 'web' };
  if (S.token) headers.Authorization = `Bearer ${S.token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined, cache: 'no-store' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(fromPC(data.error) || T`The PC answered ${res.status}.`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function toast(text, kind = 'ok') {
  const id = Math.random();
  S.toast = { text, kind, id };
  renderToast();
  setTimeout(() => {
    if (S.toast?.id === id) {
      S.toast = null;
      renderToast();
    }
  }, kind === 'error' ? 6000 : 4000);
}

function b64ToBytes(b64) {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

// ---------------------------------------------------------------- actions

function actionInfo(v, action) {
  switch (action) {
    case 'reconnect': {
      // Without Remote Control the same restart is how you turn it on.
      const turnOn = !v.rc.expected && v.rc.state !== 'on';
      return {
        label: turnOn ? tr('Turn on Remote Control') : tr('Reconnect'),
        desc: tr('Close this process and reopen the same conversation in a new Windows Terminal tab with Remote Control on.'),
        confirm: T`The process running “${v.title}” is closed and the conversation reopens in a new Windows Terminal tab with Remote Control on. The conversation is kept.`,
      };
    }
    case 'resume':
      return { label: tr('Resume'), desc: tr('Open the conversation again in a new Windows Terminal tab with Remote Control on.') };
    case 'restart-app':
      return {
        label: tr('Restart Claude app'),
        desc: tr('Close and reopen the Claude app. Every session inside it restarts.'),
        confirm: tr('Restart the Claude app? Every session inside it restarts.'),
        danger: true,
      };
    case 'start-app':
      return { label: tr('Open Claude app'), desc: tr('Start the Claude app on the PC.') };
    case 'dismiss':
      return { label: tr('Dismiss'), desc: tr('Hide this closed session from the list.') };
    default:
      return { label: action, desc: '' };
  }
}

const APP_ACTIONS = {
  restart: (a) => ({
    label: T`Restart ${a.name}`,
    desc: T`Close and reopen the ${a.name}. Every session inside it restarts.`,
    confirm: T`Restart the ${a.name}? Every session inside it restarts.`,
    danger: true,
  }),
  start: (a) => ({ label: T`Open ${a.name}`, desc: T`Start the ${a.name} on the PC.` }),
};

function primaryAction(v) {
  if (v.health === 'rc-lost') return ['reconnect', 'restart-app'].find((a) => v.actions.includes(a));
  if (v.health === 'dead' || v.health === 'ended') return ['resume', 'start-app'].find((a) => v.actions.includes(a));
  return undefined;
}

/** What this phone may do beyond sessions: turned on for it on the PC. */
const may = (right) => !!(S.who?.admin || S.who?.device?.[right]);

/** A session goes on in the workspace, in a copy: the original, in the Claude app for example, stays as it is. */
const canTakeOver = (v) => !!v.conversationId || (may('files') && !!v.sessionId);

/** On a phone everything that can be done in Agent Monitor is, instead of in the agents' own apps. */
const onPhone = () => !!S.who?.device;

/** The button that leads to the workspace comes first: on the PC only where nothing else would continue it. */
const hereFirst = (v, link) => canTakeOver(v) && (onPhone() || (!link && v.alive && v.host === 'desktop'));

async function takeOver(key, confirmed = false) {
  const v = S.state?.sessions.find((s) => s.key === key);
  if (!v) return toast(tr('That session is no longer listed.'), 'error');
  // It is the workspace's own, open in the Claude app: no copy is needed.
  if (v.conversationId) {
    closeSheet();
    location.hash = `c=${v.conversationId}`;
    return;
  }
  if (!confirmed) {
    const text = tr('A copy with the whole conversation opens in the workspace, and you go on there, in the same folder. The original stays as it is: what you write in the copy does not show up in it.');
    return openSheet({ type: 'confirm', title: tr('Continue it here?'), text: v.busy ? `${text} ${tr('It is still working. Wait until it is done, or both change the same files.')}` : text, yes: tr('Continue here'), run: { kind: 'take-over', key } });
  }
  closeSheet();
  S.busy.add(key);
  renderMain();
  try {
    const r = await api('/api/ws/continue', { method: 'POST', body: { agent: v.agent || 'claude', id: v.sessionId } });
    location.hash = `c=${r.conversationId}`; // the workspace opens it
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    S.busy.delete(key);
    renderMain();
  }
}

async function sessionAction(key, action, { confirmed = false, force = false } = {}) {
  const v = S.state?.sessions.find((s) => s.key === key);
  if (!v) return toast(tr('That session is no longer listed.'), 'error');
  const info = actionInfo(v, action);
  const needsConfirm = info.confirm && !confirmed && (action !== 'reconnect' || v.alive);
  if (needsConfirm) {
    return openSheet({ type: 'confirm', title: `${info.label}?`, text: info.confirm, yes: info.label, danger: info.danger, run: { kind: 'session', key, action } });
  }
  closeSheet();
  S.busy.add(key);
  renderMain();
  try {
    const r = await api(`/api/sessions/${encodeURIComponent(key)}/${action}`, { method: 'POST', body: { force } });
    if (r.needsConfirm) {
      return openSheet({ type: 'confirm', title: tr('Are you sure?'), text: fromPC(r.message), yes: info.label, danger: true, run: { kind: 'session', key, action, force: true } });
    }
    toast(fromPC(r.message), r.ok ? 'ok' : 'error');
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    S.busy.delete(key);
    renderMain();
  }
}

async function appAction(id, action, { confirmed = false, force = false } = {}) {
  const a = S.state?.apps.find((x) => x.id === id);
  if (!a) return;
  const info = APP_ACTIONS[action](a);
  if (info.confirm && !confirmed) {
    return openSheet({ type: 'confirm', title: `${info.label}?`, text: info.confirm, yes: info.label, danger: info.danger, run: { kind: 'app', id, action } });
  }
  closeSheet();
  S.busy.add(`app:${id}`);
  renderMain();
  try {
    const r = await api(`/api/apps/${id}/${action}`, { method: 'POST', body: { force } });
    if (r.needsConfirm) {
      return openSheet({ type: 'confirm', title: tr('Are you sure?'), text: fromPC(r.message), yes: info.label, danger: true, run: { kind: 'app', id, action, force: true } });
    }
    toast(fromPC(r.message), r.ok ? 'ok' : 'error');
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    S.busy.delete(`app:${id}`);
    renderMain();
  }
}

// ---------------------------------------------------------------- live updates

holdPage(() => !!S.sheet || S.busy.size > 0);

let stream = null;
let lastEventAt = 0;
let retryDelay = 1000;
let retryTimer = null;

async function connect() {
  if (stream) stream.abort();
  clearTimeout(retryTimer);
  const ctrl = new AbortController();
  stream = ctrl;
  if (S.conn !== 'live') {
    S.conn = 'connecting';
    renderHeader();
  }
  try {
    const headers = S.token ? { Authorization: `Bearer ${S.token}` } : {};
    const res = await fetch('/api/events', { headers, signal: ctrl.signal, cache: 'no-store' });
    if (res.status === 401) return unpaired(tr('This phone was unpaired on the PC. Pair it again.'));
    if (!res.ok || !res.body) throw new Error(`stream ${res.status}`);
    // The PC ends the connection when it changes what this phone may do.
    if (S.who?.device) askWho().then(render).catch(() => {});
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      lastEventAt = Date.now();
      buf += decoder.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        onEvent(buf.slice(0, i));
        buf = buf.slice(i + 2);
      }
    }
    throw new Error('stream closed');
  } catch {
    if (stream !== ctrl) return; // replaced by a newer connection
    S.conn = 'offline';
    renderHeader();
    renderMain();
    retryTimer = setTimeout(connect, retryDelay);
    retryDelay = Math.min(retryDelay * 2, 15000);
  }
}

function onEvent(block) {
  let event = 'message';
  let data = '';
  for (const line of block.split('\n')) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) data += line.slice(5).trim();
  }
  if (event === 'state' && data) setState(JSON.parse(data));
}

let whoLoading = false;

/** Who this device is for the PC. Push messages and the tray icon follow the language of the page. */
async function askWho() {
  S.who = await api('/api/whoami');
  if (S.who.language && S.who.language !== lang) void api('/api/language', { method: 'POST', body: { language: lang } }).catch(() => {});
}

function setState(st) {
  // Started offline: learn who we are once the PC answers.
  if (!S.who && !whoLoading) {
    whoLoading = true;
    askWho()
      .then(render)
      .catch(() => {})
      .finally(() => (whoLoading = false));
  }
  const wasLive = S.conn === 'live';
  for (const s of st.sessions) if (s.title === 'Claude session') s.title = tr('Claude session'); // one without a name yet
  for (const a of st.apps ?? []) if (a.name === 'Claude app') a.name = tr('Claude app');
  S.state = st;
  S.skew = st.agent.now - Date.now();
  pcRuns(st.agent.version);
  S.conn = 'live';
  S.lastOk = Date.now();
  retryDelay = 1000;
  const sig = JSON.stringify([st.sessions, st.apps, st.agents, st.activity, st.agent.settings, st.agent.awake, st.agent.publicUrl, st.agent.helper]);
  storeSet(STATE_KEY, JSON.stringify(st));
  if (!wasLive) renderHeader();
  if (sig === S.sig) return;
  S.sig = sig;
  liveRender();
}

// Live updates redraw the list and the open sheet. A tap that lands while the button under the
// finger is being replaced is lost, so hold those redraws while a finger (or mouse button) is down.
let pressing = false;
let pressEndedAt = 0;
let deferred = false;

function holding() {
  return pressing || Date.now() - pressEndedAt < 400;
}

document.addEventListener('pointerdown', () => (pressing = true), true);
for (const type of ['pointerup', 'pointercancel']) {
  document.addEventListener(
    type,
    () => {
      pressing = false;
      pressEndedAt = Date.now();
      if (deferred) setTimeout(liveRender, 450); // after the click has been handled
    },
    true,
  );
}

function liveRender() {
  if (holding()) {
    deferred = true;
    return;
  }
  deferred = false;
  renderHeader();
  renderTabs();
  if (S.tab === 'sessions' || S.tab === 'agents') renderMain();
  if (S.sheet && !['confirm', 'launch', 'always', 'result'].includes(S.sheet.type)) renderSheet();
  // Opened while the agents were still being checked: fill it in now that they are.
  if (S.sheet?.type === 'launch' && !S.launch?.agent && (S.state?.agents || []).some((a) => a.installed)) {
    const first = S.state.agents.find((a) => a.installed);
    S.launch = { ...S.launch, agent: first.id, cwd: S.launch?.cwd || defaultFolder(first.id) };
    renderSheet();
  }
}

// Reconnect when a connection silently died (phone slept, network switched).
setInterval(() => {
  if (!paired() || document.hidden) return;
  if (S.conn === 'live' && Date.now() - lastEventAt > 40000) connect();
}, 5000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && paired() && Date.now() - lastEventAt > 20000) {
    retryDelay = 1000;
    connect();
  }
});
addEventListener('online', () => paired() && connect());
setInterval(() => {
  if (!paired() || holding()) return;
  renderHeader();
  if ((S.tab === 'sessions' || S.tab === 'agents') && !S.sheet) renderMain();
}, 30000);

// ---------------------------------------------------------------- rendering

function paired() {
  return !!(S.who?.admin || S.token);
}

function render() {
  renderHeader();
  renderMain();
  renderTabs();
  renderSheet();
  renderToast();
}

function renderToast() {
  const t = S.toast;
  $('#toast').innerHTML = t ? `<div class="toast ${t.kind === 'error' ? 'error' : ''}" role="status">${esc(t.text)}</div>` : '';
}

function renderHeader() {
  const el = $('#hdr');
  if (!paired()) {
    el.innerHTML = '';
    return;
  }
  const host = S.state?.agent.host || S.who?.host || tr('your PC');
  const text =
    S.conn === 'live' ? tr('Live') : S.conn === 'connecting' ? tr('Connecting…') : T`Offline${S.lastOk ? T` · updated ${ago(S.lastOk, Date.now())}` : ''}`;
  const title = { settings: tr('Settings'), pc: tr('Phone setup'), agents: tr('Agents') }[S.tab] || tr('Sessions');
  el.innerHTML = T`
    <div class="hdr-row">
      <div style="min-width:0">
        <h1 class="hdr-title">${title}</h1>
        <div class="hdr-sub"><span class="conn ${S.conn}"></span><span>${esc(host)} · ${esc(text)}</span></div>
      </div>
      <div style="display:flex;gap:6px;align-items:center;flex:none">
        <button class="btn small tinted" data-ws-open>Workspace</button>
        <button class="icon-btn" data-act="refresh" aria-label="Refresh">${ICON.refresh}</button>
      </div>
    </div>`;
}

function renderTabs() {
  const el = $('#tabs');
  if (!paired()) {
    el.innerHTML = '';
    return;
  }
  const problems = S.state ? S.state.sessions.filter((s) => PROBLEMS.has(s.health)).length : 0;
  const agentProblems = S.state?.agents ? S.state.agents.filter((a) => a.installed && (a.problem || a.remote.state === 'error')).length : 0;
  const tab = (id, icon, label, badge) =>
    `<button class="tab ${S.tab === id ? 'on' : ''}" data-act="tab" data-tab="${id}" aria-current="${S.tab === id}">
      ${icon}<span>${label}</span>${badge ? `<span class="badge">${badge}</span>` : ''}</button>`;
  el.innerHTML = `<div class="tabs-inner">
    ${tab('sessions', ICON.pulse, tr('Sessions'), problems)}
    ${tab('agents', ICON.agents, tr('Agents'), agentProblems)}
    ${S.who?.admin ? tab('pc', ICON.pc, tr('Phone setup')) : ''}
    ${tab('settings', ICON.sliders, tr('Settings'))}
  </div>`;
}

function renderMain() {
  const el = $('#main');
  if (!paired()) {
    el.innerHTML = pairingHtml();
    return;
  }
  if (S.tab === 'settings') el.innerHTML = settingsHtml();
  else if (S.tab === 'pc') el.innerHTML = pcHtml();
  else if (S.tab === 'agents') el.innerHTML = agentsHtml();
  else el.innerHTML = sessionsHtml();
}

function sessionsHtml() {
  const st = S.state;
  if (!st) {
    return `<div class="boot">${S.conn === 'offline' ? tr('Can’t reach your PC yet.') : tr('Connecting to your PC…')}</div>${offlineBanner()}`;
  }
  const all = st.sessions;
  const problems = all.filter((s) => PROBLEMS.has(s.health));
  const counts = { all: all.length, attention: problems.length };
  if (S.filter === 'attention' && !counts.attention) S.filter = 'all';
  const filters = { all: () => true, attention: (s) => PROBLEMS.has(s.health) };
  const shown = all.filter(filters[S.filter] || filters.all);
  const chip = (id, label) =>
    counts[id] || id === 'all'
      ? `<button class="chip ${S.filter === id ? 'on' : ''}" data-act="filter" data-filter="${id}">${label}<span class="n">${counts[id]}</span></button>`
      : '';

  let banner = '';
  if (problems.length) {
    const byKind = ['rc-lost', 'dead']
      .map((h) => [h, problems.filter((s) => s.health === h).length])
      .filter(([, n]) => n)
      .map(([h, n]) => `${n} ${BANNER_TEXT[h]}`)
      .join(' · ');
    banner = T`<div class="banner bad"><div><b>${problems.length} session${problems.length > 1 ? 's need' : ' needs'} attention</b>
      <span class="muted">${esc(byKind)}</span></div></div>`;
  }
  if (st.agent.helper === 'fallback') {
    banner += T`<div class="banner info"><div><b>Running in slow mode</b><span class="muted">The process helper could not start on the PC, so updates are slower and some details are missing.</span></div></div>`;
  }

  const list = shown.length
    ? `<div class="list">${shown.map(cardHtml).join('')}</div>`
    : T`<div class="empty"><b>No sessions</b>${S.filter !== 'all' ? tr('Nothing matches this filter.') : onPhone() ? tr('Tap New conversation to work with an agent here. Sessions you start on the PC show up here too.') : tr('Tap New session to start an agent on the PC. Sessions you start there yourself show up here too.')}</div>`;
  const canStart = (st.agents || []).some((a) => a.installed || a.pending);
  const newBtn = !canStart
    ? ''
    : onPhone()
      ? T`<div class="new-row"><a class="btn primary grow" href="#new=agent">${ICON.plus} New conversation</a><button class="btn" data-act="new">In a terminal on the PC</button></div>`
      : T`<button class="btn primary block new-btn" data-act="new">${ICON.plus} New session</button>`;

  return `${offlineBanner()}${banner}${newBtn}
    ${counts.attention ? `<div class="chips">${chip('all', tr('All'))}${chip('attention', tr('Needs attention'))}</div>` : ''}
    ${list}
    ${appsHtml(st.apps, st.agent.host)}
    ${activityHtml(st.activity)}`;
}

function offlineBanner() {
  if (S.conn !== 'offline') return '';
  const since = S.lastOk ? T` Last update ${ago(S.lastOk, Date.now())}.` : '';
  return T`<div class="banner bad"><div><b>Can’t reach your PC</b><span class="muted">${since} The PC may be asleep or off, or Tailscale is off on the PC or on this phone. Retrying…</span></div></div>`;
}

/** Remote Control badge for running sessions (a lost connection already shows as the status). */
function rcChip(v) {
  if (!v.alive || v.health === 'rc-lost') return '';
  // Other agents: only how the session was started is known.
  if (!isClaude(v)) return v.rc.expected ? T`<span class="rc-chip rc-on">Remote on</span>` : '';
  if (v.rc.state === 'on') return T`<span class="rc-chip rc-on">Remote on</span>`;
  return v.rc.expected ? '' : T`<span class="rc-chip">No Remote Control</span>`;
}

function cardHtml(v) {
  const primary = primaryAction(v);
  const busy = S.busy.has(v.key);
  const link = v.alive && v.rc?.url && v.rc.state !== 'off' ? v.rc.url : '';
  const showDetail = PROBLEMS.has(v.health);
  const folder = v.folder && v.folder !== v.title ? `<span class="sep">·</span><span>${esc(v.folder)}</span>` : '';
  const btns = [];
  if (primary) {
    btns.push(
      `<button class="btn primary grow ${busy ? 'busy' : ''}" data-act="sa" data-key="${esc(v.key)}" data-action="${primary}">${busy ? tr('Working…') : esc(actionInfo(v, primary).label)}</button>`,
    );
  }
  const here = hereFirst(v, link) && (onPhone() || !primary);
  if (here) btns.push(`<button class="btn tinted grow ${busy ? 'busy' : ''}" data-act="take-over" data-key="${esc(v.key)}">${busy ? tr('Working…') : tr('Continue here')}</button>`);
  if (link && !here) btns.push(T`<a class="btn ${primary ? '' : 'tinted'} grow" href="${esc(link)}" target="_blank" rel="noopener">Open in ${esc(v.rc.app || 'Claude')} ${ICON.ext}</a>`);
  btns.push(
    btns.length
      ? T`<button class="btn more" data-act="open" data-key="${esc(v.key)}" aria-label="More actions">${ICON.more}</button>`
      : T`<button class="btn grow" data-act="open" data-key="${esc(v.key)}">Actions</button>`,
  );
  return `<article class="card h-${v.health} ${v.alive ? '' : 'ended'}">
    <button class="card-tap" data-act="open" data-key="${esc(v.key)}">
      <div class="status"><span class="pulse"></span>${esc(HEALTH[v.health])}<span class="when">${esc(ago(v.lastActivityAt || v.startedAt || v.healthSince))}</span></div>
      <div class="title">${esc(v.title)}</div>
      <div class="meta"><span>${esc(whereLabel(v))}</span>${folder}${rcChip(v)}</div>
      ${showDetail ? `<div class="detail">${esc(fromPC(v.detail))}</div>` : ''}
    </button>
    <div class="card-actions">${btns.join('')}</div>
  </article>`;
}

function appsHtml(apps, host) {
  if (!apps?.length) return '';
  const rows = apps
    .map((a) => {
      const busy = S.busy.has(`app:${a.id}`);
      const state = a.running ? tr('Running') : a.installed ? tr('Not running') : tr('Not installed');
      const btn = a.actions.length
        ? `<button class="btn small ${busy ? 'busy' : ''}" data-act="app" data-app="${a.id}">${busy ? tr('Working…') : a.running ? tr('Manage') : tr('Start')}</button>`
        : '';
      return `<div class="app-row"><span class="dot ${a.running ? 'on' : ''}"></span>
        <div class="name">${esc(a.name)}<small>${esc(state)}</small></div>${btn}</div>`;
    })
    .join('');
  return T`<div class="label">Apps on ${esc(host)}</div><div class="apps">${rows}</div>`;
}

function activityHtml(list) {
  if (!list?.length) return '';
  const rows = list
    .slice(0, 6)
    .map(
      (a) => `<div class="act-row"><span class="${a.ok ? 'ok' : 'fail'}">${a.ok ? '✓' : '✕'}</span><div>${esc(fromPC(a.message))}</div>
        <small>${esc(fromPC(a.action))} · ${esc(a.by === 'auto' ? tr('automatic') : a.by === 'PC' ? tr('PC') : a.by)} · ${esc(ago(a.at))}</small></div>`,
    )
    .join('');
  return T`<div class="label">Recent actions</div><div class="activity">${rows}</div>`;
}

// ---------------------------------------------------------------- sheets

function openSheet(sheet) {
  S.sheet = sheet;
  S.sheetId++;
  renderSheet();
}

function closeSheet() {
  if (!S.sheet) return;
  S.sheet = null;
  renderSheet();
}

function renderSheet() {
  const root = $('#sheet');
  if (!S.sheet) {
    root.innerHTML = '';
    S.renderedSheetId = -1;
    return;
  }
  const body = sheetBody(S.sheet);
  const existing = root.querySelector('.sheet-body');
  if (existing && S.renderedSheetId === S.sheetId) {
    const scroller = root.querySelector('.sheet');
    const top = scroller.scrollTop;
    existing.innerHTML = body;
    scroller.scrollTop = top;
    return;
  }
  root.innerHTML = `<div class="backdrop" data-act="close"></div>
    <div class="sheet" role="dialog" aria-modal="true"><div class="grabber"></div><div class="sheet-body">${body}</div></div>`;
  S.renderedSheetId = S.sheetId;
}

function sheetBody(sheet) {
  if (sheet.type === 'launch') return launchHtml();
  if (sheet.type === 'always') return alwaysHtml();
  if (sheet.type === 'result') {
    return T`<div class="confirm">
      <h2>${esc(sheet.title)}</h2><p>${esc(sheet.text)}</p>
      <div class="btns">
        ${sheet.link ? `<a class="btn block primary" href="${esc(sheet.link.url)}" target="_blank" rel="noopener" data-act="close-later">${esc(fromPC(sheet.link.label))} ${ICON.ext}</a>` : ''}
        <button class="btn block" data-act="close">Done</button>
      </div></div>`;
  }
  if (sheet.type === 'confirm') {
    return T`<div class="confirm">
      <h2>${esc(sheet.title)}</h2><p>${esc(sheet.text)}</p>
      <div class="btns">
        <button class="btn block ${sheet.danger ? 'danger' : 'primary'}" data-act="confirm">${esc(sheet.yes)}</button>
        <button class="btn block" data-act="close">Cancel</button>
      </div></div>`;
  }
  if (sheet.type === 'app') {
    const a = S.state?.apps.find((x) => x.id === sheet.id);
    if (!a) return T`<p>Not available.</p>`;
    const items = a.actions
      .map((act) => {
        const info = APP_ACTIONS[act](a);
        return `<button class="action-item ${info.danger ? 'danger' : ''}" data-act="aa" data-app="${a.id}" data-action="${act}"><b>${esc(info.label)}</b><span>${esc(info.desc)}</span></button>`;
      })
      .join('');
    return T`<div class="sheet-head"><div class="status"><span class="dot ${a.running ? 'on' : ''}"></span> ${a.running ? tr('Running') : tr('Not running')}</div>
      <button class="icon-btn" data-act="close" aria-label="Close">${ICON.close}</button></div>
      <h2>${esc(a.name)}</h2>
      <div class="action-list">${items}</div>`;
  }
  const v = S.state?.sessions.find((s) => s.key === sheet.key);
  if (!v) {
    return T`<div class="sheet-head"><div class="status">Session</div><button class="icon-btn" data-act="close" aria-label="Close">${ICON.close}</button></div>
      <p class="empty">This session is no longer listed.</p>`;
  }
  const busy = S.busy.has(v.key);
  const rcText = !isClaude(v)
    ? v.rc.expected
      ? T`On: continue it in ${v.rc.app || tr('the agent’s app')}`
      : tr('Off')
    : v.rc.state === 'on'
      ? tr('Connected')
      : v.rc.state === 'off'
        ? v.rc.expected ? tr('Not connected') : tr('Off')
        : v.rc.state === 'unknown' ? tr('Unknown (Claude no longer lists this session)') : tr('Session closed');
  const facts = [
    [tr('Status'), T`${HEALTH[v.health]} since ${clock(v.healthSince)}`],
    [tr('Where'), whereLabel(v)],
    v.cwd ? [tr('Folder'), `<span class="mono">${esc(v.cwd)}</span>`, true] : null,
    [tr('Remote Control'), v.rc.url ? T`${esc(rcText)} · <a href="${esc(v.rc.url)}" target="_blank" rel="noopener">link</a>` : esc(rcText), true],
    [tr('Last activity'), `${clock(v.lastActivityAt)} (${ago(v.lastActivityAt)})`.replace(' ()', '')],
    [tr('Started'), clock(v.startedAt)],
  ].filter(Boolean);
  const factsHtml = facts.map(([k, val, raw]) => `<div><dt>${esc(k)}</dt><dd>${raw ? val : esc(val)}</dd></div>`).join('');
  const primary = primaryAction(v);
  const items = [];
  const link = v.alive && v.rc?.url && v.rc.state !== 'off' ? v.rc.url : '';
  const here = hereFirst(v, link);
  const first = (on) => (on && !primary ? 'primary' : '');
  const hereItem = !canTakeOver(v)
    ? ''
    : `<button class="action-item ${first(here)} ${busy ? 'busy' : ''}" data-act="take-over" data-key="${esc(v.key)}"><b>${tr('Continue here')}</b><span>${v.conversationId ? tr('Go on with it in the workspace: it is one of its conversations.') : tr('Go on in the workspace with a copy of this conversation. The original stays as it is.')}</span></button>`;
  const linkItem = link ? T`<a class="action-item ${first(!here)}" href="${esc(link)}" target="_blank" rel="noopener"><b>Open in ${esc(v.rc.app || 'Claude')} ${ICON.ext}</b><span>Continue this session on your phone through remote control.</span></a>` : '';
  items.push(...(here ? [hereItem, linkItem] : [linkItem, hereItem]).filter(Boolean));
  if (v.cwd && may('files')) items.push(T`<a class="action-item" href="#files=${encodeURIComponent(v.cwd)}" data-act="close-later"><b>Files</b><span>Look at the files in its folder.</span></a>`);
  for (const act of v.actions) {
    const info = actionInfo(v, act);
    const cls = act === primary ? 'primary' : info.danger ? 'danger' : '';
    items.push(
      `<button class="action-item ${cls} ${busy ? 'busy' : ''}" data-act="sa" data-key="${esc(v.key)}" data-action="${act}"><b>${esc(info.label)}</b><span>${esc(info.desc)}</span></button>`,
    );
  }
  return T`<div class="sheet-head h-${v.health}"><div class="status"><span class="pulse"></span>${esc(HEALTH[v.health])}</div>
      <button class="icon-btn" data-act="close" aria-label="Close">${ICON.close}</button></div>
    <h2>${esc(v.title)}</h2>
    <div class="h-${v.health}"><div class="detail">${esc(fromPC(v.detail))}</div></div>
    <div class="action-list">${items.join('')}</div>
    ${S.who?.device && !may('files') && v.host === 'desktop' ? T`<p class="help">You can’t continue it from this phone yet. On the PC, turn on “See files, pages and conversations” for this phone: Monitor → Phone setup → Paired devices.</p>` : ''}
    <dl class="facts">${factsHtml}</dl>`;
}

// ---------------------------------------------------------------- agents

function agentsHtml() {
  const st = S.state;
  if (!st) return `<div class="boot">${S.conn === 'offline' ? tr('Can’t reach your PC yet.') : tr('Connecting to your PC…')}</div>${offlineBanner()}`;
  const agents = st.agents || [];
  const installed = agents.filter((a) => a.installed);
  const pending = agents.filter((a) => a.pending);
  const missing = agents.filter((a) => !a.installed && !a.pending);
  const checking = pending.length
    ? `<div class="apps">${pending.map((a) => T`<div class="app-row">${logo(a.id)}<div class="name">${esc(a.name)}<small>Checking…</small></div></div>`).join('')}</div>`
    : '';
  return T`${offlineBanner()}
    ${installed.length ? `<div class="list">${installed.map(agentCardHtml).join('')}</div>` : pending.length ? '' : T`<div class="empty"><b>No agent found</b>Install one of the agents below on the PC.</div>`}
    ${checking}
    ${missing.length ? T`<div class="label">Not installed</div><div class="apps">${missing.map(missingRowHtml).join('')}</div>` : ''}
    <p class="help" style="margin-top:18px">Each agent runs through its own program and your own subscription. Agent Monitor starts them and reads their status, but never reads or reuses their logins.</p>`;
}

function missingRowHtml(a) {
  return T`<div class="app-row">${logo(a.id)}<div class="name">${esc(a.name)}<small>${esc(a.vendor)}</small></div>
    <a class="btn small" href="${esc(a.installUrl)}" target="_blank" rel="noopener">How to install ${ICON.ext}</a></div>`;
}

function quotaHtml(q) {
  const level = q.usedPercent >= 90 ? 'hi' : q.usedPercent >= 70 ? 'mid' : '';
  return T`<div class="quota">
    <div class="q-top"><span>${esc(fromPC(q.label))}</span><span>${q.usedPercent}% used</span></div>
    <div class="bar" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${q.usedPercent}" aria-label="${esc(fromPC(q.label))}"><span class="${level}" style="width:${Math.max(2, q.usedPercent)}%"></span></div>
    ${q.resetsAt ? T`<small>Resets ${esc(clock(q.resetsAt))}</small>` : ''}</div>`;
}

function agentCardHtml(a) {
  const plan = a.signedIn === false ? T`<span class="pill bad">Not signed in</span>` : a.plan ? `<span class="pill">${esc(fromPC(a.plan))}</span>` : '';
  const r = a.remote;
  const remoteLabel = r.kind === 'phone-link' ? tr('Phone access') : r.kind === 'session' ? tr('Remote Control') : tr('Always-on remote control');
  const busy = (act) => S.busy.has(`agent:${a.id}:${act}`);
  const btns = onPhone()
    ? [T`<a class="btn small primary" href="#new=${a.id}">${ICON.plus} New conversation</a>`, T`<button class="btn small" data-act="new" data-agent="${a.id}">In a terminal on the PC</button>`]
    : [T`<button class="btn small primary" data-act="new" data-agent="${a.id}">${ICON.plus} New session</button>`];
  if (a.actions.includes('remote-on')) btns.push(`<button class="btn small ${busy('remote-on') ? 'busy' : ''}" data-act="ag" data-agent="${a.id}" data-action="remote-on">${busy('remote-on') ? tr('Working…') : a.id === 'claude' && r.state === 'on' ? tr('Turn on for a folder') : tr('Turn on')}</button>`);
  if (a.actions.includes('remote-off')) btns.push(`<button class="btn small ${busy('remote-off') ? 'busy' : ''}" data-act="ag" data-agent="${a.id}" data-action="remote-off">${busy('remote-off') ? tr('Working…') : tr('Turn off')}</button>`);
  if (a.actions.includes('phone-link')) btns.push(T`<button class="btn small tinted ${busy('phone-link') ? 'busy' : ''}" data-act="ag" data-agent="${a.id}" data-action="phone-link">Open on phone</button>`);
  const u = a.update || { state: 'idle' };
  if (u.state === 'running') btns.push(T`<button class="btn small busy" disabled>Updating…</button>`);
  else if (may('updates') && a.actions.includes('update')) btns.push(`<button class="btn small ${u.available ? 'tinted' : ''} ${busy('update') ? 'busy' : ''}" data-act="ag" data-agent="${a.id}" data-action="update">${u.available ? T`Update to ${esc(u.latest)}` : tr('Check for update')}</button>`);
  const recent = u.message && Date.now() - (u.at || 0) < 15 * 60_000;
  const updateNote =
    u.state === 'failed' && recent
      ? `<div class="detail warn-detail" role="status">${esc(fromPC(u.message))}</div>`
      : u.state !== 'idle' && recent
        ? `<small class="note" role="status">${esc(fromPC(u.message))}</small>`
        : u.available && !may('updates')
          ? T`<small class="note">Version ${esc(u.latest)} is available. Update it on the PC.</small>`
          : '';
  if (r.url && (r.state === 'on' || r.state === 'standby')) btns.push(T`<a class="btn small tinted" href="${esc(r.url)}" target="_blank" rel="noopener">Open ${esc(r.app || a.name)} ${ICON.ext}</a>`);
  const quota = a.quota.length ? `<div class="quotas">${a.quota.map(quotaHtml).join('')}</div>` : a.quotaNote ? T`<small class="note">Usage: ${esc(fromPC(a.quotaNote))}</small>` : '';
  return `<article class="agent-card" id="agent-${a.id}">
    <div class="agent-head">${logo(a.id)}<div class="grow"><b>${esc(a.name)}</b><small>${esc(a.vendor)}${a.version ? ` · ${esc(a.version)}` : ''}</small></div>${plan}</div>
    ${a.problem ? `<div class="detail warn-detail">${esc(fromPC(a.problem))}</div>` : ''}
    ${updateNote}
    <div class="remote-row"><span class="grow">${remoteLabel}</span><span class="state s-${esc(r.state)}">${esc(REMOTE_STATE[r.state] || r.state)}</span></div>
    ${r.detail ? `<small class="note">${esc(fromPC(r.detail))}</small>` : ''}
    ${quota}
    <div class="card-actions">${btns.join('')}</div>
  </article>`;
}

async function agentAction(id, action, { confirmed = false, force = false, cwd } = {}) {
  const a = S.state?.agents?.find((x) => x.id === id);
  if (!a) return;
  if (id === 'claude' && action === 'remote-on' && !confirmed) return openAlways();
  if ((action === 'remote-on' || action === 'remote-off') && !confirmed) {
    const on = action === 'remote-on';
    const where = a.remote.kind === 'phone-link' ? tr('your phone, through your tailnet') : a.remote.app ? T`the ${a.remote.app} app or site signed in to your account` : tr('your phone');
    const through = (S.state?.sessions || []).filter((s) => s.viaServer && s.busy).length;
    const stops = [
      tr('You can no longer start conversations on this PC from the Claude app. The ones that run through it stop, and are kept.'),
      through ? T`Still working: ${through}.` : '',
    ];
    return openSheet({
      type: 'confirm',
      title: on ? T`Turn on ${a.name} remote control?` : T`Turn off ${a.name} remote control?`,
      text: id === 'claude' ? stops.filter(Boolean).join(' ') : on ? T`${a.name} on this PC becomes reachable from ${where}. You can turn it off here at any time.` : a.remote.state === 'standby' ? tr('Codex stays reachable while the ChatGPT app is open on this PC, but not when that app is closed.') : T`You won’t reach ${a.name} from ${where} until it is on again.`,
      yes: on ? tr('Turn on') : tr('Turn off'),
      danger: !on,
      run: { kind: 'agent', id, action },
    });
  }
  closeSheet();
  const key = `agent:${id}:${action}`;
  S.busy.add(key);
  renderMain();
  try {
    const r = await api(`/api/agents/${id}/${action}`, { method: 'POST', body: { force: force || confirmed, cwd } });
    if (r.needsConfirm) {
      const update = action === 'update';
      return openSheet({ type: 'confirm', title: update ? T`Update ${a.name}?` : tr('Are you sure?'), text: fromPC(r.message), yes: update ? tr('Update') : tr('Continue'), danger: !update, run: { kind: 'agent', id, action, force: true } });
    }
    if (r.link) openSheet({ type: 'result', title: r.ok ? a.name : tr('Not done'), text: fromPC(r.message), link: r.link });
    else toast(fromPC(r.message), r.ok ? 'ok' : 'error');
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    S.busy.delete(key);
    renderMain();
  }
}

// ---------------------------------------------------------------- new session

/** Makes a folder by name, in the place the PC has for new ones. `S.newFolder`: the field is open. */
function newFolderHtml() {
  if (!may('folders')) return '';
  if (!S.place) return S.who?.admin ? '' : T`<p class="help">New folders can’t be made yet: choose on the PC where they go (Monitor → Phone setup → Paired devices).</p>`;
  if (!S.newFolder) return T`<button class="btn small newf" data-act="newf">${ICON.plus} New folder</button>`;
  return T`<div class="newf"><input id="newf-name" class="field" placeholder="Name of the new folder" aria-label="Name of the new folder" maxlength="80" autocomplete="off" spellcheck="false" value="${esc(S.newFolder.name)}">
    <div class="btns"><button class="btn small primary ${S.busy.has('newf') ? 'busy' : ''}" data-act="newf-go">Create</button><button class="btn small" data-act="newf-not">Cancel</button></div>
    <p class="help">It is made in ${esc(S.place)} on the PC.</p></div>`;
}

async function loadFolders() {
  S.newFolder = null;
  try {
    const [folders, place] = await Promise.all([api('/api/folders'), may('folders') ? api('/api/new-folder') : {}]);
    S.folders = folders;
    S.place = place.place || '';
  } catch (e) {
    S.folders = S.folders || [];
    toast(e.message, 'error');
  }
}

async function makeFolder() {
  const name = document.getElementById('newf-name')?.value.trim();
  if (!name || S.busy.has('newf')) return;
  S.newFolder.name = name;
  S.busy.add('newf');
  renderSheet();
  try {
    const made = await api('/api/new-folder', { method: 'POST', body: { name } });
    await loadFolders();
    if (!S.folders.some((f) => f.path === made.path)) S.folders = [{ path: made.path, name: made.name, trustedBy: [] }, ...S.folders];
    if (S.sheet?.type === 'always') {
      if (alwaysFolders().some((f) => f.path === made.path)) S.always.cwd = made.path;
      else toast(T`${made.name} is ready, but Claude Code asks on the PC first whether to trust it. Start a session there from the workspace instead.`, 'error');
    } else if (S.launch) Object.assign(S.launch, { cwd: made.path, custom: '' });
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    S.busy.delete('newf');
    if (S.sheet) renderSheet();
  }
}

async function openLaunch(agentId) {
  const agents = (S.state?.agents || []).filter((a) => a.installed);
  const pick = agents.find((a) => a.id === agentId) || agents.find((a) => a.id === S.launch?.agent) || agents[0];
  S.launch = { agent: pick?.id, cwd: S.launch?.cwd || '', custom: '', model: '', effort: '', remote: true };
  openSheet({ type: 'launch' });
  await loadFolders();
  if (!S.launch.cwd || !S.folders.some((f) => f.path === S.launch.cwd)) S.launch.cwd = defaultFolder(S.launch.agent);
  if (S.sheet?.type === 'launch') renderSheet();
}

/** Claude Code's always-on remote control runs in one folder, so that is asked first. */
async function openAlways() {
  S.always = { cwd: S.always?.cwd || '', custom: '' };
  openSheet({ type: 'always' });
  await loadFolders();
  if (!alwaysFolders().some((f) => f.path === S.always.cwd)) S.always.cwd = alwaysFolders()[0]?.path || '';
  if (S.sheet?.type === 'always') renderSheet();
}

/** Only where Claude Code won't stop to ask whether it may trust the folder. */
function alwaysFolders() {
  return (S.folders || []).filter((f) => f.trustedBy.includes('claude'));
}

function alwaysHtml() {
  const L = S.always;
  const name = AGENT.claude;
  const folders = S.folders === null ? null : alwaysFolders();
  const field =
    folders === null
      ? T`<div class="row"><div class="grow muted">Loading folders…</div></div>`
      : folders.length
        ? T`<select id="o-folder" class="field" data-act="o-folder" aria-label="Folder" ${L.custom ? 'disabled' : ''}>${folderOptions(folders, L.cwd)}</select>`
        : T`<p class="help">Claude Code doesn’t know a folder on this PC yet. Open it in one first.</p>`;
  const custom = S.who?.admin
    ? T`<input id="o-path" class="field" data-act="o-path" aria-label="Folder" placeholder="Or type a folder on this PC, e.g. D:\\project" value="${esc(L.custom)}" autocomplete="off" spellcheck="false">`
    : '';
  const asleep = S.state?.agent.settings?.keepAwake === 'off' ? T`<p class="help">Your phone can’t reach the PC while it sleeps. Settings has “Keep the PC awake”.</p>` : '';
  return T`<div class="sheet-head"><div class="status">On ${esc(S.state?.agent.host || tr('the PC'))}</div><button class="icon-btn" data-act="close" aria-label="Close">${ICON.close}</button></div>
    <h2>Turn on ${esc(name)} remote control</h2>
    <p class="help">${esc(name)} keeps running in this folder on the PC. Start and continue conversations there in the Claude app or on claude.ai, signed in to your account.</p>
    <div class="label">Folder</div>${field}${custom}${newFolderHtml()}
    <button class="btn primary block go" data-act="always-go" ${L.custom.trim() || L.cwd ? '' : 'disabled'}>Turn on</button>
    <p class="help">It stays on until you turn it off here. After a restart of the PC, it comes back when Agent Monitor runs again.</p>
    ${onPhone() ? T`<p class="help">This is only for the Claude app. In Agent Monitor you start and continue conversations without it.</p>` : ''}${asleep}`;
}

function folderOptions(folders, chosenPath) {
  return folders.map((f) => `<option value="${esc(f.path)}" ${f.path === chosenPath ? 'selected' : ''}>${esc(f.name)} — ${esc(f.path)}</option>`).join('');
}

/** The most recent folder this agent trusts, else the most recent one. */
function defaultFolder(agentId) {
  const list = S.folders || [];
  return (list.find((f) => f.trustedBy.includes(agentId)) || list[0])?.path || '';
}

function launchHtml() {
  const L = S.launch;
  const all = S.state?.agents || [];
  const agents = all.filter((a) => a.installed);
  const head = T`<div class="sheet-head"><div class="status">On ${esc(S.state?.agent.host || tr('the PC'))}</div><button class="icon-btn" data-act="close" aria-label="Close">${ICON.close}</button></div><h2>New session</h2>`;
  if (!agents.length && all.some((a) => a.pending)) return T`${head}<p class="empty">Checking the agents on the PC…</p>`;
  if (!L || !agents.length) return T`${head}<p class="empty">No agent is installed on the PC.</p>`;
  const a = agents.find((x) => x.id === L.agent) || agents[0];
  const picks = agents
    .map((x) => `<button class="pick ${x.id === a.id ? 'on' : ''}" data-act="l-agent" data-agent="${x.id}" aria-pressed="${x.id === a.id}">${logo(x.id)}<span>${esc(x.name)}</span></button>`)
    .join('');

  let folderField;
  if (S.folders === null) folderField = T`<div class="row"><div class="grow muted">Loading folders…</div></div>`;
  else {
    const opts = folderOptions(S.folders, L.cwd);
    folderField = S.folders.length
      ? T`<select id="l-folder" class="field" data-act="l-folder" aria-label="Folder" ${L.custom ? 'disabled' : ''}>${opts}</select>`
      : T`<p class="help">No folders yet. ${S.who?.admin ? tr('Type one below.') : may('folders') ? tr('Make one below.') : tr('Start a session from the PC first, or open the folder once with any agent.')}</p>`;
  }
  const custom = S.who?.admin
    ? T`<input id="l-path" class="field" data-act="l-path" placeholder="Or type a folder on this PC, e.g. D:\\project" value="${esc(L.custom)}" autocomplete="off" spellcheck="false">`
    : '';
  const cwd = L.custom.trim() || L.cwd;
  const folder = (S.folders || []).find((f) => f.path.toLowerCase() === cwd.toLowerCase());
  // opencode has no trust prompt.
  const trustNote = cwd && a.id !== 'opencode' && (!folder || !folder.trustedBy.includes(a.id)) ? T`<p class="help">The first time, ${esc(a.name)} asks in the terminal on the PC whether to trust this folder. Answer it there once.</p>` : '';

  const models = a.launchModels && a.models.length
    ? T`<div class="label">Model</div><select id="l-model" class="field" data-act="l-model" aria-label="Model"><option value="">Default</option>${a.models
        .map((m) => `<option value="${esc(m.id)}" ${m.id === L.model ? 'selected' : ''}>${esc(fromPC(m.label))}</option>`)
        .join('')}</select>`
    : '';
  const levels = models ? levelsOf(a.models, L.model).efforts : [];
  const effort = levels.length
    ? T`<div class="label">Thinking level</div><select id="l-effort" class="field" data-act="l-effort" aria-label="Thinking level"><option value="">Default</option>${levels
        .map((e) => `<option value="${esc(e)}" ${e === L.effort ? 'selected' : ''}>${esc(levelName(e))}</option>`)
        .join('')}</select>`
    : '';

  let remote;
  if (a.id === 'claude' || a.id === 'antigravity') {
    remote = T`<div class="group"><div class="row"><div class="grow">Remote control<small>Continue it in ${esc(a.remote.app || tr('its app'))} on your phone.</small></div>
      <label class="toggle"><input type="checkbox" data-act="l-remote" ${L.remote ? 'checked' : ''}><span></span><span class="sr">Remote control</span></label></div></div>`;
  } else if (a.id === 'codex') {
    remote = a.remote.state === 'on'
      ? T`<p class="help">Codex remote control is on: continue it in the ChatGPT app.</p>`
      : a.remote.state === 'standby'
        ? T`<p class="help">The ChatGPT app has Codex’s connection to the phone, so this session runs on the PC only. To use Codex on the phone, start it in the ChatGPT app.</p>`
      : T`<p class="help">Codex remote control is off, so this session runs on the PC only. ${a.actions.includes('remote-on') ? tr('Turn it on in the Agents tab.') : tr('See the Agents tab.')}</p>`;
  } else {
    remote = a.remote.state === 'on' ? T`<p class="help">Open it on your phone from the Agents tab.</p>` : T`<p class="help">Phone access for opencode is off. See the Agents tab.</p>`;
  }
  const busy = S.busy.has('launch');
  return T`${head}
    <div class="label">Agent</div><div class="picks">${picks}</div>
    <div class="label">Folder</div>${folderField}${custom}${newFolderHtml()}${trustNote}
    ${models}${effort}
    <div class="label">Remote</div>${remote}
    <button class="btn primary block go ${busy ? 'busy' : ''}" data-act="launch-go" ${cwd ? '' : 'disabled'}>${busy ? tr('Starting…') : T`Start ${esc(a.name)}`}</button>
    <p class="help">It opens in a new Windows Terminal tab on the PC.</p>`;
}

async function launchGo() {
  const L = S.launch;
  if (!L) return;
  const cwd = L.custom.trim() || L.cwd;
  const a = S.state?.agents?.find((x) => x.id === L.agent);
  S.busy.add('launch');
  renderSheet();
  try {
    const r = await api('/api/launch', { method: 'POST', body: { agent: L.agent, cwd, model: L.model || undefined, effort: L.effort || undefined, remote: !!L.remote } });
    if (!r.ok) {
      toast(fromPC(r.message), 'error');
      return;
    }
    S.launch.custom = '';
    if (r.link) openSheet({ type: 'result', title: T`${a?.name || tr('Agent')} started`, text: fromPC(r.message), link: r.link });
    else {
      closeSheet();
      toast(fromPC(r.message));
    }
    if (S.tab !== 'sessions') {
      S.tab = 'sessions';
      render();
    }
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    S.busy.delete('launch');
    if (S.sheet?.type === 'launch') renderSheet();
  }
}

// ---------------------------------------------------------------- settings

/** What a phone can be allowed on the PC, one by one. */
const RIGHTS = [
  ['folders', tr('Make new folders'), tr('To start a project from the phone. Only by name, in the place below.')],
  ['updates', tr('Update programs'), tr('Agent Monitor and the agents, after a confirmation on the phone.')],
  ['files', tr('See files, pages and conversations'), tr('Files in the folders this PC knows (read-only, without those that hold keys), web pages running in them, and the conversations of the agents’ own apps, to continue them. Pages get an address on port 8444 in your tailnet.')],
];

function rightsHtml(d) {
  if (d.kind === 'desktop') return '';
  return RIGHTS.map(([id, label, help]) => `<div class="row sub"><div class="grow">${label}<small>${help}</small></div>
    <label class="toggle"><input type="checkbox" data-act="pc-right" data-id="${esc(d.id)}" data-right="${id}" ${d[id] ? 'checked' : ''}><span></span><span class="sr">${esc(d.name)}: ${label}</span></label></div>`).join('');
}

/** Where a phone makes new folders. Shown once one may. */
function placeHtml() {
  if (!(S.devices || []).some((d) => d.kind !== 'desktop' && d.folders)) return '';
  const chosen = S.state?.agent.settings?.newFoldersIn || '';
  return T`<form class="row" id="place-form"><div class="grow">New folders go in<small>${chosen ? tr('Leave it empty to use the place where most of your folders are.') : S.place ? T`Now ${esc(S.place)}, where most of your folders are.` : tr('Type a folder, or a drive like D:\\.')}</small>
    <input id="place" class="field inset" aria-label="New folders go in" placeholder="${esc(S.place || 'D:\\')}" value="${esc(S.placeText ?? chosen)}" autocomplete="off" spellcheck="false"></div>
    <button class="btn small" type="submit">Save</button></form>`;
}

function settingsHtml() {
  const st = S.state;
  const settings = st?.agent.settings;
  const device = S.who?.device;
  let notify;
  if (S.who?.admin) {
    notify = T`<div class="row"><div class="grow">Phone notifications are set up on the phone, in its Settings tab.<small>On this PC, problems also pop up from the tray icon.</small></div></div>
      <div class="row"><button class="btn small" data-act="push-test-all">Send a test to all phones</button></div>`;
  } else if (!pushSupported()) {
    notify = `<div class="row"><div class="grow">${
      isIOS && !isStandalone
        ? T`Add this app to your Home Screen first (tap ${ICON.share} then <b>Add to Home Screen</b>), then open it from there to turn on notifications.`
        : tr('This browser can’t receive notifications. On iPhone, open the app from your Home Screen (iOS 16.4 or later).')
    }</div></div>`;
  } else if (!device?.push) {
    notify = T`<div class="row"><div class="grow">Get an alert when Remote Control drops or a session stops unexpectedly.</div></div>
      <div class="row"><button class="btn primary block" data-act="push-on">Turn on notifications</button></div>`;
  } else {
    const p = device.prefs || {};
    const toggle = (id, label, help) => `<div class="row"><div class="grow">${label}<small>${help}</small></div>
      <label class="toggle"><input type="checkbox" data-act="pref" data-pref="${id}" ${p[id] ?? true ? 'checked' : ''}><span></span><span class="sr">${label}</span></label></div>`;
    notify = T`${toggle('problems', tr('Problems'), tr('Remote Control lost, or a session stopped unexpectedly'))}
      ${toggle('system', tr('PC status'), tr('The PC woke up or came back online'))}
      ${toggle('workspace', tr('Workspace'), tr('An agent needs an answer, a long reply is done, or a plan limit was reached'))}
      ${device.hosts ? toggle('hosts', tr('Other computers'), tr('An agent on a computer paired with this PC needs an answer or is done. Turn it off if this phone is paired with that computer too')) : ''}
      <div class="row"><button class="btn small" data-act="push-test">Send a test</button><span class="grow"></span><button class="btn small danger" data-act="push-off">Turn off</button></div>`;
  }

  const awake = settings?.keepAwake ?? 'off';
  const seg = (id, label) => `<button class="${awake === id ? 'on' : ''}" data-act="awake" data-mode="${id}">${label}</button>`;
  // Only the PC can change this, and only the installed copy has it.
  const signIn =
    S.who?.admin && S.signIn?.available
      ? T`<div class="row"><div class="grow">Start when you sign in<small>Start Agent Monitor in the background each time you sign in to Windows. When this is off, open it from the Start menu.</small></div>
          <label class="toggle"><input type="checkbox" data-act="signin" ${S.signIn.on ? 'checked' : ''}><span></span><span class="sr">Start when you sign in</span></label></div>`
      : '';

  const startTs =
    S.who?.admin && S.tailscale && settings
      ? T`<div class="row"><div class="grow">Start Tailscale too<small>When Agent Monitor starts and Tailscale is off, open it, so your phone can reach this PC. Together with “Start when you sign in”, also after a restart.</small></div>
          <label class="toggle"><input type="checkbox" data-act="start-tailscale" ${settings.startTailscale ? 'checked' : ''}><span></span><span class="sr">Start Tailscale too</span></label></div>`
      : '';

  const pcGroup = settings
    ? T`<div class="label">On the PC</div>
      <div class="group">
        ${signIn}
        ${startTs}
        <div class="row"><div class="grow">Keep the PC awake<small>${st.agent.awake ? tr('Active now: the PC won’t sleep on its own.') : tr('Stops Windows from sleeping by itself, so sessions stay reachable.')}</small></div></div>
        <div class="segmented">${seg('off', tr('Off'))}${seg('while-working', tr('While working'))}${seg('always', tr('Always'))}</div>
        <div class="row"><div class="grow">Auto-reconnect<small>When a terminal session loses Remote Control and is idle, reopen it with Remote Control after 2 minutes (at most 3 times an hour).</small></div>
          <label class="toggle"><input type="checkbox" data-act="auto" ${settings.autoReconnect ? 'checked' : ''}><span></span><span class="sr">Auto-reconnect</span></label></div>
      </div>
      <p class="help">“Always” or “While working” keeps the PC on but lets the screen turn off. Closing the lid or choosing Sleep still puts it to sleep.</p>`
    : '';

  const phoneGroup = device
    ? T`<div class="label">This phone</div>
      <div class="group">
        <div class="row"><div class="grow">${esc(device.name)}<small>Paired ${esc(clock(device.createdAt))}</small></div></div>
        <div class="row"><div class="grow">Also allowed on the PC<small>${esc(RIGHTS.filter(([id]) => device[id]).map(([, label]) => label).join(' · ') || tr('Nothing yet. Turn it on there: Monitor → Phone setup → Paired devices.'))}</small></div></div>
        ${device.updates ? T`<div class="row"><div class="grow">Updates for Agent Monitor</div><a class="btn small" href="#settings">Open</a></div>` : ''}
        <div class="row"><button class="btn small danger" data-act="unpair">Unpair this phone</button></div>
      </div>`
    : '';

  const language = Object.entries({ auto: tr('Match system'), ...LANGUAGES }).map(([id, label]) => `<button class="${chosen === id ? 'on' : ''}" data-act="language" data-lang="${id}">${label}</button>`).join('');
  return T`<div class="label">Notifications</div><div class="group">${notify}</div>
    <div class="label">Language</div><div class="group"><div class="segmented">${language}</div></div>
    ${pcGroup}${phoneGroup}
    <p class="help" style="margin-top:22px">Agent Monitor ${esc(st?.agent.version || S.who?.version || '')} on ${esc(st?.agent.host || S.who?.host || '')}${
      st?.agent.publicUrl ? ` · ${esc(st.agent.publicUrl)}` : ''
    }</p>`;
}

function pushSupported() {
  if (nativeApp) return true;
  return window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}

async function pushOn() {
  if (!pushSupported()) return toast(tr('Notifications aren’t available here.'), 'error');
  if (nativeApp) {
    const allowed = nativeApp.mayNotify(); // yes, no, or asking: then agentmonitor:may-notify follows if the answer is yes
    if (allowed === 'no') toast(tr('Notifications are blocked. Allow them in Android Settings → Apps → Agent Monitor.'), 'error');
    if (allowed !== 'yes') return;
    try {
      S.who.device = await api('/api/push/subscribe', { method: 'POST', body: { app: true } });
      nativeApp.listen(S.token);
      toast(tr('Notifications are on.'));
    } catch (e) {
      toast(e.message, 'error');
    }
    return render();
  }
  // iOS only shows the permission prompt when it's requested straight from a tap.
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') {
    return toast(tr('Notifications are blocked. Allow them in iPhone Settings → Notifications → Agents.'), 'error');
  }
  try {
    const reg = await navigator.serviceWorker.ready;
    const { publicKey } = await api('/api/push/key');
    let sub = await reg.pushManager.getSubscription();
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(publicKey) });
    S.who.device = await api('/api/push/subscribe', { method: 'POST', body: { subscription: sub.toJSON() } });
    toast(tr('Notifications are on.'));
  } catch (e) {
    toast(T`Couldn’t turn on notifications: ${e.message}`, 'error');
  }
  renderMain();
}

async function pushOff() {
  nativeApp?.stop();
  try {
    const reg = nativeApp ? null : await navigator.serviceWorker.ready;
    const sub = await reg?.pushManager.getSubscription();
    if (sub) await sub.unsubscribe();
  } catch {
    /* the server side is what matters */
  }
  try {
    S.who.device = await api('/api/push/unsubscribe', { method: 'POST' });
    toast(tr('Notifications are off.'));
  } catch (e) {
    toast(e.message, 'error');
  }
  renderMain();
}

async function saveSettings(patch) {
  try {
    const settings = await api('/api/settings', { method: 'PATCH', body: patch });
    if (S.state) S.state.agent.settings = settings;
    toast(tr('Saved.'));
  } catch (e) {
    toast(e.message, 'error');
  }
  renderMain();
}

// Read again each time Settings opens: Windows' own Startup apps page can change it too.
async function loadSignIn() {
  if (!S.who?.admin) return;
  const get = (path) => api(path).catch(() => undefined);
  const [signIn, ts] = await Promise.all([get('/api/admin/start-at-sign-in'), get('/api/admin/tailscale')]);
  S.signIn = signIn;
  S.tailscale = !!ts?.installed;
  if (S.tab === 'settings') renderMain();
}

async function saveSignIn(on) {
  try {
    S.signIn = await api('/api/admin/start-at-sign-in', { method: 'POST', body: { on } });
    toast(tr('Saved.'));
  } catch (e) {
    toast(e.message, 'error');
  }
  renderMain();
}

// ---------------------------------------------------------------- PC setup (dashboard only)

function pcHtml() {
  const p = S.pc;
  if (!p) return T`<div class="boot">Loading…</div>`;
  const ts = p.tailscale || {};
  const mark = (ok) => `<span class="mark ${ok ? 'ok' : 'no'}">${ok ? '✓' : '!'}</span>`;
  const line = (ok, text, help = '') => `<div class="row status-line">${mark(ok)}<div class="grow">${text}${help ? `<small>${help}</small>` : ''}</div></div>`;
  let tsRows = line(ts.installed, ts.installed ? tr('Tailscale is installed') : tr('Install Tailscale on this PC'), ts.installed ? '' : T`Download it from <a href="https://tailscale.com/download" target="_blank" rel="noopener">tailscale.com/download</a> and sign in.`);
  if (ts.installed) {
    const off = {
      login: [tr('Sign in to Tailscale'), tr('Open Tailscale, then sign in with its icon next to the clock.'), tr('Open Tailscale')],
      approval: [tr('This PC is not approved yet'), tr('Approve it in the Tailscale admin console.'), ''],
    }[ts.needs] || [tr('Tailscale is off'), tr('Your phone and other computers can’t reach this PC until it is on.'), tr('Start Tailscale')];
    tsRows += line(ts.running, ts.running ? T`Signed in as ${esc(ts.dnsName || tr('this PC'))}` : off[0], ts.running ? '' : off[1]);
    if (!ts.running && off[2]) tsRows += `<div class="row"><button class="btn primary block ${S.tsStarting ? 'busy' : ''}" data-act="pc-tailscale">${S.tsStarting ? tr('Starting Tailscale…') : off[2]}</button></div>`;
  }
  if (ts.running) {
    tsRows += ts.serving
      ? line(true, T`Phone address is on: <b>${esc(ts.url)}</b>`, tr('Only devices signed in to your Tailscale account can open it.'))
      : T`${line(false, tr('Phone address is off'), tr('Makes the app reachable at an https address inside your tailnet (not the public internet).'))}
         <div class="row"><button class="btn primary block" data-act="pc-serve">Turn on phone address</button></div>`;
  }
  const expiresIn = Math.max(0, Math.round((p.expiresAt - Date.now()) / 1000));
  const code = `${p.code.slice(0, 3)} ${p.code.slice(3)}`;
  const pairBlock = p.link
    ? T`<div class="pc-code"><div class="qr" aria-label="QR code">${p.qrSvg}</div>
        <div class="code-big">${code}</div><small class="help" id="pc-exp">Expires in ${Math.floor(expiresIn / 60)}:${String(expiresIn % 60).padStart(2, '0')}</small>
        <div style="margin-top:10px"><button class="btn small" data-act="pc-code">New code</button></div></div>`
    : T`<div class="row"><div class="grow">The QR code appears once the phone address is on.<small>Code for later: <b>${code}</b></small></div></div>`;
  const devices = (S.devices || [])
    .map(
      (d) => T`<div class="row"><div class="grow">${esc(d.name)}<small>${d.kind === 'desktop' ? tr('Computer · ') : ''}Paired ${esc(clock(d.createdAt))} · last seen ${esc(ago(d.lastSeenAt, Date.now()))}${d.push ? tr(' · notifications on') : ''}</small></div>
        <button class="btn small danger" data-act="pc-remove" data-id="${esc(d.id)}">Remove</button></div>${rightsHtml(d)}`,
    )
    .join('');
  return T`<div class="label">1 · Phone address</div><div class="group">${tsRows}</div>
    <p class="help">Install Tailscale on the iPhone too and sign in with the same account.</p>
    <div class="label">2 · Pair the iPhone</div><div class="group">${pairBlock}</div>
    <ol class="steps">
      <li>Scan the QR code with the iPhone camera. It opens in Safari.</li>
      <li>Tap ${ICON.share} and choose <b>Add to Home Screen</b>.</li>
      <li>Open <b>Agents</b> from the Home Screen and enter the code.</li>
      <li>In the app’s Settings tab, turn on notifications.</li>
    </ol>
    <div class="label">Paired devices</div>
    <div class="group">${devices || T`<div class="row"><div class="grow">No device is paired yet. Computers are added in Workspace → Computers.</div></div>`}${placeHtml()}
      ${S.devices?.length ? T`<div class="row"><button class="btn small" data-act="push-test-all">Send a test notification</button></div>` : ''}</div>`;
}

async function loadPc(renew = false) {
  try {
    const [pc, devices, folder] = await Promise.all([api('/api/admin/pairing', { method: renew ? 'POST' : 'GET' }), api('/api/admin/devices'), api('/api/new-folder').catch(() => ({}))]);
    S.pc = pc;
    S.place = folder.place || '';
    S.devices = devices;
  } catch (e) {
    toast(e.message, 'error');
  }
  if (S.tab === 'pc') renderMain();
}

setInterval(() => {
  if (S.tab !== 'pc' || !S.pc) return;
  const left = Math.max(0, Math.round((S.pc.expiresAt - Date.now()) / 1000));
  if (left === 0) return loadPc();
  const el = $('#pc-exp');
  if (el) el.textContent = T`Expires in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
}, 1000);

// ---------------------------------------------------------------- pairing (phone)

function pairingHtml() {
  const code = S.pairCode ? `${S.pairCode.slice(0, 3)} ${S.pairCode.slice(3)}` : '';
  if (isIOS && !isStandalone && !S.pairHere) {
    return T`<div class="pair">
      <img src="/icons/apple-touch-icon.png" alt="">
      <h1>Agent Monitor</h1>
      <p>Add this app to your Home Screen first. Notifications only work from there.</p>
      <ol class="steps">
        <li>Tap the Share button ${ICON.share} at the bottom of Safari.</li>
        <li>Choose <b>Add to Home Screen</b>, then <b>Add</b>.</li>
        <li>Open <b>Agents</b> from your Home Screen and enter the code from your PC.</li>
      </ol>
      ${code ? T`<p>Your pairing code</p><div class="code-big">${code}</div><p class="help">Valid for 15 minutes. You'll type it in the app.</p>` : ''}
      <button class="link-btn" data-act="pair-here">Use it in Safari instead</button>
    </div>`;
  }
  return T`<div class="pair">
    <img src="/icons/apple-touch-icon.png" alt="">
    <h1>Pair with your PC</h1>
    <p>On the PC, click the Agent Monitor tray icon and choose <b>Pair a phone</b> to see the 6-digit code.</p>
    <form id="pair-form" autocomplete="off">
      <label for="pair-code">Pairing code</label>
      <input id="pair-code" class="code" inputmode="numeric" autocomplete="one-time-code" maxlength="7" placeholder="000 000" value="${esc(code)}" required>
      <label for="pair-name">Name for this phone</label>
      <input id="pair-name" maxlength="40" value="${isIOS ? 'iPhone' : isAndroid ? 'Android' : tr('Phone')}">
      <button class="btn primary block" type="submit">Pair</button>
      <p class="error" id="pair-error"></p>
    </form>
    ${isAndroid && !nativeApp && S.apk ? T`<div class="pair-app"><p>There is an Android app too. Install it from this PC, then open this page in it.</p>
      <div class="row"><a class="btn small" href="/agent-monitor.apk" download>${tr('Get the app')}</a><a class="btn small tinted" href="${esc(appLink())}">${tr('Open in the app')}</a></div></div>` : ''}
  </div>`;
}

/** Hands the address and the pairing code to the installed Android app. */
function appLink() {
  return `agentmonitor://open?url=${encodeURIComponent(`${location.origin}/${S.pairCode ? `#pair=${S.pairCode}` : ''}`)}`;
}

/** The PC has the Android app only in builds that were made with it. */
async function findApk() {
  if (!isAndroid || nativeApp || paired()) return;
  S.apk = await fetch('/agent-monitor.apk', { method: 'HEAD' }).then((r) => r.ok, () => false);
  if (S.apk) render();
}

async function submitPair(form) {
  const code = form.querySelector('#pair-code').value.replace(/\D/g, '');
  const name = form.querySelector('#pair-name').value.trim() || tr('Phone');
  const errorEl = form.querySelector('#pair-error');
  const button = form.querySelector('button[type=submit]');
  if (code.length !== 6) {
    errorEl.textContent = tr('Enter the 6-digit code shown on the PC.');
    return;
  }
  button.classList.add('busy');
  errorEl.textContent = '';
  try {
    const res = await fetch('/api/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, name }) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(fromPC(data.error) || tr('Pairing failed.'));
    S.token = data.token;
    storeSet(TOKEN_KEY, data.token);
    S.pairCode = '';
    await start();
    toast(tr('Paired. Turn on notifications in Settings.'));
    dispatchEvent(new CustomEvent('agentmonitor:paired'));
  } catch (e) {
    errorEl.textContent = e.message === 'Failed to fetch' ? tr('Can’t reach the PC. Is Tailscale on?') : e.message;
  } finally {
    button.classList.remove('busy');
  }
}

function unpaired(message) {
  if (stream) stream.abort();
  nativeApp?.stop();
  S.token = null;
  S.who = null;
  S.state = null;
  storeSet(TOKEN_KEY, null);
  storeSet(STATE_KEY, null);
  render();
  if (message) toast(message, 'error');
  dispatchEvent(new CustomEvent('agentmonitor:unpaired'));
}

// ---------------------------------------------------------------- events

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  if (!el || el.tagName === 'INPUT' || el.tagName === 'SELECT') return;
  const d = el.dataset;
  switch (d.act) {
    case 'tab':
      S.tab = d.tab;
      closeSheet();
      if (S.tab === 'pc') loadPc();
      if (S.tab === 'settings') loadSignIn();
      scrollTo(0, 0);
      render();
      break;
    case 'filter':
      S.filter = d.filter;
      renderMain();
      break;
    case 'new':
      openLaunch(d.agent);
      break;
    case 'l-agent':
      S.launch.agent = d.agent;
      S.launch.model = S.launch.effort = '';
      if (!S.launch.custom && !(S.folders || []).find((f) => f.path === S.launch.cwd && f.trustedBy.includes(d.agent))) {
        S.launch.cwd = defaultFolder(d.agent) || S.launch.cwd;
      }
      renderSheet();
      break;
    case 'launch-go':
      launchGo();
      break;
    case 'ag':
      agentAction(d.agent, d.action);
      break;
    case 'newf':
    case 'newf-not':
      S.newFolder = d.act === 'newf' ? { name: '' } : null;
      renderSheet();
      document.getElementById('newf-name')?.focus();
      break;
    case 'newf-go':
      makeFolder();
      break;
    case 'take-over':
      takeOver(d.key);
      break;
    case 'always-go':
      agentAction('claude', 'remote-on', { confirmed: true, cwd: S.always.custom.trim() || S.always.cwd });
      break;
    case 'close-later':
      // The link opens in a new tab; close the sheet behind it.
      setTimeout(closeSheet, 300);
      break;
    case 'refresh':
      retryDelay = 1000;
      connect();
      if (S.tab === 'agents') {
        api('/api/agents/refresh', { method: 'POST' })
          .then(() => toast(tr('Checked the agents again.')))
          .catch((err) => toast(err.message, 'error'));
      }
      if (S.tab === 'pc') loadPc();
      if (S.tab === 'settings') loadSignIn();
      break;
    case 'open':
      openSheet({ type: 'session', key: d.key });
      break;
    case 'close':
      closeSheet();
      break;
    case 'sa':
      sessionAction(d.key, d.action);
      break;
    case 'app':
      openSheet({ type: 'app', id: d.app });
      break;
    case 'aa':
      appAction(d.app, d.action);
      break;
    case 'confirm': {
      const run = S.sheet?.run;
      if (!run) return closeSheet();
      if (run.kind === 'session') sessionAction(run.key, run.action, { confirmed: true, force: !!run.force });
      else if (run.kind === 'take-over') takeOver(run.key, true);
      else if (run.kind === 'agent') agentAction(run.id, run.action, { confirmed: true, force: !!run.force });
      else appAction(run.id, run.action, { confirmed: true, force: !!run.force });
      break;
    }
    case 'push-on':
      pushOn();
      break;
    case 'push-off':
      pushOff();
      break;
    case 'push-test':
    case 'push-test-all':
      api('/api/push/test', { method: 'POST' })
        .then((r) => toast(r.sent ? tr('Test sent. It should arrive in a few seconds.') : tr('The test could not be delivered.'), r.sent ? 'ok' : 'error'))
        .catch((err) => toast(err.message, 'error'));
      break;
    case 'awake':
      saveSettings({ keepAwake: d.mode });
      break;
    case 'language':
      choose(d.lang);
      break;
    case 'unpair':
      if (confirm(tr('Unpair this phone? You will need a new code from the PC to pair again.'))) {
        api('/api/device/unpair', { method: 'POST' }).finally(() => unpaired());
      }
      break;
    case 'pair-here':
      S.pairHere = true;
      renderMain();
      break;
    case 'pc-code':
      loadPc(true);
      break;
    case 'pc-tailscale':
      if (S.tsStarting) break;
      S.tsStarting = true;
      renderMain();
      api('/api/admin/tailscale/start', { method: 'POST' })
        .then((r) => toast(fromPC(r.message), r.ok ? 'ok' : 'error'))
        .catch((err) => toast(err.message, 'error'))
        .finally(() => {
          S.tsStarting = false;
          loadPc();
        });
      break;
    case 'pc-serve':
      el.classList.add('busy');
      api('/api/admin/tailscale/serve', { method: 'POST' })
        .then((r) => toast(fromPC(r.message), r.ok ? 'ok' : 'error'))
        .catch((err) => toast(err.message, 'error'))
        .finally(() => loadPc());
      break;
    case 'pc-remove':
      if (confirm(tr('Remove this phone? It stops receiving updates and notifications.'))) {
        api(`/api/admin/devices/${encodeURIComponent(d.id)}`, { method: 'DELETE' })
          .then(() => loadPc())
          .catch((err) => toast(err.message, 'error'));
      }
      break;
  }
});

document.addEventListener('change', (e) => {
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const d = el.dataset;
  if (d.act === 'pref') {
    api('/api/push/prefs', { method: 'PATCH', body: { prefs: { [d.pref]: el.checked } } })
      .then((device) => {
        S.who.device = device;
      })
      .catch((err) => toast(err.message, 'error'));
  } else if (d.act === 'pc-right') {
    api(`/api/admin/devices/${encodeURIComponent(d.id)}`, { method: 'PATCH', body: { [d.right]: el.checked } })
      .then(() => toast(tr('Saved.')))
      .catch((err) => toast(err.message, 'error'))
      .finally(() => loadPc());
  } else if (d.act === 'auto') {
    saveSettings({ autoReconnect: el.checked });
  } else if (d.act === 'start-tailscale') {
    saveSettings({ startTailscale: el.checked });
  } else if (d.act === 'signin') {
    saveSignIn(el.checked);
  } else if (d.act === 'l-folder' && S.launch) {
    S.launch.cwd = el.value;
    renderSheet();
  } else if (d.act === 'o-folder' && S.always) {
    S.always.cwd = el.value;
  } else if (d.act === 'l-model' && S.launch) {
    S.launch.effort = keepLevel(S.state?.agents?.find((x) => x.id === S.launch.agent)?.models ?? [], el.value, S.launch.effort);
    S.launch.model = el.value;
    renderSheet();
  } else if (d.act === 'l-effort' && S.launch) {
    S.launch.effort = el.value;
  } else if (d.act === 'l-remote' && S.launch) {
    S.launch.remote = el.checked;
  }
});

document.addEventListener('submit', (e) => {
  if (e.target.id === 'pair-form') {
    e.preventDefault();
    submitPair(e.target);
  } else if (e.target.id === 'place-form') {
    e.preventDefault();
    S.placeText = undefined;
    saveSettings({ newFoldersIn: document.getElementById('place').value.trim() }).then(() => loadPc());
  }
});

document.addEventListener('input', (e) => {
  if (e.target.id === 'newf-name' && S.newFolder) return void (S.newFolder.name = e.target.value);
  if (e.target.id === 'place') return void (S.placeText = e.target.value);
  if (e.target.id === 'o-path' && S.always) {
    S.always.custom = e.target.value;
    const go = document.querySelector('[data-act="always-go"]');
    if (go) go.disabled = !(S.always.custom.trim() || S.always.cwd);
    const sel = document.getElementById('o-folder');
    if (sel) sel.disabled = !!S.always.custom.trim();
    return;
  }
  if (e.target.id === 'l-path' && S.launch) {
    // Typing must not lose focus: update only what depends on the typed path.
    S.launch.custom = e.target.value;
    const go = document.querySelector('[data-act="launch-go"]');
    if (go) go.disabled = !(S.launch.custom.trim() || S.launch.cwd);
    const sel = document.getElementById('l-folder');
    if (sel) sel.disabled = !!S.launch.custom.trim();
    return;
  }
  if (e.target.id !== 'pair-code') return;
  const digits = e.target.value.replace(/\D/g, '').slice(0, 6);
  e.target.value = digits.length > 3 ? `${digits.slice(0, 3)} ${digits.slice(3)}` : digits;
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.id === 'newf-name') makeFolder();
  if (e.key === 'Escape') closeSheet();
});

function handleUrl(url) {
  const i = url.indexOf('#');
  if (i < 0) return;
  const hash = url.slice(i + 1);
  if (hash === 'pc') S.tab = 'pc';
  if (hash === 'agents') S.tab = 'agents';
  const params = new URLSearchParams(hash);
  if (params.get('pair')) S.pairCode = params.get('pair').replace(/\D/g, '').slice(0, 6);
  if (params.get('s')) {
    S.tab = 'sessions';
    openSheet({ type: 'session', key: params.get('s') });
  }
  // Leave the workspace's own links (#c=…, #usage, …) for it to handle.
  const mine = hash === 'pc' || hash === 'agents' || params.has('pair') || params.has('s');
  if (mine && location.hash) history.replaceState(null, '', location.pathname + location.search);
}

addEventListener('hashchange', () => {
  handleUrl(location.href);
  render();
  if (S.tab === 'pc') loadPc();
});

// ---------------------------------------------------------------- start

async function start() {
  try {
    await askWho();
  } catch (e) {
    if (e.status === 401) return unpaired(S.token ? tr('This phone is no longer paired. Pair it again.') : undefined);
    // PC unreachable: show the last known state while retrying.
    if (!S.token) {
      S.conn = 'offline';
      $('#main').innerHTML = T`<div class="pair"><h1>Can’t reach the PC</h1><p>Check that the PC is on and Tailscale is connected, then reload.</p></div>`;
      return;
    }
  }
  if (!S.state) {
    try {
      const cached = JSON.parse(storeGet(STATE_KEY) || 'null');
      if (cached?.sessions) {
        S.state = cached;
        S.lastOk = cached.agent?.now || 0;
      }
    } catch {
      /* ignore a broken cache */
    }
  }
  render();
  connect();
  if (S.tab === 'pc') loadPc();
  loadSignIn();
}

if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data?.type === 'open' && e.data.url) {
      handleUrl(new URL(e.data.url, location.origin).href);
      render();
    }
  });
}

addEventListener('agentmonitor:may-notify', () => void pushOn());

handleUrl(location.href);
void start().then(findApk);
