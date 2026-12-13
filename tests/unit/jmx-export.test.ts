import { describe, expect, it } from 'vitest';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { jmxPlanOf, jmxStepsOfTests, loadPlanToJmx, type JmxPlan } from '../../packages/core/src/load/jmx-export.js';
import { decodeNumericRefs, isJmx, parseJmx } from '../../packages/core/src/import/jmx-import.js';
import type { LoadTestConfig } from '../../packages/core/src/load/load.js';
import type { CollectionFolder, CollectionNode, SavedHttpRequest, TestCase } from '../../packages/core/src/model/types.js';

/** Every element of the plan with its tag, name and properties, in document order (read with the parser the importer uses). */
interface Found {
  tag: string;
  name: string;
  enabled: string;
  props: Record<string, string>;
  raw: string;
}
function elements(xml: string): Found[] {
  expect(XMLValidator.validate(xml)).toBe(true);
  const parsed = new XMLParser({ preserveOrder: true, ignoreAttributes: false, attributeNamePrefix: '@_', parseTagValue: false, trimValues: false }).parse(decodeNumericRefs(xml)) as Array<
    Record<string, unknown>
  >;
  const out: Found[] = [];
  const text = (kids: Array<Record<string, unknown>>): string => kids.map((k) => (k['#text'] !== undefined ? String(k['#text']) : '')).join('');
  const walk = (nodes: Array<Record<string, unknown>>) => {
    for (const n of nodes) {
      const tag = Object.keys(n).find((k) => k !== ':@')!;
      if (tag === '#text' || tag === '?xml') continue;
      const kids = (n[tag] as Array<Record<string, unknown>>) ?? [];
      const attrs = (n[':@'] as Record<string, string>) ?? {};
      if (attrs['@_testclass']) {
        const props: Record<string, string> = {};
        const collect = (list: Array<Record<string, unknown>>, prefix: string) => {
          for (const k of list) {
            const t = Object.keys(k).find((x) => x !== ':@')!;
            if (t === '#text') continue;
            const a = (k[':@'] as Record<string, string>) ?? {};
            const inner = (k[t] as Array<Record<string, unknown>>) ?? [];
            if (t === 'elementProp' || t === 'collectionProp') collect(inner, `${prefix}${a['@_name'] ?? ''}/`);
            else if (t === 'doubleProp')
              props[`${prefix}${text((inner.find((x) => 'name' in x)!.name as Array<Record<string, unknown>>) ?? [])}`] = text(
                (inner.find((x) => 'value' in x)!.value as Array<Record<string, unknown>>) ?? [],
              );
            else props[`${prefix}${a['@_name'] ?? t}`] = text(inner);
          }
        };
        collect(kids, '');
        out.push({ tag, name: attrs['@_testname'] ?? '', enabled: attrs['@_enabled'] ?? '', props, raw: JSON.stringify(kids) });
      }
      walk(kids);
    }
  };
  walk(parsed);
  return out;
}
const of = (list: Found[], tag: string) => list.filter((e) => e.tag === tag);
const requests = (items: CollectionNode[]): SavedHttpRequest[] =>
  items.flatMap((n) => (n.kind === 'folder' ? requests((n as CollectionFolder).items) : n.kind === 'http' ? [n as SavedHttpRequest] : []));
const live = (list: Array<{ key: string; value: string }> | undefined) => (list ?? []).map(({ key, value }) => ({ key, value }));

const shop: JmxPlan = {
  name: 'Shop <checkout> & "pay"',
  description: 'The checkout path',
  load: { virtualUsers: 25, durationSec: 120, rampUpSec: 10, onError: 'nextIteration', think: { kind: 'uniform', ms: 500, spreadMs: 200 } },
  variables: { baseUrl: 'https://shop.test:8443/api', tenant: 'acme', password: 'hunter2' },
  scenarios: [
    {
      name: 'Buyers',
      steps: [
        {
          name: 'Log in',
          request: {
            method: 'POST',
            url: '{{baseUrl}}/login?next=%2Fcart',
            headers: [
              { key: 'X-Tenant', value: '{{tenant}}' },
              { key: 'X-Off', value: 'no', enabled: false },
            ],
            body: { type: 'json', content: '{\n  "user": "ann & <bob>",\r\n  "password": "{{password}}",\n  "n": {{$randomInt(1,9)}}\n}' },
          },
          extract: {
            token: '$.access_token',
            csrf: { regex: 'name="csrf" value="([^"]+)"', default: 'none' },
            session: { header: 'X-Session' },
            sku: { between: ['sku=', '&'], match: 2 },
            title: { css: 'h1', attr: 'title' },
          },
          assertions: [
            { type: 'status', expected: 200 },
            { type: 'contains', expected: 'access_token' },
            { type: 'equals', path: '$.user.name', expected: 'ann' },
            { type: 'exists', path: '$.access_token' },
            { type: 'latency', max: 800 },
          ],
          once: true,
        },
        { delayMs: 1500, name: 'Look at the cart' },
        {
          name: 'Search',
          transaction: 'Browse',
          request: {
            method: 'GET',
            url: '{{baseUrl}}/pets',
            params: [
              { key: 'q', value: 'cat & dog' },
              { key: 'page', value: '{{page}}' },
            ],
            auth: { type: 'bearer', token: '{{token}}' },
          },
          assertions: [
            { type: 'status', expected: ['2xx', 304] },
            { type: 'not-contains', expected: 'Internal Server Error' },
          ],
        },
        {
          name: 'Pet',
          transaction: 'Browse',
          request: { method: 'GET', url: 'https://shop.test:8443/api/pets/:id', pathVariables: [{ key: 'id', value: '{{petId}}' }], settings: { timeoutMs: 5000, followRedirects: false } },
          assertions: [
            { type: 'status', expected: 404 },
            { type: 'regex', expected: 'not\\s+found', flags: 'i' },
            { type: 'header', header: 'Content-Type', expected: 'json' },
          ],
        },
        {
          name: 'Order',
          request: {
            method: 'POST',
            url: '{{baseUrl}}/orders',
            body: {
              type: 'form-urlencoded',
              fields: [
                { key: 'sku', value: '{{sku}}' },
                { key: 'note', value: 'a=b&c' },
              ],
            },
          },
          assertions: [{ type: 'status', expected: 201 }],
        },
      ],
    },
  ],
};

describe('a load plan as a JMeter test plan', () => {
  it('writes a plan JMeter reads: thread group, samplers, headers, timers, extractors and assertions', () => {
    const r = loadPlanToJmx(shop);
    expect(r.xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<jmeterTestPlan version="1.2" properties="5.0" jmeter="5.6.3">')).toBe(true);
    expect(isJmx(r.xml)).toBe(true);
    const all = elements(r.xml);
    expect(all[0]).toMatchObject({ tag: 'TestPlan', name: 'Shop <checkout> & "pay"' });
    expect(all[0]!.props['TestPlan.comments']).toBe('The checkout path');

    const [group] = of(all, 'ThreadGroup');
    expect(group).toMatchObject({ name: 'Buyers', enabled: 'true' });
    expect(group!.props).toMatchObject({
      'ThreadGroup.num_threads': '25',
      'ThreadGroup.ramp_time': '10',
      'ThreadGroup.scheduler': 'true',
      'ThreadGroup.duration': '120',
      'ThreadGroup.on_sample_error': 'startnextloop',
      'ThreadGroup.main_controller/LoopController.loops': '-1',
    });

    const samplers = of(all, 'HTTPSamplerProxy');
    expect(samplers.map((s) => s.name)).toEqual(['Log in', 'Search', 'Pet', 'Order']);
    // the base URL's value is the server; a query of a request with a body stays in the path
    expect(samplers[0]!.props).toMatchObject({
      'HTTPSampler.protocol': 'https',
      'HTTPSampler.domain': 'shop.test',
      'HTTPSampler.port': '8443',
      'HTTPSampler.path': '/api/login?next=%2Fcart',
      'HTTPSampler.method': 'POST',
      'HTTPSampler.postBodyRaw': 'true',
    });
    // the body keeps its line breaks and its characters; variables are JMeter's
    expect(samplers[0]!.props['HTTPsampler.Arguments/Arguments.arguments//Argument.value']).toBe('{\n  "user": "ann & <bob>",\n  "password": "${password}",\n  "n": ${__Random(1,9)}\n}');
    expect(r.xml).toContain('"user": "ann &amp; &lt;bob&gt;",&#xd;\n');
    // a GET's query is its arguments
    expect(samplers[1]!.props).toMatchObject({
      'HTTPSampler.path': '/api/pets',
      'HTTPsampler.Arguments/Arguments.arguments/q/Argument.value': 'cat & dog',
      'HTTPsampler.Arguments/Arguments.arguments/page/Argument.value': '${page}',
    });
    expect(samplers[2]!.props).toMatchObject({ 'HTTPSampler.path': '/api/pets/${petId}', 'HTTPSampler.follow_redirects': 'false', 'HTTPSampler.response_timeout': '5000' });
    expect(samplers[3]!.props).toMatchObject({ 'HTTPsampler.Arguments/Arguments.arguments/sku/Argument.value': '${sku}', 'HTTPsampler.Arguments/Arguments.arguments/note/Argument.value': 'a=b&c' });
    expect(samplers[3]!.props['HTTPSampler.postBodyRaw']).toBeUndefined();

    const headers = of(all, 'HeaderManager').map((h) => h.raw);
    expect(headers).toHaveLength(2);
    expect(headers[0]).toContain('X-Tenant');
    expect(headers[0]).toContain('${tenant}');
    expect(headers[0]).toContain('application/json');
    expect(headers[0]).not.toContain('X-Off');
    expect(headers[1]).toContain('Bearer ${token}');

    // controllers: the login once, the two browse steps in a transaction
    expect(of(all, 'OnceOnlyController').map((c) => c.name)).toEqual(['Once: Log in']);
    expect(of(all, 'TransactionController').map((c) => c.name)).toEqual(['Browse']);
    const order = all.map((e) => `${e.tag}:${e.name}`);
    expect(order.indexOf('TransactionController:Browse')).toBeLessThan(order.indexOf('HTTPSamplerProxy:Search'));
    expect(order.indexOf('HTTPSamplerProxy:Pet')).toBeLessThan(order.indexOf('HTTPSamplerProxy:Order'));

    // the delay is a timer under the request after it; the think time is a pause at the end of the iteration
    expect(of(all, 'ConstantTimer')).toMatchObject([{ name: 'Look at the cart', props: { 'ConstantTimer.delay': '1500' } }]);
    expect(order.indexOf('ConstantTimer:Look at the cart')).toBeGreaterThan(order.indexOf('HTTPSamplerProxy:Search'));
    expect(order.indexOf('ConstantTimer:Look at the cart')).toBeLessThan(order.indexOf('HTTPSamplerProxy:Pet'));
    expect(of(all, 'TestAction')).toMatchObject([{ name: 'Think time', props: { 'ActionProcessor.duration': '0' } }]);
    expect(of(all, 'UniformRandomTimer')).toMatchObject([{ props: { 'ConstantTimer.delay': '300', 'RandomTimer.range': '400' } }]);
    expect(order[order.length - 1]).toBe('UniformRandomTimer:Think time');

    expect(of(all, 'JSONPostProcessor')).toMatchObject([
      { props: { 'JSONPostProcessor.referenceNames': 'token', 'JSONPostProcessor.jsonPathExprs': '$.access_token', 'JSONPostProcessor.match_numbers': '1' } },
    ]);
    expect(of(all, 'RegexExtractor').map((x) => x.props)).toMatchObject([
      {
        'RegexExtractor.refname': 'csrf',
        'RegexExtractor.regex': 'name="csrf" value="([^"]+)"',
        'RegexExtractor.template': '$1$',
        'RegexExtractor.default': 'none',
        'RegexExtractor.useHeaders': 'false',
      },
      { 'RegexExtractor.refname': 'session', 'RegexExtractor.regex': '(?i)X-Session:\\s*([^\\r\\n]*)', 'RegexExtractor.useHeaders': 'true' },
    ]);
    expect(of(all, 'BoundaryExtractor')).toMatchObject([
      { props: { 'BoundaryExtractor.refname': 'sku', 'BoundaryExtractor.lboundary': 'sku=', 'BoundaryExtractor.rboundary': '&', 'BoundaryExtractor.match_number': '2' } },
    ]);
    expect(of(all, 'HtmlExtractor')).toMatchObject([{ props: { 'HtmlExtractor.refname': 'title', 'HtmlExtractor.expr': 'h1', 'HtmlExtractor.attribute': 'title' } }]);

    const asserts = of(all, 'ResponseAssertion').map((a) => ({
      name: a.name,
      field: a.props['Assertion.test_field'],
      type: a.props['Assertion.test_type'],
      ignore: a.props['Assertion.assume_success'],
      strings: Object.entries(a.props)
        .filter(([k]) => k.startsWith('Asserion.test_strings/'))
        .map(([, v]) => v),
    }));
    expect(asserts).toEqual([
      { name: 'Status 200', field: 'Assertion.response_code', type: '8', ignore: 'false', strings: ['200'] },
      { name: 'Contains', field: 'Assertion.response_data', type: '16', ignore: 'false', strings: ['access_token'] },
      { name: 'Status 2xx or 304', field: 'Assertion.response_code', type: '33', ignore: 'false', strings: ['2\\d\\d', '304'] },
      { name: 'Does not contain', field: 'Assertion.response_data', type: '20', ignore: 'false', strings: ['Internal Server Error'] },
      // an expected 404 must not fail the sample before the assertion runs
      { name: 'Status 404', field: 'Assertion.response_code', type: '8', ignore: 'true', strings: ['404'] },
      { name: 'Matches', field: 'Assertion.response_data', type: '2', ignore: 'false', strings: ['(?i)not\\s+found'] },
      { name: 'Header Content-Type', field: 'Assertion.response_headers', type: '2', ignore: 'false', strings: ['(?im)^Content-Type:.*json'] },
      { name: 'Status 201', field: 'Assertion.response_code', type: '8', ignore: 'false', strings: ['201'] },
    ]);
    expect(of(all, 'JSONPathAssertion').map((a) => a.props)).toEqual([
      { JSON_PATH: '$.user.name', EXPECTED_VALUE: 'ann', JSONVALIDATION: 'true', EXPECT_NULL: 'false', INVERT: 'false', ISREGEX: 'false' },
      { JSON_PATH: '$.access_token', EXPECTED_VALUE: '', JSONVALIDATION: 'false', EXPECT_NULL: 'false', INVERT: 'false', ISREGEX: 'false' },
    ]);
    expect(of(all, 'DurationAssertion')).toMatchObject([{ name: 'Within 800 ms', props: { 'DurationAssertion.duration': '800' } }]);
    expect(of(all, 'CookieManager')).toHaveLength(1);
    expect(r.summary).toEqual({ threadGroups: 1, samplers: 4, assertions: 11, extractors: 5, timers: 2, variables: expect.arrayContaining(['tenant', 'password', 'page', 'petId']) });
  });

  it('defines the variables: values that are known, a property for the others, and never a secret', () => {
    const r = loadPlanToJmx(shop);
    const plan = elements(r.xml)[0]!;
    const udv = (name: string) => plan.props[`TestPlan.user_defined_variables/Arguments.arguments/${name}/Argument.value`];
    expect(udv('tenant')).toBe('acme');
    // not set by a step and not known: read from a JMeter property
    expect(udv('page')).toBe('${__P(page,)}');
    expect(udv('petId')).toBe('${__P(petId,)}');
    // set by a step: not defined at the top
    expect(udv('token')).toBeUndefined();
    expect(udv('sku')).toBeUndefined();
    // a value under a secret's name is not written
    expect(udv('password')).toBe('${__P(password,)}');
    expect(r.xml).not.toContain('hunter2');
    expect(r.notes.find((n) => n.startsWith('Set '))).toContain('password, page, petId');
    expect(loadPlanToJmx(shop, { includeSecrets: true }).xml).toContain('hunter2');

    const literal = loadPlanToJmx({
      scenarios: [
        {
          name: 'S',
          steps: [
            {
              name: 'A',
              request: {
                method: 'GET',
                url: 'http://a.test/x',
                headers: [
                  { key: 'Authorization', value: 'Bearer abc.def.ghi' },
                  { key: 'X-Api-Key', value: 'k-123456' },
                ],
                cookies: [{ key: 'sid', value: 's3cr3t' }],
              },
            },
            { name: 'B', request: { method: 'GET', url: 'http://a.test/y', auth: { type: 'basic', username: 'ann', password: 'pw-123' } } },
            { name: 'C', request: { method: 'GET', url: 'http://a.test/z', auth: { type: 'apiKey', key: 'api_key', value: 'q-987', in: 'query' } } },
            {
              name: 'D',
              request: {
                method: 'GET',
                url: 'http://a.test/o',
                auth: { type: 'oauth2', grantType: 'client_credentials', tokenUrl: 'http://a.test/token', clientId: 'c', clientSecret: 'oauth-secret' },
              },
            },
          ],
        },
      ],
      secretVariables: ['other'],
    });
    for (const s of ['abc.def.ghi', 'k-123456', 's3cr3t', 'pw-123', 'q-987', 'oauth-secret']) expect(literal.xml).not.toContain(s);
    expect(literal.xml).toContain('Bearer ${authorization}');
    const all = elements(literal.xml);
    expect(of(all, 'AuthManager')[0]!.props).toMatchObject({ 'AuthManager.auth_list//Authorization.username': 'ann', 'AuthManager.auth_list//Authorization.password': '${password}' });
    expect(of(all, 'HTTPSamplerProxy')[2]!.props['HTTPsampler.Arguments/Arguments.arguments/api_key/Argument.value']).toBe('${apiKey2}'); // (another key than A's X-Api-Key: a variable of its own)
    expect(literal.notes.join('\n')).toContain('The Authorization header of "A" is not written to the file: set the variable authorization');
    expect(literal.notes.join('\n')).toContain('"D": its authorization (oauth2)');
  });

  it('comes back through the importer with the same requests and the same load', () => {
    const r = loadPlanToJmx(
      {
        ...shop,
        load: { ...shop.load, think: 250 },
        scenarios: [
          { name: 'Buyers', steps: shop.scenarios[0]!.steps.filter((s) => 'request' in s && s.name !== 'Order') },
          { name: 'One', steps: [{ name: 'Ping', request: { method: 'HEAD', url: 'http://ping.test/health' } }] },
        ],
      },
      { includeSecrets: true },
    );
    const doc = parseJmx(r.xml);
    expect(doc.collections[0]!.name).toBe('Shop <checkout> & "pay"');
    const back = requests(doc.collections[0]!.items);
    expect(back.map((q) => [q.name, q.request.method, q.request.url])).toEqual([
      ['Log in', 'POST', 'https://shop.test:8443/api/login?next=%2Fcart'],
      ['Search', 'GET', 'https://shop.test:8443/api/pets'],
      ['Pet', 'GET', 'https://shop.test:8443/api/pets/{{petId}}'],
      ['Ping', 'HEAD', 'http://ping.test/health'],
    ]);
    expect(back[0]!.request.body).toEqual({ type: 'json', content: '{\n  "user": "ann & <bob>",\r\n  "password": "{{password}}",\n  "n": {{$randomInt(1,9)}}\n}' });
    expect(live(back[0]!.request.headers)).toEqual([
      { key: 'X-Tenant', value: '{{tenant}}' },
      { key: 'Content-Type', value: 'application/json' },
    ]);
    expect(live(back[1]!.request.params)).toEqual([
      { key: 'q', value: 'cat & dog' },
      { key: 'page', value: '{{page}}' },
    ]);
    expect(live(back[1]!.request.headers)).toEqual([{ key: 'Authorization', value: 'Bearer {{token}}' }]);
    expect(back[2]!.request.settings).toEqual({ timeoutMs: 5000, followRedirects: false });
    // checks that have a check there come back as checks; the others as tests
    expect(back[0]!.assertions).toEqual([
      { type: 'status', expected: 200 },
      { type: 'equals', path: '$.user.name', expected: 'ann', name: '$.user.name is ann' },
      { type: 'exists', path: '$.access_token', name: '$.access_token exists' },
    ]);
    expect(back[0]!.testScript).toContain('tp.variables.set("token"');
    expect(back[0]!.testScript).toContain('tp.variables.set("csrf"');
    expect(back[2]!.assertions).toEqual([{ type: 'status', expected: 404 }]);
    // the transaction is a folder again
    const buyers = doc.collections[0]!.items.find((n) => n.kind === 'folder' && n.name === 'Buyers') as CollectionFolder;
    expect(buyers.items.map((n) => `${n.kind}:${n.name}`)).toEqual(['folder:Once: Log in', 'folder:Browse']);
    // the variables
    expect(Object.fromEntries(doc.environments[0]!.variables.map((x) => [x.key, x.value]))).toMatchObject({ tenant: 'acme', password: 'hunter2', page: '', petId: '' });
    // the load: users shared out by weight, the times, and for the one-request scenario the think time
    expect(doc.loadTests!.map((l) => [l.name.split(' · ')[1], l.data.vus, l.data.duration, l.data.rampUp, l.data.onError, l.data.think])).toEqual([
      ['Buyers', 13, 120, 10, 'nextIteration', 0],
      ['One', 13, 120, 10, 'nextIteration', '250'],
    ]);
  });

  it('carries loops, a rate, a feed and the other think times, and comes back with them', () => {
    const one = (load: JmxPlan['load']): JmxPlan => ({ name: 'P', load, scenarios: [{ name: 'S', steps: [{ name: 'Get', request: { method: 'GET', url: 'http://a.test/{{id}}' } }] }] });
    const loops = loadPlanToJmx(one({ virtualUsers: 3, iterationsPerUser: 7, think: { kind: 'gaussian', ms: 500, spreadMs: 100 }, startDelaySec: 5, freshUsers: true, onError: 'stopTest' }));
    const g = of(elements(loops.xml), 'ThreadGroup')[0]!.props;
    expect(g).toMatchObject({
      'ThreadGroup.main_controller/LoopController.loops': '7',
      'ThreadGroup.scheduler': 'false',
      'ThreadGroup.delay': '5',
      'ThreadGroup.same_user_on_next_iteration': 'false',
      'ThreadGroup.on_sample_error': 'stoptest',
    });
    expect(parseJmx(loops.xml).loadTests![0]!.data).toMatchObject({ vus: 3, iterations: 7, think: 'gaussian:500/100', onError: 'stopTest' });

    const rate = loadPlanToJmx(
      one({
        virtualUsers: 10,
        durationSec: 60,
        requestsPerSecond: 12.5,
        think: { kind: 'poisson', ms: 400 },
        feed: { file: 'users.csv', columns: ['id', 'name'], atEnd: 'stop', order: 'random', per: 'user' },
      }),
    );
    const all = elements(rate.xml);
    expect(of(all, 'ConstantThroughputTimer')).toMatchObject([{ name: 'Request rate', props: { calcMode: '2', throughput: '750' } }]);
    expect(of(all, 'PoissonRandomTimer')).toMatchObject([{ props: { 'ConstantTimer.delay': '0', 'RandomTimer.range': '400' } }]);
    expect(of(all, 'CSVDataSet')).toMatchObject([{ props: { filename: 'users.csv', variableNames: 'id,name', recycle: 'false', stopThread: 'true', delimiter: ',' } }]);
    // id comes from the feed: it is not a variable to set
    expect(all[0]!.props['TestPlan.user_defined_variables/Arguments.arguments/id/Argument.value']).toBeUndefined();
    expect(rate.notes.join('\n')).toContain('no random order');
    expect(rate.notes.join('\n')).toContain('one row for each user');
    expect(rate.notes.join('\n')).toContain('Poisson');
    const back = parseJmx(rate.xml).loadTests![0]!.data;
    expect(back).toMatchObject({ vus: 10, duration: 60, rps: 12.5, think: 'poisson:400', feed: 'users.csv', feedEnd: 'stop' });
  });

  it('approximates what a Thread Group cannot do, and says so in the notes and in the plan', () => {
    const steps = [
      { name: 'A', request: { method: 'GET', url: 'http://a.test/a' } },
      { name: 'B', request: { method: 'GET', url: 'http://a.test/b' } },
    ];
    const arrivals = loadPlanToJmx({
      load: {
        model: 'arrivals',
        stages: [
          { durationSec: 30, target: 20 },
          { durationSec: 120, target: 20 },
        ],
        rampDownSec: 5,
        pacingMs: 1000,
        maxIterations: 500,
        abortOn: ['p95 < 800'],
      },
      scenarios: [{ name: 'Open', steps }],
    });
    const a = elements(arrivals.xml);
    expect(of(a, 'ThreadGroup')[0]!.props).toMatchObject({ 'ThreadGroup.num_threads': '200', 'ThreadGroup.duration': '150', 'ThreadGroup.ramp_time': '0' });
    // 20 iterations a second of two samplers
    expect(of(a, 'ConstantThroughputTimer')).toMatchObject([{ name: 'Arrival rate', props: { throughput: '2400' } }]);
    expect(of(a, 'ThreadGroup')[0]!.props['TestPlan.comments']).toContain('Approximated: the arrivals model (30s:20, 2m:20 iterations a second)');
    const notes = arrivals.notes.join('\n');
    for (const part of ['"Open": the arrivals model', 'Open Model Thread Group', 'ramp-down of 5 s', 'pacing of 1000 ms', '500 iterations in all', 'p95 < 800']) expect(notes).toContain(part);

    const staged = loadPlanToJmx({
      load: {
        stages: [
          { durationSec: 10, target: 5 },
          { durationSec: 20, target: 40 },
          { durationSec: 60, target: 40 },
          { durationSec: 10, target: 0 },
        ],
        rateStages: [
          { durationSec: 50, target: 10 },
          { durationSec: 50, target: 30 },
        ],
      },
      order: 'together',
      scenarios: [
        { name: 'Browse', weight: 3, steps },
        { name: 'Buy', weight: 1, steps: [steps[0]!] },
      ],
    });
    const s = elements(staged.xml);
    expect(of(s, 'ThreadGroup').map((x) => [x.name, x.props['ThreadGroup.num_threads'], x.props['ThreadGroup.ramp_time'], x.props['ThreadGroup.duration']])).toEqual([
      ['Browse', '30', '30', '100'],
      ['Buy', '10', '30', '100'],
    ]);
    expect(of(s, 'ConstantThroughputTimer').map((x) => x.props.throughput)).toEqual(['1350', '450']);
    expect(staged.notes.join('\n')).toContain('the stages (10s:5, 20s:40, 1m:40, 10s:0) are one ramp to 30 users in 30 s');
    expect(staged.notes.join('\n')).toContain('its highest rate, 30 a second');
    expect(staged.notes.join('\n')).toContain('Browse 30, Buy 10 threads');

    const sequence = loadPlanToJmx({
      load: { virtualUsers: 8, durationSec: 100 },
      order: 'sequence',
      scenarios: [
        { name: 'First', weight: 1, steps },
        { name: 'Then', weight: 3, steps },
      ],
    });
    const q = elements(sequence.xml);
    expect(q[0]!.props['TestPlan.serialize_threadgroups']).toBe('true');
    expect(of(q, 'ThreadGroup').map((x) => [x.props['ThreadGroup.num_threads'], x.props['ThreadGroup.duration']])).toEqual([
      ['8', '25'],
      ['8', '75'],
    ]);
  });

  it('names everything it leaves out', () => {
    const r = loadPlanToJmx({
      load: { virtualUsers: 1, durationSec: 10, feed: { file: '' } },
      scenarios: [
        {
          name: 'Odd',
          steps: [
            { unsupported: '"Ask the model" (llm) is not an HTTP request: it is not in the JMeter plan.' },
            {
              name: 'Everything',
              skip: true,
              request: {
                method: 'PUT',
                url: '{{api}}/things/1?x=1',
                params: [{ key: 'y', value: 'a b' }],
                body: {
                  type: 'multipart',
                  fields: [
                    { key: 'title', value: 'T' },
                    { key: 'file', value: 'data/cat.png', kind: 'file', contentType: 'image/png' },
                  ],
                },
                settings: { insecure: true, proxy: 'http://proxy:8080' },
              },
              extract: { a: { jmespath: 'a.b' }, b: { xpath: '//b' }, c: { cookie: 'sid' }, d: { regex: '(?<year>\\d{4})', group: 'year' }, all: { jsonpath: '$.items[*].id', match: 'all' } },
              assertions: [
                { type: 'is-json' },
                { type: 'contains', path: '$.name', expected: 'x' },
                { type: 'status', expected: 'success' },
                { type: 'latency', min: 5 },
                { type: 'exists' },
                { type: 'equals', expected: { a: 1 } },
                { type: 'not-equals', path: '$.state', expected: 'failed' },
                { type: 'not-exists', path: '$.error' },
              ],
            },
            { name: 'Text', request: { method: 'POST', url: '/relative', body: { type: 'text', content: 'bell \u0007 and ${literal} and {{$nonesuch}}' } } },
            { name: 'Upload', request: { method: 'POST', url: 'a.test:8080/up', body: { type: 'binary', filePath: 'data/blob.bin' } } },
            { delayMs: 700 },
          ],
        },
        { name: 'Empty', steps: [] },
      ],
    });
    const notes = r.notes.join('\n');
    for (const part of [
      '"Ask the model" (llm) is not an HTTP request',
      'its address starts with {{api}}',
      '"Everything" uploads a file',
      '"Everything" skips the certificate check',
      '"Everything" goes through a proxy',
      'extract a (JMESPath)',
      'extract b (XPath)',
      'extract c (the cookie sid',
      'extract d (a named group (year)',
      'extract all takes every match',
      'the check is-json has no JMeter assertion',
      'the check contains at $.name looks at one value of the body',
      'the check status (success) has no JMeter form',
      'the check latency has no most time',
      'the check exists needs a JSONPath',
      'the check equals compares something a JSON Assertion cannot',
      '"Text" names no server',
      'holds ${…}, which JMeter reads as a variable',
      '{{$nonesuch}} ("Text") has no JMeter function',
      '"Upload" sends a file as its body',
      '"Empty" has no HTTP request',
      'The data feed has no file name',
      '1 character that XML cannot hold was left out',
      'Set api when you run the plan',
    ])
      expect(notes).toContain(part);
    const all = elements(r.xml);
    const [everything, , upload] = of(all, 'HTTPSamplerProxy');
    expect(everything).toMatchObject({ enabled: 'false' });
    expect(everything!.props).toMatchObject({
      'HTTPSampler.path': '${api}/things/1?x=1&y=a%20b',
      'HTTPSampler.domain': '',
      'HTTPSampler.DO_MULTIPART_POST': 'true',
      'HTTPsampler.Files/HTTPFileArgs.files/data/cat.png/File.paramname': 'file',
      'HTTPsampler.Files/HTTPFileArgs.files/data/cat.png/File.mimetype': 'image/png',
    });
    expect(upload!.props).toMatchObject({ 'HTTPSampler.protocol': 'http', 'HTTPSampler.domain': 'a.test', 'HTTPSampler.port': '8080', 'HTTPSampler.path': '/up' });
    expect(of(all, 'JSONPathAssertion').map((a) => [a.props.JSON_PATH, a.props.INVERT, a.props.JSONVALIDATION])).toEqual([
      ['$.state', 'true', 'true'],
      ['$.error', 'true', 'false'],
    ]);
    expect(of(all, 'JSONPostProcessor')[0]!.props['JSONPostProcessor.match_numbers']).toBe('-1');
    // the pause after the last request is a pause of its own
    expect(of(all, 'TestAction')).toHaveLength(1);
    expect(of(all, 'ConstantTimer')).toMatchObject([{ props: { 'ConstantTimer.delay': '700' } }]);
    expect(() => loadPlanToJmx({ scenarios: [] })).toThrow(/no scenario/);
  });

  it('takes the steps of a flow and a load test of the engine', () => {
    const tests = [
      {
        id: 'login',
        name: 'Log in',
        type: 'http',
        request: { method: 'POST', url: '{{baseUrl}}/login', body: { type: 'json', content: '{}' } },
        extract: { token: '$.t' },
        load: { once: true },
        testScript: 'tp.test("x", () => {})',
      },
      { name: 'Wait', type: 'delay', ms: 2000 },
      {
        name: 'Flat',
        type: 'http',
        method: 'GET',
        url: '{{baseUrl}}/pets',
        headers: { Accept: 'application/json' },
        load: { transaction: 'Browse', share: 30 },
        if: 'status == 200',
        assertions: [{ type: 'status', expected: 200 }],
      },
      { name: 'Json', type: 'http', method: 'POST', url: '{{baseUrl}}/pets', json: { name: 'Tom' }, retries: 2, forEach: [{ a: 1 }] },
      { name: 'Query', type: 'graphql', endpoint: '{{baseUrl}}/graphql', query: 'query Pets { pets { id } }', operationName: 'Pets', graphqlVariables: { first: 5 } },
      { name: 'Decide', type: 'condition', if: '$.ok' },
      { name: 'Script', type: 'script', script: 'tp.variables.set("a", 1)' },
    ] as unknown as TestCase[];
    const steps = jmxStepsOfTests(tests);
    expect(steps[0]).toMatchObject({
      name: 'Log in',
      once: true,
      extract: { token: '$.t' },
      notes: ['"Log in" has a test script (a JSR223 PostProcessor or Assertion, in Groovy): that is not carried.'],
    });
    expect(steps[1]).toEqual({ delayMs: 2000, name: 'Wait' });
    expect(steps[2]).toMatchObject({ name: 'Flat', transaction: 'Browse', request: { method: 'GET', url: '{{baseUrl}}/pets', headers: [{ key: 'Accept', value: 'application/json' }] } });
    expect((steps[2] as { notes: string[] }).notes).toEqual([
      '"Flat" runs only when a condition holds (an If Controller): that is not carried.',
      '"Flat" has load.share, which is not carried (a Throughput Controller or a Random Controller does the same).',
    ]);
    expect(steps[3]).toMatchObject({ request: { method: 'POST', body: { type: 'json', content: '{\n  "name": "Tom"\n}' } } });
    expect((steps[3] as { notes: string[] }).notes).toHaveLength(2);
    expect(steps[4]).toMatchObject({
      request: { method: 'POST', url: '{{baseUrl}}/graphql', body: { type: 'json', content: '{"query":"query Pets { pets { id } }","operationName":"Pets","variables":{"first":5}}' } },
    });
    expect(steps[5]).toEqual({ unsupported: '"Decide" (condition) is not an HTTP request: it is not in the JMeter plan.' });

    const cfg: LoadTestConfig = {
      target: { kind: 'flow', file: 'tests/shop.yaml', scenarios: [{ file: 'tests/shop.yaml', name: 'shop', weight: 2 }, { file: 'tests/other.yaml' }], order: 'sequence' },
      virtualUsers: 6,
      durationSec: 90,
      rampUpSec: 9,
      thinkTimeMs: 300,
      feed: { per: 'iteration', atEnd: 'recycle', rows: [{ id: 1 }] },
    };
    expect(() => jmxPlanOf(cfg)).toThrow(/give the steps of its flow file/);
    const plan = jmxPlanOf(cfg, { name: 'Shop', variables: { baseUrl: 'http://127.0.0.1:3000' }, flows: [{ tests }, { tests: [tests[2]!] }], feedFile: 'ids.csv' });
    expect(plan.scenarios.map((s) => [s.name, s.weight, s.steps.length])).toEqual([
      ['shop', 2, 7],
      ['other', 1, 1],
    ]);
    expect(plan.load).toMatchObject({ virtualUsers: 6, durationSec: 90, rampUpSec: 9, thinkTimeMs: 300, feed: { file: 'ids.csv', per: 'iteration', atEnd: 'recycle' } });
    const r = loadPlanToJmx(plan);
    const all = elements(r.xml);
    expect(of(all, 'HTTPSamplerProxy').map((s) => [s.name, s.props['HTTPSampler.domain'], s.props['HTTPSampler.port'], s.props['HTTPSampler.path']])).toEqual([
      ['Log in', '127.0.0.1', '3000', '/login'],
      ['Flat', '127.0.0.1', '3000', '/pets'],
      ['Json', '127.0.0.1', '3000', '/pets'],
      ['Query', '127.0.0.1', '3000', '/graphql'],
      ['Flat', '127.0.0.1', '3000', '/pets'],
    ]);
    expect(of(all, 'ThreadGroup').map((g) => g.props['ThreadGroup.duration'])).toEqual(['60', '30']);
    expect(of(all, 'CSVDataSet')).toHaveLength(2);
    expect(r.notes.join('\n')).toContain('"Decide" (condition) is not an HTTP request');
    expect(r.notes.join('\n')).toContain('"Script" (script) is not an HTTP request');

    const sequence = jmxPlanOf({
      target: {
        kind: 'sequence',
        name: 'Folder',
        requests: [
          { name: 'A', request: { method: 'GET', url: 'http://a.test/a' } },
          { name: 'B', request: { method: 'DELETE', url: 'http://a.test/b' } },
        ],
      },
      virtualUsers: 2,
      durationSec: 5,
    });
    expect(of(elements(loadPlanToJmx(sequence).xml), 'HTTPSamplerProxy').map((s) => s.props['HTTPSampler.method'])).toEqual(['GET', 'DELETE']);
    const single = jmxPlanOf({ target: { kind: 'http', request: { method: 'GET', url: '{{baseUrl}}/health?deep=1' } }, virtualUsers: 2, durationSec: 5 });
    expect(single.scenarios[0]!.steps[0]).toMatchObject({ name: 'GET /health' });
    expect(() => jmxPlanOf({ target: { kind: 'grpc', request: {} as never }, virtualUsers: 1, durationSec: 1 })).toThrow(/no JMeter form/);
  });
});

describe('credentials and pauses in an exported plan (review fixes)', () => {
  const one = (request: Record<string, unknown>, extra: Partial<JmxPlan> = {}, opts = {}) =>
    loadPlanToJmx({ scenarios: [{ name: 'S', steps: [{ name: 'A', request: request as never }] }], ...extra }, opts);

  it('keeps an API key of the query a JMeter variable on a request with a body', () => {
    const r = one({ method: 'POST', url: 'http://a.test/orders', body: { type: 'json', content: '{}' }, auth: { type: 'apiKey', key: 'api_key', value: '{{apiKey}}', in: 'query' } });
    expect(of(elements(r.xml), 'HTTPSamplerProxy')[0]!.props['HTTPSampler.path']).toBe('/orders?api_key=${apiKey}');
    expect(r.xml).not.toContain('%24%7B');
    const literal = one({ method: 'POST', url: 'http://a.test/orders', body: { type: 'json', content: '{}' }, auth: { type: 'apiKey', key: 'api_key', value: 'k-777', in: 'query' } });
    expect(of(elements(literal.xml), 'HTTPSamplerProxy')[0]!.props['HTTPSampler.path']).toBe('/orders?api_key=${apiKey}');
    expect(literal.xml).not.toContain('k-777');
    // on a request without a body it is an argument, and no note about ${…} is made for it
    const get = one({ method: 'GET', url: 'http://a.test/orders', auth: { type: 'apiKey', key: 'api_key', value: '{{apiKey}}', in: 'query' } });
    expect(of(elements(get.xml), 'HTTPSamplerProxy')[0]!.props['HTTPsampler.Arguments/Arguments.arguments/api_key/Argument.value']).toBe('${apiKey}');
    expect(get.notes.join('\n')).not.toContain('holds ${');
  });

  it('writes no credential of a query, a form field, a header or the address', () => {
    const r = loadPlanToJmx({
      scenarios: [
        {
          name: 'S',
          steps: [
            { name: 'Q', request: { method: 'GET', url: 'http://a.test/x?access_token=tok-111&page=2', params: [{ key: 'api_key', value: 'key-222' }] } },
            { name: 'F', request: { method: 'POST', url: 'http://a.test/login', body: { type: 'form-urlencoded', fields: [{ key: 'user', value: 'ann' }, { key: 'password', value: 'pw-333' }] } } },
            { name: 'H', request: { method: 'GET', url: 'http://a.test/h', headers: [{ key: 'Private-Token', value: 'glpat-444' }, { key: 'X-Amz-Security-Token', value: 'sts-555' }] } },
            { name: 'U', request: { method: 'GET', url: 'https://bob:pw-666@a.test:8443/u' } },
          ],
        },
      ],
      variables: { tokenProd: 'tp-777', PASSWORD_2: 'pw-888', pageSize: '20' },
    } as JmxPlan);
    for (const s of ['tok-111', 'key-222', 'pw-333', 'glpat-444', 'sts-555', 'pw-666', 'bob']) expect(r.xml).not.toContain(s);
    const samplers = of(elements(r.xml), 'HTTPSamplerProxy');
    expect(samplers[0]!.props).toMatchObject({
      'HTTPsampler.Arguments/Arguments.arguments/access_token/Argument.value': '${accessToken}',
      'HTTPsampler.Arguments/Arguments.arguments/page/Argument.value': '2',
      'HTTPsampler.Arguments/Arguments.arguments/api_key/Argument.value': '${apiKey}',
    });
    expect(samplers[1]!.props).toMatchObject({ 'HTTPsampler.Arguments/Arguments.arguments/user/Argument.value': 'ann', 'HTTPsampler.Arguments/Arguments.arguments/password/Argument.value': '${password}' });
    expect(samplers[3]!.props).toMatchObject({ 'HTTPSampler.domain': 'a.test', 'HTTPSampler.port': '8443', 'HTTPSampler.protocol': 'https', 'HTTPSampler.path': '/u' });
    const notes = r.notes.join('\n');
    expect(notes).toContain('The query value access_token of "Q" is not written to the file: set the variable accessToken');
    expect(notes).toContain('The field password of "F" is not written to the file');
    expect(notes).toContain('The Private-Token header of "H" is not written to the file');
    expect(notes).toContain('"U": the user name and password in its address are not written');
    // with includeSecrets they are written as they are (the address still has no place for a user name)
    const open = loadPlanToJmx({ scenarios: [{ name: 'S', steps: [{ name: 'Q', request: { method: 'GET', url: 'http://a.test/x?access_token=tok-111' } }] }] }, { includeSecrets: true });
    expect(open.xml).toContain('tok-111');
    // a variable named like a credential with a mark after it is not written either
    const used = one({ method: 'GET', url: 'http://a.test/x', headers: [{ key: 'X-A', value: '{{tokenProd}} {{PASSWORD_2}} {{pageSize}}' }] }, { variables: { tokenProd: 'tp-777', PASSWORD_2: 'pw-888', pageSize: '20' } });
    expect(used.xml).not.toContain('tp-777');
    expect(used.xml).not.toContain('pw-888');
    expect(used.xml).toContain('${__P(tokenProd,)}');
    expect(of(elements(used.xml), 'TestPlan')[0]!.props['TestPlan.user_defined_variables/Arguments.arguments/pageSize/Argument.value']).toBe('20');
  });

  it('gives two different credentials a variable each, and takes no name the plan uses', () => {
    const r = loadPlanToJmx({
      scenarios: [
        {
          name: 'S',
          steps: [
            { name: 'A', request: { method: 'GET', url: 'http://a.test/a', auth: { type: 'bearer', token: 'first-1' } } },
            { name: 'B', request: { method: 'GET', url: 'http://a.test/b', auth: { type: 'bearer', token: 'second-2' } } },
            { name: 'C', request: { method: 'GET', url: 'http://a.test/c', auth: { type: 'bearer', token: 'first-1' } } },
            { name: 'D', request: { method: 'GET', url: 'http://a.test/d', headers: [{ key: 'X-Page', value: '{{token}}' }] } },
          ],
        },
      ],
      variables: { token: 'page-token-of-the-user' },
    } as JmxPlan);
    const headers = of(elements(r.xml), 'HeaderManager').map((h) => h.raw);
    // {{token}} is the plan's own: the credentials are token2 (A and C, the same one) and token3
    expect(headers[0]).toContain('Bearer ${token2}');
    expect(headers[1]).toContain('Bearer ${token3}');
    expect(headers[2]).toContain('Bearer ${token2}');
    expect(headers[3]).toContain('${token}');
    for (const s of ['first-1', 'second-2']) expect(r.xml).not.toContain(s);
    expect(r.notes.join('\n')).toContain('The bearer token of "B" is not written to the file: set the variable token3');
  });

  it('names a pause that is not a number of ms instead of leaving it out', () => {
    const steps = jmxStepsOfTests([
      { name: 'Wait', type: 'delay', ms: '{{think}}' },
      { name: 'Short', type: 'delay', ms: '250' },
      { name: 'None', type: 'delay' },
      { name: 'Go', type: 'http', request: { method: 'GET', url: 'http://a.test/' } },
    ] as unknown as TestCase[]);
    expect(steps[0]).toEqual({ unsupported: '"Wait" pauses for {{think}}, which is not a number of ms: the pause is not in the JMeter plan. Add a timer for it.' });
    expect(steps[1]).toEqual({ delayMs: 250, name: 'Short' });
    expect(steps[2]).toEqual({ delayMs: 0, name: 'None' });
    const r = loadPlanToJmx({ scenarios: [{ name: 'S', steps }] });
    expect(r.notes.join('\n')).toContain('"Wait" pauses for {{think}}');
    expect(of(elements(r.xml), 'ConstantTimer').map((t) => t.props['ConstantTimer.delay'])).toEqual(['250']);
  });
});
