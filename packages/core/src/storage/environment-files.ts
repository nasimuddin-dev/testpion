/**
 * Which file under environments/ holds an environment. The app names a new file after the id (`<slug of the id>.json`),
 * but a file can be named otherwise — written by hand, copied, pulled from a repository, renamed: `Staging.json` holding
 * the id `stg`. Saving, reordering and deleting go to the file that holds the id; they used to go to `<slug>.json`, so a
 * save made a second file with the same id (and the list showed the old values), and a delete removed nothing.
 */
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { slugify } from '../util/ids.js';
import { readJsonShared } from './fsutil.js';

/** The id the file holds (its own `id`, else its name, as the list reads it); undefined when it cannot be read. */
function idIn(dir: string, file: string): string | undefined {
  try {
    const e = readJsonShared<{ id?: unknown }>(join(dir, file));
    return typeof e?.id === 'string' && e.id ? e.id : file.slice(0, -'.json'.length);
  } catch {
    return undefined;
  }
}

/**
 * The file (absolute) of the environment `id` in `dir`: the one that holds the id, else where a new one is written —
 * `<slug>.json`, or `<slug>-2.json` … when that name is taken by another environment (two ids with the same slug).
 */
export function environmentFilePath(dir: string, id: string): string {
  const slug = slugify(id);
  const named = `${slug}.json`;
  const inNamed = existsSync(join(dir, named)) ? { id: idIn(dir, named) } : undefined;
  // the usual case: the file named after the id, holding it (or unreadable: it is the one being replaced)
  if (inNamed && (inNamed.id === undefined || inNamed.id === id)) return join(dir, named);
  let files: string[] = [];
  try {
    files = readdirSync(dir)
      .filter((f) => f.endsWith('.json') && f !== named)
      .sort();
  } catch {
    /* no folder yet */
  }
  const holder = files.find((f) => idIn(dir, f) === id);
  if (holder) return join(dir, holder);
  if (!inNamed) return join(dir, named);
  for (let i = 2; ; i++) if (!existsSync(join(dir, `${slug}-${i}.json`))) return join(dir, `${slug}-${i}.json`);
}
