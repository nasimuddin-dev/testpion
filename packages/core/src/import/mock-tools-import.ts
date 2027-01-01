import type { CollectionFolder, CollectionNode, KeyValue, SavedExample, SavedHttpRequest } from '../model/types.js';
import { shortId } from '../util/ids.js';
import { collectionOf, type Any } from './import-helpers.js';
import { Findings, newDocument, type ImportDocument } from './model.js';

/**
 * The stubs of two mock servers as a collection: each method and path becomes a request, each answer a saved example of it. A
 * TestPion mock server answers from saved examples, so the collection is the mock (`testpion mock`), and its requests can be sent.
 * What only those tools do (templates, scenarios, delays, faults, rules on headers) is named in the report.
 */

const list = (v: unknown): Any[] => (Array.isArray(v) ? v.filter((x) => x && typeof x === 'object') : []);
const text = (v: unknown): string => (v === undefined || v === null ? '' : typeof v === 'string' ? v : JSON.stringify(v, null, 2));
/** Handlebars of the mock tools; `{{$…}}` is TestPion's own. */
const hasTemplate = (s: string): boolean => /\{\{(?!\$)/.test(s);
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

/** Requests by method and path: the second answer of one is another example of it. */
class Requests {
  private readonly byKey = new Map<string, SavedHttpRequest>();
  constructor(private readonly ids: Record<string, string>) {}
  /** The request of a method and a path, and whether it was made now. */
  of(method: string, url: string, name: string, extra: Partial<SavedHttpRequest['request']>, sourceId?: string): { node: SavedHttpRequest; made: boolean } {
    const key = `${method} ${url}`;
    const have = this.byKey.get(key);
    if (have) return { node: have, made: false };
    const node: SavedHttpRequest = { kind: 'http', id: shortId('req-'), name, request: { method, url: `{{baseUrl}}${url}`, ...extra }, examples: [] };
    this.byKey.set(key, node);
    if (sourceId) this.ids[node.id] = sourceId;
    return { node, made: true };
  }
}

/** A name no other example of the request has (the mock server picks an example by its name). */
const exampleName = (node: SavedHttpRequest, name: string): string => {
  const used = new Set(node.examples!.map((e) => e.name));
  let out = name;
  for (let i = 2; used.has(out); i++) out = `${name} (${i})`;
  return out;
};

/** What the report says once for all the stubs it is true of. */
class Lost {
  private readonly at = new Map<string, string[]>();
  add(what: string, where: string): void {
    const l = this.at.get(what) ?? this.at.set(what, []).get(what)!;
    if (!l.includes(where)) l.push(where);
  }
  into(findings: Findings, noun: string): void {
    for (const [what, where] of this.at)
      findings.add({
        code: 'NOT_IMPORTED',
        severity: 'changed',
        where: where.length === 1 ? [where[0]!] : [],
        message: `${plural(where.length, noun)}: ${what} (${where.slice(0, 3).join(', ')}${where.length > 3 ? ' …' : ''})`,
      });
  }
}

/* ------------------------------------------------------------------ WireMock */

const isStub = (d: Any): boolean => {
  const r = d?.request;
  return (
    !!r &&
    typeof r === 'object' &&
    !!d.response &&
    typeof d.response === 'object' &&
    !Array.isArray(d.response) &&
    ['url', 'urlPath', 'urlPattern', 'urlPathPattern', 'urlPathTemplate'].some((k) => k in r)
  );
};

/** A WireMock stub mapping, or a file of them (`mappings`: an export, or a folder put together by inputs.ts). */
export function isWireMock(d: Any): boolean {
  return isStub(d) || (Array.isArray(d.mappings) && d.mappings.length > 0 && d.mappings.every((m: Any) => m && typeof m === 'object' && 'request' in m && ('response' in m || 'scenarioName' in m)));
}

/** A regular expression over a path as a path with `:name` segments; undefined when it is more than that. */
function patternPath(pattern: string): string | undefined {
  let n = 0;
  const bare = pattern
    .replace(/^\^/, '')
    .replace(/\$$/, '')
    .replace(/\\([/.-])/g, '$1')
    .replace(/(\\\?|\?)\.\*$/, '');
  const out = bare
    .split('/')
    // (a group, a class or .* that fills a whole segment)
    .map((s) => (/^(\(.+\)|\[[^\]]+\][+*]?(\{[\d,]+\})?|\\[dw][+*]?(\{[\d,]+\})?|\.[+*])$/.test(s) ? `:value${++n === 1 ? '' : n}` : s))
    .join('/');
  return /[\\^$*+?()[\]{}|]/.test(out) ? undefined : out;
}

/** What a matcher asks for as the one value it can be shown as. */
const wanted = (m: unknown): string | undefined => {
  if (!m || typeof m !== 'object') return undefined;
  const v = (m as Any).equalTo ?? (m as Any).contains;
  return v === undefined ? undefined : String(v);
};

export function parseWireMock(source: string): ImportDocument {
  const d: Any = JSON.parse(source);
  const findings = new Findings();
  const lost = new Lost();
  const sourceIds: Record<string, string> = {};
  const requests = new Requests(sourceIds);
  const bodies: Record<string, string> = d.__files && typeof d.__files === 'object' ? d.__files : {};
  const items: CollectionNode[] = [];
  let proxy: string | undefined;
  // a lower number goes first (5 when none is given); of equals the mock server takes the first
  const priority = (m: Any) => Number(m.priority) || 5;
  for (const m of Array.isArray(d.mappings) ? list(d.mappings).sort((x, y) => priority(x) - priority(y)) : [d]) {
    const q: Any = m.request ?? {};
    const a: Any = m.response ?? {};
    const raw = String(q.url ?? q.urlPath ?? q.urlPathTemplate ?? q.urlPattern ?? q.urlPathPattern ?? '/');
    const method = String(q.method ?? 'ANY').toUpperCase();
    const label = String(m.name ?? `${method} ${raw}`);
    if (a.proxyBaseUrl) {
      proxy = String(a.proxyBaseUrl);
      findings.add({
        code: 'NOT_IMPORTED',
        severity: 'not-imported',
        where: [label],
        message: `"${label}": it passes requests on to ${proxy} and was not imported (start the mock server with that address as its fallback)`,
      });
      continue;
    }
    let path = raw.replace(/\{([^{}/]+)\}/g, q.urlPathTemplate !== undefined ? ':$1' : '$&');
    if (q.urlPattern !== undefined || q.urlPathPattern !== undefined) {
      const p = patternPath(raw);
      if (!p) {
        findings.add({
          code: 'NOT_IMPORTED',
          severity: 'not-imported',
          where: [label],
          message: `"${label}": its address is the pattern ${raw}, which is not a path with values in it, and was not imported`,
        });
        continue;
      }
      path = p;
    }
    const query: KeyValue[] = [];
    for (const [k, v] of Object.entries(q.queryParameters ?? {})) {
      const value = wanted(v);
      if (value === undefined) lost.add('a query parameter is matched by a rule, not by a value: any value matches', label);
      else query.push({ key: k, value, enabled: true });
    }
    const headers: KeyValue[] = [];
    for (const [k, v] of Object.entries(q.headers ?? {})) headers.push({ key: k, value: wanted(v) ?? '', enabled: wanted(v) !== undefined });
    if (headers.length) lost.add('it asks for request headers; the mock server compares them only when a request sends x-mock-match-request-headers', label);
    const patterns = list(q.bodyPatterns);
    const like = patterns.map((p) => p.equalToJson ?? p.equalToXml ?? p.equalTo).find((x) => x !== undefined);
    if (patterns.length && (like === undefined || patterns.length > 1)) lost.add('a rule on the request body (matchesJsonPath, matches …) is not compared', label);
    const body = like === undefined ? undefined : text(like);
    if (method === 'ANY') lost.add('it answers any method; it was imported as GET', label);
    const sent = method === 'ANY' ? 'GET' : method;
    // (a url with its query in it stays one address)
    const { node, made } = requests.of(
      sent,
      path.split('?')[0]!,
      m.name ? String(m.name) : `${sent} ${path.split('?')[0]}`,
      {
        ...(query.length || path.includes('?') ? { params: [...[...new URLSearchParams(path.split('?')[1] ?? '')].map(([key, value]) => ({ key, value, enabled: true })), ...query] } : {}),
        ...(headers.length ? { headers } : {}),
        ...(body !== undefined
          ? { body: { type: patterns.some((p) => p.equalToXml !== undefined) ? 'xml' : patterns.some((p) => p.equalToJson !== undefined) ? 'json' : 'text', content: body } }
          : {}),
      },
      (m.id ?? m.uuid) ? String(m.id ?? m.uuid) : undefined,
    );
    if (made) items.push(node);
    let answer = a.jsonBody !== undefined ? (a.jsonBody === null ? 'null' : text(a.jsonBody)) : a.body !== undefined ? text(a.body) : a.base64Body ? Buffer.from(String(a.base64Body), 'base64').toString('utf8') : '';
    if (a.bodyFileName !== undefined) {
      const file = String(a.bodyFileName).replace(/^\/+/, '');
      if (Object.hasOwn(bodies, file)) answer = bodies[file]!;
      else lost.add('its body is in a file of __files that is not here: import the folder that holds mappings and __files', label);
    }
    if (a.base64Body && answer.includes('\uFFFD')) lost.add('its answer is not text (a picture, an archive) and cannot be a saved example: its body is damaged', label);
    if (hasTemplate(answer)) lost.add('its answer is a template ({{request…}}), which stays as text', label);
    if (a.fixedDelayMilliseconds || a.delayDistribution || a.chunkedDribbleDelay) lost.add('a delay is not kept (the mock server has one of its own)', label);
    if (a.fault) lost.add(`the fault ${String(a.fault)} is not kept (the mock server has faults of its own)`, label);
    if (m.scenarioName) lost.add('it is a step of a scenario; the state is not kept (a stateful mock server creates, changes and deletes)', label);
    const status = Number(a.status) || 200;
    const answerHeaders = Object.entries(a.headers ?? {}).flatMap(([key, v]) => (Array.isArray(v) ? v : [v]).map((x) => ({ key, value: String(x) })));
    if (a.jsonBody !== undefined && !answerHeaders.some((h) => /^content-type$/i.test(h.key))) answerHeaders.push({ key: 'Content-Type', value: 'application/json' });
    const search = new URLSearchParams([...new URLSearchParams(path.split('?')[1] ?? '')].concat(query.map((x) => [x.key, x.value]))).toString();
    const example: SavedExample = {
      id: shortId('ex-'),
      name: exampleName(node, String(m.name ?? m.newScenarioState ?? status)),
      status,
      ...(a.statusMessage ? { statusText: String(a.statusMessage) } : {}),
      headers: answerHeaders,
      body: answer,
      request: {
        method: sent,
        url: `{{baseUrl}}${path.split('?')[0]}${search ? `?${search}` : ''}`,
        ...(headers.length ? { headers: headers.filter((h) => h.enabled) } : {}),
        ...(body !== undefined ? { body } : {}),
      },
    };
    node.examples!.push(example);
  }
  lost.into(findings, 'stub');
  const collection = collectionOf('WireMock stubs', items, {
    variables: [{ key: 'baseUrl', value: proxy ?? 'http://localhost:8080' }],
    description: 'Imported from WireMock. Each stub is a saved example: start a mock server from this collection to answer with them.',
  });
  return newDocument('wiremock', source, { tool: 'WireMock', collections: items.length ? [collection] : [], findings: findings.list, sourceIds });
}

/* ------------------------------------------------------------------ Mockoon */

export function isMockoon(d: Any): boolean {
  return Array.isArray(d.routes) && ('endpointPrefix' in d || 'lastMigration' in d) && d.routes.every((r: Any) => r && typeof r === 'object' && Array.isArray(r.responses));
}

export function parseMockoon(source: string): ImportDocument {
  const d: Any = JSON.parse(source);
  const findings = new Findings();
  const lost = new Lost();
  const sourceIds: Record<string, string> = {};
  const requests = new Requests(sourceIds);
  const prefix = String(d.endpointPrefix ?? '').replace(/^\/+|\/+$/g, '');
  const buckets = new Map(list(d.data).map((b) => [String(b.id ?? b.uuid), b] as const));
  for (const b of list(d.data)) buckets.set(String(b.uuid), b);
  const common = list(d.headers).filter((h) => h.key);
  const headersOf = (own: unknown): KeyValue[] => {
    const mine = list(own).filter((h) => h.key);
    const named = new Set(mine.map((h) => String(h.key).toLowerCase()));
    return [...common.filter((h) => !named.has(String(h.key).toLowerCase())), ...mine].map((h) => ({ key: String(h.key), value: String(h.value ?? '') }));
  };
  const route = (r: Any): SavedHttpRequest[] => {
    const path = `/${[prefix, String(r.endpoint ?? '').replace(/^\/+/, '')].filter(Boolean).join('/')}`;
    const kind = String(r.type ?? 'http');
    const label = `${kind === 'crud' ? 'CRUD' : String(r.method || kind).toUpperCase()} ${path}`;
    if (r.enabled === false) {
      findings.add({ code: 'NOT_IMPORTED', severity: 'not-imported', where: [label], message: `"${label}": it is switched off in Mockoon and was not imported` });
      return [];
    }
    if (kind === 'ws') {
      findings.add({ code: 'NOT_IMPORTED', severity: 'not-imported', where: [label], message: `"${label}": a WebSocket route was not imported` });
      return [];
    }
    const bucketOf = (x: Any) => buckets.get(String(x?.databucketID ?? ''));
    if (kind === 'crud') {
      // the list as the answer: a stateful mock server creates, reads, changes and deletes from it, as Mockoon does
      const data = text(bucketOf(list(r.responses)[0])?.value) || '[]';
      const { node, made } = requests.of('GET', path, `List ${path}`, {}, r.uuid && String(r.uuid));
      node.examples!.push({ id: shortId('ex-'), name: exampleName(node, 'All'), status: 200, headers: [{ key: 'Content-Type', value: 'application/json' }], body: data });
      lost.add('a CRUD route is imported as its list: start the mock server with state on to create, change and delete', label);
      if (hasTemplate(data)) lost.add('its answer is a template, which stays as text', label);
      return made ? [node] : [];
    }
    const method = String(r.method ?? 'get').toUpperCase();
    const sent = method === 'ALL' ? 'GET' : method;
    if (method === 'ALL') lost.add('it answers any method; it was imported as GET', label);
    const { node, made } = requests.of(sent, path, r.documentation ? String(r.documentation).split('\n')[0]!.slice(0, 120) : `${sent} ${path}`, {}, r.uuid && String(r.uuid));
    // the default answer first: the mock server takes the first of equals
    for (const a of list(r.responses).sort((x, y) => Number(!!y.default) - Number(!!x.default))) {
      let answer = text(a.body);
      if (a.bodyType === 'DATABUCKET') answer = text(bucketOf(a)?.value);
      else if (a.bodyType === 'FILE' || (a.filePath && !a.bodyType)) {
        answer = '';
        lost.add(`its answer is a file on the other computer (${String(a.filePath)}): the example is empty`, label);
      }
      if (hasTemplate(answer)) lost.add('its answer is a template ({{faker …}}, {{urlParam …}}), which stays as text', label);
      if (Number(a.latency) || Number(d.latency)) lost.add('a delay is not kept (the mock server has one of its own)', label);
      const query = new URLSearchParams();
      for (const rule of list(a.rules)) {
        const plain = (rule.operator === undefined || rule.operator === 'equals') && !rule.invert && !rule.isRegex;
        if (rule.target === 'query' && plain && rule.modifier) query.append(String(rule.modifier), String(rule.value ?? ''));
        else lost.add('the rules that choose between its answers are not kept; a request can name one with the header x-mock-response-name', label);
      }
      const status = Number(a.statusCode) || 200;
      node.examples!.push({
        id: shortId('ex-'),
        name: exampleName(node, String(a.label || status)),
        status,
        headers: headersOf(a.headers),
        body: answer,
        ...([...query].length ? { request: { method: sent, url: `{{baseUrl}}${path}?${query.toString()}` } } : {}),
      });
    }
    if (r.responseMode) lost.add(`its answers come in turn or at random (${String(r.responseMode)}); here the first that fits is given`, label);
    return made ? [node] : [];
  };
  const routes = new Map(list(d.routes).map((r) => [String(r.uuid), r] as const));
  const folders = new Map(list(d.folders).map((f) => [String(f.uuid), f] as const));
  const seen = new Set<string>();
  const build = (children: unknown): CollectionNode[] =>
    list(children).flatMap((c): CollectionNode[] => {
      const id = String(c.uuid);
      if (seen.has(id)) return [];
      seen.add(id);
      const f = c.type === 'folder' ? folders.get(id) : undefined;
      if (f) {
        const folder: CollectionFolder = { kind: 'folder', id: shortId('fld-'), name: String(f.name || 'Folder'), items: build(f.children) };
        sourceIds[folder.id] = id;
        return [folder];
      }
      const r = routes.get(id);
      return r ? route(r) : [];
    });
  const items = build(d.rootChildren);
  // an older file has no tree: its routes in their order
  for (const [id, r] of routes) if (!seen.has(id)) items.push(...route(r));
  if (d.proxyMode && d.proxyHost)
    findings.add({ code: 'NOT_IMPORTED', severity: 'changed', where: [], message: `It passes unknown requests on to ${String(d.proxyHost)}: give that address as the fallback of the mock server` });
  lost.into(findings, 'route');
  const name = String(d.name || 'Mockoon');
  const collection = collectionOf(name, items, {
    variables: [{ key: 'baseUrl', value: `http://localhost:${Number(d.port) || 3000}` }],
    description: 'Imported from Mockoon. Each answer is a saved example: start a mock server from this collection to answer with them.',
  });
  return newDocument('mockoon', source, { tool: 'Mockoon', collections: [collection], findings: findings.list, sourceIds, ...(d.uuid ? { sourceKey: String(d.uuid) } : {}) });
}
