/**
 * A window per workspace: the desktop app opens another workspace beside the first, and each window has a session (a
 * Backend) of its own. What the sessions of one person share lives here: a workspace is open in one window at a time,
 * and a setting saved in one window counts in every window.
 */
import { ApsError, samePath } from '@testpion/core';
import { appServices } from './app-services.js';
import type { Backend, Handlers } from './backend.js';

/** What a host with several windows gives each of its sessions. */
export interface WindowHost {
  /** A second window: the folder this session opens. It leaves "the workspace from last time" to the main window. */
  workspace?: string;
  /** Bring this session's window to the front. */
  focusWindow?(): void;
  /** Open a workspace (its folder) in a window of its own. */
  openWindow?(root: string): void;
}

/** The other sessions of the same person in this process (never those of another data folder, never on a shared server). */
const siblings = (be: Backend): Backend[] => (be.host.serverMode ? [] : [...(be.host.app ?? appServices()).sessions].filter((s) => s !== be && !s.host.serverMode && s.host.appDir === be.host.appDir && !!s.host.focusWindow));

/** The session whose window shows this workspace, when it is not this one. */
export const openElsewhere = (be: Backend, root: string): Backend | undefined => siblings(be).find((s) => s.store && samePath(s.store.root, root));

/** Open in another window: that window comes to the front, and the call says so. */
export function refuseOpenElsewhere(be: Backend, root: string, what = 'open'): void {
  const other = openElsewhere(be, root);
  if (!other) return;
  other.host.focusWindow?.();
  throw new ApsError('ValidationError', `"${other.store!.workspace.name}" is open in another window${what === 'open' ? ', which is in front now' : `: close that window first, then ${what} it`}`, { suggestions: [] });
}

/** Settings are one file for the person: the other windows take over what this one saved (each would write its older copy back). */
export function shareSettings(be: Backend): void {
  for (const s of siblings(be)) {
    s.settings = { ...be.settings };
    s.logger.setLevel(s.settings.logLevel);
    s.logger.redactor.setFields(s.settings.redactFields);
    s.applyProxy();
    s.host.emit('settings.changed', s.settings);
  }
}

export function windowHandlers(be: Backend): Handlers {
  return {
    /** Open a workspace in a window of its own (desktop only); one that is open somewhere comes to the front instead. */
    'app.openWindow': ({ ref }: { ref: string }) => {
      if (!be.host.openWindow) throw new ApsError('ConfigurationError', 'A second window is only available in the TestPion desktop app', { suggestions: [] });
      const root = be.manager.resolve(ref);
      if (!root) throw new ApsError('ConfigurationError', `Workspace "${ref}" not found`);
      if (be.store && samePath(be.store.root, root)) throw new ApsError('ValidationError', `"${be.store.workspace.name}" is open in this window`, { suggestions: ['Open another workspace here, then open this one in a new window.'] });
      const other = openElsewhere(be, root);
      if (other) other.host.focusWindow?.();
      else be.host.openWindow(root);
      return { opened: !other };
    },
  };
}
