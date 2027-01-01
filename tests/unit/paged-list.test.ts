import { describe, expect, it } from 'vitest';
import { pagedList, withPage, type Page } from '../../apps/desktop/src/lib/paged.js';

// The pages of History and Traces: late answers, a page asked for twice, entries that moved while it was read.
type Row = { id: string };
const rows = (...ids: string[]): Row[] => ids.map((id) => ({ id }));
const later = () => {
  let done!: (p: Page<Row>) => void;
  const answer = new Promise<Page<Row>>((ok) => (done = ok));
  return { answer, done: (...ids: string[]) => done({ items: rows(...ids), total: 9 }) };
};

describe('a list read page by page', () => {
  it('an answer to an older filter that comes last is left out', async () => {
    const list = pagedList<Row>();
    const [a, b] = [later(), later()];
    const first = list.page(true, () => a.answer);
    const second = list.page(true, () => b.answer);
    b.done('new');
    a.done('old');
    expect([await first, (await second)?.items]).toEqual([undefined, rows('new')]);
  });

  it('asks for the next page once, from where the last one ended', async () => {
    const list = pagedList<Row>();
    await list.page(true, async () => ({ items: rows('a', 'b'), total: 9 }));
    const asked: number[] = [];
    const next = later();
    const read = (offset: number) => (asked.push(offset), next.answer);
    const pages = [list.page(false, read), list.page(false, read), list.page(false, read)];
    next.done('b', 'c');
    expect((await Promise.all(pages)).map((p) => p?.items.length)).toEqual([2, undefined, undefined]);
    await list.page(false, async (offset) => (asked.push(offset), { items: [], total: 9 }));
    // (nothing came: the end, whatever the total says)
    expect(await list.page(false, async (offset) => (asked.push(offset), { items: [], total: 9 }))).toBeUndefined();
    expect(asked).toEqual([2, 4]);
    expect((await list.page(true, async (offset) => (asked.push(offset), { items: rows('z'), total: 1 })))?.items).toEqual(rows('z'));
    expect(asked).toEqual([2, 4, 0]);
  });

  it('a new filter overtakes a page on its way; one that failed can be asked for again', async () => {
    const list = pagedList<Row>();
    await list.page(true, async () => ({ items: rows('a'), total: 9 }));
    const slow = later();
    const page = list.page(false, () => slow.answer);
    expect((await list.page(true, async () => ({ items: rows('x'), total: 9 })))?.items).toEqual(rows('x'));
    slow.done('b');
    expect(await page).toBeUndefined();
    await expect(list.page(false, async () => Promise.reject(new Error('gone')))).rejects.toThrow('gone');
    expect((await list.page(false, async (offset) => ({ items: rows(`from ${offset}`), total: 9 })))?.items).toEqual(rows('from 1'));
  });

  it('lists an entry once', () => {
    expect(withPage(rows('a', 'b'), rows('b', 'c'))).toEqual(rows('a', 'b', 'c'));
  });
});
