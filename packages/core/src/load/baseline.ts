import { ApsError } from '../errors.js';
import type { LoadRunRecord } from './history.js';

/**
 * "Is this build slower than the last?" as a rule a pipeline can fail on: the numbers of a load test beside those of an
 * earlier one (its baseline), each with its change and whether the change is a regression.
 *
 * A load test is never the same twice, so a change counts only past a tolerance (10% unless said otherwise), and the error
 * rate is compared in points, not in percent of itself (0.1% to 0.2% is not "twice as bad" in any way that matters).
 * The two runs must be the same test to mean anything: a different number of users or duration is said in `notes`.
 */

/** The numbers compared: what a results file (`--json`), a history record and a snapshot all have. */
export interface LoadNumbers {
  p50: number;
  p95: number;
  p99: number;
  /** Requests a second. */
  throughput: number;
  /** 0 … 1. */
  errorRate: number;
  virtualUsers?: number;
  durationSec?: number;
  name?: string;
  startedAt?: string;
  id?: string;
}

export interface LoadComparisonRow {
  metric: 'p50' | 'p95' | 'p99' | 'throughput' | 'errorRate';
  label: string;
  base: number;
  now: number;
  /** Percent of the baseline (latency, throughput); points for the error rate. */
  change: number;
  unit: '%' | 'points';
  regressed: boolean;
}

export interface LoadComparison {
  baseline: { id?: string; name?: string; startedAt?: string };
  tolerancePct: number;
  rows: LoadComparisonRow[];
  regressed: boolean;
  /** What makes the two runs hard to compare (other users, another duration). */
  notes: string[];
}

const round = (n: number, d = 1) => Math.round(n * 10 ** d) / 10 ** d;

/** A percentage a person gave for `--tolerance` (0 to 1000). */
export function parseTolerance(text: unknown): number {
  const n = Number(String(text ?? '').replace(/%$/, ''));
  if (!Number.isFinite(n) || n < 0 || n > 1000) throw new ApsError('ValidationError', `--tolerance is a percentage, for example 10 (a change within 10% is not a regression), not "${String(text).slice(0, 30)}"`);
  return n;
}

/**
 * What can be read as the numbers of a load test: a results file written with `--json` (latency: { p50 … }, throughput,
 * errorRate), or a record of the load history (p50 … on the record itself).
 */
export function loadNumbersOf(x: unknown): LoadNumbers {
  const o = (x ?? {}) as Record<string, unknown>;
  const lat = (o.latency ?? o) as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  const p95 = num(lat.p95);
  const throughput = num(o.throughput);
  const errorRate = num(o.errorRate);
  if (p95 === undefined || throughput === undefined || errorRate === undefined) throw new ApsError('ValidationError', 'The baseline is not the results of a load test (no p95, throughput and errorRate in it): give a file written with testpion load … --json, or the id of a run in the load history');
  return {
    p50: num(lat.p50) ?? 0,
    p95,
    p99: num(lat.p99) ?? p95,
    throughput,
    errorRate,
    ...(num(o.virtualUsers) !== undefined ? { virtualUsers: num(o.virtualUsers) } : {}),
    ...(num(o.durationSec) !== undefined ? { durationSec: num(o.durationSec) } : {}),
    ...(typeof o.name === 'string' ? { name: o.name } : typeof o.source === 'string' ? { name: o.source } : {}),
    ...(typeof o.startedAt === 'string' ? { startedAt: o.startedAt } : {}),
    ...(typeof o.id === 'string' ? { id: o.id } : {}),
  };
}

/** The run of the history a new run is compared with: by id, or (`last`) the latest one of the same saved test, else of the same name. */
export function baselineFromHistory(history: LoadRunRecord[], which: string, of: { savedId?: string; name?: string }): LoadRunRecord | undefined {
  if (which !== 'last') return history.find((r) => r.id === which);
  const newestFirst = [...history].sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0));
  return (of.savedId ? newestFirst.find((r) => r.savedId === of.savedId) : undefined) ?? (of.name ? newestFirst.find((r) => r.name === of.name) : undefined);
}

/**
 * The comparison. Slower is a regression for latency (p50, p95, p99 above the baseline by more than the tolerance, and by at
 * least 1 ms: 2 ms against 1 ms is noise), lower for throughput; the error rate regresses when it rose by more than one
 * point per 10% of tolerance (1 point at the usual 10%).
 */
export function compareLoadRuns(base: LoadNumbers, now: LoadNumbers, tolerancePct = 10): LoadComparison {
  const pct = (b: number, n: number) => (b > 0 ? round(((n - b) / b) * 100) : n > 0 ? 100 : 0);
  const latency = (metric: 'p50' | 'p95' | 'p99'): LoadComparisonRow => {
    const change = pct(base[metric], now[metric]);
    return { metric, label: `${metric} latency (ms)`, base: base[metric], now: now[metric], change, unit: '%', regressed: change > tolerancePct && now[metric] - base[metric] >= 1 };
  };
  const through = pct(base.throughput, now.throughput);
  const points = round((now.errorRate - base.errorRate) * 100, 2);
  const rows: LoadComparisonRow[] = [
    latency('p50'),
    latency('p95'),
    latency('p99'),
    { metric: 'throughput', label: 'throughput (req/s)', base: base.throughput, now: now.throughput, change: through, unit: '%', regressed: through < -tolerancePct },
    { metric: 'errorRate', label: 'error rate (%)', base: round(base.errorRate * 100, 2), now: round(now.errorRate * 100, 2), change: points, unit: 'points', regressed: points > tolerancePct / 10 },
  ];
  const notes: string[] = [];
  if (base.virtualUsers !== undefined && now.virtualUsers !== undefined && base.virtualUsers !== now.virtualUsers) notes.push(`the baseline ran ${base.virtualUsers} users, this run ${now.virtualUsers}`);
  if (base.durationSec !== undefined && now.durationSec !== undefined && base.durationSec !== now.durationSec) notes.push(`the baseline ran ${base.durationSec} s, this run ${now.durationSec} s`);
  return { baseline: { ...(base.id ? { id: base.id } : {}), ...(base.name ? { name: base.name } : {}), ...(base.startedAt ? { startedAt: base.startedAt } : {}) }, tolerancePct, rows, regressed: rows.some((r) => r.regressed), notes };
}
