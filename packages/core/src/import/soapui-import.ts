import { nodeRequire } from '../util/lazy-require.js';
import type { AuthConfig, BodyConfig, CheckConfig, CollectionFolder, CollectionNode, HttpRequestSpec, KeyValue, SavedHttpRequest } from '../model/types.js';
import { ApsError } from '../errors.js';
import { shortId } from '../util/ids.js';
import { collectionOf } from './import-helpers.js';
import { decodeNumericRefs } from './jmx-import.js';
import { Findings, newDocument, type ImportDocument } from './model.js';

/**
 * A SoapUI (or ReadyAPI) project file as a collection: a folder per interface with its saved requests (SOAP and REST), a folder
 * per test suite and test case with the request steps in order. Assertions become checks, `${#Project#name}` becomes a variable.
 * A step that is not a request (Groovy, property transfer, delay, data source) is named in the report.
 */

let fxp: typeof import('fast-xml-parser') | undefined;
const xml = (): typeof import('fast-xml-parser') => (fxp ??= typeof require === 'function' ? require('fast-xml-parser') : nodeRequire('fast-xml-parser'));

export const isSoapUi = (text: string): boolean => /<(?:[\w.-]+:)?soapui-project[\s>]/.test(text.slice(0, 4000));

interface Node {
  tag: string;
  attrs: Record<string, string>;
  text: string;
  kids: Node[];
}
type Raw = Record<string, unknown>;

function nodes(raw: Raw[]): Node[] {
  return raw.flatMap((o): Node[] => {
    const tag = Object.keys(o).find((k) => k !== ':@');
    if (!tag || tag === '#text' || tag === '#cdata' || tag.startsWith('?')) return [];
    const inner = (o[tag] as Raw[]) ?? [];
    const attrs = Object.fromEntries(Object.entries((o[':@'] as Record<string, unknown> | undefined) ?? {}).map(([k, v]) => [k.replace(/^@_/, ''), String(v)]));
    const text = inner
      .map((k) => (k['#text'] !== undefined ? String(k['#text']) : k['#cdata'] !== undefined ? ((k['#cdata'] as Raw[]) ?? []).map((c) => String(c['#text'] ?? '')).join('') : ''))
      .join('');
    return [{ tag, attrs, text, kids: nodes(inner) }];
  });
}

const child = (n: Node | undefined, tag: string): Node | undefined => n?.kids.find((k) => k.tag === tag);
const all = (n: Node | undefined, tag: string): Node[] => (n?.kids ?? []).filter((k) => k.tag === tag);
const textAt = (n: Node | undefined, tag: string): string => (child(n, tag)?.text ?? '').trim();
const nameOf = (n: Node, fallback: string): string => n.attrs.name?.trim() || fallback;

/** Where a property is looked for: the suite and the case of the step that uses it. */
interface Scope {
  suite?: Node;
  testCase?: Node;
}

export function parseSoapUi(source: string): ImportDocument {
  let root: Node | undefined;
  try {
    const parser = new (xml().XMLParser)({
      preserveOrder: true,
      ignoreAttributes: false,
      removeNSPrefix: true,
      attributeNamePrefix: '@_',
      parseTagValue: false,
      parseAttributeValue: false,
      trimValues: false,
      processEntities: true,
      cdataPropName: '#cdata',
    });
    root = nodes(parser.parse(decodeNumericRefs(source, '\r')) as Raw[]).find((n) => n.tag === 'soapui-project');
  } catch (e) {
    throw new ApsError('ValidationError', `The SoapUI project is not valid XML: ${(e as Error).message}`);
  }
  if (!root) throw new ApsError('ValidationError', 'The file has no soapui-project');
  const project = root;
  const findings = new Findings();
  const projectName = nameOf(project, 'SoapUI project');
  const variables = new Map<string, string>();
  /** The variable of a property, by where the property is. */
  const byOwner = new Map<Node, Map<string, string>>();
  const clean = (s: string) => s.trim().replace(/[^\w.-]+/g, '_') || 'value';
  const declare = (owner: Node, list: Node[]) => {
    const names = new Map<string, string>();
    for (const p of list) {
      const key = textAt(p, 'name');
      if (!key) continue;
      const value = child(p, 'value')?.text ?? '';
      let name = clean(key);
      // the same name with another value elsewhere: this one says whose it is
      if (variables.has(name) && variables.get(name) !== value) name = `${clean(nameOf(owner, 'step'))}_${name}`;
      for (let i = 2; variables.has(name) && variables.get(name) !== value; i++) name = `${name.replace(/_\d+$/, '')}_${i}`;
      variables.set(name, value);
      names.set(key, name);
    }
    if (names.size) byOwner.set(owner, names);
  };
  const properties = (n: Node) => all(child(n, 'properties'), 'property');
  declare(project, properties(project));
  const suites = all(project, 'testSuite');
  for (const s of suites) {
    declare(s, properties(s));
    for (const c of all(s, 'testCase')) {
      declare(c, properties(c));
      for (const step of all(c, 'testStep')) if (step.attrs.type === 'properties') declare(step, properties(child(step, 'config') ?? step));
    }
  }

  const unknown = new Map<string, string[]>();
  const said = (what: string, where: string) => {
    const l = unknown.get(what) ?? unknown.set(what, []).get(what)!;
    if (!l.includes(where)) l.push(where);
  };
  /** `${…}` of SoapUI as `{{…}}`. */
  const fill = (text: string, where: string, scope: Scope = {}): string =>
    text.replace(/\$\{([^{}]*)\}/g, (whole, inner: string) => {
      const expr = inner.trim();
      if (/^=\s*(java\.util\.)?UUID\.randomUUID\(\)/.test(expr)) return '{{$guid}}';
      if (/^=/.test(expr)) {
        said(`the Groovy expression ${whole} stays as text`, where);
        return whole;
      }
      const m = /^#(Project|TestSuite|TestCase|MockService|Global|System|Env)#(.+)$/.exec(expr);
      const step = m ? undefined : /^([^#]+)#(.+)$/.exec(expr);
      const owner =
        m?.[1] === 'Project'
          ? project
          : m?.[1] === 'TestSuite'
            ? scope.suite
            : m?.[1] === 'TestCase'
              ? scope.testCase
              : step
                ? all(scope.testCase, 'testStep').find((x) => x.attrs.name === step[1])
                : undefined;
      const key = (m?.[2] ?? step?.[2] ?? expr).trim();
      const known = owner && byOwner.get(owner)?.get(key);
      if (known) return `{{${known}}}`;
      if (/#/.test(key) || (step && !known)) {
        said(`${whole} takes a value from another step: set it with a script or an extracted value`, where);
        return `{{${clean(expr)}}}`;
      }
      return `{{${clean(key)}}}`;
    });

  /** The first address of an interface is a variable: one place to point it at another server. */
  const endpoints = new Map<string, { value: string; variable: string }>();
  const interfaces = all(project, 'interface');
  for (const i of interfaces) {
    const value = textAt(child(i, 'endpoints'), 'endpoint').replace(/\/+$/, '');
    if (!value) continue;
    let variable = interfaces.length === 1 ? 'baseUrl' : `${clean(nameOf(i, 'service'))}Url`;
    for (let n = 1, name = variable; variables.has(variable); n++) variable = `${name}_endpoint${n === 1 ? '' : n}`;
    variables.set(variable, fill(value, nameOf(i, 'service')));
    endpoints.set(nameOf(i, ''), { value, variable });
  }
  const address = (own: string, service: string, where: string, scope: Scope): string => {
    const e = endpoints.get(service);
    const given = own.trim().replace(/\/+$/, '');
    if (!given || given === e?.value) return e ? `{{${e.variable}}}` : 'http://localhost';
    return fill(given, where, scope);
  };

  const headersOf = (request: Node, where: string, scope: Scope): KeyValue[] => {
    const setting = all(child(request, 'settings'), 'setting').find((s) => /request-headers$/.test(s.attrs.id ?? ''));
    if (!setting?.text.trim()) return [];
    // (the setting holds XML as text: entries with a key and a value)
    return [...setting.text.matchAll(/<(?:[\w.-]+:)?entry\b([^>]*)>/g)].flatMap((m) => {
      const at = (n: string) =>
        new RegExp(`\\b${n}="([^"]*)"`)
          .exec(m[1]!)?.[1]
          ?.replace(/&lt;/g, '<')
          .replace(/&gt;/g, '>')
          .replace(/&quot;/g, '"')
          .replace(/&apos;/g, "'")
          .replace(/&amp;/g, '&');
      const key = at('key');
      return key ? [{ key, value: fill(at('value') ?? '', where, scope) }] : [];
    });
  };
  const authOf = (request: Node, where: string, scope: Scope): AuthConfig | undefined => {
    const c = child(request, 'credentials');
    const username = textAt(c, 'username');
    const type = textAt(c, 'authType') || textAt(c, 'selectedAuthProfile');
    if (username && (!type || /basic|preemptive|global|no auth/i.test(type))) return { type: 'basic', username: fill(username, where, scope), password: fill(textAt(c, 'password'), where, scope) };
    if (/spnego|kerberos/i.test(type)) return { type: 'kerberos' };
    if (username || /oauth|ntlm/i.test(type))
      findings.add({
        code: 'AUTH_UNSUPPORTED',
        severity: 'changed',
        where: [where],
        field: 'auth',
        message: `"${where}": its ${type || 'sign-in'} was not imported; choose it again under Authorization`,
      });
    return undefined;
  };

  const configOf = (a: Node) => child(a, 'configuration');
  const scalar = (text: string): string | number | boolean | null => {
    const t = text.trim();
    if (t === 'true' || t === 'false') return t === 'true';
    if (t === 'null') return null;
    return /^-?(0|[1-9]\d{0,14})(\.\d+)?$/.test(t) ? Number(t) : t;
  };
  const checksOf = (request: Node, where: string, scope: Scope): CheckConfig[] =>
    all(request, 'assertion').flatMap((a): CheckConfig[] => {
      const type = a.attrs.type ?? '';
      const c = configOf(a);
      const name = a.attrs.name ? { name: a.attrs.name } : {};
      const left = (why: string): CheckConfig[] => {
        findings.add({
          code: 'NOT_IMPORTED',
          severity: 'not-imported',
          where: [where],
          field: 'assertions',
          message: `"${where}": the assertion "${a.attrs.name || type}" ${why} and was not imported`,
        });
        return [];
      };
      if (a.attrs.disabled === 'true') return left('is switched off');
      switch (type) {
        case 'Valid HTTP Status Codes': {
          const codes = textAt(c, 'codes')
            .split(/[\s,]+/)
            .filter((x) => /^\d{3}$/.test(x))
            .map(Number);
          return codes.length ? [{ type: 'status', expected: codes.length === 1 ? codes[0] : codes, ...name }] : left('names no status that is a number');
        }
        case 'Simple Contains':
        case 'Simple NotContains': {
          const token = fill(child(c, 'token')?.text ?? '', where, scope);
          const not = type === 'Simple NotContains';
          if (textAt(c, 'useRegEx') === 'true') return [{ type: not ? 'not-regex' : 'regex', expected: token, ...name }];
          return token ? [{ type: not ? 'not-contains' : 'contains', expected: token, ...(textAt(c, 'ignoreCase') === 'true' ? { ignoreCase: true } : {}), ...name }] : left('looks for nothing');
        }
        case 'Response SLA Assertion': {
          const max = Number(textAt(c, 'SLA'));
          return Number.isFinite(max) && max > 0 ? [{ type: 'latency', max, ...name }] : left('has a time that is not a number');
        }
        case 'SOAP Response':
          return [{ type: 'xpath', path: "count(/*[local-name()='Envelope'])", expected: 1, ...name }];
        // (the two are named the other way round in the file: the first is shown as "Not SOAP Fault")
        case 'SOAP Fault Assertion':
          return [{ type: 'xpath', path: "count(//*[local-name()='Fault'])", expected: 0, ...name }];
        case 'Not SOAP Fault Assertion':
          return [{ type: 'xpath', path: "count(//*[local-name()='Fault'])", expected: 1, ...name }];
        case 'JsonPath Match':
          return [{ type: 'equals', path: textAt(c, 'path'), expected: scalar(fill(child(c, 'content')?.text ?? '', where, scope)), ...name }];
        case 'JsonPath Existence Match':
          return [{ type: textAt(c, 'content') === 'false' ? 'not-exists' : 'exists', path: textAt(c, 'path'), ...name }];
        case 'XPath Match': {
          const raw = child(c, 'path')?.text ?? '';
          const namespaces: Record<string, string> = {};
          const path = raw.replace(/declare\s+namespace\s+([\w.-]+)\s*=\s*(['"])(.*?)\2\s*;?/g, (_all, prefix: string, _q: string, uri: string) => ((namespaces[prefix] = uri), '')).trim();
          const content = fill(child(c, 'content')?.text ?? '', where, scope).trim();
          // XQuery, or a comparison with a piece of XML, is more than a value at a path
          if (!path || /^((for|let)\b|<)/.test(path) || content.startsWith('<')) return left('compares a piece of XML');
          return [{ type: 'xpath', path: fill(path, where, scope), ...(Object.keys(namespaces).length ? { namespaces } : {}), expected: scalar(content), ...name }];
        }
        default:
          return left('has no counterpart here');
      }
    });

  const make = (name: string, request: HttpRequestSpec, from: Node, scope: Scope): SavedHttpRequest => {
    const auth = authOf(from, name, scope);
    const headers = [...(request.headers ?? []), ...headersOf(from, name, scope)];
    const assertions = checksOf(from, name, scope);
    const description = textAt(from, 'description');
    return {
      kind: 'http',
      id: shortId('req-'),
      name,
      ...(description ? { description } : {}),
      request: { ...request, ...(headers.length ? { headers } : {}), ...(auth ? { auth } : {}) },
      ...(assertions.length ? { assertions } : {}),
    };
  };

  const soap = (name: string, service: Node | undefined, operation: Node | undefined, from: Node, scope: Scope): SavedHttpRequest => {
    const action = operation?.attrs.action ?? '';
    const v12 = service?.attrs.soapVersion === '1_2';
    if (all(from, 'attachment').length) findings.add({ code: 'NOT_IMPORTED', severity: 'changed', where: [name], message: `"${name}": its attachments were not imported` });
    return make(
      name,
      {
        method: 'POST',
        url: address(textAt(from, 'endpoint'), service ? nameOf(service, '') : '', name, scope),
        headers: v12
          ? [{ key: 'Content-Type', value: `application/soap+xml;charset=UTF-8${action ? `;action="${action}"` : ''}` }]
          : [
              { key: 'Content-Type', value: 'text/xml;charset=UTF-8' },
              { key: 'SOAPAction', value: `"${action}"` },
            ],
        body: { type: 'xml', content: fill(child(from, 'request')?.text ?? '', name, scope).replace(/\r\n?/g, '\n') },
      },
      from,
      scope,
    );
  };

  const entries = (n: Node | undefined): Map<string, string> =>
    new Map([...all(n, 'entry').map((e) => [e.attrs.key ?? '', e.attrs.value ?? ''] as const), ...all(n, 'parameter').map((p) => [textAt(p, 'name'), child(p, 'value')?.text ?? ''] as const)]);
  const rest = (name: string, service: Node | undefined, path: string, declared: Node[], method: string, from: Node, scope: Scope): SavedHttpRequest => {
    const values = entries(child(from, 'parameters'));
    const params: KeyValue[] = [];
    const headers: KeyValue[] = [];
    const inPath: KeyValue[] = [];
    let at = path;
    const styles = new Map(declared.map((p) => [textAt(p, 'name'), p] as const));
    for (const [key, p] of styles) {
      const value = fill(values.get(key) ?? child(p, 'value')?.text ?? textAt(p, 'default'), name, scope);
      const style = (textAt(p, 'style') || 'QUERY').toUpperCase();
      if (style === 'TEMPLATE') {
        at = at.split(`{${key}}`).join(`:${clean(key)}`);
        inPath.push({ key: clean(key), value });
      } else if (style === 'HEADER') headers.push({ key, value, enabled: value !== '' });
      else if (style === 'QUERY') params.push({ key, value, enabled: value !== '' });
      else said(`the ${style.toLowerCase()} parameter ${key} was not imported`, name);
    }
    for (const [key, value] of values) if (key && !styles.has(key)) params.push({ key, value: fill(value, name, scope) });
    // "Post QueryString": the query parameters are the body, as a form
    const posted = from.attrs.postQueryString === 'true' && !['GET', 'HEAD'].includes(method);
    const content = posted ? '' : (child(from, 'request')?.text ?? '');
    const media = from.attrs.mediaType || 'application/json';
    let body: BodyConfig | undefined;
    if (content.trim() && !['GET', 'HEAD'].includes(method)) {
      body = { type: /json/i.test(media) ? 'json' : /xml/i.test(media) ? 'xml' : 'text', content: fill(content, name, scope).replace(/\r\n?/g, '\n') };
      if (!/^application\/(json|xml)$/i.test(media)) headers.unshift({ key: 'Content-Type', value: media });
    }
    if (posted && params.length) body = { type: 'form-urlencoded', fields: params.splice(0) };
    return make(
      name,
      {
        method,
        url: `${address(textAt(from, 'endpoint'), service ? nameOf(service, '') : '', name, scope)}${at}`,
        ...(params.length ? { params } : {}),
        ...(inPath.length ? { pathVariables: inPath } : {}),
        ...(headers.length ? { headers } : {}),
        ...(body ? { body } : {}),
      },
      from,
      scope,
    );
  };

  interface Resource {
    node: Node;
    path: string;
    params: Node[];
  }
  /** Every resource of a REST service with its full path and the parameters it inherits. */
  const resources = (service: Node): Resource[] => {
    const out: Resource[] = [];
    const walk = (n: Node, base: string, params: Node[]) => {
      for (const r of all(n, 'resource')) {
        const own = (r.attrs.path ?? '').replace(/\/+$/, '');
        const path = `${base}${own && !own.startsWith('/') ? '/' : ''}${own}`;
        const mine = [...params, ...all(child(r, 'parameters'), 'parameter')];
        out.push({ node: r, path, params: mine });
        walk(r, path, mine);
      }
    };
    walk(service, (service.attrs.basePath ?? '').replace(/\/+$/, ''), []);
    return out;
  };

  const folder = (name: string, items: CollectionNode[], description?: string): CollectionFolder => ({ kind: 'folder', id: shortId('fld-'), name, ...(description ? { description } : {}), items });
  const items: CollectionNode[] = [];
  for (const i of interfaces) {
    const name = nameOf(i, 'Service');
    const own: CollectionNode[] = [];
    if (/RestService/.test(i.attrs.type ?? '') || i.attrs.basePath !== undefined || all(i, 'resource').length) {
      for (const r of resources(i)) {
        const saved = all(r.node, 'method').flatMap((m) => {
          const params = [...r.params, ...all(child(m, 'parameters'), 'parameter')];
          const list = all(m, 'request');
          return list.map((q) =>
            rest(list.length > 1 ? `${nameOf(m, 'Method')}: ${nameOf(q, 'Request')}` : nameOf(m, nameOf(q, 'Request')), i, r.path, params, (m.attrs.method || 'GET').toUpperCase(), q, {}),
          );
        });
        if (saved.length) own.push(folder(nameOf(r.node, r.path || 'Resource'), saved));
      }
    } else
      for (const op of all(i, 'operation')) {
        const calls = all(op, 'call');
        for (const q of calls) own.push(soap(calls.length > 1 ? `${nameOf(op, 'Operation')}: ${nameOf(q, 'Request')}` : nameOf(op, 'Operation'), i, op, q, {}));
      }
    if (own.length) items.push(folder(name, own, textAt(i, 'description')));
  }

  const skipped = new Map<string, string[]>();
  for (const s of suites) {
    const cases: CollectionNode[] = [];
    for (const c of all(s, 'testCase')) {
      const scope: Scope = { suite: s, testCase: c };
      const steps: CollectionNode[] = [];
      for (const step of all(c, 'testStep')) {
        const name = nameOf(step, 'Step');
        const config = child(step, 'config');
        const type = step.attrs.type ?? '';
        const service = interfaces.find((i) => i.attrs.name === (type === 'restrequest' ? config?.attrs.service : textAt(config, 'interface')));
        if (type === 'request' && child(config, 'request'))
          steps.push(
            soap(
              name,
              service,
              all(service, 'operation').find((o) => o.attrs.name === textAt(config, 'operation')),
              child(config, 'request')!,
              scope,
            ),
          );
        else if (type === 'restrequest' && child(config, 'restRequest')) {
          const path = config!.attrs.resourcePath ?? '';
          const r = service && resources(service).find((x) => x.path === path);
          const m = all(r?.node, 'method').find((x) => x.attrs.name === config!.attrs.methodName);
          steps.push(rest(name, service, path, [...(r?.params ?? []), ...all(child(m, 'parameters'), 'parameter')], (m?.attrs.method || 'GET').toUpperCase(), child(config, 'restRequest')!, scope));
        } else if (type === 'httprequest' && config) {
          const at = fill(textAt(config, 'endpoint'), name, scope);
          const made = rest(name, undefined, '', all(child(config, 'parameters'), 'parameter'), (config.attrs.method || 'GET').toUpperCase(), config, scope);
          steps.push({ ...made, request: { ...made.request, url: at || made.request.url } });
        } else if (type !== 'properties') {
          (skipped.get(type) ?? skipped.set(type, []).get(type)!).push(`${nameOf(c, 'Case')} / ${name}`);
          continue;
        }
        if (step.attrs.disabled === 'true') said('it is switched off in SoapUI; here it runs with its folder', name);
      }
      if (steps.length) cases.push(folder(nameOf(c, 'Test case'), steps, textAt(c, 'description')));
      const scripts = [child(c, 'setupScript'), child(c, 'tearDownScript')].filter((x) => x?.text.trim());
      if (scripts.length) said('its set-up or tear-down script (Groovy) was not imported', nameOf(c, 'Case'));
      const loads = all(c, 'loadTest').length + all(c, 'securityTest').length;
      if (loads) said('its load or security tests were not imported (run its folder under load, or testpion security)', nameOf(c, 'Case'));
    }
    if (cases.length) items.push(folder(nameOf(s, 'Test suite'), cases, textAt(s, 'description')));
  }
  const KINDS: Record<string, string> = {
    groovy: 'Groovy script',
    transfer: 'property transfer',
    delay: 'delay',
    datasource: 'data source',
    datasourceloop: 'data source loop',
    jdbc: 'JDBC request',
    goto: 'conditional goto',
    calltestcase: 'run test case',
    mockresponse: 'mock response',
  };
  for (const [type, where] of skipped)
    findings.add({
      code: 'NOT_IMPORTED',
      severity: 'not-imported',
      where: where.length === 1 ? [where[0]!] : [],
      message: `${where.length} ${KINDS[type] ?? type} step${where.length === 1 ? ' was' : 's were'} not imported (${where.slice(0, 3).join(', ')}${where.length > 3 ? ' …' : ''})${type === 'transfer' ? ': set the variable in the test script of the request it reads from' : ''}`,
    });
  for (const [what, where] of unknown)
    findings.add({
      code: 'NOTE',
      severity: 'changed',
      where: where.length === 1 ? [where[0]!] : [],
      message: `${where
        .slice(0, 3)
        .map((w) => `"${w}"`)
        .join(', ')}${where.length > 3 ? ` and ${where.length - 3} more` : ''}: ${what}`,
    });
  const mocks = all(project, 'mockService').length + all(project, 'restMockService').length;
  if (mocks) findings.add({ code: 'NOT_IMPORTED', severity: 'not-imported', where: [], message: `${mocks} mock service${mocks === 1 ? ' was' : 's were'} not imported` });

  const description = textAt(project, 'description');
  const collection = collectionOf(projectName, items, { ...(description ? { description } : {}), variables: [...variables].map(([key, value]) => ({ key, value })) });
  return newDocument('soapui', source, {
    tool: 'SoapUI',
    ...(project.attrs['soapui-version'] ? { version: project.attrs['soapui-version'] } : {}),
    collections: [collection],
    findings: findings.list,
    ...(project.attrs.id ? { sourceKey: project.attrs.id } : {}),
  });
}
