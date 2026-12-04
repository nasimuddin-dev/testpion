import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { atomicWrite, readJson, realPathOf } from './fsutil.js';
import { defaultAppDir } from './app-dir.js';
import type { WorkspaceStore } from './workspace.js';

/**
 * What a workspace may do on this computer beyond reading and sending its own requests: start programs (stdio MCP
 * servers, secret-manager CLIs), let its scripts reach hosts with `tp.sendRequest`, and let them read stored secrets. A
 * workspace comes from git, an import or a teammate, so the first time one of these would happen the user sees the exact
 * program, host or secret read and decides.
 *
 * Decisions live in the app's data folder (`<app data>/trust/<hash of the workspace's real path>.json`), never in the
 * workspace: a repository or bundle cannot ship its own trust. A `.local/trust.json` inside a workspace (what versions
 * before 0.55 wrote) is ignored; the person is asked again the next time it matters, which is the one-time migration.
 */
interface TrustedCommand {
  command: string;
  args: string[];
  /** A command step: the folder it runs in and the environment variables it sets, as the step writes them. Part of what was allowed. */
  cwd?: string;
  env?: Record<string, string>;
  /** When the user allowed it. */
  at: string;
}

/** What a command step sets beside the program and its arguments: allowed together with them, never on their own. */
export interface CommandSetting {
  cwd?: string;
  env?: Record<string, string>;
}

interface TrustFile {
  /** The real path of the workspace the decisions are for (informational: the file name is the key). */
  workspace?: string;
  commands: TrustedCommand[];
  /** Hosts the workspace's scripts may send requests to (`tp.sendRequest`, `tp.execution.runRequest`). */
  hosts?: Array<{ host: string; at: string }>;
  /** Whether the workspace's scripts may read stored secrets (`tp.vault.get`, `tp.environment.get` of a secret). */
  secretReads?: { at: string };
}

type Store = Pick<WorkspaceStore, 'root'>;

/** The key of a workspace: its real path (links resolved), folded to lower case where the file system ignores case. */
export function workspaceTrustKey(store: Store): string {
  const real = realPathOf(store.root);
  return process.platform === 'win32' || process.platform === 'darwin' ? real.toLowerCase() : real;
}

/** The decisions file of a workspace, in the app's data folder. */
export function trustFile(store: Store, appDir = defaultAppDir()): string {
  return join(appDir, 'trust', `${createHash('sha256').update(workspaceTrustKey(store)).digest('hex').slice(0, 32)}.json`);
}

function load(store: Store): TrustFile {
  try {
    const t = readJson<TrustFile>(trustFile(store), { commands: [] });
    return { ...t, commands: Array.isArray(t.commands) ? t.commands : [] };
  } catch {
    return { commands: [] };
  }
}

function save(store: Store, t: TrustFile): void {
  atomicWrite(trustFile(store), JSON.stringify({ ...t, workspace: realPathOf(store.root) }, null, 2) + '\n');
}

/** One line a person can read and judge: the program and its arguments, quoted where needed. */
export function commandLine(command: string, args: string[] = []): string {
  return [command, ...args].map((a) => (/[\s"']/.test(a) ? JSON.stringify(a) : a)).join(' ');
}

/**
 * What one decision is about: the program and arguments, and the folder and environment variables when there are any (names in
 * order, with their values). A decision without them is not one for a step with them: NODE_OPTIONS, PATH or another folder make
 * the same line run other code.
 */
function commandKey(command: string, args: string[] = [], setting: CommandSetting = {}): string {
  const env = Object.entries(setting.env ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify([commandLine(command, args), ...(setting.cwd ? [`cwd ${setting.cwd}`] : []), ...env.map(([k, v]) => `env ${k}=${v}`)]);
}

/** Whether this exact program and arguments (and, for a command step, its folder and environment variables) were allowed for the workspace on this computer. */
export function isCommandTrusted(store: Store, command: string, args: string[] = [], setting?: CommandSetting): boolean {
  const key = commandKey(command, args, setting);
  return load(store).commands.some((c) => commandKey(c.command, c.args, c) === key);
}

/** Remember that the user allowed this program and arguments (with this folder and these environment variables, when given) for the workspace on this computer. */
export function trustCommand(store: Store, command: string, args: string[] = [], setting?: CommandSetting): void {
  if (isCommandTrusted(store, command, args, setting)) return;
  const t = load(store);
  const env = Object.keys(setting?.env ?? {}).length ? setting!.env : undefined;
  t.commands.push({ command, args, ...(setting?.cwd ? { cwd: setting.cwd } : {}), ...(env ? { env } : {}), at: new Date().toISOString() });
  save(store, t);
}

export function trustedCommands(store: Store): TrustedCommand[] {
  return load(store).commands;
}

const hostKey = (host: string) => host.trim().toLowerCase().replace(/^\[|\]$/g, '');

/** The host (without port) of a URL, lower case; undefined for text that is not a URL. */
export function hostOfUrl(url: string): string | undefined {
  try {
    return hostKey(new URL(url).hostname);
  } catch {
    return undefined;
  }
}

/** Whether the workspace's scripts may send requests to this host on this computer. */
export function isHostTrusted(store: Store, host: string): boolean {
  const h = hostKey(host);
  return (load(store).hosts ?? []).some((e) => e.host === h);
}

/** Remember that the user allowed the workspace's scripts to send requests to this host. */
export function trustHost(store: Store, host: string): void {
  if (isHostTrusted(store, host)) return;
  const t = load(store);
  (t.hosts ??= []).push({ host: hostKey(host), at: new Date().toISOString() });
  save(store, t);
}

export function trustedHosts(store: Store): Array<{ host: string; at: string }> {
  return load(store).hosts ?? [];
}

/** Whether the workspace's scripts may read stored secrets on this computer. */
export function areSecretReadsTrusted(store: Store): boolean {
  return !!load(store).secretReads;
}

/** Remember that the user allowed the workspace's scripts to read stored secrets. */
export function trustSecretReads(store: Store): void {
  if (areSecretReadsTrusted(store)) return;
  const t = load(store);
  t.secretReads = { at: new Date().toISOString() };
  save(store, t);
}

/** Forget every decision of the workspace (Settings, or after a suspicious change). */
export function forgetTrustedCommands(store: Store): void {
  save(store, { commands: [] });
}

/** Forget one host the workspace's scripts were allowed to reach (`*` included). */
export function forgetHost(store: Store, host: string): void {
  const t = load(store);
  const h = hostKey(host);
  t.hosts = (t.hosts ?? []).filter((e) => e.host !== h);
  save(store, t);
}

/** Forget that the workspace's scripts may read stored secrets. */
export function forgetSecretReads(store: Store): void {
  const t = load(store);
  delete t.secretReads;
  save(store, t);
}

/** Everything the person allowed this workspace on this computer (programs, script hosts, secret reads). */
export function trustSummary(store: Store): { commands: TrustedCommand[]; hosts: Array<{ host: string; at: string }>; secretReads: { at: string } | null } {
  const t = load(store);
  return { commands: t.commands, hosts: t.hosts ?? [], secretReads: t.secretReads ?? null };
}
