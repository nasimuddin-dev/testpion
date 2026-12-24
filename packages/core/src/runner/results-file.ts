/** Reading a run's results.jsonl: kept apart from the runner, so what only reads results does not load everything that runs a test. */
import { existsSync } from 'node:fs';
import { fileLines } from '../util/file-lines.js';
import type { TestResult } from '../model/types.js';

/**
 * A line of results.jsonl that is a result (an object with its id and status; checks a list when given, else none):
 * every reader (history, triage, flaky analysis, reports) can rely on the shape, whatever a damaged or edited file holds.
 */
function asResult(v: unknown): TestResult | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const r = v as Partial<TestResult>;
  if (typeof r.id !== 'string' || typeof r.status !== 'string') return undefined;
  if (r.checks !== undefined && !Array.isArray(r.checks)) return undefined;
  return (Array.isArray(r.checks) ? r : { ...r, checks: [] }) as TestResult;
}

/**
 * The JSON text a line holds for `text` when it is a plain ASCII word-ish text that every JSON writer spells the same way
 * (so a line that does not contain it cannot hold `text` as a value), else undefined: no cheap test is safe for it.
 */
export function jsonNeedle(text: string): string | undefined {
  return text && /^[A-Za-z0-9 _.:@#()-]+$/.test(text) ? JSON.stringify(text) : undefined;
}

/**
 * A run's results, streamed. With `contains` (a `jsonNeedle`), lines without that text are skipped before they are parsed:
 * looking for one test in a file of thousands costs a search of each line, not a parse of each.
 */
export async function readResultsFile(path: string, o: { contains?: string } = {}): Promise<AsyncGenerator<TestResult>> {
  const contains = o.contains;
  async function* gen() {
    if (!existsSync(path)) return;
    const rl = fileLines(path);
    for await (const line of rl) {
      if (contains !== undefined && !line.includes(contains)) continue;
      if (!line.trim()) continue;
      let r: TestResult | undefined;
      try {
        r = asResult(JSON.parse(line));
      } catch {
        /* partially written last line after a crash — ignore */
      }
      if (r) yield r; // anything else (null, a number, an object that is not a result) is not a result: skipped
    }
  }
  return gen();
}
