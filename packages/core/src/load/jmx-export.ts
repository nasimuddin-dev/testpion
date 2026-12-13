/**
 * A load plan as an Apache JMeter test plan (.jmx, JMeter 5.x) (planning/jmeter-gap-backlog.md, JM-607): the way back
 * for people who came from JMeter, and the reverse of import/jmx-import.ts.
 *
 *   plan                                JMeter
 *   a scenario                          a Thread Group (users, ramp-up, duration, loops, what to do on an error)
 *   an HTTP request                     an HTTP Request sampler, its headers in a Header Manager under it
 *   a transaction (load.transaction)    a Transaction Controller around its requests
 *   a step that runs once (load.once)   a Once Only Controller
 *   a delay step                        a Constant Timer under the request after it
 *   the think time between iterations   a timer of the Thread Group (one request), else a Flow Control Action with the timer at the end
 *   a request rate, the arrivals model  a Constant Throughput Timer (see the notes: JMeter's threads are a closed model)
 *   a data feed from a CSV file         a CSV Data Set Config
 *   extract: JSONPath, regex, between,  JSON Extractor, Regular Expression Extractor, Boundary Extractor,
 *     a header, a CSS selector            CSS Selector Extractor
 *   checks: status, contains, regex,    Response Assertion, JSON Assertion, Duration Assertion
 *     equals / exists at a JSONPath,
 *     latency, header
 *   {{name}}                            ${name}; {{$guid}}, {{$timestamp}}, {{$randomInt(a,b)}} as JMeter functions
 *
 * Whatever has no JMeter form (scripts, conditions, loops over data, stages, other protocols …) is named in `notes`:
 * nothing is left out without a line there. Variables the plan uses and no step sets become User Defined Variables
 * that read a JMeter property (`-Jname=value`). Secrets are not written: a literal credential becomes such a variable.
 */
import { ApsError } from '../errors.js';
import type { AuthConfig } from '../model/auth-types.js';
import type { BodyConfig, CheckConfig, HttpRequestSpec, KeyValue, TestCase } from '../model/types.js';
import type { ExtractSpec } from '../util/extractors.js';
import type { LoadTestConfig } from './load.js';
import { formatStages, type LoadStage, type ThinkTime } from './profile.js';

/** The load settings a thread group is made from (the engine's names). */
export type JmxLoad = Partial<
  Pick<
    LoadTestConfig,
    | 'virtualUsers'
    | 'durationSec'
    | 'rampUpSec'
    | 'rampDownSec'
    | 'requestsPerSecond'
    | 'rateStages'
    | 'thinkTimeMs'
    | 'stages'
    | 'model'
    | 'maxUsers'
    | 'think'
    | 'pacingMs'
    | 'iterationsPerUser'
    | 'maxIterations'
    | 'startDelaySec'
    | 'freshUsers'
    | 'onError'
    | 'abortOn'
  >
> & { feed?: JmxFeed };

/** A data feed: the CSV file JMeter reads (relative to the .jmx file). */
export interface JmxFeed {
  file: string;
  /** The column names, when the file has no header line. */
  columns?: string[];
  delimiter?: string;
  per?: 'iteration' | 'user';
  order?: 'sequential' | 'random';
  atEnd?: 'recycle' | 'stop';
}

export interface JmxRequestStep {
  name: string;
  request: HttpRequestSpec;
  description?: string;
  assertions?: CheckConfig[];
  extract?: Record<string, string | ExtractSpec>;
  /** The transaction the step is timed in (a step's `load.transaction`). */
  transaction?: string;
  /** The user's first iteration only (`load.once`). */
  once?: boolean;
  skip?: boolean;
  /** What of the step has no JMeter form (found by whoever made the step): each goes to the notes. */
  notes?: string[];
}
/** A pause before the next request. */
export interface JmxDelayStep {
  delayMs: number;
  name?: string;
}
/** A step with no JMeter form: the text is the note. */
export interface JmxOtherStep {
  unsupported: string;
}
export type JmxStep = JmxRequestStep | JmxDelayStep | JmxOtherStep;

export interface JmxScenario {
  name: string;
  /** Its share of the users (together) or of the time (sequence); default 1. */
  weight?: number;
  steps: JmxStep[];
}

export interface JmxPlan {
  name?: string;
  description?: string;
  load?: JmxLoad;
  /** Several scenarios: at the same time, the users shared out by weight (default), or one after the other. */
  order?: 'together' | 'sequence';
  scenarios: JmxScenario[];
  /** Values of the variables the requests use (an environment's): they become User Defined Variables. Leave secrets out, or name them in `secretVariables`. */
  variables?: Record<string, string>;
  secretVariables?: string[];
}

export interface JmxExportOptions {
  /** The JMeter version written into the file (default 5.6.3). */
  jmeterVersion?: string;
  /** Write literal credentials (an Authorization header, a password, a variable named like a secret) as they are. Default: they become variables to set. */
  includeSecrets?: boolean;
}

export interface JmxExportResult {
  xml: string;
  /** What was approximated, what was left out, and what to set before running. */
  notes: string[];
  summary: { threadGroups: number; samplers: number; assertions: number; extractors: number; timers: number; variables: string[] };
}

/* ------------------------------------------------------------------ XML */

interface X {
  tag: string;
  attrs?: Record<string, string | undefined>;
  text?: string;
  kids?: X[];
}

// (what XML 1.0 cannot hold: control characters but tab and line breaks, the two non-characters, and half surrogates)
const INVALID_XML = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const escText = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r/g, '&#xd;');
const escAttr = (s: string): string => escText(s).replace(/"/g, '&quot;').replace(/\n/g, '&#10;').replace(/\t/g, '&#9;');

function write(x: X, depth: number, out: string[], clean: (s: string) => string): void {
  const pad = '  '.repeat(depth);
  const attrs = Object.entries(x.attrs ?? {})
    .filter((e): e is [string, string] => e[1] !== undefined)
    .map(([k, v]) => ` ${k}="${escAttr(clean(v))}"`)
    .join('');
  if (x.text !== undefined) out.push(`${pad}<${x.tag}${attrs}>${escText(clean(x.text))}</${x.tag}>`);
  else if (x.kids?.length) {
    out.push(`${pad}<${x.tag}${attrs}>`);
    for (const k of x.kids) write(k, depth + 1, out, clean);
    out.push(`${pad}</${x.tag}>`);
  } else out.push(`${pad}<${x.tag}${attrs}/>`);
}

const sp = (name: string, value: string | number): X => ({ tag: 'stringProp', attrs: { name }, text: String(value) });
const bp = (name: string, value: boolean): X => ({ tag: 'boolProp', attrs: { name }, text: String(value) });
const ip = (name: string, value: number): X => ({ tag: 'intProp', attrs: { name }, text: String(Math.round(value)) });
const coll = (name: string, kids: X[]): X => ({ tag: 'collectionProp', attrs: { name }, kids });
/** A test element: its tag is its class, the GUI class says which editor JMeter opens it with. */
const el = (tag: string, gui: string, name: string, kids: X[], enabled = true): X => ({ tag, attrs: { guiclass: gui, testclass: tag, testname: name, enabled: String(enabled) }, kids });

/** An element with what is under it; a hashTree holds each element followed by the hashTree of its children. */
interface T {
  el: X;
  kids?: T[];
}
const hashTree = (items: T[]): X => ({ tag: 'hashTree', kids: items.flatMap((t) => [t.el, hashTree(t.kids ?? [])]) });

/* ------------------------------------------------------------------ the export */

const SECRET_HEADER = /^(authorization|proxy-authorization|cookie)$|token|secret|passw(or)?d|api[-_]?key|^x-auth|subscription-key|functions-key/i;
/** A query value or a form field that holds a credential, by its name. */
const SECRET_FIELD = /token|secret|passw(or)?d|^pwd$|signature|^sig$|api[-_]?key|^key$|jwt|credential|private[-_]?key/i;
/** A variable that holds a credential, by its name: the word at its end, or before a mark of where it is used (tokenProd, PASSWORD_2). */
const SECRET_NAME = /(pass(word)?|pwd|secret|token|api[-_]?key|apikey|credential|private[-_]?key)([-_]?(\d+|v\d+|dev|test|qa|stag(e|ing)?|prod(uction)?|live|local|old|new))?$/i;
const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH']);
const CONTENT_TYPES: Record<string, string> = { json: 'application/json', xml: 'application/xml', text: 'text/plain', html: 'text/html' };
const ON_ERROR: Record<string, string> = { continue: 'continue', nextIteration: 'startnextloop', stopUser: 'stopthread', stopTest: 'stoptest' };
const camel = (s: string) =>
  s
    .replace(/^x-/i, '')
    .replace(/[^A-Za-z0-9]+(.)?/g, (_m, c: string | undefined) => (c ? c.toUpperCase() : ''))
    .replace(/^[A-Z]/, (c) => c.toLowerCase()) || 'value';
const on = <K extends KeyValue>(list: K[] | undefined): K[] => (list ?? []).filter((k) => k && k.enabled !== false && k.key !== undefined && String(k.key) !== '');
const num = (n: number): string => String(Number(n.toFixed(3)));

/** A load plan as the text of a JMeter test plan, with notes on everything that could not be carried. */
export function loadPlanToJmx(plan: JmxPlan, opts: JmxExportOptions = {}): JmxExportResult {
  if (!plan || !Array.isArray(plan.scenarios) || !plan.scenarios.length)
    throw new ApsError('ValidationError', 'The plan has no scenario to export', { suggestions: ['Give at least one scenario with its HTTP requests.'] });
  const notes: string[] = [];
  const note = (text: string) => void (notes.includes(text) ? 0 : notes.push(text));
  const summary = { threadGroups: 0, samplers: 0, assertions: 0, extractors: 0, timers: 0, variables: [] as string[] };
  const load = plan.load ?? {};
  const known = plan.variables ?? {};
  const secretNames = new Set(plan.secretVariables ?? []);
  /** Variables the requests read, and the ones a step, the feed or JMeter itself sets. */
  const used = new Set<string>();
  const produced = new Set<string>();
  /** Variables made here for credentials that are not written. */
  const toSet = new Set<string>();

  /* {{name}} → ${name} */
  /** Where a text sits, for a note: a step by its name in quotes. */
  const placeOf = (where: string): string => (/^(the|a|an) /i.test(where) ? where : `"${where}"`);
  const dynamic = (inner: string, where: string): string => {
    const m = /^\$(\w+)(?:\((.*)\))?$/.exec(inner);
    const [name, args] = [m?.[1] ?? '', m?.[2] ?? ''];
    if (name === 'guid' || name === 'randomUUID' || name === 'uuid') return '${__UUID()}';
    if (name === 'timestamp') return '${__time(/1000,)}';
    if (name === 'timestampMs') return '${__time()}';
    if (name === 'isoTimestamp') return "${__time(yyyy-MM-dd'T'HH:mm:ss.SSSX,)}";
    if (name === 'randomInt' && /^\s*-?\d+\s*,\s*-?\d+\s*$/.test(args)) return `\${__Random(${args.replace(/\s+/g, '')})}`;
    if (name === 'randomInt' && !args) return '${__Random(0,1000)}';
    if (name === 'user') return '${__threadNum}';
    note(`{{${inner}}} (${placeOf(where)}) has no JMeter function: it is written as \${${inner.replace(/^\$/, '')}}; set it in a JSR223 PreProcessor or as a variable.`);
    return `\${${inner.replace(/^\$/, '')}}`;
  };
  const v = (raw: unknown, where = 'the plan'): string => {
    const s = raw === undefined || raw === null ? '' : String(raw);
    if (s.includes('${')) note(`A text of ${placeOf(where)} holds \${…}, which JMeter reads as a variable or function: write \\\${ in the plan if it is meant as text.`);
    return s.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_all, inner: string) => {
      if (inner.startsWith('$')) return dynamic(inner, where);
      used.add(inner);
      return `\${${inner}}`;
    });
  };
  /** The names the plan has already: a variable made for a credential takes none of them. */
  const namesInUse = new Set<string>([...Object.keys(known), ...secretNames]);
  for (const m of JSON.stringify(plan.scenarios).matchAll(/\{\{\s*([^{}$][^{}]*?)\s*\}\}/g)) namesInUse.add(m[1]!);
  /** The credential each variable made here stands for: two different ones never share a variable. */
  const hiddenAs = new Map<string, string>();
  /**
   * A credential as the plan's text (before `v`): a {{variable}} stays one; a literal becomes a {{variable}} to set
   * (unless secrets are to be written), with a name of its own.
   */
  const secretText = (raw: string, variable: string, what: string): string => {
    if (!raw || raw.includes('{{') || opts.includeSecrets) return raw;
    let name = variable;
    for (let n = 2; namesInUse.has(name) || (hiddenAs.has(name) && hiddenAs.get(name) !== raw); n++) name = `${variable}${n}`;
    hiddenAs.set(name, raw);
    toSet.add(name);
    note(`${what} is not written to the file: set the variable ${name} (jmeter -J${name}=…).`);
    return `{{${name}}}`;
  };
  /** The same, as JMeter reads it. */
  const secret = (raw: string, variable: string, what: string): string => v(secretText(raw, variable, what), what);

  /* ---- the address of a request */
  interface Address {
    protocol: string;
    domain: string;
    port: string;
    path: string;
    query: Array<[string, string]>;
  }
  const decode = (s: string): string => {
    try {
      return decodeURIComponent(s.replace(/\+/g, ' '));
    } catch {
      return s;
    }
  };
  /** Percent-encoding that leaves {{variables}} as they are. */
  const encode = (s: string): string =>
    s
      .split(/(\{\{[^{}]+\}\})/)
      .map((part, i) => (i % 2 ? part : encodeURIComponent(part)))
      .join('');
  const address = (r: HttpRequestSpec, where: string): Address => {
    let url = (r.url ?? '').trim().replace(/#.*$/, '');
    for (const p of on(r.pathVariables)) url = url.replace(new RegExp(`:${p.key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=/|\\?|$)`), encode(String(p.value ?? '')));
    // a URL that starts with a variable whose value is known (the environment's base URL): the value is the server
    for (let hop = 0; hop < 3; hop++) {
      const lead = /^\{\{\s*([^{}$][^{}]*?)\s*\}\}/.exec(url);
      const value = lead ? known[lead[1]!] : undefined;
      if (!lead || typeof value !== 'string' || !/^(https?:\/\/|\{\{)/i.test(value.trim())) break;
      url = value.trim().replace(/\/+$/, '') + url.slice(lead[0].length);
    }
    // a user name and password before the server: a sampler has no place for them, and they are credentials
    const userinfo = /^(https?:\/\/)[^/?#@]*@/i.exec(url);
    if (userinfo) {
      url = userinfo[1]! + url.slice(userinfo[0].length);
      note(`"${where}": the user name and password in its address are not written: add an HTTP Authorization Manager with them.`);
    }
    // a query value named like a credential (api_key, access_token …) is one
    const queryValue = (k: string, value: string): [string, string] => [k, SECRET_FIELD.test(k) ? secretText(value, camel(k), `The query value ${k} of "${where}"`) : value];
    const q = url.indexOf('?');
    const query: Array<[string, string]> = (q >= 0 ? url.slice(q + 1) : '')
      .split('&')
      .filter(Boolean)
      .map((pair) => {
        const i = pair.indexOf('=');
        return queryValue(decode(i < 0 ? pair : pair.slice(0, i)), i < 0 ? '' : decode(pair.slice(i + 1)));
      });
    for (const p of on(r.params)) query.push(queryValue(String(p.key), String(p.value ?? '')));
    const base = q >= 0 ? url.slice(0, q) : url;
    const m = /^(https?):\/\/([^/:]+|\[[^\]]+\])(?::(\d+|\{\{[^{}]+\}\}))?(\/.*)?$/i.exec(base);
    if (m) return { protocol: m[1]!.toLowerCase(), domain: m[2]!, port: m[3] ?? '', path: m[4] ?? '/', query };
    if (/^\{\{/.test(base)) {
      const name = /^\{\{\s*([^{}]+?)\s*\}\}/.exec(base)![1]!;
      note(
        `"${where}": its address starts with {{${name}}}, whose value is not in the plan. JMeter takes a path that starts with http:// or https:// as the whole address: give ${name} the server's address (jmeter -J${name}=https://…).`,
      );
      return { protocol: '', domain: '', port: '', path: base, query };
    }
    if (base.startsWith('/')) {
      note(`"${where}" names no server: set Server Name in the sampler, or add an HTTP Request Defaults.`);
      return { protocol: '', domain: '', port: '', path: base, query };
    }
    const bare = /^([^/:]+)(?::(\d+))?(\/.*)?$/.exec(base);
    return { protocol: 'http', domain: bare?.[1] ?? base, port: bare?.[2] ?? '', path: bare?.[3] ?? '/', query };
  };

  /* ---- parts of a sampler */
  const argument = (name: string, value: string, encodeIt: boolean): X => ({
    tag: 'elementProp',
    attrs: { name, elementType: 'HTTPArgument' },
    kids: [bp('HTTPArgument.always_encode', encodeIt), sp('Argument.value', value), sp('Argument.metadata', '='), ...(name ? [bp('HTTPArgument.use_equals', true), sp('Argument.name', name)] : [])],
  });
  const headerManager = (headers: Array<[string, string]>): T => ({
    el: el('HeaderManager', 'HeaderPanel', 'HTTP Header Manager', [
      coll(
        'HeaderManager.headers',
        headers.map(([k, value]) => ({ tag: 'elementProp', attrs: { name: '', elementType: 'Header' }, kids: [sp('Header.name', k), sp('Header.value', value)] })),
      ),
    ]),
  });
  const timerOf = (think: ThinkTime, name: string): T => {
    summary.timers++;
    if (typeof think === 'number') return { el: el('ConstantTimer', 'ConstantTimerGui', name, [sp('ConstantTimer.delay', num(think))]) };
    if (think.kind === 'uniform')
      return {
        el: el('UniformRandomTimer', 'UniformRandomTimerGui', name, [sp('ConstantTimer.delay', num(Math.max(0, think.ms - think.spreadMs))), sp('RandomTimer.range', num(think.spreadMs * 2))]),
      };
    if (think.kind === 'gaussian') return { el: el('GaussianRandomTimer', 'GaussianRandomTimerGui', name, [sp('ConstantTimer.delay', num(think.ms)), sp('RandomTimer.range', num(think.spreadMs))]) };
    note(
      `The think time poisson:${think.ms} is a Poisson Random Timer with lambda ${think.ms} ms: JMeter draws from a Poisson distribution around it, not the exponential one used here; the mean is the same.`,
    );
    return { el: el('PoissonRandomTimer', 'PoissonRandomTimerGui', name, [sp('ConstantTimer.delay', '0'), sp('RandomTimer.range', num(think.ms))]) };
  };
  /** A pause that is a sampler of its own (JMeter's Flow Control Action) with the timer under it. */
  const pause = (think: ThinkTime, name: string): T => ({
    el: el('TestAction', 'TestActionGui', name, [ip('ActionProcessor.action', 1), ip('ActionProcessor.target', 0), sp('ActionProcessor.duration', '0')]),
    kids: [timerOf(think, name)],
  });
  const throughput = (perMinute: number, name: string): T => {
    summary.timers++;
    // calcMode 2: all active threads of this thread group share the rate
    return {
      el: el('ConstantThroughputTimer', 'TestBeanGUI', name, [
        ip('calcMode', 2),
        {
          tag: 'doubleProp',
          kids: [
            { tag: 'name', text: 'throughput' },
            { tag: 'value', text: num(perMinute) },
            { tag: 'savedValue', text: '0.0' },
          ],
        },
      ]),
    };
  };

  const responseAssertion = (name: string, field: 'response_code' | 'response_data' | 'response_headers', type: number, patterns: string[], ignoreStatus = false): T => {
    summary.assertions++;
    return {
      el: el('ResponseAssertion', 'AssertionGui', name, [
        // (JMeter's own spelling of the property)
        coll(
          'Asserion.test_strings',
          patterns.map((p, i) => sp(String(i), p)),
        ),
        sp('Assertion.custom_message', ''),
        sp('Assertion.test_field', `Assertion.${field}`),
        bp('Assertion.assume_success', ignoreStatus),
        ip('Assertion.test_type', type),
      ]),
    };
  };
  const jsonAssertion = (name: string, path: string, o: { expected?: unknown; invert?: boolean }): T => {
    summary.assertions++;
    const has = 'expected' in o;
    const text = !has || o.expected === null ? '' : typeof o.expected === 'object' ? JSON.stringify(o.expected) : String(o.expected);
    return {
      el: el('JSONPathAssertion', 'JSONPathAssertionGui', name, [
        sp('JSON_PATH', v(path, name)),
        sp('EXPECTED_VALUE', v(text, name)),
        bp('JSONVALIDATION', has),
        bp('EXPECT_NULL', has && o.expected === null),
        bp('INVERT', !!o.invert),
        bp('ISREGEX', false),
      ]),
    };
  };
  const reEscape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  /** A check as an assertion, or a note that says it has none. */
  const check = (c: CheckConfig, step: string): T[] => {
    const type = String(c.type ?? '');
    const name = c.name ? String(c.name) : type;
    const path = typeof c.path === 'string' && c.path.trim() ? c.path.trim() : undefined;
    const none = (why: string): T[] => {
      note(`"${step}": the check ${type}${path ? ` at ${path}` : ''} ${why}; it is not in the JMeter plan.`);
      return [];
    };
    switch (type) {
      case 'status':
      case 'http-status': {
        const exp = c.expected ?? 200;
        if (exp === 'success' || exp === 'error') return none(`(${exp}) has no JMeter form`);
        const list = (Array.isArray(exp) ? exp : [exp]).map(String);
        const classes = list.some((e) => /^\dxx$/i.test(e));
        if (list.some((e) => !/^\d{3}$/.test(e) && !/^\dxx$/i.test(e))) return none('expects something that is not a status code');
        // JMeter fails a 4xx or 5xx sample before the assertion runs unless the assertion says to ignore the status
        const ignore = list.some((e) => /^[45]/.test(e));
        const patterns = classes ? list.map((e) => (/^\dxx$/i.test(e) ? `${e[0]}\\d\\d` : e)) : list;
        // 8: equals, 1: matches (a pattern); 32: any of them
        return [responseAssertion(name === type ? `Status ${list.join(' or ')}` : name, 'response_code', (classes ? 1 : 8) | (list.length > 1 ? 32 : 0), patterns, ignore)];
      }
      case 'contains':
      case 'not-contains': {
        if (path) return none('looks at one value of the body, which a Response Assertion cannot');
        if (c.ignoreCase) return none('ignores case, which a substring assertion cannot');
        const list = (Array.isArray(c.expected) ? c.expected : [c.expected]).map((e) => (typeof e === 'object' && e !== null ? JSON.stringify(e) : String(e ?? '')));
        // 16: substring; 4: not; 32: any of them
        return [
          responseAssertion(
            name === type ? (type === 'contains' ? 'Contains' : 'Does not contain') : name,
            'response_data',
            16 | (type === 'not-contains' ? 4 : 0) | (type === 'contains' && c.any && list.length > 1 ? 32 : 0),
            list.map((p) => v(p, step)),
          ),
        ];
      }
      case 'regex':
      case 'matches':
      case 'not-regex': {
        if (path) return none('looks at one value of the body, which a Response Assertion cannot');
        const pattern = String(c.pattern ?? c.expected ?? '');
        const flags = String(c.flags ?? '').replace(/[gy]/g, '');
        // 2: contains (a pattern found anywhere)
        return [responseAssertion(name === type ? 'Matches' : name, 'response_data', 2 | (type === 'not-regex' ? 4 : 0), [`${flags ? `(?${flags})` : ''}${pattern}`])];
      }
      case 'equals':
      case 'exact-match':
      case 'json-path':
      case 'not-equals':
        if (path?.startsWith('$'))
          return [
            jsonAssertion(name === type ? `${path} ${type === 'not-equals' ? 'is not' : 'is'} ${typeof c.expected === 'object' ? JSON.stringify(c.expected) : String(c.expected)}` : name, path, {
              expected: c.expected ?? null,
              invert: type === 'not-equals',
            }),
          ];
        if (!path && typeof c.expected === 'string') return [responseAssertion(name === type ? 'Body equals' : name, 'response_data', 8 | (type === 'not-equals' ? 4 : 0), [v(c.expected, step)])];
        return none('compares something a JSON Assertion cannot');
      case 'exists':
      case 'not-exists':
        if (path?.startsWith('$')) return [jsonAssertion(name === type ? `${path} ${type === 'exists' ? 'exists' : 'does not exist'}` : name, path, { invert: type === 'not-exists' })];
        return none('needs a JSONPath');
      case 'latency':
      case 'response-time': {
        const max = Number(c.max ?? c.expected);
        if (!(max > 0) || c.min !== undefined) return none('has no most time in ms (a Duration Assertion has only that)');
        summary.assertions++;
        return [{ el: el('DurationAssertion', 'DurationAssertionGui', name === type ? `Within ${max} ms` : name, [sp('DurationAssertion.duration', String(max))]) }];
      }
      case 'header': {
        const header = String(c.header ?? c.name ?? c.path ?? '');
        if (!header) return none('names no header');
        const expected = c.expected === undefined ? '' : `.*${reEscape(String(c.expected))}`;
        return [responseAssertion(`Header ${header}`, 'response_headers', 2, [`(?im)^${reEscape(header)}:${expected}`])];
      }
      default:
        return none('has no JMeter assertion');
    }
  };

  /** An `extract:` entry as a post-processor. */
  const extractor = (variable: string, spec: string | ExtractSpec, step: string): T[] => {
    const s: ExtractSpec = typeof spec === 'string' ? { jsonpath: spec } : (spec ?? {});
    const none = (what: string): T[] => {
      note(`"${step}": extract ${variable} (${what}) has no JMeter extractor here; add one (a JSR223 PostProcessor can set vars.put("${variable}", …)).`);
      return [];
    };
    produced.add(variable);
    const fallback = s.default === undefined || s.default === null ? '' : typeof s.default === 'object' ? JSON.stringify(s.default) : String(s.default);
    // which match: JMeter counts from 1 too; 0 is one at random, -1 all of them (as name_1, name_2 …)
    const match = s.match === 'all' ? -1 : s.match === 'random' ? 0 : Number(s.match ?? 1);
    if (s.match === 'all') note(`"${step}": extract ${variable} takes every match: in JMeter they are ${variable}_1, ${variable}_2 … (${variable}_matchNr is how many), not one list.`);
    const from = s.header !== undefined ? 'headers' : (s.from ?? 'body');
    const field = from === 'headers' ? 'true' : from === 'url' ? 'URL' : from === 'status' ? 'code' : 'false';
    const regexExtractor = (regex: string, group: number): T[] => {
      summary.extractors++;
      return [
        {
          el: el('RegexExtractor', 'RegexExtractorGui', `Extract ${variable}`, [
            sp('RegexExtractor.useHeaders', field),
            sp('RegexExtractor.refname', variable),
            sp('RegexExtractor.regex', regex),
            sp('RegexExtractor.template', `$${group}$`),
            sp('RegexExtractor.default', fallback),
            sp('RegexExtractor.match_number', String(match)),
          ]),
        },
      ];
    };
    if (s.cookie !== undefined) return none(`the cookie ${s.cookie}: with CookieManager.save.cookies=true JMeter has it as COOKIE_${s.cookie}`);
    if (s.jsonpath !== undefined) {
      if (from !== 'body') return none('a JSONPath outside the body');
      summary.extractors++;
      return [
        {
          el: el('JSONPostProcessor', 'JSONPostProcessorGui', `Extract ${variable}`, [
            sp('JSONPostProcessor.referenceNames', variable),
            sp('JSONPostProcessor.jsonPathExprs', v(s.jsonpath, step)),
            sp('JSONPostProcessor.match_numbers', String(match)),
            sp('JSONPostProcessor.defaultValues', fallback),
          ]),
        },
      ];
    }
    if (s.regex !== undefined) {
      if (typeof s.group === 'string' && !/^\d+$/.test(s.group)) return none(`a named group (${s.group}): JMeter's patterns count groups`);
      if (/\(\?<[^=!]/.test(s.regex)) note(`"${step}": the pattern of extract ${variable} has a named group, which JMeter's default pattern engine does not read: number the groups.`);
      return regexExtractor(s.regex, s.group !== undefined ? Number(s.group) : /\((?!\?)/.test(s.regex.replace(/\\./g, '')) ? 1 : 0);
    }
    if (s.between !== undefined) {
      summary.extractors++;
      return [
        {
          el: el('BoundaryExtractor', 'BoundaryExtractorGui', `Extract ${variable}`, [
            sp('BoundaryExtractor.useHeaders', field),
            sp('BoundaryExtractor.refname', variable),
            sp('BoundaryExtractor.lboundary', s.between[0]),
            sp('BoundaryExtractor.rboundary', s.between[1]),
            sp('BoundaryExtractor.default', fallback),
            sp('BoundaryExtractor.match_number', String(match)),
          ]),
        },
      ];
    }
    if (s.css !== undefined) {
      summary.extractors++;
      return [
        {
          el: el('HtmlExtractor', 'HtmlExtractorGui', `Extract ${variable}`, [
            sp('HtmlExtractor.refname', variable),
            sp('HtmlExtractor.expr', s.css),
            sp('HtmlExtractor.attribute', s.attr ?? ''),
            sp('HtmlExtractor.default', fallback),
            sp('HtmlExtractor.match_number', String(match)),
            sp('HtmlExtractor.extractor_impl', ''),
          ]),
        },
      ];
    }
    if (s.header !== undefined) return regexExtractor(`(?i)${reEscape(s.header)}:\\s*([^\\r\\n]*)`, 1);
    if (from === 'status') return regexExtractor('(\\d+)', 1);
    if (from === 'url') return regexExtractor('(.+)', 1);
    return none(s.jmespath !== undefined ? 'JMESPath' : s.xpath !== undefined ? 'XPath' : 'nothing JMeter reads');
  };

  /** A request's authorization as a header, a query value or an Authorization Manager. */
  const auth = (a: AuthConfig | undefined, step: string, headers: Array<[string, string]>, query: Array<[string, string]>): T[] => {
    if (!a || a.type === 'none' || a.type === 'inherit') return [];
    if (a.type === 'bearer') headers.push(['Authorization', `${a.prefix ?? 'Bearer'} ${secret(a.token, 'token', `The bearer token of "${step}"`)}`]);
    else if (a.type === 'apiKey') {
      // (the query is plan text still: it is made JMeter's with the rest of the address)
      const value = secretText(a.value, camel(a.key) || 'apiKey', `The API key of "${step}"`);
      if (a.in === 'query') query.push([a.key, value]);
      else headers.push([v(a.key, step), v(value, step)]);
    } else if (a.type === 'basic') {
      return [
        {
          el: el('AuthManager', 'AuthPanel', 'HTTP Authorization Manager', [
            coll('AuthManager.auth_list', [
              {
                tag: 'elementProp',
                attrs: { name: '', elementType: 'Authorization' },
                kids: [
                  sp('Authorization.url', ''),
                  sp('Authorization.username', v(a.username, step)),
                  sp('Authorization.password', secret(a.password, 'password', `The password of "${step}"`)),
                  sp('Authorization.domain', ''),
                  sp('Authorization.realm', ''),
                ],
              },
            ]),
            bp('AuthManager.controlledByThreadGroup', false),
          ]),
        },
      ];
    } else note(`"${step}": its authorization (${a.type}) is worked out when the request is sent, which JMeter does not do: get the token in a request of the plan and send it in a header.`);
    return [];
  };

  /** An HTTP request as a sampler with its headers, timers, extractors and assertions under it. */
  const sampler = (s: JmxRequestStep, before: JmxDelayStep[]): T => {
    summary.samplers++;
    const r = s.request;
    const where = s.name;
    const method = (r.method || 'GET').toUpperCase();
    const at = address(r, where);
    const headers: Array<[string, string]> = [];
    for (const h of on(r.headers)) {
      const literal = SECRET_HEADER.test(h.key) && !String(h.value ?? '').includes('{{') && !!h.value;
      if (!literal) headers.push([v(h.key, where), v(h.value, where)]);
      else {
        // a scheme before the credential stays (Bearer, Basic)
        const m = /^(Bearer|Basic|Token)\s+(.+)$/i.exec(String(h.value));
        const value = secret(m ? m[2]! : String(h.value), camel(h.key), `The ${h.key} header of "${where}"`);
        headers.push([h.key, m ? `${m[1]} ${value}` : value]);
      }
    }
    const cookies = on(r.cookies);
    if (cookies.length) headers.push(['Cookie', cookies.map((c) => `${v(c.key, where)}=${secret(String(c.value ?? ''), camel(c.key), `The cookie ${c.key} of "${where}"`)}`).join('; ')]);
    const under: T[] = auth(r.auth, where, headers, at.query);

    const body: BodyConfig | undefined = r.body && r.body.type !== 'none' ? r.body : undefined;
    const args: X[] = [];
    const files: X[] = [];
    /** The value of a form field: one named like a credential (password, client_secret …) is one. */
    const field = (f: KeyValue): string => (SECRET_FIELD.test(String(f.key)) ? secret(String(f.value ?? ''), camel(String(f.key)), `The field ${f.key} of "${where}"`) : v(f.value, where));
    let raw = false;
    let multipart = false;
    if (body && 'content' in body) {
      raw = true;
      args.push(argument('', v(body.content, where), false));
      if (!headers.some(([k]) => k.toLowerCase() === 'content-type')) headers.push(['Content-Type', CONTENT_TYPES[body.type] ?? 'text/plain']);
    } else if (body?.type === 'form-urlencoded') {
      for (const f of on(body.fields)) args.push(argument(v(f.key, where), field(f), true));
    } else if (body?.type === 'multipart') {
      multipart = true;
      for (const f of on(body.fields)) {
        if (f.kind === 'file')
          files.push({
            tag: 'elementProp',
            attrs: { name: v(f.value, where), elementType: 'HTTPFileArg' },
            kids: [sp('File.path', v(f.value, where)), sp('File.paramname', v(f.key, where)), sp('File.mimetype', f.contentType ?? '')],
          });
        else args.push(argument(v(f.key, where), field(f), false));
      }
      if (files.length) note(`"${where}" uploads ${files.length === 1 ? 'a file' : 'files'}: the path is read on the machine that runs JMeter (relative to the .jmx file).`);
    } else if (body?.type === 'binary') {
      files.push({
        tag: 'elementProp',
        attrs: { name: v(body.filePath, where), elementType: 'HTTPFileArg' },
        kids: [sp('File.path', v(body.filePath, where)), sp('File.paramname', ''), sp('File.mimetype', body.contentType ?? 'application/octet-stream')],
      });
      note(`"${where}" sends a file as its body: the path is read on the machine that runs JMeter (relative to the .jmx file).`);
    }
    // the query: arguments of a request with no body; else in the path, since the arguments are the body there
    let path = v(at.path, where);
    if (at.query.length) {
      if (!body && !BODY_METHODS.has(method)) for (const [k, value] of at.query) args.push(argument(v(k, where), v(value, where), true));
      else path += `${path.includes('?') ? '&' : '?'}${at.query.map(([k, value]) => `${v(encode(k), where)}=${v(encode(value), where)}`).join('&')}`;
    }

    const st = r.settings ?? {};
    for (const [key, what] of [
      ['insecure', 'skips the certificate check: JMeter trusts every certificate already'],
      ['proxy', 'goes through a proxy: set it in the sampler (Advanced) or with -H and -P'],
      ['socketPath', 'connects to a unix socket, which JMeter cannot'],
      ['clientCert', 'has a client certificate: give JMeter a keystore (javax.net.ssl.keyStore)'],
    ] as const)
      if ((st as Record<string, unknown>)[key]) note(`"${where}" ${what}.`);

    const props: X[] = [
      ...(s.description ? [sp('TestPlan.comments', s.description)] : []),
      ...(raw ? [bp('HTTPSampler.postBodyRaw', true)] : []),
      {
        tag: 'elementProp',
        attrs: {
          name: 'HTTPsampler.Arguments',
          elementType: 'Arguments',
          ...(raw ? {} : { guiclass: 'HTTPArgumentsPanel', testclass: 'Arguments', testname: 'User Defined Variables', enabled: 'true' }),
        },
        kids: [coll('Arguments.arguments', args)],
      },
      ...(files.length ? [{ tag: 'elementProp', attrs: { name: 'HTTPsampler.Files', elementType: 'HTTPFileArgs' }, kids: [coll('HTTPFileArgs.files', files)] }] : []),
      sp('HTTPSampler.domain', v(at.domain, where)),
      sp('HTTPSampler.port', v(at.port, where)),
      sp('HTTPSampler.protocol', at.protocol),
      sp('HTTPSampler.contentEncoding', raw || args.length ? 'UTF-8' : ''),
      sp('HTTPSampler.path', path),
      sp('HTTPSampler.method', method),
      bp('HTTPSampler.follow_redirects', st.followRedirects !== false),
      bp('HTTPSampler.auto_redirects', false),
      bp('HTTPSampler.use_keepalive', true),
      bp('HTTPSampler.DO_MULTIPART_POST', multipart),
      sp('HTTPSampler.connect_timeout', st.timeoutMs ? String(st.timeoutMs) : ''),
      sp('HTTPSampler.response_timeout', st.timeoutMs ? String(st.timeoutMs) : ''),
    ];
    if (headers.length) under.unshift(headerManager(headers));
    for (const d of before) under.push(timerOf(d.delayMs, d.name || 'Think time'));
    for (const [name, spec] of Object.entries(s.extract ?? {})) under.push(...extractor(name, spec, where));
    for (const c of s.assertions ?? []) under.push(...check(c, where));
    for (const n of s.notes ?? []) note(n);
    return { el: el('HTTPSamplerProxy', 'HttpTestSampleGui', s.name, props, !s.skip), kids: under };
  };

  /** The steps of a scenario: samplers in order, in their transaction and once-only controllers. */
  const stepsOf = (sc: JmxScenario): { items: T[]; samplers: number } => {
    const items: T[] = [];
    let waiting: JmxDelayStep[] = [];
    let open: { name: string; kids: T[] } | undefined;
    let samplers = 0;
    const close = () => {
      if (open)
        items.push({
          el: el('TransactionController', 'TransactionControllerGui', open.name, [bp('TransactionController.includeTimers', false), bp('TransactionController.parent', false)]),
          kids: open.kids,
        });
      open = undefined;
    };
    for (const step of sc.steps ?? []) {
      if ('unsupported' in step) {
        note(step.unsupported);
        continue;
      }
      if ('delayMs' in step) {
        if (step.delayMs > 0) waiting.push(step);
        continue;
      }
      samplers++;
      let node = sampler(step, waiting);
      waiting = [];
      if (step.once) node = { el: el('OnceOnlyController', 'OnceOnlyControllerGui', `Once: ${step.name}`, []), kids: [node] };
      if (step.transaction !== open?.name) close();
      if (step.transaction) (open ??= { name: step.transaction, kids: [] }).kids.push(node);
      else items.push(node);
    }
    close();
    // a pause after the last request
    for (const d of waiting) items.push(pause(d.delayMs, d.name || 'Think time'));
    return { items, samplers };
  };

  /* ---- thread groups */
  const scenarios = plan.scenarios;
  const order = plan.order === 'sequence' && scenarios.length > 1 ? 'sequence' : 'together';
  const totalWeight = scenarios.reduce((n, s) => n + (s.weight && s.weight > 0 ? s.weight : 1), 0);
  const stages: LoadStage[] | undefined = load.stages?.length ? load.stages : undefined;
  const arrivals = load.model === 'arrivals' && !!stages;
  const totalSec = stages ? stages.reduce((n, s) => n + s.durationSec, 0) : Math.max(0, load.durationSec ?? 0);
  const peak = stages ? Math.max(...stages.map((s) => s.target)) : Math.max(1, load.virtualUsers ?? 1);
  const think: ThinkTime | undefined = load.think ?? (load.thinkTimeMs && load.thinkTimeMs > 0 ? load.thinkTimeMs : undefined);

  const groups: T[] = scenarios.map((sc) => {
    summary.threadGroups++;
    const share = (sc.weight && sc.weight > 0 ? sc.weight : 1) / totalWeight;
    const approximated: string[] = [];
    const approx = (text: string) => {
      approximated.push(text);
      note(`"${sc.name}": ${text}`);
    };
    const { items, samplers } = stepsOf(sc);
    if (!samplers) note(`"${sc.name}" has no HTTP request: its thread group is empty.`);
    let users: number;
    let ramp = 0;
    const timers: T[] = [];
    if (arrivals) {
      const rate = peak * (order === 'together' ? share : 1);
      users = Math.max(1, Math.ceil(load.maxUsers ?? rate * 10));
      timers.push(throughput(rate * 60 * Math.max(1, samplers), 'Arrival rate'));
      approx(
        `the arrivals model (${formatStages(stages!)} iterations a second) has no equal in a Thread Group, whose threads wait for each answer. It is ${users} threads held to the peak rate, ${num(rate)} iterations a second (${num(rate * 60 * Math.max(1, samplers))} samples a minute), by a Constant Throughput Timer; the stages are not carried. For an open model use JMeter's Open Model Thread Group (5.5 and later).`,
      );
    } else if (stages) {
      users = Math.max(1, Math.round(peak * (order === 'together' ? share : 1)));
      // the ramp-up is the time until the plan first has its most users
      let t = 0;
      for (const s of stages) {
        if (s.target === peak) {
          ramp = s.mode === 'step' ? t : t + s.durationSec;
          break;
        }
        t += s.durationSec;
      }
      if (stages.length > 1 || stages[0]!.mode === 'step')
        approx(`the stages (${formatStages(stages)}) are one ramp to ${users} users in ${num(ramp)} s, then held to the end: a Thread Group has no stages (the Ultimate Thread Group plugin has).`);
    } else {
      users = Math.max(1, Math.round(Math.max(1, load.virtualUsers ?? 1) * (order === 'together' ? share : 1)));
      ramp = Math.max(0, load.rampUpSec ?? 0);
    }
    const duration = Math.max(0, order === 'sequence' ? totalSec * share : totalSec);
    if (!arrivals) {
      const rate = load.requestsPerSecond ?? (load.rateStages?.length ? Math.max(...load.rateStages.map((s) => s.target)) : 0);
      if (rate > 0) timers.push(throughput(rate * 60 * (order === 'together' ? share : 1), 'Request rate'));
      if (load.rateStages?.length)
        approx(`the request rate over time (${formatStages(load.rateStages)}) is its highest rate, ${num(rate)} a second, for the whole test: a Constant Throughput Timer has one rate.`);
    }
    if (think !== undefined && samplers) {
      // under the thread group a timer runs before every sampler: with one request that is the pause between iterations
      if (samplers === 1) timers.push(timerOf(think, 'Think time'));
      else items.push(pause(think, 'Think time'));
    }
    const feed = load.feed;
    const config: T[] = [];
    if (feed?.file) {
      for (const c of feed.columns ?? []) produced.add(c);
      config.push({
        el: el('CSVDataSet', 'TestBeanGUI', 'CSV Data Set Config', [
          sp('filename', feed.file),
          sp('fileEncoding', 'UTF-8'),
          sp('variableNames', (feed.columns ?? []).join(',')),
          bp('ignoreFirstLine', false),
          sp('delimiter', feed.delimiter ?? ','),
          bp('quotedData', true),
          bp('recycle', feed.atEnd !== 'stop'),
          bp('stopThread', feed.atEnd === 'stop'),
          sp('shareMode', 'shareMode.all'),
        ]),
      });
      if (!/\.csv$/i.test(feed.file)) note(`The data feed ${feed.file} is not a CSV file: JMeter's CSV Data Set reads only lines of separated values. Save the rows as CSV.`);
      if (!feed.columns?.length) note(`The CSV Data Set reads the variable names from the first line of ${feed.file}: the variables of its columns are set there, not in the plan.`);
      if (feed.order === 'random') note('The data feed is read in order: a CSV Data Set has no random order (the Random CSV Data Set plugin has).');
      if (feed.per === 'user') note('The data feed gives a row for each iteration: a CSV Data Set has no "one row for each user for the whole test".');
    }
    const loops = load.iterationsPerUser && load.iterationsPerUser > 0 ? Math.round(load.iterationsPerUser) : -1;
    const comments = approximated.length ? `Exported from TestPion. Approximated: ${approximated.join(' ')}` : '';
    return {
      el: el('ThreadGroup', 'ThreadGroupGui', sc.name || 'Scenario', [
        ...(comments ? [sp('TestPlan.comments', comments)] : []),
        sp('ThreadGroup.on_sample_error', ON_ERROR[load.onError ?? 'continue'] ?? 'continue'),
        {
          tag: 'elementProp',
          attrs: { name: 'ThreadGroup.main_controller', elementType: 'LoopController', guiclass: 'LoopControlPanel', testclass: 'LoopController', testname: 'Loop Controller', enabled: 'true' },
          kids: [bp('LoopController.continue_forever', false), ip('LoopController.loops', loops)],
        },
        sp('ThreadGroup.num_threads', String(users)),
        sp('ThreadGroup.ramp_time', num(Math.min(ramp, duration || ramp))),
        bp('ThreadGroup.scheduler', duration > 0),
        sp('ThreadGroup.duration', duration > 0 ? num(duration) : ''),
        sp('ThreadGroup.delay', load.startDelaySec ? num(load.startDelaySec) : ''),
        bp('ThreadGroup.same_user_on_next_iteration', !load.freshUsers),
      ]),
      kids: [...config, ...timers, ...items],
    };
  });

  // what the whole test has and a Thread Group has not
  if (load.rampDownSec) note(`The ramp-down of ${num(load.rampDownSec)} s is not carried: the threads of a Thread Group stop together at the end.`);
  if (load.pacingMs) note(`The pacing of ${num(load.pacingMs)} ms (each iteration takes at least that long) has no JMeter element: a Constant Throughput Timer per thread comes nearest.`);
  if (load.maxIterations) note(`The limit of ${load.maxIterations} iterations in all is not carried: a Thread Group counts loops for each thread.`);
  if (load.abortOn?.length)
    note(`The rules that stop the test (${load.abortOn.join('; ')}) are not carried: JMeter has no thresholds in a plan (the AutoStop plugin, or a check of the results after the run).`);
  if (load.feed && !load.feed.file) note('The data feed has no file name: add a CSV Data Set Config with the file of its rows.');
  if (scenarios.length > 1 && order === 'together' && !arrivals)
    note(
      `The users are shared out by weight: ${scenarios.map((s, i) => `${s.name} ${((groups[i]!.el.kids ?? []).find((k) => k.attrs?.name === 'ThreadGroup.num_threads') ?? { text: '' }).text ?? ''}`).join(', ')} threads (rounded, one at least).`,
    );

  /* ---- variables */
  const defined: X[] = [];
  const argumentOf = (name: string, value: string): X => ({
    tag: 'elementProp',
    attrs: { name, elementType: 'Argument' },
    kids: [sp('Argument.name', name), sp('Argument.value', value), sp('Argument.metadata', '=')],
  });
  const unset: string[] = [];
  const done = new Set<string>();
  // (a variable's value may name other variables: they are defined too)
  for (let pass = 0; pass < 5; pass++) {
    const todo = [...used, ...toSet].filter((n) => !done.has(n) && !produced.has(n));
    if (!todo.length) break;
    for (const name of todo) {
      done.add(name);
      const value = known[name];
      const hidden = toSet.has(name) || secretNames.has(name) || (!opts.includeSecrets && SECRET_NAME.test(name) && typeof value === 'string' && value !== '' && !value.includes('{{'));
      if (typeof value === 'string' && !hidden) defined.push(argumentOf(name, v(value, `the variable ${name}`)));
      else {
        // a JMeter property with the same name: jmeter -Jname=value
        defined.push(argumentOf(name, `\${__P(${name},)}`));
        if (!toSet.has(name)) unset.push(name);
      }
      summary.variables.push(name);
    }
  }
  if (unset.length)
    note(
      `Set ${unset.map((n) => `${n}`).join(', ')} when you run the plan (jmeter -J${unset[0]}=… ), or in User Defined Variables: ${unset.length === 1 ? 'its value is' : 'their values are'} not in the file.`,
    );

  /* ---- the plan */
  const planEl = el('TestPlan', 'TestPlanGui', plan.name?.trim() || 'TestPion load plan', [
    sp('TestPlan.comments', plan.description ?? ''),
    bp('TestPlan.functional_mode', false),
    bp('TestPlan.tearDown_on_shutdown', true),
    bp('TestPlan.serialize_threadgroups', order === 'sequence'),
    {
      tag: 'elementProp',
      attrs: { name: 'TestPlan.user_defined_variables', elementType: 'Arguments', guiclass: 'ArgumentsPanel', testclass: 'Arguments', testname: 'User Defined Variables', enabled: 'true' },
      kids: [coll('Arguments.arguments', defined)],
    },
  ]);
  // every user keeps its cookies, as a virtual user does here
  const cookies: T = {
    el: el('CookieManager', 'CookiePanel', 'HTTP Cookie Manager', [
      coll('CookieManager.cookies', []),
      bp('CookieManager.clearEachIteration', !!load.freshUsers),
      bp('CookieManager.controlledByThreadGroup', false),
    ]),
  };
  const root: X = { tag: 'jmeterTestPlan', attrs: { version: '1.2', properties: '5.0', jmeter: opts.jmeterVersion ?? '5.6.3' }, kids: [hashTree([{ el: planEl, kids: [cookies, ...groups] }])] };

  let invalid = 0;
  const clean = (s: string): string => s.replace(INVALID_XML, () => (invalid++, ''));
  const out = ['<?xml version="1.0" encoding="UTF-8"?>'];
  write(root, 0, out, clean);
  if (invalid) notes.push(`${invalid} ${invalid === 1 ? 'character that XML cannot hold was' : 'characters that XML cannot hold were'} left out (control characters in a body or a header).`);
  return { xml: `${out.join('\n')}\n`, notes, summary };
}

/* ------------------------------------------------------------------ from a flow, from a load test */

const STEP_KEYS: Array<[string, string]> = [
  ['if', 'runs only when a condition holds (an If Controller)'],
  ['when', 'is a branch of a condition (an If Controller)'],
  ['repeat', 'runs several times (a Loop Controller)'],
  ['forEach', 'runs once per row (a ForEach Controller or a CSV Data Set)'],
  ['until', 'is polled until a condition holds (a While Controller)'],
  ['retries', 'is tried again when it fails (JMeter has no retry: a While Controller)'],
  ['parallel', 'runs at the same time as other steps (the Parallel Controller plugin)'],
  ['finally', 'is a clean-up step (a tearDown Thread Group)'],
  ['preRequestScript', 'has a pre-request script (a JSR223 PreProcessor, in Groovy)'],
  ['testScript', 'has a test script (a JSR223 PostProcessor or Assertion, in Groovy)'],
  ['evaluators', 'has evaluators'],
  ['resources', 'loads what the page embeds (tick "Retrieve All Embedded Resources" in the sampler)'],
];

/** The steps of a flow (as the loader reads them) as steps of a JMeter scenario; what has no place there is named. */
export function jmxStepsOfTests(tests: TestCase[]): JmxStep[] {
  return tests.map((test): JmxStep => {
    const t = test as unknown as Record<string, unknown> & { name?: string; type?: string };
    const name = String(t.name ?? t.id ?? 'step');
    if (t.type === 'delay') {
      const ms = t.ms === undefined || t.ms === null || t.ms === '' ? 0 : Number(t.ms);
      // (a pause that is not a number, {{think}} say, is named: nothing is left out without a note)
      if (!Number.isFinite(ms)) return { unsupported: `"${name}" pauses for ${String(t.ms)}, which is not a number of ms: the pause is not in the JMeter plan. Add a timer for it.` };
      return { delayMs: ms, name };
    }
    let request: HttpRequestSpec | undefined;
    const pairs = (h: unknown): KeyValue[] =>
      Array.isArray(h) ? (h as KeyValue[]) : h && typeof h === 'object' ? Object.entries(h as Record<string, unknown>).map(([key, value]) => ({ key, value: String(value ?? '') })) : [];
    if (t.type === 'http' || (!t.type && (t.request || t.url))) {
      const r = (t.request ?? t) as Record<string, unknown>;
      const b = r.body ?? (r.json !== undefined ? { type: 'json', content: typeof r.json === 'string' ? r.json : JSON.stringify(r.json, null, 2) } : undefined);
      const body =
        b === undefined || b === null
          ? undefined
          : typeof b === 'string'
            ? { type: /^\s*[{[]/.test(b) ? 'json' : 'text', content: b }
            : typeof (b as { type?: unknown }).type === 'string' && ('content' in (b as object) || 'fields' in (b as object) || 'filePath' in (b as object) || (b as { type: string }).type === 'none')
              ? b
              : { type: 'json', content: JSON.stringify(b, null, 2) };
      request = {
        method: String(r.method ?? 'GET'),
        url: String(r.url ?? ''),
        headers: pairs(r.headers),
        params: pairs(r.params),
        ...(Array.isArray(r.pathVariables) ? { pathVariables: r.pathVariables as KeyValue[] } : {}),
        ...(r.cookies ? { cookies: pairs(r.cookies) } : {}),
        ...(r.auth ? { auth: r.auth as AuthConfig } : {}),
        ...(body ? { body: body as BodyConfig } : {}),
        ...(r.settings ? { settings: r.settings as HttpRequestSpec['settings'] } : {}),
      };
    } else if (t.type === 'graphql') {
      // a GraphQL call is a POST of its query
      const variables = typeof t.graphqlVariables === 'string' ? t.graphqlVariables : JSON.stringify(t.graphqlVariables ?? {});
      const content = `{"query":${JSON.stringify(String(t.query ?? ''))}${t.operationName ? `,"operationName":${JSON.stringify(String(t.operationName))}` : ''},"variables":${variables.trim() || '{}'}}`;
      request = { method: 'POST', url: String(t.endpoint ?? ''), headers: pairs(t.headers), ...(t.auth ? { auth: t.auth as AuthConfig } : {}), body: { type: 'json', content } };
    }
    if (!request) return { unsupported: `"${name}" (${String(t.type ?? 'step')}) is not an HTTP request: it is not in the JMeter plan.` };
    const load = (t.load ?? {}) as Record<string, unknown>;
    const notes: string[] = [];
    for (const [key, what] of STEP_KEYS) {
      const value = t[key];
      if (value === undefined || value === null || value === false || value === '' || (Array.isArray(value) && !value.length) || (key === 'retries' && !value)) continue;
      notes.push(`"${name}" ${what}: that is not carried.`);
    }
    for (const key of ['share', 'oneOf', 'inTurn', 'lock', 'rate', 'together'])
      if (load[key] !== undefined)
        notes.push(
          `"${name}" has load.${key}, which is not carried${key === 'share' || key === 'oneOf' ? ' (a Throughput Controller or a Random Controller does the same)' : key === 'lock' ? ' (a Critical Section Controller does the same)' : key === 'together' ? ' (a Synchronizing Timer does the same)' : ''}.`,
        );
    return {
      name,
      request,
      ...(typeof t.description === 'string' && t.description ? { description: t.description } : {}),
      ...(Array.isArray(t.assertions) && t.assertions.length ? { assertions: t.assertions as CheckConfig[] } : {}),
      ...(t.extract && typeof t.extract === 'object' ? { extract: t.extract as Record<string, string | ExtractSpec> } : {}),
      ...(typeof load.transaction === 'string' ? { transaction: load.transaction } : {}),
      ...(load.once ? { once: true } : {}),
      ...(t.skip ? { skip: true } : {}),
      ...(notes.length ? { notes } : {}),
    };
  });
}

/**
 * A load test as the engine has it (`LoadTestConfig`) as a plan to export. A flow target needs the steps of its flow
 * files (`flows`, in the order of the target's scenarios); a data feed needs the name of its CSV file (`feedFile`).
 */
export function jmxPlanOf(
  cfg: LoadTestConfig,
  o: {
    name?: string;
    description?: string;
    variables?: Record<string, string>;
    secretVariables?: string[];
    flows?: Array<{ name?: string; weight?: number; tests: TestCase[] }>;
    feedFile?: string;
    feedColumns?: string[];
  } = {},
): JmxPlan {
  const t = cfg.target;
  let scenarios: JmxScenario[];
  let order: JmxPlan['order'];
  if (t.kind === 'http')
    scenarios = [{ name: o.name ?? 'Request', steps: [{ name: `${t.request.method} ${t.request.url.replace(/^\{\{[^}]+\}\}/, '').replace(/[?#].*$/, '') || '/'}`, request: t.request }] }];
  else if (t.kind === 'sequence') scenarios = [{ name: t.name ?? o.name ?? 'Requests', steps: t.requests.map((r) => ({ name: r.name, request: r.request })) }];
  else if (t.kind === 'flow') {
    if (!o.flows?.length)
      throw new ApsError('ValidationError', 'To export a flow under load, give the steps of its flow file', {
        suggestions: ["Read the flow file (and each scenario's file) and pass their steps as flows: [{ name, tests }]."],
      });
    const refs = t.scenarios?.length ? t.scenarios : [{ file: t.file, name: t.name }];
    scenarios = o.flows.map((f, i) => ({
      name: f.name ?? refs[i]?.name ?? refs[i]?.file?.replace(/^.*[\\/]/, '').replace(/\.(ya?ml|json)$/i, '') ?? `Scenario ${i + 1}`,
      weight: f.weight ?? refs[i]?.weight ?? 1,
      steps: jmxStepsOfTests(f.tests),
    }));
    order = t.order;
  } else throw new ApsError('ValidationError', `A ${t.kind === 'llm' ? 'model' : 'gRPC'} load test has no JMeter form: only HTTP requests, collections and flows are exported`);
  const load: JmxLoad = {};
  for (const k of [
    'virtualUsers',
    'durationSec',
    'rampUpSec',
    'rampDownSec',
    'requestsPerSecond',
    'rateStages',
    'thinkTimeMs',
    'stages',
    'model',
    'maxUsers',
    'think',
    'pacingMs',
    'iterationsPerUser',
    'maxIterations',
    'startDelaySec',
    'freshUsers',
    'onError',
    'abortOn',
  ] as const)
    if (cfg[k] !== undefined) (load as Record<string, unknown>)[k] = cfg[k];
  if (cfg.feed)
    load.feed = {
      file: o.feedFile ?? '',
      ...(o.feedColumns?.length ? { columns: o.feedColumns } : {}),
      ...(cfg.feed.per ? { per: cfg.feed.per } : {}),
      ...(cfg.feed.order ? { order: cfg.feed.order } : {}),
      ...(cfg.feed.atEnd ? { atEnd: cfg.feed.atEnd } : {}),
    };
  return {
    ...(o.name ? { name: o.name } : {}),
    ...(o.description ? { description: o.description } : {}),
    load,
    ...(order ? { order } : {}),
    scenarios,
    ...(o.variables ? { variables: o.variables } : {}),
    ...(o.secretVariables ? { secretVariables: o.secretVariables } : {}),
  };
}
