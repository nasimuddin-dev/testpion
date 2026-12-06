/**
 * Two more things `testpion load` does (run.ts calls these):
 *
 *  - `--access-log <file> --base-url <url>`: replay a server access log at the pace its requests arrived (core
 *    load/access-log.ts): the arrivals model with the recorded rate, the requests as a data feed.
 *  - `--export-jmx <file.jmx>`: write the load test as an Apache JMeter plan instead of running it (core
 *    load/jmx-export.ts), from the requests as written (their {{variables}} stay variables).
 */
import { createReadStream, existsSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { createGunzip } from 'node:zlib';
import type { Command } from 'commander';
import {
  accessLogToPlan,
  collectionRequests,
  formatStages,
  isSecretRef,
  jmxPlanOf,
  jmxStepsOfTests,
  loadFeed,
  loadFlowSteps,
  loadPlanToJmx,
  parseAccessLogLines,
  testFileRef,
  type AccessLogPlan,
  type HttpRequestSpec,
  type JmxLoad,
  type JmxPlan,
  type JmxScenario,
  type LoadScenarioRef,
  type LoadTestConfig,
  type TestCase,
} from '@testpion/core';
import { EXIT, CliError, bold, cliContext, dim, green, printJson, requireCollection, withWorkspace, yellow } from '../shared.js';
import { resolveSelection } from '../run.js';

type Options = Record<string, unknown>;
const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : typeof v === 'string' && v ? [v] : []);

/** The options of both, on the `load` command. */
export function addLoadExtraOptions(load: Command): Command {
  return load
    .option(
      '--access-log <file>',
      'replay a server access log (Apache or nginx common/combined, JSON lines, AWS load balancer, W3C; .gz too) at the pace its requests arrived; needs --base-url. GET and HEAD only unless --allow-writes',
    )
    .option('--base-url <url>', 'with --access-log: where the requests are sent (http://localhost:8080, or a {{variable}})')
    .option('--speed <n>', 'with --access-log: 2 replays twice as fast, 0.5 at half the speed (default 1)')
    .option('--max-requests <n>', 'with --access-log: the most requests replayed, the first ones in time (default 10000)')
    .option('--replay-method <method...>', 'with --access-log: the methods replayed (default GET HEAD); any other needs --allow-writes')
    .option('--allow-writes', 'with --access-log: replay POST, PUT, PATCH and DELETE too (without bodies: a log has none); only against a test system')
    .option('--include <pattern...>', 'with --access-log: only these paths ("/api/**": * is anything but a slash, ** anything; no * is that path and all below it)')
    .option('--exclude <pattern...>', 'with --access-log: leave these paths out')
    .option('--keep-static', 'with --access-log: replay images, styles, scripts and fonts too')
    .option('--dry-run', 'with --access-log: read the log and print what would be replayed (requests, rate, paths, what is left out) without sending anything; --json <file> (or -) writes it as JSON')
    .option(
      '--export-jmx <file.jmx>',
      'write the load test (a URL, --collection, --test-file or --saved, with its users, times, rate and think time) as an Apache JMeter test plan instead of running it; prints what could not be carried',
    )
    .option('--include-secrets', 'with --export-jmx: write literal credentials as they are (default: each becomes a variable to set with jmeter -Jname=…)')
    .option('--force', 'with --export-jmx: write over an existing file');
}

/** An option that only means something with another one. */
export function checkLoadExtraOptions(o: Options): void {
  const alone = (flags: Array<[string, string]>, needs: string, given: unknown) => {
    if (given) return;
    const used = flags.filter(([key]) => o[key] !== undefined && o[key] !== false).map(([, flag]) => flag);
    if (used.length) throw new CliError(`${used.join(', ')} ${used.length === 1 ? 'goes' : 'go'} with ${needs}`, EXIT.CONFIG_ERROR);
  };
  alone(
    [
      ['baseUrl', '--base-url'],
      ['speed', '--speed'],
      ['maxRequests', '--max-requests'],
      ['replayMethod', '--replay-method'],
      ['allowWrites', '--allow-writes'],
      ['include', '--include'],
      ['exclude', '--exclude'],
      ['keepStatic', '--keep-static'],
      ['dryRun', '--dry-run'],
    ],
    '--access-log <file>',
    o.accessLog,
  );
  alone(
    [
      ['includeSecrets', '--include-secrets'],
      ['force', '--force'],
    ],
    '--export-jmx <file.jmx>',
    o.exportJmx,
  );
}

export interface AccessLogReplay {
  plan: AccessLogPlan;
  /** The request the feed's rows fill in: `{{method}} <base>{{path}}`. */
  request: HttpRequestSpec;
  /** What the results and the history call the test. */
  label: string;
}

/** `--access-log`: the log read and planned. With `--dry-run` the plan is printed and nothing is returned. */
export async function accessLogReplay(o: Options, url: string | undefined): Promise<AccessLogReplay | undefined> {
  const file = String(o.accessLog);
  const clash = [
    url ? 'a URL' : '',
    o.collection ? '--collection' : '',
    o.testFile ? '--test-file' : '',
    list(o.scenario).length ? '--scenario' : '',
    o.saved ? '--saved' : '',
    o.grpc ? '--grpc' : '',
    o.feed ? '--feed' : '',
    o.stages ? '--stages' : '',
    o.shape ? '--shape' : '',
    o.arrivals ? '--arrivals' : '',
    o.rps ? '--rps' : '',
    o.exportJmx ? '--export-jmx' : '',
  ].filter(Boolean);
  if (clash.length) throw new CliError(`--access-log is the target and the shape of the test (the log says what is sent and when): leave out ${clash.join(', ')}`, EXIT.CONFIG_ERROR);
  if (typeof o.baseUrl !== 'string' || !o.baseUrl.trim())
    throw new CliError('--access-log needs --base-url <url>: where the requests of the log are sent (for example http://localhost:8080)', EXIT.CONFIG_ERROR);
  if (!existsSync(resolve(file))) throw new CliError(`No such access log: ${file}`, EXIT.CONFIG_ERROR);
  const number = (key: string, flag: string): number | undefined => {
    if (o[key] === undefined) return undefined;
    const n = Number(o[key]);
    if (!(n > 0)) throw new CliError(`${flag} is a number above 0, not ${String(o[key])}`, EXIT.CONFIG_ERROR);
    return n;
  };
  const speed = number('speed', '--speed');
  const maxRequests = number('maxRequests', '--max-requests');
  // the file is read line by line (a log can be far larger than what fits in memory twice)
  const raw = createReadStream(resolve(file));
  const input = /\.gz$/i.test(file) ? raw.pipe(createGunzip()) : raw;
  let log: Awaited<ReturnType<typeof parseAccessLogLines>>;
  let plan: AccessLogPlan;
  try {
    log = await parseAccessLogLines(createInterface({ input, crlfDelay: Infinity }));
    if (!log.entries.length)
      throw new CliError(
        `${file} has no line of an access log${log.skipped[0] ? ` (line ${log.skipped[0].line}: ${log.skipped[0].reason})` : ''}. Read are Apache and nginx common and combined logs, JSON lines, AWS load balancer logs and W3C logs with a #Fields: line`,
        EXIT.CONFIG_ERROR,
      );
    const methods = list(o.replayMethod)
      .flatMap((m) => m.split(','))
      .map((m) => m.trim())
      .filter(Boolean);
    plan = accessLogToPlan(log.entries, {
      baseUrl: o.baseUrl,
      ...(speed ? { speed } : {}),
      ...(maxRequests ? { maxRequests: Math.min(10_000, Math.floor(maxRequests)) } : {}),
      ...(methods.length ? { methods } : {}),
      allowWrites: !!o.allowWrites,
      ...(list(o.include).length ? { include: list(o.include) } : {}),
      ...(list(o.exclude).length ? { exclude: list(o.exclude) } : {}),
      dropStatic: !o.keepStatic,
    });
  } catch (e) {
    if (e instanceof CliError) throw e;
    const hint = (e as { suggestions?: string[] }).suggestions?.[0];
    throw Object.assign(new CliError((e as Error).message, EXIT.CONFIG_ERROR), hint ? { hint: hint.replace('allowWrites (--allow-writes)', '--allow-writes') } : {});
  } finally {
    raw.destroy();
  }
  if (maxRequests && maxRequests > 10_000) plan.notes.push('A data feed has at most 10000 rows: --max-requests above that is 10000.');
  const s = plan.summary;
  const stages = formatStages(plan.config.stages ?? []);
  const json = typeof o.json === 'string' ? o.json : undefined;
  const quiet = !!o.dryRun && json === '-';
  if (!quiet) {
    console.log(
      dim(
        `Access log ${file}: ${log.format} format, ${log.lines} lines, ${log.entries.length} requests read${log.skippedCount ? `, ${log.skippedCount} lines not read` : ''}${log.truncated ? ' (the log has more: the rest was not read)' : ''}`,
      ),
    );
    for (const k of log.skipped.slice(0, 5)) console.log(dim(`  line ${k.line}: ${k.reason}`));
    console.log(
      `${o.dryRun ? bold('Would replay') : 'Replaying'} ${s.requests} requests over ${plan.config.durationSec} s to ${String(o.baseUrl)}: at most ${s.peakRps} a second, ${s.meanRps} on average (${Object.entries(
        s.byMethod,
      )
        .map(([m, n]) => `${n} ${m}`)
        .join(', ')})`,
    );
    const left = Object.entries(s.dropped).map(([why, n]) => `${n} ${why}`);
    if (left.length) console.log(dim(`  left out: ${left.join(', ')}`));
    if (o.dryRun) {
      console.log(bold('\nPaths'));
      for (const p of s.byPath) console.log(`  ${String(p.count).padStart(7)}  ${p.path}`);
      console.log(dim(`\nStages (requests started a second): ${stages.length > 400 ? `${stages.slice(0, 400)}…` : stages}`));
    }
    for (const n of plan.notes.slice(o.dryRun ? 0 : 2)) console.error(yellow(`  ${n}`));
  }
  if (o.dryRun) {
    const result = {
      file,
      format: log.format,
      lines: log.lines,
      read: log.entries.length,
      skipped: log.skipped,
      skippedCount: log.skippedCount,
      ...(log.truncated ? { truncated: true } : {}),
      baseUrl: String(o.baseUrl),
      durationSec: plan.config.durationSec,
      stages,
      summary: s,
      notes: plan.notes,
      sent: false,
    };
    if (json === '-') printJson(result);
    else if (json) writeFileSync(json, JSON.stringify(result, null, 2));
    else console.log(dim('\nDry run: nothing was sent.'));
    return undefined;
  }
  const base = String(o.baseUrl).trim().replace(/\/+$/, '');
  const request: HttpRequestSpec = /^\{\{[^{}]+\}\}$/.test(base)
    ? plan.config.target.kind === 'http'
      ? plan.config.target.request
      : { method: '{{method}}', url: `${base}{{path}}` }
    : { method: '{{method}}', url: `${base}{{path}}` };
  return { plan, request, label: `access log ${basename(file)} → ${base}` };
}

const REPLAY_TAIL_SEC = 2;

/** What the replay sets on the test, whatever --vus and --duration say. */
export function replayOverrides(plan: AccessLogPlan): Pick<LoadTestConfig, 'model' | 'stages' | 'virtualUsers' | 'durationSec' | 'maxIterations' | 'rampUpSec' | 'rampDownSec'> {
  const c = plan.config;
  // A short tail at the last rate: an arrival that falls on the very end of the last stage is still started. It adds
  // no requests: the test ends with the last row (maxIterations, and the feed stops at its end).
  const stages = c.stages ?? [];
  const tail = { durationSec: REPLAY_TAIL_SEC, target: Math.max(1, stages[stages.length - 1]?.target ?? 1), mode: 'step' as const };
  return { model: 'arrivals', stages: [...stages, tail], virtualUsers: c.virtualUsers, durationSec: c.durationSec + REPLAY_TAIL_SEC, maxIterations: c.maxIterations, rampUpSec: 0, rampDownSec: 0 };
}

const LOAD_KEYS = [
  'virtualUsers',
  'durationSec',
  'requestsPerSecond',
  'rateStages',
  'stages',
  'model',
  'maxUsers',
  'think',
  'pacingMs',
  'iterationsPerUser',
  'maxIterations',
  'startDelaySec',
  'onError',
  'abortOn',
] as const;

/**
 * `--export-jmx`: the load test as a JMeter plan. `shape` is the plan as the options give it (users, duration, stages,
 * rate, think time …). The requests are read as they are written, so their {{variables}} become JMeter variables; the
 * environment's values that are not secrets are written as User Defined Variables.
 */
export async function exportLoadJmx(o: Options, url: string | undefined, scenarios: LoadScenarioRef[], shape: LoadTestConfig): Promise<number> {
  const out = resolve(String(o.exportJmx));
  if (!/\.jmx$/i.test(out)) throw new CliError('--export-jmx is a .jmx file (for example checkout.jmx)', EXIT.CONFIG_ERROR);
  if (existsSync(out) && !o.force) throw new CliError(`${String(o.exportJmx)} exists: give --force to write over it`, EXIT.CONFIG_ERROR);
  if (o.grpc) throw new CliError('A gRPC load test has no JMeter form: only a URL, a collection and flows are exported', EXIT.CONFIG_ERROR);
  const load: JmxLoad = { rampUpSec: Number(o.rampUp) || 0, rampDownSec: Number(o.rampDown) || 0, ...(o.freshUsers ? { freshUsers: true } : {}) };
  for (const k of LOAD_KEYS) if (shape[k] !== undefined) (load as Record<string, unknown>)[k] = shape[k];
  if (o.feed) {
    let choices: ReturnType<typeof loadFeed>;
    try {
      choices = loadFeed({ per: o.feedPer as string | undefined, order: o.feedOrder as string | undefined, atEnd: o.feedEnd as string | undefined });
    } catch (e) {
      throw new CliError((e as Error).message, EXIT.CONFIG_ERROR);
    }
    load.feed = { file: basename(String(o.feed)), ...choices };
  }
  const headers = list(o.header).map((h) => {
    const i = h.indexOf(':');
    return { key: h.slice(0, i).trim(), value: h.slice(i + 1).trim() };
  });
  const result = await withWorkspace(o.workspace as string | undefined, async (store) => {
    const ctx = cliContext(store, o.environment as string | undefined);
    try {
      // the environment's values: secrets by name only (the plan reads them from a JMeter property)
      const variables: Record<string, string> = {};
      const secretVariables: string[] = [];
      for (const v of ctx.environment?.variables ?? []) {
        if (v.enabled === false || !v.key) continue;
        if (v.secret || isSecretRef(v.value)) secretVariables.push(v.key);
        else variables[v.key] = String(v.value ?? '');
      }
      let plan: JmxPlan;
      const common = { variables, secretVariables };
      if (o.collection) {
        const col = requireCollection(store, String(o.collection), { loadable: true });
        const refs = collectionRequests(col, resolveSelection(col, o.folder as string[] | undefined));
        if (!refs.length) throw new CliError('Nothing to export: the selection has no requests', EXIT.CONFIG_ERROR);
        // each request as a step, with the headers of the folders around it (the request's own win) and the authorization it inherits
        const steps = jmxStepsOfTests(
          refs.map((ref) => {
            const name = [...ref.path, ref.name].join(' / ');
            const inherited = ref.folders.flatMap((f) => f.headers ?? []);
            const scripts = { ...(ref.node.preRequestScript ? { preRequestScript: ref.node.preRequestScript } : {}), ...(ref.node.testScript ? { testScript: ref.node.testScript } : {}) };
            if (ref.node.kind === 'graphql') {
              const g = ref.node.request;
              return {
                name,
                type: 'graphql',
                endpoint: g.endpoint,
                query: g.query,
                graphqlVariables: g.variables,
                operationName: g.operationName,
                headers: [...inherited, ...(g.headers ?? [])],
                auth: ref.auth ?? g.auth,
                ...scripts,
              } as unknown as TestCase;
            }
            const own = new Set((ref.node.request.headers ?? []).map((h) => h.key.toLowerCase()));
            return {
              name,
              type: 'http',
              request: { ...ref.node.request, headers: [...inherited.filter((h) => !own.has(h.key.toLowerCase())), ...(ref.node.request.headers ?? [])], auth: ref.auth ?? ref.node.request.auth },
              assertions: ref.node.kind === 'http' ? ref.node.assertions : undefined,
              ...scripts,
            } as unknown as TestCase;
          }),
        );
        const scenario: JmxScenario = { name: col.name, steps };
        plan = { name: String(o._savedName ?? col.name), load, scenarios: [scenario], ...common };
        if (o.scripts || o.warmUp)
          plan.scenarios[0]!.steps.push({
            unsupported: `${o.scripts ? '--scripts' : '--warm-up'}: the scripts of the collection do not run in JMeter (they are JavaScript; JMeter scripts are Groovy).`,
          });
      } else if (o.testFile) {
        const files = scenarios.length ? scenarios : [{ file: String(o.testFile) }];
        const flows = [];
        for (const s of files) {
          const rel = testFileRef(store, s.file);
          const abs = store.safePath(rel, store.path('tests'));
          if (!existsSync(abs)) throw new CliError(`No such test file in tests/: ${s.file}`, EXIT.CONFIG_ERROR);
          flows.push({ name: s.name ?? rel.replace(/^.*\//, '').replace(/\.(ya?ml|json)$/i, ''), weight: s.weight ?? 1, tests: await loadFlowSteps(abs) });
        }
        plan = jmxPlanOf(
          {
            ...shape,
            ...load,
            feed: undefined,
            target: { kind: 'flow', file: files[0]!.file, ...(scenarios.length ? { scenarios, order: o.scenarioOrder === 'sequence' ? 'sequence' : 'together' } : {}) },
          } as LoadTestConfig,
          { name: String(o._savedName ?? flows[0]!.name), flows, ...common },
        );
        plan.load = load;
      } else {
        const body = typeof o.data === 'string' && o.data ? { type: /^\s*[{[]/.test(o.data) ? ('json' as const) : ('text' as const), content: o.data } : undefined;
        const request: HttpRequestSpec = { method: String(o.method ?? 'GET'), url: url ?? '', headers, ...(body ? { body } : {}) };
        plan = jmxPlanOf({ ...shape, target: { kind: 'http', request } }, { name: String(o._savedName ?? 'Load test'), ...common });
        plan.load = load;
      }
      return loadPlanToJmx(plan, { includeSecrets: !!o.includeSecrets });
    } finally {
      await ctx.dispose();
    }
  });
  writeFileSync(out, result.xml);
  const s = result.summary;
  const json = typeof o.json === 'string' ? o.json : undefined;
  const answer = { file: out, summary: s, notes: result.notes };
  if (json === '-') printJson(answer);
  else {
    if (json) writeFileSync(json, JSON.stringify(answer, null, 2));
    console.log(
      `${green('wrote')} ${String(o.exportJmx)}  ${dim(`(${s.threadGroups} thread ${s.threadGroups === 1 ? 'group' : 'groups'}, ${s.samplers} samplers, ${s.assertions} assertions, ${s.extractors} extractors, ${s.timers} timers)`)}`,
    );
    for (const n of result.notes) console.error(yellow(`  ${n}`));
    console.log(dim('Nothing was sent. Open the file in JMeter, or run it: jmeter -n -t <file.jmx> -l results.jtl'));
  }
  return EXIT.SUCCESS;
}
