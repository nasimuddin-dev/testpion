import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fakeServices } from '../helpers.js';
import {
  collectionToHttpFile,
  docBlocks,
  docTests,
  importHttpFile,
  isHttpFile,
  normalizeTest,
  runTests,
  type Collection,
  type SavedGraphQLRequest,
  type SavedHttpRequest,
  type TestCase,
} from '../../packages/core/src/index.js';
import { splitGraphQlBody } from '../../packages/core/src/import/http-file-kinds.js';

const QUERY = 'query Orders($first: Int = 5, $where: Filter = { open: true }) {\n  # a } in a comment\n  orders(first: $first, where: $where, note: "}{") { id }\n}\n\nfragment F on Order { id }';

const file = `@api = http://127.0.0.1:PORT

### Orders, JetBrains
GRAPHQL {{api}}/graphql
Authorization: Bearer {{token}}

${QUERY}

{
  "first": {{count}},
  "id": 12345678901234567890
}

> {%
  client.test("has data", () => client.assert(!!response.body.data));
%}

### Orders, REST Client
POST {{api}}/graphql
Content-Type: application/json
X-REQUEST-TYPE: GraphQL
X-GraphQL-Operation: Orders

{ orders { id } }

>> ./answer.json

### Chat
WEBSOCKET ws://localhost:8080/chat
Content-Type: application/json
X-Room: a

// the first one
{ "say": "hello" }
===
{ "say": "again" }
=== wait-for-server
{ "say": "bye" }

### Greet
GRPC grpcs://localhost:9090/hello.HelloService/SayHello
X-Trace: t1

{ "name": "Rex" }

### Upload
POST {{api}}/upload
Content-Type: multipart/form-data; boundary=XX

--XX
Content-Disposition: form-data; name="note"

two
lines
--XX
Content-Disposition: form-data; name="meta"
Content-Type: application/json

{"a": 1}
--XX
Content-Disposition: form-data; name="photo"; filename="rex.png"
Content-Type: image/png

// the picture
< ./rex.png
--XX--

### Purge
PURGE {{api}}/cache

### Search
QUERY {{api}}/orders
`;

let server: Server;
let base = '';
let got: Array<{ url: string; type: string; body: string }> = [];
beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      got.push({ url: req.url!, type: String(req.headers['content-type']), body: raw });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(raw.includes('broken') ? { errors: [{ message: 'no such field' }] } : { data: { orders: [{ id: 7 }] } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise((r) => server.close(r)));

describe('.http files: GraphQL, WebSocket, gRPC and multipart', () => {
  it('tells the operation from its variables', () => {
    expect(splitGraphQlBody(`${QUERY}\n\n{"first": 2}`)).toEqual({ query: QUERY, variables: '{"first": 2}' });
    expect(splitGraphQlBody('{ a }')).toEqual({ query: '{ a }' });
    expect(splitGraphQlBody('{ a }\n{{vars}}')).toEqual({ query: '{ a }', variables: '{{vars}}' });
    expect(splitGraphQlBody('{ a(x: """a " } b""", y: "\\"}") }\n\n{"n":1}').variables).toBe('{"n":1}');
    expect(splitGraphQlBody('query A { a } query B { b }').variables).toBeUndefined();
    expect(splitGraphQlBody('')).toEqual({ query: '' });
    expect(splitGraphQlBody('query { a(x: "never closed').variables).toBeUndefined();
  });

  it('reads each as what it is', () => {
    const { collection, savedItems, notes } = importHttpFile(file, { name: 'shop' });
    const [jet, rest, upload, purge, search] = collection.items as [SavedGraphQLRequest, SavedGraphQLRequest, SavedHttpRequest, SavedHttpRequest, SavedHttpRequest];
    expect(jet).toMatchObject({ kind: 'graphql', name: 'Orders, JetBrains', request: { endpoint: '{{api}}/graphql', query: QUERY, headers: [], auth: { type: 'bearer', token: '{{token}}' } } });
    // the text as written: a {{variable}} outside quotes, a number of many digits
    expect(jet.request.variables).toBe('{\n  "first": {{count}},\n  "id": 12345678901234567890\n}');
    expect(jet.testScript).toContain('client.test("has data"');
    expect(rest).toMatchObject({ kind: 'graphql', request: { query: '{ orders { id } }', operationName: 'Orders', headers: [] } });
    expect(upload.request.headers).toEqual([]);
    expect(upload.request.body).toEqual({
      type: 'multipart',
      fields: [
        { key: 'note', value: 'two\nlines', kind: 'text', enabled: true },
        { key: 'meta', value: '{"a": 1}', kind: 'text', enabled: true, contentType: 'application/json' },
        { key: 'photo', value: './rex.png', kind: 'file', enabled: true, contentType: 'image/png' },
      ],
    });
    expect(purge.request.method).toBe('PURGE');
    expect(search.request.method).toBe('QUERY');
    expect(savedItems!.websocket![0]).toMatchObject({ name: 'Chat', data: { url: 'ws://localhost:8080/chat', message: '{ "say": "hello" }', headers: [{ key: 'X-Room', value: 'a' }] } });
    expect((savedItems!.websocket![0]!.data as { savedMessages: unknown[] }).savedMessages).toHaveLength(3);
    expect(savedItems!.grpc![0]).toMatchObject({
      name: 'Greet',
      data: { target: 'localhost:9090', method: 'hello.HelloService/SayHello', tls: true, message: '{ "name": "Rex" }', metadata: [{ key: 'X-Trace', value: 't1' }] },
    });
    expect(notes.map((n) => n.split(':')[0])).toEqual(['Chat', 'Greet', 'Upload']);
  });

  it('knows such a file, and not a sentence', () => {
    for (const t of ['GRAPHQL https://x.test/graphql', 'WEBSOCKET ws://localhost/a', 'GRPC localhost:9090/a.B/C', 'GRPC {{host}}/a.B/C', '### A\n< {%\n  x();\n%}\nGET https://x.test/a'])
      expect(isHttpFile(t), t).toBe(true);
    for (const t of ['GRPC is a protocol', 'GraphQL https://x.test', 'WEBSOCKET notes', 'type Query { a: Int }', '< {% if %}']) expect(isHttpFile(t), t).toBe(false);
  });

  it('leaves a multipart body it cannot read as the text it is', () => {
    const { collection } = importHttpFile('POST https://x.test/a\nContent-Type: multipart/form-data\n\nno parts');
    expect((collection.items[0] as SavedHttpRequest).request.body).toMatchObject({ type: 'text', content: 'no parts' });
  });

  it('writes them back, and reads what it wrote', () => {
    const first = importHttpFile(file, { name: 'shop' });
    const { text, notes } = collectionToHttpFile(first.collection, first.savedItems);
    const again = importHttpFile(text);
    const plain = (r: ReturnType<typeof importHttpFile>) => JSON.parse(JSON.stringify([r.collection.items, r.savedItems], (k, v) => (['id', 'name', 'testScript'].includes(k) ? undefined : v)));
    expect(plain(again)).toEqual(plain(first));
    expect(notes).toEqual([
      expect.stringMatching(/^Orders, JetBrains: scripts/),
      expect.stringMatching(/^2 GraphQL requests are written for VS Code's REST Client/),
      expect.stringMatching(/^2 gRPC or WebSocket requests: the JetBrains/),
    ]);
  });

  it('writes a boundary no value holds, and says what does not fit', () => {
    const c = {
      name: 'x',
      variables: [],
      items: [
        {
          kind: 'http',
          id: 'a',
          name: 'Up',
          request: {
            method: 'POST',
            url: 'https://x.test',
            headers: [{ key: 'Content-Type', value: 'multipart/form-data' }],
            body: { type: 'multipart', fields: [{ key: 'a "b"', value: '--TestPionBoundary--' }] },
          },
        },
      ],
    } as unknown as Collection;
    const { text, notes } = collectionToHttpFile(c, { websocket: [{ id: 'k', name: 'Topic', data: { mode: 'kafka' } }] });
    expect(text.match(/Content-Type/g)).toHaveLength(1);
    expect((importHttpFile(text).collection.items[0] as SavedHttpRequest).request.body).toMatchObject({ fields: [{ key: 'a "b"', value: '--TestPionBoundary--' }] });
    expect(notes).toEqual(["Topic: a Kafka connection doesn't fit an .http file"]);
  });

  it('a line that starts with ### would end the request: a comment of GraphQL is written with one #, another body is reported', () => {
    const item = (request: unknown, kind = 'http') => ({ kind, id: 'a', name: 'A', request });
    const c = { name: 'x', variables: [], items: [item({ endpoint: 'https://x.test', query: '### all\nquery { a }' }, 'graphql'), item({ method: 'POST', url: 'https://x.test', body: { type: 'text', content: 'a\n### b' } })] } as unknown as Collection;
    const { text, notes } = collectionToHttpFile(c);
    expect((importHttpFile(text).collection.items[0] as SavedGraphQLRequest).request.query).toBe('# all\nquery { a }');
    expect(notes[0]).toMatch(/^A: a line of its body starts with ###/);
  });

  it('sends what was read: GraphQL as JSON, multipart with a boundary of its own', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tp-httpfile-'));
    try {
      const png = join(dir, 'rex.png');
      writeFileSync(png, 'PNG!');
      const [jet, , upload] = importHttpFile(file.replace('./rex.png', png)).collection.items as [SavedGraphQLRequest, unknown, SavedHttpRequest];
      const svc = fakeServices({ secrets: true });
      svc.vars.setScope('collection', { api: base, token: 't', count: '3' });
      got = [];
      const tests = [
        {
          id: 'g',
          name: 'g',
          type: 'graphql',
          endpoint: jet.request.endpoint,
          query: jet.request.query,
          graphqlVariables: jet.request.variables,
          headers: jet.request.headers,
          auth: jet.request.auth,
          testScript: jet.testScript,
        },
        { id: 'u', name: 'u', type: 'http', request: upload.request, assertions: [{ type: 'status', expected: 200 }] },
      ] as unknown as TestCase[];
      const s = await runTests({ name: 'k', runId: 'k1', tests, services: svc, concurrency: 1 });
      expect(s.passed).toBe(2);
      const [g, u] = got;
      expect(g!.type).toContain('application/json');
      expect(g!.body).toContain('"first":3');
      expect(u!.type).toMatch(/^multipart\/form-data; boundary=/);
      expect(u!.type).not.toContain('boundary=XX');
      expect(u!.body).toContain('PNG!');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs a GraphQL block of a page: an answer with errors fails, although its status is 200', async () => {
    const page = (field: string) => ['```http', `GRAPHQL ${base}/graphql`, '', `query { ${field} { id } }`, '```'].join('\n');
    const run = async (field: string) =>
      runTests({ name: 'd', runId: `d-${field}`, tests: docTests(docBlocks(page(field)), 'guide.md', normalizeTest), services: fakeServices({ secrets: true }), concurrency: 1 });
    expect((await run('orders')).passed).toBe(1);
    expect((await run('broken')).failed).toBe(1);
    expect(() => docTests(docBlocks('```http\nWEBSOCKET ws://localhost/a\n```'), 'g.md', normalizeTest)).toThrow(/runs HTTP and GraphQL/);
  });
});
