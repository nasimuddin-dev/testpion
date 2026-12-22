import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { McpManager, normalizeTest, ProviderRegistry, Redactor, runTests, VariableScope, type ExecServices, type RunSummary, type TestResult } from '../../packages/core/src/index.js';

// Review 2026-12-17, the runner: a run always ends with a summary — when steps wait for a step that is not in the run, that
// comes later in the file, or that wait for each other; when it bails; when it is cancelled while steps wait for a worker.
let server: Server;
let base = '';

beforeAll(async () => {
  server = createServer((req, res) => {
    const slow = /\/slow\/(\d+)/.exec(req.url ?? '');
    const answer = () => {
      res.writeHead(req.url?.startsWith('/missing') ? 404 : 200, { 'content-type': 'application/json' });
      res.end('{}');
    };
    if (slow) setTimeout(answer, Number(slow[1]));
    else answer();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

function services(): ExecServices {
  const vars = new VariableScope();
  const redactor = new Redactor();
  return { vars, providers: new ProviderRegistry([], vars, redactor), mcp: new McpManager(() => undefined), mcpServers: [], redactor, pricing: [], defaultTimeoutMs: 10_000 };
}

/** The run, or 'hung' when it has not ended in time (what each of these did before the fix). */
async function run(tests: Array<Record<string, unknown>>, o: { concurrency: number; bail?: boolean; signal?: AbortSignal; hangMs?: number }) {
  const results = new Map<string, TestResult>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const summary = await Promise.race([
    runTests({
      name: 'review',
      tests: tests.map((t, i) => normalizeTest(t, undefined, i)),
      services: services(),
      concurrency: o.concurrency,
      bail: o.bail,
      signal: o.signal,
      onEvent: (e) => void (e.type === 'test-end' && results.set(e.result.id, e.result)),
    }),
    new Promise<'hung'>((r) => {
      timer = setTimeout(() => r('hung'), o.hangMs ?? 8000);
    }),
  ]);
  clearTimeout(timer);
  const status = Object.fromEntries([...results].map(([k, r]) => [k, r.status]));
  return { summary: summary as RunSummary | 'hung', status, results };
}

const log = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: id.toUpperCase(), type: 'log', message: id, ...extra });

describe('steps that depend on a step the run does not have', () => {
  it('more of them than the run reads ahead: each is skipped with the reason, the others run, the run ends', async () => {
    // (concurrency 4 reads 8 steps ahead: the ninth dependant used to stop the run from reading the file to its end)
    const dependants = Array.from({ length: 12 }, (_, i) => log(`d${i}`, { dependsOn: ['login'] }));
    const { summary, status, results } = await run([...dependants, log('free')], { concurrency: 4 });
    expect(summary).not.toBe('hung');
    expect(Object.keys(status).length).toBe(13);
    for (const d of dependants) expect(status[d.id]).toBe('skipped');
    expect(String(results.get('d0')!.metadata!.reason)).toMatch(/login/);
    expect(status.free).toBe('passed');
  });

  it('a step written before the step it depends on waits for it, also one at a time', async () => {
    const { summary, status } = await run([log('b', { dependsOn: ['a'] }), log('c', { dependsOn: ['a'] }), log('a'), log('z')], { concurrency: 1 });
    expect(summary).not.toBe('hung');
    expect(status).toEqual({ a: 'passed', b: 'passed', c: 'passed', z: 'passed' });
  });

  it('steps that wait for each other are skipped, not waited for', async () => {
    const { summary, status } = await run([log('a', { dependsOn: ['b'] }), log('b', { dependsOn: ['a'] }), log('z')], { concurrency: 2 });
    expect(summary).not.toBe('hung');
    expect(status).toEqual({ a: 'skipped', b: 'skipped', z: 'passed' });
  });

  it('reading ahead does not start a later step early: a step still sees the result of the one before it', async () => {
    const { status } = await run([{ id: 'a', name: 'A', url: `${base}/missing`, assertions: [{ type: 'status', expected: 200 }] }, log('b', { dependsOn: ['a'] }), log('e', { if: 'status == 404' })], {
      concurrency: 1,
    });
    expect(status).toEqual({ a: 'failed', b: 'skipped', e: 'passed' });
  });
});

describe('a run that stops early', () => {
  it('bail with steps waiting for a worker and steps waiting for those: the run ends with its summary', async () => {
    const { summary, status } = await run(
      [
        { id: 'slow', name: 'Slow', url: `${base}/slow/300` },
        { id: 'fail', name: 'Fail', url: `${base}/missing`, assertions: [{ type: 'status', expected: 200 }] },
        { id: 'd1', name: 'D1', url: `${base}/slow/50` },
        { id: 'd2', name: 'D2', url: `${base}/ok`, dependsOn: ['d1'] },
      ],
      { concurrency: 2, bail: true },
    );
    expect(summary).not.toBe('hung');
    expect(status.fail).toBe('failed');
    expect(status.d2).not.toBe('passed');
    expect((summary as RunSummary).failed).toBe(1);
  });

  it('cancelled while steps wait for a worker: a summary, not a "Cancelled while waiting for a worker" error', async () => {
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 80);
    const tests = Array.from({ length: 6 }, (_, i) => ({ id: `s${i}`, name: `S${i}`, url: `${base}/slow/400` }));
    const { summary, status } = await run(tests, { concurrency: 2, signal: ctrl.signal });
    expect(summary).not.toBe('hung');
    expect(typeof (summary as RunSummary).total).toBe('number');
    // the steps that had not started did not run
    expect(Object.values(status).filter((s) => s === 'passed').length).toBeLessThan(6);
  });
});
