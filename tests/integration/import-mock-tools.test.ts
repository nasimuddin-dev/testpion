import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { detectFormat, expandImportFiles, importDocument, readImportPath, runChecks, startMockServer, type CollectionFolder, type SavedHttpRequest } from '../../packages/core/src/index.js';
import { runCli, tempDir } from '../helpers.js';

const get = async (url: string, init?: RequestInit) => {
  const r = await fetch(url, init);
  return { status: r.status, text: await r.text(), type: r.headers.get('content-type') };
};
const messages = (d: { findings: Array<{ message: string }> }) => d.findings.map((f) => f.message).join('\n');

describe('WireMock stubs', () => {
  const stub = (request: object, response: object, more: object = {}) => ({ request, response, ...more });
  const mappings = [
    stub({ method: 'GET', urlPath: '/orders', queryParameters: { state: { equalTo: 'open' } } }, { status: 200, jsonBody: [{ id: 1 }] }, { id: 'u1', name: 'open orders' }),
    stub({ method: 'GET', urlPath: '/orders', queryParameters: { state: { equalTo: 'paid' } } }, { status: 200, jsonBody: [{ id: 2 }] }, { name: 'paid orders' }),
    stub({ method: 'GET', urlPathPattern: '/orders/[0-9]+' }, { status: 200, bodyFileName: 'order.json', headers: { 'Content-Type': 'application/json' }, fixedDelayMilliseconds: 200 }),
    stub({ method: 'POST', url: '/orders', bodyPatterns: [{ equalToJson: { sku: 'A' } }] }, { status: 201, body: 'made' }),
    stub({ method: 'POST', url: '/orders', bodyPatterns: [{ equalToJson: '{"sku":"B"}' }] }, { status: 409, body: 'gone' }),
    stub({ method: 'ANY', urlPathTemplate: '/users/{id}' }, { body: 'user {{request.path.id}}' }),
    stub({ method: 'GET', urlPattern: '/a(b|c)*/x.+y' }, { status: 200 }),
    stub({ urlPattern: '/legacy.*' }, { proxyBaseUrl: 'http://legacy.test' }),
  ];

  it('a folder with mappings and __files answers from a mock server as the stubs do', async () => {
    const { dir } = tempDir('tp-wiremock-');
    mkdirSync(join(dir, 'mappings', 'more'), { recursive: true });
    mkdirSync(join(dir, '__files'));
    mappings.slice(0, 7).forEach((m, i) => writeFileSync(join(dir, 'mappings', i % 2 ? 'more' : '.', `${i}.json`), JSON.stringify(m)));
    writeFileSync(join(dir, 'mappings', 'z.json'), JSON.stringify({ mappings: [mappings[7]] }));
    writeFileSync(join(dir, '__files', 'order.json'), '{"id":7}');
    const read = readImportPath(dir);
    const { inputs, skipped } = expandImportFiles(read.files, { folderName: read.folderName });
    expect(skipped).toEqual([]);
    expect(inputs).toHaveLength(1);
    const { document: d } = importDocument(inputs[0]!.text);
    expect(d.format).toBe('wiremock');
    const server = await startMockServer(d.collections[0]!);
    try {
      expect(await get(`${server.url}/orders?state=paid`)).toMatchObject({ status: 200, text: '[\n  {\n    "id": 2\n  }\n]', type: 'application/json' });
      expect((await get(`${server.url}/orders?state=open`)).text).toContain('"id": 1');
      expect((await get(`${server.url}/orders/991`)).text).toBe('{"id":7}');
      expect(await get(`${server.url}/orders`, { method: 'POST', body: '{"sku":"B"}' })).toMatchObject({ status: 409, text: 'gone' });
      expect(await get(`${server.url}/orders`, { method: 'POST', body: '{"sku":"A"}' })).toMatchObject({ status: 201, text: 'made' });
      expect((await get(`${server.url}/users/5`)).status).toBe(200);
    } finally {
      await server.close();
    }
    const said = messages(d);
    expect(said).toContain('a delay is not kept');
    expect(said).toContain('its answer is a template');
    expect(said).toContain('it answers any method');
    expect(said).toMatch(/its address is the pattern \/a\(b\|c\)\*/);
    expect(said).toContain('passes requests on to http://legacy.test');
  });

  it('one stub, an export of them, and a body file that is not here', () => {
    expect(detectFormat(JSON.stringify(mappings[0]))).toBe('wiremock');
    expect(detectFormat(JSON.stringify({ mappings, meta: { total: 8 } }))).toBe('wiremock');
    expect(detectFormat('{"request":{"url":"/x"},"note":1}')).toBe('unknown');
    const { document: d } = importDocument(JSON.stringify(mappings[2]));
    expect(messages(d)).toContain('import the folder that holds mappings and __files');
  });
});

describe('Mockoon', () => {
  const env = {
    uuid: 'env-1',
    lastMigration: 33,
    name: 'Shop mock',
    port: 3005,
    endpointPrefix: 'api',
    headers: [{ key: 'X-All', value: '1' }],
    data: [{ uuid: 'd1', id: 'ab12', name: 'Users', value: '[{"id":"1","name":"Ann"}]' }],
    folders: [{ uuid: 'f1', name: 'Orders', children: [{ type: 'route', uuid: 'r1' }] }],
    rootChildren: [
      { type: 'folder', uuid: 'f1' },
      { type: 'route', uuid: 'r2' },
      { type: 'route', uuid: 'r3' },
    ],
    routes: [
      {
        uuid: 'r1',
        type: 'http',
        method: 'get',
        endpoint: 'orders/:id',
        documentation: 'One order',
        responses: [
          {
            uuid: 'a',
            body: '{"error":"no"}',
            statusCode: 404,
            label: 'missing',
            headers: [],
            rules: [{ target: 'query', modifier: 'gone', value: '1', invert: false, operator: 'equals' }],
            default: false,
          },
          { uuid: 'b', body: '{"id":1}', statusCode: 200, label: '', headers: [{ key: 'Content-Type', value: 'application/json' }], rules: [], default: true, latency: 50 },
        ],
      },
      { uuid: 'r2', type: 'crud', endpoint: 'users', responses: [{ uuid: 'c', bodyType: 'DATABUCKET', databucketID: 'ab12', statusCode: 200, headers: [], default: true }] },
      { uuid: 'r3', type: 'ws', endpoint: 'live', responses: [] },
    ],
  };
  it('its routes answer from a mock server, a CRUD route with its state', async () => {
    expect(detectFormat(JSON.stringify(env))).toBe('mockoon');
    const { document: d } = importDocument(JSON.stringify(env));
    const c = d.collections[0]!;
    expect(c.name).toBe('Shop mock');
    expect((c.items[0] as CollectionFolder).items[0]!.name).toBe('One order');
    const plain = await startMockServer(c);
    const server = await startMockServer(c, { stateful: true });
    try {
      expect(await get(`${plain.url}/api/orders/9`)).toMatchObject({ status: 200, text: '{"id":1}' });
      expect((await get(`${plain.url}/api/orders/9?gone=1`)).status).toBe(404);
      const made = await get(`${server.url}/api/users`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"id":"2","name":"Bob"}' });
      expect(made.status).toBe(201);
      expect((await get(`${server.url}/api/users/2`)).text).toContain('Bob');
      expect((await get(`${server.url}/api/users/1`)).text).toContain('Ann');
    } finally {
      await plain.close();
      await server.close();
    }
    expect(messages(d)).toContain('a WebSocket route was not imported');
    expect(messages(d)).toContain('a delay is not kept');
  });
});

const NS = 'xmlns:con="http://eviware.com/soapui/config" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"';
const prop = (n: string, v: string) => `<con:property><con:name>${n}</con:name><con:value>${v}</con:value></con:property>`;
const soapUi = (soapUrl: string, restUrl: string) => `<?xml version="1.0" encoding="UTF-8"?>
<con:soapui-project id="p-1" name="Orders" soapui-version="5.7.2" ${NS}><con:settings/>
<con:interface xsi:type="con:WsdlInterface" name="OrderBinding" soapVersion="1_1"><con:endpoints><con:endpoint>${soapUrl}</con:endpoint></con:endpoints>
 <con:operation name="GetOrder" action="urn:GetOrder"><con:call name="Request 1"><con:settings><con:setting id="com.eviware.soapui.impl.wsdl.WsdlRequest@request-headers">&lt;xml-fragment&gt;&lt;con:entry key="X-Trace" value="\${#Project#who}" xmlns:con="http://eviware.com/soapui/config"/&gt;&lt;/xml-fragment&gt;</con:setting></con:settings>
  <con:endpoint>${soapUrl}</con:endpoint><con:request><![CDATA[<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><id>\${#Project#orderId}</id></soap:Body></soap:Envelope>]]></con:request>
  <con:credentials><con:username>ann</con:username><con:password>\${#Project#who}</con:password><con:authType>Preemptive</con:authType></con:credentials></con:call></con:operation></con:interface>
<con:interface xsi:type="con:RestService" name="Shop" basePath="/v1"><con:endpoints><con:endpoint>${restUrl}</con:endpoint></con:endpoints>
 <con:resource name="Order" path="orders/{id}"><con:parameters><con:parameter><con:name>id</con:name><con:value>1</con:value><con:style>TEMPLATE</con:style></con:parameter><con:parameter><con:name>full</con:name><con:style>QUERY</con:style></con:parameter></con:parameters>
  <con:method name="Read" method="GET"><con:request name="Request 1" mediaType="application/json"><con:endpoint>${restUrl}</con:endpoint><con:request/><con:parameters><con:entry key="full" value="yes"/></con:parameters></con:request></con:method></con:resource></con:interface>
<con:testSuite name="Smoke"><con:properties/><con:testCase name="Read orders">
 <con:testStep type="properties" name="Data"><con:config><con:properties>${prop('orderId', '8')}</con:properties></con:config></con:testStep>
 <con:testStep type="request" name="SOAP"><con:config><con:interface>OrderBinding</con:interface><con:operation>GetOrder</con:operation><con:request name="SOAP"><con:endpoint>${soapUrl}</con:endpoint><con:request>&lt;a>\${Data#orderId}&lt;/a></con:request>
  <con:assertion type="SOAP Response" name="SOAP Response"/><con:assertion type="SOAP Fault Assertion" name="Not SOAP Fault"/><con:assertion type="Valid HTTP Status Codes" name="ok"><con:configuration><codes>200, 201</codes></con:configuration></con:assertion>
  <con:assertion type="XPath Match" name="state"><con:configuration><path>declare namespace o='urn:o'; //o:state</path><content>open</content></con:configuration></con:assertion>
  <con:assertion type="Schema Compliance" name="Schema"/></con:request></con:config></con:testStep>
 <con:testStep type="restrequest" name="REST"><con:config service="Shop" methodName="Read" resourcePath="/v1/orders/{id}"><con:restRequest name="REST" mediaType="application/json"><con:endpoint>${restUrl}</con:endpoint><con:request/>
  <con:assertion type="JsonPath Match" name="id"><con:configuration><path>$.id</path><content>\${#Project#orderId}</content></con:configuration></con:assertion>
  <con:assertion type="JsonPath Match" name="n"><con:configuration><path>$.n</path><content>3</content></con:configuration></con:assertion>
  <con:assertion type="Simple Contains" name="has"><con:configuration><token>"N"</token><ignoreCase>true</ignoreCase></con:configuration></con:assertion>
  <con:parameters><con:entry key="id" value="\${#Project#orderId}"/></con:parameters></con:restRequest></con:config></con:testStep>
 <con:testStep type="groovy" name="Script"><con:config><script>log.info 1</script></con:config></con:testStep>
 <con:testStep type="transfer" name="Move"/></con:testCase></con:testSuite>
<con:properties>${prop('orderId', '7')}${prop('who', 'team')}</con:properties></con:soapui-project>`;

describe('SoapUI projects', () => {
  it('interfaces, suites, properties, headers and assertions', () => {
    const text = soapUi('http://soap.test/svc', 'http://rest.test');
    expect(detectFormat(text)).toBe('soapui');
    const { document: d } = importDocument(text);
    const c = d.collections[0]!;
    expect(c.items.map((i) => i.name)).toEqual(['OrderBinding', 'Shop', 'Smoke']);
    expect(Object.fromEntries(c.variables!.map((v) => [v.key, v.value]))).toMatchObject({
      orderId: '7',
      who: 'team',
      Data_orderId: '8',
      OrderBindingUrl: 'http://soap.test/svc',
      ShopUrl: 'http://rest.test',
    });
    const call = (c.items[0] as CollectionFolder).items[0] as SavedHttpRequest;
    expect(call.request).toMatchObject({
      method: 'POST',
      url: '{{OrderBindingUrl}}',
      auth: { type: 'basic', username: 'ann' },
      body: { type: 'xml', content: expect.stringContaining('<id>{{orderId}}</id>') },
    });
    expect(call.request.headers).toEqual(
      expect.arrayContaining([expect.objectContaining({ key: 'SOAPAction', value: '"urn:GetOrder"' }), expect.objectContaining({ key: 'X-Trace', value: '{{who}}' })]),
    );
    const read = ((c.items[1] as CollectionFolder).items[0] as CollectionFolder).items[0] as SavedHttpRequest;
    expect(read).toMatchObject({ name: 'Read', request: { method: 'GET', url: '{{ShopUrl}}/v1/orders/:id', params: [{ key: 'full', value: 'yes' }], pathVariables: [{ key: 'id', value: '1' }] } });
    const said = messages(d);
    expect(said).toContain('the assertion "Schema"');
    expect(said).toContain('1 Groovy script step was not imported (Read orders / Script)');
    expect(said).toContain('1 property transfer step was not imported');
  });

  it('its assertions decide as in SoapUI', async () => {
    const { document: d } = importDocument(soapUi('http://soap.test/svc', 'http://rest.test'));
    const steps = ((d.collections[0]!.items[2] as CollectionFolder).items[0] as CollectionFolder).items as SavedHttpRequest[];
    expect((steps[0]!.request.body as { content: string }).content).toBe('<a>{{Data_orderId}}</a>');
    const envelope = (inner: string) => `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>${inner}</s:Body></s:Envelope>`;
    const verdicts = async (text: string, status = 200) => (await runChecks(steps[0]!.assertions!, { text, status } as never)).map((x) => x.passed);
    expect(await verdicts(envelope('<state xmlns="urn:o">open</state>'))).toEqual([true, true, true, true]);
    expect(await verdicts(envelope('<s:Fault/>'), 500)).toEqual([true, false, false, false]);
    expect(steps[1]!.assertions).toEqual([
      { type: 'equals', path: '$.id', expected: '{{orderId}}', name: 'id' },
      { type: 'equals', path: '$.n', expected: 3, name: 'n' },
      { type: 'contains', expected: '"N"', ignoreCase: true, name: 'has' },
    ]);
  });

  it('testpion import takes the file, and the collection runs', async () => {
    const server = createServer((req, res) =>
      res
        .writeHead(200, { 'content-type': req.method === 'POST' ? 'text/xml' : 'application/json' })
        .end(req.method === 'POST' ? '<e:Envelope xmlns:e="x"><state xmlns="urn:o">open</state></e:Envelope>' : '{"id":"7","n":3}'),
    );
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const { dir } = tempDir('tp-soapui-');
    try {
      const home = join(dir, 'home');
      const ws = join(dir, 'ws');
      writeFileSync(join(dir, 'orders.xml'), soapUi(`${base}/svc`, base));
      expect((await runCli(['workspace', 'create', 'S', '--path', ws], { home })).status).toBe(0);
      const made = await runCli(['import', join(dir, 'orders.xml'), '-w', ws, '--apply', '--json'], { home });
      expect(made.status, made.err).toBe(0);
      const run = await runCli(['run-collection', 'Orders', '-w', ws], { home });
      expect(run.status, run.out + run.err).toBe(0);
    } finally {
      server.close();
    }
  }, 60_000);
});

describe('an OpenAPI description over several files', () => {
  const root = `openapi: 3.0.3
info: { title: Shop, version: '1' }
servers: [{ url: https://shop.test }]
paths:
  /orders:
    $ref: './paths/orders.yaml'
  /health:
    get: { summary: Health, responses: { '200': { description: ok } } }
  /far:
    $ref: 'https://other.test/far.yaml'
  /up:
    $ref: '../secret.yaml'
`;
  const files = {
    'openapi.yaml': root,
    'paths/orders.yaml': `post:
  summary: New order
  parameters:
    - $ref: '../common.yaml#/parameters/Trace'
  requestBody:
    content:
      application/json:
        schema: { $ref: '../schemas/order.json#/Order' }
  responses: { '201': { description: made } }
`,
    'common.yaml': `parameters:\n  Trace: { name: X-Trace, in: header, required: true, example: t1 }\n`,
    'schemas/order.json': JSON.stringify({ Order: { type: 'object', properties: { sku: { type: 'string', example: 'A' }, parent: { $ref: '#/Order' }, customer: { $ref: 'customer.json' } } } }),
    'schemas/customer.json': JSON.stringify({ type: 'object', properties: { name: { type: 'string', example: 'Ann' } } }),
  };

  it('is read as one, from its folder or from the main file alone; nothing above the folder is read', () => {
    const { dir } = tempDir('tp-spec-');
    const at = join(dir, 'api');
    for (const [p, t] of Object.entries(files)) {
      mkdirSync(join(at, p, '..'), { recursive: true });
      writeFileSync(join(at, p), t);
    }
    writeFileSync(join(dir, 'secret.yaml'), 'get: { summary: SECRET }');
    for (const path of [at, join(at, 'openapi.yaml')]) {
      const read = readImportPath(path);
      const { inputs, skipped } = expandImportFiles(read.files, { folderName: read.folderName });
      expect(skipped, path).toEqual([]);
      expect(inputs, path).toHaveLength(1);
      expect(inputs[0]).toMatchObject({ name: 'openapi', fileCount: 5 });
      expect(inputs[0]!.text).not.toContain('SECRET');
      const { document: d } = importDocument(inputs[0]!.text);
      const requests = JSON.stringify(d.collections[0]!.items);
      const order = [...(d.collections[0]!.items as SavedHttpRequest[]), ...(d.collections[0]!.items as CollectionFolder[]).flatMap((f) => (f.items ?? []) as SavedHttpRequest[])].find(
        (r) => r.name === 'New order',
      )!;
      expect(requests).toContain('Health');
      expect(order.request.headers).toEqual(expect.arrayContaining([expect.objectContaining({ key: 'X-Trace', value: 't1' })]));
      expect(JSON.parse((order.request.body as { content: string }).content)).toMatchObject({ sku: 'A', customer: { name: 'Ann' } });
      expect(messages(d)).toContain('https://other.test/far.yaml points outside the document');
      expect(messages(d)).toContain('../secret.yaml points outside the document');
    }
  });
});
