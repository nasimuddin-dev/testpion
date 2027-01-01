import type { HttpRequestSpec, LatencyStats, ModelRef, PriceEntry } from '../model/types.js';
import { loadLimitNote } from '@testpion/shared';
import { ApsError, normalizeError } from '../errors.js';
import { isLocalHost } from '../net/local-host.js';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { buildUrl, executeHttp, timingSummary } from '../protocols/http/client.js';
import { unansweredError } from '../vars/unanswered.js';
import { afterRedirect, fastHttpSender, type FastSender } from '../protocols/http/fast-send.js';
import { LatencyRecorder, round, type LatencyDump } from '../util/stats.js';
import { sleep } from '../util/concurrency.js';
import { checkSourceAddresses, currentSourceAddress, withSourceAddress } from '../net/source-address.js';
import { estimateCost, type ProviderRegistry } from '../ai/index.js';
import type { Redactor } from '../util/redact.js';
import { CookieJar } from '../cookies/cookie-jar.js';
import { parseGrpcTarget, prepareGrpcCall, type GrpcRequestSpec } from '../protocols/grpc/grpc.js';
import type { ExecServices } from '../runner/execute.js';
import { withRedirectGuard } from '../runner/redirect-guard.js';
import { flowLoadFile, flowLoadScenario, type FlowLoadScenario } from './flow-load.js';
import { checkScenarios, combineScenarios, type LoadScenarioRef, type ScenarioOrder } from './scenarios.js';
import { loadPlan, loadProfile, thinkSampler, type LoadModel, type LoadPlanInput, type LoadProfile, type LoadStage, type OnError, type ThinkTime } from './profile.js';
import { evaluateThresholds } from './thresholds.js';
import { fitSeries } from './series.js';
import { mergeSamples, SampleLog, sampleOptions, type LoadSample, type LoadSampleOptions, type SampleExchange } from './samples.js';

export { isLocalHost };

export type LoadTarget =
  /** `variants`: the request once per row of the data feed (see `feed`), its variables resolved with that row. */
  | { kind: 'http'; request: HttpRequestSpec; variants?: HttpRequestSpec[] }
  | { kind: 'llm'; model: ModelRef; prompt: string; stream?: boolean }
  /** Each virtual user runs these requests in order, again and again (a collection or folder; see collectionLoadTarget). */
  | { kind: 'sequence'; name?: string; requests: Array<{ name: string; request: HttpRequestSpec; variants?: HttpRequestSpec[] }> }
  /** A unary or server-streaming gRPC method (one client, calls multiplexed over its connection). */
  | { kind: 'grpc'; request: GrpcRequestSpec }
  /** A flow (test file): each virtual user runs the whole flow again and again; per step and per iteration numbers (see flow-load.ts). */
  /** `scenarios`: several flows in one test (load/scenarios.ts), the users or the time shared out by weight; `file` is then the first one's. */
  | { kind: 'flow'; file: string; name?: string; scenarios?: LoadScenarioRef[]; order?: ScenarioOrder };

export interface LoadTestConfig {
  target: LoadTarget;
  virtualUsers: number;
  durationSec: number;
  rampUpSec?: number;
  rampDownSec?: number;
  /** Global cap on request starts per second (0/undefined = unlimited). */
  requestsPerSecond?: number;
  /** The most requests a second over time, like stages (the last rate stays to the end); wins over requestsPerSecond. */
  rateStages?: LoadStage[];
  thinkTimeMs?: number;
  /**
   * The shape over time (load/profile.ts): with stages, they decide how many users (or arrivals per second) there are
   * and how long the test runs; `virtualUsers`, `durationSec` and the ramps then only describe the test.
   */
  stages?: LoadStage[];
  /** How a stage's number is read: active users (default), or iterations started per second whatever the server does. */
  model?: LoadModel;
  /** `arrivals`: the most iterations in flight at once; one that finds none free is counted as dropped. Default: 10 x the peak rate, at most maxVirtualUsers. */
  maxUsers?: number;
  /** A pause after each iteration, fixed or random (wins over thinkTimeMs). */
  think?: ThinkTime;
  /** Each iteration of a user takes at least this long: the user waits out the rest (a steady rhythm whatever the latency). */
  pacingMs?: number;
  /** Stop rules: a user stops after this many iterations; the test after this many in all. */
  iterationsPerUser?: number;
  maxIterations?: number;
  /** Nothing is sent for this long first. */
  startDelaySec?: number;
  /** A flow: every run starts as a new visitor (no cookies, an empty cache of page resources); default: a user keeps both. */
  freshUsers?: boolean;
  /** Addresses of this computer the users send from: user 1 from the first, user 2 from the second, and round again (HTTP requests and TCP steps). */
  sourceAddresses?: string[];
  /** After a failed iteration: go on (default), skip the rest of the sequence, stop this user, or stop the test. */
  onError?: OnError;
  /**
   * A data feed (load/feed.ts): each iteration, or each user, runs with a row of data. The rows are the target's
   * `variants` (a request or a collection, resolved per row before the test) or `rows` (a flow: the row's fields are
   * the run's variables).
   */
  feed?: LoadFeed;
  /** The sample log: the first failures (100 unless set) and one request in N, kept with request and response; false keeps none. */
  sampleLog?: LoadSampleOptions | false;
  /** APDEX: the response time (ms) a user is satisfied with (default 500); up to four times it is tolerated. */
  apdexMs?: number;
  /** Threshold rules that stop the test as soon as one is lost (checked each second after `abortGraceSec`, default 5). */
  abortOn?: string[];
  abortGraceSec?: number;
  /** Safeguards (spec §21): remote hosts and production environments require explicit opt-in. */
  allowRemoteHosts?: boolean;
  allowProduction?: boolean;
  environmentIsProduction?: boolean;
  maxVirtualUsers?: number;
}

export interface LoadFeed {
  /** A new row for each iteration (default), or one row for each user for the whole test. */
  per?: 'iteration' | 'user';
  order?: 'sequential' | 'random';
  /** After the last row: start again (default), or start no more iterations (each row is used once). */
  atEnd?: 'recycle' | 'stop';
  /** A flow target: the rows themselves. */
  rows?: Array<Record<string, unknown>>;
}

/** How many rows a test's data feed has (0: no feed). */
export function feedRowCount(cfg: LoadTestConfig): number {
  if (!cfg.feed) return 0;
  const t = cfg.target;
  return t.kind === 'http' ? (t.variants?.length ?? 0) : t.kind === 'sequence' ? (t.requests[0]?.variants?.length ?? 0) : t.kind === 'flow' ? (cfg.feed.rows?.length ?? 0) : 0;
}

export interface LoadSnapshot {
  elapsedSec: number;
  done: boolean;
  activeVUs: number;
  requests: number;
  errors: number;
  connectionFailures: number;
  errorRate: number;
  throughput: number;
  currentRps: number;
  bytes: number;
  latency: LatencyStats;
  statusCodes: Record<string, number>;
  /** Requests were refused by a rate limit: what that means for the numbers, in words. */
  rateLimited?: string;
  errorKinds: Record<string, number>;
  /**
   * APDEX (0–1): satisfied requests (answered well within `t` ms) count 1, tolerated ones (within 4 × t) a half, the rest
   * and every failed request nothing.
   */
  apdex?: { t: number; score: number; satisfied: number; tolerating: number; frustrated: number };
  /**
   * A collection run with its scripts: what the scripts and checks cost. `ms`: their time per request; `share`: their
   * part of the users' time (0.2: a fifth of every pass went to scripts, not to the API).
   */
  scripts?: { ms: LatencyStats; share: number };
  /** At the end: the sample log (the first failures, one request in N), in the order they were sent. */
  samples?: LoadSample[];
  /** At the end: how many requests took up to each time (ms); the last row is the slowest request. */
  distribution?: Array<{ upTo: number; count: number }>;
  /** The errors by cause, most frequent first (a status, a failed check, a network error; at most 50): which step, what, how often. */
  errorCauses?: Array<{ step?: string; cause: string; count: number }>;
  ai?: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    tokensPerSec: number;
    costUsd?: number;
    ttft: LatencyStats;
    interTokenMsAvg?: number;
    generation: LatencyStats;
  };
  series: Array<{ t: number; rps: number; p95: number; errors: number; vus: number }>;
  /** Sequences: each request's numbers, in order. */
  /** `transaction`: a group of steps of a flow timed as one (its requests: the runs it was in). */
  perRequest?: Array<{ name: string; requests: number; errors: number; latency: LatencyStats; transaction?: true }>;
  /** Sequences: complete passes through all the requests; flows: runs of the flow. */
  iterations?: number;
  /** Flows: the runs of the whole flow (how many failed, how long one took). */
  iteration?: { count: number; failed: number; latency: LatencyStats };
  /** Several scenarios: each one's share (of the users, or in sequence of the time), its runs and its requests. */
  scenarios?: Array<{ name: string; share: number; iterations: number; failed: number; requests: number; errors: number; latency: LatencyStats }>;
  scenarioOrder?: ScenarioOrder;
  /** The server's numbers read beside the test (load/server-metrics.ts), and how sending the live numbers went (load/metrics-out.ts). */
  server?: import('./server-metrics.js').ServerMetrics;
  metricsOut?: import('./metrics-out.js').MetricsOutStats;
  /** Pages with their resources (`resources:` on a step): requests sent for them, answers of "not changed", copies used from the users' caches, failures and bytes. */
  pageResources?: { fetched: number; notModified: number; fromCache: number; failed: number; bytes: number };
  /** WebSocket, Socket.IO, MQTT and Kafka steps: how long connecting took, how long the first message took after the first send, and the messages each way. */
  realtime?: { connect: LatencyStats; message: LatencyStats; sent: number; received: number };
  /**
   * HTTP: the server's time to first byte, and the connections: how many requests opened a new one (and paid for
   * DNS, TCP and TLS, on average `setupMs`) or reused one from the pool.
   */
  http?: { ttfb: LatencyStats; newConnections: number; reused: number; setupMs?: number };
  /** The model and the plan it ran (for the chart of what was asked beside what happened). */
  model?: LoadModel;
  stages?: LoadStage[];
  /** `arrivals`: iterations that were due but found every user busy (the server could not keep up with the rate). */
  dropped?: number;
  /** How many generator threads sent it, when more than one (load/parallel.ts). */
  generators?: number;
  /** How many load agents on other machines sent it (load/agents.ts). */
  agents?: number;
  /** Why it ended before its time: a lost rule, a failed iteration with onError stopTest, every iteration done, every row of the data used, every user stopped after a failure (onError stopUser), or (`cancelled`, said by the command line) a person or the CI server stopped it. */
  stopped?: { reason: 'threshold' | 'error' | 'iterations' | 'data' | 'users' | 'cancelled'; rule?: string };
}

class TokenBucket {
  private tokens: number;
  private last = performance.now();
  /** `rate`: requests a second, or what it is now (a schedule of rates). */
  constructor(private readonly rate: number | (() => number)) {
    this.tokens = Math.min(typeof rate === 'number' ? rate : rate(), 1);
  }
  async take(signal: AbortSignal): Promise<void> {
    for (;;) {
      const now = performance.now();
      const rate = typeof this.rate === 'number' ? this.rate : this.rate();
      this.tokens = Math.min(Math.max(rate, 1), this.tokens + ((now - this.last) / 1000) * rate);
      this.last = now;
      if (this.tokens >= 1) {
        this.tokens -= 1;
        return;
      }
      // a schedule may raise the rate while this waits: never sleep through more than a quarter second of it
      const wait = rate > 0 ? ((1 - this.tokens) / rate) * 1000 : 250;
      await sleep(Math.max(1, typeof this.rate === 'number' ? wait : Math.min(250, wait)), signal);
    }
  }
}

const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

/** The most virtual users the test can have at once: the plan's peak, or for arrivals the cap on iterations in flight. */
export function peakUsers(cfg: LoadTestConfig): number {
  if (!cfg.stages?.length) return cfg.virtualUsers;
  const peak = Math.max(...cfg.stages.map((s) => s.target));
  // arrivals: ten users per arrival a second covers answers of up to ten seconds; never more than the configured maximum unless asked
  return cfg.model === 'arrivals' ? Math.max(1, Math.ceil(cfg.maxUsers ?? Math.min(peak * 10, cfg.maxVirtualUsers ?? Infinity))) : Math.ceil(peak);
}

/**
 * A test's settings with a plan read into them (load/profile.ts: stages or a shape, the model, pauses, stop rules). With
 * stages, `virtualUsers` and `durationSec` become the plan's peak and length, which is what the history and the logs name.
 */
export function applyLoadPlan<T extends LoadTestConfig>(cfg: T, plan: LoadPlanInput | undefined): T {
  if (!plan) return cfg;
  const out = { ...cfg, ...loadPlan({ ...plan, users: cfg.virtualUsers, durationSec: cfg.durationSec, rampUpSec: cfg.rampUpSec, rampDownSec: cfg.rampDownSec }) };
  if (out.stages?.length) {
    out.durationSec = out.stages.reduce((sum, s) => sum + s.durationSec, 0);
    out.virtualUsers = peakUsers(out);
  }
  return out;
}

export function checkLoadSafeguards(cfg: LoadTestConfig, resolvedUrl?: string): void {
  if (cfg.sourceAddresses?.length) checkSourceAddresses(cfg.sourceAddresses);
  const users = peakUsers(cfg);
  if (cfg.maxVirtualUsers && users > cfg.maxVirtualUsers)
    throw new ApsError('ConfigurationError', `Virtual users (${users}) exceed the configured maximum (${cfg.maxVirtualUsers})`, {
      suggestions: ['Raise the limit in Settings → Load Testing if this is intentional.'],
    });
  if (cfg.environmentIsProduction && !cfg.allowProduction)
    throw new ApsError('ConfigurationError', 'A load test against an environment marked as production needs confirmation', {
      why: 'Load tests can degrade or take down live systems.',
      suggestions: ['Run against a staging environment.', 'If you are authorised to load-test production, confirm it: the app asks; from the terminal add --allow-production.'],
    });
  // an unset variable would otherwise surface as a strange "remote host {{baseurl}}" error
  const unresolved = resolvedUrl?.match(/\{\{\s*([^}]+?)\s*\}\}/);
  if (unresolved)
    throw new ApsError('ConfigurationError', `The URL uses {{${unresolved[1]}}}, which is not set`, {
      why: 'Variables in the target URL are resolved from the active environment, the collection and globals before the load test starts.',
      suggestions: [`Choose an environment that defines ${unresolved[1]}, or set it in the active one.`, 'Or type the full URL.'],
    });
  if (resolvedUrl && !cfg.allowRemoteHosts) {
    const host = new URL(resolvedUrl).hostname;
    if (!isLocalHost(host))
      throw new ApsError('ConfigurationError', `Load testing remote host "${host}" requires explicit opt-in`, {
        why: 'By default load tests may only target local or private-network hosts.',
        suggestions: ['Only load-test systems you own or are authorised to test.', 'Enable "Allow remote hosts" for this run (or --allow-remote in the CLI).'],
      });
  }
}

export interface LoadTestDeps {
  providers?: ProviderRegistry;
  pricing?: PriceEntry[];
  redactor?: Redactor;
  signal?: AbortSignal;
  onSnapshot?: (s: LoadSnapshot) => void;
  /** A flow target: the engine services its runs start from, and the tests/ folder its file is in. */
  services?: ExecServices;
  testsDir?: string;
  /** A flow target already prepared (tests). */
  flow?: FlowLoadScenario;
  /** From prepareLoadTest: the checks already passed (a host awaits it so Start fails at once). */
  prepared?: PreparedLoadTest;
  /**
   * One part of a test that several generators run together (load/parallel.ts): this one has the users whose number is
   * `index` modulo `count`, and that share of the arrival rate, of the request rate and of the iterations in all.
   */
  shard?: { index: number; count: number };
  /** What was counted, as plain data that adds up across generators: each second, and once more at the end. */
  onRaw?: (raw: LoadRaw, done: boolean) => void;
}

/** A generator's counts as plain data (they cross a thread as they are, and add up: see mergeLoadRaw in load/parallel.ts). */
export interface LoadRaw {
  requests: number;
  errors: number;
  connFail: number;
  bytes: number;
  status: Record<string, number>;
  errKinds: Record<string, number>;
  /** Errors by cause: `step\u0001cause` → count (see loadErrorCauses). */
  causes?: Record<string, number>;
  /** The response times of the requests that failed with an answer (they are in `latency` too; APDEX takes them out). */
  errLat?: LatencyDump;
  /** With the last counts only: the samples this generator kept. */
  samples?: LoadSample[];
  latency: LatencyDump;
  ttfb: LatencyDump;
  newConns: number;
  reused: number;
  setupSum: number;
  per?: Array<{ requests: number; errors: number; latency: LatencyDump }>;
  iterations: number;
  dropped: number;
  /** Iterations in flight now. */
  active: number;
  /** The second that just ended. */
  sec: { req: number; err: number; lat: LatencyDump };
  stopped?: LoadSnapshot['stopped'];
}

/** What a test counted, with its recorders: one generator's own, or several added up. */
export interface LoadTally {
  requests: number;
  errors: number;
  connFail: number;
  bytes: number;
  status: Record<string, number>;
  errKinds: Record<string, number>;
  causes?: Record<string, number>;
  errLatency?: LatencyRecorder;
  samples?: LoadSample[];
  latency: LatencyRecorder;
  ttfb: LatencyRecorder;
  newConns: number;
  reused: number;
  setupSum: number;
  per?: Array<{ name: string; requests: number; errors: number; latency: LatencyRecorder; transaction?: true }>;
  iterations: number;
  dropped: number;
}

/** What the plan asks for `t` ms into a test of `total` ms: users, or (arrivals) iterations per second. */
export function planTarget(cfg: LoadTestConfig, profile: LoadProfile | undefined, t: number, total: number): number {
  if (profile) return profile.at(t / 1000);
  const up = (cfg.rampUpSec ?? 0) * 1000;
  const down = (cfg.rampDownSec ?? 0) * 1000;
  let f = 1;
  if (up > 0 && t < up) f = t / up;
  if (down > 0 && total - t < down) f = Math.min(f, (total - t) / down);
  return Math.max(1, Math.ceil(cfg.virtualUsers * Math.max(0, f)));
}

/** The snapshot of a tally: the one place that turns counts into the numbers a test reports. */
export function composeSnapshot(
  t: LoadTally,
  x: { elapsed: number; done: boolean; activeVUs: number; series: LoadSnapshot['series']; profile?: LoadProfile; model?: LoadModel; stopped?: LoadSnapshot['stopped']; iteration?: { failed: number; latency: LatencyRecorder }; apdexMs?: number; sampleLog?: LoadSampleOptions | false; scripts?: { latency: LatencyRecorder; ms: number; of: number }; scenarios?: LoadSnapshot['scenarios']; scenarioOrder?: ScenarioOrder; pageResources?: LoadSnapshot['pageResources']; realtime?: LoadSnapshot['realtime'] },
): LoadSnapshot {
  return {
    elapsedSec: round(x.elapsed, 1),
    done: x.done,
    activeVUs: x.done ? 0 : x.activeVUs,
    ...(x.profile ? { model: x.model ?? 'users', stages: x.profile.stages } : {}),
    ...(x.profile && x.model === 'arrivals' ? { dropped: t.dropped } : {}),
    ...(x.stopped ? { stopped: x.stopped } : {}),
    requests: t.requests,
    errors: t.errors,
    connectionFailures: t.connFail,
    errorRate: t.requests ? round(t.errors / t.requests, 4) : 0,
    throughput: x.elapsed ? round(t.requests / x.elapsed, 2) : 0,
    currentRps: x.series.length ? x.series[x.series.length - 1]!.rps : 0,
    bytes: t.bytes,
    latency: t.latency.stats(),
    statusCodes: { ...t.status },
    ...((limited) => (limited ? { rateLimited: limited } : {}))(loadLimitNote({ requests: t.requests, statusCodes: t.status })),
    errorKinds: { ...t.errKinds },
    ...(t.causes && Object.keys(t.causes).length ? { errorCauses: loadErrorCauses(t.causes) } : {}),
    ...(t.requests ? { apdex: loadApdex(t, x.apdexMs) } : {}),
    ...(x.done && t.latency.count ? { distribution: loadDistribution(t.latency) } : {}),
    ...(x.done && t.samples?.length ? { samples: mergeSamples([t.samples], sampleOptions(x.sampleLog)) } : {}),
    // while it runs: the last ten minutes; at its end: the whole test, in at most 600 points
    series: x.done ? fitSeries(x.series) : x.series.slice(-600),
    ...(t.per ? { iterations: t.iterations, perRequest: t.per.map((p) => ({ name: p.name, requests: p.requests, errors: p.errors, latency: p.latency.stats(), ...(p.transaction ? { transaction: true as const } : {}) })) } : {}),
    ...(x.scripts ? { scripts: { ms: x.scripts.latency.stats(), share: x.scripts.of ? round(x.scripts.ms / x.scripts.of, 3) : 0 } } : {}),
    ...(x.scenarios ? { scenarios: x.scenarios, scenarioOrder: x.scenarioOrder ?? 'together' } : {}),
    ...(x.pageResources ? { pageResources: x.pageResources } : {}),
    ...(x.realtime ? { realtime: x.realtime } : {}),
    ...(x.iteration ? { iteration: { count: t.iterations, failed: x.iteration.failed, latency: x.iteration.latency.stats() } } : {}),
    ...(t.newConns + t.reused ? { http: { ttfb: t.ttfb.stats(), newConnections: t.newConns, reused: t.reused, setupMs: t.newConns ? round(t.setupSum / t.newConns, 1) : undefined } } : {}),
  };
}

/** A load test that passed every check, with what its target needs ready (a gRPC caller, a flow's steps, a model). */
export interface PreparedLoadTest {
  url?: string;
  grpcCaller?: Awaited<ReturnType<typeof prepareGrpcCall>>;
  flow?: FlowLoadScenario;
  llm?: ReturnType<ProviderRegistry['resolveModel']>;
}

/**
 * Every check a load test makes before it sends anything (safeguards for each host it would reach, the target
 * ready to run). A host awaits this before it reports the test as started, so a refused test is an error on Start
 * rather than an event after it; runLoadTest calls it when it isn't given the result.
 */
export async function prepareLoadTest(cfg: LoadTestConfig, deps: Pick<LoadTestDeps, 'providers' | 'services' | 'testsDir' | 'flow' | 'shard'> = {}): Promise<PreparedLoadTest> {
  // with a data feed the request as written still has the row's variables in it: the first row's stands for it
  const first = (r: { request: HttpRequestSpec; variants?: HttpRequestSpec[] }) => (cfg.feed && r.variants?.[0]) || r.request;
  const urlOf = (r: HttpRequestSpec) => buildUrl(r.url, r.params, r.pathVariables).toString();
  const url = cfg.target.kind === 'http' ? urlOf(first(cfg.target)) : undefined;
  // a question nobody can answer here is refused before the first request ({{?One-time code}} without an answer or a default)
  const asked = unansweredError(cfg.target.kind === 'http' ? first(cfg.target) : cfg.target.kind === 'sequence' ? cfg.target.requests.map(first) : cfg.target.kind === 'grpc' ? [cfg.target.request.target, cfg.target.request.message, cfg.target.request.metadata] : undefined);
  if (asked) throw asked;
  checkLoadSafeguards(cfg, url);
  // a sequence: every host must pass the safeguards
  if (cfg.target.kind === 'sequence') {
    if (!cfg.target.requests.length) throw new ApsError('ConfigurationError', 'The collection has no HTTP or GraphQL requests to load-test');
    for (const r of cfg.target.requests) checkLoadSafeguards(cfg, urlOf(first(r)));
  }
  // a data feed: a row can name another host, so every row's requests pass the safeguards too (each host once)
  if (cfg.feed) {
    const rows = feedRowCount(cfg);
    if (!rows) throw new ApsError('ConfigurationError', 'The data feed has no rows', { suggestions: ['Choose a dataset with rows, or run the test without data.'] });
    const seen = new Set<string>();
    for (const v of cfg.target.kind === 'http' ? (cfg.target.variants ?? []) : cfg.target.kind === 'sequence' ? cfg.target.requests.flatMap((r) => r.variants ?? []) : []) {
      const u = buildUrl(v.url, v.params, v.pathVariables);
      if (seen.has(u.origin)) continue;
      seen.add(u.origin);
      checkLoadSafeguards(cfg, u.toString());
    }
  }
  if (cfg.stages?.length) loadProfile(cfg.stages); // a stage that cannot run is refused before anything is sent
  else if (!(cfg.virtualUsers >= 1) || !(cfg.durationSec > 0) || !Number.isFinite(cfg.virtualUsers) || !Number.isFinite(cfg.durationSec)) throw new ApsError('ConfigurationError', 'virtualUsers and durationSec must be positive numbers'); // (a text that is not a number is NaN: it must not pass)
  if (cfg.model === 'arrivals' && !cfg.stages?.length) throw new ApsError('ConfigurationError', 'The arrivals model needs stages: how many iterations start each second, and for how long');
  for (const rule of cfg.abortOn ?? []) evaluateThresholds([rule], EMPTY_SNAPSHOT); // a typo fails before the test runs
  // gRPC: the same host safeguards, then one prepared caller for the whole test
  const grpcCaller = cfg.target.kind === 'grpc' ? await (async (t) => {
    const { address, tls } = parseGrpcTarget(t.request.target, t.request.tls);
    checkLoadSafeguards(cfg, `${tls ? 'https' : 'http'}://${address}`);
    return prepareGrpcCall(t.request);
  })(cfg.target) : undefined;
  // a flow: its steps read once; every host it sends to must pass the safeguards
  let flow: FlowLoadScenario | undefined;
  if (cfg.target.kind === 'flow') {
    if (!deps.flow && !deps.services) throw new ApsError('ConfigurationError', 'A flow load test needs the engine services (variables, providers)');
    const one = (file: string) => flowLoadScenario({ file: flowLoadFile(file, deps.testsDir ?? process.cwd()), services: deps.services!, generators: deps.shard?.count, freshUsers: cfg.freshUsers });
    if (deps.flow) flow = deps.flow;
    else if (cfg.target.scenarios?.length) {
      const parts = checkScenarios(cfg.target.scenarios);
      flow = combineScenarios(await Promise.all(parts.map(async (p) => ({ name: p.name, weight: p.weight, scenario: await one(p.file) }))), cfg.target.order);
    } else flow = await one(cfg.target.file);
    for (const u of flow.urls) {
      if (!/\{\{/.test(u)) {
        try {
          new URL(u);
        } catch {
          continue; // not a URL (a gRPC target, an MCP server …)
        }
      }
      checkLoadSafeguards(cfg, u);
    }
  }
  const llm = cfg.target.kind === 'llm' ? deps.providers?.resolveModel(cfg.target.model) : undefined;
  if (cfg.target.kind === 'llm' && !llm) throw new ApsError('ConfigurationError', 'No provider registry for LLM load test');
  return { url, grpcCaller, flow, llm };
}

const NO_LATENCY: LatencyStats = new LatencyRecorder().stats();
/** APDEX of what was counted: satisfied within `t` ms, tolerated within 4 × t; failed requests (with or without an answer) are frustrated. */
export function loadApdex(t: Pick<LoadTally, 'requests' | 'latency' | 'errLatency'>, apdexMs = 500): NonNullable<LoadSnapshot['apdex']> {
  const T = apdexMs > 0 ? apdexMs : 500;
  const all = t.latency.countsBelow([T, 4 * T]);
  const bad = t.errLatency?.countsBelow([T, 4 * T]) ?? [0, 0];
  const satisfied = Math.max(0, all[0]! - bad[0]!);
  const tolerating = Math.max(0, all[1]! - bad[1]! - satisfied);
  return { t: T, score: t.requests ? round((satisfied + tolerating / 2) / t.requests, 3) : 0, satisfied, tolerating, frustrated: Math.max(0, t.requests - satisfied - tolerating) };
}

const DISTRIBUTION_STEPS = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10_000, 20_000, 60_000, 300_000];

/** How many requests took up to each time: round bounds between the fastest and the slowest request. */
export function loadDistribution(latency: LatencyRecorder): NonNullable<LoadSnapshot['distribution']> {
  const s = latency.stats();
  const bounds = DISTRIBUTION_STEPS.filter((b, i) => b < s.max && (DISTRIBUTION_STEPS[i + 1] ?? Infinity) > s.min);
  bounds.push(Math.ceil(s.max));
  const below = latency.countsBelow(bounds);
  return bounds.map((upTo, i) => ({ upTo, count: below[i]! - (i ? below[i - 1]! : 0) })).filter((b, i, all) => b.count > 0 || (i > 0 && i < all.length - 1));
}

/** The most causes a test keeps apart; the rest are counted together (a message with an id in it must not grow without end). */
const MAX_CAUSES = 100;
const OTHER_CAUSES = '\u0001other errors';

/** One more error of a cause (and a step) in a `causes` record. */
export function countLoadError(causes: Record<string, number>, cause: string, step = '', n = 1): void {
  const text = cause.replace(/\s+/g, ' ').trim().slice(0, 200) || 'error';
  let key = `${step}\u0001${text}`;
  if (!(key in causes) && Object.keys(causes).length >= MAX_CAUSES) key = OTHER_CAUSES;
  causes[key] = (causes[key] ?? 0) + n;
}

/** A `causes` record as rows, most frequent first. */
export function loadErrorCauses(causes: Record<string, number>, limit = 50): NonNullable<LoadSnapshot['errorCauses']> {
  return Object.entries(causes)
    .map(([key, count]) => {
      const at = key.indexOf('\u0001');
      const step = key.slice(0, at);
      return { ...(step ? { step } : {}), cause: key.slice(at + 1), count };
    })
    .sort((a, b) => b.count - a.count || a.cause.localeCompare(b.cause))
    .slice(0, limit);
}

const EMPTY_SNAPSHOT: LoadSnapshot = { elapsedSec: 0, done: false, activeVUs: 0, requests: 0, errors: 0, connectionFailures: 0, errorRate: 0, throughput: 0, currentRps: 0, bytes: 0, latency: NO_LATENCY, statusCodes: {}, errorKinds: {}, series: [] };

/** Live load-test recorders stay exact for 20,000 samples, then become histograms (a 30-minute run never sorts millions of samples per tick). */
export const LIVE_RECORDER = { exactUpTo: 20_000 };

/** Run a load test. The target must already have variables resolved. */
export async function runLoadTest(cfg: LoadTestConfig, deps: LoadTestDeps = {}): Promise<LoadSnapshot> {
  const { grpcCaller, flow, llm } = deps.prepared ?? (await prepareLoadTest(cfg, deps));

  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  deps.signal?.addEventListener('abort', onAbort, { once: true });
  if (deps.signal?.aborted) ctrl.abort(); // a stop that came while the test was being prepared
  const signal = ctrl.signal;
  /**
   * The users this generator has: all of them, or (one of several generators) those whose number is its index modulo
   * the count, so the plan's "users below the target are active" holds across the generators without any talk between them.
   */
  const shard = deps.shard;
  const userIds = Array.from({ length: peakUsers(cfg) }, (_, i) => i).filter((i) => !shard || i % shard.count === shard.index);
  /** The most users at once here: the size of the connection pools and of the pool of users. */
  const slots = Math.max(1, userIds.length);
  const share = shard ? 1 / shard.count : 1;
  /** This generator's part of the iterations in all (the first generators take the remainder). */
  const maxIterations = cfg.maxIterations && shard ? Math.floor(cfg.maxIterations / shard.count) + (shard.index < cfg.maxIterations % shard.count ? 1 : 0) : cfg.maxIterations;

  const latency = new LatencyRecorder(LIVE_RECORDER);
  const ttft = new LatencyRecorder(LIVE_RECORDER);
  const gen = new LatencyRecorder(LIVE_RECORDER);
  const status: Record<string, number> = {};
  const errKinds: Record<string, number> = {};
  const causes: Record<string, number> = {};
  const errLat = new LatencyRecorder(LIVE_RECORDER);
  const errorCause = (err: { kind: string; message?: string }) => `${err.kind}${err.message ? `: ${err.message}` : ''}`;
  const series: LoadSnapshot['series'] = [];
  let requests = 0;
  let errors = 0;
  let connFail = 0;
  // HTTP: server time and connection reuse
  const ttfbRec = new LatencyRecorder(LIVE_RECORDER);
  let newConns = 0;
  let reusedConns = 0;
  let setupSum = 0;
  const recordHttp = (r: Parameters<typeof timingSummary>[0]) => {
    const t = timingSummary(r);
    if (t.ttfbMs !== undefined) ttfbRec.record(t.ttfbMs);
    if (t.reusedConnection === true) reusedConns++;
    else if (t.reusedConnection === false) {
      newConns++;
      setupSum += (t.dnsMs ?? 0) + (t.tcpMs ?? 0) + (t.tlsMs ?? 0);
    }
  };
  let bytes = 0;
  // Requests whose bytes are the same on every send go the generator's fast way (protocols/http/fast-send.ts); the others,
  // and one that turns out to redirect, go through executeHttp. Their connections are counted as the pool opens them.
  const fastOf = (r: HttpRequestSpec) => fastHttpSender(r, { poolConnections: slots, redactor: deps.redactor }).catch(() => undefined);
  // users with addresses of their own: a list of senders for each address (its pools), made as that address
  const sources = cfg.sourceAddresses?.length ? checkSourceAddresses(cfg.sourceAddresses) : undefined;
  const sourceOf = (user: number) => (sources ? sources[user % sources.length] : undefined);
  const fastOfAll = async (): Promise<Array<FastSender | undefined>> => (cfg.feed ? [] : cfg.target.kind === 'http' ? [await fastOf(cfg.target.request)] : cfg.target.kind === 'sequence' ? await Promise.all(cfg.target.requests.map((r) => fastOf(r.request))) : []);
  const fastFrom = new Map<string, Array<FastSender | undefined>>();
  for (const a of sources ?? []) fastFrom.set(a, await withSourceAddress(a, fastOfAll));
  const fast: Array<FastSender | undefined> = sources ? [...fastFrom.values()].flat() : cfg.feed ? [] : cfg.target.kind === 'http' ? [await fastOf(cfg.target.request)] : cfg.target.kind === 'sequence' ? await Promise.all(cfg.target.requests.map((r) => fastOf(r.request))) : [];
  const fastOrigins = new Set(fast.flatMap((f) => (f ? [f.origin] : [])));
  let fastRequests = 0;
  /** A data feed: the sender of request `i` for row `row`, made when the row is first used (undefined: the full way). */
  const rowSenders: Array<Array<Promise<FastSender | undefined> | undefined>> = [];
  const noFast = new Set<number>();
  const rowSender = (i: number, row: number, request: HttpRequestSpec): Promise<FastSender | undefined> => {
    const list = (rowSenders[i] ??= []);
    return (list[row] ??= fastOf(request).then((f) => {
      if (f) fastOrigins.add(f.origin);
      if (f && signal.aborted) f.abort(signal.reason);
      return f;
    }));
  };
  let fastNew = 0;
  const connecting = new WeakMap<object, number>();
  const originOf = (m: unknown) => {
    const p = (m as { connectParams?: { protocol?: string; host?: string } }).connectParams;
    return p?.protocol && p.host ? { key: p as object, origin: `${p.protocol}//${p.host}` } : undefined;
  };
  const onBeforeConnect = (m: unknown) => {
    const o = originOf(m);
    if (o && fastOrigins.has(o.origin)) connecting.set(o.key, performance.now());
  };
  const onConnected = (m: unknown) => {
    const o = originOf(m);
    if (!o || !fastOrigins.has(o.origin)) return;
    fastNew++;
    const t = connecting.get(o.key);
    if (t !== undefined) setupSum += performance.now() - t;
  };
  const counted = fastOrigins.size > 0 || !!cfg.feed;
  if (counted) {
    subscribe('undici:client:beforeConnect', onBeforeConnect);
    subscribe('undici:client:connected', onConnected);
    signal.addEventListener('abort', () => (fast.forEach((f) => f?.abort(signal.reason)), rowSenders.forEach((l) => l.forEach((p) => void p?.then((f) => f?.abort(signal.reason))))), { once: true });
  }
  /**
   * executeHttp for a test that may only reach local hosts: a redirect is followed here, hop by hop, and one that leads to a
   * remote host is refused (the request fails, and is counted as that) instead of loading a system nobody named.
   * `checkFirst`: the request itself is already where a redirect led (the fast way saw the redirect).
   */
  const sendFull = async (request: HttpRequestSpec, o: Parameters<typeof executeHttp>[1], checkFirst = false): ReturnType<typeof executeHttp> => {
    if (cfg.allowRemoteHosts) return executeHttp(request, o);
    let current = request;
    for (let hop = 0; ; hop++) {
      const at = buildUrl(current.url, current.params, current.pathVariables);
      if ((hop > 0 || checkFirst) && !isLocalHost(at.hostname))
        throw new ApsError('ConfigurationError', `The answer redirects to the remote host "${at.hostname}", which this load test may not reach`, { suggestions: ['Allow remote hosts for this run (--allow-remote in the CLI) when you are authorised to load-test it, or test the address the redirect leads to on purpose.'] });
      const x = await executeHttp({ ...current, settings: { ...current.settings, followRedirects: false } }, o);
      const location = REDIRECT_STATUS.has(x.response.status) ? x.response.headers.find(([k]) => k.toLowerCase() === 'location')?.[1] : undefined;
      if (!location || request.settings?.followRedirects === false || hop >= (request.settings?.maxRedirects ?? 20)) return x;
      current = afterRedirect(current, x.response.status, new URL(location, at).toString(), at.origin);
    }
  };
  /** One HTTP request of the test, the fast way when it can: its status and size (latency is the caller's). */
  const sendHttp = async (i: number, request: HttpRequestSpec, jar?: CookieJar, row?: number): Promise<{ status: number; size: number; exchange?: SampleExchange }> => {
    // one the sample log reads whole (one in N, or the send after a failure) goes the full way, its body kept
    if (samples.wantFull(i)) {
      const x = await sendFull(request, { signal, maxPreviewBytes: samples.o.bodyBytes, redactor: deps.redactor ?? samples.redactor, cookieJar: jar, poolConnections: slots });
      recordHttp(x.response);
      return { status: x.response.status, size: x.response.size, exchange: x };
    }
    const mine = sources ? fastFrom.get(currentSourceAddress() ?? '') : fast;
    // (rows with addresses: the full way, whose pools are the address's)
    const f = row === undefined ? mine?.[i] : noFast.has(i) || sources ? undefined : await rowSender(i, row, request);
    let sent = request;
    let redirected = false;
    if (f) {
      const r = await f.send(jar);
      if (!r.redirect) {
        fastRequests++;
        ttfbRec.record(r.ttfbMs);
        return r;
      }
      // it redirects: this request is sent the full way from now on (which follows the redirect, cookies included);
      // this one goes on from where the answer leads, so the server does not get the request a second time
      if (row === undefined) mine![i] = undefined;
      else noFast.add(i);
      if (r.location) {
        sent = afterRedirect(request, r.status, r.location, f.origin);
        redirected = true;
      }
    }
    const { response } = await sendFull(sent, { signal, discardBody: true, redactor: deps.redactor, cookieJar: jar, poolConnections: slots }, redirected);
    recordHttp(response);
    return response;
  };
  let tokensIn = 0;
  let tokensOut = 0;
  let cost = 0;
  let costKnown = false;
  let interSum = 0;
  let interN = 0;
  let secReq = 0;
  let secErr = 0;
  let secLat = new LatencyRecorder(LIVE_RECORDER);

  const profile = cfg.stages?.length ? loadProfile(cfg.stages) : undefined;
  const arrivals = !!profile && cfg.model === 'arrivals';
  const delayMs = Math.max(0, cfg.startDelaySec ?? 0) * 1000;
  if (delayMs) await sleep(delayMs, signal).catch(() => undefined);
  const start = performance.now();
  const samples = new SampleLog(cfg.sampleLog, deps.redactor, start);
  const endAt = start + (profile ? profile.totalSec : cfg.durationSec) * 1000;
  flow?.begin?.((endAt - start) / 1000);
  /** What the plan asks for now: users, or (arrivals) iterations per second. */
  const targetNow = (now: number) => planTarget(cfg, profile, now - start, endAt - start);
  const targetVUs = (now: number) => (arrivals ? active : Math.ceil(targetNow(now)));
  let active = 0;
  let dropped = 0;
  let started = 0;
  let stopped: LoadSnapshot['stopped'];
  const nextThink = thinkSampler(cfg.think ?? (cfg.thinkTimeMs || undefined));
  const onError = cfg.onError ?? 'continue';
  const rateProfile = cfg.rateStages?.length ? loadProfile(cfg.rateStages) : undefined;
  const bucket = rateProfile ? new TokenBucket(() => rateProfile.at((performance.now() - start) / 1000) * share) : cfg.requestsPerSecond ? new TokenBucket(cfg.requestsPerSecond * share) : undefined;

  const per = cfg.target.kind === 'sequence' ? cfg.target.requests.map((r) => ({ name: r.name, requests: 0, errors: 0, latency: new LatencyRecorder(LIVE_RECORDER) })) : (flow?.steps ?? []).map((name) => ({ name, requests: 0, errors: 0, latency: new LatencyRecorder(LIVE_RECORDER) }));
  const stepRow = new Map<string, number>();
  per.forEach((p, i) => !stepRow.has(p.name) && stepRow.set(p.name, i));
  // a flow's transactions: a row each after the steps', timed as the sum of its steps in a run
  const txRows = (flow?.transactions ?? []).map((t) => {
    const row: (typeof per)[number] & { transaction: true } = { name: t.name, requests: 0, errors: 0, latency: new LatencyRecorder(LIVE_RECORDER), transaction: true };
    per.push(row);
    return { row, steps: new Set(t.steps) };
  });
  let iterations = 0;
  let iterFailed = 0;
  // pages with their resources
  let pageRes: NonNullable<LoadSnapshot['pageResources']> | undefined;
  // realtime steps: connecting and the first message, apart from the step's whole time
  let rt: { connect: LatencyRecorder; message: LatencyRecorder; sent: number; received: number } | undefined;
  // several scenarios: a row each
  const scen = (flow?.scenarios ?? []).map((s) => ({ ...s, iterations: 0, failed: 0, requests: 0, errors: 0, latency: new LatencyRecorder(LIVE_RECORDER) }));
  const iterLatency = new LatencyRecorder(LIVE_RECORDER);
  // a collection with its scripts: what the scripts took, and the users' time they are a share of
  const scriptLat = new LatencyRecorder(LIVE_RECORDER);
  let scriptMs = 0;
  let passMs = 0;
  /** One request of a sequence: counted like a single-request test, and in its own row. */
  const step = async (i: number, request: HttpRequestSpec, cookieJar?: CookieJar, row?: number, user?: number): Promise<boolean> => {
    const t0 = performance.now();
    const mine = per[i]!;
    let ok = true;
    let cutOff = false;
    try {
      const response = await sendHttp(i, request, cookieJar, row);
      const ms = performance.now() - t0;
      bytes += response.size;
      status[response.status] = (status[response.status] ?? 0) + 1;
      latency.record(ms);
      secLat.record(ms);
      mine.latency.record(ms);
      if (response.status >= 400) {
        ok = false;
        errors++;
        secErr++;
        mine.errors++;
        errLat.record(ms);
        countLoadError(causes, `HTTP ${response.status}`, mine.name);
      }
      if (!ok || response.exchange) samples.record({ i, user, name: mine.name, request, status: response.status, t0, ms, failed: !ok, ...(ok ? {} : { cause: `HTTP ${response.status}` }), exchange: response.exchange });
    } catch (e) {
      if (signal.aborted) return (cutOff = true);
      ok = false;
      const err = normalizeError(e);
      errors++;
      secErr++;
      mine.errors++;
      countLoadError(causes, errorCause(err), mine.name);
      // no answer (a timeout, a refused connection): the time it took is a response time too, or the percentiles of a test
      // where one request in ten times out would be those of the nine that were answered
      const ms = performance.now() - t0;
      latency.record(ms);
      secLat.record(ms);
      mine.latency.record(ms);
      errLat.record(ms);
      samples.record({ user, name: mine.name, request, status: err.kind, t0, ms, failed: true, cause: errorCause(err) });
      errKinds[err.kind] = (errKinds[err.kind] ?? 0) + 1;
      if (err.kind === 'NetworkError' || err.kind === 'TimeoutError') connFail++;
      status[err.kind] = (status[err.kind] ?? 0) + 1;
    } finally {
      // (one the stop cut off was not answered and is not counted; one answered just before is)
      if (!cutOff) {
        requests++;
        secReq++;
        mine.requests++;
      }
    }
    return ok;
  };

  /** A flow: how many runs each user has started (its `{{$iteration}}`). */
  const flowRuns: number[] = [];
  /** One iteration of one user; false when it failed (a failed request, step or call). */
  const once = (jar: CookieJar | undefined, vuIndex: number, row?: number): Promise<boolean> => withSourceAddress(sourceOf(vuIndex), () => onceFrom(jar, vuIndex, row));
  const onceFrom = async (jar: CookieJar | undefined, vuIndex: number, row?: number): Promise<boolean> => {
    if (flow) {
      try {
        // the run's own variables: who runs it and which of its runs this is, and the row of the data feed
        const data = row === undefined ? undefined : cfg.feed?.rows?.[row];
        const r = await withRedirectGuard(cfg.allowRemoteHosts ? undefined : isLocalHost, () => flow.iterate(vuIndex, signal, { ...data, ...(data ? { $row: data, $index: row } : {}), $user: vuIndex + 1, $iteration: (flowRuns[vuIndex] = (flowRuns[vuIndex] ?? 0) + 1) }));
        if (signal.aborted) return true;
        for (const s of r.steps) {
          if (s.status === 'skipped') continue;
          const row = per[stepRow.get(s.name) ?? -1];
          const bad = s.status === 'failed' || s.status === 'error';
          // a step that sends nothing (a think time, a set, a condition …) keeps its row below; its wait is not a response time
          // and it is not a request, so it stays out of the test's numbers (a failed one is an error like any other)
          if (s.logic && !bad) {
            if (row) {
              row.requests++;
              row.latency.record(s.ms);
            }
            continue;
          }
          requests++;
          secReq++;
          latency.record(s.ms);
          secLat.record(s.ms);
          if (s.scriptMs !== undefined) {
            scriptLat.record(s.scriptMs);
            scriptMs += s.scriptMs;
          }
          if (s.resources) {
            pageRes ??= { fetched: 0, notModified: 0, fromCache: 0, failed: 0, bytes: 0 };
            pageRes.fetched += s.resources.fetched;
            pageRes.notModified += s.resources.notModified;
            pageRes.fromCache += s.resources.fromCache;
            pageRes.failed += s.resources.failed;
            pageRes.bytes += s.resources.bytes;
            bytes += s.resources.bytes;
          }
          if (s.realtime) {
            rt ??= { connect: new LatencyRecorder(LIVE_RECORDER), message: new LatencyRecorder(LIVE_RECORDER), sent: 0, received: 0 };
            if (s.realtime.connectMs !== undefined) rt.connect.record(s.realtime.connectMs);
            if (s.realtime.messageMs !== undefined) rt.message.record(s.realtime.messageMs);
            rt.sent += s.realtime.sent;
            rt.received += s.realtime.received;
          }
          const code = s.httpStatus !== undefined ? String(s.httpStatus) : s.status;
          status[code] = (status[code] ?? 0) + 1;
          if (bad) {
            errors++;
            secErr++;
            errLat.record(s.ms);
            samples.record({ user: vuIndex + 1, name: s.name, status: s.httpStatus ?? s.status, t0: performance.now() - s.ms, ms: s.ms, failed: true, cause: s.problem ?? (s.httpStatus !== undefined ? `HTTP ${s.httpStatus}` : s.status) });
            countLoadError(causes, s.problem ?? (s.httpStatus !== undefined ? `HTTP ${s.httpStatus}` : s.status), s.name);
          }
          if (row) {
            row.requests++;
            row.latency.record(s.ms);
            if (bad) row.errors++;
          }
        }
        for (const t of txRows) {
          const ran = r.steps.filter((s) => s.status !== 'skipped' && t.steps.has(s.name));
          if (!ran.length) continue;
          t.row.requests++;
          t.row.latency.record(ran.reduce((sum, s) => sum + s.ms, 0));
          if (ran.some((s) => s.status === 'failed' || s.status === 'error')) t.row.errors++;
        }
        iterations++;
        passMs += r.ms;
        iterLatency.record(r.ms);
        if (!r.ok) iterFailed++;
        const mine = r.scenario === undefined ? undefined : scen[r.scenario];
        if (mine) {
          mine.iterations++;
          mine.latency.record(r.ms);
          if (!r.ok) mine.failed++;
          for (const s of r.steps) {
            if (s.status === 'skipped' || (s.logic && s.status !== 'failed' && s.status !== 'error')) continue;
            mine.requests++;
            if (s.status === 'failed' || s.status === 'error') mine.errors++;
          }
        }
        return r.ok;
      } catch (e) {
        if (signal.aborted) return true;
        const err = normalizeError(e);
        errors++;
        secErr++;
        iterFailed++;
        countLoadError(causes, errorCause(err));
        errKinds[err.kind] = (errKinds[err.kind] ?? 0) + 1;
        return false;
      }
    }
    if (cfg.target.kind === 'sequence') {
      const reqs = cfg.target.requests;
      let all = true;
      for (let i = 0; i < reqs.length; i++) {
        if (signal.aborted || performance.now() >= endAt) return all;
        if (i > 0 && bucket) await bucket.take(signal).catch(() => undefined);
        if (!(await step(i, (row === undefined ? undefined : reqs[i]!.variants?.[row]) ?? reqs[i]!.request, jar, row, vuIndex + 1))) {
          all = false;
          // the rest of the sequence would run on a broken session
          if (onError !== 'continue') break;
        }
      }
      iterations++;
      return all;
    }
    const t0 = performance.now();
    let ok = true;
    let cutOff = false;
    try {
      if (grpcCaller) {
        const r = await grpcCaller.call(signal);
        const ms = performance.now() - t0;
        latency.record(ms);
        secLat.record(ms);
        status[r.codeName] = (status[r.codeName] ?? 0) + 1;
        if (r.code !== 0) {
          ok = false;
          errors++;
          secErr++;
          errLat.record(ms);
          samples.record({ user: vuIndex + 1, status: r.codeName, t0, ms, failed: true, cause: `gRPC ${r.codeName}` });
          countLoadError(causes, `gRPC ${r.codeName}`);
          if (r.codeName === 'UNAVAILABLE' || r.codeName === 'DEADLINE_EXCEEDED') connFail++;
        }
      } else if (cfg.target.kind === 'http') {
        const sent = (row === undefined ? undefined : cfg.target.variants?.[row]) ?? cfg.target.request;
        const response = await sendHttp(0, sent, undefined, row);
        const ms = performance.now() - t0;
        if (response.status >= 400 || response.exchange) samples.record({ i: 0, user: vuIndex + 1, request: sent, status: response.status, t0, ms, failed: response.status >= 400, ...(response.status >= 400 ? { cause: `HTTP ${response.status}` } : {}), exchange: response.exchange });
        bytes += response.size;
        status[response.status] = (status[response.status] ?? 0) + 1;
        latency.record(ms);
        secLat.record(ms);
        if (response.status >= 400) {
          ok = false;
          errors++;
          secErr++;
          errLat.record(ms);
          countLoadError(causes, `HTTP ${response.status}`);
        }
      } else {
        const tgt = cfg.target as Extract<LoadTarget, { kind: 'llm' }>;
        const r = await llm!.provider.chat({ model: llm!.model, messages: [{ role: 'user', content: tgt.prompt }], stream: tgt.stream ?? true, temperature: tgt.model.temperature, maxTokens: tgt.model.maxTokens, signal });
        const ms = performance.now() - t0;
        latency.record(ms);
        secLat.record(ms);
        gen.record(r.timing.totalMs);
        if (r.timing.firstTokenMs !== undefined) ttft.record(r.timing.firstTokenMs);
        if (r.timing.interTokenMsAvg !== undefined) {
          interSum += r.timing.interTokenMsAvg;
          interN++;
        }
        tokensIn += r.usage.inputTokens;
        tokensOut += r.usage.outputTokens;
        const c = estimateCost(deps.pricing ?? [], llm!.provider.config, r.model || llm!.model, r.usage);
        if (c.cost !== undefined) {
          cost += c.cost;
          costKnown = true;
        }
        status['200'] = (status['200'] ?? 0) + 1;
      }
    } catch (e) {
      if (signal.aborted) return (cutOff = true);
      ok = false;
      const err = normalizeError(e);
      errors++;
      secErr++;
      countLoadError(causes, errorCause(err));
      // (no answer: its time counts in the percentiles, as in a sequence)
      const ms = performance.now() - t0;
      latency.record(ms);
      secLat.record(ms);
      errLat.record(ms);
      samples.record({ user: vuIndex + 1, ...(cfg.target.kind === 'http' ? { request: cfg.target.request } : {}), status: err.kind, t0, ms, failed: true, cause: errorCause(err) });
      errKinds[err.kind] = (errKinds[err.kind] ?? 0) + 1;
      if (err.kind === 'NetworkError' || err.kind === 'TimeoutError') connFail++;
      const st = (err.details?.status as number | undefined) ?? err.kind;
      status[st] = (status[st] ?? 0) + 1;
    } finally {
      if (!cutOff) {
        requests++;
        secReq++;
      }
    }
    return ok;
  };

  /**
   * The data feed: which row an iteration of user `i` runs with. One of several generators takes the rows whose number
   * is its index modulo the count, so each row is used once across them. `END`: every row is used and the feed stops.
   */
  const feed = cfg.feed;
  const END = -1;
  const allRows = feed ? Array.from({ length: feedRowCount(cfg) }, (_, r) => r) : [];
  const myRows = allRows.filter((r) => !shard || feed!.per === 'user' || r % shard.count === shard.index);
  // fewer rows than generators: a feed that goes round gives this generator all the rows (it would send nothing); one that ends at its last row uses each row once, so this generator has none
  const feedRows = !myRows.length && allRows.length && feed!.atEnd !== 'stop' ? allRows.map((_, k) => allRows[(k + (shard?.index ?? 0)) % allRows.length]!) : myRows;
  if (feed?.order === 'random' && feed.atEnd === 'stop') for (let k = feedRows.length - 1; k > 0; k--) {
    const j = Math.floor(Math.random() * (k + 1));
    [feedRows[k], feedRows[j]] = [feedRows[j]!, feedRows[k]!];
  }
  let feedAt = 0;
  let feedEnded = false;
  const nextRow = (i: number): number | undefined => {
    if (!feed) return undefined;
    if (!feedRows.length) return (feedEnded = true), END;
    if (feed.per === 'user') return feedRows[i % feedRows.length];
    if (feed.atEnd !== 'stop' && feed.order === 'random') return feedRows[Math.floor(Math.random() * feedRows.length)];
    if (feedAt >= feedRows.length) {
      if (feed.atEnd === 'stop') return (feedEnded = true), END;
      feedAt = 0;
    }
    return feedRows[feedAt++];
  };

  const stopTest = (why: NonNullable<LoadSnapshot['stopped']>) => {
    stopped ??= why;
    ctrl.abort();
  };
  /** May another iteration start? (the stop rule on iterations in all) */
  const mayStart = () => {
    if (cfg.maxIterations && started >= (maxIterations ?? 0)) return false;
    started++;
    return true;
  };
  /** Users that stopped after a failed iteration (onError stopUser). */
  let gaveUp = 0;
  /** After an iteration: what a failure means for the user, then its pause (think time, and the rest of its pacing). */
  const after = async (ok: boolean, t0: number): Promise<boolean> => {
    if (!ok && onError === 'stopTest') return stopTest({ reason: 'error' }), false;
    if (!ok && onError === 'stopUser') return gaveUp++, false;
    const pause = Math.max(nextThink(), cfg.pacingMs ? cfg.pacingMs - (performance.now() - t0) : 0);
    // (a pause never outlives the test: a long pacing would hold the end back, with nothing sent)
    const left = Math.max(0, endAt - performance.now());
    if (pause > 0) await sleep(Math.min(pause, left), signal).catch(() => undefined);
    // a pause cut short by the end is the user's last: a timer that fires a moment early must not let one more iteration start
    return pause <= left;
  };

  /** Stop, or the end of the test: what a wait for the request rate listens to (a low rate must not hold the end back). */
  let ending: AbortSignal | undefined;
  const untilEnd = () => (ending ??= AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, Math.ceil(endAt - performance.now())))]));

  const vu = async (i: number) => {
    // a collection: every virtual user keeps its own cookies, like a real session (log in, then use it)
    const jar = cfg.target.kind === 'sequence' ? new CookieJar() : undefined;
    let mine = 0;
    while (!signal.aborted && performance.now() < endAt) {
      if (cfg.iterationsPerUser && mine >= cfg.iterationsPerUser) break;
      if (i >= targetNow(performance.now())) {
        await sleep(100, signal).catch(() => undefined);
        continue;
      }
      if (bucket) await bucket.take(untilEnd()).catch(() => undefined);
      if (signal.aborted || performance.now() >= endAt) break;
      const row = nextRow(i);
      if (row === END || !mayStart()) break;
      mine++;
      active++;
      const t0 = performance.now();
      const ok = await once(jar, i, row);
      active--;
      if (!(await after(ok, t0))) break;
    }
  };

  /**
   * The open model: iterations start at the plan's rate whatever the server does. Each takes a free user (its cookies
   * stay with it); when every user is busy the iteration is dropped and counted, so a server that cannot keep up
   * shows as dropped arrivals instead of as a quietly lower load.
   */
  const arrive = async () => {
    const jars = cfg.target.kind === 'sequence' ? Array.from({ length: slots }, () => new CookieJar()) : undefined;
    // the users in turn, the one free the longest first: every user (its scenario, its row, its address) takes part, whatever the rate
    const free = Array.from({ length: userIds.length }, (_, i) => i);
    let freeAt = 0;
    const inFlight = new Set<Promise<void>>();
    let due = 0;
    let last = performance.now();
    while (!signal.aborted && last < endAt) {
      await sleep(1, signal).catch(() => undefined);
      const now = Math.min(performance.now(), endAt);
      // the rate at the middle of the interval: exact for a straight ramp
      due += (targetNow((last + now) / 2) * share * (now - last)) / 1000;
      last = now;
      while (due >= 1 && !signal.aborted) {
        due--;
        if (freeAt >= free.length) {
          dropped++; // every user is busy (a dropped arrival is not an iteration: it does not count towards the stop rule)
          continue;
        }
        if (!mayStart()) return void (await Promise.allSettled(inFlight));
        const i = free[freeAt++]!;
        if (freeAt > 1024 && freeAt * 2 > free.length) {
          free.splice(0, freeAt);
          freeAt = 0;
        }
        const row = nextRow(userIds[i] ?? i);
        if (row === END) return void (free.push(i), await Promise.allSettled(inFlight));
        active++;
        const p: Promise<void> = once(jars?.[i], userIds[i] ?? i, row)
          .then((ok) => {
            if (!ok && onError === 'stopTest') stopTest({ reason: 'error' });
          })
          .finally(() => {
            active--;
            free.push(i);
            inFlight.delete(p);
          });
        inFlight.add(p);
      }
    }
    await Promise.allSettled(inFlight);
  };

  const tally = (): LoadTally => ({
    requests,
    errors,
    connFail,
    bytes,
    status,
    errKinds,
    causes,
    errLatency: errLat,
    latency,
    ttfb: ttfbRec,
    newConns: newConns + fastNew,
    reused: reusedConns + Math.max(0, fastRequests - fastNew),
    setupSum,
    per: cfg.target.kind === 'sequence' || flow ? per : undefined,
    iterations,
    dropped,
  });
  /** The counts as plain data, with the second that just ended (several generators: load/parallel.ts adds them up). */
  const raw = (done = false): LoadRaw => {
    const t = tally();
    const kept = done ? samples.list() : [];
    return { ...t, ...(kept.length ? { samples: kept } : {}), status: { ...status }, errKinds: { ...errKinds }, causes: { ...causes }, errLat: errLat.dump(), latency: latency.dump(), ttfb: ttfbRec.dump(), per: t.per?.map((p) => ({ requests: p.requests, errors: p.errors, latency: p.latency.dump() })), active, sec: { req: secReq, err: secErr, lat: secLat.dump() }, stopped };
  };
  const snapshot = (done: boolean): LoadSnapshot => {
    const elapsed = (performance.now() - start) / 1000;
    const snap = composeSnapshot(done ? { ...tally(), samples: samples.list() } : tally(), { elapsed, done, sampleLog: cfg.sampleLog, activeVUs: targetVUs(performance.now()), series, profile, model: cfg.model, stopped, iteration: flow ? { failed: iterFailed, latency: iterLatency } : undefined, apdexMs: cfg.apdexMs, ...(flow?.scripts ? { scripts: { latency: scriptLat, ms: scriptMs, of: passMs } } : {}), ...(pageRes ? { pageResources: { ...pageRes } } : {}), ...(rt ? { realtime: { connect: rt.connect.stats(), message: rt.message.stats(), sent: rt.sent, received: rt.received } } : {}), ...(scen.length ? { scenarios: scen.map((s) => ({ name: s.name, share: round(s.share, 4), iterations: s.iterations, failed: s.failed, requests: s.requests, errors: s.errors, latency: s.latency.stats() })), scenarioOrder: flow?.order } : {}) });
    if (cfg.target.kind === 'llm')
      snap.ai = {
        inputTokens: tokensIn,
        outputTokens: tokensOut,
        totalTokens: tokensIn + tokensOut,
        tokensPerSec: elapsed ? round(tokensOut / elapsed, 1) : 0,
        costUsd: costKnown ? round(cost, 6) : undefined,
        ttft: ttft.stats(),
        interTokenMsAvg: interN ? round(interSum / interN, 2) : undefined,
        generation: gen.stats(),
      };
    return snap;
  };

  const ticker = setInterval(() => {
    const p95 = secLat.stats().p95;
    series.push({ t: round((performance.now() - start) / 1000, 0), rps: secReq, p95, errors: secErr, vus: targetVUs(performance.now()) });
    deps.onRaw?.(raw(), false);
    secReq = 0;
    secErr = 0;
    secLat = new LatencyRecorder(LIVE_RECORDER);
    const live = snapshot(false);
    deps.onSnapshot?.(live);
    // a rule that is already lost ends the test: no point in loading a server that has failed the test
    if (cfg.abortOn?.length && live.elapsedSec >= (cfg.abortGraceSec ?? 5) && live.requests) {
      const lost = evaluateThresholds(cfg.abortOn, live).find((t) => !t.passed);
      if (lost) stopTest({ reason: 'threshold', rule: lost.expr });
    }
  }, 1000);

  try {
    if (arrivals) await arrive();
    else await Promise.all(userIds.map((i) => vu(i)));
    // every iteration the stop rules allow is done, before the plan's time was up
    if (!signal.aborted && performance.now() < endAt - 50) stopped ??= { reason: feedEnded ? 'data' : !arrivals && gaveUp >= userIds.length && gaveUp > 0 ? 'users' : 'iterations' };
  } finally {
    clearInterval(ticker);
    if (counted) {
      unsubscribe('undici:client:beforeConnect', onBeforeConnect);
      unsubscribe('undici:client:connected', onConnected);
    }
    deps.signal?.removeEventListener('abort', onAbort);
    grpcCaller?.close();
  }
  deps.onRaw?.(raw(true), true);
  const final = snapshot(true);
  deps.onSnapshot?.(final);
  return final;
}
