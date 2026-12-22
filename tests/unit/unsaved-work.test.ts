import '../helpers-render-setup';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Review 2026-12-17, renderer findings 1, 3, 5 and 6 and the typed secret values: unsaved work is registered in one
 * place (lib/unsaved-work.ts), every tab strip asks the same question before it drops some, a view that holds edits
 * only in memory stays mounted, another workspace or closing the window asks first, a save that answers late goes to
 * the tab it was made for, and a refresh in the background does not wipe what is typed.
 */
vi.mock('../../apps/desktop/src/api', () => ({
  call: vi.fn(async () => undefined),
  on: vi.fn(() => () => undefined),
  asError: (e: unknown) => ({ kind: 'Error', message: String(e), what: '', why: '', suggestions: [] }),
  isConflictResolved: () => false,
  bridge: { kind: 'web' },
  modKey: 'Ctrl',
  isMac: false,
}));
vi.mock('sonner', () => ({ toast: Object.assign(() => undefined, { error: () => undefined, success: () => undefined, warning: () => undefined, dismiss: () => undefined }) }));

import { useApp } from '../../apps/desktop/src/store';
import {
  closeLibraryTabs,
  closingTabs,
  confirmCloseUnsaved,
  discardQuestion,
  forgetUnsaved,
  mayDropUnsaved,
  setUnsaved,
  unloadDecision,
  unsavedItems,
  useUnsavedWork,
  volatileViews,
} from '../../apps/desktop/src/lib/unsaved-work';
import { dirtyClosing, draftTarget } from '../../apps/desktop/src/lib/library-tabs';
import { followSaved } from '../../apps/desktop/src/lib/same-data';
import { secretsKey, withTypedSecrets, withoutTypedSecrets } from '../../apps/desktop/src/lib/env-secrets';
import { closeEditorTabs, type EditorTab } from '../../apps/desktop/src/components/EditorTabs';
import { closeRestTabs, useRestTabs } from '../../apps/desktop/src/views/rest/tabs-store';
import { blankRequest } from '../../apps/desktop/src/views/rest/types';

const src = (p: string) => readFileSync(join(__dirname, '../../apps/desktop/src', p), 'utf8');
const dialog = () => useApp.getState().dialog;
/** Let the question come up, then answer it. */
const answer = async (id: 'ok' | 'cancel') => {
  await Promise.resolve();
  const d = dialog();
  d?.resolve(id);
  return d;
};

beforeEach(() => {
  forgetUnsaved();
  useApp.getState().set({ dialog: undefined });
});

describe('unsaved work is registered in one place', () => {
  it('lists what is unsaved and names the views that must stay mounted for it', () => {
    setUnsaved('tests', { view: 'tests', label: 'tests/login.yaml', volatile: true });
    setUnsaved('rest', { view: 'rest', label: 'Get pets' });
    expect(unsavedItems().map((i) => i.key)).toEqual(['tests', 'rest']);
    // only what the window alone holds is lost with the view, the workspace or the window
    expect(unsavedItems({ volatile: true }).map((i) => i.label)).toEqual(['tests/login.yaml']);
    expect(volatileViews(unsavedItems())).toEqual(['tests']);
    expect(useUnsavedWork.getState().views).toBe('tests');
    setUnsaved('tests', undefined);
    expect(useUnsavedWork.getState().views).toBe('');
  });

  it('the view host keeps such a view mounted (App reads the registry)', () => {
    const app = src('App.tsx');
    expect(app).toMatch(/useUnsavedWork\(\(u\) => u\.views\)/);
    expect(app).toMatch(/const mounted = useMemo\([\s\S]{0,260}unsavedViews/);
    // unsaved test files are registered as kept in memory only
    expect(src('views/TestsView.tsx')).toMatch(/useUnsaved\('tests', unsavedFiles\.length > 0[^\n]*volatile: true/);
  });
});

describe('one question before unsaved changes are dropped', () => {
  it('has the same words for every tab strip', () => {
    expect(discardQuestion(['Get pets'])).toEqual({
      title: 'Unsaved changes',
      message: '"Get pets" has unsaved changes.',
      detail: 'Close anyway and discard them? Save with Ctrl+S to keep them.',
      confirmLabel: 'Discard changes',
    });
    expect(discardQuestion(['a', 'b']).message).toBe('2 of the tabs you are closing have unsaved changes.');
    expect(discardQuestion(['tests/a.yaml', 'the settings'], 'workspace').message).toBe('Unsaved changes would be lost: tests/a.yaml, the settings.');
    expect(discardQuestion(['x'], 'window').detail).toMatch(/^Close the window/);
  });

  it('asks nothing when nothing is unsaved', async () => {
    expect(await confirmCloseUnsaved([])).toBe(true);
    expect(dialog()).toBeUndefined();
    expect(await mayDropUnsaved('workspace')).toBe(true);
    expect(dialog()).toBeUndefined();
  });

  it('a pinned tab is not closed, and only tabs with changes are asked about', () => {
    const list = [{ id: 1, dirty: true }, { id: 2, pinned: true, dirty: true }, { id: 3 }];
    expect(closingTabs(list)).toEqual({ open: [list[0], list[2]], dirty: [list[0]] });
  });

  it('the request strip asks before it closes a tab with changes, whatever its editor', async () => {
    const closed: Array<boolean | undefined> = [];
    const tab = (over: Partial<EditorTab>): EditorTab => ({ key: 'graphql:d1', view: 'graphql', title: 'Pets query', badge: 'GQL', onClose: (confirmed) => void closed.push(confirmed), ...over });
    // without changes: closed at once
    expect(await closeEditorTabs([tab({})])).toBe(true);
    expect(closed).toEqual([true]);
    // with changes: the question; Cancel keeps the tab
    const kept = closeEditorTabs([tab({ dirty: true })]);
    const d = await answer('cancel');
    expect(d).toMatchObject({ title: 'Unsaved changes', message: '"Pets query" has unsaved changes.' });
    expect(await kept).toBe(false);
    expect(closed).toEqual([true]);
    // Discard closes it, and the editor is told the question was asked (it does not ask again)
    const gone = closeEditorTabs([tab({ dirty: true })]);
    await answer('ok');
    expect(await gone).toBe(true);
    expect(closed).toEqual([true, true]);
  });

  it('a library view (environments, load tests, evaluations, prompts) asks for the tab on screen only', async () => {
    const closed: string[][] = [];
    const tabs = { active: { id: 't1' }, close: (ids: string[]) => void closed.push(ids) };
    expect(dirtyClosing(['t2'], 't1', true)).toBe(false);
    expect(await closeLibraryTabs(tabs, ['t2'], null, { dirty: true, title: 'Staging' })).toBe(true);
    expect(await closeLibraryTabs(tabs, ['t1'], null, { dirty: false, title: 'Staging' })).toBe(true);
    expect(closed).toEqual([['t2'], ['t1']]);
    const kept = closeLibraryTabs(tabs, ['t1'], null, { dirty: true, title: 'Staging' });
    expect((await answer('cancel'))?.message).toBe('"Staging" has unsaved changes.');
    expect(await kept).toBe(false);
    expect(closed).toHaveLength(2);
    const gone = closeLibraryTabs(tabs, ['t1'], null, { dirty: true, title: 'Staging' });
    await answer('ok');
    expect(await gone).toBe(true);
    expect(closed).toHaveLength(3);
  });

  it('the HTTP tabs use that question too, and do not ask again when the strip already did', async () => {
    const t = { ...blankRequest(), name: 'Create pet', dirty: true };
    useRestTabs.setState({ tabs: [t], active: t.id });
    const kept = closeRestTabs([t.id]);
    expect(await answer('cancel')).toMatchObject({ title: 'Unsaved changes', message: '"Create pet" has unsaved changes.' });
    await kept;
    expect(useRestTabs.getState().tabs).toHaveLength(1);
    await closeRestTabs([t.id], true);
    expect(dialog()).toBeUndefined();
    expect(useRestTabs.getState().tabs).toHaveLength(0);
  });

  it('every view with tabs goes through it (no question of its own)', () => {
    expect(src('views/TestsView.tsx')).not.toMatch(/Close it and discard them/);
    expect(src('views/rest/tabs-store.ts')).not.toMatch(/confirmAction\(/);
    for (const v of ['views/LoadView.tsx', 'views/EvaluationsView.tsx', 'views/ai/Playground.tsx', 'views/EnvironmentsView.tsx'])
      expect(src(v), v).toMatch(/onClose=\{\(ids\) =>\s*void closeLibraryTabs\(/);
    // saved GraphQL requests and connections say when they have changes (the strip asks by that)
    expect(src('views/GraphQLView.tsx')).toMatch(/useSingleEditorTab\('graphql', \{[^\n]*dirty, /);
    expect(src('views/WebSocketView.tsx')).toMatch(/useSingleEditorTab\('websocket', \{[^\n]*item: savedId, dirty,/);
  });
});

describe('another workspace or closing the window asks first', () => {
  it('asks when the window holds edits nothing else has', async () => {
    setUnsaved('tests', { view: 'tests', label: 'tests/login.yaml', volatile: true });
    const stay = mayDropUnsaved('workspace');
    expect(await answer('cancel')).toMatchObject({ title: 'Unsaved changes', message: 'Unsaved changes would be lost: tests/login.yaml.' });
    expect(await stay).toBe(false);
    const go = mayDropUnsaved('workspace');
    await answer('ok');
    expect(await go).toBe(true);
  });

  it('edits kept as drafts do not ask (they are there again in that workspace)', async () => {
    setUnsaved('rest', { view: 'rest', label: 'Get pets' });
    expect(await mayDropUnsaved('workspace')).toBe(true);
    expect(dialog()).toBeUndefined();
  });

  it('every way to another workspace asks before it opens it', () => {
    const menu = src('components/WorkspaceMenu.tsx');
    expect(menu).toMatch(/const leaving = async[^\n]*mayDropUnsaved\('workspace'\)/);
    expect(menu.match(/void act\(\(\) => call\('ws\.open'/g)).toBeNull();
    expect(menu).toMatch(/dialog\.mode !== 'rename' && !\(await mayDropUnsaved\('workspace'\)\)/);
    const commands = src('menu-commands.ts');
    expect(commands).toMatch(/case 'open-workspace': \{[\s\S]{0,200}mayDropUnsaved\('workspace'\)[\s\S]{0,120}call\('ws\.open'/);
    expect(commands).toMatch(/mayDropUnsaved\('workspace'\)\)\) return;\s*await call\('ws\.create'/);
  });

  it('the window stops its close only where that is safe, and never in an automated run', () => {
    const base = { volatile: 1, allowed: false, capture: false, guarded: true };
    expect(unloadDecision(base)).toBe('ask');
    expect(unloadDecision({ ...base, volatile: 0 })).toBe('go');
    expect(unloadDecision({ ...base, capture: true })).toBe('go');
    // the person agreed (the close asked for after Discard)
    expect(unloadDecision({ ...base, allowed: true })).toBe('go');
    // a desktop shell that does not answer for quit / reload / update yet
    expect(unloadDecision({ ...base, guarded: false })).toBe('go');
    expect(src('App.tsx')).toMatch(/installCloseGuard\(\)/);
  });
});

describe('a save that answers late goes to its own tab', () => {
  it('the editor is changed only while that tab is still on screen', () => {
    expect(draftTarget('t1', 't1')).toBe('screen');
    expect(draftTarget('t1', 't2')).toBe('stored');
    // Environments: the tab that was saved, not the one on screen when the save answers
    const env = src('views/EnvironmentsView.tsx');
    expect(env).toMatch(/const tabId = tabs\.active\.id;/);
    expect(env).toMatch(/tabs\.setDFor\(tabId, null\); \/\/ saved/);
    expect(env).not.toMatch(/tabs\.setD\(null\)/);
    // Tests: the file that was written, not the file on screen
    expect(src('views/TestsView.tsx')).toMatch(/await call\('tests\.write', \{ path: file, content \}\);\s*\/\/[^\n]*\n\s*if \(draftTarget\(file, fileRef\.current \?\? ''\) === 'screen'\)/);
  });
});

describe('the Environments view keeps what is typed', () => {
  it('workspace and global variables follow what is saved only while they have no edits', () => {
    const saved = [{ key: 'baseUrl', value: 'a' }];
    const refreshed = [
      { key: 'baseUrl', value: 'a' },
      { key: 'token', value: 'x' },
    ];
    // untouched: the refreshed list
    expect(followSaved(saved, saved, refreshed)).toBe(refreshed);
    expect(followSaved([{ value: 'a', key: 'baseUrl' }], saved, refreshed)).toBe(refreshed);
    // edited: the edits stay
    const typed = [{ key: 'baseUrl', value: 'typed' }];
    expect(followSaved(typed, saved, refreshed)).toBe(typed);
    const env = src('views/EnvironmentsView.tsx');
    expect(env).toMatch(/setWsVars\(\(cur\) => followSaved\(cur, was, now\)\)/);
    expect(env).toMatch(/setGlobals\(\(cur\) => followSaved\(cur, was, now\)\)/);
  });

  it('typed secret values are kept per tab, in memory only, and count as unsaved', () => {
    const a = secretsKey('tab1', 'env1');
    const b = secretsKey('tab2', 'env2');
    let byTab = withTypedSecrets({}, a, { apiKey: 's3cret', empty: '' });
    byTab = withTypedSecrets(byTab, b, { token: 't' });
    // another tab's values are untouched; empty values are not kept
    expect(byTab).toEqual({ [a]: { apiKey: 's3cret' }, [b]: { token: 't' } });
    // a tab reused for another environment does not show the first one's values
    expect(byTab[secretsKey('tab1', 'env2')]).toBeUndefined();
    // saved: that tab's values go; closed: every value of the tab
    expect(withoutTypedSecrets(byTab, { keys: [a] })).toEqual({ [b]: { token: 't' } });
    expect(withoutTypedSecrets(byTab, { tabs: ['tab2'] })).toEqual({ [a]: { apiKey: 's3cret' } });
    expect(withTypedSecrets(byTab, a, {})).toEqual({ [b]: { token: 't' } });

    // never in localStorage, a draft or a persisted store: the module keeps a plain in-memory store
    const store = src('lib/env-secrets.ts');
    expect(store.match(/^import .*$/gm)).toEqual(["import { create } from 'zustand';", "import { afterScopeChange } from './ws-scope';"]);
    expect(store.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')).not.toMatch(/localStorage|saveDraft|persist|sticky/i);
    const env = src('views/EnvironmentsView.tsx');
    // a tab switch or a refresh of the environments no longer clears them
    expect(env).not.toMatch(/setSecretValues\(\{\}\)/);
    expect(env).toMatch(/const dirty = \([^\n]*\) \|\| Object\.keys\(secretValues\)\.length > 0;/);
    expect(env).toMatch(/useUnsaved\('env-secrets', typedTabs > 0,[^\n]*volatile: true/);
  });
});
