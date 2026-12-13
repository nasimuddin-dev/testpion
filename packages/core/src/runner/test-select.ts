import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { kindOfPath } from '@testpion/shared';
import { ApsError } from '../errors.js';
import { runGit } from '../git/git.js';
import { discoverFiles } from './loader.js';

/**
 * Which test files a run takes, for CI: a share of them (`--shard 2/4`, so a big suite runs on several runners at once) and
 * only the ones a change touches (`--changed [ref]`, so a pull request runs what it could have broken).
 *
 * Both choose whole files, never single tests: the steps of a flow wait for each other, and a file is what a person reads
 * in the report. Changed-only is careful rather than clever: when it cannot tell what a change touches, every file runs,
 * and the answer always says why each file was taken.
 */

export interface Shard {
  /** 1 … count. */
  index: number;
  count: number;
}

/** `2/4`: the second of four shares. */
export function parseShard(text: string): Shard {
  const m = /^\s*(\d{1,4})\s*\/\s*(\d{1,4})\s*$/.exec(String(text));
  const index = m ? Number(m[1]) : 0;
  const count = m ? Number(m[2]) : 0;
  if (!m || count < 1 || index < 1 || index > count) throw new ApsError('ValidationError', `--shard is index/count, for example 2/4 (the second of four shares), not "${String(text).slice(0, 40)}"`);
  return { index, count };
}

/** Every test file the patterns name, once, in an order that is the same on every machine (so the shares never overlap). */
export async function listTestFiles(patterns: string[], cwd: string): Promise<string[]> {
  const seen = new Set<string>();
  for (const p of patterns) for await (const f of discoverFiles(p, cwd)) seen.add(f);
  const key = (f: string) => relative(cwd, f).split(sep).join('/');
  return [...seen].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}

/** The files of one share: every count-th file of the ordered list, so the shares are the same size to within one file. */
export function shardFiles(files: string[], shard: Shard): string[] {
  return files.filter((_, i) => i % shard.count === shard.index - 1);
}

export interface ChangedSelection {
  /** What the change was measured against (a commit), or undefined when it could not be measured. */
  base?: string;
  ref?: string;
  /** Changed files inside the workspace, relative to it. */
  changed: string[];
  /** The files to run with the reason for each; every file when `all` says why. */
  files: Array<{ file: string; why: string }>;
  /** Why every file runs (the change could not be measured, or it touches what every test uses). */
  all?: string;
}

interface ChangedDeps {
  git?: (cwd: string, args: string[]) => Promise<string>;
  env?: Record<string, string | undefined>;
  read?: (path: string) => string | undefined;
}

const posix = (p: string) => p.split(sep).join('/');
/** Local state and outputs: a change there is never a reason to run a test. */
const IGNORED = /^(runs|reports|traces|baselines|testpion-results|node_modules|\.git)\//;
/** What every test may use: a change there runs everything. */
const EVERYWHERE = /^(environments\/|workspace\.json$|providers\.json$|mcp-servers\.json$|\.env)/;
/** What tests are made of: a change there that no test file names may still reach a test through another file. */
const isContent = (r: string): boolean => /^(scripts|payloads)\//.test(r) || ['collection', 'dataset', 'proto', 'spec'].includes(kindOfPath(r, { raw: true })?.kind ?? '');

/**
 * The test files a change touches. `ref`: what to compare with (a branch, tag or commit); without it the pull request's base
 * in CI (GITHUB_BASE_REF, CI_MERGE_REQUEST_TARGET_BRANCH_NAME, SYSTEM_PULLREQUEST_TARGETBRANCH), else origin's default
 * branch, else main. The change is everything since the two parted (the merge base), with what is not committed yet.
 *
 * A changed test file runs. A changed environment, workspace.json or provider list runs everything. Any other changed file
 * of the workspace (a collection, dataset, payload, proto, spec, script) runs the test files that name it: by its path, its
 * file name, or the name / id inside it.
 */
export async function changedTestFiles(root: string, files: string[], ref?: string, deps: ChangedDeps = {}): Promise<ChangedSelection> {
  const git = deps.git ?? ((cwd, args) => runGit(cwd, args, { timeoutMs: 20_000 }));
  const env = deps.env ?? process.env;
  const read = deps.read ?? ((p) => (existsSync(p) ? readFileSync(p, 'utf8') : undefined));
  const everything = (why: string, more: Partial<ChangedSelection> = {}): ChangedSelection => ({ changed: [], ...more, files: files.map((file) => ({ file, why })), all: why });
  try {
    await git(root, ['rev-parse', '--show-toplevel']);
  } catch {
    return everything('this folder is not in a git repository, so what changed is not known');
  }
  const ciBase = env.GITHUB_BASE_REF || env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME || env.SYSTEM_PULLREQUEST_TARGETBRANCH?.replace(/^refs\/heads\//, '');
  const candidates = ref ? [ref] : [...(ciBase ? [`origin/${ciBase}`, ciBase] : []), 'origin/HEAD', 'origin/main', 'origin/master', 'main', 'master'];
  let base: string | undefined;
  let used: string | undefined;
  for (const c of candidates) {
    if (/^-/.test(c)) continue; // never an option
    const b = (await git(root, ['merge-base', 'HEAD', c]).catch(() => '')).trim();
    if (b) {
      base = b;
      used = c;
      break;
    }
  }
  if (!base) {
    if (ref) throw new ApsError('ValidationError', `--changed ${ref}: git knows no such branch, tag or commit here (in CI, fetch it first: a shallow clone has only the commit it builds)`);
    return everything('no branch to compare with was found (origin/main, main …): name one with --changed <ref>');
  }
  // what a run wrote (-o <dir>: results.jsonl with its reports beside it, or in folders under it) is an output, not a change
  const inRunOutput = (r: string) => {
    const dir = dirname(resolve(root, r));
    return [dir, dirname(dir)].some((d) => d.length >= root.length && existsSync(join(d, 'results.jsonl')));
  };
  // asked from the workspace folder, relative to it: git's own spelling of the repository's path (a long path where the
  // folder was opened by its 8.3 short name, the target of a link or a subst drive) then never has to match ours
  const list = async (args: string[]) => (await git(root, args)).split('\0').filter(Boolean);
  let names: Set<string>;
  try {
    names = new Set([...(await list(['diff', '--name-only', '--relative', '-z', base])), ...(await list(['ls-files', '--others', '--exclude-standard', '-z']))]);
  } catch {
    // careful, not clever: a change that cannot be listed (git timed out on a big repository, a broken index) runs everything
    return everything('git could not list what changed, so every file runs', { base, ref: used });
  }
  const inside = [...names]
    .filter((r) => r && !r.startsWith('../') && !isAbsolute(r))
    .filter((r) => !IGNORED.test(r) && !inRunOutput(r))
    .sort();
  const found = { base, ref: used, changed: inside };
  const wide = inside.find((r) => EVERYWHERE.test(r));
  if (wide) return everything(`${wide} changed, which every test may use`, found);
  const mine = new Map(files.map((f) => [posix(relative(root, f)), f]));
  const picked = new Map<string, string>();
  const others: string[] = [];
  for (const r of inside) {
    const f = mine.get(r);
    if (f) picked.set(f, 'it changed');
    else others.push(r);
  }
  if (others.length) {
    // what a test file can name a changed file by: its path, its file name, and the name / id written inside it
    const marks = others.map((r) => {
      const stem = basename(r, extname(r)).replace(/\.(collection|environment|suite|dataset|test|flow)$/i, '');
      const out = new Set([r, basename(r), ...(stem.length >= 3 ? [stem] : [])]);
      if (/\.json$/i.test(r)) {
        try {
          const d = JSON.parse(read(resolve(root, r)) ?? 'null') as { id?: unknown; name?: unknown } | null;
          for (const v of [d?.id, d?.name]) if (typeof v === 'string' && v.trim().length >= 3) out.add(v.trim());
        } catch {
          /* not JSON a name can be read from: its path and file name still count */
        }
      }
      return { r, marks: [...out].map((m) => m.toLowerCase()) };
    });
    const named = new Set<string>();
    for (const f of files) {
      const text = (read(f) ?? '').toLowerCase().replace(/\\/g, '/');
      const hits = marks.filter((m) => m.marks.some((mark) => text.includes(mark)));
      if (!hits.length) continue;
      for (const h of hits) named.add(h.r);
      if (!picked.has(f)) picked.set(f, `it names ${hits[0]!.r}, which changed`);
    }
    // a changed collection, script, payload … that no test names (a script a collection uses) may still be used through
    // another file: what it touches is not known, so every file runs
    const unnamed = others.find((r) => isContent(r) && !named.has(r));
    if (unnamed) return everything(`${unnamed} changed and no test file names it: it may be used through another file`, found);
  }
  return { ...found, files: files.filter((f) => picked.has(f)).map((file) => ({ file, why: picked.get(file)! })) };
}
