import '../helpers-render-setup';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { latestOnly } from '../../apps/desktop/src/lib/latest';
import { keptByField } from '../../apps/desktop/src/lib/shortcuts';

/**
 * Review 2026-12-17, renderer findings 8, 9, 11 and 12: a save conflict settled with the version on disk is not a
 * successful save of the caller's version; only the answer to the latest question is shown; Alt+arrow stays with the
 * field being typed in; and a paste into the code editor is text, not a request to import.
 */
vi.mock('sonner', () => ({ toast: Object.assign(() => undefined, { error: () => undefined, success: () => undefined, warning: () => undefined, dismiss: () => undefined }) }));

const src = (p: string) => readFileSync(join(__dirname, '../../apps/desktop/src', p), 'utf8');

describe('a save conflict settled with the version on disk', () => {
  let api: typeof import('../../apps/desktop/src/api');
  const invoked: Array<[string, unknown]> = [];
  let refuse = true;

  beforeAll(async () => {
    // the desktop bridge, as the preload gives it to the page
    (globalThis as unknown as { aps: unknown }).aps = {
      kind: 'electron',
      platform: 'win32',
      on: () => () => undefined,
      invoke: async (method: string, params: unknown) => {
        invoked.push([method, params]);
        if (method === 'col.save' && refuse && (params as { etag?: string }).etag) throw Object.assign(new Error('changed on disk'), { kind: 'ConflictError', details: { what: 'Pets API' } });
        return { saved: true };
      },
    };
    api = await import('../../apps/desktop/src/api');
  });

  it('is not a saved result: the caller gets an error it can tell apart, with the version on disk', async () => {
    const theirs = { id: 'c1', name: 'Theirs' };
    api.setConflictHandler(async () => ({ taken: 'theirs', theirs }));
    const outcome = await api.call('col.save', { id: 'c1', etag: 'old' }).then(
      () => 'saved',
      (e) => e,
    );
    // (it used to resolve with the version on disk, and the caller said "Saved" and marked its edits clean)
    expect(outcome).not.toBe('saved');
    expect(api.isConflictResolved(outcome)).toBe(true);
    expect((outcome as { details: unknown }).details).toEqual({ taken: 'theirs', theirs });
    expect(api.isConflictResolved(new Error('x'))).toBe(false);
    expect(api.isConflictResolved(Object.assign(new Error('x'), { kind: 'ConflictError' }))).toBe(false);
  });

  it('"Keep mine" saves again and is a save; Cancel fails with the conflict', async () => {
    invoked.length = 0;
    api.setConflictHandler(async ({ params }) => ({ params: { ...(params as object), etag: undefined } }));
    expect(await api.call('col.save', { id: 'c1', etag: 'old' })).toEqual({ saved: true });
    expect(invoked).toEqual([
      ['col.save', { id: 'c1', etag: 'old' }],
      ['col.save', { id: 'c1', etag: undefined }],
    ]);
    api.setConflictHandler(async () => undefined);
    await expect(api.call('col.save', { id: 'c1', etag: 'old' })).rejects.toMatchObject({ kind: 'ConflictError' });
    api.setConflictHandler(undefined);
  });

  it('is not reported as a failure (the person chose it and was told), and the editors show the version on disk', async () => {
    const { toastError, useApp } = await import('../../apps/desktop/src/store');
    const toasts: unknown[] = [];
    const real = useApp.getState().toast;
    useApp.setState({ toast: ((...a: unknown[]) => void toasts.push(a)) as never });
    try {
      toastError(api.conflictResolved('theirs', {}));
      expect(toasts).toEqual([]);
    } finally {
      useApp.setState({ toast: real });
    }
    expect(src('lib/error-capture.ts')).toMatch(/kind === 'CancelledError' \|\| kind === 'ConflictResolved'/);
    // the request tab, the collection's settings and the environment reload instead of saying "Saved"
    expect(src('views/RestView.tsx')).toMatch(/if \(!isConflictResolved\(e\)\) throw e;[\s\S]{0,260}reloadRestTab\(tab\.id\)/);
    expect(src('views/CollectionsView.tsx')).toMatch(/if \(isConflictResolved\(e\)\) return \(discardDraft\(draft\.id\), await load\(\), true\);/);
    expect(src('views/EnvironmentsView.tsx')).toMatch(/if \(!isConflictResolved\(e\)\) throw e;[\s\S]{0,200}tabs\.setDFor\(tabId, null\);/);
  });
});

describe('only the answer to the latest question is shown', () => {
  it('an earlier question that answers later is dropped', async () => {
    const latest = latestOnly();
    const shown: string[] = [];
    let first!: (v: string) => void;
    let second!: (v: string) => void;
    void latest(new Promise<string>((r) => (first = r))).then((v) => shown.push(v));
    void latest(new Promise<string>((r) => (second = r))).then((v) => shown.push(v));
    second('trace B');
    first('trace A');
    await new Promise((r) => setTimeout(r, 0));
    expect(shown).toEqual(['trace B']);
  });

  it('an overtaken failure is dropped too; the latest one is passed on', async () => {
    const latest = latestOnly();
    const seen: string[] = [];
    let failFirst!: (e: Error) => void;
    void latest(new Promise<string>((_r, j) => (failFirst = j))).then(
      (v) => seen.push(v),
      (e: Error) => seen.push(`error ${e.message}`),
    );
    const last = latest(Promise.reject(new Error('gone'))).then(
      (v) => seen.push(String(v)),
      (e: Error) => seen.push(`error ${e.message}`),
    );
    failFirst(new Error('old'));
    await last;
    await new Promise((r) => setTimeout(r, 0));
    expect(seen).toEqual(['error gone']);
  });

  it('the views that ask about what is selected use it', () => {
    expect(src('views/TracesView.tsx')).toMatch(/latestTrace\(call<Trace \| null>\('traces\.get', \{ id: sel \}\)\)\.then\(setTrace\)/);
    expect(src('views/HistoryView.tsx')).toMatch(/latestCompare\(call<Compared>\('history\.compare'/);
    const tests = src('views/TestsView.tsx');
    expect(tests).toMatch(/latestPreview\(path \? call\('tests\.preview', \{ path \}\)/);
    // every preview of the Tests view goes through the one guarded loader
    expect(tests.match(/call\('tests\.preview'/g)).toHaveLength(1);
    // problems of a text that changed meanwhile are not marked on the newer text
    expect(src('editor-intel.ts')).toMatch(/if \(model\.isDisposed\(\) \|\| model\.getVersionId\(\) !== version\) return;/);
  });
});

describe('keys and pastes that belong to the field being typed in', () => {
  it('Alt with an arrow is the field’s while typing (Back and Forward work outside fields)', () => {
    expect(keptByField('Alt+←')).toBe(true);
    expect(keptByField('Alt+→')).toBe(true);
    expect(keptByField('Alt+Shift+↓')).toBe(true);
    expect(keptByField('?')).toBe(true);
    // shortcuts that work everywhere stay shortcuts
    expect(keptByField('Mod+P')).toBe(false);
    expect(keptByField('Mod+Alt+←')).toBe(false);
    expect(keptByField('F8')).toBe(false);
    expect(src('lib/key-commands.ts')).toMatch(/if \(!id \|\| \(keptByField\(combo\) && isTyping\(e\.target\)\)\) return;/);
  });

  it('the code editor is a field: a request pasted into it is text', async () => {
    const { isField } = await import('../../apps/desktop/src/lib/key-commands');
    const inMonaco = { tagName: 'DIV', closest: (sel: string) => (sel === '.monaco-editor' ? {} : null) };
    expect(isField(inMonaco)).toBe(true);
    expect(isField({ tagName: 'INPUT' })).toBe(true);
    expect(isField({ tagName: 'DIV', isContentEditable: true })).toBe(true);
    expect(isField({ tagName: 'DIV', closest: () => null })).toBe(false);
    expect(isField(null)).toBe(false);
    const rest = src('views/RestView.tsx');
    // (the paste-to-import handler looked for an editor that is no longer the app's)
    expect(rest).not.toMatch(/\.cm-editor/);
    expect(rest).toMatch(/const isEditable = isTyping;/);
  });
});
