import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import {
  applyThinkTimes,
  exchangeKind,
  flowWithThinkTimes,
  groupTransactions,
  harFlowWithThinkTimes,
  type ThinkTimeSourceExchange,
  type TimedExchange,
} from '../../packages/core/src/load/think-times.js';
import { flowFromExchanges } from '../../packages/core/src/runner/flow-from-exchanges.js';
import { transactionsOf } from '../../packages/core/src/runner/load-keys.js';
import type { TestCase } from '../../packages/core/src/model/types.js';

const T0 = Date.UTC(2026, 11, 5, 9, 0, 0);
const SHOP = 'https://shop.test';

// A person opens the shop, looks at it for 4.2 s, searches (two calls), waits 12 s and opens the checkout page, which
// posts an order; then they leave the tab open for two minutes and log out.
const visit: TimedExchange[] = [
  { id: 'home', startedAt: T0, method: 'GET', url: `${SHOP}/`, status: 200, resourceType: 'document', durationMs: 120 },
  { id: 'css', startedAt: T0 + 150, method: 'GET', url: `${SHOP}/app.css`, status: 200, resourceType: 'stylesheet', referer: `${SHOP}/`, durationMs: 30 },
  { id: 'me', startedAt: T0 + 300, method: 'GET', url: `${SHOP}/api/me`, status: 200, resourceType: 'fetch', referer: `${SHOP}/`, durationMs: 100 },
  { id: 'search', startedAt: T0 + 4600, method: 'GET', url: `${SHOP}/api/search?q=cat`, status: 200, resourceType: 'xhr', referer: `${SHOP}/`, durationMs: 200 },
  { id: 'suggest', startedAt: T0 + 4900, method: 'GET', url: `${SHOP}/api/suggest?q=cat`, status: 200, resourceType: 'xhr', referer: `${SHOP}/`, durationMs: 100 },
  { id: 'checkout', startedAt: T0 + 17_000, method: 'GET', url: `${SHOP}/checkout/8841`, status: 200, resourceType: 'document', referer: `${SHOP}/`, durationMs: 150 },
  { id: 'late-img', startedAt: T0 + 17_100, method: 'GET', url: `${SHOP}/hero.png`, status: 200, resourceType: 'image', referer: `${SHOP}/`, durationMs: 80 },
  { id: 'order', startedAt: T0 + 17_400, method: 'POST', url: `${SHOP}/api/orders`, status: 201, resourceType: 'fetch', referer: `${SHOP}/checkout/8841`, durationMs: 300 },
  { id: 'logout', startedAt: T0 + 137_700, method: 'POST', url: `${SHOP}/api/logout`, status: 204, resourceType: 'fetch', referer: `${SHOP}/checkout/8841`, durationMs: 50 },
];

describe('captured exchanges are grouped into transactions', () => {
  it('starts a transaction at a page load and at a call after a pause, and keeps the pause as think time', () => {
    const tx = groupTransactions(visit);
    expect(tx.map((t) => [t.name, t.thinkMs, t.exchangeIds])).toEqual([
      ['/', 0, ['home', 'css', 'me', 'late-img']],
      ['GET /api/search', 4200, ['search', 'suggest']],
      ['/checkout/{id}', 12_000, ['checkout', 'order']],
      // two minutes with the tab open: capped
      ['POST /api/logout', 30_000, ['logout']],
    ]);
    expect(tx[0]).toMatchObject({ page: `${SHOP}/`, startedAt: T0, endedAt: T0 + 400, pauseMs: 0 });
    expect(tx[1]!.pauseMs).toBe(4200);
    expect(tx[3]!.pauseMs).toBe(120_000);
  });

  it('takes the options: the gap, the cap, the least pause and the rounding', () => {
    const one = groupTransactions(visit, { gapMs: 20_000 });
    expect(one.map((t) => t.name)).toEqual(['/', '/checkout/{id}', 'POST /api/logout']);
    const fine = groupTransactions(visit, { gapMs: 150, maxThinkMs: 5000, roundMs: 1000, minThinkMs: 3000 });
    expect(fine.map((t) => [t.name, t.thinkMs])).toEqual([
      ['/', 0],
      ['GET /api/search', 4000],
      ['/checkout/{id}', 5000],
      ['POST /api/orders', 0],
      ['POST /api/logout', 5000],
    ]);
  });

  it('reads what an exchange is from the browser type, the fetch headers, or the content type', () => {
    const e = (x: Partial<TimedExchange>): TimedExchange => ({ startedAt: T0, method: 'GET', url: `${SHOP}/x`, ...x });
    expect(exchangeKind(e({ resourceType: 'Document' }))).toBe('document');
    expect(exchangeKind(e({ resourceType: 'font' }))).toBe('resource');
    expect(exchangeKind(e({ resourceType: 'xhr' }))).toBe('call');
    expect(exchangeKind(e({ requestHeaders: { 'Sec-Fetch-Dest': 'document' } }))).toBe('document');
    expect(exchangeKind(e({ requestHeaders: { 'sec-fetch-dest': 'empty' } }))).toBe('call');
    expect(exchangeKind(e({ requestHeaders: { 'sec-fetch-dest': 'image' } }))).toBe('resource');
    expect(exchangeKind(e({ method: 'POST', requestHeaders: { 'sec-fetch-mode': 'navigate' } }))).toBe('document');
    expect(exchangeKind(e({ contentType: 'text/html; charset=utf-8' }))).toBe('document');
    expect(exchangeKind(e({ contentType: 'text/html', requestHeaders: { 'X-Requested-With': 'XMLHttpRequest' } }))).toBe('call');
    expect(exchangeKind(e({ url: `${SHOP}/a/b.woff2?v=3` }))).toBe('resource');
    expect(exchangeKind(e({ contentType: 'application/json' }))).toBe('call');
  });

  it('keeps a redirect and the page it leads to in one transaction, sorts by time, and numbers a name used twice', () => {
    const tx = groupTransactions([
      { id: 'b', startedAt: new Date(T0 + 50).toISOString(), method: 'GET', url: `${SHOP}/login`, status: 200, contentType: 'text/html' },
      { id: 'a', startedAt: new Date(T0).toISOString(), method: 'POST', url: `${SHOP}/session`, status: 302, requestHeaders: { 'sec-fetch-mode': 'navigate' } },
      { id: 'c', startedAt: T0 + 5000, method: 'GET', url: `${SHOP}/login`, status: 200, contentType: 'text/html' },
      { startedAt: T0 + 5010, method: 'GET', url: `${SHOP}/logo.svg`, status: 200 },
      { id: 'never', startedAt: 'not a time', method: 'GET', url: `${SHOP}/z` },
    ]);
    expect(tx.map((t) => [t.name, t.exchangeIds])).toEqual([
      ['POST /session', ['a', 'b']],
      ['/login', ['c', '#4']],
    ]);
    expect(tx[0]!.page).toBe(`${SHOP}/login`);
    const twice = groupTransactions([
      { startedAt: T0, method: 'GET', url: `${SHOP}/a`, resourceType: 'document' },
      { startedAt: T0 + 9000, method: 'GET', url: `${SHOP}/a`, resourceType: 'document' },
    ]);
    expect(twice.map((t) => t.name)).toEqual(['/a', '/a (2)']);
    expect(groupTransactions([])).toEqual([]);
  });
});

describe('a recorded flow gets its transactions and think times', () => {
  const iso = (ms: number) => new Date(T0 + ms).toISOString();
  const json = { 'content-type': 'application/json' };
  // the page loads are left out of a recorded flow (noise), yet they say where a transaction starts
  const recorded: ThinkTimeSourceExchange[] = [
    { id: 'x-home', startedAt: iso(0), method: 'GET', url: `${SHOP}/`, requestHeaders: { 'sec-fetch-dest': 'document' }, status: 200, contentType: 'text/html', durationMs: 100 },
    {
      id: 'x-login',
      startedAt: iso(300),
      method: 'POST',
      url: `${SHOP}/api/login`,
      requestHeaders: { ...json, 'sec-fetch-dest': 'empty' },
      requestBody: '{"user":"ann"}',
      status: 200,
      responseHeaders: json,
      responseBody: '{"access_token":"tok-4f9a8b7c6d5e4f3a2b1c"}',
      contentType: 'application/json',
      durationMs: 200,
    },
    {
      id: 'x-cart',
      startedAt: iso(600),
      method: 'GET',
      url: `${SHOP}/api/cart`,
      requestHeaders: { authorization: 'Bearer tok-4f9a8b7c6d5e4f3a2b1c', 'sec-fetch-dest': 'empty' },
      status: 200,
      responseHeaders: json,
      responseBody: '{"items":[]}',
      contentType: 'application/json',
      durationMs: 100,
    },
    { id: 'x-page', startedAt: iso(6000), method: 'GET', url: `${SHOP}/checkout`, requestHeaders: { 'sec-fetch-dest': 'document' }, status: 200, contentType: 'text/html', durationMs: 100 },
    {
      id: 'x-order',
      startedAt: iso(6200),
      method: 'POST',
      url: `${SHOP}/api/orders`,
      requestHeaders: { ...json, authorization: 'Bearer tok-4f9a8b7c6d5e4f3a2b1c', 'sec-fetch-dest': 'empty' },
      requestBody: '{"sku":"cat-food"}',
      status: 201,
      responseHeaders: json,
      responseBody: '{"id":"ord_1"}',
      contentType: 'application/json',
      durationMs: 300,
    },
    {
      id: 'x-status',
      startedAt: iso(6600),
      method: 'GET',
      url: `${SHOP}/api/orders/latest`,
      requestHeaders: { 'sec-fetch-dest': 'empty' },
      status: 200,
      responseHeaders: json,
      responseBody: '{"state":"paid"}',
      contentType: 'application/json',
      durationMs: 50,
    },
    { id: 'x-bye', startedAt: iso(9650), method: 'POST', url: `${SHOP}/api/logout`, requestHeaders: { 'sec-fetch-dest': 'empty' }, status: 204, durationMs: 50 },
  ];

  it('puts each step in its transaction and a delay before each transaction', () => {
    const r = flowWithThinkTimes(recorded, { name: 'Buy cat food', recordedAt: '2026-12-05T09:00:00Z' });
    const file = parse(r.text) as { name: string; tests: Array<Record<string, any>> };
    expect(file.name).toBe('Buy cat food');
    expect(file.tests.map((t) => [t.id, t.type, t.load?.transaction ?? t.ms])).toEqual([
      ['post-login', 'http', '/'],
      ['get-cart', 'http', '/'],
      ['think-1', 'delay', 5300],
      ['post-orders', 'http', '/checkout'],
      ['get-latest', 'http', '/checkout'],
      ['think-2', 'delay', 3000],
      ['post-logout', 'http', 'POST /api/logout'],
    ]);
    const step = (id: string) => file.tests.find((t) => t.id === id)!;
    expect(step('think-1')).toEqual({ id: 'think-1', name: 'Think before /checkout', type: 'delay', ms: 5300, dependsOn: ['get-cart'] });
    // the order uses the token of the login: it still waits for it, and now for the pause too
    expect(step('post-orders').dependsOn).toEqual(['post-login', 'think-1']);
    expect(step('get-latest').dependsOn).toEqual(['post-orders']);
    expect(step('think-2').dependsOn).toEqual(['get-latest']);
    expect(step('post-logout').dependsOn).toEqual(['think-2']);
    expect(step('get-cart').dependsOn).toEqual(['post-login']);
    // what the recording already did stays: the token is extracted and passed on, the header comment is kept
    expect(step('post-login').extract).toEqual({ accessToken: '$.access_token' });
    expect(step('post-orders').headers.Authorization).toBe('Bearer {{accessToken}}');
    expect(r.text.startsWith('# Recorded from')).toBe(true);
    expect(r.text).not.toContain('tok-4f9a');

    expect(r.transactions).toEqual([
      { name: '/', thinkMs: 0, steps: ['post-login', 'get-cart'] },
      { name: '/checkout', thinkMs: 5300, steps: ['post-orders', 'get-latest'] },
      { name: 'POST /api/logout', thinkMs: 3000, steps: ['post-logout'] },
    ]);
    expect(r.delays).toEqual([
      { id: 'think-1', ms: 5300, before: 'post-orders' },
      { id: 'think-2', ms: 3000, before: 'post-logout' },
    ]);
    expect(r.steps.find((s) => s.id === 'post-orders')!.dependsOn).toEqual(['post-login', 'think-1']);
    expect(r.notes[r.notes.length - 1]).toContain('3 transactions, with 8.3 s of think time in 2 delays');
    // the load engine reads the same transactions from the file
    expect(transactionsOf(file.tests as unknown as TestCase[])).toEqual([
      { name: '/', steps: ['POST /api/login', 'GET /api/cart'] },
      { name: '/checkout', steps: ['POST /api/orders', 'GET /api/orders/latest'] },
      { name: 'POST /api/logout', steps: ['POST /api/logout'] },
    ]);
  });

  it('writes the same steps as the plain recording, plus load and the delays', () => {
    const plain = parse(flowFromExchanges(recorded, { recordedAt: '2026-12-05T09:00:00Z' }).text) as { tests: Array<Record<string, any>> };
    const timed = parse(flowWithThinkTimes(recorded, { recordedAt: '2026-12-05T09:00:00Z' }).text) as { tests: Array<Record<string, any>> };
    const strip = ({ load: _l, dependsOn: _d, ...rest }: Record<string, any>) => rest;
    expect(timed.tests.filter((t) => t.type !== 'delay').map(strip)).toEqual(plain.tests.map(strip));
  });

  it('adds no delay for short pauses, and none at all when there is one transaction', () => {
    const quick = flowWithThinkTimes(recorded, { gapMs: 60_000, minThinkMs: 10_000 });
    expect(quick.delays).toEqual([]);
    expect(quick.transactions.map((t) => t.name)).toEqual(['/', '/checkout']);
    expect((parse(quick.text) as { tests: Array<{ type: string }> }).tests.every((t) => t.type === 'http')).toBe(true);
  });

  it('applies to any flow text by step id, keeps a step that has a load key, and refuses a text with no steps', () => {
    const text =
      'name: T\ntests:\n  - { id: a, name: A, type: http, method: GET, url: "{{baseUrl}}/a", load: { once: true } }\n  - id: b\n    name: B\n    type: http\n    method: GET\n    url: "{{baseUrl}}/b"\n    dependsOn: a\n  - { id: think-1, name: Mine, type: log, message: hi }\n';
    const tx = groupTransactions([
      { id: 'ea', startedAt: T0, method: 'GET', url: `${SHOP}/a`, resourceType: 'document' },
      { id: 'eb', startedAt: T0 + 2000, method: 'GET', url: `${SHOP}/b`, resourceType: 'document' },
    ]);
    const r = applyThinkTimes(
      text,
      [
        { id: 'a', exchangeId: 'ea' },
        { id: 'b', exchangeId: 'eb' },
      ],
      tx,
    );
    const file = parse(r.text) as { tests: Array<Record<string, any>> };
    expect(file.tests.map((t) => t.id)).toEqual(['a', 'think-1-2', 'b', 'think-1']);
    expect(file.tests[0]!.load).toEqual({ once: true, transaction: '/a' });
    expect(file.tests[1]).toEqual({ id: 'think-1-2', name: 'Think before /b', type: 'delay', ms: 2000, dependsOn: ['a'] });
    expect(file.tests[2]!.dependsOn).toEqual(['think-1-2']);
    expect(applyThinkTimes(text, [], tx).text).toBe(text);
    expect(() => applyThinkTimes('name: T\n', [], tx)).toThrow(/no steps/);
    expect(() => applyThinkTimes('tests: [', [], tx)).toThrow(/does not parse/);
  });

  it('reads a HAR file, with the type the browser gave each entry', () => {
    const entry = (ms: number, method: string, url: string, type: string, status = 200, body?: string) => ({
      startedDateTime: iso(ms),
      time: 50,
      _resourceType: type,
      request: { method, url, headers: [], ...(body ? { postData: { mimeType: 'application/json', text: body } } : {}) },
      response: {
        status,
        headers: [{ name: 'content-type', value: type === 'document' ? 'text/html' : 'application/json' }],
        content: { mimeType: type === 'document' ? 'text/html' : 'application/json', text: type === 'document' ? '<html></html>' : '{}' },
      },
    });
    const har = JSON.stringify({
      log: { entries: [entry(0, 'GET', `${SHOP}/pets`, 'document'), entry(200, 'GET', `${SHOP}/api/pets`, 'fetch'), entry(8000, 'POST', `${SHOP}/api/pets`, 'fetch', 201, '{"name":"Tom"}')] },
    });
    const r = harFlowWithThinkTimes(har, { source: 'pets.har' });
    expect(r.transactions).toEqual([
      { name: '/pets', thinkMs: 0, steps: ['get-pets'] },
      { name: 'POST /api/pets', thinkMs: 7800, steps: ['post-pets'] },
    ]);
    expect(r.text).toContain('ms: 7800');
    expect(() => harFlowWithThinkTimes('nope')).toThrow(/Not a HAR file/);
    expect(() => harFlowWithThinkTimes('{"log":{"entries":[]}}')).toThrow(/No entries/);
  });
});

describe('what a page loads late (review fix)', () => {
  it('is timed in the transaction that runs then: no transaction is written twice', () => {
    const exchanges: TimedExchange[] = [
      { id: '1', startedAt: 0, method: 'GET', url: 'http://s.test/a', resourceType: 'document', durationMs: 100 },
      { id: '2', startedAt: 5000, method: 'GET', url: 'http://s.test/b', resourceType: 'document', durationMs: 100 },
      { id: '3', startedAt: 5200, method: 'GET', url: 'http://s.test/late.png', resourceType: 'image', initiator: 'http://s.test/a' },
      { id: '4', startedAt: 9000, method: 'POST', url: 'http://s.test/api/buy', resourceType: 'fetch' },
    ];
    const tx = groupTransactions(exchanges);
    // the grouping still says whose it is
    expect(tx.map((t) => [t.name, t.exchangeIds])).toEqual([
      ['/a', ['1', '3']],
      ['/b', ['2']],
      ['POST /api/buy', ['4']],
    ]);
    const text = 'tests:\n  - id: a\n  - id: b\n  - id: late\n  - id: buy\n';
    const r = applyThinkTimes(
      text,
      [
        { id: 'a', exchangeId: '1' },
        { id: 'b', exchangeId: '2' },
        { id: 'late', exchangeId: '3' },
        { id: 'buy', exchangeId: '4' },
      ],
      tx,
    );
    expect(r.transactions.map((t) => [t.name, t.steps])).toEqual([
      ['/a', ['a']],
      ['/b', ['b', 'late']],
      ['POST /api/buy', ['buy']],
    ]);
    const steps = (parse(r.text) as { tests: Array<{ id: string; load?: { transaction: string } }> }).tests;
    expect(steps.filter((s) => s.load).map((s) => [s.id, s.load!.transaction])).toEqual([
      ['a', '/a'],
      ['b', '/b'],
      ['late', '/b'],
      ['buy', 'POST /api/buy'],
    ]);
  });
});
