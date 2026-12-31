// A page that stays open while the PC is updated would go on with its old scripts. It loads itself again as soon as
// nothing would be lost by that. The PC writes its version into the page it serves.
const KEY = 'agentMonitor.renewed';
const holds = [];
let timer = null;
let composing = false;
let typedAt = 0;

/** What must not be interrupted: the page is not loaded again while one of these says so. */
export const holdPage = (fn) => holds.push(fn);

const own = () => document.querySelector('meta[name="agent-monitor"]')?.content ?? '';

function lastTime() {
  try {
    return JSON.parse(sessionStorage.getItem(KEY)) ?? {};
  } catch {
    return {};
  }
}
function remember(v) {
  try {
    sessionStorage.setItem(KEY, JSON.stringify(v));
    return true;
  } catch {
    return false; // it could go round in circles
  }
}

/** Text in a field that is kept nowhere else. What is written to an agent is saved as it is typed. */
const filled = (e) => e.id !== 'ws-input' && !['checkbox', 'radio', 'file', 'hidden', 'search', 'range'].includes(e.type) && e.value !== e.defaultValue;

const busy = () => composing || Date.now() - typedAt < 4000 || holds.some((f) => f()) || [...document.querySelectorAll('input, textarea')].some(filled);

/** The PC said which version it runs. */
export function pcRuns(version) {
  clearInterval(timer);
  timer = null;
  const mine = own();
  if (!version || !mine || mine === version) return;
  const go = () => {
    const last = lastTime();
    // The old page can come again, from the cache when the PC is out of reach: not at once, or it would never end.
    if (busy() || (last.version === version && Date.now() - last.at < 60_000)) return;
    clearInterval(timer);
    if (remember({ version, at: Date.now(), tell: true })) location.reload();
  };
  timer = setInterval(go, 1000);
  go();
}

/** The version this page was just loaded again for. Says it once. */
export function justRenewed() {
  const last = lastTime();
  if (!last.tell || last.version !== own()) return undefined;
  remember({ ...last, tell: false });
  return last.version;
}

addEventListener('compositionstart', () => (composing = true), true);
addEventListener('compositionend', () => (composing = false), true);
addEventListener('input', () => (typedAt = Date.now()), true);
