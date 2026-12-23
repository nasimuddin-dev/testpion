/**
 * The files the app keeps per workspace on this computer (current values, the monitors and Debugger rules allowed here) are
 * named by the workspace's id, and that id is read from workspace.json: a file anyone can write (a clone, a pull). The name
 * of the file is therefore never the id as written. An id of the shape the app gives (letters, digits, - and _) is used as
 * it is, so the files of every workspace made here are found again; any other id (a path such as ../../secrets, a device
 * name such as CON, an overlong text) becomes a hash of itself: still one file per id, and always inside its folder.
 */
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { CookieJarStore, CurrentValues, secretScopeOf, workspaceSecrets, type SecretStore } from '@testpion/core';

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

/**
 * The same for what belongs to the workspace in its folder, like its secrets (core storage/secret-scopes.ts): a copy or a
 * second clone has the same id, and must not take over the values, cookies and approvals of the one it came from. A workspace
 * this computer knew before goes on with what it had.
 */
export function scopedAppFile(appDir: string, folder: string, ws: { id: string; root: string }): string {
  const scope = secretScopeOf(ws, appDir);
  const file = workspaceAppFile(appDir, folder, `${appFileName(ws.id).slice(0, 48)}-${scope.token}`);
  const before = workspaceAppFile(appDir, folder, ws.id);
  if (scope.legacy && !existsSync(file) && existsSync(before)) copyFileSync(before, file);
  return file;
}

/** What the app remembers of a workspace between two starts: the values its scripts set and its cookies. */
export function workspaceMemory(appDir: string, secrets: SecretStore, ws: { id: string; root: string }): { values: CurrentValues; cookies: CookieJarStore } {
  const own = workspaceSecrets(secrets, ws, { appDir });
  return { values: new CurrentValues(scopedAppFile(appDir, 'current-values', ws), own, ws.id), cookies: new CookieJarStore(own, ws.id) };
}
