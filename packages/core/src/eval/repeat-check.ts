/**
 * The `repeat-safe` check: the same request is sent a second time, as a client does after a timeout, and the second
 * answer must be the first one again. It finds an idempotency key that is ignored and a create that runs twice.
 *
 *   - { type: repeat-safe }
 *   - { type: repeat-safe, expected: 409, ignore: ["$.requestId"] }   # a refusal is fine too; paths not compared
 *
 * And `not-modified`: asked again with the ETag (or Last-Modified) of the first answer, the server says 304 and sends no body.
 */
import type { CheckConfig, HttpRequestSpec, HttpResponseData } from '../model/types.js';
import { tryParseJson } from '../util/jsonpath.js';
import { registerCheck, res, short } from './check-registry.js';
import { compareSnapshot, describeDifference } from './snapshot.js';

/** What a second send of the step's request answered. */
export interface RepeatAnswer {
  status: number;
  headers: Array<[string, string]>;
  text: string;
  size: number;
  method: string;
  /** The request carries an Idempotency-Key header. */
  hasKey: boolean;
}

/**
 * What a check context's `repeat` does, for every place that sends a request and then checks it (a run, the editor's Send):
 * the same resolved request again (a {{$uuid}} keeps its value, as in a client that tries again), `headers` in place of its own.
 */
export const repeatOf =
  (spec: HttpRequestSpec, prepared: { method: string; headers: Array<[string, string]> }, send: (spec: HttpRequestSpec) => Promise<{ response: HttpResponseData }>) =>
  async (headers?: Record<string, string>): Promise<RepeatAnswer> => {
    const own = (spec.headers ?? []).filter((h) => !Object.keys(headers ?? {}).some((k) => k.toLowerCase() === h.key.toLowerCase()));
    const { response: r } = await send(headers ? { ...spec, headers: [...own, ...Object.entries(headers).map(([key, value]) => ({ key, value, enabled: true }))] } : spec);
    return { status: r.status, headers: r.headers, size: r.size, text: r.bodyPreview, method: prepared.method, hasKey: prepared.headers.some(([k]) => k.toLowerCase() === 'idempotency-key') };
  };

const headerOf = (headers: Array<[string, string]> | undefined, name: string) => headers?.find(([k]) => k.toLowerCase() === name)?.[1];
const ok2xx = (status: number | undefined) => status !== undefined && status >= 200 && status < 300;
const allows = (expected: unknown, status: number) =>
  (Array.isArray(expected) ? expected : expected === undefined || expected === '' ? [] : [expected]).some((e) => (typeof e === 'string' && /^\dxx$/i.test(e.trim()) ? String(status).startsWith(e.trim()[0]!) : Number(e) === status));

registerCheck('repeat-safe', async (cfg: CheckConfig, ctx) => {
  if (!ctx.repeat) return res(cfg, false, 'the repeat-safe check needs a request it can send again: it works on http steps');
  if (!ok2xx(ctx.status)) return res(cfg, false, `the first answer was ${ctx.status ?? 'none'}: the request was not sent again`, { actual: ctx.status });
  let second: RepeatAnswer;
  try {
    second = await ctx.repeat();
  } catch (e) {
    return res(cfg, false, `the second request got no answer: ${(e as Error).message}`);
  }
  const actual = { first: ctx.status, second: second.status };
  // (only a refusal can be allowed: a second 200 is compared whatever `expected` says)
  if (!ok2xx(second.status) && allows(cfg.expected, second.status)) return res(cfg, true, `the second request answered ${second.status}, as allowed`, { actual });
  // deleted is deleted: "gone" is the usual answer to the second DELETE
  if (second.method === 'DELETE' && (second.status === 404 || second.status === 410)) return res(cfg, true, `the second DELETE answered ${second.status}: it is gone`, { actual });
  if (!ok2xx(second.status)) return res(cfg, false, `the second request answered ${second.status}, the first ${ctx.status}: a client that tries again gets an error (expected: ${second.status} allows it)`, { actual });
  const a = tryParseJson(ctx.text);
  const b = tryParseJson(second.text);
  const ignore = (Array.isArray(cfg.ignore) ? cfg.ignore : cfg.ignore ? [cfg.ignore] : []).map(String);
  const differences = a.ok && b.ok ? compareSnapshot(a.value, b.value, { mode: 'values', strict: true, ignore }).map(describeDifference) : ctx.text === second.text ? [] : [`${short(second.text, 80)}, was ${short(ctx.text, 80)}`];
  if (!differences.length) return res(cfg, true, 'sent twice, the answer is the same', { actual });
  const why = second.method === 'GET' || second.method === 'HEAD' ? '' : second.hasKey ? '. The server may not look at the Idempotency-Key header' : '. It may have been carried out twice';
  return res(cfg, false, `sent twice, the second answer is another one: ${differences.slice(0, 4).join('; ')}${why}`, { actual, metadata: { differences: differences.slice(0, 50) } });
});

registerCheck('not-modified', async (cfg: CheckConfig, ctx) => {
  if (!ctx.repeat) return res(cfg, false, 'the not-modified check needs a request it can send again: it works on http steps');
  if (ctx.status !== 200) return res(cfg, false, `the first answer was ${ctx.status ?? 'none'}: the request was not sent again`, { actual: ctx.status });
  if (!/^(GET|HEAD)$/i.test(ctx.request?.method ?? '')) return res(cfg, false, `the not-modified check is for GET and HEAD, not ${ctx.request?.method}`);
  const etag = headerOf(ctx.headers, 'etag');
  const modified = headerOf(ctx.headers, 'last-modified');
  if (!etag && !modified) return res(cfg, false, 'the answer has no ETag and no Last-Modified header: a client cannot ask whether it changed');
  let second: RepeatAnswer;
  try {
    second = await ctx.repeat(etag ? { 'If-None-Match': etag } : { 'If-Modified-Since': modified! });
  } catch (e) {
    return res(cfg, false, `the second request got no answer: ${(e as Error).message}`);
  }
  const sent = etag ? `If-None-Match: ${short(etag, 60)}` : `If-Modified-Since: ${modified}`;
  const actual = second.status;
  if (actual === 304) return res(cfg, true, `asked again with ${sent}, the server answered 304`, { expected: 304, actual });
  const now = headerOf(second.headers, 'etag');
  const why = etag && now && now !== etag ? `its ETag is ${short(now, 60)} this time: does it change with every answer?` : `it sent ${second.size} bytes again`;
  return res(cfg, false, `asked again with ${sent}, the server answered ${actual}, not 304: ${why}`, { expected: 304, actual });
});
