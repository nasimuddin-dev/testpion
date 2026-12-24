/**
 * The prompt optimisation loop: an evaluation is run, its failing cases go to the AI task `optimize-prompt`, the rewrite is run on
 * the same cases, and so on for a few rounds. What it finds is saved as a prompt VERSION beside the others, with its run; the
 * evaluation keeps its prompt until a person makes the version current (runner/prompt-versions.ts).
 *
 * A rewrite can learn the cases instead of the task. So with enough cases about a third are held back: the model never sees them,
 * and a rewrite that does better on the shown cases but worse on the held-back ones is not saved.
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { EngineContext } from '../engine.js';
import { ApsError } from '../errors.js';
import { capRunOptions, estimateEvaluation, formatEstimateUsd, spendPlan, type EvalEstimate, type SpendPlan } from '../eval/llm-estimate.js';
import { evalCaseKey, failureOf } from '../eval/report.js';
import { runAiTask, type AiRunDeps } from '../ai/tasks/run.js';
import type { RunSummary, TestResult } from '../model/types.js';
import type { WorkspaceStore } from '../storage/workspace.js';
import { shortId } from '../util/ids.js';
import { savePromptVersion } from './prompt-versions.js';
import { recordRun } from './run-records.js';
import { runTests } from './runner.js';
import { evaluationTests, findSavedEvaluation, promptHashOf, type SavedEvaluation } from './saved-evaluations.js';

export const DEFAULT_ROUNDS = 3;
export const MAX_ROUNDS = 8;
/** Under this many cases none are held back: the rest would say too little. */
export const HOLD_BACK_FROM = 9;
const SHOWN_FAILURES = 8;
const SHOWN_PASSING = 3;

type Wording = Pick<SavedEvaluation, 'prompt' | 'system'>;

export interface OptimizeScore {
  passed: number;
  total: number;
  /** The cases the rewrites are written from, and the ones they never saw (0 of 0 when none are held back). */
  shown: { passed: number; total: number };
  heldBack: { passed: number; total: number };
}

export interface OptimizeRound {
  /** 0 is the prompt as it is. */
  round: number;
  runId: string;
  score: OptimizeScore;
  prompt: string;
  system?: string;
  /** What the model says it changed. */
  changes?: string;
  /** It became the best so far. */
  better: boolean;
}

export interface OptimizeResult {
  evaluation: string;
  rounds: OptimizeRound[];
  /** The version saved, when one did better. */
  saved?: { id: string; name: string; round: number };
  /** What came out, in a few sentences. */
  text: string;
  /** Why it ended before its last round. */
  stopped?: string;
  costUsd: number;
}

export type OptimizeProgress = { step: 'run' | 'rewrite'; round: number; rounds: number; done?: number; cases?: number };

export interface OptimizePlan extends SpendPlan {
  rounds: number;
  cases: number;
  heldBack: number;
  calls: number;
  costUsd?: number;
  summary: string;
}

const roundsOf = (n?: number): number => {
  if (n === undefined) return DEFAULT_ROUNDS;
  if (!Number.isInteger(n) || n < 1 || n > MAX_ROUNDS) throw new ApsError('ValidationError', `Rounds must be a whole number from 1 to ${MAX_ROUNDS}`);
  return n;
};
const heldBackOf = (cases: number) => (cases >= HOLD_BACK_FROM ? Math.floor(cases / 3) : 0);

/** The evaluation this works on: one with a prompt of its own, cases and checks. */
export function optimizable(store: WorkspaceStore, ref: string, limit?: number): ReturnType<typeof findSavedEvaluation> {
  const d = findSavedEvaluation(store, ref);
  if (d.type === 'rag') throw new ApsError('ValidationError', 'A bot with sources has no prompt of its own to improve: the bot answers', { suggestions: [] });
  if (!d.evaluators?.length) throw new ApsError('ValidationError', `"${d.name}" has no checks: nothing says which prompt is better`, { suggestions: ['Add a check to the evaluation first.'] });
  return limit ? { ...d, limit } : d;
}

/** What it takes at most: every round runs all the cases once more. The rewrites themselves come on top, one call a round. */
export function optimizePlan(services: Parameters<typeof estimateEvaluation>[0], d: SavedEvaluation, o: { rounds?: number; maxCostUsd?: number } = {}): OptimizePlan {
  const rounds = roundsOf(o.rounds);
  const est: EvalEstimate = estimateEvaluation(services, d);
  if (!est.cases) throw new ApsError('ValidationError', `"${d.name}" has no cases`, { suggestions: [] });
  const calls = est.calls * (rounds + 1) + rounds;
  const costUsd = est.costUsd === undefined ? undefined : est.costUsd * (rounds + 1);
  const plan = spendPlan({ costUsd, calls, free: est.free, priced: est.priced }, o.maxCostUsd ?? d.maxCostUsd);
  const heldBack = heldBackOf(est.cases);
  const cost = est.free ? 'free' : costUsd === undefined ? 'cost unknown (the model has no price)' : `about ${formatEstimateUsd(costUsd)}`;
  return {
    ...plan,
    rounds,
    cases: est.cases,
    heldBack,
    calls,
    ...(costUsd !== undefined ? { costUsd } : {}),
    summary: `Up to ${rounds} ${rounds === 1 ? 'rewrite' : 'rewrites'}, each run on ${est.cases} cases: at most ${calls} calls, ${cost}`,
  };
}

/** The keys held back: the same ones every time for the same cases, whatever their order. */
export function heldBackKeys(keys: string[]): Set<string> {
  const h = (k: string) => createHash('sha256').update(k).digest('hex');
  return new Set([...keys].sort((a, b) => h(a).localeCompare(h(b))).slice(0, heldBackOf(keys.length)));
}

const placeholders = (s?: string) => [...new Set([...(s ?? '').matchAll(/\{\{\s*([^{}]+?)\s*\}\}/g)].map((m) => m[1]!))].sort();

/** What is wrong with a rewrite before a case is spent on it. */
export function rewriteProblems(next: Partial<Wording>, was: Wording, tried: ReadonlySet<string>): string[] {
  const out: string[] = [];
  if (!next.prompt?.trim()) return ['The prompt is empty'];
  for (const [label, a, b] of [
    ['prompt', was.prompt, next.prompt],
    ['system prompt', was.system, next.system],
  ] as const) {
    const [had, has] = [placeholders(a), placeholders(b)];
    const lost = had.filter((p) => !has.includes(p));
    const added = has.filter((p) => !had.includes(p));
    if (lost.length) out.push(`The ${label} lost ${lost.map((p) => `{{${p}}}`).join(', ')}: keep every placeholder`);
    if (added.length) out.push(`The ${label} has ${added.map((p) => `{{${p}}}`).join(', ')}, which the cases do not fill in`);
    // what TestPion hid before sending must not come back as the prompt's own text
    if (/\[REDACTED|\*\*\*/.test(b ?? '') && !/\[REDACTED|\*\*\*/.test(a ?? ''))
      out.push(`The ${label} contains a value TestPion had hidden ([REDACTED] or ***): leave that part out or describe it in words`);
  }
  if (!out.length && tried.has(promptHashOf({ prompt: next.prompt, system: next.system }))) out.push('This wording was tried already: change something');
  return out;
}

const cut = (s: string | undefined, n: number) => (s && s.length > n ? `${s.slice(0, n)} …` : s);
const of = (s: { passed: number; total: number }) => `${s.passed} of ${s.total}`;

interface Scored {
  runId: string;
  score: OptimizeScore;
  results: TestResult[];
  costUsd: number;
  stopped: boolean;
}

export interface OptimizeDeps {
  store: WorkspaceStore;
  ctx: Pick<EngineContext, 'services'>;
  ai: AiRunDeps;
  environment?: string;
  signal?: AbortSignal;
  onProgress?: (p: OptimizeProgress) => void;
  /** A run was recorded (the window refreshes its lists). */
  onRun?: (s: RunSummary) => void;
}

export interface OptimizeOptions {
  evaluation: string;
  rounds?: number;
  maxCostUsd?: number;
  /** Only the first n cases. */
  limit?: number;
}

export async function optimizePrompt(deps: OptimizeDeps, o: OptimizeOptions): Promise<OptimizeResult> {
  const { store, signal } = deps;
  const d = optimizable(store, o.evaluation, o.limit);
  const plan = optimizePlan(deps.ctx.services, d, o);
  const cap = plan.capUsd;
  let spent = 0;
  let held: Set<string> | undefined;

  const cancelled = () => {
    if (signal?.aborted) throw new ApsError('CancelledError', 'Stopped');
  };
  const score = async (w: Wording, round: number): Promise<Scored> => {
    cancelled();
    const { system: _s, ...rest } = d;
    const draft: SavedEvaluation = { ...rest, prompt: w.prompt, ...(w.system ? { system: w.system } : {}) };
    const runId = shortId('run-');
    const dir = store.runDir(runId);
    const results: TestResult[] = [];
    const progress = () => deps.onProgress?.({ step: 'run', round, rounds: plan.rounds, done: results.length, cases: plan.cases });
    progress();
    const capped = capRunOptions(
      {
        name: d.name,
        runId,
        tests: evaluationTests(draft, { store }),
        concurrency: d.concurrency || 4,
        retries: d.retries ?? 0,
        services: deps.ctx.services,
        signal,
        resultsFile: join(dir, 'results.jsonl'),
        traceMode: 'none',
        environment: deps.environment,
        onEvent: (e) => {
          if (e.type !== 'test-end') return;
          results.push(e.result);
          progress();
        },
      },
      cap === undefined ? undefined : Math.max(cap - spent, 0),
    );
    const summary = await runTests(capped.options);
    const stopped = capped.guard.stopped;
    if (stopped) summary.cancelled = false;
    await recordRun(store, summary, dir);
    deps.onRun?.(summary);
    cancelled();
    const costUsd = summary.costUsd ?? 0;
    spent += costUsd;
    held ??= heldBackKeys(results.map((r) => evalCaseKey(r.id)));
    const count = (list: TestResult[]) => ({ passed: list.filter((r) => r.status === 'passed').length, total: list.length });
    const isHeld = (r: TestResult) => held!.has(evalCaseKey(r.id));
    return { runId, results, costUsd, stopped, score: { ...count(results), shown: count(results.filter((r) => !isHeld(r))), heldBack: count(results.filter(isHeld)) } };
  };

  const rounds: OptimizeRound[] = [];
  const done = (text: string, extra: Partial<OptimizeResult> = {}): OptimizeResult => ({ evaluation: d.name, rounds, text, costUsd: spent, ...extra });

  const start: Wording = { prompt: d.prompt, ...(d.system ? { system: d.system } : {}) };
  const first = await score(start, 0);
  rounds.push({ round: 0, runId: first.runId, score: first.score, ...start, better: false });
  if (first.stopped) return done(`Stopped at the cap of ${formatEstimateUsd(cap!)} before the prompt in use had been run on every case. Nothing was saved.`, { stopped: 'cap' });
  const broken = first.results.filter((r) => r.status === 'error');
  if (broken.length === first.results.length)
    throw new ApsError('ConfigurationError', `No case could be run: ${broken[0]?.error?.message ?? 'every one ended in an error'}`, { suggestions: ['Fix that first: a better prompt cannot help.'] });
  if (first.score.passed === first.score.total) return done(`The prompt in use passes all ${first.score.total} cases: there is nothing to improve. Add harder cases to learn more.`);

  let best: Wording & { scored: Scored; round: number } = { ...start, scored: first, round: 0 };
  const tried = new Set([promptHashOf(start)]);
  const history: Array<{ changes: string; result: string }> = [];
  let stopped: string | undefined;
  for (let round = 1; round <= plan.rounds; round++) {
    const seen = best.scored.results.filter((r) => !held!.has(evalCaseKey(r.id)));
    // a case that could not be run says nothing about the prompt
    const failures = seen.filter((r) => r.status === 'failed').slice(0, SHOWN_FAILURES);
    if (!failures.length) {
      stopped = 'every case that may be shown to the model passes';
      break;
    }
    if (cap !== undefined && spent >= cap) {
      stopped = `the cap of ${formatEstimateUsd(cap)} was reached`;
      break;
    }
    cancelled();
    deps.onProgress?.({ step: 'rewrite', round, rounds: plan.rounds });
    const current: Wording = { prompt: best.prompt, ...(best.system ? { system: best.system } : {}) };
    const r = await runAiTask(deps.ai, {
      task: 'optimize-prompt',
      context: {
        ...current,
        passed: of(best.scored.score.shown),
        failures: failures.map((x) => {
          const f = failureOf(x);
          return {
            sent: cut(f.input, 1500),
            reply: cut(f.got, 800),
            ...(f.expected !== undefined ? { expected: cut(f.expected, 500) } : {}),
            failedChecks: f.failedChecks.map((c) => `${c.name}: ${cut(c.reason ?? c.message, 300)}`),
          };
        }),
        passing: seen
          .filter((x) => x.status === 'passed')
          .slice(0, SHOWN_PASSING)
          .map((x) => ({ sent: cut(x.input, 600), reply: cut(x.output, 300) })),
        ...(history.length ? { tried: history } : {}),
      },
      validate: (v) => rewriteProblems(v as Wording, current, tried),
    });
    spent += r.costUsd ?? 0;
    if (r.problems.length || !r.value) {
      stopped = `the model gave no usable rewrite (${r.problems[0] ?? 'no answer'})`;
      break;
    }
    const v = r.value as { prompt: string; system?: string; changes: string };
    const next: Wording = { prompt: v.prompt, ...(v.system?.trim() ? { system: v.system } : {}) };
    tried.add(promptHashOf(next));
    const s = await score(next, round);
    if (s.stopped) {
      stopped = `the cap of ${formatEstimateUsd(cap!)} was reached`;
      break;
    }
    const better = s.score.shown.passed > best.scored.score.shown.passed && s.score.heldBack.passed >= best.scored.score.heldBack.passed;
    rounds.push({ round, runId: s.runId, score: s.score, ...next, changes: v.changes, better });
    history.push({ changes: cut(v.changes, 400)!, result: `${of(s.score.shown)} passed, before it ${of(best.scored.score.shown)}` });
    if (better) best = { ...next, scored: s, round };
  }

  const ended = stopped ? ` It ended early: ${stopped}.` : '';
  const more = stopped ? { stopped } : {};
  if (!best.round) {
    const overfit = rounds.some((x) => x.round && x.score.shown.passed > first.score.shown.passed);
    const why = overfit
      ? 'A rewrite did better on the cases it was written from but worse on the ones held back, so it learned the cases, not the task.'
      : rounds.length > 1
        ? 'No rewrite did better than the prompt in use.'
        : 'No rewrite was tried.';
    return done(`${why} The prompt in use passes ${of(first.score)}. Nothing was saved.${ended}`, more);
  }
  const winner = rounds.find((x) => x.round === best.round)!;
  // edited or run elsewhere meanwhile: the version is added to the evaluation as it is now
  const names = new Set((findSavedEvaluation(store, d.id).promptVersions ?? []).map((x) => x.name.toLowerCase()));
  const id = promptHashOf(best);
  const same = (findSavedEvaluation(store, d.id).promptVersions ?? []).find((x) => x.id === id);
  let name = 'Improved by AI';
  for (let i = 2; names.has(name.toLowerCase()); i++) name = `Improved by AI (${i})`;
  const version = same ?? savePromptVersion(store, { evaluation: d.id, name, note: cut(winner.changes, 500), prompt: best.prompt, system: best.system });
  const gain = best.scored.score.passed - first.score.passed;
  const h = best.scored.score.heldBack;
  const doubt = !h.total ? ` With only ${best.scored.score.total} cases none were held back, so it may fit these cases more than the task.` : '';
  const chance = gain === 1 ? ' One case more can be chance: run it again before you rely on it.' : '';
  return done(
    `"${version.name}" passes ${of(best.scored.score)}; the prompt in use passes ${of(first.score)}.${h.total ? ` On the ${h.total} cases the model never saw: ${h.passed}, before ${first.score.heldBack.passed}.` : ''} It is saved as a version; the evaluation still uses its own prompt until you make the version current.${doubt}${chance}${ended}`,
    { saved: { id: version.id, name: version.name, round: best.round }, ...more },
  );
}
