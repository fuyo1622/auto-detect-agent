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

/** A text that another computer sent: only this shape, and not endlessly long. Undefined when it is something else. */
export function readText(v: unknown, depth = 0): Text | undefined {
  const short = (x: unknown) => (typeof x === 'string' ? x.replace(/\p{C}/gu, ' ').slice(0, 200) : undefined);
  if (typeof v === 'string') return short(v);
  const o = v as { name?: unknown; action?: unknown; list?: unknown } | null;
  if (!o || typeof o !== 'object') return undefined;
  if (typeof o.name === 'string') return { name: short(o.name)! };
  if (typeof o.action === 'string') return { action: short(o.action)! };
  if (!Array.isArray(o.list) || depth > 1) return undefined;
  const list = o.list.slice(0, 5).map((x) => readText(x, depth + 1));
  return list.every((x) => x !== undefined) ? { list: list as Text[] } : undefined;
}

export function say(text: Text, lang?: Lang): string {
  if (typeof text === 'string') return speak(lang).fromPC(text);
  // The PC itself names the first profile of an agent like this; every other name was given by someone.
  if ('name' in text) return /^(Claude Code|Codex|Antigravity) \(your \1 login\)$/.test(text.name) ? speak(lang).fromPC(text.name) : text.name;
  if ('action' in text) return speak(lang).action(text.action);
  return text.list.map((t) => say(t, lang)).join(' · ');
}
