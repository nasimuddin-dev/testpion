import { createHash } from 'node:crypto';
import { ApsError } from '../errors.js';
import { copyFileSync, statSync } from 'node:fs';
import { atomicWrite, PRIVATE_DIR_MODE, PRIVATE_FILE_MODE, readJson } from './fsutil.js';
import { withFileLock } from './file-lock.js';
import type { SecretReader } from '../vars/variables.js';

/**
 * Secret storage abstraction. Secrets are never written in plain text:
 *  - Desktop: values are encrypted with the OS credential facility (Windows DPAPI /
 *    macOS Keychain / Linux Secret Service via Electron `safeStorage`).
 *  - CLI / CI: secrets come from environment variables (`TESTPION_SECRET_<NAME>`), the
 *    standard mechanism for CI secret injection.
 */
export interface SecretStore extends SecretReader {
  readonly kind: string;
  readonly writable: boolean;
  /**
   * The names in this store are given by whoever starts the process (TESTPION_SECRET_* variables of a pipeline) or live
   * only as long as it does: nothing is kept on this computer for another workspace to find, so the secrets of a
   * workspace are read under their plain names (`env.<environment>.<key>`), not under the workspace's own scope
   * (secret-scopes.ts).
   */
  readonly portable?: boolean;
  /** The stores this one reads from, in order (a chain, a read-only view): a workspace's secrets are looked up in each one its own way. */
  readonly parts?: readonly SecretStore[];
  get(name: string): string | undefined;
  set(name: string, value: string): Promise<void>;
  delete(name: string): Promise<void>;
  /** Names only — values are never listed. */
  list(): string[];
}

/** The name an environment variable gets when every character but a letter, digit or underscore becomes `_` (what versions before 0.55 used for every name; still read). */
export function legacyEnvNameForSecret(name: string): string {
  return 'TESTPION_SECRET_' + name.replace(/[^A-Za-z0-9]+/g, '_').toUpperCase();
}

/**
 * `provider.openai.apiKey` → `TESTPION_SECRET_PROVIDER_OPENAI_APIKEY`. A name made only of letters, digits and dots keeps that
 * readable form (dots are the separators, so two such names never meet). A name with any other character (`env.a-b.key`,
 * `env.a_b.key`) would meet another one after the lossy mapping, so it gets a short hash of the exact name: `…_H1A2B3C4D`.
 * Case does not count (environment variable names are upper case).
 */
export function envNameForSecret(name: string): string {
  const lossy = legacyEnvNameForSecret(name);
  if (/^[A-Za-z0-9.]+$/.test(name)) return lossy;
  return `${lossy}_H${createHash('sha1').update(name.toLowerCase()).digest('hex').slice(0, 8).toUpperCase()}`;
}

export class EnvSecretStore implements SecretStore {
  readonly kind = 'environment';
  readonly writable = false;
  readonly portable = true;
  constructor(private env: NodeJS.ProcessEnv = process.env) {}
  get(name: string): string | undefined {
    // earlier names of the project still work: FLUXPION_ (0.5), PROTOPION_ (0.4), PROTOLENS_ (0.2–0.3), APS_ (0.1)
    // the exact (injective) name first; the lossy name earlier versions documented still works, so existing pipelines keep running
    for (const n of new Set([envNameForSecret(name), legacyEnvNameForSecret(name)]))
      for (const prefix of ['TESTPION_', 'FLUXPION_', 'PROTOPION_', 'PROTOLENS_', 'APS_']) {
        const v = this.env[n.replace(/^TESTPION_/, prefix)];
        if (v !== undefined) return v;
      }
    return undefined;
  }
  async set(): Promise<void> {
    throw new ApsError('ConfigurationError', 'Secrets cannot be written in CLI mode', { suggestions: ['Provide secrets as TESTPION_SECRET_* environment variables.'] });
  }
  async delete(): Promise<void> {
    /* no-op */
  }
  list(): string[] {
    return Object.keys(this.env)
      .filter((k) => k.startsWith('TESTPION_SECRET_'))
      .map((k) => k.slice(11).toLowerCase());
  }
}

export class MemorySecretStore implements SecretStore {
  readonly kind = 'memory';
  readonly writable = true;
  /** Gone with the process, so plain names by default; `scoped` for a store that serves several workspaces (an app without OS encryption). */
  readonly portable: boolean;
  private m = new Map<string, string>();
  constructor(o: { scoped?: boolean } = {}) {
    this.portable = !o.scoped;
  }
  get(name: string) {
    return this.m.get(name);
  }
  async set(name: string, value: string) {
    this.m.set(name, value);
  }
  async delete(name: string) {
    this.m.delete(name);
  }
  list() {
    return [...this.m.keys()];
  }
}

export interface SecretCipher {
  isAvailable(): boolean;
  encrypt(plain: string): Buffer;
  decrypt(data: Buffer): string;
  /** Human-readable backend name, e.g. "Windows DPAPI". */
  backend?: string;
}

/** The part of Electron's `safeStorage` the cipher uses. */
export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plain: string): Buffer;
  decryptString(data: Buffer): string;
  /** Linux only: which store Electron chose (`gnome_libsecret`, `kwallet*`, `basic_text`, `unknown`). */
  getSelectedStorageBackend?(): string;
}

/** Environment switch for a Linux computer with no keyring: the person accepts a key that is not secret (see weakStorageBackend). */
export const ALLOW_WEAK_SECRET_STORE_ENV = 'TESTPION_ALLOW_WEAK_SECRET_STORE';

/** On Linux Electron falls back to `basic_text` when no Secret Service / KWallet is reachable: "encrypted" with a key that is in the source. */
export function weakStorageBackend(backend: string | undefined, platform: string = process.platform): boolean {
  return platform === 'linux' && (backend === 'basic_text' || backend === 'unknown');
}

/**
 * The cipher over Electron's safeStorage. `isEncryptionAvailable()` is true for the `basic_text` backend too, which protects
 * nothing, so on Linux a weak backend counts as unavailable (the store then refuses to write, with the way out) unless the person
 * opted in with TESTPION_ALLOW_WEAK_SECRET_STORE=1.
 */
export function safeStorageCipher(s: SafeStorageLike, o: { platform?: string; env?: Record<string, string | undefined> } = {}): SecretCipher {
  const platform = o.platform ?? process.platform;
  const optIn = (o.env ?? process.env)[ALLOW_WEAK_SECRET_STORE_ENV] === '1';
  const selected = () => (platform === 'linux' ? s.getSelectedStorageBackend?.() : undefined);
  const backend = platform === 'win32' ? 'Windows DPAPI' : platform === 'darwin' ? 'macOS Keychain' : `Linux ${selected() ?? 'Secret Service'}`;
  return {
    isAvailable: () => s.isEncryptionAvailable() && (optIn || !weakStorageBackend(selected(), platform)),
    encrypt: (plain) => s.encryptString(plain),
    decrypt: (data) => s.decryptString(data),
    backend: weakStorageBackend(selected(), platform) ? `${backend}, not secure` : backend,
  };
}

/** File of individually encrypted values; the cipher is provided by the host (Electron safeStorage). */
export class EncryptedFileSecretStore implements SecretStore {
  readonly kind: string;
  readonly writable = true;
  private cache = new Map<string, string>();
  private raw: Record<string, string> = {};
  /** The file as it was last read or written here (size and time), and when that was last compared with the disk. */
  private stamp = '';
  private checkedAt = 0;

  constructor(
    private path: string,
    private cipher: SecretCipher,
  ) {
    this.kind = `encrypted (${cipher.backend ?? 'os'})`;
    try {
      this.raw = readJson<{ secrets?: Record<string, string> }>(path, {}).secrets ?? {};
      this.stamp = this.stampNow();
      this.checkedAt = Date.now();
    } catch (e) {
      this.raw = {};
      // every secret would read as "not set" and retyping one would overwrite the file: keep a copy, and say so
      try {
        copyFileSync(path, `${path}.broken-${new Date().toISOString().replace(/[:.]/g, '-')}`);
      } catch {
        /* the copy is best effort */
      }
      this.problem = `The secrets file could not be read (${(e as Error).message}). A copy was kept as secrets.json.broken-*; secrets must be entered again.`;
    }
  }

  /** Why secrets read as empty (a damaged file, values encrypted by another user or installation); the backend tells the window. */
  problem?: string;
  onProblem?: (message: string) => void;
  private cannotRead(message: string): void {
    if (this.problem) return;
    this.problem = message;
    this.onProblem?.(message);
  }

  private stampNow(): string {
    const st = statSync(this.path, { throwIfNoEntry: false });
    return st ? `${st.size}:${st.mtimeMs}` : '';
  }

  /**
   * Take what another process wrote since (the app and its MCP server, a second window's process, share this file): each
   * used to keep the file as it was when it started and write all of that back, so a secret saved in one was removed by
   * the next save of the other. A read looks at most every `maxAgeMs`; a write always looks first.
   */
  private refresh(maxAgeMs = 0): void {
    const now = Date.now();
    if (maxAgeMs && now - this.checkedAt < maxAgeMs) return;
    this.checkedAt = now;
    const stamp = this.stampNow();
    if (stamp === this.stamp) return;
    try {
      this.raw = stamp ? (readJson<{ secrets?: Record<string, string> }>(this.path, {}).secrets ?? {}) : {};
      this.cache.clear();
      this.stamp = stamp;
    } catch {
      /* being written, or damaged since: what this process holds stays, and the next look tries again */
    }
  }

  get(name: string): string | undefined {
    this.refresh(250);
    if (this.cache.has(name)) return this.cache.get(name);
    const enc = this.raw[name];
    if (!enc || !this.cipher.isAvailable()) return undefined;
    try {
      const v = this.cipher.decrypt(Buffer.from(enc, 'base64'));
      this.cache.set(name, v);
      return v;
    } catch {
      this.cannotRead('Saved secrets cannot be read on this computer (they were encrypted by another user or installation). Enter them again in Settings or the environment.');
      return undefined;
    }
  }

  async set(name: string, value: string): Promise<void> {
    if (!this.cipher.isAvailable())
      throw new ApsError('ConfigurationError', 'OS secure storage is not available; refusing to store the secret in plain text', {
        suggestions: [
          'On Linux, install and unlock a Secret Service provider (gnome-keyring or KWallet); without one the desktop only offers a key that is in the source code, which protects nothing.',
          'Alternatively provide the secret via an TESTPION_SECRET_* environment variable.',
          `Or accept the weak store for this computer by starting TestPion with ${ALLOW_WEAK_SECRET_STORE_ENV}=1 (the values are then readable by anyone who can read the file).`,
        ],
      });
    const enc = this.cipher.encrypt(value).toString('base64');
    // read here at once, whatever the lock waits for
    this.raw[name] = enc;
    this.cache.set(name, value);
    await withFileLock(this.path, () => {
      this.refresh();
      this.raw[name] = enc;
      this.cache.set(name, value);
      this.flush();
    }, PRIVATE_DIR_MODE);
  }

  async delete(name: string): Promise<void> {
    await withFileLock(this.path, () => {
      this.refresh();
      this.cache.delete(name);
      if (!(name in this.raw)) return;
      delete this.raw[name];
      this.flush();
    }, PRIVATE_DIR_MODE);
  }

  list(): string[] {
    this.refresh(250);
    return Object.keys(this.raw);
  }

  private flush(): void {
    atomicWrite(this.path, JSON.stringify({ schemaVersion: '1.0', note: 'Values are encrypted with the OS credential store and cannot be decrypted on another machine.', secrets: this.raw }, null, 2), { mode: PRIVATE_FILE_MODE });
    this.stamp = this.stampNow();
    this.checkedAt = Date.now();
  }
}

/** A store that is only read here: its values are found, nothing is written to it (the CLI's runs read the vault; only `testpion secrets vault` writes it). */
export function readOnlySecrets(store: SecretStore): SecretStore {
  return {
    kind: store.kind,
    writable: false,
    portable: store.portable,
    parts: [store],
    get: (name) => store.get(name),
    set: async () => {
      throw new ApsError('ConfigurationError', 'This secret store is read only here', { suggestions: ['`testpion secrets vault set` keeps a secret for the command line.'] });
    },
    delete: async () => undefined,
    list: () => store.list(),
  };
}

/** Reads from the first store that has the value; writes go to the first writable store. */
export class ChainSecretStore implements SecretStore {
  readonly kind: string;
  readonly writable: boolean;
  readonly parts: readonly SecretStore[];
  constructor(private stores: SecretStore[]) {
    this.kind = stores.map((s) => s.kind).join(' + ');
    this.writable = stores.some((s) => s.writable);
    this.parts = stores;
  }
  get(name: string) {
    for (const s of this.stores) {
      const v = s.get(name);
      if (v !== undefined) return v;
    }
    return undefined;
  }
  async set(name: string, value: string) {
    const s = this.stores.find((x) => x.writable);
    if (!s) throw new ApsError('ConfigurationError', 'No writable secret store configured');
    await s.set(name, value);
  }
  async delete(name: string) {
    for (const s of this.stores) if (s.writable) await s.delete(name);
  }
  list() {
    return [...new Set(this.stores.flatMap((s) => s.list()))];
  }
}

/**
 * Secret key naming helpers. `envVar` and `workspaceVar` are the names a workspace uses for its own secrets: read and
 * written through `workspaceSecrets(store, workspace)` (secret-scopes.ts), which keeps them apart per workspace on this
 * computer — never on a bare store, where two workspaces with an environment "development" would share them. The same
 * names make the TESTPION_SECRET_* variables of a pipeline (`envNameForSecret`).
 */
export const secretKeys = {
  envVar: (envId: string, key: string) => `env.${envId}.${key}`,
  workspaceVar: (wsId: string, key: string) => `ws.${wsId}.${key}`,
  provider: (providerId: string) => `provider.${providerId}.apiKey`,
  /** The workspace cookie jar (JSON list of cookies), or the one of an environment that keeps its own. */
  cookies: (wsId: string, envId?: string) => `cookies.${wsId}${envId ? `.${envId}` : ''}`,
};

export { workspaceSecrets, workspaceSecretReader, secretScopeOf, ensureSecretScopes, scopedSecretName, WorkspaceSecretStore, SECRET_SCOPES_FILE, type ScopedWorkspace, type SecretScope } from './secret-scopes.js';
