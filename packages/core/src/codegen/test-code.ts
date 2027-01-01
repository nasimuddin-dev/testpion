import { ApsError } from '../errors.js';
import type { AuthConfig, BodyConfig, CheckConfig, Collection, CollectionFolder, CollectionNode, HttpRequestSpec, SavedGraphQLRequest, SavedHttpRequest } from '../model/types.js';
import { withFolderDefaults, withFolderValues } from '../runner/folder-defaults.js';
import { Redactor } from '../util/redact.js';
import { emitTestCode } from './test-code-emit.js';
import { envName, variablesOf, type CodeCheck, type CodeRequest, type TestCodeFormat } from './test-code-model.js';

/**
 * Tests for other tools from requests: a k6 load script, a Playwright test file and a pytest module. `{{variables}}` stay
 * variables (read from the environment, `TP_name`), and a secret value is never written: it becomes a variable without a value.
 */
/** `$.items[0].id` as its steps; undefined for a path with a wildcard, a filter or a search. */
export function simplePath(path: string): Array<string | number> | undefined {
  const steps: Array<string | number> = [];
  let rest = path.trim().replace(/^\$/, '');
  if (rest && !/^[.[]/.test(rest)) rest = `.${rest}`;
  while (rest) {
    const m = /^\.([\p{L}_$][\p{L}\p{N}_$-]*)|^\[(\d+)\]|^\['([^'\\]+)'\]|^\["([^"\\]+)"\]/u.exec(rest);
    if (!m) return undefined;
    steps.push(m[2] !== undefined ? Number(m[2]) : (m[1] ?? m[3] ?? m[4])!);
    rest = rest.slice(m[0].length);
  }
  return steps;
}

/** The check in the generated file, or undefined when it has no counterpart there. */
function codeCheck(c: CheckConfig): CodeCheck | undefined {
  const label = c.name ? String(c.name) : undefined;
  const scalar = (v: unknown): v is string | number | boolean | null => v === null || ['string', 'number', 'boolean'].includes(typeof v);
  switch (c.type) {
    case 'status':
    case 'http-status': {
      const list = (Array.isArray(c.expected) ? c.expected : [c.expected ?? 200]) as unknown[];
      const parts = list.map((e) => (e === 'success' ? '[1-3]..' : e === 'error' ? '[45]..' : /^\dxx$/i.test(String(e)) ? `${String(e)[0]}..` : /^\d{3}$/.test(String(e)) ? String(e) : undefined));
      if (parts.includes(undefined)) return undefined;
      return parts.length === 1 && /^\d+$/.test(parts[0]!)
        ? { kind: 'status', label: label ?? `status is ${parts[0]}`, code: Number(parts[0]) }
        : { kind: 'status', label: label ?? `status is ${list.join(' or ')}`, pattern: `^(${parts.join('|')})$` };
    }
    case 'latency':
    case 'response-time': {
      const max = Number(c.max ?? c.expected);
      return Number.isFinite(max) && c.min === undefined ? { kind: 'latency', label: label ?? `answers within ${max} ms`, max } : undefined;
    }
    case 'exists': {
      const path = simplePath(String(c.path ?? ''));
      return path?.length ? { kind: 'exists', label: label ?? `${c.path} is there`, path } : undefined;
    }
    case 'equals':
    case 'exact-match':
    case 'json-path': {
      const path = simplePath(String(c.path ?? ''));
      // options (ignoreCase, …) change what counts as equal
      if (!path?.length || !scalar(c.expected) || Object.keys(c).some((k) => !['type', 'name', 'path', 'expected', 'enabled'].includes(k))) return undefined;
      return { kind: 'equals', label: label ?? `${c.path} is ${String(c.expected)}`, path, expected: c.expected };
    }
    case 'contains':
      return !c.path && !c.ignoreCase && typeof c.expected === 'string' ? { kind: 'contains', label: label ?? `contains ${c.expected}`, text: c.expected } : undefined;
    case 'header': {
      const name = String(c.header ?? c.name ?? c.path ?? '');
      if (!name || (c.expected !== undefined && !scalar(c.expected))) return undefined;
      return {
        kind: 'header',
        label: c.expected === undefined ? `has the header ${name}` : `${name} has ${String(c.expected)}`,
        name,
        ...(c.expected === undefined ? {} : { text: String(c.expected) }),
      };
    }
    default:
      return undefined;
  }
}

const TEXT_TYPES: Record<string, string> = { json: 'application/json', xml: 'application/xml', text: 'text/plain', html: 'text/html' };
const on = <T extends { enabled?: boolean; key: string }>(list: T[] | undefined): T[] => (list ?? []).filter((x) => x.enabled !== false && x.key);

/** Every HTTP and GraphQL request of a collection as a test file of another tool. `notes`: what is not in it. */
export function collectionToTestCode(c: Collection, format: TestCodeFormat): { text: string; notes: string[]; requests: number; fileName: string } {
  const redactor = new Redactor();
  const notes: string[] = [];
  const values = new Map(on(c.variables).map((v) => [v.key, v] as const));
  const secretNames = new Set<string>();
  /** A value as it may be written: a secret one becomes a variable to be given. */
  const safe = (key: string, value: string): string => {
    if (!value || /\{\{/.test(value) || (!redactor.isSensitiveKey(key) && redactor.redactString(value) === value)) return value;
    const name = key.replace(/[^\w.-]+/g, '_');
    secretNames.add(name);
    return `{{${name}}}`;
  };
  const safeText = (text: string) => redactor.redactString(text.replace(/"([^"\\]+)"(\s*:\s*)"((?:[^"\\]|\\.)*)"/g, (_all, k: string, colon: string, v: string) => `"${k}"${colon}"${safe(k, v)}"`));
  const safeUrl = (url: string) => url.replace(/([?&])([^=&#]+)=([^&#]*)/g, (_all, mark: string, k: string, v: string) => `${mark}${k}=${safe(k, v)}`).replace(/^([a-z]+:\/\/)[^/@{}]+@/i, '$1');

  const applyAuth = (r: CodeRequest, a: AuthConfig | undefined) => {
    if (!a || a.type === 'none' || a.type === 'inherit') return;
    if (a.type === 'bearer') r.headers.push(['Authorization', `${a.prefix ?? 'Bearer'} ${safe('token', a.token ?? '')}`.trim()]);
    else if (a.type === 'basic') r.basic = [a.username ?? '', safe('password', a.password ?? '')];
    else if (a.type === 'apiKey' && a.key) (a.in === 'query' ? r.params : r.headers).push([a.key, /\{\{/.test(a.value ?? '') ? a.value : safe('apiKey', a.value ?? '')]);
    else r.left.push(`its ${a.type} sign-in`);
  };
  const bodyOf = (r: CodeRequest, b: BodyConfig | undefined) => {
    if (!b || b.type === 'none' || r.method === 'GET' || r.method === 'HEAD') return;
    const type = (t: string) => {
      if (!r.headers.some(([k]) => /^content-type$/i.test(k))) r.headers.push(['Content-Type', t]);
    };
    if (b.type === 'form-urlencoded') {
      type('application/x-www-form-urlencoded');
      r.body = { kind: 'form', fields: on(b.fields).map((f) => [f.key, safe(f.key, f.value)]) };
    } else if (b.type === 'multipart') {
      r.headers = r.headers.filter(([k]) => !/^content-type$/i.test(k));
      r.body = { kind: 'multipart', fields: on(b.fields).map((f) => (f.kind === 'file' ? { key: f.key, value: f.value, file: true } : { key: f.key, value: safe(f.key, f.value) })) };
    } else if (b.type === 'binary') {
      type(b.contentType ?? 'application/octet-stream');
      r.body = { kind: 'file', path: b.filePath };
    } else {
      type(TEXT_TYPES[b.type]!);
      r.body = { kind: 'text', text: safeText(b.content) };
    }
  };

  const withScheme = (url: string) => (/^([a-z][a-z0-9+.-]*:\/\/|\{\{)/i.test(url) ? url : `http://${url}`);

  const requests: CodeRequest[] = [];
  const add = (n: SavedHttpRequest | SavedGraphQLRequest, folders: CollectionFolder[], inherited: AuthConfig | undefined) => {
    const variables = n.kind === 'graphql' ? n.request.variables : undefined;
    const own: HttpRequestSpec =
      n.kind === 'http'
        ? n.request
        : {
            method: 'POST',
            url: n.request.endpoint,
            headers: n.request.headers,
            auth: n.request.auth,
            settings: n.request.settings,
            body: {
              type: 'json',
              content: `{"query":${JSON.stringify(n.request.query)}${n.request.operationName ? `,"operationName":${JSON.stringify(n.request.operationName)}` : ''},"variables":${typeof variables === 'string' ? variables.trim() || '{}' : JSON.stringify(variables ?? {})}}`,
            },
          };
    const spec = withFolderValues(withFolderDefaults(own, c, folders), folders);
    const path = new Map(on(spec.pathVariables).map((v) => [v.key, v.value] as const));
    const r: CodeRequest = {
      name: [...folders.map((f) => f.name), n.name].join(' / '),
      method: (spec.method || 'GET').toUpperCase(),
      // (not the port, and not what follows ://)
      url: safeUrl(withScheme(spec.url.trim()).replace(/\/:([A-Za-z_][\w-]*)/g, (all, k: string) => (path.has(k) ? `/${path.get(k)}` : all))),
      params: on(spec.params).map((p) => [p.key, safe(p.key, p.value)]),
      headers: on(spec.headers).map((h) => [h.key, safe(h.key, h.value)]),
      ...(spec.settings?.followRedirects === false ? { noRedirect: true } : {}),
      checks: [],
      left: [],
    };
    const cookies = on(spec.cookies);
    if (cookies.length) r.headers.push(['Cookie', cookies.map((k) => `${k.key}=${/\{\{/.test(k.value) ? k.value : (secretNames.add(`cookie_${k.key}`), `{{cookie_${k.key}}}`)}`).join('; ')]);
    applyAuth(r, !spec.auth || spec.auth.type === 'inherit' ? withFolderValues(inherited, folders) : spec.auth);
    bodyOf(r, spec.body);
    for (const a of n.assertions ?? []) {
      if ((a as { enabled?: boolean }).enabled === false) continue;
      const check = codeCheck(a);
      if (check) r.checks.push(check);
      else r.left.push(`its check "${a.name ?? a.type}"`);
    }
    if (n.preRequestScript?.trim() || n.testScript?.trim() || folders.some((f) => f.preRequestScript?.trim() || f.testScript?.trim()) || c.preRequestScript?.trim() || c.testScript?.trim())
      r.left.push('its scripts');
    if (r.left.length) notes.push(`${r.name}: ${r.left.join(', ')}`);
    requests.push(r);
  };
  const walk = (nodes: CollectionNode[], folders: CollectionFolder[], auth: AuthConfig | undefined) => {
    for (const n of nodes)
      if (n.kind === 'folder') walk(n.items, [...folders, n], n.auth && n.auth.type !== 'inherit' ? n.auth : auth);
      else add(n, folders, auth);
  };
  walk(c.items, [], c.auth);
  if (!requests.length) throw new ApsError('ConfigurationError', `"${c.name}" has no HTTP or GraphQL request to write a test from`);

  const variables = variablesOf(requests, (name) => {
    const v = values.get(name);
    const value = v === undefined ? undefined : String(v.value ?? '');
    const secret = secretNames.has(name) || (v as { secret?: boolean } | undefined)?.secret || redactor.isSensitiveKey(name) || (value !== undefined && redactor.redactString(value) !== value);
    return secret ? undefined : value || undefined;
  });
  const missing = variables.filter((v) => v.value === undefined).map((v) => envName(v.name));
  if (missing.length) notes.push(`give these as environment variables: ${missing.join(', ')}`);
  const slug =
    c.name
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, '-')
      .replace(/^-|-$/g, '') || 'collection';
  return {
    text: emitTestCode(format, { title: c.name, requests, variables }),
    notes,
    requests: requests.length,
    fileName: format === 'k6' ? `${slug}.k6.js` : format === 'playwright' ? `${slug}.spec.ts` : `test_${slug.replace(/-/g, '_')}.py`,
  };
}
