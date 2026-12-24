/** The injection probes of the security tests: harmless values, findings on an API that is wrong, none on one that is right. */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { applyProposal, createEngineContext, defaultSettings, draftSecurityProposal, MemorySecretStore, runSecurityTests } from '../../packages/core/src/index.js';
import { harness } from './harness.js';

const wrong = (q: URLSearchParams, body: string) => {
  const s = q.get('q') ?? '';
  if (s.includes("'")) return { status: 500, text: `SQLITE_ERROR: near "${s.slice(0, 4)}": syntax error` };
  if ((q.get('file') ?? '').includes('etc/passwd')) return { status: 200, text: 'root:x:0:0:root:/root:/bin/sh' };
  if (body.includes('${')) return { status: 201, text: JSON.stringify({ name: 'tp1338337' }) };
  return { status: 200, text: '[]' };
};
const right = (q: URLSearchParams, body: string) => {
  if ((q.get('file') ?? '').includes('..')) return { status: 400, text: '{"error":"no such file"}' };
  return { status: body ? 201 : 200, text: body || JSON.stringify({ q: q.get('q') }) };
};

async function run(answer: typeof wrong) {
  const server = createServer((req, res) => {
    let body = '';
    req
      .on('data', (d) => (body += d))
      .on('end', () => {
        const r = answer(new URL(req.url!, 'http://x').searchParams, body);
        res.writeHead(r.status, { 'content-type': 'application/json' }).end(r.text);
      });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const h = harness();
  try {
    h.store.saveCollection({
      id: 'shop',
      name: 'Shop',
      variables: [{ key: 'baseUrl', value: base }],
      items: [
        {
          kind: 'http',
          id: 'find',
          name: 'Find',
          request: {
            method: 'GET',
            url: '{{baseUrl}}/find',
            params: [
              { key: 'q', value: 'cat' },
              { key: 'file', value: 'a.txt' },
              { key: 'api_key', value: 'k' },
            ],
          },
        },
        { kind: 'http', id: 'add', name: 'Add', request: { method: 'POST', url: '{{baseUrl}}/pets', body: { type: 'json', content: '{"name":"Fido","age":3,"password":"x"}' } } },
        { kind: 'http', id: 'plain', name: 'Plain', request: { method: 'GET', url: '{{baseUrl}}/health' } },
      ],
      meta: { createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' },
    } as never);
    const ref = { kind: 'collection', collectionId: 'shop' } as const;
    const readOnly = await draftSecurityProposal(h.store, ref, { options: { probes: ['injection'] }, surface: 'cli' });
    const p = await draftSecurityProposal(h.store, ref, { options: { probes: ['injection'], includeWrite: true, rate: 50 }, surface: 'cli' });
    applyProposal(h.store, p.id);
    const report = await runSecurityTests({
      store: h.store,
      path: p.items[0]!.path!,
      servicesFor: async (environment?: string) => {
        const ctx = createEngineContext({ store: h.store, secrets: new MemorySecretStore(), settings: defaultSettings(), environment });
        return { services: ctx.services, dispose: () => ctx.dispose() };
      },
    });
    return {
      readOnly: parse(readOnly.items[0]!.after).tests as Array<{ request: { method: string } }>,
      badges: p.items[0]!.verification.map((b) => b.status),
      steps: parse(p.items[0]!.after).tests,
      verdicts: Object.fromEntries(report.verdicts.map((v) => [v.step, v.verdict])),
    };
  } finally {
    h.cleanup();
    server.close();
  }
}

describe('injection probes', () => {
  it('an API that builds queries, paths and expressions from input has findings', async () => {
    const r = await run(wrong);
    expect(r.badges).toEqual(['pass', 'pass']);
    expect(r.readOnly.map((s) => s.request.method)).toEqual(['GET', 'GET']);
    expect(r.steps.map((s: { request: { params?: object; body?: { content: string } } }) => s.request.params ?? JSON.parse(s.request.body!.content))).toEqual([
      { q: `tp'"\${7*191191}`, file: 'a.txt' },
      { q: 'cat', file: '../../../../../../etc/passwd' },
      { name: `tp'"\${7*191191}`, age: 3, password: 'x' },
    ]);
    expect(r.verdicts).toEqual({ 'sec-1-injection-1': 'finding', 'sec-1-injection-2': 'finding', 'sec-3-injection-1': 'finding' });
  }, 30_000);

  it('one that handles them as text has none, also when it answers with the text', async () => {
    expect(Object.values((await run(right)).verdicts)).toEqual(['pass', 'pass', 'pass']);
  }, 30_000);
});
