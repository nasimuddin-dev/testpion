import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chatStructured, chatText, importIntoWorkspace, type ChatMessage, type ChatResponse, type CollectionNode, type LlmProvider, type SavedHttpRequest } from '../../packages/core/src/index.js';
import { importHar } from '../../packages/core/src/import/har-import.js';
import { parseMockoon, parseWireMock } from '../../packages/core/src/import/mock-tools-import.js';
import { parseSoapUi } from '../../packages/core/src/import/soapui-import.js';
import { importWsdl } from '../../packages/core/src/import/wsdl.js';
import { mapForeignAuth } from '../../packages/core/src/import/foreign-auth.js';
import { notifyMonitorWebhook, sampleAlertResult } from '../../packages/core/src/runner/monitor-alerts.js';
import { WorkspaceStore } from '../../packages/core/src/index.js';
import { tempDir } from '../helpers.js';

/** Faults found when the importers left over and the monitor alerts were reviewed (2027-01-01). */
const requests = (nodes: CollectionNode[]): SavedHttpRequest[] => nodes.flatMap((n) => (n.kind === 'folder' ? requests(n.items) : n.kind === 'http' ? [n as SavedHttpRequest] : []));

describe('HAR', () => {
  const entry = (postData: unknown) => JSON.stringify({ log: { entries: [{ request: { method: 'POST', url: 'https://a.test/f', headers: [], postData }, response: { status: 200 } }] } });
  const fields = (postData: unknown) => requests(importHar(entry(postData)).collection.items)[0]!.request.body;
  const mimeType = 'application/x-www-form-urlencoded';
  it('a form whose params are still encoded is not encoded twice', () => {
    expect(fields({ mimeType, text: 'note=a%40b+c&x=1', params: [{ name: 'note', value: 'a%40b+c' }, { name: 'x', value: '1' }] })).toEqual({ type: 'form-urlencoded', fields: [{ key: 'note', value: 'a@b c' }, { key: 'x', value: '1' }] });
  });
  it('a form with its text or its params only is read too', () => {
    expect(fields({ mimeType, text: 'x=1' })).toEqual({ type: 'form-urlencoded', fields: [{ key: 'x', value: '1' }] });
    expect(fields({ mimeType, params: [{ name: 'x', value: 'a b' }] })).toEqual({ type: 'form-urlencoded', fields: [{ key: 'x', value: 'a b' }] });
  });
});

describe('SoapUI', () => {
  const rest = (attrs: string) => `<con:soapui-project name="P" xmlns:con="http://eviware.com/soapui/config"><con:interface type="con:RestService" name="Api" basePath=""><con:endpoints><con:endpoint>https://a.test</con:endpoint></con:endpoints>
    <con:resource name="Orders" path="/orders"><con:parameters><con:parameter><con:name>pet</con:name><con:style>QUERY</con:style></con:parameter></con:parameters>
    <con:method name="Create" method="POST"><con:request name="R" mediaType="application/x-www-form-urlencoded" ${attrs}><con:parameters><con:entry key="pet" value="Rex"/></con:parameters></con:request></con:method></con:resource></con:interface></con:soapui-project>`;
  it('"Post QueryString" sends the parameters as the body', () => {
    const posted = requests(parseSoapUi(rest('postQueryString="true"')).collections[0]!.items)[0]!.request;
    expect(posted.body).toMatchObject({ type: 'form-urlencoded', fields: [{ key: 'pet', value: 'Rex' }] });
    expect(posted.params ?? []).toEqual([]);
    const plain = requests(parseSoapUi(rest('')).collections[0]!.items)[0]!.request;
    expect(plain.params).toMatchObject([{ key: 'pet', value: 'Rex' }]);
  });
  it('three services of one name keep their own addresses', () => {
    const one = (n: number) => `<con:interface type="con:RestService" name="Api" basePath=""><con:endpoints><con:endpoint>https://a${n}.test</con:endpoint></con:endpoints></con:interface>`;
    const c = parseSoapUi(`<con:soapui-project name="P" xmlns:con="x">${[1, 2, 3].map(one).join('')}</con:soapui-project>`).collections[0]!;
    expect(c.variables!.map((v) => v.value)).toEqual(['https://a1.test', 'https://a2.test', 'https://a3.test']);
  });
});

describe('WireMock and Mockoon', () => {
  const stub = (body: string, priority?: number) => ({ ...(priority ? { priority } : {}), request: { method: 'GET', urlPath: '/a' }, response: { status: 200, body } });
  it('the stub with the lowest priority number answers first', () => {
    const d = parseWireMock(JSON.stringify({ mappings: [stub('any', 10), stub('plain'), stub('first', 1)] }));
    expect(requests(d.collections[0]!.items)[0]!.examples!.map((e) => e.body)).toEqual(['first', 'plain', 'any']);
  });
  it('a JSON body of null is null, and an answer that is no text is reported', () => {
    const d = parseWireMock(JSON.stringify({ mappings: [{ request: { method: 'GET', urlPath: '/n' }, response: { jsonBody: null } }, { request: { method: 'GET', urlPath: '/p' }, response: { base64Body: Buffer.from([0x89, 0x50, 0xff, 0xfe]).toString('base64') } }] }));
    expect(requests(d.collections[0]!.items)[0]!.examples![0]!.body).toBe('null');
    expect(d.findings.map((f) => f.message).join()).toMatch(/is not text/);
  });
  it('a route that is switched off is not imported', () => {
    const route = (uuid: string, extra = {}) => ({ uuid, type: 'http', method: 'get', endpoint: uuid, responses: [{ body: 'x', statusCode: 200 }], ...extra });
    const d = parseMockoon(JSON.stringify({ name: 'M', endpointPrefix: '', routes: [route('on'), route('off', { enabled: false })], rootChildren: [] }));
    expect(requests(d.collections[0]!.items).map((r) => r.request.url)).toEqual(['{{baseUrl}}/on']);
    expect(d.findings.map((f) => f.message).join()).toMatch(/switched off/);
  });
});

describe('WSDL', () => {
  const wsdl = (schemas: string, element = 'a:Order') => `<definitions xmlns="http://schemas.xmlsoap.org/wsdl/" xmlns:soap="http://schemas.xmlsoap.org/wsdl/soap/" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:a="urn:a" xmlns:b="urn:b" targetNamespace="urn:a">
    <types>${schemas}</types><message name="In"><part name="p" element="${element}"/></message>
    <portType name="T"><operation name="Do"><input message="In"/></operation></portType>
    <binding name="B" type="T"><soap:binding style="document"/><operation name="Do"><soap:operation soapAction=""/></operation></binding>
    <service name="S"><port name="P" binding="B"><soap:address location="https://a.test"/></port></service></definitions>`;
  const body = (schemas: string, element?: string) => String((requests(importWsdl(wsdl(schemas, element)).collection.items)[0]!.request.body as { content: string }).content);
  const schema = (ns: string, inner: string) => `<xs:schema targetNamespace="urn:${ns}" elementFormDefault="qualified">${inner}</xs:schema>`;
  it('an element is taken from the namespace it is named with', () => {
    const two = schema('a', '<xs:element name="Order" type="xs:int"/>') + schema('b', '<xs:element name="Order" type="xs:boolean"/>');
    expect(body(two, 'a:Order')).toContain('xmlns:tns="urn:a"');
    expect(body(two, 'a:Order')).toContain('>0</tns:Order>');
    expect(body(two, 'b:Order')).toContain('>false</tns:Order>');
  });
  it('required attributes, a value with attributes, choices of an inline type and escaped text are in the sample', () => {
    const b = body(
      schema(
        'a',
        `<xs:complexType name="Money"><xs:simpleContent><xs:extension base="xs:decimal"><xs:attribute name="currency" use="required" type="Cur"/><xs:attribute name="note" type="xs:string"/></xs:extension></xs:simpleContent></xs:complexType>
         <xs:simpleType name="Cur"><xs:restriction base="xs:string"><xs:enumeration value="EUR"/></xs:restriction></xs:simpleType>
         <xs:element name="Order"><xs:complexType><xs:sequence><xs:element name="total" type="a:Money"/>
           <xs:element name="kind"><xs:simpleType><xs:restriction base="xs:string"><xs:enumeration value="Cats &amp; dogs"/></xs:restriction></xs:simpleType></xs:element></xs:sequence>
           <xs:attribute name="id" type="xs:int" use="required"/></xs:complexType></xs:element>`,
      ),
    );
    expect(b).toContain('<tns:Order id="0">');
    expect(b).toContain('<tns:total currency="EUR">0</tns:total>');
    expect(b).toContain('<tns:kind>Cats &amp; dogs</tns:kind>');
  });
  it('a restriction does not repeat its base, and of a choice only one is written', () => {
    const b = body(
      schema(
        'a',
        `<xs:complexType name="Base"><xs:sequence><xs:element name="x" type="xs:int"/><xs:element name="y" type="xs:int"/></xs:sequence></xs:complexType>
         <xs:complexType name="Less"><xs:complexContent><xs:restriction base="a:Base"><xs:sequence><xs:element name="x" type="xs:int"/></xs:sequence></xs:restriction></xs:complexContent></xs:complexType>
         <xs:element name="Order"><xs:complexType><xs:sequence><xs:element name="less" type="a:Less"/><xs:choice><xs:element name="card" type="xs:int"/><xs:element name="cash" type="xs:int"/></xs:choice></xs:sequence></xs:complexType></xs:element>`,
      ),
    );
    expect(b.match(/<tns:x>/g)).toHaveLength(1);
    expect(b).not.toContain('tns:y');
    expect(b).toContain('tns:card');
    expect(b).not.toContain('tns:cash');
  });
});

describe('auth of other tools', () => {
  it('an OAuth 1 signature TestPion does not make is named, not replaced', () => {
    const oauth1 = (signatureMethod: string) => mapForeignAuth('insomnia', { type: 'oauth1', consumerKey: 'k', consumerSecret: 's', signatureMethod, realm: 'r' }, 'List');
    expect(oauth1('HMAC-SHA256').auth).toMatchObject({ type: 'oauth1', signatureMethod: 'HMAC-SHA256', realm: 'r' });
    expect(oauth1('RSA-SHA1')).toMatchObject({ auth: { type: 'none' }, notes: [expect.stringMatching(/RSA-SHA1/)] });
    expect(mapForeignAuth('postman', { type: 'oauth1', oauth1: [{ key: 'signatureMethod', value: 'HMAC-SHA512' }] }, 'List').auth).toEqual({ type: 'none' });
    expect(mapForeignAuth('postman', { type: 'oauth1', oauth1: [{ key: 'consumerKey', value: 'k' }] }, 'List').auth).toMatchObject({ type: 'oauth1', consumerKey: 'k' });
  });
  it('OAuth 2 keeps how the client signs in, its audience, callback and scope variables', () => {
    const i = { type: 'oauth2', grantType: 'client_credentials', accessTokenUrl: 'https://a.test/t', clientId: 'c', clientSecret: 's', audience: 'api', redirectUrl: 'http://localhost/cb' };
    expect(mapForeignAuth('insomnia', { ...i, credentialsInBody: false }, 'x').auth).toMatchObject({ clientAuth: 'header', audience: 'api', redirectUri: 'http://localhost/cb' });
    expect(mapForeignAuth('insomnia', { ...i, credentialsInBody: true }, 'x').auth).not.toHaveProperty('clientAuth');
    expect(mapForeignAuth('insomnia', i, 'x').auth).not.toHaveProperty('clientAuth');
    const h = mapForeignAuth('hoppscotch', { authType: 'oauth-2', authActive: true, grantTypeInfo: { grantType: 'CLIENT_CREDENTIALS', authEndpoint: 'https://a.test/t', clientID: 'c', clientSecret: 's', scopes: '<<scope>>', clientAuthentication: 'AS_BASIC_AUTH_HEADERS' } }, 'x').auth;
    expect(h).toMatchObject({ scope: '{{scope}}', clientAuth: 'header' });
  });
});

describe('importing a source again', () => {
  const temp = tempDir('tp-again-');
  afterAll(() => temp.cleanup());
  const request = (id: string) => ({ id, name: id, request: { method: 'GET', url: `https://a.test/${id}` } });
  const file = (item: unknown[]) => JSON.stringify({ info: { name: 'Orders', _postman_id: 'col-9', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, item });
  const names = (nodes: CollectionNode[]): unknown[] => nodes.map((n) => (n.kind === 'folder' ? { [n.name]: names(n.items) } : n.name));
  it('a request the source moved into a new folder is not copied; what is new in the folder comes', () => {
    const store = WorkspaceStore.create(temp.dir, 'Again');
    importIntoWorkspace(store, file([request('list'), request('read')]));
    importIntoWorkspace(store, file([request('read'), { id: 'f', name: 'Orders', item: [request('list'), request('purge')] }]), { update: true });
    expect(names(store.listCollections()[0]!.items)).toEqual(['list', 'read', { Orders: ['purge'] }]);
    // and once more: nothing left to do
    importIntoWorkspace(store, file([request('read'), { id: 'f', name: 'Orders', item: [request('list'), request('purge')] }]), { update: true });
    expect(names(store.listCollections()[0]!.items)).toEqual(['list', 'read', { Orders: ['purge'] }]);
    store.close();
  });
});

describe('a monitor that tells Discord', () => {
  let server: Server;
  let got: { text: string; content: string };
  beforeAll(async () => {
    server = createServer((q, r) => {
      let b = '';
      q.on('data', (d) => (b += d)).on('end', () => ((got = JSON.parse(b)), r.end()));
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  });
  afterAll(() => void server.close());
  it('keeps its message within the 2,000 characters Discord takes', async () => {
    const r = await notifyMonitorWebhook(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, { id: 'm', name: 'M' }, { ...sampleAlertResult(), status: 'error', error: 'x'.repeat(5000) });
    expect(r.ok).toBe(true);
    expect(got.content).toHaveLength(2000);
    expect(got.text.length).toBeGreaterThan(5000);
  });
});

describe('a limit on what an AI answer may cost', () => {
  const provider = (answers: Array<{ text: string; finish?: string }>) => {
    const asked: ChatMessage[][] = [];
    const p = {
      config: { id: 'p', name: 'P', kind: 'anthropic', baseUrl: 'https://x' },
      async chat(o: { messages: ChatMessage[] }): Promise<ChatResponse> {
        const a = answers[Math.min(asked.push(o.messages) - 1, answers.length - 1)]!;
        return { text: a.text, toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, finishReason: a.finish ?? 'stop', model: 'm', timing: { startedAt: 0, totalMs: 1 } };
      },
    } as unknown as LlmProvider;
    return { p, asked };
  };
  const ask = { model: 'm', messages: [{ role: 'user' as const, content: 'go' }], refuse: () => 'too dear' };
  const schema = { type: 'object', required: ['a'], properties: { a: { type: 'number' } } };
  it('holds for repairs: the first answer comes back with its problems and why', async () => {
    const { p, asked } = provider([{ text: '{"a":1}' }]);
    expect(await chatStructured({ ...ask, schema, provider: p, check: () => ['too small'] })).toMatchObject({ ok: false, value: { a: 1 }, calls: 1, repairs: 0, stopped: 'too dear', problems: ['too small'] });
    expect(asked).toHaveLength(1);
  });
  it('holds for continuations of a cut answer', async () => {
    const cut = provider([{ text: 'half', finish: 'length' }]);
    expect(await chatText({ ...ask, provider: cut.p })).toMatchObject({ text: 'half', truncated: true, calls: 1 });
    const json = provider([{ text: '{"a":', finish: 'length' }]);
    await expect(chatStructured({ ...ask, schema, provider: json.p })).rejects.toMatchObject({ why: expect.stringMatching(/not continued: too dear/) });
    expect(json.asked).toHaveLength(1);
  });
});
