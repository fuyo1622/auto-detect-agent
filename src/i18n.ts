// The PC writes all its texts in English; a page translates what it shows. Push messages and the tray icon have no page
// to do that, so for them it happens here, with the same dictionary.
import { pick, translator } from '../web/i18n/core.js';
import zhTW from '../web/i18n/zh-TW.js';

export type Lang = 'en' | 'zh-TW';
export const isLang = (v: unknown): v is Lang => v === 'en' || v === 'zh-TW';

const english = translator();
const chinese = translator(zhTW);
export const speak = (lang?: Lang) => (lang === 'zh-TW' ? chinese : english);

/** The language Windows writes dates and numbers in: a good first guess until a page says which one it uses. */
export const systemLang = (): Lang => pick('auto', [Intl.DateTimeFormat().resolvedOptions().locale]) as Lang;

/** A text of a push message: English to translate, a name that stays as it is, what an agent asks to do, or a list of these. */
export type Text = string | { name: string } | { action: string } | { list: Text[] };

export function say(text: Text, lang?: Lang): string {
  if (typeof text === 'string') return speak(lang).fromPC(text);
  // The PC itself names the first profile of an agent like this; every other name was given by someone.
  if ('name' in text) return /^(Claude Code|Codex|Antigravity) \(your \1 login\)$/.test(text.name) ? speak(lang).fromPC(text.name) : text.name;
  if ('action' in text) return speak(lang).action(text.action);
  return text.list.map((t) => say(t, lang)).join(' · ');
}
