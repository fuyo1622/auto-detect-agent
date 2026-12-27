// The short form of a plan's limits, for places without room for all of them.

/** What Antigravity's groups are called, without the words that say nothing: "Claude and GPT" -> claude, gpt. */
const words = (group) => (group.toLowerCase().match(/[a-z]{3,}/g) ?? []).filter((w) => w !== 'and');

/**
 * At most two windows, the shorter one first. Limits of the whole plan come before those of single models. Where a plan
 * has only limits per group of models (Antigravity), the group of `model` counts, or else the one that is used most.
 * A window that has reset since the reading has no `usedPercent`: how much is used now is not known yet.
 */
export function shortLimits(windows, model = '', now = Date.now()) {
  const all = (windows ?? []).map((w) => (w.resetsAt && w.resetsAt <= now ? { ...w, usedPercent: undefined, resetsAt: undefined } : w));
  const plan = all.filter((w) => !w.label.includes(' · '));
  if (plan.length) return plan.slice(0, 2);
  const periods = new Map();
  for (const w of all) {
    const at = w.label.lastIndexOf(' · ');
    const period = w.label.slice(at + 3);
    const label = period === 'week' ? 'Week' : period;
    periods.set(label, [...(periods.get(label) ?? []), { ...w, label, group: w.label.slice(0, at) }]);
  }
  return [...periods.values()]
    .map((list) => {
      const own = list.filter((w) => words(w.group).some((x) => model.toLowerCase().includes(x)));
      return (own.length ? own : list).reduce((a, b) => ((b.usedPercent ?? -1) > (a.usedPercent ?? -1) ? b : a));
    })
    .sort((a, b) => (a.label === 'Week') - (b.label === 'Week'))
    .slice(0, 2);
}
