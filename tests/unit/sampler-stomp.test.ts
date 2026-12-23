import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { fakeServices, waitFor } from '../helpers.js';
import { setDnsResolverForTests } from '../../packages/core/src/net/policy.js';
import { escapeStompHeader, stompFrame, stompSampler, takeStompFrame } from '../../packages/core/src/samplers/stomp.js';

// ── A small broker. It reads the frames with code of its own (not the client's), and keeps each frame as it came. ──

interface Got {
  command: string;
  /** The header lines as they came, not unescaped. */
  lines: string[];
  headers: Record<string, string>;
  body: Buffer;
  /** The whole frame as text, with its NUL. */
  raw: string;
}
interface BrokerOptions {
  /** Never answer. */
  silent?: boolean;
  /** Close the connection when CONNECT comes. */
  drop?: boolean;
  /** The server header of CONNECTED. */
  server?: string;
  /** The version header of CONNECTED. */
  version?: string;
  /** Messages a subscription to a destination gets. */
  queues?: Record<string, Array<{ body: Buffer | string; headers?: string[]; noLength?: boolean }>>;
  /** Answer a SEND that has a reply-to header. */
  answers?: boolean;
}

const servers: Server[] = [];
const sockets = new Set<Socket>();
afterEach(async () => {
  for (const s of sockets) s.destroy();
  sockets.clear();
  await Promise.all(servers.splice(0).map((s) => new Promise((ok) => s.close(ok))));
});

const unescape = (s: string) => s.replace(/\\(.)/g, (_m, c: string) => ({ n: '\n', r: '\r', c: ':', '\\': '\\' })[c] ?? `?${c}`);

async function broker(o: BrokerOptions = {}): Promise<{ port: number; seen: Got[][]; last: () => Got[] }> {
  const seen: Got[][] = [];
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    const got: Got[] = [];
    seen.push(got);
    let buf = Buffer.alloc(0);
    const subscriptions = new Map<string, string>();
    let n = 0;
    let writes = Promise.resolve();
    const send = (text: string, body: Buffer | string = '') => void (socket.destroyed || socket.write(Buffer.concat([Buffer.from(text), Buffer.from(body), Buffer.from([0])])));
    const message = (subscription: string, destination: string, m: { body: Buffer | string; headers?: string[]; noLength?: boolean }) => {
      n++;
      const body = Buffer.from(m.body);
      const head = `MESSAGE\nsubscription:${subscription}\nmessage-id:m-${n}\ndestination:${destination}\nack:a-${n}\n${(m.headers ?? []).map((h) => `${h}\n`).join('')}${m.noLength ? '' : `content-length:${body.length}\n`}\n`;
      // (heart-beats before it, and the frame in two packets)
      const all = Buffer.concat([Buffer.from(`\n\r\n${head}`), body, Buffer.from([0]), Buffer.from('\n')]);
      const cut = Math.floor(all.length / 2);
      // (one after the other: the second half of a message goes out before the next message begins)
      writes = writes.then(
        () =>
          new Promise<void>((ok) => {
            if (socket.destroyed) return ok();
            socket.write(all.subarray(0, cut));
            setTimeout(() => {
              if (!socket.destroyed) socket.write(all.subarray(cut));
              ok();
            }, 15);
          }),
      );
    };
    const handle = (f: Got) => {
      got.push(f);
      const receipt = () => void (f.headers.receipt && send(`RECEIPT\nreceipt-id:${f.headers.receipt}\n\n`));
      if (f.command === 'CONNECT') {
        if (o.drop) return socket.destroy();
        if (f.headers.passcode?.startsWith('wrong'))
          return send(`ERROR\nmessage:Bad CONNECT\ncontent-type:text/plain\n\n`, `User ${f.headers.login} with passcode ${f.headers.passcode} is not known\n`);
        return send(`CONNECTED\nversion:${o.version ?? '1.2'}\nserver:${o.server ?? 'FakeMQ/1.0'}\nheart-beat:0,0\nsession:s-1\n\n`);
      }
      if (f.command === 'SUBSCRIBE') {
        subscriptions.set(f.headers.destination!, f.headers.id!);
        receipt();
        for (const m of o.queues?.[f.headers.destination!] ?? []) message(f.headers.id!, f.headers.destination!, m);
        return;
      }
      if (f.command === 'SEND') {
        if (f.headers.destination === '/queue/denied') return send(`ERROR\nmessage:not allowed\\c /queue/denied\nreceipt-id:${f.headers.receipt ?? ''}\n\n`, 'The user may not write to /queue/denied');
        receipt();
        const replyTo = f.headers['reply-to'];
        if (o.answers && replyTo) {
          // RabbitMQ sends the answer of a temporary queue without a subscription of the client: its name is the subscription
          const sub = subscriptions.get(replyTo) ?? (o.server?.startsWith('RabbitMQ') ? replyTo : undefined);
          if (sub)
            message(sub, replyTo, {
              body: JSON.stringify({ price: 9.5, asked: JSON.parse(f.body.toString()) as unknown }),
              headers: ['content-type:application/json', `correlation-id:${f.headers['correlation-id'] ?? ''}`],
            });
        }
        return;
      }
      if (f.command === 'DISCONNECT') {
        receipt();
        return void socket.end();
      }
    };
    socket.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (o.silent) return;
      for (;;) {
        while (buf.length && (buf[0] === 10 || buf[0] === 13)) buf = buf.subarray(1);
        const headEnd = buf.indexOf('\n\n');
        if (headEnd < 0) return;
        const [command, ...lines] = buf.subarray(0, headEnd).toString().split('\n') as [string, ...string[]];
        const headers: Record<string, string> = {};
        for (const line of lines) {
          const at = line.indexOf(':');
          const [k, v] = command === 'CONNECT' ? [line.slice(0, at), line.slice(at + 1)] : [unescape(line.slice(0, at)), unescape(line.slice(at + 1))];
          if (!(k in headers)) headers[k] = v;
        }
        const start = headEnd + 2;
        const end = headers['content-length'] !== undefined ? start + Number(headers['content-length']) : buf.indexOf(0, start);
        if (end < 0 || buf.length < end + 1) return;
        if (buf[end] !== 0) throw new Error('a frame of the client does not end with a NUL where its content-length says');
        const frame: Got = { command, lines, headers, body: Buffer.from(buf.subarray(start, end)), raw: buf.subarray(0, end + 1).toString() };
        buf = buf.subarray(end + 1);
        handle(frame);
      }
    });
  });
  servers.push(server);
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  return { port: (server.address() as AddressInfo).port, seen, last: () => seen[seen.length - 1]! };
}

const span = { child: () => ({ setAttributes: () => undefined, end: () => undefined, fail: () => undefined }) };
const WHERE = 'in the step "t"';

async function run(step: Record<string, unknown>, vars: Record<string, string> = {}, signal: AbortSignal = new AbortController().signal) {
  const svc = fakeServices({ timeoutMs: 4000, vars });
  const { timeoutMs, ...raw } = step;
  const test = { name: 't', type: 'stomp', ...(timeoutMs ? { timeoutMs } : {}), ...stompSampler.read(raw, WHERE) };
  return stompSampler.run(test as never, svc.vars, svc, span as never, signal);
}
const commands = (g: Got[]) => g.map((f) => f.command);

describe('the stomp step as written', () => {
  const read = (raw: Record<string, unknown>) => stompSampler.read(raw, WHERE);
  it('needs a url and one thing to do', () => {
    expect(() => read({ send: { destination: '/queue/a' } })).toThrow(/needs url: stomp:\/\/.* in the step "t"$/);
    expect(() => read({ url: 'tcp://x:1', send: { destination: '/queue/a' } })).toThrow(/stomp:\/\/user:password@host:61613/);
    expect(() => read({ url: 'stmp://u:hunter22@x', send: { destination: '/queue/a' } })).toThrow(expect.objectContaining({ message: expect.not.stringContaining('hunter22') }));
    expect(() => read({ url: 'stomp://x' })).toThrow(/needs send:, subscribe: or request:/);
    expect(() => read({ url: 'stomp://x', send: { destination: '/queue/a' }, subscribe: { destination: '/queue/a' } })).toThrow(/one thing: send, subscribe or request, not send and subscribe/);
    expect(() => read({ url: '{{STOMP_URL}}', subscribe: '/queue/a' })).not.toThrow();
  });
  it('names the keys it does not have and the values it cannot take', () => {
    expect(() => read({ url: 'stomp://x', send: { body: 'x' } })).toThrow(/send: needs destination/);
    expect(() => read({ url: 'stomp://x', send: { destination: '/queue/a', boddy: 1 } })).toThrow(/send: has .*not boddy/);
    expect(() => read({ url: 'stomp://x', send: { destination: '/queue/a', headers: 'a' } })).toThrow(/send\.headers is a map/);
    expect(() => read({ url: 'stomp://x', subscribe: { destination: '/queue/a', messages: 0 } })).toThrow(/subscribe\.messages is how many/);
    expect(() => read({ url: 'stomp://x', subscribe: { destination: '/queue/a', forMs: 'soon' } })).toThrow(/subscribe\.forMs/);
    expect(() => read({ url: 'stomp://x', subscribe: { destination: '/queue/a', ack: 'never' } })).toThrow(/ack is auto or client, not "never"/);
    expect(() => read({ url: 'stomp://x', request: { body: 'x' } })).toThrow(/request: needs destination/);
  });
  it('keeps the step in one shape', () => {
    expect(read({ url: ' stomps://x ', login: 'u', passcode: 'p', vhost: '/', subscribe: '/topic/a' })).toEqual({
      url: 'stomps://x',
      username: 'u',
      password: 'p',
      host: '/',
      subscribe: { destination: '/topic/a' },
    });
    expect(read({ url: 'stomp://x', send: { destination: '/queue/a', body: { a: 1 }, receipt: false, contentLength: 'false' } })).toEqual({
      url: 'stomp://x',
      send: { destination: '/queue/a', body: { a: 1 }, receipt: false, contentLength: false },
    });
  });
  it('jms is the same step; it says what it changes and where it sends', () => {
    expect(stompSampler.aliases).toEqual(['jms']);
    const t = (more: Record<string, unknown>) => ({ name: 't', type: 'stomp', url: 'stomps://u:p@mq.example', ...more }) as never;
    expect(stompSampler.production(t({ send: { destination: '/queue/a' } }))).toEqual({ action: 'STOMP message sent by "t"', changesData: true });
    expect(stompSampler.production(t({ request: { destination: '/queue/a' } })).changesData).toBe(true);
    // reading from a queue takes its messages; listening to a topic does not
    expect(stompSampler.production(t({ subscribe: { destination: '/queue/a' } })).changesData).toBe(true);
    expect(stompSampler.production(t({ subscribe: { destination: '/topic/a' } })).changesData).toBe(false);
    expect(stompSampler.targets(t({}), (x) => x)).toEqual(['http://mq.example:61614']);
    expect(stompSampler.targets({ name: 't', type: 'stomp', url: '{{u}}' } as never, () => 'stomp://[::1]')).toEqual(['http://[::1]:61613']);
    expect(stompSampler.targets({ name: 't', type: 'stomp', url: 'nonsense' } as never, (x) => x)).toEqual([]);
  });
});

describe('the frames of STOMP 1.2', () => {
  it('writes a frame byte for byte, with the headers escaped (not those of CONNECT)', () => {
    expect(
      stompFrame(
        'SEND',
        [
          ['destination', '/queue/a'],
          ['note', 'a:b\nc\\d\re'],
        ],
        Buffer.from('hi'),
      ).toString(),
    ).toBe('SEND\ndestination:/queue/a\nnote:a\\cb\\nc\\\\d\\re\n\nhi\0');
    expect(stompFrame('CONNECT', [['passcode', 'a:b\\c']]).toString()).toBe('CONNECT\npasscode:a:b\\c\n\n\0');
    expect(stompFrame('DISCONNECT', []).toString()).toBe('DISCONNECT\n\n\0');
    expect(escapeStompHeader('plain')).toBe('plain');
  });
  it('reads frames: heart-beats between them, a body by its length, a part that is still to come', () => {
    const one = Buffer.from('\n\r\nMESSAGE\r\ndestination:/queue/a\r\nnote:a\\cb\\nc\\\\d\ncontent-length:3\nnote:second\n\na\0b\0\nRECEIPT\nreceipt-id:r\n\n\0');
    const first = takeStompFrame(one)!;
    expect(first.frame).toEqual({ command: 'MESSAGE', headers: { destination: '/queue/a', note: 'a:b\nc\\d', 'content-length': '3' }, body: Buffer.from('a\0b') });
    const rest = one.subarray(first.length);
    expect(takeStompFrame(rest)!.frame).toMatchObject({ command: 'RECEIPT', headers: { 'receipt-id': 'r' } });
    // only heart-beats
    expect(takeStompFrame(Buffer.from('\n\n'))).toEqual({ length: 2 });
    expect(takeStompFrame(Buffer.alloc(0))).toBeUndefined();
    // every cut of a frame is "not yet"
    const whole = Buffer.from('MESSAGE\ncontent-length:2\n\nhi\0');
    for (let i = 1; i < whole.length; i++) expect(takeStompFrame(whole.subarray(0, i))).toBeUndefined();
    expect(takeStompFrame(Buffer.from('MESSAGE\n\nto the NUL\0more'))).toMatchObject({ frame: { body: Buffer.from('to the NUL') }, length: 20 });
    // CONNECTED is read as it is (a 1.0 broker does not escape)
    expect(takeStompFrame(Buffer.from('CONNECTED\nserver:a\\b\n\n\0'))!.frame!.headers).toEqual({ server: 'a\\b' });
    expect(() => takeStompFrame(Buffer.from('HTTP/1.1 400 Bad Request\r\n\r\n\0'))).toThrow(/is this a STOMP port/);
    expect(() => takeStompFrame(Buffer.from('MESSAGE\nx:a\\tb\n\n\0'))).toThrow(/escape \\t/);
    expect(() => takeStompFrame(Buffer.from('MESSAGE\ncontent-length:1\n\nab\0'))).toThrow(/content-length/);
  });
});

describe('stomp steps against a broker', () => {
  it('sends a message and waits for the receipt: CONNECT, SEND and DISCONNECT are what the protocol asks', async () => {
    const b = await broker();
    const r = await run(
      {
        url: `stomp://{{user}}:{{pass}}@127.0.0.1:${b.port}`,
        host: '/',
        send: { destination: '/queue/orders', body: { id: '{{id}}', note: 'héllo' }, headers: { persistent: true, priority: 4, note: 'a:b\nc', destination: '/queue/other', 'content-length': 1 } },
      },
      { user: 'app', pass: 'secret-pw', id: '7' },
    );
    const got = b.last();
    expect(commands(got)).toEqual(['CONNECT', 'SEND', 'DISCONNECT']);
    expect(got[0]!.raw).toBe('CONNECT\naccept-version:1.1,1.2\nhost:/\nlogin:app\npasscode:secret-pw\nheart-beat:0,0\n\n\0');
    const body = JSON.stringify({ id: '7', note: 'héllo' });
    // (what the step itself says cannot be set as a header: the destination, the length)
    expect(got[1]!.lines).toEqual([
      'destination:/queue/orders',
      'content-type:application/json',
      'persistent:true',
      'priority:4',
      'note:a\\cb\\nc',
      `content-length:${Buffer.byteLength(body)}`,
      'receipt:send-1',
    ]);
    expect(got[1]!.body.toString()).toBe(body);
    expect(got[2]!.raw).toBe('DISCONNECT\nreceipt:bye\n\n\0');
    expect(r.ctx.status).toBe(200);
    expect(r.ctx.body).toEqual({ sent: true, receipt: true });
    expect(r.metadata).toMatchObject({ broker: `stomp://127.0.0.1:${b.port}`, operation: 'send', version: '1.2', server: 'FakeMQ/1.0' });
    expect(r.input).toContain('send to /queue/orders');
    // the password is in nothing that is kept
    expect(JSON.stringify(r)).not.toContain('secret-pw');
  });

  it('sends without a receipt, without content-length, and without a login', async () => {
    const b = await broker();
    const r = await run({ url: `stomp://127.0.0.1:${b.port}`, send: { destination: '/topic/news', body: 'plain', contentType: 'text/x-note', receipt: false, contentLength: false } });
    await waitFor(() => b.last().length === 3, 5000, 'the DISCONNECT');
    const got = b.last();
    // the host header is the host of the url when the step names none
    expect(got[0]!.lines).toEqual(['accept-version:1.1,1.2', 'host:127.0.0.1', 'heart-beat:0,0']);
    expect(got[1]!.raw).toBe('SEND\ndestination:/topic/news\ncontent-type:text/x-note\n\nplain\0');
    expect(r.ctx.body).toEqual({ sent: true });
    await expect(run({ url: `stomp://127.0.0.1:${b.port}`, send: { destination: '/queue/a', body: 'a\0b', contentLength: false } })).rejects.toMatchObject({
      kind: 'ConfigurationError',
      message: expect.stringMatching(/NUL byte/),
    });
  });

  it('subscribes, reads messages and acknowledges them', async () => {
    const b = await broker({
      queues: {
        '/queue/orders': [
          { body: '{"id":7}', headers: ['content-type:application/json', 'note:a\\cb\\nc'] },
          { body: Buffer.from('a\0b'), headers: ['content-type:application/octet-stream'] },
          { body: 'a third' },
        ],
      },
    });
    const r = await run({
      url: `stomp://127.0.0.1:${b.port}`,
      subscribe: { destination: '/queue/orders', messages: 2, ack: 'client', selector: "type = 'order'", headers: { 'activemq.prefetchSize': 2, id: 'mine' } },
    });
    await waitFor(() => b.last().length === 6, 5000, 'the DISCONNECT');
    const got = b.last();
    expect(commands(got)).toEqual(['CONNECT', 'SUBSCRIBE', 'ACK', 'ACK', 'UNSUBSCRIBE', 'DISCONNECT']);
    expect(got[1]!.lines).toEqual(['id:sub-0', 'destination:/queue/orders', 'ack:client', "selector:type = 'order'", 'activemq.prefetchSize:2', 'prefetch-count:2']);
    expect(got[2]!.raw).toBe('ACK\nid:a-1\n\n\0');
    expect(got[3]!.raw).toBe('ACK\nid:a-2\n\n\0');
    expect(got[4]!.raw).toBe('UNSUBSCRIBE\nid:sub-0\n\n\0');
    expect(r.ctx.status).toBe(200);
    expect(r.ctx.body).toEqual({
      messages: [
        {
          destination: '/queue/orders',
          body: '{"id":7}',
          json: { id: 7 },
          headers: { subscription: 'sub-0', 'message-id': 'm-1', destination: '/queue/orders', ack: 'a-1', 'content-type': 'application/json', note: 'a:b\nc', 'content-length': '8' },
        },
        {
          destination: '/queue/orders',
          body: 'a\0b',
          headers: { subscription: 'sub-0', 'message-id': 'm-2', destination: '/queue/orders', ack: 'a-2', 'content-type': 'application/octet-stream', 'content-length': '3' },
        },
      ],
    });
    expect(r.metadata).toMatchObject({ operation: 'subscribe', messages: 2 });
  });

  it('with ack: auto nothing is acknowledged; a 1.1 broker is acknowledged by message-id', async () => {
    const b = await broker({ queues: { '/topic/news': [{ body: 'no length', noLength: true }] } });
    const r = await run({ url: `stomp://127.0.0.1:${b.port}`, subscribe: '/topic/news' });
    await waitFor(() => b.last().length === 4, 5000, 'the DISCONNECT');
    expect(commands(b.last())).toEqual(['CONNECT', 'SUBSCRIBE', 'UNSUBSCRIBE', 'DISCONNECT']);
    expect(b.last()[1]!.lines).toEqual(['id:sub-0', 'destination:/topic/news', 'ack:auto']);
    expect((r.ctx.body as { messages: Array<{ body: string }> }).messages.map((m) => m.body)).toEqual(['no length']);
    const old = await broker({ version: '1.1', queues: { '/queue/a': [{ body: 'x' }] } });
    await run({ url: `stomp://127.0.0.1:${old.port}`, subscribe: { destination: '/queue/a', ack: 'client-individual' } });
    expect(old.last().find((f) => f.command === 'ACK')!.raw).toBe('ACK\nsubscription:sub-0\nmessage-id:m-1\n\n\0');
  });

  it('takes what came within forMs; without it a message that does not come is a timeout', async () => {
    const b = await broker({ queues: { '/queue/one': [{ body: 'one' }] } });
    const r = await run({ url: `stomp://127.0.0.1:${b.port}`, subscribe: { destination: '/queue/one', messages: 3, forMs: 300 } });
    expect((r.ctx.body as { messages: unknown[] }).messages).toHaveLength(1);
    const none = await run({ url: `stomp://127.0.0.1:${b.port}`, subscribe: { destination: '/queue/empty', forMs: 100 } });
    expect(none.ctx.body).toEqual({ messages: [] });
    await expect(run({ url: `stomp://127.0.0.1:${b.port}`, subscribe: { destination: '/queue/empty' }, timeoutMs: 400 })).rejects.toMatchObject({
      kind: 'TimeoutError',
      message: expect.stringMatching(/did not send a message on \/queue\/empty within 400 ms/),
    });
  });

  it('asks and waits for the answer on a temporary queue of its own', async () => {
    const b = await broker({ answers: true });
    const r = await run({ url: `stomp://127.0.0.1:${b.port}`, request: { destination: '/queue/prices', body: { article: 12 }, headers: { 'correlation-id': 'c-1' } } });
    await waitFor(() => b.last().length === 5, 5000, 'the DISCONNECT');
    const got = b.last();
    // the subscription is there (its receipt came) before the request goes out
    expect(commands(got)).toEqual(['CONNECT', 'SUBSCRIBE', 'SEND', 'UNSUBSCRIBE', 'DISCONNECT']);
    const replyTo = got[1]!.headers.destination!;
    expect(replyTo).toMatch(/^\/temp-queue\/testpion-[0-9a-f]{12}$/);
    expect(got[1]!.lines).toEqual(['id:sub-0', `destination:${replyTo}`, 'ack:auto', 'receipt:sub-0']);
    expect(got[2]!.lines).toEqual(['destination:/queue/prices', 'content-type:application/json', 'correlation-id:c-1', `reply-to:${replyTo}`, 'content-length:14', 'receipt:send-1']);
    expect(r.ctx.body).toMatchObject({
      sent: true,
      receipt: true,
      reply: { destination: replyTo, json: { price: 9.5, asked: { article: 12 } }, headers: { 'correlation-id': 'c-1', 'content-type': 'application/json' } },
    });
    expect(r.input).toContain(`answer on ${replyTo}`);
    // a reply queue of the step's own choosing
    const own = await run({ url: `stomp://127.0.0.1:${b.port}`, request: { destination: '/queue/prices', body: '{"article":1}', replyTo: '/queue/answers' } });
    expect(b.last()[1]!.headers.destination).toBe('/queue/answers');
    expect(b.last()[2]!.headers).toMatchObject({ 'reply-to': '/queue/answers', 'content-type': 'text/plain' });
    expect(own.ctx.body).toMatchObject({ reply: { json: { price: 9.5 } } });
  });

  it('RabbitMQ: the temporary queue is not subscribed to (the broker does that itself)', async () => {
    const b = await broker({ answers: true, server: 'RabbitMQ/3.13.0' });
    const r = await run({ url: `stomp://127.0.0.1:${b.port}`, request: { destination: '/queue/prices', body: { article: 12 } } });
    await waitFor(() => b.last().length === 3, 5000, 'the DISCONNECT');
    expect(commands(b.last())).toEqual(['CONNECT', 'SEND', 'DISCONNECT']);
    expect(r.ctx.body).toMatchObject({ reply: { json: { price: 9.5 } } });
    // an answer that does not come
    const quiet = await broker({ server: 'RabbitMQ/3.13.0' });
    await expect(run({ url: `stomp://127.0.0.1:${quiet.port}`, request: { destination: '/queue/prices', body: 'x' }, timeoutMs: 400 })).rejects.toMatchObject({
      kind: 'TimeoutError',
      message: expect.stringMatching(/did not send the answer on \/temp-queue\/testpion-/),
    });
  });

  it("an ERROR frame is a failed step with the broker's message, without the password in it", async () => {
    const b = await broker();
    const r = await run({ url: `stomp://127.0.0.1:${b.port}`, send: { destination: '/queue/denied', body: 'x' } });
    expect(r.ctx.status).toBe(500);
    expect(r.ctx.body).toEqual({ error: { message: 'not allowed: /queue/denied', body: 'The user may not write to /queue/denied' } });
    expect(r.checks).toEqual([expect.objectContaining({ passed: false, message: expect.stringMatching(/ERROR frame: not allowed: \/queue\/denied \(The user may not write/) })]);
    const login = await run({ url: `stomp://app@127.0.0.1:${b.port}`, password: '{{pw}}', subscribe: '/queue/a' }, { pw: 'wrong/p@ss' });
    expect(b.last()[0]!.headers).toMatchObject({ login: 'app', passcode: 'wrong/p@ss' });
    expect(login.ctx.status).toBe(500);
    expect(login.checks?.[0]?.message).toMatch(/Bad CONNECT/);
    expect(JSON.stringify(login)).toContain('User app with passcode');
    expect(JSON.stringify(login)).not.toContain('wrong/p@ss');
  });

  it('says what went wrong when the other side is silent or gone', async () => {
    const silent = await broker({ silent: true });
    await expect(run({ url: `stomp://u:secret-pw@127.0.0.1:${silent.port}`, subscribe: '/queue/a', timeoutMs: 300 })).rejects.toMatchObject({
      kind: 'TimeoutError',
      message: expect.stringMatching(/did not send CONNECTED within 300 ms/),
    });
    const drop = await broker({ drop: true });
    await expect(run({ url: `stomp://u:secret-pw@127.0.0.1:${drop.port}`, subscribe: '/queue/a' })).rejects.toMatchObject({
      kind: 'NetworkError',
      message: expect.stringMatching(/closed the connection while the step waited for CONNECTED/),
    });
    const gone = await broker();
    const port = gone.port;
    await new Promise((ok) => servers.pop()!.close(ok));
    const err = await run({ url: `stomp://u:secret-pw@127.0.0.1:${port}`, subscribe: '/queue/a' }).catch((e: Error) => e);
    expect(err).toMatchObject({ kind: 'NetworkError' });
    expect((err as Error).message).not.toContain('secret-pw');
    await expect(run({ url: '{{u}}', subscribe: '/queue/a' }, { u: 'amqp://x' })).rejects.toMatchObject({
      kind: 'ConfigurationError',
      message: expect.stringMatching(/must begin with stomp:\/\/ or stomps:\/\//),
    });
  });

  it('on a queue only the messages the step gives are acknowledged: what the broker sent along stays', async () => {
    const b = await broker({ queues: { '/queue/many': [{ body: 'one' }, { body: 'two' }, { body: 'three' }] } });
    const r = await run({ url: `stomp://127.0.0.1:${b.port}`, subscribe: { destination: '/queue/many', messages: 1 } });
    await waitFor(() => commands(b.last()).includes('DISCONNECT'), 5000, 'the DISCONNECT');
    const got = b.last();
    // (the broker's own auto would have taken all three off the queue)
    expect(got[1]!.lines).toEqual(['id:sub-0', 'destination:/queue/many', 'ack:client-individual', 'prefetch-count:1', 'activemq.prefetchSize:1']);
    expect(got.filter((f) => f.command === 'ACK').map((f) => f.raw)).toEqual(['ACK\nid:a-1\n\n\0']);
    expect((r.ctx.body as { messages: Array<{ body: string }> }).messages.map((m) => m.body)).toEqual(['one']);
    // a 1.0 broker has no client-individual: client, acknowledged by message-id
    const old = await broker({ version: '1.0', queues: { '/queue/many': [{ body: 'one' }, { body: 'two' }] } });
    await run({ url: `stomp://127.0.0.1:${old.port}`, subscribe: '/queue/many' });
    await waitFor(() => commands(old.last()).includes('DISCONNECT'), 5000, 'the DISCONNECT');
    expect(old.last()[1]!.lines).toEqual(['id:sub-0', 'destination:/queue/many', 'ack:client', 'prefetch-count:1', 'activemq.prefetchSize:1']);
    expect(old.last().filter((f) => f.command === 'ACK').map((f) => f.raw)).toEqual(['ACK\nsubscription:sub-0\nmessage-id:m-1\n\n\0']);
  });

  it('a SEND without a receipt that the broker refuses is a failed step too', async () => {
    const b = await broker();
    const r = await run({ url: `stomp://127.0.0.1:${b.port}`, send: { destination: '/queue/denied', body: 'x', receipt: false } });
    expect(r.ctx.status).toBe(500);
    expect(r.ctx.body).toEqual({ error: { message: 'not allowed: /queue/denied', body: 'The user may not write to /queue/denied' } });
    const fine = await run({ url: `stomp://127.0.0.1:${b.port}`, send: { destination: '/queue/a', body: 'x', receipt: false } });
    expect(fine.ctx.body).toEqual({ sent: true });
  });

  it('refuses a line break in what CONNECT says and a NUL in any header, without repeating the value', async () => {
    expect(() => stompFrame('CONNECT', [['host', 'a\nlogin:admin']])).toThrow(/The host of the connection has a line break in it/);
    expect(() => stompFrame('SEND', [['destination', '/queue/a\0SEND\ndestination:/queue/b\n\n']])).toThrow(/The destination header of the SEND frame has a NUL byte in it/);
    // (a line break in another frame is escaped, as before)
    expect(stompFrame('SEND', [['note', 'a\nb']]).toString()).toBe('SEND\nnote:a\\nb\n\n\0');
    const b = await broker();
    const err = await run({ url: `stomp://app@127.0.0.1:${b.port}`, password: '{{pw}}', send: { destination: '/queue/a' } }, { pw: 'top-secret\nhost:other' }).catch((e: Error) => e);
    expect(err).toMatchObject({ kind: 'ConfigurationError', message: expect.stringMatching(/The passcode of the connection has a line break in it/) });
    expect((err as Error).message).not.toContain('top-secret');
    expect(b.seen.flat()).toEqual([]);
    const nul = await run({ url: `stomp://127.0.0.1:${b.port}`, send: { destination: '/queue/{{d}}' } }, { d: 'a\0b' }).catch((e: Error) => e);
    expect(nul).toMatchObject({ kind: 'ConfigurationError', message: expect.stringMatching(/destination header of the SEND frame has a NUL byte/) });
    expect(commands(b.last())).not.toContain('SEND');
  });

  it('keeps a header of the broker whatever its name, and does not repeat a password with a / in a url that cannot be read', async () => {
    const got = takeStompFrame(Buffer.from('MESSAGE\nconstructor:c\n__proto__:p\ntoString:t\ndestination:/queue/a\n\nbody\0'));
    expect(Object.entries(got!.frame!.headers)).toEqual([
      ['constructor', 'c'],
      ['__proto__', 'p'],
      ['toString', 't'],
      ['destination', '/queue/a'],
    ]);
    const err = await run({ url: '{{u}}', subscribe: '/queue/a' }, { u: 'stomp://app:Zm9v/YmFy@mq.example:61613' }).catch((e: Error) => e);
    expect(err).toMatchObject({ kind: 'ConfigurationError', message: expect.stringMatching(/is not stomp:\/\/user:password@host:61613: stomp:\/\/mq\.example:61613/) });
    expect((err as Error).message).not.toMatch(/Zm9v|YmFy/);
  });

  it('a forMs that is not shorter than the time limit of the step is refused before anything is sent', async () => {
    const b = await broker();
    await expect(run({ url: `stomp://127.0.0.1:${b.port}`, subscribe: { destination: '/queue/a', forMs: 400 }, timeoutMs: 400 })).rejects.toMatchObject({
      kind: 'ConfigurationError',
      message: 'subscribe.forMs of "t" is 400 ms, but the step may take 400 ms at most: raise timeoutMs above forMs',
    });
    expect(b.seen).toHaveLength(0);
  });

  it('stops when the run is cancelled', async () => {
    const b = await broker();
    const c = new AbortController();
    const p = run({ url: `stomp://127.0.0.1:${b.port}`, subscribe: '/queue/empty' }, {}, c.signal);
    setTimeout(() => c.abort(), 150);
    await expect(p).rejects.toMatchObject({ kind: 'CancelledError' });
  });
});

describe('the connection of a stomp step', () => {
  it('looks its host up through the network policy (the answer the policy checked is the one it connects to)', async () => {
    const asked: string[] = [];
    setDnsResolverForTests((host, options, cb) => {
      asked.push(host);
      if ((options as { all?: boolean }).all) cb(null, [{ address: '127.0.0.1', family: 4 }] as never);
      else cb(null, '127.0.0.1', 4);
    });
    try {
      const b = await broker();
      const r = await run({ url: `stomp://mq.internal.test:${b.port}`, send: { destination: '/queue/a', body: 'x' } });
      expect(asked).toContain('mq.internal.test');
      expect(r.ctx.body).toEqual({ sent: true, receipt: true });
    } finally {
      setDnsResolverForTests();
    }
  });
});
