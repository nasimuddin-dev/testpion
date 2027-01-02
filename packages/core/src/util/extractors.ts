/**
 * What a step's `extract:` takes from a response. A text is a JSONPath into the body (`$.token`; `$status` and
 * `$text` are the status and the whole body). A map says how and from where:
 *
 *   csrf:    { regex: 'name="csrf" value="([^"]+)"' }            the first group (group: 2, or a group's name)
 *   order:   { between: ['orderId=', '&'] }                     the text between two boundaries
 *   title:   { css: 'h1.title' }                                 an element's text (attr: href for an attribute)
 *   price:   { xpath: '//item[1]/price' }                        XML: a node's text, an attribute, a number
 *   name:    { jmespath: 'items[0].name' }
 *   name:    { jq: '.items[] | select(.active) | .name' }    its first value (match: all for every one)
 *   id:      { jsonpath: '$.items[*].id', match: all }
 *   next:    { header: Location }                                a response header (with a selector: taken from it)
 *   sid:     { cookie: sid }
 *   code:    { from: status }                                    from: body (default), headers, status, url
 *
 * `match`: which of several matches: 1 (default), 2, …, `all` (a list) or `random`. `default`: the value when nothing
 * matches (without one the variable is left as it was).
 *
 * A whole number too long for JavaScript (an id of 17 digits or more) is taken as a text with all its digits.
 */
import { selectExact } from '@testpion/shared';
import { queryAll } from './jsonpath.js';
import { jqProblem, jqValues } from './jq.js';
import { nodeRequire } from './lazy-require.js';
import { compileUserRegex, MAX_REGEX_INPUT, safeMatchAll, unsafeRegexReason } from './safe-regex.js';

export interface ExtractSpec {
  jsonpath?: string;
  jmespath?: string;
  jq?: string;
  regex?: string;
  between?: [string, string];
  xpath?: string;
  css?: string;
  /** xpath: prefixes used in the expression and their namespace URIs. */
  namespaces?: Record<string, string>;
  from?: 'body' | 'headers' | 'status' | 'url';
  header?: string;
  cookie?: string;
  /** regex: the group taken (number or name; default 1 when the pattern has one, else the whole match). */
  group?: number | string;
  /** css: the attribute taken instead of the element's text. */
  attr?: string;
  match?: number | 'all' | 'random';
  default?: unknown;
}

/** What an extractor reads of a response. */
export interface ExtractSource {
  status?: number;
  headers?: Array<[string, string]>;
  /** The parsed body (JSON) or the text. */
  body: unknown;
  text: string;
  cookies?: Record<string, string>;
  url?: string;
}

const SELECTORS = ['jsonpath', 'jmespath', 'jq', 'regex', 'between', 'xpath', 'css'] as const;
const KEYS = [...SELECTORS, 'namespaces', 'from', 'header', 'cookie', 'group', 'attr', 'match', 'default'];
const FROM = ['body', 'headers', 'status', 'url'];
/** The most text a regular expression, a boundary search or a parser reads. */
const MAX_TEXT = 8 * 1024 * 1024;
const MAX_MATCHES = 10_000;

// each library loads with the first extractor that needs it, not at startup (see lazy-require.ts)
let jmesMod: typeof import('jmespath') | undefined;
const jmes = (): typeof import('jmespath') => (jmesMod ??= typeof require === 'function' ? require('jmespath') : nodeRequire('jmespath'));
// (their own types pull in the browser's DOM library, which changes what fetch's types are everywhere: the parts used are named here)
type XPathSelect = (expr: string, node: unknown) => unknown;
interface XPathLib {
  select: XPathSelect;
  useNamespaces(ns: Record<string, string>): XPathSelect;
}
interface XmlDomLib {
  DOMParser: new (o?: { errorHandler?: unknown }) => { parseFromString(text: string, type: string): { documentElement?: unknown } | undefined };
}
let xpathMod: XPathLib | undefined;
const xpathLib = (): XPathLib => (xpathMod ??= (typeof require === 'function' ? require('xpath') : nodeRequire('xpath')) as XPathLib);
let domMod: XmlDomLib | undefined;
const xmldom = (): XmlDomLib => (domMod ??= (typeof require === 'function' ? require('@xmldom/xmldom') : nodeRequire('@xmldom/xmldom')) as XmlDomLib);
let htmlMod: typeof import('node-html-parser') | undefined;
const htmlParser = (): typeof import('node-html-parser') => (htmlMod ??= typeof require === 'function' ? require('node-html-parser') : nodeRequire('node-html-parser'));

/** A value of `extract:` as a spec: a text is a JSONPath; a text that is a JSON map (what an editor of texts saves) is that map. */
export function extractSpecOf(v: unknown): ExtractSpec | string | undefined {
  if (typeof v === 'string') {
    if (/^\s*\{/.test(v)) {
      try {
        const parsed: unknown = JSON.parse(v);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as ExtractSpec;
      } catch {
        /* a JSONPath after all */
      }
    }
    return v;
  }
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as ExtractSpec) : undefined;
}

/** What is wrong with a value of `extract:`, or undefined. */
export function extractProblem(name: string, value: unknown): string | undefined {
  const s = extractSpecOf(value);
  if (typeof s === 'string') return s.trim() ? undefined : `extract.${name} is empty: give a JSONPath ($.token) or a map such as { regex: 'id=(\\d+)' }`;
  if (!s) return `extract.${name} is a JSONPath ($.token) or a map such as { regex: 'id=(\\d+)' }, { css: 'h1' }, { header: Location }, not ${JSON.stringify(value)}`;
  const unknown = Object.keys(s).filter((k) => !KEYS.includes(k));
  if (unknown.length) return `extract.${name} has ${KEYS.join(', ')}, not ${unknown.join(', ')}`;
  const used = SELECTORS.filter((k) => s[k] !== undefined && s[k] !== null);
  if (used.length > 1) return `extract.${name} takes one of ${used.join(', ')}, not several`;
  if (!used.length && !s.header && !s.cookie && !s.from) return `extract.${name} says neither how (${SELECTORS.join(', ')}) nor from where (header, cookie, from)`;
  if (s.from !== undefined && !FROM.includes(s.from)) return `extract.${name}: from is ${FROM.join(', ')}, not ${JSON.stringify(s.from)}`;
  if ([s.header, s.cookie, s.from].filter((x) => x !== undefined).length > 1) return `extract.${name} reads one place: header, cookie or from`;
  for (const k of ['jsonpath', 'jmespath', 'jq', 'regex', 'xpath', 'css', 'header', 'cookie', 'attr'] as const) if (s[k] !== undefined && (typeof s[k] !== 'string' || !s[k]!.trim())) return `extract.${name}: ${k} is a text`;
  if (s.between !== undefined && !(Array.isArray(s.between) && s.between.length === 2 && s.between.every((b) => typeof b === 'string') && s.between[0])) return `extract.${name}: between is the two texts around the value, e.g. ['orderId=', '&'] (the second may be '' for the end)`;
  if (s.regex !== undefined) {
    const unsafe = unsafeRegexReason(s.regex);
    if (unsafe) return `extract.${name}: the regular expression is refused: ${unsafe}`;
    try {
      new RegExp(s.regex);
    } catch (e) {
      return `extract.${name}: not a regular expression: ${(e as Error).message}`;
    }
  }
  if (s.jmespath !== undefined) {
    try {
      jmes().search({}, s.jmespath);
    } catch (e) {
      return `extract.${name}: not a JMESPath expression: ${(e as Error).message}`;
    }
  }
  const jqWrong = s.jq === undefined ? undefined : jqProblem(s.jq);
  if (jqWrong) return `extract.${name}: not a jq filter: ${jqWrong}`;
  if (s.group !== undefined && s.regex === undefined) return `extract.${name}: group goes with regex`;
  if (s.attr !== undefined && s.css === undefined) return `extract.${name}: attr goes with css`;
  if (s.namespaces !== undefined && (s.xpath === undefined || typeof s.namespaces !== 'object' || s.namespaces === null)) return `extract.${name}: namespaces is a map of prefix: URI, with xpath`;
  if (s.match !== undefined && s.match !== 'all' && s.match !== 'random' && !(Number.isInteger(Number(s.match)) && Number(s.match) >= 1)) return `extract.${name}: match is 1, 2, …, all or random, not ${JSON.stringify(s.match)}`;
  return undefined;
}

/** The problems of a step's whole `extract:` map. */
export function extractProblems(extract: unknown): string[] {
  if (extract === undefined || extract === null) return [];
  if (typeof extract !== 'object' || Array.isArray(extract)) return ['extract: is a map of variable: where it comes from, e.g. extract: { token: $.access_token }'];
  return Object.entries(extract as Record<string, unknown>).flatMap(([name, v]) => extractProblem(name, v) ?? []);
}

let fxpMod: typeof import('fast-xml-parser') | undefined;
const fxp = (): typeof import('fast-xml-parser') => (fxpMod ??= typeof require === 'function' ? require('fast-xml-parser') : nodeRequire('fast-xml-parser'));

/** Why a text is not well-formed XML (with the line), or undefined when it is. */
export function xmlProblem(text: string): string | undefined {
  if (!text.trim()) return 'the body is empty';
  const r = fxp().XMLValidator.validate(text);
  return r === true ? undefined : `not well-formed XML: ${r.err.msg} (line ${r.err.line})`;
}

const silent = { warning: () => undefined, error: () => undefined, fatalError: () => undefined };

/** What an XPath expression gives: the nodes it selects (their texts, in `values`), or one text, number or true / false (`scalar`). */
export function xpathResult(text: string, expr: string, namespaces?: Record<string, string>): { values: unknown[]; scalar?: string | number | boolean } {
  const doc = new (xmldom().DOMParser)({ errorHandler: silent }).parseFromString(text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) : text, 'text/xml');
  if (!doc?.documentElement) return { values: [] };
  const select = namespaces ? xpathLib().useNamespaces(namespaces) : xpathLib().select;
  const found = select(expr, doc);
  const valueOf = (n: unknown): unknown => {
    if (n === null || typeof n !== 'object') return n;
    const node = n as { nodeType?: number; value?: string; textContent?: string | null };
    return node.nodeType === 2 ? node.value : (node.textContent ?? '').trim();
  };
  if (Array.isArray(found)) return { values: found.slice(0, MAX_MATCHES).map(valueOf) };
  if (found === undefined || found === null) return { values: [] };
  const one = valueOf(found);
  return typeof found === 'string' || typeof found === 'number' || typeof found === 'boolean' ? { values: [one], scalar: found } : { values: [one] };
}

const xpathMatches = (text: string, expr: string, namespaces?: Record<string, string>): unknown[] => xpathResult(text, expr, namespaces).values;

/** The whole answer of a JMESPath expression (a list stays one value); undefined when there is none. */
export function jmespathValue(body: unknown, expr: string): unknown {
  const v: unknown = jmes().search(body as never, expr);
  return v === null ? undefined : v;
}

/**
 * The matches of a regular expression, through the guard every user expression goes through: the shapes that can take minutes
 * are refused, the others run with a deadline, on at most the first MAX_REGEX_INPUT characters (`notes` is told when the text
 * was longer).
 */
function regexMatches(text: string, pattern: string, group: number | string | undefined, notes?: string[]): string[] {
  const re = compileUserRegex(pattern, 'g', 'The regular expression');
  const { matches, cut } = safeMatchAll(re, text, MAX_MATCHES);
  if (cut) notes?.push(`the regular expression /${pattern}/ looked at the first ${MAX_REGEX_INPUT} characters of a text of ${text.length}: the rest was not searched`);
  const out: string[] = [];
  for (const m of matches) {
    const v = typeof group === 'string' && !/^\d+$/.test(group) ? m.groups?.[group] : m[group === undefined ? (m.length > 1 ? 1 : 0) : Number(group)];
    if (v !== undefined) out.push(v);
  }
  return out;
}

function betweenMatches(text: string, [left, right]: [string, string]): string[] {
  const out: string[] = [];
  for (let at = text.indexOf(left); at >= 0 && out.length < MAX_MATCHES; ) {
    const from = at + left.length;
    const to = right ? text.indexOf(right, from) : text.length;
    if (to < 0) break;
    out.push(text.slice(from, to));
    at = right ? text.indexOf(left, to + right.length) : -1;
  }
  return out;
}

/** Every match of a selector in a text (or, for jsonpath / jmespath, in the parsed body). `notes` collects what the reader should know (a text that was only partly searched). */
export function selectAll(s: Pick<ExtractSpec, (typeof SELECTORS)[number] | 'group' | 'attr' | 'namespaces'>, text: string, body: unknown, notes?: string[]): unknown[] {
  const t = text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) : text;
  if (s.jsonpath !== undefined) return queryAll(body, s.jsonpath);
  if (s.jmespath !== undefined) {
    const v: unknown = jmes().search(body as never, s.jmespath);
    return v === null || v === undefined ? [] : Array.isArray(v) ? v : [v];
  }
  // (null is what jq gives for a field that is not there)
  if (s.jq !== undefined) return jqValues(body, s.jq).filter((v) => v !== null);
  if (s.regex !== undefined) return regexMatches(text, s.regex, s.group, notes);
  if (s.between !== undefined) return betweenMatches(t, s.between);
  if (s.css !== undefined)
    return htmlParser()
      .parse(t)
      .querySelectorAll(s.css)
      .slice(0, MAX_MATCHES)
      .flatMap((el) => (s.attr ? (el.getAttribute(s.attr) ?? []) : el.text.trim()));
  if (s.xpath !== undefined) return xpathMatches(t, s.xpath, s.namespaces);
  return [text];
}

const tryJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

/**
 * The value an extractor takes from a response; undefined when nothing matches and it has no default. `notes` collects what
 * the reader should know: a text that was only partly searched, an expression that was stopped.
 */
export function extractValue(value: unknown, src: ExtractSource, random: () => number = Math.random, notes?: string[]): unknown {
  const s = extractSpecOf(value);
  if (s === undefined) return undefined;
  if (typeof s === 'string') return s === '$status' ? src.status : s === '$text' ? src.text : selectExact(src.text, src.body, (b) => queryAll(b, s)[0]);
  try {
    let text = src.text;
    let body = src.body;
    if (s.header !== undefined) {
      const name = s.header.toLowerCase();
      const values = (src.headers ?? []).filter(([k]) => k.toLowerCase() === name).map(([, v]) => v);
      if (!values.length) return s.default;
      text = values.join('\n');
      body = tryJson(text);
    } else if (s.cookie !== undefined) {
      const v = src.cookies?.[s.cookie];
      if (v === undefined) return s.default;
      text = v;
      body = tryJson(text);
    } else if (s.from === 'status') body = text = src.status === undefined ? '' : String(src.status);
    else if (s.from === 'url') body = text = src.url ?? '';
    else if (s.from === 'headers') body = text = (src.headers ?? []).map(([k, v]) => `${k}: ${v}`).join('\n');
    // a JMESPath answer that is a list is one value unless every match is asked for
    const whole = s.jmespath !== undefined && s.match === undefined;
    const find = (b: unknown): unknown[] => (whole ? [jmes().search(b as never, s.jmespath!) as unknown].filter((v) => v !== null && v !== undefined) : selectAll(s, text, b, notes));
    // (only these three read the parsed body: the others take a piece of the text)
    const all = s.jsonpath !== undefined || s.jmespath !== undefined || s.jq !== undefined ? (selectExact(text, body, find) as unknown[]) : find(body);
    const picked = s.match === 'all' ? (all.length ? all : undefined) : s.match === 'random' ? all[Math.floor(random() * all.length)] : all[(s.match === undefined ? 1 : Number(s.match)) - 1];
    if (picked === undefined) return s.default;
    return s.from === 'status' && SELECTORS.every((k) => s[k] === undefined) ? Number(picked) : picked;
  } catch (e) {
    // (a regular expression that was stopped by its deadline: the variable gets its default, and the reader is told why)
    if (s.regex !== undefined && e instanceof Error && /took longer than/.test(e.message)) notes?.push(`the regular expression /${s.regex}/ was stopped: ${e.message}`);
    return s.default;
  }
}
