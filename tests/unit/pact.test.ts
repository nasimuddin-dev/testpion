import { describe, expect, it } from 'vitest';
import { collectionToPact, isPact, lintTestFile, type Collection } from '@testpion/core';
import { matchBody, matchHeaders, normalizeRules, pactPath } from '../../packages/core/src/contracts/pact-match.js';
import { loadTestsFromFile } from '../../packages/core/src/runner/loader.js';

const load = async (pact: unknown) => {
  const out = [];
  for await (const t of loadTestsFromFile('web-orders.json', JSON.stringify(pact))) out.push(t);
  return out as any[];
};
const wrong = (expected: unknown, actual: unknown, rules: unknown = {}) => matchBody(expected, actual, normalizeRules(rules)).map((m) => `${m.path}: ${m.message}`);

describe('the matching rules', () => {
  it('reads paths with names, brackets, numbers and stars', () => {
    expect(pactPath("$.items[*]['a.b'][0].c-d")).toEqual(['items', '*', 'a.b', 0, 'c-d']);
    expect(pactPath('$')).toEqual([]);
    expect(pactPath("$['x']")).toEqual(['x']);
  });

  it('without a rule: what is expected must be equal, what is more is allowed, a list has its length', () => {
    expect(wrong({ a: 1 }, { a: 1, b: 2 })).toEqual([]);
    expect(wrong({ a: 1 }, { a: '1' })).toEqual(['$.a: expected 1, got "1"']);
    expect(wrong({ a: { b: 1 } }, { a: {} })).toEqual(['$.a.b: is missing']);
    expect(wrong([1, 2], [1])).toEqual(['$: expected 2 entries, got 1']);
    expect(wrong({ a: null }, { a: null })).toEqual([]);
    expect(wrong({ a: null }, { a: 0 })).toHaveLength(1);
  });

  it('type goes down to everything below, a deeper rule wins, equality ends it', () => {
    const rules = { '$': { match: 'type' }, '$.kind': { match: 'equality' }, '$.items': { match: 'type', min: 1 }, '$.items[*].id': { match: 'integer' }, '$.code': { match: 'regex', regex: '^[A-Z]{3}$' } };
    const expected = { kind: 'order', code: 'ABC', items: [{ id: 1, name: 'x' }], total: 5 };
    expect(wrong(expected, { kind: 'order', code: 'XYZ', items: [{ id: 9, name: 'y' }, { id: 10, name: 'z' }], total: 7.5 }, rules)).toEqual([]);
    expect(wrong(expected, { kind: 'other', code: 'xyz', items: [{ id: 9.5, name: 'y' }, { id: 1 }], total: 'much' }, rules)).toEqual([
      '$.kind: expected "order", got "other"',
      '$.code: "xyz" does not match /^[A-Z]{3}$/',
      '$.items[0].id: expected a whole number, got 9.5',
      '$.items[1].name: is missing',
      '$.total: expected a number like 5, got a string: "much"',
    ]);
    expect(wrong(expected, { ...expected, items: [] }, rules)).toEqual(['$.items: expected at least 1 entries, got 0']);
  });

  it('dates in a Java format, versions, text parts, OR, maps and lists that must contain an entry', () => {
    const one = (m: object, v: unknown) => wrong('x', v, { $: { matchers: [m] } });
    expect(one({ match: 'timestamp', timestamp: "yyyy-MM-dd'T'HH:mm:ss.SSSXXX" }, '2026-12-23T10:11:12.123+01:00')).toEqual([]);
    expect(one({ match: 'timestamp', timestamp: "yyyy-MM-dd'T'HH:mm:ss" }, '2026-13-23T10:11:12')).toHaveLength(1);
    expect(one({ match: 'date' }, '2026-12-23')).toEqual([]);
    expect(one({ match: 'date', format: 'QQ' }, '2026')[0]).toContain('"QQ" is not supported');
    expect(one({ match: 'semver' }, '1.2')).toHaveLength(1);
    expect(one({ match: 'include', value: 'lo' }, 'hello')).toEqual([]);
    expect(wrong('x', null, { $: { combine: 'OR', matchers: [{ match: 'type' }, { match: 'null' }] } })).toEqual([]);
    expect(wrong({ a: { n: 1 } }, { z: { n: 2 }, y: { n: 'no' } }, { $: { match: 'values' }, '$.*.n': { match: 'integer' } })).toEqual(['$.y.n: expected a whole number, got "no"']);
    const variants = [{ index: 0, rules: { '$.href': { matchers: [{ match: 'regex', regex: '^http' }] } } }];
    const contains = { $: { matchers: [{ match: 'arrayContains', variants }] } };
    expect(wrong([{ rel: 'self', href: 'http://a' }], [{ rel: 'x', href: 'y' }, { rel: 'self', href: 'http://b' }], contains)).toEqual([]);
    expect(wrong([{ rel: 'self', href: 'http://a' }], [{ rel: 'x', href: 'y' }], contains)).toHaveLength(1);
  });

  it('a rule it does not know fails: nothing counts as checked that was not', () => {
    expect(wrong(1, 1, { $: { match: 'protobuf' } })).toEqual(['$: the rule "protobuf" is not supported, so this value was not checked']);
  });

  it('headers: names in any case, a charset nobody asked for is fine', () => {
    const h: Array<[string, string]> = [['content-type', 'application/json; charset=utf-8'], ['x-id', '12']];
    expect(matchHeaders({ 'Content-Type': 'application/json', 'X-Id': '7' }, h, normalizeRules({ 'X-Id': { match: 'regex', regex: '^\\d+$' } }))).toEqual([]);
    expect(matchHeaders({ 'Content-Type': 'application/json; charset=latin1', Location: '/x' }, h, {}).map((m) => m.path)).toEqual(['header Content-Type', 'header Location']);
  });
});

describe('a Pact file as a test file', () => {
  const of = (version: string, interactions: unknown[], more = {}) => ({ consumer: { name: 'web' }, provider: { name: 'orders' }, interactions, metadata: { pactSpecification: { version } }, ...more });

  it('specification 2: query text, one flat map of rules, one state', async () => {
    const [t] = await load(
      of('2.0.0', [
        {
          description: 'an order',
          providerState: 'order 10 exists',
          request: { method: 'get', path: '/orders/10', query: 'full=true&x=a%20b', headers: { Accept: 'application/json' } },
          response: { status: 200, headers: { 'X-Id': '1' }, body: { id: 10 }, matchingRules: { '$.body.id': { match: 'type' }, '$.headers.X-Id': { match: 'regex', regex: '\\d+' } } },
        },
      ]),
    );
    expect(t.name).toBe('an order (order 10 exists)');
    expect(t.request).toMatchObject({ method: 'GET', url: '{{baseUrl}}/orders/10?full=true&x=a%20b' });
    expect(t.preRequestScript).toContain('"name":"order 10 exists"');
    expect(t.assertions).toEqual([
      { type: 'status', expected: 200 },
      expect.objectContaining({ type: 'pact', body: { id: 10 }, rules: { '$.id': { combine: 'AND', matchers: [{ match: 'type' }] } }, headerRules: { 'X-Id': { combine: 'AND', matchers: [{ match: 'regex', regex: '\\d+' }] } } }),
    ]);
  });

  it('specification 3 and 4: lists, typed bodies, a class of status; a message and a file are said not to be checked', async () => {
    const [three] = await load(of('3.0.0', [{ description: 'search', providerStates: [{ name: 'a' }, { name: 'b', params: { n: 1 } }], request: { method: 'GET', path: '/s', query: { q: ['x', 'y z'] } }, response: { status: 200 } }]));
    expect(three.request.url).toBe('{{baseUrl}}/s?q=x&q=y%20z');
    expect(three.name).toBe('search (a, b)');
    const four = await load(
      of('4.0', [
        { type: 'Synchronous/HTTP', description: 'new', request: { method: 'POST', path: '/o', body: { content: { a: 1 }, contentType: 'application/json', encoded: false } }, response: { status: 201, matchingRules: { status: { $: { matchers: [{ match: 'statusCode', status: 'success' }] } } } } },
        { type: 'Asynchronous/Messages', description: 'event' },
        { type: 'Synchronous/HTTP', description: 'upload', request: { method: 'POST', path: '/f', body: { content: '/9j/4AA=', encoded: 'base64' } }, response: { status: 200 } },
        { type: 'Synchronous/HTTP', description: 'later', pending: true, request: { method: 'GET', path: '/x' }, response: { status: 200 } },
      ]),
    );
    expect(four[0].request.body).toEqual({ type: 'json', content: '{"a":1}' });
    expect(four[0].request.headers).toMatchObject([{ key: 'Content-Type', value: 'application/json' }]);
    expect(four[0].assertions[0]).toEqual({ type: 'status', expected: '2xx' });
    expect(four.slice(1).map((t) => [t.name, t.skip])).toEqual([
      ['event (a message, not an HTTP call: not checked)', true],
      ['upload (its request body is a file: not checked)', true],
      ['later (pending)', true],
    ]);
  });

  it('is known by its form, has no lint problems, and an interaction without a request is refused by its name', async () => {
    const p = of('2.0.0', []);
    expect(isPact(p)).toBe(true);
    expect(isPact({ tests: [] })).toBe(false);
    expect(lintTestFile(JSON.stringify(p, null, 2))).toEqual([]);
    await expect(load(of('2.0.0', [{ description: 'odd' }]))).rejects.toThrow(/Interaction 1 \("odd"\) has no request/);
  });
});

describe('a contract from saved examples', () => {
  const c = (items: unknown[], variables: unknown[] = []) => ({ id: 'c', name: 'Orders API', variables, items }) as unknown as Collection;
  const example = (over = {}) => ({ id: 'e', name: 'found', status: 200, headers: [{ key: 'Content-Type', value: 'application/json; charset=utf-8' }, { key: 'Date', value: 'now' }], body: '{"id":10,"token":"abc"}', ...over });

  it('one interaction per example, by type; secrets, automatic headers and what has no value stay out', async () => {
    const { text, notes, interactions } = collectionToPact(
      c(
        [
          { kind: 'folder', id: 'f', name: 'Orders', items: [{ kind: 'http', id: 'r', name: 'Get', request: { method: 'GET', url: '{{baseUrl}}/orders/{{id}}?full=true', headers: [{ key: 'Authorization', value: 'Bearer s3cret' }, { key: 'Accept', value: 'application/json' }, { key: 'User-Agent', value: 'x' }] }, examples: [example()] }] },
          { kind: 'http', id: 'r2', name: 'Other', request: { method: 'GET', url: '{{baseUrl}}/x/{{nope}}' }, examples: [example({ name: 'e2' })] },
          { kind: 'http', id: 'r3', name: 'No example', request: { method: 'GET', url: '{{baseUrl}}/y' } },
        ],
        [{ key: 'id', value: '10' }, { key: 'baseUrl', value: 'https://api.example.com/v1' }],
      ),
      { consumer: 'web' },
    );
    const p = JSON.parse(text);
    expect(interactions).toBe(1);
    expect(p).toMatchObject({ consumer: { name: 'web' }, provider: { name: 'Orders API' } });
    expect(p.interactions[0]).toMatchObject({ description: 'Orders / Get: found', request: { method: 'GET', path: '/v1/orders/10', query: { full: ['true'] }, headers: { Accept: 'application/json' } }, response: { status: 200, headers: { 'Content-Type': 'application/json' } } });
    expect(text).not.toContain('s3cret');
    expect(text).not.toContain('"abc"');
    expect(text).not.toContain('User-Agent');
    expect(notes).toEqual([expect.stringContaining('{{nope}} has no value'), '1 request without a saved example']);
    // what it writes is read back as tests
    expect((await load(p)).map((t) => t.request.url)).toEqual(['{{baseUrl}}/v1/orders/10?full=true']);
    expect(() => collectionToPact(c([]))).toThrow(/no HTTP request has a saved example/);
  });
});
