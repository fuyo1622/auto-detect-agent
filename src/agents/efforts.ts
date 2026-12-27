// Thinking levels ("effort"): how long a model thinks before it answers. A level is chosen apart from the model.
// Claude Code and Codex take the two separately. Antigravity lists every level as a model of its own
// ("Gemini Neon (High)" is gemini-4-neon-high), so its list is taken apart here and put together again when a
// session starts.
import type { ModelOption } from '../types.ts';

/** A level is one lower-case word. It is passed to the agent as an argument, so nothing else gets through. */
export const EFFORT_RE = /^[a-z]{1,20}$/;

/** What `claude --effort` takes. */
export const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

/**
 * Codex lists these as levels, but they change how it works: "ultra" hands parts of the task to more agents, and
 * "persistent" keeps going on long tasks. Their questions come from threads the workspace doesn't follow, so they are
 * offered only for a session in a terminal.
 */
export const CODEX_TERMINAL_ONLY: ReadonlySet<string> = new Set(['ultra', 'persistent']);

const ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/** One entry per model, with its levels, from a list that has an entry per level. Other entries stay as they are. */
export function groupLevels<T extends ModelOption & { isDefault?: boolean }>(flat: T[]): T[] {
  const ids = new Set(flat.map((m) => m.id));
  const families = new Map<string, T & { efforts: string[] }>();
  const out: T[] = [];
  for (const m of flat) {
    const [, base, level] = /^(.+)-([a-z]+)$/.exec(m.id) ?? [];
    const [, name, inLabel] = /^(.*\S)\s*\(([^()]+)\)$/.exec(m.label) ?? [];
    // Both the id and the label must say so: "Orchestrator (Neon)" is not a level.
    if (!base || !name || !level || !ORDER.includes(level) || inLabel!.toLowerCase().replace(/[\s-]/g, '') !== level || ids.has(base)) {
      out.push(m);
      continue;
    }
    let f = families.get(base);
    if (!f) {
      f = { ...m, id: base, label: name, efforts: [] };
      families.set(base, f);
      out.push(f);
    }
    f.efforts.push(level);
    if (m.isDefault) {
      f.isDefault = true;
      f.defaultEffort = level;
    }
  }
  for (const f of families.values()) {
    f.efforts.sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b));
    f.defaultEffort ??= f.efforts.includes('medium') ? 'medium' : f.efforts[0];
  }
  return out;
}

/**
 * The levels to choose from with this model. Without one: those of the default model, or while that isn't known, those
 * that all models with levels share. The pages do the same (web/efforts.js).
 */
export function levelsOf(models: ModelOption[], model?: string): string[] {
  const m = model ? models.find((x) => x.id === model) : models.find((x) => x.isDefault);
  if (m || model) return m?.efforts ?? [];
  const some = models.filter((x) => x.efforts?.length);
  return (some[0]?.efforts ?? []).filter((e) => some.every((x) => x.efforts!.includes(e)));
}

/** The id the agent knows a grouped model by, at this level or else at its default one. */
export function joinLevel(models: ModelOption[], model: string, effort?: string): string {
  const m = models.find((x) => x.id === model);
  if (!m?.efforts?.length) return model;
  return `${model}-${effort && m.efforts.includes(effort) ? effort : m.defaultEffort}`;
}

/** The other way round: model and level of an id like gemini-4-neon-high. */
export function splitLevel(models: ModelOption[], id: string): { model: string; effort?: string } {
  for (const m of models) {
    const effort = m.efforts?.find((e) => id === `${m.id}-${e}`);
    if (effort) return { model: m.id, effort };
  }
  return { model: id };
}
