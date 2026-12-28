// Questions an agent puts to the user: what an answer may look like, and the same as text for the agent, for another
// model after a switch and for the export. Asking and answering is in engine.ts, each agent's own format in its adapter.
import type { ContentBlock, Question } from './types.ts';

export type QuestionBlock = Extract<ContentBlock, { type: 'question' }>;

const MAX_ANSWER = 4000;
export const SECRET = '•••';
/** Sent to an agent that goes on working while its question is open, and would otherwise keep waiting for a while. */
export const NO_ANSWER = 'I’d rather not answer that. Go on as you think best.';

/** The answers as given by a page: one list per question, empty if it was left out. Throws with what is wrong. */
export function checkAnswers(questions: Question[], given: unknown): string[][] {
  if (!Array.isArray(given) || given.length !== questions.length) throw new Error('Unknown answer.');
  const answers = questions.map((q, i) => {
    const list: unknown = given[i];
    if (!Array.isArray(list) || list.length > (q.options?.length ?? 0) + 1) throw new Error('Unknown answer.');
    const out: string[] = [];
    for (const v of list) {
      const t = typeof v === 'string' ? v.trim() : undefined;
      if (t === undefined) throw new Error('Unknown answer.');
      if (!t || out.includes(t)) continue;
      if (t.length > MAX_ANSWER) throw new Error('That answer is too long.');
      if (q.options && !q.other && !q.options.some((o) => o.label === t)) throw new Error('That answer isn’t offered for this question.');
      out.push(t);
    }
    if (out.length > 1 && !q.many) throw new Error('Only one answer is possible for this question.');
    if (!out.length && q.required) throw new Error(`“${q.title}” needs an answer.`);
    return out;
  });
  if (!answers.some((a) => a.length) && questions.every((q) => q.required === undefined)) throw new Error('Choose or type an answer first.');
  return answers;
}

/** The answers as a message to the agent. With several questions each one says what it answers. */
export function answerText(questions: Question[], answers: string[][]): string {
  if (questions.length === 1) return answers[0].join(', ');
  return questions.map((q, i) => (answers[i].length ? `${q.title}${/[?？!！.。:：]$/.test(q.title) ? '' : ':'} ${answers[i].join(', ')}` : '')).filter(Boolean).join('\n');
}

/** What was asked and answered, for a model that takes over and for the export. */
export function questionText(b: QuestionBlock): string {
  return b.questions
    .map((q, i) => {
      const options = q.options?.length ? ` (${q.options.map((o) => o.label).join(' / ')})` : '';
      const a = b.answers?.[i];
      return `Question: ${q.title}${options}${a?.length ? `\nAnswer: ${a.join(', ')}` : b.state === 'answered' ? '' : '\nNo answer.'}`;
    })
    .join('\n');
}
