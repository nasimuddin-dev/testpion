/**
 * Who owns an item, for a workspace several teams share: the owners CODEOWNERS names for the file that holds it (the
 * last matching rule wins, as GitHub reads the file), and who last changed that file in git. The Info panel, `ref_info`,
 * `testpion item owners` and a Needs-attention line (*@payments-team: monitor "Checkout" is failing*) read them here.
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gitLog, realFolder, repoRoot, toRepoPath } from './git.js';

export interface OwnerRule {
  pattern: string;
  owners: string[];
}

const PLACES = ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS'];

/** The rules of the repository's CODEOWNERS, in file order (comments and empty lines left out); none without the file. */
export function parseCodeowners(text: string): OwnerRule[] {
  const rules: OwnerRule[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    // the pattern ends at the first space that is not escaped (`path\ with\ spaces` is one pattern); it is kept as written
    let end = 0;
    while (end < line.length && !/\s/.test(line[end]!)) end += line[end] === '\\' && end + 1 < line.length ? 2 : 1;
    const pattern = line.slice(0, end);
    const owners = line
      .slice(end)
      .replace(/(^|\s)#.*$/, '')
      .trim()
      .split(/\s+/)
      .filter((o) => o.startsWith('@') || o.includes('@'));
    rules.push({ pattern, owners });
  }
  return rules;
}

/** One path segment of a pattern as a regular expression: `*` and `?` stay inside the segment, `\x` is x itself, the rest is literal. */
function segmentRegex(segment: string): string {
  let out = '';
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i]!;
    if (c === '\\' && i + 1 < segment.length) out += segment[++i]!.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    else if (c === '*') {
      while (segment[i + 1] === '*') i++;
      out += '[^/]*';
    } else if (c === '?') out += '[^/]';
    else out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return out;
}

/**
 * A CODEOWNERS pattern as a regular expression over a repository-relative path, as GitHub matches it (gitignore-like,
 * with GitHub's differences):
 * - a leading `/`, or a `/` inside the pattern, ties it to the repository root; a bare name (`*.js`, `apps/`) matches at any depth;
 * - a name matches the file or the folder of that name with everything in it; a trailing `/` only the folder;
 * - a last segment `*` (`docs/*`, `/tests/*`) matches the direct children only, never what is in a folder below;
 * - a segment of two stars is any number of folders, none included (two stars then `/logs` is also `logs`; `a`, two stars, `b`
 *   is also `a/b`); as the last segment it is everything inside the folder before it.
 */
function patternRegex(pattern: string): RegExp {
  const dirOnly = /(^|[^\\])\/$/.test(pattern) || pattern === '/';
  const segments = pattern.replace(/^\//, '').replace(/\/$/, '').split('/');
  const anchored = pattern.startsWith('/') || segments.length > 1;
  const last = segments.length - 1;
  let body = '';
  segments.forEach((s, i) => {
    if (s === '**') body += i === last ? '.*' : '(?:.*/)?';
    else body += segmentRegex(s) + (i < last ? '/' : '');
  });
  const end = segments[last] === '**' ? '' : !dirOnly && segments[last] === '*' ? '$' : '(/|$)';
  return new RegExp(`${anchored ? '^' : '(^|/)'}${body}${end}`);
}

/** The compiled patterns, by their text: the owners of every row of a list are asked for with the same few rules. */
const compiled = new Map<string, RegExp>(); // bounded: cleared above 2000 patterns
function regexOf(pattern: string): RegExp {
  let re = compiled.get(pattern);
  if (!re) {
    if (compiled.size >= 2000) compiled.clear();
    compiled.set(pattern, (re = patternRegex(pattern)));
  }
  return re;
}

/** The owners of a repository-relative path: the last matching rule's. */
export function ownersOf(rules: OwnerRule[], repoPath: string): string[] {
  let found: string[] = [];
  const path = repoPath.replace(/\\/g, '/').replace(/^\/+/, '');
  for (const r of rules) if (regexOf(r.pattern).test(path)) found = r.owners;
  return found;
}

/** Whether a folder at or above the workspace has a CODEOWNERS: without one there is no reason to start git (every listing asks). */
function codeownersNear(ws: string): boolean {
  let real = ws;
  try {
    real = realpathSync(ws); // (git names the repository by its real path)
  } catch {
    /* gone: git says so */
  }
  for (let dir = real; ; dir = dirname(dir)) {
    if (PLACES.some((p) => existsSync(join(dir, p)))) return true;
    if (dirname(dir) === dir) return false;
  }
}

/**
 * The root of the repository that holds the workspace, read from the folders: the nearest one with a `.git` that is a repository's (or the
 * file of a worktree or submodule). Asking git costs a process for every listing. Undefined when only git can say: its variables name
 * another repository, or the `.git` is not an ordinary one.
 */
function rootFromFolders(ws: string): string | undefined {
  if (process.env.GIT_DIR || process.env.GIT_WORK_TREE || process.env.GIT_CEILING_DIRECTORIES) return undefined;
  for (let dir = realFolder(ws); ; dir = dirname(dir)) {
    const git = join(dir, '.git');
    try {
      if (!statSync(git).isDirectory()) return dir;
      // (`core.worktree` puts the files somewhere else)
      return existsSync(join(git, 'HEAD')) && !/^\s*worktree\s*=/im.test(readFileSync(join(git, 'config'), 'utf8')) ? dir : undefined;
    } catch {
      if (existsSync(git) || dirname(dir) === dir) return undefined;
    }
  }
}

/** The CODEOWNERS rules of the repository the workspace is in, from where GitHub reads them; none when there is no file. */
export async function workspaceCodeowners(ws: string): Promise<{ repo: string; rules: OwnerRule[] } | undefined> {
  if (!codeownersNear(ws)) return undefined;
  const repo = rootFromFolders(ws) ?? (await repoRoot(ws));
  if (!repo) return undefined;
  const place = PLACES.map((p) => join(repo, p)).find((p) => existsSync(p));
  if (!place) return undefined;
  try {
    return { repo, rules: parseCodeowners(readFileSync(place, 'utf8')) };
  } catch {
    return undefined;
  }
}

/**
 * The owners of each collection (from CODEOWNERS, by the collection's file), by collection id: what the Collections tree
 * shows on a collection and filters by (`@payments`), and `testpion collections --owner`. Empty without a CODEOWNERS;
 * a collection no rule names is left out.
 */
export async function collectionOwners(store: { root: string; collectionFileOf(id: string): string }, ids: string[]): Promise<Record<string, string[]>> {
  const co = await workspaceCodeowners(store.root).catch(() => undefined);
  if (!co) return {};
  const out: Record<string, string[]> = {};
  for (const id of ids) {
    let file: string;
    try {
      file = store.collectionFileOf(id);
    } catch {
      continue;
    }
    const owners = ownersOf(co.rules, toRepoPath(co.repo, store.root, file));
    if (owners.length) out[id] = owners;
  }
  return out;
}

/** Whether a typed team names one of these owners (shared with the window). */
export { ownedBy } from '@testpion/shared';

export interface Ownership {
  /** The workspace file the owners are read for. */
  file: string;
  /** From CODEOWNERS; empty when no rule names the file (or there is no file). */
  owners: string[];
  /** Who last changed the file in git, when it has a commit. */
  lastChange?: { author: string; date: string; subject: string; short: string };
}

/** Owners and the last change of a workspace file (`collections/payments.json`, `tests/smoke.yaml`). */
export async function ownershipOf(ws: string, file: string, codeowners?: Awaited<ReturnType<typeof workspaceCodeowners>>): Promise<Ownership> {
  const co = codeowners === undefined ? await workspaceCodeowners(ws) : codeowners;
  const owners = co ? ownersOf(co.rules, toRepoPath(co.repo, ws, file)) : [];
  const last = (await gitLog(ws, { path: file, limit: 1 }))[0];
  return { file, owners, ...(last ? { lastChange: { author: last.author, date: last.date, subject: last.subject, short: last.short } } : {}) };
}
