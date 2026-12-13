import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { createServer as createTcpServer, type AddressInfo, type Socket } from 'node:net';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fakeServices } from '../helpers.js';
import { setNetworkPolicy } from '../../packages/core/src/net/policy.js';
import { setTlsTrust } from '../../packages/core/src/net/proxy.js';
import { kafkaSocketFactory, kafkaTls } from '../../packages/core/src/protocols/kafka/kafka.js';
import { closeKafkaProducers, kafkaSampler, setKafkaClientFactory, type KafkaClientLike, type KafkaClientOptions } from '../../packages/core/src/samplers/kafka.js';
import { SchemaRegistry, avroDecode, encodeFramed, parseAvroSchema } from '../../packages/core/src/protocols/kafka/schema-registry.js';

/* A Kafka cluster in this process: topics that keep their messages, producers and consumers that record what was done. */
interface Stored {
  key: Buffer | null;
  value: Buffer | null;
  headers?: Record<string, unknown>;
  partition: number;
  offset: string;
}
const topics = new Map<string, Stored[]>();
const events: string[] = [];
const made: KafkaClientOptions[] = [];
/** Where a consumer said its group stands, and how each consumer was told to run. */
const commits: string[] = [];
const autoCommits: Array<boolean | undefined> = [];
const waiting = new Set<(topic: string) => void>();

function put(topic: string, value: Buffer | string | null, key?: string, headers?: Record<string, unknown>, partition = 0): Stored {
  const list = topics.get(topic) ?? [];
  topics.set(topic, list);
  const m: Stored = { key: key === undefined ? null : Buffer.from(key), value: value === null ? null : Buffer.from(value), ...(headers ? { headers } : {}), partition, offset: String(list.length) };
  list.push(m);
  for (const w of waiting) w(topic);
  return m;
}

function fakeClient(o: KafkaClientOptions): KafkaClientLike {
  made.push(o);
  const host = o.brokers[0]!;
  const connect = async (what: string) => {
    if (host.startsWith('hang')) await new Promise(() => undefined);
    if (host.startsWith('down')) throw new Error('Connection error: connect ECONNREFUSED 10.0.0.1:9092');
    if (o.sasl && o.sasl.password !== 'right-pass-123') throw new Error(`SASL ${o.sasl.mechanism.toUpperCase()} authentication failed for ${o.sasl.username} with ${o.sasl.password}`);
    events.push(`${what} connect`);
  };
  return {
    producer: () => ({
      connect: () => connect('producer'),
      send: async ({ topic, messages }) => {
        if (topic === 'refused') throw new Error('This server does not host this topic-partition');
        return messages.map((m) => {
          const s = put(topic, m.value as Buffer | string | null, m.key === null || m.key === undefined ? undefined : String(m.key), m.headers, m.partition ?? 0);
          return { partition: s.partition, baseOffset: s.offset };
        });
      },
      disconnect: async () => void events.push('producer disconnect'),
    }),
    consumer: ({ groupId }) => {
      let topic = '';
      let at = 0;
      let open = true;
      let wake: ((t: string) => void) | undefined;
      return {
        connect: () => connect(`consumer ${groupId.startsWith('testpion-g-') ? 'own' : groupId}`),
        subscribe: async (s) => {
          topic = s.topic;
          // (a real consumer starts at the end unless told otherwise)
          at = s.fromBeginning ? 0 : (topics.get(topic)?.length ?? 0);
          events.push(`subscribe ${topic}${s.fromBeginning ? ' from the beginning' : ''}`);
        },
        run: async ({ eachMessage, autoCommit }) => {
          autoCommits.push(autoCommit);
          let busy = false;
          const pump = async () => {
            if (busy) return;
            busy = true;
            for (let list = topics.get(topic) ?? []; open && at < list.length; list = topics.get(topic) ?? []) {
              const m = list[at++]!;
              await eachMessage({ topic, partition: m.partition, message: { key: m.key, value: m.value, headers: m.headers, offset: m.offset } });
            }
            busy = false;
          };
          wake = (t) => void (t === topic && setTimeout(() => void pump(), 1));
          waiting.add(wake);
          setTimeout(() => void pump(), 1);
        },
        seek: ({ offset }) => {
          at = Number(offset);
          events.push(`seek ${offset}`);
        },
        commitOffsets: async (positions) => void commits.push(...positions.map((p) => `${groupId} ${p.topic}/${p.partition}@${p.offset}`)),
        disconnect: async () => {
          open = false;
          if (wake) waiting.delete(wake);
          events.push(`consumer ${groupId.startsWith('testpion-g-') ? 'own' : groupId} disconnect`);
        },
      };
    },
    admin: () => ({
      connect: async () => undefined,
      fetchTopicOffsets: async (topic) => [{ partition: 0, high: String(topics.get(topic)?.length ?? 0) }],
      deleteGroups: async (groups) => void events.push(`delete group ${groups.map((g) => (g.startsWith('testpion-g-') ? 'own' : g)).join(',')}`),
      disconnect: async () => undefined,
    }),
  };
}

/* A schema registry in this process. */
const ORDER = {
  type: 'record',
  name: 'Order',
  fields: [
    { name: 'id', type: 'long' },
    { name: 'customer', type: 'string' },
    { name: 'total', type: 'double', default: 0 },
  ],
};
const schemas = [
  { id: 11, subject: 'orders-value', version: 1, schema: JSON.stringify(ORDER) },
  { id: 12, subject: 'other-subject', version: 1, schema: JSON.stringify({ type: 'object', required: ['name'], properties: { name: { type: 'string' } } }), schemaType: 'JSON' },
];
let registryServer: Server;
let registryUrl: string;
const registryCalls: Array<{ url: string; authorization?: string }> = [];

let restore: () => void;
beforeAll(async () => {
  registryServer = createServer((req, res) => {
    registryCalls.push({ url: req.url ?? '', authorization: req.headers.authorization });
    const send = (status: number, json: unknown) => void res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(json));
    const path = (req.url ?? '').replace(/^\/locked/, '');
    if ((req.url ?? '').startsWith('/locked') && req.headers.authorization !== `Basic ${Buffer.from('reg:registry-pass-77').toString('base64')}`)
      return send(401, { error_code: 401, message: `Unauthorized: ${Buffer.from(String(req.headers.authorization).replace('Basic ', ''), 'base64').toString()}` });
    let m: RegExpExecArray | null;
    if ((m = /^\/schemas\/ids\/(\d+)$/.exec(path))) {
      const s = schemas.find((x) => x.id === Number(m![1]));
      return s ? send(200, s) : send(404, { error_code: 40403, message: 'Schema not found' });
    }
    if ((m = /^\/schemas\/ids\/(\d+)\/versions$/.exec(path)))
      return send(
        200,
        schemas.filter((x) => x.id === Number(m![1])).map((s) => ({ subject: s.subject, version: s.version })),
      );
    if ((m = /^\/subjects\/([^/]+)\/versions\/latest$/.exec(path))) {
      const s = schemas.find((x) => x.subject === decodeURIComponent(m![1]!));
      return s ? send(200, s) : send(404, { error_code: 40401, message: `Subject '${decodeURIComponent(m[1]!)}' not found.` });
    }
    send(404, { error_code: 404, message: 'Not found' });
  });
  await new Promise<void>((ok) => registryServer.listen(0, '127.0.0.1', ok));
  registryUrl = `http://127.0.0.1:${(registryServer.address() as AddressInfo).port}`;
});
afterAll(async () => {
  registryServer.closeAllConnections();
  await new Promise((ok) => registryServer.close(ok));
});
beforeEach(() => {
  topics.clear();
  events.length = 0;
  made.length = 0;
  commits.length = 0;
  autoCommits.length = 0;
  restore = setKafkaClientFactory(fakeClient);
});
afterEach(async () => {
  await closeKafkaProducers();
  restore();
});

const WHERE = 'in flows/kafka.yaml';
const read = (raw: Record<string, unknown>) => kafkaSampler.read(raw, WHERE);
const readError = (raw: Record<string, unknown>): string => {
  try {
    read(raw);
  } catch (e) {
    expect((e as { kind?: string }).kind).toBe('ConfigurationError');
    expect((e as Error).message.endsWith(WHERE)).toBe(true);
    return (e as Error).message;
  }
  return 'no error';
};

/** Run a step as written; everything the results and the trace would hold comes back too (to look for secrets in). */
async function run(raw: Record<string, unknown>, o: { vars?: Record<string, string>; timeoutMs?: number; signal?: AbortSignal } = {}) {
  const svc = fakeServices({ timeoutMs: o.timeoutMs ?? 5000, vars: o.vars });
  const spans: unknown[] = [];
  const span = {
    child: (...a: unknown[]) => (
      spans.push(a),
      { setAttributes: (x: unknown) => void spans.push(x), end: (x: unknown) => void spans.push(x), fail: (e: Error) => void spans.push({ failed: e.message, ...JSON.parse(JSON.stringify(e)) }) }
    ),
  };
  const step = { name: 'k', type: 'kafka', ...read(raw) };
  const shown = (r: unknown) => JSON.stringify([r, spans]);
  try {
    const r = await kafkaSampler.run(step as never, svc.vars, svc, span as never, o.signal ?? new AbortController().signal);
    return {
      ...r,
      body: r.ctx.body as { produced?: { topic: string; partition: number; offset: string; schemaId?: number }; messages?: Array<Record<string, unknown>>; count?: number },
      all: shown({ input: r.input, output: r.output, metadata: r.metadata, checks: r.checks }),
      error: undefined as (Error & { kind: string; suggestions: string[] }) | undefined,
    };
  } catch (e) {
    return {
      ctx: undefined,
      body: {},
      checks: undefined,
      metadata: undefined,
      input: undefined,
      output: undefined,
      all: shown({ message: (e as Error).message, ...JSON.parse(JSON.stringify(e)) }),
      error: e as Error & { kind: string; suggestions: string[] },
    };
  }
}

describe('kafka step: reading it', () => {
  it('says what is missing or wrong, and where', () => {
    expect(readError({ produce: { topic: 't', value: 'x' } })).toMatch(/A kafka step needs brokers: host:9092/);
    expect(readError({ brokers: 'not a broker!', produce: { topic: 't', value: 'x' } })).toMatch(/A Kafka broker is host:9092, not "not a broker!:9092"/);
    expect(readError({ brokers: ['a:9092', 7], produce: { topic: 't', value: 'x' } })).toMatch(/needs brokers/);
    expect(readError({ brokers: 'a:9092' })).toMatch(/does one thing: produce: \{ topic, value \} or consume: \{ topic \}/);
    expect(readError({ brokers: 'a:9092', produce: { topic: 't', value: 'x' }, consume: { topic: 't' } })).toMatch(/or consume: \{ topic \}, not both/);
    expect(readError({ brokers: 'a:9092', produce: 'orders' })).toMatch(/produce: is \{ topic, value \}/);
    expect(readError({ brokers: 'a:9092', produce: { value: 'x' } })).toMatch(/produce: needs topic/);
    expect(readError({ brokers: 'a:9092', produce: { topic: 't' } })).toMatch(/produce: needs value/);
    expect(readError({ brokers: 'a:9092', produce: { topic: 't', value: 'x', partition: -1 } })).toMatch(/produce\.partition is the number of a partition/);
    expect(readError({ brokers: 'a:9092', produce: { topic: 't', value: 'x', headers: 'h' } })).toMatch(/produce\.headers is a map/);
    expect(readError({ brokers: 'a:9092', produce: { topic: 't', value: 'x', payload: 1 } })).toMatch(/produce: has topic, key, value, .* not payload/);
    expect(readError({ brokers: 'a:9092', produce: { topic: 't', value: {}, schema: true } })).toMatch(/writes with a schema, so the step needs registry:/);
    expect(readError({ brokers: 'a:9092', produce: { topic: 't', value: {}, subject: 's' } })).toMatch(/needs registry:/);
    expect(readError({ brokers: 'a:9092', registry: 'http://r:8081', produce: { topic: 't', value: {}, subject: 's', schemaId: 3 } })).toMatch(/subject or schemaId, not both/);
    expect(readError({ brokers: 'a:9092', registry: 'http://r:8081', produce: { topic: 't', value: {}, schemaId: 'abc' } })).toMatch(/produce\.schemaId is the id of a schema/);
    expect(readError({ brokers: 'a:9092', registry: 'http://r:8081', produce: { topic: 't', value: {}, schema: 'orders' } })).toMatch(/another subject goes in subject:/);
    expect(readError({ brokers: 'a:9092', registry: { url: 'r:8081' }, consume: { topic: 't' } })).toMatch(/registry\.url starts with http/);
    expect(readError({ brokers: 'a:9092', registry: { url: 'http://r', token: 't', username: 'u' }, consume: { topic: 't' } })).toMatch(/or token, not both/);
    expect(readError({ brokers: 'a:9092', registry: { host: 'r' }, consume: { topic: 't' } })).toMatch(/registry: is \{ url: http:\/\/host:8081 \}/);
    expect(readError({ brokers: 'a:9092', sasl: { mechanism: 'gssapi', username: 'u', password: 'p' }, consume: { topic: 't' } })).toMatch(/sasl\.mechanism is plain, scram-sha-256, scram-sha-512/);
    expect(readError({ brokers: 'a:9092', sasl: { username: 'u' }, consume: { topic: 't' } })).toMatch(/sasl: needs username: and password:/);
    expect(readError({ brokers: 'a:9092', consume: {} })).toMatch(/consume: needs topic/);
    expect(readError({ brokers: 'a:9092', consume: { topic: 't', messages: 2000 } })).toMatch(/consume\.messages is how many messages to wait for \(0 to 1000\)/);
    expect(readError({ brokers: 'a:9092', consume: { topic: 't', messages: 0 } })).toMatch(/collects everything that comes, so it needs forMs:/);
    expect(readError({ brokers: 'a:9092', consume: { topic: 't', forMs: 'long' } })).toMatch(/consume\.forMs is how long to read/);
    expect(readError({ brokers: 'a:9092', consume: { topic: 't', match: { equals: 1 } } })).toMatch(/so it needs jsonPath:/);
    expect(readError({ brokers: 'a:9092', consume: { topic: 't', match: { regex: 'x' } } })).toMatch(/consume\.match has key, contains, jsonPath, equals, not regex/);
    expect(readError({ brokers: 'a:9092', consume: { topic: 't', offset: 3 } })).toMatch(/consume: has topic, messages, .* not offset/);
  });

  it('keeps the step as written: brokers as a list, the url form, the defaults left out', () => {
    expect(read({ brokers: 'a:9092, b', produce: { topic: ' orders ', value: { a: 1 }, key: 7 } })).toEqual({ brokers: ['a:9092, b'], produce: { topic: 'orders', value: { a: 1 }, key: '7' } });
    expect(
      read({
        url: 'kafkas://{{host}}:9093',
        insecure: true,
        sasl: { mechanism: 'SCRAM-SHA-256', username: 'u', password: '{{p}}' },
        registry: 'http://r:8081',
        consume: { topic: 't', messages: '3', fromBeginning: true, match: { key: 'k' } },
      }),
    ).toEqual({
      brokers: ['kafkas://{{host}}:9093'],
      insecure: true,
      sasl: { mechanism: 'scram-sha-256', username: 'u', password: '{{p}}' },
      registry: { url: 'http://r:8081' },
      consume: { topic: 't', messages: 3, fromBeginning: true, match: { key: 'k' } },
    });
    expect(read({ brokers: ['a:9092', 'b:9092'], produce: { topic: 't', value: null } })).toEqual({ brokers: ['a:9092', 'b:9092'], produce: { topic: 't', value: null } });
  });

  it('says what it changes and where it sends', () => {
    const produce = { name: 'p', type: 'kafka', ...read({ url: 'kafka://{{host}}:9092,b', registry: { url: 'http://user:pw@reg.example:8081/path' }, produce: { topic: 't', value: 'x' } }) };
    const consume = { name: 'c', type: 'kafka', ...read({ brokers: 'a:9092', consume: { topic: 't' } }) };
    expect(kafkaSampler.production!(produce as never, undefined as never)).toEqual({ action: 'Kafka message produced by "p"', changesData: true });
    expect(kafkaSampler.production!(consume as never, undefined as never)).toEqual({ action: 'Kafka topic read by "c"', changesData: false });
    expect(kafkaSampler.targets!(produce as never, (t) => t.replace('{{host}}', 'kafka.example'))).toEqual(['http://kafka.example:9092', 'http://b:9092', 'http://reg.example:8081']);
    expect(kafkaSampler.targets!(consume as never, (t) => t)).toEqual(['http://a:9092']);
  });
});

describe('kafka step: produce', () => {
  it('sends text with a key, headers and a partition; variables are filled in', async () => {
    const r = await run(
      { brokers: '{{host}}:9092', produce: { topic: 'orders-{{env}}', key: '{{id}}', value: 'order {{id}}', headers: { source: 'testpion', trace: '{{id}}' }, partition: 2 } },
      { vars: { host: 'broker', env: 'dev', id: '42' } },
    );
    expect(r.error).toBeUndefined();
    expect(r.ctx!.status).toBe(200);
    expect(r.body).toEqual({ produced: { topic: 'orders-dev', partition: 2, offset: '0' } });
    expect(JSON.parse(r.ctx!.text!)).toEqual(r.body);
    expect(r.ctx!.latencyMs).toBeGreaterThanOrEqual(0);
    const [m] = topics.get('orders-dev')!;
    expect(m!.key!.toString()).toBe('42');
    expect(m!.value!.toString()).toBe('order 42');
    expect(m!.headers).toEqual({ source: 'testpion', trace: '42' });
    expect(made[0]).toMatchObject({ brokers: ['broker:9092'], tls: false, insecure: false, clientId: 'testpion' });
    expect(r.input).toBe('kafka://broker:9092 · produce to orders-dev (key 42) · 8 bytes');
    expect(r.metadata).toMatchObject({ brokers: 'kafka://broker:9092', topic: 'orders-dev', operation: 'produce', bytesSent: 8 });
  });

  it('an object is sent as JSON, null as a message without a value; kafkas:// is TLS', async () => {
    const a = await run({ url: 'kafkas://a:9093,b:9093', insecure: true, produce: { topic: 't', value: { id: '{{id}}', nested: { ok: true } } } }, { vars: { id: '7' } });
    expect(a.error).toBeUndefined();
    expect(made[0]).toMatchObject({ brokers: ['a:9093', 'b:9093'], tls: true, insecure: true });
    expect(topics.get('t')![0]!.value!.toString()).toBe('{"id":"7","nested":{"ok":true}}');
    const b = await run({ brokers: ['a:9093'], tls: true, produce: { topic: 't', key: 'gone', value: null } });
    expect(b.body.produced).toEqual({ topic: 't', partition: 0, offset: '1' });
    expect(topics.get('t')![1]).toMatchObject({ value: null });
  });

  it('producers stay connected between steps and are closed afterwards', async () => {
    await run({ brokers: 'a:9092', produce: { topic: 't', value: '1' } });
    await run({ brokers: 'a:9092', produce: { topic: 't', value: '2' } });
    await run({ brokers: 'other:9092', produce: { topic: 't', value: '3' } });
    expect(made.map((o) => o.brokers[0])).toEqual(['a:9092', 'other:9092']);
    expect(events.filter((e) => e === 'producer connect')).toHaveLength(2);
    expect(events).not.toContain('producer disconnect');
    await closeKafkaProducers();
    expect(events.filter((e) => e === 'producer disconnect')).toHaveLength(2);
  });

  it('writes the value with a schema of the registry: schema: true is the latest of <topic>-value', async () => {
    const r = await run(
      { brokers: 'a:9092', registry: { url: '{{registry}}' }, produce: { topic: 'orders', value: { id: '{{id}}', customer: 'ada' }, schema: true } },
      { vars: { registry: registryUrl, id: '42' } },
    );
    expect(r.error).toBeUndefined();
    expect(r.body.produced).toEqual({ topic: 'orders', partition: 0, offset: '0', schemaId: 11 });
    const sent = topics.get('orders')![0]!.value!;
    // magic byte, schema 11, then Avro: long 42 (54), "ada", double 0 (the default)
    expect(sent.toString('hex')).toBe('000000000b' + '54' + '06616461' + '0000000000000000');
    expect(r.metadata).toMatchObject({ schemaId: 11, subject: 'orders-value', registry: registryUrl });
    expect(r.input).toMatch(/schema 11$/);
    // another subject, a schema by id, and JSON in text (what a {{variable}} holds)
    const json = await run({ brokers: 'a:9092', registry: registryUrl, produce: { topic: 'users', value: '{{user}}', subject: 'other-subject' } }, { vars: { user: '{"name":"ada"}' } });
    expect(json.body.produced).toMatchObject({ schemaId: 12 });
    expect(topics.get('users')![0]!.value!.subarray(5).toString()).toBe('{"name":"ada"}');
    const byId = await run({ brokers: 'a:9092', registry: registryUrl, produce: { topic: 'anything', value: { id: 1, customer: 'bob', total: 2.5 }, schemaId: 11 } });
    expect(byId.body.produced).toMatchObject({ schemaId: 11 });
  });

  it('a value that does not fit the schema is not sent: the error names the field', async () => {
    const r = await run({ brokers: 'a:9092', registry: registryUrl, produce: { topic: 'orders', value: { id: 'forty-two', customer: 'ada' }, schema: true } });
    expect(r.error).toMatchObject({ kind: 'ValidationError', message: expect.stringMatching(/^\$\.id: the schema wants long, the value is "forty-two"/) });
    expect(topics.get('orders')).toBeUndefined();
    const none = await run({ brokers: 'a:9092', registry: registryUrl, produce: { topic: 'nothing', value: {}, schema: true } });
    expect(none.error).toMatchObject({ kind: 'ValidationError', message: expect.stringMatching(/answered 404 .*Subject 'nothing-value' not found/) });
    const bad = await run({ brokers: 'a:9092', registry: registryUrl, produce: { topic: 'users', value: { name: 5 }, subject: 'other-subject' } });
    expect(bad.error!.message).toMatch(/does not fit JSON Schema 12 .*\$\.name must be string/);
  });

  it('a broker that is not there, one that refuses the message, one that never answers', async () => {
    const down = await run({ brokers: 'down:9092', produce: { topic: 't', value: 'x' } });
    expect(down.error).toMatchObject({ kind: 'NetworkError', message: 'Kafka at kafka://down:9092: Connection error: connect ECONNREFUSED 10.0.0.1:9092' });
    expect(down.error!.suggestions[0]).toMatch(/Check the broker addresses/);
    const refused = await run({ brokers: 'a:9092', produce: { topic: 'refused', value: 'x' } });
    expect(refused.error).toMatchObject({ kind: 'ValidationError', message: expect.stringMatching(/does not host this topic-partition/) });
    // (the producer that failed is not kept for the next step)
    await run({ brokers: 'a:9092', produce: { topic: 't', value: 'x' } });
    expect(events.filter((e) => e === 'producer connect')).toHaveLength(2);
    const t0 = Date.now();
    const hang = await run({ brokers: 'hang:9092', produce: { topic: 't', value: 'x' } }, { timeoutMs: 250 });
    expect(hang.error).toMatchObject({ kind: 'TimeoutError', message: 'Kafka at kafka://hang:9092 did not connect within 250 ms' });
    expect(Date.now() - t0).toBeLessThan(4000);
  });
});

describe('kafka step: consume', () => {
  it('reads from the beginning until the messages asked for came', async () => {
    put('events', 'one', 'k1', { h: Buffer.from('v') });
    put('events', '{"n":2}', 'k2');
    put('events', 'three');
    const r = await run({ brokers: 'a:9092', consume: { topic: 'events', messages: 2, fromBeginning: true } });
    expect(r.error).toBeUndefined();
    expect(r.ctx!.status).toBe(200);
    expect(r.body).toEqual({
      messages: [
        { topic: 'events', partition: 0, offset: '0', key: 'k1', value: 'one', headers: { h: 'v' } },
        { topic: 'events', partition: 0, offset: '1', key: 'k2', value: '{"n":2}', json: { n: 2 }, headers: {} },
      ],
      count: 2,
    });
    expect(r.checks).toBeUndefined();
    expect(r.input).toBe('kafka://a:9092 · consume events from the beginning · 2 messages');
    expect(r.metadata).toMatchObject({ operation: 'consume', topic: 'events', messages: 2, read: 2 });
    // a group of its own, left and removed
    expect(events).toEqual(['consumer own connect', 'subscribe events from the beginning', 'consumer own disconnect', 'delete group own']);
  });

  it('without fromBeginning only messages produced after the step began to read are seen', async () => {
    put('live', 'old');
    setTimeout(() => put('live', 'new'), 60);
    const r = await run({ brokers: 'a:9092', consume: { topic: 'live' } });
    expect(r.body.messages!.map((m) => m.value)).toEqual(['new']);
    expect(events).toContain('seek 1');
  });

  it('match: by key, by text, by a JSONPath (that is there, or equals a value)', async () => {
    put('orders', '{"id":1,"status":"NEW"}', 'a');
    put('orders', 'not json', 'b');
    put('orders', '{"id":2,"status":"PAID","lines":[{"sku":"X"}]}', 'b');
    put('orders', '{"id":3,"status":"PAID"}', 'c');
    const values = async (match: Record<string, unknown>, messages = 1, vars: Record<string, string> = {}) => {
      const r = await run({ brokers: 'a:9092', consume: { topic: 'orders', fromBeginning: true, messages, forMs: 150, match } }, { vars });
      expect(r.error).toBeUndefined();
      return r.body.messages!.map((m) => (m.json as { id?: number } | undefined)?.id ?? m.value);
    };
    expect(await values({ key: 'b' }, 2)).toEqual(['not json', 2]);
    expect(await values({ contains: 'PAID' }, 2)).toEqual([2, 3]);
    expect(await values({ jsonPath: '$.lines[0].sku' })).toEqual([2]);
    expect(await values({ jsonPath: '$.status', equals: 'PAID' }, 2)).toEqual([2, 3]);
    expect(await values({ jsonPath: '$.id', equals: '{{wanted}}' }, 1, { wanted: '3' })).toEqual([3]);
    expect(await values({ key: 'b', jsonPath: '$.id', equals: 2 })).toEqual([2]);
    expect(await values({ key: '{{k}}', contains: 'NEW' }, 1, { k: 'a' })).toEqual([1]);
    expect(await values({ jsonPath: '$.id', equals: 99 })).toEqual([]);
  });

  it('messages written with a schema are decoded through the registry', async () => {
    const registry = new SchemaRegistry({ url: registryUrl });
    put('orders', await encodeFramed({ id: 1, customer: 'ada', total: 9.5 }, { subject: 'orders-value' }, registry), 'o1');
    put('orders', await encodeFramed({ id: 2, customer: 'bob' }, { schemaId: 11 }, registry), 'o2');
    put('orders', 'plain text');
    put('orders', Buffer.from([0, 0, 0, 3, 231, 1, 2]));
    const r = await run({ brokers: 'a:9092', registry: registryUrl, consume: { topic: 'orders', fromBeginning: true, messages: 4 } });
    expect(r.error).toBeUndefined();
    expect(r.body.messages![0]).toEqual({
      topic: 'orders',
      partition: 0,
      offset: '0',
      key: 'o1',
      value: '{"id":1,"customer":"ada","total":9.5}',
      json: { id: 1, customer: 'ada', total: 9.5 },
      headers: {},
      schemaId: 11,
      subject: 'orders-value',
    });
    expect(r.body.messages![1]).toMatchObject({ json: { id: 2, customer: 'bob', total: 0 }, schemaId: 11 });
    expect(r.body.messages![2]).toEqual({ topic: 'orders', partition: 0, offset: '2', key: null, value: 'plain text', headers: {} });
    // a schema id the registry does not know: the message is still there, with what went wrong
    expect(r.body.messages![3]).toMatchObject({ schemaId: 999, decodeError: expect.stringMatching(/Schema not found/) });
    expect(r.body.messages![3]!.json).toBeUndefined();
    // the decoded value is what match looks at
    const matched = await run({ brokers: 'a:9092', registry: registryUrl, consume: { topic: 'orders', fromBeginning: true, match: { jsonPath: '$.customer', equals: 'bob' } } });
    expect(matched.body.messages!.map((m) => m.key)).toEqual(['o2']);
    // without a registry the message is given as it is, with its schema id
    const raw = await run({ brokers: 'a:9092', consume: { topic: 'orders', fromBeginning: true } });
    expect(raw.body.messages![0]).toMatchObject({ key: 'o1', schemaId: 11 });
    expect(raw.body.messages![0]!.json).toBeUndefined();
  });

  it('a produce step with a schema and a consume step with the registry agree', async () => {
    await run({ brokers: 'a:9092', registry: registryUrl, produce: { topic: 'orders', key: 'k', value: { id: 5, customer: 'eve', total: 1 }, schema: true } });
    const r = await run({ brokers: 'a:9092', registry: registryUrl, consume: { topic: 'orders', fromBeginning: true, match: { key: 'k' } } });
    expect(r.body.messages![0]).toMatchObject({ key: 'k', json: { id: 5, customer: 'eve', total: 1 }, schemaId: 11, subject: 'orders-value' });
  });

  it('the time limit: the messages did not come', async () => {
    put('quiet', 'only one');
    const t0 = Date.now();
    const r = await run({ brokers: 'a:9092', consume: { topic: 'quiet', messages: 2, fromBeginning: true, match: { contains: 'one' } } }, { timeoutMs: 300 });
    expect(r.error).toMatchObject({ kind: 'TimeoutError', message: 'Only 1 of 2 messages that match came from "quiet" within 300 ms (1 read)' });
    expect(Date.now() - t0).toBeLessThan(4000);
    await new Promise((ok) => setTimeout(ok, 30));
    // the group is left also then
    expect(events).toContain('consumer own disconnect');
    const live = await run({ brokers: 'a:9092', consume: { topic: 'quiet' } }, { timeoutMs: 200 });
    expect(live.error!.message).toBe('Only 0 of 1 message came from "quiet" within 200 ms (0 read)');
    expect(live.error!.suggestions[0]).toMatch(/say fromBeginning: true/);
    const hang = await run({ brokers: 'hang:9092', consume: { topic: 'quiet' } }, { timeoutMs: 200 });
    expect(hang.error).toMatchObject({ kind: 'TimeoutError', message: 'Kafka at kafka://hang:9092 did not connect within 200 ms' });
  });

  it('forMs: reads that long and gives what came; fewer than asked for is a failed check; messages: 0 collects everything', async () => {
    put('some', 'a');
    put('some', 'b');
    const fewer = await run({ brokers: 'a:9092', consume: { topic: 'some', messages: 3, forMs: 150, fromBeginning: true } });
    expect(fewer.error).toBeUndefined();
    expect(fewer.body.count).toBe(2);
    expect(fewer.checks).toEqual([{ type: 'messages', name: 'messages received', passed: false, source: 'deterministic', message: 'Only 2 of 3 messages came from "some" within 150 ms (2 read)' }]);
    const all = await run({ brokers: 'a:9092', consume: { topic: 'some', messages: 0, forMs: 150, fromBeginning: true } });
    expect(all.body.messages!.map((m) => m.value)).toEqual(['a', 'b']);
    expect(all.checks).toBeUndefined();
    // enough came: the step ends before the time is over
    const t0 = Date.now();
    const enough = await run({ brokers: 'a:9092', consume: { topic: 'some', messages: 1, forMs: 3000, fromBeginning: true } });
    expect(enough.body.count).toBe(1);
    expect(Date.now() - t0).toBeLessThan(2500);
    // nothing came and nothing was expected to
    const none = await run({ brokers: 'a:9092', consume: { topic: 'empty', messages: 0, forMs: 100 } });
    expect(none.body).toEqual({ messages: [], count: 0 });
  });

  it('a group that is given is read in, and kept', async () => {
    put('g', 'x');
    const r = await run({ brokers: 'a:9092', consume: { topic: 'g', fromBeginning: true, groupId: 'team-{{who}}' } }, { vars: { who: 'qa' } });
    expect(r.metadata).toMatchObject({ groupId: 'team-qa' });
    expect(events).toEqual(['consumer team-qa connect', 'subscribe g from the beginning', 'consumer team-qa disconnect']);
  });

  it('a run that is cancelled ends the step', async () => {
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 80);
    const r = await run({ brokers: 'a:9092', consume: { topic: 'never' } }, { signal: stop.signal, timeoutMs: 5000 });
    expect(r.error).toMatchObject({ kind: 'CancelledError' });
  });
});

describe('kafka step: secrets', () => {
  it('the SASL password is sent to the broker and shown nowhere', async () => {
    const step = { brokers: 'a:9092', sasl: { mechanism: 'scram-sha-512', username: 'svc-test', password: '{{kafkaPassword}}' }, produce: { topic: 't', value: 'hello' } };
    const ok = await run(step, { vars: { kafkaPassword: 'right-pass-123' } });
    expect(ok.error).toBeUndefined();
    expect(made[0]!.sasl).toEqual({ mechanism: 'scram-sha-512', username: 'svc-test', password: 'right-pass-123' });
    expect(ok.all).not.toContain('right-pass-123');
    const consumed = await run({ ...step, produce: undefined, consume: { topic: 't', fromBeginning: true } }, { vars: { kafkaPassword: 'right-pass-123' } });
    expect(consumed.body.count).toBe(1);
    expect(consumed.all).not.toContain('right-pass-123');
    // the broker's own message repeats the password: it is masked
    for (const part of [{ produce: { topic: 't', value: 'x' } }, { produce: undefined, consume: { topic: 't' } }]) {
      const bad = await run({ ...step, ...part }, { vars: { kafkaPassword: 'wrong-pass-999' } });
      expect(bad.error).toMatchObject({
        kind: 'AuthenticationError',
        message: expect.stringMatching(/^Kafka at kafka:\/\/a:9092 refused the login: SASL SCRAM-SHA-512 authentication failed for svc-test with /),
      });
      expect(bad.error!.suggestions[0]).toMatch(/Check sasl:/);
      expect(bad.all).not.toContain('wrong-pass-999');
    }
  });

  it('the registry password and token are sent to the registry and shown nowhere', async () => {
    const step = (password: string) => ({
      brokers: 'a:9092',
      registry: { url: `${registryUrl}/locked`, username: 'reg', password },
      produce: { topic: 'orders', value: { id: 1, customer: 'ada' }, schema: true },
    });
    const ok = await run(step('{{registryPassword}}'), { vars: { registryPassword: 'registry-pass-77' } });
    expect(ok.error).toBeUndefined();
    expect(ok.body.produced).toMatchObject({ schemaId: 11 });
    expect(registryCalls.at(-1)!.authorization).toBe(`Basic ${Buffer.from('reg:registry-pass-77').toString('base64')}`);
    expect(ok.all).not.toContain('registry-pass-77');
    // the registry's answer repeats the password: it is masked
    const bad = await run(step('{{registryPassword}}'), { vars: { registryPassword: 'not-the-pass-55' } });
    expect(bad.error).toMatchObject({ kind: 'AuthenticationError', message: expect.stringMatching(/answered 401/) });
    expect(bad.all).not.toContain('not-the-pass-55');
    const token = await run(
      { brokers: 'a:9092', registry: { url: registryUrl, token: '{{t}}' }, produce: { topic: 'orders', value: { id: 1, customer: 'ada' }, schema: true } },
      { vars: { t: 'bearer-token-4242' } },
    );
    expect(token.error).toBeUndefined();
    expect(registryCalls.at(-1)!.authorization).toBe('Bearer bearer-token-4242');
    expect(token.all).not.toContain('bearer-token-4242');
  });
});

describe('kafka step: a group that is given', () => {
  it('reads on from where the group stopped: only the group of the step itself starts at the end', async () => {
    put('g2', 'old');
    setTimeout(() => put('g2', 'new'), 60);
    const r = await run({ brokers: 'a:9092', consume: { topic: 'g2', groupId: 'team' } });
    expect(r.error).toBeUndefined();
    // (no seek to the end of the topic: that would move the group past what it has not read)
    expect(events.filter((e) => e.startsWith('seek'))).toEqual([]);
    expect(events).toEqual(['consumer team connect', 'subscribe g2', 'consumer team disconnect']);
  });

  it('moves the group on past what the step read, not past what came after it had enough', async () => {
    for (const v of ['a', 'b', 'c', 'd', 'e']) put('g3', v);
    const r = await run({ brokers: 'a:9092', consume: { topic: 'g3', fromBeginning: true, groupId: 'team', messages: 2 } });
    expect(r.body.messages!.map((m) => m.value)).toEqual(['a', 'b']);
    // the client does not commit by itself (it would count every message it was handed); the step says: the next one is 2
    expect(autoCommits).toEqual([false]);
    expect(commits).toEqual(['team g3/0@2']);
    // messages that did not match were read too: the group is past them
    commits.length = 0;
    put('g4', 'no', 'x');
    put('g4', 'yes', 'k');
    put('g4', 'later', 'k');
    await run({ brokers: 'a:9092', consume: { topic: 'g4', fromBeginning: true, groupId: 'team', match: { key: 'k' } } });
    expect(commits).toEqual(['team g4/0@2']);
    // the group of the step itself is removed: nothing is said about where it stands
    commits.length = 0;
    await run({ brokers: 'a:9092', consume: { topic: 'g3', fromBeginning: true } });
    expect(commits).toEqual([]);
  });

  it('changes data (the group moves on), and a forMs that is not shorter than the time limit is refused', async () => {
    const own = { name: 'c', type: 'kafka', ...read({ brokers: 'a:9092', consume: { topic: 't' } }) };
    const given = { name: 'c', type: 'kafka', ...read({ brokers: 'a:9092', consume: { topic: 't', groupId: 'billing' } }) };
    expect(kafkaSampler.production!(own as never, undefined as never)).toEqual({ action: 'Kafka topic read by "c"', changesData: false });
    expect(kafkaSampler.production!(given as never, undefined as never)).toEqual({ action: 'Kafka topic read by "c" in the group billing', changesData: true });
    const r = await run({ brokers: 'a:9092', consume: { topic: 't', forMs: 400 } }, { timeoutMs: 300 });
    expect(r.error).toMatchObject({ kind: 'ConfigurationError', message: 'consume.forMs of "k" is 400 ms, but the step may take 300 ms at most: raise timeoutMs above forMs' });
    expect(events).toEqual([]);
  });
});

describe('kafka step: what the review of the client found', () => {
  it('does not repeat a user name and password written in a broker address, and says where they go', async () => {
    const written = readError({ brokers: 'kafka://svc:s3cr3t,pw/x@host:9092', produce: { topic: 't', value: 'x' } });
    expect(written).toMatch(/A Kafka broker is host:9092, without a user name and password before an @: those go in sasl: \{ mechanism, username, password \}/);
    expect(written).not.toMatch(/s3cr3t|pw\/x|svc/);
    const r = await run({ brokers: '{{b}}', produce: { topic: 't', value: 'x' } }, { vars: { b: 'svc:top-secret@broker:9092' } });
    expect(r.error).toMatchObject({ kind: 'ConfigurationError', message: expect.stringMatching(/those go in sasl:/) });
    expect(r.all).not.toContain('top-secret');
    expect(made).toEqual([]);
  });

  it('asks the registry once for a schema id it does not have, not once for every message', async () => {
    const framed = Buffer.concat([Buffer.from([0, 0, 0x0b, 0xdb, 0xa3]), Buffer.from('not written with a schema')]);
    for (let i = 0; i < 4; i++) put('odd', framed);
    registryCalls.length = 0;
    const r = await run({ brokers: 'a:9092', registry: { url: registryUrl }, consume: { topic: 'odd', fromBeginning: true, messages: 4 } });
    expect(r.error).toBeUndefined();
    expect(r.body.messages!.map((m) => m.schemaId)).toEqual([777123, 777123, 777123, 777123]);
    expect(r.body.messages!.every((m) => /answered 404/.test(String(m.decodeError)))).toBe(true);
    expect(registryCalls.filter((c) => c.url === '/schemas/ids/777123')).toHaveLength(1);
  });

  it('reads an Avro field or map key whatever its name', () => {
    const type = parseAvroSchema({ type: 'record', name: 'R', fields: [{ name: '__proto__', type: 'string' }, { name: 'm', type: { type: 'map', values: 'int' } }] });
    // "x", then a map of one entry: "__proto__" → 1
    const bytes = Buffer.concat([Buffer.from([2]), Buffer.from('x'), Buffer.from([2, 18]), Buffer.from('__proto__'), Buffer.from([2, 0])]);
    const value = avroDecode(type, bytes) as Record<string, unknown>;
    expect(Object.entries(value)).toEqual([
      ['__proto__', 'x'],
      ['m', expect.anything()],
    ]);
    expect(Object.entries(value.m as object)).toEqual([['__proto__', 1]]);
    expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
  });
});

describe('the connections of a Kafka client', () => {
  const sockets = new Set<Socket>();
  const server = createTcpServer((s) => void sockets.add(s));
  let port = 0;
  beforeAll(async () => {
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    setNetworkPolicy({ blockPrivateNetworks: false });
    setTlsTrust({});
    for (const s of sockets) s.destroy();
    await new Promise((ok) => server.close(ok));
  });
  /** Open a connection the way the client library is told to: 'connected', or the error's code. */
  const open = (host: string) =>
    new Promise<string>((ok) => {
      const socket = kafkaSocketFactory()({ host, port, ssl: undefined as never, onConnect: () => (socket.destroy(), ok('connected')) });
      socket.on('error', (e: NodeJS.ErrnoException) => ok(e.code ?? e.message));
    });

  it('go through the network policy: also an address a broker advertises, by name or as it is', async () => {
    expect(await open('127.0.0.1')).toBe('connected');
    setNetworkPolicy({ blockPrivateNetworks: true });
    try {
      expect(await open('127.0.0.1')).toBe('EACCES');
      expect(await open('localhost')).toBe('EACCES');
    } finally {
      setNetworkPolicy({ blockPrivateNetworks: false });
    }
    expect(await open('127.0.0.1')).toBe('connected');
  });

  it('trust the certificate authorities of Settings, as the other protocols do', () => {
    expect(kafkaTls(false, false)).toBe(false);
    expect(kafkaTls(true, false)).toEqual({ rejectUnauthorized: true });
    setTlsTrust({ extraCa: readFileSync(join('tests/fixtures/tls', 'ca.crt'), 'utf8') });
    try {
      const tls = kafkaTls(true, true) as { ca?: string[]; rejectUnauthorized: boolean };
      expect(tls.rejectUnauthorized).toBe(false);
      expect(tls.ca?.some((c) => c.includes('BEGIN CERTIFICATE'))).toBe(true);
    } finally {
      setTlsTrust({});
    }
  });
});
