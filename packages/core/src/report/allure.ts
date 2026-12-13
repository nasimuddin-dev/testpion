/**
 * A run as an `allure-results` directory (Allure 2): what `allure generate` and the Allure plugins of CI servers read.
 *
 * - one `<uuid>-result.json` per test: its status, labels (suite, tags, host, thread), parameters, steps and attachments;
 * - one `<uuid>-container.json` per suite, naming its tests;
 * - `environment.properties`, `executor.json` and `categories.json` for the report's overview.
 *
 * A test whose check failed is `failed`; a test whose request could not be made is `broken` (Allure's own two kinds of
 * "not passed"). The two categories of the report follow that: failed checks, and errors of the request.
 *
 * Nothing is read again: the request and the response attached are the result's `input` and `output`, which the runner
 * already cut short and redacted. The function writes nothing either; it returns the files and the caller writes them
 * (or takes them one by one, with `write`). With the same results, uuid function and clock it returns the same files.
 *
 * Two results with the same suite, name and parameters (two requests of one name in a folder, the rows of a data file)
 * are different tests: the second and later ones get their place in that order in their history id. Allure reads results
 * with one history id as retries of one test and shows only the last, which would hide a failed one.
 */
import { createHash, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import type { CheckResult, RunSummary, TestResult, TestStatus } from '../model/types.js';
import { ENGINE_VERSION } from '../version.js';

export interface AllureFile {
  name: string;
  content: string;
}

export interface AllureOptions {
  /** A new id per result, attachment and container (default: a random UUID). */
  uuid?: () => string;
  /** The time, in milliseconds, for a result that has no start time (default: Date.now). */
  now?: () => number;
  /** TestPion's version (default: the engine's). */
  version?: string;
  /** The API's base URL, when the run has one. */
  baseUrl?: string;
  /** The machine's name for the `host` label (default: the host name). */
  host?: string;
  /** The environment variables the CI server is recognised from (default: none, so the executor is "local"). */
  env?: Record<string, string | undefined>;
  /** Collection, folders and request name of a result, when the caller knows them (else `metadata.location`, else the name and file). */
  locationOf?: (r: TestResult) => string[] | undefined;
  /** The data row of a data-driven test, when the caller knows it (else `metadata.row`). */
  rowOf?: (r: TestResult) => Record<string, unknown> | undefined;
  /** Takes each file as it is made (a long run is then not held in memory): `files` comes back empty. */
  write?: (file: AllureFile) => void | Promise<void>;
}

type AllureStatus = 'passed' | 'failed' | 'broken' | 'skipped';

interface AllureStep {
  name: string;
  status: AllureStatus;
  stage: 'finished';
  start: number;
  stop: number;
  statusDetails?: { message?: string; trace?: string };
  steps: AllureStep[];
  attachments: never[];
  parameters: never[];
}

/** A step of a sub-flow as its result keeps it (runner/flow-blocks.ts); `checks` and `steps` are read when they are there. */
interface FlowStep {
  name?: unknown;
  status?: unknown;
  durationMs?: unknown;
  error?: unknown;
  checks?: unknown;
  steps?: unknown;
}

const MAX_MESSAGE = 2000;
const MAX_TRACE = 8000;
const MAX_STEPS = 500;

const md5 = (s: string) => createHash('md5').update(s).digest('hex');
const json = (v: unknown) => JSON.stringify(v, null, 2) + '\n';
const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n) + '…' : s);

const STATUS: Record<TestStatus, AllureStatus> = { passed: 'passed', failed: 'failed', error: 'broken', skipped: 'skipped' };
const statusOf = (s: unknown): AllureStatus => STATUS[s as TestStatus] ?? 'broken';

function failureText(r: TestResult): string {
  const lines: string[] = [];
  if (r.error) lines.push(`${r.error.kind}: ${r.error.message}`, ...(r.error.suggestions ?? []).map((s) => `  hint: ${s}`));
  for (const c of r.checks.filter((c) => !c.passed)) lines.push(`[${c.source}] ${c.name}: ${c.message}`);
  return lines.join('\n');
}

/** What Allure shows under the status: the error of the request, else the failed checks, else why the test was skipped. */
function details(r: TestResult): { message?: string; trace?: string; flaky?: boolean } | undefined {
  const flaky = r.attempts > 1 && r.status === 'passed' ? { flaky: true } : {};
  if (r.status === 'error') return { message: cut(`${r.error?.kind ?? 'Error'}: ${r.error?.message ?? 'error'}`, MAX_MESSAGE), trace: cut(failureText(r), MAX_TRACE) };
  if (r.status === 'failed') {
    const bad = r.checks.filter((c) => !c.passed);
    return { message: cut(bad.map((c) => `${c.name}: ${c.message}`).join('; ') || 'failed', MAX_MESSAGE), trace: cut(failureText(r), MAX_TRACE) };
  }
  if (r.status === 'skipped' && r.metadata?.reason) return { message: cut(String(r.metadata.reason), MAX_MESSAGE) };
  return r.attempts > 1 ? flaky : undefined;
}

const leaf = (name: string, status: AllureStatus, start: number, stop: number, message?: string): AllureStep => ({
  name: cut(name, 300),
  status,
  stage: 'finished',
  start,
  stop,
  ...(message ? { statusDetails: { message: cut(message, MAX_MESSAGE) } } : {}),
  steps: [],
  attachments: [],
  parameters: [],
});

const checkStep = (c: CheckResult, start: number, stop: number): AllureStep => leaf(c.name || c.type, c.passed ? 'passed' : 'failed', start, stop, c.message || undefined);

const isCheck = (c: unknown): c is CheckResult => !!c && typeof c === 'object' && typeof (c as CheckResult).passed === 'boolean';

/** The steps of a sub-flow, each with its checks below it. The steps follow each other from `start`, by their durations. */
function flowSteps(steps: unknown, start: number, depth = 0): AllureStep[] {
  if (!Array.isArray(steps) || depth > 8) return [];
  let at = start;
  return (steps as FlowStep[]).slice(0, MAX_STEPS).map((s) => {
    const ms = Number(s.durationMs);
    const stop = at + (Number.isFinite(ms) && ms > 0 ? Math.round(ms) : 0);
    const status = statusOf(s.status);
    const error = typeof s.error === 'string' && s.error ? s.error : undefined;
    const step = leaf(String(s.name ?? 'step'), status, at, stop, error);
    const checks = Array.isArray(s.checks) ? s.checks.filter(isCheck) : [];
    step.steps = [...flowSteps(s.steps, at, depth + 1), ...checks.slice(0, MAX_STEPS).map((c) => checkStep(c, stop, stop))];
    // a step that kept only the text of what went wrong still shows it as a step of its own
    if (!step.steps.length && error && status !== 'passed') step.steps = [leaf(status === 'failed' ? 'failed checks' : 'error', status, stop, stop, error)];
    at = stop;
    return step;
  });
}

const strings = (v: unknown): string[] | undefined => (Array.isArray(v) && v.length && v.every((x) => typeof x === 'string') ? (v as string[]) : undefined);

/** Collection, folders and the test's own name. A collection run names its requests `Folder / Request` (`#2 Folder / Request` per iteration). */
function locate(r: TestResult, summary: RunSummary, o: AllureOptions): { suites: string[]; name: string } {
  const given = o.locationOf?.(r) ?? strings(r.metadata?.location);
  if (given && given.length > 1) return { suites: given.slice(0, -1), name: r.name };
  if (summary.origin?.kind === 'collection') {
    const parts = r.name.replace(/^#\d+ /, '').split(' / ');
    // the folders are the suites, so the name is the request's own; the iteration is a parameter
    return { suites: [summary.name, ...parts.slice(0, -1)], name: parts.at(-1)! };
  }
  return { suites: r.file ? [summary.name, r.file.replace(/\\/g, '/')] : [summary.name], name: r.name };
}

/** parentSuite, suite and subSuite from the path: one name is the suite; two are parent and suite; the rest is the sub-suite. */
function suiteLabels(suites: string[]): Array<{ name: string; value: string }> {
  if (suites.length === 1) return [{ name: 'suite', value: suites[0]! }];
  const out = [
    { name: 'parentSuite', value: suites[0]! },
    { name: 'suite', value: suites[1]! },
  ];
  if (suites.length > 2) out.push({ name: 'subSuite', value: suites.slice(2).join(' / ') });
  return out;
}

function parameters(r: TestResult, summary: RunSummary, o: AllureOptions): Array<{ name: string; value: string }> {
  const out: Array<{ name: string; value: string }> = [];
  const iteration = summary.origin?.kind === 'collection' ? /^#(\d+) /.exec(r.name)?.[1] : undefined;
  if (iteration) out.push({ name: 'iteration', value: iteration });
  const row = o.rowOf?.(r) ?? r.metadata?.row;
  if (row && typeof row === 'object' && !Array.isArray(row))
    for (const [k, v] of Object.entries(row as Record<string, unknown>).slice(0, 100)) out.push({ name: k, value: cut(typeof v === 'string' ? v : (JSON.stringify(v) ?? String(v)), 500) });
  return out;
}

function isJson(text: string): boolean {
  const t = text.trim();
  if (!/^[[{]/.test(t)) return false;
  try {
    JSON.parse(t);
    return true;
  } catch {
    return false;
  }
}

/** The CI server the run is on, from its environment variables. */
export function allureExecutor(env: Record<string, string | undefined> = {}, version = ENGINE_VERSION): Record<string, unknown> {
  const base = { name: 'TestPion', reportName: `TestPion ${version}` };
  const order = (v: string | undefined) => (v && /^\d+$/.test(v) ? { buildOrder: Number(v) } : {});
  if (env.GITHUB_ACTIONS === 'true') {
    const url = env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID ? { buildUrl: `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` } : {};
    return { ...base, type: 'github', ...(env.GITHUB_WORKFLOW ? { buildName: `${env.GITHUB_WORKFLOW} #${env.GITHUB_RUN_NUMBER ?? ''}`.trim() } : {}), ...order(env.GITHUB_RUN_NUMBER), ...url };
  }
  if (env.GITLAB_CI === 'true')
    return {
      ...base,
      type: 'gitlab',
      ...(env.CI_PIPELINE_ID ? { buildName: `Pipeline #${env.CI_PIPELINE_ID}` } : {}),
      ...order(env.CI_PIPELINE_IID),
      ...(env.CI_PIPELINE_URL ? { buildUrl: env.CI_PIPELINE_URL } : {}),
    };
  if (env.JENKINS_URL)
    return {
      ...base,
      type: 'jenkins',
      url: env.JENKINS_URL,
      ...(env.JOB_NAME ? { buildName: `${env.JOB_NAME} #${env.BUILD_NUMBER ?? ''}`.trim() } : {}),
      ...order(env.BUILD_NUMBER),
      ...(env.BUILD_URL ? { buildUrl: env.BUILD_URL } : {}),
    };
  if (env.TF_BUILD)
    return { ...base, type: 'azure', ...(env.BUILD_DEFINITIONNAME ? { buildName: `${env.BUILD_DEFINITIONNAME} #${env.BUILD_BUILDNUMBER ?? ''}`.trim() } : {}), ...order(env.BUILD_BUILDID) };
  if (env.CIRCLECI === 'true') return { ...base, type: 'circleci', ...order(env.CIRCLE_BUILD_NUM), ...(env.CIRCLE_BUILD_URL ? { buildUrl: env.CIRCLE_BUILD_URL } : {}) };
  if (env.BITBUCKET_BUILD_NUMBER) return { ...base, type: 'bitbucket', ...order(env.BITBUCKET_BUILD_NUMBER) };
  if (env.TEAMCITY_VERSION) return { ...base, type: 'teamcity', ...order(env.BUILD_NUMBER) };
  if (env.bamboo_buildKey) return { ...base, type: 'bamboo', ...order(env.bamboo_buildNumber) };
  return { ...base, type: env.CI ? 'ci' : 'local' };
}

/** A line of a Java properties file: `key=value` with what the format reads specially escaped. */
function property(key: string, value: string): string {
  const esc = (s: string, isKey: boolean) =>
    s
      .replace(/\\/g, '\\\\')
      .replace(/\r?\n/g, '\\n')
      .replace(isKey ? /[ =:#!]/g : /^[ #!]/g, (c) => `\\${c}`)
      .replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  return `${esc(key, true)}=${esc(value, false)}`;
}

export const ALLURE_CATEGORIES = [
  { name: 'Failed checks', description: 'The request was answered, and a check on the answer failed.', matchedStatuses: ['failed'] },
  { name: 'Errors of the request', description: 'The request itself could not be made or did not end: no connection, a timeout, a wrong configuration.', matchedStatuses: ['broken'] },
] as const;

/**
 * The files of an `allure-results` directory for a run. Ids are taken in a fixed order: per result its own, then its
 * request's and its response's attachment; the containers' after every result, in the order their suites first appeared.
 */
export async function allureResults(summary: RunSummary, results: Iterable<TestResult> | AsyncIterable<TestResult>, o: AllureOptions = {}): Promise<{ files: AllureFile[] }> {
  const uuid = o.uuid ?? randomUUID;
  const now = o.now ?? Date.now;
  const version = o.version ?? ENGINE_VERSION;
  const host = o.host ?? hostname();
  const files: AllureFile[] = [];
  const emit = async (file: AllureFile): Promise<void> => {
    if (o.write) await o.write(file);
    else files.push(file);
  };
  const containers = new Map<string, { name: string; children: string[]; start: number; stop: number }>();
  /** How many results had a history id's base so far. One number per different test of the run, not per result. */
  const occurrences = new Map<string, number>();

  for await (const r of results) {
    const id = uuid();
    const parsed = Date.parse(r.startedAt);
    const start = Number.isFinite(parsed) ? parsed : now();
    const stop = start + Math.max(0, Math.round(r.durationMs || 0));
    const { suites, name } = locate(r, summary, o);
    const path = suites.join(' / ');
    const fullName = `${path} / ${name}`;
    const params = parameters(r, summary, o);
    const worker = r.metadata?.worker;

    const attachments: Array<{ name: string; source: string; type: string }> = [];
    const attach = async (title: string, text: string | undefined) => {
      if (!text) return;
      const asJson = isJson(text);
      const source = `${uuid()}-attachment.${asJson ? 'json' : 'txt'}`;
      await emit({ name: source, content: text });
      attachments.push({ name: title, source, type: asJson ? 'application/json' : 'text/plain' });
    };

    await attach('Request', r.input);
    await attach('Response', r.output);

    const steps = r.type === 'flow' && Array.isArray(r.metadata?.steps) ? flowSteps(r.metadata.steps, start) : [];
    for (const c of r.checks.slice(0, MAX_STEPS)) steps.push(checkStep(c, stop, stop));

    const statusDetails = details(r);
    const historyBase = JSON.stringify([suites, name, params]);
    const nth = (occurrences.get(historyBase) ?? 0) + 1;
    occurrences.set(historyBase, nth);
    const result = {
      uuid: id,
      // the same test has the same history id in every run: the suite path, its name and its parameters (and which one it is, when several are alike)
      historyId: md5(nth === 1 ? historyBase : JSON.stringify([suites, name, params, nth])),
      testCaseId: md5(JSON.stringify([suites, name.replace(/^#\d+ /, '')])),
      name,
      fullName,
      status: STATUS[r.status] ?? 'broken',
      ...(statusDetails ? { statusDetails } : {}),
      stage: 'finished',
      start,
      stop,
      labels: [
        ...suiteLabels(suites),
        ...(r.tags ?? []).map((t) => ({ name: 'tag', value: t })),
        { name: 'framework', value: 'testpion' },
        { name: 'language', value: 'yaml' },
        { name: 'host', value: host },
        { name: 'thread', value: typeof worker === 'string' || typeof worker === 'number' ? String(worker) : 'main' },
        { name: 'testType', value: r.type },
      ],
      parameters: params,
      steps,
      attachments,
      links: [],
    };
    await emit({ name: `${id}-result.json`, content: json(result) });

    const c = containers.get(path);
    if (c) {
      c.children.push(id);
      c.start = Math.min(c.start, start);
      c.stop = Math.max(c.stop, stop);
    } else containers.set(path, { name: path, children: [id], start, stop });
  }

  for (const c of containers.values()) {
    const id = uuid();
    await emit({ name: `${id}-container.json`, content: json({ uuid: id, name: c.name, children: c.children, befores: [], afters: [], start: c.start, stop: c.stop }) });
  }

  const env: Array<[string, string]> = [];
  if (summary.environment) env.push(['Environment', summary.environment]);
  env.push(['TestPion', version]);
  if (o.baseUrl) env.push(['Base.URL', o.baseUrl]);
  env.push(['Run', summary.name]);
  await emit({ name: 'environment.properties', content: env.map(([k, v]) => property(k, v)).join('\n') + '\n' });
  await emit({ name: 'executor.json', content: json(allureExecutor(o.env ?? {}, version)) });
  await emit({ name: 'categories.json', content: json(ALLURE_CATEGORIES) });
  return { files };
}
