import { describe, expect, it } from 'vitest';
import { runChecks, serverTimingOf, serverTimingText, type CheckContext } from '../../packages/core/src/index.js';

const of = (...v: string[]) => serverTimingOf(v.map((x) => ['Server-Timing', x] as [string, string]));

describe('Server-Timing', () => {
  it('reads names, durations and descriptions, over several headers', () => {
    expect(serverTimingOf([['content-type', 'text/html']])).toEqual([]);
    expect(of('db;dur=53.2;desc="Users, by id; cached \\"no\\"", cache;desc=HIT', 'miss')).toEqual([{ name: 'db', durationMs: 53.2, description: 'Users, by id; cached "no"' }, { name: 'cache', description: 'HIT' }, { name: 'miss' }]);
    // the first of a repeated parameter counts; what is not a duration is left out
    expect(of('a;DUR=1;dur=2, b;dur=abc, c;dur=-4, d;dur="7", ;dur=3, ,')).toEqual([{ name: 'a', durationMs: 1 }, { name: 'b' }, { name: 'c' }, { name: 'd', durationMs: 7 }]);
    expect(serverTimingText(of('db;dur=53.204;desc=Users, cache;desc=HIT, x'))).toBe('db 53.2 ms (Users) · cache: HIT · x');
  });

  it('a hostile header costs little', () => {
    const started = Date.now();
    expect(of('x;desc="' + 'a\\"'.repeat(200_000)).length).toBe(1);
    expect(of(Array.from({ length: 5000 }, (_, i) => `m${i};dur=1`).join(',')).length).toBe(100);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('a budget for one of the server\'s steps', async () => {
    const ctx: CheckContext = { testType: 'http', status: 200, body: '', text: '', headers: [['server-timing', 'db;dur=30, db;dur=25.5, cache;desc=HIT']] };
    const run = async (c: Record<string, unknown>, x = ctx) => (await runChecks([{ type: 'server-timing', ...c }], x))[0]!;
    expect(await run({ metric: 'db', max: 60 })).toMatchObject({ passed: true, actual: 55.5, message: 'server time of db (2 entries) (ms) 55.5 within ≤ 60' });
    expect(await run({ metric: 'DB', max: 50 })).toMatchObject({ passed: false });
    expect((await run({ metric: 'cache', max: 5 })).message).toMatch(/no duration for "cache"/);
    expect((await run({ metric: 'auth', max: 5 })).message).toMatch(/has no "auth" \(it has db, db, cache\)/);
    expect((await run({ metric: 'db', max: 5 }, { ...ctx, headers: [] })).message).toBe('the response has no Server-Timing header');
    expect((await run({ max: 5 })).message).toMatch(/needs metric/);
  });
});
