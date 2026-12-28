// The ways Codex asks the user something, turned into the workspace's questions and back:
// - a message that has the questions with it (`delivery: "async"`, seen with 0.180): Codex goes on or waits by itself,
//   and the answer is added to its running turn;
// - `item/tool/requestUserInput`: Codex stands still until the answer;
// - `mcpServer/elicitation/request`: an MCP server's form, and also Codex's own "may this MCP tool run?".
import type { Question } from '../types.ts';

type Json = any;

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

/** The questions of a message, if it has any. An answer in the user's own words always works: it is just text. */
export function messageQuestions(item: Json): Question[] | undefined {
  if (!Array.isArray(item?.questions)) return undefined;
  const list = item.questions
    .filter((q: Json) => str(q?.title))
    .map((q: Json): Question => {
      const options = (Array.isArray(q.options) ? q.options : []).map(str).filter(Boolean).map((label: string) => ({ label }));
      return { title: str(q.title)!, ...(options.length ? { options } : {}), other: true };
    });
  return list.length ? list : undefined;
}

export function requestedInput(p: Json): { questions: Question[]; result: (answers: string[][]) => Json } {
  const asked: Json[] = (Array.isArray(p?.questions) ? p.questions : []).filter((q: Json) => str(q?.question) ?? str(q?.header));
  return {
    questions: asked.map((q): Question => {
      const options = (Array.isArray(q.options) ? q.options : []).filter((o: Json) => str(o?.label)).map((o: Json) => ({ label: str(o.label)!, detail: str(o.description) }));
      return { title: str(q.question) ?? str(q.header)!, ...(options.length ? { options } : {}), other: !options.length || q.isOther === true, ...(q.isSecret === true ? { secret: true } : {}) };
    }),
    result: (answers) => ({ answers: Object.fromEntries(asked.map((q, i) => [String(q.id), { answers: answers[i] }]).filter(([, a]) => (a as Json).answers.length)) }),
  };
}

/** Codex asks this way whether a tool of an MCP server may run. */
export function toolApproval(p: Json): { title: string; detail?: string; canKeep: boolean } | undefined {
  const meta = p?._meta;
  if (meta?.codex_approval_kind !== 'mcp_tool_call') return undefined;
  const args = meta.tool_params && Object.keys(meta.tool_params).length ? JSON.stringify(meta.tool_params, null, 2) : undefined;
  return {
    title: `${str(p.serverName) ?? 'mcp'}: ${str(meta.tool_name) ?? str(p.message) ?? 'tool'}`,
    detail: [str(meta.tool_description), args].filter(Boolean).join('\n\n') || undefined,
    canKeep: Array.isArray(meta.persist) && meta.persist.includes('session'),
  };
}

const HINT: Record<string, string> = { email: 'name@example.com', uri: 'https://example.com', date: '2026-12-31', 'date-time': '2026-12-31T09:00:00Z' };
const YES = 'Yes';
const NO = 'No';

interface Field {
  question: Question;
  /** The value the server gets for the answer. Throws with what is wrong. */
  value: (answer: string[]) => unknown;
}

/** An MCP form as questions. Undefined: it has a field that isn't in the specification, so it can't be filled in here. */
export function form(schema: Json): { questions: Question[]; content: (answers: string[][]) => Json } | undefined {
  const required = new Set<string>(Array.isArray(schema?.required) ? schema.required : []);
  const names = Object.keys(schema?.properties ?? {});
  const fields: Field[] = [];
  for (const name of names) {
    const f = field(name, schema.properties[name], required.has(name));
    if (!f) return undefined;
    fields.push(f);
  }
  return {
    questions: fields.map((f) => f.question),
    content: (answers) => Object.fromEntries(fields.map((f, i) => [names[i], answers[i].length ? f.value(answers[i]) : undefined]).filter(([, v]) => v !== undefined)),
  };
}

function field(name: string, s: Json, required: boolean): Field | undefined {
  const base = { title: str(s?.title) ?? name, detail: str(s?.description), required };
  const choice = (list: { value: string; label: string }[], many: boolean): Field | undefined => {
    if (!list.length) return undefined;
    const labels = unique(list);
    const preset = (Array.isArray(s.default) ? s.default : [s.default]).map((v: unknown) => labels[list.findIndex((o) => o.value === v)]).filter(Boolean);
    const value = (label: string) => list[labels.indexOf(label)].value;
    return {
      question: { ...base, options: labels.map((label) => ({ label })), ...(many ? { many } : {}), ...(preset.length ? { suggested: preset } : {}) },
      value: (a) => {
        if (!many) return value(a[0]);
        if (a.length < Number(s.minItems ?? 0)) throw new Error(`“${base.title}” needs at least ${Number(s.minItems)} answers.`);
        if (a.length > Number(s.maxItems ?? Infinity)) throw new Error(`“${base.title}” can have at most ${Number(s.maxItems)} answers.`);
        return a.map(value);
      },
    };
  };
  const titled = (list: Json) => (Array.isArray(list) ? list.filter((o) => typeof o?.const === 'string').map((o) => ({ value: o.const as string, label: str(o.title) ?? o.const })) : []);
  const plain = (list: Json, shown?: Json) => (Array.isArray(list) ? list.filter((v) => typeof v === 'string').map((v: string, i) => ({ value: v, label: str(shown?.[i]) ?? v })) : []);
  switch (s?.type) {
    case 'boolean':
      return { question: { ...base, options: [{ label: YES }, { label: NO }], yesNo: true, ...(typeof s.default === 'boolean' ? { suggested: [s.default ? YES : NO] } : {}) }, value: (a) => a[0] === YES };
    case 'array':
      return choice(s.items?.anyOf ? titled(s.items.anyOf) : plain(s.items?.enum), true);
    case 'string':
      if (s.oneOf) return choice(titled(s.oneOf), false);
      if (s.enum) return choice(plain(s.enum, s.enumNames), false);
      return {
        question: { ...base, other: true, hint: HINT[s.format], ...(str(s.default) ? { suggested: [str(s.default)!] } : {}) },
        value: ([t]) => {
          if (t.length < Number(s.minLength ?? 0)) throw new Error(`“${base.title}” needs at least ${Number(s.minLength)} characters.`);
          if (t.length > Number(s.maxLength ?? Infinity)) throw new Error(`“${base.title}” can have at most ${Number(s.maxLength)} characters.`);
          return t;
        },
      };
    case 'number':
    case 'integer':
      return {
        question: { ...base, other: true, ...(typeof s.default === 'number' ? { suggested: [String(s.default)] } : {}) },
        value: ([t]) => {
          const n = Number(t);
          if (!Number.isFinite(n) || (s.type === 'integer' && !Number.isInteger(n))) throw new Error(s.type === 'integer' ? `“${base.title}” has to be a whole number.` : `“${base.title}” has to be a number.`);
          if (n < Number(s.minimum ?? -Infinity)) throw new Error(`“${base.title}” has to be at least ${Number(s.minimum)}.`);
          if (n > Number(s.maximum ?? Infinity)) throw new Error(`“${base.title}” can be at most ${Number(s.maximum)}.`);
          return n;
        },
      };
    default:
      return undefined;
  }
}

/** Options are told apart by what they say, so two that say the same also show their value. */
function unique(list: { value: string; label: string }[]): string[] {
  return list.map((o) => (list.filter((x) => x.label === o.label).length > 1 ? `${o.label} (${o.value})` : o.label));
}
