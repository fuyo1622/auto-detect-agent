// Long conversations: the suggestion above the message box, and the dialog that goes on in a new session of the same
// profile with the key points. The text is put together by the PC, or written by the model in one more reply.
import { esc } from './markdown.js';
import { fromPC, T, tr } from '../i18n/index.js';

/** What the model is asked for its own summary. The answer to it is offered as the text of the new session. */
export const summaryRequest = () => tr('Summarise this conversation so that it can go on in a new session that knows nothing about it. Include the goal, what was decided and why, what is done, what is still open, the files and names that matter, and everything I asked you to keep to. Only write the summary: use no tools and change nothing.');
const textOf = (m) => m.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n\n').trim();

/** The model's summary, if that is the last thing in the conversation. */
export function summaryOf(messages) {
  const talk = messages.filter((m) => m.role === 'user' || m.role === 'assistant');
  const [ask, reply] = talk.slice(-2);
  if (ask?.role !== 'user' || reply?.role !== 'assistant' || reply.status !== 'complete' || textOf(ask) !== summaryRequest()) return '';
  return messages.at(-1) === reply ? textOf(reply) : '';
}

const about = (n) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

/** "64% (128k of 200k tokens)" */
export function contextText(ctx) {
  if (!ctx) return '';
  if (ctx.size) return T`${Math.min(100, Math.round((ctx.used / ctx.size) * 100))}% (${about(ctx.used)} of ${about(ctx.size)} tokens)`;
  return ctx.estimated ? T`about ${about(ctx.used)} tokens (estimated)` : T`${about(ctx.used)} tokens`;
}

/**
 * `not`: how full it was when the user said "not now". It is said again once the conversation has grown by a quarter.
 * @param {{ ctx?: any, summary?: string, not?: any, running?: any }} o
 */
export function freshBannerHtml({ ctx, summary, not, running }) {
  if (running) return '';
  if (summary) {
    return T`<div class="ws-editing"><div><strong>The summary is ready.</strong> Check it, then go on in a new session with it.</div>
      <button type="button" class="ws-btn sm primary" data-w="fresh">Check and start new…</button></div>`;
  }
  if (!ctx?.long || (not && ctx.used < not * 1.25)) return '';
  return T`<div class="ws-editing"><div><strong>This conversation has become long.</strong> The model’s context: ${esc(contextText(ctx))}. Every message reads all of it again, which is slower and uses more of your limits or budget, and in the end the beginning is shortened or dropped.</div>
    <button type="button" class="ws-btn sm primary" data-w="fresh">Go on with the key points…</button>
    <button type="button" class="ws-btn sm" data-w="fresh-not">Not now</button></div>`;
}

const SOURCES = () => [
  ['summary', tr('Summary by the model')],
  ['checkpoint', tr('Key points')],
  ['replay', tr('Recent conversation')],
];

/** `m`: { source, summary, preview, text }. `p`: the profile of the conversation. */
export function freshModal(m, p) {
  const pv = m.preview;
  const text = m.text ?? '';
  return T`<h2 id="ws-modal-title">Go on in a new session</h2>
    <p>The conversation stays here in full. The model only gets the text below, and starts with an empty context. Its files and settings stay as they are.</p>
    <div class="ws-field"><span class="ws-label">What the new session gets</span>
      <div class="ws-seg" role="radiogroup">${SOURCES().filter(([k]) => k !== 'summary' || m.summary).map(([k, label]) => `<label class="${m.source === k ? 'on' : ''}"><input type="radio" name="ws-fresh-source" value="${k}" ${m.source === k ? 'checked' : ''} data-w-change="fresh-source"> ${label}</label>`).join('')}</div>
    </div>
    ${m.summary ? '' : T`<p class="ws-muted ws-small">Key points are picked from the conversation on the computer, without a model. ${esc(p?.displayName ?? tr('The assistant'))} can also write a summary itself: that is one more message${p?.metered ? tr(', and it is billed') : ''}. <button type="button" class="ws-link" data-w="fresh-ask">Let it write one</button></p>`}
    ${!pv ? T`<p class="ws-muted">Preparing what would be sent…</p>` : T`
      <label class="ws-label" for="ws-sw-text">Exactly this text is sent with your next message (you can edit it)</label>
      <textarea id="ws-sw-text" class="ws-textarea" rows="12">${esc(text)}</textarea>
      <div class="ws-muted ws-small" id="ws-sw-count">${text.length.toLocaleString()} characters</div>
      ${p?.metered ? `<ul class="ws-warnings">${pv.warnings.filter((w) => /billed per token/.test(w)).map((w) => `<li>${esc(fromPC(w))}</li>`).join('')}</ul>` : ''}`}
    <div class="ws-modal-actions"><button class="ws-btn" data-w="modal-close">Cancel</button><button class="ws-btn primary" data-w="fresh-go" ${pv ? '' : 'disabled'}>Start the new session</button></div>`;
}
