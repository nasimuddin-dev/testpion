import { describe, expect, it } from 'vitest';
import { rateLimitOf, runChecks, type CheckContext } from '../../packages/core/src/index.js';

const NOW = Date.parse('2026-12-28T12:00:00Z');
const of = (h: Record<string, string>) => rateLimitOf(Object.entries(h), NOW);

describe('rate limit headers', () => {
  it('nothing said, nothing told', () => {
    expect(of({ 'content-type': 'text/html', date: 'Mon, 28 Dec 2026 12:00:00 GMT' })).toBeUndefined();
    expect(of({ 'x-ratelimit-limit': 'unlimited', ratelimit: 'garbage', 'x-ratelimit-resource': 'core' })).toBeUndefined();
  });

  it('the IETF draft, now and in its older forms', () => {
    expect(of({ 'RateLimit-Policy': '"burst";q=100;w=60, "daily, all";q=1000;w=86400', RateLimit: '"daily, all";r=50;t=3600, "burst";r=90;t=12' })).toEqual({
      limits: [
        { name: 'daily, all', limit: 1000, windowSeconds: 86400, remaining: 50, resetSeconds: 3600 },
        { name: 'burst', limit: 100, windowSeconds: 60, remaining: 90, resetSeconds: 12 },
      ],
      low: true,
      text: 'daily, all: 50 of 1,000 left per 24 h, full again in 60 min · burst: 90 of 100 left per 60 s, full again in 12 s',
    });
    expect(of({ ratelimit: 'limit=100, remaining=50, reset=5', 'ratelimit-policy': '100;w=60' })!.limits).toEqual([{ limit: 100, remaining: 50, resetSeconds: 5, windowSeconds: 60 }]);
    expect(of({ 'ratelimit-limit': '10, 10;w=1, 50;w=60', 'ratelimit-remaining': '9', 'ratelimit-reset': '1' })!.limits).toEqual([{ limit: 10, remaining: 9, resetSeconds: 1, windowSeconds: 1 }]);
    expect(of({ 'ratelimit-remaining': '9', 'ratelimit-policy': '10;w=1, 50;w=60' })!.limits).toEqual([{ remaining: 9, limit: 10, windowSeconds: 1 }, { limit: 50, windowSeconds: 60 }]);
  });

  it('GitHub, Kong, OpenAI, Anthropic, RapidAPI', () => {
    expect(of({ 'X-RateLimit-Limit': '5000', 'X-RateLimit-Remaining': '4999', 'X-RateLimit-Used': '1', 'X-RateLimit-Reset': String(NOW / 1000 + 90), 'X-RateLimit-Resource': 'core' })).toMatchObject({ low: false, limits: [{ limit: 5000, remaining: 4999, resetSeconds: 90 }] });
    expect(of({ 'x-ratelimit-limit-minute': '20', 'x-ratelimit-remaining-minute': '1' })).toMatchObject({ low: true, text: 'minute: 1 of 20 left', limits: [{ name: 'minute', windowSeconds: 60 }] });
    expect(of({ 'x-ratelimit-limit-tokens': '150000', 'x-ratelimit-remaining-tokens': '149984', 'x-ratelimit-reset-tokens': '6m0s', 'x-ratelimit-limit-requests': '60', 'x-ratelimit-remaining-requests': '59', 'x-ratelimit-reset-requests': '20ms' })!.limits).toEqual([
      { name: 'requests', limit: 60, remaining: 59, resetSeconds: 0.02 },
      { name: 'tokens', limit: 150000, remaining: 149984, resetSeconds: 360 },
    ]);
    expect(of({ 'anthropic-ratelimit-input-tokens-limit': '1000', 'anthropic-ratelimit-input-tokens-remaining': '0', 'anthropic-ratelimit-input-tokens-reset': '2026-12-28T12:00:30Z' })!.limits).toEqual([{ name: 'input-tokens', limit: 1000, remaining: 0, resetSeconds: 30 }]);
    expect(of({ 'x-ratelimit-requests-limit': '100', 'x-ratelimit-requests-remaining': '40' })!.limits).toEqual([{ name: 'requests', limit: 100, remaining: 40 }]);
    // only what is used is said; milliseconds since 1970; a moment that has passed
    expect(of({ 'x-rate-limit-limit': '10', 'x-rate-limit-used': '4', 'x-rate-limit-reset': String(NOW + 1500) })!.limits).toEqual([{ limit: 10, remaining: 6, resetSeconds: 1.5 }]);
    expect(of({ 'x-ratelimit-remaining': '-3', 'x-ratelimit-reset': String(NOW / 1000 - 60) })!.limits).toEqual([{ remaining: 0, resetSeconds: 0 }]);
  });

  it('the same limit in two spellings is told once', () => {
    expect(of({ 'x-ratelimit-limit': '10', 'x-ratelimit-remaining': '4', 'ratelimit-limit': '10', 'ratelimit-remaining': '4', 'ratelimit-reset': '7' })!.limits).toEqual([{ limit: 10, remaining: 4, resetSeconds: 7 }]);
    expect(of({ 'x-ratelimit-limit': '10', 'x-ratelimit-remaining': '4', 'x-ratelimit-limit-tokens': '10', 'x-ratelimit-remaining-tokens': '4' })!.limits).toHaveLength(2);
  });

  it('Retry-After, by the clock of the server', () => {
    expect(of({ 'retry-after': '120' })).toEqual({ limits: [], retryAfterSeconds: 120, low: true, text: 'the server asks to wait 2 min' });
    expect(of({ date: 'Mon, 28 Dec 2026 10:00:00 GMT', 'retry-after': 'Mon, 28 Dec 2026 10:00:05 GMT' })!.retryAfterSeconds).toBe(5);
    expect(of({ 'retry-after': 'soon' })).toBeUndefined();
  });

  it('a hostile header costs little', () => {
    const started = Date.now();
    rateLimitOf([['ratelimit', '"a\\"'.repeat(200_000)], ['x-ratelimit-reset', '1m'.repeat(200_000)], ['x-ratelimit-limit-' + 'a-limit'.repeat(50_000), '1'], ...Array.from({ length: 20_000 }, (_, i) => [`x-ratelimit-remaining-k${i}`, '1'] as [string, string])], NOW);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(rateLimitOf(Array.from({ length: 500 }, (_, i) => [`x-ratelimit-remaining-k${i}`, '1'] as [string, string]), NOW)!.limits).toHaveLength(50);
  });

  it('the check: enough left', async () => {
    const ctx: CheckContext = { testType: 'http', status: 200, body: '', text: '', headers: [['x-ratelimit-limit-tokens', '100'], ['x-ratelimit-remaining-tokens', '8'], ['x-ratelimit-limit-requests', '9'], ['x-ratelimit-remaining-requests', '9']] };
    const run = async (c: Record<string, unknown>, headers = ctx.headers) => (await runChecks([{ type: 'rate-limit', ...c }], { ...ctx, headers }))[0]!;
    expect(await run({})).toMatchObject({ passed: true, actual: 8 });
    expect(await run({ min: 9 })).toMatchObject({ passed: false, actual: 8 });
    expect(await run({ min: 9, metric: 'Requests' })).toMatchObject({ passed: true, actual: 9 });
    expect((await run({ metric: 'images' })).message).toBe('the response has no rate limit "images" (it has tokens, requests)');
    expect((await run({}, [])).message).toBe('the response does not say what is left of a rate limit');
    expect((await run({}, [['ratelimit-limit', '5']])).message).toMatch(/not what is left of it \(limit 5\)/);
  });
});
