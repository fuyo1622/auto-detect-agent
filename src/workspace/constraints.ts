// Finds what the user said must or must not happen, in English and in Traditional or Simplified Chinese, so it can be
// carried into checkpoints and handoffs word for word. Plain rules, no model involved. It would rather keep a sentence
// too many than lose one: what may be lost is listed as such, and the user can pin what matters.

/** Prohibitions and obligations. */
const STRONG_EN = /\b(must|must not|mustn['’]?t|do not|don['’]?t|never|no longer|avoid|without|required|mandatory|forbidden|prohibited|not allowed|under no circumstances|make sure|ensure|always|unless|(?:should|shall|may) not|shouldn['’]?t|(?:you|we|it|they|this) (?:cannot|can['’]?t)|(?:ask|check with) me (?:first|before)|leave \S+(?: \S+){0,3} (?:alone|untouched|as is))\b/i;
/** Often a limit, sometimes not. */
const WEAK_EN = /\b(only|keep|at most|at least|no more than|except|exactly|limit(?:ed)?(?: to)?|stick to|budget)\b/i;

const STRONG_ZH = new RegExp(
  [
    '不能(?!夠?理解|够?理解)', '不可(?!能|思[議议]|或缺|避免|否[認认])', '不得(?!不)', '不得不', '不要(?![緊紧])', '不准', '不[許许]', '不[應应]', '不[該该]', '不宜', '不允[許许]', '不希望', '不想要?', '不使用', '不[動动碰改刪删]',
    '勿', '禁止', '[嚴严]禁', '避免', '[絕绝][對对不]', '千[萬万]', '[務务]必', '必[須须]', '必需', '一定[要不得]', '只能', '只可以?', '只准', '只[許许]', '[僅仅][限能可供]', '除非',
    '先(?:[問问]|[詢询][問问]|[徵征]求|[經经][過过])', '[經经][過过]我(?:的)?同意', '沒有我的|没有我的', '未[經经]',
    // 別 / 别 on its own means "don't"; inside 特別, 分別, 類別, 別名… it doesn't.
    '(?<![特分區区類类級级個个性識识辨告差離离鑑鉴派送有])[別别](?![名的人處处墅離离針针稱称])(?=\\p{Script=Han})',
  ].join('|'),
  'u',
);
const WEAK_ZH = /只[用改做看讀读有在需]|只使用|限制|上限|下限|最多|最少|至少|不超[過过]|以[內内]|保持|保留|[維维]持|不[變变]|沿用|除了|例外|[預预]算/;
/** Asking why something can't be done is not a wish that it must not be. */
const QUESTION = /^(?:why|how come|what)\b|[為为](?:什[麼么]|何)|怎[麼么][會会]/i;

export interface Constraint {
  text: string;
  strong: boolean;
}

const MAX_SENTENCE = 400;

function kind(s: string): 'strong' | 'weak' | undefined {
  if (QUESTION.test(s)) return undefined;
  if (STRONG_EN.test(s) || STRONG_ZH.test(s)) return 'strong';
  return WEAK_EN.test(s) || WEAK_ZH.test(s) ? 'weak' : undefined;
}

/** The sentences of one message that set limits, in order. */
export function findConstraints(text: string): Constraint[] {
  const out: Constraint[] = [];
  const plain = text.replace(/```[\s\S]*?(?:```|$)/g, '\n'); // pasted code and logs are not wishes
  for (const raw of plain.split(/(?<=[。！？!?；;])|(?<=\.)\s+|\n+/u)) {
    const s = raw.replace(/\s+/g, ' ').replace(/^(?:[-*•·]|\d+[.)、]|#+|>)\s*/, '').trim();
    if (s.length < 2) continue;
    const k = kind(s);
    if (!k) continue;
    if (s.length <= MAX_SENTENCE) out.push({ text: s, strong: k === 'strong' });
    else {
      // A very long sentence: keep the parts that set the limits instead of dropping it.
      for (const part of s.split(/(?<=[，,、:：])/u)) {
        const pk = kind(part);
        if (pk) out.push({ text: part.trim().replace(/[，,、]$/, '').slice(0, MAX_SENTENCE), strong: pk === 'strong' });
      }
    }
  }
  return out;
}

/**
 * All constraints of a conversation, oldest first, each once. When there are too many, the weaker ones go first and
 * the list says how many are missing: an early "don't" is never pushed out by later messages without a trace.
 */
export function collectConstraints(messages: string[], max = 60, maxChars = 12_000): string[] {
  const seen = new Map<string, Constraint>();
  for (const m of messages) {
    for (const c of findConstraints(m)) {
      const key = c.text.toLowerCase().replace(/[\s\p{P}]+/gu, '');
      const known = seen.get(key);
      if (!known) seen.set(key, c);
      else if (c.strong) known.strong = true;
    }
  }
  const all = [...seen.values()];
  const keep = new Set<Constraint>();
  let chars = 0;
  for (const c of [...all.filter((x) => x.strong), ...all.filter((x) => !x.strong)]) {
    if (keep.size >= max || chars + c.text.length > maxChars) continue;
    keep.add(c);
    chars += c.text.length;
  }
  const out = all.filter((c) => keep.has(c)).map((c) => c.text);
  if (all.length > out.length) out.push(`(${all.length - out.length} more sentences that may set limits did not fit here. Ask the user if in doubt.)`);
  return out;
}
