import { xmlText } from '../report/reports.js';
import type { LoadSnapshot } from './load.js';
import type { ThresholdResult } from './thresholds.js';

/**
 * The verdict of a load test as JUnit, for the test tab of a CI server: a test case per pass/fail rule, or (without
 * rules) one that says whether more than 5% of the requests failed, and one more when the run was stopped or got worse
 * than its baseline (`failure`). It says what the exit code of `testpion load` says.
 */
export function loadJunitXml(o: { name: string; snapshot: LoadSnapshot; startedAt: string; durationSec: number; thresholds?: ThresholdResult[]; failure?: string }): string {
  const s = o.snapshot;
  const pct = (n: number) => `${(n * 100).toFixed(2)}%`;
  const cases = o.thresholds?.length
    ? o.thresholds.map((t) => ({ name: t.expr, message: t.passed ? undefined : `${t.expr}: it was ${t.actual === undefined ? 'not measured' : `${Number(t.actual.toFixed(2))}${t.percent ? '%' : ''}`}` }))
    : [{ name: 'error rate at most 5%', message: s.errorRate > 0.05 ? `${pct(s.errorRate)} of ${s.requests} requests failed` : undefined }];
  if (o.failure) cases.push({ name: 'the run', message: o.failure });
  const failed = cases.filter((c) => c.message !== undefined).length;
  const head = `name="${xmlText(o.name)}" tests="${cases.length}" failures="${failed}" errors="0" skipped="0" time="${o.durationSec.toFixed(3)}"`;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites ${head}>`,
    `  <testsuite ${head} timestamp="${xmlText(o.startedAt)}">`,
    ...cases.map((c) => {
      const open = `    <testcase name="${xmlText(c.name)}" classname="${xmlText(o.name)}" time="0"`;
      return c.message === undefined ? `${open}/>` : `${open}><failure message="${xmlText(c.message)}"/></testcase>`;
    }),
    '  </testsuite>',
    '</testsuites>',
    '',
  ].join('\n');
}
