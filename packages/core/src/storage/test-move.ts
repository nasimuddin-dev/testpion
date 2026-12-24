/**
 * Moving a test file, or a folder with everything in it, to another path inside tests/ (`WorkspaceStore.moveTestPath`).
 * A move never loses a file: every refusal comes before anything is written, each file is written at its new path and
 * checked there before its old one goes, and the old folders are removed only when they are empty — a folder is never
 * deleted as a whole. (A move of a folder into itself used to copy it and then delete the folder with the copy in it.)
 */
import { existsSync, readdirSync, readFileSync, realpathSync, rmdirSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { ApsError } from '../errors.js';
import { atomicWrite, isInside, noteOwnChange, relativeInside, removeOwned, renameOwned, samePath } from './fsutil.js';

/** The part of the workspace store a move needs. */
export interface TestMoveStore {
  path(...parts: string[]): string;
  safePath(rel: string, base?: string): string;
  readTestFile(rel: string): string;
  writeTestFile(rel: string, content: string): void;
}

const TEST_FILE_EXT = /\.(ya?ml|json|jsonl|csv|md)$/i;
const refuse = (message: string, suggestion: string) => new ApsError('ValidationError', message, { suggestions: [suggestion] });
/** `a\b/` and `a/b` are one path: compared and reported with `/` and no slash at either end. */
const tidy = (rel: string) =>
  rel
    .split(/[\\/]+/)
    .filter((n) => n && n !== '.')
    .join('/');

/** The files under `dir` as `/sub/name` (relative to it), and its folders deepest first. */
function walkFolder(dir: string): { files: string[]; dirs: string[] } {
  const files: string[] = [];
  const dirs: string[] = [];
  const walk = (at: string, rel: string) => {
    for (const e of readdirSync(at, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(at, e.name), `${rel}/${e.name}`);
      else files.push(`${rel}/${e.name}`);
    }
    dirs.push(at);
  };
  walk(dir, '');
  return { files, dirs };
}

/** The name the folder entry really has (its case, on a file system that ignores case), or the name as given. */
function nameOnDisk(path: string): string {
  const name = basename(path);
  try {
    const names = readdirSync(dirname(path));
    const found = names.includes(name) ? name : names.find((n) => n.toLowerCase() === name.toLowerCase());
    if (found) return found;
    return basename(realpathSync.native(path));
  } catch {
    return basename(path);
  }
}

/** One folder entry under two spellings, on a file system that ignores case (macOS too, where the paths themselves do not compare equal). */
const sameEntry = (a: string, b: string) => samePath(a, b) || (samePath(dirname(a), dirname(b)) && existsSync(b) && nameOnDisk(a) === nameOnDisk(b));

/** Move `from` to `to` (both relative to tests/). Returns the old and new path of each file; nothing when they are the same path. */
export function moveTestPath(store: TestMoveStore, fromAsked: string, toAsked: string): Array<{ from: string; to: string }> {
  const base = store.path('tests');
  const from = tidy(fromAsked);
  const to = tidy(toAsked);
  const src = store.safePath(from, base);
  const dst = store.safePath(to, base);
  if (relativeInside(base, src) === undefined || relativeInside(base, dst) === undefined)
    throw refuse('Name a test file or a folder inside tests/, not tests/ itself', 'Move the files or a subfolder of tests/.');
  const isDir = statSync(src).isDirectory();
  const listed = isDir ? walkFolder(src) : { files: [''], dirs: [] };
  const moved = listed.files.map((f) => ({ from: `${from}${f}`, to: `${to}${f}` }));

  if (sameEntry(src, dst)) {
    // the same entry: nothing to do, unless only the case of its name changes (a rename where the file system ignores case)
    if (basename(dst) === nameOnDisk(src) || basename(dst).toLowerCase() !== nameOnDisk(src).toLowerCase()) return [];
    renameOwned(src, dst);
    return moved;
  }
  if (isDir && isInside(src, dst)) throw refuse(`tests/${from} cannot be moved into itself (tests/${to})`, 'Choose a folder outside the one being moved.');
  if (existsSync(dst)) throw refuse(`tests/${to} exists already`, 'Choose another name, or move or delete what is there first.');
  // what is moved must not be the folder the destination's parents are made in a file of (a/x.yaml → a/x.yaml/b.yaml)
  if (!isDir && isInside(src, dst)) throw refuse(`tests/${to} is inside the file being moved`, 'Choose another folder.');

  // a test file through the writer (YAML text normalised); anything else in a folder byte for byte
  for (const m of moved) {
    if (TEST_FILE_EXT.test(m.from)) store.writeTestFile(m.to, store.readTestFile(m.from));
    else atomicWrite(store.safePath(m.to, base), readFileSync(store.safePath(m.from, base)));
  }
  // every file is at its new path before any old one goes
  const missing = moved.find((m) => !existsSync(store.safePath(m.to, base)));
  if (missing) throw new ApsError('ValidationError', `tests/${missing.to} was not written: nothing was removed from tests/${from}`);
  for (const m of moved) removeOwned(store.safePath(m.from, base));
  // the folders that held them, deepest first, and only when empty: a file that arrived meanwhile keeps its folder
  for (const dir of listed.dirs) {
    try {
      rmdirSync(dir);
      noteOwnChange(dir);
    } catch {
      /* not empty (a file added during the move) or held: it stays */
    }
  }
  return moved;
}
