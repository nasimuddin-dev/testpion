/** Running tests, suites, collections and mock servers from the command line; results, reports and exit codes. */
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, relative, isAbsolute } from 'node:path';
import { Command, Option } from 'commander';
import { formatUsd, splitOmitted, type AskQuestion } from '@testpion/shared';
import { askValues, canAskHere } from './confirm.js';
import {
  ApsError,
  collectionRequests,
  rerunSetupRequests,
  Logger,
  WorkspaceManager,
  WorkspaceStore,
  compareToBaseline,
  consoleSink,
  createBaseline,
  executeHttp,
  openQuestions,
  savedRequestQuestions,
  type VariableScope,
  timingSummary,
  rateLimitOf,
  serverTimingOf,
  serverTimingText,
  formatDuration,
  CookieJar,
  cookiesFromJson,
  exportPostmanEnvironment,
  startMockServer,
  parseMockFaults,
  describeMockFaults,
  type MockFaults,
  type MockServer,
  loadSuite,
  suiteRunOptions,
  runDurationMs,
  type RunRequirements,
  runTests,
  runCollection,
  readDataset,
  dbKindOf,
  shortId,
  streamTests,
  recordRun,
  listTestFiles,
  shardFiles,
  parseShard,
  changedTestFiles,
  isSuiteFile,
  DEFAULT_THRESHOLDS,
  type ReportFormat,
  type RunSummary,
  type Collection,
  type CollectionNode,
  type Environment,
  type DatasetRecord,
  type RunEvent,
  type TestResult,
  type Trace,
  type Redactor,
  exportOtlp,
  otlpTargetFromEnv,
  collectionRealtimeTests,
  flowRunPlan,
  testFileRef,
  type FlowRunPlan,
  assertProductionStep,
  isDataChangingMethod,
  removeScratchDir,
  jqProblem,
  jqValues,
} from '@testpion/core';
import { cli, emitEvent, machine, noteError, noteWarning } from './output.js';
import { triageAfterRun } from './run-triage.js';
import { SIMULATION_OPTION } from './commands/mock-up.js';
import { EARLY_RETRY, GAVE_UP, EXIT, green, red, yellow, dim, bold, cyan, CliError, printJson, collectVar, openWorkspace, cliContext, requireCollection, requireEnvironment, readImport, loadCollectionRef, cleanupFailedRun, readResults, numberOption, reporterNames, headerOption, onStopSignals } from './shared.js';
import { saveResponseBody, savedLine, sendFormat } from './output-save.js';

export function printResult(r: TestResult, verbose: boolean): void {
  // --jsonl: each result is an event line
  if (cli.jsonl) return emitEvent('result', r);
  const icon = r.status === 'passed' ? green('✓') : r.status === 'skipped' ? yellow('○') : red('✗');
  const meta = [r.latencyMs !== undefined ? `${Math.round(r.latencyMs)}ms` : `${r.durationMs}ms`, r.tokens ? `${r.tokens.totalTokens} tok` : '', r.attempts > 1 ? `${r.attempts} attempts` : ''].filter(Boolean).join(', ');
  console.log(`  ${icon} ${r.name} ${dim(`(${meta})`)}`);
  if (r.status === 'skipped' && r.metadata?.reason) console.log(dim(`      skipped: ${r.metadata.reason}`));
  if (r.metadata?.deprecation) console.log(yellow(`      endpoint going away: ${String(r.metadata.deprecation)}`));
  if (r.error) {
    console.log(red(`      ${r.error.kind}: ${r.error.message}`));
    if (r.error.why && r.error.why !== r.error.message) console.log(dim(`      why: ${r.error.why}`));
    for (const s of r.error.suggestions.slice(0, 3)) console.log(dim(`      → ${s}`));
  }
  for (const ch of r.checks) {
    if (ch.passed && !verbose) continue;
    const tag = ch.source === 'deterministic' ? '' : dim(` [${ch.source}]`);
    console.log(`      ${ch.passed ? green('✓') : red('✗')} ${ch.name}${tag}: ${ch.message}${ch.score !== undefined ? dim(` score=${ch.score}`) : ''}`);
    if (!ch.passed && ch.explanation) console.log(dim(`        ${ch.explanation.slice(0, 300)}`));
  }
}

export interface RunCliOptions {
  /** After a run with failures: group them by likely cause and, with a model, explain them with verified fixes (never changes the exit code). */
  triage?: boolean;
  workspace?: string;
  environment?: string;
  concurrency?: string;
  retries?: string;
  timeout?: string;
  reporter: string[];
  out?: string;
  tags?: string;
  grep?: string;
  bail?: boolean;
  resume?: string;
  /** The longest the whole run may take: 90s, 10m. */
  maxDuration?: string;
  /** What must be up before the run starts. */
  require?: string[];
  requireWait?: string;
  var?: Record<string, string>;
  /** The mocks to start for the length of the run (withSimulation gives their addresses to `var`). */
  simulation?: string;
  baseline?: string;
  saveBaseline?: string;
  trace: 'all' | 'failures' | 'none';
  verbose?: boolean;
  quiet?: boolean;
  suite?: string;
  failOnRegression?: boolean;
  logLevel?: string;
  otlp?: string;
  otlpHeader?: string[];
  rerunFailed?: string | boolean;
  /** `2/4`: the second of four shares of the test files. */
  shard?: string;
  /** Only the test files a change touches (compared with this ref, or the pull request's base). */
  changed?: string | boolean;
  /** Run a flow file from this step on (the steps before it seeded from --seed-run, or the file's latest run). */
  from?: string;
  /** Run a flow file's step with only the steps it waits for. */
  to?: string;
  /** The run whose variables and responses seed the steps before --from; alone, replays it from its first failing step. */
  seedRun?: string;
}

/** `--max-duration`, `--require` and `--require-wait`, read before anything is opened. */
function runLimits(o: Pick<RunCliOptions, 'maxDuration' | 'require' | 'requireWait'>): { maxDurationMs?: number; requires?: RunRequirements } {
  const maxDurationMs = runDurationMs(o.maxDuration, '--max-duration');
  const waitMs = runDurationMs(o.requireWait, '--require-wait');
  if (waitMs && !o.require?.length) throw new CliError('--require-wait goes with --require <url or host:port>: what to wait for', EXIT.CONFIG_ERROR);
  return { ...(maxDurationMs ? { maxDurationMs } : {}), ...(o.require?.length ? { requires: { targets: o.require, ...(waitMs ? { waitMs } : {}) } } : {}) };
}

/** `--baseline <name>` names a saved baseline: said before the run, not as a missing file after it. */
function requireBaseline(store: WorkspaceStore, name: string | undefined): void {
  if (!name) return;
  try {
    store.getBaseline(name);
  } catch {
    throw new CliError(`No baseline "${name}". Saved: ${store.listBaselines().map((b) => b.name).join(', ') || 'none (save one with --save-baseline <name>)'}`, EXIT.CONFIG_ERROR);
  }
}

export async function executeRun(paths: string[], given: RunCliOptions, label?: string): Promise<number> {
  // what was typed is checked before anything is opened or run: a reporter that does not exist, a number that is not one
  const o: RunCliOptions = { ...given, reporter: reporterNames(given.reporter) };
  const typed = { concurrency: numberOption(o.concurrency, '--concurrency', 1), retries: numberOption(o.retries, '--retries'), timeout: numberOption(o.timeout, '--timeout', 1) };
  const limits = runLimits(o);
  if (Array.isArray(o.environment)) throw new CliError('-e was given more than once: to run a flow in several environments, give one flow file to testpion test (an environment matrix)', EXIT.CONFIG_ERROR);
  const firstPath = paths[0] ? resolve(paths[0]) : undefined;
  const { store, ephemeral } = openWorkspace(o.workspace, firstPath && existsSync(firstPath) ? dirname(firstPath) : undefined, new WorkspaceManager());
  const logger = new Logger((o.logLevel?.toUpperCase() as 'INFO') ?? 'WARN');
  if (o.logLevel) logger.addSink(consoleSink());

  let suite: Awaited<ReturnType<typeof loadSuite>> | undefined;
  let patterns = paths;
  let cwd = process.cwd();
  if (o.suite) {
    const candidates = [o.suite, join(store.path('tests'), o.suite), join(store.path('tests'), `${o.suite}.suite.yaml`), join(store.path('tests'), `${o.suite}.suite.yml`)];
    const file = candidates.find((p) => existsSync(p) && isSuiteFile(p));
    if (!file) throw new CliError(`Suite "${o.suite}" not found in ${store.path('tests')}`, EXIT.CONFIG_ERROR);
    suite = await loadSuite(file);
    patterns = suite.tests;
    cwd = dirname(file);
  } else if (paths.length === 1 && isSuiteFile(paths[0]!)) {
    suite = await loadSuite(resolve(paths[0]!));
    patterns = suite.tests;
    cwd = dirname(resolve(paths[0]!));
  } else if (!paths.length) {
    patterns = [store.path('tests')];
  }

  const environment = o.environment ?? suite?.environment ?? (store.listEnvironments().length === 1 && !store.listEnvironments()[0]!.problem ? store.listEnvironments()[0]!.name : undefined);
  if (o.environment) requireEnvironment(store, o.environment);
  requireBaseline(store, o.baseline);

  const ctx = cliContext(store, environment, { logger, runtimeVars: o.var, fileRoot: ephemeral ? process.cwd() : undefined });
  const runId = o.resume ?? shortId('run-');
  // outside a workspace the ephemeral one is deleted afterwards, so keep results next to the caller (like Newman's ./newman)
  const outDir = o.out ? resolve(o.out) : ephemeral ? resolve('testpion-results', runId) : store.runDir(runId);
  const resultsFile = join(outDir, 'results.jsonl');
  if (o.resume && !existsSync(resultsFile)) throw new CliError(`Cannot resume: ${resultsFile} does not exist`, EXIT.CONFIG_ERROR);

  const name = label ?? suite?.name ?? (paths.length ? paths.map((p) => relative(process.cwd(), resolve(p)) || '.').join(', ') : store.workspace.name);
  if (!o.quiet) {
    console.log(bold(`TestPion — ${name}`));
    console.log(dim(`workspace: ${ephemeral ? '(ephemeral)' : store.root}${environment ? ` · environment: ${environment}` : ''} · run: ${runId}`));
  }

  const otlp = otlpExporter(o);
  // --rerun-failed: the failed and errored tests of an earlier run
  const rerun = o.rerunFailed ? store.failedTestIds(typeof o.rerunFailed === 'string' ? o.rerunFailed : 'last') : undefined;
  if (rerun && !o.quiet) console.log(dim(`Re-running ${rerun.ids.length} failed test${rerun.ids.length === 1 ? '' : 's'} of ${rerun.runId}`));
  if (rerun && !rerun.ids.length) {
    console.log(green('Nothing failed in that run.'));
    await ctx.dispose();
    store.close();
    if (ephemeral) removeScratchDir(ephemeral);
    return EXIT.SUCCESS;
  }
  // --from / --to / --seed-run: part of one flow file, seeded from an earlier run
  let plan: FlowRunPlan | undefined;
  if (o.from || o.to || o.seedRun) {
    if (paths.length !== 1 || suite) throw new CliError('--from, --to and --seed-run run part of one flow file: give exactly one test file', EXIT.CONFIG_ERROR);
    plan = await flowRunPlan(store, testFileRef(store, paths[0]!), { from: o.from, to: o.to, seedRunId: o.seedRun });
    if (!o.quiet) console.log(dim(plan.note));
  }
  // --changed / --shard: whole test files, the ones a change touches and this runner's share of them
  let chosen: string[] | undefined;
  if (o.shard || (o.changed !== undefined && o.changed !== false)) {
    if (plan) throw new CliError('--shard and --changed choose among test files: they do not go with --from, --to or --seed-run', EXIT.CONFIG_ERROR);
    const shard = o.shard ? parseShard(o.shard) : undefined;
    let files = await listTestFiles(patterns, cwd);
    const all = files.length;
    if (o.changed !== undefined && o.changed !== false) {
      const sel = await changedTestFiles(ephemeral ? process.cwd() : store.root, files, typeof o.changed === 'string' ? o.changed : undefined);
      files = sel.files.map((f) => f.file);
      if (!o.quiet) {
        if (sel.all) console.log(dim(`--changed: every test file runs: ${sel.all}`));
        else {
          console.log(dim(`--changed: ${files.length} of ${all} test file${all === 1 ? '' : 's'} (${sel.changed.length} changed file${sel.changed.length === 1 ? '' : 's'} since ${sel.ref})`));
          for (const f of sel.files.slice(0, 50)) console.log(dim(`  ${relative(process.cwd(), f.file) || f.file}: ${f.why}`));
        }
      }
    }
    if (shard) {
      const before = files.length;
      files = shardFiles(files, shard);
      if (!o.quiet) console.log(dim(`--shard ${shard.index}/${shard.count}: ${files.length} of ${before} test file${before === 1 ? '' : 's'}`));
    }
    if (!files.length) {
      console.log(green(shard && all ? 'No test file in this share: nothing to run.' : 'No test file is touched by the change: nothing to run.'));
      await ctx.dispose();
      store.close();
      if (ephemeral) removeScratchDir(ephemeral);
      return EXIT.SUCCESS;
    }
    chosen = files;
  }
  const concurrency = typed.concurrency ?? numberOption(suite?.concurrency, "the suite's concurrency", 1) ?? 4;
  const ctrl = new AbortController();
  let interrupted = 0;
  const onSigint = () => {
    interrupted++;
    if (interrupted > 1) process.exit(EXIT.EXECUTION_ERROR);
    console.error(yellow('\nCancelling… (press Ctrl+C again to force quit). Resume later with --resume ' + runId));
    ctrl.abort();
  };
  const offSignals = onStopSignals(onSigint);

  const onEvent = (e: RunEvent) => {
    if (e.type === 'test-end' && (!o.quiet || cli.jsonl)) printResult(e.result, !!o.verbose);
  };
  let summary;
  try {
    summary = await runTests({
      name,
      runId,
      tests: streamTests(chosen ?? patterns, cwd, { tags: o.tags?.split(',').map((t) => t.trim()).filter(Boolean), grep: o.grep, ...(rerun ? { ids: rerun.ids } : {}) }),
      ...(suite ? await suiteRunOptions(suite) : {}),
      ...limits,
      onResumed: (r) => {
        if (o.quiet) return;
        console.log(dim(`Resuming: ${r.done} done before, ${r.variables} variable${r.variables === 1 ? '' : 's'} taken over`));
        if (r.lost.length) console.log(yellow(`Not recorded, so not taken over (secrets are never stored in results): ${r.lost.slice(0, 10).join(', ')}. Give them with --var, or run from the start.`));
      },
      concurrency,
      retries: typed.retries ?? numberOption(suite?.retries, "the suite's retries") ?? 0,
      timeoutMs: typed.timeout ?? suite?.timeoutMs,
      services: ctx.services,
      signal: ctrl.signal,
      resultsFile,
      resume: !!o.resume,
      traceMode: o.trace,
      onTrace: (trace) => otlp.add(trace),
      onTraceBatch: (batch) => store.saveTraces(batch.map((b) => ({ trace: b.trace, kind: 'test', runId }))),
      onEvent,
      environment,
      bail: o.bail,
      ...(plan ? { onlyIds: plan.onlyIds, seed: plan.seed } : {}),
    });
  } catch (e) {
    cleanupFailedRun({ ephemeral, outDir, explicitOut: !!o.out, store });
    throw e;
  } finally {
    offSignals();
    await otlp.flush(ctx.redactor, { 'testpion.run.id': runId, 'testpion.run.name': name }, !!o.quiet);
    await ctx.dispose();
  }

  return finishRun({ store, ephemeral, summary, outDir, resultsFile, o, rerun: `testpion test ${paths.join(' ')} --resume ${runId}` });
}

const overTimeText = (t: NonNullable<RunSummary['overTime']>) =>
  `The run took longer than ${formatDuration(t.limitMs)} and was stopped${t.running.length ? ` while running: ${t.running.join(', ')}` : ''}. The tests that had not finished have no result.`;

/** Write reports, compare baselines, print the summary and work out the exit code (shared by test/run/run-collection). */
export async function finishRun(a: {
  store: WorkspaceStore;
  ephemeral?: string;
  summary: RunSummary;
  outDir: string;
  resultsFile: string;
  o: Pick<RunCliOptions, 'reporter' | 'baseline' | 'saveBaseline' | 'quiet' | 'failOnRegression' | 'triage'>;
  rerun?: string;
  emptyMessage?: string;
}): Promise<number> {
  const { store, ephemeral, summary, outDir, resultsFile, o } = a;
  const results = () => readResults(resultsFile);
  const formats = o.reporter.filter((r) => r !== 'console') as ReportFormat[];
  const paths2 = await recordRun(store, summary, outDir, { reports: formats, history: !ephemeral });
  // --triage: the failures grouped by cause (explained with verified fixes when a model is set up); the exit code is the run's
  const triage = o.triage && !ephemeral ? await triageAfterRun({ store, summary, outDir, reports: paths2, quiet: o.quiet }) : undefined;
  if (o.triage && ephemeral) {
    // a run outside a workspace is not recorded, so there is nothing to triage: said, never silently ignored
    const w = 'triage needs a workspace (-w); nothing recorded';
    console.error(yellow(`warning: ${w}`));
    noteWarning(w);
  }
  // --jsonl: the run's summary and report files are the result envelope's data
  if (machine()) printJson({ summary, reports: paths2, outDir, ...(triage ? { triage } : {}) });

  let regressionFailed = false;
  if (o.baseline) {
    const report = await compareToBaseline(store.getBaseline(o.baseline), summary, results(), DEFAULT_THRESHOLDS);
    writeFileSync(join(outDir, 'regression.json'), JSON.stringify(report, null, 2));
    const metricRegressions = report.summary.filter((m) => m.regressed);
    console.log(bold(`\nRegression vs baseline "${o.baseline}": ${report.passed ? green('no regressions') : red(`${report.regressions.length + metricRegressions.length} regression(s)`)}`));
    for (const m of metricRegressions) console.log(red(`  ✗ ${m.metric}: ${m.baseline} → ${m.current} (${m.deltaPct > 0 ? '+' : ''}${m.deltaPct}%)`));
    for (const r of report.regressions.slice(0, 20)) console.log(red(`  ✗ ${r.id}: ${r.message}`));
    for (const r of report.improvements.slice(0, 10)) console.log(green(`  ✓ ${r.id}: ${r.message}`));
    regressionFailed = !report.passed;
  }
  if (o.saveBaseline) {
    store.saveBaseline(await createBaseline(o.saveBaseline, summary, results()));
    console.log(dim(`Saved baseline "${o.saveBaseline}"`));
  }

  if (!o.quiet) {
    const ok = summary.failed + summary.errors === 0;
    console.log(
      `\n${!ok ? red(bold('FAILED')) : summary.overTime ? red(bold('STOPPED')) : summary.cancelled ? yellow(bold('CANCELLED')) : green(bold('PASSED'))}  ${summary.passed} passed, ${summary.failed} failed, ${summary.errors} errors, ${summary.skipped} skipped · ${formatDuration(summary.durationMs)}`,
    );
    if (summary.latency.count) console.log(dim(`latency p50 ${summary.latency.p50}ms · p95 ${summary.latency.p95}ms · p99 ${summary.latency.p99}ms`));
    if (summary.tokens.totalTokens) console.log(dim(`tokens ${summary.tokens.inputTokens} in / ${summary.tokens.outputTokens} out${summary.costUsd ? ` · est. cost ${formatUsd(summary.costUsd)}` : ''}`));
    for (const [k, v] of Object.entries(summary.scores)) console.log(dim(`score ${k}: ${v.mean} (${v.count})`));
    for (const [f, p] of Object.entries(paths2)) console.log(dim(`${f} report: ${p}`));
    if (summary.overTime) console.log(red(overTimeText(summary.overTime)));
    if (summary.cancelled && a.rerun) console.log(yellow(`${summary.overTime ? 'Go on' : 'Run cancelled. Resume'} with: ${a.rerun}`));
  }
  store.close();
  if (ephemeral) removeScratchDir(ephemeral);
  if (summary.cancelled) {
    noteError(new CliError(summary.overTime ? overTimeText(summary.overTime) : 'The run was cancelled', EXIT.EXECUTION_ERROR));
    return EXIT.EXECUTION_ERROR;
  }
  if (summary.total === 0) {
    console.error(yellow(a.emptyMessage ?? 'No tests found.'));
    noteError(new CliError(a.emptyMessage ?? 'No tests found.', EXIT.CONFIG_ERROR));
    return EXIT.CONFIG_ERROR;
  }
  return summary.failed + summary.errors > 0 || (o.failOnRegression && regressionFailed) ? EXIT.TEST_FAILURE : EXIT.SUCCESS;
}

export interface CollectionCliOptions extends Pick<RunCliOptions, 'workspace' | 'environment' | 'maxDuration' | 'require' | 'requireWait' | 'bail' | 'timeout' | 'reporter' | 'out' | 'var' | 'simulation' | 'baseline' | 'saveBaseline' | 'failOnRegression' | 'trace' | 'verbose' | 'quiet' | 'logLevel' | 'otlp' | 'otlpHeader' | 'rerunFailed' | 'triage'> {
  iterationData?: string;
  iterationQuery?: string;
  iterationCount?: string;
  delayRequest?: string;
  folder?: string[];
  /** Only requests with these methods (GET for a smoke run that changes nothing). */
  method?: string[];
  cookieJar?: string;
  exportCookieJar?: string;
  /** Newman-compatible options */
  globals?: string;
  envVar?: Record<string, string>;
  globalVar?: Record<string, string>;
  timeoutRequest?: string;
  insecure?: boolean;
  exportEnvironment?: string;
  exportGlobals?: string;
  suppressExitCode?: boolean;
  reporters?: string[];
  reporterJunitExport?: string;
}

/** A copy of the collection with TLS verification off for every request (Newman's --insecure). */
function insecureCollection(c: Collection): Collection {
  const walk = (nodes: CollectionNode[]): CollectionNode[] =>
    nodes.map((n) => (n.kind === 'folder' ? { ...n, items: walk(n.items) } : { ...n, request: { ...n.request, settings: { ...n.request.settings, insecure: true } } } as CollectionNode));
  return { ...c, items: walk(c.items) };
}

/** Write a scope's values after a run as a Postman environment / globals file. Secret values are left empty. */
function writeScopeFile(file: string, name: string, values: Record<string, unknown>, isSecret: (k: string) => boolean, scope: 'environment' | 'globals'): number {
  const variables = Object.entries(values).map(([key, v]) => ({ key, value: typeof v === 'string' ? v : JSON.stringify(v), secret: isSecret(key), enabled: true }));
  const doc = { ...exportPostmanEnvironment({ id: name, name, variables } as unknown as Environment), _postman_variable_scope: scope };
  writeFileSync(file, JSON.stringify(doc, null, 2) + '\n');
  return variables.length;
}

/** Map --folder names/ids to node ids (folders or requests), like Newman's --folder. */
export function resolveSelection(collection: Collection, refs: string[] | undefined): string[] | undefined {
  if (!refs?.length) return undefined;
  const all: CollectionNode[] = [];
  const walk = (nodes: CollectionNode[]) => nodes.forEach((n) => (all.push(n), n.kind === 'folder' && walk(n.items)));
  walk(collection.items);
  return refs.map((ref) => {
    const n = all.find((x) => x.id === ref) ?? all.find((x) => x.name === ref) ?? all.find((x) => x.name.toLowerCase() === ref.toLowerCase());
    if (!n) throw new CliError(`No folder or request "${ref}" in collection "${collection.name}"`, EXIT.CONFIG_ERROR);
    return n.id;
  });
}

export async function executeCollectionRun(ref: string, o: CollectionCliOptions): Promise<number> {
  // checked before anything is opened or sent
  const reporterList = reporterNames(o.reporters?.length ? o.reporters : o.reporter);
  const timeoutMs = numberOption(o.timeout ?? o.timeoutRequest, '--timeout', 1);
  const delayMs = numberOption(o.delayRequest, '--delay-request');
  const limits = runLimits(o);
  const fromUrl = /^https?:\/\//i.test(ref);
  const fromFile = fromUrl || (existsSync(ref) && statSync(ref).isFile());
  // a collection file never touches the user's workspace: it runs in an ephemeral one unless -w is given
  const { store, ephemeral } = openWorkspace(o.workspace, fromFile && !o.workspace ? tmpdir() : undefined, new WorkspaceManager());
  const logger = new Logger((o.logLevel?.toUpperCase() as 'INFO') ?? 'WARN');
  if (o.logLevel) logger.addSink(consoleSink());

  let collection: Collection;
  if (fromUrl) collection = await loadCollectionRef(ref, undefined);
  else if (fromFile) collection = readImport(resolve(ref), 'collection');
  else collection = requireCollection(store, ref, { loadable: true, hint: '(or pass a collection file)' });

  let envFile: Environment | undefined;
  let envName: string | undefined;
  if (o.environment && existsSync(o.environment) && statSync(o.environment).isFile()) envFile = readImport(resolve(o.environment), 'environment');
  else if (o.environment) {
    requireEnvironment(store, o.environment, { hint: '(or pass an environment file)' });
    envName = o.environment;
  } else if (!fromFile && store.listEnvironments().length === 1 && !store.listEnvironments()[0]!.problem) envName = store.listEnvironments()[0]!.name;

  requireBaseline(store, o.baseline);
  if (o.insecure) collection = insecureCollection(collection);
  const globalsFile = o.globals ? readImport(resolve(o.globals), 'environment') : undefined;
  // --rerun-failed: only the requests that failed in an earlier run of this collection
  const rerun = o.rerunFailed && !ephemeral ? store.failedTestIds(typeof o.rerunFailed === 'string' ? o.rerunFailed : 'last') : undefined;
  if (rerun && !rerun.ids.length) {
    console.log(green('Nothing failed in that run.'));
    store.close();
    return EXIT.SUCCESS;
  }
  let selection = rerun ? rerun.ids : resolveSelection(collection, o.folder);
  if (o.method?.length) {
    // --method GET: only the requests that read, e.g. a smoke run against a fresh deployment
    const wanted = new Set(o.method.flatMap((m) => m.split(',')).map((m) => m.trim().toUpperCase()));
    selection = collectionRequests(collection, selection)
      .filter((r) => wanted.has(r.node.kind === 'http' ? r.node.request.method.toUpperCase() : 'GRAPHQL'))
      .map((r) => r.node.id);
    if (!selection.length) throw new CliError(`No ${[...wanted].join(' / ')} requests to run in "${collection.name}"`, EXIT.CONFIG_ERROR);
  }
  if (rerun && !o.quiet) {
    // the earlier requests they need (the one whose script sets the token) run first, as setup
    const setup = rerunSetupRequests(collection, selection ?? []).length;
    console.log(dim(`Re-running ${rerun.ids.length} failed request${rerun.ids.length === 1 ? '' : 's'} of ${rerun.runId}${setup ? ` (and ${setup} earlier request${setup === 1 ? '' : 's'} they need, as setup)` : ''}`));
  }
  let data: DatasetRecord[] | undefined;
  if (o.iterationData) {
    // a database (postgres://…, mysql://… or env:NAME holding the URL) is read as it is; a file is relative to here
    const database = !!dbKindOf(o.iterationData) || /^env:\w+$/.test(o.iterationData);
    const file = database ? o.iterationData : resolve(o.iterationData);
    if (!database && !existsSync(file)) throw new CliError(`Data file ${file} does not exist`, EXIT.CONFIG_ERROR);
    data = [];
    for await (const r of readDataset({ path: file, query: o.iterationQuery, limit: 100_000 })) data.push(r);
  }
  const iterations = o.iterationCount ? Number(o.iterationCount) : undefined;
  if (iterations !== undefined && !(iterations >= 1)) throw new CliError('--iteration-count must be 1 or more', EXIT.CONFIG_ERROR);

  let cookieJar = new CookieJar();
  if (o.cookieJar) {
    try {
      cookieJar = new CookieJar(cookiesFromJson(JSON.parse(readFileSync(resolve(o.cookieJar), 'utf8'))));
    } catch (e) {
      throw new CliError(`Could not read cookie jar ${o.cookieJar}: ${(e as Error).message}`, EXIT.CONFIG_ERROR);
    }
  }
  const ctx = cliContext(store, envName, { collectionId: fromFile ? undefined : collection.id, logger, runtimeVars: o.var, cookieJar, fileRoot: ephemeral ? process.cwd() : undefined });
  if (fromFile) ctx.vars.setScope('collection', collection.variables);
  if (envFile) ctx.vars.setScope('environment', envFile.variables);
  if (envFile) ctx.services.environmentName = envFile.name;
  // Newman: -g globals file, then --global-var / --env-var overrides
  for (const v of globalsFile?.variables ?? []) if (v.key && v.enabled !== false) ctx.vars.set(v.key, v.value, 'global');
  for (const [k, v] of Object.entries(o.globalVar ?? {})) ctx.vars.set(k, v, 'global');
  for (const [k, v] of Object.entries(o.envVar ?? {})) ctx.vars.set(k, v, 'environment');
  const environment = envName ?? envFile?.name;
  const runId = shortId('run-');
  // outside a workspace the ephemeral one is deleted afterwards, so keep results next to the caller (like Newman's ./newman)
  const outDir = o.out ? resolve(o.out) : ephemeral ? resolve('testpion-results', runId) : store.runDir(runId);
  const resultsFile = join(outDir, 'results.jsonl');

  if (!o.quiet) {
    console.log(bold(`TestPion — ${collection.name}`));
    const bits = [ephemeral ? '' : `workspace: ${store.root}`, environment ? `environment: ${environment}` : '', data ? `data: ${data.length} rows` : '', `run: ${runId}`];
    console.log(dim(bits.filter(Boolean).join(' · ')));
  }

  const ctrl = new AbortController();
  let interrupted = 0;
  const onSigint = () => {
    if (++interrupted > 1) process.exit(EXIT.EXECUTION_ERROR);
    console.error(yellow('\nCancelling… (press Ctrl+C again to force quit)'));
    ctrl.abort();
  };
  const offSignals = onStopSignals(onSigint);
  const otlp = otlpExporter(o);
  let lastIteration = 0;
  let summary: RunSummary;
  try {
    summary = await runCollection({
      name: collection.name,
      runId,
      collection,
      selection,
      rerun: !!rerun,
      // the collection's gRPC calls and connections (a workspace collection; a collection file has none)
      realtime: fromFile ? undefined : collectionRealtimeTests(store, collection, selection),
      data,
      iterations,
      delayMs: delayMs || undefined,
      timeoutMs,
      bail: o.bail,
      ...limits,
      services: ctx.services,
      signal: ctrl.signal,
      resultsFile,
      traceMode: o.trace,
      onTrace: (trace) => otlp.add(trace),
      onTraceBatch: (batch) => store.saveTraces(batch.map((b) => ({ trace: b.trace, kind: 'test', runId }))),
      environment,
      onEvent: (e: RunEvent) => {
        if (e.type !== 'test-end' || (o.quiet && !cli.jsonl)) return;
        const it = Number(/@(\d+)/.exec(e.result.id)?.[1] ?? 1);
        if (it !== lastIteration && (iterations ?? data?.length ?? 1) > 1) console.log(cyan(`\nIteration ${it}`));
        lastIteration = it;
        printResult(e.result, !!o.verbose);
      },
    });
  } catch (e) {
    cleanupFailedRun({ ephemeral, outDir, explicitOut: !!o.out, store });
    throw e instanceof ApsError && e.kind === 'ValidationError' ? new CliError(e.message, EXIT.CONFIG_ERROR) : e;
  } finally {
    offSignals();
  }
  // values after the run, including what scripts set (Newman's --export-environment / --export-globals)
  const isSecret = (k: string) => ctx.vars.isSecret(k);
  if (o.exportEnvironment) {
    const n = writeScopeFile(resolve(o.exportEnvironment), environment ?? 'environment', ctx.vars.scopeValues('environment'), isSecret, 'environment');
    if (!o.quiet) console.log(dim(`Environment written to ${resolve(o.exportEnvironment)} (${n} variables; secret values left empty)`));
  }
  if (o.exportGlobals) {
    const n = writeScopeFile(resolve(o.exportGlobals), 'globals', ctx.vars.scopeValues('global'), isSecret, 'globals');
    if (!o.quiet) console.log(dim(`Globals written to ${resolve(o.exportGlobals)} (${n} variables; secret values left empty)`));
  }
  await otlp.flush(ctx.redactor, { 'testpion.run.id': runId, 'testpion.run.name': collection.name }, !!o.quiet);
  await ctx.dispose();
  if (o.exportCookieJar) {
    const file = resolve(o.exportCookieJar);
    writeFileSync(file, JSON.stringify({ cookies: cookieJar.toJSON() }, null, 2) + '\n', { mode: 0o600 });
    if (!o.quiet) console.log(dim(`Cookie jar written to ${file} (${cookieJar.toJSON().length} cookies; values are in plain text, keep it out of git)`));
  }
  const reporter = [...reporterList];
  if (o.reporterJunitExport && !reporter.includes('junit')) reporter.push('junit');
  // a workspace collection's run says what it ran (Run again, Run in CI and --triage find its saved requests by it)
  const origin = !fromFile && !fromUrl && !ephemeral ? { kind: 'collection' as const, collectionId: collection.id, ...(selection?.length ? { selection } : {}), ...(iterations ? { iterations } : {}), ...(rerun ? { rerun: true } : {}) } : undefined;
  const code = await finishRun({ store, ephemeral, summary: origin && !summary.origin ? { ...summary, origin } : summary, outDir, resultsFile, o: { ...o, reporter }, emptyMessage: 'No requests ran.' });
  if (o.reporterJunitExport) {
    const target = resolve(o.reporterJunitExport);
    writeFileSync(target, readFileSync(join(outDir, 'junit.xml')));
    if (!o.quiet) console.log(dim(`junit report: ${target}`));
  }
  // --suppress-exit-code: test failures don't fail the command (configuration errors still do)
  return o.suppressExitCode && code === EXIT.TEST_FAILURE ? EXIT.SUCCESS : code;
}

/** `testpion send`: one saved request (scripts, auth, checks) or an ad-hoc URL; prints the response like curl. */
export async function executeSend(
  target: string,
  o: { workspace?: string; environment?: string; method: string; header?: string[]; data?: string; include?: boolean; fail?: boolean; json?: boolean; out?: string; format?: string; var?: Record<string, string>; jq?: string },
): Promise<number> {
  // a filter that cannot be read, like a format the body cannot be saved in, is told before the request is sent
  if (o.jq !== undefined) {
    if (o.out) throw new CliError('--jq prints what it finds; --out saves the whole body: give one of them', EXIT.CONFIG_ERROR);
    const problem = jqProblem(o.jq);
    if (problem) throw new CliError(`--jq: ${problem}`, EXIT.CONFIG_ERROR);
  }
  if (o.out) sendFormat(o.format);
  // {{?One-time code}}: asked here when a person sits at the terminal; else --var "?One-time code=…" or its default
  const answer = async (vars: VariableScope, questions: () => AskQuestion[]) => {
    if (!canAskHere()) return;
    const open = questions();
    if (open.length) for (const [label, value] of Object.entries(await askValues(open))) vars.answer(label, value);
  };
  const settings = new WorkspaceManager().loadSettings();
  const isUrl = /^(https?:\/\/|\{\{)/i.test(target);
  // the workspace as every command finds it (-w, else the nearest one up from here), also for a URL: its
  // environments and variables resolve `{{baseUrl}}`; outside a workspace an ephemeral one is used
  const { store, ephemeral } = openWorkspace(o.workspace, undefined, new WorkspaceManager());
  let response: { status: number; statusText: string; headers: Array<[string, string]>; body: string; durationMs: number; url: string; redirects?: Array<{ status: number; method: string; url: string; location: string; durationMs: number }>; timing?: ReturnType<typeof timingSummary>; signatureBase?: string } | undefined;
  let checks: Array<{ name: string; passed: boolean; message?: string }> = [];
  let error: string | undefined;
  try {
    // an unknown or broken environment is an error, not a request sent without its variables
    if (o.environment) requireEnvironment(store, o.environment);
    if (isUrl) {
      const ctx = cliContext(store, o.environment, { runtimeVars: o.var });
      try {
        const { headers, omitHeaders } = splitOmitted((o.header ?? []).map((h) => ({ ...headerOption(h), enabled: true }))); // -H "User-Agent:" leaves it out, as with cURL
        const body = o.data === undefined ? undefined : /^\s*[{[]/.test(o.data) ? { type: 'json' as const, content: o.data } : { type: 'text' as const, content: o.data };
        const written = { method: o.method.toUpperCase(), url: target, headers, body };
        await answer(ctx.vars, () => openQuestions(ctx.vars, written));
        const spec = ctx.vars.resolveDeep(written);
        assertProductionStep(ctx.services.production, { action: `${spec.method} ${spec.url}`, changesData: isDataChangingMethod(spec.method) }); // --allow-production
        const { response: r, prepared } = await executeHttp({ ...spec, settings: { timeoutMs: settings.defaultTimeoutMs, omitHeaders } }, { redactor: ctx.redactor, maxPreviewBytes: 10 * 1024 * 1024, cookieJar: ctx.services.cookieJar });
        response = { status: r.status, statusText: r.statusText, headers: r.headers, body: r.bodyPreview, durationMs: r.durationMs, url: prepared.url, ...(r.redirects ? { redirects: r.redirects } : {}), timing: timingSummary(r) };
      } finally {
        await ctx.dispose();
      }
    } else {
      // "Collection/Folder/Request" or just "Request" (must be unique)
      const parts = target.split('/').map((s) => s.trim()).filter(Boolean);
      const cols = store.listCollections().filter((c) => !c.problem);
      const matches: Array<{ c: Collection; id: string; path: string }> = [];
      for (const c of cols) {
        const within = parts.length > 1 && (c.name.toLowerCase() === parts[0]!.toLowerCase() || c.id === parts[0]) ? parts.slice(1) : parts.length > 1 ? undefined : parts;
        if (!within) continue;
        const walk = (nodes: CollectionNode[], path: string[]) => {
          for (const n of nodes) {
            const p = [...path, n.name];
            if (n.kind === 'folder') walk(n.items, p);
            else if (n.id === within.join('/') || p.join('/').toLowerCase().endsWith(within.join('/').toLowerCase())) matches.push({ c, id: n.id, path: [c.name, ...p].join(' / ') });
          }
        };
        walk(c.items, []);
      }
      if (!matches.length) throw new CliError(`No saved request "${target}". Use "Collection/Request", or a URL.`, EXIT.CONFIG_ERROR);
      if (matches.length > 1) throw new CliError(`"${target}" matches ${matches.length} requests: ${matches.slice(0, 5).map((m) => m.path).join('; ')}. Add the collection or folder.`, EXIT.CONFIG_ERROR);
      const { c, id } = matches[0]!;
      const ctx = cliContext(store, o.environment, { collectionId: c.id, runtimeVars: o.var });
      ctx.services.onHttpResponse = (r) => (response = r);
      try {
        await answer(ctx.vars, () => savedRequestQuestions(ctx.vars, c, id));
        await runCollection({
          name: `send ${target}`,
          collection: c,
          selection: [id],
          services: ctx.services,
          traceMode: 'none',
          onEvent: (e: RunEvent) => {
            if (e.type !== 'test-end') return;
            checks = e.result.checks.map((x) => ({ name: x.name, passed: x.passed, message: x.message }));
            if (e.result.error) error = e.result.error.message;
          },
        });
      } finally {
        await ctx.dispose();
      }
    }
  } finally {
    store.close();
    if (ephemeral) removeScratchDir(ephemeral);
  }
  if (!response) {
    if (o.json) printJson({ error: error ?? 'no response', checks });
    else console.error(red(error ?? 'The request got no response'));
    noteError(new CliError(error ?? 'The request got no response', EXIT.EXECUTION_ERROR));
    return EXIT.EXECUTION_ERROR;
  }
  const failed = response.status >= 400 || checks.some((c) => !c.passed);
  let picked: unknown[] | undefined;
  if (o.jq !== undefined) {
    try {
      picked = jqValues(JSON.parse(response.body), o.jq);
    } catch (e) {
      const why = e instanceof SyntaxError ? `the body is not JSON (HTTP ${response.status}): ${response.body.slice(0, 200)}` : (e as Error).message;
      throw new CliError(`--jq: ${why}`, EXIT.EXECUTION_ERROR);
    }
  }
  // --out: the body goes to the file (the same writer as the app's Save as…), not to the screen
  const saved = o.out ? await saveResponseBody(response.body, { out: o.out, format: o.format }) : undefined;
  const serverTiming = serverTimingOf(response.headers);
  const rateLimit = rateLimitOf(response.headers);
  if (o.json) {
    let body: unknown = response.body;
    try {
      body = JSON.parse(response.body);
    } catch {
      /* not JSON */
    }
    printJson({ status: response.status, statusText: response.statusText, url: response.url, durationMs: response.durationMs, ...(response.redirects ? { redirects: response.redirects } : {}), timing: response.timing, ...(serverTiming.length ? { serverTiming } : {}), ...(rateLimit ? { rateLimit } : {}), ...(response.signatureBase ? { signatureBase: response.signatureBase } : {}), headers: Object.fromEntries(response.headers), body: saved || picked ? undefined : body, ...(picked ? { result: picked } : {}), ...(saved ? { saved } : {}), checks });
  } else {
    if (o.include) {
      for (const r of response.redirects ?? []) console.log(`${yellow(String(r.status))} ${r.method} ${r.url} ${dim(`→ ${r.location} · ${formatDuration(r.durationMs)}`)}`);
      console.log(bold(`${response.status} ${response.statusText}`) + dim(`  ${response.url} · ${formatDuration(response.durationMs)}`));
      const t = response.timing;
      if (t) {
        const parts = [t.dnsMs !== undefined && `DNS ${formatDuration(t.dnsMs)}`, t.tcpMs !== undefined && `TCP ${formatDuration(t.tcpMs)}`, t.tlsMs !== undefined && `TLS ${formatDuration(t.tlsMs)}`, t.reusedConnection && 'reused connection', t.ttfbMs !== undefined && `first byte ${formatDuration(t.ttfbMs)}`, t.downloadMs !== undefined && `download ${formatDuration(t.downloadMs)}`].filter(Boolean);
        if (parts.length) console.log(dim(`timing: ${parts.join(' · ')}`));
        if (serverTiming.length) console.log(dim(`server timing: ${serverTimingText(serverTiming)}`));
        if (t.certificateDaysLeft !== undefined) console.log(dim(`certificate: ${t.tlsProtocol ?? 'TLS'} · `) + (t.certificateDaysLeft < 0 ? red('expired') : t.certificateDaysLeft < 14 ? yellow(`${t.certificateDaysLeft} days left`) : dim(`${t.certificateDaysLeft} days left`)));
      }
      if (rateLimit) console.log(dim('rate limit: ') + (rateLimit.low ? yellow(rateLimit.text) : dim(rateLimit.text)));
      if (response.signatureBase) console.log(dim(`signed:\n${response.signatureBase.replace(/^/gm, '  ')}`));
      for (const [k, v] of response.headers) console.log(`${dim(k + ':')} ${v}`);
      console.log('');
    }
    let text = response.body;
    try {
      text = JSON.stringify(JSON.parse(response.body), null, 2);
    } catch {
      /* not JSON: as is */
    }
    if (saved) console.log(savedLine(saved));
    // (a text as it is, so a script can use it; anything else as JSON)
    else if (picked) for (const v of picked) console.log(typeof v === 'string' ? v : JSON.stringify(v, null, 2));
    else process.stdout.write(text.endsWith('\n') ? text : text + '\n');
    for (const c of checks) console.error(`${c.passed ? green('✓') : red('✗')} ${c.name}${c.passed ? '' : dim(`: ${c.message ?? ''}`)}`);
  }
  return o.fail && failed ? EXIT.TEST_FAILURE : EXIT.SUCCESS;
}

/** `testpion mock`: serve saved examples until interrupted. */
export async function executeMock(ref: string, o: { workspace?: string; port?: string; delay?: string; fallback?: string; stateful?: boolean; quiet?: boolean; fail?: string; failStatus?: string; drop?: string; jitter?: string; rateLimit?: string; failFirst?: string }): Promise<number> {
  const collection = await loadCollectionRef(ref, o.workspace);
  const port = o.port ? Number(o.port) : 0;
  if (!(port >= 0 && port < 65536)) throw new CliError('--port must be between 0 and 65535', EXIT.CONFIG_ERROR);
  let mock: MockServer;
  let faults: MockFaults | undefined;
  try {
    faults = parseMockFaults({ errorRate: o.fail, errorStatus: o.failStatus, dropRate: o.drop, jitterMs: o.jitter, rateLimit: o.rateLimit, failFirst: o.failFirst });
    mock = await startMockServer(collection, {
      port,
      delayMs: o.delay ? Number(o.delay) : undefined,
      fallbackUrl: o.fallback,
      stateful: o.stateful,
      faults,
      onRequest: (e) => {
        if (o.quiet) return;
        if (e.example === 'fault') return void console.log(`${dim(new Date().toLocaleTimeString())} ${e.method} ${e.path} ${yellow(e.status ? String(e.status) : 'dropped')} ${e.early ? red(EARLY_RETRY) : dim('fault')}`);
        const status = e.status < 400 ? green(String(e.status)) : e.example ? yellow(String(e.status)) : red(String(e.status));
        console.log(`${dim(new Date().toLocaleTimeString())} ${e.method} ${e.path} ${status} ${e.example ? dim(e.example) : e.forwarded ? cyan('forwarded') : red('no matching example')}`);
      },
    });
  } catch (e) {
    throw e instanceof ApsError && (e.kind === 'ConfigurationError' || e.kind === 'ValidationError') ? new CliError(e.message, EXIT.CONFIG_ERROR) : e;
  }
  if (!mock.routes.length) console.log(yellow(`"${collection.name}" has no saved examples yet: every request will get a 404.`));
  console.log(bold(`Mock server for ${collection.name}: ${mock.url}${mock.state ? ' (stateful)' : ''}`));
  for (const r of mock.routes) console.log(dim(`  ${r.method.padEnd(7)} ${r.path}${r.soap ? ` ${r.requestName} (SOAP 1.${r.soap.version - 10})` : ''} → ${r.example.status} ${r.example.name}`));
  if (faults) console.log(yellow(`Faults: ${describeMockFaults(faults)}`));
  console.log(dim('Press Ctrl+C to stop.'));
  // --json: the address, as the first line (a script or an agent needs it while the server runs)
  emitEvent('listening', { url: mock.url, routes: mock.routes.length, ...(faults ? { faults } : {}) });
  await new Promise<void>((done) => {
    const stop = () => {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      done();
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  });
  if (mock.earlyRetries && !o.quiet) console.log(yellow(`${mock.earlyRetries} request${mock.earlyRetries === 1 ? '' : 's'} ${EARLY_RETRY}`));
  if (mock.gaveUp && !o.quiet) console.log(yellow(`${mock.gaveUp} request${mock.gaveUp === 1 ? '' : 's'} ${GAVE_UP}`));
  await mock.close();
  return EXIT.SUCCESS;
}

/**
 * OpenTelemetry export of a run's traces: to --otlp, or to the collector in the standard
 * OTEL_EXPORTER_OTLP_* environment variables. Traces are sent in batches while the run goes on.
 */
function otlpExporter(o: { otlp?: string; otlpHeader?: string[] }) {
  const headers: Record<string, string> = {};
  for (const h of o.otlpHeader ?? []) {
    const i = h.indexOf(':');
    if (i <= 0) throw new CliError(`--otlp-header expects key:value, got "${h}"`, EXIT.CONFIG_ERROR);
    headers[h.slice(0, i).trim()] = h.slice(i + 1).trim();
  }
  const envTarget = otlpTargetFromEnv();
  const target = o.otlp ? { endpoint: o.otlp, headers: { ...(envTarget?.headers ?? {}), ...headers } } : envTarget;
  let pending: Trace[] = [];
  let sent = 0;
  let url = '';
  let failed: string | undefined;
  let chain: Promise<void> = Promise.resolve();
  let redactor: Redactor | undefined;
  let resource: Record<string, string> = {};
  const send = () => {
    if (!target || !pending.length || failed) return;
    const batch = pending;
    pending = [];
    chain = chain.then(() =>
      exportOtlp(batch, target, { redactor, resource }).then(
        (r) => {
          sent += r.spans;
          url = r.url;
        },
        (e: Error) => {
          failed = e.message;
        },
      ),
    );
  };
  return {
    enabled: !!target,
    add(trace: Trace) {
      if (!target) return;
      pending.push(trace);
      if (pending.length >= 200) send();
    },
    async flush(r: Redactor, res: Record<string, string>, quiet: boolean) {
      if (!target) return;
      redactor = r;
      resource = res;
      send();
      await chain;
      if (failed) console.error(yellow(`OpenTelemetry export failed: ${failed}`));
      else if (!quiet && sent) console.log(dim(`OpenTelemetry: ${sent} spans sent to ${url}`));
      else if (!quiet) console.log(dim('OpenTelemetry: no traces to send (only failing tests are traced; add --trace all for every test)'));
    },
  };
}

/** -e given once is a name; repeated, the names (an environment matrix). */
function collectEnvironment(v: string, prev: string | string[] | undefined): string | string[] {
  return prev === undefined ? v : [...[prev].flat(), v];
}

/** The options that hold for a run as a whole, the same for tests and collections. */
export const runLimitOptions = (cmd: Command): Command =>
  cmd
    .option('--max-duration <time>', 'the longest the whole run may take (90s, 10m, 1h): then it is stopped, its clean-up steps run, and the exit code is not 0')
    .option('--require <target>', 'do not start until this answers: a URL (a status below 500) or host:port (repeatable; {{variables}} work)', (v: string, prev: string[] = []) => [...prev, v])
    .option('--require-wait <time>', 'with --require: keep trying this long (default: one try)');

export function runOptions(cmd: Command): Command {
  return runLimitOptions(cmd)
    .option('-w, --workspace <nameOrPath>', 'workspace name or directory (default: nearest workspace.json)')
    .option('-e, --environment <name>', 'environment to use (testpion test <flow file>: repeat it to run the flow in each, an environment matrix)', collectEnvironment)
    .option('-c, --concurrency <n>', 'parallel workers')
    .option('--retries <n>', 'retries per failing test')
    .option('--timeout <ms>', 'per-test timeout in ms')
    .addOption(new Option('-r, --reporter <formats...>', 'reporters: console, junit, json, html, markdown, ctrf (ctrf-report.json, the Common Test Report Format that CI summaries and chat messages are made from), allure (the allure-results folder Allure builds its report from) and sarif (report.sarif for code scanning: every failed check, safety checks with their OWASP LLM Top 10 category; not written unless named)').default(['console', 'junit', 'json', 'html', 'markdown']))
    .option('-o, --out <dir>', 'output directory for results and reports')
    .option('-t, --tags <tags>', 'only run tests with these tags (comma separated)')
    .option('-g, --grep <pattern>', 'only run tests whose name/id matches')
    .option('--bail', 'stop after the first failure')
    .option('--resume <runId>', 'resume a cancelled/crashed run')
    .option('--var <key=value>', 'runtime variable (repeatable)', collectVar)
    .option(...SIMULATION_OPTION)
    .option('--baseline <name>', 'compare results against a saved baseline')
    .option('--save-baseline <name>', 'save this run as a baseline')
    .option('--fail-on-regression', 'exit 1 when the baseline comparison finds regressions')
    .addOption(new Option('--trace <mode>', 'persist traces').choices(['all', 'failures', 'none']).default('failures'))
    .option('-v, --verbose', 'show passing checks')
    .option('-q, --quiet', 'only print the summary exit code')
    .option('--log-level <level>', 'ERROR | WARN | INFO | DEBUG | TRACE (secrets are always redacted)')
    .option('--watch', 'run again whenever a test, collection, environment or data file changes (until Ctrl+C)')
    .option('--rerun-failed [runId]', 'only the tests that failed or errored in a run (default: the last one)')
    .option('--shard <index/count>', "this runner's share of the test files, e.g. 2/4: the same files on every machine, so the shares of a CI matrix never overlap")
    .option('--changed [ref]', "only the test files a change touches: the ones that changed and the ones that name a changed collection, dataset or other file; a changed environment runs everything. Compared with this branch, tag or commit (default: the pull request's base in CI, else origin's main branch)")
    .option('--triage', 'after a failed run: group the failures by likely cause and, with an AI model set up, explain them with verified fixes (triage.md, a "Triage (AI)" report section); never changes the exit code')
    .option('--from <step>', 'one flow file: run this step (id or name) and the steps after it, the steps before it taken from --seed-run (default: the latest run of the file)')
    .option('--to <step>', 'one flow file: run this step with only the steps it waits for')
    .option('--seed-run <runId>', "one flow file: the earlier run whose variables and responses seed the steps before --from; alone, replays that run from its first failing step (see testpion flow runs)")
    .option('--otlp <url>', 'send the traces to an OpenTelemetry collector (OTLP/HTTP, e.g. http://localhost:4318); default: OTEL_EXPORTER_OTLP_ENDPOINT')
    .option('--otlp-header <key:value...>', 'headers for the collector, e.g. an API key (also OTEL_EXPORTER_OTLP_HEADERS)');
}
