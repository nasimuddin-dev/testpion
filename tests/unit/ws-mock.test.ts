// A WebSocket mock: the other side of a conversation from a short definition, on localhost.
import { createHash, randomBytes } from 'node:crypto';
import { connect as netConnect, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { fillWsReply, loadWsMock, matchWsRule, startWsMockServer, type WsMockServer } from '../../packages/core/src/index.js';

const CHAT = `
name: Chat
onConnect:
  - '{"type":"welcome"}'
rules:
  - when: { json: { type: subscribe } }
    reply: '{"type":"subscribed","channel":"{{json.channel}}"}'
  - when: { matches: '^ping (\\d+)$' }
    reply: [pong, 'you said: {{message}}']
  - when: { contains: bye }
    reply: goodbye
    close: { code: 4000, reason: done }
  - when: { equals: slow }
    reply: late
    delayMs: 120
echo: true
`;

let mock: WsMockServer | undefined;
const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const s of sockets.splice(0)) s.terminate();
  await mock?.close();
  mock = undefined;
});

/** A client that keeps what it receives; `next(n)` waits until n messages came. */
async function connect(url: string, opts?: { headers?: Record<string, string>; protocol?: string }) {
  const ws = new WebSocket(url, opts?.protocol, { headers: opts?.headers });
  sockets.push(ws);
  const got: string[] = [];
  let closed: { code: number; reason: string } | undefined;
  ws.on('message', (d) => got.push(d.toString()));
  ws.on('close', (code, reason) => (closed = { code, reason: reason.toString() }));
  await new Promise<void>((ok, fail) => (ws.once('open', () => ok()), ws.once('error', fail)));
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 300 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
  };
  return { ws, got, next: async (n: number) => (await until(() => got.length >= n), got), closed: async () => (await until(() => !!closed), closed) };
}

describe('the definition', () => {
  it('reads YAML or JSON, a message written as an object is sent as JSON', () => {
    const d = loadWsMock(CHAT);
    expect([d.name, d.onConnect, d.rules!.length, d.echo]).toEqual(['Chat', ['{"type":"welcome"}'], 4, true]);
    expect(d.rules![1]!.reply).toEqual(['pong', 'you said: {{message}}']);
    const j = loadWsMock('{"onConnect":[{"type":"hello"}],"rules":[{"reply":{"ok":true}}],"every":{"ms":1000,"send":{"tick":1}}}');
    expect([j.onConnect, j.rules![0]!.reply, j.every]).toEqual([['{"type":"hello"}'], ['{"ok":true}'], { ms: 1000, send: '{"tick":1}' }]);
  });

  it('says what is wrong', () => {
    expect(() => loadWsMock('- a')).toThrow(/A WebSocket mock is an object/);
    expect(() => loadWsMock('routes: []')).toThrow(/has no "routes": its fields are name, onConnect, rules, every, echo, paths, origins/);
    expect(() => loadWsMock('rules: [{ when: { startsWith: a }, reply: b }]')).toThrow(/Rule 1: `when` is one of \{ equals \}, \{ contains \}, \{ matches \}, \{ json \}, not "startsWith"/);
    expect(() => loadWsMock('rules: [{ when: { contains: a } }]')).toThrow(/Rule 1 does nothing/);
    expect(() => loadWsMock('rules: [{ when: { matches: "(a+)+$" }, reply: b }]')).toThrow(/Rule 1: the pattern is refused/);
    expect(() => loadWsMock('every: { ms: 5, send: x }')).toThrow(/`every` is \{ ms, send \}/);
    // nothing to push: `send:` left empty (null), or an empty list
    expect(() => loadWsMock('every:\n  ms: 1000\n  send:\n')).toThrow(/`every` is \{ ms, send \}/);
    expect(() => loadWsMock('every: { ms: 1000, send: [] }')).toThrow(/`every` is \{ ms, send \}/);
    expect(() => loadWsMock('origins: https://app.example')).toThrow(/`origins` is a list of the pages that may connect/);
    expect(() => loadWsMock('rules: [{ reply: a, delayMs: -4 }]')).toThrow(/`delayMs` is 0 to 60000/);
  });

  it('the first rule that matches answers; a reply takes the message and its fields', () => {
    const rules = loadWsMock(CHAT).rules!;
    expect(matchWsRule(rules, '{"type":"subscribe","channel":"pets","extra":1}')).toBe(0);
    expect(matchWsRule(rules, '{"type":"unsubscribe"}')).toBe(-1);
    expect(matchWsRule(rules, 'ping 42')).toBe(1);
    expect(matchWsRule(rules, 'good bye')).toBe(2);
    expect(matchWsRule(rules, ' slow ')).toBe(3);
    expect(matchWsRule([{ reply: 'any' }], 'whatever')).toBe(0);
    expect(fillWsReply('{{message}} / {{json.a.b}} / {{json.missing}} / {{other}}', '{"a":{"b":7}}')).toBe('{"a":{"b":7}} / 7 /  / {{other}}');
    expect(fillWsReply('{{json.a}}', '{"a":{"b":7}}')).toBe('{"b":7}');
    expect(fillWsReply('id {{$guid}}', '')).toMatch(/^id [0-9a-f-]{36}$/);
  });
});

describe('a running mock', () => {
  it('greets, answers by rule, echoes the rest, and closes when a rule says so', async () => {
    const events: string[] = [];
    mock = await startWsMockServer(loadWsMock(CHAT), { onEvent: (e) => events.push(e.kind + (e.rule !== undefined ? ` rule ${e.rule + 1}` : '') + (e.code ? ` ${e.code}` : '')) });
    expect(mock.url).toMatch(/^ws:\/\/127\.0\.0\.1:\d+$/);
    const c = await connect(`${mock.url}/chat`);
    expect(await c.next(1)).toEqual(['{"type":"welcome"}']);
    expect(mock.clients()).toBe(1);
    c.ws.send('{"type":"subscribe","channel":"pets"}');
    c.ws.send('ping 42');
    c.ws.send('anything else');
    expect(await c.next(5)).toEqual(['{"type":"welcome"}', '{"type":"subscribed","channel":"pets"}', 'pong', 'you said: ping 42', 'anything else']);
    c.ws.send('bye now');
    expect(await c.closed()).toEqual({ code: 4000, reason: 'done' });
    expect(c.got[5]).toBe('goodbye');
    expect(mock.clients()).toBe(0);
    expect(events).toEqual(['open', 'reply', 'message', 'reply rule 1', 'message', 'reply rule 2', 'reply rule 2', 'message', 'reply', 'message', 'reply rule 3', 'close 4000']);
  });

  it('a delayed reply, a long message in one piece, a push to every client', async () => {
    mock = await startWsMockServer(loadWsMock(CHAT));
    const a = await connect(mock.url);
    const b = await connect(mock.url);
    await a.next(1);
    await b.next(1);
    const t0 = Date.now();
    a.ws.send('slow');
    expect((await a.next(2))[1]).toBe('late');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(110);
    // (under 64 KB: a larger frame can wait on Windows loopback until other traffic moves it, with any server)
    const big = 'x'.repeat(40_000);
    a.ws.send(big);
    expect((await a.next(3))[2]).toHaveLength(40_000);
    expect(mock.broadcast('{"type":"news"}')).toBe(2);
    expect([(await a.next(4))[3], (await b.next(2))[1]]).toEqual(['{"type":"news"}', '{"type":"news"}']);
  });

  it('every: a message pushed on a timer; the subprotocol asked for is granted; ping is answered', async () => {
    mock = await startWsMockServer(loadWsMock('every: { ms: 50, send: \'{"tick":true}\' }'));
    const c = await connect(mock.url, { protocol: 'graphql-transport-ws' });
    expect(c.ws.protocol).toBe('graphql-transport-ws');
    expect((await c.next(2)).slice(0, 2)).toEqual(['{"tick":true}', '{"tick":true}']);
    const pong = new Promise<string>((ok) => c.ws.once('pong', (d) => ok(d.toString())));
    c.ws.ping('are you there');
    expect(await pong).toBe('are you there');
  });

  it('is a development tool: localhost only, a page on another name is refused, plain HTTP is told what this is', async () => {
    await expect(startWsMockServer({}, { host: '0.0.0.0' })).rejects.toThrow(/only listens on localhost/);
    mock = await startWsMockServer({ echo: true });
    await expect(connect(mock.url, { headers: { host: 'evil.example.com' } })).rejects.toThrow(/421/);
    const r = await fetch(mock.url.replace('ws:', 'http:'));
    expect([r.status, await r.text()]).toEqual([426, 'This is a WebSocket mock: connect with ws://']);
    // stopping closes the clients
    const c = await connect(mock.url);
    await mock.close();
    mock = undefined;
    expect((await c.closed())?.code).toBe(1001);
  });
});

/** A client written by hand: the handshake, then whatever frames a test sends (also wrong ones), and what comes back. */
async function raw(url: string) {
  const u = new URL(url);
  const socket: Socket = netConnect(Number(u.port), u.hostname);
  let buffered = Buffer.alloc(0);
  let closed = false;
  socket.on('data', (d: Buffer) => (buffered = Buffer.concat([buffered, d])));
  socket.on('close', () => (closed = true));
  socket.on('error', () => undefined);
  await new Promise<void>((ok) => socket.once('connect', () => ok()));
  socket.write(`GET / HTTP/1.1\r\nHost: ${u.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
  const until = async (done: () => boolean, ms = 3000) => {
    for (let i = 0; i < ms / 10 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
    return done();
  };
  await until(() => buffered.includes('\r\n\r\n'));
  buffered = buffered.subarray(buffered.indexOf('\r\n\r\n') + 4);
  /** One masked frame. */
  const frame = (opcode: number, payload: Buffer | string, fin = true) => {
    const data = Buffer.from(payload);
    const key = randomBytes(4);
    const head = data.length < 126 ? Buffer.from([(fin ? 0x80 : 0) | opcode, 0x80 | data.length]) : Buffer.from([(fin ? 0x80 : 0) | opcode, 0x80 | 126, data.length >> 8, data.length & 0xff]);
    socket.write(Buffer.concat([head, key, Buffer.from(data.map((x, i) => x ^ key[i & 3]!))]));
  };
  /** The frames received so far (the server never masks, and these tests stay under 126 bytes a frame). */
  const frames = () => {
    const out: Array<{ opcode: number; payload: Buffer }> = [];
    for (let at = 0; at + 2 <= buffered.length; ) {
      const len = buffered[at + 1]! & 0x7f;
      out.push({ opcode: buffered[at]! & 0x0f, payload: buffered.subarray(at + 2, at + 2 + len) });
      at += 2 + len;
    }
    return out;
  };
  return { socket, frame, frames, until, isClosed: () => closed };
}

describe('a client that does not behave', () => {
  const sha = (s: string) => createHash('sha1').update(s).digest('hex');

  it('stopping does not wait for a client that never closes its side; a rule\'s close cuts it too', async () => {
    mock = await startWsMockServer(loadWsMock('rules:\n  - when: { equals: bye }\n    close: true\necho: true'));
    const a = await raw(mock.url);
    const b = await raw(mock.url);
    // b is told to close by a rule and ignores it (a hand-written client answers no close frame)
    b.frame(0x1, 'bye');
    expect(await b.until(() => b.frames().some((f) => f.opcode === 0x8))).toBe(true);
    expect(mock.clients()).toBe(1);
    const t0 = Date.now();
    await mock.close();
    mock = undefined;
    expect(Date.now() - t0).toBeLessThan(1500);
    // a got its close frame (1001) and both connections are gone
    expect(await a.until(() => a.isClosed() && b.isClosed())).toBe(true);
    expect(a.frames().find((f) => f.opcode === 0x8)?.payload.readUInt16BE(0)).toBe(1001);
  });

  it('a binary message comes back as the same bytes in a binary frame; a message in pieces is joined', async () => {
    mock = await startWsMockServer({ echo: true });
    const c = await raw(mock.url);
    const bytes = Buffer.from([0x00, 0xff, 0xfe, 0x80, 0x41]);
    c.frame(0x2, bytes.subarray(0, 2), false);
    c.frame(0x9, 'still there'); // a ping between the pieces is allowed
    c.frame(0x0, bytes.subarray(2));
    c.frame(0x1, 'te', false);
    c.frame(0x0, 'xt');
    expect(await c.until(() => c.frames().length >= 3)).toBe(true);
    const got = c.frames();
    expect(got.map((f) => f.opcode)).toEqual([0xa, 0x2, 0x1]);
    expect(sha(got[1]!.payload.toString('hex'))).toBe(sha(bytes.toString('hex')));
    expect(got[2]!.payload.toString()).toBe('text');
  });

  it('frames out of order end the connection with 1002', async () => {
    mock = await startWsMockServer({ echo: true });
    const code = async (send: (c: Awaited<ReturnType<typeof raw>>) => void) => {
      const c = await raw(mock!.url);
      send(c);
      await c.until(() => c.frames().some((f) => f.opcode === 0x8));
      return c.frames().find((f) => f.opcode === 0x8)?.payload.readUInt16BE(0);
    };
    // a continuation of nothing; a new message inside one that is not finished; a ping in pieces; a ping too long
    expect(await code((c) => c.frame(0x0, 'x'))).toBe(1002);
    expect(await code((c) => (c.frame(0x1, 'a', false), c.frame(0x1, 'b')))).toBe(1002);
    expect(await code((c) => c.frame(0x9, 'x', false))).toBe(1002);
    expect(await code((c) => c.frame(0x9, 'x'.repeat(130)))).toBe(1002);
  });

  it('a page of another site is refused; one served from this computer, or one the definition names, connects', async () => {
    mock = await startWsMockServer(loadWsMock('echo: true\norigins: [https://app.example/]'));
    await expect(connect(mock.url, { headers: { origin: 'https://evil.example' } })).rejects.toThrow(/403/);
    await expect(connect(mock.url, { headers: { origin: 'null' } })).rejects.toThrow(/403/);
    for (const origin of ['http://localhost:5173', 'https://app.example']) expect((await connect(mock.url, { headers: { origin } })).ws.readyState).toBe(WebSocket.OPEN);
    await mock.close();
    mock = await startWsMockServer(loadWsMock('echo: true\norigins: ["*"]'));
    expect((await connect(mock.url, { headers: { origin: 'https://anything.example' } })).ws.readyState).toBe(WebSocket.OPEN);
  });

  it('a push that cannot be made does not end the process', async () => {
    // (a definition built in code, past loadWsMock: the timer must still not throw)
    mock = await startWsMockServer({ every: { ms: 50, send: undefined as unknown as string }, echo: true });
    const c = await connect(mock.url);
    await new Promise((r) => setTimeout(r, 160));
    c.ws.send('still here');
    expect(await c.next(1)).toEqual(['still here']);
  });
});
