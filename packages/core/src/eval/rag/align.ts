/**
 * Matching a judge's verdicts to the claims (or document ids) it was asked about. The prompts ask for one item per claim, in the
 * order given, with the claim as the item's `text`; a model sometimes drops one, merges two or answers in another order. Reading
 * the answer by position then gives every later claim the verdict of another claim, and the score is wrong without a sign.
 *
 * So: the items are matched to the claims by their text first; the position is used only when the counts are equal; an answer
 * that can be matched neither way is a problem the judge is asked to correct (and, if it does not, the score is not computed).
 */

/** How a claim and an item's text are compared: case, spaces and the quotes or list marks a model adds do not matter; the first 500 characters decide. */
export const alignKey = (s: string): string =>
  String(s ?? '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(?:[-*•]|\d+[.)])\s+/, '')
    .replace(/^["'“‘`[(]+|["'”’`\])]+$/g, '')
    .replace(/[.]+$/, '')
    .slice(0, 500)
    .trim();

/** For each asked text, the index of the item that carries it (by text), or -1; an item is used once. */
function byText(asked: readonly string[], items: ReadonlyArray<{ text: string }>): number[] {
  const where = new Map<string, number[]>();
  items.forEach((it, i) => {
    const k = alignKey(it.text);
    (where.get(k) ?? where.set(k, []).get(k)!).push(i);
  });
  return asked.map((t) => where.get(alignKey(t))?.shift() ?? -1);
}

/**
 * The item of each asked text: by text when every item is one of the asked texts, else by position when the counts are
 * equal. `problem` says why an answer cannot be read (too many items, or fewer that cannot be told apart by their text);
 * `index[i]` is -1 for a text the judge gave no verdict for.
 */
export function alignItems(asked: readonly string[], items: ReadonlyArray<{ text: string }>): { index: number[]; by: 'text' | 'position'; problem?: string } {
  const found = byText(asked, items);
  const matched = found.filter((i) => i >= 0).length;
  // every item answers one of the asked texts: its text says which (a dropped claim has no verdict, a reordered answer is put back)
  if (matched === items.length && items.length > 0) return { index: found, by: 'text' };
  if (items.length === asked.length) return { index: asked.map((_, i) => i), by: 'position' };
  const index = asked.map((_, i) => (i < items.length ? i : -1));
  if (!items.length) return { index, by: 'position', problem: `items must hold one item for each of the ${asked.length} given, in the order given; there are none` };
  return {
    index,
    by: 'position',
    problem: `items must hold exactly one item for each of the ${asked.length} given, in the order given, with the given text unchanged as "text"; there are ${items.length} and ${items.length - matched} of them cannot be matched by their text`,
  };
}
