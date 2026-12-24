import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { asyncApiWsMockText, loadWsMock, startMockServer, startWsMockServer, wsMockOf, type Collection, type SavedHttpRequest } from '../../packages/core/src/index.js';
import { soapCallOf } from '../../packages/core/src/mock/mock-server.js';
import { wsConversationFor } from '../../packages/core/src/mock/ws-mock.js';
import { importAny } from '../helpers-import.js';

const open: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((m) => m.close()));
});

describe('SOAP mock: a WSDL answers', () => {
  const wsdl = readFileSync(join(__dirname, '../../examples/servers/patients.wsdl'), 'utf8');
  const requests = (c: Collection): SavedHttpRequest[] => c.items.flatMap((f) => (f.kind === 'folder' ? (f.items as SavedHttpRequest[]) : [f as SavedHttpRequest]));
  const send = (url: string, r: SavedHttpRequest, headers: Record<string, string> = {}) =>
    fetch(url, { method: 'POST', headers: { ...Object.fromEntries((r.request.headers ?? []).map((h) => [h.key, h.value])), ...headers }, body: (r.request.body as { content: string }).content });

  it('every operation has the answer it describes and a fault, and the mock tells the operations apart', async () => {
    const c = importAny(wsdl).collection!;
    const all = requests(c);
    for (const r of all) expect(r.examples!.map((e) => e.status)).toEqual([200, 500]);
    const answered: Array<string | undefined> = [];
    const mock = await startMockServer(c, { stateful: true, onRequest: (e) => answered.push(e.requestId) });
    open.push(mock);
    const url = `${mock.url}/soap/patients`;
    for (const r of all) {
      const res = await send(url, r);
      const text = await res.text();
      expect(res.status).toBe(200);
      expect(text).toBe(r.examples![0]!.body);
      expect(res.headers.get('content-type')).toBe(r.examples![0]!.headers[0]!.value);
      expect(text).toContain(`${r.name}Response`);
      // a caller that sends no action is still understood, by the element
      expect(await (await send(url, r, { SOAPAction: '""' })).text()).toBe(text);
    }
    expect(new Set(answered)).toEqual(new Set(all.map((r) => r.id)));
    const fault = await send(url, all[0]!, { 'x-mock-response-code': '500' });
    expect([fault.status, /<faultstring>/.test(await fault.text())]).toEqual([500, true]);
    // an operation the service has not: a fault a SOAP client can read
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'text/xml' },
      body: '<e:Envelope xmlns:e="http://schemas.xmlsoap.org/soap/envelope/"><e:Body><x:Nope xmlns:x="urn:x"/></e:Body></e:Envelope>',
    });
    expect(res.status).toBe(500);
    expect(await res.text()).toMatch(/<faultcode>soap:Client<\/faultcode><faultstring>No saved example answers the SOAP operation Nope .*GetPatient/);
  });
  it('reads the operation of an envelope', () => {
    expect(
      soapCallOf('<?xml version="1.0"?>\n<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope"><s:Header><a:Action/></s:Header><s:Body><!-- x --><t:Get/></s:Body></s:Envelope>', (n) =>
        n === 'content-type' ? 'application/soap+xml; action="urn:Get"; charset=utf-8' : undefined,
      ),
    ).toEqual({
      element: 'Get',
      action: 'urn:Get',
      version: 12,
    });
    expect(soapCallOf('<order/>', () => undefined)).toBeUndefined();
    expect(soapCallOf('{"a":1}', () => undefined)).toBeUndefined();
  });
});

const V3 = `asyncapi: 3.0.0
info: { title: Clinic feed, version: 1.0.0 }
servers:
  live: { host: feed.example.com, pathname: /v1, protocol: wss }
  bus: { host: kafka.example.com, protocol: kafka }
channels:
  room:
    address: /rooms/{id}
    servers: [{ $ref: '#/servers/live' }]
    messages:
      ask: { $ref: '#/components/messages/ask' }
      note: { payload: { type: object, properties: { type: { const: note }, text: { type: string } } } }
      answer: { $ref: '#/components/messages/answer' }
      moved: { payload: { type: object, properties: { type: { const: moved }, bed: { type: integer, example: 4 } } } }
  audit:
    address: audit
    servers: [{ $ref: '#/servers/bus' }]
operations:
  onAsk:
    action: receive
    channel: { $ref: '#/channels/room' }
    messages: [{ $ref: '#/channels/room/messages/ask' }]
    reply: { messages: [{ $ref: '#/channels/room/messages/answer' }] }
  onNote: { action: receive, channel: { $ref: '#/channels/room' }, messages: [{ $ref: '#/channels/room/messages/note' }] }
  move: { action: send, channel: { $ref: '#/channels/room' }, messages: [{ $ref: '#/channels/room/messages/moved' }] }
components:
  messages:
    ask:
      name: ask
      correlationId: { location: '$message.payload#/requestId' }
      payload: { type: object, properties: { type: { const: ask }, requestId: { type: integer } } }
    answer:
      name: answer
      correlationId: { location: '$message.payload#/inReplyTo' }
      payload: { type: object, properties: { type: { const: answer }, inReplyTo: { type: integer }, ok: { type: boolean, example: true } } }
`;

/** Connects, sends, and gives the first `n` messages. */
const talk = (url: string, n: number, send: string[] = []) =>
  new Promise<string[]>((ok, no) => {
    const ws = new WebSocket(url);
    const got: string[] = [];
    ws.on('open', () => send.forEach((m) => ws.send(m)));
    ws.on('message', (d) => (got.push(String(d)), got.length === n && (ws.close(), ok(got))));
    ws.on('error', no);
  });

describe('WebSocket mock from an AsyncAPI document', () => {
  it('3.0: each channel at its path, the declared reply with the id of the question', async () => {
    const def = wsMockOf(V3);
    expect(Object.keys(def.paths!)).toEqual(['/v1/rooms/{id}']);
    const mock = await startWsMockServer(def);
    open.push(mock);
    const got = await talk(`${mock.url}/v1/rooms/7`, 3, ['{"type":"ask","requestId":42}', '{"type":"note","text":"hi"}']);
    expect(got.map((m) => JSON.parse(m))).toEqual([
      { type: 'moved', bed: 4 },
      { type: 'answer', inReplyTo: 42, ok: true },
      { type: 'moved', bed: 4 },
    ]);
    // a path that is no channel is refused, as the real server would
    await expect(talk(`${mock.url}/nowhere`, 1)).rejects.toThrow(/404/);
  });
  it('the generated file reads back as the same conversation', () => {
    expect(loadWsMock(asyncApiWsMockText(V3)).paths!['/v1/rooms/{id}']).toMatchObject(wsMockOf(V3).paths!['/v1/rooms/{id}']!);
  });
  it('2.x: a client message is answered with what the channel sends; Kafka only is said', () => {
    const v2 = (protocol: string) => `asyncapi: 2.6.0
info: { title: Chat, version: '1' }
servers: { s: { url: 'chat.example.com', protocol: ${protocol} } }
channels:
  chat:
    publish: { message: { name: say, payload: { type: string, example: hello } } }
    subscribe: { message: { name: heard, payload: { type: string, example: welcome } } }
`;
    expect(wsMockOf(v2('ws')).paths).toEqual({ '/chat': { name: 'chat', onConnect: ['welcome'], every: { ms: 5000, send: 'welcome' }, rules: [{ reply: ['welcome'] }] } });
    expect(() => wsMockOf(v2('kafka'))).toThrow(/no WebSocket channel to mock \(its servers speak kafka\)/);
  });
  it('paths in a definition: the closest one, else the conversation outside, and mistakes named', () => {
    const def = loadWsMock('onConnect: [outside]\npaths:\n  /a/{x}: { onConnect: [any] }\n  /a/b: { onConnect: [exact] }\n');
    const first = (p: string) => wsConversationFor(def, p)?.onConnect?.[0];
    expect([first('/a/b?x=1'), first('/a/c'), first('/a'), first('/')]).toEqual(['exact', 'any', 'outside', 'outside']);
    expect(() => loadWsMock('paths: { /a: { paths: {} } }')).toThrow(/\/a: A WebSocket mock has no "paths" in a path/);
    expect(() => loadWsMock('paths: { a: {} }')).toThrow(/starts with \//);
  });
});
