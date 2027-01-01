import type { AuthConfig, BodyConfig, Collection, CollectionNode, HttpRequestSpec, HttpSettings, KeyValue, SavedGraphQLRequest, SavedHttpRequest } from '../model/types.js';
import { SCHEMA_VERSION } from '../model/types.js';
import { applyPathVariables } from '../protocols/http/client.js';
import { shortId, slugify } from '../util/ids.js';
import { askPrompts, httpFileVariables, readDirective, unknownVariables, unwrittenSettings, writeDirectives, writePrompts, type HttpDirectives } from './http-env.js';
import { readGrpc, readMultipart, readWebSocket, splitGraphQlBody, writeCalls, writeMultipart, type HttpFileItems } from './http-file-kinds.js';

/**
 * `.http` / `.rest` files, the request format of VS Code's REST Client and the JetBrains HTTP Client (kept next to code
 * in many repositories): requests separated by `###`, `@name = value` file variables, `# @name login` request names and
 * `{{login.response.body.token}}` chaining, and JetBrains `> {% … %}` response handlers / `< {% … %}` pre-request
 * scripts, which run in TestPion through a small `client` / `response` / `request` shim on `tp.*`. GraphQL, WebSocket,
 * gRPC and multipart requests are read and written in http-file-kinds.ts.
 */
const METHODS = 'GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|TRACE|CONNECT|QUERY';
const REQUEST_LINE = new RegExp(`^(${METHODS})\\s+(\\S.*?)(?:\\s+HTTP\\/[\\d.]+)?\\s*$`, 'i');

/** The words of the JetBrains HTTP Client for other protocols, with an address that fits each. */
const OTHER_LINE = /^(?:(GRAPHQL)\s+((?:https?:\/\/|\{\{|\/)\S*)|(WEBSOCKET)\s+((?:wss?:\/\/|\{\{)\S*)|(GRPC)\s+(\S*[\w}](?::[\d{]|\.|\/)\S*|[\w{][^\s:/]*:\d+))\s*$/;
const otherLine = (line: string): { kind: 'GRAPHQL' | 'WEBSOCKET' | 'GRPC'; url: string } | undefined => {
  const m = OTHER_LINE.exec(line);
  return m ? { kind: (m[1] ?? m[3] ?? m[5]) as 'GRAPHQL', url: (m[2] ?? m[4] ?? m[6])! } : undefined;
};
/** A method of an API's own (`PURGE https://…`): in capitals, before an address. */
const OWN_METHOD = /^([A-Z][A-Z-]{2,})\s+((?:https?:\/\/|\{\{|\/)\S*?)(?:\s+HTTP\/[\d.]+)?\s*$/;

/** Whether a text is an .http file: a request line (METHOD URL) and the format's markers or a URL alone. */
export function isHttpFile(text: string): boolean {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  const first = lines.find((l) => l && !l.startsWith('#') && !l.startsWith('//') && !/^@[\w.-]+\s*=/.test(l));
  if (!first) return false;
  if (otherLine(first)) return true;
  // a file may start with the pre-request script of its first request
  if (first.startsWith('< {%')) return lines.some((l) => !!otherLine(l) || (REQUEST_LINE.test(l) && /^(https?:\/\/|\{\{|\/)/i.test(l.replace(REQUEST_LINE, '$2'))));
  if (!REQUEST_LINE.test(first)) return false;
  // a cURL or fetch snippet starts differently; a lone "GET https://…" line is an .http request too
  return /^(https?:\/\/|\{\{|\/)/i.test(first.replace(REQUEST_LINE, '$2'));
}

/** What the JetBrains HTTP Client gives scripts, on top of TestPion's tp.* (the handler's code runs as written). */
const RESPONSE_SHIM = [
  '// JetBrains HTTP Client API, mapped to tp.*',
  'const client = { test: (name, fn) => tp.test(name, fn), assert: (cond, message) => tp.expect(!!cond, message || "assertion failed").to.be.true, log: (...a) => console.log(...a), global: { set: (k, v) => tp.environment.set(k, v), get: (k) => tp.environment.get(k), clear: (k) => tp.environment.unset(k) } };',
  'const response = { status: tp.response.code, body: (() => { try { return tp.response.json(); } catch { return tp.response.text(); } })(), headers: { valueOf: (h) => tp.response.headers.get(h), valuesOf: (h) => [tp.response.headers.get(h)].filter(Boolean) }, contentType: { mimeType: String(tp.response.headers.get("Content-Type") || "").split(";")[0] } };',
].join('\n');
const REQUEST_SHIM = [
  '// JetBrains HTTP Client API, mapped to tp.*',
  'const client = { log: (...a) => console.log(...a), global: { set: (k, v) => tp.environment.set(k, v), get: (k) => tp.environment.get(k), clear: (k) => tp.environment.unset(k) } };',
  'const request = { variables: { set: (k, v) => tp.variables.set(k, v), get: (k) => tp.variables.get(k) }, environment: { get: (k) => tp.environment.get(k) } };',
].join('\n');

/** After a request named in REST Client style, its response is kept for {{name.response.body.…}} references. */
const keepResponse = (name: string) =>
  `// REST Client chaining: {{${name}.response.body…}} and {{${name}.response.headers…}} read this\ntp.variables.set(${JSON.stringify(name)}, { response: { status: tp.response.code, body: (() => { try { return tp.response.json(); } catch { return tp.response.text(); } })(), headers: tp.response.headers.toObject() } });`;

interface HttpFileImport {
  collection: Collection;
  /** Its gRPC calls and WebSocket connections: they stand in the collection, and are saved beside it. */
  savedItems?: HttpFileItems;
  /** What did not come over, for the import message. */
  notes: string[];
}

export function importHttpFile(written: string, opts: { name?: string } = {}): HttpFileImport {
  const notes: string[] = [];
  const { text, unknown } = httpFileVariables(written);
  const left = unknownVariables(unknown);
  if (left) notes.push(left);
  const variables: KeyValue[] = [];
  const items: Array<SavedHttpRequest | SavedGraphQLRequest> = [];
  const saved: Required<HttpFileItems> = { grpc: [], websocket: [] };
  const named = new Set<string>();
  // blocks between ### separators (a ### line may carry the request's name)
  const blocks: Array<{ title?: string; lines: string[] }> = [{ lines: [] }];
  for (const line of text.split(/\r?\n/)) {
    const sep = /^###\s*(.*)$/.exec(line);
    if (sep) blocks.push({ title: sep[1]!.trim() || undefined, lines: [] });
    else blocks[blocks.length - 1]!.lines.push(line);
  }
  for (const block of blocks) {
    let name = block.title;
    let i = 0;
    let ls = block.lines;
    let pre = '';
    const directives: HttpDirectives = { settings: {}, prompts: new Map() };
    const ignored: string[] = [];
    // comments, file variables, @name and pre-request scripts before the request line
    for (; i < ls.length; i++) {
      const l = ls[i]!.trim();
      if (!l) continue;
      const v = /^@([\w.-]+)\s*=\s*(.*)$/.exec(l);
      if (v) {
        variables.push({ key: v[1]!, value: v[2]!.trim(), enabled: true });
        continue;
      }
      const at = /^(?:#|\/\/)\s*@name\s+(\S+)/.exec(l);
      if (at) {
        name = at[1]!;
        named.add(at[1]!);
        continue;
      }
      if (l.startsWith('#') || l.startsWith('//')) {
        readDirective(l, directives, (what) => void ignored.push(what));
        continue;
      }
      if (l.startsWith('< {%')) {
        // an unclosed script runs to the end of the block (never a negative index: that parsed the block forever)
        const found = ls.findIndex((x, j) => j >= i && x.includes('%}'));
        const end = found < 0 ? ls.length - 1 : found;
        if (found < 0) notes.push('A pre-request script (< {%) is not closed with %}: it was read to the end of its block');
        pre = ls
          .slice(i, end + 1)
          .join('\n')
          .replace(/^\s*<\s*\{%/, '')
          .replace(/%\}\s*$/, '')
          .trim();
        i = end;
        continue;
      }
      break;
    }
    if (i >= ls.length) continue;
    ls = askPrompts(ls, directives.prompts);
    const other = otherLine(ls[i]!.trim());
    const m = other ? ['', other.kind, other.url] : (REQUEST_LINE.exec(ls[i]!.trim()) ?? OWN_METHOD.exec(ls[i]!.trim())) ?? /^((?:https?:\/\/|\{\{)\S.*)$/i.exec(ls[i]!.trim());
    if (!m) {
      notes.push(`Not a request line: ${ls[i]!.trim().slice(0, 80)}`);
      continue;
    }
    const method = m.length > 2 && m[2] ? m[1]!.toUpperCase() : 'GET';
    let url = (m.length > 2 && m[2] ? m[2] : m[1])!.trim();
    i++;
    // query lines that continue the URL (REST Client allows ?a=1 / &b=2 on the next lines)
    while (i < ls.length && /^\s+[?&]/.test(ls[i]!)) url += ls[i++]!.trim();
    const headers: KeyValue[] = [];
    for (; i < ls.length && ls[i]!.trim(); i++) {
      if (/^\s*(#|\/\/)/.test(ls[i]!)) continue; // a header that is commented out
      const h = /^([^:\s][^:]*):\s*(.*)$/.exec(ls[i]!.trim());
      if (h) headers.push({ key: h[1]!.trim(), value: h[2]!.trim(), enabled: true });
    }
    // the body, up to a response handler or the end; JetBrains `> {% … %}` handlers become the test script
    const rest = ls.slice(i + 1);
    const handlerAt = rest.findIndex((l) => /^\s*>\s*(\{%|\S+\.js\s*$)/.test(l));
    let bodyText = (handlerAt >= 0 ? rest.slice(0, handlerAt) : rest).join('\n').replace(/\s+$/, '');
    let handler = '';
    const label = name ?? `${method} ${url}`;
    const note = (what: string) => void notes.push(`${label}: ${what}`);
    ignored.forEach(note);
    const settings = Object.keys(directives.settings).length ? { settings: directives.settings } : {};
    if (handlerAt >= 0) {
      const tail = rest.slice(handlerAt).join('\n');
      const inline = /^\s*>\s*\{%([\s\S]*?)%\}/.exec(tail);
      if (inline) handler = inline[1]!.trim();
      else notes.push(`${label}: the response handler in a file (${tail.trim().slice(1).trim()}) isn't imported`);
    }
    // a response reference (<> ./previous.json), and the file an answer is written to (>> ./answer.json, >>! ./answer.json)
    bodyText = bodyText
      .split('\n')
      .filter((l) => !/^\s*<>\s/.test(l))
      .join('\n')
      .replace(/\s+$/, '')
      .replace(/(^|\n)[ \t]*>>!?[ \t]+\S[^\n]*$/, '')
      .replace(/\s+$/, '');
    if (other?.kind === 'WEBSOCKET' || other?.kind === 'GRPC') {
      if (handler || pre) note('its scripts were left out (a gRPC call or a connection has none)');
      if (other.kind === 'GRPC') saved.grpc.push(readGrpc(name ?? (url.split('/').pop() || url), url, headers, bodyText, note));
      else saved.websocket.push(readWebSocket(name ?? url, url, headers, bodyText, note));
      continue;
    }
    // GraphQL: JetBrains' GRAPHQL, or the header REST Client reads (and does not send)
    const takeHeader = (key: string) => {
      const at = headers.findIndex((h) => h.key.toLowerCase() === key);
      return at < 0 ? undefined : headers.splice(at, 1)[0]!.value;
    };
    const marked = headers.some((h) => h.key.toLowerCase() === 'x-request-type' && h.value.toLowerCase() === 'graphql');
    const graphql = !!other || marked;
    const operationName = graphql ? takeHeader('x-graphql-operation') : undefined;
    if (marked) takeHeader('x-request-type');
    let body: BodyConfig | undefined;
    const ct = headers.find((h) => h.key.toLowerCase() === 'content-type')?.value.toLowerCase() ?? '';
    // `< file`, and REST Client's `<@ file` / `<@latin1 file`, which fills in the variables of the file
    const fromFile = bodyText.includes('\n') ? null : /^\s*<(@[\w-]*)?\s+(\S.*)$/.exec(bodyText);
    if (fromFile) {
      const filePath = fromFile[2]!.trim();
      if (graphql) bodyText = '';
      else body = { type: 'binary', filePath };
      if (graphql) note(`the GraphQL operation is in the file ${filePath}: paste it into the request`);
      else notes.push(`${label}: the body comes from the file ${filePath}; check the path in TestPion${fromFile[1] ? ' ({{variables}} in the file are not filled in)' : ''}`);
    } else if (bodyText.trim() && !graphql) {
      // (the parts are read, the header with the old boundary goes: the client writes its own)
      const multipart = /multipart\/form-data/.test(ct) ? readMultipart(bodyText, headers.find((h) => h.key.toLowerCase() === 'content-type')!.value, note) : undefined;
      if (multipart) {
        body = multipart;
        takeHeader('content-type');
      } else if (/x-www-form-urlencoded/.test(ct))
        body = {
          type: 'form-urlencoded',
          fields: bodyText
            .replace(/\n\s*&/g, '&')
            .trim()
            .split('&')
            .map((p) => {
              const [k, ...v] = p.split('=');
              return { key: decodeForm(k!.trim()), value: decodeForm(v.join('=').trim()), enabled: true };
            }),
        };
      else body = { type: /json/.test(ct) || /^\s*[{[]/.test(bodyText) ? 'json' : /xml/.test(ct) ? 'xml' : 'text', content: bodyText.trim() };
    }
    // an Authorization header written as Basic user password (REST Client) becomes basic auth
    let auth: AuthConfig | undefined;
    const authIdx = headers.findIndex((h) => h.key.toLowerCase() === 'authorization');
    if (authIdx >= 0) {
      const a = headers[authIdx]!.value;
      // `Basic user password` and `Basic user:password` (what is encoded already has no colon)
      const basic = /^Basic\s+(\S+)\s+(\S+)$/i.exec(a) ?? /^Basic\s+([^\s:]+):(\S+)$/i.exec(a);
      const bearer = /^Bearer\s+(\S+)$/i.exec(a);
      if (basic) auth = { type: 'basic', username: basic[1]!, password: basic[2]! };
      else if (bearer) auth = { type: 'bearer', token: bearer[1]! };
      if (auth) headers.splice(authIdx, 1);
    }
    const scripts: string[] = [];
    if (handler) scripts.push(`${RESPONSE_SHIM}\n\n${handler}`);
    const chained = { __restName: at(name, named) } as object;
    const texts = { ...(pre ? { preRequestScript: `${REQUEST_SHIM}\n\n${pre}` } : {}), ...(scripts.length ? { testScript: scripts.join('\n\n') } : {}) };
    const reqName = name ?? `${method} ${url.replace(/^\{\{[^}]+\}\}|^https?:\/\/[^/]+/, '') || url}`;
    if (graphql) {
      const type = headers.findIndex((h) => h.key.toLowerCase() === 'content-type' && /json|graphql/i.test(h.value));
      if (type >= 0) headers.splice(type, 1); // the client sends the operation as JSON and says so
      const { query, variables } = splitGraphQlBody(bodyText);
      const request = { endpoint: url, query, ...(variables ? { variables } : {}), ...(operationName ? { operationName } : {}), headers, auth: auth ?? { type: 'inherit' as const }, ...settings };
      items.push({ kind: 'graphql', id: shortId('gql-'), name: reqName, request, ...texts, ...chained });
      continue;
    }
    items.push({
      kind: 'http',
      id: shortId('req-'),
      name: reqName,
      request: { method, url, headers, ...(body ? { body } : {}), auth: auth ?? { type: 'inherit' }, ...settings },
      ...texts,
      // the REST Client name, to add the chaining script once every reference is known
      ...chained,
    } as SavedHttpRequest);
  }
  // REST Client chaining: a named request whose response another one reads keeps it ({{login.response.body.$.token}})
  const all = JSON.stringify([items, saved]);
  for (const it of items) {
    const rn = (it as unknown as { __restName?: string }).__restName;
    delete (it as unknown as { __restName?: string }).__restName;
    if (!rn || !all.includes(`{{${rn}.response.`)) continue;
    it.testScript = [it.testScript, keepResponse(rn)].filter(Boolean).join('\n\n');
  }
  // {{x.response.body.$.a.b}} (JSONPath root) reads like {{x.response.body.a.b}} in TestPion
  const fix = (s: string) => s.replace(/\{\{\s*([\w-]+)\.response\.body\.\$\.?/g, '{{$1.response.body.');
  const fixed = <T>(v: T): T => JSON.parse(fix(JSON.stringify(v))) as T;
  const savedItems = Object.fromEntries(Object.entries(fixed(saved)).filter(([, list]) => list.length)) as HttpFileItems;
  const collection: Collection = {
    schemaVersion: SCHEMA_VERSION,
    id: `${slugify(opts.name ?? 'http-requests') || 'http-requests'}-${shortId().slice(-4)}`,
    name: opts.name ?? 'HTTP requests',
    version: 0,
    variables: variables.map((v) => ({ ...v, value: fix(v.value) })),
    items: fixed(items) as CollectionNode[],
    updatedAt: new Date().toISOString(),
  };
  if (/\{\{\s*\$dotenv\s/.test(text)) notes.push('{{$dotenv NAME}} reads a .env file in REST Client: import the .env file as an environment, then use {{NAME}}');
  return { collection, ...(Object.keys(savedItems).length ? { savedItems } : {}), notes };
}

/** URL-decoding that keeps the text as it is when it isn't valid (a stray % such as discount=50%). */
const decodeForm = (v: string) => {
  try {
    return decodeURIComponent(v.replace(/\+/g, ' '));
  } catch {
    return v;
  }
};

const at = (name: string | undefined, named: Set<string>) => (name && named.has(name) ? name : undefined);

/** What would end a query value in a request line, encoded; the rest and {{variables}} as written. */
const inUrl = (s: string) =>
  s
    .split(/(\{\{[^}]*\}\})/)
    .map((part, i) => (i % 2 ? part : part.replace(/[&#\s]/g, encodeURIComponent)))
    .join('');

/** The headers that are sent: the ones from above, each replaced by one of the same name further in. */
function headersOver(above: KeyValue[], own: KeyValue[] | undefined): KeyValue[] {
  const on = (own ?? []).filter((h) => h.key && h.enabled !== false);
  const names = new Set(on.map((h) => h.key.toLowerCase()));
  return [...above.filter((h) => !names.has(h.key.toLowerCase())), ...on];
}

/** A collection as one .http file (REST Client and JetBrains read it): folders as comments, scripts left out. `saved`: its gRPC calls and connections, which are kept beside it. */
export function collectionToHttpFile(c: Collection, saved?: HttpFileItems): { text: string; notes: string[] } {
  const notes: string[] = [];
  const out: string[] = [`# ${c.name}`, ''];
  for (const v of c.variables ?? []) if (v.enabled !== false) out.push(`@${v.key} = ${v.value}`);
  if ((c.variables ?? []).length) out.push('');
  // {{variables}} stay readable in a form body; the rest is URL-encoded
  const enc = (v: string) => encodeURIComponent(v).replace(/%7B%7B(.*?)%7D%7D/g, (_m, x: string) => `{{${decodeURIComponent(x)}}}`);
  const has = (headers: KeyValue[], name: string) => headers.some((h) => h.key.toLowerCase() === name);
  let graphql = 0;
  const walk = (nodes: CollectionNode[], path: string[], inherited: AuthConfig | undefined, above: KeyValue[], around: HttpSettings) => {
    for (const n of nodes) {
      if (n.kind === 'folder') {
        if (n.variables?.some((v) => v.key && v.enabled !== false)) notes.push(`${n.name}: a folder's variables aren't written (the variables of an .http file are for the whole file)`);
        if (n.testScript || n.preRequestScript) notes.push(`${n.name}: scripts aren't written (they use tp.*)`);
        walk(n.items, [...path, n.name], n.auth && n.auth.type !== 'inherit' ? n.auth : inherited, headersOver(above, n.headers), { ...around, ...n.settings });
        continue;
      }
      if (n.kind === 'graphql') graphql++;
      const g = n.kind === 'graphql' ? n.request : undefined;
      const r: HttpRequestSpec = n.kind === 'graphql' ? { method: 'POST', url: n.request.endpoint, headers: n.request.headers, auth: n.request.auth, settings: n.request.settings } : n.request;
      out.push(`### ${[...path, n.name].join(' / ')}`);
      out.push(`# @name ${slugify(n.name).replace(/-/g, '_') || 'request'}`);
      const settings = { ...around, ...r.settings };
      out.push(...writeDirectives(settings));
      const lost = unwrittenSettings(settings);
      if (lost.length) notes.push(`${n.name}: its settings ${lost.join(', ')} aren't written (the .http format has no place for them)`);
      const from = out.length;
      const q = (r.params ?? []).filter((p) => p.enabled !== false && p.key);
      // the values of :id in the path are filled in: the format has none (a {{variable}} in one stays readable)
      const at = applyPathVariables(r.url, r.pathVariables?.map((v) => ({ ...v, value: enc(v.value ?? '') })), false);
      const url = q.length ? `${at}${at.includes('?') ? '&' : '?'}${q.map((p) => `${inUrl(p.key)}=${inUrl(p.value ?? '')}`).join('&')}` : at;
      out.push(`${r.method.toUpperCase()} ${url}`);
      // (a multipart body brings its own Content-Type, with the boundary)
      const headers = headersOver(above, r.headers).filter((h) => r.body?.type !== 'multipart' || h.key.toLowerCase() !== 'content-type');
      for (const h of headers) out.push(`${h.key}: ${h.value}`);
      const cookies = (r.cookies ?? []).filter((k) => k.key && k.enabled !== false);
      if (cookies.length && !has(headers, 'cookie')) out.push(`Cookie: ${cookies.map((k) => `${k.key}=${k.value}`).join('; ')}`);
      // a request that inherits its auth gets its folder's or collection's
      const a = !r.auth || r.auth.type === 'inherit' ? inherited : r.auth;
      if (a?.type === 'bearer') out.push(`Authorization: ${a.prefix || 'Bearer'} ${a.token ?? ''}`);
      else if (a?.type === 'basic') out.push(`Authorization: Basic ${a.username ?? ''} ${a.password ?? ''}`);
      else if (a?.type === 'apiKey' && (a.in ?? 'header') === 'header') out.push(`${a.key}: ${a.value ?? ''}`);
      else if (a && a.type !== 'inherit' && a.type !== 'none') notes.push(`${n.name}: ${a.type} auth isn't written (the .http format has no place for it)`);
      if (g) {
        // as VS Code's REST Client reads it; the JetBrains HTTP Client wants GRAPHQL in place of POST
        if (!has(headers, 'content-type')) out.push('Content-Type: application/json');
        out.push('X-REQUEST-TYPE: GraphQL');
        if (g.operationName) out.push(`X-GraphQL-Operation: ${g.operationName}`);
        const variables = typeof g.variables === 'string' ? g.variables.trim() : g.variables && Object.keys(g.variables).length ? JSON.stringify(g.variables, null, 2) : '';
        // (### at the start of a line ends the request: in GraphQL it is a comment, which one # makes too)
        out.push('', g.query.trim().replace(/^#{3,}/gm, '#'), ...(variables && variables !== '{}' ? ['', variables] : []));
      }
      const b = r.body;
      if (b && b.type !== 'none') {
        if ((b.type === 'json' || b.type === 'xml' || b.type === 'text' || b.type === 'html') && !has(headers, 'content-type'))
          out.push(`Content-Type: ${b.type === 'json' ? 'application/json' : b.type === 'xml' ? 'application/xml' : b.type === 'html' ? 'text/html' : 'text/plain'}`);
        if (b.type === 'form-urlencoded' && !has(headers, 'content-type')) out.push('Content-Type: application/x-www-form-urlencoded');
        const multipart = b.type === 'multipart' ? writeMultipart(b) : undefined;
        if (multipart) out.push(`Content-Type: ${multipart.contentType}`);
        const text = 'content' in b ? b.content : (multipart?.lines.join('\n') ?? '');
        if (/^###/m.test(text)) notes.push(`${n.name}: a line of its body starts with ###, which ends a request in this format: the body is cut there`);
        out.push('');
        if (b.type === 'json' || b.type === 'xml' || b.type === 'text' || b.type === 'html') out.push(b.content);
        else if (b.type === 'form-urlencoded')
          out.push(
            b.fields
              .filter((f) => f.enabled !== false)
              .map((f) => `${enc(f.key)}=${enc(f.value)}`)
              .join('&'),
          );
        else if (b.type === 'binary') out.push(`< ${b.filePath}`);
        else if (multipart) out.push(...multipart.lines);
      }
      if (n.testScript || n.preRequestScript) notes.push(`${n.name}: scripts aren't written (they use tp.*)`);
      const asked = writePrompts(out.slice(from));
      if (asked.comments.length) out.splice(from, out.length, ...asked.comments, ...asked.lines);
      out.push('');
    }
  };
  if (c.testScript || c.preRequestScript) notes.push(`${c.name}: the collection's scripts aren't written (they use tp.*)`);
  walk(c.items, [], c.auth && c.auth.type !== 'inherit' ? c.auth : undefined, headersOver([], c.headers), c.settings ?? {});
  if (graphql) notes.push(`${graphql} GraphQL request${graphql === 1 ? ' is' : 's are'} written for VS Code's REST Client (X-REQUEST-TYPE: GraphQL): in the JetBrains HTTP Client, write GRAPHQL in place of POST`);
  out.push(...writeCalls(c, saved, notes));
  return {
    text:
      out
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trimEnd() + '\n',
    notes,
  };
}
