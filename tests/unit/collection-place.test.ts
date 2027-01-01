// What is saved in a collection gets what the collection and its folders give: variables, headers, settings and authorization;
// and nothing of a GraphQL request is lost when it becomes a test.
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSchema, graphqlSync } from 'graphql';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { Backend } from '../../apps/desktop/backend/backend.js';
import { connectionParamsOf, loadTestsFromFile, runTests, savedRequestSpec, startGrpcMockServer, testFromRequest, type Collection, type CollectionFolder, type SavedGraphQLRequest, type TestCase, type TestResult } from '../../packages/core/src/index.js';
import { graphqlSource } from '../../packages/core/src/runner/test-from.js';
import { fakeServices } from '../helpers.js';

const schema = buildSchema('type Query { me: String }\ntype Subscription { tick: Int }');
let server: Server;
let wss: WebSocketServer;
let port = 0;
const seen: Array<Record<string, string | string[] | undefined>> = [];
const inits: unknown[] = [];
const home = mkdtempSync(join(tmpdir(), 'tp-place-'));
const be = new Backend({ appDir: home, emit: () => undefined });

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push(req.headers);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(graphqlSync({ schema, source: (JSON.parse(body) as { query: string }).query, rootValue: { me: 'Ann' } })));
    });
  });
  wss = new WebSocketServer({ server });
  wss.on('connection', (ws, req) => {
    seen.push(req.headers);
    ws.on('message', (raw) => {
      const text = String(raw);
      if (!text.startsWith('{')) return;
      const m = JSON.parse(text) as { type: string; id?: string; payload?: unknown };
      if (m.type === 'connection_init') (inits.push(m.payload), ws.send('{"type":"connection_ack"}'));
      if (m.type === 'subscribe') (ws.send(JSON.stringify({ type: 'next', id: m.id, payload: { data: { tick: 1 } } })), ws.send(JSON.stringify({ type: 'complete', id: m.id })));
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  port = (server.address() as AddressInfo).port;
  be.ws.saveCollection({
    schemaVersion: '1.0',
    id: 'shop',
    name: 'Shop',
    version: 0,
    updatedAt: '',
    variables: [{ key: 'host', value: `127.0.0.1:${port}`, enabled: true }, { key: 'token', value: 'of-the-collection', enabled: true }],
    headers: [{ key: 'X-Team', value: 'pets', enabled: true }],
    auth: { type: 'bearer', token: '{{token}}' },
    items: [
      { kind: 'graphql', id: 'top', name: 'Top', request: gql('{ me }') },
      { kind: 'folder', id: 'admin', name: 'Admin', variables: [{ key: 'token', value: 'of-the-folder', enabled: true }], auth: { type: 'bearer', token: 'admin {{token}}' }, items: [{ kind: 'graphql', id: 'in', name: 'In', request: gql('{ me }') }, { kind: 'folder', id: 'deep', name: 'Deep', items: [] }] },
    ],
  } as unknown as Collection);
});
afterAll(async () => {
  await be.dispose();
  for (const c of wss.clients) c.terminate();
  server.closeAllConnections();
  server.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
});
beforeEach(() => ((seen.length = 0), (inits.length = 0)));
const testsOf = async (yaml: string) => {
  const out: TestCase[] = [];
  for await (const t of loadTestsFromFile('t.yaml', yaml)) out.push(t);
  return out;
};
const gql = (query: string) => ({ endpoint: 'http://{{host}}/graphql', query, auth: { type: 'inherit' as const } });

describe('a GraphQL request of a collection', () => {
  it.each([
    ['top', 'Bearer of-the-collection'],
    ['in', 'Bearer admin of-the-folder'],
  ])('%s is sent from the editor with what it inherits', async (requestId, authorization) => {
    const r = (await be.invoke('gql.send', { request: gql('{ me }'), collectionId: 'shop', requestId })) as { response: { bodyPreview?: string } };
    expect(r.response.bodyPreview).toContain('"me":"Ann"');
    expect(seen[0]).toMatchObject({ authorization, 'x-team': 'pets' });
  });

  it('keeps an authorization of its own, and "none"', async () => {
    await be.invoke('gql.send', { request: { ...gql('{ me }'), auth: { type: 'bearer', token: 'mine' } }, collectionId: 'shop', requestId: 'top' });
    await be.invoke('gql.send', { request: { ...gql('{ me }'), auth: { type: 'none' } }, collectionId: 'shop', requestId: 'top' });
    expect(seen.map((h) => h.authorization)).toEqual(['Bearer mine', undefined]);
  });

  it('code of a request, and a request a script runs, have the values of its folders', async () => {
    const http = { ...be.ws.getCollection('shop')! };
    const folder = { ...(http.items[1] as CollectionFolder) };
    folder.items = [...folder.items, { kind: 'http', id: 'h', name: 'Who', request: { method: 'GET', url: 'http://{{host}}/{{token}}', auth: { type: 'none' } } }];
    const c = { ...http, items: [http.items[0]!, folder] } as Collection;
    be.ws.saveCollection(c);
    const code = await be.codeSnippet({ request: { method: 'GET', url: 'http://{{host}}/{{token}}', auth: { type: 'none' } }, language: 'curl', collectionId: 'shop', requestId: 'h' });
    expect(code).toContain('/of-the-folder');
    expect(savedRequestSpec(c, 'Who')!.url).toBe('http://{{host}}/of-the-folder');
    expect(savedRequestSpec(c, 'Who', (name) => name === 'token')!.url).toBe('http://{{host}}/{{token}}');
    be.ws.saveCollection({ ...http });
  });

  it('is introspected with them too', async () => {
    const r = (await be.invoke('gql.introspect', { request: { endpoint: 'http://{{host}}/graphql', auth: { type: 'inherit' } }, collectionId: 'shop', requestId: 'in' })) as { sdl: string };
    expect(r.sdl).toContain('tick: Int');
    expect(seen[0]).toMatchObject({ authorization: 'Bearer admin of-the-folder', 'x-team': 'pets' });
  });

  it('subscribes with them, and with its connection data', async () => {
    await be.invoke('gql.subscribe', { request: { ...gql('subscription { tick }'), connectionParams: '{ "authorization": "{{token}}" }' }, collectionId: 'shop', requestId: 'in' });
    expect(seen[0]).toMatchObject({ authorization: 'Bearer admin of-the-folder', 'x-team': 'pets' });
    await expect.poll(() => inits).toEqual([{ authorization: 'of-the-folder' }]);
  });
});

describe('calls and connections of a collection', () => {
  it('a WebSocket connection sees the variables of its collection and folders', async () => {
    const r = (await be.invoke('wsock.connect', { url: 'ws://{{host}}/live', headers: [{ key: 'x-token', value: '{{token}}' }], collectionId: 'shop', folderId: 'deep' })) as { id: string };
    await expect.poll(() => seen[0]?.['x-token']).toBe('of-the-folder');
    await be.invoke('wsock.close', { id: r.id });
  });

  it('a gRPC call too', async () => {
    const proto = { name: 'a.proto', text: 'syntax = "proto3";\npackage a;\nmessage Q { string id = 1; }\nservice S { rpc Get (Q) returns (Q); }' };
    const mock = await startGrpcMockServer([proto] as never, { port: 0 });
    try {
      be.ws.saveCollection({ ...be.ws.getCollection('shop')!, variables: [{ key: 'host', value: `127.0.0.1:${port}`, enabled: true }, { key: 'token', value: 'of-the-collection', enabled: true }, { key: 'grpc', value: `127.0.0.1:${mock.port}`, enabled: true }] });
      const r = (await be.invoke('grpc.send', { target: '{{grpc}}', method: 'a.S/Get', message: '{}', protoFiles: [proto], collectionId: 'shop' })) as { code: number; unresolved?: string[] };
      expect({ code: r.code, unresolved: r.unresolved }).toEqual({ code: 0, unresolved: undefined });
    } finally {
      await mock.close();
    }
  });
});

describe('a GraphQL request as a test', () => {
  const node: SavedGraphQLRequest = { kind: 'graphql', id: 'x', name: 'Ticks', request: { endpoint: 'http://{{host}}/graphql', query: 'subscription($n: Int) { tick }', variables: '{ "n": 1 }', connectionParams: '{ "authorization": "{{token}}" }', persistedQueries: true }, preRequestScript: "tp.variables.set('token', 'of-the-script')", testScript: "tp.test('one', () => tp.expect(1).to.equal(1))" };

  it('keeps its variables, connection data, scripts and settings', async () => {
    const { yaml } = testFromRequest('Ticks', graphqlSource(node));
    expect(yaml).toMatch(/variables:\n {2}n: 1\n/);
    expect(yaml).toMatch(/connectionParams:\n {2}authorization: "?\{\{token\}\}"?\n/);
    expect(yaml).toContain('persistedQueries: true');
    expect(yaml).toContain('of-the-script');
    const tests = await testsOf(yaml);
    const s = fakeServices();
    s.vars.setScope('runtime', { host: `127.0.0.1:${port}` });
    const results: TestResult[] = [];
    await runTests({ name: 'x', tests, services: s, traceMode: 'none', onEvent: (e) => void (e.type === 'test-end' && results.push(e.result)) });
    expect(results[0]!.status, JSON.stringify(results[0])).toBe('passed');
    expect(inits).toEqual([{ authorization: 'of-the-script' }]);
  });

  it('server-sent events stay, without the data only a WebSocket has', () => {
    const { yaml } = testFromRequest('T', graphqlSource({ ...node, request: { ...node.request, subscriptionTransport: 'sse' } }));
    expect(yaml).toContain('subscriptionTransport: sse');
    expect(yaml).not.toContain('connectionParams');
  });

  it('an HTTP request keeps a parameter that comes twice', async () => {
    const { yaml } = testFromRequest('T', { kind: 'http', request: { method: 'GET', url: 'http://x/a', params: [{ key: 'tag', value: 'a', enabled: true }, { key: 'tag', value: 'b', enabled: true }, { key: 'off', value: '1', enabled: false }] } });
    const t = (await testsOf(yaml))[0] as unknown as { request: { params: Array<{ key: string; value: string }> } };
    expect(t.request.params.map((p) => `${p.key}=${p.value}`)).toEqual(['tag=a', 'tag=b']);
  });

  it('connection data is a JSON object', () => {
    expect(connectionParamsOf(' ')).toBeUndefined();
    expect(connectionParamsOf({ a: 1 })).toEqual({ a: 1 });
    expect(() => connectionParamsOf('{ a')).toThrow(/not valid JSON/);
    expect(() => connectionParamsOf('[1]')).toThrow(/a JSON object/);
  });
});
