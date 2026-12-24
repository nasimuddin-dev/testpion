import { compileUserRegex } from '../util/safe-regex.js';

/**
 * The matching rules of a Pact file (specification 2, 3 and 4) on an answer: what the consumer wrote as an example must be there,
 * equal unless a rule says otherwise, and anything more is allowed. Every difference is reported with its path.
 */
export interface PactMatcher {
  match?: string;
  [option: string]: unknown;
}
export interface PactRule {
  combine: 'AND' | 'OR';
  matchers: PactMatcher[];
}
/** Rules by JSON path (`$.items[*].id`). */
export type PactRules = Record<string, PactRule>;

export interface Mismatch {
  path: string;
  message: string;
}

type Token = string | number;

/** `$.items[*]['a.b'][0]` → items, *, a.b, 0. */
export function pactPath(expr: string): Token[] {
  const out: Token[] = [];
  for (const m of expr.replace(/^\$/, '').matchAll(/\.?\[\s*'((?:[^'\\]|\\.)*)'\s*\]|\.?\[\s*"((?:[^"\\]|\\.)*)"\s*\]|\[\s*(\d+|\*)\s*\]|\.?([^.[\]]+)/g)) {
    if (m[3] !== undefined) out.push(m[3] === '*' ? '*' : Number(m[3]));
    else out.push((m[1] ?? m[2] ?? m[4]!).replace(/\\(.)/g, '$1'));
  }
  return out;
}

const show = (path: Token[]) => path.reduce<string>((s, t) => s + (typeof t === 'number' ? `[${t}]` : /^[\w-]+$/.test(t) ? `.${t}` : `['${t}']`), '$');
const brief = (v: unknown) => {
  const s = JSON.stringify(v) ?? 'nothing';
  return s.length > 80 ? `${s.slice(0, 77)}...` : s;
};
const kind = (v: unknown) => (v === null ? 'null' : Array.isArray(v) ? 'a list' : typeof v === 'object' ? 'an object' : `a ${typeof v}`);
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const nameOf = (m: PactMatcher): string => m.match ?? ('regex' in m ? 'regex' : 'min' in m || 'max' in m ? 'type' : 'timestamp' in m ? 'timestamp' : 'date' in m ? 'date' : 'time' in m ? 'time' : 'type');
/** Matchers that also hold for everything below the path they are written at. */
const CASCADES = new Set(['type', 'equality']);

interface Compiled {
  path: Token[];
  rule: PactRule;
}

/** The rule of a path: the most specific one that covers it (an exact name counts more than `*`, then the longer one). */
function ruleOf(rules: Compiled[], path: Token[]): { rule: PactRule; exact: boolean } | undefined {
  let best: { rule: PactRule; exact: boolean; weight: number; length: number } | undefined;
  for (const r of rules) {
    if (r.path.length > path.length) continue;
    const exact = r.path.length === path.length;
    const matchers = exact ? r.rule.matchers : r.rule.matchers.filter((m) => CASCADES.has(nameOf(m)));
    if (!matchers.length) continue;
    let weight = 2;
    for (let i = 0; i < r.path.length && weight; i++) weight *= r.path[i] === '*' ? 1 : String(r.path[i]) === String(path[i]) ? 2 : 0;
    if (!weight) continue;
    if (!best || weight > best.weight || (weight === best.weight && r.path.length > best.length)) best = { rule: { ...r.rule, matchers }, exact, weight, length: r.path.length };
  }
  return best;
}

/** A Java date pattern (`yyyy-MM-dd'T'HH:mm:ss.SSSXXX`) as a regular expression; undefined when it has a letter not known here. */
function datePattern(format: string): RegExp | undefined {
  const by: Record<string, (n: number) => string> = {
    y: (n) => (n === 2 ? '\\d{2}' : '\\d{4}'),
    M: (n) => (n === 1 ? '(?:1[0-2]|0?[1-9])' : n === 2 ? '(?:0[1-9]|1[0-2])' : '[A-Za-z]+\\.?'),
    d: (n) => (n === 1 ? '(?:3[01]|[12]\\d|0?[1-9])' : '(?:0[1-9]|[12]\\d|3[01])'),
    H: (n) => (n === 1 ? '(?:2[0-3]|1\\d|0?\\d)' : '(?:[01]\\d|2[0-3])'),
    h: (n) => (n === 1 ? '(?:1[0-2]|0?[1-9])' : '(?:0[1-9]|1[0-2])'),
    m: (n) => (n === 1 ? '[0-5]?\\d' : '[0-5]\\d'),
    s: (n) => (n === 1 ? '[0-5]?\\d' : '[0-5]\\d'),
    S: (n) => `\\d{${n}}`,
    n: () => '\\d{1,9}',
    a: () => '(?:AM|PM|am|pm)',
    E: () => '[A-Za-z]+',
    X: (n) => (n === 1 ? '(?:Z|[+-]\\d{2}(?:\\d{2})?)' : n === 2 ? '(?:Z|[+-]\\d{4})' : '(?:Z|[+-]\\d{2}:\\d{2})'),
    x: (n) => (n === 1 ? '[+-]\\d{2}(?:\\d{2})?' : n === 2 ? '[+-]\\d{4}' : '[+-]\\d{2}:\\d{2}'),
    Z: (n) => (n > 4 ? '(?:Z|[+-]\\d{2}:\\d{2})' : '[+-]\\d{4}'),
    z: () => '[A-Za-z][\\w/+:-]*',
  };
  let out = '';
  for (const m of format.matchAll(/'((?:[^']|'')*)'|([A-Za-z])\2*|[^A-Za-z']+/g)) {
    if (m[1] !== undefined) out += m[1] === '' ? "'" : m[1].replace(/''/g, "'").replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    else if (m[2]) {
      const part = by[m[2]];
      if (!part) return undefined;
      out += part(m[0].length);
    } else out += m[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`);
}

const ISO = {
  date: "yyyy-MM-dd",
  time: "HH:mm:ss",
  timestamp: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/,
};

/** One matcher on one value: what is wrong, or nothing. */
function check(m: PactMatcher, expected: unknown, actual: unknown): string | undefined {
  const name = nameOf(m);
  const text = typeof actual === 'string' || typeof actual === 'number' || typeof actual === 'boolean' ? String(actual) : undefined;
  switch (name) {
    case 'equality':
      return JSON.stringify(sorted(expected)) === JSON.stringify(sorted(actual)) ? undefined : `expected ${brief(expected)}, got ${brief(actual)}`;
    case 'regex': {
      if (typeof m.regex !== 'string') return 'the regex rule has no pattern';
      if (text === undefined) return `expected text matching /${m.regex}/, got ${kind(actual)}`;
      return compileUserRegex(m.regex, '', 'The pattern of a Pact rule').test(text) ? undefined : `${brief(actual)} does not match /${m.regex}/`;
    }
    case 'type': {
      const size = Array.isArray(actual) ? actual.length : undefined;
      if (kind(expected) !== kind(actual)) return `expected ${kind(expected)} like ${brief(expected)}, got ${actual === undefined ? 'nothing' : `${kind(actual)}: ${brief(actual)}`}`;
      if (size !== undefined && typeof m.min === 'number' && size < m.min) return `expected at least ${m.min} entries, got ${size}`;
      if (size !== undefined && typeof m.max === 'number' && size > m.max) return `expected at most ${m.max} entries, got ${size}`;
      return undefined;
    }
    case 'integer':
      return typeof actual === 'number' && Number.isInteger(actual) ? undefined : `expected a whole number, got ${brief(actual)}`;
    // 5.0 arrives as 5 in JSON.parse: a decimal without a fraction cannot be told from a whole number here
    case 'decimal':
    case 'number':
      return typeof actual === 'number' ? undefined : `expected a number, got ${brief(actual)}`;
    case 'boolean':
      return typeof actual === 'boolean' || actual === 'true' || actual === 'false' ? undefined : `expected true or false, got ${brief(actual)}`;
    case 'null':
      return actual === null ? undefined : `expected null, got ${brief(actual)}`;
    case 'include':
      return text?.includes(String(m.value ?? '')) ? undefined : `${brief(actual)} does not contain ${brief(m.value)}`;
    case 'notEmpty':
      return actual === undefined || actual === null || actual === '' || (Array.isArray(actual) && !actual.length) || (isObject(actual) && !Object.keys(actual).length) ? `expected a value that is not empty, got ${brief(actual)}` : undefined;
    case 'semver':
      return text !== undefined && /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(text) ? undefined : `${brief(actual)} is not a version like 1.2.3`;
    case 'date':
    case 'time':
    case 'timestamp':
    case 'datetime': {
      const format = (m.format ?? m[name]) as string | undefined;
      const re = format ? datePattern(format) : name === 'date' || name === 'time' ? datePattern(ISO[name]) : ISO.timestamp;
      if (!re) return `the date format "${format}" is not supported`;
      return text !== undefined && re.test(text) ? undefined : `${brief(actual)} is not a ${name === 'date' || name === 'time' ? name : 'date and time'}${format ? ` like ${format}` : ''}`;
    }
    case 'values':
    case 'eachKey':
    case 'eachValue':
    case 'arrayContains':
      return undefined; // these are about what is inside: see walk
    default:
      return `the rule "${name}" is not supported, so this value was not checked`;
  }
}

/** Object keys in one order, for a comparison by value. */
const sorted = (v: unknown): unknown => (Array.isArray(v) ? v.map(sorted) : isObject(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);

const LIMIT = 50;

function applyRule(rule: PactRule, expected: unknown, actual: unknown): string | undefined {
  const problems = rule.matchers.map((m) => check(m, expected, actual));
  const bad = problems.filter((p): p is string => !!p);
  if (rule.combine === 'OR') return bad.length === rule.matchers.length ? bad.join(', and ') : undefined;
  return bad[0];
}

const rulesOf = (m: unknown): PactRule => ({ combine: 'AND', matchers: (Array.isArray(m) ? m : []) as PactMatcher[] });

function walk(rules: Compiled[], path: Token[], expected: unknown, actual: unknown, out: Mismatch[]): void {
  if (out.length >= LIMIT) return;
  const add = (message: string, at = path) => void out.push({ path: show(at), message });
  const found = ruleOf(rules, path);
  const inside = found?.exact ? found.rule.matchers : [];
  if (found) {
    const problem = applyRule(found.rule, expected, actual);
    if (problem) return add(problem);
    if (found.rule.matchers.some((m) => nameOf(m) === 'equality')) return;
  }
  const contains = inside.find((m) => nameOf(m) === 'arrayContains');
  if (contains) {
    if (!Array.isArray(actual)) return add(`expected a list, got ${kind(actual)}`);
    for (const v of (contains.variants ?? []) as Array<{ index: number; rules?: Record<string, unknown> }>) {
      const want = Array.isArray(expected) ? expected[v.index] : undefined;
      const own = compile(normalizeRules(v.rules));
      if (!actual.some((a) => { const o: Mismatch[] = []; walk(own, [], want, a, o); return !o.length; })) add(`no entry is like ${brief(want)}`);
    }
    return;
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return add(`expected a list, got ${actual === undefined ? 'nothing' : `${kind(actual)}: ${brief(actual)}`}`);
    if (!found && expected.length !== actual.length) return add(`expected ${expected.length} ${expected.length === 1 ? 'entry' : 'entries'}, got ${actual.length}`);
    // under a rule every entry is compared with the example (the first one stands for those that have none of their own)
    if (expected.length) actual.forEach((a, i) => walk(rules, [...path, i], i < expected.length ? expected[i] : expected[0], a, out));
    return;
  }
  if (isObject(expected)) {
    if (!isObject(actual)) return add(`expected an object, got ${actual === undefined ? 'nothing' : `${kind(actual)}: ${brief(actual)}`}`);
    const eachKey = inside.filter((m) => nameOf(m) === 'eachKey');
    const eachValue = inside.filter((m) => nameOf(m) === 'eachValue');
    if (inside.some((m) => nameOf(m) === 'values') || eachKey.length || eachValue.length) {
      // a map: the keys are free, each value is like the example's first
      const example = Object.values(expected)[0];
      for (const [k, a] of Object.entries(actual)) {
        for (const m of eachKey) {
          const p = applyRule(rulesOf(m.rules), k, k);
          if (p) add(`the key: ${p}`, [...path, k]);
        }
        for (const m of eachValue) {
          const p = applyRule(rulesOf(m.rules), expected[k] ?? example, a);
          if (p) add(p, [...path, k]);
        }
        if (!eachValue.length && example !== undefined) walk(rules, [...path, k], expected[k] ?? example, a, out);
      }
      return;
    }
    for (const [k, want] of Object.entries(expected)) {
      if (!(k in actual)) add('is missing', [...path, k]);
      else walk(rules, [...path, k], want, actual[k], out);
    }
    return;
  }
  if (!found && expected !== actual) add(`expected ${brief(expected)}, got ${actual === undefined ? 'nothing' : brief(actual)}`);
}

const compile = (rules: PactRules): Compiled[] => Object.entries(rules).map(([expr, rule]) => ({ path: pactPath(expr), rule }));

/** `{ match: type }` (specification 2) and `{ combine, matchers }` (3, 4) as one form. */
export function normalizeRules(raw: unknown): PactRules {
  if (!isObject(raw)) return {};
  return Object.fromEntries(
    Object.entries(raw)
      .filter(([, r]) => isObject(r))
      .map(([k, r]) => {
        const o = r as Record<string, unknown>;
        return [k, Array.isArray(o.matchers) ? { combine: o.combine === 'OR' ? 'OR' : 'AND', matchers: o.matchers as PactMatcher[] } : { combine: 'AND', matchers: [o as PactMatcher] }];
      }),
  );
}

export function matchBody(expected: unknown, actual: unknown, rules: PactRules): Mismatch[] {
  const out: Mismatch[] = [];
  walk(compile(rules), [], expected, actual, out);
  return out;
}

const words = (v: string) => v.split(',').map((x) => x.trim()).join(',');

/** The expected headers on the ones that came; `rules` by header name. */
export function matchHeaders(expected: Record<string, string>, actual: Array<[string, string]>, rules: PactRules): Mismatch[] {
  const out: Mismatch[] = [];
  const byName = new Map(Object.entries(rules).map(([k, r]) => [k.toLowerCase(), r]));
  for (const [name, want] of Object.entries(expected)) {
    const got = actual.filter(([k]) => k.toLowerCase() === name.toLowerCase()).map(([, v]) => v);
    const path = `header ${name}`;
    if (!got.length) {
      out.push({ path, message: 'is missing' });
      continue;
    }
    const value = got.join(', ');
    const rule = byName.get(name.toLowerCase());
    if (rule) {
      const p = applyRule(rule, want, value);
      if (p) out.push({ path, message: p });
    } else if (/^(content-type|accept)$/i.test(name)) {
      // the media type, and only the parameters the consumer named: a charset it did not ask for is fine
      const parts = (s: string) => s.toLowerCase().split(';').map((x) => x.trim().replace(/"/g, ''));
      const [type, ...params] = parts(want);
      const [gotType, ...gotParams] = parts(value);
      if (type !== gotType || params.some((p) => !gotParams.includes(p))) out.push({ path, message: `expected ${brief(want)}, got ${brief(value)}` });
    } else if (words(want) !== words(value)) out.push({ path, message: `expected ${brief(want)}, got ${brief(value)}` });
  }
  return out;
}
