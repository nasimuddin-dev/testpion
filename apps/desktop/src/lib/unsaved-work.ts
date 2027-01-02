import { useEffect } from 'react';
import { create } from 'zustand';
import { bridge } from '../api';
import { confirmAction } from '../store';
import { dirtyClosing } from './library-tabs';

/**
 * Unsaved work, in one place. Every editor that holds edits says so here (`setUnsaved` / `useUnsaved`), and everything
 * that could drop them asks here:
 *
 * - closing a tab (any strip: requests, test files, environments, load tests …): `confirmCloseUnsaved`, the one
 *   question, with the app's dialog;
 * - what is lost when its view goes (`volatile`: kept in the window's memory only — test files, a collection's
 *   settings, the settings page, typed secret values): the view stays mounted while it has some (`volatileViews`, read
 *   by App), and opening another workspace or closing the window asks first (`mayDropUnsaved`, the close guard).
 *
 * Edits that are kept as drafts per workspace (request tabs, an environment's variables) are not volatile: a restart
 * or another workspace brings them back, so only closing their tab asks.
 */
export interface UnsavedItem {
  /** Who holds it (one entry per holder: `tests`, `collection-settings`, `env-secrets` …). */
  key: string;
  /** The view that shows it (it stays mounted while the edits are volatile). */
  view: string;
  /** What has the edits, in words: `tests/login.yaml`, `The settings of "Veterinary API"`. */
  label: string;
  /** Lost when the view unmounts, another workspace opens or the window closes. */
  volatile?: boolean;
}

const items = new Map<string, UnsavedItem>();
const same = (a: UnsavedItem | undefined, b: UnsavedItem | undefined) => a?.view === b?.view && a?.label === b?.label && !!a?.volatile === !!b?.volatile;

/** The views kept mounted for their volatile edits, as one text (a stable value for a selector). */
export const useUnsavedWork = create<{ views: string }>(() => ({ views: '' }));

/** The views that hold volatile edits (each once, in the order they were registered). */
export const volatileViews = (list: UnsavedItem[]): string[] => [...new Set(list.filter((i) => i.volatile).map((i) => i.view))];

/** Say that a holder has unsaved edits (an item), or has none any more (undefined). */
export function setUnsaved(key: string, item: Omit<UnsavedItem, 'key'> | undefined): void {
  const next = item && { ...item, key };
  if (same(items.get(key), next) && items.has(key) === !!next) return;
  if (next) items.set(key, next);
  else items.delete(key);
  const views = volatileViews([...items.values()]).join(',');
  if (views !== useUnsavedWork.getState().views) useUnsavedWork.setState({ views });
}

/** Everything unsaved now; `volatile`: only what a workspace switch or closing the window would lose. */
export const unsavedItems = (o: { volatile?: boolean } = {}): UnsavedItem[] => [...items.values()].filter((i) => !o.volatile || i.volatile);

/** Forget everything (tests; the views unregister themselves when they unmount). */
export const forgetUnsaved = (): void => {
  items.clear();
  useUnsavedWork.setState({ views: '' });
};

/** A component's unsaved edits, registered while `dirty` (and gone with the component). */
export function useUnsaved(key: string, dirty: boolean, label: string, o: { view: string; volatile?: boolean }): void {
  const { view, volatile } = o;
  useEffect(() => {
    if (!dirty) return;
    setUnsaved(key, { view, label, volatile });
    return () => setUnsaved(key, undefined);
  }, [key, dirty, label, view, volatile]);
}

/** What is about to happen to unsaved edits (`item`: another one is opened in the same place). */
export type Dropping = 'close' | 'item' | 'workspace' | 'window' | 'reload';

/** The words of the one question, for what would be lost (`names`) and what is about to happen. */
export function discardQuestion(names: string[], doing: Dropping = 'close'): { title: string; message: string; detail: string; confirmLabel: string } {
  const listed = `${names.slice(0, 4).join(', ')}${names.length > 4 ? ` and ${names.length - 4} more` : ''}`;
  const message =
    doing !== 'close' && doing !== 'item' ? `Unsaved changes would be lost: ${listed}.` : names.length === 1 ? `"${names[0]}" has unsaved changes.` : `${names.length} of the tabs you are closing have unsaved changes.`;
  const detail =
    doing === 'close'
      ? 'Close anyway and discard them? Save with Ctrl+S to keep them.'
      : doing === 'item'
        ? 'Open the other one and discard them? Cancel, then save with Ctrl+S to keep them.'
      : doing === 'workspace'
        ? 'Open the other workspace and discard them? Cancel, then save with Ctrl+S to keep them.'
        : `${doing === 'reload' ? 'Reload' : 'Close'} the window and discard them? Cancel, then save with Ctrl+S to keep them.`;
  return { title: 'Unsaved changes', message, detail, confirmLabel: 'Discard changes' };
}

/** The tabs a close may take (a pinned tab stays), and those of them with unsaved changes: what is asked about. */
export function closingTabs<T extends { pinned?: boolean; dirty?: boolean }>(list: T[]): { open: T[]; dirty: T[] } {
  const open = list.filter((x) => !x.pinned);
  return { open, dirty: open.filter((x) => x.dirty) };
}

/** THE question before unsaved edits are dropped (the app's dialog): true when they may go. Nothing unsaved: true at once. */
export function confirmDiscard(names: string[], doing: Dropping = 'close'): Promise<boolean> {
  if (!names.length) return Promise.resolve(true);
  return confirmAction({ ...discardQuestion(names, doing), danger: true });
}

/** Closing tabs: asked once for all of them, when any has unsaved changes (`names`: the dirty ones). */
export const confirmCloseUnsaved = (names: string[]): Promise<boolean> => confirmDiscard(names, 'close');

/** Before another workspace opens: what this window would lose is asked about first. */
export const mayDropUnsaved = (doing: 'workspace' | 'window' | 'reload'): Promise<boolean> =>
  confirmDiscard(
    unsavedItems({ volatile: true }).map((i) => i.label),
    doing,
  );

/**
 * Close tabs of a view whose items are saved in a library (environments, load tests, evaluations, prompts), from its
 * strip: the one question first when the tab on screen has unsaved changes. Resolves false when the tabs were kept.
 */
export async function closeLibraryTabs<D>(tabs: { active: { id: string }; close(ids: string[], fresh: D): void }, ids: string[], fresh: D, o: { dirty: boolean; title: string; /** Closing tabs that are not on screen and have unsaved changes. */ others?: string[] }): Promise<boolean> {
  const names = [...(dirtyClosing(ids, tabs.active.id, o.dirty) ? [o.title] : []), ...(o.others ?? [])];
  if (names.length && !(await confirmCloseUnsaved(names))) return false;
  tabs.close(ids, fresh);
  return true;
}

let unloadAllowed = false;
/** The next unload goes ahead without a question (a reload the app itself asked for, after the person agreed). */
export function allowUnload(): void {
  unloadAllowed = true;
}

/**
 * What closing the window should do, given what is unsaved: go ahead, or stop and ask. In a screenshot or e2e run
 * (`capture`) the window always closes: nobody is there to answer. `guarded`: stopping the close is safe here — always
 * in a browser tab; in the desktop app only when its shell says so (`bridge.closeGuard`, see api.ts).
 */
export function unloadDecision(o: { volatile: number; allowed: boolean; capture: boolean; guarded: boolean }): 'go' | 'ask' {
  return o.allowed || o.capture || !o.guarded || !o.volatile ? 'go' : 'ask';
}

/**
 * The window does not close over volatile edits without asking. The desktop app stops the close and asks with its own
 * dialog (Discard closes the window); a browser tab shows the browser's own question.
 */
export function installCloseGuard(): () => void {
  let asking = false;
  const onBeforeUnload = (e: BeforeUnloadEvent) => {
    const guarded = bridge.kind !== 'electron' || !!bridge.closeGuard;
    if (unloadDecision({ volatile: unsavedItems({ volatile: true }).length, allowed: unloadAllowed, capture: !!bridge.capture, guarded }) === 'go') return;
    e.preventDefault();
    e.returnValue = '';
    if (bridge.kind !== 'electron' || asking) return;
    asking = true;
    void mayDropUnsaved('window')
      .then((yes) => {
        if (!yes) return;
        unloadAllowed = true;
        window.close();
      })
      .finally(() => (asking = false));
  };
  window.addEventListener('beforeunload', onBeforeUnload);
  return () => window.removeEventListener('beforeunload', onBeforeUnload);
}
