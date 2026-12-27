// Thinking levels, for both pages. A level is chosen apart from the model, and only the levels of that model are offered.
import { tr } from './i18n/index.js';

const NAMES = {
  none: () => tr('No thinking'),
  minimal: () => tr('Minimal'),
  low: () => tr('Low'),
  medium: () => tr('Medium'),
  high: () => tr('High'),
  xhigh: () => tr('Extra high'),
  max: () => tr('Max'),
  // Codex, in a terminal: more a way of working than a level, and hard on the plan's limits.
  ultra: () => tr('Ultra (hands parts of the task to more agents)'),
  persistent: () => tr('Persistent (keeps going on long tasks)'),
};

/** A level this copy doesn't know yet keeps the provider's own word for it. */
export const levelName = (level) => (Object.hasOwn(NAMES, level) ? NAMES[level]() : level.charAt(0).toUpperCase() + level.slice(1));

/**
 * What can be chosen with this model. Without one: the levels of the default model, or while that isn't known, those
 * that all models with levels share. The PC checks the same (src/agents/efforts.ts).
 */
export function levelsOf(models, model) {
  const m = model ? models.find((x) => x.id === model) : models.find((x) => x.isDefault);
  if (m || model || !models.length) return { efforts: m?.efforts ?? [], byDefault: m?.defaultEffort };
  const some = models.filter((x) => x.efforts?.length);
  return { efforts: (some[0]?.efforts ?? []).filter((e) => some.every((x) => x.efforts.includes(e))) };
}

/** The level to keep when another model is chosen: the same one if that model has it, else its default (''). */
export const keepLevel = (models, model, effort) => (effort && levelsOf(models, model).efforts.includes(effort) ? effort : '');

/** Conversations from before the two were apart have both in one id (gemini-4-neon-high). */
export function chosenLevel(models, model, effort) {
  if (model && !models.some((m) => m.id === model)) {
    for (const m of models) for (const e of m.efforts ?? []) if (model === `${m.id}-${e}`) return { model: m.id, effort: effort || e };
  }
  return { model: model || '', effort: effort || '' };
}
