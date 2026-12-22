import '../helpers-render-setup';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Review 2026-12-17, renderer findings 4, 7 and 10: a save that finishes after more typing keeps the newer text
 * unsaved; the HTTP tabs are kept one draft per tab (without the saved examples), drafts in the old form are still
 * read, and a draft that cannot be written is said; streams and results are kept only for what is still open.
 */
const { answers } = vi.hoisted(() => ({ answers: {} as Record<string, unknown> }));
vi.mock('../../apps/desktop/src/api', () => ({
  call: vi.fn(async (method: string) => answers[method]),
  on: vi.fn(() => () => undefined),
  asError: (e: unknown) => ({ kind: 'Error', message: String(e), what: '', why: '', suggestions: [] }),
  bridge: { kind: 'web' },
  modKey: 'Ctrl',
  isMac: false,
}));
vi.mock('sonner', () => ({ toast: Object.assign(() => undefined, { error: () => undefined, success: () => undefined, warning: () => undefined, dismiss: () => undefined }) }));

import { draftFailureMessage } from '../../apps/desktop/src/store';
import { flushDrafts, onDraftWriteFailure, saveDraft } from '../../apps/desktop/src/lib/draft-store';
import { setDraftScope } from '../../apps/desktop/src/lib/ws-scope';
import { adoptSaved, clearDrafts, dirtyCollectionIds, editDraft, markSaved, patchDraft, useCollectionDrafts } from '../../apps/desktop/src/lib/collection-draft';
import { appendStreamChunk } from '../../apps/desktop/src/lib/send-result';
import { draftOfTab, hydrateExamples, persistTabs, setResultOf, tabAfterSave, tabDraftKey, tabsOfDraft, useRestTabs, withExamples, type DraftIo } from '../../apps/desktop/src/views/rest/tabs-store';
import { blankRequest, type RestTab } from '../../apps/desktop/src/views/rest/types';
import type { Collection } from '../../apps/desktop/src/types';

const tab = (id: string, over: Partial<RestTab> = {}): RestTab => ({ ...blankRequest(), id, name: id, ...over });
const stored = (key: string) => {
  const raw = localStorage.getItem(`aps.draft.ws:${key}`);
  return raw === null ? undefined : JSON.parse(raw);
};

describe('a save that finishes after more typing', () => {
  const saved = { name: 'Get pets', collectionId: 'c1', requestId: 'r1', base: 'snapshot' };

  it('leaves a request tab clean only when it still holds what was sent', () => {
    const sent = tab('t1', { name: 'Get pets', dirty: true, request: { ...blankRequest().request, url: 'https://api.test/pets' } });
    expect(tabAfterSave(sent, sent, saved)).toMatchObject({ dirty: false, base: 'snapshot', collectionId: 'c1', requestId: 'r1', saveNear: undefined });
    // typed while the save was under way: the tab keeps the newer URL and stays unsaved
    const typed = { ...sent, request: { ...sent.request, url: 'https://api.test/pets?limit=5' } };
    const after = tabAfterSave(typed, sent, saved);
    expect(after.dirty).toBe(true);
    expect(after.request.url).toBe('https://api.test/pets?limit=5');
    expect(after).toMatchObject({ base: 'snapshot', requestId: 'r1' });
    // a script typed meanwhile counts too
    expect(tabAfterSave({ ...sent, testScript: 'tp.test()' }, sent, saved).dirty).toBe(true);
  });

  it('keeps what was typed into a collection’s settings while they were saved', () => {
    const col = (over: Partial<Collection> = {}): Collection => ({ schemaVersion: '1.0', id: 'c1', name: 'API', version: 1, variables: [], items: [], updatedAt: '', ...over }) as Collection;
    const entry = () => useCollectionDrafts.getState().entries.c1!;
    clearDrafts();
    adoptSaved(col());
    editDraft({ ...entry().draft, testScript: 'one' });
    const sent = entry().draft;
    // … the save is under way, and the person types on
    editDraft({ ...entry().draft, testScript: 'one two' });
    markSaved(sent);
    expect(entry().draft.testScript).toBe('one two');
    expect(entry().base.testScript).toBe('one');
    expect(dirtyCollectionIds(useCollectionDrafts.getState().entries)).toEqual(['c1']);
    // a rename that was saved goes into the draft as it is now, not as it was when the rename began
    patchDraft('c1', { name: 'Renamed' });
    expect(entry().draft).toMatchObject({ name: 'Renamed', testScript: 'one two' });
    // nothing typed meanwhile: saved means clean
    markSaved(entry().draft);
    expect(dirtyCollectionIds(useCollectionDrafts.getState().entries)).toEqual([]);
  });
});

describe('the HTTP tabs are kept one draft per tab', () => {
  const fakeIo = () => {
    const log: string[] = [];
    const values: Record<string, unknown> = {};
    const io: DraftIo = { save: (k, v) => (log.push(`save ${k}`), void (values[k] = v)), drop: (k) => (log.push(`drop ${k}`), void delete values[k]) };
    return { io, log, values };
  };

  it('an edit writes its own tab and the index, not every open tab', () => {
    const { io, log, values } = fakeIo();
    const kept = new Set<string>();
    const a = tab('a');
    const b = tab('b', { requestId: 'r1', collectionId: 'c1', examples: [{ id: 'e1', name: 'ok', response: { body: 'x'.repeat(1000) } }] as never });
    persistTabs(io, kept, undefined, [a, b], 'a');
    expect(log).toEqual(['save rest:tab:a', 'save rest:tab:b', 'save rest']);
    expect(values.rest).toEqual({ v: 2, ids: ['a', 'b'], active: 'a' });
    // saved examples (whole response bodies) are not in the draft
    expect(values[tabDraftKey('b')]).not.toHaveProperty('examples');
    expect(draftOfTab(b)).toMatchObject({ id: 'b', requestId: 'r1' });
    expect(b.examples).toHaveLength(1);

    log.length = 0;
    const a2 = { ...a, name: 'edited' };
    persistTabs(io, kept, [a, b], [a2, b], 'a');
    expect(log).toEqual(['save rest:tab:a', 'save rest']);

    // a closed tab's draft goes
    log.length = 0;
    persistTabs(io, kept, [a2, b], [b], 'b');
    expect(log).toEqual(['drop rest:tab:a', 'save rest']);
    expect(values.rest).toEqual({ v: 2, ids: ['b'], active: 'b' });
  });

  it('reads a draft in either form', () => {
    const a = tab('a');
    const b = tab('b');
    // up to 0.60.1: every tab in one entry
    expect(tabsOfDraft({ tabs: [a, b] }, () => undefined)).toEqual([a, b]);
    // now: an index and one entry per tab (a tab whose entry is gone is left out)
    const entries: Record<string, RestTab> = { [tabDraftKey('b')]: b, [tabDraftKey('a')]: a };
    expect(tabsOfDraft({ ids: ['b', 'missing', 'a'] }, (k) => entries[k])).toEqual([b, a]);
    expect(tabsOfDraft(undefined, () => undefined)).toEqual([]);
  });

  it('tabs of a draft in the old form survive: they open, and the next change moves all of them to the new form', () => {
    const a = tab('a', { name: 'Old A' });
    const b = tab('b', { name: 'Old B', dirty: true });
    localStorage.setItem('aps.draft.ws:old:rest', JSON.stringify({ tabs: [a, b], active: 'b' }));
    setDraftScope('old');
    expect(useRestTabs.getState().tabs.map((t) => t.name)).toEqual(['Old A', 'Old B']);
    expect(useRestTabs.getState().active).toBe('b');
    // one tab is edited …
    useRestTabs.getState().setTabs((ts) => ts.map((t) => (t.id === 'b' ? { ...t, name: 'Edited B' } : t)));
    flushDrafts();
    // … and both have their own entry (the untouched one too: the old entry no longer holds it)
    expect(stored('old:rest')).toEqual({ v: 2, ids: ['a', 'b'], active: 'b' });
    expect(stored('old:rest:tab:a')).toMatchObject({ id: 'a', name: 'Old A' });
    expect(stored('old:rest:tab:b')).toMatchObject({ id: 'b', name: 'Edited B', dirty: true });
    // another workspace and back: the same tabs
    setDraftScope('other');
    expect(useRestTabs.getState().tabs.map((t) => t.name)).not.toContain('Old A');
    setDraftScope('old');
    expect(useRestTabs.getState().tabs.map((t) => t.name)).toEqual(['Old A', 'Edited B']);
    expect(useRestTabs.getState().active).toBe('b');
  });

  it('the saved examples of a tab that came back from its draft are read again', async () => {
    const examples = [{ id: 'e1', name: 'ok' }];
    const tabs = [tab('a', { collectionId: 'c1', requestId: 'r1' }), tab('b'), tab('c', { collectionId: 'c1', requestId: 'r2', examples: [] })];
    const out = withExamples(tabs, (c, r) => (c === 'c1' && r === 'r1' ? (examples as never) : undefined));
    expect(out[0]!.examples).toEqual(examples);
    // an unsaved tab and a tab that has its examples are left as they are
    expect(out[1]).toBe(tabs[1]);
    expect(out[2]).toBe(tabs[2]);
    expect(withExamples(out, () => undefined)).toBe(out);

    answers['col.get'] = { id: 'c1', items: [{ kind: 'http', id: 'r1', name: 'R', request: { method: 'GET', url: '/' }, examples }] };
    useRestTabs.setState({ tabs: [tabs[0]!], active: 'a' });
    await hydrateExamples();
    expect(useRestTabs.getState().tabs[0]!.examples).toEqual(examples);
  });

  it('a draft that cannot be written is said, once in a while', () => {
    const failed: string[] = [];
    // (what the tests above left to write goes first)
    setDraftScope('full');
    flushDrafts();
    onDraftWriteFailure((k) => failed.push(k));
    const real = localStorage.setItem;
    localStorage.setItem = () => {
      throw new Error('QuotaExceededError');
    };
    try {
      saveDraft('rest:tab:x', { big: true });
      flushDrafts();
    } finally {
      localStorage.setItem = real;
    }
    expect(failed).toEqual(['aps.draft.ws:full:rest:tab:x']);
    // the message: now, not again with every keystroke, and again later
    expect(draftFailureMessage(1_000_000)).toMatch(/could not be kept/);
    expect(draftFailureMessage(1_001_000)).toBe(false);
    expect(draftFailureMessage(1_000_000 + 6 * 60_000)).toMatch(/Ctrl\+S/);
  });
});

describe('streams and results are kept only for what is still open', () => {
  beforeEach(() => useRestTabs.setState({ tabs: [tab('open')], active: 'open', results: {} }));

  it('chunks of a send this view did not start (or that finished) are not collected', () => {
    const streams: Record<string, string> = { mine: '' };
    appendStreamChunk(streams, 'mine', 'data: 1\n');
    appendStreamChunk(streams, 'someone-else', 'data: x\n');
    expect(streams).toEqual({ mine: 'data: 1\n' });
    // the text of one response stops growing at the limit
    appendStreamChunk(streams, 'mine', 'abcdefgh', 12);
    expect(streams.mine).toBe('data: 1\nabcd');
    appendStreamChunk(streams, 'mine', 'more', 12);
    expect(streams.mine).toHaveLength(12);
  });

  it('the response of a tab that was closed meanwhile is not kept', () => {
    setResultOf('open', { error: { kind: 'Error', message: 'x' } } as never);
    setResultOf('closed', { error: { kind: 'Error', message: 'x' } } as never);
    expect(Object.keys(useRestTabs.getState().results)).toEqual(['open']);
  });
});
