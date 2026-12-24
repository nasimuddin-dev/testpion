import { ENGINE_VERSION } from '../version.js';
import { createWriteStream, existsSync, mkdirSync, type WriteStream } from 'node:fs';
import { dirname } from 'node:path';
import { startRunMarker } from '../storage/run-marker.js';
import { endWithNewline } from '../util/jsonl-append.js';
import { fileLines } from '../util/file-lines.js';
import type { RunSummary, TestCase, TestResult, TestStatus, Trace } from '../model/types.js';
import { ApsError, isAbortError, normalizeError } from '../errors.js';
import { Tracer } from '../trace/tracer.js';
import { LatencyRecorder, round } from '../util/stats.js';
import { Semaphore, sleep } from '../util/concurrency.js';
import { shortId } from '../util/ids.js';
import type { ExecServices } from './execute.js';
import { evaluateCondition, type StepResponse } from './flow-blocks.js';
import { executeStep } from './execute-step.js';
import { endAndClose } from '../storage/fsutil.js';
import { checkRequirements } from './run-limits.js';
import type { RunRequirements } from '../model/run-limit-types.js';
import { SeedCollector } from './run-seed.js';
import { VariableTracker, type PauseBefore, type PinnedResponse, type RunSeed } from './debug-hooks.js';

export type RunEvent =
  | { type: 'run-start'; runId: string; name: string; startedAt: string }
  | { type: 'test-start'; runId: string; id: string; name: string; attempt: number }
  | { type: 'test-end'; runId: string; result: TestResult }
  | { type: 'progress'; runId: string; completed: number; passed: number; failed: number; skipped: number; errors: number; running: number }
  | { type: 'run-end'; runId: string; summary: RunSummary };

export interface RunOptions {
  name: string;
  tests: AsyncIterable<TestCase> | Iterable<TestCase>;
  setup?: TestCase[];
  teardown?: TestCase[];
  /**
   * Steps (by result id) that only prepare others (a collection rerun's token request): their results are reported
   * with `metadata.setup` but do not count toward the run's totals.
   */
  isSetup?: (id: string) => boolean;
  concurrency?: number;
  retries?: number;
  retryDelayMs?: number;
  timeoutMs?: number;
  services: ExecServices;
  signal?: AbortSignal;
  /**
   * Called once when the run stops early — cancelled, bailed, stopped at a breakpoint, or its results file failed. The
   * steps not started then end without a result, so a source that waits for each result before choosing the next (a
   * collection run) stops waiting here instead of forever.
   */
  onStop?(): void;
  /** Stream results as JSON lines to this file (also used as the checkpoint for `resume`). */
  resultsFile?: string;
  /** Skip tests already present in `resultsFile` and continue the run. */
  resume?: boolean;
  /** Persist traces: all, only failing tests, or none. */
  traceMode?: 'all' | 'failures' | 'none';
  /** Persist a trace. Called in batches off the test path (about every 100 ms and at the end of the run), never per test. */
  onTrace?: (trace: Trace, result: TestResult) => void | Promise<void>;
  /** Wraps each batch of `onTrace` calls, e.g. `(fn) => store.meta.batch(fn)` for one database transaction per batch. */
  traceBatch?: (fn: () => void) => void;
  /** Persist a whole batch without blocking: replaces `onTrace` + `traceBatch` (files written off the main thread, rows in small transactions). */
  onTraceBatch?: (batch: Array<{ trace: Trace; result: TestResult }>) => Promise<void>;
  onEvent?: (e: RunEvent) => void;
  /** The longest the run may take: then it is stopped like a cancelled one (its finally and teardown steps still run) and says what was running. */
  maxDurationMs?: number;
  /** What must be up before the first test; when it is not, runTests throws and nothing has run. */
  requires?: RunRequirements;
  /** With `resume`: what was taken over from the interrupted run. `lost`: variables whose value was not recorded (secrets). */
  onResumed?(info: { done: number; variables: number; lost: string[] }): void;
  environment?: string;
  bail?: boolean;
  runId?: string;
  /** The flow debugger: asked before each step that runs; the run waits for its answer (steps then run one at a time). */
  pauseBefore?: PauseBefore;
  /** Run only these steps (by id); the others are taken as done (passed, or skipped when the seed says their branch was not taken). */
  onlyIds?: Iterable<string>;
  /** Start from an earlier run's state: its variables, responses and conditions (Run from here, replay). */
  seed?: RunSeed;
  /** Answer these steps (by id) with a stored response instead of calling the API: the flow designer's pins, never CLI, CI or monitors. */
  pins?: Record<string, PinnedResponse>;
  /** After each step that ran: its variables and its response as they are (not redacted, not stored), e.g. to seed a later run in memory. */
  onStepEnd?: (id: string, info: { vars?: Record<string, unknown>; response?: StepResponse }) => void;
}

/** Incremental aggregation — never holds all results in memory. */
export class RunAggregator {
  total = 0;
  passed = 0;
  failed = 0;
  skipped = 0;
  errors = 0;
  latency = new LatencyRecorder();
  tokens = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  cost = 0;
  /** What the judge models of the RAG metrics cost (never counted in `cost`, which is the systems under test's own). */
  judgeCost = 0;
  scores = new Map<string, { sum: number; count: number }>();
  files = new Set<string>();

  add(r: TestResult): void {
    this.total++;
    if (r.file && this.files.size < 50) this.files.add(r.file);
    if (r.status === 'passed') this.passed++;
    else if (r.status === 'failed') this.failed++;
    else if (r.status === 'skipped') this.skipped++;
    else this.errors++;
    if (r.latencyMs !== undefined) this.latency.record(r.latencyMs);
    if (r.tokens) {
      this.tokens.inputTokens += r.tokens.inputTokens;
      this.tokens.outputTokens += r.tokens.outputTokens;
      this.tokens.totalTokens += r.tokens.totalTokens;
    }
    if (r.costUsd) this.cost += r.costUsd;
    for (const c of r.checks) {
      const spent = (c.metadata?.judgeUsage as { costUsd?: number } | undefined)?.costUsd;
      if (typeof spent === 'number') this.judgeCost += spent;
      if (typeof c.score !== 'number') continue;
      const s = this.scores.get(c.type) ?? { sum: 0, count: 0 };
      s.sum += c.score;
      s.count++;
      this.scores.set(c.type, s);
    }
  }

  summary(base: { runId: string; name: string; startedAt: string; cancelled: boolean; environment?: string; reproducibility: Record<string, unknown> }): RunSummary {
    const finishedAt = new Date().toISOString();
    return {
      ...base,
      finishedAt,
      durationMs: Date.parse(finishedAt) - Date.parse(base.startedAt),
      total: this.total,
      passed: this.passed,
      failed: this.failed,
      skipped: this.skipped,
      errors: this.errors,
      latency: this.latency.stats(),
      tokens: { ...this.tokens },
      costUsd: round(this.cost, 6),
      ...(this.judgeCost ? { judgeCostUsd: round(this.judgeCost, 6) } : {}),
      scores: Object.fromEntries([...this.scores].map(([k, v]) => [k, { mean: round(v.sum / v.count, 4), count: v.count }])),
      ...(this.files.size ? { files: [...this.files] } : {}),
    };
  }
}

interface Deferred {
  promise: Promise<TestStatus | 'missing'>;
  resolve: (s: TestStatus | 'missing') => void;
}
function deferred(): Deferred {
  let resolve!: Deferred['resolve'];
  const promise = new Promise<TestStatus | 'missing'>((r) => (resolve = r));
  return { promise, resolve };
}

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

/**
 * Execute a stream of tests with bounded concurrency and backpressure.
 * Results are streamed to listeners and to disk; only aggregates are kept in memory.
 */
export async function runTests(opts: RunOptions): Promise<RunSummary> {
  if (opts.requires) await checkRequirements(opts.requires, opts.services, opts.signal);
  const runId = opts.runId ?? shortId('run-');
  const startedAt = new Date().toISOString();
  const agg = new RunAggregator();
  // a debugged run goes one step at a time: a pause holds the run, not one branch of it
  const concurrency = opts.pauseBefore ? 1 : Math.max(1, opts.concurrency ?? 4);
  const sem = new Semaphore(concurrency);
  const ctrl = new AbortController();
  /** Stopped at a pause: the run counts as cancelled. */
  let stopped = false;
  const only = opts.onlyIds ? new Set(opts.onlyIds) : undefined;
  // the designer's pins answer their steps (sub-flows never see them: their step ids are another file's)
  const pins = opts.pins && Object.keys(opts.pins).length ? opts.pins : undefined;
  // the steps run nested flows through this very function (sub-flow steps are handed the runner instead of importing it)
  const services: ExecServices = { ...opts.services, runSubflow: runTests, ...(pins ? { pinned: (id: string) => (Object.hasOwn(pins, id) ? pins[id] : undefined) } : {}) };
  if (opts.seed?.vars) for (const [k, v] of Object.entries(opts.seed.vars)) opts.services.vars.set(k, v, 'runtime');
  const tracker = new VariableTracker(opts.services.vars);
  const onAbort = () => ctrl.abort();
  const signal = ctrl.signal;
  if (opts.onStop) {
    const onStop = opts.onStop;
    signal.addEventListener(
      'abort',
      () => {
        try {
          onStop();
        } catch {
          /* listeners must not break the run */
        }
      },
      { once: true },
    );
  }
  const emit = (e: RunEvent) => {
    try {
      opts.onEvent?.(e);
    } catch {
      /* listeners must not break the run */
    }
  };
  let running = 0;
  /** The steps being run now, and what the run was stopped at when it took longer than it may. */
  const inHand = new Set<string>(); // bounded: the run's concurrency
  let overTime: RunSummary['overTime'];
  const progress = () => emit({ type: 'progress', runId, completed: agg.total, passed: agg.passed, failed: agg.failed, skipped: agg.skipped, errors: agg.errors, running });

  // resume support: results file doubles as checkpoint
  let resumed: RunSeed | undefined;
  const done = new Set<string>();
  const statusById = new Map<string, TestStatus>();
  if (opts.resultsFile && opts.resume) {
    const seed = new SeedCollector(100);
    for await (const r of await readResultsFile(opts.resultsFile)) {
      seed.add(r);
      if (r.metadata?.finally === true) continue; // cleaned up when it stopped: what the rest of the run makes is cleaned up again
      done.add(r.id);
      statusById.set(r.id, r.status);
      if (r.metadata?.setup !== true) agg.add(r);
    }
    resumed = seed.seed();
    // the run goes on with the values its steps had set (a value given for this run wins)
    const given = opts.services.vars.scopeValues('runtime');
    for (const [k, v] of Object.entries(resumed.vars ?? {})) if (!(k in given)) opts.services.vars.set(k, v, 'runtime');
    opts.onResumed?.({ done: done.size, variables: Object.keys(resumed.vars ?? {}).length, lost: seed.lost.filter((k) => opts.services.vars.get(k) === undefined) });
  }
  let out: WriteStream | undefined;
  /**
   * The results file could not be written (a folder in its place, a full disk, no file handles left): the run stops and
   * fails with this, instead of waiting forever for a `drain` a broken stream never sends (and of an unhandled 'error'
   * event, which takes down the process that runs it).
   */
  let outError: Error | undefined;
  // many workers write concurrently: share one drain wait instead of one listener per writer
  let drain: Promise<void> | undefined;
  let drained: (() => void) | undefined;
  let endMarker: (() => void) | undefined;
  if (opts.resultsFile) {
    mkdirSync(dirname(opts.resultsFile), { recursive: true });
    endMarker = startRunMarker(dirname(opts.resultsFile)); // another process's housekeeping leaves a run in progress alone
    if (opts.resume) endWithNewline(opts.resultsFile); // a torn last line must not swallow the first new result
    out = createWriteStream(opts.resultsFile, { flags: opts.resume ? 'a' : 'w' });
    out.on('error', (e) => {
      outError ??= e;
      drained?.();
      ctrl.abort();
    });
  }
  const write = async (r: TestResult) => {
    if (!out || outError || out.destroyed) return;
    if (!out.write(JSON.stringify(r) + '\n') && !outError && !out.destroyed) {
      drain ??= new Promise<void>((res) => {
        drained = () => {
          out!.off('drain', drained!);
          drain = drained = undefined;
          res();
        };
        out!.once('drain', drained);
      });
      await drain;
    }
  };

  emit({ type: 'run-start', runId, name: opts.name, startedAt });

  const deferreds = new Map<string, Deferred>();
  const seen = new Set<string>();
  const dep = (id: string) => deferreds.get(id) ?? deferreds.set(id, deferred()).get(id)!;
  // a result settles only what something is waiting for: a Deferred (a promise) for every result of a 100,000-iteration run was never used
  const settle = (id: string, status: TestStatus) => {
    if (!statusById.has(id)) statusById.set(id, status); // (a step that asks later finds it here)
    deferreds.get(id)?.resolve(status);
  };

  // traces are derived data: queued and written in batches so a test never waits for a file write
  const traceQueue: Array<[Trace, TestResult]> = [];
  let traceTimer: ReturnType<typeof setTimeout> | undefined;
  let traceWrites: Promise<void> = Promise.resolve();
  const flushTraces = (): Promise<void> => {
    if (traceTimer) clearTimeout(traceTimer);
    traceTimer = undefined;
    const batch = traceQueue.splice(0);
    if (!batch.length || !(opts.onTrace || opts.onTraceBatch)) return traceWrites;
    const onTrace = opts.onTrace;
    const onTraceBatch = opts.onTraceBatch;
    traceWrites = traceWrites.then(async () => {
      if (onTraceBatch) {
        try {
          await onTraceBatch(batch.map(([trace, result]) => ({ trace, result })));
        } catch {
          /* a failed batch loses its traces, not the run */
        }
      }
      if (!onTrace) return; // (with a batch writer, `onTrace` is only for side effects such as exporting)
      const pending: Array<Promise<void>> = [];
      const all = () => {
        for (const [t, r] of batch) {
          try {
            const p = onTrace(t, r);
            if (p) pending.push(p.catch(() => undefined));
          } catch {
            /* trace persistence is best-effort */
          }
        }
      };
      try {
        if (opts.traceBatch) opts.traceBatch(all);
        else all();
      } catch {
        /* a failed batch loses its traces, not the run */
      }
      await Promise.all(pending);
    });
    return traceWrites;
  };
  const queueTrace = (t: Trace, r: TestResult) => {
    traceQueue.push([t, r]);
    if (traceQueue.length >= 500) void flushTraces();
    else
      traceTimer ??= setTimeout(() => {
        traceTimer = undefined;
        void flushTraces();
      }, 100);
  };

  const record = async (r: TestResult, trace?: Trace) => {
    if (opts.isSetup?.(r.id)) r = { ...r, metadata: { ...(r.metadata ?? {}), setup: true } };
    const redacted = opts.services.redactor.redact(r);
    if (redacted.metadata?.setup !== true) agg.add(redacted);
    statusById.set(r.id, r.status);
    settle(r.id, r.status);
    await write(redacted);
    if (trace && (opts.onTrace || opts.onTraceBatch) && (opts.traceMode === 'all' || (opts.traceMode !== 'none' && r.status !== 'passed'))) queueTrace(trace, redacted);
    emit({ type: 'test-end', runId, result: redacted });
    progress();
    if (opts.bail && (r.status === 'failed' || r.status === 'error')) ctrl.abort();
  };

  const skippedResult = (t: TestCase, reason: string): TestResult => ({
    id: t.id ?? t.name,
    name: t.name,
    type: t.type,
    status: 'skipped',
    file: t.file,
    startedAt: new Date().toISOString(),
    durationMs: 0,
    attempts: 0,
    checks: [],
    metadata: { reason },
  });

  // the flow blocks: the latest responses (what a step's if: reads), the conditions' outcomes, the steps of branches not taken
  const responses = new Map<string, StepResponse>();
  let lastResponse: StepResponse | undefined;
  const conditionById = new Map<string, boolean>();
  const branchSkipped = new Set<string>();
  const responseChars = new Map<string, number>();
  let responseCharsTotal = 0;
  const forgetResponse = (id: string) => {
    responseCharsTotal -= responseChars.get(id) ?? 0;
    responseChars.delete(id);
    responses.delete(id);
  };
  const remember = (id: string, full: StepResponse) => {
    // a big body is not kept (an if: then sees its status and headers): a long run holds at most 100 small responses
    const r = (full.text?.length ?? 0) > 262_144 ? { status: full.status, headers: full.headers } : full;
    // (and at most 4 million characters of body in all - each also held parsed, 3-10 times the text - the oldest go first)
    forgetResponse(id);
    responses.set(id, r);
    responseChars.set(id, r.text?.length ?? 0);
    responseCharsTotal += r.text?.length ?? 0;
    lastResponse = r;
    while (responses.size > 100 || (responseCharsTotal > 4_000_000 && responses.size > 1)) forgetResponse(responses.keys().next().value!);
  };
  for (const seed of [resumed, opts.seed]) {
    for (const [id, r] of Object.entries(seed?.responses ?? {})) remember(id, r);
    for (const [id, c] of Object.entries(seed?.conditions ?? {})) conditionById.set(id, c);
    for (const id of seed?.branchSkipped ?? []) branchSkipped.add(id);
  }
  /** The response a step's if: reads: of the last step it waits for that has one, else the latest of the run. */
  const prevFor = (t: TestCase): StepResponse | undefined => {
    for (const d of [...(t.dependsOn ?? [])].reverse()) if (responses.has(d)) return responses.get(d);
    return lastResponse;
  };

  const runOne = async (t: TestCase, sig: AbortSignal = signal): Promise<{ result: TestResult; trace?: Trace; response?: StepResponse }> => {
    const retries = t.retries ?? opts.retries ?? 0;
    let last: { result: TestResult; trace?: Trace; response?: StepResponse } | undefined;
    for (let attempt = 1; attempt <= retries + 1; attempt++) {
      if (sig.aborted) throw new ApsError('CancelledError', 'Run cancelled');
      emit({ type: 'test-start', runId, id: t.id ?? t.name, name: t.name, attempt });
      const tracer = new Tracer(t.name, opts.services.redactor);
      const t0 = performance.now();
      const started = new Date().toISOString();
      const test = { ...t, timeoutMs: t.timeoutMs ?? opts.timeoutMs };
      const o = await executeStep(test, services, { tracer, signal: sig, prev: prevFor(t) });
      const trace = tracer.finish(o.status === 'passed' ? 'ok' : 'error');
      const result: TestResult = {
        id: t.id ?? t.name,
        name: t.name,
        type: t.type,
        status: o.status,
        file: t.file,
        startedAt: started,
        durationMs: Math.round(performance.now() - t0),
        attempts: attempt,
        checks: o.checks,
        error: o.error,
        latencyMs: o.latencyMs,
        tokens: o.tokens,
        costUsd: o.costUsd,
        model: o.model,
        traceId: trace.traceId,
        output: o.output,
        input: o.input,
        metadata: Object.keys(o.metadata).length ? o.metadata : undefined,
        // what the matrix of an evaluation filters cases by
        ...(t.tags?.length ? { tags: t.tags } : {}),
      };
      const c = o.context;
      last = { result, trace, response: c && (c.status !== undefined || c.body !== undefined) ? { status: c.status, headers: c.headers, body: c.body, text: c.text } : undefined };
      if (o.status === 'passed' || o.status === 'skipped') break;
      if (attempt <= retries) await sleep(Math.min(5000, (opts.retryDelayMs ?? 250) * 2 ** (attempt - 1)), sig).catch(() => undefined);
    }
    return last!;
  };

  /**
   * A worker slot for a step. The steps of a parallel group share one: the first takes it, the others of the group that
   * are ready while it is held run beside it (so a group runs together even at concurrency 1, in sub-flows and with
   * --concurrency 1); a debugged run goes one step at a time.
   */
  const groups = new Map<string, { n: number; ready: Promise<() => void> }>();
  /** When the next paced step may start (`pace:`). */
  let nextPaced = 0;
  const acquire = async (t: TestCase): Promise<() => void> => {
    if (!t.parallel || opts.pauseBefore) return sem.acquire(signal);
    const key = `${t.file ?? ''}|${t.parallel}`;
    let g = groups.get(key);
    if (!g) {
      g = { n: 0, ready: sem.acquire(signal) };
      groups.set(key, g);
    }
    const group = g;
    group.n++;
    let release: () => void;
    try {
      release = await group.ready;
    } catch (e) {
      if (--group.n === 0 && groups.get(key) === group) groups.delete(key);
      throw e;
    }
    let done = false;
    return () => {
      if (done) return;
      done = true;
      if (--group.n === 0) {
        if (groups.get(key) === group) groups.delete(key);
        release();
      }
    };
  };

  /** The finally steps: held back while their file runs, then run one at a time, whatever happened (also after a stop). */
  const finallyIds = new Set<string>();
  const finallyByFile = new Map<string, TestCase[]>();
  const fileInflight = new Map<string, Set<Promise<void>>>();
  const finallyRuns: Array<Promise<void>> = [];
  const holdFinally = (file: string, t: TestCase) => {
    const list = finallyByFile.get(file);
    if (list) list.push(t);
    else finallyByFile.set(file, [t]);
  };
  const runFinally = async (t: TestCase) => {
    const id = t.id ?? t.name;
    if (t.skip) return record(skippedResult(t, 'marked skip'));
    if (t.if !== undefined) {
      let ok: boolean;
      try {
        ok = await evaluateCondition(t.if, opts.services.vars, prevFor(t));
      } catch (e) {
        return record({ ...skippedResult(t, 'if: could not be evaluated'), status: 'error', error: normalizeError(e) });
      }
      if (!ok) return record(skippedResult(t, `if: ${t.if} is false`));
    }
    // its own signal: a stopped, cancelled or bailed run still cleans up (each step bounded by its timeout)
    const own = new AbortController();
    running++;
    try {
      if (opts.pauseBefore && !stopped && !opts.signal?.aborted) {
        const answer = await opts.pauseBefore(id, opts.services.vars.toObject());
        for (const [k, v] of Object.entries(answer?.vars ?? {})) opts.services.vars.set(k, v, 'runtime');
        if (answer?.action === 'stop') {
          stopped = true;
          ctrl.abort();
        }
      }
      const { result, trace, response } = await runOne(t, own.signal);
      if (response) remember(id, response);
      const raw = tracker.raw();
      const vars = tracker.recorded(opts.services.redactor, raw);
      if (vars) result.variables = vars;
      if (opts.onStepEnd) {
        try {
          opts.onStepEnd(id, { vars: raw, response });
        } catch {
          /* listeners must not break the run */
        }
      }
      result.metadata = { ...(result.metadata ?? {}), finally: true };
      await record(result, trace);
    } catch (e) {
      await record({ ...skippedResult(t, 'internal error'), status: 'error', error: normalizeError(e), metadata: { finally: true } });
    } finally {
      running--;
    }
  };
  /** Run a file's finally steps once every other step of the file has finished. */
  const flushFinally = (file: string) => {
    const list = finallyByFile.get(file);
    if (!list) return;
    finallyByFile.delete(file);
    const waiting = [...(fileInflight.get(file) ?? [])];
    finallyRuns.push(
      Promise.allSettled(waiting).then(async () => {
        for (const t of list) await runFinally(t);
      }),
    );
  };

  /** Steps in flight that only wait for the steps they depend on, and how many of them the source's backpressure leaves out. */
  let waitingForSteps = 0;
  let waitingAllowance = 0;
  /** Steps a stopped run cut off before they had a result. */
  const interrupted = new Set<string>(); // bounded: the steps in flight when the run stops
  const exec = async (t: TestCase, sig: AbortSignal = signal) => {
    const id = t.id ?? t.name;
    if (t.skip) return record(skippedResult(t, 'marked skip'));
    /** Skipped because its branch was not taken: the steps after it skip too, unless another of their dependencies ran. */
    const notTaken = (reason: string) => {
      branchSkipped.add(id);
      return record(skippedResult(t, reason));
    };
    if (t.dependsOn?.length) {
      // (counted: when every step in flight waits for one not read yet, the source is read on, see the backpressure below)
      const waits = t.dependsOn.some((d) => !statusById.has(d));
      if (waits) waitingForSteps++;
      let statuses: Array<TestStatus | 'missing'>;
      try {
        statuses = await Promise.all(t.dependsOn.map((d) => (statusById.has(d) ? statusById.get(d)! : dep(d).promise)));
      } finally {
        if (waits) waitingForSteps--;
      }
      // it waits for a step the stop cut off: like that one it has no result, so a resumed run runs both
      if (t.dependsOn.some((d) => interrupted.has(d))) {
        interrupted.add(id);
        return settle(id, 'skipped');
      }
      const all = t.dependsOn.map((d, i) => [d, statuses[i]] as const);
      const late = t.dependsOn.filter((d) => finallyIds.has(d));
      if (late.length) return record(skippedResult(t, `it waits for ${late.join(', ')}, a finally step (finally steps run after every other step)`));
      const bad = all.filter(([d, s]) => s !== 'passed' && !(s === 'skipped' && branchSkipped.has(d)));
      if (bad.length) return record(skippedResult(t, `dependency did not pass: ${bad.map(([d, s]) => `${d} (${s})`).join(', ')}`));
      if (all.every(([d]) => branchSkipped.has(d))) return notTaken(`its branch was not taken: ${t.dependsOn.join(', ')} skipped`);
      if (t.when !== undefined) {
        const wrong = t.dependsOn.filter((d) => conditionById.has(d) && conditionById.get(d) !== t.when);
        if (wrong.length) return notTaken(`branch not taken: ${wrong[0]} came out ${String(!t.when)} (this step runs when it is ${String(t.when)})`);
      }
    }
    if (t.if !== undefined && t.type !== 'condition') {
      let ok: boolean;
      try {
        ok = await evaluateCondition(t.if, opts.services.vars, prevFor(t));
      } catch (e) {
        return record({ ...skippedResult(t, 'if: could not be evaluated'), status: 'error', error: normalizeError(e) });
      }
      if (!ok) return notTaken(`if: ${t.if} is false`);
    }
    let release: (() => void) | undefined;
    let counted = false;
    let unlock: (() => void) | undefined;
    try {
      // (inside the try: a run stopped while this step waits for a worker ends the step as skipped, never the run with an error)
      release = await acquire(t);
      running++;
      counted = true;
      // under load, one user at a time through the steps of a lock (the wait is not part of the step's time)
      if (t.load && opts.services.stepWait && (t.load.rate || t.load.together)) await opts.services.stepWait(t.name, t.load, sig);
      if (t.load?.lock && opts.services.stepLock) unlock = await opts.services.stepLock(t.load.lock, sig);
      // a rate limit (`pace:`): paced steps start at least `paceMs` apart across the run, whatever the concurrency
      if (t.paceMs) {
        const now = Date.now();
        const at = Math.max(now, nextPaced);
        nextPaced = at + t.paceMs;
        if (at > now) await sleep(at - now, sig);
      }
      if (opts.pauseBefore) {
        // the step waits here (nothing of it has started: no timeout runs while the run is paused)
        const answer = await opts.pauseBefore(id, opts.services.vars.toObject());
        for (const [k, v] of Object.entries(answer?.vars ?? {})) opts.services.vars.set(k, v, 'runtime');
        if (answer?.action === 'stop') {
          stopped = true;
          ctrl.abort();
          throw new ApsError('CancelledError', 'Run stopped at a breakpoint');
        }
      }
      inHand.add(t.name);
      const { result, trace, response } = await runOne(t, sig);
      if (response) remember(id, response);
      const raw = tracker.raw();
      const vars = tracker.recorded(opts.services.redactor, raw);
      if (vars) result.variables = vars;
      if (opts.onStepEnd) {
        try {
          opts.onStepEnd(id, { vars: raw, response });
        } catch {
          /* listeners must not break the run */
        }
      }
      if (t.type === 'condition' && result.status === 'passed') conditionById.set(id, result.metadata?.condition === true);
      await record(result, trace);
    } catch (e) {
      if (!isAbortError(e)) {
        const err = normalizeError(e);
        await record({ ...skippedResult(t, 'internal error'), status: 'error', error: err });
      } else {
        interrupted.add(id);
        settle(id, 'skipped');
      }
    } finally {
      if (!overTime) inHand.delete(t.name);
      unlock?.();
      if (counted) running--;
      release?.();
    }
  };

  let cancelled = false;
  const deadline = opts.maxDurationMs
    ? setTimeout(() => {
        if (signal.aborted) return;
        overTime = { limitMs: opts.maxDurationMs!, running: [...inHand].slice(0, 10) };
        ctrl.abort();
      }, opts.maxDurationMs)
    : undefined;
  const inflight = new Set<Promise<void>>();
  // added right before the try whose finally removes it: a finished run is never kept alive by the caller's signal
  if (opts.signal?.aborted) ctrl.abort();
  else opts.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    // setup (sequential). Failures skip the whole run.
    let setupFailed = false;
    for (const t of opts.setup ?? []) {
      seen.add(t.id ?? t.name);
      await exec({ ...t, name: `[setup] ${t.name}` });
      if (statusById.get(t.id ?? t.name) !== 'passed') setupFailed = true;
    }

    let currentFile: string | undefined;
    for await (const t of opts.tests as AsyncIterable<TestCase>) {
      const fileKey = t.file ?? '';
      if (signal.aborted) {
        // stopped: only the finally steps of the file that was running are still to come
        if (fileKey !== currentFile) break;
        if (t.finally && !done.has(t.id ?? t.name) && (!only || only.has(t.id ?? t.name))) {
          seen.add(t.id ?? t.name);
          finallyIds.add(t.id ?? t.name);
          holdFinally(fileKey, t);
        }
        continue;
      }
      if (fileKey !== currentFile) {
        if (currentFile !== undefined) flushFinally(currentFile);
        currentFile = fileKey;
      }
      const id = t.id ?? t.name;
      seen.add(id);
      if (done.has(id)) {
        settle(id, statusById.get(id)!);
        continue;
      }
      if (only && !only.has(id)) {
        // not run: done in the run it was seeded from (the steps after it go on as if it had just run)
        const s: TestStatus = branchSkipped.has(id) ? 'skipped' : 'passed';
        statusById.set(id, s);
        settle(id, s);
        continue;
      }
      if (setupFailed) {
        await record(skippedResult(t, 'setup failed'));
        continue;
      }
      if (t.finally) {
        // a step that waits for it is told so (finally steps run last), never left waiting
        finallyIds.add(id);
        settle(id, 'skipped');
        holdFinally(fileKey, t);
        continue;
      }
      // backpressure: never pull more than 2×concurrency tests from the source ahead of the workers (a parallel group's steps may go a little further, to run together)
      const limit = concurrency * 2 + (t.parallel ? 64 : 0);
      for (;;) {
        waitingAllowance = Math.min(waitingAllowance, waitingForSteps);
        if (inflight.size < limit + waitingAllowance || signal.aborted) break;
        if (inflight.size === waitingForSteps) {
          // every step in flight waits for a step that has not been read (it comes later in the file, or never: filtered out,
          // misspelt): none of them will end before the source is read on, so they stop counting against it
          await new Promise<void>((r) => setImmediate(r)); // (a step whose wait has just ended is past it by now)
          if (inflight.size === waitingForSteps) waitingAllowance = waitingForSteps;
          continue;
        }
        await Promise.race(inflight);
      }
      const mine = fileInflight.get(fileKey) ?? fileInflight.set(fileKey, new Set()).get(fileKey)!;
      const p: Promise<void> = exec(t).finally(() => {
        inflight.delete(p);
        mine.delete(p);
      });
      inflight.add(p);
      mine.add(p);
    }
    // dependencies that never appeared in the stream
    for (const [id, d] of deferreds) if (!seen.has(id)) d.resolve('missing');
    while (inflight.size) {
      // every step left waits for another of them (a waits for b, b for a): none can start, so each is told its step is not coming
      if (inflight.size === waitingForSteps) {
        await new Promise<void>((r) => setImmediate(r)); // (a step whose wait has just ended is past it by now)
        if (inflight.size && inflight.size === waitingForSteps) for (const d of deferreds.values()) d.resolve('missing');
      }
      if (inflight.size) await Promise.race(inflight);
    }
  } finally {
    // the finally steps run whatever happened: after their file's other steps, also when the run failed, bailed or was stopped
    for (const f of [...finallyByFile.keys()]) flushFinally(f);
    await Promise.allSettled(inflight);
    clearTimeout(deadline);
    await Promise.allSettled(finallyRuns);
    cancelled = signal.aborted && (stopped || !!overTime || (opts.signal?.aborted ?? false));
    // teardown always runs (not cancellable by bail, but honours user cancellation): its own signal, which only the
    // caller's cancel ends (the run's own is already aborted after a bail, and a step under it would be skipped)
    const down = new AbortController();
    const stopDown = () => down.abort();
    opts.signal?.addEventListener('abort', stopDown, { once: true });
    for (const t of opts.teardown ?? []) {
      if (opts.signal?.aborted) break;
      await exec({ ...t, name: `[teardown] ${t.name}` }, down.signal).catch(() => undefined);
    }
    opts.signal?.removeEventListener('abort', stopDown);
    opts.signal?.removeEventListener('abort', onAbort);
    try {
      await flushTraces();
      if (out) await endAndClose(out);
    } finally {
      endMarker?.();
    }
  }
  if (outError)
    throw new ApsError('ConfigurationError', `The run's results could not be written to ${opts.resultsFile}: ${outError.message}`, {
      cause: outError,
      suggestions: ['Check that the folder is writable and the disk has space.'],
    });

  const base = agg.summary({
    runId,
    name: opts.name,
    startedAt,
    cancelled,
    environment: opts.environment,
    reproducibility: {
      engineVersion: ENGINE_VERSION,
      node: process.version,
      platform: process.platform,
      concurrency,
      retries: opts.retries ?? 0,
      environment: opts.environment,
      pricingVersions: [...new Set(opts.services.pricing.map((p) => p.version))],
    },
  });
  const summary: RunSummary = overTime ? { ...base, overTime } : base;
  emit({ type: 'run-end', runId, summary });
  return summary;
}
