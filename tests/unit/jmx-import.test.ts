import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectFormat, importDocument, importIntoWorkspace, runCollection, undoImportReceipt, WorkspaceStore, type CollectionFolder, type SavedHttpRequest, type TestResult } from '../../packages/core/src/index.js';
import { fakeServices } from '../helpers.js';

const shop = readFileSync(join(process.cwd(), 'tests/fixtures/jmeter/shop.jmx'), 'utf8');
const folder = (items: unknown[], name: string) => (items as CollectionFolder[]).find((n) => n.kind === 'folder' && n.name === name)!;
const request = (items: unknown[], name: string) => (items as SavedHttpRequest[]).find((n) => n.kind === 'http' && n.name === name)!;

describe('a JMeter test plan (.jmx)', () => {
  it('is recognised', () => {
    expect(detectFormat(shop)).toBe('jmeter');
    expect(detectFormat('<?xml version="1.0"?><other/>')).not.toBe('jmeter');
  });

  it('becomes a collection: a folder per thread group and controller, a request per HTTP sampler with the defaults applied', () => {
    const { document: d } = importDocument(shop);
    expect(d).toMatchObject({ format: 'jmeter', tool: 'JMeter', version: '5.6.3' });
    const c = d.collections[0]!;
    expect(c).toMatchObject({ name: 'Shop checkout', description: 'The checkout path under load', headers: [{ key: 'X-Tenant', value: '{{tenant}}', enabled: true }] });
    expect(c.items.map((n) => n.name)).toEqual(['Buyers', 'Browsers']);
    const buyers = folder(c.items, 'Buyers');
    expect(buyers.items.map((n) => `${n.kind} ${n.name}`)).toEqual(['http Log in', 'folder Buy', 'folder If logged in']);
    const login = request(buyers.items, 'Log in');
    expect(login.request).toMatchObject({ method: 'POST', url: 'https://{{host}}:8443/api/login', headers: [{ key: 'Content-Type', value: 'application/json' }], settings: { timeoutMs: 5000 } });
    // a raw body with variables and functions: ${user} → {{user}}, __UUID and __time to dynamic variables
    expect(login.request.body).toEqual({ type: 'json', content: '{"user":"{{user}}","nonce":"{{$guid}}","at":{{$timestampMs}}}' });
    const buy = folder(buyers.items, 'Buy');
    const search = request(buy.items, 'Search');
    expect(search.request).toMatchObject({ method: 'GET', url: 'https://{{host}}:8443/api/items', params: [{ key: 'q', value: '{{$randomInt(1,50)}}', enabled: true }] });
    // arguments of a POST are a form; a path without a slash gets one; a function with no equal stays as written
    expect(request(buy.items, 'Add to cart').request).toMatchObject({ url: 'https://{{host}}:8443/api/cart', body: { type: 'form-urlencoded', fields: [{ key: 'item', value: '{{itemId}}' }, { key: 'machine', value: '${__machineName()}' }] } });
    // a full URL in the path wins over the defaults
    expect(request(folder(buyers.items, 'If logged in').items, 'Pay').request.url).toBe('https://pay.test/charge');
    expect(request(folder(c.items, 'Browsers').items, 'Home').request.url).toBe('https://{{host}}:8443/');
  });

  it('assertions become checks or tests, extractors a script that sets the variable; what is scoped sits on the folder', () => {
    const c = importDocument(shop).document.collections[0]!;
    const buyers = folder(c.items, 'Buyers');
    // under the thread group: it runs after every request inside
    expect(buyers.testScript).toContain('tp.test("No server error"');
    expect(buyers.testScript).toContain('s.includes("Internal Server Error")');
    const login = request(buyers.items, 'Log in');
    expect(login.assertions).toEqual([{ type: 'status', expected: 200 }]);
    expect(login.testScript).toContain('for (const k of ["data","token"])');
    expect(login.testScript).toContain('tp.variables.set("token", x === undefined ? "NONE"');
    const search = request(folder(buyers.items, 'Buy').items, 'Search');
    expect(search.assertions).toEqual([{ type: 'exists', path: '$.items[0].id', name: 'Has items' }]);
    expect(search.testScript).toContain('tp.variables.set("itemId", m ? m[1] : "0")');
    expect(search.testScript).toContain('tp.response.responseTime > 800');
  });

  it('variables become an environment (a property default too); thread groups become saved load tests', () => {
    const { document: d } = importDocument(shop);
    expect(d.environments).toEqual([{ id: 'shop-checkout-variables', name: 'Shop checkout variables', variables: [{ key: 'tenant', value: 'acme', enabled: true }, { key: 'host', value: 'shop.test', enabled: true }] }]);
    expect(d.loadTests!.map((l) => [l.name, l.folderPath])).toEqual([['Shop checkout · Buyers', ['Buyers']], ['Shop checkout · Browsers', ['Browsers']]]);
    // 50 users, 10 s ramp-up, 120 s, a uniform timer of 300 + up to 400 ms, start the next loop on an error
    expect(d.loadTests![0]!.data).toMatchObject({ kind: 'collection', vus: 50, rampUp: 10, duration: 120, think: 'uniform:300-700', onError: 'nextIteration', iterations: '' });
    // 20 loops and no duration: iterations per user
    expect(d.loadTests![1]!.data).toMatchObject({ vus: 5, rampUp: 1, iterations: 20, think: 0 });
    // the CSV Data Set of Buyers is that load test's data feed; the other thread group has none
    expect(d.loadTests![0]!.data).toMatchObject({ feed: 'users.csv', feedPer: 'iteration', feedOrder: 'sequential', feedEnd: 'recycle' });
    expect(d.loadTests![1]!.data.feed).toBeUndefined();
    expect(importDocument(shop).document.findings.find((x) => x.field === 'feed')!.suggestion).toBe("Put users.csv in the workspace's datasets/ folder; its first line must name the columns (user,password): JMeter had the names in the plan.");
  });

  it('says what has no place here, by name and place; nothing is dropped silently', () => {
    const f = importDocument(shop).document.findings.map((x) => `${x.severity} | ${x.message}`);
    expect(f).toEqual(
      expect.arrayContaining([
        'not-imported | "Sign" (JSR223PreProcessor, in Buyers › Log in): the pre-processor was not imported',
        'changed | The JMeter function ${__machineName()} has no equal here: it stays as text',
        'changed | "If logged in" (IfController, in Buyers) is a folder here: its requests are in it, its logic (if) is not carried',
        'changed | "Users" (CSV Data Set, in Buyers): "Shop checkout · Buyers" takes a row of the dataset users.csv for each iteration; the file itself is not part of the plan',
        'not-imported | "Check order row" (JDBCSampler, in Buyers): the sampler (only HTTP samplers have a place here) was not imported',
        'info | 1 disabled element was left out, as JMeter leaves them out of a run',
      ]),
    );
    // the listener and the cookie manager need nothing said
    expect(f.join('\n')).not.toMatch(/View Results Tree|Cookie Manager/);
  });

  it('a file that is not a plan is refused with the reason', () => {
    expect(() => importDocument('<?xml version="1.0"?><jmeterTestPlan version="1.2"><hashTree/></jmeterTestPlan>')).toThrow(/no JMeter test plan/);
  });

  it('imports into a workspace with its load tests placed on their folders; Undo takes them back', () => {
    const store = WorkspaceStore.create(join(mkdtempSync(join(tmpdir(), 'tp-jmx-')), 'ws'), 'JMX');
    const r = importIntoWorkspace(store, shop);
    expect(r.format).toBe('jmeter');
    expect(r.loadTests!.map((l) => l.name)).toEqual(['Shop checkout · Buyers', 'Shop checkout · Browsers']);
    const saved = store.getCollection(r.collection!.id);
    const items = store.getLibrary<{ collectionId: string; folderId: string; vus: number }>('load-tests').items;
    expect(items.map((i) => [i.name, i.data.collectionId, i.data.folderId, i.data.vus])).toEqual([
      ['Shop checkout · Buyers', saved.id, folder(saved.items, 'Buyers').id, 50],
      ['Shop checkout · Browsers', saved.id, folder(saved.items, 'Browsers').id, 5],
    ]);
    undoImportReceipt(store, r.receipt!.id);
    expect(store.getLibrary('load-tests').items).toEqual([]);
    expect(store.listCollections().some((c) => c.id === saved.id)).toBe(false);
  });
});

describe('an imported JMeter plan runs', () => {
  let server: Server;
  let port = 0;
  const seen: Array<{ url: string; auth?: string; body: string }> = [];
  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        seen.push({ url: req.url!, auth: req.headers.authorization, body });
        res.setHeader('content-type', 'application/json');
        if (req.url === '/login') return res.end('{"data":{"token":"tok-7"}}');
        if (req.url?.startsWith('/items')) return res.end('{"items":[{"id":42,"name":"Collar"}]}');
        res.end('{"ok":true}');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))));

  const sampler = (name: string, method: string, path: string, inner = '', extra = '') =>
    `<HTTPSamplerProxy testclass="HTTPSamplerProxy" testname="${name}" enabled="true"><stringProp name="HTTPSampler.path">${path}</stringProp><stringProp name="HTTPSampler.method">${method}</stringProp>${extra}</HTTPSamplerProxy><hashTree>${inner}</hashTree>`;

  it('the token and the id that JMeter extracted are extracted here, and the assertions hold', async () => {
    const plan = `<?xml version="1.0" encoding="UTF-8"?>
<jmeterTestPlan version="1.2" properties="5.0" jmeter="5.6.3"><hashTree>
<TestPlan testclass="TestPlan" testname="Runs" enabled="true"/><hashTree>
<ConfigTestElement guiclass="HttpDefaultsGui" testclass="ConfigTestElement" testname="Defaults" enabled="true"><stringProp name="HTTPSampler.domain">127.0.0.1</stringProp><stringProp name="HTTPSampler.port">\${port}</stringProp></ConfigTestElement><hashTree/>
<ThreadGroup testclass="ThreadGroup" testname="Users" enabled="true"><stringProp name="ThreadGroup.num_threads">2</stringProp></ThreadGroup><hashTree>
<ResponseAssertion testclass="ResponseAssertion" testname="Never an error page" enabled="true"><collectionProp name="Asserion.test_strings"><stringProp name="1">Internal Server Error</stringProp></collectionProp><stringProp name="Assertion.test_field">Assertion.response_data</stringProp><intProp name="Assertion.test_type">20</intProp></ResponseAssertion><hashTree/>
${sampler('Log in', 'POST', '/login', `<JSONPostProcessor testclass="JSONPostProcessor" testname="Token" enabled="true"><stringProp name="JSONPostProcessor.referenceNames">token</stringProp><stringProp name="JSONPostProcessor.jsonPathExprs">$.data.token</stringProp><stringProp name="JSONPostProcessor.defaultValues">NONE</stringProp></JSONPostProcessor><hashTree/>
<ResponseAssertion testclass="ResponseAssertion" testname="OK" enabled="true"><collectionProp name="Asserion.test_strings"><stringProp name="1">200</stringProp></collectionProp><stringProp name="Assertion.test_field">Assertion.response_code</stringProp><intProp name="Assertion.test_type">8</intProp></ResponseAssertion><hashTree/>`)}
${sampler('Items', 'GET', '/items', `<RegexExtractor testclass="RegexExtractor" testname="Id" enabled="true"><stringProp name="RegexExtractor.refname">itemId</stringProp><stringProp name="RegexExtractor.regex">"id":(\\d+)</stringProp><stringProp name="RegexExtractor.template">$1$</stringProp><stringProp name="RegexExtractor.default">0</stringProp></RegexExtractor><hashTree/>
<BoundaryExtractor testclass="BoundaryExtractor" testname="Name" enabled="true"><stringProp name="BoundaryExtractor.refname">itemName</stringProp><stringProp name="BoundaryExtractor.lboundary">"name":"</stringProp><stringProp name="BoundaryExtractor.rboundary">"</stringProp><stringProp name="BoundaryExtractor.default">none</stringProp></BoundaryExtractor><hashTree/>
<JSONPathAssertion testclass="JSONPathAssertion" testname="An id" enabled="true"><stringProp name="JSON_PATH">$.items[0].id</stringProp><stringProp name="EXPECTED_VALUE">42</stringProp><boolProp name="JSONVALIDATION">true</boolProp></JSONPathAssertion><hashTree/>
<DurationAssertion testclass="DurationAssertion" testname="Fast" enabled="true"><stringProp name="DurationAssertion.duration">5000</stringProp></DurationAssertion><hashTree/>`)}
${sampler('Order', 'POST', '/orders/\${itemId}', `<HeaderManager testclass="HeaderManager" testname="Auth" enabled="true"><collectionProp name="HeaderManager.headers"><elementProp name="" elementType="Header"><stringProp name="Header.name">Authorization</stringProp><stringProp name="Header.value">Bearer \${token}</stringProp></elementProp></collectionProp></HeaderManager><hashTree/>`, `<boolProp name="HTTPSampler.postBodyRaw">true</boolProp><elementProp name="HTTPsampler.Arguments" elementType="Arguments"><collectionProp name="Arguments.arguments"><elementProp name="" elementType="HTTPArgument"><stringProp name="Argument.value">{"name":"\${itemName}"}</stringProp></elementProp></collectionProp></elementProp>`)}
</hashTree></hashTree></hashTree></jmeterTestPlan>`;
    const { document: d } = importDocument(plan);
    expect(d.findings.filter((f) => f.severity !== 'info')).toEqual([]);
    seen.length = 0;
    const results: TestResult[] = [];
    const summary = await runCollection({ name: 'jmx', collection: d.collections[0]!, services: fakeServices({ vars: { port: String(port) } }), onEvent: (e) => void (e.type === 'test-end' && results.push(e.result)) });
    expect(results.flatMap((r) => r.checks.filter((c) => !c.passed).map((c) => `${r.name}: ${c.name} ${c.message}`))).toEqual([]);
    expect(summary.passed).toBe(3);
    expect(results.flatMap((r) => r.checks.map((c) => c.name))).toEqual(expect.arrayContaining(['Never an error page', 'Fast']));
    expect(seen.map((s) => s.url)).toEqual(['/login', '/items', '/orders/42']);
    expect(seen[2]).toMatchObject({ auth: 'Bearer tok-7', body: '{"name":"Collar"}' });
  });
});
