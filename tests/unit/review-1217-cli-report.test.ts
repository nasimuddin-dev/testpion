/**
 * Review of 2026-12-17, the command line and the reports: what is typed is checked before a run (numbers, reporters,
 * the baseline's name, headers), a stop signal of a CI server is heard, `load` answers as JSON like every command, the
 * HTML report escapes every field, and a score where lower is better is not averaged with one where higher is.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildProgram } from '../../packages/cli/src/index.js';
import { commandPath, JSON_MEANS_JSONL, leafCommands } from '../../packages/cli/src/contract.js';
import { executeCollectionRun, executeRun } from '../../packages/cli/src/run.js';
import { CliError, EXIT, headerOption, numberOption, onStopSignals, reporterNames } from '../../packages/cli/src/shared.js';
import { compareToBaseline, createBaseline, meanScore } from '../../packages/core/src/report/regression';
import { writeHtmlReport, writeMarkdownReport, writeReports } from '../../packages/core/src/report/reports';
import { WorkspaceStore } from '../../packages/core/src/storage/workspace';
import type { CheckResult, RunSummary, TestResult } from '../../packages/core/src/model/types';
import { tempDir } from '../helpers.js';

const tmp = tempDir('tp-review-cli-');
afterAll(() => tmp.cleanup());

const configError = (fn: () => unknown, message: RegExp) => {
  let thrown: unknown;
  try {
    fn();
  } catch (e) {
    thrown = e;
  }
  expect(thrown).toBeInstanceOf(CliError);
  expect((thrown as CliError).exitCode).toBe(EXIT.CONFIG_ERROR);
  expect((thrown as Error).message).toMatch(message);
};
const rejectsConfig = async (p: Promise<unknown>, message: RegExp) => {
  const e = await p.then(
    () => undefined,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(CliError);
  expect((e as CliError).exitCode).toBe(EXIT.CONFIG_ERROR);
  expect((e as Error).message).toMatch(message);
};

describe('numbers an option takes', () => {
  it('a whole number, or a configuration error: never NaN', () => {
    expect(numberOption('4', '-c', 1)).toBe(4);
    expect(numberOption(' 30000 ', '--timeout', 1)).toBe(30000);
    expect(numberOption(undefined, '-c', 1)).toBeUndefined();
    expect(numberOption(0, '--retries')).toBe(0);
    for (const bad of ['abc', '30s', '1.5', '-1', 'NaN', '1e3', '0x10']) configError(() => numberOption(bad, '--concurrency', 1), /--concurrency is a whole number of 1 or more/);
    configError(() => numberOption('0', '--concurrency', 1), /1 or more/);
  });

  it('test / run refuse them before anything runs (-c abc used to wait for ever)', async () => {
    await rejectsConfig(executeRun([], { concurrency: 'abc', reporter: ['console'] } as never), /--concurrency is a whole number/);
    await rejectsConfig(executeRun([], { retries: 'two', reporter: ['console'] } as never), /--retries is a whole number/);
    await rejectsConfig(executeRun([], { timeout: '30s', reporter: ['console'] } as never), /--timeout is a whole number/);
    await rejectsConfig(executeCollectionRun('nothing', { timeout: '5s', reporter: ['console'] } as never), /--timeout is a whole number/);
    await rejectsConfig(executeCollectionRun('nothing', { delayRequest: 'soon', reporter: ['console'] } as never), /--delay-request is a whole number/);
  });
});

describe('reporters and the baseline are checked before the run', () => {
  it('reporter names: apart, joined by commas, cli for console; an unknown one is a configuration error', () => {
    expect(reporterNames(['console', 'junit'])).toEqual(['console', 'junit']);
    expect(reporterNames(['cli,junit', 'HTML'])).toEqual(['console', 'junit', 'html']);
    expect(reporterNames(['junit', 'junit', 'md'])).toEqual(['junit', 'markdown']);
    expect(reporterNames(undefined)).toEqual([]);
    configError(() => reporterNames(['junit', 'jnuit']), /Unknown reporter: jnuit\. Reporters: console, junit, json, html, markdown, sarif, ctrf, allure/);
  });

  it('test / run / run-collection refuse an unknown reporter before anything runs', async () => {
    await rejectsConfig(executeRun([], { reporter: ['xunit'] } as never), /Unknown reporter: xunit/);
    await rejectsConfig(executeCollectionRun('nothing', { reporter: ['console'], reporters: ['cli,teamcity'] } as never), /Unknown reporter: teamcity/);
  });

  it('a baseline that is not saved is said before the run', async () => {
    const ws = WorkspaceStore.create(join(tmp.dir, 'ws'), 'Review');
    ws.close();
    await rejectsConfig(executeRun([], { workspace: join(tmp.dir, 'ws'), baseline: 'never-saved', reporter: ['console'] } as never), /No baseline "never-saved"/);
  });

  it('writeReports names a format that does not exist (it was a TypeError of path.join)', async () => {
    async function* none(): AsyncIterable<TestResult> {}
    await expect(writeReports(join(tmp.dir, 'r'), summary(), none, ['junit', 'xunit' as never])).rejects.toThrow(/Unknown report format: xunit/);
  });
});

describe('headers', () => {
  it('Name: value, or a configuration error (a header without a colon was sent garbled)', () => {
    expect(headerOption('Authorization: Bearer a:b')).toEqual({ key: 'Authorization', value: 'Bearer a:b' });
    expect(headerOption('X-Empty:')).toEqual({ key: 'X-Empty', value: '' });
    configError(() => headerOption('Authorization Bearer abc'), /--header is "Name: value"/);
    configError(() => headerOption(': value'), /--header is "Name: value"/);
  });
});

describe('stop signals', () => {
  it('SIGTERM (a cancelled CI job) and SIGBREAK stop a run like Ctrl+C, and the handlers come off again', () => {
    const before = { int: process.listenerCount('SIGINT'), term: process.listenerCount('SIGTERM'), brk: process.listenerCount('SIGBREAK') };
    let stops = 0;
    const off = onStopSignals(() => void stops++);
    expect(process.listenerCount('SIGINT')).toBe(before.int + 1);
    expect(process.listenerCount('SIGTERM')).toBe(before.term + 1);
    expect(process.listenerCount('SIGBREAK')).toBe(before.brk + 1);
    process.emit('SIGTERM');
    expect(stops).toBe(1);
    off();
    expect(process.listenerCount('SIGINT')).toBe(before.int);
    expect(process.listenerCount('SIGTERM')).toBe(before.term);
    expect(process.listenerCount('SIGBREAK')).toBe(before.brk);
  });

  it('test, run-collection and load listen for them', () => {
    const source = (f: string) => readFileSync(join(__dirname, '../../packages/cli/src', f), 'utf8');
    expect(source('run.ts').match(/onStopSignals\(onSigint\)/g)).toHaveLength(2);
    expect(source('commands/run.ts')).toMatch(/onStopSignals\(onSigint\)/);
  });
});

describe('load as JSON', () => {
  const program = buildProgram();
  const load = leafCommands(program).find((c) => commandPath(program, c) === 'load')!;

  it('--json takes a file (as before) or stands alone (the envelope)', () => {
    const json = load.options.find((o) => o.long === '--json')!;
    expect(json.optional).toBe(true);
    expect(json.required).toBe(false);
    expect(load.options.some((o) => o.long === '--jsonl')).toBe(true);
  });

  it('load agent --json prints lines: its code at once, not an envelope that never comes', () => {
    expect(JSON_MEANS_JSONL.has('load agent')).toBe(true);
  });
});

function summary(o: Partial<RunSummary> = {}): RunSummary {
  const latency = { count: 1, min: 1, max: 1, mean: 1, p50: 1, p90: 1, p95: 1, p99: 1 };
  return {
    runId: 'run-1',
    name: 'Review',
    startedAt: '2026-12-17T10:00:00.000Z',
    finishedAt: '2026-12-17T10:00:01.000Z',
    durationMs: 1000,
    total: 1,
    passed: 1,
    failed: 0,
    skipped: 0,
    errors: 0,
    latency,
    tokens: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    costUsd: 0,
    cancelled: false,
    scores: {},
    reproducibility: {},
    ...o,
  } as RunSummary;
}
const check = (o: Partial<CheckResult>): CheckResult => ({ type: 'contains', name: 'c', passed: true, message: 'ok', source: 'deterministic', ...o }) as CheckResult;
const result = (o: Partial<TestResult>): TestResult => ({ id: 't1', name: 'T', type: 'http', status: 'passed', durationMs: 1, checks: [], ...o }) as TestResult;

describe('the HTML report', () => {
  it('escapes every field of a result (the results file can come from anywhere)', async () => {
    const evil = '<img src=x onerror=alert(1)>';
    async function* results(): AsyncIterable<TestResult> {
      yield result({
        type: evil as never,
        status: 'passed',
        latencyMs: evil as never,
        tokens: { inputTokens: 0, outputTokens: 0, totalTokens: evil as never },
        costUsd: evil as never,
        checks: [check({ source: evil as never, score: evil as never })],
      });
    }
    const file = join(tmp.dir, 'report.html');
    await writeHtmlReport(file, summary(), results());
    const html = readFileSync(file, 'utf8');
    expect(html).not.toContain(evil);
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    const md = join(tmp.dir, 'report.md');
    await writeMarkdownReport(md, summary(), results());
    expect(readFileSync(md, 'utf8')).toBeTruthy();
  });
});

describe('scores against a baseline', () => {
  const run = (hallucination: number, faithfulness: number) =>
    async function* (): AsyncIterable<TestResult> {
      yield result({ checks: [check({ type: 'claim-hallucination', name: 'claim-hallucination', score: hallucination }), check({ type: 'faithfulness', name: 'faithfulness', score: faithfulness })] });
    };

  it('a score where lower is better counts as its complement: worse on both metrics is worse', () => {
    expect(meanScore(result({ checks: [check({ type: 'claim-hallucination', score: 0.1 }), check({ type: 'faithfulness', score: 0.9 })] }))).toBe(0.9);
    // the plain mean of both of these is 0.5: the worse one read as equal to the better one
    expect(meanScore(result({ checks: [check({ type: 'claim-hallucination', score: 0.4 }), check({ type: 'faithfulness', score: 0.6 })] }))).toBe(0.6);
    expect(meanScore(result({ checks: [check({ type: 'contains', score: 0.25 })] }))).toBe(0.25);
    expect(meanScore(result({ checks: [check({})] }))).toBeUndefined();
  });

  it('more hallucination with less faithfulness is a regression, and less of it is none', async () => {
    const scores = (h: number, f: number) => ({ 'claim-hallucination': { mean: h, count: 1 }, faithfulness: { mean: f, count: 1 } });
    const base = await createBaseline('b', summary({ scores: scores(0.1, 0.9) }), run(0.1, 0.9)());
    expect(base.tests.t1!.score).toBe(0.9);

    const worse = await compareToBaseline(base, summary({ scores: scores(0.4, 0.6) }), run(0.4, 0.6)());
    expect(worse.regressions.map((r) => r.kind)).toContain('score');
    expect(worse.summary.find((r) => r.metric === 'score: claim-hallucination')).toMatchObject({ regressed: true, delta: 0.3 });
    expect(worse.passed).toBe(false);

    // hallucination fell (better) while faithfulness stayed: it used to read as a lower mean, a regression
    const better = await compareToBaseline(base, summary({ scores: scores(0, 0.9) }), run(0, 0.9)());
    expect(better.regressions).toEqual([]);
    expect(better.summary.find((r) => r.metric === 'score: claim-hallucination')).toMatchObject({ regressed: false });
    expect(better.passed).toBe(true);
  });
});
