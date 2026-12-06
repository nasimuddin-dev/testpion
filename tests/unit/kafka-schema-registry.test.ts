import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SchemaRegistry, avroDecode, avroEncode, decodeFramed, encodeFramed, isFramed, parseAvroSchema } from '../../packages/core/src/protocols/kafka/schema-registry.js';

/* A registry in this process: enough of the Confluent REST API for the client. */
interface Stored {
  id: number;
  subject: string;
  version: number;
  schema: string;
  schemaType?: string;
  references?: unknown[];
}
const stored: Stored[] = [];
const requests: Array<{ method: string; url: string; authorization?: string; body?: unknown }> = [];
let server: Server;
let base: string;
let nextId = 1;

function add(subject: string, schema: string | object, schemaType?: string, references?: unknown[]): number {
  const text = typeof schema === 'string' ? schema : JSON.stringify(schema);
  const id = nextId++;
  stored.push({ id, subject, version: stored.filter((s) => s.subject === subject).length + 1, schema: text, ...(schemaType ? { schemaType } : {}), ...(references ? { references } : {}) });
  return id;
}

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const url = req.url ?? '';
      const body = raw ? JSON.parse(raw) : undefined;
      requests.push({ method: req.method ?? '', url, authorization: req.headers.authorization, body });
      const send = (status: number, json: unknown) => {
        res.writeHead(status, { 'content-type': 'application/vnd.schemaregistry.v1+json' });
        res.end(JSON.stringify(json));
      };
      const path = url.replace(/\?.*$/, '');
      let m: RegExpExecArray | null;
      if (path.startsWith('/secure/')) {
        if (req.headers.authorization === `Basic ${Buffer.from('reg-user:reg-pass-1234').toString('base64')}` || req.headers.authorization === 'Bearer tok-abcdef') return send(200, ['secured']);
        return send(401, { error_code: 401, message: 'Unauthorized' });
      }
      if (path === '/slow/subjects') return void setTimeout(() => send(200, []), 2000);
      if (path === '/html/subjects') return void res.writeHead(200, { 'content-type': 'text/html' }).end('<html>hello</html>');
      if (path === '/subjects' && req.method === 'GET') return send(200, [...new Set(stored.map((s) => s.subject))]);
      if ((m = /^\/schemas\/ids\/(\d+)$/.exec(path))) {
        const s = stored.find((x) => x.id === Number(m![1]));
        return s
          ? send(200, { schema: s.schema, ...(s.schemaType ? { schemaType: s.schemaType } : {}), ...(s.references ? { references: s.references } : {}) })
          : send(404, { error_code: 40403, message: 'Schema not found' });
      }
      if ((m = /^\/schemas\/ids\/(\d+)\/versions$/.exec(path)))
        return send(
          200,
          stored.filter((x) => x.id === Number(m![1])).map((s) => ({ subject: s.subject, version: s.version })),
        );
      if ((m = /^\/subjects\/([^/]+)\/versions\/(latest|\d+)$/.exec(path))) {
        const all = stored.filter((x) => x.subject === decodeURIComponent(m![1]!));
        const s = m[2] === 'latest' ? all[all.length - 1] : all.find((x) => x.version === Number(m![2]));
        return s ? send(200, s) : send(404, { error_code: all.length ? 40402 : 40401, message: all.length ? 'Version not found' : `Subject '${decodeURIComponent(m[1]!)}' not found.` });
      }
      if ((m = /^\/subjects\/([^/]+)\/versions$/.exec(path)) && req.method === 'POST') {
        if (body.schema === 'not a schema') return send(422, { error_code: 42201, message: 'Invalid schema' });
        const same = stored.find((x) => x.subject === decodeURIComponent(m![1]!) && x.schema === body.schema);
        return send(200, { id: same ? same.id : add(decodeURIComponent(m[1]!), body.schema, body.schemaType) });
      }
      if ((m = /^\/compatibility\/subjects\/([^/]+)\/versions\/latest$/.exec(path)) && req.method === 'POST') {
        const all = stored.filter((x) => x.subject === decodeURIComponent(m![1]!));
        if (!all.length) return send(404, { error_code: 40401, message: 'Subject not found' });
        // (the rule of this fake: a schema that names the field "removed" is not compatible)
        const ok = !String(body.schema).includes('removed');
        return send(200, { is_compatible: ok, ...(ok ? {} : { messages: ['{errorType:"READER_FIELD_MISSING_DEFAULT_VALUE"}'] }) });
      }
      send(404, { error_code: 404, message: 'HTTP 404 Not Found' });
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((ok) => server.close(ok));
});

const ORDER = {
  type: 'record',
  name: 'Order',
  namespace: 'com.acme',
  fields: [
    { name: 'id', type: 'long' },
    { name: 'customer', type: 'string' },
    { name: 'note', type: ['null', 'string'], default: null },
    { name: 'status', type: { type: 'enum', name: 'Status', symbols: ['NEW', 'PAID', 'SHIPPED'] }, default: 'NEW' },
    {
      name: 'lines',
      type: {
        type: 'array',
        items: {
          type: 'record',
          name: 'Line',
          fields: [
            { name: 'sku', type: 'string' },
            { name: 'qty', type: 'int' },
            { name: 'price', type: 'double' },
          ],
        },
      },
      default: [],
    },
  ],
};

describe('the Avro codec', () => {
  it('writes the bytes the Avro specification gives', () => {
    const long = parseAvroSchema('"long"');
    expect(avroEncode(long, 0).toString('hex')).toBe('00');
    expect(avroEncode(long, -1).toString('hex')).toBe('01');
    expect(avroEncode(long, 1).toString('hex')).toBe('02');
    expect(avroEncode(long, -2).toString('hex')).toBe('03');
    expect(avroEncode(long, 64).toString('hex')).toBe('8001');
    expect(avroEncode(long, -65).toString('hex')).toBe('8101');
    expect(avroEncode(parseAvroSchema('string'), 'foo').toString('hex')).toBe('06666f6f');
    // the record of the specification: { a: 27, b: "foo" }
    const test = parseAvroSchema({
      type: 'record',
      name: 'test',
      fields: [
        { name: 'a', type: 'long' },
        { name: 'b', type: 'string' },
      ],
    });
    expect(avroEncode(test, { a: 27, b: 'foo' }).toString('hex')).toBe('3606666f6f');
    // its list of longs 3 and 27, and its union ["null","string"] holding null and "a"
    expect(avroEncode(parseAvroSchema({ type: 'array', items: 'long' }), [3, 27]).toString('hex')).toBe('04063600');
    const union = parseAvroSchema(['null', 'string']);
    expect(avroEncode(union, null).toString('hex')).toBe('00');
    expect(avroEncode(union, 'a').toString('hex')).toBe('020261');
    expect(avroEncode(parseAvroSchema('float'), 1.5).toString('hex')).toBe('0000c03f');
    expect(avroEncode(parseAvroSchema('boolean'), true).toString('hex')).toBe('01');
  });

  it('reads back what it wrote: every primitive, records, enums, lists, maps, unions, fixed', () => {
    const schema = parseAvroSchema({
      type: 'record',
      name: 'Everything',
      namespace: 'x.y',
      fields: [
        { name: 'n', type: 'null' },
        { name: 'b', type: 'boolean' },
        { name: 'i', type: 'int' },
        { name: 'l', type: 'long' },
        { name: 'f', type: 'float' },
        { name: 'd', type: 'double' },
        { name: 'raw', type: 'bytes' },
        { name: 's', type: 'string' },
        { name: 'e', type: { type: 'enum', name: 'Suit', symbols: ['HEARTS', 'SPADES'] } },
        { name: 'hash', type: { type: 'fixed', name: 'Md5', size: 4 } },
        { name: 'list', type: { type: 'array', items: 'string' } },
        { name: 'map', type: { type: 'map', values: 'int' } },
        { name: 'u', type: ['null', 'int', 'string', 'Suit', { type: 'array', items: 'int' }] },
        { name: 'again', type: 'x.y.Suit' },
        { name: 'short', type: 'Md5' },
      ],
    });
    const value = {
      n: null,
      b: true,
      i: -123456,
      l: 1234567890123,
      f: 0.5,
      d: -1.25e10,
      raw: Buffer.from([0, 255, 7]).toString('base64'),
      s: 'héllo €',
      e: 'SPADES',
      hash: 'AQIDBA==',
      list: ['a', 'b'],
      map: { one: 1, two: 2 },
      u: [1, 2],
      again: 'HEARTS',
      short: '/////w==',
    };
    expect(avroDecode(schema, avroEncode(schema, value))).toEqual(value);
    for (const u of [null, 7, 'text', 'SPADES']) expect((avroDecode(schema, avroEncode(schema, { ...value, u })) as { u: unknown }).u).toEqual(u);
  });

  it('a long outside the exact numbers is its digits as text, both ways', () => {
    const long = parseAvroSchema('long');
    const big = '9223372036854775807';
    expect(avroDecode(long, avroEncode(long, big))).toBe(big);
    expect(avroDecode(long, avroEncode(long, '-9223372036854775808'))).toBe('-9223372036854775808');
    expect(avroDecode(long, avroEncode(long, 2 ** 40))).toBe(2 ** 40);
    expect(avroDecode(long, avroEncode(long, -(2 ** 40) - 1))).toBe(-(2 ** 40) - 1);
    expect(() => avroEncode(long, '9223372036854775808')).toThrow(/too large for 64 bits/);
    expect(() => avroEncode(parseAvroSchema('int'), 2 ** 31)).toThrow(/too large for 32 bits/);
  });

  it('logical types are their base type: a decimal is base64 bytes, a timestamp a number', () => {
    const schema = parseAvroSchema({
      type: 'record',
      name: 'Payment',
      fields: [
        { name: 'amount', type: { type: 'bytes', logicalType: 'decimal', precision: 9, scale: 2 } },
        { name: 'at', type: { type: 'long', logicalType: 'timestamp-millis' } },
        { name: 'day', type: { type: 'int', logicalType: 'date' } },
        { name: 'ref', type: { type: 'string', logicalType: 'uuid' } },
      ],
    });
    const value = { amount: Buffer.from([0x30, 0x39]).toString('base64'), at: 1764892800000, day: 20427, ref: '3f1c2b0e-0000-4000-8000-000000000001' };
    expect(avroDecode(schema, avroEncode(schema, value))).toEqual(value);
  });

  it('a missing field takes the default of the schema; without one it is an error that names the field', () => {
    const schema = parseAvroSchema(ORDER);
    const bytes = avroEncode(schema, { id: 7, customer: 'ada' });
    expect(avroDecode(schema, bytes)).toEqual({ id: 7, customer: 'ada', note: null, status: 'NEW', lines: [] });
    expect(() => avroEncode(schema, { id: 7 })).toThrow(/\$\.customer: the field is missing and the schema gives it no default \(it wants string\)/);
    // a bytes default is written one character per byte
    const withBytes = parseAvroSchema({
      type: 'record',
      name: 'R',
      fields: [
        { name: 'salt', type: 'bytes', default: 'ÿ\u0001' },
        { name: 'who', type: ['string', 'null'], default: 'nobody' },
      ],
    });
    expect(avroDecode(withBytes, avroEncode(withBytes, {}))).toEqual({ salt: Buffer.from([255, 1]).toString('base64'), who: 'nobody' });
  });

  it('a value that does not fit is a ValidationError with the path of the field', () => {
    const schema = parseAvroSchema(ORDER);
    const bad = (value: unknown) => {
      try {
        avroEncode(schema, value);
      } catch (e) {
        expect((e as { kind?: string }).kind).toBe('ValidationError');
        return (e as Error).message;
      }
      return 'no error';
    };
    expect(bad({ id: 'abc', customer: 'ada' })).toMatch(/^\$\.id: the schema wants long, the value is "abc"/);
    expect(
      bad({
        id: 1,
        customer: 'ada',
        lines: [
          { sku: 'a', qty: 1, price: 2 },
          { sku: 'b', qty: 1.5, price: 2 },
        ],
      }),
    ).toMatch(/^\$\.lines\[1\]\.qty: the schema wants int, the value is 1\.5/);
    expect(bad({ id: 1, customer: 'ada', status: 'LOST' })).toMatch(/^\$\.status: the schema wants com\.acme\.Status, the value is "LOST" \(its symbols: NEW, PAID, SHIPPED\)/);
    expect(bad({ id: 1, customer: 'ada', colour: 'red' })).toMatch(/^\$\.colour: Order has no such field \(it has id, customer, note, status, lines\)/);
    expect(bad({ id: 1, customer: 'ada', note: { a: 1 } })).toMatch(/^\$\.note: the schema wants one of null, string, the value is an object/);
    expect(bad({ id: 1, customer: {} })).toMatch(/^\$\.customer: the schema wants string/);
    expect(bad('text')).toMatch(/^\$: the schema wants com\.acme\.Order/);
    expect(() => avroEncode(parseAvroSchema('bytes'), 'not base64!')).toThrow(/bytes are given as base64 text/);
    expect(() => avroEncode(parseAvroSchema({ type: 'fixed', name: 'F', size: 4 }), 'AQI=')).toThrow(/2 bytes, the type has 4/);
  });

  it('a union takes the plain value (the type is chosen) and the Avro-JSON form', () => {
    const u = parseAvroSchema([
      'null',
      'long',
      'string',
      'boolean',
      {
        type: 'record',
        name: 'Point',
        namespace: 'geo',
        fields: [
          { name: 'x', type: 'int' },
          { name: 'y', type: 'int' },
        ],
      },
      { type: 'map', values: 'string' },
    ]);
    const round = (v: unknown) => avroDecode(u, avroEncode(u, v));
    expect(round(null)).toBe(null);
    expect(round(12)).toBe(12);
    expect(round('12')).toBe('12');
    expect(round(false)).toBe(false);
    expect(round({ x: 1, y: 2 })).toEqual({ x: 1, y: 2 });
    expect(round({ colour: 'red' })).toEqual({ colour: 'red' });
    expect(round({ string: 'x' })).toBe('x');
    expect(round({ long: 5 })).toBe(5);
    expect(round({ 'geo.Point': { x: 3, y: 4 } })).toEqual({ x: 3, y: 4 });
    expect(round({ Point: { x: 3, y: 4 } })).toEqual({ x: 3, y: 4 });
    expect(round({ map: { a: 'b' } })).toEqual({ a: 'b' });
    // the branch index is what a reader sees: "x" is the third type
    expect(avroEncode(u, { string: 'x' }).toString('hex')).toBe('040278');
    expect(avroEncode(u, 'x').toString('hex')).toBe('040278');
    expect(() => avroEncode(u, 1.5)).toThrow(/^\$: the schema wants one of null, long, string, boolean, geo\.Point, map, the value is 1\.5/);
    // with one record in the union, what is wrong inside the record is said
    const opt = parseAvroSchema(['null', { type: 'record', name: 'P', fields: [{ name: 'x', type: 'int' }] }]);
    expect(() => avroEncode(opt, { x: 'nope' })).toThrow(/^\$\.x: the schema wants int/);
    // text where the union has no text type: a number in text is the number
    expect(avroDecode(parseAvroSchema(['null', 'int']), avroEncode(parseAvroSchema(['null', 'int']), '42'))).toBe(42);
    // two records: the one whose fields the value has
    const two = parseAvroSchema([
      { type: 'record', name: 'A', fields: [{ name: 'a', type: 'int' }] },
      { type: 'record', name: 'B', fields: [{ name: 'b', type: 'string' }] },
    ]);
    expect(avroEncode(two, { b: 'x' }).toString('hex')).toBe('020278');
  });

  it('named types: a namespace is inherited, a type may hold itself', () => {
    const list = parseAvroSchema({
      type: 'record',
      name: 'Node',
      namespace: 'org.lists',
      fields: [
        { name: 'value', type: 'int' },
        { name: 'next', type: ['null', 'Node'], default: null },
      ],
    });
    const value = { value: 1, next: { value: 2, next: { value: 3, next: null } } };
    expect(avroDecode(list, avroEncode(list, value))).toEqual(value);
    const nested = parseAvroSchema({
      type: 'record',
      name: 'a.Outer',
      fields: [
        { name: 'inner', type: { type: 'record', name: 'Inner', fields: [{ name: 'k', type: { type: 'enum', name: 'b.Kind', symbols: ['ONE'] } }] } },
        { name: 'same', type: 'a.Inner' },
        { name: 'kind', type: 'b.Kind' },
      ],
    });
    expect(avroDecode(nested, avroEncode(nested, { inner: { k: 'ONE' }, same: { k: 'ONE' }, kind: 'ONE' }))).toEqual({ inner: { k: 'ONE' }, same: { k: 'ONE' }, kind: 'ONE' });
    expect(() => parseAvroSchema({ type: 'record', name: 'R', fields: [{ name: 'x', type: 'Missing' }] })).toThrow(/the type Missing is not defined in it/);
    expect(() => parseAvroSchema('{ not json')).toThrow(/it is not JSON/);
    expect(() => parseAvroSchema({ type: 'record', fields: [] })).toThrow(/has no name/);
  });

  it('reads a list written in blocks with their sizes, and refuses a payload of another schema', () => {
    const list = parseAvroSchema({ type: 'array', items: 'long' });
    // a block of -2 entries (so: 2, and its size of 2 bytes follows), then a block of 1, then the end
    expect(avroDecode(list, Buffer.from('03040236020800', 'hex'))).toEqual([1, 27, 4]);
    const schema = parseAvroSchema(ORDER);
    expect(() => avroDecode(schema, Buffer.from('0206', 'hex'))).toThrow(/The payload ends before \$\.customer/);
    expect(() => avroDecode(parseAvroSchema('int'), Buffer.from('0202', 'hex'))).toThrow(/1 more bytes than the schema describes/);
    // a count that no payload of this size can hold
    expect(() => avroDecode(parseAvroSchema({ type: 'array', items: 'null' }), Buffer.from('fefffffffffff701', 'hex'))).toThrow(/more than 1000000 entries/);
  });
});

describe('the registry client', () => {
  it('reads a schema by id once, the latest and a version of a subject, and the subjects', async () => {
    const id = add('orders-value', ORDER);
    add('orders-value', { ...ORDER, fields: [...ORDER.fields, { name: 'extra', type: 'string', default: '' }] });
    const registry = new SchemaRegistry({ url: `${base}/` });
    const before = requests.length;
    const s = await registry.schemaById(id);
    expect(s).toMatchObject({ id, schemaType: 'AVRO' });
    expect(JSON.parse(s.schema).name).toBe('Order');
    await registry.schemaById(id);
    expect(requests.slice(before).map((r) => r.url)).toEqual([`/schemas/ids/${id}`]);
    const latest = await registry.latestSchema('orders-value');
    expect(latest).toMatchObject({ id: id + 1, subject: 'orders-value', version: 2 });
    expect(await registry.schemaVersion('orders-value', 1)).toMatchObject({ id, version: 1 });
    expect(await registry.subjects()).toContain('orders-value');
    // the latest schema is remembered for a while
    const n = requests.length;
    await registry.latestSchema('orders-value');
    expect(requests.length).toBe(n);
  });

  it('the cache of schemas by id is bounded', async () => {
    const a = add('cache-a', '"string"');
    const b = add('cache-b', '"int"');
    const registry = new SchemaRegistry({ url: base, cacheSize: 1 });
    await registry.schemaById(a);
    await registry.schemaById(b);
    const before = requests.length;
    await registry.schemaById(b);
    expect(requests.length).toBe(before);
    await registry.schemaById(a);
    expect(requests.length).toBe(before + 1);
  });

  it('registers a schema and checks compatibility', async () => {
    const registry = new SchemaRegistry({ url: base });
    const { id } = await registry.register('payments-value', { type: 'record', name: 'Payment', fields: [{ name: 'amount', type: 'double' }] });
    expect(id).toBeGreaterThan(0);
    expect((await registry.register('payments-value', { type: 'record', name: 'Payment', fields: [{ name: 'amount', type: 'double' }] })).id).toBe(id);
    expect(requests.at(-1)).toMatchObject({ method: 'POST', url: '/subjects/payments-value/versions', body: { schemaType: 'AVRO' } });
    expect(
      await registry.checkCompatibility('payments-value', {
        type: 'record',
        name: 'Payment',
        fields: [
          { name: 'amount', type: 'double' },
          { name: 'tip', type: 'double', default: 0 },
        ],
      }),
    ).toEqual({ compatible: true, messages: [] });
    const no = await registry.checkCompatibility('payments-value', '{"type":"record","name":"Payment","fields":[{"name":"removed","type":"int"}]}', 'AVRO');
    expect(no.compatible).toBe(false);
    expect(no.messages[0]).toMatch(/READER_FIELD_MISSING_DEFAULT_VALUE/);
    expect(await registry.checkCompatibility('never-seen', '"string"')).toEqual({ compatible: true, messages: ['The subject never-seen has no schema yet: this would be its first version.'] });
    await expect(registry.register('payments-value', 'not a schema')).rejects.toMatchObject({ kind: 'ValidationError', message: expect.stringMatching(/answered 422 .*Invalid schema/) });
  });

  it('sends basic auth or a bearer token, and never shows them', async () => {
    expect(await new SchemaRegistry({ url: `${base}/secure`, username: 'reg-user', password: 'reg-pass-1234' }).subjects()).toEqual(['secured']);
    expect(await new SchemaRegistry({ url: `${base}/secure`, token: 'tok-abcdef' }).subjects()).toEqual(['secured']);
    // credentials in the url are taken out of it
    const inUrl = new SchemaRegistry({ url: base.replace('http://', 'http://reg-user:reg-pass-1234@') + '/secure' });
    expect(inUrl.base).toBe(`${base}/secure`);
    expect(await inUrl.subjects()).toEqual(['secured']);
    const err = await new SchemaRegistry({ url: `${base}/secure`, username: 'reg-user', password: 'wrong-pass-9999' }).subjects().catch((e) => e);
    expect(err.kind).toBe('AuthenticationError');
    expect(err.message).toMatch(/answered 401/);
    expect(JSON.stringify(err)).not.toMatch(/wrong-pass-9999|cmVnLXVzZXI/);
  });

  it('says what is wrong: an unknown subject or id, a registry that is not there, one that is slow, one that is something else', async () => {
    const registry = new SchemaRegistry({ url: base });
    await expect(registry.latestSchema('nothing-value')).rejects.toMatchObject({ kind: 'ValidationError', message: expect.stringMatching(/answered 404 .*Subject 'nothing-value' not found/) });
    await expect(registry.schemaById(999999)).rejects.toMatchObject({ kind: 'ValidationError', message: expect.stringMatching(/Schema not found/) });
    await expect(registry.schemaById(-1)).rejects.toThrow(/A schema id is a whole number/);
    await expect(new SchemaRegistry({ url: 'http://127.0.0.1:1' }).subjects()).rejects.toMatchObject({ kind: 'NetworkError', message: expect.stringMatching(/could not be reached/) });
    await expect(new SchemaRegistry({ url: `${base}/slow`, timeoutMs: 150 }).subjects()).rejects.toMatchObject({
      kind: 'TimeoutError',
      message: expect.stringMatching(/did not answer within 150 ms/),
    });
    await expect(new SchemaRegistry({ url: `${base}/html` }).subjects()).rejects.toThrow(/not JSON: check that the url is a schema registry/);
    expect(() => new SchemaRegistry({ url: 'kafka://x' })).toThrow(/starts with http/);
    const stop = new AbortController();
    stop.abort();
    await expect(new SchemaRegistry({ url: `${base}/slow` }).subjects(stop.signal)).rejects.toMatchObject({ kind: 'CancelledError' });
  });
});

describe('the wire format', () => {
  it('Avro: magic byte, schema id, the value; decoded with its subject', async () => {
    const id = add('framed-value', ORDER);
    const registry = new SchemaRegistry({ url: base });
    const value = { id: 42, customer: 'ada', note: 'fragile', status: 'PAID', lines: [{ sku: 'A-1', qty: 2, price: 9.5 }] };
    const bytes = await encodeFramed(value, { subject: 'framed-value' }, registry);
    expect(bytes[0]).toBe(0);
    expect(bytes.readUInt32BE(1)).toBe(id);
    expect(isFramed(bytes)).toBe(true);
    expect(await decodeFramed(bytes, registry)).toEqual({ schemaId: id, schemaType: 'AVRO', value, subject: 'framed-value' });
    // by id, and read by a registry client that has seen nothing yet (the subject is asked for)
    const byId = await encodeFramed({ id: 1, customer: 'bob' }, { schemaId: id }, registry);
    expect(await decodeFramed(byId, new SchemaRegistry({ url: base }))).toEqual({
      schemaId: id,
      schemaType: 'AVRO',
      value: { id: 1, customer: 'bob', note: null, status: 'NEW', lines: [] },
      subject: 'framed-value',
    });
    await expect(encodeFramed({ id: 1 }, { subject: 'framed-value' }, registry)).rejects.toMatchObject({
      kind: 'ValidationError',
      message: expect.stringMatching(/^\$\.customer: the field is missing/),
    });
    await expect(encodeFramed({}, {}, registry)).rejects.toThrow(/subject: \(its latest schema\) or schemaId:/);
  });

  it('a message without the magic byte is not decoded, and is no error', async () => {
    const registry = new SchemaRegistry({ url: base });
    const before = requests.length;
    expect(await decodeFramed(Buffer.from('{"plain":"json"}'), registry)).toBeUndefined();
    expect(await decodeFramed(Buffer.from([0, 1, 2]), registry)).toBeUndefined();
    expect(await decodeFramed(Buffer.alloc(0), registry)).toBeUndefined();
    expect(await decodeFramed(null, registry)).toBeUndefined();
    expect(requests.length).toBe(before);
    // framed, but the id is not in the registry: that is an error
    await expect(decodeFramed(Buffer.from([0, 0, 0xff, 0xff, 0xff, 1]), registry)).rejects.toMatchObject({ kind: 'ValidationError' });
  });

  it('JSON Schema: the payload is JSON, checked against the schema when written', async () => {
    const id = add(
      'users-value',
      {
        $schema: 'http://json-schema.org/draft-07/schema#',
        type: 'object',
        required: ['name'],
        additionalProperties: false,
        properties: { name: { type: 'string' }, age: { type: 'integer', minimum: 0 }, tags: { type: 'array', items: { type: 'string' } } },
      },
      'JSON',
    );
    const registry = new SchemaRegistry({ url: base });
    const bytes = await encodeFramed({ name: 'ada', age: 36 }, { subject: 'users-value' }, registry);
    expect(bytes.subarray(5).toString()).toBe('{"name":"ada","age":36}');
    expect(await decodeFramed(bytes, registry)).toEqual({ schemaId: id, schemaType: 'JSON', value: { name: 'ada', age: 36 }, subject: 'users-value' });
    const err = await encodeFramed({ age: -1, tags: ['a', 2] }, { schemaId: id }, registry).catch((e) => e);
    expect(err.kind).toBe('ValidationError');
    expect(err.message).toMatch(/does not fit JSON Schema/);
    expect(err.message).toMatch(/\$ must have required property 'name'/);
    expect(err.message).toMatch(/\$\.age must be >= 0/);
    expect(err.message).toMatch(/\$\.tags\[1\] must be string/);
    await expect(decodeFramed(Buffer.concat([bytes.subarray(0, 5), Buffer.from('not json')]), registry)).rejects.toThrow(/its payload is not JSON/);
  });

  const PROTO = `syntax = "proto3";
package shop.v1;
import "google/protobuf/timestamp.proto";

enum Channel { WEB = 0; STORE = 1; }
message Ignored { string x = 1; }
message Order {
  message Line { string sku = 1; int32 qty = 2; }
  int64 order_id = 1;
  string customer = 2;
  repeated Line lines = 3;
  Channel channel = 4;
  bytes blob = 5;
  google.protobuf.Timestamp placed_at = 6;
  map<string, Line> by_sku = 7;
}
`;

  it('Protobuf: the message index picks the message; field names as written, int64 as text, enums by name', async () => {
    const id = add('shop-value', PROTO, 'PROTOBUF');
    const registry = new SchemaRegistry({ url: base });
    const value = {
      order_id: '9007199254740993',
      customer: 'ada',
      lines: [{ sku: 'A', qty: 2 }],
      channel: 'STORE',
      blob: 'AQID',
      placed_at: { seconds: '1764892800', nanos: 5 },
      by_sku: { A: { sku: 'A', qty: 2 } },
    };
    const bytes = await encodeFramed(value, { subject: 'shop-value', message: 'Order' }, registry);
    expect(bytes.readUInt32BE(1)).toBe(id);
    // message indexes: one index, the second message (zigzag: 02 02)
    expect(bytes.subarray(5, 7).toString('hex')).toBe('0202');
    expect(await decodeFramed(bytes, registry)).toEqual({ schemaId: id, schemaType: 'PROTOBUF', value, subject: 'shop-value' });
    // the first message is a single zero byte, and the default
    const first = await encodeFramed({ x: 'hi' }, { schemaId: id }, registry);
    expect(first.subarray(5).toString('hex')).toBe('000a026869');
    expect((await decodeFramed(first, registry))!.value).toEqual({ x: 'hi' });
    // a nested message: [1, 0]
    const nested = await encodeFramed({ sku: 'B', qty: 1 }, { schemaId: id, message: 'shop.v1.Order.Line' }, registry);
    expect(nested.subarray(5, 8).toString('hex')).toBe('040200');
    expect((await decodeFramed(nested, registry))!.value).toEqual({ sku: 'B', qty: 1 });
    expect((await decodeFramed(await encodeFramed({ sku: 'C' }, { schemaId: id, messageIndex: [1, 0] }, registry), registry))!.value).toEqual({ sku: 'C', qty: 0 });
    await expect(encodeFramed({ customer: 'ada', colour: 'red' }, { schemaId: id, message: 'Order' }, registry)).rejects.toMatchObject({
      kind: 'ValidationError',
      message: expect.stringMatching(/^\$\.colour: Order has no such field/),
    });
    await expect(encodeFramed({ lines: [{ sku: 'A', size: 1 }] }, { schemaId: id, message: 'Order' }, registry)).rejects.toThrow(/^\$\.lines\[0\]\.size: Line has no such field/);
    await expect(encodeFramed({ x: 'hi' }, { schemaId: id, message: 'Nope' }, registry)).rejects.toThrow(/has no message named Nope/);
    await expect(encodeFramed({ x: 'hi' }, { schemaId: id, messageIndex: [9] }, registry)).rejects.toThrow(/has no message at index \[9\]/);
  });

  it('a schema that needs another subject is refused with a message that says so', async () => {
    const registry = new SchemaRegistry({ url: base });
    const proto = add('ref-proto-value', 'syntax = "proto3";\nimport "common/money.proto";\nmessage Price { common.Money amount = 1; }\n', 'PROTOBUF', [
      { name: 'common/money.proto', subject: 'money', version: 1 },
    ]);
    await expect(encodeFramed({}, { schemaId: proto }, registry)).rejects.toMatchObject({
      kind: 'ValidationError',
      message: expect.stringMatching(/imports common\/money\.proto\. Schema references are not followed here/),
    });
    const avro = add('ref-avro-value', { type: 'record', name: 'Price', fields: [{ name: 'amount', type: 'com.acme.Money' }] }, undefined, [{ name: 'com.acme.Money', subject: 'money', version: 1 }]);
    await expect(encodeFramed({}, { schemaId: avro }, registry)).rejects.toThrow(/uses types of money\. Schema references are not followed here/);
    const json = add('ref-json-value', { type: 'object', properties: { amount: { $ref: 'money.json#/definitions/Money' } } }, 'JSON', [{ name: 'money.json', subject: 'money', version: 1 }]);
    await expect(encodeFramed({ amount: 1 }, { schemaId: json }, registry)).rejects.toThrow(/has a \$ref to another schema\. Schema references are not followed here/);
  });
});
