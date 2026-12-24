/**
 * Could it be chance? Two runs of the same cases, of which some got better and some worse. When neither run is really better, a case that
 * moved is as likely to have moved either way: the exact (binomial) sign test on the cases that moved, two-sided. For pass and
 * fail this is McNemar's exact test. Cases that did not move say nothing about which run is better.
 */
export interface ChanceVerdict {
  /** How often a difference this large (or larger) comes from chance alone, 0 to 1. */
  p: number;
  /** p < 0.05. */
  real: boolean;
  text: string;
}

export function chanceOf(better: number, worse: number): ChanceVerdict | undefined {
  const n = better + worse;
  if (!n) return undefined;
  const k = Math.min(better, worse);
  // the sum of C(n, i) / 2^n for i <= k, in logarithms: 2^n does not fit a number for a large n
  let logC = 0;
  let sum = 0;
  for (let i = 0; i <= k; i++) {
    if (i) logC += Math.log(n - i + 1) - Math.log(i);
    sum += Math.exp(logC - n * Math.LN2);
  }
  const p = Math.min(1, 2 * sum);
  const real = p < 0.05;
  const share = p < 0.001 ? 'less than 0.1%' : `${p < 0.1 ? Math.round(p * 1000) / 10 : Math.round(p * 100)}%`;
  // six cases that all moved one way is the least that can pass
  const text = real ? `Unlikely to be chance (${share})` : n < 6 ? `Could be chance: only ${n} case${n === 1 ? '' : 's'} moved` : `Could be chance (${share})`;
  return { p: Math.round(p * 10_000) / 10_000, real, text };
}
