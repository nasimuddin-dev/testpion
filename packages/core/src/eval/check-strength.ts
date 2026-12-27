/**
 * Would my checks notice? A response a request really gave is broken in the ways an API breaks (a field missing, null or
 * of another type, an empty body, an error page with 200, a 500 …), and the request's checks and test scripts judge each
 * broken answer. One they all pass is something the tests would let through. Nothing is sent and no model is asked.
 */
import { runChecks } from './checks.js';
import type { CheckContext } from './check-registry.js';
import type { CheckConfig } from '../model/types.js';
import { runScript } from '../scripts/sandbox.js';
import { tryParseJson } from '../util/jsonpath.js';

export interface StrengthResponse {
  status: number;
  headers: Array<[string, string]>;
  body: string;
  latencyMs?: number;
}

export type BreakKind = 'status' | 'empty' | 'error-page' | 'missing' | 'null' | 'type' | 'empty-list' | 'slow';

export interface BrokenAnswer {
  kind: BreakKind;
  /** The field that was broken (`$.items[0].id`). */
  path?: string;
  /** What was done to the answer, in words. */
  what: string;
}

export interface CheckStrength {
  /** Broken answers tried, and how many of them a check noticed. */
  tried: number;
  noticed: number;
  /** What the checks would let through. */
  missed: BrokenAnswer[];
  /** Checks that take no part: they already fail on the answer itself, or need a model or a server. */
  unused: Array<{ name: string; message: string }>;
  /** Checks that would notice (almost) all of it, tried on the same answers; absent when nothing they add would help. */
  suggested?: { checks: CheckConfig[]; noticed: number };
  /** Fields beyond this many were not broken one by one. */
  fieldsLeftOut?: number;
}

const MAX_FIELDS = 60;
type Path = Array<string | number>;
const words = (p: Path) => p.reduce<string>((a, k) => (typeof k === 'number' ? `${a}[${k}]` : /^[A-Za-z_][\w-]*$/.test(k) ? `${a}.${k}` : `${a}[${JSON.stringify(k)}]`), '$');

/** The fields of a JSON answer, a list by its first item, outer ones first. */
function fieldsOf(value: unknown): Path[] {
  const out: Path[] = [];
  const queue: Array<{ at: Path; v: unknown }> = [{ at: [], v: value }];
  for (let i = 0; i < queue.length && out.length < 5000; i++) {
    const { at, v } = queue[i]!;
    if (Array.isArray(v)) {
      if (v.length) queue.push({ at: [...at, 0], v: v[0] });
    } else if (v && typeof v === 'object')
      for (const [k, x] of Object.entries(v)) {
        out.push([...at, k]);
        if (at.length < 12) queue.push({ at: [...at, k], v: x });
      }
  }
  return out;
}

const at = (v: unknown, p: Path): unknown => p.reduce<unknown>((o, k) => (o as Record<string | number, unknown> | undefined)?.[k], v);

/** The answer with one place changed; the rest is shared, not copied. */
function changed(v: unknown, p: Path, to: { value: unknown } | 'remove'): unknown {
  const [k, ...rest] = p;
  if (k === undefined) return to === 'remove' ? undefined : to.value;
  if (Array.isArray(v)) return v.map((x, i) => (i === k ? changed(x, rest, to) : x));
  const out: Record<string, unknown> = {};
  for (const [key, x] of Object.entries(v as Record<string, unknown>)) {
    if (key !== k) out[key] = x;
    else if (rest.length) out[key] = changed(x, rest, to);
    else if (to !== 'remove') out[key] = to.value;
  }
  return out;
}

const otherType = (v: unknown): unknown => (typeof v === 'string' ? 0 : v !== null && typeof v === 'object' ? 'text' : String(v));

/** Large answers get fewer fields broken: every broken answer is written and read again by each check. */
const fieldsToBreak = (bytes: number) => Math.max(8, Math.min(MAX_FIELDS, Math.floor(6_000_000 / Math.max(1, bytes))));

function brokenAnswers(r: StrengthResponse): { list: Array<BrokenAnswer & { response: StrengthResponse }>; leftOut: number } {
  const list: Array<BrokenAnswer & { response: StrengthResponse }> = [];
  const add = (kind: BreakKind, what: string, change: Partial<StrengthResponse>, path?: string) => list.push({ kind, what, ...(path ? { path } : {}), response: { ...r, ...change } });
  if (r.status < 500) add('status', 'the status is 500, the body the same', { status: 500 });
  if (r.latencyMs !== undefined) add('slow', 'the answer takes a minute', { latencyMs: 60_000 });
  if (!r.body.trim()) return { list, leftOut: 0 };
  add('empty', 'the body is empty', { body: '' });
  const json = tryParseJson(r.body);
  if (!json.ok || !json.value || typeof json.value !== 'object') return { list, leftOut: 0 };
  add('error-page', 'an HTML page instead of JSON, with the same status', {
    body: '<!doctype html><html><body><h1>Service unavailable</h1></body></html>',
    headers: [...r.headers.filter(([k]) => k.toLowerCase() !== 'content-type'), ['content-type', 'text/html']],
  });
  const body = (v: unknown) => ({ body: JSON.stringify(v) });
  const root = json.value;
  if (Array.isArray(root) && root.length) add('empty-list', 'the list is empty', body([]), '$');
  const fields = fieldsOf(root);
  const max = fieldsToBreak(r.body.length);
  for (const p of fields.slice(0, max)) {
    const v = at(root, p);
    const name = words(p);
    add('missing', `${name} is missing`, body(changed(root, p, 'remove')), name);
    if (v !== null) {
      add('null', `${name} is null`, body(changed(root, p, { value: null })), name);
      add('type', `${name} is ${typeof v === 'string' ? 'a number' : 'text'}`, body(changed(root, p, { value: otherType(v) })), name);
    }
    if (Array.isArray(v) && v.length) add('empty-list', `${name} is an empty list`, body(changed(root, p, { value: [] })), name);
  }
  return { list, leftOut: Math.max(0, fields.length - max) };
}

export interface StrengthInput {
  response: StrengthResponse;
  checks: CheckConfig[];
  /** The test scripts that run after the request (the collection's, its folders' and its own, joined). */
  testScript?: string;
  /** The variables the scripts see; never secret ones. */
  variables?: Record<string, unknown>;
  request?: { method: string; url: string };
  /** Reads a file of the workspace (the `openapi` check). */
  readFile?: (path: string) => string;
  signal?: AbortSignal;
}

export async function checkStrength(input: StrengthInput): Promise<CheckStrength> {
  const { response, request, readFile } = input;
  const contextOf = (r: StrengthResponse): CheckContext => {
    const p = tryParseJson(r.body);
    return { testType: 'http', status: r.status, headers: r.headers, body: p.ok ? p.value : r.body, text: r.body, bodyBytes: Buffer.byteLength(r.body), latencyMs: r.latencyMs, request, readFile };
  };
  const script = async (r: StrengthResponse) => {
    if (!input.testScript?.trim()) return { tests: [], error: undefined };
    const out = await runScript(
      input.testScript,
      { variables: input.variables ?? {}, request: request && { ...request, headers: [] }, response: { status: r.status, headers: r.headers, body: r.body, time: r.latencyMs } },
      { timeoutMs: 2000, maxRequests: 0 },
    );
    return { tests: out.tests.filter((t) => !t.skipped), error: out.error };
  };

  // what takes part: the checks and tests that pass on the answer as it was
  const unused: CheckStrength['unused'] = [];
  const checks: CheckConfig[] = [];
  // nothing is sent: a token is judged by what it says, its signature's key is not fetched
  const given = input.checks.map((c) => (c.type === 'jwt' && c.key !== undefined ? { ...c, key: undefined } : c));
  const first = await runChecks(given, contextOf(response));
  given.forEach((c, i) => (first[i]!.passed ? checks.push(c) : unused.push({ name: first[i]!.name, message: first[i]!.message ?? 'fails on the answer itself' })));
  const before = await script(response);
  if (before.error) unused.push({ name: 'test script', message: before.error });
  for (const t of before.tests) if (!t.passed) unused.push({ name: t.name, message: t.message ?? 'fails on the answer itself' });
  const passing = new Set(before.tests.filter((t) => t.passed).map((t) => t.name));

  const { list, leftOut } = brokenAnswers(response);
  const notices = async (cs: CheckConfig[], r: StrengthResponse) => {
    const ctx = contextOf(r);
    for (const c of cs) if (!(await runChecks([c], ctx))[0]!.passed) return true;
    return false;
  };
  const missed: typeof list = [];
  for (const b of list) {
    input.signal?.throwIfAborted();
    if (await notices(checks, b.response)) continue;
    if (passing.size && !before.error) {
      const out = await script(b.response);
      if (out.error || out.tests.some((t) => !t.passed && passing.has(t.name))) continue;
    }
    missed.push(b);
  }

  const noticed = list.length - missed.length;
  const suggested = await suggest(response, missed, notices, contextOf);
  return {
    tried: list.length,
    noticed,
    missed: missed.map(({ response: _response, ...b }) => b),
    unused,
    ...(suggested ? { suggested: { checks: suggested.checks, noticed: noticed + suggested.more } } : {}),
    ...(leftOut ? { fieldsLeftOut: leftOut } : {}),
  };
}

/** The status, the shape of the answer and a time limit: each only when it notices something the request's own checks miss. */
async function suggest(
  r: StrengthResponse,
  missed: Array<BrokenAnswer & { response: StrengthResponse }>,
  notices: (cs: CheckConfig[], r: StrengthResponse) => Promise<boolean>,
  contextOf: (r: StrengthResponse) => CheckContext,
): Promise<{ checks: CheckConfig[]; more: number } | undefined> {
  if (!missed.length) return undefined;
  const json = tryParseJson(r.body);
  const candidates: CheckConfig[] = [
    { type: 'status', expected: r.status },
    json.ok && json.value && typeof json.value === 'object' ? { type: 'snapshot', path: '$', expected: json.value, mode: 'shape' } : { type: 'length', min: 1 },
    ...(r.latencyMs !== undefined ? [{ type: 'latency', max: Math.max(1000, Math.ceil((r.latencyMs * 5) / 1000) * 1000) }] : []),
  ];
  const chosen: CheckConfig[] = [];
  let left = missed;
  for (const c of candidates) {
    if (!(await runChecks([c], contextOf(r)))[0]!.passed) continue;
    const still: typeof missed = [];
    for (const b of left) if (!(await notices([c], b.response))) still.push(b);
    if (still.length < left.length) chosen.push(c);
    left = still;
  }
  return chosen.length ? { checks: chosen, more: missed.length - left.length } : undefined;
}

/** One line for a person: `12 of 40 broken answers would be noticed`. */
export const strengthLine = (s: Pick<CheckStrength, 'tried' | 'noticed'>): string => `${s.noticed} of ${s.tried} broken answers would be noticed`;
