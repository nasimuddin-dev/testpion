import { ApsError } from '../errors.js';
import { nodeRequire } from './lazy-require.js';
import { unsafeRegexReason } from './safe-regex.js';

// jsonpath-plus loads with the first query, not at startup (see lazy-require.ts)
let jsonPathMod: typeof import('jsonpath-plus') | undefined;
const jsonPathLib = (): typeof import('jsonpath-plus') => (jsonPathMod ??= typeof require === 'function' ? require('jsonpath-plus') : nodeRequire('jsonpath-plus'));

/**
 * Evaluate a JSONPath expression. Returns the list of matches.
 * Accepts `$.a.b`, `a.b` (implicit root), `$['a']`, `$.items[*].id`, filters, etc.
 */
export function queryAll(data: unknown, path: string): unknown[] {
  const p = normalizePath(path);
  if (p === '$') return [data];
  if (data === null || typeof data !== 'object') return [];
  try {
    return jsonPathLib().JSONPath({ path: p, json: data as object, wrap: true }) as unknown[];
  } catch {
    return [];
  }
}

/**
 * Where a JSONPath expression matches: each value with the object or list that holds it and its key there (the root has
 * neither). For changing a document in place (an OpenAPI overlay). A path that cannot be read throws.
 */
export function queryLocations(data: object, path: string): Array<{ parent: object | null; key: string | number | null; value: unknown }> {
  const p = normalizePath(path);
  if (p === '$') return [{ parent: null, key: null, value: data }];
  const unsafe = unsafeJsonPathReason(p);
  if (unsafe) throw new ApsError('ValidationError', `The JSONPath ${p.slice(0, 80)} is refused: ${unsafe}`);
  const found = jsonPathLib().JSONPath({ path: p, json: data, resultType: 'all', wrap: true }) as Array<{ parent: object | null; parentProperty: string | number | null; value: unknown }>;
  return found.map((f) => ({ parent: f.parent ?? null, key: f.parent === null || f.parent === undefined ? null : Array.isArray(f.parent) ? Number(f.parentProperty) : String(f.parentProperty), value: f.value }));
}

/**
 * The path of each match, for rules about a document's places. `keyName`: the expression asks for the names (`$.paths[*]~`),
 * the value is then the last part of the path. A path that cannot be read, or is refused, throws.
 */
export function queryPaths(data: object, path: string): Array<{ path: Array<string | number>; value: unknown; keyName?: boolean }> {
  const p = normalizePath(path);
  if (p === '$') return [{ path: [], value: data }];
  const unsafe = unsafeJsonPathReason(p);
  if (unsafe) throw new ApsError('ValidationError', `The JSONPath ${p.slice(0, 80)} is refused: ${unsafe}`);
  const keyName = /~\s*$/.test(p);
  const lib = jsonPathLib().JSONPath;
  const found = lib({ path: p.replace(/~\s*$/, ''), json: data, resultType: 'all', wrap: true }) as Array<{ path: string; value: unknown }>;
  return (found ?? []).map((f) => ({
    path: lib.toPathArray(f.path).slice(1).map((k: string, i: number, all: string[]) => (/^\d+$/.test(k) && Array.isArray(at(data, all.slice(0, i))) ? Number(k) : k)),
    value: f.value,
    ...(keyName ? { keyName } : {}),
  }));
}
const at = (v: unknown, keys: string[]): unknown => keys.reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], v);

/** What can start a regular expression literal in a filter: the character before it (spaces aside), or nothing. */
const BEFORE_REGEX = '(,=!&|~:?[+-*%<>{;';
/** String methods that make a regular expression of a text they are given. */
const PATTERN_CALL = /\.\s*(match|matchAll|search)\s*$/;

/**
 * Why a JSONPath is not evaluated, or undefined when it is fine. A filter (`?(@property.match(/^\/internal/))`) runs its
 * regular expressions on the thread that serves everyone, with no deadline, so one that can take minutes on a short text
 * (`(a+)+$`) is refused, like every other pattern a person types (safe-regex.ts). So is a pattern that is not written out
 * (`.match(@.pattern)`, a method called by a computed name): what cannot be read cannot be checked.
 */
export function unsafeJsonPathReason(path: string): string | undefined {
  const pattern = (text: string) => {
    const why = unsafeRegexReason(text);
    return why ? `the pattern ${text.length > 40 ? `${text.slice(0, 40)}…` : text} in its filter is not run, because ${why}` : undefined;
  };
  let prev = '';
  for (let i = 0; i < path.length; i++) {
    const c = path[i]!;
    if (/\s/.test(c)) continue;
    if (c === "'" || c === '"' || c === '`') {
      // a text: up to its closing quote
      let j = i + 1;
      while (j < path.length && path[j] !== c) j += path[j] === '\\' ? 2 : 1;
      // the text given to .match( … ) is a pattern too
      if (prev === '(' && PATTERN_CALL.test(path.slice(0, path.lastIndexOf('(', i)))) {
        const why = pattern(path.slice(i + 1, j));
        if (why) return why;
        if (!/^\s*\)/.test(path.slice(j + 1))) return 'the pattern of match or search in its filter must be written out: one regular expression or one text';
      }
      i = j;
      prev = c;
      continue;
    }
    if (c === '/' && (prev === '' || BEFORE_REGEX.includes(prev))) {
      let j = i + 1;
      let inClass = false;
      for (; j < path.length; j++) {
        const d = path[j]!;
        if (d === '\\') j++;
        else if (d === '[') inClass = true;
        else if (d === ']') inClass = false;
        else if (d === '/' && !inClass) break;
      }
      if (j >= path.length) return 'a regular expression in its filter does not end (write it as /pattern/)';
      const why = pattern(path.slice(i + 1, j));
      if (why) return why;
      i = j;
      prev = '/';
      continue;
    }
    if (c === '(') {
      if (prev === ']') return 'its filter calls a method by a computed name (write the call as .name( … ))';
      // .match( … ) takes a pattern that is written out: a regular expression or a text, both read above
      if (PATTERN_CALL.test(path.slice(0, i)) && !/^\s*[/'"`]/.test(path.slice(i + 1))) return 'the pattern of match or search in its filter must be written out: one regular expression or one text';
    }
    prev = c;
  }
  return undefined;
}

/** First match, or undefined. Use `exists()` to distinguish "missing" from `undefined` values. */
export function query(data: unknown, path: string): unknown {
  return queryAll(data, path)[0];
}

export function exists(data: unknown, path: string): boolean {
  return queryAll(data, path).length > 0;
}

function normalizePath(path: string): string {
  const p = path.trim();
  if (!p || p === '$') return '$';
  if (p.startsWith('$')) return p;
  if (p.startsWith('[')) return `$${p}`;
  return `$.${p}`;
}

/** Try to parse a string as JSON; tolerates ```json fenced blocks commonly produced by LLMs. */
export function tryParseJson(text: unknown): { ok: true; value: unknown } | { ok: false } {
  if (typeof text !== 'string') return { ok: false };
  const t = text.trim();
  if (!t) return { ok: false };
  const candidates = [t];
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(t);
  if (fence?.[1]) candidates.push(fence[1].trim());
  const firstObj = t.indexOf('{');
  const lastObj = t.lastIndexOf('}');
  if (firstObj >= 0 && lastObj > firstObj) candidates.push(t.slice(firstObj, lastObj + 1));
  for (const c of candidates) {
    if (!/^[[{"\d-]|^(true|false|null)$/.test(c)) continue;
    try {
      return { ok: true, value: JSON.parse(c) };
    } catch {
      /* try next */
    }
  }
  return { ok: false };
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) {
    // loose numeric/string equality for values coming from YAML/text
    if ((typeof a === 'number' && typeof b === 'string') || (typeof a === 'string' && typeof b === 'number'))
      return String(a) === String(b);
    return false;
  }
  if (a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const bb = b as unknown[];
    return a.length === bb.length && a.every((v, i) => deepEqual(v, bb[i]));
  }
  const ka = Object.keys(a as object);
  const kb = Object.keys(b as object);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/** Infer a permissive JSON schema from an example value (used when `json-schema` has no explicit schema). */
export function inferSchema(example: unknown): Record<string, unknown> {
  if (example === null) return { type: 'null' };
  if (Array.isArray(example)) return { type: 'array', items: example.length ? inferSchema(example[0]) : {} };
  switch (typeof example) {
    case 'string':
      return { type: 'string' };
    case 'number':
      return { type: 'number' };
    case 'boolean':
      return { type: 'boolean' };
    case 'object': {
      const props: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(example as object)) props[k] = inferSchema(v);
      return { type: 'object', properties: props, required: Object.keys(props) };
    }
    default:
      return {};
  }
}
