import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { ApsError } from '../errors.js';
import { atomicWrite, readTextCached } from './fsutil.js';
import { withFileLock } from './file-lock.js';

/**
 * Team secrets: secret values a team keeps in git with the workspace, encrypted. One file in the workspace folder
 * (`team-secrets.json`), every value on its own line and encrypted on its own (AES-256-GCM, bound to the secret's name: a
 * value moved under another name does not open), so two people adding secrets merge like any other text.
 *
 * The key is made here (256 random bits, never a passphrase: the file is readable by everyone who can read the repository,
 * and a passphrase could be guessed offline). It is given to a teammate outside git, once, and kept in the secret store of
 * each computer under the workspace's own scope, or in `TESTPION_TEAM_KEY` (a pipeline). Without the key the workspace works
 * as before: those secrets have no value until they are typed in.
 *
 * A value typed on this computer (or a TESTPION_SECRET_* variable) wins over the team's: storage/secret-scopes.ts asks here last.
 */
export const TEAM_SECRETS_FILE = 'team-secrets.json';
export const TEAM_KEY_ENV = 'TESTPION_TEAM_KEY';
const KEY = /^tpteam_([A-Za-z0-9_-]{43})$/;
const CHECK = 'team secrets of a workspace';
const NOTE = 'Secret values of this workspace, encrypted with the team key (testpion secrets team). Commit this file; never the key.';

interface TeamFile {
  check: string;
  secrets: Record<string, string>;
}

/** The name of the workspace's own secret that keeps the team key on this computer. */
export const teamKeyName = (workspaceId: string): string => `team.${workspaceId}.key`;

/** The name a secret has in the file: an environment's as it is; a workspace variable's without the workspace's id (a copy may have another one). Undefined: never shared (the cookie jar, values a script set). */
export function teamName(workspaceId: string, name: string): string | undefined {
  if (name.startsWith('env.')) return name;
  const ws = `ws.${workspaceId}.`;
  return name.startsWith(ws) ? `globals.${name.slice(ws.length)}` : undefined;
}
/** The other way round: the name a run looks up. */
export const secretNameOfTeam = (workspaceId: string, name: string): string => (name.startsWith('globals.') ? `ws.${workspaceId}.${name.slice(8)}` : name);

export const newTeamKey = (): string => `tpteam_${randomBytes(32).toString('base64url')}`;

function keyBytes(key: string): Buffer {
  const m = KEY.exec(key.trim());
  if (!m)
    throw new ApsError('ValidationError', 'This is not a team key: it starts with tpteam_ and is 50 characters long', {
      suggestions: ['Copy the whole key, as `testpion secrets team key` prints it for a teammate who has it.'],
    });
  return Buffer.from(m[1]!, 'base64url');
}

function seal(key: Buffer, name: string, value: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(name, 'utf8'));
  const body = Buffer.concat([c.update(value, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
}

function open(key: Buffer, name: string, sealed: string): string {
  const raw = Buffer.from(sealed, 'base64');
  if (raw.length < 28) throw new Error('too short');
  const d = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12), { authTagLength: 16 });
  d.setAAD(Buffer.from(name, 'utf8'));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
}

export interface TeamSecretsStatus {
  file: string;
  exists: boolean;
  /** `none`: no team key on this computer; `ok`: it opens the file; `wrong`: it is not the key of this file; `damaged`: the file cannot be read. */
  key: 'none' | 'ok' | 'wrong' | 'damaged';
  /** What to do, when the values cannot be read here. */
  why?: string;
  /** The names in the file, as a run looks them up (never values). */
  names: string[];
}

/** The team secrets of one workspace folder. `key`: the team key on this computer, asked for when it is needed. */
export class TeamSecrets {
  private readonly file: string;

  constructor(
    root: string,
    private readonly workspaceId: string,
    private readonly key: () => string | undefined,
  ) {
    this.file = join(root, TEAM_SECRETS_FILE);
  }

  private load(): TeamFile | undefined {
    const text = readTextCached(this.file);
    if (text === undefined) return undefined;
    let d: Partial<TeamFile> | undefined;
    try {
      d = JSON.parse(text) as Partial<TeamFile>;
    } catch {
      /* conflict markers, or changed by hand: said below */
    }
    if (!d || typeof d.check !== 'string' || !d.secrets || typeof d.secrets !== 'object' || Array.isArray(d.secrets))
      throw new ApsError('ConfigurationError', `${TEAM_SECRETS_FILE} cannot be read (a merge conflict, or a change by hand)`, {
        suggestions: [`Resolve the conflict, or take an earlier version: git checkout HEAD -- ${TEAM_SECRETS_FILE}`],
      });
    return { check: d.check, secrets: d.secrets };
  }

  private opens(key: Buffer, f: TeamFile): boolean {
    try {
      return open(key, 'check', f.check) === CHECK;
    } catch {
      return false;
    }
  }

  private save(f: TeamFile): void {
    const secrets = Object.fromEntries(
      Object.keys(f.secrets)
        .sort()
        .map((k) => [k, f.secrets[k]!]),
    );
    atomicWrite(this.file, `${JSON.stringify({ schemaVersion: '1.0', note: NOTE, check: f.check, secrets }, null, 2)}\n`);
  }

  /** The file and the key that opens it, or an error that says what is missing. */
  private unlocked(): { f: TeamFile; key: Buffer } {
    const f = this.load();
    if (!f) throw new ApsError('ConfigurationError', 'This workspace has no team secrets yet', { suggestions: ['Make them: `testpion secrets team init`.'] });
    const s = this.status();
    if (s.key !== 'ok') throw new ApsError('ConfigurationError', s.why ?? 'The team secrets do not open here');
    return { f, key: keyBytes(this.key()!) };
  }

  /** A value, or undefined (not shared, no key here, or a file that does not open): a read never throws; `status` says why. */
  get(name: string): string | undefined {
    const n = teamName(this.workspaceId, name);
    if (!n) return undefined;
    try {
      const f = this.load();
      const sealed = f && Object.hasOwn(f.secrets, n) ? f.secrets[n] : undefined;
      const key = typeof sealed === 'string' ? this.key() : undefined;
      return key ? open(keyBytes(key), n, sealed!) : undefined;
    } catch {
      return undefined;
    }
  }

  /** The names in the file, as a run looks them up; none when the file cannot be read. */
  names(): string[] {
    try {
      return Object.keys(this.load()?.secrets ?? {}).map((n) => secretNameOfTeam(this.workspaceId, n));
    } catch {
      return [];
    }
  }

  status(): TeamSecretsStatus {
    const base = { file: this.file, names: this.names() };
    let f: TeamFile | undefined;
    try {
      f = this.load();
    } catch (e) {
      return { ...base, exists: true, key: 'damaged', why: (e as Error).message };
    }
    const key = this.key();
    if (!f) return { ...base, exists: false, key: key ? 'ok' : 'none' };
    if (!key) return { ...base, exists: true, key: 'none', why: 'The team key is not on this computer: ask a teammate for it, then enter it once' };
    let ok = false;
    try {
      ok = this.opens(keyBytes(key), f);
    } catch {
      /* not a key */
    }
    return ok
      ? { ...base, exists: true, key: 'ok' }
      : { ...base, exists: true, key: 'wrong', why: 'The team key on this computer does not open the file: it was replaced, or belongs to another workspace. Ask a teammate for the current one' };
  }

  /** Make the file, empty, for a new key. The caller keeps the key first: a file whose key was lost opens for nobody. */
  async create(key: string): Promise<void> {
    const k = keyBytes(key);
    await withFileLock(this.file, () => {
      if (this.load()) throw new ApsError('ValidationError', 'This workspace has team secrets already', { suggestions: ['Enter the team key a teammate has: `testpion secrets team unlock`.'] });
      this.save({ check: seal(k, 'check', CHECK), secrets: {} });
    });
  }

  /** Whether a key opens the file (asked before it is kept). */
  accepts(key: string): boolean {
    const f = this.load();
    return !!f && this.opens(keyBytes(key), f);
  }

  async set(name: string, value: string): Promise<void> {
    const n = teamName(this.workspaceId, name);
    if (!n || /[\r\n]/.test(n)) throw new ApsError('ValidationError', 'Only secret variables of an environment or of the workspace can be shared with the team');
    if (!value) throw new ApsError('ValidationError', 'The value is empty: nothing was shared');
    await withFileLock(this.file, () => {
      const { f, key } = this.unlocked();
      if (this.get(name) === value) return; // the same value would be other bytes: a change in git that changes nothing
      f.secrets = { ...f.secrets, [n]: seal(key, n, value) };
      this.save(f);
    });
  }

  /** Take a secret out of the file (needs no key). True when it was there. */
  async delete(name: string): Promise<boolean> {
    const n = teamName(this.workspaceId, name);
    return withFileLock(this.file, () => {
      const f = this.load();
      if (!f || !n || !Object.hasOwn(f.secrets, n)) return false;
      const { [n]: _gone, ...secrets } = f.secrets;
      this.save({ check: f.check, secrets });
      return true;
    });
  }

  /** Every value encrypted again under a new key. `keep` stores that key before the file changes. */
  async rotate(newKey: string, keep: (key: string) => Promise<void>): Promise<number> {
    const { f, key } = this.unlocked();
    const next = keyBytes(newKey);
    const secrets = Object.fromEntries(
      Object.entries(f.secrets).map(([n, v]) => {
        try {
          return [n, seal(next, n, open(key, n, v))];
        } catch {
          throw new ApsError('ConfigurationError', `${n} does not open with the team key: remove it or share it again, then replace the key`);
        }
      }),
    );
    const before = this.key()!;
    await keep(newKey);
    try {
      await withFileLock(this.file, () => this.save({ check: seal(next, 'check', CHECK), secrets }));
    } catch (e) {
      await keep(before);
      throw e;
    }
    return Object.keys(secrets).length;
  }
}
