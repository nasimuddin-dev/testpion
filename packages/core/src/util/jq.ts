/**
 * jq filters for the engine: the reader of `@testpion/shared/jq`, with the guard every user's regular expression goes through.
 * The desktop bundle loads this file (and the reader) at first use: apps/desktop/scripts/lazy-engine.mjs.
 */
import { jq, jqProblem as problem } from '@testpion/shared/jq';
import { compileUserRegex, safeMatchAll } from './safe-regex.js';

const MAX_VALUES = 10_000;

/** Every value a jq filter gives for a body. Throws an error that says what is wrong. */
export function jqValues(body: unknown, filter: string): unknown[] {
  return jq(filter, body, { maxResults: MAX_VALUES, matchAll: (pattern, flags, text) => safeMatchAll(compileUserRegex(pattern, `${flags}g`, 'The regular expression'), text, MAX_VALUES).matches });
}

/** Why a filter cannot be read, or undefined. */
export function jqProblem(filter: string): string | undefined {
  return problem(filter);
}
