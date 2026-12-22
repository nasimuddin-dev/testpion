import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyScriptOutput,
  datasetUrlLimits,
  loadTestsFromFile,
  McpManager,
  normalizeTest,
  ProviderRegistry,
  readDataset,
  Redactor,
  runTests,
  scriptTrustFor,
  VariableScope,
  WorkspaceStore,
  type ExecServices,
  type TestCase,
  type TestResult,
} from '../../packages/core/src/index.js';

// Review 2026-12-17, variables and data: a value that a run produced (a script, a response, a data row, a webhook) is text,
// its {{placeholders}} are not resolved again; a variable a file defines still nests. A script that may not read secrets
// does not get them through tp.request. A CSV cell is a number only when the number writes back as the cell. A dataset
// URL has a size limit and a time limit.
let server: Server;
let base = '';
const hits: string[] = [];
const dir = mkdtempSync(join(tmpdir(), 'tp-r1217-vars-'));
const limits = { ...datasetUrlLimits };

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = decodeURIComponent(req.url ?? '');
    hits.push(url);
    if (url.startsWith('/big')) {
      // (no content-length: the limit is on what arrives)
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      let n = 0;
      const more = () => {
        if (n++ >= 200 || res.destroyed) return void res.end();
        res.write(`${JSON.stringify({ id: n, pad: 'x'.repeat(500) })}\n`, () => setImmediate(more));
      };
      return more();
    }
    if (url.startsWith('/never')) return; // never answers
    if (url.startsWith('/rows')) {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      return void res.end('{"id":1}\n{"id":2}\n');
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ planted: '{{apiKey}} and {{$env.TP_R1217_ENV}}', url }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  process.env.TP_R1217_ENV = 'from-the-computer';
});
afterAll(async () => {
  delete process.env.TP_R1217_ENV;
  server.closeAllConnections?.();
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});
afterEach(() => {
  Object.assign(datasetUrlLimits, limits);
});

function services(): ExecServices {
  const vars = new VariableScope();
  const redactor = new Redactor();
  return { vars, providers: new ProviderRegistry([], vars, redactor), mcp: new McpManager(() => undefined), mcpServers: [], redactor, pricing: [], defaultTimeoutMs: 10_000 };
}

async function run(tests: TestCase[], svc: ExecServices) {
  const results = new Map<string, TestResult>();
  await runTests({ name: 'vars', tests, services: svc, concurrency: 1, onEvent: (e) => void (e.type === 'test-end' && results.set(e.result.id, e.result)) });
  return results;
}
const lastHit = (prefix: string) => [...hits].reverse().find((h) => h.startsWith(prefix)) ?? '';

describe('a value is resolved once', () => {
  it('a variable a file defines still nests; a value set at run time is text', () => {
    const vars = new VariableScope();
    vars.setScope('environment', [
      { key: 'host', value: 'api.example.test' },
      { key: 'baseUrl', value: 'https://{{host}}/v1' },
      { key: 'apiKey', value: 's3cret', secret: true },
    ]);
    vars.set('fromCollection', '{{baseUrl}}/users', 'collection'); // (how a file's variables are loaded)
    expect(vars.resolve('{{baseUrl}}/a')).toBe('https://api.example.test/v1/a');
    expect(vars.resolve('{{fromCollection}}')).toBe('https://api.example.test/v1/users');
    // a run's value: what a response or a script gave
    vars.set('name', '{{apiKey}} {{$env.TP_R1217_ENV}} {{host}}');
    expect(vars.resolve('hello {{name}}')).toBe('hello {{apiKey}} {{$env.TP_R1217_ENV}} {{host}}');
    expect(vars.resolveDeep({ a: ['{{name}}'] })).toEqual({ a: ['{{apiKey}} {{$env.TP_R1217_ENV}} {{host}}'] });
    // a script's tp.environment.set is a run's value too, also where it hides a definition
    applyScriptOutput(
      {
        vars: {},
        unset: [],
        scopeSets: { environment: { baseUrl: '{{apiKey}}' }, globals: {}, collectionVariables: {} },
        scopeUnsets: { environment: [], globals: [], collectionVariables: [] },
      } as never,
      [vars],
    );
    expect(vars.resolve('{{baseUrl}}')).toBe('{{apiKey}}');
    // … and a clone keeps the difference
    expect(vars.clone().resolve('{{name}}|{{fromCollection}}')).toBe('{{apiKey}} {{$env.TP_R1217_ENV}} {{host}}|{{apiKey}}/users');
    // unset gives the name back to the definition under it
    vars.unset('baseUrl', 'environment');
    vars.set('baseUrl', 'https://{{host}}/v2', 'environment');
    expect(vars.resolve('{{baseUrl}}')).toBe('https://api.example.test/v2');
  });

  it('what a step extracts from a response is sent on as it is', async () => {
    const svc = services();
    svc.vars.setScope('environment', [{ key: 'apiKey', value: 's3cret', secret: true }]);
    const results = await run(
      [
        normalizeTest({ id: 'get', name: 'Get', url: `${base}/echo`, extract: { planted: '$.planted' } }, undefined, 0),
        normalizeTest({ id: 'use', name: 'Use', url: `${base}/use?v={{planted}}`, dependsOn: ['get'] }, undefined, 1),
      ],
      svc,
    );
    expect(results.get('use')!.status).toBe('passed');
    expect(lastHit('/use')).toBe('/use?v={{apiKey}} and {{$env.TP_R1217_ENV}}');
  });

  it("a data row's fields are data (forEach rows and dataset records); the step's own variables still nest", async () => {
    const svc = services();
    svc.vars.setScope('environment', [
      { key: 'apiKey', value: 's3cret', secret: true },
      { key: 'host', value: 'h1' },
    ]);
    await run([normalizeTest({ id: 'each', name: 'Each', url: `${base}/row?q={{q}}&own={{own}}`, vars: { own: 'on-{{host}}' }, forEach: [{ q: '{{apiKey}}' }] }, undefined, 0)], svc);
    expect(lastHit('/row')).toBe('/row?q={{apiKey}}&own=on-h1');

    writeFileSync(join(dir, 'rows.jsonl'), `${JSON.stringify({ id: 'r1', q: '{{apiKey}}' })}\n`);
    const file = join(dir, 'data.yaml');
    writeFileSync(file, `tests:\n  - name: Data\n    type: http\n    url: "${base}/ds?q={{q}}&own={{own}}"\n    vars: { own: "on-{{host}}" }\n    dataset: { path: rows.jsonl }\n`);
    const tests: TestCase[] = [];
    for await (const t of loadTestsFromFile(file)) tests.push(t);
    expect(tests).toHaveLength(1);
    expect(tests[0]!.dataKeys).toEqual(['id', 'q']);
    await run(tests, svc);
    expect(lastHit('/ds')).toBe('/ds?q={{apiKey}}&own=on-h1');
  });
});

describe('a script that may not read secrets', () => {
  it('sees the request with the secret placeholders as written, not their values', async () => {
    const saved = process.env.TESTPION_TRUST_SCRIPTS;
    delete process.env.TESTPION_TRUST_SCRIPTS;
    try {
      const store = WorkspaceStore.create(mkdtempSync(join(tmpdir(), 'tp-r1217-ws-')), 'w'); // (its own folder: the store keeps its database open)
      const svc = services();
      svc.vars.setScope('environment', [
        { key: 'apiKey', value: 's3cret-value', secret: true },
        { key: 'plain', value: 'p1' },
      ]);
      svc.scriptTrust = scriptTrustFor(store);
      expect(svc.scriptTrust.secretsAllowed()).toBe(false);
      const test = {
        id: 'q',
        name: 'Q',
        url: `${base}/q?k={{apiKey}}&p={{plain}}`,
        headers: { Authorization: 'Bearer {{apiKey}}', 'X-Env': '{{$env.TP_R1217_ENV}}' },
        testScript: `tp.variables.set('seen', JSON.stringify([String(tp.request.url), tp.request.headers.get('Authorization'), tp.request.headers.get('X-Env')]));`,
      };
      const results = await run([normalizeTest(test, undefined, 0)], svc);
      expect(results.get('q')!.status).toBe('passed');
      // the request itself was sent with the secret
      expect(lastHit('/q')).toBe('/q?k=s3cret-value&p=p1');
      const seen = String(svc.vars.get('seen'));
      expect(seen).not.toContain('s3cret-value');
      expect(seen).not.toContain('from-the-computer');
      expect(JSON.parse(seen)).toEqual([`${base}/q?k={{apiKey}}&p=p1`, 'Bearer {{apiKey}}', '{{$env.TP_R1217_ENV}}']);
    } finally {
      if (saved === undefined) delete process.env.TESTPION_TRUST_SCRIPTS;
      else process.env.TESTPION_TRUST_SCRIPTS = saved;
    }
  });
});

describe('dataset cells and dataset URLs', () => {
  it('a CSV cell is a number only when the number writes back as the cell', async () => {
    const file = join(dir, 'cells.csv');
    writeFileSync(file, 'zip,price,n,f,neg,version,zero,lead\n00501,1.50,42,1.5,-3,1.0,0,-0.5\n');
    const rows = [];
    for await (const r of readDataset({ path: file })) rows.push(r);
    expect(rows).toEqual([{ zip: '00501', price: '1.50', n: 42, f: 1.5, neg: -3, version: '1.0', zero: 0, lead: -0.5 }]);
  });

  it('a URL answers within the limits: read as before', async () => {
    const rows = [];
    for await (const r of readDataset({ url: `${base}/rows`, format: 'jsonl' })) rows.push(r);
    expect(rows).toEqual([{ id: 1 }, { id: 2 }]);
  });

  it('a URL that sends more than the limit is refused part-way, with what to do', async () => {
    datasetUrlLimits.maxBytes = 10_000;
    const read = async () => {
      for await (const _ of readDataset({ url: `${base}/big`, format: 'jsonl' })) void _;
    };
    await expect(read()).rejects.toThrow(/larger than/);
  });

  it('a URL that never answers ends with a timeout', async () => {
    datasetUrlLimits.timeoutMs = 300;
    const t0 = Date.now();
    const read = async () => {
      for await (const _ of readDataset({ url: `${base}/never`, format: 'jsonl' })) void _;
    };
    await expect(read()).rejects.toThrow(/did not answer within/);
    expect(Date.now() - t0).toBeLessThan(5000);
  });
});
