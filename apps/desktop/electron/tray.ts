/**
 * The icon beside the clock (Windows, Linux) while "Keep running when I close the window" is on: closing the window hides
 * it, and what the app runs goes on (monitors on their schedule, mock servers, a capture). A click brings the window
 * back; Quit here ends the app. macOS keeps an app without a window by itself, so it has none.
 */
import { Menu, nativeImage, Tray } from 'electron';

export interface TrayActions {
  icon: string;
  open(): void;
  monitors(): void;
  quit(): void;
}

let tray: Tray | null = null;

/** Show or remove the icon, as the setting says. False when the desktop has no place for it: the window then closes as always. */
export function setTray(on: boolean, a: TrayActions): boolean {
  if (!on) {
    tray?.destroy();
    tray = null;
    return false;
  }
  if (tray && !tray.isDestroyed()) return true;
  try {
    const image = nativeImage.createFromPath(a.icon);
    if (image.isEmpty()) return false;
    tray = new Tray(a.icon.endsWith('.ico') ? image : image.resize(process.platform === 'win32' ? { width: 32, height: 32 } : { width: 22, height: 22 }));
  } catch {
    return false; // a Linux desktop without a notification area
  }
  tray.setToolTip('TestPion');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Open TestPion', click: a.open },
      { label: 'Monitors', click: a.monitors },
      { type: 'separator' },
      { label: 'Quit TestPion', click: a.quit },
    ]),
  );
  tray.on('click', a.open);
  return true;
}
