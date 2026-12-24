import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { fakeServices } from '../helpers.js';
import { Tracer } from '../../packages/core/src/index.js';
import { natsSampler } from '../../packages/core/src/samplers/nats.js';
import { jsMetadata } from '../../packages/core/src/samplers/nats-jetstream.js';

/*
 * JetStream of the NATS step against a small server written from the NATS documentation (one stream ORDERS on
 * "orders.>"): publish acknowledgements, the API (STREAM.NAMES, CONSUMER.CREATE, MSG.NEXT, DELETE) and acknowledgements.
 */
interface Stored {
  seq: number;
  subject: string;
  data: string;
}
let server: Server;
let port = 0;
const sockets = new Set<Socket>();
let stored: Stored[] = [];
let acked: string[] = [];
let published: string[] = [];
let created: Array<Record<string, any>> = []; // eslint-disable-line @typescript-eslint/no-explicit-any
let jetstream = true;
/** Where each consumer is: the sequence it hands out next. */
let at = new Map<string, number>();

function answer(s: Socket, sid: string, subject: string, payload: string, replyTo = ''): void {
  s.write(`MSG ${subject} ${sid}${replyTo ? ` ${replyTo}` : ''} ${Buffer.byteLength(payload)}\r\n${payload}\r\n`);
}
const status = (s: Socket, sid: string, subject: string, text: string) =>
  s.write(`HMSG ${subject} ${sid} ${`NATS/1.0 ${text}\r\n\r\n`.length} ${`NATS/1.0 ${text}\r\n\r\n`.length}\r\nNATS/1.0 ${text}\r\n\r\n\r\n`);

function onPub(s: Socket, sid: string, subject: string, reply: string, body: string): void {
  published.push(subject);
  if (subject.startsWith('$JS.ACK.')) return void acked.push(`${subject} ${body}`);
  if (!jetstream) return void (reply && status(s, sid, reply, '503'));
  const json = body ? (JSON.parse(body.startsWith('{') ? body : '{}') as Record<string, any>) : {}; // eslint-disable-line @typescript-eslint/no-explicit-any
  if (subject === '$JS.API.STREAM.NAMES') return answer(s, sid, reply, JSON.stringify({ streams: String(json.subject).startsWith('orders') ? ['ORDERS'] : null }));
  if (subject.startsWith('$JS.API.CONSUMER.CREATE.')) {
    if (!subject.endsWith('.ORDERS')) return answer(s, sid, reply, JSON.stringify({ error: { code: 404, err_code: 10059, description: 'stream not found' } }));
    created.push(json);
    const c = json.config;
    const name = `eph${created.length}`;
    at.set(name, c.deliver_policy === 'new' ? stored.length + 1 : c.deliver_policy === 'last' ? stored.length : (c.opt_start_seq ?? 1));
    return answer(s, sid, reply, JSON.stringify({ name, stream_name: 'ORDERS' }));
  }
  if (subject.startsWith('$JS.API.CONSUMER.MSG.NEXT.ORDERS.')) {
    const name = subject.split('.').at(-1)!;
    if (!at.has(name)) return void status(s, sid, reply, '503');
    let left = Number(json.batch);
    const more = () => {
      while (left > 0 && at.get(name)! <= stored.length) {
        const m = stored[at.get(name)! - 1]!;
        at.set(name, m.seq + 1);
        left--;
        answer(s, sid, m.subject, m.data, `$JS.ACK.ORDERS.${name}.1.${m.seq}.${m.seq}.1767225600000000000.${stored.length - m.seq}`);
      }
    };
    more();
    if (left > 0) setTimeout(() => (more(), left > 0 && !s.destroyed && status(s, sid, reply, '408 Request Timeout')), 40);
    return;
  }
  if (subject.startsWith('$JS.API.CONSUMER.DELETE.ORDERS.')) {
    at.delete(subject.split('.').at(-1)!);
    return answer(s, sid, reply, '{"success":true}');
  }
  if (!subject.startsWith('orders.')) return void (reply && status(s, sid, reply, '503'));
  stored.push({ seq: stored.length + 1, subject, data: body });
  if (reply) answer(s, sid, reply, JSON.stringify({ stream: 'ORDERS', seq: stored.length }));
}

beforeAll(async () => {
  server = createServer((s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
    s.on('error', () => undefined);
    s.write('INFO {"server_id":"x","headers":true,"max_payload":1048576}\r\n');
    let buf = '';
    let sid = '1';
    s.on('data', (d) => {
      buf += d.toString('latin1');
      for (;;) {
        const eol = buf.indexOf('\r\n');
        if (eol < 0) return;
        const w = buf.slice(0, eol).split(' ');
        if (w[0] === 'PUB') {
          const size = Number(w.at(-1));
          if (buf.length < eol + 4 + size) return;
          const body = buf.slice(eol + 2, eol + 2 + size);
          buf = buf.slice(eol + 4 + size);
          onPub(s, sid, w[1]!, w.length === 4 ? w[2]! : '', body);
          continue;
        }
        buf = buf.slice(eol + 2);
        if (w[0] === 'PING') s.write('PONG\r\n');
        if (w[0] === 'SUB') sid = w.at(-1)!;
      }
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  for (const s of sockets) s.destroy();
  await new Promise((ok) => server.close(ok));
});
beforeEach(() => {
  stored = [
    { seq: 1, subject: 'orders.new', data: '{"id":1}' },
    { seq: 2, subject: 'orders.new', data: '{"id":2}' },
    { seq: 3, subject: 'orders.paid', data: 'three' },
  ];
  acked = [];
  published = [];
  created = [];
  at = new Map([['billing', 2]]);
  jetstream = true;
});

const read = (raw: Record<string, unknown>) => natsSampler.read(raw, 'in t.yaml');
async function run(raw: Record<string, unknown>, timeoutMs = 3000) {
  const svc = fakeServices({ timeoutMs });
  const test = { name: 'step', type: 'nats', timeoutMs, ...read({ url: `nats://127.0.0.1:${port}`, ...raw }) };
  const r = await natsSampler.run(test as never, svc.vars, svc, new Tracer('t').start('step', 'internal'), new AbortController().signal);
  return { status: r.ctx.status, body: r.ctx.body as Record<string, any>, failed: r.checks?.find((c) => !c.passed)?.message }; // eslint-disable-line @typescript-eslint/no-explicit-any
}

describe('publish with jetstream: true', () => {
  it('waits for the stream and gives its number', async () => {
    expect(await run({ publish: { subject: 'orders.new', data: { id: 4 }, jetstream: true } })).toEqual({ status: 200, body: { published: true, stream: 'ORDERS', seq: 4 }, failed: undefined });
  });
  it('says so when no stream stores the subject', async () => {
    const r = await run({ publish: { subject: 'other.x', data: 'x', jetstream: true } });
    expect(r.status).toBe(503);
    expect(r.failed).toMatch(/No stream stores "other.x"/);
  });
});

describe('consume', () => {
  it('reads from the start with a consumer of its own, acknowledges nothing and removes it', async () => {
    const r = await run({ consume: { stream: 'ORDERS', messages: 2 } });
    expect(r.body).toEqual({
      stream: 'ORDERS',
      messages: [
        { subject: 'orders.new', data: '{"id":1}', json: { id: 1 }, seq: 1, delivered: 1, time: '2026-01-01T00:00:00.000Z', pending: 2 },
        { subject: 'orders.new', data: '{"id":2}', json: { id: 2 }, seq: 2, delivered: 1, time: '2026-01-01T00:00:00.000Z', pending: 1 },
      ],
    });
    expect(created[0]).toMatchObject({ stream_name: 'ORDERS', config: { ack_policy: 'none', deliver_policy: 'all' } });
    expect(created[0]!.config.inactive_threshold).toBeGreaterThan(5_000_000_000);
    expect(acked).toEqual([]);
    expect(published.at(-1)).toBe('$JS.API.CONSUMER.DELETE.ORDERS.eph1');
  });

  it('starts where it is told: last, a sequence, a time; the stream of a subject is looked up', async () => {
    expect((await run({ consume: { stream: 'ORDERS', from: 'last' } })).body.messages.map((m: Stored) => m.seq)).toEqual([3]);
    expect((await run({ consume: { subject: 'orders.>', from: 2 } })).body).toMatchObject({ stream: 'ORDERS', messages: [{ seq: 2 }] });
    expect(created[1]!.config).toMatchObject({ deliver_policy: 'by_start_sequence', opt_start_seq: 2, filter_subject: 'orders.>' });
    await run({ consume: { stream: 'ORDERS', from: '2026-01-01T00:00:00Z' } });
    expect(created[2]!.config).toMatchObject({ deliver_policy: 'by_start_time', opt_start_time: '2026-01-01T00:00:00.000Z' });
  });

  it('waits for a message that comes later, over several pulls', async () => {
    setTimeout(() => stored.push({ seq: 4, subject: 'orders.new', data: 'late' }), 300);
    expect((await run({ consume: { stream: 'ORDERS', from: 'new' } })).body.messages).toMatchObject([{ data: 'late', seq: 4 }]);
  });

  it('forMs: what came by then, and a failed check when it is fewer than asked', async () => {
    expect((await run({ consume: { stream: 'ORDERS', forMs: 250 } })).body.messages).toHaveLength(3);
    const r = await run({ consume: { stream: 'ORDERS', messages: 5, forMs: 250 } });
    expect(r.failed).toBe('3 of 5 messages came from the stream ORDERS within 250 ms');
  });

  it('a consumer of theirs: acknowledged, unless ack is false; it is not removed', async () => {
    expect((await run({ consume: { stream: 'ORDERS', consumer: 'billing' } })).body).toMatchObject({ consumer: 'billing', messages: [{ seq: 2 }] });
    expect(acked).toEqual(['$JS.ACK.ORDERS.billing.1.2.2.1767225600000000000.1 +ACK']);
    await run({ consume: { stream: 'ORDERS', consumer: 'billing', ack: false } });
    expect(acked).toHaveLength(1);
    expect(at.has('billing')).toBe(true);
    expect((await run({ consume: { stream: 'ORDERS', consumer: 'nobody' } })).failed).toMatch(/no consumer "nobody"/);
  });

  it('refusals in the words of the server, and a server without JetStream', async () => {
    expect((await run({ consume: { stream: 'NOPE' } })).failed).toBe('Reading the stream NOPE: stream not found');
    expect((await run({ consume: { subject: 'other.x' } })).failed).toBe('No stream stores "other.x"');
    jetstream = false;
    expect(await run({ consume: { stream: 'ORDERS' } })).toMatchObject({ status: 503, failed: expect.stringMatching(/no JetStream/) });
  });

  it('a step written wrong is said when the file is read', () => {
    const url = 'nats://h';
    for (const [consume, message] of [
      [{}, /needs stream/],
      [{ stream: 'a.b' }, /consume.stream is a name/],
      [{ stream: 'A', from: 'yesterday' }, /consume.from is all/],
      [{ stream: 'A', consumer: 'c', from: 'all' }, /goes on where it is/],
      [{ stream: 'A', ack: false }, /consumer of yours/],
      [{ stream: 'A', messages: 0 }, /1 to 1000/],
      [{ stream: 'A', x: 1 }, /not x/],
    ] as const)
      expect(() => read({ url, consume }), JSON.stringify(consume)).toThrow(message);
    expect(() => read({ url, consume: { stream: 'A' }, publish: { subject: 'a' } })).toThrow(/one thing/);
  });

  it('reading is no change on production, unless a consumer of theirs moves on', () => {
    const p = (consume: object) => natsSampler.production!({ name: 's', ...read({ url: 'nats://h', consume }) } as never, undefined as never);
    expect(p({ stream: 'A' })).toMatchObject({ changesData: false });
    expect(p({ stream: 'A', consumer: 'c' })).toMatchObject({ changesData: true });
  });

  it('reads the acknowledge subject with a domain too', () => {
    expect(jsMetadata('$JS.ACK.hub.ACCHASH.ORDERS.c.2.17.5.1767225600000000000.3.rand')).toEqual({ seq: 17, delivered: 2, time: '2026-01-01T00:00:00.000Z', pending: 3 });
    expect(jsMetadata('_INBOX.x')).toBeUndefined();
  });
});
