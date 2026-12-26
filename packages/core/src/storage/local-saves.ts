import { sha1Hex } from '../util/hash.js';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { kindOfPath, libraryOfPath } from '@testpion/shared';
import { onBeforeReplace, relativeInside } from './fsutil.js';

/**
 * The earlier saves of the workspace's files, on this computer: just before a file is written over, what it holds is
 * copied to `.local/saves/` (git ignores `.local/`), so a change can be taken back without a git repository and before
 * any commit. The versions are read through the item history (git/item-ops.ts): a version is named `save:<id>` where git
 * names a commit, so the History dialog, `testpion git history --saves` and an agent's `git_history` show both.
 *
 * Kept: the newest 50 versions of a file, none older than 30 days. A burst of saves (typing, an agent's edits) keeps the
 * version before the burst, not each step of it.
 */
export const SAVE_REV = 'save:';
export const SAVES_KEEP = 50;
export const SAVES_DAYS = 30;
const MAX_BYTES = 8 * 1024 * 1024;
/** Saves of one file closer together than this are one change (tests set it to 0). */
export const saveBurst = { ms: 10_000 };

export interface LocalSave {
  id: string;
  /** When this version was saved. */
  savedAt: string;
  /** When the next save took its place. */
  replacedAt: string;
}

const BINARY = /\.(sqlite3?|db3?|png|jpe?g|gif|webp|ico|pdf|zip|gz|xlsx?|parquet)$/i;
const ID = /^([0-9a-z]{9})-([0-9a-z]{9})-([0-9a-f]{12})$/;
const stamp = (ms: number) => Math.max(0, Math.round(ms)).toString(36).padStart(9, '0');
const base = (root: string) => join(root, '.local', 'saves');
const dirOf = (root: string, file: string) => join(base(root), sha1Hex(file).slice(0, 20));

/** Whether a workspace file has its earlier saves kept: the files that hold the user's work, as text. */
export const keepsSaves = (file: string): boolean => !file.startsWith('.') && !BINARY.test(file) && !!(kindOfPath(file, { raw: true }) ?? libraryOfPath(file, { raw: true }));

const idsIn = (dir: string): string[] => {
  try {
    return readdirSync(dir).filter((n) => ID.test(n)).sort().reverse();
  } catch {
    return [];
  }
};

/** Copy what a file holds now aside. A failure never stops the save it comes before. `force`: also within a burst. */
export function keepSave(root: string, file: string, o: { force?: boolean; now?: number } = {}): string | undefined {
  try {
    const abs = join(root, ...file.split('/'));
    if (!existsSync(abs)) return undefined;
    const st = statSync(abs);
    if (!st.isFile() || !st.size || st.size > MAX_BYTES) return undefined;
    const now = o.now ?? Date.now();
    const dir = dirOf(root, file);
    const ids = idsIn(dir);
    const newest = ids[0] && ID.exec(ids[0]);
    if (newest && !o.force) {
      // a clock that was set back: ids go on after the newest one, which lies in the future, so the copy's own time says when it was made
      // (Math.abs: one made before the clock changed must not stop the keeping until it has caught up)
      const stamped = parseInt(newest[1]!, 36);
      const made = stamped > now ? statSync(join(dir, ids[0]!)).mtimeMs : stamped;
      if (Math.abs(now - made) < saveBurst.ms) return undefined;
    }
    const bytes = readFileSync(abs);
    const hash = sha1Hex(bytes).slice(0, 12);
    if (newest && newest[3] === hash) return ids[0];
    mkdirSync(dir, { recursive: true });
    // ids sort by time also when two are taken within one millisecond
    const at = Math.max(now, newest ? parseInt(newest[1]!, 36) + 1 : 0);
    const id = `${stamp(at)}-${stamp(st.mtimeMs)}-${hash}`;
    writeFileSync(join(dir, id), bytes);
    for (const old of [id, ...ids].filter((x, i) => i >= SAVES_KEEP || tooOld(x, now))) rmSync(join(dir, old), { force: true });
    return id;
  } catch {
    return undefined;
  }
}

const tooOld = (id: string, now: number) => now - parseInt(id.slice(0, 9), 36) > SAVES_DAYS * 86_400_000;

/** The earlier saves of a file, newest first. */
export function listSaves(root: string, file: string): LocalSave[] {
  return idsIn(dirOf(root, file)).map((id) => ({ id, savedAt: new Date(parseInt(id.slice(10, 19), 36)).toISOString(), replacedAt: new Date(parseInt(id.slice(0, 9), 36)).toISOString() }));
}

/** The text of an earlier save; undefined when it is not (or no longer) kept. */
export function readSave(root: string, file: string, id: string): string | undefined {
  if (!ID.test(id)) return undefined;
  try {
    return readFileSync(join(dirOf(root, file), id), 'utf8');
  } catch {
    return undefined;
  }
}

/** Forget the earlier saves of files: a secret was taken out of them, and must not stay behind in a copy. */
export function forgetSaves(root: string, files: Iterable<string>): void {
  for (const f of files) rmSync(dirOf(root, f), { recursive: true, force: true });
}

/** Saves past their days, also of files nobody writes any more. Returns how many went. */
export function expireSaves(root: string, now = Date.now()): number {
  let n = 0;
  let dirs: string[] = [];
  try {
    dirs = readdirSync(base(root));
  } catch {
    return 0;
  }
  for (const d of dirs) {
    const dir = join(base(root), d);
    const ids = idsIn(dir);
    const old = ids.filter((id) => tooOld(id, now));
    try {
      if (old.length === ids.length) rmSync(dir, { recursive: true, force: true });
      else for (const id of old) rmSync(join(dir, id), { force: true });
      n += old.length;
    } catch {
      /* in use: the next sweep */
    }
  }
  return n;
}

type Var = { key?: unknown; value?: unknown; secret?: unknown };
/** The variables of an environment, a collection or the workspace file (none when it is another kind of file). */
const varsOf = (text: string): Var[] => {
  try {
    const v = (JSON.parse(text) as { variables?: unknown }).variables;
    return Array.isArray(v) ? (v as Var[]) : [];
  } catch {
    return [];
  }
};
/** Whether this save makes a typed variable a secret: its value moves to the secret store and must not stay in a copy. */
function becomesSecret(path: string, next: Buffer): boolean {
  if (!next.includes('"secret": true') && !next.includes('"secret":true')) return false;
  const secret = new Set(varsOf(next.toString('utf8')).filter((v) => v?.secret === true).map((v) => v.key));
  if (!secret.size) return false;
  try {
    return varsOf(readFileSync(path, 'utf8')).some((v) => v && v.secret !== true && !!v.value && secret.has(v.key));
  } catch {
    return false;
  }
}

const open = new Map<string, { users: number; off: () => void }>(); // registry: one entry per open workspace folder, removed when its last store closes

/** Keep the earlier saves of a workspace while it is open (one listener per folder, however many stores have it open). */
export function watchSaves(root: string): () => void {
  const key = resolve(root);
  let w = open.get(key);
  if (!w) {
    const off = onBeforeReplace((path, next) => {
      const rel = relativeInside(key, path)?.replace(/\\/g, '/');
      if (!rel || !keepsSaves(rel)) return;
      if (becomesSecret(path, next)) forgetSaves(key, [rel]);
      else keepSave(key, rel);
    });
    open.set(key, (w = { users: 0, off }));
  }
  w.users++;
  let done = false;
  return () => {
    if (done) return;
    done = true;
    if (--w.users === 0) {
      w.off();
      open.delete(key);
    }
  };
}
