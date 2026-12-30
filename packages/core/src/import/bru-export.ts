import type { AuthConfig, CheckConfig, Collection, CollectionFolder, CollectionNode, Environment, KeyValue, SavedGraphQLRequest, SavedHttpRequest } from '../model/types.js';
import { tpToBruno } from '../scripts/bruno.js';
import { safeFileName } from './export-common.js';

/**
 * A collection as a Bruno collection folder (the way Bruno keeps collections in git): bruno.json,
 * collection.bru, a folder per folder (with folder.bru), a .bru file per request and environments/*.bru.
 * Secret variables keep their names only. Scripts that came from Bruno go back with Bruno's bru.*; other
 * scripts use the tp.* API (Postman's too), which Bruno doesn't run, so they are marked. What Bruno has no place for
 * (an authorization it does not know) goes into `notes`.
 */
export function collectionToBru(collection: Collection, environments: Environment[] = [], notes: string[] = []): Array<{ path: string; text: string }> {
  const files: Array<{ path: string; text: string }> = [];
  const auth = (a: AuthConfig | undefined, where: string) => {
    if (a && !(a.type in AUTH_MODES)) notes.push(`${where}: Bruno has no ${a.type} authorization, so it is exported without one`);
  };
  auth(collection.auth, `The collection "${collection.name}"`);
  files.push({ path: 'bruno.json', text: JSON.stringify({ version: '1', name: collection.name, type: 'collection', ignore: ['node_modules', '.git'] }, null, 2) + '\n' });
  const root = rootBlocks(collection.auth, collection.variables, collection.preRequestScript, collection.testScript, collection.description, collection.headers);
  if (root) files.push({ path: 'collection.bru', text: root });
  // (names Bruno keeps for itself: a request called "Collection" must not replace collection.bru)
  const used = new Set<string>(['collection', 'environments', 'folder']);
  const walk = (nodes: CollectionNode[], dir: string) => {
    if (dir) used.add(`${dir}folder`.toLowerCase());
    nodes.forEach((n, i) => {
      const base = unique(used, `${dir}${fileName(n.name)}`);
      if (n.kind === 'folder') {
        const f = n as CollectionFolder;
        auth(f.auth, `The folder "${f.name}"`);
        files.push({ path: `${base}/folder.bru`, text: [block('meta', [['name', f.name], ['seq', String(i + 1)]]), rootBlocks(f.auth, f.variables, f.preRequestScript, f.testScript, f.description, f.headers) ?? ''].filter(Boolean).join('\n') });
        walk(f.items, `${base}/`);
      } else {
        auth(n.request.auth, `"${n.name}"`);
        files.push({ path: `${base}.bru`, text: requestBru(n, i + 1) });
      }
    });
  };
  walk(collection.items, '');
  for (const e of environments) {
    const plain = e.variables.filter((v) => !v.secret);
    const secret = e.variables.filter((v) => v.secret);
    const parts = [block('vars', plain.map((v) => [v.key, v.value ?? '', v.enabled === false]))];
    if (secret.length) parts.push(`vars:secret [\n${secret.map((v) => `  ${v.enabled === false ? '~' : ''}${v.key}`).join(',\n')}\n]\n`);
    // (two groups can each have an environment of the same name)
    files.push({ path: `${unique(used, `environments/${fileName(e.name)}`)}.bru`, text: parts.join('\n') });
  }
  return files;
}

const fileName = (s: string) => safeFileName(s);
function unique(used: Set<string>, p: string): string {
  let out = p;
  for (let i = 2; used.has(out.toLowerCase()); i++) out = `${p} (${i})`;
  used.add(out.toLowerCase());
  return out;
}

/** `name {` key: value lines `}` ("~" marks disabled entries); an empty block is left out. */
function block(name: string, entries: Array<[string, string, boolean?]>): string {
  if (!entries.length) return '';
  return `${name} {\n${entries.map(([k, v, off]) => `  ${off ? '~' : ''}${k}: ${String(v).replace(/\r?\n/g, ' ')}`).join('\n')}\n}\n`;
}
/** `name {` indented text `}`, for bodies, scripts and docs. */
function textBlock(name: string, text: string | undefined): string {
  if (!text?.trim()) return '';
  return `${name} {\n${text.replace(/\r\n/g, '\n').split('\n').map((l) => (l ? `  ${l}` : '')).join('\n')}\n}\n`;
}
const kvEntries = (l?: KeyValue[]): Array<[string, string, boolean]> => (l ?? []).filter((x) => x.key).map((x) => [x.key, x.value ?? '', x.enabled === false]);

/** A script for Bruno: its own scripts without the import marker; tp.* scripts marked (Bruno runs bru / req / res). */
function script(s: string | undefined): string | undefined {
  if (!s?.trim()) return undefined;
  // a script imported from Bruno: its tp.* calls (bru.* rewritten on import) go back as bru.*
  if (/^\/\/ Bruno script/.test(s)) return tpToBruno(s.replace(/^\/\/ Bruno script[^\n]*\n?/, ''));
  return `// Exported from TestPion: this script uses the tp.* script API (Postman-compatible); rewrite it with Bruno's bru / req / res to run it in Bruno.\n${s}`;
}

const AUTH_MODES: Record<string, string> = { none: 'none', inherit: 'inherit', bearer: 'bearer', basic: 'basic', digest: 'digest', apiKey: 'apikey', awsv4: 'awsv4', oauth2: 'oauth2', ntlm: 'ntlm', edgegrid: 'akamai-edgegrid' };
const authMode = (a: AuthConfig | undefined): string => (a ? (AUTH_MODES[a.type] ?? 'none') : 'inherit');
function authBlock(a: AuthConfig | undefined): string {
  if (!a) return '';
  const x = a as unknown as Record<string, string | undefined>;
  switch (a.type) {
    case 'bearer':
      return block('auth:bearer', [['token', x.token ?? '']]);
    case 'basic':
    case 'digest':
      return block(`auth:${a.type}`, [['username', x.username ?? ''], ['password', x.password ?? '']]);
    case 'apiKey':
      return block('auth:apikey', [['key', x.key ?? ''], ['value', x.value ?? ''], ['placement', x.in === 'query' ? 'queryparams' : 'header']]);
    case 'awsv4':
      return block('auth:awsv4', [['accessKeyId', x.accessKey ?? ''], ['secretAccessKey', x.secretKey ?? ''], ['sessionToken', x.sessionToken ?? ''], ['service', x.service ?? ''], ['region', x.region ?? ''], ['profileName', '']]);
    case 'ntlm':
      return block('auth:ntlm', [['username', x.username ?? ''], ['password', x.password ?? ''], ['domain', x.domain ?? '']]);
    case 'edgegrid':
      return block('auth:akamai-edgegrid', [['client_token', x.clientToken ?? ''], ['client_secret', x.clientSecret ?? ''], ['access_token', x.accessToken ?? ''], ['headers_to_sign', x.headersToSign ?? '']]);
    case 'oauth2':
      return block('auth:oauth2', [['grant_type', x.grantType ?? 'client_credentials'], ['access_token_url', x.tokenUrl ?? ''], ['client_id', x.clientId ?? ''], ['client_secret', x.clientSecret ?? ''], ['scope', x.scope ?? '']]);
    default:
      return '';
  }
}

function rootBlocks(auth: AuthConfig | undefined, vars: KeyValue[] | undefined, pre?: string, post?: string, docs?: string, headers?: KeyValue[]): string | undefined {
  const parts = [
    block('headers', kvEntries(headers)),
    auth && auth.type !== 'inherit' ? block('auth', [['mode', authMode(auth)]]) + authBlock(auth) : '',
    block('vars:pre-request', kvEntries(vars)),
    textBlock('script:pre-request', script(pre)),
    textBlock('tests', script(post)),
    textBlock('docs', docs),
  ].filter(Boolean);
  return parts.length ? parts.join('\n') : undefined;
}

/** Status and JSONPath equals / exists checks as Bruno assertions; others are left out. */
function assertions(checks: CheckConfig[] | undefined): Array<[string, string, boolean]> {
  const out: Array<[string, string, boolean]> = [];
  for (const c of checks ?? []) {
    const path = typeof c.path === 'string' ? c.path.replace(/^\$\.?/, '') : '';
    const lit = (v: unknown) => (typeof v === 'string' ? `"${v}"` : JSON.stringify(v));
    if (c.type === 'status' && c.expected !== undefined) out.push(['res.status', `eq ${c.expected}`, false]);
    else if (c.type === 'equals' && path) out.push([`res.body.${path}`, `eq ${lit(c.expected)}`, false]);
    else if (c.type === 'exists' && path) out.push([`res.body.${path}`, 'isDefined', false]);
  }
  return out;
}

/** What would end a query value in an address, encoded; the rest (and {{variables}}) as written. */
const inUrl = (s: string) => s.replace(/[&#]/g, encodeURIComponent);

function requestBru(n: SavedHttpRequest | SavedGraphQLRequest, seq: number): string {
  if (n.kind === 'graphql') {
    const r = n.request;
    return [
      block('meta', [['name', n.name], ['type', 'graphql'], ['seq', String(seq)]]),
      block('post', [['url', r.endpoint], ['body', 'graphql'], ['auth', authMode(r.auth)]]),
      block('headers', kvEntries(r.headers)),
      authBlock(r.auth),
      textBlock('body:graphql', r.query),
      textBlock('body:graphql:vars', r.variables ? JSON.stringify(r.variables, null, 2) : undefined),
      textBlock('script:pre-request', script(n.preRequestScript)),
      block('assert', assertions(n.assertions)),
      textBlock('tests', script(n.testScript)),
    ]
      .filter(Boolean)
      .join('\n');
  }
  const r = n.request;
  const b = r.body;
  const bodyMode = !b || b.type === 'none' ? 'none' : b.type === 'form-urlencoded' ? 'form-urlencoded' : b.type === 'multipart' ? 'multipart-form' : b.type === 'binary' ? 'file' : b.type === 'json' || b.type === 'xml' || b.type === 'text' ? b.type : 'text';
  const body =
    !b || b.type === 'none'
      ? ''
      : b.type === 'form-urlencoded'
        ? block('body:form-urlencoded', kvEntries(b.fields))
        : b.type === 'multipart'
          ? block('body:multipart-form', (b.fields ?? []).filter((f) => f.key).map((f) => [f.key, f.kind === 'file' ? `@file(${f.value})` : f.value, f.enabled === false]))
          : b.type === 'binary'
            ? block('body:file', [['file', `@file(${b.filePath})${b.contentType ? ` @contentType(${b.contentType})` : ''}`]])
          : 'content' in b
            ? textBlock(`body:${bodyMode}`, String(b.content ?? ''))
            : '';
  const url = r.params?.some((p) => p.enabled !== false && p.key) ? `${r.url}${r.url.includes('?') ? '&' : '?'}${r.params.filter((p) => p.enabled !== false && p.key).map((p) => `${inUrl(p.key)}=${inUrl(p.value ?? '')}`).join('&')}` : r.url;
  return [
    block('meta', [['name', n.name], ['type', 'http'], ['seq', String(seq)]]),
    block(r.method.toLowerCase(), [['url', url], ['body', bodyMode], ['auth', authMode(r.auth)]]),
    block('params:query', kvEntries(r.params)),
    block('params:path', kvEntries(r.pathVariables)),
    block('headers', kvEntries(r.headers)),
    authBlock(r.auth),
    body,
    textBlock('script:pre-request', script(n.preRequestScript)),
    block('assert', assertions(n.assertions)),
    textBlock('tests', script(n.testScript)),
    textBlock('docs', n.description),
  ]
    .filter(Boolean)
    .join('\n');
}
