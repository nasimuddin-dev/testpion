import { withEngine, folderSelection } from './server-kit.js';
import { ApsError } from '../../errors.js';
import { collectionLoadTarget, collectionScriptScenario } from '../../load/collection-load.js';
import { parseScenario } from '../../load/scenarios.js';
import { resolveLoadAgents } from '../../load/agents.js';
import { feedVariants, workspaceLoadFeed } from '../../load/feed.js';
import { loadHistory, loadRunRecord, recordLoadRun } from '../../load/history.js';
import { baselineFromHistory, compareLoadRuns, loadNumbersOf, parseTolerance } from '../../load/baseline.js';
import { applyLoadPlan, isLocalHost, type LoadTarget } from '../../load/load.js';
import { checkLoadObserve, runLoadObserved, type LoadObserve } from '../../load/observe.js';
import { parseMetricsOut } from '../../load/metrics-out.js';
import type { LoadPlanInput } from '../../load/profile.js';
import { evaluateThresholds, parseThreshold } from '../../load/thresholds.js';
import { parseGrpcTarget } from '../../protocols/grpc/grpc.js';
import { reflectServer } from '../../protocols/grpc/reflection.js';
import { shortId } from '../../util/ids.js';
import { str, limitArg } from '../tool.js';
import type { Tool } from '../tool.js';
import type { ModuleToolDeps } from './deps.js';

/** Load tests and their history. */
export function loadTools(d: ModuleToolDeps): Tool[] {
  const { store, secrets, settings, redactor, findCollection, checkEnvironment } = d;
  return [
    {
      name: 'load_history',
      description:
        'Earlier load tests of this workspace, newest first: when, target, users, duration, requests, req/s, error rate, p50 / p95 / p99 (ms), status codes, pass/fail rules. Shows whether an API got slower or less reliable.',
      inputSchema: { type: 'object', properties: { query: str('In the name or target'), limit: { type: 'number', description: 'Default 20, max 200' } } },
      run: (a) => loadHistory(store, { query: a.query ? String(a.query) : undefined, limit: limitArg(a.limit, 20, 200) }),
    },
    {
      name: 'load_test',
      write: true,
      description:
        'Load-test a local API (localhost / private network only): a URL, a collection (each user sends its requests in order, own cookies) or a flow file (`test_file`; per-step numbers and `iteration`: runs, failed, p50 / p95). Returns throughput, latency percentiles, error rate, status codes, per-request numbers.',
      inputSchema: {
        type: 'object',
        properties: {
          url: str('URL (GET), or use collection'),
          collection: str('Collection name or id'),
          folder: str('Collection: only this folder or request'),
          test_file: str('Or a flow file (inside tests/): each user runs the whole flow'),
          environment: str('Environment name'),
          virtualUsers: { type: 'number', description: '1–50 (default 5)' },
          durationSec: { type: 'number', description: '1–60 s (default 10)' },
          feed: str('A dataset: a row per iteration, fields as {{variables}}'),
          warmUp: { type: 'boolean', description: 'Collection: a scripted run first' },
          scripts: { type: 'boolean', description: 'Collection: scripts for every user' },
          plan: { type: 'object', description: 'Shape: { stages: "10s:20, 30s:20, 5s:0" (time:target, "!" = step; max 60 s), model: "arrivals" (iterations/s), maxUsers, think: "500±200", pacingMs, iterationsPerUser, maxIterations, onError, abortOnFail, scenarios: ["file:weight"], order, freshUsers, metricsOut: "influxdb:<url>", serverMetrics: "<url>", agents: ["host:port=code"] }' },
          thresholds: { type: 'array', items: { type: 'string' }, description: 'Pass/fail rules: ["p95<500", "errors<1%", "p99[Get pet]<800"]' },
          grpc: { type: 'object', description: 'Or gRPC: { target: "host:50051", method: "pkg.Service/Method", message: {…} }', properties: { target: { type: 'string' }, method: { type: 'string' }, message: { type: 'object' } }, required: ['target', 'method'] },
        },
      },
      run: async (a) => {
        const environment = checkEnvironment(a.environment);
        const vus = Math.min(50, Math.max(1, Number(a.virtualUsers) || 5));
        const duration = Math.min(60, Math.max(1, Number(a.durationSec) || 10));
        const c = a.collection ? findCollection(a.collection) : undefined;
        const g = a.grpc as { target?: string; method?: string; message?: unknown } | undefined;
        if (!c && !a.url && !g && !a.test_file) throw new ApsError('ValidationError', 'Give a url, a collection, a test_file or grpc');
        const thresholds = Array.isArray(a.thresholds) ? (a.thresholds as unknown[]).map(String) : [];
        thresholds.forEach(parseThreshold); // a typo fails before the test runs
        return withEngine({ store, secrets, settings }, { environment, collectionId: c?.id }, async (ctx) => {
          let target: LoadTarget;
          let prep: { requests?: string[]; unresolved: string[] } | undefined;
          const feed = a.feed ? await workspaceLoadFeed(store, { dataset: String(a.feed) }, c ? (a.scripts === true ? 'flow' : 'sequence') : g ? 'grpc' : a.test_file ? 'flow' : 'http') : undefined;
          let flow: ReturnType<typeof collectionScriptScenario> | undefined;
          if (c && a.scripts === true) {
            flow = collectionScriptScenario({ collection: c, selection: folderSelection(c, a.folder), services: ctx.services });
            target = { kind: 'flow', file: `collection:${c.name}`, name: c.name };
            prep = { requests: flow.steps, unresolved: [] };
          } else if (c) {
            const selection = folderSelection(c, a.folder);
            const t = await collectionLoadTarget({ collection: c, selection, services: ctx.services, warmUp: a.warmUp === true, rows: feed?.rows });
            target = t.target;
            prep = { requests: t.target.requests.map((x) => x.name), unresolved: t.unresolved };
          } else if (g) {
            const gt = ctx.vars.resolve(String(g.target));
            const descriptorSet = (await reflectServer(parseGrpcTarget(gt))).descriptorSet;
            target = { kind: 'grpc', request: { target: gt, method: String(g.method), message: JSON.stringify(ctx.vars.resolveDeep(g.message ?? {})), descriptorSet } };
          } else if (a.test_file) {
            const sc = (a.plan ?? {}) as { scenarios?: unknown; order?: unknown };
            const more = Array.isArray(sc.scenarios) ? sc.scenarios.map((x) => parseScenario(String(x))) : [];
            target = { kind: 'flow', file: String(a.test_file).replace(/^tests[\\/]/, ''), ...(more.length ? { scenarios: [{ file: String(a.test_file) }, ...more], order: sc.order === 'sequence' ? ('sequence' as const) : ('together' as const) } : {}) };
          }
          else if (feed) {
            const missing = new Set<string>();
            const variants = feedVariants({ method: 'GET', url: String(a.url) }, ctx.vars, feed.rows, missing);
            target = { kind: 'http', request: variants[0]!, variants };
            prep = { unresolved: [...missing] };
          } else target = { kind: 'http', request: { method: 'GET', url: ctx.vars.resolve(String(a.url)) } };
          const startedAt = new Date().toISOString();
          const { abortOnFail, scenarios: _scenarios, order: _order, freshUsers, sourceAddresses, metricsOut, serverMetrics, serverMetricNames, agents: agentTexts, agentWaitSec, baseline, tolerance, ...plan } = (a.plan ?? {}) as LoadPlanInput & { agents?: unknown; agentWaitSec?: unknown; baseline?: unknown; tolerance?: unknown; abortOnFail?: boolean; scenarios?: unknown; order?: unknown; freshUsers?: unknown; sourceAddresses?: unknown; metricsOut?: unknown; serverMetrics?: unknown; serverMetricNames?: unknown };
          // around the test: both stay on this computer or its network, like the target
          const observe: LoadObserve = { ...(typeof metricsOut === 'string' ? { metricsOut: ctx.vars.resolve(metricsOut) } : {}), ...(typeof serverMetrics === 'string' ? { serverMetrics: ctx.vars.resolve(serverMetrics), serverMetricNames: Array.isArray(serverMetricNames) ? serverMetricNames.map(String) : undefined } : {}), labels: { test: c ? c.name : String(a.test_file ?? a.url ?? 'load test') } };
          checkLoadObserve(observe);
          for (const u of [observe.metricsOut && parseMetricsOut(observe.metricsOut).url, observe.serverMetrics]) if (u && !isLocalHost(new URL(u).hostname)) throw new ApsError('ValidationError', `From here, metrics are sent to and read from this computer or its network only, not ${new URL(u).hostname}`);
          // the user's load agents: like the target, on this computer or its network
          const agents = resolveLoadAgents(agentTexts, (t) => ctx.vars.resolve(t), ctx.redactor);
          for (const g of agents) if (!isLocalHost(g.host)) throw new ApsError('ValidationError', `From here, load agents are on this computer or its network only, not ${g.host}`);
          const cfg = applyLoadPlan({ target, ...(feed ? { feed: { ...feed.choices, ...(a.test_file || flow ? { rows: feed.rows } : {}) } } : {}), sampleLog: { failures: 5, bodyBytes: 500 }, ...(freshUsers === true ? { freshUsers: true } : {}), ...(Array.isArray(sourceAddresses) && sourceAddresses.length ? { sourceAddresses: sourceAddresses.map(String) } : {}), virtualUsers: vus, durationSec: duration, allowRemoteHosts: false, environmentIsProduction: !!ctx.environment?.isProduction, maxVirtualUsers: 50 }, a.plan ? { ...plan, abortOn: abortOnFail ? thresholds : undefined } : undefined);
          if (cfg.durationSec > 60) throw new ApsError('ValidationError', `The stages run for ${cfg.durationSec} s: a load test from here lasts at most 60 s`);
          const s = await runLoadObserved(cfg, { redactor: ctx.redactor, services: ctx.services, testsDir: store.path('tests'), ...(flow ? { flow } : {}) }, { workers: 1, agents, agentWaitSec: Math.min(Math.max(Number(agentWaitSec) || 0, 0), 60) }, observe);
          const { series: _series, ...summary } = s;
          const checked = thresholds.length ? evaluateThresholds(thresholds, s) : undefined;
          const targetText = c ? `collection ${c.name}${a.folder ? ` / ${String(a.folder)}` : ''}${flow ? ' (with scripts)' : ''}` : g ? `gRPC ${String(g.target)} ${String(g.method)}` : a.test_file ? `test file ${target.kind === 'flow' ? target.file : ''}` : `GET ${redactor.redactUrl(String(a.url))}`;
          // plan.baseline: "last" (the latest run of the same test in the load history) or a run id: the same numbers beside these
          let compared: Record<string, unknown> | undefined;
          if (typeof baseline === 'string' && baseline.trim()) {
            const earlier = baselineFromHistory(loadHistory(store, { limit: 500 }), baseline.trim(), { name: targetText });
            if (!earlier && baseline.trim() !== 'last') throw new ApsError('ValidationError', `plan.baseline: no run ${baseline.trim()} in the load history (load_history lists them); "last" is the latest run of the same test`);
            compared = earlier ? { ...compareLoadRuns(loadNumbersOf(earlier), { ...loadNumbersOf(s), virtualUsers: cfg.virtualUsers, durationSec: cfg.durationSec }, tolerance === undefined ? 10 : parseTolerance(tolerance)) } : { note: 'no earlier run of this test to compare with yet' };
          }
          // kept in the workspace's load history like the app's load tests (load_history reads it)
          if (s.requests) {
            recordLoadRun(
              store,
              loadRunRecord(s, { id: shortId('load-'), startedAt, name: targetText, target: targetText, environment, virtualUsers: cfg.virtualUsers, durationSec: cfg.durationSec, thresholds: checked?.map((t) => ({ expr: t.expr, passed: t.passed, actual: t.actual })) }),
            );
          }
          return { ...prep, ...(feed ? { feed: feed.text } : {}), environment: environment ?? null, ...summary, ...(checked ? { thresholds: checked, passed: checked.every((t) => t.passed) } : {}), ...(compared ? { baseline: compared } : {}) };
        });
      },
    },
  ];
}
