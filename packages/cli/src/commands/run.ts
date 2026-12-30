/** Commands that run things: test files, suites, collections and load tests; re-generating reports. */
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Command, Option } from 'commander';
import {
  isSuiteFile,
  lintTestFile,
  webhookFlows,
  WorkspaceManager,
  applyLoadHookVars,
  collectionLoadTarget,
  loadJunitXml,
  collectionScriptScenario,
  parseScenario,
  runLoadObserved,
  checkLoadObserve,
  headerMap,
  type LoadObserve,
  type LoadScenarioRef,
  type ScenarioOrder,
  importJtl,
  readJtl,
  describeFeed,
  runLoadSetup,
  runLoadTeardown,
  type LoadHookResult,
  type LoadHookVars,
  FEED_MAX_FLOW_ROWS,
  FEED_MAX_ROWS,
  feedVariants,
  loadFeed,
  readFeedRows,
  workspaceDatasetFile,
  parseGrpcTarget,
  reflectServer,
  evaluateThresholds,
  parseThreshold,
  runLoad,
  applyLoadPlan,
  recordLoadRun,
  type LoadSnapshot,
  loadRunRecord,
  Redactor,
  writeReports,
  testFileRef,
  productionAllowed,
  relativeInside,
  type LoadTarget,
  removeScratchDir,
  parseSourceAddresses,
  parseLoadAgents,
  loadHistory,
  baselineFromHistory,
  trendRuns,
  compareLoadRuns,
  loadNumbersOf,
  parseTolerance,
  type LoadComparison,
  type LoadNumbers,
  startLoadAgent,
  newLoadAgentIdentity,
  compileUserRegex,
  outlineTests,
  LOAD_AGENT_PORT,
} from '@testpion/core';
import { hasTemplate, loadReportHtml, samplesJsonl, samplesJtl } from '@testpion/shared';
import { EXIT, green, red, yellow, dim, bold, CliError, printJson, JSON_RESULT_OPTION, respond, collectVar, withWorkspace, cliContext, requireCollection, readResults, printLoad, openWorkspace, WORKSPACE_OPTION, onStopSignals } from '../shared.js';
import { beginCommand, cli, emitEvent, finishOutput, machine, noteError } from '../output.js';
import { addOutputOptions } from '../output-save.js';
import { runWatching, watchTargets } from '../watch.js';
import { SIMULATION_OPTION, withSimulation } from './mock-up.js';
import { executeScaleRun, isScaleRun, type ScaleCliOptions } from './flow-scale.js';
import { accessLogReplay, addLoadExtraOptions, checkLoadExtraOptions, exportLoadJmx, replayOverrides } from './load-extras.js';
import { type RunCliOptions, executeRun, type CollectionCliOptions, executeCollectionRun, executeSend, resolveSelection, runLimitOptions, runOptions } from '../run.js';

/** `testpion test --list`: the tests there are, without running one. Paths are from the current folder, as for a run; none: the workspace's tests/. */
const listTests = (paths: string[], o: { workspace?: string; tags?: string; grep?: string }): Promise<void> =>
  withWorkspace(paths.length ? undefined : o.workspace, async (store) => {
    const tags = o.tags?.split(',').map((t) => t.trim()).filter(Boolean);
    const grep = o.grep ? compileUserRegex(o.grep, 'i', 'The --grep pattern') : undefined;
    const files = (await outlineTests(paths.length ? paths : [store.path('tests')], process.cwd()))
      .map((f) => ({ ...f, tests: f.tests.filter((t) => (!tags?.length || tags.some((x) => t.tags?.includes(x))) && (!grep || grep.test(t.name) || grep.test(t.id))) }))
      .filter((f) => f.tests.length || f.error);
    respond({ files }, () => {
      for (const f of files) {
        const shown = relative(process.cwd(), f.file) || f.file;
        console.log(bold(shown) + (f.error ? red(`  ${f.error}`) : ''));
        for (const t of f.tests) console.log(`  ${String(t.line).padStart(5)}  ${t.name} ${dim(`(${t.type}${t.dataset ? ', once per row of its dataset' : ''})`)}`);
      }
      const n = files.reduce((s, f) => s + f.tests.length, 0);
      console.log(dim(`${n} test${n === 1 ? '' : 's'} in ${files.length} file${files.length === 1 ? '' : 's'}; nothing was run`));
    });
  });

export function registerRunCommands(program: Command): void {

  runOptions(program.command('test').description('run tests from files, directories, globs or a *.suite.yaml; one flow file once per data row (--data) or in several environments (--env-matrix)').argument('[paths...]', 'test files/dirs/globs; a Markdown page (guide.md, "docs/**/*.md") runs its ```http blocks'))
    .option('--data [file]', "one flow file: run it once per row of this data (CSV, JSON, JSONL, a SQLite database, postgres://… / mysql://… or env:NAME with --data-query), each row's fields as variables with $row and $index; without a value, the file's own data:")
    .option('--data-query <sql>', 'with a database as --data: the SELECT whose rows are the runs (read-only)')
    .option('--data-limit <n>', 'with --data: at most this many rows')
    .option('--data-concurrency <n>', 'with --data: rows run at once (default 1; --bail stops at the first failing row)')
    .option('--env-matrix <names...>', 'one flow file: run it in each of these environments (dev,staging,prod, or -e repeated) and compare step by step')
    .option('--json', 'with --data or --env-matrix: print the rows / the matrix as JSON (for scripts and AI agents)')
    .option('--list', 'run nothing: list the test files and the tests in each, with the line each one is on (--tags and --grep filter)')
    .option('--allow-skipped', 'with --data or --env-matrix: a run where nothing ran (every step skipped) exits 0 instead of 1')
    .action(async (paths: string[], o: RunCliOptions & ScaleCliOptions & { watch?: boolean; list?: boolean }) => {
      if (o.list) return listTests(paths, o);
      if (isScaleRun(o)) return void (process.exitCode = await withSimulation(o, (o) => executeScaleRun(paths, o)));
      process.exitCode = await withSimulation(o, (o) => (o.watch ? runWatching(watchTargets(o.workspace, paths), () => executeRun(paths, o)) : executeRun(paths, o)));
    });
  program
    .command('lint-tests')
    .description('check test files before running them: unknown test or check types, keys the runner does not read (typos), dependsOn ids nobody defines; exit 1 when there are errors')
    .argument('[paths...]', "test files or folders: any readable path (from the current folder, or absolute), else under the workspace's tests/ (default: all of tests/)")
    .option('-w, --workspace <nameOrPath>', 'workspace name or directory (default: nearest)')
    .option('--stdin', 'check the text on standard input as the one file named (an editor’s unsaved version of it)')
    .option('--json', 'print the problems as JSON (for scripts and AI agents)')
    .action((paths: string[], o) => {
      if (o.stdin && paths.length !== 1) throw new CliError('--stdin needs the name of the one file whose text it is', EXIT.CONFIG_ERROR);
      const typed = o.stdin ? readFileSync(0, 'utf8') : undefined;
      return withWorkspace(o.workspace, (store) => {
        const tests = store.path('tests');
        const files: string[] = [];
        // linting only reads: a file anywhere is fine (as given, from the current folder), else a path under tests/
        const walk = (abs: string, shown: string) => {
          if (statSync(abs).isDirectory()) for (const e of readdirSync(abs).sort()) walk(join(abs, e), join(shown, e));
          else if (/\.(ya?ml|json)$/.test(abs)) files.push(abs);
        };
        const locate = (p: string): string => {
          if (existsSync(resolve(p))) return resolve(p);
          const inTests = resolve(tests, p);
          const rel = relative(tests, inTests);
          if (!rel.startsWith('..') && !isAbsolute(rel) && existsSync(inTests)) return inTests;
          throw new CliError(`No such test file or folder: ${p}`, EXIT.CONFIG_ERROR);
        };
        for (const p of paths.length ? paths : [tests]) walk(paths.length ? locate(p) : p, p);
        // files under tests/ are named from there (ai/rag.yaml, also when the workspace and the file are named apart
        // through a link); others as a path from the current folder
        const shownName = (f: string) => (relativeInside(tests, f) ?? (relative(process.cwd(), f) || f)).split(sep).join('/');
        // webhook paths are checked across the workspace (two flows on one path)
        const webhooks = webhookFlows(tests);
        const results = files.map((f) => ({ file: shownName(f), problems: lintTestFile(typed ?? readFileSync(f, 'utf8'), { file: f, suite: isSuiteFile(f), webhooks }) })).filter((x) => x.problems.length);
        const errors = results.reduce((n, x) => n + x.problems.filter((p) => p.severity === 'error').length, 0);
        const total = results.reduce((n, x) => n + x.problems.length, 0);
        if (o.json) printJson({ files: files.length, problems: total, errors, results });
        else {
          for (const r of results) for (const p of r.problems) console.log(`${p.severity === 'error' ? red('error') : p.severity === 'warning' ? yellow('warning') : dim('info')}  ${r.file}:${p.line}:${p.column}  ${p.message}`);
          console.log(total ? `${total} problem${total === 1 ? '' : 's'} in ${results.length} of ${files.length} files (${errors} error${errors === 1 ? '' : 's'})` : green(`${files.length} test files, nothing to fix.`));
        }
        if (errors) process.exitCode = EXIT.TEST_FAILURE;
      });
    });
  runOptions(
    program
      .command('run')
      .description('run a named suite from a workspace (-s), or one test file: testpion run <file> --from <step> --seed-run <runId> runs part of a flow on the data of an earlier run')
      .argument('[file]', 'a test file (instead of --suite)')
      .option('-s, --suite <name>', 'suite name (tests/<name>.suite.yaml)'),
  ).action(async (file: string | undefined, o: RunCliOptions & { watch?: boolean }) => {
    if (!file && !o.suite) throw new CliError('Give a suite (-s <name>) or a test file', EXIT.CONFIG_ERROR);
    const paths = file && !o.suite ? [file] : [];
    process.exitCode = await withSimulation(o, (o) => (o.watch ? runWatching(watchTargets(o.workspace, paths), () => executeRun(paths, o)) : executeRun(paths, o)));
  });
  runLimitOptions(
    program
      .command('run-collection')
      .description(
        'run a collection like Postman\'s Collection Runner / Newman: requests in order, tp.* scripts, iterations and data files\n' +
          '<collection> is a collection name or id in the workspace, or a TestPion / Postman v2.1 collection or OpenAPI file or link',
      )
      .argument('<collection>', 'collection name or id, a file, or an http(s) link')
      .option(...WORKSPACE_OPTION)
      .option('-e, --environment <nameOrFile>', 'environment name, or a Postman environment file')
      .option('-d, --iteration-data <file>', 'CSV, JSON or JSONL data file, a SQLite database, or a PostgreSQL / MySQL database (postgres://…, mysql://…, or env:NAME for a variable holding the URL) with --iteration-query: one row per iteration (tp.iterationData, {{column}})')
      .option('--iteration-query <sql>', 'with a database as --iteration-data: the SELECT whose rows are the iterations (read-only)')
      .option('-n, --iteration-count <n>', 'number of iterations (default: data rows, or 1)')
      .option('--delay-request <ms>', 'pause between requests')
      .option('--folder <nameOrId...>', 'only run these folders or requests (repeatable)')
      .option('--method <methods...>', 'only requests with these methods, e.g. --method GET for a smoke run that changes nothing (GRAPHQL for GraphQL requests)')
      .option('--bail', 'stop after the first failure')
      .option('--timeout <ms>', 'per-request timeout in ms')
      .option('--cookie-jar <file>', 'start with the cookies in this JSON file (TestPion or Newman cookie jar)')
      .option('--export-cookie-jar <file>', 'write the cookie jar to this JSON file after the run')
      .option('-g, --globals <file>', 'Postman globals file')
      .option('--env-var <key=value>', 'set an environment variable (repeatable)', collectVar)
      .option('--global-var <key=value>', 'set a global variable (repeatable)', collectVar)
      .option('--export-environment <file>', 'write the environment after the run, with values scripts set (secret values left empty)')
      .option('--export-globals <file>', 'write the globals after the run')
      .option('-k, --insecure', 'do not verify TLS certificates (development servers only)')
      .option('--suppress-exit-code', 'exit 0 even when tests fail')
      .addOption(new Option('--timeout-request <ms>', 'same as --timeout (Newman)').hideHelp())
      .addOption(new Option('--reporters <formats...>', 'same as --reporter (Newman)').hideHelp())
      .option('--reporter-junit-export <file>', 'also write the JUnit report to this file')
      .addOption(new Option('-r, --reporter <formats...>', 'reporters: console, junit, json, html, markdown, and sarif (report.sarif for code scanning: every failed check, safety checks with their OWASP LLM Top 10 category; not written unless named)').default(['console', 'junit', 'json', 'html', 'markdown']))
      .option('-o, --out <dir>', 'output directory for results and reports')
      .option('--var <key=value>', 'runtime variable (repeatable)', collectVar)
      .option(...SIMULATION_OPTION)
      .option('--baseline <name>', 'compare results against a saved baseline')
      .option('--save-baseline <name>', 'save this run as a baseline')
      .option('--fail-on-regression', 'exit 1 when the baseline comparison finds regressions')
      .addOption(new Option('--trace <mode>', 'persist traces').choices(['all', 'failures', 'none']).default('failures'))
      .option('-v, --verbose', 'show passing checks')
      .option('-q, --quiet', 'only print the summary exit code')
      .option('--log-level <level>', 'ERROR | WARN | INFO | DEBUG | TRACE (secrets are always redacted)')
      .option('--watch', 'run again whenever the collection, an environment or the data file changes (until Ctrl+C)')
      .option('--rerun-failed [runId]', 'only the requests that failed in a run of this collection (default: the last run)')
      .option('--triage', 'after a failed run: group the failures by likely cause and, with an AI model set up, explain them with verified fixes (triage.md, a "Triage (AI)" report section); never changes the exit code')
      .option('--otlp <url>', 'send the traces to an OpenTelemetry collector (OTLP/HTTP); default: OTEL_EXPORTER_OTLP_ENDPOINT')
      .option('--otlp-header <key:value...>', 'headers for the collector (also OTEL_EXPORTER_OTLP_HEADERS)'),
  )
    .action(async (ref: string, o: CollectionCliOptions & { watch?: boolean }) => {
      const dataFile = o.iterationData && !/^https?:/i.test(o.iterationData) ? [o.iterationData] : [];
      process.exitCode = await withSimulation(o, (o) => (o.watch ? runWatching(watchTargets(o.workspace, [ref, ...dataFile]), () => executeCollectionRun(ref, o)) : executeCollectionRun(ref, o)));
    });
  const load = program
    .command('load')
    .description('run a load test against a URL, a collection or a flow file (safeguarded: local hosts only unless --allow-remote)')
    .argument('[url]', 'target URL (or use --collection); with --grpc, the gRPC server address (host:port, grpcs://host:port for TLS)')
    .option('--collection <nameOrId>', 'load-test a collection: every virtual user sends its requests in order, again and again')
    .option('--test-file <file>', 'load-test a flow (a test file): every virtual user runs the whole flow again and again, its own variables and cookies; numbers per step and per run of the flow')
    .option('--think <ms>', 'pause of each virtual user after an iteration: 500 (fixed), 500±200 or uniform:300-700, gaussian:500/100, poisson:500')
    .option('--stages <list>', 'the shape over time as duration:target pairs: "30s:50, 2m:50, 10s:0" (ramp to 50, hold, ramp down); "1m:20!" is a step. Replaces --vus/--duration/--ramp-*')
    .option('--shape <name>', 'a ready shape for --vus at the peak over --duration: ramp, steps, spike, soak, stress')
    .option('--arrivals', 'read the stages as iterations STARTED per second, whatever the server does (open model); needs --stages or --shape')
    .option('--agent <host:port=code...>', 'send the load from load agents on your other machines (each started with: testpion load agent; the code is what it printed); or the environment variable TESTPION_LOAD_AGENTS. A URL or a collection without its scripts')
    .option('--agent-wait <seconds>', 'with --agent: wait this long for agents that are still starting (CI jobs started together)', '0')
    .option('--workers <n>', 'generator threads for an HTTP or collection target: a number, or auto (default: one per 50 users, up to half the cores); 1 keeps it in one thread', 'auto')
    .option('--scenario <file[:weight]...>', 'several flows in one test: "rest/browse.yaml:70" "buy=rest/checkout.yaml:30" (name=file:weight); every user belongs to one, the users shared out by weight; results per scenario')
    .option('--metrics-out <target>', 'send the numbers of each second while the test runs: influxdb:<url>, prometheus:<url> (remote write) or otlp:<url>; a write that fails never slows the test')
    .option('--metrics-header <header...>', 'with --metrics-out: a header the store asks for, e.g. "Authorization: Token …" (or set TESTPION_METRICS_AUTH)')
    .option('--server-metrics <url>', 'read a Prometheus endpoint of the system under test while the test runs (node_exporter, windows_exporter, the application\'s /metrics): its CPU and memory on the test\'s time axis')
    .option('--server-metric <metric...>', 'with --server-metrics: the metrics to follow instead: name, name{label="v"}, rate(name), "Title = name"')
    .option('--source-address <addresses...>', 'addresses of this computer the users send from, in turn (IP aliases or several network cards): the server sees several clients; HTTP requests and tcp steps')
    .option('--fresh-users', 'a flow: every run starts as a new visitor (no cookies, an empty cache of page resources); default: a user keeps both between its runs')
    .option('--scenario-order <order>', 'together (default) or sequence: one scenario after the other, each for its weight\'s share of the time, with all the users')
    .option('--feed <fileOrDataset>', 'a data feed: rows of a file or of a dataset of the workspace (CSV, JSON, JSONL, a spreadsheet, a database); a row for each iteration, its fields as {{variables}} of the requests')
    .option('--feed-query <sql>', 'with --feed on a database or a spreadsheet: the query or the sheet')
    .option('--feed-per <what>', 'a row for each: iteration (default) or user (a user keeps its row for the whole test)')
    .option('--feed-order <order>', 'sequential (default) or random')
    .option('--feed-end <what>', 'after the last row: recycle (default: start again) or stop (each row is used once, then the test ends)')
    .option('--setup <file>', 'a flow (a test file) that runs once before the load: what it leaves in the variables (a token, an id) reaches the test; the test does not start unless it passes')
    .option('--teardown <file>', 'a flow that runs once after the load, whatever happened to it, with the set-up variables')
    .option('--max-users <n>', 'with --arrivals: the most iterations in flight at once (default 10 x the peak rate); the rest are counted as dropped')
    .option('--pacing <ms>', 'each iteration of a user takes at least this long (a steady rhythm whatever the latency)')
    .option('--iterations <n>', 'stop each user after this many iterations')
    .option('--max-iterations <n>', 'stop the test after this many iterations in all')
    .option('--start-delay <sec>', 'wait this long before the first request')
    .option('--on-error <what>', 'after a failed iteration: continue (default), nextIteration, stopUser, stopTest')
    .option('--abort-on-fail', 'stop as soon as a --threshold rule is lost (checked each second after 5 s) instead of running to the end')
    .option('-w, --workspace <nameOrPath>', 'workspace (for --collection, --test-file, --saved and {{variables}})')
    .option('-e, --environment <name>', 'environment (for --collection, --test-file, --saved and {{variables}})')
    .option('--folder <nameOrId...>', 'with --collection: only these folders or requests')
    .option('--warm-up', 'with --collection: run it once first with scripts (e.g. to log in), then use the variables they set')
    .option('--scripts', 'with --collection: run its scripts and checks for every user, like the Collection Runner; the results say what they cost')
    .option('--grpc <method>', 'load-test a gRPC method (package.Service/Method) on the server given as [url]; -d is the request message as JSON, -H metadata')
    .option('--proto <files...>', 'with --grpc: .proto files (default: ask the server through reflection)')
    .option('-X, --method <method>', 'HTTP method', 'GET')
    .option('-H, --header <header...>', 'headers "Name: value"')
    .option('-d, --data <body>', 'request body')
    .option('-u, --vus <n>', 'virtual users', '10')
    .option('--duration <sec>', 'duration in seconds', '10')
    .option('--rps <n|schedule>', 'the most requests a second: a number, or a schedule like --stages ("30s:10, 2m:100, 1m:100": ramp to 10 a second, then to 100, hold)')
    .option('--ramp-up <sec>', 'ramp-up seconds', '0')
    .option('--ramp-down <sec>', 'ramp-down seconds', '0')
    .option('--allow-remote', 'allow non-local hosts (only systems you are authorised to test)')
    .option('--json [file]', 'with a file: write the final metrics there as JSON; alone: print the result as one JSON envelope whose data is those metrics (for scripts and AI agents; --jsonl adds a line per second)')
    .option('--sample-every <n>', 'the sample log: besides the first 100 failures, keep one request in n with what was sent and what came back (secrets masked)')
    .option('--samples <file>', 'write the sample log: JSON Lines, or the columns of a JMeter results file when the name ends in .jtl or .csv')
    .option('--from <results.json>', 'read the results a test wrote with --json instead of running one: prints them, checks --threshold rules again, writes --report')
    .option('--junit <file.xml>', 'write the verdict as JUnit for a CI server: a test case per --threshold rule (without rules, one for the error rate), and one for a baseline regression')
    .option('--report <file.html>', 'write the report as one HTML page: the verdict, charts over time, the response time distribution, APDEX, a row per request, errors by cause (also with --jtl)')
    .option('--apdex <ms>', 'APDEX: the response time a user is satisfied with (default 500); four times it is tolerated')
    .option('--baseline <file|last|last:N|runId>', 'compare with an earlier run: a results file written with --json, last (the latest run of the same test in the workspace\'s load history), last:5 (the median of its last five) or a run id of that history; prints each number with its change')
    .option('--tolerance <percent>', 'with --baseline: a change within this much is not a regression (default 10; the error rate may rise one point for each 10)')
    .option('--fail-on-regression', 'with --baseline: exit 1 when p50, p95 or p99 is slower, the throughput lower or the error rate higher than the tolerance allows')
    .option('-t, --threshold <rule...>', 'pass/fail rules for CI, e.g. "p95<500" "errors<1%" "rps>=50" "p99[Get pet]<800" "apdex>=0.85"; exit 1 when one fails')
    .option('--jtl <file>', 'read a JMeter results file (.jtl: CSV with a header line, or XML) instead of running a test: prints its numbers, checks --threshold rules, writes --json, and with -w keeps it in the load history')
    .option('--saved <name>', 'a load test saved in the app (Load ▸ Save): its target, users, duration, ramps, rate and pass/fail rules; options given here win')
    .action(async (urlArg: string | undefined, o, cmd: Command) => {
      // `--json -`: standard output, like --json alone (it wrote a file named "-"); with --access-log --dry-run and --export-jmx their own code reads it
      if (o.json === '-' && !o.dryRun && !o.exportJmx) {
        o.json = true;
        beginCommand(cli.command, { json: !cli.jsonl, jsonl: cli.jsonl, nonInteractive: cli.nonInteractive }, true);
      }
      // `load --json <url>`: the URL is the target, not a file name (--json took it as its value): the envelope, as on every command
      if (typeof o.json === 'string' && !urlArg && /^(https?:\/\/|\{\{)/i.test(o.json)) {
        urlArg = o.json;
        o.json = true;
        beginCommand(cli.command, { json: !cli.jsonl, jsonl: cli.jsonl, nonInteractive: cli.nonInteractive }, true);
      }
      if (o.jtl) return void (process.exitCode = await loadFromJtl(String(o.jtl), o));
      if (o.from) return void (process.exitCode = loadFromResults(String(o.from), o));
      let url = urlArg;
      // --access-log: the log is the target and the shape (with --dry-run it is only read and described)
      checkLoadExtraOptions(o);
      const replay = o.accessLog ? await accessLogReplay(o, urlArg) : undefined;
      if (o.accessLog && !replay) return;
      if (o.saved) url = await applySavedLoadTest(o, cmd, url);
      // several scenarios: the flows of one test (with --test-file, that file is the first of them)
      const scenarios = [...(o.testFile && (o.scenario as string[] | undefined)?.length ? [{ file: String(o.testFile) }] : []), ...((o.scenario as string[] | undefined) ?? []).map(parseScenario)];
      if (scenarios.length === 1) throw new CliError('Several scenarios need at least two flows: give --scenario twice, or with --test-file', EXIT.CONFIG_ERROR);
      if (o.scenarioOrder && !['together', 'sequence'].includes(String(o.scenarioOrder))) throw new CliError('--scenario-order is together or sequence', EXIT.CONFIG_ERROR);
      if (scenarios.length) o.testFile = scenarios[0]!.file;
      if (!url && !o.collection && !o.testFile && !replay) throw new CliError('Give a URL, --collection, --test-file, --saved <name> or --access-log <file>', EXIT.CONFIG_ERROR);
      // so is the baseline: a file that is not a load test's results, or a tolerance that is not a number, is said before anything is sent
      let tolerance = 10;
      let baseFromFile: LoadNumbers | undefined;
      try {
        if (o.tolerance !== undefined) tolerance = parseTolerance(o.tolerance);
        if ((o.tolerance !== undefined || o.failOnRegression) && !o.baseline) throw new Error('--tolerance and --fail-on-regression compare with an earlier run: give it with --baseline <file|last|last:N|runId>');
        if (typeof o.baseline === 'string') trendRuns(o.baseline);
        if (typeof o.baseline === 'string' && existsSync(o.baseline)) baseFromFile = loadNumbersOf(JSON.parse(readFileSync(o.baseline, 'utf8')));
      } catch (e) {
        throw new CliError(e instanceof SyntaxError ? `--baseline ${String(o.baseline)} is not a JSON file: ${e.message}` : (e as Error).message, EXIT.CONFIG_ERROR);
      }
      // thresholds are checked before the test runs, so a typo doesn't waste a run
      const rules = ((o.threshold as string[] | undefined) ?? []).map((r) => {
        try {
          return parseThreshold(r);
        } catch (e) {
          throw new CliError((e as Error).message, EXIT.CONFIG_ERROR);
        }
      });
      // the plan (stages, model, pauses, stop rules) is read before anything runs, so a typo doesn't waste a run
      const planned = <T extends Parameters<typeof applyLoadPlan>[0]>(cfg: T): T => {
        try {
          return applyLoadPlan(cfg, {
            stages: o.stages, shape: o.shape, model: o.arrivals ? 'arrivals' : undefined, maxUsers: o.maxUsers, rate: o.rps, think: o.think, pacingMs: o.pacing,
            iterationsPerUser: o.iterations, maxIterations: o.maxIterations, startDelaySec: o.startDelay, onError: o.onError, abortOn: o.abortOnFail ? ((o.threshold as string[] | undefined) ?? []) : undefined,
          });
        } catch (e) {
          throw new CliError((e as Error).message, EXIT.CONFIG_ERROR);
        }
      };
      const shape = planned({ target: { kind: 'http', request: { method: 'GET', url: 'http://localhost' } }, virtualUsers: Number(o.vus), durationSec: Number(o.duration) });
      if (replay) Object.assign(shape, replayOverrides(replay.plan));
      // --export-jmx: the test as a JMeter plan, written instead of run
      if (o.exportJmx) return void (process.exitCode = await exportLoadJmx(o, url, scenarios, shape));
      // the data feed is read before anything runs too (a replayed log is its own: a row per request)
      const feed = replay ? { rows: replay.plan.rows as unknown as Array<Record<string, unknown>>, choices: replay.plan.config.feed ?? {} } : o.feed ? await readCliFeed(o, !!o.testFile) : undefined;
      // the set-up flow runs once before everything else; its variables go to every context the test uses
      const setUp = o.setup ? await runCliHook('setup', String(o.setup), o) : undefined;
      const hookVars = setUp?.vars;
      const tearDown = async () => {
        if (o.teardown) await runCliHook('teardown', String(o.teardown), o, hookVars);
      };
      // (the tear-down runs once: after the load and before the results, or here when the test never got that far)
      let tornDown = false;
      try {
      const headers = ((o.header as string[]) ?? []).map((h) => {
        const i = h.indexOf(':');
        if (i < 1 || !h.slice(0, i).trim()) throw new CliError(`--header is "Name: value", not "${h}"`, EXIT.CONFIG_ERROR);
        return { key: h.slice(0, i).trim(), value: h.slice(i + 1).trim() };
      });
      const settings = new WorkspaceManager().loadSettings();
      let target: LoadTarget = replay ? { kind: 'http', request: { ...replay.request, headers } } : { kind: 'http', request: { method: o.method, url: url ?? '', headers, body: o.data ? { type: /^\s*[{[]/.test(o.data) ? 'json' : 'text', content: o.data } : undefined } };
      let isProduction = false;
      let scriptRun: Awaited<ReturnType<typeof openCollectionScripts>> | undefined;
      // what masks the sample log: the redactor of the context that resolved the requests (it knows the secret values they hold)
      let redactor = new Redactor(settings.redactFields);
      if (o.grpc) {
        if (!url) throw new CliError('Give the gRPC server address, e.g. testpion load localhost:50051 --grpc pkg.Service/Method', EXIT.CONFIG_ERROR);
        const protoFiles = ((o.proto as string[] | undefined) ?? []).map((f) => ({ name: f.replace(/\\/g, '/'), text: readFileSync(f, 'utf8') }));
        let descriptorSet: string | undefined;
        if (!protoFiles.length) {
          const t = parseGrpcTarget(url);
          descriptorSet = (await reflectServer(t, { metadata: headers })).descriptorSet;
        }
        target = { kind: 'grpc', request: { target: url, method: o.grpc, message: o.data ?? '{}', metadata: headers, protoFiles, descriptorSet } };
      } else if (o.collection && o.scripts) {
        scriptRun = await openCollectionScripts(String(o.collection), o.folder as string[] | undefined, o.workspace, o.environment, hookVars);
        target = scriptRun.target;
        isProduction = scriptRun.isProduction;
        redactor = scriptRun.services.redactor ?? redactor;
      } else if (o.collection) {
        ({ target, isProduction } = await withWorkspace(o.workspace, async (store) => {
          const ctx = cliContext(store, o.environment);
          applyLoadHookVars(hookVars, ctx.vars);
          try {
            const col = requireCollection(store, String(o.collection), { loadable: true });
            const t = await collectionLoadTarget({ collection: col, selection: resolveSelection(col, o.folder), services: ctx.services, warmUp: !!o.warmUp, rows: feed?.rows });
            if (t.warmUp) console.log(dim(`Warm-up: ${t.warmUp.passed} passed, ${t.warmUp.failed + t.warmUp.errors} failed`));
            if (t.unresolved.length) console.log(yellow(`Unresolved variables: ${t.unresolved.join(', ')} (set them in the environment, or use --warm-up when scripts set them)`));
            console.log(dim(`${t.target.requests.length} requests per pass: ${t.target.requests.map((r) => r.name).join(' → ')}`));
            redactor = ctx.redactor;
            return { target: t.target as LoadTarget, isProduction: !!ctx.environment?.isProduction };
          } finally {
            await ctx.dispose();
          }
        }));
      }
      // {{variables}} in a URL / saved load test resolve from the workspace and -e environment
      if (target.kind !== 'sequence' && (hasTemplate(JSON.stringify(target)) || (feed && target.kind === 'http'))) {
        const unresolved = target;
        ({ target, isProduction } = await withWorkspace(o.workspace, async (store, ephemeral) => {
          const ctx = cliContext(store, o.environment);
          applyLoadHookVars(hookVars, ctx.vars);
          try {
            // with a feed the request is resolved once per row, and the first row's stands for it
            const missing = new Set<string>();
            const variants = feed && unresolved.kind === 'http' ? feedVariants(unresolved.request, ctx.vars, feed.rows, missing) : undefined;
            const resolved: LoadTarget = variants && unresolved.kind === 'http' ? { kind: 'http', request: variants[0]!, variants } : ctx.vars.resolveDeep(unresolved);
            if (!variants) for (const u of ctx.vars.unresolved) missing.add(u);
            if (missing.size) console.log(yellow(`Unresolved variables: ${[...missing].join(', ')}${ephemeral ? ' (no workspace found: pass -w)' : ' (pick an environment with -e)'}`));
            redactor = ctx.redactor;
            return { target: resolved, isProduction: !!ctx.environment?.isProduction };
          } finally {
            await ctx.dispose();
          }
        }));
      }
      // a flow: the engine services stay open while the load runs (each virtual user's runs start from their variables)
      const flowRun = o.testFile ? await openFlowLoad(String(o.testFile), o.workspace, o.environment, hookVars, scenarios, o.scenarioOrder === 'sequence' ? 'sequence' : 'together') : undefined;
      if (flowRun) {
        target = flowRun.target;
        isProduction = flowRun.isProduction;
        redactor = flowRun.services.redactor ?? redactor;
      }
      let last = 0;
      const startedAt = new Date().toISOString();
      // their addresses and the authorization may hold {{variables}} (a token kept in the environment), as in the app
      const observeTexts = { metricsOut: o.metricsOut as string | undefined, serverMetrics: o.serverMetrics as string | undefined, auth: ((o.metricsHeader as string[] | undefined) ?? (o._savedMetricsAuth ? [String(o._savedMetricsAuth)] : undefined)) };
      if (hasTemplate(JSON.stringify(observeTexts))) {
        await withWorkspace(o.workspace, async (store) => {
          const ctx = cliContext(store, o.environment);
          try {
            applyLoadHookVars(hookVars, ctx.vars);
            Object.assign(observeTexts, ctx.vars.resolveDeep(observeTexts));
          } finally {
            await ctx.dispose();
          }
        });
      }
      const observe: LoadObserve = {
        metricsOut: observeTexts.metricsOut,
        metricsHeaders: headerMap(observeTexts.auth ?? process.env.TESTPION_METRICS_AUTH),
        serverMetrics: observeTexts.serverMetrics,
        serverMetricNames: o.serverMetric as string[] | undefined,
        labels: { test: String(o._savedName ?? o.collection ?? o.testFile ?? url ?? replay?.label ?? 'load test'), ...(o.environment ? { environment: String(o.environment) } : {}) },
      };
      let agents: ReturnType<typeof parseLoadAgents> = [];
      try {
        checkLoadObserve(observe);
        agents = parseLoadAgents((o.agent as string[] | undefined) ?? process.env.TESTPION_LOAD_AGENTS);
      } catch (e) {
        await Promise.all([flowRun?.dispose(), scriptRun?.dispose()]);
        throw new CliError((e as Error).message, EXIT.CONFIG_ERROR);
      }
      // Ctrl+C stops the test like Stop in the app: the tear-down still runs and what was measured is still written (a second Ctrl+C leaves at once)
      // (a CI server's SIGTERM stops it the same way)
      const stopper = new AbortController();
      const onSigint = () => {
        if (stopper.signal.aborted) process.exit(130);
        console.error(dim('Stopping the load test… (Ctrl+C again to leave at once)'));
        stopper.abort();
      };
      const offSignals = onStopSignals(onSigint);
      const ran = await runLoadObserved(
        planned({
          target,
          ...(feed ? { feed: { ...feed.choices, ...(target.kind === 'flow' ? { rows: feed.rows } : {}) } } : {}),
          environmentIsProduction: isProduction,
          allowProduction: productionAllowed(), // --allow-production
          virtualUsers: Number(o.vus),
          ...(Number(o.apdex) > 0 ? { apdexMs: Number(o.apdex) } : {}),
          ...(o.freshUsers ? { freshUsers: true } : {}),
          ...(o.sourceAddress?.length ? { sourceAddresses: parseSourceAddresses(o.sourceAddress) } : {}),
          ...(Number(o.sampleEvery) > 0 ? { sampleLog: { every: Math.floor(Number(o.sampleEvery)) } } : {}),
          durationSec: Number(o.duration),
          rampUpSec: Number(o.rampUp),
          rampDownSec: Number(o.rampDown),
          allowRemoteHosts: !!o.allowRemote,
          maxVirtualUsers: settings.loadTesting.maxVirtualUsers,
          ...(replay ? replayOverrides(replay.plan) : {}),
        }),
        {
          ...(flowRun ? { services: flowRun.services, testsDir: flowRun.testsDir } : {}),
          ...(scriptRun ? { services: scriptRun.services, flow: scriptRun.flow } : {}),
          redactor,
          signal: stopper.signal,
          onSnapshot: (s) => {
            if (s.done || Date.now() - last < 1000) return;
            last = Date.now();
            console.log(dim(`[${s.elapsedSec}s] vus=${s.activeVUs} rps=${s.currentRps} total=${s.requests} errors=${s.errors} p95=${s.latency.p95}ms`));
            // --jsonl: the same second as a line
            emitEvent('snapshot', { elapsedSec: s.elapsedSec, activeVUs: s.activeVUs, rps: s.currentRps, requests: s.requests, errors: s.errors, errorRate: s.errorRate, latency: s.latency, ...(s.dropped !== undefined ? { dropped: s.dropped } : {}) });
          },
        },
        { workers: o.workers === 'auto' ? 'auto' : Number(o.workers) || 1, agents, agentWaitSec: Number(o.agentWait) || 0 },
        observe,
      ).finally(() => (offSignals(), Promise.all([flowRun?.dispose(), scriptRun?.dispose()])));
      // stopped by a person or the CI server: the results say so, the exit code is 3 and the run is no baseline for the next one
      const cancelled = stopper.signal.aborted;
      const snap = cancelled && !ran.stopped ? { ...ran, stopped: { reason: 'cancelled' as const } } : ran;
      await tearDown();
      tornDown = true;
      printLoad(snap);
      const checked = rules.length ? evaluateThresholds(rules, snap) : undefined;
      if (checked) {
        console.log(bold('\nThresholds'));
        for (const t of checked) console.log(`  ${t.passed ? green('✓') : red('✗')} ${t.expr} ${dim(`(actual ${t.actual ?? 'n/a'}${t.percent ? '%' : ''})`)}`);
      }
      const targetText =
          replay
            ? replay.label
            : target.kind === 'http'
            ? `${target.request.method} ${new Redactor(settings.redactFields).redactUrl(target.request.url)}`
            : target.kind === 'grpc'
              ? `gRPC ${target.request.target} ${target.request.method}`
              : target.kind === 'sequence'
                ? `collection ${String(o.collection)}${o.folder ? ` / ${String(o.folder)}` : ''}`
                : target.kind === 'flow'
                  ? scriptRun
                    ? `collection ${String(o.collection)}${o.folder ? ` / ${String(o.folder)}` : ''} (with scripts)`
                    : target.scenarios?.length
                      ? `${target.scenarios.length} scenarios${target.order === 'sequence' ? ' in sequence' : ''}: ${target.scenarios.map((x) => x.file).join(', ')}`
                      : `test file ${target.file}`
                  : 'load test';
      // --baseline: the same numbers of an earlier run beside these
      let comparison: LoadComparison | undefined;
      if (o.baseline) {
        let base = baseFromFile;
        if (!base) {
          const found = await withWorkspace(o.workspace, (store, ephemeral) => (ephemeral ? undefined : baselineFromHistory(loadHistory(store, { limit: 500 }), String(o.baseline), { savedId: o._savedId as string | undefined, name: (o._savedName as string | undefined) ?? targetText, virtualUsers: shape.virtualUsers, durationSec: shape.durationSec }))).catch(() => undefined);
          if (found) base = loadNumbersOf(found);
          else if (!/^last(:|$)/.test(String(o.baseline))) throw new CliError(`--baseline ${String(o.baseline)}: no such file, and no run with this id in the workspace's load history (testpion load history lists them)`, EXIT.CONFIG_ERROR);
          else console.log(dim('\nBaseline: no earlier run of this test to compare with yet (this run is the first)'));
        }
        if (base) {
          comparison = compareLoadRuns(base, { ...loadNumbersOf(snap), virtualUsers: shape.virtualUsers, durationSec: shape.durationSec }, tolerance);
          console.log(bold(`\nAgainst the ${comparison.baseline.id?.startsWith('median') ? `${comparison.baseline.id} since` : 'baseline of'} ${comparison.baseline.startedAt ?? 'the file'} (tolerance ${tolerance}%)`));
          for (const r of comparison.rows) console.log(`  ${r.regressed ? red('✗') : green('✓')} ${r.label.padEnd(20)} ${String(r.base).padStart(9)} → ${String(r.now).padStart(9)}  ${dim(`${r.change > 0 ? '+' : ''}${r.change}${r.unit === '%' ? '%' : ' points'}`)}`);
          for (const n of comparison.notes) console.log(yellow(`  note: ${n}`));
        }
      }
      if (o.report)
        writeFileSync(
          String(o.report),
          loadReportHtml({
            title: (o._savedName as string | undefined) ?? 'Load test',
            snapshot: snap,
            target: targetText,
            environment: o.environment,
            startedAt,
            thresholds: checked,
            config: [['Users', shape.virtualUsers], ['Duration', `${shape.durationSec} s`], ['Ramp up', Number(o.rampUp) ? `${o.rampUp} s` : ''], ['Ramp down', Number(o.rampDown) ? `${o.rampDown} s` : ''], ['Rate limit', o.rps ? (/^[\d.]+$/.test(String(o.rps)) ? `${o.rps} requests a second` : `${o.rps} (requests a second over time)`) : ''], ['Data', o.feed ? String(o.feed) : '']],
            generatedAt: new Date().toISOString(),
          }),
        );
      const failure = cancelled ? 'The load test was stopped before its end' : o.failOnRegression && comparison?.regressed ? 'Worse than the baseline' : undefined;
      if (o.junit) writeFileSync(String(o.junit), loadJunitXml({ name: (o._savedName as string | undefined) ?? 'Load test', snapshot: snap, startedAt, durationSec: shape.durationSec, thresholds: checked, failure }));
      if (o.samples) writeFileSync(String(o.samples), /\.(jtl|csv)$/i.test(String(o.samples)) ? samplesJtl(snap.samples ?? [], startedAt) : samplesJsonl(snap.samples ?? []));
      const results = { environment: o.environment ?? null, startedAt, source: targetText, ...snap, virtualUsers: shape.virtualUsers, durationSec: shape.durationSec, ...(checked ? { thresholds: checked } : {}), ...(comparison ? { baseline: comparison } : {}) };
      if (typeof o.json === 'string') writeFileSync(o.json, JSON.stringify(results, null, 2));
      // --json alone, or --jsonl: the same results are the envelope's data
      if (machine()) printJson(results);
      // in a workspace, the run joins its load test history (the app's Load view and the load_history MCP tool)
      if ((o.workspace || o.saved || o.collection || o.testFile) && snap.requests && !cancelled) {
        try {
          await withWorkspace(o.workspace, (store, ephemeral) => {
            if (ephemeral) return;
              recordLoadRun(
                store,
                loadRunRecord(snap, {
                  id: `load-${Date.now().toString(36)}`,
                  startedAt,
                  savedId: o._savedId as string | undefined,
                  name: (o._savedName as string | undefined) ?? targetText,
                  target: targetText,
                  environment: o.environment,
                  virtualUsers: shape.virtualUsers,
                  durationSec: shape.durationSec,
                  thresholds: checked?.map((t) => ({ expr: t.expr, passed: t.passed, actual: t.actual })),
                }),
              );
          });
        } catch {
          /* the history is a convenience: never fail the run for it */
        }
      }
      // with thresholds, they decide; without, more than 5% errors fails
      if (cancelled) {
        noteError(new CliError('The load test was stopped before its end', EXIT.EXECUTION_ERROR));
        process.exitCode = EXIT.EXECUTION_ERROR;
      } else process.exitCode = (checked ? checked.some((t) => !t.passed) : snap.errorRate > 0.05) || (o.failOnRegression && comparison?.regressed) ? EXIT.TEST_FAILURE : EXIT.SUCCESS;
      } finally {
        if (!tornDown) await tearDown();
      }
    });
  addLoadExtraOptions(load);
  addOutputOptions(
    program
      .command('send')
      .description('send one request, like curl: a saved request by name ("Collection/Request" or just "Request", with its scripts, auth and checks) or a URL; {{variables}} resolve from the environment')
      .argument('<request>', 'saved request ("Collection/Folder/Request", "Request") or a URL (may use {{variables}})')
      .option(...WORKSPACE_OPTION)
      .option('-e, --environment <name>', 'environment')
      .option('-X, --method <method>', 'HTTP method for a URL', 'GET')
      .option('-H, --header <header...>', 'headers "Name: value" for a URL; "User-Agent:" leaves an automatic one out')
      .option('-d, --data <body>', 'request body for a URL (JSON is detected)')
      .option('--jq <filter>', 'print only what a jq filter finds in the JSON body, texts without quotes: --jq ".items[] | .name" (with --json: the values as `result`, without the body)')
      .option('-i, --include', 'print the status line and response headers')
      .option('--fail', 'exit 1 on an HTTP error status (400+) or a failed check')
      .option('--var <key=value>', 'runtime variable (repeatable); "?Label=value" answers a {{?Label}} the request asks for', collectVar)
      .option(...SIMULATION_OPTION)
      .option('--json', 'print { status, headers, body, durationMs, checks } as JSON'),
    'response.body',
  ).action(async (target: string, o: { workspace?: string; environment?: string; method: string; header?: string[]; data?: string; include?: boolean; fail?: boolean; json?: boolean; out?: string; format?: string; var?: Record<string, string>; simulation?: string }) => {
    process.exitCode = await withSimulation(o, (o) => executeSend(target, o));
  });

  load
    .command('agent')
    .description('wait here for a controller and send a share of its load test from this machine (your own computer or CI runner; nothing is hosted). Prints the pairing code the controller is given: testpion load <url> --agent <this host>:<port>=<code>')
    .option('--port <n>', 'the port to listen on', String(LOAD_AGENT_PORT))
    .option('--host <address>', 'the address to listen on (default: every address of this machine)')
    .option('--token <secret>', 'the secret of the pairing code (default: one made at each start; or the environment variable TESTPION_LOAD_AGENT_TOKEN)')
    .option('--identity <file>', 'keep the agent’s certificate and key in this file (made at the first start), so its pairing code stays the same across starts when --token is given too')
    .option('--allow-host <hosts...>', 'the hosts this agent may send to (api.example.com, *.example.com), redirects are then not followed; default: any host its network policy allows')
    .option('--max-vus <n>', 'the most virtual users this agent takes', '1000')
    .option('--max-duration <seconds>', 'the longest test this agent runs', '3600')
    .option('--once', 'end after one test (a CI job)')
    .option(...JSON_RESULT_OPTION)
    .action(async (o: { port: string; host?: string; token?: string; allowHost?: string[]; maxVus: string; maxDuration: string; once?: boolean; json?: boolean; identity?: string }, cmd: Command) => {
      let identity: string | undefined;
      if (o.identity) {
        if (!existsSync(o.identity)) writeFileSync(o.identity, newLoadAgentIdentity(), { mode: 0o600 });
        identity = readFileSync(o.identity, 'utf8');
      }
      let finished: () => void = () => undefined;
      const over = new Promise<void>((ok) => (finished = ok));
      const agent = await startLoadAgent({
        port: Number(o.port),
        host: o.host,
        token: o.token ?? process.env.TESTPION_LOAD_AGENT_TOKEN,
        allowHosts: o.allowHost,
        identity,
        maxVus: Number(o.maxVus) || 1000,
        maxDurationSec: Number(o.maxDuration) || 3600,
        onEvent: (e) => {
          if (e.type === 'run') console.error(dim(`[agent] a test: ${e.users} users for ${e.durationSec} s to ${e.target} (${e.generators} generator${e.generators === 1 ? '' : 's'})`));
          else if (e.type === 'refused') console.error(dim(`[agent] refused: ${e.why}`));
          else {
            console.error(dim(`[agent] done: ${e.requests} requests, ${e.errors} errors${e.stopped ? ' (stopped)' : ''}`));
            if (o.once) finished();
          }
        },
      });
      // the code is the only thing on standard output: a script can read it
      // --json: the code as a line at once (the command goes on until it is stopped; an envelope at its end would come too late)
      // (`load` has a --json of its own and takes it, wherever it is written)
      if (cmd.optsWithGlobals().json) emitEvent('listening', { port: agent.port, code: agent.code, fingerprint: agent.fingerprint });
      else {
        console.error(`Load agent on port ${agent.port} (TLS). It sends HTTP requests only, for whoever has this pairing code:`);
        console.log(agent.code);
        console.error(dim(`On the controller: testpion load <url> --agent <this machine>:${agent.port}=<code>   (Ctrl+C ends the agent)`));
      }
      process.once('SIGINT', finished);
      process.once('SIGTERM', finished);
      await over;
      await agent.close();
      // (the connections to the server under test are kept alive for a while: the agent is over now)
      finishOutput(EXIT.SUCCESS);
      process.exit(0);
    });
  program
    .command('report')
    .description('generate reports from a results.jsonl file')
    .argument('<results>', 'results.jsonl')
    .addOption(new Option('-f, --format <formats...>').default(['html', 'junit', 'markdown', 'json']))
    .option('-o, --out <dir>', 'output directory')
    .action(async (file: string, o) => {
      const summaryPath = join(dirname(file), 'summary.json');
      if (!existsSync(summaryPath)) throw new CliError(`summary.json not found next to ${file}`, EXIT.CONFIG_ERROR);
      const summary = JSON.parse(readFileSync(summaryPath, 'utf8'));
      const out = await writeReports(o.out ?? dirname(file), summary, () => readResults(file), o.format);
      respond(out, () => {
        for (const [f, p] of Object.entries(out)) console.log(`${f}: ${p}`);
      });
    });
}

interface SavedLoadTest {
  kind: 'http' | 'llm' | 'collection' | 'grpc' | 'flow';
  testFile?: string;
  /** Several scenarios: the flows beside testFile, the weight of testFile itself, and how they run. */
  scenarios?: Array<{ file: string; weight?: number | string }>;
  scenarioWeight?: number | string;
  scenarioOrder?: string;
  freshUsers?: boolean;
  sourceAddresses?: string;
  metricsOut?: string;
  metricsAuth?: string;
  serverMetrics?: string;
  serverMetricNames?: string;
  grpcTarget?: string;
  grpcMethod?: string;
  collectionId?: string;
  folderId?: string;
  warmUp?: boolean;
  scripts?: boolean;
  thresholds?: string;
  method?: string;
  url?: string;
  headers?: Array<{ key: string; value: string; enabled?: boolean }>;
  body?: string;
  vus?: number;
  duration?: number;
  rampUp?: number;
  rampDown?: number;
  rps?: string | number;
  think?: string | number;
  shape?: string;
  stages?: string;
  loadModel?: string;
  maxUsers?: string | number;
  pacing?: string | number;
  iterations?: string | number;
  onError?: string;
  abortOnFail?: boolean;
  /** The data feed: a dataset of the workspace by name, and its choices. */
  feed?: string;
  feedQuery?: string;
  feedPer?: string;
  feedOrder?: string;
  feedEnd?: string;
  apdex?: number | string;
  sampleEvery?: number | string;
  /** Flows (files of tests/) that run once before and once after the load. */
  setup?: string;
  teardown?: string;
}

/**
 * `testpion load --saved <name>`: fill the options from a load test saved in the app (library/load-tests.json).
 * Options typed on the command line win; remote hosts still need --allow-remote here.
 */
async function applySavedLoadTest(o: Record<string, unknown>, cmd: Command, url: string | undefined): Promise<string | undefined> {
  const { item, names } = await withWorkspace(o.workspace as string | undefined, (store) => {
    const items = store.getLibrary<SavedLoadTest>('load-tests').items;
    const ref = String(o.saved).toLowerCase();
    return { items, names: items.map((i) => i.name), item: items.find((i) => i.id === o.saved) ?? items.find((i) => i.name.toLowerCase() === ref) };
  });
  if (item) {
    // remembered for the load history
    o._savedId = item.id;
    o._savedName = item.name;
  }
  if (!item) throw new CliError(`No saved load test "${String(o.saved)}". Saved: ${names.join(', ') || 'none (save one in the app: Load ▸ Save)'}`, EXIT.CONFIG_ERROR);
  const d = item.data;
  const fromCli = (k: string) => cmd.getOptionValueSource(k) === 'cli';
  const setIfUnset = (k: string, v: unknown) => {
    if (v !== undefined && v !== '' && !fromCli(k)) o[k] = String(v);
  };
  if (!fromCli('sourceAddress') && typeof d.sourceAddresses === 'string' && d.sourceAddresses.trim()) o.sourceAddress = parseSourceAddresses(d.sourceAddresses);
  if (d.kind === 'llm') throw new CliError(`"${item.name}" load-tests an LLM provider, which runs in the app only`, EXIT.CONFIG_ERROR);
  if ((d.kind as string) === 'accessLog') throw new CliError(`"${item.name}" replays an access log: run it in the app, or give the log here with --access-log <file> --base-url <url>`, EXIT.CONFIG_ERROR);
  if (d.kind === 'collection') {
    if (!fromCli('collection')) o.collection = d.collectionId;
    if (!fromCli('folder') && d.folderId) o.folder = [d.folderId];
    if (!fromCli('warmUp') && d.warmUp) o.warmUp = true;
    if (!fromCli('scripts') && d.scripts) o.scripts = true;
  } else if (d.kind === 'flow') {
    const more = (d.scenarios ?? []).filter((s) => s.file);
    if (!fromCli('testFile') && !fromCli('scenario')) {
      if (more.length) o.scenario = [`${d.testFile}:${Number(d.scenarioWeight) > 0 ? Number(d.scenarioWeight) : 1}`, ...more.map((s) => `${s.file}:${Number(s.weight) > 0 ? Number(s.weight) : 1}`)];
      else o.testFile = d.testFile;
      if (!d.testFile) throw new CliError(`"${item.name}" names no test file (it was saved by an older version): open it in the app and save it again, or give --test-file`, EXIT.CONFIG_ERROR);
    }
    setIfUnset('scenarioOrder', d.scenarioOrder);
    if (!fromCli('freshUsers') && d.freshUsers) o.freshUsers = true;
  } else if (d.kind === 'grpc') {
    url = url ?? d.grpcTarget;
    if (!fromCli('grpc')) o.grpc = d.grpcMethod;
    setIfUnset('data', d.body);
  } else {
    url = url ?? d.url;
    setIfUnset('method', d.method);
    setIfUnset('data', d.body);
  }
  if (!fromCli('header') && d.headers?.length && d.kind !== 'collection') o.header = d.headers.filter((h) => h.enabled !== false && h.key).map((h) => `${h.key}: ${h.value}`);
  setIfUnset('vus', d.vus);
  setIfUnset('duration', d.duration);
  setIfUnset('rampUp', d.rampUp);
  setIfUnset('rampDown', d.rampDown);
  setIfUnset('rps', d.rps);
  setIfUnset('think', d.think);
  // the saved shape: stages as text (or a preset by name), and what reads them
  if (d.shape === 'stages') setIfUnset('stages', d.stages);
  else if (d.shape && d.shape !== 'classic') setIfUnset('shape', d.shape);
  if (!fromCli('arrivals') && d.loadModel === 'arrivals') o.arrivals = true;
  setIfUnset('maxUsers', d.maxUsers);
  setIfUnset('pacing', d.pacing);
  setIfUnset('iterations', d.iterations);
  setIfUnset('onError', d.onError);
  if (!fromCli('abortOnFail') && d.abortOnFail) o.abortOnFail = true;
  // a data feed is for a URL, a collection or a flow (the app does not send one for the others), and a row for each user has no end
  if (d.kind !== 'grpc') for (const k of ['feed', 'feedQuery', 'feedPer', 'feedOrder'] as const) setIfUnset(k, d[k]);
  if (d.kind !== 'grpc' && d.feedPer !== 'user') setIfUnset('feedEnd', d.feedEnd);
  for (const k of ['setup', 'teardown', 'metricsOut', 'serverMetrics'] as const) setIfUnset(k, d[k]);
  if (!fromCli('metricsHeader') && d.metricsAuth?.trim()) o._savedMetricsAuth = d.metricsAuth.trim();
  if (!fromCli('serverMetric') && d.serverMetricNames?.trim()) o.serverMetric = d.serverMetricNames.split(/[\n,]/).map((m) => m.trim()).filter(Boolean);
  if (Number(d.apdex) > 0) setIfUnset('apdex', String(d.apdex));
  if (Number(d.sampleEvery) > 0) setIfUnset('sampleEvery', String(d.sampleEvery));
  if (!fromCli('threshold') && d.thresholds?.trim()) o.threshold = d.thresholds.split(/[,\n]/).map((r) => r.trim()).filter(Boolean);
  console.log(dim(`Saved load test "${item.name}"`));
  return url;
}

/** `--from`: the results a test wrote with `--json`, printed and checked again, and as a report. */
function loadFromResults(file: string, o: Record<string, unknown>): number {
  const rules = (o.threshold as string[] | undefined) ?? [];
  let saved: LoadSnapshot & { environment?: string | null; startedAt?: string; source?: string; thresholds?: Array<{ expr: string }> };
  try {
    rules.forEach(parseThreshold);
    saved = JSON.parse(readFileSync(resolve(file), 'utf8'));
    if (typeof saved?.requests !== 'number' || !saved.latency || !Array.isArray(saved.series)) throw new Error('it has no requests, latency and series');
  } catch (e) {
    throw new CliError(`${file} is not the results of a load test (write them with testpion load … --json <file>): ${(e as Error).message}`, EXIT.CONFIG_ERROR);
  }
  // the rules given now, or the ones the test was run with
  const exprs = rules.length ? rules : (saved.thresholds ?? []).map((t) => t.expr);
  const checked = exprs.length ? evaluateThresholds(exprs, saved) : undefined;
  printLoad(saved);
  if (checked) {
    console.log(bold('\nThresholds'));
    for (const t of checked) console.log(`  ${t.passed ? green('✓') : red('✗')} ${t.expr} ${dim(`(actual ${t.actual ?? 'n/a'}${t.percent ? '%' : ''})`)}`);
  }
  if (machine()) printJson({ ...saved, ...(checked ? { thresholds: checked } : {}) });
  if (o.report) writeFileSync(String(o.report), loadReportHtml({ title: `Load test ${basename(file)}`, snapshot: saved, target: saved.source, environment: saved.environment ?? undefined, startedAt: saved.startedAt, thresholds: checked, generatedAt: new Date().toISOString() }));
  return checked?.some((t) => !t.passed) ? EXIT.TEST_FAILURE : EXIT.SUCCESS;
}

/** `--jtl`: a JMeter results file as a finished load test (printed, checked, and with a workspace kept in the history). */
async function loadFromJtl(file: string, o: Record<string, unknown>): Promise<number> {
  const rules = (o.threshold as string[] | undefined) ?? [];
  try {
    rules.forEach(parseThreshold);
    const path = resolve(file);
    const apdexMs = Number(o.apdex) > 0 ? Number(o.apdex) : undefined;
    const r = o.workspace ? await withWorkspace(o.workspace as string, (store) => importJtl(store, path, { thresholds: rules, apdexMs })) : await readJtl(path, { apdexMs });
    const checked = rules.length ? evaluateThresholds(rules, r.snapshot) : undefined;
    console.log(dim(`${file}: ${r.samples.toLocaleString('en-US')} samples from ${r.startedAt}${r.threads ? `, up to ${r.threads} threads` : ''}${o.workspace ? ' (kept in the load history)' : ''}`));
    printLoad(r.snapshot);
    if (checked) {
      console.log(bold('\nThresholds'));
      for (const t of checked) console.log(`  ${t.passed ? green('✓') : red('✗')} ${t.expr} ${dim(`(actual ${t.actual ?? 'n/a'}${t.percent ? '%' : ''})`)}`);
    }
    if (o.report) writeFileSync(String(o.report), loadReportHtml({ title: `JMeter results ${basename(path)}`, snapshot: r.snapshot, target: file, startedAt: r.startedAt, thresholds: checked, config: [['Samples', r.samples], ['Threads', r.threads || '']], generatedAt: new Date().toISOString() }));
    const results = { source: file, startedAt: r.startedAt, ...r.snapshot, ...(checked ? { thresholds: checked } : {}) };
    if (typeof o.json === 'string') writeFileSync(o.json, JSON.stringify(results, null, 2));
    if (machine()) printJson(results);
    return checked?.some((t) => !t.passed) ? EXIT.TEST_FAILURE : EXIT.SUCCESS;
  } catch (e) {
    throw new CliError((e as Error).message, EXIT.CONFIG_ERROR);
  }
}

/** `--setup` / `--teardown`: run the flow once in a context of its own (the set-up's variables are answered, and given to the tear-down). */
async function runCliHook(what: 'setup' | 'teardown', file: string, o: Record<string, unknown>, vars?: LoadHookVars): Promise<{ vars: LoadHookVars } | undefined> {
  const { store, ephemeral } = openWorkspace(o.workspace as string | undefined, existsSync(resolve(file)) ? dirname(resolve(file)) : undefined, new WorkspaceManager());
  try {
    const rel = testFileRef(store, file);
    const ctx = cliContext(store, o.environment as string | undefined);
    try {
      applyLoadHookVars(vars, ctx.vars);
      const said = (label: string, r: LoadHookResult) => console.log(`${label} tests/${rel}: ${r.passed ? green('passed') : red('failed')} ${dim(`(${r.steps} step${r.steps === 1 ? '' : 's'}, ${Math.round(r.durationMs)} ms)`)}${r.passed ? '' : `${r.failedStep ? ` at "${r.failedStep}"` : ''}${r.error ? `: ${r.error}` : ''}`}`);
      if (what === 'teardown') return void said('Tear-down', await runLoadTeardown({ file: rel, testsDir: store.path('tests'), services: ctx.services }));
      try {
        const r = await runLoadSetup({ file: rel, testsDir: store.path('tests'), services: ctx.services });
        said('Set-up', r.result);
        return { vars: r.vars };
      } catch (e) {
        throw new CliError((e as Error).message, EXIT.CONFIG_ERROR);
      }
    } finally {
      await ctx.dispose();
    }
  } finally {
    store.close();
    if (ephemeral) removeScratchDir(ephemeral);
  }
}

/** `--feed`: the rows of a file, or of a dataset of the workspace by its name, and the checked choices. */
async function readCliFeed(o: Record<string, unknown>, flow: boolean) {
  if (o.grpc) throw new CliError('A data feed is for a URL, a collection or a flow, not for --grpc', EXIT.CONFIG_ERROR);
  const name = String(o.feed);
  try {
    const choices = loadFeed({ per: o.feedPer as string | undefined, order: o.feedOrder as string | undefined, atEnd: o.feedEnd as string | undefined });
    const path = existsSync(resolve(name)) ? resolve(name) : await withWorkspace(o.workspace as string | undefined, (store) => workspaceDatasetFile(store, name).file);
    const max = flow ? FEED_MAX_FLOW_ROWS : FEED_MAX_ROWS;
    const { rows, truncated } = await readFeedRows({ path, query: o.feedQuery as string | undefined }, max);
    if (truncated) console.log(yellow(`The feed has more than ${max.toLocaleString('en-US')} rows: the first ${max.toLocaleString('en-US')} are used`));
    console.log(dim(`Data feed ${name}, ${describeFeed(choices, rows.length)}`));
    return { rows, choices };
  } catch (e) {
    throw e instanceof CliError ? e : new CliError((e as Error).message, EXIT.CONFIG_ERROR);
  }
}

/** A flow as a load target: the file inside tests/, and the engine context its runs use (closed after the test). */
/** `--collection … --scripts`: the collection as a scenario whose scripts run for every user; the workspace stays open while it runs. */
async function openCollectionScripts(name: string, folder: string[] | undefined, workspace: string | undefined, environment: string | undefined, hookVars?: LoadHookVars) {
  const { store, ephemeral } = openWorkspace(workspace, undefined, new WorkspaceManager());
  const close = () => {
    store.close();
    if (ephemeral) removeScratchDir(ephemeral);
  };
  try {
    const col = requireCollection(store, name, { loadable: true });
    const ctx = cliContext(store, environment);
    applyLoadHookVars(hookVars, ctx.vars);
    const flow = collectionScriptScenario({ collection: col, selection: resolveSelection(col, folder), services: ctx.services });
    console.log(dim(`${flow.steps.length} requests per pass, with their scripts: ${flow.steps.join(' → ')}`));
    return { target: { kind: 'flow', file: `collection:${col.name}`, name: col.name } as LoadTarget, isProduction: !!ctx.environment?.isProduction, services: ctx.services, flow, dispose: async () => (await ctx.dispose(), close()) };
  } catch (e) {
    close();
    throw e;
  }
}

async function openFlowLoad(file: string, workspace: string | undefined, environment: string | undefined, hookVars?: LoadHookVars, scenarios: LoadScenarioRef[] = [], order: ScenarioOrder = 'together') {
  const { store, ephemeral } = openWorkspace(workspace, existsSync(resolve(file)) ? dirname(resolve(file)) : undefined, new WorkspaceManager());
  try {
    const rel = testFileRef(store, file);
    const abs = store.safePath(rel, store.path('tests'));
    if (!existsSync(abs)) throw new CliError(`No such test file in tests/: ${file}`, EXIT.CONFIG_ERROR);
    const ctx = cliContext(store, environment);
    applyLoadHookVars(hookVars, ctx.vars);
    // several scenarios: every file is in tests/
    const parts = scenarios.map((s) => {
      const r = testFileRef(store, s.file);
      if (!existsSync(store.safePath(r, store.path('tests')))) throw new CliError(`No such test file in tests/: ${s.file}`, EXIT.CONFIG_ERROR);
      return { ...s, file: r };
    });
    console.log(dim(parts.length ? (order === 'sequence' ? `${parts.length} scenarios, one after the other: ${parts.map((p) => `tests/${p.file}`).join(', ')}` : `Each virtual user runs one of ${parts.length} scenarios again and again: ${parts.map((p) => `tests/${p.file}${p.weight ? ` (weight ${p.weight})` : ''}`).join(', ')}`) : `Each virtual user runs tests/${rel} again and again`));
    return {
      target: { kind: 'flow', file: rel, ...(parts.length ? { scenarios: parts, order } : {}) } as LoadTarget,
      isProduction: !!ctx.environment?.isProduction,
      services: ctx.services,
      testsDir: store.path('tests'),
      dispose: async () => {
        await ctx.dispose();
        store.close();
        if (ephemeral) removeScratchDir(ephemeral);
      },
    };
  } catch (e) {
    store.close();
    if (ephemeral) removeScratchDir(ephemeral);
    throw e;
  }
}
