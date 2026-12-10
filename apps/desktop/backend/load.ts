/** Starting a load test (startLoad): resolves the target, checks the safeguards and runs it in the background. The Backend method is a one-line delegate. */
import { ApsError, resolveLoadAgents, type LoadAgentRef, reflectServer, parseGrpcTarget, normalizeError, runLoadObserved, checkLoadObserve, headerMap, type LoadObserve, buildUrl, evaluateThresholds, recordLoadRun, loadRunRecord, type LoadRunRecord, collectionLoadTarget, collectionScriptScenario, shortId, applyLoadPlan, workspaceLoadFeed, feedVariants, runLoadSetup, runLoadTeardown, type LoadHookResult, type WorkspaceFeedInput, type LoadPlanInput, type LoadTestConfig } from '@testpion/core';
import type { Backend } from './backend.js';
import { linkedController } from './request-context.js';

/** An access log replayed (handlers/load-extras.ts): its rows as the data feed, what it sets on the test whatever the plan says, and its name in the history. */
export interface LoadReplay { feed: Awaited<ReturnType<typeof workspaceLoadFeed>>; overrides: Partial<LoadTestConfig>; label: string }

export async function startLoad(be: Backend, p: { config: LoadTestConfig; environment?: string; collection?: { collectionId: string; selection?: string[]; warmUp?: boolean; scripts?: boolean }; name?: string; savedId?: string; startId?: string; thresholds?: string[]; plan?: LoadPlanInput; feed?: WorkspaceFeedInput; setup?: string; teardown?: string; observe?: { metricsOut?: string; metricsAuth?: string; serverMetrics?: string; serverMetricNames?: string[] }; agents?: string; agentWaitSec?: number }, replay?: LoadReplay) {
  // the view may name the run before it starts, so that Stop works while the test is still being prepared (a set-up flow, a warm-up, a large data feed)
  const id = p.startId && /^load-[a-z0-9-]{6,40}$/.test(p.startId) && !be.controllers.has(p.startId) ? p.startId : shortId('load-');
  const ctrl = linkedController();
  be.controllers.set(id, ctrl);
  const ctx = be.context({ environment: p.environment, collectionId: p.collection?.collectionId });
  const testsDir = be.ws.path('tests');
  // the tear-down flow runs once after the test, whatever happened to it (also when it never started after its set-up)
  let setUp: LoadHookResult | undefined;
  const tearDown = async () => {
    if (!p.teardown || (p.setup && !setUp)) return;
    const result = await runLoadTeardown({ file: p.teardown, testsDir, services: ctx.services });
    be.host.emit('load.teardown', { id, result });
  };
  /** The test does not start: what was set up is torn down, and everything of the run is let go. */
  const abandon = async () => {
    be.controllers.delete(id);
    await tearDown();
    void ctx.dispose();
  };
  // the set-up flow runs once before anything else: what it leaves in the variables reaches the target and the users
  if (p.setup) {
    try {
      setUp = (await runLoadSetup({ file: p.setup, testsDir, services: ctx.services, signal: ctrl.signal })).result;
    } catch (e) {
      be.controllers.delete(id);
      void ctx.dispose();
      throw e;
    }
  }
  // a collection: its requests in order (after an optional warm-up run with scripts), variables resolved once
  let target = p.config.target;
  let info: { requests?: string[]; unresolved: string[]; warmUp?: { passed: number; failed: number } } | undefined;
  // a data feed (a dataset of the workspace): read before anything is sent, a row for each iteration or user
  let feed: Awaited<ReturnType<typeof workspaceLoadFeed>> | undefined;
  if (p.feed?.dataset) {
    try {
      feed = await workspaceLoadFeed(be.ws, p.feed, p.collection ? 'sequence' : target.kind);
    } catch (e) {
      await abandon();
      throw e;
    }
  } else if (replay) feed = replay.feed;
  // gRPC: without proto files, the server describes itself (reflection)
  if (target.kind === 'grpc') {
    try {
      const r = ctx.vars.resolveDeep(target.request);
      if (!r.protoFiles?.length && !r.descriptorSet) r.descriptorSet = (await reflectServer(parseGrpcTarget(r.target, r.tls), { metadata: r.metadata })).descriptorSet;
      target = { kind: 'grpc', request: r };
    } catch (e) {
      await abandon();
      throw e;
    }
  }
  let scripted: ReturnType<typeof collectionScriptScenario> | undefined;
  if (p.collection) {
    const col = be.ws.getCollection(p.collection.collectionId);
    if (!col) {
      await abandon(); // the set-up already ran: its tear-down runs and the run is let go
      throw new ApsError('ConfigurationError', 'Collection not found');
    }
    try {
      if (p.collection.scripts) {
        // its scripts run for every user: the collection runs like the Collection Runner, again and again
        scripted = collectionScriptScenario({ collection: col, selection: p.collection.selection, services: ctx.services });
        target = { kind: 'flow', file: `collection:${col.name}`, name: col.name };
        info = { requests: scripted.steps, unresolved: [] };
      } else {
      const t = await collectionLoadTarget({ collection: col, selection: p.collection.selection, services: ctx.services, warmUp: p.collection.warmUp, rows: feed?.rows, signal: ctrl.signal });
      target = t.target;
      info = { requests: t.target.requests.map((r) => r.name), unresolved: t.unresolved, warmUp: t.warmUp && { passed: t.warmUp.passed, failed: t.warmUp.failed + t.warmUp.errors } };
      }
    } catch (e) {
      await abandon();
      throw e;
    }
  }
  // one request with a feed: resolved once per row, the first row's standing for it
  if (feed && target.kind === 'http') {
    const missing = new Set<string>();
    const variants = feedVariants(target.request, ctx.vars, feed.rows, missing);
    target = { kind: 'http', request: variants[0]!, variants };
    info = { unresolved: [...missing] };
  } else if (!p.collection) target = ctx.vars.resolveDeep(target);
  let cfg: LoadTestConfig = {
    ...p.config,
    target,
    ...(feed ? { feed: { ...feed.choices, ...(target.kind === 'flow' ? { rows: feed.rows } : {}) } } : {}),
    environmentIsProduction: ctx.environment?.isProduction, allowProduction: ctx.services.production?.allowed, // the guard's consent (production-guard.ts), never the caller's config
    allowRemoteHosts: p.config.allowRemoteHosts || be.settings.loadTesting.allowRemoteHosts,
    maxVirtualUsers: be.settings.loadTesting.maxVirtualUsers,
  };
  // the plan as the Load view gives it (stages as text, the model, pauses, stop rules; "stop when a rule is lost" uses the test's rules)
  try {
    cfg = { ...applyLoadPlan(cfg, p.plan), ...replay?.overrides };
  } catch (e) {
    await abandon();
    throw e;
  }
  // every check (each host's safeguards, the target ready) before Start answers: a refused test is an error here
  const { prepareLoadTest } = await import('@testpion/core');
  const loadDeps = { providers: ctx.services.providers, services: ctx.services, testsDir, ...(scripted ? { flow: scripted } : {}) };
  let prepared;
  try {
    prepared = await prepareLoadTest(cfg, loadDeps);
  } catch (e) {
    await abandon();
    throw e;
  }
  // what was tested, for the history (URLs with secrets masked)
  const t = cfg.target;
  const targetText =
    replay ? replay.label : t.kind === 'http'
      ? `${t.request.method} ${ctx.redactor.redactUrl(buildUrl(t.request.url, t.request.params).toString())}`
      : t.kind === 'grpc'
        ? `gRPC ${t.request.target} ${t.request.method}`
        : t.kind === 'llm'
          ? `LLM ${t.model.provider}${t.model.name ? `/${t.model.name}` : ''}`
          : scripted ? `collection ${be.ws.getCollection(p.collection!.collectionId).name} (${scripted.steps.length} requests, with scripts)` : t.kind === 'flow' ? (t.scenarios?.length ? `${t.scenarios.length} scenarios${t.order === 'sequence' ? ' in sequence' : ''}: ${t.scenarios.map((x) => x.file).join(', ')}` : `test file ${t.file}`) : `collection ${be.ws.getCollection(p.collection!.collectionId).name}${info?.requests ? ` (${info.requests.length} requests)` : ''}`;
  const startedAt = new Date().toISOString();
  const ws = be.ws;
  // where the live numbers go and where the server's are read: their addresses may hold {{variables}} (a token)
  let observe: LoadObserve | undefined;
  let agents: LoadAgentRef[] = [];
  try {
    observe = p.observe && {
      metricsOut: p.observe.metricsOut && ctx.vars.resolve(p.observe.metricsOut),
      metricsHeaders: headerMap(p.observe.metricsAuth && ctx.vars.resolve(p.observe.metricsAuth)),
      serverMetrics: p.observe.serverMetrics && ctx.vars.resolve(p.observe.serverMetrics),
      serverMetricNames: p.observe.serverMetricNames,
      labels: { test: p.name || targetText, ...(p.environment ? { environment: p.environment } : {}) },
    };
    checkLoadObserve(observe);
    // load agents on the user's other machines: each `host:port=code`, the code usually a {{secret variable}}
    agents = resolveLoadAgents(p.agents, (t) => ctx.vars.resolve(t), ctx.redactor);
  } catch (e) {
    await abandon();
    throw e;
  }
  // several generator threads when the test is big enough to need them (HTTP and collection targets)
  void runLoadObserved(cfg, { ...loadDeps, prepared, pricing: be.settings.pricing, redactor: ctx.redactor, signal: ctrl.signal, onSnapshot: (s) => be.host.emit('load.snapshot', { id, snapshot: s }) }, { workers: 'auto', agents, agentWaitSec: Math.min(Math.max(Number(p.agentWaitSec) || 0, 0), 600) }, observe)
    .then((snap) => {
      // every finished load test is kept in the workspace history (runs/load/history.jsonl)
      if (!snap.requests) return;
      let thresholds: LoadRunRecord['thresholds'];
      try {
        thresholds = p.thresholds?.length ? evaluateThresholds(p.thresholds, snap).map((r) => ({ expr: r.expr, passed: r.passed, actual: r.actual })) : undefined;
      } catch {
        thresholds = undefined;
      }
      recordLoadRun(ws, loadRunRecord(snap, { id, startedAt, savedId: p.savedId, name: p.name || targetText, target: targetText, environment: p.environment, virtualUsers: cfg.virtualUsers, durationSec: cfg.durationSec, stopped: ctrl.signal.aborted || undefined, thresholds }));
      be.host.emit('load.recorded', { id });
    })
    .catch((e) => be.host.emit('load.error', { id, error: normalizeError(e) }))
    .finally(async () => {
      be.controllers.delete(id);
      await tearDown();
      void ctx.dispose();
    });
  be.logger.info('Load test started', { id, vus: cfg.virtualUsers, duration: cfg.durationSec });
  return { id, ...info, ...(setUp ? { setup: setUp } : {}), ...(feed ? { feed: { rows: feed.rows.length, truncated: feed.truncated, text: feed.text } } : {}) };
}
