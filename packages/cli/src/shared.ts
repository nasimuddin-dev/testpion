/** Shared CLI helpers: exit codes, colours, errors, opening workspaces and collections. */
import { existsSync, mkdtempSync, readFileSync, rmdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { apdexRating } from '@testpion/shared';
import {
  bundleWsdl,
  isWsdl,
  ApsError,
  ChainSecretStore,
  EnvSecretStore,
  defaultAppDir,
  VaultSecretStore,
  keepMcpSignInsIn,
  readOnlySecrets,
  WorkspaceManager,
  WorkspaceStore,
  createEngineContext,
  environmentsOfGroup,
  isWorkspaceDir,
  formatBytes,
  importDocument,
  legacyResult,
  type ImportAnyResult,
  fetchImportText,
  readResultsFile,
  readSpecRef,
  requireCollection as findCollectionOrThrow,
  requireEnvironment as findEnvironmentOrThrow,
  type ContextOptions,
  type EngineContext,
  type Environment,
  type LoadSnapshot,
  type Collection,
  type TestResult,
  removeScratchDir,
} from '@testpion/core';
import type { Command } from 'commander';
import { noteWarning } from './output.js';
import { dryRunWorkspace } from './dry-run.js';

/** A `--group` filter that names no environment group gets a warning with the groups there are (an empty list alone reads as "nothing in that tenant"). */
export function warnUnknownGroup(store: WorkspaceStore, group: string | undefined): void {
  if (!group?.trim()) return;
  const envs = store.listEnvironments();
  if (environmentsOfGroup(envs, group).length) return;
  const w = `No environment group "${group}". Groups: ${[...new Set(envs.map((e) => e.group?.trim()).filter(Boolean))].join(', ') || 'none'}`;
  console.error(yellow(`warning: ${w}`));
  noteWarning(w);
}

/** One warning line per collection or environment whose file cannot be read (they are listed, never dropped silently). */
export function warnProblems(items: Array<{ name: string; problem?: string }>, what: 'collection' | 'environment'): void {
  for (const i of items)
    if (i.problem) {
      const w = `${what} "${i.name}" is broken and was skipped: ${i.problem}`;
      console.error(yellow(`warning: ${w}`));
      noteWarning(w);
    }
}

/** Exit codes (spec §37). */
/** The options most commands repeat, spelled once: `.option(...WORKSPACE_OPTION)`. */
export const WORKSPACE_OPTION: [string, string] = ['-w, --workspace <nameOrPath>', 'workspace name or directory (default: nearest workspace.json)'];
export const JSON_OPTION: [string, string] = ['--json', 'print as JSON'];
export const JSON_RESULT_OPTION: [string, string] = ['--json', 'print the result as JSON (for scripts and AI agents)'];

/** A command group registered earlier (`flow`, `test`) to hang more subcommands on; undefined when it is not there. */
export const subcommand = (program: Command, name: string): Command | undefined => program.commands.find((c) => c.name() === name);

/** A group reads -w and --json wherever they are written (`flow -w x report`): the workspace to open, with --json taken from the group too. */
export function groupOptions(group: Command, o: { workspace?: string; json?: boolean }): string | undefined {
  const parent = group.opts() as { workspace?: string; json?: boolean };
  o.json ||= parent.json;
  return o.workspace ?? parent.workspace;
}

/** What the log of a mock says of a request that did not wait as `Retry-After` asked. */
export const EARLY_RETRY = 'came again before Retry-After was over';
/** What is said about a request that a mock failed first (`--fail-first`) and that was not tried often enough. */
export const GAVE_UP = 'failed and did not come again until it worked';

export const EXIT = { SUCCESS: 0, TEST_FAILURE: 1, CONFIG_ERROR: 2, EXECUTION_ERROR: 3 } as const;

const tty = process.stdout.isTTY && !process.env.NO_COLOR && !process.env.CI;

export const c = (code: number) => (s: string) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);

export const green = c(32);

export const red = c(31);

export const yellow = c(33);

export const dim = c(2);

export const bold = c(1);

export const cyan = c(36);

export class CliError extends Error {
  constructor(
    message: string,
    readonly exitCode: number,
  ) {
    super(message);
  }
}

/** `--json` output goes through the one writer of the envelope (output.ts). */
export { printJson, respond } from './output.js';

/**
 * A whole number an option takes (`-c 4`, `--retries 2`, `--timeout 30000`), or undefined when it was not given. Text that is
 * not one ("abc", "30s", "1.5") is a configuration error before anything runs: as NaN it made a run wait for ever or crash.
 */
export function numberOption(value: unknown, flag: string, min = 0): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const n = typeof value === 'number' ? value : /^\s*\d+\s*$/.test(String(value)) ? Number(value) : NaN;
  if (!Number.isInteger(n) || n < min) throw new CliError(`${flag} is a whole number of ${min} or more, not "${String(value).slice(0, 40)}"`, EXIT.CONFIG_ERROR);
  return n;
}

/** The report formats a run can write, besides the console. */
export const REPORT_FORMATS = ['junit', 'json', 'html', 'markdown', 'sarif', 'ctrf', 'allure'] as const;

/**
 * The reporters of `-r`: names apart or joined by commas (`-r junit,html`, as Newman writes them), `cli` for `console`. A name
 * that is no reporter is a configuration error before the run, not a crash after it (the run was then not recorded).
 */
export function reporterNames(given: string[] | undefined): string[] {
  const names = [...new Set((given ?? []).flatMap((r) => String(r).split(',')).map((r) => r.trim().toLowerCase()).filter(Boolean).map((r) => (r === 'cli' ? 'console' : r === 'md' ? 'markdown' : r)))];
  const unknown = names.filter((r) => r !== 'console' && !(REPORT_FORMATS as readonly string[]).includes(r));
  if (unknown.length) throw new CliError(`Unknown reporter${unknown.length === 1 ? '' : 's'}: ${unknown.join(', ')}. Reporters: console, ${REPORT_FORMATS.join(', ')}`, EXIT.CONFIG_ERROR);
  return names;
}

/** `Name: value` as a header; text without a name before a colon is a configuration error (it used to be sent as a garbled header). */
export function headerOption(h: string, flag = '--header'): { key: string; value: string } {
  const i = h.indexOf(':');
  if (i < 1 || !h.slice(0, i).trim()) throw new CliError(`${flag} is "Name: value", not "${h}"`, EXIT.CONFIG_ERROR);
  return { key: h.slice(0, i).trim(), value: h.slice(i + 1).trim() };
}

/**
 * Run `stop` when the command is told to end: Ctrl+C (SIGINT), and what a CI server or `docker stop` sends (SIGTERM; SIGBREAK
 * on Windows). Without the last two a cancelled pipeline killed the run at once: no reports, no tear-down. Returns what takes
 * the handlers off again.
 */
export function onStopSignals(stop: () => void): () => void {
  const signals = ['SIGINT', 'SIGTERM', 'SIGBREAK'] as const;
  for (const s of signals) process.on(s, stop);
  return () => {
    for (const s of signals) process.off(s, stop);
  };
}

export function collectVar(v: string, prev: Record<string, string> = {}): Record<string, string> {
  const i = v.indexOf('=');
  if (i <= 0) throw new CliError(`--var expects key=value, got "${v}"`, EXIT.CONFIG_ERROR);
  return { ...prev, [v.slice(0, i)]: v.slice(i + 1) };
}

/** The nearest folder up from `start` with a TestPion workspace.json (another tool's workspace.json, e.g. Nx's, is passed by). */
export function findWorkspaceUp(start: string): string | undefined {
  let dir = resolve(start);
  for (;;) {
    if (isWorkspaceDir(dir)) return dir;
    const up = dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
}

export function openWorkspace(ref: string | undefined, hintPath: string | undefined, mgr: WorkspaceManager): { store: WorkspaceStore; ephemeral?: string } {
  if (ref) {
    const p = mgr.resolve(ref) ?? (existsSync(join(resolve(ref), 'workspace.json')) ? resolve(ref) : undefined);
    if (!p) throw new CliError(`Workspace "${ref}" not found. Known: ${mgr.list().map((w) => w.name).join(', ') || 'none'}`, EXIT.CONFIG_ERROR);
    // a dry run (dry-run.ts) works on a copy of the workspace
    return { store: WorkspaceStore.open(dryRunWorkspace(p)) };
  }
  const found = findWorkspaceUp(hintPath ?? process.cwd());
  if (found) return { store: WorkspaceStore.open(dryRunWorkspace(found)) };
  // no workspace: run in an ephemeral one (providers resolve from OPENAI_API_KEY / ANTHROPIC_API_KEY / mock)
  const tmp = mkdtempSync(join(tmpdir(), 'aps-ephemeral-'));
  return { store: WorkspaceStore.create(tmp, 'ephemeral'), ephemeral: tmp };
}

/**
 * Run `fn` with the workspace `ref` names (or the nearest one, or an ephemeral one) open; the store is closed
 * afterwards and an ephemeral workspace removed, whether `fn` returns, throws or rejects. `ephemeral` tells `fn`
 * when there is no real workspace.
 */
export async function withWorkspace<T>(ref: string | undefined, fn: (store: WorkspaceStore, ephemeral: string | undefined) => T | Promise<T>): Promise<T> {
  const { store, ephemeral } = openWorkspace(ref, undefined, new WorkspaceManager());
  try {
    return await fn(store, ephemeral);
  } finally {
    store.close();
    if (ephemeral) removeScratchDir(ephemeral);
  }
}

/** This very CLI as a command line (forward slashes: git runs it with sh), for git hooks and the merge and diff drivers. */
export const cliSelf = () => `"${process.execPath.split('\\').join('/')}" "${process.argv[1]!.split('\\').join('/')}"`;

/**
 * A secret for a command: from the environment variable `fromEnv`, else standard input (one line). Never an argument.
 * `command` is the command as a person types it, for the messages.
 */
export async function secretFromInput(fromEnv: string | undefined, command: string): Promise<string> {
  if (fromEnv) {
    const value = process.env[fromEnv];
    if (value === undefined) throw new CliError(`The environment variable ${fromEnv} is not set`, EXIT.CONFIG_ERROR);
    return value;
  }
  const pipe = `printf %s "$TOKEN" | ${command}`;
  if (process.stdin.isTTY) throw new CliError(`Give the value on standard input (for example \`${pipe}\`) or with --from-env <VARIABLE>: a value typed as an argument would stay in the shell history`, EXIT.CONFIG_ERROR);
  // a pipe that never sends anything (a script that forgot the value) is not waited for for ever
  return new Promise<string>((resolve, reject) => {
    let s = '';
    const quiet = setTimeout(() => reject(new CliError(`No value came on standard input within 10 seconds: pipe it in (\`${pipe}\`) or use --from-env <VARIABLE>`, EXIT.CONFIG_ERROR)), 10_000);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => (clearTimeout(quiet), (s += d)));
    process.stdin.on('end', () => (clearTimeout(quiet), resolve(s.replace(/\r?\n$/, ''))));
  }).finally(() => process.stdin.pause());
}

/** The vault of this computer's app folder (`testpion secrets vault`, storage/vault.ts): the secret store the command line can write to. */
export const cliVault = () => new VaultSecretStore(process.env.TESTPION_HOME || defaultAppDir());

/**
 * The CLI's secrets: TESTPION_SECRET_* environment variables first (CI decides), then the vault, read only: a run never
 * writes a secret (only `testpion secrets vault`, `secrets team` and `git fix-secrets --apply` do), and the vault's key is asked for only when a
 * name is in it.
 */
export const cliSecrets = () => new ChainSecretStore([new EnvSecretStore(), readOnlySecrets(cliVault())]);
// the sign-ins to MCP servers are the exception: a renewed one replaces the used one, or the next run could not sign in
keepMcpSignInsIn(() => new ChainSecretStore([new EnvSecretStore(), cliVault()]));

/** An engine context as every command builds it: the workspace, the CLI's secrets, the app settings and an environment. */
export function cliContext(store: WorkspaceStore, environment?: string, extra: Partial<Omit<ContextOptions, 'store' | 'secrets' | 'settings' | 'environment'>> = {}): EngineContext {
  const settings = new WorkspaceManager().loadSettings();
  // the CLI (CI) reads every OS variable unless Settings lists some: the pipeline decides what is in its environment
  return createEngineContext({ store, secrets: cliSecrets(), settings, environment, aiEnv: process.env, envAccess: settings.envVariables ?? 'all', ...extra });
}

/** The collection `ref` names (id or name), or a configuration error listing the collections; `hint` is added to it. */
export function requireCollection(store: WorkspaceStore, ref: string, opts: { loadable?: boolean; hint?: string } = {}): Collection {
  try {
    return findCollectionOrThrow(store, ref, { loadable: opts.loadable });
  } catch (e) {
    throw e instanceof ApsError ? new CliError(`${e.message}${opts.hint ? ` ${opts.hint}` : ''}`, EXIT.CONFIG_ERROR) : e;
  }
}

/** The environment `ref` names (id or name), or a configuration error listing the environments; `hint` is added to it. */
export function requireEnvironment(store: WorkspaceStore, ref: string, opts: { hint?: string } = {}): Environment {
  try {
    return findEnvironmentOrThrow(store, ref);
  } catch (e) {
    throw e instanceof ApsError ? new CliError(`${e.message}${opts.hint ? ` ${opts.hint}` : ''}`, EXIT.CONFIG_ERROR) : e;
  }
}

/** Any supported import document as the result the commands read (the format, the collection, the environment). */
const readImportText = (text: string): ImportAnyResult => legacyResult(importDocument(text).document);

export function readImport<K extends 'collection' | 'environment'>(file: string, want: K): NonNullable<ImportAnyResult[K]> {
  return importedAs(file, readFileSync, want);
}

function importedAs<K extends 'collection' | 'environment'>(file: string, read: (file: string, enc: 'utf8') => string, want: K): NonNullable<ImportAnyResult[K]> {
  let r: ImportAnyResult;
  try {
    r = readImportText(read(file, 'utf8'));
  } catch (e) {
    throw new CliError(`Could not read ${want} file ${file}: ${(e as Error).message}`, EXIT.CONFIG_ERROR);
  }
  const v = r[want];
  if (!v) throw new CliError(`${file} is not a ${want} file (detected: ${r.format})`, EXIT.CONFIG_ERROR);
  return v;
}

/** A collection by name or id from a workspace, or from a file or an http(s) link (TestPion / Postman collection, OpenAPI …). */
export async function loadCollectionRef(ref: string, workspace: string | undefined): Promise<Collection> {
  if (/^https?:\/\//i.test(ref)) {
    const f = await fetchImportText(ref);
    let r: ImportAnyResult;
    try {
      r = readImportText(f.text);
    } catch (e) {
      throw new CliError(`Could not read the collection at ${ref}: ${(e as Error).message}`, EXIT.CONFIG_ERROR);
    }
    if (!r.collection) throw new CliError(`${ref} is not a collection or API definition (detected: ${r.format})`, EXIT.CONFIG_ERROR);
    return r.collection;
  }
  if (existsSync(ref) && statSync(ref).isFile()) {
    // a WSDL's schemas and WSDLs beside it (schemaLocation="types.xsd") belong to it
    const file = resolve(ref);
    if (!/\.(wsdl|xml)$/i.test(file)) return readImport(file, 'collection');
    const text = readFileSync(file, 'utf8');
    const whole = isWsdl(text) ? await bundleWsdl(text, file, async (loc) => (existsSync(loc) ? readFileSync(loc, 'utf8') : undefined)) : text;
    return importedAs(file, () => whole, 'collection');
  }
  return withWorkspace(workspace, (store) => requireCollection(store, ref, { loadable: true, hint: '(or pass a collection file)' }));
}

/** A run that failed to start leaves nothing behind: drop the default output folder and the ephemeral workspace. */
export function cleanupFailedRun(a: { ephemeral?: string; outDir: string; explicitOut: boolean; store: WorkspaceStore }): void {
  if (a.ephemeral && !a.explicitOut) {
    removeScratchDir(a.outDir);
    try {
      rmdirSync(dirname(a.outDir)); // ./testpion-results, only when nothing else is in it
    } catch {
      /* not empty */
    }
  }
  if (a.ephemeral) {
    a.store.close();
    removeScratchDir(a.ephemeral);
  }
}

export async function* readResults(file: string): AsyncGenerator<TestResult> {
  for await (const r of await readResultsFile(file)) yield r;
}

export function printLoad(s: LoadSnapshot): void {
  console.log(bold('\nLoad test results'));
  if (s.stopped) console.log(`  stopped early ${s.stopped.reason === 'threshold' ? `the rule ${s.stopped.rule} was lost` : s.stopped.reason === 'error' ? 'an iteration failed (--on-error stopTest)' : s.stopped.reason === 'data' ? 'every row of the data feed was used' : s.stopped.reason === 'users' ? 'every user stopped after a failed iteration (--on-error stopUser)' : s.stopped.reason === 'cancelled' ? 'it was stopped (Ctrl+C or a signal): the numbers are of the part that ran' : 'every iteration was done'}`);
  if (s.dropped !== undefined) console.log(`  arrivals      ${s.dropped} dropped (every user was busy)${s.dropped ? ': the server did not keep up with the rate, or raise --max-users' : ''}`);
  if (s.agents) console.log(`  agents        ${s.agents} machine${s.agents === 1 ? '' : 's'} · ${s.generators} generator${s.generators === 1 ? '' : 's'}`);
  else if (s.generators) console.log(`  generators    ${s.generators} threads`);
  console.log(`  requests      ${s.requests} (${s.throughput}/s)`);
  console.log(`  errors        ${s.errors} (${(s.errorRate * 100).toFixed(2)}%) · connection failures ${s.connectionFailures}`);
  console.log(`  latency       p50 ${s.latency.p50}ms · p90 ${s.latency.p90}ms · p95 ${s.latency.p95}ms · p99 ${s.latency.p99}ms · max ${s.latency.max}ms`);
  if (s.apdex) console.log(`  APDEX         ${s.apdex.score.toFixed(2)} (${apdexRating(s.apdex.score)}) · ${s.apdex.satisfied} within ${s.apdex.t}ms · ${s.apdex.tolerating} within ${s.apdex.t * 4}ms · ${s.apdex.frustrated} slower or failed`);
  console.log(`  status codes  ${Object.entries(s.statusCodes).map(([k, v]) => `${k}:${v}`).join(' ')}`);
  if (s.rateLimited) console.log(yellow(`  rate limit    ${s.rateLimited}`));
  console.log(`  transferred   ${formatBytes(s.bytes)}`);
  if (s.http) {
    console.log(`  server time   p50 ${s.http.ttfb.p50}ms · p95 ${s.http.ttfb.p95}ms (time to first byte)`);
    console.log(`  connections   ${s.http.newConnections} new${s.http.setupMs !== undefined ? ` (set-up ${s.http.setupMs}ms each)` : ''} · ${s.http.reused} reused`);
  }
  if (s.errorCauses?.length) {
    console.log(bold('\nErrors by cause'));
    for (const e of s.errorCauses.slice(0, 15)) console.log(`  ${String(e.count).padStart(6)}  ${e.step ? `${e.step}: ` : ''}${e.cause}`);
    if (s.errorCauses.length > 15) console.log(dim(`  … and ${s.errorCauses.length - 15} more (--json has them all)`));
  }
  if (s.samples?.length) console.log(`  sample log    ${s.samples.filter((x) => x.failed).length} failed and ${s.samples.filter((x) => !x.failed).length} other requests kept with what was sent and what came back (--samples <file>, or --json)`);
  if (s.scripts) console.log(`  scripts       p50 ${s.scripts.ms.p50}ms · p95 ${s.scripts.ms.p95}ms a request (scripts and checks) · ${(s.scripts.share * 100).toFixed(1)}% of the users' time`);
  if (s.iteration) console.log(`  ${s.scripts ? 'passes   ' : 'flow runs'}     ${s.iteration.count} (${s.iteration.failed} failed) · p50 ${s.iteration.latency.p50}ms · p95 ${s.iteration.latency.p95}ms per run`);
  for (const m of s.server?.series ?? []) {
    const v = m.points.map((p) => p.v);
    if (v.length) console.log(`  server        ${m.name}: mean ${Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 10) / 10}${m.unit === '%' ? '%' : ` ${m.unit}`} · max ${Math.max(...v)}${m.unit === '%' ? '%' : ` ${m.unit}`}`);
  }
  if (s.server?.error) console.log(yellow(`  server        ${s.server.failed} readings of ${s.server.from} failed: ${s.server.error}`));
  if (s.metricsOut) console.log(`  live metrics  ${s.metricsOut.sent} seconds sent to ${s.metricsOut.to} (${s.metricsOut.kind})${s.metricsOut.failed ? yellow(`; ${s.metricsOut.failed} not sent: ${s.metricsOut.error}`) : ''}`);
  if (s.realtime) console.log(`  realtime       connect p50 ${s.realtime.connect.p50} ms · p95 ${s.realtime.connect.p95} ms · first message p50 ${s.realtime.message.p50} ms · p95 ${s.realtime.message.p95} ms · ${s.realtime.sent} sent · ${s.realtime.received} received`);
  if (s.pageResources) console.log(`  page resources ${s.pageResources.fetched} fetched (${s.pageResources.notModified} not changed) · ${s.pageResources.fromCache} from the users' caches · ${s.pageResources.failed} failed`);
  if (s.scenarios?.length) {
    console.log(bold(s.scenarioOrder === 'sequence' ? '\nPer scenario (one after the other)' : '\nPer scenario'));
    const w = Math.min(32, Math.max(...s.scenarios.map((p) => p.name.length)));
    for (const p of s.scenarios)
      console.log(`  ${p.name.slice(0, w).padEnd(w)}  ${String(Math.round(p.share * 100)).padStart(3)}% of the ${s.scenarioOrder === 'sequence' ? 'time ' : 'users'}  ${String(p.iterations).padStart(6)} runs  ${String(p.failed).padStart(4)} failed  ${String(p.requests).padStart(7)} req  p50 ${p.latency.p50}ms · p95 ${p.latency.p95}ms a run`);
  }
  if (s.perRequest?.length) {
    console.log(bold(s.scripts && s.iteration ? `\nPer request (${s.iteration.count} passes through the collection, with scripts)` : s.iteration ? `\nPer step (${s.iteration.count} runs of the flow)` : s.iterations ? `\nPer request (${s.iterations} passes through the collection)` : '\nPer request'));
    const label = (p: { name: string; transaction?: true }) => (p.transaction ? `${p.name} (transaction)` : p.name);
    const w = Math.min(48, Math.max(...s.perRequest.map((p) => label(p).length)));
    for (const p of s.perRequest)
      console.log(`  ${label(p).slice(0, w).padEnd(w)}  ${String(p.requests).padStart(6)} ${p.transaction ? 'run' : 'req'}  ${String(p.errors).padStart(4)} err  p50 ${p.latency.p50}ms · p95 ${p.latency.p95}ms`);
  }
}

/**
 * An API definition's text: an http(s) link, or a file as given, else relative to the workspace (`-w`, or the nearest
 * one above the current folder), so `specs/clinic.yaml` works from anywhere like the other commands' paths.
 */
export async function readDefinition(ref: string, workspace?: string): Promise<string> {
  const root = workspace && existsSync(workspace) && statSync(workspace).isDirectory() ? workspace : findWorkspaceUp(process.cwd());
  try {
    return await readSpecRef(undefined, /^https?:\/\//i.test(ref) ? { url: ref } : { path: ref }, { roots: [process.cwd(), ...(root ? [root] : [])] });
  } catch (e) {
    throw e instanceof ApsError ? new CliError(e.message, EXIT.CONFIG_ERROR) : e;
  }
}
