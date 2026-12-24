/** The text of a value with the keys of every object in order, so two values hold "the same data" whatever order their keys came in. */
const canon = (v: unknown): string => JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([p], [q]) => (p < q ? -1 : p > q ? 1 : 0))) : x));

/**
 * Whether two values hold the same data, whatever order their object keys are in: a saved item is written in its stable order and a
 * draft in the editor keeps the order it was made in, so comparing their text would call an untouched item changed.
 */
export const sameData = (a: unknown, b: unknown): boolean => canon(a) === canon(b);

/**
 * An editor's own copy of something saved (the workspace's variables, the global variables), when the saved one is read
 * again — after any save in the app, a pull, a file changed on disk. A copy without edits (it holds what was saved
 * before) follows the saved one; a copy with edits keeps them: a refresh in the background never wipes what is typed.
 */
export function followSaved<T>(local: T, wasSaved: T, nowSaved: T): T {
  return sameData(local, wasSaved) ? nowSaved : local;
}

/**
 * An evaluation as an editor has it, with what the engine keeps in the saved one (its prompt versions, its baseline run): both change while
 * the editor is open and it never edits them, so its own copy is out of date. Saved as it was, the editor would delete them.
 */
export function withKept<T extends object>(edited: T, saved: T): T {
  const out = { ...edited } as Record<string, unknown>;
  const from = saved as Record<string, unknown>;
  for (const k of ['promptVersions', 'baselineRun']) {
    if (from[k] === undefined) delete out[k];
    else out[k] = from[k];
  }
  return out as T;
}
