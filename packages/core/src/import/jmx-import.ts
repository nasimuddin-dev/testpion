import { nodeRequire } from '../util/lazy-require.js';
import type { BodyConfig, CheckConfig, CollectionFolder, CollectionNode, KeyValue, SavedHttpRequest } from '../model/types.js';
import { ApsError } from '../errors.js';
import { shortId, slugify } from '../util/ids.js';
import { Findings, newDocument, type ImportDocument } from './model.js';
import { collectionOf } from './import-helpers.js';

/**
 * An Apache JMeter test plan (.jmx) as an import document (planning/jmeter-gap-backlog.md, JM-002).
 *
 * The plan becomes a collection: a folder per thread group, a folder per controller inside it, a request per HTTP
 * sampler (HTTP Request Defaults applied, header managers as folder or request headers). What applies to every
 * sampler in its scope in JMeter (assertions, extractors under the plan, a thread group or a controller) becomes the
 * test script of that folder, which runs after every request inside. Assertions become checks where there is one, a
 * generated test otherwise; extractors become a test script that sets the variable. User defined variables become an environment. Each thread group also becomes a saved load test
 * of its folder (users, ramp-up, duration or loops, think time from its timers).
 *
 * Nothing is dropped silently: an element with no place here (a JSR223 script, a JDBC or JMS sampler, a controller's
 * logic, a CSV data set) is a finding that names the element and where it sits in the plan.
 */

let fxp: typeof import('fast-xml-parser') | undefined;
const xml = (): typeof import('fast-xml-parser') => (fxp ??= typeof require === 'function' ? require('fast-xml-parser') : nodeRequire('fast-xml-parser'));

export function isJmx(text: string): boolean {
  return /^\s*(<\?xml[^>]*>\s*)?(<!--(?:(?!-->)[\s\S])*-->\s*)*<jmeterTestPlan[\s>]/.test(text.slice(0, 2000));
}

/** A saved load test the import makes from a thread group; `folderPath` names its folder in the imported collection. */
export interface ImportedLoadTest {
  name: string;
  folderPath: string[];
  data: Record<string, unknown>;
}

type Prop = string | El | Prop[];
/** An element of the plan: its tag, test name, properties by name and (from the hashTree after it) its children. */
interface El {
  tag: string;
  name: string;
  enabled: boolean;
  gui: string;
  props: Record<string, Prop>;
  children: El[];
}
type Raw = Record<string, unknown>;

const tagOf = (o: Raw): string => Object.keys(o).find((k) => k !== ':@') ?? '';
const attrs = (o: Raw): Record<string, string> => (o[':@'] as Record<string, string> | undefined) ?? {};
/** Stands for a carriage return written as &#xd; while the XML is parsed (a private-use character no plan has): see `decodeNumericRefs`. */
const CR_MARK = '';
const textOf = (kids: Raw[]): string => kids.map((k) => (k['#text'] !== undefined ? String(k['#text']) : '')).join('').replaceAll(CR_MARK, '\r');

function element(o: Raw): El {
  const tag = tagOf(o);
  const a = attrs(o);
  const el: El = { tag, name: a['@_testname'] ?? a['@_name'] ?? tag, enabled: a['@_enabled'] !== 'false', gui: a['@_guiclass'] ?? '', props: {}, children: [] };
  for (const kid of (o[tag] as Raw[]) ?? []) {
    const t = tagOf(kid);
    if (!t || t === '#text') continue;
    const inner = (kid[t] as Raw[]) ?? [];
    const named = attrs(kid)['@_name'];
    // a property may carry its name and value as children: <doubleProp><name>throughput</name><value>600.0</value></doubleProp>
    const nameKid = named === undefined && /Prop$/.test(t) ? inner.find((x) => tagOf(x) === 'name') : undefined;
    if (nameKid) {
      const valueKid = inner.find((x) => tagOf(x) === 'value');
      el.props[textOf((nameKid.name as Raw[]) ?? []).trim()] = valueKid ? textOf((valueKid.value as Raw[]) ?? []) : '';
      continue;
    }
    const key = named ?? t;
    if (t === 'elementProp') el.props[key] = element(kid);
    else if (t === 'collectionProp') el.props[key] = inner.filter((x) => tagOf(x) && tagOf(x) !== '#text').map((x) => (tagOf(x) === 'elementProp' ? element(x) : textOf((x[tagOf(x)] as Raw[]) ?? [])));
    else el.props[key] = textOf(inner);
  }
  return el;
}

/** The elements of a hashTree: each is followed by the hashTree of its children. */
function tree(nodes: Raw[]): El[] {
  const out: El[] = [];
  for (const n of nodes) {
    const t = tagOf(n);
    if (!t || t === '#text') continue;
    if (t === 'hashTree') {
      const last = out[out.length - 1];
      if (last) last.children = tree((n.hashTree as Raw[]) ?? []);
    } else out.push(element(n));
  }
  return out;
}

const str = (e: El, k: string): string => (typeof e.props[k] === 'string' ? (e.props[k] as string) : '');
const list = (e: El | undefined, k: string): El[] => (e && Array.isArray(e.props[k]) ? (e.props[k] as Prop[]).filter((x): x is El => typeof x === 'object' && !Array.isArray(x)) : []);
const texts = (e: El, k: string): string[] => (Array.isArray(e.props[k]) ? (e.props[k] as Prop[]).filter((x): x is string => typeof x === 'string') : []);
const child = (e: El, k: string): El | undefined => (e.props[k] && typeof e.props[k] === 'object' && !Array.isArray(e.props[k]) ? (e.props[k] as El) : undefined);

/** A form or query value as it was before it was percent-encoded; as it is when it is not encoded text. */
const decoded = (value: string): string => {
  try {
    return decodeURIComponent(value.replaceAll('+', ' '));
  } catch {
    return value;
  }
};

const THREAD_GROUPS = /ThreadGroup$/;
const CONTROLLERS = /Controller$|^InterleaveControl$|^RandomOrderController$/;
const PLAIN_CONTROLLERS = new Set(['GenericController', 'TransactionController']);
const HTTP_SAMPLERS = new Set(['HTTPSamplerProxy', 'HTTPSampler', 'HTTPSampler2', 'AjpSampler']);
const QUIET = /^(ResultCollector|CookieManager|CacheManager|DNSCacheManager|KeystoreConfig|TestFragmentController|WorkBench|BackendListener|Summariser|kg\.apc\..*(Gui|Listener|Collector).*)$/;
const TIMERS = /Timer$/;
const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH']);

/**
 * Character references by number (&#xd; &#10;: JMeter writes the line breaks of a body this way) as the characters
 * they stand for. The parser reads only the five named ones (&amp; …), so this is done before it; a `<` or `&` written
 * this way becomes its named form, and what is inside CDATA stays as it is. `cr` is what a carriage return becomes: an
 * XML parser reads a real one as a line feed (which is why JMeter writes &#xd;), so the import passes a mark and puts
 * the carriage returns back in the values it reads (`CR_MARK`).
 */
export function decodeNumericRefs(text: string, cr = '\r'): string {
  return text.replace(/<!\[CDATA\[[\s\S]*?\]\]>|&#(x[0-9a-fA-F]+|\d+);/g, (all, ref: string | undefined) => {
    if (ref === undefined) return all;
    const code = ref[0] === 'x' ? parseInt(ref.slice(1), 16) : Number(ref);
    // (only what XML allows: a tab, a line break, and the characters from the space on)
    if (!(code === 9 || code === 10 || code === 13 || (code >= 32 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)))) return all;
    if (code === 13) return cr;
    return code === 60 ? '&lt;' : code === 38 ? '&amp;' : code === 62 ? '&gt;' : code === 34 ? '&quot;' : code === 39 ? '&apos;' : String.fromCodePoint(code);
  });
}

/** The arguments of a JMeter function: split at the commas, where `\,` is a comma of the argument itself and a comma inside ${…} belongs to what is inside. */
function functionArgs(text: string): string[] {
  const out: string[] = [];
  let cur = '';
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '\\' && text[i + 1] === ',') {
      cur += ',';
      i++;
    } else if (c === ',' && depth === 0) {
      out.push(cur.trim());
      cur = '';
    } else {
      if (c === '{') depth++;
      else if (c === '}' && depth > 0) depth--;
      cur += c;
    }
  }
  out.push(cur.trim());
  return out;
}

/** Where the ${…} that opens at `from` closes (braces inside it are counted), or -1 when it never does. */
function closingBrace(s: string, from: number): number {
  let depth = 0;
  for (let i = from + 1; i < s.length; i++) {
    if (s[i] === '{') depth++;
    else if (s[i] === '}' && --depth === 0) return i;
  }
  return -1;
}

export function parseJmx(text: string): ImportDocument {
  let parsed: Raw[];
  try {
    parsed = new (xml().XMLParser)({ preserveOrder: true, ignoreAttributes: false, attributeNamePrefix: '@_', parseTagValue: false, trimValues: false, processEntities: true }).parse(decodeNumericRefs(text, text.includes(CR_MARK) ? '\r' : CR_MARK)) as Raw[];
  } catch (e) {
    throw new ApsError('ValidationError', `The JMeter plan is not valid XML: ${(e as Error).message}`);
  }
  const root = parsed.find((n) => tagOf(n) === 'jmeterTestPlan');
  const top = root ? tree((((root.jmeterTestPlan as Raw[]) ?? []).find((n) => tagOf(n) === 'hashTree')?.hashTree as Raw[]) ?? []) : [];
  const plan = top.find((e) => e.tag === 'TestPlan');
  if (!plan) throw new ApsError('ValidationError', 'The file has no JMeter test plan (a jmeterTestPlan with a TestPlan element)');
  const findings = new Findings();
  const version = root ? attrs(root)['@_jmeter'] : undefined;
  const doc = newDocument('jmeter', text, { tool: 'JMeter', ...(version ? { version } : {}) });
  const planName = plan.name && plan.name !== 'TestPlan' ? plan.name : 'JMeter plan';

  // ---- variables: ${name} → {{name}}, the functions that have an equal here; the others stay as written and are named
  const variables = new Map<string, string>();
  const unknownFns = new Set<string>();
  const nestedSeen = new Set<string>();
  /** A ${…} with a variable or function inside it that cannot be written here: it stays as text, and is named. */
  const nested = (all: string, where: string[]): string => {
    if (!nestedSeen.has(all)) {
      nestedSeen.add(all);
      findings.add({ code: 'TEMPLATE_TAG_UNSUPPORTED', severity: 'changed', where, message: `${all} has a variable or function inside it, which has no equal here: it stays as text`, suggestion: 'Write it as one variable, or build the value in a pre-request script.', original: all });
    }
    return all;
  };
  /** One ${…} (`inner` is what is between its braces). */
  const one = (all: string, inner: string, where: string[]): string => {
    const fn = /^__(\w+)(?:\((.*)\))?$/s.exec(inner.trim());
    if (!fn) return inner.includes('${') ? nested(all, where) : /[{}]/.test(inner) ? all : `{{${inner.trim()}}}`;
    const [, name, argText = ''] = fn;
    const args = functionArgs(argText);
    if ((name === 'P' || name === 'property') && args[0]) {
      // the name must be plain; the default may itself be a variable or a function
      if (args[0].includes('${')) return nested(all, where);
      if (!variables.has(args[0])) variables.set(args[0], args[1] === undefined ? '' : v(args[1], where));
      return `{{${args[0]}}}`;
    }
    if (args.some((a) => a.includes('${'))) return nested(all, where);
    if (name === 'V') return `{{${args[0]}}}`;
    if (name === 'UUID') return '{{$guid}}';
    if (name === 'time' && (!args[0] || args[0] === '/1000')) return args[0] ? '{{$timestamp}}' : '{{$timestampMs}}';
    if (name === 'Random' && /^-?\d+$/.test(args[0] ?? '') && /^-?\d+$/.test(args[1] ?? '')) return `{{$randomInt(${args[0]},${args[1]})}}`;
    if (!unknownFns.has(name!)) {
      unknownFns.add(name!);
      findings.add({ code: 'TEMPLATE_TAG_UNSUPPORTED', severity: 'changed', where, message: `The JMeter function ${all} has no equal here: it stays as text`, suggestion: 'Replace it with a variable, a dynamic variable ({{$guid}}, {{$timestamp}}, {{$randomInt}}) or a pre-request script.', original: all });
    }
    return all;
  };
  function v(raw: string, where: string[] = []): string {
    let out = '';
    let i = 0;
    while (i < raw.length) {
      const at = raw.indexOf('${', i);
      if (at < 0) break;
      const end = closingBrace(raw, at);
      if (end < 0) {
        // (never closed: the two characters are text, what follows is read on)
        out += raw.slice(i, at + 2);
        i = at + 2;
        continue;
      }
      out += raw.slice(i, at) + one(raw.slice(at, end + 1), raw.slice(at + 2, end), where);
      i = end + 1;
    }
    return out + raw.slice(i);
  }
  /** A variable of the plan. `threads = ${__P(threads,50)}` (a variable named as its own property) keeps the property's default. */
  const define = (name: string, value: string) => {
    const said = v(value);
    if (said !== `{{${name}}}` || !variables.has(name)) variables.set(name, said);
  };
  /**
   * A number of the plan (users, seconds, loops, a rate). One written as a property or a variable (${__P(threads,50)},
   * ${threads}) is read as the number the plan gives it, and the import says so; NaN when the plan gives it none
   * (`assumed` says what the load test has then).
   */
  const number = (raw: string, where: string[], what: string, field: string, assumed: string): number => {
    const t = raw.trim();
    if (!t.includes('${')) return Number(t);
    let value: string | undefined = v(t, where);
    for (let hop = 0; hop < 5 && value !== undefined; hop++) {
      const name = /^\{\{([^{}]+)\}\}$/.exec(value.trim())?.[1];
      if (name === undefined) break;
      value = variables.get(name);
    }
    // (JMeter's __P without a default is 1)
    const unset = /^\$\{\s*__P\(/.test(t) && value === '';
    const n = unset ? 1 : value !== undefined && value.trim() !== '' ? Number(value) : NaN;
    const at = where[where.length - 1] ?? planName;
    findings.add({
      code: 'VALUE_NEEDED',
      severity: 'changed',
      where,
      field,
      message: Number.isFinite(n)
        ? `"${at}": the ${what} is ${t} in the plan, not a number: the load test has ${n}, ${unset ? 'what JMeter uses when the property is not given' : 'the value the plan gives it'}`
        : `"${at}": the ${what} is ${t} in the plan, not a number, and the plan gives it no value: ${assumed}`,
      suggestion: 'Set the number on the load test.',
      original: t,
    });
    return Number.isFinite(n) ? n : NaN;
  };
  const args = (e: El | undefined): Array<{ name: string; value: string; el: El }> => list(e, 'Arguments.arguments').map((a) => ({ name: str(a, 'Argument.name'), value: str(a, 'Argument.value'), el: a }));
  for (const a of args(child(plan, 'TestPlan.user_defined_variables'))) if (a.name) define(a.name, a.value);

  // ---- what applies to every sampler below the element it sits in
  interface Scope {
    path: string[];
    defaults: El[];
    /** Checks of the levels above (a check has no folder to sit on: each request in scope gets it). */
    checks: CheckConfig[];
    timers: El[];
  }
  let skipped = 0;
  const loadTests: ImportedLoadTest[] = [];
  const notImported = (e: El, path: string[], what: string, suggestion?: string) =>
    findings.add({ code: 'NOT_IMPORTED', severity: 'not-imported', where: [...path, e.name], message: `"${e.name}" (${e.tag}${path.length ? `, in ${path.join(' › ')}` : ''}): ${what} was not imported`, ...(suggestion ? { suggestion } : {}) });

  const headersOf = (e: El): KeyValue[] => list(e, 'HeaderManager.headers').filter((h) => str(h, 'Header.name')).map((h) => ({ key: str(h, 'Header.name'), value: v(str(h, 'Header.value')), enabled: true }));
  const js = (s: string) => JSON.stringify(s);
  /** A text of the plan in a script: its variables are filled in when the script runs. */
  const said = (s: string, where: string[]) => {
    const t = v(s, where);
    return t.includes('{{') ? `tp.variables.replaceIn(${js(t)})` : js(t);
  };
  /** The response's headers as JMeter hands them to a pattern: one `Name: value` a line. */
  const HEADER_LINES = "tp.response.headers.all().map((h) => h.key + ': ' + h.value).join('\\n')";
  /**
   * A pattern of the plan as `new RegExp(…)`. Flags written at its start, as `(?i)`, are flags of the expression here; undefined
   * when JavaScript cannot read the pattern (a script with it would fail on every request).
   */
  const regExp = (pattern: string, flags: string, where: string[], whole = false): string | undefined => {
    const lead = /^\(\?([ims]+)\)/.exec(pattern);
    const all = [...new Set(flags + (lead?.[1] ?? ''))].join('');
    const body = lead ? pattern.slice(lead[0].length) : pattern;
    const text = whole ? `^(?:${body})$` : body;
    try {
      new RegExp(text.replace(/\$\{[^{}]*\}/g, 'x'), all);
    } catch {
      return undefined;
    }
    return `new RegExp(${said(text, where)}${all ? `, '${all}'` : ''})`;
  };

  /** An assertion as checks, or as lines of a test script; anything else is a finding. */
  const assertion = (a: El, where: string[], checks: CheckConfig[], script: string[]) => {
    if (a.tag === 'ResponseAssertion') {
      const field = str(a, 'Assertion.test_field');
      const type = Number(str(a, 'Assertion.test_type')) || 0;
      const not = !!(type & 4);
      const any = !!(type & 32);
      const patterns = texts(a, 'Asserion.test_strings').concat(texts(a, 'Assertion.test_strings'));
      if (!patterns.length) return;
      // what was sent (the URL, the request's headers or its data) is not the answer: a check of the response body would fail on every request
      const sent = /sample_label$/.test(field) ? 'the URL' : /request_headers$/.test(field) ? "the request's headers" : /request_data$/.test(field) ? "the request's data" : '';
      if (sent) return notImported(a, where, `the assertion on ${sent} (${patterns.join(', ')})`, 'An assertion here looks at the response. Check what is sent in a pre-request script, or leave it out.');
      if (/response_code$/.test(field) && type & 8 && !not && patterns.length === 1 && /^\d{3}$/.test(patterns[0]!)) return void checks.push({ type: 'status', expected: Number(patterns[0]) });
      const subject = /response_code$/.test(field) ? 'String(tp.response.code)' : /response_headers$/.test(field) ? HEADER_LINES : /response_message$/.test(field) ? 'String(tp.response.status)' : 'tp.response.text()';
      const one = (p: string) => {
        if (type & 16) return `s.includes(${said(p, where)})`;
        if (type & 8) return `s === ${said(p, where)}`;
        const re = regExp(p, 's', where, !!(type & 1));
        return re && `${re}.test(s)`;
      };
      const tests = patterns.map(one);
      if (tests.includes(undefined)) return notImported(a, where, `the assertion with the pattern ${patterns[tests.indexOf(undefined)]} (JavaScript has no such pattern)`, 'Write it as a check or a test on the request.');
      // "Not" turns each pattern round: with several, every one must be absent (with "Or", one of them)
      const all = tests.map((t) => (not ? `!${t!.startsWith('s ===') ? `(${t})` : t}` : t)).join(any ? ' || ' : ' && ');
      script.push(`tp.test(${js(a.name)}, () => { const s = ${subject}; if (!(${all})) throw new Error(${js(`${a.name}: the response ${not ? 'matches' : 'does not match'} ${patterns.join(', ')}`)}); });`);
      return;
    }
    if (a.tag === 'JSONPathAssertion') {
      const path = str(a, 'JSON_PATH');
      const expectValue = str(a, 'JSONVALIDATION') === 'true';
      if (str(a, 'INVERT') === 'true' || str(a, 'ISREGEX') === 'true' && expectValue && /[\\^$.*+?()[\]{}|]/.test(str(a, 'EXPECTED_VALUE'))) return notImported(a, where, 'an inverted or regular-expression JSON assertion', 'Write it as a check or a test on the request.');
      const expected = str(a, 'EXPECTED_VALUE');
      if (expectValue && str(a, 'EXPECT_NULL') === 'true') return void checks.push({ type: 'equals', path, expected: null, name: a.name });
      // (a number only where it is written as JSON writes it: 007 and a very long number are texts)
      const value: unknown = /^-?\d+(\.\d+)?$/.test(expected) && String(Number(expected)) === expected ? Number(expected) : expected === 'true' ? true : expected === 'false' ? false : v(expected);
      return void checks.push(expectValue ? { type: 'equals', path, expected: value, name: a.name } : { type: 'exists', path, name: a.name });
    }
    if (a.tag === 'DurationAssertion') {
      const ms = Number(str(a, 'DurationAssertion.duration'));
      if (ms > 0) script.push(`tp.test(${js(a.name)}, () => { if (tp.response.responseTime > ${ms}) throw new Error('took ' + tp.response.responseTime + ' ms, more than ${ms} ms'); });`);
      return;
    }
    if (a.tag === 'SizeAssertion') return notImported(a, where, 'the size assertion', 'Check the size in a test: tp.response.text().length.');
    notImported(a, where, /JSR223|BeanShell/.test(a.tag) ? 'the scripted assertion (Groovy / BeanShell does not run here)' : 'the assertion', 'Write it as a check or a JavaScript test on the request.');
  };

  /** An extractor as lines of a test script that set the variable. */
  const extractor = (x: El, where: string[], script: string[]) => {
    if (x.tag === 'RegexExtractor') {
      const name = str(x, 'RegexExtractor.refname');
      const template = str(x, 'RegexExtractor.template') || '$1$';
      const group = Number(/\$(\d+)\$/.exec(template)?.[1] ?? 1);
      const field = str(x, 'RegexExtractor.useHeaders');
      const source = field === 'true' ? HEADER_LINES : field === 'code' ? 'String(tp.response.code)' : field === 'message' ? 'String(tp.response.status)' : 'tp.response.text()';
      if (field === 'URL' || field === 'request_headers') return notImported(x, where, `the extractor of "${name}" from ${field === 'URL' ? 'the URL' : "the request's headers"}`, 'An extractor here reads the response. Set the variable in a script: tp.variables.set(name, …).');
      const fallback = str(x, 'RegexExtractor.default');
      const pattern = str(x, 'RegexExtractor.regex');
      const [regex, regexAll] = [regExp(pattern, '', where), regExp(pattern, 'g', where)];
      if (!regex) return notImported(x, where, `the extractor of "${name}" with the pattern ${pattern} (JavaScript has no such pattern)`, 'Set the variable in a test script: tp.variables.set(name, …).');
      // which match: 1 (or nothing said) is the first, a higher number that one, 0 one at random; below 0 JMeter keeps them all as name_1, name_2 …
      const nthText = str(x, 'RegexExtractor.match_number').trim();
      let nth = nthText === '' ? 1 : Number(nthText);
      if (!Number.isInteger(nth) || nth < 0) {
        findings.add({ code: 'JMETER_LOGIC', severity: 'changed', where: [...where, x.name], field: 'script:test', message: `"${x.name}" (RegexExtractor${where.length ? `, in ${where.join(' › ')}` : ''}): its match number is ${nthText}${nth < 0 ? ' (every match, as ' + name + '_1, ' + name + '_2 …)' : ''}; here "${name}" is the first match only`, suggestion: 'Set the other variables in the test script: tp.variables.set(name, …).' });
        nth = 1;
      }
      const set = `tp.variables.set(${js(name)}, m ? m[${group}] : ${js(fallback)});`;
      if (nth === 1) script.push(`{ const m = ${regex}.exec(${source}); ${set} }`);
      else script.push(`{ const all = [...${source}.matchAll(${regexAll})]; const m = all[${nth === 0 ? 'Math.floor(Math.random() * all.length)' : nth - 1}]; ${set} }`);
      return;
    }
    if (x.tag === 'JSONPostProcessor') {
      const names = str(x, 'JSONPostProcessor.referenceNames').split(';').map((n) => n.trim());
      const paths = str(x, 'JSONPostProcessor.jsonPathExprs').split(';');
      const defaults = str(x, 'JSONPostProcessor.defaultValues').split(';');
      names.forEach((name, i) => {
        const path = (paths[i] ?? '').trim();
        // a path of names and indexes ($.a.b[0].c) is read here; filters and wildcards are not
        const steps = /^\$((?:\.[A-Za-z_][\w-]*|\[\d+\]|\['[^']+'\])*)$/.exec(path);
        if (!name || !steps) return notImported(x, where, `the JSON extractor of "${name}" (${path})`, 'Set the variable in a test script: tp.variables.set(name, …).');
        const keys = [...steps[1]!.matchAll(/\.([A-Za-z_][\w-]*)|\[(\d+)\]|\['([^']+)'\]/g)].map((m) => (m[2] !== undefined ? Number(m[2]) : (m[1] ?? m[3])!));
        script.push(`{ let x; try { x = tp.response.json(); for (const k of ${JSON.stringify(keys)}) x = x == null ? undefined : x[k]; } catch { x = undefined; } tp.variables.set(${js(name)}, x === undefined ? ${js(defaults[i] ?? '')} : typeof x === 'object' ? JSON.stringify(x) : String(x)); }`);
      });
      return;
    }
    if (x.tag === 'BoundaryExtractor') {
      const [l, r] = [str(x, 'BoundaryExtractor.lboundary'), str(x, 'BoundaryExtractor.rboundary')];
      // which match: 1 (or nothing said) is the first, a higher number that one; 0 (one at random) and below 0 (every match) take the first, and the report says so
      const nthText = str(x, 'BoundaryExtractor.match_number').trim();
      let nth = nthText === '' ? 1 : Number(nthText);
      if (!Number.isInteger(nth) || nth < 1) {
        findings.add({ code: 'JMETER_LOGIC', severity: 'changed', where: [...where, x.name], field: 'script:test', message: `"${x.name}" (BoundaryExtractor${where.length ? `, in ${where.join(' › ')}` : ''}): its match number is ${nthText}; here the first match is taken.` });
        nth = 1;
      }
      script.push(`{ const s = tp.response.text(); let a = -1; let b = -1; let from = 0; for (let n = 0; n < ${nth}; n++) { a = s.indexOf(${js(l)}, from); b = a < 0 ? -1 : s.indexOf(${js(r)}, a + ${l.length}); if (b < 0) break; from = b + ${Math.max(1, r.length)}; } tp.variables.set(${js(str(x, 'BoundaryExtractor.refname'))}, b < 0 ? ${js(str(x, 'BoundaryExtractor.default'))} : s.slice(a + ${l.length}, b)); }`);
      return;
    }
    notImported(x, where, /JSR223|BeanShell/.test(x.tag) ? 'the scripted post-processor (Groovy / BeanShell does not run here)' : `the ${x.tag}`, 'Set the variable in a JavaScript test script: tp.variables.set(name, …).');
  };

  const isAssertion = (e: El) => /Assertion$/.test(e.tag);
  const isExtractor = (e: El) => /Extractor$|PostProcessor$/.test(e.tag);

  const sampler = (s: El, scope: Scope): SavedHttpRequest => {
    const where = [...scope.path, s.name];
    // the nearest HTTP Request Defaults win
    const fromDefaults = (k: string) => [...scope.defaults].reverse().map((d) => str(d, k)).find(Boolean) ?? '';
    const prop = (k: string) => str(s, k) || fromDefaults(k);
    const method = (str(s, 'HTTPSampler.method') || 'GET').toUpperCase();
    const path = str(s, 'HTTPSampler.path') || fromDefaults('HTTPSampler.path');
    let url: string;
    if (/^https?:\/\//i.test(path)) url = path;
    else {
      const domain = prop('HTTPSampler.domain');
      const port = prop('HTTPSampler.port');
      const scheme = prop('HTTPSampler.protocol') || 'http';
      const protocol = scheme.includes('${') ? scheme : scheme.toLowerCase(); // (a variable's name keeps its case)
      if (!domain) findings.add({ code: 'VALUE_NEEDED', severity: 'changed', where, field: 'url', message: `"${s.name}" names no server (and no HTTP Request Defaults does): its URL starts with {{host}}`, suggestion: 'Set host in the environment.' });
      url = `${protocol}://${domain || '{{host}}'}${port && !((protocol === 'http' && port === '80') || (protocol === 'https' && port === '443')) ? `:${port}` : ''}${path.startsWith('/') || !path ? path : `/${path}`}`;
    }
    const raw = str(s, 'HTTPSampler.postBodyRaw') === 'true';
    const files = list(child(s, 'HTTPsampler.Files'), 'HTTPFileArgs.files');
    const multipart = files.length > 0 || str(s, 'HTTPSampler.DO_MULTIPART_POST') === 'true';
    // "URL Encode?" not ticked: the plan holds the value encoded already, and it is encoded when it is sent (the parts of a multipart form never are)
    const own = args(child(s, 'HTTPsampler.Arguments')).map((a) => (raw || multipart || str(a.el, 'HTTPArgument.always_encode') !== 'false' ? a : { ...a, value: decoded(a.value) }));
    let body: BodyConfig | undefined;
    let params: KeyValue[] = [];
    if (BODY_METHODS.has(method) || (raw && own.length)) {
      if (raw) {
        const content = v(own.map((a) => a.value).join(''), where);
        if (content) body = { type: /^\s*[{[]/.test(content) ? 'json' : /^\s*</.test(content) ? 'xml' : 'text', content };
      } else if (multipart) {
        body = { type: 'multipart', fields: [...own.map((a) => ({ key: v(a.name, where), value: v(a.value, where), kind: 'text' as const, enabled: true })), ...files.map((f) => ({ key: str(f, 'File.paramname'), value: v(str(f, 'File.path'), where), kind: 'file' as const, enabled: true }))] } as BodyConfig;
      } else if (own.length) body = { type: 'form-urlencoded', fields: own.map((a) => ({ key: v(a.name, where), value: v(a.value, where), enabled: true })) } as BodyConfig;
    } else params = own.filter((a) => a.name).map((a) => ({ key: v(a.name, where), value: v(a.value, where), enabled: true }));

    const headers: KeyValue[] = [];
    const checks: CheckConfig[] = [];
    const script: string[] = [];
    checks.push(...scope.checks);
    for (const c of s.children) {
      if (!c.enabled) skipped++;
      else if (c.tag === 'HeaderManager') headers.push(...headersOf(c));
      else if (isAssertion(c)) assertion(c, where, checks, script);
      else if (isExtractor(c)) extractor(c, where, script);
      else if (TIMERS.test(c.tag) || QUIET.test(c.tag)) continue; // (a timer under a sampler: the thread group's think time covers pauses)
      else notImported(c, where, /PreProcessor$/.test(c.tag) ? 'the pre-processor' : `the ${c.tag}`, /JSR223|BeanShell/.test(c.tag) ? 'Groovy / BeanShell does not run here: write it as a JavaScript pre-request or test script.' : undefined);
    }
    const timeout = Number(str(s, 'HTTPSampler.response_timeout')) || 0;
    const noFollow = str(s, 'HTTPSampler.follow_redirects') === 'false' && str(s, 'HTTPSampler.auto_redirects') !== 'true';
    return {
      kind: 'http',
      id: shortId('req-'),
      name: s.name,
      ...(str(s, 'TestPlan.comments') ? { description: str(s, 'TestPlan.comments') } : {}),
      request: { method, url: v(url, where), params, headers, ...(body ? { body } : {}), auth: { type: 'inherit' }, ...(timeout || noFollow ? { settings: { ...(timeout ? { timeoutMs: timeout } : {}), ...(noFollow ? { followRedirects: false } : {}) } } : {}) },
      ...(checks.length ? { assertions: checks } : {}),
      ...(script.length ? { testScript: script.join('\n') } : {}),
    };
  };

  /** The think time of the first timer in scope, as the Load view writes it, and a request rate from a throughput timer. */
  const pauses = (timers: El[], where: string[]): { think?: string; rps?: number } => {
    const out: { think?: string; rps?: number } = {};
    for (const t of timers) {
      const delay = Number(str(t, 'ConstantTimer.delay')) || 0;
      const range = Number(str(t, 'RandomTimer.range')) || 0;
      if (t.tag === 'ConstantThroughputTimer' || t.tag === 'PreciseThroughputTimer') {
        if (out.rps !== undefined) continue;
        // a Constant Throughput Timer counts samples a minute; a Precise one counts them in its period (seconds, an hour unless said)
        const amount = number(str(t, 'throughput'), [...where, t.name], 'request rate', 'rps', 'the load test has no request rate') || 0;
        const period = t.tag === 'ConstantThroughputTimer' ? 60 : number(str(t, 'throughputPeriod'), [...where, t.name], 'period of the request rate', 'rps', 'an hour is taken, as JMeter does') || 3600;
        const perSecond = amount > 0 && period > 0 ? amount / period : 0;
        // (two decimals, as the Load view shows a rate; a slower one keeps its first digit rather than becoming none)
        if (perSecond > 0) out.rps = perSecond >= 0.01 ? Math.round(perSecond * 100) / 100 : Number(perSecond.toPrecision(1));
        // "this thread only" (JMeter's first choice): each thread sends at this rate, while the load test's rate is for all the users together
        if (perSecond > 0 && t.tag === 'ConstantThroughputTimer' && ['', '0'].includes(str(t, 'calcMode').trim()))
          findings.add({ code: 'JMETER_LOGIC', severity: 'changed', where: [...where, t.name], field: 'rps', message: `"${t.name}" (ConstantThroughputTimer${where.length ? `, in ${where.join(' › ')}` : ''}) sets its rate for each thread; here ${out.rps} requests a second is the limit of the whole load test. Multiply it by the number of users if every thread sent at that rate.` });
        else if (!(perSecond > 0) && !str(t, 'throughput').includes('${')) notImported(t, where, `the ${t.tag} (it names no rate)`, 'Set the request rate on the load test.');
      } else if (out.think) continue;
      else if (t.tag === 'ConstantTimer') out.think = String(delay);
      else if (t.tag === 'UniformRandomTimer') out.think = `uniform:${delay}-${delay + range}`;
      else if (t.tag === 'GaussianRandomTimer') out.think = `gaussian:${delay}/${range}`;
      else if (t.tag === 'PoissonRandomTimer') out.think = `poisson:${delay + range}`;
      else notImported(t, where, `the ${t.tag}`, 'Set think time or pacing on the load test.');
    }
    return out;
  };

  const walk = (els: El[], scope: Scope): { items: CollectionNode[]; headers: KeyValue[]; script: string[] } => {
    // config and scoped elements first: in JMeter they apply to the whole level wherever they sit in it
    const mine: Scope = { path: scope.path, defaults: [...scope.defaults], checks: [...scope.checks], timers: [...scope.timers] };
    const headers: KeyValue[] = [];
    const script: string[] = [];
    for (const e of els) {
      if (!e.enabled) continue;
      if (e.tag === 'ConfigTestElement' && /HttpDefaults/.test(e.gui)) mine.defaults.push(e);
      else if (e.tag === 'HeaderManager') headers.push(...headersOf(e));
      else if (e.tag === 'Arguments') for (const a of args(e)) a.name && define(a.name, a.value);
      else if (isAssertion(e)) assertion(e, scope.path, mine.checks, script);
      else if (isExtractor(e)) extractor(e, scope.path, script);
      else if (TIMERS.test(e.tag)) mine.timers.push(e);
    }
    const items: CollectionNode[] = [];
    for (const e of els) {
      const where = scope.path;
      if (!e.enabled) {
        skipped++;
        continue;
      }
      if (HTTP_SAMPLERS.has(e.tag)) items.push(sampler(e, mine));
      else if (THREAD_GROUPS.test(e.tag) || CONTROLLERS.test(e.tag)) {
        const path = [...where, e.name];
        const inner = walk(e.children, { ...mine, path, timers: THREAD_GROUPS.test(e.tag) ? [] : mine.timers });
        const folder: CollectionFolder = { kind: 'folder', id: shortId('fld-'), name: e.name, items: inner.items, ...(inner.headers.length ? { headers: inner.headers } : {}), ...(inner.script.length ? { testScript: inner.script.join('\n') } : {}), ...(str(e, 'TestPlan.comments') ? { description: str(e, 'TestPlan.comments') } : {}) };
        items.push(folder);
        if (THREAD_GROUPS.test(e.tag)) threadGroup(e, path, [...mine.timers, ...e.children.filter((c) => c.enabled && TIMERS.test(c.tag))]);
        else if (!PLAIN_CONTROLLERS.has(e.tag))
          findings.add({ code: 'JMETER_LOGIC', severity: 'changed', where: path, message: `"${e.name}" (${e.tag}${where.length ? `, in ${where.join(' › ')}` : ''}) is a folder here: its requests are in it, its logic (${e.tag.replace(/Controller$|Control$/, '').toLowerCase() || 'control'}) is not carried`, suggestion: 'For loops, conditions and branches use a flow (Tests): a flow can be put under load as it is.' });
      } else if (e.tag === 'CSVDataSet') dataSets.push({ el: e, path: where });
      else if (e.tag === 'AuthManager') notImported(e, where, 'the HTTP Authorization Manager', 'Set the authorization on the collection or its folders.');
      else if (e.tag === 'ConfigTestElement' || e.tag === 'HeaderManager' || e.tag === 'Arguments' || isAssertion(e) || isExtractor(e) || TIMERS.test(e.tag) || QUIET.test(e.tag)) continue;
      else notImported(e, where, /Sampler|Request$/.test(e.tag) ? 'the sampler (only HTTP samplers have a place here)' : `the ${e.tag}`, /JSR223|BeanShell/.test(e.tag) ? 'Groovy / BeanShell does not run here: write it as a JavaScript script, or a script step of a flow.' : undefined);
    }
    return { items, headers, script };
  };

  /** CSV Data Sets, with the level they sit in: each is the data feed of the load tests of that level (see `feeds`). */
  const dataSets: Array<{ el: El; path: string[] }> = [];
  const feeds = () => {
    for (const { el, path } of dataSets) {
      const file = str(el, 'filename').split(/[\\/]/).pop() ?? '';
      const at = `"${el.name}" (CSV Data Set${path.length ? `, in ${path.join(' › ')}` : ''})`;
      const names = str(el, 'variableNames');
      // the thread groups it reaches: the one it is in, or all of them from the plan's own level
      const tests = loadTests.filter((t) => path.every((p, i) => t.folderPath[i] === p));
      const free = tests.filter((t) => !t.data.feed);
      if (!file || !free.length) {
        findings.add({ code: 'NOT_IMPORTED', severity: 'not-imported', where: [...path, el.name], message: `${at}: the file ${file || '(none)'} with the variables ${names || '(from its header)'} was not imported${file && tests.length ? ' (a load test takes one data feed, and this one has one already)' : ''}`, suggestion: 'Put the rows in one dataset and choose it as the Data of the load test, or set the variables in the environment.' });
        continue;
      }
      const stop = str(el, 'recycle') === 'false' && str(el, 'stopThread') === 'true';
      for (const t of free) Object.assign(t.data, { feed: file, feedPer: 'iteration', feedOrder: 'sequential', feedEnd: stop ? 'stop' : 'recycle' });
      const header = names && str(el, 'ignoreFirstLine') !== 'true' ? `; its first line must name the columns (${names}): JMeter had the names in the plan` : '';
      findings.add({ code: 'VALUE_NEEDED', severity: 'changed', where: [...path, el.name], field: 'feed', message: `${at}: ${free.map((t) => `"${t.name}"`).join(', ')} take${free.length === 1 ? 's' : ''} a row of the dataset ${file} for each iteration; the file itself is not part of the plan`, suggestion: `Put ${file} in the workspace's datasets/ folder${header}.` });
    }
  };

  const threadGroup = (g: El, path: string[], timers: El[]) => {
    const main = child(g, 'ThreadGroup.main_controller') ?? g;
    // a number may be a property or a variable (${__P(threads,50)}): `number` reads what the plan gives it, and says so
    const read = (keys: string[], what: string, field: string, assumed: string): number => number(keys.map((k) => str(g, k)).find((s) => s.trim()) ?? '', path, what, field, assumed);
    const loops = number(str(main, 'LoopController.loops'), path, 'loop count', 'iterations', 'the load test has no count of iterations');
    const forever = loops === -1 || str(main, 'LoopController.continue_forever') === 'true';
    // JMeter's own thread groups stop after the duration only when "Specify Thread lifetime" is ticked (ThreadGroup.scheduler):
    // without it a duration left in the file is not used, and the loop count ends the test. A plugin thread group has its hold time.
    const own = g.tag === 'ThreadGroup' || /^(Setup|Post)ThreadGroup$/.test(g.tag);
    const scheduled = own ? str(g, 'ThreadGroup.scheduler') === 'true' : true;
    const duration = scheduled ? read(['ThreadGroup.duration', 'Hold'], 'duration', 'duration', 'the load test has no duration from the plan') || 0 : 0;
    const users = read(['ThreadGroup.num_threads', 'TargetLevel'], 'number of users', 'vus', 'the load test has 1 user') || 1;
    const ramp = read(['ThreadGroup.ramp_time', 'RampUp'], 'ramp-up', 'rampUp', 'the load test has no ramp-up') || 0;
    const { think, rps } = pauses(timers, path);
    const timed = scheduled && duration > 0;
    if (!timed && forever) findings.add({ code: 'VALUE_NEEDED', severity: 'changed', where: path, field: 'duration', message: `"${g.name}" loops for ever with no duration: its load test runs 60 seconds`, suggestion: 'Set the duration on the load test.' });
    if (g.tag !== 'ThreadGroup' && !/^(Setup|Post)ThreadGroup$/.test(g.tag)) findings.add({ code: 'JMETER_LOGIC', severity: 'changed', where: path, message: `"${g.name}" (${g.tag}): the shape of a plugin thread group is not read; its load test has the users and times the file names`, suggestion: 'Write the shape as stages on the load test (for example 30s:50, 2m:50, 10s:0).' });
    const onError = { continue: 'continue', startnextloop: 'nextIteration', stopthread: 'stopUser', stoptest: 'stopTest', stoptestnow: 'stopTest' }[str(g, 'ThreadGroup.on_sample_error')] ?? 'continue';
    loadTests.push({
      name: `${planName} · ${g.name}`,
      folderPath: path,
      data: { kind: 'collection', warmUp: false, vus: users, duration: timed ? duration : forever ? 60 : Math.max(ramp + 1, 60), rampUp: Math.min(ramp, timed ? duration : ramp), rampDown: 0, think: think ?? 0, rps: rps ?? '', iterations: !timed && !forever && loops > 0 ? loops : '', shape: 'classic', stages: '', loadModel: 'users', maxUsers: '', pacing: '', onError, abortOnFail: false, thresholds: '', allowRemote: false },
    });
  };

  const { items, headers, script } = walk(plan.children, { path: [], defaults: [], checks: [], timers: [] });
  feeds();
  const collection = collectionOf(planName, items, { ...(headers.length ? { headers } : {}), ...(script.length ? { testScript: script.join('\n') } : {}), ...(str(plan, 'TestPlan.comments') ? { description: str(plan, 'TestPlan.comments') } : {}) } as Parameters<typeof collectionOf>[2]);
  doc.collections.push(collection);
  if (variables.size) doc.environments.push({ id: slugify(`${planName} variables`) || 'jmeter', name: `${planName} variables`, variables: [...variables].map(([key, value]) => ({ key, value, enabled: true })) });
  if (skipped) findings.add({ code: 'NOTE', severity: 'info', message: `${skipped} disabled ${skipped === 1 ? 'element was' : 'elements were'} left out, as JMeter leaves them out of a run` });
  if (loadTests.length) findings.add({ code: 'NOTE', severity: 'info', message: `${loadTests.length} saved load ${loadTests.length === 1 ? 'test was' : 'tests were'} made from the thread groups (Load ▸ Saved): ${loadTests.map((l) => l.name).join(', ')}`, reportOnly: true });
  doc.loadTests = loadTests;
  doc.findings.push(...findings.list);
  return doc;
}
