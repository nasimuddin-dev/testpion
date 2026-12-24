import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkStrength, runChecks } from '../../packages/core/src/index.js';
import { WorkspaceStore } from '../../packages/core/src/storage/workspace.js';
import { runCli, tempDir } from '../helpers.js';

const response = {
  status: 200,
  headers: [['content-type', 'application/json']] as Array<[string, string]>,
  body: JSON.stringify({ id: 7, owner: { name: 'Ann', email: null }, pets: [{ kind: 'cat' }, { kind: 'dog' }] }),
  latencyMs: 80,
};

describe('would my checks notice?', () => {
  it('a status check alone lets broken bodies through; the suggested checks notice them and pass on the real answer', async () => {
    const r = await checkStrength({ response, checks: [{ type: 'status', expected: 200 }] });
    expect(r.noticed).toBe(1);
    expect(r.missed.map((m) => m.what)).toEqual(
      expect.arrayContaining(['the body is empty', '$.owner.name is missing', '$.pets[0].kind is a number', '$.id is null', '$.pets is an empty list', 'the answer takes a minute']),
    );
    expect(r.missed.some((m) => m.what === '$.owner.email is null')).toBe(false);
    expect(r.suggested!.checks.map((c) => c.type)).toEqual(['snapshot', 'latency']);
    const again = await checkStrength({ response, checks: [{ type: 'status', expected: 200 }, ...r.suggested!.checks] });
    expect(again.noticed).toBe(r.suggested!.noticed);
    expect(again.noticed).toBeGreaterThan(r.tried * 0.6);
    const pass = await runChecks(r.suggested!.checks, { testType: 'http', status: 200, headers: response.headers, body: JSON.parse(response.body), text: response.body, latencyMs: 80 });
    expect(pass.every((c) => c.passed)).toBe(true);
  });

  it('test scripts count; a check that fails on the answer itself does not', async () => {
    const r = await checkStrength({
      response,
      checks: [
        { type: 'equals', path: '$.id', expected: 8 },
        { type: 'llm-judge', criteria: 'polite' },
      ],
      testScript: "tp.test('kind', () => tp.expect(tp.response.json().pets[0].kind).to.be.a('string')); tp.test('wrong', () => tp.expect(1).to.equal(2));",
    });
    expect(r.unused).toHaveLength(3);
    const missed = r.missed.map((m) => m.what);
    expect(missed).not.toContain('$.pets[0].kind is missing');
    expect(missed).not.toContain('the body is empty');
    expect(missed).toContain('$.id is missing');
  });

  it('a large answer stays quick, and says how many fields were left out', async () => {
    const body = JSON.stringify({
      rows: Array.from({ length: 8000 }, (_, i) => ({ id: i, name: `row ${i}`, note: 'x'.repeat(40) })),
      ...Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`f${i}`, i])),
    });
    const r = await checkStrength({ response: { ...response, body }, checks: [{ type: 'status', expected: 200 }] });
    expect(r.fieldsLeftOut).toBeGreaterThan(50);
  }, 20_000);

  it('testpion lint checks: a collection, its folder scripts and saved examples', async () => {
    const { dir } = tempDir('tp-strength-');
    const ws = join(dir, 'ws');
    const home = join(dir, 'home');
    expect((await runCli(['workspace', 'create', 'S', '--path', ws], { home })).status).toBe(0);
    const store = WorkspaceStore.open(ws);
    const example = { id: 'e1', name: 'ok', status: 200, headers: [{ key: 'content-type', value: 'application/json' }], body: response.body };
    store.saveCollection({
      id: 'shop',
      name: 'Shop',
      meta: { createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' },
      items: [
        {
          kind: 'folder',
          id: 'f',
          name: 'Pets',
          testScript: "tp.test('id', () => tp.expect(tp.response.json().id).to.be.a('number'))",
          items: [{ kind: 'http', id: 'r1', name: 'Read', request: { method: 'GET', url: 'http://x.test/p' }, assertions: [{ type: 'status', expected: 200 }], examples: [example] }],
        },
        { kind: 'http', id: 'r2', name: 'Never sent', request: { method: 'GET', url: 'http://x.test/n' } },
      ],
    } as never);
    store.close();
    const out = await runCli(['lint', 'checks', 'Shop', '-w', ws, '--json', '--min', '90'], { home });
    expect(out.status, out.err).toBe(1);
    const r = JSON.parse(out.out).data;
    expect(r.requests[0].name).toBe('Pets / Read');
    expect(r.requests[0].missed.map((m: { what: string }) => m.what)).not.toContain('$.id is missing');
    expect(r.requests[0].missed.map((m: { what: string }) => m.what)).toContain('$.owner is missing');
    expect(r.noAnswer).toEqual([{ id: 'r2', name: 'Never sent' }]);
    const text = await runCli(['lint', 'checks', 'Shop', '-w', ws, '--min', '1'], { home });
    expect(text.status, text.err).toBe(0);
    expect(text.out).toMatch(/would pass: /);
  }, 60_000);
});
