import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import ts from 'typescript';
import { collectionToTestCode, generateCode, type Collection } from '../../packages/core/src/index.js';
import { runCli, tempDir } from '../helpers.js';

/** The generated files are run: pytest as itself, k6 and Playwright with stand-ins for their modules. */
interface Seen {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}
const seen: Seen[] = [];
let server: Server;
let base = '';
beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (d) => chunks.push(d as Buffer));
    req.on('end', () => {
      seen.push({ method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      if (req.url!.startsWith('/moved')) return res.writeHead(302, { location: '/orders/1' }).end();
      res.writeHead(req.method === 'POST' ? 201 : 200, { 'content-type': 'application/json' }).end(JSON.stringify({ items: [{ id: 7, note: null }], ok: true, state: 'new' }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => void server.close(() => r())));
beforeEach(() => void (seen.length = 0));

const collection = (): Collection =>
  ({
    schemaVersion: '1.0',
    id: 'shop',
    name: 'Web shop',
    variables: [
      { key: 'baseUrl', value: base },
      { key: 'state', value: 'new' },
      { key: 'token', value: 'tok-SECRET-1', secret: true },
    ],
    auth: { type: 'bearer', token: '{{token}}' },
    items: [
      {
        kind: 'folder',
        id: 'f',
        name: 'Orders',
        items: [
          {
            kind: 'http',
            id: 'a',
            name: 'Get order',
            request: {
              method: 'GET',
              url: '{{baseUrl}}/orders/:id',
              pathVariables: [{ key: 'id', value: '1' }],
              params: [
                { key: 'q', value: 'a b&ü' },
                { key: 'off', value: 'x', enabled: false },
              ],
            },
            assertions: [
              { type: 'status', expected: 200 },
              { type: 'latency', max: 20000 },
              { type: 'exists', path: '$.items[0].id' },
              { type: 'exists', path: '$.items[0].note' },
              { type: 'equals', path: '$.items[0].id', expected: 7 },
              { type: 'equals', path: 'state', expected: '{{state}}' },
              { type: 'equals', path: '$.ok', expected: true },
              { type: 'contains', expected: '"ok"' },
              { type: 'header', header: 'content-type', expected: 'json' },
              { type: 'json-schema', schema: {} },
            ],
          },
          {
            kind: 'http',
            id: 'b',
            name: 'Get order',
            preRequestScript: 'tp.log(1)',
            request: {
              method: 'POST',
              url: '{{baseUrl}}/orders',
              auth: { type: 'basic', username: 'ann', password: 'hunter2-real' },
              headers: [{ key: 'X-Api-Key', value: 'key-literal-9' }],
              body: { type: 'json', content: '{\n  "state": "{{state}}",\n  "name": "Zoë \\"q\\"",\n  "password": "pw-literal-8"\n}' },
            },
            assertions: [{ type: 'status', expected: ['2xx', 409] }],
          },
          {
            kind: 'http',
            id: 'c',
            name: 'Form',
            request: {
              method: 'POST',
              url: '{{baseUrl}}/form',
              auth: { type: 'none' },
              body: {
                type: 'form-urlencoded',
                fields: [
                  { key: 'a', value: '1 &' },
                  { key: 'a', value: '{{state}}' },
                ],
              },
            },
          },
          {
            kind: 'http',
            id: 'd',
            name: 'Upload',
            request: { method: 'POST', url: '{{baseUrl}}/upload', auth: { type: 'none' }, body: { type: 'multipart', fields: [{ key: 'note', value: 'hello' }] } },
          },
          {
            kind: 'http',
            id: 'e',
            name: 'Moved',
            request: { method: 'GET', url: '{{baseUrl}}/moved', auth: { type: 'none' }, settings: { followRedirects: false } },
            assertions: [{ type: 'status', expected: 302 }],
          },
        ],
      },
      { kind: 'graphql', id: 'g', name: 'Query', request: { endpoint: '{{baseUrl}}/graphql', query: '{ me { id } }', variables: '{"id":"{{$guid}}"}' } },
    ],
  }) as unknown as Collection;

const SECRETS = /tok-SECRET-1|hunter2-real|key-literal-9|pw-literal-8/;
const env = { TP_token: 'T', TP_password: 'P', TP_X_Api_Key: 'K' };

/** What reached the server, the same for every tool. */
function expectRequests(): void {
  expect(seen.map((r) => `${r.method} ${r.url!.split('?')[0]}`)).toEqual(['GET /orders/1', 'POST /orders', 'POST /form', 'POST /upload', 'GET /moved', 'POST /graphql']);
  expect(new URL(seen[0]!.url, base).searchParams.get('q')).toBe('a b&ü');
  expect(seen[0]!.url).not.toContain('off');
  expect(seen[0]!.headers.authorization).toBe('Bearer T');
  expect(seen[1]!.headers).toMatchObject({ authorization: `Basic ${Buffer.from('ann:P').toString('base64')}`, 'x-api-key': 'K', 'content-type': 'application/json' });
  expect(JSON.parse(seen[1]!.body)).toEqual({ state: 'new', name: 'Zoë "q"', password: 'P' });
  expect([...new URLSearchParams(seen[2]!.body)]).toEqual([
    ['a', '1 &'],
    ['a', 'new'],
  ]);
  expect(seen[2]!.headers.authorization).toBeUndefined();
  expect(seen[3]!.headers['content-type']).toMatch(/^multipart\/form-data; boundary=/);
  expect(seen[3]!.body).toMatch(/name="note"[^]*hello/);
  expect(JSON.parse(seen[5]!.body)).toMatchObject({ query: '{ me { id } }', variables: { id: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4/) } });
}

/** Runs a generated Playwright file; the names of its tests. */
async function runPlaywright(code: string): Promise<string[]> {
  const tests: Array<[string, (f: unknown) => Promise<void>]> = [];
  const request = {
    fetch: async (url: string, o: { method: string; headers?: Record<string, string>; data?: Buffer; multipart?: FormData; maxRedirects?: number }) => {
      const r = await fetch(url, { method: o.method, headers: o.headers, body: o.data ? new Uint8Array(o.data) : o.multipart, redirect: o.maxRedirects === 0 ? 'manual' : 'follow' });
      const text = await r.text();
      return { status: () => r.status, text: async () => text, json: async () => JSON.parse(text) as unknown, headers: () => Object.fromEntries(r.headers) };
    },
  };
  const js = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } });
  const mods: Record<string, unknown> = { '@playwright/test': { test: (n: string, f: (x: unknown) => Promise<void>) => tests.push([n, f]), expect } };
  new Function('require', 'exports', 'process', js.outputText)((m: string) => mods[m], {}, { env });
  for (const [, f] of tests) await f({ request });
  return tests.map(([n]) => n);
}

/** Runs a generated k6 script; k6 waits for each answer, so the stand-in answers from a list and the requests are sent after it. */
async function runK6(code: string, given: Record<string, string> = env): Promise<{ failed: string[]; passed: string[]; groups: string[] }> {
  const calls: Array<{ method: string; url: string; body: string | Record<string, string> | null; headers?: Record<string, string>; redirects?: number }> = [];
  const out = { failed: [] as string[], passed: [] as string[], groups: [] as string[] };
  const mods: Record<string, unknown> = {
    'k6/http': {
      default: {
        request: (method: string, url: string, body: string | null, o: { headers?: Record<string, string>; redirects?: number } = {}) => {
          calls.push({ method, url, body, ...o });
          const text = JSON.stringify({ items: [{ id: 7, note: null }], ok: true, state: 'new' });
          return {
            status: url.endsWith('/moved') ? 302 : method === 'POST' ? 201 : 200,
            body: text,
            json: () => JSON.parse(text) as unknown,
            headers: { 'Content-Type': 'application/json' },
            timings: { duration: 5 },
          };
        },
      },
    },
    k6: {
      group: (n: string, f: () => void) => (out.groups.push(n), f()),
      check: (_r: unknown, o: Record<string, () => boolean>) => {
        for (const [n, f] of Object.entries(o)) (f() === true ? out.passed : out.failed).push(n);
      },
    },
    'k6/encoding': { default: { b64encode: (s: string) => Buffer.from(s).toString('base64') } },
  };
  const js = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, allowJs: true, esModuleInterop: false } });
  const exports: { default?: () => void } = {};
  new Function('require', 'exports', '__ENV', js.outputText)((m: string) => mods[m], exports, given);
  exports.default!();
  for (const c of calls) await fetch(c.url, { method: c.method, headers: c.headers, body: c.body as string | null, redirect: c.redirects === 0 ? 'manual' : 'follow' });
  return out;
}

describe('a collection as a test of another tool', () => {
  it('never holds a secret, and says what is not in it and what to give', () => {
    for (const f of ['k6', 'playwright', 'pytest'] as const) {
      const r = collectionToTestCode(collection(), f);
      expect(r.text, f).not.toMatch(SECRETS);
      expect(r.requests).toBe(6);
      expect(r.notes).toEqual(['Orders / Get order: its check "json-schema"', 'Orders / Get order: its scripts', 'give these as environment variables: TP_token, TP_X_Api_Key, TP_password']);
      expect(r.text).toContain('not in this test: its scripts');
    }
    expect(collectionToTestCode(collection(), 'pytest').fileName).toBe('test_web_shop.py');
    expect(() => collectionToTestCode({ id: 'x', name: 'Empty', items: [] } as unknown as Collection, 'k6')).toThrow(/no HTTP or GraphQL request/);
  });

  it('Playwright: sends the same requests and checks the answers', async () => {
    const names = await runPlaywright(collectionToTestCode(collection(), 'playwright').text);
    expect(names).toEqual(['Orders / Get order', 'Orders / Get order (2)', 'Orders / Form', 'Orders / Upload', 'Orders / Moved', 'Query']);
    expectRequests();
  });

  it('k6: sends the same requests; a variable without a value is said by name', async () => {
    const code = collectionToTestCode(collection(), 'k6').text;
    const r = await runK6(code);
    expect(r.failed).toEqual([]);
    expect(r.passed).toHaveLength(9 + 1 + 1 + 1 + 1 + 1);
    expectRequests();
    await expect(runK6(code, {})).rejects.toThrow('Set the environment variable TP_token');
  });

  const python = spawnSync('python', ['-c', 'import pytest, requests'], { windowsHide: true }).status === 0;
  it.skipIf(!python)(
    'pytest: runs as it is',
    async () => {
      const dir = tempDir('tp-pytest-').dir;
      const r = collectionToTestCode(collection(), 'pytest');
      writeFileSync(join(dir, r.fileName), r.text);
      const p = spawn('python', ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', r.fileName], { cwd: dir, env: { ...process.env, ...env, NO_PROXY: '127.0.0.1' }, windowsHide: true });
      let out = '';
      p.stdout.on('data', (d) => (out += String(d)));
      p.stderr.on('data', (d) => (out += String(d)));
      const code = await new Promise((done) => p.on('close', done));
      expect(out).toContain('6 passed');
      expect(code).toBe(0);
      expectRequests();
    },
    60_000,
  );

  it('one request in the code panel is a test too', async () => {
    const r = { method: 'POST', url: `${base}/orders?x=1`, headers: [['Content-Type', 'application/json']] as Array<[string, string]>, body: '{"a":1}' };
    expect(await runPlaywright(generateCode(r, 'playwright'))).toEqual(['POST /orders']);
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/orders?x=1', body: '{"a":1}' });
    expect((await runK6(generateCode(r, 'k6'))).passed).toEqual(['the request succeeds']);
    expect(generateCode(r, 'pytest')).toContain('def test_post_orders():');
  });

  it('testpion export --format k6 | playwright | pytest', async () => {
    const dir = tempDir('tp-code-').dir;
    const file = join(dir, 'shop.json');
    writeFileSync(file, JSON.stringify(collection()));
    const out = join(dir, 'shop.k6.js');
    const r = await runCli(['export', file, '--format', 'k6', '--out', out]);
    expect(r.status, r.err).toBe(0);
    expect(r.err).toContain('TP_token');
    expect(readFileSync(out, 'utf8')).toContain("import http from 'k6/http';");
    expect((await runCli(['export', file, '--format', 'pytest'])).out).toContain('def test_orders_get_order():');
  });
});
