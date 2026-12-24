/**
 * The secrets of a workspace, kept apart from every other workspace's on this computer.
 *
 * A workspace names its secrets `env.<environment id>.<key>` and `ws.<workspace id>.<key>` (`secretKeys`). Those names
 * come from the workspace's files, and files travel: every workspace has an environment "development", and a cloned or
 * copied workspace has the id of the one it came from. Read from the app's store under those names alone, a workspace
 * someone sent you would resolve `{{apiKey}}` to the key you saved for your own — and send it where its requests point.
 *
 * `workspaceSecrets(store, workspace)` is the store as one workspace sees it. Under the plain names it reads and writes
 *   - a *portable* store (TESTPION_SECRET_* variables, a store in memory) as it is: whoever starts the process decides
 *     what is in it, so `TESTPION_SECRET_ENV_<ENVIRONMENT>_<KEY>` keeps working in a pipeline;
 *   - a store kept on this computer (the app's encrypted secrets.json, the command line's vault) under the workspace's
 *     own scope: `scope.<token>.env.<environment>.<key>`.
 *
 * Its cookie jar (`cookies.<workspace id>`) and the sensitive values its scripts set (`current.<workspace id>.…`) are kept
 * the same way.
 *
 * Last, it asks the team's secrets, which travel with the workspace, encrypted (storage/team-secrets.ts): a value typed here or
 * given to the process wins over the team's.
 *
 * The token belongs to a workspace id *in a folder* (`<app folder>/secret-scopes.json`). The same id in another folder
 * is another workspace (a copy, a second clone) and starts without secrets — unless the folder it was in no longer holds
 * that workspace, which is a move or a rename: the workspace keeps its token.
 *
 * Secrets saved by earlier versions (under the plain names) are not lost and not handed to strangers: the first time
 * this version runs, the workspaces this computer knows (the app's list) are written down as `legacy`. Only those read a
 * value saved under a plain name, and copy it into their scope when they do; the plain name stays (an older version, or
 * another known workspace, may still read it). Any other workspace finds the secret unset.
 */
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { sha256Hex } from '../util/hash.js';
import { safeFileName } from '../util/ids.js';
import { defaultAppDir } from './app-dir.js';
import { atomicWrite, readJson, realPathOf, samePath } from './fsutil.js';
import type { SecretStore } from './secrets.js';
import { TEAM_KEY_ENV, TeamSecrets, teamKeyName } from './team-secrets.js';

export const SECRET_SCOPES_FILE = 'secret-scopes.json';
/** At most this many workspaces are remembered (the ones whose folder is gone go first). */
const MAX_SCOPES = 1000;
/** Stored in a scope in place of a secret that was deleted there while a value under the plain name still exists: it must not come back. */
const GONE = '\u0000gone';

/** The part of a workspace (a `WorkspaceStore`) the scope is made of. */
export interface ScopedWorkspace {
  readonly id: string;
  readonly root: string;
}

interface ScopeEntry {
  /** The workspace id. */
  id: string;
  /** The folder it was last opened in. */
  path: string;
  token: string;
  /** Known to this computer before secrets were kept per workspace: values saved under the plain names are its own. */
  legacy?: boolean;
  at: string;
}
interface ScopesFile {
  schemaVersion: '1.0';
  note?: string;
  scopes: ScopeEntry[];
}

export interface SecretScope {
  token: string;
  legacy: boolean;
}

const fileOf = (appDir: string) => join(appDir, SECRET_SCOPES_FILE);
const pathKey = (p: string) => (process.platform === 'win32' ? realPathOf(p).toLowerCase() : realPathOf(p));
const tokenFor = (id: string, root: string) => sha256Hex(`${id}\n${pathKey(root)}`).slice(0, 20);

/** The id the workspace in `dir` has now (as a store opened there would have it), or undefined when there is none. */
function idAt(dir: string): string | undefined {
  try {
    const w = readJson<{ id?: unknown }>(join(dir, 'workspace.json'));
    return typeof w?.id === 'string' && w.id ? safeFileName(w.id, { fallback: 'ws' }) : undefined;
  } catch {
    return undefined;
  }
}

/** The workspaces the app lists: the ones in its own folder and the folders the user opened (settings.json). */
function knownWorkspaces(appDir: string): Array<{ id: string; path: string }> {
  const dirs: string[] = [];
  try {
    for (const d of readdirSync(join(appDir, 'workspaces'), { withFileTypes: true })) if (d.isDirectory()) dirs.push(join(appDir, 'workspaces', d.name));
  } catch {
    /* no workspaces yet */
  }
  try {
    const paths = readJson<{ workspacePaths?: unknown }>(join(appDir, 'settings.json'), {}).workspacePaths;
    if (Array.isArray(paths)) for (const p of paths) if (typeof p === 'string' && p) dirs.push(p);
  } catch {
    /* a broken settings.json lists none */
  }
  const out: Array<{ id: string; path: string }> = [];
  for (const path of dirs) {
    const id = idAt(path);
    if (id && !out.some((x) => x.id === id && samePath(x.path, path))) out.push({ id, path });
  }
  return out;
}

function load(appDir: string): ScopesFile | undefined {
  if (!existsSync(fileOf(appDir))) return undefined;
  try {
    const f = readJson<ScopesFile>(fileOf(appDir));
    const scopes = Array.isArray(f?.scopes)
      ? f.scopes.filter((e) => e && typeof e.id === 'string' && typeof e.path === 'string' && typeof e.token === 'string' && /^[0-9a-f]{8,64}$/.test(e.token))
      : [];
    return { schemaVersion: '1.0', scopes };
  } catch {
    // damaged: no workspace is known any more (their scopes are found again by id and folder; only "legacy" is lost)
    return { schemaVersion: '1.0', scopes: [] };
  }
}

function save(appDir: string, f: ScopesFile): boolean {
  try {
    atomicWrite(
      fileOf(appDir),
      JSON.stringify({ schemaVersion: '1.0', note: 'Which workspace (id and folder) keeps its secrets under which scope. No secret is in this file.', scopes: f.scopes }, null, 2),
    );
    return true;
  } catch {
    return false; // an app folder that cannot be written (a read-only pipeline): the scopes are worked out again each time
  }
}

/**
 * Write down, once, which workspaces this computer knew before secrets were kept per workspace (see the top of the
 * file). Called when the app's folder is first used by this version — before any workspace is added to its list, so a
 * workspace opened later is never taken for one that was known.
 */
export function ensureSecretScopes(appDir: string = defaultAppDir()): void {
  if (existsSync(fileOf(appDir))) return;
  const at = new Date().toISOString();
  save(appDir, { schemaVersion: '1.0', scopes: knownWorkspaces(appDir).map((w) => ({ id: w.id, path: w.path, token: tokenFor(w.id, w.path), legacy: true, at })) });
}

/** The scope of a workspace (see the top of the file): found by id and folder, taken along by a moved folder, else new. */
export function secretScopeOf(ws: ScopedWorkspace, appDir: string = defaultAppDir()): SecretScope {
  ensureSecretScopes(appDir);
  const file = load(appDir) ?? { schemaVersion: '1.0', scopes: [] };
  const mine = file.scopes.filter((e) => e.id === ws.id);
  const here = mine.find((e) => samePath(e.path, ws.root));
  if (here) return { token: here.token, legacy: !!here.legacy };
  const at = new Date().toISOString();
  // the same id where its folder no longer holds it: the workspace was moved or renamed, and keeps its secrets
  const moved = mine.filter((e) => idAt(e.path) !== ws.id).sort((a, b) => b.at.localeCompare(a.at))[0];
  if (moved) {
    moved.path = ws.root;
    moved.at = at;
    save(appDir, file);
    return { token: moved.token, legacy: !!moved.legacy };
  }
  // new here: a copy or a second clone of a workspace that is still where it was, or a workspace never seen
  let token = tokenFor(ws.id, ws.root);
  for (let i = 2; file.scopes.some((e) => e.token === token); i++) token = sha256Hex(`${token}\n${i}`).slice(0, 20);
  file.scopes.push({ id: ws.id, path: ws.root, token, at });
  if (file.scopes.length > MAX_SCOPES) {
    const gone = file.scopes.filter((e) => !e.legacy && !existsSync(e.path)).sort((a, b) => a.at.localeCompare(b.at));
    const drop = new Set(gone.slice(0, file.scopes.length - MAX_SCOPES));
    file.scopes = file.scopes.filter((e) => !drop.has(e));
  }
  save(appDir, file);
  return { token, legacy: false };
}

/** The name a workspace's secret has in a store kept on this computer. */
export const scopedSecretName = (token: string, name: string): string => `scope.${token}.${name}`;

interface Leaf {
  store: SecretStore;
  writable: boolean;
}
/** The stores a store reads from, in order (a chain's, a read-only view's), each with whether it may be written through here. */
function leaves(store: SecretStore, writable = true, depth = 0): Leaf[] {
  const w = writable && store.writable;
  if (store.parts?.length && depth < 8) return store.parts.flatMap((p) => leaves(p, w, depth + 1));
  return [{ store, writable: w }];
}

/** A secret store as one workspace sees it (`workspaceSecrets`). */
export class WorkspaceSecretStore implements SecretStore {
  readonly kind: string;
  readonly writable: boolean;
  private found?: SecretScope;
  /** The team's secrets of this workspace. The key: of the environment (a pipeline), else kept on this computer. */
  readonly team: TeamSecrets;

  constructor(
    readonly base: SecretStore,
    readonly workspace: ScopedWorkspace,
    private readonly appDir?: string,
  ) {
    this.kind = base.kind;
    this.writable = base.writable;
    this.team = new TeamSecrets(workspace.root, workspace.id, () => process.env[TEAM_KEY_ENV]?.trim() || this.here(teamKeyName(workspace.id)));
  }

  /** Worked out when a store kept on this computer is first asked (a pipeline that passes every secret never writes the list). */
  private scope(): SecretScope {
    return (this.found ??= secretScopeOf(this.workspace, this.appDir));
  }

  /** Whether the name is one of the workspace's own: an environment's secret, a workspace variable's, its cookie jar, a value a script set or the sign-in to one of its MCP servers. */
  private own(name: string): boolean {
    const id = this.workspace.id;
    return name.startsWith('env.') || name.startsWith(`ws.${id}.`) || name === `cookies.${id}` || name.startsWith(`cookies.${id}.`) || name.startsWith(`current.${id}.`) || name.startsWith(`mcp.${id}.`) || name === teamKeyName(id);
  }

  get(name: string): string | undefined {
    if (!this.own(name)) return this.base.get(name);
    return this.here(name) ?? this.team.get(name);
  }

  /** One of the workspace's own as this computer (or this process) has it, the team's left out. */
  here(name: string): string | undefined {
    for (const leaf of leaves(this.base)) {
      if (leaf.store.portable) {
        const v = leaf.store.get(name);
        if (v !== undefined) return v;
        continue;
      }
      // (a store with nothing in it has nothing for this workspace: its scope is not even worked out)
      if (!leaf.store.list().length) continue;
      const scope = this.scope();
      const scoped = scopedSecretName(scope.token, name);
      const v = leaf.store.get(scoped);
      if (v === GONE) continue;
      if (v !== undefined) return v;
      if (!scope.legacy) continue;
      // saved by an earlier version, by a workspace this computer knew then: its own, and copied into its scope
      const old = leaf.store.get(name);
      if (old === undefined) continue;
      if (leaf.writable) void leaf.store.set(scoped, old).catch(() => undefined);
      return old;
    }
    return undefined;
  }

  async set(name: string, value: string): Promise<void> {
    if (!this.own(name)) return this.base.set(name, value);
    const leaf = leaves(this.base).find((l) => l.writable);
    // no store to write to: the base says so in its own words (it finds none either)
    if (!leaf) return this.base.set(scopedSecretName(this.scope().token, name), value);
    await leaf.store.set(leaf.store.portable ? name : scopedSecretName(this.scope().token, name), value);
  }

  async delete(name: string): Promise<void> {
    if (!this.own(name)) return this.base.delete(name);
    for (const leaf of leaves(this.base)) {
      if (!leaf.writable) continue;
      if (leaf.store.portable) {
        await leaf.store.delete(name);
        continue;
      }
      const scope = this.scope();
      const scoped = scopedSecretName(scope.token, name);
      // the value under the plain name stays for whoever else reads it; here it must not come back
      if (scope.legacy && leaf.store.get(name) !== undefined) await leaf.store.set(scoped, GONE);
      else await leaf.store.delete(scoped);
    }
  }

  /** The names this workspace can read: its own under their plain names, and the ones that belong to no workspace. */
  list(): string[] {
    const out = new Set<string>();
    for (const leaf of leaves(this.base)) {
      if (leaf.store.portable) {
        for (const n of leaf.store.list()) out.add(n);
        continue;
      }
      const scope = this.scope();
      const prefix = scopedSecretName(scope.token, '');
      for (const n of leaf.store.list()) {
        if (n.startsWith(prefix)) {
          if (leaf.store.get(n) !== GONE) out.add(n.slice(prefix.length));
        } else if (!n.startsWith('scope.') && (!this.own(n) || (scope.legacy && leaf.store.get(scopedSecretName(scope.token, n)) !== GONE))) out.add(n);
      }
    }
    if (this.team.status().key === 'ok') for (const n of this.team.names()) out.add(n);
    return [...out];
  }
}

/**
 * `workspaceSecrets` for a function that is handed "something to read secrets from" and "something with the workspace's
 * id": scoped when both are the real thing (a secret store, a workspace with its folder), else as given.
 */
export function workspaceSecretReader<T extends { get(name: string): string | undefined }>(secrets: T, workspace: { id: string; root?: string }): T | SecretStore {
  const s = secrets as unknown as Partial<SecretStore>;
  if (typeof workspace.root !== 'string' || typeof s.list !== 'function' || typeof s.set !== 'function' || typeof s.kind !== 'string') return secrets;
  return workspaceSecrets(secrets as unknown as SecretStore, { id: workspace.id, root: workspace.root });
}

/**
 * The secret store as the workspace sees it: its environments' and its own secret variables are kept apart from every
 * other workspace's (see the top of the file); every other name (a provider's key, the app's own) is the store's.
 * Wrapping twice is wrapping once, so every function that is given a workspace and a store may call it.
 */
export function workspaceSecrets(store: SecretStore, workspace: ScopedWorkspace, o: { appDir?: string } = {}): WorkspaceSecretStore {
  let base = store;
  while (base instanceof WorkspaceSecretStore) {
    if (base.workspace.id === workspace.id && base.workspace.root === workspace.root) return base;
    base = base.base;
  }
  return new WorkspaceSecretStore(base, { id: workspace.id, root: workspace.root }, o.appDir);
}
