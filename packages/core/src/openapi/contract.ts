import type { ValidateFunction } from 'ajv';
import { parseYaml } from '../util/lazy-yaml.js';
import { ApsError } from '../errors.js';
import { registerCheck, type CheckContext } from '../eval/checks.js';
import type { CheckConfig, CheckResult } from '../model/types.js';
import { compileSchema } from '../util/json-schema.js';
import { BoundedMap } from '../util/collections.js';
import { sha1Hex } from '../util/hash.js';
import { deref, localRef } from '../util/json-ref.js';
import { isSequential, jsonMediaType, mediaSchema, openApiAtLeast, pathOperation, pathOperations, sequenceItems } from './operations.js';

/**
 * Contract testing against an OpenAPI 3.x (or Swagger 2.0) document: the response of a request must
 * be documented for its operation (status code, content type) and its body must match the schema.
 * Used by the `openapi` check.
 */

type Json = Record<string, unknown>;
export interface OpenApiDoc extends Json {
  openapi?: string;
  swagger?: string;
  paths?: Record<string, Json>;
}

/** Parsed documents by content hash: the newest 20 (a spec can be megabytes). */
const docs = new BoundedMap<string, OpenApiDoc>(20);

/** Parse an OpenAPI / Swagger document (YAML or JSON), cached by content. */
/** A share as a percentage with one decimal (100 when there is nothing to cover). */
export const coveragePct = (n: number, d: number) => (d ? Math.round((n / d) * 1000) / 10 : 100);

export function loadOpenApi(text: string): OpenApiDoc {
  const key = sha1Hex(text);
  let d = docs.get(key);
  if (!d) {
    let parsed: unknown;
    try {
      parsed = parseYaml(text);
    } catch (e) {
      throw new ApsError('ValidationError', `The OpenAPI document is not valid YAML or JSON: ${(e as Error).message}`);
    }
    d = parsed as OpenApiDoc;
    if (!d || typeof d !== 'object' || !(d.openapi || d.swagger) || !d.paths) throw new ApsError('ValidationError', 'Not an OpenAPI 3 or Swagger 2 document (no "openapi"/"swagger" version or no "paths")');
    if (typeof d.$self === 'string') ownRefs(d, d);
    if (docs.size > 20) docs.clear();
    docs.set(key, d);
  }
  return d;
}

/** References that name the document by its own address (`$self`) as local ones: the schema validator knows no other. */
function ownRefs(doc: OpenApiDoc, node: unknown, seen = new WeakSet<object>()): void {
  // (a YAML alias is the same object again, and may stand inside itself)
  if (!node || typeof node !== 'object' || seen.has(node)) return;
  seen.add(node);
  const o = node as Json;
  if (typeof o.$ref === 'string') o.$ref = localRef(doc, o.$ref);
  for (const v of Object.values(o)) ownRefs(doc, v, seen);
}

/** Base paths the API is served under (from `servers` or Swagger's `basePath`), longest first. */
export function basePaths(doc: OpenApiDoc): string[] {
  const out = new Set<string>(['']);
  if (typeof doc.basePath === 'string') out.add(doc.basePath.replace(/\/$/, ''));
  for (const s of (doc.servers as Array<{ url?: string; variables?: Record<string, { default?: string }> }>) ?? []) {
    if (!s?.url) continue;
    const url = s.url.replace(/\{(\w+)\}/g, (_m, v: string) => s.variables?.[v]?.default ?? '');
    try {
      out.add(new URL(url, 'http://base.invalid').pathname.replace(/\/$/, ''));
    } catch {
      /* malformed server URL */
    }
  }
  return [...out].sort((a, b) => b.length - a.length);
}

interface OpenApiOperation {
  path: string;
  /** In lower case; one of `additionalOperations` as it is written. */
  method: string;
  /** Where it stands in its path item: `['get']`, `['additionalOperations', 'COPY']`. */
  at: string[];
  operationId?: string;
  operation: Json;
  /** Path parameters taken from the URL. */
  params: Record<string, string>;
}

/** The operation a request maps to: literal paths win over templated ones (`/pets/mine` before `/pets/{id}`). */
export function findOperation(doc: OpenApiDoc, method: string, url: string): OpenApiOperation | undefined {
  let pathname: string;
  try {
    pathname = new URL(url, 'http://base.invalid').pathname;
  } catch {
    return undefined;
  }
  const candidates: Array<OpenApiOperation & { score: number }> = [];
  for (const base of basePaths(doc)) {
    if (base && !(pathname === base || pathname.startsWith(`${base}/`))) continue;
    const rest = pathname.slice(base.length) || '/';
    for (const [path, item0] of Object.entries(doc.paths ?? {})) {
      // (a path item may be a reference into the document)
      const item = deref(doc, item0) as Json | undefined;
      const hitOp = pathOperation(item, method);
      if (!hitOp) continue;
      const { op, at } = hitOp;
      const names: string[] = [];
      // escape everything but the {param} placeholders, which match one path segment (not escapeRegex: the braces must stay as they are for the replace that follows)
      const re = new RegExp(`^${path.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\{([^}]+)\}/g, (_x, name: string) => (names.push(name), '([^/]+)'))}/?$`);
      const hit = re.exec(rest);
      if (!hit) continue;
      const params = Object.fromEntries(names.map((n, i) => [n, decodeURIComponent(hit[i + 1]!)]));
      candidates.push({ path, method: at.at(-1)!, at, operationId: op.operationId as string | undefined, operation: op, params, score: names.length * 1000 - base.length });
    }
    if (candidates.length) break;
  }
  candidates.sort((a, b) => a.score - b.score);
  const best = candidates[0];
  if (!best) return undefined;
  const { score: _s, ...op } = best;
  return op;
}

/** An operation by its operationId. */
function operationById(doc: OpenApiDoc, operationId: string): OpenApiOperation | undefined {
  for (const [path, item0] of Object.entries(doc.paths ?? {}))
    for (const { op, at } of pathOperations(deref(doc, item0))) if (op.operationId === operationId) return { path, method: at.at(-1)!, at, operationId, operation: op, params: {} };
  return undefined;
}

/** OpenAPI 3.0 schema → JSON Schema: `nullable` becomes a null type; everything else is compatible. */
function toJsonSchema(s: unknown): unknown {
  if (Array.isArray(s)) return s.map(toJsonSchema);
  if (!s || typeof s !== 'object') return s;
  const o = Object.fromEntries(Object.entries(s as Json).map(([k, v]) => [k, toJsonSchema(v)])) as Json;
  if (o.nullable === true) {
    delete o.nullable;
    if (typeof o.type === 'string') o.type = [o.type, 'null'];
    else if (Array.isArray(o.type)) o.type = [...new Set([...(o.type as string[]), 'null'])];
    else return { anyOf: [o, { type: 'null' }] };
  }
  return o;
}

/** What is wrong with a value against a schema of the document (empty when it matches); for the linter's example checks. */
export function schemaProblems(doc: OpenApiDoc, schema: unknown, value: unknown): string[] {
  // the schema's $refs resolve against the document's sections, so they are part of the key
  const key = 'v:' + sha1Hex(JSON.stringify([schema, doc.components ?? null, doc.definitions ?? null]));
  const v = validator(doc, schema, key);
  if (v(value)) return [];
  return (v.errors ?? []).slice(0, 5).map((e) => `${e.instancePath || '(the value)'} ${e.message ?? 'is not valid'}`.trim());
}

/**
 * A hash of the sections a schema's `$ref`s resolve against (`components`, `definitions`), once per parsed document: it is
 * part of every validator's key, so a validator compiled before a referenced schema changed is never used for the new document.
 */
const sectionHashes = new WeakMap<object, string>();
function sectionsKey(doc: OpenApiDoc): string {
  let h = sectionHashes.get(doc);
  if (h === undefined) {
    h = sha1Hex(JSON.stringify([doc.components ?? null, doc.definitions ?? null]));
    sectionHashes.set(doc, h);
  }
  return h;
}

/** A reference of the document that cannot be followed (another file, a missing target): the text of the `$ref`, else undefined. */
function unresolvedRef(doc: OpenApiDoc, node: unknown): string | undefined {
  const ref = (node as { $ref?: unknown } | undefined)?.$ref;
  if (typeof ref !== 'string') return undefined;
  const target = deref(doc, node);
  return !target || typeof target !== 'object' || !Object.keys(target as object).length ? ref : undefined;
}

function validator(doc: OpenApiDoc, schema: unknown, key: string): ValidateFunction {
  // references (#/components/…, #/definitions/…) resolve against the document's own sections
  return compileSchema(() => ({ ...(toJsonSchema(schema) as Json), components: toJsonSchema(doc.components ?? {}), definitions: toJsonSchema(doc.definitions ?? {}) }), key);
}

export interface ContractResult {
  passed: boolean;
  message: string;
  operation?: string;
  errors: string[];
}

/** Check a response against the operation's documented responses. */
export function validateAgainstOpenApi(
  doc: OpenApiDoc,
  req: { method: string; url: string },
  res: { status: number; contentType?: string; body: unknown; text?: string },
  opts: { operationId?: string } = {},
): ContractResult {
  const op = opts.operationId ? operationById(doc, opts.operationId) : findOperation(doc, req.method, req.url);
  if (!op) {
    const what = opts.operationId ? `operationId "${opts.operationId}"` : `${req.method.toUpperCase()} ${safePath(req.url)}`;
    return { passed: false, message: `${what} is not in the OpenAPI document`, errors: [] };
  }
  const label = `${op.method.toUpperCase()} ${op.path}${op.operationId ? ` (${op.operationId})` : ''}`;
  const responses = (op.operation.responses ?? {}) as Record<string, Json>;
  const code = String(res.status);
  const written = responses[code] ?? responses[`${code[0]}XX`] ?? responses[`${code[0]}xx`] ?? responses.default;
  // a response is often a reference (`$ref: '#/components/responses/NotFound'`): the check is against what it points at
  const lost = unresolvedRef(doc, written);
  if (lost) return { passed: false, operation: label, errors: [], message: `the ${res.status} response of ${label} is a reference that cannot be followed (${lost}): only references inside the document are read, so the body was not checked` };
  const documented = deref(doc, written) as Json | undefined;
  if (!documented) return { passed: false, operation: label, errors: [], message: `status ${res.status} is not documented for ${label} (documented: ${Object.keys(responses).join(', ') || 'none'})` };

  // OpenAPI 3: content by media type; Swagger 2: one schema
  let schema: unknown;
  let itemSchema: unknown;
  const ct = (res.contentType ?? '').split(';')[0]!.trim().toLowerCase();
  const content = documented.content as Record<string, Json> | undefined;
  if (content && Object.keys(content).length) {
    const type = ct.split('/')[0];
    const media = deref(doc, content[ct] ?? content[`${type}/*`] ?? content['*/*'] ?? (/[+/]json$/.test(ct) ? Object.entries(content).find(([k]) => /json/.test(k))?.[1] : undefined)) as Json | undefined;
    if (!media) {
      const empty = res.text === '' || res.body === '' || res.body === undefined;
      if (empty && !ct) return { passed: true, operation: label, errors: [], message: `status ${res.status} documented for ${label} (no body)` };
      return { passed: false, operation: label, errors: [], message: `content type "${ct || 'none'}" is not documented for ${label} ${res.status} (documented: ${Object.keys(content).join(', ')})` };
    }
    schema = media.schema;
    itemSchema = media.itemSchema;
  } else if (doc.swagger) schema = documented.schema;
  // a sequence (OpenAPI 3.2): `itemSchema` is about each item, `schema` about the list of them
  if (isSequential(ct) && (itemSchema || (schema && openApiAtLeast(doc, '3.2')))) return validateSequence(doc, label, res, ct, code, schema, itemSchema);
  if (!schema) return { passed: true, operation: label, errors: [], message: `status ${res.status} documented for ${label} (no schema to check the body against)` };

  let data = res.body;
  if (typeof data === 'string' && /json/.test(ct)) {
    try {
      data = JSON.parse(data);
    } catch {
      return { passed: false, operation: label, errors: [], message: `the body is not valid JSON, but ${label} documents a JSON schema` };
    }
  }
  const pointer = `${op.path}|${op.method}|${code}|${ct}`;
  // (the sections the schema's references point into are part of the key: a changed component is a new validator)
  const v = validator(doc, schema, `${sha1Hex(JSON.stringify(doc.info ?? {}) + JSON.stringify(schema))}|${sectionsKey(doc)}|${pointer}`);
  const ok = v(data) as boolean;
  const errors = ok ? [] : (v.errors ?? []).map((e) => `${e.instancePath || '$'} ${e.message}${e.params && 'additionalProperty' in e.params ? ` (${String(e.params.additionalProperty)})` : ''}${e.params && 'allowedValues' in e.params ? `: ${(e.params.allowedValues as unknown[]).join(', ')}` : ''}`);
  return {
    passed: ok,
    operation: label,
    errors,
    message: ok ? `matches ${label} ${written === responses[code] ? res.status : 'response'} schema` : `does not match ${label} ${res.status} schema: ${errors.slice(0, 5).join('; ')}`,
  };
}

/** Check the items of a stream, read from the text of the body. */
function validateSequence(doc: OpenApiDoc, label: string, res: { status: number; body: unknown; text?: string }, ct: string, code: string, schema: unknown, itemSchema: unknown): ContractResult {
  const text = res.text ?? (typeof res.body === 'string' ? res.body : undefined);
  if (text === undefined) return { passed: true, operation: label, errors: [], message: `status ${res.status} documented for ${label} (the text of the stream was not kept, so its items were not checked)` };
  const { items, problem } = sequenceItems(ct, text);
  const errors = problem ? [problem] : [];
  const check = (s: unknown, values: unknown[], name: (i: number) => string) => {
    const v = validator(doc, s, `${sha1Hex(JSON.stringify(s))}|${sectionsKey(doc)}|${label}|${code}|${ct}`);
    for (const [i, value] of values.entries()) {
      if (errors.length >= 50) return;
      if (!v(value)) errors.push(...(v.errors ?? []).map((e) => `${name(i)}${e.instancePath} ${e.message}`));
    }
  };
  if (itemSchema) check(itemSchema, items, (i) => `item ${i + 1}: `);
  if (schema && !problem) check(schema, [items], () => 'the sequence: ');
  const count = `${items.length} item${items.length === 1 ? '' : 's'}`;
  return { passed: !errors.length, operation: label, errors, message: errors.length ? `does not match ${label} ${res.status} schema: ${errors.slice(0, 5).join('; ')}` : `matches ${label} ${res.status} schema (${count})` };
}

const safePath = (url: string) => {
  try {
    return new URL(url, 'http://base.invalid').pathname;
  } catch {
    return url;
  }
};

/**
 * `openapi` check: `spec` is a workspace file (openapi.yaml) or the document itself; `operationId`
 * is optional (by default the operation is found from the request's method and URL).
 */
registerCheck('openapi', (cfg: CheckConfig, ctx: CheckContext): CheckResult => {
  const res = (passed: boolean, message: string, extra: Partial<CheckResult> = {}): CheckResult => ({ type: cfg.type, name: cfg.name ?? 'OpenAPI contract', passed, source: 'deterministic', message, ...extra });
  if (!ctx.request) return res(false, 'The openapi check applies to HTTP requests');
  let doc: OpenApiDoc;
  try {
    if (cfg.spec && typeof cfg.spec === 'object') doc = cfg.spec as OpenApiDoc;
    else if (typeof cfg.spec === 'string' && cfg.spec.trim()) {
      if (!ctx.readFile) return res(false, 'OpenAPI files can only be read inside a workspace; put the document inline in "spec"');
      doc = loadOpenApi(ctx.readFile(cfg.spec));
    } else return res(false, 'Set "spec" to the OpenAPI document (a workspace file such as openapi.yaml)');
  } catch (e) {
    return res(false, `Could not load the OpenAPI document: ${(e as Error).message}`);
  }
  const r = validateAgainstOpenApi(doc, ctx.request, { status: ctx.status ?? 0, contentType: ctx.headers?.find(([k]) => k.toLowerCase() === 'content-type')?.[1], body: ctx.body, text: ctx.text }, { operationId: typeof cfg.operationId === 'string' ? cfg.operationId : undefined });
  return res(r.passed, r.message, { metadata: { operation: r.operation, errors: r.errors.slice(0, 50) } });
});

/**
 * The JSON Schema of the body a request should send, from the operation its method and URL map to: an OpenAPI 3
 * `requestBody` (application/json, or the first JSON-like content type) or a Swagger 2 body parameter. `$ref`s stay
 * as written, with the document's components / definitions beside the schema, so a JSON editor can follow them.
 */
export function requestBodySchema(doc: OpenApiDoc, method: string, url: string): { schema: Json; contentType: string; operationId?: string; path: string; summary?: string } | undefined {
  const op = findOperation(doc, method, url);
  if (!op) return undefined;
  const o = op.operation;
  let schema: Json | undefined;
  let contentType = 'application/json';
  const content = (deref(doc, o.requestBody) as { content?: Record<string, { schema?: Json }> } | undefined)?.content;
  if (content) {
    const ct = jsonMediaType(content) ?? Object.keys(content)[0];
    if (ct) {
      contentType = ct;
      schema = mediaSchema(doc, content[ct]);
    }
  } else {
    const body = ((o.parameters as Array<{ in?: string; schema?: Json }> | undefined) ?? []).map((p) => deref(doc, p) as { in?: string; schema?: Json } | undefined).find((p) => p?.in === 'body');
    schema = body?.schema;
  }
  if (!schema || typeof schema !== 'object') return undefined;
  const extra: Json = {};
  if (doc.components) extra.components = doc.components;
  if (doc.definitions) extra.definitions = doc.definitions;
  return { schema: { ...schema, ...extra }, contentType, operationId: op.operationId, path: `${op.method.toUpperCase()} ${op.path}`, summary: typeof o.summary === 'string' ? o.summary : undefined };
}
