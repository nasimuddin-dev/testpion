/**
 * When a dialog may close (ui.tsx `Modal`). A dialog with nothing to lose closes at once, however it is asked to. One
 * that holds typed input (`dirty`) or waits for an answer it was asked for (`busy`) asks first when Escape, its × or a
 * click on the dimmed page would close it: the app's usual question (confirmAction), the same one in every dialog. A
 * dialog's own buttons (Cancel, Close) call its onClose themselves: they are a decision already and close at once.
 */
export interface CloseGuard {
  /** The dialog holds input that closing would lose. */
  dirty?: boolean;
  /** The dialog is waiting for work it started (an AI answer, an import): closing gives up the result. */
  busy?: boolean;
}

/** How many dialogs are on screen: the page says so (`data-dialog-open`), and messages move out of the way of their buttons (styles.css). */
let dialogs = 0;
export function dialogShown(): () => void {
  const root = document.documentElement;
  root.toggleAttribute('data-dialog-open', ++dialogs > 0);
  return () => root.toggleAttribute('data-dialog-open', --dialogs > 0);
}

export type CloseDecision = 'close' | 'ask';

export function closeDecision(guard: CloseGuard): CloseDecision {
  return guard.dirty || guard.busy ? 'ask' : 'close';
}

/** The question asked before a guarded dialog closes (the options of confirmAction). */
export function closeQuestion(guard: CloseGuard): { title: string; message: string; detail: string; confirmLabel: string; cancelLabel: string; danger: true } {
  return guard.busy
    ? { title: 'Close while this is still working?', message: 'The dialog is waiting for a result it asked for.', detail: 'Closing now gives up that result. Keep waiting to see it.', confirmLabel: 'Close anyway', cancelLabel: 'Keep waiting', danger: true }
    : { title: 'Discard your changes?', message: 'What you entered in this dialog has not been saved.', detail: 'Close it and lose that, or go back to it.', confirmLabel: 'Discard', cancelLabel: 'Keep editing', danger: true };
}

/**
 * One request to close: closes at once when nothing is at stake, else asks (once: a second Escape while the question
 * is open asks nothing more) and closes only on a yes. `asking` is the dialog's own flag.
 */
export async function guardedClose(guard: CloseGuard, asking: { current: boolean }, ask: (q: ReturnType<typeof closeQuestion>) => Promise<boolean>, close: () => void): Promise<void> {
  if (closeDecision(guard) === 'close') return close();
  if (asking.current) return;
  asking.current = true;
  try {
    if (await ask(closeQuestion(guard))) close();
  } finally {
    asking.current = false;
  }
}

/** Whether any of a dialog's text fields was changed from what it opened with (`[value, initial]`; a bare value opened empty). */
export function typedAnything(...fields: Array<string | undefined | [value: string | undefined, initial: string | undefined]>): boolean {
  return fields.some((f) => (Array.isArray(f) ? (f[0] ?? '').trim() !== (f[1] ?? '').trim() : !!f?.trim()));
}

/** Whether a dialog's structured input (a rule, a list of rows) says the same as what it opened with: the order of the keys, and a field left empty or never set, make no difference. */
export function sameInput(now: unknown, opened: unknown): boolean {
  const plain = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map((x) => plain(x) ?? null);
    if (!v || typeof v !== 'object') return v === '' || v === null ? undefined : v;
    const kept = Object.entries(v)
      .map(([k, x]) => [k, plain(x)] as const)
      .filter(([, x]) => x !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1));
    return kept.length ? Object.fromEntries(kept) : undefined;
  };
  return JSON.stringify(plain(now)) === JSON.stringify(plain(opened));
}
