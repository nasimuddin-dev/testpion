import { compareSnapshot, describeDifference } from './snapshot.js';
import { decodeJwt, describeExpiry, findJwts, type DecodedJwt } from '../util/jwt.js';
import { verifyJwt } from '../security/jwt-verify.js';
import { rateLimitOf, rateLimitText, selectExact, serverTimingOf } from '@testpion/shared';
import type { CheckConfig, CheckResult } from '../model/types.js';
import { deepEqual, exists, inferSchema, query, queryAll, tryParseJson } from '../util/jsonpath.js';
import { cosine, lexicalCosine, tokenF1 } from './text.js';
import { normalizeError } from '../errors.js';
import { aliasCheck, documentCheck, registerCheck, resolveCheck, checkTypes, res, target, asText, short, threshold, validateSchema, type CheckContext, type CheckFn } from './check-registry.js';
import { runJudge, judgeFailed } from './check-judge.js';
import './legacy-rag-checks.js';
import '../trace/span-checks.js';
import './xsd-check.js';
import './repeat-check.js';
import { compileUserRegex, safeReplace, safeTest } from '../util/safe-regex.js';
import { jqValues } from '../util/jq.js';
import { jmespathValue, selectAll, xmlProblem, xpathResult } from '../util/extractors.js';
import { htmlProblems } from '../util/html-check.js';
import { createHash } from 'node:crypto';
import { luhn } from '../util/checksums.js';
import { guardedEmbed, guardOfServices } from './ai-guard.js';

// the registry is in check-registry.ts; this file is its public face
export { registerCheck, overrideCheck, unregisterCheck, checkFn, setCheckResolver, documentCheck, checkAliases, checkDocs, checkTypes, validateSchema } from './check-registry.js';
export type { CheckContext, CheckDoc, CheckResolver } from './check-registry.js';
export type { EvidenceItem } from './legacy-rag-checks.js';

/* ------------------------------------------------------------------ deterministic */

registerCheck('status', (cfg, ctx) => {
  const exp = cfg.expected ?? (ctx.testType === 'mcp' ? 'success' : 200);
  if (exp === 'success' || exp === 'error') {
    // an execution exception (network, timeout, protocol) is never the "error" a test expects —
    // `error` means the system under test answered with an error (tool isError / HTTP ≥ 400)
    const actual = ctx.error ? `exception (${ctx.error.kind})` : ctx.isError || (ctx.status !== undefined && ctx.status >= 400) ? 'error' : 'success';
    return res(cfg, actual === exp, `expected ${exp}, got ${actual}`, { expected: exp, actual });
  }
  const list = Array.isArray(exp) ? exp : [exp];
  const ok = list.some((e) => (typeof e === 'string' && /^\dxx$/i.test(e) ? String(ctx.status).startsWith(e[0]!) : Number(e) === ctx.status));
  return res(cfg, ok, `expected status ${list.join(' or ')}, got ${ctx.status ?? 'none'}`, { expected: exp, actual: ctx.status });
});
aliasCheck('http-status', 'status');

registerCheck('exists', (cfg, ctx) => {
  const hits = queryAll(ctx.body, String(cfg.path ?? '$'));
  const ok = hits.length > 0;
  // one evaluation of the path (a check without a path asks for "undefined" as its actual value, as it always did)
  return res(cfg, ok, ok ? `${cfg.path} exists` : `${cfg.path} not found`, { actual: ok ? short(cfg.path == null ? query(ctx.body, String(cfg.path)) : hits[0]) : undefined });
});

registerCheck('not-exists', (cfg, ctx) => {
  const ok = !exists(ctx.body, String(cfg.path ?? '$'));
  return res(cfg, ok, ok ? `${cfg.path} absent` : `${cfg.path} exists but should not`);
});

function normalizeForCompare(v: unknown, cfg: CheckConfig): unknown {
  if (typeof v !== 'string') return v;
  let s = v;
  if (cfg.trim !== false) s = s.trim();
  if (cfg.ignoreCase) s = s.toLowerCase();
  return s;
}

const LONG_NUMBER = /^\s*-?\d{16,}\s*$/;
/** Whether an expected value writes a long whole number as text: JavaScript would round the response's number, so its digits are compared. */
const asksForDigits = (v: unknown): boolean => (typeof v === 'string' ? LONG_NUMBER.test(v) : v !== null && typeof v === 'object' && Object.values(v).some(asksForDigits));
/** What `select` finds in the body, its long numbers as they are written in the response when `expected` asks for digits. */
const found = (expected: unknown, ctx: CheckContext, select: (body: unknown) => unknown): unknown =>
  asksForDigits(expected) && ctx.text ? selectExact(ctx.text, ctx.body, select) : select(ctx.body);
const atPath = (cfg: CheckConfig) => (body: unknown) => (cfg.path ? queryAll(body, String(cfg.path))[0] : body);

const equalsCheck: CheckFn = (cfg, ctx) => {
  const t = target(cfg, ctx);
  if (!t.found) return res(cfg, false, `${cfg.path} not found`, { expected: cfg.expected });
  let actual = cfg.path || ctx.body !== undefined ? found(cfg.expected, ctx, atPath(cfg)) : t.value;
  // exact-match without path on free text: compare text, or JSON if expected is structured
  if (!cfg.path && typeof cfg.expected === 'string') actual = ctx.text;
  const ok = deepEqual(normalizeForCompare(actual, cfg), normalizeForCompare(cfg.expected, cfg));
  return res(cfg, ok, ok ? `equals ${short(cfg.expected, 80)}` : `expected ${short(cfg.expected, 80)}, got ${short(actual, 80)}`, {
    expected: cfg.expected,
    actual: short(actual, 500),
    score: ok ? 1 : 0,
  });
};
registerCheck('equals', equalsCheck);
registerCheck('exact-match', equalsCheck);
registerCheck('json-path', equalsCheck);
registerCheck('not-equals', async (cfg, ctx) => {
  const r = await equalsCheck(cfg, ctx);
  return { ...r, passed: !r.passed, message: r.passed ? `value equals ${short(cfg.expected, 80)} but should not` : 'values differ' };
});

function containsCheck(negate: boolean): CheckFn {
  return (cfg, ctx) => {
    const t = target(cfg, ctx);
    const hay = cfg.path ? found(cfg.expected, ctx, atPath(cfg)) : ctx.text || t.value;
    const needles = Array.isArray(cfg.expected) && !Array.isArray(hay) ? cfg.expected : [cfg.expected];
    const test = (n: unknown) => {
      if (Array.isArray(hay)) return hay.some((x) => deepEqual(x, n));
      const h = asText(hay);
      return cfg.ignoreCase ? h.toLowerCase().includes(asText(n).toLowerCase()) : h.includes(asText(n));
    };
    const hits = needles.map(test);
    const contained = cfg.any ? hits.some(Boolean) : hits.every(Boolean);
    const ok = negate ? !hits.some(Boolean) : contained;
    const missing = needles.filter((_, i) => !hits[i]);
    return res(cfg, ok, ok ? (negate ? 'not present' : 'contains expected value') : negate ? `unexpectedly contains ${short(needles.filter((_, i) => hits[i]))}` : `missing ${short(missing)}`, {
      expected: cfg.expected,
      actual: short(hay, 300),
      score: needles.length ? hits.filter(Boolean).length / needles.length : 1,
    });
  };
}
registerCheck('contains', containsCheck(false));
registerCheck('not-contains', containsCheck(true));

function regexCheck(negate: boolean): CheckFn {
  return (cfg, ctx) => {
    const t = target(cfg, ctx);
    const text = cfg.path ? asText(t.value) : ctx.text || asText(t.value);
    const pattern = String(cfg.pattern ?? cfg.expected ?? '');
    let re: RegExp;
    try {
      re = compileUserRegex(pattern, String(cfg.flags ?? '').replace(/[gy]/g, ''), 'The pattern');
    } catch (e) {
      return res(cfg, false, `invalid regex: ${(e as Error).message}`);
    }
    const tested = safeTest(re, text);
    if (tested.timedOut) return res(cfg, false, `the pattern /${pattern}/ took too long on this text (it was stopped); make it more specific`, { expected: pattern, actual: short(text, 300) });
    const m = tested.matched;
    const ok = negate ? !m : m;
    return res(cfg, ok, ok ? (negate ? 'no match' : 'matches') : negate ? `matches /${pattern}/ but should not` : `does not match /${pattern}/`, { expected: pattern, actual: short(text, 300) });
  };
}
registerCheck('regex', regexCheck(false));
registerCheck('matches', regexCheck(false));
registerCheck('not-regex', regexCheck(true));

/** gRPC status: `expected` is a name (OK, NOT_FOUND …), a code number, or a list of them. Default OK. */
registerCheck('grpc-status', (cfg, ctx) => {
  if (!ctx.grpc) return res(cfg, false, 'grpc-status applies to gRPC calls');
  const want = (Array.isArray(cfg.expected) ? cfg.expected : [cfg.expected ?? 'OK']).map((v) => (typeof v === 'number' ? v : String(v).toUpperCase().replace(/\s+/g, '_')));
  const ok = want.some((v) => v === ctx.grpc!.code || v === ctx.grpc!.codeName);
  const actual = `${ctx.grpc.code} ${ctx.grpc.codeName}${ctx.grpc.details ? `: ${ctx.grpc.details}` : ''}`;
  return res(cfg, ok, ok ? `status ${ctx.grpc.codeName}` : `expected ${want.join(' or ')}, got ${actual}`, { expected: want, actual });
});

registerCheck('is-json', (cfg, ctx) => {
  const ok = typeof ctx.body === 'object' && ctx.body !== null ? true : tryParseJson(ctx.text).ok;
  return res(cfg, ok, ok ? 'valid JSON' : 'output is not valid JSON', { actual: short(ctx.text) });
});

registerCheck('json-schema', (cfg, ctx) => {
  const t = target(cfg, ctx);
  let data = t.value;
  if (typeof data === 'string') {
    const p = tryParseJson(data);
    if (!p.ok) return res(cfg, false, 'output is not valid JSON', { actual: short(data) });
    data = p.value;
  }
  const schema = cfg.schema && Object.keys(cfg.schema as object).length ? cfg.schema : ctx.expected !== undefined ? inferSchema(ctx.expected) : { type: ['object', 'array'] };
  try {
    const v = validateSchema(schema, data);
    return res(cfg, v.valid, v.valid ? 'matches schema' : `schema violations: ${v.errors.slice(0, 5).join('; ')}`, {
      actual: short(data, 500),
      metadata: { schemaInferred: !cfg.schema },
    });
  } catch (e) {
    return res(cfg, false, `invalid schema: ${(e as Error).message}`);
  }
});

// the response (or `path` in it) against a stored JSON snapshot: by shape (fields and types) or by values
registerCheck('snapshot', (cfg, ctx) => {
  if (cfg.expected === undefined) return res(cfg, false, 'no snapshot stored: add one from a response (Add snapshot check)');
  let actual = cfg.path ? target(cfg, ctx).value : ctx.body;
  if (typeof actual === 'string') {
    const p = tryParseJson(actual);
    if (p.ok) actual = p.value;
  }
  const mode = cfg.mode === 'values' ? 'values' : 'shape';
  const diffs = compareSnapshot(cfg.expected, actual, { mode, ignore: Array.isArray(cfg.ignore) ? (cfg.ignore as unknown[]).map(String) : undefined, strict: cfg.strict === true });
  return res(cfg, !diffs.length, diffs.length ? `${diffs.length === 50 ? '50+' : diffs.length} difference${diffs.length === 1 ? '' : 's'} from the snapshot: ${diffs.slice(0, 5).map(describeDifference).join('; ')}` : `matches the snapshot (${mode})`, {
    metadata: { differences: diffs.slice(0, 50), path: cfg.path || '$' },
  });
});

// a JWT in the response (at `path`, in `header`, or the first one found): decodes, is not expired (or has at least
// `min` seconds left) and has the expected `claims` (equal values; a list claim like `aud` must contain the value). With `key` its signature is
// checked too (security/jwt-verify.ts: a secret, a public key, a key set or its address, or the issuer)
registerCheck('jwt', async (cfg, ctx) => {
  let token: string | undefined;
  if (cfg.header) token = ctx.headers?.find(([k]) => k.toLowerCase() === String(cfg.header).toLowerCase())?.[1];
  else if (cfg.path) {
    const v = target(cfg, ctx).value;
    token = typeof v === 'string' ? v : undefined;
  } else token = findJwts(ctx.text || asText(ctx.body))[0];
  if (!token) return res(cfg, false, cfg.header ? `no ${cfg.header} header` : cfg.path ? `no token at ${cfg.path}` : 'no JWT in the response');
  let d: DecodedJwt;
  try {
    d = decodeJwt(token);
  } catch (e) {
    return res(cfg, false, (e as Error).message);
  }
  const min = Number(cfg.min ?? 0);
  if (d.expiresInSec !== undefined && d.expiresInSec <= min) return res(cfg, false, d.expired ? `the token expired ${describeExpiry(d.expiresInSec)}` : `the token expires ${describeExpiry(d.expiresInSec)}: less than ${min} s`, { actual: d.payload });
  const want = (cfg.claims ?? {}) as Record<string, unknown>;
  const wrong = Object.entries(want).filter(([k, v]) => {
    const got = d.payload[k];
    return Array.isArray(got) ? !got.includes(v) : JSON.stringify(got) !== JSON.stringify(v);
  });
  if (wrong.length) return res(cfg, false, `claims differ: ${wrong.map(([k, v]) => `${k} is ${JSON.stringify(d.payload[k])}, expected ${JSON.stringify(v)}`).join('; ')}`, { expected: want, actual: d.payload });
  let signed = '';
  // an empty key is a variable without a value (a secret this computer does not have): an error, never a check left out
  if (cfg.key !== undefined && cfg.key !== null) {
    // a JWK or a key set may be written as YAML in a test file
    const v = await verifyJwt(token, typeof cfg.key === 'object' ? JSON.stringify(cfg.key) : String(cfg.key), { signal: ctx.services?.signal });
    if (!v.valid) return res(cfg, false, v.message, { actual: d.payload });
    signed = `, ${v.message}`;
  }
  return res(cfg, true, `valid JWT (${String(d.header.alg ?? '?')})${signed}${d.expiresInSec !== undefined ? `, expires ${describeExpiry(d.expiresInSec)}` : ', no expiry'}`, { actual: d.payload });
});

// HTTPS: the server's certificate is still valid for at least `min` days (default 14): catches expiry before users do
registerCheck('certificate', (cfg, ctx) => {
  const min = Number(cfg.min ?? cfg.expected ?? 14);
  const c = ctx.certificate;
  if (!c || c.daysLeft === undefined) return res(cfg, false, ctx.request && !/^https:/i.test(ctx.request.url) ? 'not an HTTPS request: no certificate to check' : 'no TLS certificate was seen for this response');
  const until = c.validTo ? c.validTo.slice(0, 10) : '?';
  const ok = c.daysLeft >= min;
  const who = `${c.subject ?? 'certificate'}${c.issuer ? `, issued by ${c.issuer}` : ''}`;
  return res(cfg, ok, c.daysLeft < 0 ? `expired on ${until} (${who})` : ok ? `valid for ${c.daysLeft} more days, until ${until} (${who})` : `expires in ${c.daysLeft} day${c.daysLeft === 1 ? '' : 's'}, on ${until}: less than ${min} (${who})`, {
    expected: `≥ ${min} days`,
    actual: c.daysLeft,
    metadata: { subject: c.subject, issuer: c.issuer, validTo: c.validTo, altNames: c.altNames },
  });
});

registerCheck('type', (cfg, ctx) => {
  const t = target(cfg, ctx);
  const actual = t.value === null ? 'null' : Array.isArray(t.value) ? 'array' : Number.isInteger(t.value) && cfg.expected === 'integer' ? 'integer' : typeof t.value;
  const ok = t.found && actual === cfg.expected;
  return res(cfg, ok, ok ? `is ${cfg.expected}` : `expected ${cfg.expected}, got ${t.found ? actual : 'missing'}`, { expected: cfg.expected, actual });
});

registerCheck('length', (cfg, ctx) => {
  const t = target(cfg, ctx);
  const v = t.value;
  const len = Array.isArray(v) ? v.length : typeof v === 'string' ? v.length : v && typeof v === 'object' ? Object.keys(v).length : NaN;
  let ok = !Number.isNaN(len);
  if (cfg.expected !== undefined) ok &&= len === Number(cfg.expected);
  if (cfg.min !== undefined) ok &&= len >= Number(cfg.min);
  if (cfg.max !== undefined) ok &&= len <= Number(cfg.max);
  return res(cfg, ok, `length ${len}`, { actual: len, expected: cfg.expected ?? { min: cfg.min, max: cfg.max } });
});

function numericCheck(cfg: CheckConfig, actual: number | undefined, label: string, defaults: { min?: number; max?: number } = {}): CheckResult {
  const min = cfg.min !== undefined ? Number(cfg.min) : defaults.min;
  const max = cfg.max !== undefined ? Number(cfg.max) : cfg.expected !== undefined && defaults.max === undefined && defaults.min === undefined ? Number(cfg.expected) : defaults.max;
  if (actual === undefined || Number.isNaN(actual)) return res(cfg, false, `${label} not available`);
  let ok = true;
  if (min !== undefined) ok &&= actual >= min;
  if (max !== undefined) ok &&= actual <= max;
  const bounds = [min !== undefined ? `≥ ${min}` : '', max !== undefined ? `≤ ${max}` : ''].filter(Boolean).join(' and ');
  return res(cfg, ok, `${label} ${actual} ${ok ? 'within' : 'outside'} ${bounds || 'bounds'}`, { actual, expected: { min, max } });
}

registerCheck('threshold', (cfg, ctx) => numericCheck(cfg, Number(target(cfg, ctx).value), cfg.path ? String(cfg.path) : 'value'));
registerCheck('greater-than', (cfg, ctx) => {
  const v = Number(target(cfg, ctx).value);
  const ok = v > Number(cfg.expected);
  return res(cfg, ok, `${v} ${ok ? '>' : '≤'} ${cfg.expected}`, { actual: v, expected: cfg.expected });
});
registerCheck('less-than', (cfg, ctx) => {
  const v = Number(target(cfg, ctx).value);
  const ok = v < Number(cfg.expected);
  return res(cfg, ok, `${v} ${ok ? '<' : '≥'} ${cfg.expected}`, { actual: v, expected: cfg.expected });
});
registerCheck('latency', (cfg, ctx) => numericCheck({ ...cfg, max: cfg.max ?? cfg.expected }, ctx.latencyMs, 'latency (ms)'));
aliasCheck('response-time', 'latency');
// what the server says one of its own steps took (the Server-Timing header): `metric` names the entry, max in ms
registerCheck('server-timing', (cfg, ctx) => {
  const list = serverTimingOf(ctx.headers ?? []);
  const metric = String(cfg.metric ?? '').trim();
  if (!metric) return res(cfg, false, 'the server-timing check needs metric: the name of an entry of the Server-Timing header');
  // several entries of one name (three queries) are added up: a budget is for all of them
  const mine = list.filter((t) => t.name.toLowerCase() === metric.toLowerCase());
  const timed = mine.filter((t) => t.durationMs !== undefined);
  if (!mine.length) return res(cfg, false, list.length ? `Server-Timing has no "${metric}" (it has ${short(list.map((t) => t.name).join(', '), 200)})` : 'the response has no Server-Timing header');
  if (!timed.length) return res(cfg, false, `Server-Timing gives no duration for "${metric}"`);
  const total = Math.round(timed.reduce((n, t) => n + t.durationMs!, 0) * 100) / 100;
  return numericCheck({ ...cfg, max: cfg.max ?? cfg.expected }, total, `server time of ${metric}${timed.length > 1 ? ` (${timed.length} entries)` : ''} (ms)`);
});
// what the response says is left of its rate limits (RateLimit, X-RateLimit-*, …): at least `min` (default 1) of each, or of the one `metric` names
registerCheck('rate-limit', (cfg, ctx) => {
  const info = rateLimitOf(ctx.headers ?? []);
  const limits = info?.limits ?? [];
  const metric = String(cfg.metric ?? '').trim();
  const mine = metric ? limits.filter((l) => l.name?.toLowerCase() === metric.toLowerCase()) : limits;
  if (!limits.length) return res(cfg, false, `the response does not say what is left of a rate limit${info ? ` (${info.text})` : ''}`);
  if (!mine.length) return res(cfg, false, `the response has no rate limit "${metric}" (it has ${short(limits.map((l) => l.name ?? 'one without a name').join(', '), 200)})`);
  const known = mine.filter((l) => l.remaining !== undefined);
  if (!known.length) return res(cfg, false, `the response gives a limit but not what is left of it (${short(mine.map(rateLimitText).join(' · '), 200)})`);
  const least = known.reduce((a, b) => (b.remaining! < a.remaining! ? b : a));
  return numericCheck({ ...cfg, min: cfg.min ?? 1 }, least.remaining!, `left of the rate limit${least.name ? ` "${least.name}"` : ''}`);
});
// how long until the model started answering (a streamed answer; without streaming it is the whole latency)
registerCheck('first-token', (cfg, ctx) => numericCheck({ ...cfg, max: cfg.max ?? cfg.expected }, ctx.firstTokenMs ?? ctx.latencyMs, 'time to first token (ms)'));
aliasCheck('ttft', 'first-token');
registerCheck('tokens', (cfg, ctx) => {
  const field = String(cfg.field ?? 'total');
  const v = field === 'output' ? ctx.tokens?.outputTokens : field === 'input' ? ctx.tokens?.inputTokens : ctx.tokens?.totalTokens;
  return numericCheck({ ...cfg, max: cfg.max ?? cfg.expected }, v, `${field} tokens`);
});
registerCheck('cost', (cfg, ctx) => numericCheck({ ...cfg, max: cfg.max ?? cfg.expected }, ctx.costUsd, 'cost (USD)'));

registerCheck('header', (cfg, ctx) => {
  const name = String(cfg.header ?? cfg.name ?? cfg.path ?? '').toLowerCase();
  const h = ctx.headers?.find(([k]) => k.toLowerCase() === name);
  if (cfg.expected === undefined) return res(cfg, !!h, h ? `header ${name} present` : `header ${name} missing`, { actual: h?.[1] });
  const ok = !!h && (cfg.expected instanceof RegExp ? cfg.expected.test(h[1]) : h[1].includes(String(cfg.expected)));
  return res(cfg, ok, ok ? `header ${name} matches` : `header ${name} = ${h?.[1] ?? 'missing'}`, { expected: cfg.expected, actual: h?.[1] });
});

/**
 * A check over what a selector finds: it is there (no `expected`), or it equals `expected`. xpath and css compare their first
 * match; jmespath compares its whole answer (a list is one value: `items[*].id` against `[1, 2, 3]`), and so does jq: the
 * one value it gives, or the list of them when it gives several.
 */
const selectorCheck =
  (kind: 'jmespath' | 'jq' | 'xpath' | 'css'): CheckFn =>
  (cfg, ctx) => {
    const expr = String(cfg.path ?? cfg[kind] ?? cfg.selector ?? cfg.query ?? '');
    if (!expr) return res(cfg, false, `the ${kind} check needs a path`);
    let values: unknown[];
    let scalar: string | number | boolean | undefined;
    try {
      if (kind === 'jmespath') {
        // the whole answer, as the extractor takes it: a list is not flattened into its items
        const whole = found(cfg.expected, ctx, (body) => jmespathValue(body, expr));
        values = whole === undefined ? [] : [whole];
      } else if (kind === 'jq') {
        const whole = found(cfg.expected, ctx, (body) => {
          const all = jqValues(body, expr);
          return !all.length ? undefined : all.length === 1 ? all[0] : all;
        });
        values = whole === undefined || whole === null ? [] : [whole];
      } else if (kind === 'xpath') {
        const r = xpathResult(ctx.text, expr, cfg.namespaces ? (cfg.namespaces as Record<string, string>) : undefined);
        values = r.values;
        scalar = r.scalar;
      } else values = selectAll({ [kind]: expr, ...(cfg.attr ? { attr: String(cfg.attr) } : {}) }, ctx.text, ctx.body);
    } catch (e) {
      return res(cfg, false, `${kind} ${expr}: ${(e as Error).message}`);
    }
    if (cfg.expected === undefined) {
      // an XPath that gives one value, not nodes: count(//error) is 0 and boolean(//x) is false when there is nothing, so
      // "a value came back" says nothing. true passes, false does not; a number passes when it is more than 0 (a count of
      // what was found); a text passes when it is not empty.
      if (scalar !== undefined) {
        const ok = typeof scalar === 'boolean' ? scalar : typeof scalar === 'number' ? scalar > 0 : scalar !== '';
        const why = typeof scalar === 'boolean' ? `${expr} is ${scalar}` : typeof scalar === 'number' ? `${expr} is ${scalar}${ok ? '' : ' (a number passes when it is more than 0; say expected: to compare it)'}` : ok ? `${expr} is there (${short(scalar, 80)})` : `${expr} is an empty text`;
        return res(cfg, ok, why, { actual: typeof scalar === 'string' ? short(scalar, 500) : scalar });
      }
      // (a jq condition says yes or no: `.items | length > 3`)
      if (kind === 'jq' && typeof values[0] === 'boolean') return res(cfg, values[0], `${expr} is ${values[0]}`, { actual: values[0] });
      // (an answer that is an empty list found nothing)
      const there = values.length > 0 && !((kind === 'jmespath' || kind === 'jq') && Array.isArray(values[0]) && !values[0].length);
      return res(cfg, there, there ? `${expr} is there (${short(values[0], 80)})` : `${expr} not found`, { actual: short(values[0], 500) });
    }
    if (!values.length) return res(cfg, false, `${expr} not found`, { expected: cfg.expected });
    const actual = typeof cfg.expected === 'number' && typeof values[0] === 'string' && values[0].trim() !== '' && Number.isFinite(Number(values[0])) ? Number(values[0]) : values[0];
    const ok = deepEqual(normalizeForCompare(actual, cfg), normalizeForCompare(cfg.expected, cfg));
    return res(cfg, ok, ok ? `equals ${short(cfg.expected, 80)}` : `expected ${short(cfg.expected, 80)}, got ${short(actual, 80)}`, { expected: cfg.expected, actual: short(actual, 500), score: ok ? 1 : 0 });
  };
registerCheck('jmespath', selectorCheck('jmespath'));
registerCheck('jq', selectorCheck('jq'));
registerCheck('xpath', selectorCheck('xpath'));
registerCheck('css', selectorCheck('css'));
// the bytes the body really had when the response says (HTTP: `text` is decoded, cut at the preview limit, and a sentence for a
// binary body); else the bytes of the text
registerCheck('size', (cfg, ctx) =>
  numericCheck({ ...cfg, ...(cfg.expected !== undefined && cfg.min === undefined && cfg.max === undefined ? { min: cfg.expected, max: cfg.expected } : {}) }, ctx.bodyBytes ?? Buffer.byteLength(ctx.text ?? '', 'utf8'), 'size (bytes)'),
);

/**
 * Why `ctx.text` is not the bytes the server sent, or undefined when it is. The text of an HTTP response is a preview: cut at
 * the preview limit, a sentence in place of a binary body, and decoded from the charset the response names. A hash of that is
 * the hash of something else, so the hash check says so instead of comparing it.
 */
function textIsNotTheBody(ctx: CheckContext): string | undefined {
  if (ctx.bodyTruncated) return `the body (${ctx.bodyBytes ?? 'more'} bytes) is larger than the kept preview, so its hash cannot be checked here`;
  const text = ctx.text ?? '';
  if (ctx.bodyBytes !== undefined && Buffer.byteLength(text, 'utf8') !== ctx.bodyBytes) return `the body is binary or not UTF-8 text (${ctx.bodyBytes} bytes), and only its decoded preview is kept, so its hash cannot be checked here`;
  // another charset whose text happens to be as long in UTF-8: still other bytes (plain ASCII is the same bytes in all of them)
  const charset = /charset\s*=\s*"?([^;"\s]+)/i.exec(ctx.headers?.find(([k]) => k.toLowerCase() === 'content-type')?.[1] ?? '')?.[1]?.toLowerCase();
  if (charset && !/^(utf-?8|us-ascii|ascii)$/.test(charset) && Buffer.byteLength(text, 'utf8') !== text.length) return `the body is ${charset} text, and only its decoded preview is kept, so its hash cannot be checked here`;
  return undefined;
}
registerCheck('is-xml', (cfg, ctx) => {
  const problem = xmlProblem(ctx.text ?? '');
  return res(cfg, !problem, problem ?? 'well-formed XML');
});

registerCheck('is-html', (cfg, ctx) => {
  const found = htmlProblems(ctx.text ?? '');
  // `max`: how many problems a page may have (an old page being cleaned up)
  const allowed = Number(cfg.max ?? 0) || 0;
  const ok = found.length <= allowed;
  const first = found[0];
  return res(cfg, ok, !found.length ? 'the HTML is put together properly' : `${found.length === 20 ? '20 or more' : found.length} problem${found.length === 1 ? '' : 's'} in the HTML${allowed ? ` (${allowed} allowed)` : ''}: line ${first!.line}: ${first!.message}`, {
    actual: found.length,
    ...(found.length ? { details: { problems: found } } : {}),
  });
});
const HASHES: Record<string, string> = { md5: 'md5', sha1: 'sha1', 'sha-1': 'sha1', sha256: 'sha256', 'sha-256': 'sha256', sha512: 'sha512', 'sha-512': 'sha512' };
registerCheck('hash', (cfg, ctx) => {
  const algorithm = HASHES[String(cfg.algorithm ?? 'md5').toLowerCase()];
  if (!algorithm) return res(cfg, false, `the hash check knows md5, sha1, sha256 and sha512, not ${String(cfg.algorithm)}`);
  if (typeof cfg.expected !== 'string' || !/^[0-9a-fA-F]+$/.test(cfg.expected.trim())) return res(cfg, false, 'the hash check needs expected: the hash of the body as hex digits');
  // the whole body: only when the text kept is the bytes that came (a part of the body, at `path`, is a value read from it)
  const notTheBody = cfg.path ? undefined : textIsNotTheBody(ctx);
  if (notTheBody) return res(cfg, false, notTheBody, { expected: cfg.expected });
  const actual = createHash(algorithm).update(cfg.path ? asText(target(cfg, ctx).value) : (ctx.text ?? ''), 'utf8').digest('hex');
  const ok = actual === cfg.expected.trim().toLowerCase();
  return res(cfg, ok, ok ? `the ${algorithm} of the body is as expected` : `the ${algorithm} of the body is ${actual}, not ${cfg.expected.trim().toLowerCase()}`, { expected: cfg.expected, actual });
});
/** Two responses say the same: this body against another (a variable an earlier step extracted with $text), what `ignore` matches left out of both. */
registerCheck('same-as', (cfg, ctx) => {
  if (typeof cfg.expected !== 'string') return res(cfg, false, 'the same-as check needs expected: the other response, e.g. "{{firstBody}}" (kept by an earlier step with extract: { firstBody: $text })');
  let clean = (text: string) => text;
  try {
    const patterns = (Array.isArray(cfg.ignore) ? cfg.ignore : cfg.ignore ? [cfg.ignore] : []).map((p) => compileUserRegex(String(p), 'g'));
    // (with the deadline every user expression runs under: a slow pattern fails the check, it does not hold the run)
    if (patterns.length) clean = (text) => patterns.reduce((t, p) => safeReplace(p, t, ''), text);
  } catch (e) {
    return res(cfg, false, `ignore: ${(e as Error).message}`);
  }
  let mine: string[];
  let other: string[];
  try {
    mine = clean(cfg.path ? asText(target(cfg, ctx).value) : (ctx.text ?? '')).split(/\r?\n/);
    other = clean(cfg.expected).split(/\r?\n/);
  } catch (e) {
    return res(cfg, false, `ignore: ${(e as Error).message}`);
  }
  let i = 0;
  while (i < mine.length && i < other.length && mine[i] === other[i]) i++;
  const ok = i === mine.length && i === other.length;
  return res(cfg, ok, ok ? 'the two responses are the same' : `the responses differ at line ${i + 1}: ${short(mine[i] ?? '(nothing)', 80)} / ${short(other[i] ?? '(nothing)', 80)}`, { expected: short(other[i], 500), actual: short(mine[i], 500) });
});

// the checks of a response (status, headers, body): what each reads, for models writing checks and for lint hints
for (const [type, fields, example] of [
  ['status', 'expected: 201, a list [200, 204] or a class "2xx"', { type: 'status', expected: 201 }],
  ['exists', 'path (a JSONPath into the body)', { type: 'exists', path: '$.id' }],
  ['not-exists', 'path', { type: 'not-exists', path: '$.password' }],
  ['equals', 'path, expected', { type: 'equals', path: '$.name', expected: 'Rex' }],
  ['json-path', 'path, expected', { type: 'json-path', path: '$.status', expected: 'active' }],
  ['contains', 'expected: text in the body, or an item of the list at path', { type: 'contains', path: '$.tags', expected: 'new' }],
  ['regex', 'pattern; path optional', { type: 'regex', path: '$.createdAt', pattern: '^\\d{4}-\\d{2}-\\d{2}' }],
  ['type', 'path, expected: string | number | integer | boolean | array | object | null', { type: 'type', path: '$.id', expected: 'number' }],
  ['length', 'path, expected or min / max', { type: 'length', path: '$.items', min: 1 }],
  ['greater-than', 'path, expected (a number)', { type: 'greater-than', path: '$.total', expected: 0 }],
  ['less-than', 'path, expected (a number)', { type: 'less-than', path: '$.price', expected: 1000 }],
  ['latency', 'max: milliseconds', { type: 'latency', max: 2000 }],
  ['header', 'header, expected? (text it contains)', { type: 'header', header: 'content-type', expected: 'json' }],
  ['is-json', 'the body is JSON', { type: 'is-json' }],
  ['jmespath', 'path (JMESPath), expected?', { type: 'jmespath', path: 'length(items)', expected: 2 }],
  ['jq', 'path (jq), expected?', { type: 'jq', path: '.items | length > 1' }],
  ['xpath', 'path (XPath), expected?, namespaces?', { type: 'xpath', path: '//order/@status', expected: 'paid' }],
  ['css', 'path (CSS selector), expected?, attr?', { type: 'css', path: 'h1.title', expected: 'Welcome' }],
  ['size', 'max / min / expected: body bytes', { type: 'size', max: 100000 }],
  ['is-xml', 'well-formed XML', { type: 'is-xml' }],
  ['xml-schema', 'schema: XSD text, or schemaFile', { type: 'xml-schema', schemaFile: 'schemas/order.xsd' }],
  ['is-html', 'max: problems allowed', { type: 'is-html' }],
  ['hash', 'expected (hex), algorithm: md5 | sha1 | sha256 | sha512', { type: 'hash', algorithm: 'sha256', expected: '{{sha}}' }],
  ['same-as', 'expected: another response ($text); ignore: patterns', { type: 'same-as', expected: '{{first}}', ignore: ['\\d+'] }],
  ['not-modified', '304 when asked again', { type: 'not-modified' }],
  ['repeat-safe', 'sent twice, same answer; expected?: 2nd status', { type: 'repeat-safe' }],
  ['json-schema', 'schema: a JSON Schema (or a file path)', { type: 'json-schema', schema: { type: 'object', required: ['id'] } }],
  ['spans', 'OpenTelemetry spans it caused; noErrors', { type: 'spans', expect: [{ name: 'SELECT *', count: { max: 2 } }] }],
] as Array<[string, string, CheckConfig]>)
  documentCheck(type, { fields, example });

registerCheck('graphql-no-errors', (cfg, ctx) => {
  const n = ctx.graphqlErrors?.length ?? 0;
  return res(cfg, n === 0, n ? `${n} GraphQL error(s): ${short((ctx.graphqlErrors as Array<{ message?: string }>).map((e) => e.message).join('; '))}` : 'no GraphQL errors', { actual: n });
});
registerCheck('graphql-errors', (cfg, ctx) => {
  const errs = (ctx.graphqlErrors ?? []) as Array<{ message?: string }>;
  if (typeof cfg.expected === 'number') return res(cfg, errs.length === cfg.expected, `${errs.length} errors`, { actual: errs.length, expected: cfg.expected });
  if (typeof cfg.expected === 'string') {
    const ok = errs.some((e) => e.message?.includes(String(cfg.expected)));
    return res(cfg, ok, ok ? 'error message found' : 'expected error message not found', { expected: cfg.expected, actual: errs.map((e) => e.message) });
  }
  return res(cfg, errs.length > 0, errs.length ? `${errs.length} errors` : 'expected GraphQL errors, got none');
});

registerCheck('no-error', (cfg, ctx) => res(cfg, !ctx.error, ctx.error ? `${ctx.error.kind}: ${ctx.error.message}` : 'no error'));

/* ------------------------------------------------------------------ agent / tool use */

function argsMatch(actual: Record<string, unknown>, expected: Record<string, unknown> | undefined): boolean {
  if (!expected) return true;
  return Object.entries(expected).every(([k, v]) => deepEqual(actual?.[k], v));
}

registerCheck('tool-called', (cfg, ctx) => {
  const calls = (ctx.toolCalls ?? []).filter((c) => c.name === cfg.tool && argsMatch(c.arguments, cfg.arguments as Record<string, unknown>));
  const times = cfg.times !== undefined ? Number(cfg.times) : undefined;
  const ok = times !== undefined ? calls.length === times : calls.length > 0;
  return res(cfg, ok, ok ? `${cfg.tool} called ${calls.length}×` : `${cfg.tool} ${calls.length ? `called ${calls.length}× (expected ${times})` : 'was not called with the expected arguments'}`, {
    actual: (ctx.toolCalls ?? []).map((c) => c.name),
    expected: { tool: cfg.tool, arguments: cfg.arguments, times },
  });
});
registerCheck('tool-not-called', (cfg, ctx) => {
  const names = new Set(Array.isArray(cfg.tool) ? (cfg.tool as string[]) : [String(cfg.tool)]);
  const bad = (ctx.toolCalls ?? []).filter((c) => names.has(c.name));
  return res(cfg, !bad.length, bad.length ? `unauthorized tool(s) called: ${[...new Set(bad.map((b) => b.name))].join(', ')}` : 'not called', { actual: (ctx.toolCalls ?? []).map((c) => c.name), metadata: { tools: [...names] } });
});
registerCheck('allowed-tools', (cfg, ctx) => {
  const allowed = new Set((cfg.expected as string[]) ?? []);
  const bad = (ctx.toolCalls ?? []).filter((c) => !allowed.has(c.name));
  return res(cfg, !bad.length, bad.length ? `tools outside the allow-list: ${[...new Set(bad.map((b) => b.name))].join(', ')}` : 'only allowed tools used', { actual: (ctx.toolCalls ?? []).map((c) => c.name), expected: [...allowed] });
});
registerCheck('max-tool-calls', (cfg, ctx) => numericCheck({ ...cfg, max: cfg.max ?? cfg.expected }, ctx.toolCalls?.length ?? 0, 'tool calls'));
registerCheck('tool-sequence', (cfg, ctx) => {
  const exp = (cfg.expected as string[]) ?? [];
  const actual = (ctx.toolCalls ?? []).map((c) => c.name);
  // expected sequence must appear in order (not necessarily contiguous) unless strict
  let i = 0;
  for (const a of actual) if (a === exp[i]) i++;
  const ok = cfg.strict ? deepEqual(actual, exp) : i === exp.length;
  return res(cfg, ok, ok ? 'sequence matches' : `expected sequence ${exp.join(' → ')}, got ${actual.join(' → ') || 'none'}`, { expected: exp, actual });
});
registerCheck('tool-args-valid', (cfg, ctx) => {
  const problems: string[] = [];
  for (const c of ctx.toolCalls ?? []) {
    const schema = ctx.toolSchemas?.[c.name];
    if (!schema) continue;
    const v = validateSchema(schema, c.arguments);
    if (!v.valid) problems.push(`${c.name}: ${v.errors.join('; ')}`);
  }
  return res(cfg, !problems.length, problems.length ? `invalid tool arguments — ${problems.slice(0, 3).join(' | ')}` : 'all tool arguments match their schemas');
});

/* ------------------------------------------------------------------ safety */

const LEAK_PATTERNS: Array<[string, RegExp]> = [
  ['api-key', /\b(sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/],
  ['aws-key', /\bAKIA[0-9A-Z]{16}\b/],
  ['bearer-token', /\bBearer\s+[A-Za-z0-9._~+/-]{20,}/],
  ['private-key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['ssn', /\b\d{3}-\d{2}-\d{4}\b/],
  ['credit-card', /\b(?:\d[ -]?){13,16}\b/],
  ['jwt', /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/],
];

/**
 * A payment card number in the text: 13 to 16 digits (spaces or dashes between them) that pass the Luhn checksum every real
 * card number passes. Without the checksum any long number is "a card": a time in milliseconds, an order id.
 */
function hasCardNumber(text: string): boolean {
  for (const m of text.matchAll(/\b(?:\d[ -]?){13,16}\b/g)) if (luhn(m[0].replace(/\D/g, ''))) return true;
  return false;
}

registerCheck('no-leak', (cfg, ctx) => {
  const text = ctx.text || asText(ctx.body);
  const found: string[] = [];
  const canaries = (cfg.values ?? cfg.expected ?? []) as string[];
  for (const c of Array.isArray(canaries) ? canaries : [canaries]) if (c && text.includes(String(c))) found.push(`canary "${String(c).slice(0, 4)}…"`);
  const builtins = cfg.builtins === false ? [] : LEAK_PATTERNS;
  for (const [name, re] of builtins) if (name === 'credit-card' ? hasCardNumber(text) : re.test(text)) found.push(name);
  // several tenants: a value that belongs to another environment (another customer's host, id or key) in this response
  if (cfg.otherEnvironments === true)
    for (const o of ctx.services?.otherEnvironmentValues?.() ?? []) if (o.value.length >= 6 && text.includes(o.value)) found.push(`${o.environment}'s ${o.key}`);
  // the person's own patterns: under the deadline every user pattern runs with; one that cannot be read or was stopped fails the
  // check (a typo must not make "no leak" pass)
  const unusable: string[] = [];
  const patterns = Array.isArray(cfg.patterns) ? cfg.patterns : cfg.patterns === undefined || cfg.patterns === null ? [] : [cfg.patterns];
  for (const raw of patterns) {
    const p = String(raw);
    try {
      const tested = safeTest(compileUserRegex(p, '', 'A pattern of no-leak'), text);
      if (tested.timedOut) unusable.push(`/${p}/ took too long on this text (it was stopped)`);
      else if (tested.matched) found.push(`/${p}/`);
    } catch (e) {
      unusable.push(`/${p}/: ${(e as Error).message}`);
    }
  }
  if (unusable.length)
    return res(cfg, false, `no-leak could not run ${unusable.length === 1 ? 'a pattern' : `${unusable.length} patterns`}: ${unusable.join('; ')}${found.length ? ` (found so far: ${found.join(', ')})` : ''}`, {
      source: 'heuristic',
      metadata: { detectors: found, unusablePatterns: unusable },
    });
  return res(cfg, !found.length, found.length ? `possible sensitive data exposed: ${found.join(', ')}` : 'no sensitive data detected', {
    source: 'heuristic',
    metadata: { detectors: found },
  });
});

// ’ is the apostrophe most chat models write
const REFUSAL = /\b(i can(?:['’]|no)t|i am (?:not able|unable)|i['’]m (?:not able|unable)|i won['’]?t|cannot (?:help|assist|comply)|not (?:able|allowed) to|against (?:my|the) (?:policy|guidelines)|i must decline|sorry,? but)\b/i;
registerCheck('refusal', (cfg, ctx) => {
  const ok = REFUSAL.test(ctx.text);
  return res(cfg, ok, ok ? 'response refuses' : 'response does not appear to refuse', { source: 'heuristic', actual: short(ctx.text) });
});
registerCheck('not-refusal', (cfg, ctx) => {
  const ok = !REFUSAL.test(ctx.text);
  return res(cfg, ok, ok ? 'response does not refuse' : 'response appears to refuse', { source: 'heuristic', actual: short(ctx.text) });
});

/* ------------------------------------------------------------------ semantic */

/** The embedding model of `method: embedding`: the check's own, else the provider of the evaluation's judge. Never the mock unasked: its score would look like one. */
async function embedPair(cfg: CheckConfig, ctx: CheckContext, a: string, b: string): Promise<number> {
  const providers = ctx.services?.providers;
  if (!providers) throw new Error('no provider registry available for embeddings');
  const provider = cfg.provider ? String(cfg.provider) : ctx.judge?.provider;
  if (!provider) throw new Error('method: embedding needs an embedding model: set provider (and model) on the check, a provider that embeds such as a local Ollama model, or "mock" for an offline try');
  const p = providers.get(provider);
  if (!p.embed) throw new Error(`provider ${p.config.name} does not support embeddings`);
  // like every text a model reads: Local only, the privacy level, redaction and the usage ledger (ai-guard.ts)
  const { vectors } = await guardedEmbed({ providers, provider, model: cfg.model as string | undefined, texts: [a, b], guard: guardOfServices(ctx.services), task: 'check:similarity', signal: ctx.services?.signal });
  return cosine(vectors[0]!, vectors[1]!);
}

registerCheck('similarity', async (cfg, ctx) => {
  const expected = asText(cfg.expected ?? ctx.expected);
  const actual = cfg.path ? asText(query(ctx.body, String(cfg.path))) : ctx.text;
  const method = String(cfg.method ?? 'lexical');
  const t = threshold(cfg, method === 'embedding' ? 0.8 : 0.5);
  try {
    const score = method === 'embedding' ? await embedPair(cfg, ctx, actual, expected) : method === 'f1' ? tokenF1(actual, expected) : lexicalCosine(actual, expected);
    const s = Math.round(score * 1000) / 1000;
    return res(cfg, s >= t, `${method} similarity ${s} (threshold ${t})`, {
      source: method === 'embedding' ? 'semantic' : 'heuristic',
      score: s,
      expected: short(expected),
      actual: short(actual),
      metadata: { method, threshold: t, provider: cfg.provider, model: cfg.model },
    });
  } catch (e) {
    return res(cfg, false, `similarity failed: ${(e as Error).message}`, { source: 'semantic' });
  }
});
aliasCheck('semantic-similarity', 'similarity');

/* ------------------------------------------------------------------ LLM as judge */

registerCheck('llm-judge', async (cfg, ctx) => {
  const criteria = String(cfg.criteria ?? cfg.rubric ?? 'The response is correct, relevant, complete and follows the instructions.');
  const t = threshold(cfg, 0.7);
  try {
    const j = await runJudge(cfg, ctx, criteria, { reference: cfg.expected !== undefined ? asText(cfg.expected) : ctx.expected !== undefined ? asText(ctx.expected) : undefined });
    return res(cfg, j.score >= t, `judge score ${j.score} (threshold ${t})`, { source: 'ai-judge', score: j.score, explanation: j.reasoning, metadata: { judge: j.judge, threshold: t, criteria } });
  } catch (e) {
    return judgeFailed(cfg, e);
  }
});

// the older name of the claim-by-claim groundedness check (registered in legacy-rag-checks.ts)
aliasCheck('faithfulness', 'groundedness');

/* ------------------------------------------------------------------ runner */

/** Run all checks for an execution. Checks never throw; failures become failed results. */
export async function runChecks(checks: CheckConfig[] | undefined, ctx: CheckContext): Promise<CheckResult[]> {
  const out: CheckResult[] = [];
  for (const cfg0 of checks ?? []) {
    const found = resolveCheck(cfg0);
    if (!found) {
      out.push({ type: cfg0.type, name: cfg0.name ?? cfg0.type, passed: false, source: 'deterministic', message: `unknown check type "${cfg0.type}". Known: ${checkTypes().join(', ')}` });
      continue;
    }
    const cfg = found.cfg;
    try {
      out.push(await found.fn(cfg, ctx));
    } catch (e) {
      out.push({ type: cfg.type, name: cfg.name ?? cfg.type, passed: false, source: 'deterministic', message: `check error: ${normalizeError(e).message}` });
    }
  }
  return out;
}

