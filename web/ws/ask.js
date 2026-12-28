// The card for a question the agent, or an MCP server, asks. Only draws and keeps what was chosen so far; main.js sends it.
import { T, tr } from '../i18n/index.js';
import { esc } from './markdown.js';

/** What was chosen and typed, per question. It starts with what the asker suggests. */
export const newDraft = (b) => b.questions.map((q) => (q.options ? { picks: [...(q.suggested ?? [])], text: '' } : { picks: [], text: q.suggested?.[0] ?? '' }));

export const answersOf = (draft) => draft.map((d) => [...d.picks, ...(d.text.trim() ? [d.text.trim()] : [])]);

/** One question with one choice: a click on an option is the whole answer. */
const isQuick = (b) => b.questions.length === 1 && !!b.questions[0].options && !b.questions[0].many && !b.questions[0].suggested;

/** Keeps a change of a field, and what the change means for the other fields of a question with one answer. */
export function applyInput(b, draft, el) {
  const i = Number(el.dataset.q);
  const q = b.questions[i];
  const d = draft[i];
  if (!q || !d) return;
  const boxes = [...el.closest('fieldset').querySelectorAll('input[data-o]')];
  if (el.dataset.o !== undefined) {
    d.picks = boxes.filter((x) => x.checked).map((x) => q.options[Number(x.dataset.o)].label);
    const own = el.closest('fieldset').querySelector('input[data-own]');
    if (!q.many && own) own.value = d.text = '';
  } else {
    d.text = el.value;
    if (!q.many && d.text.trim()) {
      d.picks = [];
      for (const x of boxes) x.checked = false;
    }
  }
}

const label = (q, text) => (q.yesNo ? (text === 'Yes' ? tr('Yes') : text === 'No' ? tr('No') : text) : text);

function questionHtml(b, q, i, d, quick) {
  const name = `${b.id}-${i}`;
  const data = `data-ask="${esc(b.id)}" data-q="${i}"`;
  const option = (o, k) => {
    const text = `<span class="ws-ask-label">${esc(label(q, o.label))}${o.detail ? `<small>${esc(o.detail)}</small>` : ''}</span>`;
    return quick
      ? `<button type="button" class="ws-ask-opt" data-w="ask-pick" ${data} data-o="${k}">${text}</button>`
      : `<label class="ws-ask-opt"><input type="${q.many ? 'checkbox' : 'radio'}" name="${esc(name)}" ${data} data-o="${k}" ${d.picks.includes(o.label) ? 'checked' : ''}>${text}</label>`;
  };
  const free = !q.options || q.other;
  const place = q.hint ?? (q.options ? tr('Or type your own answer') : tr('Your answer'));
  return `<fieldset class="ws-ask-q">
    <legend>${esc(q.title)}${q.required && b.questions.length > 1 ? T` <span class="ws-muted ws-small">(required)</span>` : ''}</legend>
    ${q.detail ? `<div class="ws-muted ws-small">${esc(q.detail)}</div>` : ''}
    ${q.many ? T`<div class="ws-muted ws-small">Several answers are possible.</div>` : ''}
    ${q.options ? `<div class="ws-ask-opts">${q.options.map(option).join('')}</div>` : ''}
    ${free ? `<input class="ws-input" id="${esc(name)}" type="${q.secret ? 'password' : 'text'}" autocomplete="off" maxlength="4000" ${data} data-own value="${esc(d.text)}" placeholder="${esc(place)}" aria-label="${esc(q.options ? tr('Or type your own answer') : q.title)}">` : ''}
    ${q.secret ? T`<div class="ws-muted ws-small">This answer is passed on and not kept here.</div>` : ''}
  </fieldset>`;
}

/** `ended`: the agent's turn is over. `who`: the agent's name, `by`: the device that answered. */
export function askHtml(b, attrs, { draft, ended, who, by }) {
  const from = b.by ? by(b.by) : '';
  const state = {
    pending: tr('Waiting for you'),
    answered: from ? T`Answered by ${esc(from)}` : tr('Answered'),
    skipped: from ? T`Skipped by ${esc(from)}` : tr('Skipped'),
    expired: tr('No longer needed'),
  }[b.state];
  const head = `<div class="ws-perm-head"><strong>${b.from ? T`The MCP server “${esc(b.from)}” asks` : T`${esc(who)} asks`}</strong><span class="ws-tag ${b.state === 'pending' ? 'warn' : ''}">${state}</span></div>${b.text ? `<div class="ws-ask-text">${esc(b.text)}</div>` : ''}`;
  if (b.state !== 'pending') {
    const row = (q, i) => {
      const a = b.answers?.[i] ?? [];
      return `<div><dt>${esc(q.title)}</dt><dd>${a.length ? esc(a.map((x) => label(q, x)).join(', ')) : `<span class="ws-muted">${b.state === 'answered' && !b.answers ? tr('Answered in a message') : tr('No answer')}</span>`}</dd></div>`;
    };
    return T`<div class="ws-perm ws-ask" ${attrs} role="group" aria-label="Question">${head}<dl>${b.questions.map(row).join('')}</dl></div>`;
  }
  const quick = isQuick(b);
  const id = esc(b.id);
  const own = b.questions.some((q) => !q.options || q.other);
  return T`<div class="ws-perm ws-ask st-pending" id="${id}" ${attrs} role="group" aria-label="Question">${head}
    ${b.questions.map((q, i) => questionHtml(b, q, i, draft[i], quick)).join('')}
    ${ended ? T`<div class="ws-muted ws-small">The agent didn’t wait for the answer. It goes to it as your next message.</div>` : ''}
    <div class="ws-perm-actions">${quick && !own ? '' : `<button type="button" class="ws-btn primary" data-w="ask-send" data-id="${id}">${b.questions.length > 1 ? tr('Send the answers') : tr('Send the answer')}</button>`}<button type="button" class="ws-btn" data-w="ask-skip" data-id="${id}">${b.from ? tr('Decline') : tr('Skip')}</button></div>
  </div>`;
}
