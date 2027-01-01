/**
 * A list read page by page as it is scrolled (History, Traces). Three things go wrong without it: an answer to an older
 * filter arrives last and replaces the newer list; the end of the list, drawn again while its next page is on the way,
 * asks for the same page a second time; and entries that came in meanwhile push the ones shown onto the next page.
 */
export interface Page<T> {
  items: T[];
  total: number;
}

export function pagedList<T extends { id: string }>() {
  let seq = 0;
  let busy = false;
  let ended = false;
  let offset = 0;
  return {
    /** The first page again (`reset`) or the next one; undefined when it was overtaken, or the next one is on its way already. */
    async page(reset: boolean, read: (offset: number) => Promise<Page<T>>): Promise<Page<T> | undefined> {
      if (!reset && (busy || ended)) return undefined;
      const mine = ++seq;
      busy = true;
      try {
        const at = reset ? 0 : offset;
        const r = await read(at);
        if (mine !== seq) return undefined;
        // (counted by what was read, not by what is shown: a page of entries already listed must not be asked for again)
        offset = at + r.items.length;
        ended = !r.items.length;
        return r;
      } finally {
        if (mine === seq) busy = false;
      }
    },
  };
}

/** The list with the next page behind it, each entry once. */
export function withPage<T extends { id: string }>(shown: T[], next: T[]): T[] {
  const have = new Set(shown.map((x) => x.id));
  return [...shown, ...next.filter((x) => !have.has(x.id))];
}
