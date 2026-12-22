/**
 * The files the app keeps per workspace on this computer (current values, the monitors and Debugger rules allowed here) are
 * named by the workspace's id, and that id is read from workspace.json: a file anyone can write (a clone, a pull). The name
 * of the file is therefore never the id as written. An id of the shape the app gives (letters, digits, - and _) is used as
 * it is, so the files of every workspace made here are found again; any other id (a path such as ../../secrets, a device
 * name such as CON, an overlong text) becomes a hash of itself: still one file per id, and always inside its folder.
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
/** Names Windows gives to devices whatever the extension (CON.json opens the console). */
const DEVICE = /^(con|prn|aux|nul|com\d|lpt\d)$/i;

/** The file name (without extension) for a workspace id: the id itself when it is safe as one, a hash of it otherwise. */
export function appFileName(id: string): string {
  if (typeof id === 'string' && SAFE_ID.test(id) && !DEVICE.test(id)) return id;
  return `id-${createHash('sha256').update(String(id)).digest('hex').slice(0, 32)}`;
}

/** `<appDir>/<folder>/<workspace>.json`: where the app keeps something of one workspace on this computer. */
export const workspaceAppFile = (appDir: string, folder: string, workspaceId: string): string => join(appDir, folder, `${appFileName(workspaceId)}.json`);
