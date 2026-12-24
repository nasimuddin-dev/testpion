import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { collectSubscriptionEvents, executeGraphQL, runTests } from '../../packages/core/src/index.js';
import { mergeParts } from '../../packages/core/src/protocols/graphql/incremental.js';
import { fakeServices } from '../helpers.js';

const Q = 'query { pet { id ...Slow @defer } }';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let server: Server;
let url = '';
let last: { accept?: string; body?: any } = {};
let closed = 0;
beforeAll(async () => {
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      last = { accept: req.headers.accept, body: JSON.parse(body) };
      const part = (o: unknown) => `\r\nContent-Type: application/json; charset=utf-8\r\n\r\n${JSON.stringify(o)}\r\n---`;
      if (req.url === '/defer' || req.url === '/cut') {
        res.writeHead(200, { 'content-type': 'multipart/mixed; boundary="-"; deferSpec=20220824' });
        res.write(`\r\n---${part({ data: { pet: { id: 1, owner: { id: 7 } } }, hasNext: true })}`);
        await sleep(60);
        if (req.url === '/cut') return res.end();
        // split in the middle of the boundary and of a letter of two bytes
        const rest = Buffer.from(`${part({ incremental: [{ path: ['pet'], data: { name: 'Bél', owner: { name: 'Ann' } } }], hasNext: false })}--\r\n`);
        for (let i = 0; i < rest.length; i += 7) res.write(rest.subarray(i, i + 7));
        return res.end();
      }
      if (req.url === '/refuse') return res.writeHead(400, { 'content-type': 'application/json' }).end('{"errors":[{"message":"no such field"}]}');
      if (req.url === '/sse' || req.url === '/endless') {
        req.socket.on('close', () => closed++);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (let i = 1; i <= 3; i++) {
          res.write(`event: next\ndata: ${JSON.stringify({ data: { tick: i, who: last.body.variables.who } })}\n\n: keep-alive\n\n`);
          await sleep(10);
        }
        if (req.url === '/sse') res.end('event: complete\ndata:\n\n');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"data":{"pet":{"id":1}}}');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

describe('GraphQL answers in parts (@defer, @stream)', () => {
  it('puts the parts together and keeps each with its time', async () => {
    const r = await executeGraphQL({ endpoint: `${url}/defer`, query: Q });
    expect(last.accept).toMatch(/multipart\/mixed/);
    expect(r.data).toEqual({ pet: { id: 1, name: 'Bél', owner: { id: 7, name: 'Ann' } } });
    expect(r.errors).toBeUndefined();
    expect(JSON.parse(r.response.bodyPreview)).toEqual({ data: r.data });
    expect(r.incremental!.parts).toHaveLength(2);
    expect(r.incremental!.parts[1]!.atMs - r.incremental!.parts[0]!.atMs).toBeGreaterThan(30);
    // a part stays as it came
    expect(r.incremental!.parts[0]!.payload).toEqual({ data: { pet: { id: 1, owner: { id: 7 } } }, hasNext: true });
  });
  it('says when the answer was cut short, and takes a plain answer as before', async () => {
    const cut = await executeGraphQL({ endpoint: `${url}/cut`, query: Q });
    expect(cut.incremental!.incomplete).toBe(true);
    expect(cut.errors![0]!.message).toMatch(/before the last part/);
    const plain = await executeGraphQL({ endpoint: `${url}/plain`, query: Q });
    expect(plain.data).toEqual({ pet: { id: 1 } });
    expect(plain.incremental).toBeUndefined();
    // a query that asks for no parts asks for no multipart answer
    await executeGraphQL({ endpoint: `${url}/plain`, query: '# @defer\n{ pet(name: "@stream") { id } }' });
    expect(last.accept).not.toMatch(/multipart/);
  });
  it('checks of a test read the whole answer', async () => {
    const s = await runTests({
      name: 'x',
      tests: [{ type: 'graphql', id: 'a', name: 'a', endpoint: `${url}/defer`, query: Q, assertions: [{ type: 'equals', path: '$.data.pet.name', expected: 'Bél' }] } as never],
      services: fakeServices(),
    });
    expect(s.passed).toBe(1);
  });
  it('reads both formats: places by path, and places announced as pending', () => {
    const old = mergeParts([
      { data: { list: [1] }, hasNext: true },
      { incremental: [{ path: ['list', 1], items: [2, 3] }], hasNext: true },
      { path: ['list'], data: { nothing: 1 }, hasNext: true },
      { incremental: [{ path: [], data: { more: true }, errors: [{ message: 'e1' }] }], hasNext: false },
    ]);
    expect(old).toEqual({ answer: { data: { list: [1, 2, 3], more: true }, errors: [{ message: 'e1' }] }, complete: true });
    const now = mergeParts([
      {
        data: { pet: { visits: [{ id: 1 }] } },
        pending: [
          { id: '0', path: ['pet'] },
          { id: '1', path: ['pet', 'visits'] },
        ],
        hasNext: true,
      },
      {
        incremental: [
          { id: '0', data: { name: 'Bo' } },
          { id: '1', items: [{ id: 2 }] },
          { id: '0', subPath: ['visits', 0], data: { on: 'Monday' } },
        ],
        completed: [{ id: '0' }],
        hasNext: true,
      },
      { completed: [{ id: '1', errors: [{ message: 'stopped' }] }], hasNext: false },
    ]);
    expect(now.answer).toEqual({ data: { pet: { name: 'Bo', visits: [{ id: 1, on: 'Monday' }, { id: 2 }] } }, errors: [{ message: 'stopped' }] });
  });
  it('a hostile part changes nothing outside the answer', () => {
    mergeParts([
      { data: { a: {} }, hasNext: true },
      JSON.parse(
        '{"incremental":[{"path":["__proto__"],"data":{"polluted":1}},{"path":["a","constructor","prototype"],"data":{"polluted":1}},{"path":["a"],"data":{"__proto__":{"polluted":1}}}],"hasNext":false}',
      ),
    ]);
    expect(({} as { polluted?: number }).polluted).toBeUndefined();
  });
});

describe('GraphQL subscriptions over server-sent events', () => {
  it('collects the events and the end', async () => {
    const r = await collectSubscriptionEvents({ url: `${url.replace('http', 'ws')}/sse`, transport: 'sse', query: 'subscription { tick }', variables: { who: 'bo' } });
    expect(r).toEqual({ protocol: 'graphql-sse', events: [1, 2, 3].map((tick) => ({ data: { tick, who: 'bo' } })), errors: [], completed: true });
  });
  it('stops an endless one, closing the connection', async () => {
    closed = 0;
    const r = await collectSubscriptionEvents({ url: `${url}/endless`, transport: 'sse', query: 'subscription { tick }', variables: {}, maxEvents: 2 });
    expect(r.events).toHaveLength(2);
    for (let i = 0; i < 50 && !closed; i++) await sleep(20);
    expect(closed).toBe(1);
  });
  it('says why no stream opened', async () => {
    await expect(collectSubscriptionEvents({ url: `${url}/refuse`, transport: 'sse', query: 'subscription { tick }' })).rejects.toThrow(/did not open an event stream: no such field/);
  });
  it('runs as a step of a test file', async () => {
    const s = await runTests({
      name: 'x',
      tests: [
        {
          type: 'graphql',
          id: 'a',
          name: 'a',
          endpoint: `${url}/sse`,
          query: 'subscription { tick }',
          graphqlVariables: { who: 'x' },
          subscriptionTransport: 'sse',
          events: 2,
          assertions: [{ type: 'equals', path: '$.count', expected: 2 }],
        } as never,
      ],
      services: fakeServices(),
    });
    expect(s.passed).toBe(1);
  });
});
