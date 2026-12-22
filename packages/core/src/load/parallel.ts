/**
 * A load test spread over several generators, each in a worker thread (planning/jmeter-gap-backlog.md, JM-401).
 *
 * One thread sends about as much as one CPU core can (see scripts/bench-load.mjs); a machine has several. The test is
 * cut into shards that need no talk between them while it runs: generator k has the users whose number is k modulo the
 * count, and that share of the arrival rate, of the request rate and of the iterations in all, so the plan holds across
 * them. Each posts its counts once a second as plain data (latencies as histograms), and this thread adds them up into
 * the one snapshot a test reports. Rules that look at the whole test (stop when a threshold is lost, stop the test on
 * an error) are kept here.
 *
 * HTTP and sequence targets only: a flow, an LLM or a gRPC target holds objects that do not cross a thread.
 */
import { Worker } from 'node:worker_threads';
import { availableParallelism } from 'node:os';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApsError } from '../errors.js';
import { getNetworkPolicy } from '../net/policy.js';
import { getProxySettings, getTlsTrust } from '../net/proxy.js';
import { LatencyRecorder, round } from '../util/stats.js';
import { sleep } from '../util/concurrency.js';
import { composeSnapshot, feedRowCount, LIVE_RECORDER, peakUsers, planTarget, prepareLoadTest, runLoadTest, type LoadRaw, type LoadSnapshot, type LoadTally, type LoadTestConfig, type LoadTestDeps } from './load.js';
import { loadProfile } from './profile.js';
import { evaluateThresholds } from './thresholds.js';

/** Users per generator before another one is worth its start: below this one thread is not the limit. */
const USERS_PER_WORKER = 50;

/** The worker script: an explicit file, TESTPION_LOAD_WORKER_FILE, the built load-worker next to this module or bundle, or the build output of a source checkout. */
export function findLoadWorkerFile(explicit?: string): string | undefined {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [explicit, process.env.TESTPION_LOAD_WORKER_FILE, join(here, 'load-worker.js'), join(here, 'load-worker.cjs'), join(here, '..', 'load-worker.cjs'), join(here, '..', '..', 'dist', 'load', 'load-worker.js')];
  // a packaged app keeps its files in app.asar; a worker thread cannot be started from inside the archive, the build unpacks it beside it
  const unpacked = (f: string) => f.replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2');
  return candidates.flatMap((f) => (f ? [unpacked(f), f] : [])).find((f) => existsSync(f));
}

/**
 * How many generators a test gets: 1 (this thread) for a target that cannot be shared out or a test one thread
 * carries; `auto` gives one per 50 users up to half the cores (the server under test is often on the same machine).
 */
export function loadWorkerCount(cfg: LoadTestConfig, asked: number | 'auto' | undefined, cores = availableParallelism()): number {
  if (!asked || (cfg.target.kind !== 'http' && cfg.target.kind !== 'sequence')) return 1;
  const users = peakUsers(cfg);
  if (asked === 'auto') return Math.max(1, Math.min(Math.floor(cores / 2), Math.floor(users / USERS_PER_WORKER)));
  return Math.max(1, Math.min(Math.floor(asked) || 1, cores, users));
}

/** Several generators' counts added up. */
export function mergeLoadRaw(raws: LoadRaw[], names?: string[]): LoadTally {
  const t: LoadTally = { requests: 0, errors: 0, connFail: 0, bytes: 0, status: {}, errKinds: {}, latency: new LatencyRecorder(LIVE_RECORDER), ttfb: new LatencyRecorder(LIVE_RECORDER), newConns: 0, reused: 0, setupSum: 0, iterations: 0, dropped: 0 };
  if (names) t.per = names.map((name) => ({ name, requests: 0, errors: 0, latency: new LatencyRecorder(LIVE_RECORDER) }));
  for (const r of raws) {
    t.requests += r.requests;
    t.errors += r.errors;
    t.connFail += r.connFail;
    t.bytes += r.bytes;
    for (const [k, v] of Object.entries(r.status)) t.status[k] = (t.status[k] ?? 0) + v;
    for (const [k, v] of Object.entries(r.errKinds)) t.errKinds[k] = (t.errKinds[k] ?? 0) + v;
    for (const [k, v] of Object.entries(r.causes ?? {})) (t.causes ??= {})[k] = (t.causes[k] ?? 0) + v;
    if (r.errLat) (t.errLatency ??= new LatencyRecorder(LIVE_RECORDER)).absorb(r.errLat);
    if (r.samples) (t.samples ??= []).push(...r.samples);
    t.latency.absorb(r.latency);
    t.ttfb.absorb(r.ttfb);
    t.newConns += r.newConns;
    t.reused += r.reused;
    t.setupSum += r.setupSum;
    t.iterations += r.iterations;
    t.dropped += r.dropped;
    r.per?.forEach((p, i) => {
      const row = t.per?.[i];
      if (!row) return;
      row.requests += p.requests;
      row.errors += p.errors;
      row.latency.absorb(p.latency);
    });
  }
  return t;
}


/**
 * Run a load test, in several worker threads when `workers` says so and the target allows it (see loadWorkerCount);
 * otherwise in this thread, exactly as runLoadTest.
 */
export async function runLoad(cfg: LoadTestConfig, deps: LoadTestDeps, opts: { workers?: number | 'auto'; workerFile?: string } = {}): Promise<LoadSnapshot> {
  const count = loadWorkerCount(cfg, opts.workers);
  const file = count > 1 ? findLoadWorkerFile(opts.workerFile) : undefined;
  if (count < 2 || !file) return runLoadTest(cfg, deps);
  if (!deps.prepared) await prepareLoadTest(cfg, deps); // every check, before a thread is started
  return runLoadOn(Array.from({ length: count }, () => threadGenerator(file)), cfg, deps);
}

/** What a generator says: it can run, its counts (each second, and `done` with the last), or that it failed. */
export type GeneratorMessage = { type: 'ready' } | { type: 'raw'; raw: LoadRaw; done: boolean } | { type: 'error'; error: { kind?: string; message: string } };

/**
 * One sender of a share of a test: a worker thread of this process, or a thread on another machine (load/agents.ts).
 * It is told its share once (`run`), posts its counts, and can be told to stop.
 */
export interface LoadGenerator {
  /** Start it: where its counts and its loss go. Resolves when it can run. */
  open(on: { message(m: GeneratorMessage): void; lost(e: Error): void }): Promise<void>;
  run(cfg: LoadTestConfig, shard: { index: number; count: number }): void;
  stop(): void;
  close(): Promise<unknown>;
}

/** A generator in a worker thread of this process, with this thread's network settings. */
export function threadGenerator(file: string): LoadGenerator {
  let w: Worker | undefined;
  let finished = false;
  return {
    open: (on) =>
      new Promise<void>((resolve, reject) => {
        const net = { policy: getNetworkPolicy(), proxy: getProxySettings(), trust: (({ systemCa, extraCa }) => ({ systemCa, extraCa }))(getTlsTrust()) };
        w = new Worker(file, { workerData: { net } });
        w.on('error', (e) => (reject(e), on.lost(e)));
        // a generator that ends without its last counts (it crashed, or ran out of memory)
        w.on('exit', (code) => void (finished || on.lost(new ApsError('InternalError', `A load generator thread ended early (exit code ${code})`))));
        w.on('message', (m: GeneratorMessage) => {
          if (m.type === 'ready') return resolve();
          if (m.type === 'raw' && m.done) finished = true;
          on.message(m);
        });
      }),
    run: (cfg, shard) => w?.postMessage({ type: 'run', cfg, shard }),
    stop: () => w?.postMessage({ type: 'stop' }),
    close: async () => {
      finished = true; // ended by us: not a loss
      await w?.terminate();
    },
  };
}

/**
 * A data feed for `count` generators. Generator k takes the rows whose number is k modulo the count (runLoadTest), so
 * with fewer rows than generators some would have no row and send nothing. When the feed starts again at its end, its
 * rows are then written out several times over (the same rows, again and again) until every generator has some: all of
 * them, each starting at another one, while that stays a short list; else one each. A feed that stops at its end is
 * left as it is: each row is used once, and a generator without a row has nothing to send. A row for each user is not
 * dealt out at all.
 */
export function spreadFeed(cfg: LoadTestConfig, count: number): LoadTestConfig {
  const feed = cfg.feed;
  const rows = feedRowCount(cfg);
  if (!feed || feed.per === 'user' || feed.atEnd === 'stop' || count < 2 || !rows || rows >= count) return cfg;
  const times = rows * count <= 4096 ? count : Math.ceil(count / rows);
  const again = <T>(list: T[] | undefined): T[] | undefined => (list?.length === rows ? Array.from({ length: rows * times }, (_, i) => list[((i % count) + Math.floor(i / count)) % rows]!) : list);
  const t = cfg.target;
  const target = t.kind === 'http' ? { ...t, variants: again(t.variants) } : t.kind === 'sequence' ? { ...t, requests: t.requests.map((r) => ({ ...r, variants: again(r.variants) })) } : t;
  return { ...cfg, target, feed: feed.rows ? { ...feed, rows: again(feed.rows) } : feed };
}

/**
 * A generator in another thread or on another machine has no redactor of the workspace (it knows the usual field names
 * only): what it kept of requests and answers is masked here, with the secret values this side knows, before anyone sees it.
 */
export function maskSnapshot(s: LoadSnapshot, redactor: LoadTestDeps['redactor']): LoadSnapshot {
  if (!redactor) return s;
  return { ...s, ...(s.samples ? { samples: redactor.redact(s.samples) } : {}), ...(s.errorCauses ? { errorCauses: s.errorCauses.map((c) => ({ ...c, cause: redactor.redactString(c.cause) })) } : {}) };
}

/** Run a test on these generators (each takes the users whose number is its index modulo their count) and add up what they count. */
export async function runLoadOn(workers: LoadGenerator[], cfg: LoadTestConfig, deps: LoadTestDeps, more: { agents?: number } = {}): Promise<LoadSnapshot> {
  const count = workers.length;
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  if (deps.signal?.aborted) ctrl.abort();
  deps.signal?.addEventListener('abort', onAbort, { once: true });
  const signal = ctrl.signal;
  const close = () => Promise.allSettled(workers.map((w) => w.close()));
  let failed: Error | undefined;
  let finish: () => void = () => undefined;
  const allDone = new Promise<void>((resolve) => (finish = resolve));
  const fail = (e: Error) => {
    failed ??= e;
    ctrl.abort();
    finish();
  };

  const profile = cfg.stages?.length ? loadProfile(cfg.stages) : undefined;
  const arrivals = !!profile && cfg.model === 'arrivals';
  const totalMs = (profile ? profile.totalSec : cfg.durationSec) * 1000;
  const names = cfg.target.kind === 'sequence' ? cfg.target.requests.map((r) => r.name) : undefined;
  const latest: Array<LoadRaw | undefined> = workers.map(() => undefined);
  const series: LoadSnapshot['series'] = [];
  let stopped: LoadSnapshot['stopped'];
  let secReq = 0;
  let secErr = 0;
  let secLat = new LatencyRecorder(LIVE_RECORDER);
  let done = 0;
  const finished = workers.map(() => false);
  let start = performance.now();
  const stopTest = (why: NonNullable<LoadSnapshot['stopped']>) => {
    stopped ??= why;
    ctrl.abort();
  };

  try {
    await Promise.all(
      workers.map((w, k) =>
        w.open({
          lost: (e) => void (failed || finished[k] || fail(e)),
          message: (m) => {
            if (m.type === 'ready') return;
            if (m.type === 'error') return fail(new ApsError((m.error.kind as 'InternalError') ?? 'InternalError', m.error.message));
            latest[k] = m.raw;
            secReq += m.raw.sec.req;
            secErr += m.raw.sec.err;
            secLat.absorb(m.raw.sec.lat);
            if (m.raw.stopped?.reason === 'error') stopTest({ reason: 'error' });
            if (m.done && !finished[k]) {
              finished[k] = true;
              if (++done === workers.length) finish();
            }
          },
        }),
      ),
    );
    signal.addEventListener('abort', () => workers.forEach((w) => w.stop()), { once: true });
    const delayMs = Math.max(0, cfg.startDelaySec ?? 0) * 1000;
    if (delayMs) await sleep(delayMs, signal).catch(() => undefined);
    start = performance.now();
    const view = (isDone: boolean): LoadSnapshot => {
      const raws = latest.filter((r): r is LoadRaw => !!r);
      const t = performance.now() - start;
      const activeVUs = arrivals ? raws.reduce((n, r) => n + r.active, 0) : Math.ceil(planTarget(cfg, profile, Math.min(t, totalMs), totalMs));
      return { ...composeSnapshot(mergeLoadRaw(raws, names), { elapsed: t / 1000, done: isDone, activeVUs, series, profile, model: cfg.model, stopped, apdexMs: cfg.apdexMs, sampleLog: cfg.sampleLog }), generators: count, ...(more.agents ? { agents: more.agents } : {}) };
    };
    // the rules of the whole test stay here: each generator sees only its share
    // (a data feed with fewer rows than generators: no generator is left without a row)
    const shardCfg: LoadTestConfig = { ...spreadFeed(cfg, count), startDelaySec: 0, abortOn: undefined };
    if (!signal.aborted) workers.forEach((w, index) => w.run(shardCfg, { index, count }));
    else finish();
    const ticker = setInterval(() => {
      const live = view(false);
      series.push({ t: round((performance.now() - start) / 1000, 0), rps: secReq, p95: secLat.stats().p95, errors: secErr, vus: live.activeVUs });
      secReq = 0;
      secErr = 0;
      secLat = new LatencyRecorder(LIVE_RECORDER);
      live.series = series.slice(-600);
      live.currentRps = series[series.length - 1]!.rps;
      deps.onSnapshot?.(maskSnapshot(live, deps.redactor));
      if (cfg.abortOn?.length && live.elapsedSec >= (cfg.abortGraceSec ?? 5) && live.requests) {
        const lost = evaluateThresholds(cfg.abortOn, live).find((x) => !x.passed);
        if (lost) stopTest({ reason: 'threshold', rule: lost.expr });
      }
    }, 1000);
    try {
      // a generator that does not answer a stop is ended with the others (its last counts are the last it posted)
      await Promise.race([allDone, new Promise<void>((resolve) => signal.addEventListener('abort', () => setTimeout(resolve, 5000).unref(), { once: true }))]);
    } finally {
      clearInterval(ticker);
    }
    if (failed) throw failed;
    if (!signal.aborted && performance.now() - start < totalMs - 50) stopped ??= { reason: latest.some((r) => r?.stopped?.reason === 'data') ? 'data' : latest.length > 0 && latest.every((r) => r?.stopped?.reason === 'users') ? 'users' : 'iterations' };
    const final = maskSnapshot(view(true), deps.redactor);
    deps.onSnapshot?.(final);
    return final;
  } finally {
    deps.signal?.removeEventListener('abort', onAbort);
    await close();
  }
}
