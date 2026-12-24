import { describe, expect, it } from 'vitest';
import { chanceOf } from '@testpion/core';

describe('could a difference between two runs be chance', () => {
  it('is the exact two-sided sign test on the cases that moved', () => {
    // binomial tables: 2 * P(X <= k), X ~ B(n, 1/2)
    expect(chanceOf(5, 0)).toEqual({ p: 0.0625, real: false, text: 'Could be chance: only 5 cases moved' });
    expect(chanceOf(6, 0)).toEqual({ p: 0.0313, real: true, text: 'Unlikely to be chance (3.1%)' });
    expect(chanceOf(8, 2)).toMatchObject({ p: 0.1094, real: false, text: 'Could be chance (11%)' });
    expect(chanceOf(2, 8)).toMatchObject({ p: 0.1094 });
    expect(chanceOf(4, 4)?.p).toBe(1);
    expect(chanceOf(0, 0)).toBeUndefined();
  });
  it('holds for many cases', () => {
    expect(chanceOf(3000, 2000)).toMatchObject({ real: true, text: 'Unlikely to be chance (less than 0.1%)' });
    const even = chanceOf(5050, 4950)!;
    expect(even.p).toBeGreaterThan(0.31);
    expect(even.p).toBeLessThan(0.33);
  });
});
