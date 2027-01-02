/**
 * `testpion flow from-har <file.har>` and `testpion flow from-history [id...]`: recorded traffic (a HAR file, or requests
 * of the History) as a flow file whose steps pass values along. `testpion flow record-browser <url>`: what a person does
 * in a browser window as a flow with a browser step.
 */
import { existsSync, readFileSync } from 'node:fs';
import { basename, extname } from 'node:path';
import type { Command } from 'commander';
import { ApsError, flowFromExchanges, flowFromHar, flowWithThinkTimes, harFlowWithThinkTimes, historyExchanges, type FlowFromExchangesOptions, type FlowFromExchangesResult, type WorkspaceStore, parseDurationSec, isSecretRef, recordBrowser, recordedFlowPath, Redactor, requireEnvironment, secretKeys, workspaceSecrets } from '@testpion/core';
import { cliSecrets, dim, green, printJson, withWorkspace, yellow, WORKSPACE_OPTION, groupOptions, subcommand } from '../shared.js';

export function registerFlowFromHarCommand(program: Command): void {
  const flow = subcommand(program, 'flow');
  if (!flow) return;
  const har = flow
    .command('from-har')
    .description(
      'make a flow file from recorded traffic (a HAR file: the HTTP Debugger, a browser, Fiddler …): steps in the order the requests were made, each origin as {{baseUrl}}, values that came from an earlier response (tokens, ids, cursors) extracted and passed as {{variables}} with dependsOn, the recorded status checked; static assets, preflights and analytics left out; secrets (Authorization, cookies, API keys, passwords) become variables to set in an environment, never written',
    )
    .argument('<file>', 'the HAR file');
  flowOptions(har, "the HAR file's name").action(async (file: string, o: FlowFromOptions) => {
    if (!existsSync(file)) throw new ApsError('ValidationError', `No file ${file}`);
    const text = readFileSync(file, 'utf8');
    return writeFlow(groupOptions(flow, o), o, {
      name: basename(file, extname(file)),
      from: basename(file),
      make: (_store, think) => ({ notes: [], flow: (opts) => (think ? harFlowWithThinkTimes : flowFromHar)(text, opts) }),
    });
  });
  const page = flow
    .command('record-browser')
    .description(
      'make a flow file from what you do in a browser: a window of the installed Chrome or Edge opens on the address with a profile of its own, and each click, typed value and choice becomes an action of a browser step; select a text of the page to check that it is there; close the window or press Ctrl+C to finish. What is typed into password fields becomes a variable to set, never written',
    )
    .argument('<url>', 'the address to start at')
    .option('-o, --out <file>', 'the flow file to write, inside tests/ (default: tests/recorded/<name>.yaml)')
    .option('--name <name>', "the flow's name (default: browser-<date>)")
    .option('--dry-run', 'print the flow without writing it')
    .option(...WORKSPACE_OPTION)
    .option('--json', 'print { file, actions, secrets, notes, text } as JSON');
  page.action(async (url: string, o: RecordBrowserOptions) => recordBrowserFlow(url, groupOptions(flow, o), o));
  const history = flow
    .command('from-history')
    .description('make a flow file from requests you sent (the History), in the order they were sent, with the values one answer gives to a later request passed along. A flow on a schedule is a monitor: testpion monitor add --test <file>')
    .argument('[id...]', 'the History entries, by id (testpion history list)')
    .option('-n, --last <n>', 'instead of ids: the last n HTTP and GraphQL requests')
    .option('-q, --query <text>', 'with --last: only entries matching this text (name, URL, method, status)');
  flowOptions(history, 'recorded-<date>').action(async (ids: string[], o: FlowFromOptions & { last?: string; query?: string }) => {
    const last = o.last === undefined ? undefined : Number(o.last);
    if (last !== undefined && (!Number.isInteger(last) || last < 1 || last > 500)) throw new ApsError('ValidationError', `--last is a whole number from 1 to 500, not ${o.last}`);
    if (ids.length ? last !== undefined : last === undefined) throw new ApsError('ValidationError', ids.length ? 'Give the entries by id or --last, not both' : 'Say which entries: their ids (testpion history list), or --last <n>');
    if (o.query && last === undefined) throw new ApsError('ValidationError', '--query goes with --last');
    return writeFlow(groupOptions(flow, o), o, {
      name: `recorded-${new Date().toISOString().slice(0, 16).replace(/[T:]/g, '-')}`,
      from: 'the History',
      make: (store, think) => {
        const { exchanges, notes } = historyExchanges(store, last === undefined ? ids : lastRequests(store, last, o.query));
        return { notes, flow: (opts) => (think ? flowWithThinkTimes : flowFromExchanges)(exchanges, opts) };
      },
    });
  });
}

/** The file a flow goes to: --out, else tests/recorded/<name>.yaml under a name that is free. */
function flowPath(store: WorkspaceStore, out: string | undefined, name: string): string {
  let path = out ? out.replace(/\\/g, '/').replace(/^(\.\/)?tests\//, '') : recordedFlowPath(name);
  if (!/\.ya?ml$/i.test(path)) throw new ApsError('ValidationError', '--out is a .yaml file inside tests/ (e.g. tests/recorded/checkout.yaml)');
  if (!out) for (let i = 2; existsSync(store.safePath(path, store.path('tests'))); i++) path = recordedFlowPath(name).replace(/\.yaml$/, `-${i}.yaml`);
  return path;
}

interface RecordBrowserOptions {
  out?: string;
  name?: string;
  dryRun?: boolean;
  workspace?: string;
  json?: boolean;
}

/** Open the browser, wait until its window is closed (or Ctrl+C), and write the flow. */
async function recordBrowserFlow(url: string, workspace: string | undefined, o: RecordBrowserOptions): Promise<void> {
  return withWorkspace(workspace, async (store) => {
    const name = o.name?.trim() || `browser-${new Date().toISOString().slice(0, 16).replace(/[T:]/g, '-')}`;
    // (asked before the recording: a wrong --out must not cost what was recorded)
    const path = flowPath(store, o.out, name);
    let shown = 0;
    const rec = await recordBrowser({
      url,
      name,
      redactor: new Redactor(),
      // a line is said once the next action begins: until then it may still be typed into
      onChange: (lines) => {
        for (; shown < lines.length - 1; shown++) console.error(dim(`  ${lines[shown]}`));
      },
    });
    console.error(`Recording. Do it in the browser window, then close the window (or press Ctrl+C here). Select a text of the page to check that it is there.`);
    const interrupted = new Promise<void>((resolve) => process.once('SIGINT', () => resolve()));
    await Promise.race([rec.closed, interrupted]);
    const r = await rec.stop();
    if (!o.dryRun) store.writeTestFile(path, r.text);
    if (o.json) return printJson({ file: `tests/${path}`, written: !o.dryRun, ...r });
    if (o.dryRun) return void process.stdout.write(r.text);
    console.log(`${green('wrote')} tests/${path}  ${dim(`(${r.actions.length} ${r.actions.length === 1 ? 'action' : 'actions'})`)}`);
    for (const a of r.actions) console.log(dim(`  ${a}`));
    for (const n of r.notes) console.error(yellow(`  ${n}`));
  });
}

/** The newest `n` HTTP and GraphQL requests of the History, by id. */
function lastRequests(store: WorkspaceStore, n: number, query?: string): string[] {
  const found = (['http', 'graphql'] as const).flatMap((kind) => store.meta.listHistory({ kind, query, brief: true, limit: n }).items);
  if (!found.length) throw new ApsError('ValidationError', query ? `No HTTP or GraphQL request in the History matches "${query}"` : 'No HTTP or GraphQL request in the History yet');
  return found
    .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))
    .slice(0, n)
    .map((h) => h.id);
}

interface FlowFromOptions {
  out?: string;
  name?: string;
  environment?: string;
  keepNoise?: boolean;
  noiseHost?: string[];
  dryRun?: boolean;
  workspace?: string;
  json?: boolean;
  thinkTimes?: boolean;
  gap?: string;
  maxThink?: string;
}

/** Where a flow is made from: its default name, what the file says it came from, and how it is made. */
interface FlowSource {
  name: string;
  from: string;
  make(store: WorkspaceStore, think: boolean): { notes: string[]; flow(opts: FlowFromExchangesOptions & { gapMs?: number; maxThinkMs?: number }): FlowFromExchangesResult };
}

/** The options both commands have. */
const flowOptions = (command: Command, defaultName: string): Command =>
  command
    .option('-o, --out <file>', 'the flow file to write, inside tests/ (default: tests/recorded/<name>.yaml)')
    .option('--name <name>', `the flow's name (default: ${defaultName})`)
    .option('-e, --environment <name>', 'use the variables of this environment that hold an origin or a secret that was sent')
    .option('--keep-noise', 'keep static assets, preflights and analytics requests')
    .option('--noise-host <host...>', 'more hosts to leave out as telemetry')
    .option('--think-times', 'keep how the site was used: the steps in transactions (load: { transaction }, one per page opened and per call made after a pause) and the recorded pause before each as a delay step')
    .option('--gap <duration>', 'with --think-times: a call after a pause longer than this starts a new transaction (default 1s; 500ms, 2s)')
    .option('--max-think <duration>', 'with --think-times: the longest pause kept (default 30s)')
    .option('--dry-run', 'print the flow without writing it')
    .option(...WORKSPACE_OPTION)
    .option('--json', 'print { file, steps, links, variables, secrets, dropped, notes, text } as JSON, with --think-times also transactions and delays (for scripts and AI agents)');

/** Make the flow and write it (or print it, with --dry-run). */
async function writeFlow(workspace: string | undefined, o: FlowFromOptions, source: FlowSource): Promise<void> {
  if ((o.gap !== undefined || o.maxThink !== undefined) && !o.thinkTimes) throw new ApsError('ValidationError', '--gap and --max-think go with --think-times');
  // a duration: 1s, 500ms, 2m (a bare number is seconds)
  const ms = (v: string | undefined) => (v === undefined ? undefined : Math.round(parseDurationSec(v) * 1000));
  const think = o.thinkTimes ? { ...(o.gap !== undefined ? { gapMs: ms(o.gap) } : {}), ...(o.maxThink !== undefined ? { maxThinkMs: ms(o.maxThink) } : {}) } : undefined;
  return withWorkspace(workspace, (store) => {
    const name = o.name?.trim() || source.name;
    const env = o.environment ? requireEnvironment(store, o.environment) : undefined;
    const secrets = workspaceSecrets(cliSecrets(), store);
    const made = source.make(store, !!think);
    const r = made.flow({
      ...think,
      name,
      source: source.from,
      redactor: new Redactor(),
      keepNoise: o.keepNoise,
      extraNoiseHosts: o.noiseHost,
      environment: env && {
        name: env.name,
        variables: env.variables
          .filter((v) => !isSecretRef(v.value))
          .map((v) => ({ key: v.key, enabled: v.enabled, value: v.secret ? (secrets.get(secretKeys.envVar(env.id, v.key)) ?? '') : v.value })),
      },
    });
    r.notes.unshift(...made.notes);
    const path = flowPath(store, o.out, name);
    if (!o.dryRun) store.writeTestFile(path, r.text);
    if (o.json) return printJson({ file: `tests/${path}`, written: !o.dryRun, ...r });
    if (o.dryRun) return void process.stdout.write(r.text);
    console.log(
      `${green('wrote')} tests/${path}  ${dim(`(${r.steps.length} steps, ${r.links.length} values passed between them${r.dropped.length ? `, ${r.dropped.length} exchanges left out` : ''})`)}`,
    );
    for (const l of r.links) console.log(dim(`  ${l.source === 'cookie jar' ? l.variable : `{{${l.variable}}}`} from step ${l.fromIndex} (${l.source}) → ${l.target} in step ${l.toIndex}`));
    if ('transactions' in r) for (const t of (r as ReturnType<typeof harFlowWithThinkTimes>).transactions) console.log(dim(`  transaction ${t.name}: ${t.steps.length} ${t.steps.length === 1 ? 'step' : 'steps'}${t.thinkMs ? `, after a pause of ${t.thinkMs / 1000} s` : ''}`));
    for (const n of r.notes) console.error(yellow(`  ${n}`));
  });
}
