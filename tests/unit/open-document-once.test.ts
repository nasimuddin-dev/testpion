import { beforeAll, describe, expect, it } from 'vitest';

// An item opened by a double click asks for its tab twice, before the editor has loaded: it gets one tab, not two.
beforeAll(() => {
  const kept = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage ??= { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) };
});

describe('the tab of an opened item', () => {
  it('is found again at once; another item, a new document and a closed tab get their own', async () => {
    const { routeDoc, useDocs } = await import('../../apps/desktop/src/lib/docs.js');
    for (const [view, key] of [['mcp', 'serverId'], ['graphql', 'savedId'], ['dataset', 'dataset']] as const) {
      const first = routeDoc(view, { [key]: 'a' });
      expect(routeDoc(view, { [key]: 'a' })).toBe(first);
      const other = routeDoc(view, { [key]: 'b' });
      expect(other).not.toBe(first);
      expect(routeDoc(view, { newDoc: true })).not.toBe(other);
      expect(useDocs.getState().docs[view]).toHaveLength(3);
      useDocs.getState().close(view, other!);
      expect(useDocs.getState().docs[view]).toHaveLength(2);
      const again = routeDoc(view, { [key]: 'b' });
      expect(useDocs.getState().docs[view]).toContain(again);
      expect(useDocs.getState().docs[view]).toHaveLength(3);
      // the first document's id is used again once all are closed: a new blank one is not taken for the item it showed before
      for (const d of [...useDocs.getState().docs[view]!]) useDocs.getState().close(view, d);
      const blank = routeDoc(view, { newDoc: true });
      expect(blank).toBe(first);
      expect(routeDoc(view, { [key]: 'a' })).not.toBe(blank);
    }
  });
});
