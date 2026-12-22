import { create } from 'zustand';
import { afterScopeChange } from './ws-scope';

/**
 * Secret values typed into an environment's table and not saved yet, per open tab. In this window's memory ONLY: never
 * in localStorage, never in a draft (lib/draft-store.ts), never in a file — they go to the OS secret store on Save.
 * Kept per tab so that switching tabs, a refresh of the environments in the background or leaving the view does not
 * drop what was typed; gone with the tab, the workspace and the window (which ask first: they count as unsaved work).
 */
type Typed = Record<string, string>;

export const useEnvSecrets = create<{ byTab: Record<string, Typed> }>(() => ({ byTab: {} }));

/** The key of a tab's typed secrets: the tab and the environment it shows (a tab can be reused for another one). */
export const secretsKey = (tabId: string, environmentId: string | undefined): string => `${tabId}\u0000${environmentId ?? ''}`;

/** `byTab` with the typed secret values of one tab set (empty values are not kept; none left: the entry goes). */
export function withTypedSecrets(byTab: Record<string, Typed>, key: string, values: Typed): Record<string, Typed> {
  const typed = Object.fromEntries(Object.entries(values).filter(([k, v]) => k && v));
  const next = { ...byTab };
  if (Object.keys(typed).length) next[key] = typed;
  else delete next[key];
  return next;
}

/** `byTab` without the entries of these tabs (closed), or of exactly these keys (saved). */
export function withoutTypedSecrets(byTab: Record<string, Typed>, o: { tabs?: string[]; keys?: string[] }): Record<string, Typed> {
  return Object.fromEntries(Object.entries(byTab).filter(([k]) => !o.keys?.includes(k) && !o.tabs?.includes(k.split('\u0000')[0]!)));
}

export const setTypedSecrets = (key: string, values: Typed): void => useEnvSecrets.setState((s) => ({ byTab: withTypedSecrets(s.byTab, key, values) }));
export const forgetTypedSecrets = (o: { tabs?: string[]; keys?: string[] }): void => useEnvSecrets.setState((s) => ({ byTab: withoutTypedSecrets(s.byTab, o) }));

// another workspace: nothing typed in the old one is carried over
afterScopeChange(() => useEnvSecrets.setState({ byTab: {} }));
