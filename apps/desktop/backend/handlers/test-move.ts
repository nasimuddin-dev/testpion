/**
 * Moving (renaming) a test file or a folder of them inside tests/ (`tests.move`). The engine does the move; here every way
 * it can refuse is said in words a person can act on: what is missing, what is in the way, where the path points. A raw
 * file-system error (ENOENT with an absolute path of this computer) never reaches the window or an agent.
 */
import { existsSync } from 'node:fs';
import { ApsError, normalizeError, samePath } from '@testpion/core';
import type { Backend } from '../backend.js';

export function moveTestPath(be: Backend, from: string, to: string): Array<{ from: string; to: string }> {
  const base = be.ws.path('tests');
  // (a path that leaves tests/, or is too long for Windows, is refused by the engine with its own sentence)
  const src = be.ws.safePath(from, base);
  const dst = be.ws.safePath(to, base);
  if (!existsSync(src)) throw new ApsError('ValidationError', `tests/${from} does not exist`, { why: 'It was moved, renamed or deleted meanwhile (by a pull, another program, another window).', suggestions: ['Reload the Tests tree and try again.'] });
  // a file moved onto another would replace it without a word; a different spelling of the same file (a.yaml to A.yaml) is a rename
  if (!samePath(src, dst) && existsSync(dst))
    throw new ApsError('ValidationError', `tests/${to} exists already`, { why: 'Moving there would replace it.', suggestions: ['Choose another name, or rename or delete the one that is there first.'] });
  try {
    return be.ws.moveTestPath(from, to);
  } catch (e) {
    if (e instanceof ApsError) throw e; // the engine's refusal, as it says it
    // a failure of the disk (in use, no rights, full): the engine's words for its code, never the absolute path of this computer
    const err = normalizeError(e);
    throw new ApsError(err.kind, `Could not move tests/${from} to tests/${to}: ${err.message}`, { why: err.why, suggestions: err.suggestions, details: err.details, cause: e });
  }
}
