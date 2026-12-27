/** A round number at or above v (1, 2, 5 × 10ⁿ) for an axis maximum. */
export const niceMax = (v: number) => {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  const f = v / p;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p;
};

/** A duration for an axis tick: 0.5 ms, 250 ms, 1 s, 2.5 s (no trailing zeros; under 10 ms with its decimals, so half of 1 ms is not a second "1 ms"). */
export const axisMs = (ms: number) => (ms < 1000 ? `${ms < 10 ? Number(ms.toFixed(2)) : Math.round(ms)} ms` : `${Number((ms / 1000).toFixed(2))} s`);
