import { exampleValue, isOpenApiMethod, openApiAtLeast, pathOperations } from './operations.js';
import type { Node, Pair, YAMLMap } from 'yaml';
import { isMap, isScalar, isSeq, lineCounter, parseDocument } from '../util/lazy-yaml.js';
import { schemaProblems, type OpenApiDoc } from './contract.js';
import { jsonPointerGet, localRef } from '../util/json-ref.js';
import { findLintRules, readLintRulesFile, runLintRules, type LintRuleset } from './lint-rules.js';

/**
 * Lint an OpenAPI 3.x / Swagger 2.0 document: mistakes that break tools and clients (a $ref to nothing, a path
 * parameter nobody declares, two operations with one operationId, a security scheme that isn't defined, an example
 * that doesn't match its schema) and gaps that make an API hard to use (no operationId, no success response, a
 * response without a schema). Every problem has its place in the text (line and column) for the editor, the CLI
 * (`testpion openapi-lint`) and agents (`openapi_lint`).
 */
export type OpenApiLintSeverity = 'error' | 'warning' | 'info';

interface OpenApiLintProblem {
  rule: string;
  severity: OpenApiLintSeverity;
  message: string;
  /** `GET /pets/{id}`, `components.schemas.Pet`, `info` … */
  where: string;
  /** 1-based, for the editor. */
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
}

export interface OpenApiLintResult {
  problems: OpenApiLintProblem[];
  counts: Record<OpenApiLintSeverity, number>;
  operations: number;
}

interface OpenApiLintRule {
  id: string;
  severity: OpenApiLintSeverity;
  description: string;
}

export const OPENAPI_LINT_RULES: OpenApiLintRule[] = [
  { id: 'syntax', severity: 'error', description: 'The document is valid YAML or JSON and is an OpenAPI 3 or Swagger 2 document.' },
  { id: 'info', severity: 'error', description: 'info has a title and a version.' },
  { id: 'ref-unresolved', severity: 'error', description: 'Every local $ref points at something in the document.' },
  { id: 'path-ambiguous', severity: 'error', description: 'Two paths that differ only in their parameter names (/pets/{id} and /pets/{petId}) are the same path.' },
  { id: 'path-param-undeclared', severity: 'error', description: 'Every {parameter} in a path is declared as a path parameter.' },
  { id: 'path-param-unused', severity: 'error', description: 'Every path parameter appears in the path.' },
  { id: 'path-param-required', severity: 'error', description: 'Path parameters are required: true.' },
  { id: 'parameter-duplicate', severity: 'error', description: 'An operation does not declare the same parameter (name and in) twice.' },
  { id: 'operation-id-unique', severity: 'error', description: 'operationIds are unique (code generators and links use them).' },
  { id: 'operation-responses', severity: 'error', description: 'Every operation documents at least one response.' },
  { id: 'security-scheme-defined', severity: 'error', description: 'Security requirements name defined security schemes.' },
  { id: 'additional-operations', severity: 'error', description: 'additionalOperations (3.2) has no method that has a field of its own (post, query …).' },
  { id: 'querystring-parameter', severity: 'error', description: 'A parameter in: querystring (3.2) has one content entry, is the only one, and stands beside no in: query parameter.' },
  { id: 'tag-parent', severity: 'error', description: "A tag's parent (3.2) is a declared tag, and tags are not each other's parents." },
  { id: 'example-fields', severity: 'error', description: 'An example does not have fields that exclude each other (value and dataValue, serializedValue and externalValue …).' },
  { id: 'openapi-version', severity: 'warning', description: 'Fields of OpenAPI 3.2 stand in a document that says openapi: 3.2 (older tools ignore them).' },
  { id: 'example-valid', severity: 'warning', description: 'Examples match their schema.' },
  { id: 'operation-id', severity: 'warning', description: 'Every operation has an operationId.' },
  { id: 'operation-success-response', severity: 'warning', description: 'Every operation documents a success (2xx / 3xx) or default response.' },
  { id: 'response-schema', severity: 'warning', description: 'A success response with content has a schema.' },
  { id: 'request-body-on-get', severity: 'warning', description: 'GET, HEAD and DELETE have no request body (many clients and proxies drop it).' },
  { id: 'path-trailing-slash', severity: 'warning', description: 'Paths do not end with a slash.' },
  { id: 'server-not-https', severity: 'warning', description: 'Servers other than localhost use https.' },
  { id: 'operation-summary', severity: 'info', description: 'Every operation has a summary or a description.' },
  { id: 'parameter-description', severity: 'info', description: 'Every parameter says what it is (an AI agent, or a developer, guesses otherwise).' },
  { id: 'error-responses', severity: 'info', description: 'Every operation documents how it fails: a 4xx or 5xx response, or a default one.' },
  { id: 'operation-tags', severity: 'info', description: 'Every operation has a tag, and tags used are declared at the top.' },
  { id: 'servers', severity: 'info', description: 'The document names its servers.' },
  { id: 'component-unused', severity: 'info', description: 'Every component is used somewhere.' },
];

/** The lint rules a team keeps in its workspace (`.spectral.yaml`), when it does. */
export const workspaceLintRules = (root: string): LintRuleset | undefined => findLintRules(root, OPENAPI_LINT_RULES.map((r) => r.id));
/** The same from a file somebody names. */
export const lintRulesOf = (file: string): LintRuleset | undefined => readLintRulesFile(file, OPENAPI_LINT_RULES.map((r) => r.id));
export type { LintRuleset };

type Json = Record<string, any>;
type Seg = string | number;

const RANK: Record<OpenApiLintSeverity, number> = { error: 0, warning: 1, info: 2 };

export function lintOpenApi(text: string, opts: { disable?: string[]; minSeverity?: OpenApiLintSeverity; /** The team's rules (lint-rules.ts). */ ruleset?: LintRuleset } = {}): OpenApiLintResult {
  const severityOf = new Map(OPENAPI_LINT_RULES.map((r) => [r.id, r.severity]));
  const off = new Set(opts.disable ?? []);
  const set = opts.ruleset;
  if (set && !set.builtIn) for (const r of OPENAPI_LINT_RULES) if (!(r.id in set.levels)) off.add(r.id);
  for (const [id, level] of Object.entries(set?.levels ?? {})) level === 'off' ? off.add(id) : severityOf.set(id, level);
  const min = RANK[opts.minSeverity ?? 'info'];
  const problems: OpenApiLintProblem[] = [];
  const lc = lineCounter();
  const yd = parseDocument(text, { lineCounter: lc, prettyErrors: false, uniqueKeys: false });

  const pos = (offset: number) => lc.linePos(Math.max(0, Math.min(offset, text.length)));
  /** The pair of a key in a map: found by a scan for a small map, through an index (built once, the first of a duplicate key wins) for a big one such as `paths`. */
  const keyIndex = new WeakMap<object, Map<string, Pair>>();
  const pairOf = (node: YAMLMap, seg: Seg): Pair | undefined => {
    const name = String(seg);
    const keyOf = (p: Pair) => (isScalar(p.key) ? String(p.key.value) : String(p.key));
    if (node.items.length < 32) return node.items.find((p) => keyOf(p) === name);
    let index = keyIndex.get(node);
    if (!index) {
      index = new Map();
      for (const p of node.items) {
        const k = keyOf(p);
        if (!index.has(k)) index.set(k, p);
      }
      keyIndex.set(node, index);
    }
    return index.get(name);
  };
  /** The place of a key (or of the deepest part of the path that exists). */
  // (the end of the first line is where a problem with no place of its own points; found once: a document of one line is scanned whole)
  const firstLineEnd = Math.min(text.length, (text.indexOf('\n') + 1 || text.length + 1) - 1);
  const locate = (path: Seg[]) => {
    let node: unknown = yd.contents;
    let range: [number, number] = [0, firstLineEnd];
    for (const seg of path) {
      if (isMap(node)) {
        const pair = pairOf(node, seg);
        if (!pair) break;
        const k = pair.key as Node | undefined;
        if (k?.range) range = [k.range[0], k.range[1]];
        node = pair.value;
      } else if (isSeq(node) && typeof seg === 'number' && node.items[seg]) {
        const it = node.items[seg] as Node;
        if (it.range) range = [it.range[0], Math.min(it.range[1], it.range[0] + 80)];
        node = it;
      } else break;
    }
    const a = pos(range[0]);
    const b = pos(range[1]);
    return { line: a.line, column: a.col, endLine: b.line, endColumn: b.line === a.line ? Math.max(b.col, a.col + 1) : b.col };
  };
  const add = (rule: string, message: string, path: Seg[], where: string) => {
    const severity = severityOf.get(rule) ?? 'warning';
    if (off.has(rule) || RANK[severity] > min) return;
    problems.push({ rule, severity, message, where, ...locate(path) });
  };

  const done = (operations = 0): OpenApiLintResult => {
    problems.sort((a, b) => a.line - b.line || a.column - b.column);
    const counts = { error: 0, warning: 0, info: 0 };
    for (const p of problems) counts[p.severity]++;
    return { problems, counts, operations };
  };

  if (yd.errors.length) {
    for (const e of yd.errors.slice(0, 5)) {
      const at = pos(e.pos[0]);
      if (!off.has('syntax'))
        problems.push({ rule: 'syntax', severity: 'error', message: e.message.split('\n')[0]!, where: 'document', line: at.line, column: at.col, endLine: at.line, endColumn: at.col + 1 });
    }
    return done();
  }
  const doc = yd.toJS({ maxAliasCount: 1000 }) as Json;
  if (!doc || typeof doc !== 'object' || !(doc.openapi || doc.swagger)) {
    add('syntax', 'Not an OpenAPI 3 or Swagger 2 document: there is no "openapi" (or "swagger") version', [], 'document');
    return done();
  }
  if (!doc.paths || typeof doc.paths !== 'object') {
    add('syntax', 'The document has no "paths"', [doc.openapi ? 'openapi' : 'swagger'], 'document');
    return done();
  }
  const v2 = !!doc.swagger;

  // info
  if (!doc.info?.title) add('info', 'info has no title', doc.info ? ['info'] : [], 'info');
  if (!doc.info?.version) add('info', 'info has no version', doc.info ? ['info'] : [], 'info');

  // servers
  const servers: Array<{ url?: string }> = v2
    ? doc.host
      ? [{ url: `${(doc.schemes as string[] | undefined)?.[0] ?? 'https'}://${doc.host}` }]
      : []
    : ((doc.servers as Array<{ url?: string }>) ?? []);
  if (!servers.length) add('servers', v2 ? 'No host: clients must be told where the API is' : 'No servers: clients must be told where the API is', [v2 ? 'swagger' : 'openapi'], 'servers');
  servers.forEach((s, i) => {
    if (s?.url && /^http:\/\//i.test(s.url) && !/^http:\/\/(localhost|127\.|\[::1\]|0\.0\.0\.0)/i.test(s.url))
      add('server-not-https', `${s.url} is plain http: credentials and data travel unencrypted`, v2 ? ['host'] : ['servers', i, 'url'], 'servers');
  });

  // $refs: every local one resolves; remember what is used
  const used = new Set<string>();
  const resolve = (ref: string): unknown => jsonPointerGet(doc, ref);
  const v32 = openApiAtLeast(doc, '3.2');
  const needs32 = (what: string, path: Seg[]) => {
    if (!v32 && !v2) add('openapi-version', `${what} is new in OpenAPI 3.2, and this document says ${String(doc.openapi)}: tools read it as it was before`, path, where(path));
  };
  const walk = (node: unknown, path: Seg[], depth: number) => {
    if (depth > 60 || !node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach((x, i) => walk(x, [...path, i], depth + 1));
    const o = node as Json;
    if (typeof o.$ref === 'string') {
      const ref = localRef(doc, o.$ref);
      if (ref.startsWith('#/')) {
        used.add(ref);
        if (resolve(ref) === undefined) add('ref-unresolved', `${o.$ref} points at nothing in this document`, [...path, '$ref'], where(path));
      }
    }
    for (const [k, v] of Object.entries(o)) {
      // example values are literal data, not the document (a property named "example" or "value" is a schema)
      const literal = (k === 'example' && path.at(-1) !== 'properties') || ((k === 'value' || k === 'dataValue') && path.at(-2) === 'examples');
      if (!literal) walk(v, [...path, k], depth + 1);
    }
  };
  function where(path: Seg[]): string {
    if (path[0] === 'paths' && typeof path[1] === 'string') {
      if (path[2] === 'additionalOperations' && typeof path[3] === 'string') return `${path[3]} ${path[1]}`;
      return typeof path[2] === 'string' && isOpenApiMethod(path[2]) ? `${path[2].toUpperCase()} ${path[1]}` : path[1];
    }
    return path.slice(0, 3).join('.') || 'document';
  }
  walk(doc, [], 0);
  const deref = (x: any, seen = 0): any => (x && typeof x.$ref === 'string' && seen < 20 ? deref(resolve(localRef(doc, x.$ref)), seen + 1) : x);

  // components
  const sections: Array<[string, Json | undefined, Seg[]]> = v2
    ? [
        ['definitions', doc.definitions, ['definitions']],
        ['parameters', doc.parameters, ['parameters']],
        ['responses', doc.responses, ['responses']],
      ]
    : ['schemas', 'parameters', 'responses', 'requestBodies', 'headers', 'examples', 'mediaTypes'].map((k) => [k, doc.components?.[k], ['components', k]] as [string, Json | undefined, Seg[]]);
  const schemes: Json = (v2 ? doc.securityDefinitions : doc.components?.securitySchemes) ?? {};

  // security requirements, at the top and per operation
  const usedSchemes = new Set<string>();
  const checkSecurity = (reqs: unknown, path: Seg[], label: string) => {
    if (!Array.isArray(reqs)) return;
    reqs.forEach((r, i) => {
      for (const name of Object.keys((r as Json) ?? {})) {
        // (3.2 names a scheme by its address too: one outside the document is not looked at)
        const own = name in schemes ? name : /^#\/components\/securitySchemes\/([^/]+)$/.exec(localRef(doc, name))?.[1];
        usedSchemes.add(own ?? name);
        if (!own && v32 && /[:/]/.test(name)) continue;
        if (!own || !(own in schemes)) add('security-scheme-defined', `Security scheme "${name}" is not defined in ${v2 ? 'securityDefinitions' : 'components.securitySchemes'}`, [...path, i, name], label);
      }
    });
  };
  checkSecurity(doc.security, ['security'], 'security');

  // examples against their schemas
  const checkExample = (schema: unknown, value: unknown, path: Seg[], label: string) => {
    if (!schema || value === undefined) return;
    let errs: string[] = [];
    try {
      errs = schemaProblems(doc as OpenApiDoc, deref(schema), value);
    } catch {
      return; // a schema the validator can't compile is not the example's fault
    }
    if (errs.length) add('example-valid', `The example does not match its schema: ${errs.join('; ')}`, path, label);
  };
  if (!v2)
    for (const [name, s] of Object.entries((doc.components?.schemas as Json) ?? {}))
      if (s && typeof s === 'object' && (s as Json).example !== undefined) checkExample(s, (s as Json).example, ['components', 'schemas', name, 'example'], `components.schemas.${name}`);

  // tags under tags
  const tagList = (Array.isArray(doc.tags) ? doc.tags : []) as Json[];
  const parentOf = new Map(tagList.filter((t) => t && typeof t.parent === 'string').map((t) => [String(t.name), String(t.parent)]));
  tagList.forEach((t, i) => {
    if (typeof t?.parent !== 'string') return;
    const tat: Seg[] = ['tags', i, 'parent'];
    needs32('parent of a tag', tat);
    if (!tagList.some((x) => x?.name === t.parent)) return add('tag-parent', `Tag "${t.name}" stands under "${t.parent}", which is not declared in the top-level tags`, tat, 'tags');
    const seen = new Set<string>();
    for (let n: string | undefined = String(t.name); n !== undefined; n = parentOf.get(n)) {
      if (seen.has(n)) return n === t.name ? add('tag-parent', `Tag "${t.name}" stands under itself: ${[...seen, n].join(' → ')}`, tat, 'tags') : undefined;
      seen.add(n);
    }
  });

  // operations
  const tagsDeclared = new Set(((doc.tags as Array<{ name?: string }>) ?? []).map((t) => t?.name));
  const opIds = new Map<string, string>();
  const shapes = new Map<string, string>();
  let operations = 0;
  for (const [path, item0] of Object.entries(doc.paths as Json)) {
    const item = deref(item0) as Json;
    if (!item || typeof item !== 'object') continue;
    const at: Seg[] = ['paths', path];
    if (path.length > 1 && path.endsWith('/')) add('path-trailing-slash', `${path} ends with a slash`, at, path);
    const shape = path.replace(/\{[^}]+\}/g, '{}').replace(/\/$/, '');
    const same = shapes.get(shape);
    if (same && same !== path) add('path-ambiguous', `${path} is the same path as ${same}: only the parameter names differ`, at, path);
    else shapes.set(shape, path);
    const template = [...path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]!);
    const pathParams = ((item.parameters as unknown[]) ?? []).map((p, i) => ({ p: deref(p) as Json, at: [...at, 'parameters', i] as Seg[] }));

    for (const m of Object.keys((item.additionalOperations as Json) ?? {}))
      if (isOpenApiMethod(m)) add('additional-operations', `${m} has a field of its own: write it as ${m.toLowerCase()}, beside additionalOperations`, [...at, 'additionalOperations', m], `${m} ${path}`);
    if (item.additionalOperations) needs32('additionalOperations', [...at, 'additionalOperations']);
    if (item.query) needs32('A query operation', [...at, 'query']);

    for (const { method, op, at: place } of pathOperations(item)) {
      const m = method.toLowerCase();
      operations++;
      const label = `${method} ${path}`;
      const oat: Seg[] = [...at, ...place];
      const own = ((op.parameters as unknown[]) ?? []).map((p, i) => ({ p: deref(p) as Json, at: [...oat, 'parameters', i] as Seg[] }));
      // an operation's parameter replaces the path item's one of the same name and place
      const params = [...own, ...pathParams.filter((x) => !own.some((o) => o.p?.name === x.p?.name && o.p?.in === x.p?.in))];
      const seen = new Set<string>();
      for (const { p, at: pat } of own) {
        if (!p) continue;
        const key = `${p.in}:${p.name}`;
        if (seen.has(key)) add('parameter-duplicate', `Parameter "${p.name}" (in ${p.in}) is declared twice`, pat, label);
        seen.add(key);
      }
      const whole = params.filter((x) => x.p?.in === 'querystring');
      for (const [i, { p, at: pat }] of whole.entries()) {
        needs32('in: querystring', pat);
        if (Object.keys((p.content as Json) ?? {}).length !== 1) add('querystring-parameter', `"${p.name}" is the whole query string: it needs content with exactly one media type (and no schema)`, pat, label);
        if (i) add('querystring-parameter', `${label} describes its whole query string twice`, pat, label);
        else if (params.some((x) => x.p?.in === 'query')) add('querystring-parameter', `${label} has a parameter for its whole query string and others in: query: one or the other`, pat, label);
      }
      for (const name of template)
        if (!params.some((x) => x.p?.in === 'path' && x.p?.name === name)) add('path-param-undeclared', `{${name}} is in the path but not declared as a path parameter`, oat, label);
      for (const { p, at: pat } of params) {
        if (p?.in !== 'path') continue;
        if (!template.includes(p.name)) add('path-param-unused', `Path parameter "${p.name}" is not in the path ${path}`, pat, label);
        if (p.required !== true) add('path-param-required', `Path parameter "${p.name}" must be required: true`, pat, label);
      }
      for (const { p, at: pat } of own) if (p && p.example !== undefined && p.schema) checkExample(p.schema, p.example, [...pat, 'example'], label);
      for (const { p, at: pat } of own) if (p && typeof p.name === 'string' && !String(p.description ?? '').trim() && !(p.schema as Json | undefined)?.description) add('parameter-description', `Parameter "${p.name}" of ${label} has no description`, pat, label);

      if (typeof op.operationId === 'string' && op.operationId) {
        const before = opIds.get(op.operationId);
        if (before) add('operation-id-unique', `operationId "${op.operationId}" is also used by ${before}`, [...oat, 'operationId'], label);
        else opIds.set(op.operationId, label);
      } else add('operation-id', `${label} has no operationId`, oat, label);
      if (!op.summary && !op.description) add('operation-summary', `${label} has no summary or description`, oat, label);
      const tags = (op.tags as string[]) ?? [];
      if (!tags.length) add('operation-tags', `${label} has no tag`, oat, label);
      else if (tagsDeclared.size) for (const t of tags) if (!tagsDeclared.has(t)) add('operation-tags', `Tag "${t}" is not declared in the top-level tags`, [...oat, 'tags'], label);

      if (['get', 'head', 'delete'].includes(m)) {
        if (!v2 && op.requestBody) add('request-body-on-get', `${m.toUpperCase()} with a request body: many clients and proxies drop it`, [...oat, 'requestBody'], label);
        if (v2 && params.some((x) => x.p?.in === 'body')) add('request-body-on-get', `${m.toUpperCase()} with a body parameter: many clients and proxies drop it`, oat, label);
      }
      if (!v2 && op.requestBody) {
        const rb = deref(op.requestBody) as Json;
        for (const [mt, media] of Object.entries((rb?.content as Json) ?? {})) mediaExamples(deref(media) as Json, [...oat, 'requestBody', 'content', mt], label);
      }

      const responses = op.responses as Json | undefined;
      if (!responses || !Object.keys(responses).length) add('operation-responses', `${label} documents no response`, oat, label);
      else {
        const codes = Object.keys(responses);
        if (!codes.some((c) => /^[45]/.test(c) || c === 'default')) add('error-responses', `${label} documents no error response (4xx or 5xx) or default: callers cannot tell how it fails`, [...oat, 'responses'], label);
        if (!codes.some((c) => /^[23]/.test(c) || c === 'default')) add('operation-success-response', `${label} documents no success response (2xx / 3xx) or default`, [...oat, 'responses'], label);
        for (const code of codes) {
          const r = deref(responses[code]) as Json;
          if (!r || v2) continue;
          for (const [mt, media0] of Object.entries((r.content as Json) ?? {})) {
            const media = deref(media0) as Json;
            if (/^2/.test(code) && code !== '204' && !media?.schema && !media?.itemSchema && !/^(text\/|application\/octet-stream|\*\/\*)/.test(mt))
              add('response-schema', `The ${code} response (${mt}) has no schema`, [...oat, 'responses', code, 'content', mt], label);
            mediaExamples(media, [...oat, 'responses', code, 'content', mt], label);
          }
        }
      }
      checkSecurity(op.security, [...oat, 'security'], label);
    }
  }

  function mediaExamples(media: Json | undefined, at: Seg[], label: string) {
    if (!media) return;
    if (media.itemSchema) needs32('itemSchema', [...at, 'itemSchema']);
    for (const [name, ex0] of Object.entries((media.examples as Json) ?? {})) {
      const ex = deref(ex0) as Json;
      const has = ['value', 'dataValue', 'serializedValue', 'externalValue'].filter((k) => ex?.[k] !== undefined);
      if (has.includes('dataValue') || has.includes('serializedValue')) needs32(has.includes('dataValue') ? 'dataValue' : 'serializedValue', [...at, 'examples', name]);
      // (dataValue goes with the text form of the same example)
      if (has.length > 1 && !(has.length === 2 && has[0] === 'dataValue')) add('example-fields', `The example "${name}" has ${has.join(' and ')}: they exclude each other`, [...at, 'examples', name], label);
    }
    if (!media.schema) return;
    if (media.example !== undefined) checkExample(media.schema, media.example, [...at, 'example'], label);
    for (const [name, ex0] of Object.entries((media.examples as Json) ?? {})) {
      const ex = deref(ex0) as Json;
      const v = exampleValue(ex);
      if (v && 'value' in v) checkExample(media.schema, v.value, [...at, 'examples', name], label);
    }
  }

  // components nobody uses
  for (const [kind, entries, base] of sections) {
    for (const name of Object.keys(entries ?? {})) {
      const ref = `#/${base.join('/')}/${name.replace(/~/g, '~0').replace(/\//g, '~1')}`;
      if (!used.has(ref)) add('component-unused', `${base.join('.')}.${name} is not used`, [...base, name], `${base.join('.')}.${name}`);
    }
    void kind;
  }
  for (const name of Object.keys(schemes))
    if (!usedSchemes.has(name))
      add('component-unused', `Security scheme "${name}" is not used by any security requirement`, [...(v2 ? ['securityDefinitions'] : ['components', 'securitySchemes']), name], 'security');

  if (set) {
    const put = (rule: string, severity: OpenApiLintSeverity, message: string, path: Seg[]) => {
      if (!off.has(rule) && RANK[severity] <= min) problems.push({ rule, severity, message, where: where(path), ...locate(path) });
    };
    runLintRules(doc, set, (v) => deref(v), (r, message, path) => put(r.id, r.severity, message, path), (text) => put('ruleset', 'info', `${set.file}: ${text}`, []));
    for (const n of set.notes) put('ruleset', 'info', n, []);
  }

  return done(operations);
}
