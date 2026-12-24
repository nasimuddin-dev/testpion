/** RPC handlers: Tests, suites, evaluations, runs, baselines, traces and load tests. */
import { startDraftRun } from './eval-quality.js';
import { moveTestPath } from './test-move.js';
import { loadExtraHandlers, startAccessLogReplay, type AccessLogSource } from './load-extras.js';
import { copyFileSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  trashTestFile,
  trashTestFolder,
  lintTestFile,
  webhookFlows,
  exportArazzoFromWorkspace,
  reviewResult,
  reviewCounts,
  runReviews,
  testEditorGuide,
  workspaceReportHtml,
  loadHistory,
  type SavedEvaluation,
  ApsError,
  compareToBaseline,
  createBaseline,
  isSuiteFile,
  ciConfig,
  type CiConfigOptions,
  loadPlan,
  previewPlan,
  classicStages,
  formatStages,
  type LoadPlanInput,
  type CheckConfig,
  exportOtlp,
  saveTest,
  type ItemRef,
  type TestSource,
  evaluateThresholds,
  parseThreshold,
  testHistory,
  locateTest,
  dropIntoFlow,
  type DropTarget,
  flakyTests,
  flakyTestsPage,
  scoreTrend,
  latestResults,
  workspaceAttention,
  readRunSummary,
  resultSourceRefs,
  runAgainPlan,
  ciTargetOfRun,
  finishedRun,
  ciCommand,
  compareRuns,
  flowOfFile,
  editFlowFile,
  type FlowEditOp,
  readExposure,
  setExposure,
  type FlowExposure,
  reproBundle,
  issueDraft,
  newIssueUrl,
  gitRemoteUrl,
  strictHarRedactor,
} from '@testpion/core';
import type { Backend, Handlers, EvalRunParams } from '../backend.js';
import { previewTests } from '../test-preview.js';

const REPORT_FILES: Record<string, string> = { html: 'report.html', markdown: 'report.md', junit: 'junit.xml', json: 'report.json' };
function reportFile(format: string): string {
  const f = Object.hasOwn(REPORT_FILES, format) ? REPORT_FILES[format] : undefined;
  if (!f) throw new ApsError('ValidationError', `No report format ${format}. Available: ${Object.keys(REPORT_FILES).join(', ')}`);
  return f;
}

/** A drop on the flow canvas (tests.flowEdit with op `drop`): items by ref, or ready steps (a palette block), and where. */
type DropOp = { op: 'drop'; refs?: ItemRef[]; steps?: Array<Record<string, unknown>>; target?: DropTarget };

export function testingHandlers(be: Backend): Handlers {
  /** The variable names an environment, the globals and the workspace define: a step that reads another one is marked in the Flow tab. */
  const knownVariables = (environment?: string): string[] => {
    const ctx = be.context({ environment });
    try {
      return ctx.vars.names();
    } finally {
      void ctx.dispose();
    }
  };
  return {
    'tests.tree': () => be.ws.testTree(),
    'tests.read': ({ path }: { path: string }) => be.ws.readTestFile(path),
    'tests.write': ({ path, content }: { path: string; content: string }) => be.ws.writeTestFileAsync(path, content),
    /** What is wrong in a test file being edited (unknown keys, types, checks …), with positions, for the editor's markers. */
    'tests.lint': ({ content, path }: { content: string; path?: string }) =>
      lintTestFile(content, { file: path, suite: !!path && isSuiteFile(path), ...(path && /^\s*"?webhook"?\s*:/m.test(content) ? { webhooks: webhookFlows(be.ws.path('tests')) } : {}) }),
    /** The keys of test files, by context and type, with help: the editor's completion and hover. */
    'tests.guide': () => testEditorGuide(),
    /**
     * Save as test (WF-07), the one way: an editor's request (`source`) or an item by its `ref` (a saved request, a folder
     * or collection as one file, a saved gRPC call or connection, a History entry) as tests/<kind>/<name>.yaml (a free name).
     */
    'tests.saveFrom': ({ name, source, ref, assertions }: { name?: string; source?: TestSource; ref?: ItemRef; assertions?: CheckConfig[] }) => {
      if (!source && !ref) throw new ApsError('ValidationError', 'tests.saveFrom: give source or ref');
      const r = saveTest(be.ws, ref ? { name, ref } : { name, source: source!, assertions });
      return { ...r, ref: { kind: 'test', path: r.path } };
    },
    /** Delete a test file or a folder of them: to Recently deleted, as one entry (`trashId`: item.restore brings it back). */
    'tests.delete': ({ path }: { path: string }) => {
      const at = be.ws.safePath(path, be.ws.path('tests'));
      const folder = existsSync(at) && statSync(at).isDirectory();
      return { trashId: folder ? trashTestFolder(be.ws, path) : trashTestFile(be.ws, 'test', path) };
    },
    /** Move (rename) a test file or a folder of them inside tests/ in one call; the old and new path of each file. */
    'tests.move': ({ from, to }: { from: string; to: string }) => moveTestPath(be, from, to),
    /** The expose: block of a test file or suite (the flow as an MCP tool), if any; a proposed tool name otherwise. */
    'tests.exposure': ({ path }: { path: string }) => {
      const text = be.ws.readTestFile(path);
      const suggested = path
        .replace(/\.suite\.(ya?ml|json)$|\.(ya?ml|json)$/i, '')
        .replace(/[^A-Za-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .toLowerCase()
        .replace(/^[^a-z]+/, '');
      return { expose: readExposure(text, path), suggested: suggested || 'flow' };
    },
    /** Write (or, with expose: null, remove) the expose: block of a test file or suite; the rest of the file stays as it is. */
    'tests.expose': async ({ path, expose }: { path: string; expose: FlowExposure | null }) => {
      const next = setExposure(be.ws.readTestFile(path), expose ?? undefined);
      await be.ws.writeTestFileAsync(path, next);
      return { path, expose: readExposure(next, path) };
    },
    /** The first 500 tests of a test file inside tests/ (or its suite), read so that no file blocks the main process. */
    'tests.preview': ({ path }: { path: string }) => previewTests(be.ws.safePath(path, be.ws.path('tests')), path),
    /** A test file as a flow: its steps (name, type, request line, extracted names, dependsOn) with the latest run's result of each. */
    /** A flow file as an Arazzo 1.0 document (the Tests tree's Export as Arazzo…): { text, document, notes, sources }; `spec` picks the OpenAPI document to match; `save` also saves it (or returns it to download). */
    'tests.exportArazzo': async ({ path, spec, workflowId, save }: { path: string; spec?: string; workflowId?: string; save?: boolean }) => {
      const r = exportArazzoFromWorkspace(be.ws, path, { spec, workflowId });
      if (!save) return r;
      // save: a native save dialog on the desktop, a download in the browser / cloud
      const name = `${r.file.split('/').pop()!.replace(/\.(ya?ml|json)$/i, '')}.arazzo.yaml`;
      const saved = await be.saveOrDownload(name, [{ name: 'Arazzo', extensions: ['yaml', 'yml'] }], (dest) => writeFileSync(dest, r.text), () => Buffer.from(r.text));
      return { ...r, saved };
    },
    'tests.flow': async ({ file, raw, environment, text }: { file: string; raw?: boolean; environment?: string; text?: string }) =>
      flowOfFile(be.ws, file, { raw, known: raw ? knownVariables(environment) : undefined, ...(typeof text === 'string' ? { text } : {}) }),
    /**
     * The flow designer: one edit of a test file (add, connect, change, remove, place steps …) applied and saved; the
     * answer has the text before (the designer's undo) and after (the editor shows it), and the flow as tests.flow reads it.
     */
    'tests.flowEdit': async ({ file, op, environment }: { file: string; op: FlowEditOp | DropOp; environment?: string }) => {
      // a drop on the canvas (items from the explorer, History, the Debugger, a block): one edit, with notes for the toast
      if (op?.op === 'drop') {
        const d = op as DropOp;
        const r = await dropIntoFlow(be.ws, file, { refs: d.refs, steps: d.steps, target: d.target }, { exchanges: (ids) => (be.debugger?.view?.() ?? be.debugger?.exchanges ?? []).filter((e) => ids.includes(e.id)) });
        return { file: r.file, before: r.before, text: r.text, added: r.added ?? [], notes: r.notes, flow: await flowOfFile(be.ws, r.file, { raw: true, known: knownVariables(environment) }) };
      }
      const r = editFlowFile(be.ws, file, op as FlowEditOp);
      return { file: r.file, before: r.before, text: r.text, added: r.added ?? [], flow: await flowOfFile(be.ws, r.file, { raw: true, known: knownVariables(environment) }) };
    },
    /** A CI pipeline (GitHub Actions, GitLab CI, Azure Pipelines, Jenkins) for a suite, collection or test files. */
    'ci.config': (o: CiConfigOptions) => ciConfig(be.ws, o),
    'ci.save': (o: CiConfigOptions) => {
      const c = ciConfig(be.ws, o);
      const name = c.path.split('/').pop()!;
      return be.saveOrDownload(name, undefined, (dest) => writeFileSync(dest, c.content), () => Buffer.from(c.content));
    },
    'tests.run': (p: { paths: string[]; environment?: string; concurrency?: number; retries?: number; name?: string; grep?: string; tags?: string[] }) => be.startTestRun(p),
    /** Run again only the tests that failed or errored in a run. */
    'tests.rerunFailed': ({ runId, environment, concurrency, retries }: { runId: string; environment?: string; concurrency?: number; retries?: number }) => {
      const r = be.ws.failedTestIds(runId);
      if (!r.ids.length) throw new ApsError('ValidationError', 'Nothing failed in that run');
      return be.startTestRun({ paths: [], environment, concurrency, retries, name: `Failed tests of ${r.runId}`, ids: r.ids });
    },
    'eval.run': (p: EvalRunParams) => be.startEvalRun(p),
    /** Run an evaluation as edited in the app (saved or not): the same conversion as `testpion eval run`. */
    'eval.runDraft': ({ draft, environment, confirm }: { draft: SavedEvaluation; environment?: string; confirm?: boolean }) => startDraftRun(be, draft, { environment, confirm }),
    'runs.cancel': ({ runId }: { runId: string }) => be.runs.get(runId)?.ctrl.abort(),
    'runs.list': (q: { query?: string; limit?: number; offset?: number }) => be.ws.meta.listRuns(q),
    'runs.breakdown': ({ runId }: { runId: string }) => be.runBreakdown(runId),
    // one test across the latest runs (by id, or by name), newest first
    // tests whose result keeps changing across the latest runs (or pass only after retries)
    // each evaluator's mean score run by run (oldest first)
    'runs.scoreTrend': ({ runIds, name, limit }: { runIds?: string[]; name?: string; limit?: number } = {}) => scoreTrend(be.ws, { runIds, name, limit }),
    // the latest result of each named test (the test file preview)
    'runs.latestResults': ({ names }: { names: string[] }) => latestResults(be.ws, names ?? []),
    // a plain list for the window (it asks for one run window); a page ({ items, total, truncated, nextCursor }) when `limit` or `cursor` is given
    'runs.flaky': ({ runs, limit, cursor }: { runs?: number; limit?: number; cursor?: string | number } = {}) => (limit === undefined && cursor === undefined ? flakyTests(be.ws, { runs }) : flakyTestsPage(be.ws, { runs, limit, cursor })),
    'runs.testHistory': ({ id, name, limit }: { id?: string; name?: string; limit?: number }) => testHistory(be.ws, { id, name }, { limit }),
    /** Where a test is, by its id (a test-case link): its file and line, or null. */
    'tests.locate': async ({ testId }: { testId: string }) => (await locateTest(be.ws, testId)) ?? null,
    'runs.summary': ({ runId }: { runId: string }) => readRunSummary(be.ws, runId) ?? null,
    /** A page of a run's results, each with `refs` to where it came from (its test file at the step, or the saved request: WF-08). */
    'runs.results': async (q: { runId: string; offset?: number; limit?: number; cursor?: string | number; status?: string; query?: string }) => {
      const page = await be.pageResults(q);
      const origin = readRunSummary(be.ws, q.runId)?.origin;
      return { ...page, items: page.items.map((r) => ({ ...r, refs: resultSourceRefs(be.ws, r, origin) })) };
    },
    /**
     * Run a run again (WF-08): as it ran, or only `resultIds` (Run again on a result). `runId` may be "last". Starts a
     * new run and answers its id; the production guard asks like any run.
     */
    'runs.runAgain': ({ runId, resultIds, environment }: { runId: string; resultIds?: string[]; environment?: string }) => {
      const plan = runAgainPlan(finishedRun(be.ws, runId), resultIds);
      const env = environment ?? plan.environment;
      return plan.kind === 'collection'
        ? be.startCollectionRun({ collectionId: plan.collectionId, selection: plan.selection, iterations: plan.iterations, environment: env, name: plan.name, rerun: plan.rerun })
        : be.startTestRun({ paths: plan.paths, ids: plan.ids, grep: plan.grep, tags: plan.tags, environment: env, name: plan.name });
    },
    // WF-09: a run as a CI target (the Run in CI dialog preselected with it) and the CLI command that runs it here
    'runs.ci': ({ runId }: { runId: string }) => {
      const { target, environment, note } = ciTargetOfRun(be.ws, finishedRun(be.ws, runId));
      const command = ciCommand({ provider: 'github', ...target, environment, workspaceDir: be.ws.root.replace(/\\/g, '/') }, 'testpion');
      return { request: { ...target, ...(environment ? { environment } : {}) }, command, ...(note ? { note } : {}) };
    },
    // a person's verdict on a result (good / bad and why), and how many were rated
    'runs.review': ({ runId, resultId, rating, note }: { runId: string; resultId: string; rating?: 'good' | 'bad' | null; note?: string | null }) => reviewResult(be.ws, runId, resultId, { rating, note }) ?? null,
    'runs.reviewCounts': ({ runId, total }: { runId: string; total: number }) => reviewCounts(runReviews(be.ws, runId), total),
    'runs.openReport': ({ runId, format }: { runId: string; format: 'html' | 'markdown' | 'junit' | 'json' }) => {
      const file = reportFile(format);
      const p = join(be.ws.runDir(runId), file);
      if (!existsSync(p)) throw new ApsError('ConfigurationError', 'Report not found');
      if (be.host.openPath) {
        void be.host.openPath(p);
        return { path: p };
      }
      // no desktop shell (browser, cloud): the UI shows the report itself
      return { path: p, view: { name: file, content: readFileSync(p).toString('base64'), encoding: 'base64', type: format === 'html' ? 'text/html' : 'text/plain' } };
    },
    'runs.exportReport': async ({ runId, format }: { runId: string; format: 'html' | 'markdown' | 'junit' | 'json' }) => {
      const file = reportFile(format);
      const src = join(be.ws.runDir(runId), file);
      if (!existsSync(src)) throw new ApsError('ConfigurationError', `Run ${runId} has no ${format} report`);
      return be.saveOrDownload(file, undefined, (dest) => copyFileSync(src, dest), () => readFileSync(src));
    },
    /** A repro bundle of the run's failures (its failed HTTP steps as sent and answered, masked, with notes), saved where the user picks. */
    'runs.repro': async ({ runId, all }: { runId: string; all?: boolean }) => {
      const r = await reproBundle(be.ws, runId, { all: all === true, redactor: be.logger.redactor });
      const saved = await be.saveOrDownload(r.name, [{ name: 'TestPion bundle', extensions: ['tpbundle'] }], (dest) => writeFileSync(dest, r.bytes), () => r.bytes);
      return { ...saved, steps: r.steps.length, skipped: r.skipped };
    },
    /** An issue for the run's failures: a title, a Markdown text (secrets masked) and, for a GitHub, GitLab or Bitbucket remote, the link to its new-issue page. Nothing is sent. */
    'runs.issue': ({ runId }: { runId: string }) => issueDraft(be.ws, runId, { redactor: be.logger.redactor }),
    /** The new-issue link for a title and text as the person left them (masked again: an edit may have pasted a secret). */
    'runs.issueUrl': async ({ title, body }: { title: string; body: string }) => {
      const remote = await gitRemoteUrl(be.ws.root).catch(() => undefined);
      const red = strictHarRedactor(be.logger.redactor);
      return (remote && newIssueUrl(remote, red.redactString(String(title)), red.redactString(String(body)))) || {};
    },
    /** The workspace report (activity, collection health, monitors, runs) as one HTML file, saved where the user picks. */
    'report.workspace': async ({ days, tzOffsetMin }: { days?: number; tzOffsetMin?: number } = {}) => {
      const text = workspaceReportHtml(be.ws, { days, tzOffsetMin, attention: await workspaceAttention(be.ws) });
      const name = `${be.ws.workspace.name.replace(/[^\w.-]+/g, '-').slice(0, 60) || 'workspace'}-report.html`;
      return be.saveOrDownload(name, [{ name: 'HTML', extensions: ['html'] }], (dest) => writeFileSync(dest, text), () => Buffer.from(text));
    },
    'baselines.list': () => be.ws.listBaselines(),
    'baselines.save': async ({ runId, name }: { runId: string; name: string }) => {
      const summary = await be.handlers['runs.summary']!({ runId });
      if (!summary) throw new ApsError('ValidationError', `No run ${runId}`);
      if (!name?.trim()) throw new ApsError('ValidationError', 'baselines.save: missing name');
      const b = await createBaseline(name, summary as never, be.results(runId));
      await be.ws.saveBaselineAsync(b);
      return { name, tests: Object.keys(b.tests).length };
    },
    /** Compare a run with a saved baseline (`name`) or with an earlier run (`withRun`, used as the baseline). */
    'baselines.compare': async ({ runId, name, withRun, thresholds }: { runId: string; name?: string; withRun?: string; thresholds?: { latencyPct: number; tokensPct: number; scoreDrop: number } }) => {
      if (withRun) return compareRuns(be.ws, withRun, runId, thresholds);
      const summary = await be.handlers['runs.summary']!({ runId });
      return compareToBaseline(be.ws.getBaseline(String(name)), summary as never, be.results(runId), thresholds);
    },

    'traces.list': (q: { query?: string; kind?: string; failed?: boolean; limit?: number; offset?: number }) => be.ws.meta.listTraces(q),
    /** A trace, with what it belongs to (WF-16): its History entry and saved request, or its run. */
    'traces.get': ({ id }: { id: string }) => {
      const trace = be.ws.loadTrace(id);
      if (!trace) return trace;
      const h = be.ws.meta.historyOfTrace(id);
      const runId = be.ws.meta.getTrace(id)?.runId;
      const refs: ItemRef[] = [
        ...(h?.collectionId && h.requestId ? [{ kind: 'request' as const, collectionId: h.collectionId, requestId: h.requestId }] : []),
        ...(h ? [{ kind: 'history' as const, historyId: h.id }] : []),
        ...(runId ? [{ kind: 'run' as const, runId }] : []),
      ];
      return refs.length ? { ...trace, refs } : trace;
    },
    /** Send traces to an OpenTelemetry collector (OTLP/HTTP JSON). Header values may use {{variables}} (e.g. a secret API key). */
    'traces.exportOtlp': async ({ ids, endpoint, headers, environment }: { ids: string[]; endpoint: string; headers?: Array<{ key: string; value: string; enabled?: boolean }>; environment?: string }) => {
      if (!ids?.length) throw new ApsError('ValidationError', 'No traces to send');
      const ctx = be.context({ environment });
      try {
        const traces = ids.slice(0, 2000).map((id) => be.ws.loadTrace(id)).filter((t): t is NonNullable<typeof t> => !!t);
        const h = Object.fromEntries(ctx.vars.resolveDeep(headers ?? []).filter((x) => x.key && x.enabled !== false).map((x) => [x.key, x.value]));
        return await exportOtlp(traces, { endpoint: ctx.vars.resolve(endpoint), headers: h }, { redactor: ctx.redactor, resource: { 'testpion.workspace': be.ws.workspace.name } });
      } finally {
        await ctx.dispose();
      }
    },

    // (an access log as the target: handlers/load-extras.ts, with the export as a JMeter plan)
    ...loadExtraHandlers(be),
    'load.start': (p: Parameters<typeof be.startLoad>[0] & { accessLog?: AccessLogSource }) => (p.accessLog ? startAccessLogReplay(be, { ...p, accessLog: p.accessLog }) : be.startLoad(p)),
    /** What a plan will do before it runs (the Load view's chart): its stages, length, peak and the target over time; an error names the stage that cannot run. */
    /** A load plan checked and drawn before it runs: the stages (the classic ramps as stages too), their text, and the target over time. */
    'load.plan': ({ plan, users, durationSec, rampUpSec, rampDownSec }: { plan: LoadPlanInput; users?: number; durationSec?: number; rampUpSec?: number; rampDownSec?: number }) => {
      const cfg = loadPlan({ ...plan, users, durationSec, rampUpSec, rampDownSec });
      const stages = cfg.stages ?? classicStages(Math.max(1, users ?? 1), Math.max(1, durationSec ?? 1), rampUpSec, rampDownSec);
      return { ...cfg, ...previewPlan(stages), text: formatStages(stages) };
    },
    'load.stop': ({ id }: { id: string }) => be.controllers.get(id)?.abort(),
    /** Finished load tests, newest first (one saved load test's with savedId). */
    'load.history': (q: { savedId?: string; query?: string; limit?: number } = {}) => loadHistory(be.ws, q),
    /** A JMeter results file (.jtl) as a finished load test: kept in the history, its numbers answered. Without a path, the file is asked for. */
    'load.importJtl': async ({ path }: { path?: string } = {}) => {
      const file = path ?? (await be.host.openDialog?.({ filters: [{ name: 'JMeter results', extensions: ['jtl', 'csv', 'xml'] }] }));
      if (!file) return null;
      const { importJtl } = await import('@testpion/core');
      const r = await importJtl(be.ws, file);
      be.host.emit('load.recorded', { id: r.record.id });
      return { snapshot: r.snapshot, name: r.record.name, startedAt: r.startedAt, samples: r.samples, threads: r.threads };
    },
    /** Pass/fail rules ("p95<500", "errors<1%") against a finished load test's numbers. */
    'load.thresholds': ({ rules, snapshot }: { rules: string[]; snapshot: Parameters<typeof evaluateThresholds>[1] }) => evaluateThresholds(rules, snapshot),
    'load.parseThreshold': ({ rule }: { rule: string }) => parseThreshold(rule),
  };
}
