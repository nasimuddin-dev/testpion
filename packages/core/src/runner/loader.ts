import { isSuiteFile, TEST_EXT, visibleEntries } from './suite-file.js';
import { resourcesOf } from '../protocols/http/page-resources.js';
import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseYaml } from '../util/lazy-yaml.js';
import type { AuthConfig, BodyConfig, ForEachSpec, HttpRequestSpec, KeyValue, McpTest, ModelRef, RagTest, SuiteConfig, TestCase, UntilSpec } from '../model/types.js';
import { agentCaseChecks, type RagTarget } from '@testpion/shared';
import { docsOf, listOf } from '../eval/rag/lists.js';
import { turnsOf } from '../eval/rag/record.js';
import { ApsError } from '../errors.js';
import { parseRequires, runDurationMs } from './run-limit-keys.js';
import { isBodyConfig } from '../util/body-config.js';
import { slugify } from '../util/ids.js';
import { docBlocks, docTests, isDocFile } from './doc-blocks.js';
import { isPact, pactTests } from '../contracts/pact.js';
import { globToRegex } from '../util/glob.js';
import { readDataset, type DatasetSource } from './datasets.js';
import { dbKindOf } from './db-datasets.js';
import { compileUserRegex } from '../util/safe-regex.js';
import { parseExpose } from './exposed-flows.js';
import { parseWebhook } from './flow-webhook-config.js';
import { isKafkaStep, samplerList, samplerOf } from './samplers.js';
import { controlProblems, finallyOf, paceOf, parallelOf, setScopeOf, untilOf } from './control-keys.js';
import { loadOf, type StepLoad } from './load-keys.js';


async function parseFile(path: string, given?: string): Promise<unknown> {
  const text = given ?? (await readFile(path, 'utf8'));
  try {
    return extname(path).toLowerCase() === '.json' ? JSON.parse(text) : parseYaml(text);
  } catch (e) {
    throw new ApsError('ConfigurationError', `Could not parse ${path}: ${(e as Error).message}`);
  }
}

/* ------------------------------------------------------------------ normalisation */

function kvList(v: unknown): KeyValue[] | undefined {
  if (!v) return undefined;
  if (Array.isArray(v)) return v.map((x) => (typeof x === 'object' ? { enabled: true, ...(x as KeyValue), value: String((x as KeyValue).value ?? '') } : { key: String(x), value: '' }));
  if (typeof v === 'object') return Object.entries(v as Record<string, unknown>).map(([key, value]) => ({ key, value: String(value ?? '') }));
  return undefined;
}

function bodyOf(v: unknown, contentType?: string): BodyConfig | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'object' && v && 'type' in (v as object) && isBodyConfig(v))
    return v;
  if (typeof v === 'string') return { type: /json/.test(contentType ?? '') ? 'json' : /xml/.test(contentType ?? '') ? 'xml' : 'text', content: v };
  return { type: 'json', content: JSON.stringify(v, null, 2) };
}

function authOf(v: unknown): AuthConfig | undefined {
  if (!v || typeof v !== 'object') return undefined;
  return v as AuthConfig;
}

function modelOf(v: unknown): ModelRef {
  if (typeof v === 'string') {
    const i = v.indexOf('/');
    return i > 0 ? { provider: v.slice(0, i), name: v.slice(i + 1) } : { provider: v };
  }
  const m = (v ?? {}) as Record<string, unknown>;
  return {
    provider: String(m.provider ?? 'mock'),
    name: (m.name ?? m.model) as string | undefined,
    temperature: m.temperature as number | undefined,
    topP: (m.topP ?? m.top_p) as number | undefined,
    maxTokens: (m.maxTokens ?? m.max_tokens) as number | undefined,
    seed: m.seed as number | undefined,
  };
}

/** The longest a delay step may wait: ten minutes. */
const MAX_DELAY_MS = 600_000;

/**
 * A delay step's wait in milliseconds, from `ms: 2000` (the canonical form) or `duration: 2s` / `500ms` / `1.5m`;
 * a text when it is not a number of milliseconds from 0 to ten minutes.
 */
export function delayMsOf(raw: Record<string, unknown>): number | string {
  const v = raw.ms ?? raw.duration;
  if (v === undefined || v === null || v === '') return 'A delay needs ms: the milliseconds to wait (e.g. ms: 2000)';
  let ms: number;
  if (typeof v === 'number') ms = v;
  else {
    const m = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m)?\s*$/i.exec(String(v));
    if (!m) return `"${String(v)}" is not a wait: write ms: 2000 (or duration: 2s, 500ms)`;
    const unit = (m[2] ?? (raw.ms !== undefined ? 'ms' : 's')).toLowerCase();
    ms = Number(m[1]) * (unit === 'm' ? 60_000 : unit === 's' ? 1000 : 1);
  }
  if (!Number.isFinite(ms) || ms < 0) return `A delay waits 0 ms or more (ms: ${String(v)})`;
  if (ms > MAX_DELAY_MS) return `A delay waits at most 10 minutes (600000 ms), not ${String(v)}`;
  return Math.round(ms);
}

/** The most iterations a `repeat:` / `forEach:` step runs. */
export const MAX_ITERATIONS = 10_000;

/** A step's loop (`repeat: N`, `forEach: [ … ]` or `forEach: { dataset: path }`): undefined without one, a text when it is not one. */
export function loopOf(raw: Record<string, unknown>): { repeat?: number; forEach?: ForEachSpec } | string | undefined {
  const fe = raw.forEach ?? raw.for_each;
  const hasRepeat = raw.repeat !== undefined && raw.repeat !== null;
  if (hasRepeat && fe !== undefined && fe !== null) return 'A step has repeat: or forEach:, not both';
  if (hasRepeat) {
    const n = typeof raw.repeat === 'number' ? raw.repeat : /^\s*\d+\s*$/.test(String(raw.repeat)) ? Number(raw.repeat) : NaN;
    if (!Number.isInteger(n) || n < 0) return `repeat: is a whole number of times (e.g. repeat: 3), not ${JSON.stringify(raw.repeat)}`;
    if (n > MAX_ITERATIONS) return `repeat: runs a step at most ${MAX_ITERATIONS} times, not ${n}`;
    return { repeat: n };
  }
  if (fe === undefined || fe === null) return undefined;
  if (Array.isArray(fe)) return fe.length > MAX_ITERATIONS ? `forEach: runs a step at most ${MAX_ITERATIONS} times, not ${fe.length}` : { forEach: fe };
  if (typeof fe === 'string' && fe.trim()) return { forEach: { dataset: fe.trim() } };
  if (typeof fe === 'object') {
    const d = fe as Record<string, unknown>;
    const path = d.dataset ?? d.file ?? d.path;
    if (typeof path === 'string' && path.trim()) {
      const limit = d.limit === undefined ? undefined : Number(d.limit);
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 0)) return `forEach.limit is a whole number of rows, not ${JSON.stringify(d.limit)}`;
      return { forEach: { dataset: path.trim(), ...(limit !== undefined ? { limit } : {}) } };
    }
  }
  return 'forEach: is a list of rows ([{ id: 1 }, { id: 2 }]) or { dataset: datasets/users.csv }';
}

/** A step's `when:` (the branch of the condition it depends on): true, false, or a text when it is neither. */
export function whenOf(raw: Record<string, unknown>): boolean | string | undefined {
  const w = raw.when;
  if (w === undefined || w === null) return undefined;
  if (w === true || w === 'true') return true;
  if (w === false || w === 'false') return false;
  return `when: is true or false (the branch of the condition this step depends on), not ${JSON.stringify(w)}`;
}

/** Convert a loosely-written YAML/JSON test into a canonical TestCase. */
export function normalizeTest(raw: Record<string, unknown>, file?: string, index = 0): TestCase {
  if (!raw || typeof raw !== 'object') throw new ApsError('ConfigurationError', `Invalid test definition in ${file}`);
  const written = String(raw.type ?? (raw.request || raw.url ? 'http' : raw.query ? 'graphql' : raw.protos || raw.proto ? 'grpc' : raw.tool ? 'mcp' : raw.prompt ? 'llm' : ''));
  const name = String(raw.name ?? `${file ? basename(file) : 'test'} #${index + 1}`);
  const where = `in ${file ?? 'test'} (${name})`;
  // type: wait is a request polled until its until: holds (the Wait until block)
  if (written === 'wait' && (raw.until === undefined || raw.until === null))
    throw new ApsError('ConfigurationError', `A wait step needs until: the expression to wait for (e.g. until: { if: "$.status == 'done'", every: 2s, timeout: 60s }) ${where}`);
  const type = written === 'wait' ? 'http' : written;
  const control = controlProblems(raw, type);
  if (control.length) throw new ApsError('ConfigurationError', `${control[0]!.message} ${where}`);
  const until = untilOf(raw) as UntilSpec | undefined;
  const fin = finallyOf(raw) === true;
  const parallel = parallelOf(raw) as string | undefined;
  const pace = paceOf(raw);
  const load = loadOf(raw) as StepLoad | undefined;
  const loop = loopOf(raw);
  if (typeof loop === 'string') throw new ApsError('ConfigurationError', `${loop} ${where}`);
  const when = whenOf(raw);
  if (typeof when === 'string') throw new ApsError('ConfigurationError', `${when} ${where}`);
  const cond = raw.if === undefined || raw.if === null ? undefined : String(raw.if);
  const base = {
    id: String(raw.id ?? `${file ? slugify(basename(file).replace(/\.[^.]+$/, '')) + ':' : ''}${slugify(name)}`),
    name,
    description: raw.description as string | undefined,
    tags: raw.tags as string[] | undefined,
    skip: raw.skip as boolean | undefined,
    timeoutMs: (raw.timeoutMs ?? raw.timeout_ms ?? raw.timeout) as number | undefined,
    retries: raw.retries as number | undefined,
    dependsOn: (typeof raw.dependsOn === 'string' ? [raw.dependsOn] : raw.dependsOn) as string[] | undefined,
    preRequestScript: (raw.preRequestScript ?? raw.pre_request_script) as string | undefined,
    testScript: (raw.testScript ?? raw.test_script ?? raw.script) as string | undefined,
    extract: raw.extract as TestCase['extract'],
    // the app calls them checks; both spellings are read
    assertions: (raw.assertions ?? raw.checks) as TestCase['assertions'],
    evaluators: raw.evaluators as TestCase['evaluators'],
    file,
    ...(cond !== undefined ? { if: cond } : {}),
    ...(when !== undefined ? { when } : {}),
    ...(loop ?? {}),
    ...(until ? { until } : {}),
    ...(fin ? { finally: true } : {}),
    ...(parallel ? { parallel } : {}),
    ...(typeof pace === 'number' ? { paceMs: pace } : {}),
    ...(load ? { load } : {}),
  };
  const vars = (raw.vars ?? (type === 'graphql' ? undefined : type === 'llm' ? undefined : raw.variables)) as Record<string, unknown> | undefined;

  switch (type) {
    case 'http':
    case 'rest': {
      const r = (raw.request ?? raw) as Record<string, unknown>;
      const headers = kvList(r.headers);
      const ct = headers?.find((h) => h.key.toLowerCase() === 'content-type')?.value;
      const request: HttpRequestSpec = {
        method: String(r.method ?? 'GET').toUpperCase(),
        url: String(r.url ?? ''),
        params: kvList(r.params ?? r.query),
        headers,
        cookies: kvList(r.cookies),
        // a step's own auth, else the file's `defaults: auth:` (also for a step written with a nested `request:`)
        auth: authOf(r.auth ?? (r !== raw ? raw.auth : undefined)),
        body: bodyOf(r.body ?? (r.json !== undefined ? { type: 'json', content: JSON.stringify(r.json, null, 2) } : undefined), ct),
        settings: r.settings as HttpRequestSpec['settings'],
      };
      const resources = resourcesOf(raw.resources);
      if (typeof resources === 'string') throw new ApsError('ConfigurationError', `${resources} ${where}`);
      return { ...base, type: 'http', request, variables: vars, ...(resources ? { resources } : {}) };
    }
    case 'graphql':
      return {
        ...base,
        type: 'graphql',
        endpoint: String(raw.endpoint ?? raw.url ?? ''),
        query: String(raw.query ?? ''),
        graphqlVariables: (raw.graphqlVariables ?? raw.variables) as Record<string, unknown> | undefined,
        operationName: raw.operationName as string | undefined,
        headers: kvList(raw.headers),
        auth: authOf(raw.auth),
        ...(raw.persistedQueries === true ? { persistedQueries: true } : {}),
        ...(raw.subscriptionTransport === 'sse' ? { subscriptionTransport: 'sse' as const } : {}),
        ...(raw.connectionParams ? { connectionParams: raw.connectionParams as Record<string, unknown> | string } : {}),
        events: raw.events === undefined ? undefined : Number(raw.events),
        waitMs: (raw.waitMs ?? raw.wait) === undefined ? undefined : Number(raw.waitMs ?? raw.wait),
        variables: raw.vars as Record<string, unknown> | undefined,
      };
    case 'grpc': {
      const protos = raw.protos ?? raw.proto;
      return {
        ...base,
        type: 'grpc',
        target: String(raw.target ?? raw.address ?? raw.url ?? ''),
        method: String(raw.method ?? ''),
        message: raw.message ?? raw.request,
        metadata: kvList(raw.metadata),
        protos: (Array.isArray(protos) ? protos : protos ? [protos] : []).map(String),
        ...(raw.tls !== undefined ? { tls: !!raw.tls } : {}),
        ...(raw.web === true ? { web: true } : {}),
        ...(raw.connect === true ? { connect: true } : {}),
        variables: vars,
      };
    }
    case 'websocket':
    case 'ws':
    case 'socketio':
    case 'mqtt':
    case 'kafka': {
      if (type === 'kafka' && isKafkaStep(raw)) return { ...base, ...samplerOf('kafka')!.read(raw, where), type: 'kafka', variables: vars } as unknown as TestCase;
      const send = raw.send ?? raw.messages ?? raw.message ?? raw.publish ?? raw.produce;
      const subscribe = raw.subscribe;
      return {
        ...base,
        type: 'websocket',
        url: String(raw.url ?? ''),
        ...(raw.mode || type === 'socketio' || type === 'mqtt' || type === 'kafka' ? { mode: (raw.mode ?? type) as 'websocket' | 'socketio' | 'mqtt' | 'kafka' } : {}),
        send: (Array.isArray(send) ? send : send !== undefined ? [send] : []) as Array<string | Record<string, unknown>>,
        ...(raw.waitMs ?? raw.wait ? { waitMs: Number(raw.waitMs ?? raw.wait) } : {}),
        ...(Number(raw.events) >= 1 ? { events: Math.floor(Number(raw.events)) } : {}),
        headers: kvList(raw.headers),
        ...(raw.protocols ? { protocols: (Array.isArray(raw.protocols) ? raw.protocols : String(raw.protocols).split(',')).map((p) => String(p).trim()).filter(Boolean) } : {}),
        ...(raw.auth ? { auth: raw.auth as Record<string, unknown> } : {}),
        ...(raw.path ? { path: String(raw.path) } : {}),
        ...(subscribe !== undefined ? { subscribe: (Array.isArray(subscribe) ? subscribe : [subscribe]) as Array<string | { topic: string; qos?: 0 | 1 | 2; fromBeginning?: boolean }> } : {}),
        ...(raw.groupId ? { groupId: String(raw.groupId) } : {}),
        ...(raw.mechanism ? { mechanism: String(raw.mechanism) as 'plain' | 'scram-sha-256' | 'scram-sha-512' } : {}),
        ...(raw.clientId ? { clientId: String(raw.clientId) } : {}),
        ...(raw.username ? { username: String(raw.username) } : {}),
        ...(raw.password ? { password: String(raw.password) } : {}),
        variables: vars,
      };
    }
    case 'mcp': {
      const server = raw.server as string | { name?: string; id?: string } | undefined;
      const tool = raw.tool as string | { name: string } | undefined;
      return {
        ...base,
        type: 'mcp',
        server: typeof server === 'object' && server && !('transport' in server) ? String(server.name ?? server.id) : (server as string),
        tool: typeof tool === 'object' && tool ? tool.name : tool,
        arguments: (raw.arguments ?? raw.args) as Record<string, unknown> | undefined,
        resource: raw.resource as string | undefined,
        prompt: raw.prompt as { name: string; arguments?: Record<string, string> } | undefined,
        ...(raw.elicitation ? { elicitation: raw.elicitation as McpTest['elicitation'] } : {}),
        ...(raw.sampling ? { sampling: (typeof raw.sampling === 'string' ? { text: raw.sampling } : raw.sampling) as McpTest['sampling'] } : {}),
        ...(raw.roots ? { roots: (Array.isArray(raw.roots) ? raw.roots : [raw.roots]).map(String) } : {}),
        variables: vars,
      } as TestCase;
    }
    case 'llm':
    case 'prompt':
      return {
        ...base,
        type: 'llm',
        model: modelOf(raw.model),
        system: raw.system as string | undefined,
        prompt: raw.prompt as string | { template: string; system?: string },
        input: (raw.input ?? raw.variables) as Record<string, unknown> | undefined,
        expected: raw.expected,
        responseFormat: (raw.responseFormat ?? raw.response_format) as TestCase extends { responseFormat?: infer R } ? R : never,
        limits: raw.limits as { latency_ms?: number },
        variables: raw.vars as Record<string, unknown> | undefined,
        ...(raw.stream ? { stream: true } : {}),
      } as TestCase;
    case 'rag':
      return {
        ...base,
        type: 'rag',
        question: String(raw.question ?? raw.query ?? ''),
        // `contexts: "{{docs}}"` is filled by a variable when the test runs (a dataset column, an extracted value)
        contexts: typeof (raw.contexts ?? raw.retrieved ?? raw.documents) === 'string' && /\{\{/.test(String(raw.contexts ?? raw.retrieved ?? raw.documents)) ? [] : docsOf(raw.contexts ?? raw.retrieved ?? raw.documents ?? []),
        ...(typeof (raw.contexts ?? raw.retrieved ?? raw.documents) === 'string' && /\{\{/.test(String(raw.contexts ?? raw.retrieved ?? raw.documents)) ? { contextsFrom: String(raw.contexts ?? raw.retrieved ?? raw.documents) } : {}),
        expected: raw.expected as string | undefined,
        answer: raw.answer as string | undefined,
        model: raw.model ? modelOf(raw.model) : undefined,
        prompt: raw.prompt as string | undefined,
        ...(raw.target ? { target: raw.target as RagTarget } : {}),
        ...(raw.judge && typeof raw.judge === 'object' ? { judge: raw.judge as RagTest['judge'] } : {}),
        ...(Number(raw.targetRepeats ?? raw.target_repeats) > 1 ? { targetRepeats: Math.min(10, Math.floor(Number(raw.targetRepeats ?? raw.target_repeats))) } : {}),
        ...(listOf(raw.referenceContexts ?? raw.reference_contexts) ? { referenceContexts: listOf(raw.referenceContexts ?? raw.reference_contexts) } : {}),
        // an empty list is kept: it says "no document is right for this question" (an unanswerable record), unlike a missing column
        ...(Array.isArray(raw.referenceIds ?? raw.reference_ids) ? { referenceIds: (listOf(raw.referenceIds ?? raw.reference_ids) ?? []) as string[] } : listOf(raw.referenceIds ?? raw.reference_ids) ? { referenceIds: listOf(raw.referenceIds ?? raw.reference_ids) } : {}),
        variables: vars,
      };
    case 'agent':
      return {
        ...base,
        type: 'agent',
        model: modelOf(raw.model),
        system: raw.system as string | undefined,
        input: String(raw.input ?? raw.prompt ?? ''),
        tools: raw.tools as TestCase extends { tools?: infer T } ? T : never,
        mcpServers: (raw.mcpServers ?? raw.mcp_servers) as string[] | undefined,
        maxSteps: (raw.maxSteps ?? raw.max_steps) as number | undefined,
        variables: vars,
      } as TestCase;
    case 'delay': {
      const ms = delayMsOf(raw);
      if (typeof ms === 'string') throw new ApsError('ConfigurationError', `${ms} in ${file ?? 'test'} (${name})`);
      return { ...base, type: 'delay', ms };
    }
    case 'condition': {
      const expr = raw.if ?? raw.condition;
      if (expr === undefined || expr === null || String(expr).trim() === '') throw new ApsError('ConfigurationError', `A condition needs if: the expression to test (e.g. if: status == 200) ${where}`);
      return { ...base, type: 'condition', if: String(expr) };
    }
    case 'script': {
      const code = raw.script ?? raw.code;
      if (typeof code !== 'string' || !code.trim()) throw new ApsError('ConfigurationError', `A script step needs script: the tp.* code to run ${where}`);
      return { ...base, type: 'script', script: code, testScript: (raw.testScript ?? raw.test_script) as string | undefined, variables: vars };
    }
    case 'flow': {
      const target = raw.file ?? raw.flow;
      if (typeof target !== 'string' || !target.trim()) throw new ApsError('ConfigurationError', `A sub-flow needs file: the test file to run (e.g. file: auth/login.yaml) ${where}`);
      const inputs = raw.inputs;
      if (inputs !== undefined && inputs !== null && (typeof inputs !== 'object' || Array.isArray(inputs))) throw new ApsError('ConfigurationError', `inputs: is a map { name: value } of the sub-flow's variables ${where}`);
      return { ...base, type: 'flow', flowFile: target.trim(), ...(inputs ? { inputs: inputs as Record<string, unknown> } : {}), variables: vars };
    }
    case 'log': {
      const message = raw.message ?? raw.log;
      if (message === undefined || message === null || message === '') throw new ApsError('ConfigurationError', `A log step needs message: the text to show (with {{variables}}) ${where}`);
      return { ...base, type: 'log', message: typeof message === 'string' ? message : JSON.stringify(message), variables: vars };
    }
    case 'set': {
      const values = raw.set ?? raw.values;
      if (!values || typeof values !== 'object' || Array.isArray(values) || !Object.keys(values).length)
        throw new ApsError('ConfigurationError', `A set step needs set: the variables to write ({ name: "{{template}}" }) ${where}`);
      const scope = setScopeOf(raw);
      if (typeof scope === 'object') throw new ApsError('ConfigurationError', `${scope.problem} ${where}`);
      return { ...base, type: 'set', set: values as Record<string, unknown>, scope, variables: vars };
    }
    case 'assert': {
      if (!Array.isArray(base.assertions) || !base.assertions.length) throw new ApsError('ConfigurationError', `An assert step needs assertions: the checks to make (e.g. - { type: status, expected: 200 }) ${where}`);
      const subject = String(raw.subject ?? 'response').toLowerCase();
      if (subject !== 'response' && subject !== 'variables') throw new ApsError('ConfigurationError', `subject: is response (the previous step's) or variables, not ${JSON.stringify(raw.subject)} ${where}`);
      return { ...base, type: 'assert', subject, variables: vars };
    }
    default: {
      const sampler = samplerOf(String(type));
      if (sampler) return { ...base, ...sampler.read(raw, where), type: sampler.type, variables: vars } as unknown as TestCase;
      throw new ApsError('ConfigurationError', `Unknown or missing test type "${type}" in ${file ?? 'test'} (${name})`, {
        suggestions: [`Set \`type:\` to one of http, graphql, grpc, websocket, mcp, llm, rag, agent, ${samplerList().map((s) => s.type).join(', ')}, delay, condition, script, flow, log, set, assert (or wait: a request polled with until:).`],
      });
    }
  }
}

/* ------------------------------------------------------------------ discovery */

async function* walk(dir: string, docs = false): AsyncGenerator<string> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of visibleEntries(entries)) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p, docs);
    else if (docs ? isDocFile(e.name) : TEST_EXT.has(extname(e.name).toLowerCase())) yield p;
  }
}

/** Resolve a path/glob into test files (lazily). */
export async function* discoverFiles(pattern: string, cwd = process.cwd()): AsyncGenerator<string> {
  const abs = isAbsolute(pattern) ? pattern : resolve(cwd, pattern);
  if (!/[*?]/.test(pattern)) {
    const st = await stat(abs).catch(() => undefined);
    if (!st) throw new ApsError('ConfigurationError', `Test path not found: ${abs}`);
    if (st.isFile()) {
      yield abs;
      return;
    }
    for await (const f of walk(abs)) if (!isSuiteFile(f)) yield f;
    return;
  }
  // glob: walk the static prefix
  const parts = abs.split(/[/\\]/);
  const firstGlob = parts.findIndex((p) => /[*?]/.test(p));
  const root = parts.slice(0, firstGlob).join(sep) || sep;
  const re = globToRegex(abs.slice(root.length + 1), { segments: true });
  // Markdown pages (runnable documentation) are read when the pattern asks for them, never with a folder's test files
  for await (const f of walk(root, isDocFile(pattern))) if (re.test(relative(root, f)) && !isSuiteFile(f)) yield f;
}

/** Load all tests defined in one file (single test, `tests:` list, or dataset-expanded template). */
/**
 * The tests of a file; `text` reads that text instead of the file's (an editor's unsaved version of it). With
 * `templates` a test with a `dataset:` stays one test (the template, one per entry of the file) instead of one per
 * record: the flow designer edits the file's own steps, a run needs the expanded ones.
 */
export async function* loadTestsFromFile(path: string, text?: string, opts: { templates?: boolean } = {}): AsyncGenerator<TestCase> {
  if (isDocFile(path)) return yield* docTests(docBlocks(text ?? (await readFile(path, 'utf8'))), path, normalizeTest);
  const data = (await parseFile(path, text)) as Record<string, unknown> | unknown[];
  if (!data) return;
  const rel = path;
  if (Array.isArray(data)) {
    let i = 0;
    for (const t of data) yield normalizeTest(t as Record<string, unknown>, rel, i++);
    return;
  }
  if (isPact(data)) return yield* pactTests(data as Record<string, unknown>, path, normalizeTest);
  if (Array.isArray(data.tests) && !isSuiteFile(path)) {
    // webhook: { path, secret } is read by the webhook server; a bad block is refused here as it is there
    if (data.webhook !== undefined) parseWebhook(data.webhook, path);
    const defaults = (data.defaults ?? {}) as Record<string, unknown>;
    let i = 0;
    for (const t of data.tests as Array<Record<string, unknown>>) {
      const merged = { ...defaults, ...t };
      // a test of the list may carry a dataset: too (what the designer writes when it edits a dataset-driven file)
      if (hasDataset(merged) && !opts.templates) yield* expandDataset(merged, path);
      else yield normalizeTest(stripDataset(merged), rel, i);
      i++;
    }
    return;
  }
  if (hasDataset(data)) {
    if (opts.templates) yield normalizeTest(stripDataset(data), rel, 0);
    else yield* expandDataset(data, path);
    return;
  }
  if (data.type || data.request || data.url || data.query || data.prompt) yield normalizeTest(data, rel, 0);
}

/** A test written with a `dataset:` block (one test per record when it runs). */
export const hasDataset = (t: Record<string, unknown>): boolean => !!t.dataset && typeof t.dataset === 'object' && !Array.isArray(t.dataset);
const stripDataset = (t: Record<string, unknown>): Record<string, unknown> => {
  const { dataset: _d, ...rest } = t;
  return rest;
};

/**
 * A test with a `dataset` becomes one test per record. Records are streamed, so datasets
 * with millions of rows never need to be held in memory.
 */
/** A dataset record's `tags`: a list or a comma-separated text, as trimmed non-empty strings (at most 20, 64 characters each). */
function recordTags(v: unknown): string[] {
  const raw = Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : [];
  return [...new Set(raw.filter((x) => typeof x === 'string' || typeof x === 'number').map((x) => String(x).trim().slice(0, 64)).filter(Boolean))].slice(0, 20);
}

export async function* expandDataset(template: Record<string, unknown>, file: string): AsyncGenerator<TestCase> {
  const ds = template.dataset as DatasetSource & { expectedField?: string; inputField?: string; idField?: string };
  // a file is relative to the test file; a database URL (postgres://, mysql://) stays as it is
  const src: DatasetSource = { ...ds, path: ds.path ? (dbKindOf(ds.path) ? ds.path : resolve(dirname(file), ds.path)) : undefined };
  const expectedField = ds.expectedField ?? 'expected';
  const { dataset: _ignored, ...tpl } = template;
  let i = 0;
  for await (const rec of readDataset(src)) {
    const id = String(rec[ds.idField ?? 'id'] ?? i + 1);
    const t: Record<string, unknown> = { ...tpl, name: `${tpl.name ?? basename(file)} [${id}]`, id: `${slugify(String(tpl.name ?? basename(file)))}:${id}` };
    const vars = { ...rec };
    if (t.type === 'llm' || !t.type) {
      t.input = { ...((tpl.input as object) ?? {}), ...vars };
      if (rec[expectedField] !== undefined) t.expected = rec[expectedField];
    } else if (t.type === 'rag') {
      // a conversation record (turns, or Ragas' user_input as a message list) asks its first user message first
      const convo = turnsOf(rec.turns ?? rec.conversation ?? rec.messages ?? (Array.isArray(rec.user_input) ? rec.user_input : undefined));
      const firstUser = convo?.find((x) => x.role === 'user')?.content;
      t.question = rec.question ?? rec.query ?? rec.input ?? (Array.isArray(rec.user_input) ? undefined : rec.user_input) ?? firstUser ?? tpl.question;
      if (rec.contexts) t.contexts = rec.contexts;
      if (rec.answer) t.answer = rec.answer;
      // the reference answer: the evaluation's expected field, else the names RAG datasets use (Ragas `reference`, DeepEval `expected_output`)
      const reference = rec[expectedField] ?? rec.reference ?? rec.ground_truth ?? rec.expected_output;
      if (reference !== undefined) t.expected = reference;
      if (rec.reference_contexts !== undefined) t.reference_contexts = rec.reference_contexts;
      if (rec.reference_ids !== undefined) t.reference_ids = rec.reference_ids;
      t.vars = vars;
    } else if (t.type === 'agent') {
      t.input = rec[ds.inputField ?? 'input'] ?? tpl.input;
      t.vars = vars;
      // the case's should_call / should_not_call columns become tool checks for this case (AU-19)
      const toolChecks = agentCaseChecks(rec);
      if (toolChecks.length) t.evaluators = [...(Array.isArray(tpl.evaluators) ? tpl.evaluators : []), ...toolChecks];
    } else t.vars = { ...((tpl.vars as object) ?? {}), ...vars };
    // allow evaluators to reference record fields: expected: "{{expected}}"
    t.vars = { ...((t.vars as object) ?? {}), ...vars };
    // a record's own tags (["billing", "edge"] or "billing, edge") join the template's: an evaluation's cases filter by them
    const own = recordTags(rec.tags);
    if (own.length) t.tags = [...new Set([...(Array.isArray(tpl.tags) ? tpl.tags.map(String) : []), ...own])];
    yield { ...normalizeTest(t, file, i), dataKeys: Object.keys(rec) };
    i++;
  }
}

function suiteLimits(d: Record<string, unknown>, path: string): Pick<SuiteConfig, 'maxDurationMs' | 'requires'> {
  const maxDurationMs = runDurationMs(d.maxDuration, `maxDuration: in ${path}`);
  const requires = parseRequires(d.requires, path);
  return { ...(maxDurationMs ? { maxDurationMs } : {}), ...(requires ? { requires } : {}) };
}

export async function loadSuite(path: string): Promise<SuiteConfig> {
  const d = (await parseFile(path)) as Record<string, unknown>;
  if (!d || !Array.isArray(d.tests)) throw new ApsError('ConfigurationError', `Suite ${path} must contain a \`tests\` list of paths`);
  return {
    name: String(d.name ?? basename(path).replace(/\.suite\.(ya?ml|json)$/i, '')),
    description: d.description as string | undefined,
    tests: d.tests as string[],
    setup: d.setup as string[] | undefined,
    teardown: d.teardown as string[] | undefined,
    concurrency: d.concurrency as number | undefined,
    retries: d.retries as number | undefined,
    timeoutMs: (d.timeoutMs ?? d.timeout_ms) as number | undefined,
    ...suiteLimits(d, path),
    environment: d.environment as string | undefined,
    tags: d.tags as string[] | undefined,
    file: path,
    ...(d.expose !== undefined ? { expose: parseExpose(d.expose, path) } : {}),
  };
}

/** Stream every test for a list of path/glob patterns. */
export async function* streamTests(patterns: string[], cwd: string, filter?: { tags?: string[]; grep?: string; ids?: string[] }): AsyncGenerator<TestCase> {
  const seen = new Set<string>();
  const grep = filter?.grep ? compileUserRegex(filter.grep, 'i', 'The --grep pattern') : undefined;
  const ids = filter?.ids ? new Set(filter.ids) : undefined;
  for (const p of patterns) {
    for await (const f of discoverFiles(p, cwd)) {
      if (seen.has(f)) continue;
      seen.add(f);
      for await (const t of loadTestsFromFile(f)) {
        if (filter?.tags?.length && !filter.tags.some((tag) => t.tags?.includes(tag))) continue;
        if (grep && !grep.test(t.name) && !grep.test(t.id ?? '')) continue;
        if (ids && !ids.has(t.id ?? '')) continue;
        yield t;
      }
    }
  }
}

export { isSuiteFile };
