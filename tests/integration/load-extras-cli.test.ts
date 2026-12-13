// The load extras through the built CLI: replaying an access log, a load test as a JMeter plan, a recording with think times.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseJmx } from '../../packages/core/src/import/jmx-import.js';
import { runCli, tempDir } from '../helpers.js';

const t = tempDir('tp-load-extras-');
const dir = t.real;
const homeDir = tempDir('tp-load-extras-home-');
const home = homeDir.real;
const seen: Array<{ method: string; url: string; cookie?: string }> = [];
let server: Server;
let base = '';

const stamp = (sec: number) => `10/Oct/2026:13:55:${String(sec).padStart(2, '0')} +0000`;
const line = (sec: number, method: string, path: string, status = 200) => `127.0.0.1 - alice [${stamp(sec)}] "${method} ${path} HTTP/1.1" ${status} 512 "https://shop.test/" "Mozilla/5.0"`;
const LOG = [
  line(0, 'GET', '/api/pets'),
  line(0, 'GET', '/api/pets/1'),
  line(0, 'GET', '/static/app.js'),
  line(1, 'GET', '/api/pets/2?token=s3cr3t-value&page=2'),
  line(1, 'POST', '/api/pets', 201),
  line(2, 'HEAD', '/api/health'),
  line(2, 'GET', '/api/owners'),
  'not a line of a log',
].join('\n');

beforeAll(async () => {
  for (const d of ['tests', 'collections', 'environments']) mkdirSync(join(dir, d), { recursive: true });
  writeFileSync(join(dir, 'access.log'), `${LOG}\n`);
  writeFileSync(
    join(dir, 'workspace.json'),
    JSON.stringify({ schemaVersion: '1.0', id: 'ws-load-extras', name: 'Load extras', variables: [], createdAt: '2026-10-10T00:00:00.000Z', updatedAt: '2026-10-10T00:00:00.000Z' }),
  );
  server = createServer((req, res) => {
    seen.push({ method: req.method ?? '', url: req.url ?? '', cookie: req.headers.cookie });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(req.method === 'HEAD' ? undefined : '{"ok":true}');
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 30_000);
afterAll(async () => {
  await new Promise((done) => server.close(done));
  t.cleanup();
  homeDir.cleanup();
});

describe('testpion load --access-log', () => {
  it('--dry-run --json - says what would be replayed and sends nothing', async () => {
    const r = await runCli(['load', '--access-log', 'access.log', '--base-url', base, '--dry-run', '--json', '-'], { cwd: dir, home });
    expect(r.status, r.out + r.err).toBe(0);
    const j = JSON.parse(r.out);
    expect(j).toMatchObject({ file: 'access.log', format: 'combined', lines: 8, read: 7, skippedCount: 1, baseUrl: base, sent: false });
    // GET and HEAD of the API: the script and the POST are left out
    expect(j.summary.requests).toBe(5);
    expect(j.summary.byMethod).toEqual({ GET: 4, HEAD: 1 });
    expect(j.summary.byPath.map((p: { path: string }) => p.path)).toContain('/api/owners');
    expect(Object.values(j.summary.dropped as Record<string, number>).reduce((a, b) => a + b, 0)).toBe(2);
    expect(j.skipped[0]).toMatchObject({ line: 8 });
    expect(typeof j.stages).toBe('string');
    expect(JSON.stringify(j)).not.toContain('s3cr3t-value');
    expect(seen).toHaveLength(0);
    // as text, and to a file
    const text = await runCli(['load', '--access-log', 'access.log', '--base-url', base, '--dry-run', '--json', 'plan.json'], { cwd: dir, home });
    expect(text.status, text.out + text.err).toBe(0);
    expect(text.out).toMatch(/Would replay 5 requests/);
    expect(JSON.parse(readFileSync(join(dir, 'plan.json'), 'utf8')).summary.requests).toBe(5);
    expect(seen).toHaveLength(0);
  }, 60_000);

  it('says what to do when an option is missing or does not fit', async () => {
    const noBase = await runCli(['load', '--access-log', 'access.log'], { cwd: dir, home });
    expect(noBase.status).not.toBe(0);
    expect(noBase.err + noBase.out).toMatch(/--access-log needs --base-url/);
    const both = await runCli(['load', base, '--access-log', 'access.log', '--base-url', base, '--stages', '10s:5'], { cwd: dir, home });
    expect(both.status).not.toBe(0);
    expect(both.err + both.out).toMatch(/leave out a URL, --stages/);
    const writes = await runCli(['load', '--access-log', 'access.log', '--base-url', base, '--replay-method', 'GET', 'POST', '--dry-run'], { cwd: dir, home });
    expect(writes.status).not.toBe(0);
    expect(writes.err + writes.out).toMatch(/--allow-writes/);
    const alone = await runCli(['load', base, '--speed', '2'], { cwd: dir, home });
    expect(alone.status).not.toBe(0);
    expect(alone.err + alone.out).toMatch(/--speed goes with --access-log/);
    const query = await runCli(['load', '--access-log', 'access.log', '--base-url', `${base}/api?v=1`, '--dry-run'], { cwd: dir, home });
    expect(query.status).not.toBe(0);
    expect(query.err + query.out).toMatch(/query or a fragment/);
    const header = await runCli(['load', `${base}/api/pets`, '-H', 'X-Test', '--export-jmx', 'never.jmx'], { cwd: dir, home });
    expect(header.status).not.toBe(0);
    expect(header.err + header.out).toMatch(/--header is "Name: value", not "X-Test"/);
    expect(existsSync(join(dir, 'never.jmx'))).toBe(false);
    expect(seen).toHaveLength(0);
  }, 60_000);

  it('replays the log against a server: the recorded requests, once each, in order', async () => {
    const r = await runCli(['load', '--access-log', 'access.log', '--base-url', base, '--speed', '2', '--header', 'X-Replay: yes', '--json', 'result.json'], { cwd: dir, home });
    expect(r.status, r.out + r.err).toBe(0);
    expect(r.out).toMatch(/Replaying 5 requests/);
    expect(seen.map((s) => `${s.method} ${s.url}`).sort()).toEqual(['GET /api/owners', 'GET /api/pets', 'GET /api/pets/1', 'GET /api/pets/2?page=2', 'HEAD /api/health']);
    // the first second's requests before the last second's
    const at = (url: string) => seen.findIndex((s) => s.url === url);
    expect(at('/api/pets')).toBeLessThan(at('/api/owners'));
    expect(seen.every((s) => s.cookie === undefined)).toBe(true);
    const result = JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8'));
    expect(JSON.stringify(result)).toMatch(/"requests":\s*5/);
  }, 90_000);
});

describe('testpion load --export-jmx', () => {
  it('writes a URL load test as a JMeter plan that reads back, and sends nothing', async () => {
    const before = seen.length;
    const r = await runCli(['load', `${base}/api/pets?page=2`, '--vus', '7', '--duration', '30', '--header', 'Authorization: Bearer abc.def.ghi-123456', '--export-jmx', 'pets.jmx', '--json', '-'], {
      cwd: dir,
      home,
    });
    expect(r.status, r.out + r.err).toBe(0);
    const j = JSON.parse(r.out);
    expect(j.summary).toMatchObject({ threadGroups: 1, samplers: 1 });
    expect(Array.isArray(j.notes)).toBe(true);
    const xml = readFileSync(join(dir, 'pets.jmx'), 'utf8');
    expect(xml).toContain('<jmeterTestPlan');
    expect(xml).not.toContain('abc.def.ghi-123456');
    const doc = parseJmx(xml);
    const requests = JSON.stringify(doc.collections);
    expect(doc.collections).toHaveLength(1);
    expect(requests).toContain('/api/pets');
    expect(requests).toMatch(/"method":"GET"/);
    expect(seen).toHaveLength(before);
    // an existing file is kept unless --force
    const again = await runCli(['load', `${base}/api/pets`, '--export-jmx', 'pets.jmx'], { cwd: dir, home });
    expect(again.status).not.toBe(0);
    expect(again.err + again.out).toMatch(/--force/);
    expect((await runCli(['load', `${base}/api/pets`, '--export-jmx', 'pets.jmx', '--force'], { cwd: dir, home })).status).toBe(0);
    const name = await runCli(['load', `${base}/api/pets`, '--export-jmx', 'pets.xml'], { cwd: dir, home });
    expect(name.status).not.toBe(0);
    expect(name.err + name.out).toMatch(/\.jmx file/);
  }, 90_000);

  it('writes a flow with its transactions, pauses, checks and extractors', async () => {
    writeFileSync(
      join(dir, 'tests', 'checkout.yaml'),
      [
        'name: Checkout',
        'tests:',
        '  - id: login',
        '    name: Log in',
        '    type: http',
        '    load: { transaction: /login }',
        '    request: { method: POST, url: "{{baseUrl}}/api/login", body: { type: json, content: \'{"user":"amy"}\' } }',
        '    extract: { token: $.token }',
        '    assertions: [{ type: status, equals: 200 }]',
        '  - id: think-1',
        '    name: Think before /cart',
        '    type: delay',
        '    ms: 1500',
        '    dependsOn: [login]',
        '  - id: cart',
        '    name: Read the cart',
        '    type: http',
        '    load: { transaction: /cart }',
        '    dependsOn: [think-1]',
        '    request: { method: GET, url: "{{baseUrl}}/api/cart", headers: [{ key: Authorization, value: "Bearer {{token}}" }] }',
        '',
      ].join('\n'),
    );
    const r = await runCli(['load', '--test-file', 'checkout.yaml', '--vus', '3', '--duration', '20', '--export-jmx', 'checkout.jmx', '--json', 'jmx.json', '-w', '.'], { cwd: dir, home });
    expect(r.status, r.out + r.err).toBe(0);
    expect(r.out).toMatch(/wrote checkout\.jmx/);
    expect(JSON.parse(readFileSync(join(dir, 'jmx.json'), 'utf8')).summary).toMatchObject({ threadGroups: 1, samplers: 2, timers: 1, extractors: 1 });
    const xml = readFileSync(join(dir, 'checkout.jmx'), 'utf8');
    expect(xml).toContain('TransactionController');
    expect(xml).toContain('ConstantTimer');
    const doc = parseJmx(xml);
    const text = JSON.stringify(doc.collections);
    expect(text).toContain('/api/login');
    expect(text).toContain('/api/cart');
  }, 90_000);
});

describe('testpion flow from-har --think-times', () => {
  const iso = (ms: number) => new Date(Date.UTC(2026, 9, 10, 12, 0, 0) + ms).toISOString();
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
  const SHOP = 'https://shop.test';

  it('--dry-run --json gives the transactions and the pauses, and writes nothing', async () => {
    writeFileSync(
      join(dir, 'pets.har'),
      JSON.stringify({
        log: { entries: [entry(0, 'GET', `${SHOP}/pets`, 'document'), entry(200, 'GET', `${SHOP}/api/pets`, 'fetch'), entry(8000, 'POST', `${SHOP}/api/pets`, 'fetch', 201, '{"name":"Tom"}')] },
      }),
    );
    const r = await runCli(['flow', 'from-har', 'pets.har', '--think-times', '--dry-run', '--json', '-w', '.'], { cwd: dir, home });
    expect(r.status, r.out + r.err).toBe(0);
    const j = JSON.parse(r.out);
    const data = j.data ?? j;
    expect(data.transactions).toEqual([
      { name: '/pets', thinkMs: 0, steps: ['get-pets'] },
      { name: 'POST /api/pets', thinkMs: 7800, steps: ['post-pets'] },
    ]);
    expect(data.delays).toEqual([{ id: 'think-1', ms: 7800, before: 'post-pets' }]);
    expect(data.text).toMatch(/type: delay/);
    expect(data.text).toMatch(/transaction: POST \/api\/pets/);
    expect(existsSync(join(dir, 'tests', 'recorded'))).toBe(false);
    // a shorter longest pause; and the options only go with --think-times
    const capped = await runCli(['flow', 'from-har', 'pets.har', '--think-times', '--max-think', '2s', '--dry-run', '--json', '-w', '.'], { cwd: dir, home });
    const cj = JSON.parse(capped.out);
    expect((cj.data ?? cj).delays[0].ms).toBe(2000);
    const plain = await runCli(['flow', 'from-har', 'pets.har', '--dry-run', '--json', '-w', '.'], { cwd: dir, home });
    const pj = JSON.parse(plain.out);
    expect((pj.data ?? pj).transactions).toBeUndefined();
    expect((pj.data ?? pj).text).not.toMatch(/type: delay/);
    const alone = await runCli(['flow', 'from-har', 'pets.har', '--gap', '2s', '--dry-run', '-w', '.'], { cwd: dir, home });
    expect(alone.status).not.toBe(0);
    expect(alone.err + alone.out).toMatch(/--think-times/);
  }, 90_000);
});
