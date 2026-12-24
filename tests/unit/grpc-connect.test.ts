import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import protobuf from 'protobufjs';
import { gzipSync } from 'node:zlib';
import { executeGrpc, runTests } from '../../packages/core/src/index.js';
import { grpcWebFrame, grpcWebFrames } from '../../packages/core/src/protocols/grpc/grpc-web.js';
import { testFromRequest } from '../../packages/core/src/runner/test-from.js';
import { fakeServices } from '../helpers.js';

// The Connect protocol: the same protos and message JSON as gRPC, over plain HTTP (connectrpc.com/docs/protocol).
const PROTO_TEXT = `syntax = "proto3";
package hi;
service Hello {
  rpc Say (SayRequest) returns (SayReply);
  rpc Count (CountRequest) returns (stream Num);
  rpc Sum (stream Num) returns (Num);
  rpc Chat (stream Num) returns (stream Num);
}
message SayRequest { string name = 1; }
message SayReply { string text = 1; int64 big = 2; }
message CountRequest { int32 upTo = 1; }
message Num { int32 n = 1; }
`;
const PROTO = [{ name: 'hi.proto', text: PROTO_TEXT }];
const root = protobuf.parse(PROTO_TEXT, { keepCase: true }).root;
const T = (n: string) => root.lookupType(`hi.${n}`);
const num = (n: number) => grpcWebFrame(0, T('Num').encode({ n }).finish());
const end = (o: unknown) => grpcWebFrame(2, Buffer.from(JSON.stringify(o)));

let server: Server;
let base = '';
let seen: Record<string, unknown> = {};
beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      seen = req.headers;
      const body = Buffer.concat(chunks);
      const error = (status: number, o: unknown) => void res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(o));
      if (req.url!.endsWith('/Say')) {
        if (req.url!.startsWith('/html')) return void res.writeHead(404, { 'content-type': 'text/html' }).end('<h1>no</h1>');
        if (req.url!.startsWith('/page')) return void res.writeHead(200, { 'content-type': 'text/html' }).end('<h1>hi</h1>');
        const { name } = T('SayRequest').decode(body) as unknown as { name: string };
        if (name === 'nobody') return error(404, { code: 'not_found', message: 'no such person', details: [{ type: 'google.rpc.RetryInfo', value: 'CgIIPA', debug: { retryDelay: '30s' } }] });
        const reply = Buffer.from(
          T('SayReply')
            .encode({ text: `hello ${name}`, big: '9007199254740993' })
            .finish(),
        );
        // compressed as HTTP does it
        return void res.writeHead(200, { 'content-type': 'application/proto', 'content-encoding': 'gzip', 'x-region': 'eu', 'trailer-cost': '7' }).end(gzipSync(reply));
      }
      res.writeHead(200, { 'content-type': 'application/connect+proto' });
      const got = grpcWebFrames(body).map((f) => f.bytes);
      if (req.url === '/hi.Hello/Sum') {
        const sum = got.reduce((n, b) => n + (T('Num').decode(b) as unknown as { n: number }).n, 0);
        return void res.end(Buffer.concat([num(sum), end({ metadata: { 'x-count': [String(got.length)] } })]));
      }
      const { upTo } = T('CountRequest').decode(got[0]!) as unknown as { upTo: number };
      if (upTo === 99) return void res.write(Buffer.concat([num(1), num(2)]));
      if (upTo === 98) return void res.end(num(1)); // no closing message
      const all = Buffer.concat([...Array.from({ length: upTo }, (_, i) => num(i + 1)), end(upTo === 2 ? { error: { code: 'resource_exhausted', message: 'enough' } } : {})]);
      // byte by byte: a frame may arrive in any number of pieces
      for (const b of all) res.write(Buffer.from([b]));
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});
const send = (method: string, message: unknown, more: Partial<Parameters<typeof executeGrpc>[0]> = {}, opts: Parameters<typeof executeGrpc>[1] = {}) =>
  executeGrpc({ target: base, connect: true, method: `hi.Hello/${method}`, message: JSON.stringify(message), protoFiles: PROTO, ...more }, opts);

describe('Connect protocol', () => {
  it('a unary call: the message itself both ways, metadata and trailers from headers', async () => {
    const r = await send('Say', { name: 'bo' }, { metadata: [{ key: 'Authorization', value: 'Bearer t', enabled: true }] });
    expect(r).toMatchObject({ code: 0, codeName: 'OK', response: { text: 'hello bo', big: '9007199254740993' } });
    expect(r.trailers).toEqual([['cost', '7']]);
    expect(r.metadata).toEqual([['x-region', 'eu']]);
    expect(seen).toMatchObject({ 'content-type': 'application/proto', 'connect-protocol-version': '1', 'connect-timeout-ms': '30000', authorization: 'Bearer t' });
  });
  it('an error is a status, with its details; without one it follows from the HTTP status', async () => {
    expect(await send('Say', { name: 'nobody' })).toMatchObject({ code: 5, codeName: 'NOT_FOUND', details: 'no such person · google.rpc.RetryInfo {"retryDelay":"30s"}' });
    expect(await send('Say', {}, { target: `${base}/html` })).toMatchObject({ code: 12, codeName: 'UNIMPLEMENTED', details: 'HTTP 404 (text/html) without a Connect error' });
    await expect(send('Say', {}, { target: `${base}/page` })).rejects.toThrow(/HTTP 200 \(text\/html\) instead of Connect/);
  });
  it('streams: a server stream in pieces, its error, its missing end, and a client stream', async () => {
    const r = await send('Count', { upTo: 3 });
    expect(r).toMatchObject({ code: 0, messages: [{ data: { n: 1 } }, { data: { n: 2 } }, { data: { n: 3 } }] });
    expect(seen['content-type']).toBe('application/connect+proto');
    const failed = await send('Count', { upTo: 2 });
    expect(failed).toMatchObject({ code: 8, codeName: 'RESOURCE_EXHAUSTED', details: 'enough' });
    expect(failed.messages).toHaveLength(2);
    expect(await send('Count', { upTo: 98 })).toMatchObject({ code: 13, details: expect.stringMatching(/closing message/) });
    expect(await send('Sum', [{ n: 1 }, { n: 2 }, { n: 4 }])).toMatchObject({ code: 0, response: { n: 7 }, trailers: [['x-count', '3']] });
    await expect(send('Chat', [])).rejects.toThrow(/bidirectional/);
  });
  it('Stop and the deadline keep what came', async () => {
    const ctrl = new AbortController();
    let n = 0;
    expect(await send('Count', { upTo: 99 }, {}, { signal: ctrl.signal, onMessage: () => void (++n === 2 && ctrl.abort()) })).toMatchObject({
      codeName: 'CANCELLED',
      streamStopped: true,
      messages: [{}, {}],
    });
    expect(await send('Count', { upTo: 99 }, { timeoutMs: 400 })).toMatchObject({ codeName: 'DEADLINE_EXCEEDED', messages: [{}, {}] });
  });
  it('runs as a test, and "save as test" keeps the protocol', async () => {
    const s = await runTests({
      name: 'x',
      tests: [
        {
          type: 'grpc',
          id: 'a',
          name: 'a',
          target: base,
          connect: true,
          method: 'hi.Hello/Say',
          message: { name: 'x' },
          protos: [],
          protoFiles: PROTO,
          assertions: [{ type: 'equals', path: '$.text', expected: 'hello x' }],
        } as never,
      ],
      services: fakeServices(),
    });
    expect(s.passed).toBe(1);
    expect(testFromRequest('t', { kind: 'grpc', target: base, method: 'hi.Hello/Say', connect: true }).yaml).toMatch(/connect: true/);
    expect(testFromRequest('t', { kind: 'grpc', target: base, method: 'hi.Hello/Say', web: true }).yaml).toMatch(/web: true/);
  });
});
