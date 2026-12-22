/**
 * The per-second points of a finished load test, fitted to at most `max` points: a test longer than that gets wider
 * buckets (as the results of a JMeter file do in jtl.ts), so its chart and its report show the whole test, not its last
 * ten minutes. A bucket has the mean rate, the worst p95, the errors summed and the most users of its seconds, at the
 * time of its last second.
 */
export interface SeriesPoint {
  t: number;
  rps: number;
  p95: number;
  errors: number;
  vus: number;
}

export function fitSeries(series: ReadonlyArray<SeriesPoint>, max = 600): SeriesPoint[] {
  if (series.length <= max) return series.slice();
  const width = Math.ceil(series.length / max);
  const out: SeriesPoint[] = [];
  for (let i = 0; i < series.length; i += width) {
    const part = series.slice(i, i + width);
    out.push({
      t: part[part.length - 1]!.t,
      rps: Math.round((part.reduce((n, p) => n + p.rps, 0) / part.length) * 100) / 100,
      p95: part.reduce((m, p) => Math.max(m, p.p95), 0),
      errors: part.reduce((n, p) => n + p.errors, 0),
      vus: part.reduce((m, p) => Math.max(m, p.vus), 0),
    });
  }
  return out;
}
