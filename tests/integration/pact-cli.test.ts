import { createServer, type Server } from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WorkspaceStore, type Collection } from '@testpion/core';
import { runCli, tempDir } from '../helpers.js';

let server: Server;
let base = '';
const tmp = tempDir('pact');
const seen: Array<{ method: string; url: string; auth?: string; body: string }> = [];
let broken = false;
const orders = new Set<number>();

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      seen.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, body });
      const send = (status: number, v?: unknown) => (res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }), res.end(v === undefined ? '' : JSON.stringify(v)));
      if (req.url === '/_state') {
        const s = JSON.parse(body);
        if (s.state === 'impossible') return send(500);
        orders.add(Number(s.params.id));
        return send(200, {});
      }
      const id = Number(/^\/orders\/(\d+)/.exec(req.url!)?.[1]);
      if (!orders.has(id)) return send(404, { error: 'none' });
      send(200, broken ? { id: String(id), lines: [] } : { id, status: 'open', lines: [{ sku: 'b', qty: 3 }, { sku: 'c', qty: 1 }], extra: true });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.close();
  tmp.cleanup();
});

const pact = (state = 'order exists') => ({
  consumer: { name: 'web' },
  provider: { name: 'orders' },
  interactions: [
    {
      description: 'an order',
      providerStates: [{ name: state, params: { id: 10 } }],
      request: { method: 'GET', path: '/orders/10', headers: { Authorization: 'Bearer example' } },
      response: {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
        body: { id: 1, status: 'open', lines: [{ sku: 'a', qty: 1 }] },
        matchingRules: { body: { $: { matchers: [{ match: 'type' }] }, '$.lines': { matchers: [{ match: 'type', min: 1 }] }, '$.lines[*].qty': { matchers: [{ match: 'integer' }] } } },
      },
    },
  ],
  metadata: { pactSpecification: { version: '3.0.0' } },
});
const file = (name: string, p: unknown) => {
  const f = join(tmp.dir, name);
  writeFileSync(f, JSON.stringify(p));
  return f;
};

describe('testpion test <pact file>', () => {
  it('puts the provider in the state, uses the authorization given, and holds the answer to the contract', async () => {
    const f = file('web-orders.json', pact());
    const ok = await runCli(['test', f, '--var', `baseUrl=${base}`, '--var', `pactStateUrl=${base}/_state`, '--var', 'pactAuthorization=Bearer real'], { cwd: tmp.dir });
    expect(ok.out + ok.err).toContain('an order (order exists)');
    expect(ok.status).toBe(0);
    expect(JSON.parse(seen[0]!.body)).toEqual({ consumer: 'web', state: 'order exists', params: { id: 10 }, action: 'setup' });
    expect(seen[1]).toMatchObject({ url: '/orders/10', auth: 'Bearer real' });
    broken = true;
    const bad = await runCli(['test', f, '--var', `baseUrl=${base}`, '--var', `pactStateUrl=${base}/_state`], { cwd: tmp.dir });
    broken = false;
    expect(bad.status).toBe(1);
    expect(bad.out + bad.err).toContain('$.id: expected a number like 1, got a string: "10"');
    expect(bad.out + bad.err).toContain('$.lines: expected at least 1 entries, got 0');
  }, 60_000);

  it('a state the provider cannot take fails the interaction, before its request is sent', async () => {
    const before = seen.length;
    const r = await runCli(['test', file('odd.json', pact('impossible')), '--var', `baseUrl=${base}`, '--var', `pactStateUrl=${base}/_state`], { cwd: tmp.dir });
    expect(r.status).not.toBe(0);
    expect(r.out + r.err).toContain('could not be put in the state "impossible"');
    expect(seen.slice(before).map((s) => s.url)).toEqual(['/_state']);
  }, 60_000);

  it('export --format pact writes the contract of a collection, and the provider passes it', async () => {
    const ws = join(tmp.dir, 'ws');
    const store = WorkspaceStore.create(ws, 'W');
    store.saveCollection({
      id: 'orders', name: 'Orders', variables: [],
      items: [{ kind: 'http', id: 'r', name: 'One', request: { method: 'GET', url: '{{baseUrl}}/orders/10' }, examples: [{ id: 'e', name: 'open', status: 200, headers: [{ key: 'Content-Type', value: 'application/json' }], body: '{"id":4,"status":"x","lines":[{"sku":"s","qty":2}]}' }] }],
    } as unknown as Collection);
    store.close();
    const out = join(tmp.dir, 'made.json');
    const made = await runCli(['export', 'Orders', '--format', 'pact', '--consumer', 'web', '--provider', 'orders', '-w', ws, '-o', out]);
    expect(made.err + made.out).not.toMatch(/error/i);
    expect(made.status).toBe(0);
    expect(JSON.parse(readFileSync(out, 'utf8'))).toMatchObject({ consumer: { name: 'web' }, provider: { name: 'orders' } });
    orders.add(10);
    expect((await runCli(['test', out, '--var', `baseUrl=${base}`], { cwd: tmp.dir })).status).toBe(0);
    expect((await runCli(['lint-tests', out, '-w', ws])).status).toBe(0);
  }, 60_000);
});
