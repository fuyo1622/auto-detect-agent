// The language of this page: what the user picked on this device, else the language of the system.
import { pick, translator } from './core.js';
import zhTW from './zh-TW.js';

const KEY = 'ws.language';
const page = typeof document !== 'undefined'; // the unit tests load some of the pages' modules without one

function stored() {
  try {
    return localStorage.getItem(KEY) ?? 'auto';
  } catch {
    return 'auto'; // private mode
  }
}

export const LANGUAGES = { en: 'English', 'zh-TW': '繁體中文' };
/** 'auto', 'en' or 'zh-TW'. */
export const chosen = page ? stored() : 'en';
export const lang = pick(chosen, page ? navigator.languages : []);
/** For dates and times: in the language of the page, else (undefined) as the system writes them. */
export const LOCALE = lang === 'zh-TW' ? 'zh-TW' : page && /^zh/i.test(navigator.language) ? 'en-US' : undefined;
export const { T, tr, fromPC, action, reason, note, missing } = translator(lang === 'zh-TW' ? zhTW : undefined);

/** Keeps the choice on this device and loads the page again, so everything on it is in the same language. */
export function choose(language) {
  try {
    if (language === 'auto') localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, language);
  } catch {
    return; // nothing can be kept, so a reload would show the same page
  }
  location.reload();
}

if (page) {
  document.documentElement.lang = lang === 'zh-TW' ? 'zh-Hant-TW' : 'en';
  // The few texts that index.html has by itself.
  if (lang !== 'en') {
    for (const el of document.querySelectorAll('body [aria-label]')) el.setAttribute('aria-label', tr(el.getAttribute('aria-label')));
    for (const el of document.querySelectorAll('.boot, #ws-main > .ws-empty')) el.textContent = tr(el.textContent);
  }
  // The app's own window writes a few texts before the page is there. It keeps the language for the next time.
  window.chrome?.webview?.postMessage(`lang:${lang}`);
}
