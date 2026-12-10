// The MCP tool load_test with plan.accessLog (a server log replayed) and plan.exportJmx (the test as a JMeter plan).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { createTestPionMcpServer, MemorySecretStore, WorkspaceManager, WorkspaceStore } from '../../packages/core/src/index.js';
import { parseJmx } from '../../packages/core/src/import/jmx-import.js';
import { tempDir } from '../helpers.js';

const tmp = tempDir('tp-load-extras-mcp-');
const root = join(tmp.dir, 'ws');
const seen: Array<{ method: string; url: string; cookie?: string }> = [];
let server: Server;
let base = '';
let store: WorkspaceStore;
let client: Client;

const stamp = (sec: number) => `10/Oct/2026:13:${String(Math.floor(sec / 60) + 10).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')} +0000`;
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

const call = async (args: Record<string, unknown>) => {
  const r = (await client.callTool({ name: 'load_test', arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
  return { error: !!r.isError, text: r.content[0]?.text ?? '' };
};
const ok = async (args: Record<string, unknown>) => {
  const r = await call(args);
  expect(r.error, r.text).toBe(false);
  return JSON.parse(r.text) as Record<string, any>;
};

beforeAll(async () => {
  server = createServer((req, res) => {
    seen.push({ method: req.method ?? '', url: req.url ?? '', cookie: req.headers.cookie });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(req.method === 'HEAD' ? undefined : '{"ok":true}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const s = WorkspaceStore.create(root, 'Load extras');
  s.saveEnvironment({
    id: 'dev',
    name: 'Dev',
    variables: [
      { key: 'baseUrl', value: base },
      { key: 'apiKey', value: 'k-123456789', secret: true },
    ],
  } as never);
  s.saveEnvironment({ id: 'prod', name: 'Production', isProduction: true, variables: [{ key: 'baseUrl', value: base }] } as never);
  s.saveCollection({
    schemaVersion: '1.0',
    id: 'c1',
    name: 'Shop',
    version: 0,
    updatedAt: '',
    variables: [],
    items: [{ kind: 'http', id: 'r1', name: 'List pets', request: { method: 'GET', url: '{{baseUrl}}/api/pets', headers: [{ key: 'X-Api-Key', value: '{{apiKey}}' }] } }],
  } as never);
  mkdirSync(join(root, 'logs'), { recursive: true });
  writeFileSync(join(root, 'logs', 'access.log'), `${LOG}\n`);
  // a log of five minutes: longer than a load test from an agent may last
  writeFileSync(join(root, 'logs', 'long.log'), `${[0, 100, 200, 300].map((sec) => line(sec, 'GET', `/api/pets/${sec}`)).join('\n')}\n`);
  writeFileSync(join(tmp.dir, 'outside.log'), `${LOG}\n`);
  mkdirSync(join(root, 'tests'), { recursive: true });
  writeFileSync(join(root, 'tests', 'one.yaml'), 'tests:\n  - id: one\n    name: Read pets\n    type: http\n    request: { method: GET, url: "{{baseUrl}}/api/pets" }\n');
  s.close();
  store = WorkspaceStore.open(root);
  const srv = createTestPionMcpServer({ store, secrets: new MemorySecretStore(), settings: new WorkspaceManager(join(tmp.dir, 'home')).loadSettings() });
  const [a, b] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'test', version: '1' });
  await srv.connect(a);
  await client.connect(b);
}, 30_000);
afterAll(async () => {
  await client.close();
  store.close();
  server.close();
  tmp.cleanup();
});

describe('load_test plan.accessLog', () => {
  it('dryRun says what would be replayed and sends nothing', async () => {
    const r = await ok({ plan: { accessLog: { file: 'logs/access.log', baseUrl: base, dryRun: true } } });
    expect(r).toMatchObject({ file: 'logs/access.log', format: 'combined', lines: 8, read: 7, skippedCount: 1, baseUrl: base, durationSec: 3, sent: false });
    expect(r.summary.requests).toBe(5);
    expect(r.summary.byMethod).toEqual({ GET: 4, HEAD: 1 });
    expect(JSON.stringify(r)).not.toContain('s3cr3t-value');
    const narrowed = await ok({ plan: { accessLog: { file: 'logs/access.log', baseUrl: base, include: ['/api/pets'], exclude: ['/api/pets/1'], maxRequests: 1, dryRun: true } } });
    expect(narrowed.summary.requests).toBe(1);
    expect(seen).toHaveLength(0);
  });

  it('refuses what does not fit: a file outside the workspace, writes without consent, another target, a remote host, production, a log too long for 60 s', async () => {
    const refused = async (args: Record<string, unknown>, why: RegExp) => {
      const r = await call(args);
      expect(r.error, r.text).toBe(true);
      expect(r.text).toMatch(why);
    };
    await refused({ plan: { accessLog: { file: '../outside.log', baseUrl: base } } }, /escapes the workspace/);
    await refused({ plan: { accessLog: { file: join(tmp.dir, 'outside.log'), baseUrl: base } } }, /escapes the workspace/);
    await refused({ plan: { accessLog: { file: 'logs/none.log', baseUrl: base } } }, /No such access log/);
    await refused({ plan: { accessLog: { baseUrl: base } } }, /plan\.accessLog\.file/);
    await refused({ plan: { accessLog: { file: 'logs/access.log' } } }, /needs a base URL/);
    await refused({ plan: { accessLog: { file: 'logs/access.log', baseUrl: base, methods: ['GET', 'POST'] } } }, /can change data/);
    await refused({ url: base, plan: { stages: '5s:2', accessLog: { file: 'logs/access.log', baseUrl: base } } }, /leave out url, plan\.stages/);
    await refused({ plan: { accessLog: { file: 'logs/access.log', baseUrl: 'https://example.com' } } }, /requires explicit opt-in/);
    await refused({ environment: 'Production', plan: { accessLog: { file: 'logs/access.log', baseUrl: '{{baseUrl}}' } } }, /production/i);
    const long = await call({ plan: { accessLog: { file: 'logs/long.log', baseUrl: base } } });
    expect(long.error).toBe(true);
    expect(long.text).toMatch(/replays over 301 s: a load test from here lasts at most 60 s/);
    expect(long.text).toMatch(/accessLog\.speed 5\.2 or more/);
    // its dry run is still answered
    expect((await ok({ plan: { accessLog: { file: 'logs/long.log', baseUrl: base, dryRun: true } } })).durationSec).toBe(301);
    expect(seen).toHaveLength(0);
  }, 30_000);

  it('replays the log: the recorded requests once each, in order, nothing but method and path', async () => {
    const r = await ok({ environment: 'Dev', plan: { accessLog: { file: 'logs/access.log', baseUrl: '{{baseUrl}}', speed: 2 } }, thresholds: ['errors<1%'] });
    expect(r.requests).toBe(5);
    expect(r.accessLog).toMatchObject({ file: 'logs/access.log', format: 'combined', read: 7, requests: 5, durationSec: 2 });
    expect(r.environment).toBe('Dev');
    expect(r.passed).toBe(true);
    expect(r.unresolved).toEqual([]);
    expect(seen.map((s) => `${s.method} ${s.url}`).sort()).toEqual(['GET /api/owners', 'GET /api/pets', 'GET /api/pets/1', 'GET /api/pets/2?page=2', 'HEAD /api/health']);
    const at = (url: string) => seen.findIndex((s) => s.url === url);
    expect(at('/api/pets')).toBeLessThan(at('/api/owners'));
    expect(seen.every((s) => s.cookie === undefined)).toBe(true);
  }, 60_000);
});

describe('load_test plan.exportJmx', () => {
  it('writes the test as a JMeter plan inside the workspace and sends nothing', async () => {
    const before = seen.length;
    const r = await ok({ url: `${base}/api/pets?page=2`, virtualUsers: 7, durationSec: 30, plan: { think: '500', exportJmx: 'load/pets.jmx' } });
    expect(r).toMatchObject({ file: 'load/pets.jmx', sent: false, summary: { threadGroups: 1, samplers: 1, timers: 1 } });
    expect(Array.isArray(r.notes)).toBe(true);
    const xml = readFileSync(join(root, 'load', 'pets.jmx'), 'utf8');
    expect(JSON.stringify(parseJmx(xml).collections)).toContain('/api/pets');
    // a collection with the environment's values, secrets by name only; a flow
    const col = await ok({ collection: 'Shop', environment: 'Dev', plan: { exportJmx: 'load/shop.jmx' } });
    expect(col.summary.samplers).toBe(1);
    const shop = readFileSync(join(root, 'load', 'shop.jmx'), 'utf8');
    expect(shop).toContain('testname="List pets"');
    expect(shop).not.toContain('k-123456789');
    expect(col.notes.join('\n')).toMatch(/Set apiKey when you run the plan/);
    expect((await ok({ test_file: 'one.yaml', plan: { exportJmx: 'load/one.jmx' } })).summary.samplers).toBe(1);
    expect(seen).toHaveLength(before);
  }, 30_000);

  it('never writes over a file or outside the workspace, and says what has no JMeter form', async () => {
    const refused = async (args: Record<string, unknown>, why: RegExp) => {
      const r = await call(args);
      expect(r.error, r.text).toBe(true);
      expect(r.text).toMatch(why);
    };
    await refused({ url: base, plan: { exportJmx: 'load/pets.jmx' } }, /exists already/);
    await refused({ url: base, plan: { exportJmx: '../escaped.jmx' } }, /escapes the workspace/);
    expect(existsSync(join(tmp.dir, 'escaped.jmx'))).toBe(false);
    await refused({ url: base, plan: { exportJmx: 'load/pets.xml' } }, /\.jmx file inside the workspace/);
    await refused({ grpc: { target: 'localhost:50051', method: 'a.B/C' }, plan: { exportJmx: 'load/grpc.jmx' } }, /no JMeter form/);
    await refused({ plan: { accessLog: { file: 'logs/access.log', baseUrl: base }, exportJmx: 'load/log.jmx' } }, /leave out plan\.exportJmx/);
  }, 30_000);
});
