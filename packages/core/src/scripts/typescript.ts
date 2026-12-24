import * as nodeModule from 'node:module';
import { Script } from 'node:vm';

/**
 * TypeScript in scripts. A script that is not JavaScript but is TypeScript runs with its types taken out: nobody has to mark it.
 * Node does it (`module.stripTypeScriptTypes`), and puts spaces where a type was, so lines and columns in an error are the ones the
 * person sees. Types are not checked. What needs more than leaving types out (`enum`, `namespace`, parameter properties) is refused.
 */
type Strip = (code: string) => string;
const strip = (nodeModule as { stripTypeScriptTypes?: Strip }).stripTypeScriptTypes;

/** A script is the body of an async function (`await` and `return` at the top); all on the first line, so positions move by its length only. */
const HEAD = 'async function __script() {';
const body = (code: string) => `${HEAD}${code}\n}`;

const isJavaScript = (code: string): boolean => {
  try {
    new Script(body(code));
    return true;
  } catch {
    return false;
  }
};

/** Node says once that the function is experimental, on standard error: not for a person who runs a test. */
function quietly<T>(fn: () => T): T {
  const emit = process.emitWarning;
  process.emitWarning = (() => undefined) as typeof process.emitWarning;
  try {
    return fn();
  } finally {
    process.emitWarning = emit;
  }
}

export interface PlainScript {
  code: string;
  /** Set for a TypeScript script that cannot run: which feature, and what to write instead. */
  error?: string;
}

const seen = new Map<string, PlainScript>(); // bounded: MAX_SEEN scripts, the oldest goes first (a run sends the same few again and again)
const MAX_SEEN = 200;

function convert(code: string): PlainScript {
  if (!strip || isJavaScript(code)) return { code };
  try {
    const plain = quietly(() => strip(body(code))).slice(HEAD.length, -2);
    return isJavaScript(plain) ? { code: plain } : { code };
  } catch (e) {
    const err = e as { code?: string; message: string };
    // not TypeScript either: the engine says what is wrong with it as JavaScript
    if (err.code !== 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX') return { code };
    const what = err.message.split('\n')[0]!.replace(/ in strip-only mode$/, '');
    return { code, error: `SyntaxError: ${what} in a script: types are only left out, so write it in plain JavaScript (an object instead of an enum)` };
  }
}

/** The script as JavaScript: as it is, or without its types. */
export function withoutTypes(code: string): PlainScript {
  const hit = seen.get(code);
  if (hit) return hit;
  const r = convert(code);
  if (seen.size >= MAX_SEEN) seen.delete(seen.keys().next().value!);
  seen.set(code, r);
  return r;
}
