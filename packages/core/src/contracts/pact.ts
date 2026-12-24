import type { CheckConfig, CheckResult, TestCase } from '../model/types.js';
import { ApsError } from '../errors.js';
import { registerCheck, type CheckContext } from '../eval/check-registry.js';
import { matchBody, matchHeaders, normalizeRules, type PactRules } from './pact-match.js';

/**
 * Consumer-driven contracts: a Pact file (what a consumer expects of a provider, written by its own tests) is a test file. Every
 * interaction is a step: its request goes to `{{baseUrl}}`, the answer must hold what the consumer reads. No broker: the
 * file is in git, beside the tests.
 *
 *   pactStateUrl      the provider's address for states ("order 10 exists"): asked before an interaction that has one
 *   pactAuthorization an Authorization header for the provider, in place of the example's
 */
type Any = Record<string, any>;

export const isPact = (data: unknown): boolean => {
  const d = data as Any | undefined;
  return !!d && typeof d === 'object' && typeof d.consumer?.name === 'string' && typeof d.provider?.name === 'string' && (Array.isArray(d.interactions) || Array.isArray(d.messages));
};

const isObject = (v: unknown): v is Any => !!v && typeof v === 'object' && !Array.isArray(v);

/** Header values are text (specification 1–3) or a list (4). */
const headersOf = (h: unknown): Record<string, string> => (isObject(h) ? Object.fromEntries(Object.entries(h).map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : String(v ?? '')])) : {});

function queryOf(q: unknown): string {
  if (typeof q === 'string') return q;
  if (!isObject(q)) return '';
  return Object.entries(q)
    .flatMap(([k, v]) => (Array.isArray(v) ? v : [v]).map((x) => (x === null || x === undefined ? encodeURIComponent(k) : `${encodeURIComponent(k)}=${encodeURIComponent(String(x))}`)))
    .join('&');
}

/** A body of any specification: `undefined` = the file says nothing about it, `null` = there is none. */
function bodyOf(part: Any, v4: boolean): { value: unknown; binary?: boolean } | undefined {
  if (!('body' in part) || part.body === undefined) return undefined;
  if (!v4 || !isObject(part.body) || !('content' in part.body)) return { value: v4 && isObject(part.body) && !Object.keys(part.body).length ? null : part.body };
  const b = part.body;
  if (typeof b.content === 'string' && b.encoded && b.encoded !== 'JSON') {
    if (!/^base64$/i.test(String(b.encoded))) return { value: undefined, binary: true };
    const bytes = Buffer.from(b.content, 'base64');
    const text = bytes.toString('utf8');
    return Buffer.from(text, 'utf8').equals(bytes) ? { value: text } : { value: undefined, binary: true };
  }
  return { value: b.content };
}

/** The rules of a response by part. Specification 2 writes one flat map of paths; 3 and 4 a map per part. */
function rulesOf(raw: unknown): { body: PactRules; header: PactRules; status: PactRules } {
  if (!isObject(raw)) return { body: {}, header: {}, status: {} };
  const flat = Object.entries(raw).filter(([k]) => k.startsWith('$'));
  const pick = (re: RegExp, to: string) => Object.fromEntries(flat.filter(([k]) => re.test(k)).map(([k, v]) => [k.replace(re, to), v]));
  const header = { ...pick(/^\$\.headers?\.|^\$\.headers?(?=\[)/, ''), ...(raw.header ?? raw.headers ?? {}) } as Any;
  // a header's rule may be written per value ("Accept[0]") or as ['X-Id']
  const names = Object.fromEntries(Object.entries(header).map(([k, v]) => [k.replace(/^\$\.?/, '').replace(/^\['(.+)'\]$/, '$1').replace(/\[(?:\d+|\*)\]$/, ''), v]));
  const status = raw.status ? normalizeRules(isObject(raw.status) && Array.isArray(raw.status.matchers) ? { $: raw.status } : raw.status) : {};
  return { body: normalizeRules({ ...pick(/^\$\.body(?=$|\.|\[)/, '$'), ...(raw.body ?? {}) }), header: normalizeRules(names), status };
}

const CLASSES: Record<string, unknown> = { information: '1xx', info: '1xx', success: '2xx', redirect: '3xx', clientError: '4xx', serverError: '5xx', error: ['4xx', '5xx'], nonError: ['1xx', '2xx', '3xx'] };

function statusCheck(response: Any, rules: PactRules): CheckConfig[] {
  const m = Object.values(rules)[0]?.matchers[0];
  if (m?.match === 'statusCode') return [{ type: 'status', expected: Array.isArray(m.status) ? m.status : (CLASSES[String(m.status)] ?? response.status) } as CheckConfig];
  return response.status === undefined ? [] : [{ type: 'status', expected: Number(response.status) } as CheckConfig];
}

interface State {
  name: string;
  params?: Any;
}
const statesOf = (i: Any): State[] =>
  Array.isArray(i.providerStates)
    ? i.providerStates.map((s: Any) => ({ name: String(s.name ?? s), ...(isObject(s.params) ? { params: s.params } : {}) }))
    : typeof (i.providerState ?? i.provider_state) === 'string'
      ? [{ name: String(i.providerState ?? i.provider_state) }]
      : [];

/** Before the request: the provider is put in the interaction's states, and the caller's own authorization is used. */
const before = (consumer: string, states: State[]) => `const auth = tp.variables.get('pactAuthorization');
if (auth) tp.request.headers.upsert({ key: 'Authorization', value: String(auth) });
const states = ${JSON.stringify(states)};
const url = tp.variables.get('pactStateUrl');
if (states.length && !url) console.warn('The provider was not put in the state ' + states.map((s) => '"' + s.name + '"').join(', ') + ': set pactStateUrl to the address that does it.');
for (const s of url ? states : []) {
  const res = await tp.sendRequest({ url: String(url), method: 'POST', header: { 'Content-Type': 'application/json' }, body: { mode: 'raw', raw: JSON.stringify({ consumer: ${JSON.stringify(consumer)}, state: s.name, params: s.params ?? {}, action: 'setup' }) } });
  if (res.code >= 300) throw new Error('The provider could not be put in the state "' + s.name + '": ' + url + ' answered ' + res.code);
}`;

/** The steps of a Pact file. `normalize` makes a step of what a test file would hold (loader.ts). */
export function pactTests(pact: Any, file: string | undefined, normalize: (raw: Record<string, unknown>, file?: string, index?: number) => TestCase): TestCase[] {
  const version = String(pact.metadata?.pactSpecification?.version ?? pact.metadata?.['pact-specification']?.version ?? pact.metadata?.pactSpecificationVersion ?? '2');
  const v4 = version.startsWith('4');
  const taken = new Set<string>();
  const unique = (name: string) => {
    let n = name;
    for (let i = 2; taken.has(n.toLowerCase()); i++) n = `${name} (${i})`;
    taken.add(n.toLowerCase());
    return n;
  };
  const tags = ['pact'];
  const skipped = (i: Any, why: string, index: number) => normalize({ type: 'http', name: unique(`${i.description ?? 'interaction'} (${why})`), url: '{{baseUrl}}', skip: true, tags }, file, index);
  const all: Any[] = [...(pact.interactions ?? []), ...(pact.messages ?? []).map((m: Any) => ({ ...m, type: 'Asynchronous/Messages' }))];
  return all.map((i, index) => {
    if (i.type && i.type !== 'Synchronous/HTTP') return skipped(i, 'a message, not an HTTP call: not checked', index);
    if (!isObject(i.request) || !isObject(i.response)) throw new ApsError('ConfigurationError', `Interaction ${index + 1} ("${i.description ?? ''}") has no request or no response${file ? ` in ${file}` : ''}`);
    if (i.pending === true) return skipped(i, 'pending', index);
    const req = i.request;
    const res = i.response;
    const sent = bodyOf(req, v4);
    const expected = bodyOf(res, v4);
    if (sent?.binary) return skipped(i, 'its request body is a file: not checked', index);
    const states = statesOf(i);
    const headers = headersOf(req.headers);
    if (v4 && isObject(req.body) && req.body.contentType && !Object.keys(headers).some((h) => /^content-type$/i.test(h))) headers['Content-Type'] = String(req.body.contentType);
    const query = queryOf(req.query);
    const path = String(req.path ?? '/');
    const rules = rulesOf(res.matchingRules);
    const type = Object.entries(headers).find(([k]) => /^content-type$/i.test(k))?.[1] ?? '';
    const value = sent?.value;
    const body =
      value === undefined || value === null ? undefined : typeof value === 'string' && !/json/i.test(type) ? { type: /xml/i.test(type) ? 'xml' : 'text', content: value } : { type: 'json', content: typeof value === 'string' && !v4 && isJson(value) ? value : JSON.stringify(value) };
    return normalize(
      {
        type: 'http',
        name: unique(`${i.description ?? `${req.method ?? 'GET'} ${path}`}${states.length ? ` (${states.map((s) => s.name).join(', ')})` : ''}`),
        description: `${pact.consumer.name} expects this of ${pact.provider.name}`,
        tags,
        request: { method: String(req.method ?? 'GET').toUpperCase(), url: `{{baseUrl}}${path.startsWith('/') ? '' : '/'}${path}${query ? `?${query}` : ''}`, headers, ...(body ? { body } : {}) },
        preRequestScript: before(pact.consumer.name, states),
        assertions: [
          ...statusCheck(res, rules.status),
          {
            type: 'pact',
            name: `what ${pact.consumer.name} reads`,
            headers: headersOf(res.headers),
            ...(expected ? (expected.binary ? { binary: true } : { body: expected.value }) : {}),
            rules: rules.body,
            headerRules: rules.header,
          },
        ],
      },
      file,
      index,
    );
  });
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

registerCheck(
  'pact',
  (cfg: CheckConfig, ctx: CheckContext): CheckResult => {
    const res = (passed: boolean, message: string, extra: Partial<CheckResult> = {}): CheckResult => ({ type: cfg.type, name: cfg.name ?? 'contract', passed, source: 'deterministic', message, ...extra });
    if (!ctx.headers) return res(false, ctx.error ? 'there is no answer to compare' : 'The pact check applies to HTTP answers');
    if (cfg.binary) return res(false, 'The expected body is a file: it cannot be compared here');
    const rules = normalizeRules(cfg.rules);
    const out = matchHeaders((cfg.headers ?? {}) as Record<string, string>, ctx.headers, normalizeRules(cfg.headerRules));
    if ('body' in cfg) {
      if (ctx.bodyTruncated) return res(false, 'The body is larger than what is kept of an answer, so it was not compared. Raise the response limit.');
      if (cfg.body === null || cfg.body === '') {
        if (ctx.text) out.push({ path: '$', message: 'expected no body' });
      } else if (typeof cfg.body === 'string' && typeof ctx.body !== 'string' && !Object.keys(rules).length) {
        // text that happens to be JSON: compared as the text it is, or as the value it holds
        if (ctx.text !== cfg.body && !(isJson(cfg.body) && !matchBody(JSON.parse(cfg.body), ctx.body, rules).length)) out.push(...matchBody(cfg.body, ctx.text, rules));
      } else out.push(...matchBody(cfg.body, typeof cfg.body === 'string' ? ctx.text : ctx.body, rules));
    }
    if (!out.length) return res(true, 'the answer holds everything the consumer expects');
    const lines = out.map((m) => `${m.path}: ${m.message}`);
    return res(false, `${lines.slice(0, 5).join('; ')}${lines.length > 5 ? `; and ${lines.length - 5} more` : ''}`, { expected: cfg.body, metadata: { mismatches: out } });
  },
  { fields: 'body (an example), rules (by JSON path: { match: type | regex | integer … }), headers', example: { type: 'pact', body: { id: 10 }, rules: { '$.id': { match: 'integer' } } } },
);
