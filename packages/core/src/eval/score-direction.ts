/**
 * Which way a score is good. Most checks score "how good" from 0 to 1; a few measure something bad (hallucination, noise
 * sensitivity, a custom metric with `direction: lower`), where 0 is the best. A mean over both kinds, or a difference between
 * two runs, must not read a hallucination rate that rose as an improvement: the scores are first turned into "how good".
 *
 * One definition for the evaluation matrix, the regression report and anything else that averages or compares scores.
 */
import type { CheckResult } from '../model/types.js';
import { round } from '../util/stats.js';
import { resolveMetric } from './rag/metric-registry.js';

/** Whether a lower score is the better one for this check type or evaluator name (the metric registry says so), or for this result (a custom metric keeps its direction in the result). */
export function lowerIsBetter(metric: string, metadata?: Record<string, unknown>): boolean {
  if (metadata?.direction === 'lower') return true;
  if (metadata?.direction === 'higher') return false;
  return typeof metric === 'string' && resolveMetric(metric)?.def.direction === 'lower';
}

/** A check's score as "how good it is" (0 to 1): the score, or 1 − score where lower is better; undefined when the check has no score. */
export function qualityOf(c: Pick<CheckResult, 'type' | 'score' | 'metadata'>): number | undefined {
  if (typeof c.score !== 'number' || !Number.isFinite(c.score)) return undefined;
  return lowerIsBetter(c.type, c.metadata as Record<string, unknown> | undefined) ? 1 - c.score : c.score;
}

/** The mean of the scored checks as "how good" (see `qualityOf`), rounded to 4 decimals; undefined when no check has a score. */
export function qualityScore(checks: ReadonlyArray<Pick<CheckResult, 'type' | 'score' | 'metadata'>> | undefined): number | undefined {
  let sum = 0;
  let n = 0;
  for (const c of checks ?? []) {
    const q = qualityOf(c);
    if (q !== undefined) {
      sum += q;
      n++;
    }
  }
  return n ? round(sum / n, 4) : undefined;
}
