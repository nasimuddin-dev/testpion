import { useEffect, useRef } from 'react';
import type { ViewId } from '../store';

/** What File ▸ Close Tab, Close Other Tabs and Close All Tabs ask of the strip on screen (lib/tab-commands.ts). */
export type CloseCommand = 'close' | 'closeOthers' | 'closeAll';

/**
 * The tab strips that belong to one view (Environments, Load tests, Monitors, Evaluations, Playground, Debugger): each
 * registers itself while it is on screen in its view, so the tab commands reach it without the view doing anything.
 * What it closes, and what it asks first (unsaved changes), is what the ✕ of its tabs does.
 */
const hosts = new Map<ViewId, (command: CloseCommand) => void>();

export function registerTabHost(view: ViewId, run: (command: CloseCommand) => void): () => void {
  hosts.set(view, run);
  return () => {
    if (hosts.get(view) === run) hosts.delete(view);
  };
}

/** The strip of a view that takes the commands, when one is mounted. */
export const tabHostOf = (view: ViewId): ((command: CloseCommand) => void) | undefined => hosts.get(view);

/** A strip's registration: `run` may change every render; without a view it is not a host. */
export function useTabHost(view: ViewId | undefined, run: (command: CloseCommand) => void): void {
  const latest = useRef(run);
  latest.current = run;
  useEffect(() => (view ? registerTabHost(view, (command) => latest.current(command)) : undefined), [view]);
}
