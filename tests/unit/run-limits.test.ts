import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createServer as tcpServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { lintTestFile, loadSuite, loadTestsFromFile, runDurationMs, runTests, suiteRunOptions, type RunOptions, type TestCase, type TestResult } from '../../packages/core/src/index.js';
import { fakeServices } from '../helpers.js';

let dir: string;
let server: Server;
let base: string;
let status = 200;
const seen: string[] = [];
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'tp-limits-'));
  server = createServer((req, res) => {
    seen.push(req.url!);
    if (req.url === '/slow') return void setTimeout(() => res.end('{}'), 20_000).unref();
    if (req.url === '/up') return void res.writeHead(status).end('ok');
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ id: 'o-7', url: req.url }));
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((ok) => server.close(ok));
  rmSync(dir, { recursive: true, force: true });
});

async function run(yaml: string, extra: Partial<RunOptions> = {}, vars: Record<string, string> = {}) {
  const file = join(dir, `t${Math.random().toString(36).slice(2)}.yaml`);
  writeFileSync(file, yaml);
  const tests: TestCase[] = [];
  for await (const t of loadTestsFromFile(file)) tests.push(t);
  const results: TestResult[] = [];
  const summary = await runTests({ name: 't', tests, services: fakeServices({ timeoutMs: 30_000, vars: { base, ...vars } }), traceMode: 'none', concurrency: 1, onEvent: (e) => void (e.type === 'test-end' && results.push(e.result)), ...extra });
  return { summary, by: Object.fromEntries(results.map((r) => [r.id, r])) };
}

describe('a run as a whole', () => {
  it('is stopped when it takes longer than it may: says what was running, still cleans up', async () => {
    const t0 = Date.now();
    const r = await run(
      `tests:
  - { id: fast, name: fast, type: http, url: "{{base}}/fast" }
  - { id: slow, name: The slow one, type: http, url: "{{base}}/slow", dependsOn: [fast] }
  - { id: after, name: after, type: http, url: "{{base}}/after", dependsOn: [slow] }
  - { id: clean, name: clean, type: http, url: "{{base}}/clean", finally: true }
`,
      { maxDurationMs: 700 },
    );
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(r.summary).toMatchObject({ cancelled: true, overTime: { limitMs: 700, running: ['The slow one'] } });
    expect(Object.keys(r.by).sort()).toEqual(['clean', 'fast']);
    expect(r.by.clean!.status).toBe('passed');
  });

  it('a run that ends in time says nothing of it', async () => {
    const r = await run(`tests:\n  - { id: a, name: a, type: http, url: "{{base}}/a" }\n`, { maxDurationMs: 60_000 });
    expect(r.summary.cancelled).toBe(false);
    expect(r.summary).not.toHaveProperty('overTime');
  });

  it('does not start until what it needs is up, and names what is not', async () => {
    const tcp = tcpServer((s) => s.end());
    await new Promise<void>((ok) => tcp.listen(0, '127.0.0.1', ok));
    const port = (tcp.address() as AddressInfo).port;
    const one = `tests:\n  - { id: a, name: a, type: http, url: "{{base}}/needs" }\n`;
    try {
      const up = await run(one, { requires: { targets: ['{{base}}/up', `127.0.0.1:${port}`, `redis://user:pw@127.0.0.1:${port}/0`] } });
      expect(up.by.a!.status).toBe('passed');
    } finally {
      await new Promise((ok) => tcp.close(ok));
    }
    seen.length = 0;
    await expect(run(one, { requires: { targets: ['{{base}}/up', `redis://user:secret-pw@127.0.0.1:${port}`, '{{nobody}}/x'] } })).rejects.toThrow(/did not start: 2 things it needs are not up.*no value/);
    await expect(run(one, { requires: { targets: [`redis://user:secret-pw@127.0.0.1:${port}`] } })).rejects.not.toThrow(/secret-pw/);
    expect(seen).not.toContain('/needs');
    // it comes up while the run waits
    status = 503;
    setTimeout(() => (status = 200), 300);
    expect((await run(one, { requires: { targets: ['{{base}}/up'], waitMs: 10_000 } })).by.a!.status).toBe('passed');
  });

  it('a resumed run goes on with the variables, responses and branches of the steps done before, and says what it lost', async () => {
    const yaml = `tests:
  - { id: make, name: make, type: http, url: "{{base}}/make", extract: { orderId: $.id, apiToken: $.id } }
  - { id: cond, name: cond, type: condition, if: "$.id == 'o-7'", dependsOn: [make] }
  - { id: yes, name: yes, type: http, url: "{{base}}/yes/{{orderId}}", dependsOn: [cond], when: true }
  - { id: no, name: no, type: http, url: "{{base}}/no", dependsOn: [cond], when: false }
  - { id: clean, name: clean, type: http, url: "{{base}}/clean/{{orderId}}", finally: true }
`;
    const results = join(dir, 'resume.jsonl');
    await run(yaml, { resultsFile: results });
    // as if it had been stopped after the condition (its clean-up ran)
    const lines = readFileSync(results, 'utf8').trim().split('\n').filter((l) => ['make', 'cond', 'clean'].includes((JSON.parse(l) as TestResult).id));
    writeFileSync(results, '');
    appendFileSync(results, lines.join('\n') + '\n');
    seen.length = 0;
    let info: { done: number; variables: number; lost: string[] } | undefined;
    const r = await run(yaml, { resultsFile: results, resume: true, onResumed: (i) => (info = i) });
    expect(seen).toEqual(['/yes/o-7', '/clean/o-7']);
    expect(r.by.no!.status).toBe('skipped');
    expect(info).toEqual({ done: 2, variables: 1, lost: ['apiToken'] });
    // a value given for this run wins
    writeFileSync(results, lines.join('\n') + '\n');
    seen.length = 0;
    const file = join(dir, 'given.yaml');
    writeFileSync(file, yaml);
    const services = fakeServices({ timeoutMs: 5000, vars: { base } });
    services.vars.set('orderId', 'mine', 'runtime');
    await runTests({ name: 't', tests: loadTestsFromFile(file), services, traceMode: 'none', concurrency: 1, resultsFile: results, resume: true });
    expect(seen).toContain('/yes/mine');
  });

  it('a suite says all of it, for every place that runs it', async () => {
    writeFileSync(join(dir, 'prep.yaml'), `tests:\n  - { id: prep, name: prep, type: log, message: hi }\n`);
    const text = `name: S\ntests: [x.yaml]\nsetup: [prep.yaml]\ntimeoutMs: 4000\nmaxDuration: 10m\nrequires: { targets: ["{{base}}/up"], wait: 90s }\n`;
    const file = join(dir, 's.suite.yaml');
    writeFileSync(file, text);
    expect(lintTestFile(text, { suite: true })).toEqual([]);
    expect(await suiteRunOptions(await loadSuite(file))).toMatchObject({ setup: [{ id: 'prep' }], timeoutMs: 4000, maxDurationMs: 600_000, requires: { targets: ['{{base}}/up'], waitMs: 90_000 } });
    writeFileSync(file, `tests: [x.yaml]\nrequires: { url: x }\n`);
    await expect(loadSuite(file)).rejects.toThrow(/requires: in .* is a list/);
    writeFileSync(file, `tests: [x.yaml]\nmaxDuration: soon\n`);
    await expect(loadSuite(file)).rejects.toThrow(/duration such as 90s/);
    expect(runDurationMs('1.5m', 'x')).toBe(90_000);
  });
});
