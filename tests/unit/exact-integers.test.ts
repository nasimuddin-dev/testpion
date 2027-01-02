/** Whole numbers too long for JavaScript (ids of 17 digits and more) keep their digits where a value is shown or handed on. */
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { bodyFormats } from '../../apps/desktop/src/components/output/response-specs';
import { jsonForView, mapBigInts, parseJsonForView, objectsToCsv, quoteLongIntegers, selectExact, selectInView, selectionValue, stringifyView } from '@testpion/shared';
import { jq } from '@testpion/shared/jq';
import { extractValue, flowFromExchanges, runScript } from '../../packages/core/src/index.js';

const ID = '9007199254740993';
const BODY = `{"id": ${ID}, "neg": -1234567890123456789, "small": 42, "pi": 0.1234567890123456789, "big": 1e25, "safe": 9007199254740991,
  "note": "order 9007199254740993 \\" 1234567890123456789", "items": [{"id": 9007199254740995, "name": "a"}, {"id": 7, "name": "b"}], "__proto__": {"id": ${ID}}}`;
const src = { body: JSON.parse(BODY) as unknown, text: BODY };

describe('quoteLongIntegers', () => {
  it('quotes only whole numbers JavaScript cannot hold, outside texts', () => {
    expect(quoteLongIntegers(BODY)).toBe(
      BODY.replace(`"id": ${ID}, "neg": -1234567890123456789`, `"id": "${ID}", "neg": "-1234567890123456789"`)
        .replace('"id": 9007199254740995', '"id": "9007199254740995"')
        .replace(`"__proto__": {"id": ${ID}}`, `"__proto__": {"id": "${ID}"}`),
    );
    expect(quoteLongIntegers('[1,2]')).toBe('[1,2]');
  });

  it('reads a long text with escapes in linear time', () => {
    const text = `{"a": "${'\\"x'.repeat(400_000)}", "id": ${ID}}`;
    const t0 = performance.now();
    expect(quoteLongIntegers(text).endsWith(`"id": "${ID}"}`)).toBe(true);
    expect(performance.now() - t0).toBeLessThan(1500);
  });
});

describe('extract', () => {
  it('takes a long id with all its digits, by JSONPath, JMESPath and jq; other values stay as they are', () => {
    expect(extractValue('$.id', src)).toBe(ID);
    expect(extractValue('$.neg', src)).toBe('-1234567890123456789');
    expect(extractValue({ jmespath: 'id' }, src)).toBe(ID);
    expect(extractValue({ jq: '.items[] | select(.name == "a") | .id' }, src)).toBe('9007199254740995');
    expect(extractValue({ jsonpath: '$.items[*].id', match: 'all' }, src)).toEqual(['9007199254740995', 7]);
    expect(extractValue('$.items[0]', src)).toEqual({ id: '9007199254740995', name: 'a' });
    expect(extractValue('$.small', src)).toBe(42);
    expect(extractValue('$.safe', src)).toBe(9007199254740991);
    expect(extractValue('$.big', src)).toBe(1e25);
    expect(extractValue('$.pi', src)).toBe(0.12345678901234568);
  });

  it('keeps the first result when the condition is on the number itself, or the text is not where the body came from', () => {
    expect(selectExact(BODY, src.body, (b) => (b as { id: unknown }).id === Number(ID) && (b as { id: unknown }).id)).toBe(Number(ID));
    expect(extractValue('$.id', { body: src.body, text: 'id 12345678901234567890' })).toBe(Number(ID));
    expect(extractValue('$.id', { body: src.body, text: '{"id": 12345678901234567890}' })).toBe(Number(ID));
    // nested far deeper than a walk can go: the value is there, rounded, and nothing throws
    const deep = `{"id": ${ID}, "a": ${'['.repeat(50_000)}${']'.repeat(50_000)}}`;
    expect((extractValue('$', { body: JSON.parse(deep), text: deep }) as { id: number }).id).toBe(Number(ID));
  });
});

describe('a script', () => {
  const run = async (code: string) => runScript(code, { vars: {}, response: { status: 200, headers: [], body: BODY, time: 1 } } as never);
  it('json({ exact: true }) gives long ids as texts; json() stays what Postman gives', async () => {
    const r = await run(`tp.test('exact', () => { const j = tp.response.json({ exact: true }); tp.expect(j.id).to.equal('${ID}'); tp.expect(j.items[1].id).to.equal(7); tp.expect(j.note).to.include('${ID} "'); tp.expect(j.pi).to.equal(0.1234567890123456789); });
tp.test('as before', () => { tp.expect(tp.response.json().id).to.equal(Number('${ID}')); });`);
    expect(r.error).toBeFalsy();
    expect(r.tests.map((t) => [t.name, t.passed, t.message])).toEqual([['exact', true, undefined], ['as before', true, undefined]]);
  });
});

describe('the views', () => {
  const view = parseJsonForView(BODY) as Record<string, unknown>;
  it('hold a long number as a BigInt, show it with its digits, and give back the plain value for a check', () => {
    expect(view.id).toBe(BigInt(ID));
    expect(view.small).toBe(42);
    expect(Object.getPrototypeOf(view)).toBe(Object.prototype);
    expect(stringifyView(view.items)).toBe('[{"id":9007199254740995,"name":"a"},{"id":7,"name":"b"}]');
    expect(mapBigInts(view, Number)).toEqual(src.body);
    expect(jsonForView({ json: src.body, bodyPreview: BODY })).toEqual(view);
    expect(jsonForView({ json: undefined, bodyPreview: 'x' })).toBeUndefined();
    const plain = { a: [1, 2] };
    expect(jsonForView({ json: plain, bodyPreview: '{"a":[1,2]}' })).toBe(plain);
  });

  it('a jq filter of the tree reads it too', () => {
    expect(selectInView(view, (b) => jq('.items[].id', b))).toEqual([9007199254740995n, 7]);
  });

  it('a selected long number becomes a variable with all its digits, now and after the next send', () => {
    expect(selectionValue(ID, { kind: 'body', text: BODY, json: { id: BigInt(ID) }, before: '"id": ' })).toEqual({ name: 'id', value: ID, read: 'tp.response.json({ exact: true }).id' });
  });
});

describe('downloads and recorded flows', () => {
  it('a downloaded body and table have the digits that were received', () => {
    const body = `{"rows":[{"id":${ID},"owner":{"id":9007199254740995}}]}`;
    const r = { status: 200, headers: [], contentType: 'application/json', bodyPreview: body, json: JSON.parse(body), url: 'http://x.test/rows', cookies: [], timeline: [] };
    const made = Object.fromEntries(bodyFormats(r as never, { method: 'GET' } as never).filter((f) => f.key.startsWith('json')).map((f) => [f.key, f.build!()]));
    expect(made['json-min']).toBe(body);
    expect(made.json).toBe(`{\n  "rows": [\n    {\n      "id": ${ID},\n      "owner": {\n        "id": 9007199254740995\n      }\n    }\n  ]\n}\n`);
    expect(objectsToCsv((parseJsonForView(body) as { rows: unknown[] }).rows)).toBe(`id,owner\r\n${ID},"{""id"":9007199254740995}"\r\n`);
  });

  it('a long id of one answer is found in the next address and body, and one that stays is written as it was', () => {
    const json = { 'content-type': 'application/json' };
    const at = (i: number) => new Date(1_700_000_000_000 + i * 1000).toISOString();
    const flow = flowFromExchanges([
      { id: 'a', method: 'POST', url: 'http://api.test/orders', startedAt: at(0), requestHeaders: json, requestBody: '{"shop":1234567890123456789}', status: 201, responseHeaders: json, responseBody: `{"id":${ID}}`, contentType: 'application/json' },
      { id: 'b', method: 'GET', url: `http://api.test/orders/${ID}`, startedAt: at(1), requestHeaders: {}, status: 200, responseHeaders: json, responseBody: '{"ok":true}', contentType: 'application/json' },
      { id: 'c', method: 'POST', url: 'http://api.test/payments', startedAt: at(2), requestHeaders: json, requestBody: `{"orderId":${ID},"amount":5}`, status: 201, responseHeaders: json, responseBody: '{"ok":true}', contentType: 'application/json' },
    ] as never);
    const text = JSON.stringify(parse(flow.text));
    expect(text).toContain('"extract":{"orderId":"$.id"}');
    expect(text).toContain('/orders/{{orderId}}');
    expect(text).toMatch(/orderId\\": \{\{orderId\}\}/);
    expect(text).toContain('1234567890123456789');
    expect(text).not.toMatch(/9007199254740992|1234567890123456800/);
  });
});
