/**
 * The main window as the rest of the shell may use it. A closed window is a destroyed object: every call on it throws
 * ("Object has been destroyed"), and on macOS the app goes on without one. These are the two questions the shell asks:
 * is there a window to use, and what a second launch does (show the one there is, or open one).
 */
export interface WindowLike {
  isDestroyed(): boolean;
  isMinimized(): boolean;
  restore(): void;
  focus(): void;
  show?(): void;
}

/** The window when it can be used, null when there is none or it was closed. */
export const liveWindow = <W extends Pick<WindowLike, 'isDestroyed'>>(w: W | null | undefined): W | null => (w && !w.isDestroyed() ? w : null);

/**
 * The page wants to stop an unload (unsaved work): does the unload go ahead anyway? Only the person closing the window or
 * quitting is stopped to ask. A reload, an update that is being installed and a backend that has shut down go ahead.
 */
export const unloadGoesAhead = (o: { closing: boolean; updating: boolean; disposed: boolean }): boolean => !o.closing || o.updating || o.disposed;

/**
 * Closing the main window: `hide` keeps the app running beside the clock (the setting is on and there is an icon to come
 * back by), `close` ends it as always. Quitting, an update and a run by a script always close.
 */
export const closeMeans = (o: { keepInTray: boolean; tray: boolean; quitting: boolean; updating: boolean }): 'hide' | 'close' => (o.keepInTray && o.tray && !o.quitting && !o.updating ? 'hide' : 'close');

/** A second launch (or a link) brings the window to the front; without a usable one, `create` opens it. True when it created one. */
export function showWindow(w: WindowLike | null | undefined, create: () => void): boolean {
  const live = liveWindow(w);
  if (!live) {
    create();
    return true;
  }
  live.show?.(); // hidden beside the clock
  if (live.isMinimized()) live.restore();
  live.focus();
  return false;
}
