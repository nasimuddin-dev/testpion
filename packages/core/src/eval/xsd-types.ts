/**
 * The simple types of XML Schema 1.0 for the validator in xsd.ts: the built-in types, restriction by facets, lists and unions,
 * and the translation of an XML Schema pattern into a JavaScript expression.
 *
 * A value is checked in three steps: its white space is normalized as the type says, the text is read as a value of the
 * primitive type (a decimal, a date, a QName …), and every facet of the derivation chain is tried. The check also gives a
 * `key`: two values of one type are equal when their keys are (1.0 and 1.00 as decimals, true and 1 as booleans). The
 * enumeration facet, fixed values and identity constraints compare keys.
 */
import { Script, createContext } from 'node:vm';
import { ApsError } from '../errors.js';
import { MAX_PATTERN, MAX_REGEX_INPUT, analyzeRegex, plainLimit } from '../util/safe-regex.js';

/** An error in the schema itself (or something this validator does not read), with the line when it is known. */
export const schemaError = (message: string, line?: number): ApsError =>
  new ApsError('ValidationError', `XML Schema${line ? ` (line ${line})` : ''}: ${message}`, {
    ...(line ? { details: { line } } : {}),
    suggestions: ['Correct the schema, or write the check with xpath for the parts this validator does not read.'],
  });

/** What a check of a value may need from the document: the namespaces in scope (QName), and the ID bookkeeping. */
export interface SimpleEnv {
  ns?: (prefix: string) => string | undefined;
  /** An ID was read: gives the problem when it was seen before. */
  id?: (value: string) => string | undefined;
  idref?: (value: string) => void;
}

interface Prim {
  name: string;
  /** The value of a normalized text, or undefined when the text is not of this type. */
  parse(s: string, env: SimpleEnv): unknown;
  /** The same value gives the same text here. */
  key(v: unknown, s: string): string;
  /** Order for the range facets: negative, 0, positive, or NaN when the two cannot be ordered. */
  cmp?: (a: unknown, b: unknown) => number;
  /** What length, minLength and maxLength count. */
  len?: (v: unknown, s: string) => number;
}

type Facet = (lex: string, val: unknown, key: string, len: number) => string | undefined;

export interface SimpleType {
  kind: 'simple';
  /** The name of the type, when it has one (messages name the nearest named type). */
  name?: string;
  variety: 'atomic' | 'list' | 'union';
  prim?: Prim;
  base?: SimpleType;
  item?: SimpleType;
  members?: SimpleType[];
  ws: 'preserve' | 'replace' | 'collapse';
  /** Every facet of the derivation chain, the oldest first. */
  facets: Facet[];
  id?: 'ID' | 'IDREF';
}

/** A facet as it is written in the schema. */
export interface RawFacet {
  name: string;
  value: string;
  line?: number;
  ns?: (prefix: string) => string | undefined;
}

export const typeLabel = (t: SimpleType): string => t.name ?? (t.base ? typeLabel(t.base) : t.variety === 'list' ? 'list' : t.variety === 'union' ? 'union' : 'value');
const show = (s: string): string => (s.length > 60 ? `${s.slice(0, 57)}...` : s);

/* ------------------------------------------------------------------ names */

// XML 1.0 (fifth edition) name characters, written for a class of an expression with the v flag
const START =
  'A-Z_a-z\\u00C0-\\u00D6\\u00D8-\\u00F6\\u00F8-\\u02FF\\u0370-\\u037D\\u037F-\\u1FFF\\u200C\\u200D\\u2070-\\u218F\\u2C00-\\u2FEF\\u3001-\\uD7FF\\uF900-\\uFDCF\\uFDF0-\\uFFFD\\u{10000}-\\u{EFFFF}';
const CHAR = `${START}\\-.0-9\\u00B7\\u0300-\\u036F\\u203F\\u2040`;
const NCNAME = new RegExp(`^[${START}][${CHAR}]*$`, 'v');
const NAME = new RegExp(`^[:${START}][:${CHAR}]*$`, 'v');
const NMTOKEN = new RegExp(`^[:${CHAR}]+$`, 'v');
export const isNCName = (s: string): boolean => NCNAME.test(s);

/* ------------------------------------------------------------------ decimals */

interface Dec {
  neg: boolean;
  i: string;
  f: string;
}
const DECIMAL = /^([+-])?(\d*)(?:\.(\d*))?$/;
function parseDec(s: string): Dec | undefined {
  const m = DECIMAL.exec(s);
  if (!m || (!m[2] && !m[3])) return undefined;
  const i = m[2]!.replace(/^0+(?=\d)/, '') || '0';
  const f = (m[3] ?? '').replace(/0+$/, '');
  return { neg: m[1] === '-' && !(i === '0' && !f), i, f };
}
function cmpDec(a: Dec, b: Dec): number {
  if (a.neg !== b.neg) return a.neg ? -1 : 1;
  const sign = a.neg ? -1 : 1;
  if (a.i.length !== b.i.length) return a.i.length < b.i.length ? -sign : sign;
  if (a.i !== b.i) return a.i < b.i ? -sign : sign;
  const n = Math.max(a.f.length, b.f.length);
  const af = a.f.padEnd(n, '0');
  const bf = b.f.padEnd(n, '0');
  return af === bf ? 0 : af < bf ? -sign : sign;
}
const decText = (d: Dec): string => `${d.neg ? '-' : ''}${d.i}${d.f ? `.${d.f}` : ''}`;

/* ------------------------------------------------------------------ dates and times */

interface Instant {
  t: number;
  tz: boolean;
}
const TZ = '(Z|[+\\-](?:(?:0\\d|1[0-3]):[0-5]\\d|14:00))?';
const YEAR = '(-?(?:[1-9]\\d{3,}|0\\d{3}))';
const TIME = '(\\d\\d):(\\d\\d):(\\d\\d(?:\\.\\d+)?)';
const DATE_FORMS: Record<string, [RegExp, string]> = {
  dateTime: [new RegExp(`^${YEAR}-(\\d\\d)-(\\d\\d)T${TIME}${TZ}$`), 'YMDhmsz'],
  date: [new RegExp(`^${YEAR}-(\\d\\d)-(\\d\\d)${TZ}$`), 'YMDz'],
  time: [new RegExp(`^${TIME}${TZ}$`), 'hmsz'],
  gYearMonth: [new RegExp(`^${YEAR}-(\\d\\d)${TZ}$`), 'YMz'],
  gYear: [new RegExp(`^${YEAR}${TZ}$`), 'Yz'],
  gMonthDay: [new RegExp(`^--(\\d\\d)-(\\d\\d)${TZ}$`), 'MDz'],
  gDay: [new RegExp(`^---(\\d\\d)${TZ}$`), 'Dz'],
  gMonth: [new RegExp(`^--(\\d\\d)${TZ}$`), 'Mz'],
};
const leap = (y: number): boolean => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
/** Days since 1970-01-01 of a date of the Gregorian calendar. */
function daysFromCivil(y: number, m: number, d: number): number {
  const yy = m <= 2 ? y - 1 : y;
  const era = Math.floor(yy / 400);
  const yoe = yy - era * 400;
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  return era * 146097 + yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy - 719468;
}
function parseInstant(kind: string, s: string): Instant | undefined {
  const [re, parts] = DATE_FORMS[kind]!;
  const m = re.exec(s);
  if (!m) return undefined;
  // (a value without a year is placed in a leap year, so 29 February is a day of gMonthDay)
  let y = 2000;
  let mo = 1;
  let d = 1;
  let h = 0;
  let mi = 0;
  let sec = 0;
  let zone: string | undefined;
  [...parts].forEach((p, k) => {
    const g = m[k + 1];
    if (p === 'z') zone = g;
    else if (p === 'Y') y = Number(g);
    else if (p === 'M') mo = Number(g);
    else if (p === 'D') d = Number(g);
    else if (p === 'h') h = Number(g);
    else if (p === 'm') mi = Number(g);
    else sec = Number(g);
  });
  if (y === 0 || mo < 1 || mo > 12 || d < 1) return undefined;
  if (d > [31, leap(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1]!) return undefined;
  if (h === 24 ? mi !== 0 || sec !== 0 : h > 23 || mi > 59 || sec >= 60) return undefined;
  let t = daysFromCivil(y, mo, d) * 86400 + h * 3600 + mi * 60 + sec;
  const z = zone as string | undefined;
  if (z && z !== 'Z') t -= (z[0] === '-' ? -1 : 1) * (Number(z.slice(1, 3)) * 3600 + Number(z.slice(4, 6)) * 60);
  return { t, tz: z !== undefined };
}
/** Two instants in order. One with a time zone and one without, less than 14 hours apart, cannot be ordered (NaN): a range facet then fails. */
function cmpInstant(a: Instant, b: Instant): number {
  const diff = a.t - b.t;
  if (a.tz !== b.tz && Math.abs(diff) <= 14 * 3600) return NaN;
  return diff < 0 ? -1 : diff > 0 ? 1 : 0;
}
const DURATION = /^(-)?P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/;

/* ------------------------------------------------------------------ primitive types */

const chars = (_v: unknown, s: string): number => {
  let n = 0;
  for (const _ of s) n++;
  return n;
};
const cmpNum = (a: unknown, b: unknown): number => ((a as number) < (b as number) ? -1 : (a as number) > (b as number) ? 1 : a === b ? 0 : NaN);
const FLOAT = /^(?:[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|-?INF|NaN)$/;
const floatOf = (s: string): number | undefined => (!FLOAT.test(s) ? undefined : s === 'INF' ? Infinity : s === '-INF' ? -Infinity : Number(s));
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const PRIMS: Record<string, Prim> = {
  string: { name: 'string', parse: (s) => s, key: (_v, s) => s, len: chars },
  boolean: { name: 'boolean', parse: (s) => (s === 'true' || s === '1' ? true : s === 'false' || s === '0' ? false : undefined), key: (v) => String(v) },
  decimal: { name: 'decimal', parse: parseDec, key: (v) => decText(v as Dec), cmp: (a, b) => cmpDec(a as Dec, b as Dec) },
  float: { name: 'float', parse: (s) => (floatOf(s) === undefined ? undefined : Math.fround(floatOf(s)!)), key: (v) => String(v), cmp: cmpNum },
  double: { name: 'double', parse: floatOf, key: (v) => String(v), cmp: cmpNum },
  duration: {
    name: 'duration',
    parse: (s) => {
      const m = DURATION.exec(s);
      if (!m || !/\d/.test(s) || s.endsWith('T')) return undefined;
      const sign = m[1] ? -1 : 1;
      return { months: sign * (Number(m[2] ?? 0) * 12 + Number(m[3] ?? 0)), seconds: sign * (Number(m[4] ?? 0) * 86400 + Number(m[5] ?? 0) * 3600 + Number(m[6] ?? 0) * 60 + Number(m[7] ?? 0)) };
    },
    key: (v) => `${(v as { months: number }).months}/${(v as { seconds: number }).seconds}`,
  },
  hexBinary: { name: 'hexBinary', parse: (s) => (/^(?:[0-9a-fA-F]{2})*$/.test(s) ? s.toUpperCase() : undefined), key: (v) => v as string, len: (v) => (v as string).length / 2 },
  base64Binary: {
    name: 'base64Binary',
    parse: (s) => {
      const b = s.replace(/ /g, '');
      return BASE64.test(b) ? b : undefined;
    },
    key: (v) => v as string,
    len: (v) => {
      const b = v as string;
      return (b.length / 4) * 3 - (b.endsWith('==') ? 2 : b.endsWith('=') ? 1 : 0);
    },
  },
  // (nearly any text is a URI reference once escaped: only a broken %-escape is refused)
  anyURI: { name: 'anyURI', parse: (s) => (/%(?![0-9a-fA-F]{2})/.test(s) ? undefined : s), key: (_v, s) => s, len: chars },
  QName: {
    name: 'QName',
    parse: (s, env) => {
      const at = s.indexOf(':');
      const prefix = at < 0 ? '' : s.slice(0, at);
      const local = at < 0 ? s : s.slice(at + 1);
      if (!NCNAME.test(local) || (at >= 0 && !NCNAME.test(prefix))) return undefined;
      if (!env.ns) return `{?${prefix}}${local}`;
      const uri = env.ns(prefix);
      // (no prefix and no default namespace: a name in no namespace)
      if (uri === undefined && prefix) return undefined;
      return `{${uri ?? ''}}${local}`;
    },
    key: (v) => v as string,
  },
};
for (const kind of Object.keys(DATE_FORMS))
  PRIMS[kind] = { name: kind, parse: (s) => parseInstant(kind, s), key: (v) => `${(v as Instant).t}${(v as Instant).tz ? 'Z' : ''}`, cmp: (a, b) => cmpInstant(a as Instant, b as Instant) };

/* ------------------------------------------------------------------ built-in types */

const BUILTINS = new Map<string, SimpleType>(); // registry: the built-in simple types of XML Schema, made once
/** xs:anySimpleType: any text. */
export const ANY_SIMPLE: SimpleType = { kind: 'simple', name: 'anySimpleType', variety: 'atomic', prim: { name: 'anySimpleType', parse: (s) => s, key: (_v, s) => s }, ws: 'preserve', facets: [] };

function makeBuiltins(): void {
  for (const p of Object.values(PRIMS)) BUILTINS.set(p.name, { kind: 'simple', name: p.name, variety: 'atomic', prim: p, ws: p.name === 'string' ? 'preserve' : 'collapse', facets: [] });
  const lexical = new Set<Facet>();
  const derive = (name: string, base: string, o: { ws?: SimpleType['ws']; lex?: RegExp; min?: string; max?: string; id?: SimpleType['id'] } = {}): void => {
    const b = BUILTINS.get(base)!;
    // (the texts of a derived type are among its base's: its own check replaces the base's, so a message names the type asked for)
    const facets = b.facets.filter((f) => !o.lex || !lexical.has(f));
    if (o.lex) facets.push((s) => (o.lex!.test(s) ? undefined : `'${show(s)}' is not a valid ${name}`));
    if (o.lex) lexical.add(facets[facets.length - 1]!);
    if (o.min !== undefined || o.max !== undefined) {
      const lo = o.min === undefined ? undefined : parseDec(o.min)!;
      const hi = o.max === undefined ? undefined : parseDec(o.max)!;
      const range = lo && hi ? `${o.min} to ${o.max}` : lo ? `${o.min} or more` : `${o.max} or less`;
      facets.push((s, v) => ((lo && cmpDec(v as Dec, lo) < 0) || (hi && cmpDec(v as Dec, hi) > 0) ? `'${show(s)}' is out of range for ${name} (${range})` : undefined));
    }
    BUILTINS.set(name, { ...b, name, base: b, ws: o.ws ?? b.ws, facets, ...(o.id ? { id: o.id } : {}) });
  };
  derive('normalizedString', 'string', { ws: 'replace' });
  derive('token', 'normalizedString', { ws: 'collapse' });
  derive('language', 'token', { lex: /^[a-zA-Z]{1,8}(-[a-zA-Z0-9]{1,8})*$/ });
  derive('NMTOKEN', 'token', { lex: NMTOKEN });
  derive('Name', 'token', { lex: NAME });
  derive('NCName', 'Name', { lex: NCNAME });
  derive('ID', 'NCName', { id: 'ID' });
  derive('IDREF', 'NCName', { id: 'IDREF' });
  derive('integer', 'decimal', { lex: /^[+-]?\d+$/ });
  derive('nonPositiveInteger', 'integer', { max: '0' });
  derive('negativeInteger', 'nonPositiveInteger', { max: '-1' });
  derive('long', 'integer', { min: '-9223372036854775808', max: '9223372036854775807' });
  derive('int', 'long', { min: '-2147483648', max: '2147483647' });
  derive('short', 'int', { min: '-32768', max: '32767' });
  derive('byte', 'short', { min: '-128', max: '127' });
  derive('nonNegativeInteger', 'integer', { min: '0' });
  derive('unsignedLong', 'nonNegativeInteger', { max: '18446744073709551615' });
  derive('unsignedInt', 'unsignedLong', { max: '4294967295' });
  derive('unsignedShort', 'unsignedInt', { max: '65535' });
  derive('unsignedByte', 'unsignedShort', { max: '255' });
  derive('positiveInteger', 'nonNegativeInteger', { min: '1' });
  for (const [name, item] of [
    ['NMTOKENS', 'NMTOKEN'],
    ['IDREFS', 'IDREF'],
  ] as const) {
    const list = listType(BUILTINS.get(item)!);
    BUILTINS.set(name, { ...list, name, facets: [(_s, _v, _k, len) => (len < 1 ? `a value of ${name} has at least one item` : undefined)] });
  }
}

/** A built-in simple type by its local name (`int`, `dateTime` …); undefined for a name this validator does not know. */
export function builtinType(local: string): SimpleType | undefined {
  if (local === 'anySimpleType') return ANY_SIMPLE;
  if (!BUILTINS.size) makeBuiltins();
  return BUILTINS.get(local);
}

/* ------------------------------------------------------------------ patterns */

const SINGLE = '\\|.-^?*+{}()[]';
const lit = (cp: number): string => `\\u{${cp.toString(16)}}`;

/**
 * The source of a JavaScript expression (v flag) that matches what an XML Schema pattern matches: the whole value (a pattern is
 * anchored), `.` as any character but a line end, `^` and `$` as plain characters, the classes \d \w \s \i \c (and their
 * negations) with their XML meaning, and class subtraction ([a-z-[aeiou]]). Throws an Error with what is wrong.
 */
export function patternSource(src: string): string {
  let i = 0;
  const fail = (m: string): never => {
    throw new Error(m);
  };
  /** An escape at `i`: its translation, and whether it is one character (which may end a range). */
  const escape = (): { s: string; one: boolean } => {
    const c = src[i + 1];
    i += 2;
    if (c === undefined) return fail('a \\ ends the pattern');
    if (c === 'n' || c === 'r' || c === 't') return { s: `\\${c}`, one: true };
    if (SINGLE.includes(c)) return { s: lit(c.codePointAt(0)!), one: true };
    const multi: Record<string, string> = {
      d: '\\p{Nd}',
      D: '\\P{Nd}',
      s: '[ \\t\\n\\r]',
      S: '[^ \\t\\n\\r]',
      i: `[:${START}]`,
      I: `[^:${START}]`,
      c: `[:${CHAR}]`,
      C: `[^:${CHAR}]`,
      w: '[^\\p{P}\\p{Z}\\p{C}]',
      W: '[\\p{P}\\p{Z}\\p{C}]',
    };
    if (multi[c]) return { s: multi[c]!, one: false };
    if (c === 'p' || c === 'P') {
      const m = /^\{([A-Za-z][A-Za-z0-9-]*)\}/.exec(src.slice(i));
      if (!m) return fail(`\\${c} needs a category, like \\p{Lu}`);
      if (m[1]!.startsWith('Is')) return fail(`the Unicode block \\${c}{${m[1]}} is not supported (categories like \\p{Lu} are)`);
      if (!/^(L[ulmto]?|M[nce]?|N[dlo]?|P[cdseifo]?|Z[slp]?|S[mcko]?|C[cfon]?)$/.test(m[1]!)) return fail(`\\${c}{${m[1]}} is not a Unicode category`);
      i += m[0].length;
      return { s: `\\${c}{${m[1]}}`, one: false };
    }
    return fail(`\\${c} is not an escape of XML Schema`);
  };
  /** One character of a class at `i` (a plain one or a single-character escape); undefined for a class escape, whose text is in `multi`. */
  const classAtom = (): { s: string; one: boolean } => {
    if (src[i] === '\\') return escape();
    const cp = src.codePointAt(i)!;
    i += cp > 0xffff ? 2 : 1;
    return { s: lit(cp), one: true };
  };
  const charClass = (): string => {
    i++;
    const negated = src[i] === '^';
    if (negated) i++;
    let out = '';
    let minus = '';
    for (;;) {
      if (i >= src.length) return fail('a character class is not closed');
      const c = src[i]!;
      if (c === ']') {
        i++;
        break;
      }
      if (c === '-' && src[i + 1] === '[') {
        i++;
        minus = charClass();
        if (src[i] !== ']') return fail('a class subtraction ends the class: write ] after it');
        i++;
        break;
      }
      if (c === '[') return fail('[ inside a character class is written \\[');
      const a = classAtom();
      if (a.one && src[i] === '-' && src[i + 1] !== ']' && src[i + 1] !== '[' && i + 1 < src.length) {
        i++;
        const b = classAtom();
        if (!b.one) return fail('a range of a character class ends with one character');
        out += `${a.s}-${b.s}`;
      } else out += a.s;
    }
    if (!out) return fail('an empty character class');
    const base = `[${negated ? '^' : ''}${out}]`;
    return minus ? `[${base}--${minus}]` : base;
  };
  let out = '';
  // (a quantifier after a quantifier is a mistake: JavaScript would read `+?` as lazy, which XML Schema does not have)
  let afterQuantifier = false;
  const quantifier = (text: string): void => {
    if (afterQuantifier) fail(`two quantifiers in a row at position ${i + 1}`);
    out += text;
    afterQuantifier = true;
  };
  while (i < src.length) {
    const c = src[i]!;
    if (c === '?' || c === '*' || c === '+') {
      quantifier(c);
      i++;
      continue;
    }
    if (c === '{') {
      const m = /^\{\d+(,\d*)?\}/.exec(src.slice(i, i + 40));
      if (!m) return fail('{ starts a quantifier like {2} or {1,3}; a plain { is written \{');
      quantifier(m[0]);
      i += m[0].length;
      continue;
    }
    afterQuantifier = false;
    if (c === '\\') out += escape().s;
    else if (c === '[') out += charClass();
    else if (c === '(') {
      if (src[i + 1] === '?') return fail('(? groups are not part of XML Schema patterns');
      out += '(?:';
      i++;
    } else if (c === '.') {
      out += '[^\n\r]';
      i++;
    } else if (c === ')' || c === '|') {
      out += c;
      i++;
    } else {
      const cp = src.codePointAt(i)!;
      i += cp > 0xffff ? 2 : 1;
      out += /[A-Za-z0-9]/.test(c) ? c : lit(cp);
    }
  }
  return `^(?:${out})$`;
}

/** Longest pattern of a schema that is read. */
const MAX_XSD_PATTERN = 10_000;
/** Patterns whose shape can be slow, each with the longest text it is run on directly: a longer text runs with a deadline. */
const slow = new WeakMap<RegExp, number>(); // bounded: weak, one entry per live pattern of a compiled schema

/**
 * The longest text a pattern is run on without a deadline, from its shape (as XML Schema writes it). A repeated group may
 * hide a repetition inside (`((a+)b?)+c` takes minutes on forty characters): never. Without one, `k` repetitions in a row
 * cost about n^k / k! steps on n characters, so the text may be as long as a few milliseconds allow (any length for one
 * repetition, 2000 characters for two, 83 for four). `?` counts: `a?a?a?…aaa` doubles with each one.
 */
function directLimit(src: string): number {
  let repeats = 0;
  let depth = 0;
  let afterGroup = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    const group = afterGroup;
    afterGroup = false;
    if (c === '\\') {
      // (the braces of \p{Lu} are not a repetition)
      const cat = /^\\[pP]\{[^}]*\}/.exec(src.slice(i, i + 40));
      i += cat ? cat[0].length - 1 : 1;
    } else if (c === '[') depth++;
    else if (c === ']') depth = Math.max(0, depth - 1);
    else if (depth > 0) continue;
    else if (c === ')') afterGroup = true;
    else if (c === '*' || c === '+' || c === '?' || c === '{') {
      if (group) return 0;
      repeats++;
    }
  }
  return repeats <= 1 ? Infinity : plainLimit(repeats, false);
}
// (made with the first slow pattern that meets a long text, not when the engine starts)
let sandbox: ReturnType<typeof createContext> | undefined; // bounded: one context, holds the pattern and text of the call in hand only
let testScript: Script | undefined; // bounded: one compiled script

/** A pattern facet compiled; refused (an Error) when it is not XML Schema, or has a shape that takes minutes on a short text. */
export function compilePattern(src: string): RegExp {
  if (src.length > MAX_XSD_PATTERN) throw new Error(`the pattern is longer than ${MAX_XSD_PATTERN} characters`);
  // the engine's guard reads the shape (nested repetition …), which is the same in both syntaxes
  const a = src.length > MAX_PATTERN ? { watch: true } : analyzeRegex(src);
  if ('refuse' in a && a.refuse) throw new Error(`the pattern is refused: ${a.refuse}`);
  let re: RegExp;
  try {
    re = new RegExp(patternSource(src), 'v');
  } catch (e) {
    throw new Error(`the pattern ${show(src)} cannot be read: ${(e as Error).message}`);
  }
  // (the shape decides, also for a pattern too long for the guard to read)
  const limit = a.watch ? 0 : directLimit(src);
  if (limit < MAX_REGEX_INPUT) slow.set(re, limit);
  return re;
}

/** Does the text match; 'slow' when the pattern ran past its deadline. */
function testPattern(re: RegExp, text: string): boolean | 'slow' {
  if (text.length > MAX_REGEX_INPUT) return 'slow';
  const direct = slow.get(re);
  if (direct === undefined || text.length <= direct) return re.test(text);
  sandbox ??= createContext({ re: undefined as RegExp | undefined, text: '' });
  testScript ??= new Script('re.test(text)');
  const s = sandbox as { re?: RegExp; text: string };
  s.re = re;
  s.text = text;
  try {
    return testScript.runInContext(sandbox, { timeout: 100 }) === true;
  } catch {
    return 'slow';
  } finally {
    s.re = undefined;
    s.text = '';
  }
}

/* ------------------------------------------------------------------ deriving types */

export const listType = (item: SimpleType, name?: string): SimpleType => ({ kind: 'simple', ...(name ? { name } : {}), variety: 'list', item, ws: 'collapse', facets: [] });
export const unionType = (members: SimpleType[], name?: string): SimpleType => ({ kind: 'simple', ...(name ? { name } : {}), variety: 'union', members, ws: 'preserve', facets: [] });

const WS_RANK = { preserve: 0, replace: 1, collapse: 2 };

/** A type that restricts `base` with the facets written in the schema. */
export function restrictType(base: SimpleType, raw: RawFacet[], name?: string): SimpleType {
  const t: SimpleType = { ...base, base, facets: [...base.facets] };
  if (name) t.name = name;
  else delete t.name;
  const label = name ?? `a restriction of ${typeLabel(base)}`;
  const prim = base.variety === 'atomic' ? base.prim! : undefined;
  const patterns: RegExp[] = [];
  const patternTexts: string[] = [];
  const enumKeys = new Set<string>();
  const enumTexts: string[] = [];
  /** The value a facet names, read as the base type reads it. */
  const bound = (f: RawFacet): unknown => {
    if (!prim?.cmp) throw schemaError(`${f.name} does not apply to ${typeLabel(base)} (it has no order this validator knows)`, f.line);
    const r = checkSimple(base, f.value, { ns: f.ns });
    if (r.error) throw schemaError(`${f.name}="${show(f.value)}" is not a value of the base type: ${r.error}`, f.line);
    return prim.parse(normalize(f.value, base.ws), { ns: f.ns });
  };
  const count = (f: RawFacet): number => {
    if (!/^\s*\d+\s*$/.test(f.value)) throw schemaError(`${f.name}="${show(f.value)}" is not a whole number`, f.line);
    return Number(f.value);
  };
  for (const f of raw) {
    switch (f.name) {
      case 'enumeration': {
        const r = checkSimple(base, f.value, { ns: f.ns });
        if (r.error) throw schemaError(`the enumeration value "${show(f.value)}" is not a value of the base type: ${r.error}`, f.line);
        enumKeys.add(r.key);
        enumTexts.push(f.value);
        break;
      }
      case 'pattern':
        try {
          patterns.push(compilePattern(f.value));
          patternTexts.push(f.value);
        } catch (e) {
          throw schemaError((e as Error).message, f.line);
        }
        break;
      case 'whiteSpace': {
        const v = f.value.trim() as SimpleType['ws'];
        if (!(v in WS_RANK)) throw schemaError(`whiteSpace is preserve, replace or collapse, not "${show(f.value)}"`, f.line);
        if (WS_RANK[v] < WS_RANK[base.ws]) throw schemaError(`whiteSpace="${v}" would loosen the base type (${base.ws})`, f.line);
        t.ws = v;
        break;
      }
      case 'length':
      case 'minLength':
      case 'maxLength': {
        if (base.variety === 'union' || (prim && !prim.len)) throw schemaError(`${f.name} does not apply to ${typeLabel(base)}`, f.line);
        const n = count(f);
        const unit = base.variety === 'list' ? 'items' : prim!.name === 'hexBinary' || prim!.name === 'base64Binary' ? 'bytes' : 'characters';
        const kind = f.name;
        t.facets.push((s, _v, _k, len) =>
          kind === 'length'
            ? len === n
              ? undefined
              : `'${show(s)}' has ${len} ${unit}, not ${n}`
            : kind === 'minLength'
              ? len >= n
                ? undefined
                : `'${show(s)}' has ${len} ${unit}, fewer than ${n}`
              : len <= n
                ? undefined
                : `'${show(s)}' has ${len} ${unit}, more than ${n}`,
        );
        break;
      }
      case 'minInclusive':
      case 'maxInclusive':
      case 'minExclusive':
      case 'maxExclusive': {
        const b = bound(f);
        const cmp = prim!.cmp!;
        const kind = f.name;
        const limit = f.value.trim();
        t.facets.push((s, v) => {
          const c = cmp(v, b);
          if (kind === 'minInclusive') return c >= 0 ? undefined : `'${show(s)}' is less than ${limit}`;
          if (kind === 'maxInclusive') return c <= 0 ? undefined : `'${show(s)}' is more than ${limit}`;
          if (kind === 'minExclusive') return c > 0 ? undefined : `'${show(s)}' is not more than ${limit}`;
          return c < 0 ? undefined : `'${show(s)}' is not less than ${limit}`;
        });
        break;
      }
      case 'totalDigits':
      case 'fractionDigits': {
        if (prim?.name !== 'decimal') throw schemaError(`${f.name} applies to decimal types, not ${typeLabel(base)}`, f.line);
        const n = count(f);
        const total = f.name === 'totalDigits';
        t.facets.push((s, v) => {
          const d = v as Dec;
          const digits = total ? (d.i === '0' ? 0 : d.i.length) + d.f.length : d.f.length;
          return digits <= n ? undefined : `'${show(s)}' has ${digits} ${total ? 'digits' : 'fraction digits'}, more than ${n}`;
        });
        break;
      }
      default:
        throw schemaError(`the facet xs:${f.name} is not supported`, f.line);
    }
  }
  // (the patterns of one restriction are alternatives; so are its enumeration values)
  if (patterns.length)
    t.facets.push((s) => {
      let late = false;
      for (const re of patterns) {
        const r = testPattern(re, s);
        if (r === true) return undefined;
        if (r === 'slow') late = true;
      }
      return late ? `'${show(s)}' could not be checked against the pattern of ${label} in time` : `'${show(s)}' does not match the pattern ${patternTexts.map(show).join(' or ')}`;
    });
  if (enumTexts.length)
    t.facets.push((s, _v, key) => (enumKeys.has(key) ? undefined : `'${show(s)}' is not one of: ${enumTexts.slice(0, 12).map(show).join(', ')}${enumTexts.length > 12 ? ', …' : ''}`));
  return t;
}

/* ------------------------------------------------------------------ checking a value */

const normalize = (raw: string, ws: SimpleType['ws']): string =>
  ws === 'preserve'
    ? raw
    : ws === 'replace'
      ? raw.replace(/[\t\n\r]/g, ' ')
      : raw
          .replace(/[\t\n\r ]+/g, ' ')
          .replace(/^ /, '')
          .replace(/ $/, '');

/** A text against a simple type: `error` says what is wrong; `key` is the value for comparisons (see the head of this file). */
export function checkSimple(t: SimpleType, raw: string, env: SimpleEnv = {}): { error?: string; key: string } {
  let s = normalize(raw, t.ws);
  let val: unknown;
  let key: string;
  let len = -1;
  if (t.variety === 'list') {
    const items = s ? s.split(' ') : [];
    const keys: string[] = [];
    for (let k = 0; k < items.length; k++) {
      const r = checkSimple(t.item!, items[k]!, env);
      if (r.error) return { error: items.length > 1 ? `item ${k + 1}: ${r.error}` : r.error, key: '' };
      keys.push(r.key);
    }
    key = `list:${keys.join(' ')}`;
    len = items.length;
  } else if (t.variety === 'union') {
    let hit: string | undefined;
    for (const m of t.members!) {
      const r = checkSimple(m, raw, env);
      if (!r.error) {
        hit = r.key;
        break;
      }
    }
    if (hit === undefined) return { error: `'${show(raw.trim())}' is not a value of any member type of ${typeLabel(t)}`, key: '' };
    key = hit;
    s = raw;
  } else {
    const p = t.prim!;
    val = p.parse(s, env);
    if (val === undefined) return { error: `'${show(s)}' is not a valid ${typeLabel(t)}`, key: '' };
    key = `${p.name}:${p.key(val, s)}`;
    len = p.len ? p.len(val, s) : -1;
  }
  for (const f of t.facets) {
    const problem = f(s, val, key, len);
    if (problem) return { error: problem, key: '' };
  }
  if (t.id === 'ID') {
    const problem = env.id?.(s);
    if (problem) return { error: problem, key: '' };
  } else if (t.id === 'IDREF') env.idref?.(s);
  return { key };
}
