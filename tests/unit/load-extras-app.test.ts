// The app's handlers for an access log as a load test's target and for a load test as a JMeter plan.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Backend } from '../../apps/desktop/backend/backend.js';
import { parseJmx } from '../../packages/core/src/import/jmx-import.js';

const home = mkdtempSync(join(tmpdir(), 'tp-load-extras-app-'));
const outside = mkdtempSync(join(tmpdir(), 'tp-load-extras-out-'));
const events: Array<{ event: string; payload: any }> = [];
const be = new Backend({ appDir: home, emit: (event: string, payload: unknown) => void events.push({ event, payload }), noMonitors: true });
const seen: Array<{ method: string; url: string; cookie?: string; replay?: string; authorization?: string }> = [];
let api: Server;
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

/** The last snapshot of a started load test. */
async function finished(id: string): Promise<any> {
  for (let i = 0; i < 600; i++) {
    const failed = events.find((e) => e.event === 'load.error' && e.payload.id === id);
    if (failed) throw new Error(`load.error: ${JSON.stringify(failed.payload.error)}`);
    const done = events.find((e) => e.event === 'load.snapshot' && e.payload.id === id && e.payload.snapshot.done);
    if (done && events.some((e) => e.event === 'load.recorded' && e.payload.id === id)) return done.payload.snapshot;
    await new Promise((ok) => setTimeout(ok, 50));
  }
  throw new Error('the load test did not finish');
}

beforeAll(async () => {
  api = createServer((req, res) => {
    seen.push({ method: req.method ?? '', url: req.url ?? '', cookie: req.headers.cookie, replay: req.headers['x-replay'] as string | undefined, authorization: req.headers.authorization });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(req.method === 'HEAD' ? undefined : '{"ok":true}');
  });
  await new Promise<void>((ok) => api.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  mkdirSync(join(be.ws.root, 'logs'), { recursive: true });
  writeFileSync(join(be.ws.root, 'logs', 'access.log'), `${LOG}\n`);
  writeFileSync(join(outside, 'elsewhere.log'), `${LOG}\n`);
  be.ws.saveEnvironment({
    id: 'prod',
    name: 'Production',
    isProduction: true,
    variables: [
      { key: 'baseUrl', value: base },
      { key: 'apiKey', value: 'k-123456789', secret: true },
    ],
  } as never);
  be.ws.saveEnvironment({
    id: 'dev',
    name: 'Dev',
    variables: [
      { key: 'baseUrl', value: base },
      { key: 'apiKey', value: 'k-123456789', secret: true },
    ],
  } as never);
  be.ws.saveCollection({
    schemaVersion: '1.0',
    id: 'c-shop',
    name: 'Shop',
    version: 0,
    updatedAt: '',
    variables: [],
    items: [
      { kind: 'http', id: 'r1', name: 'List pets', request: { method: 'GET', url: '{{baseUrl}}/api/pets', headers: [{ key: 'X-Api-Key', value: '{{apiKey}}' }] } },
      { kind: 'http', id: 'r2', name: 'Add a pet', request: { method: 'POST', url: '{{baseUrl}}/api/pets', headers: [], body: { type: 'json', content: '{"name":"Tom"}' } } },
    ],
  } as never);
  mkdirSync(join(be.ws.root, 'tests'), { recursive: true });
  writeFileSync(
    join(be.ws.root, 'tests', 'checkout.yaml'),
    [
      'name: Checkout',
      'tests:',
      '  - id: login',
      '    name: Log in',
      '    type: http',
      '    load: { transaction: /login }',
      '    request: { method: POST, url: "{{baseUrl}}/api/login", body: { type: json, content: \'{"user":"amy"}\' } }',
      '    extract: { token: $.token }',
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
}, 30_000);

afterAll(async () => {
  await be.dispose();
  await new Promise<void>((ok) => api.close(() => ok()));
  for (const d of [home, outside]) rmSync(d, { recursive: true, force: true, maxRetries: 3 });
});

describe('an access log as the target of a load test', () => {
  it('load.accessLogPreview reads a log of the workspace and says what would be sent; nothing is', async () => {
    const r = (await be.invoke('load.accessLogPreview', { file: 'logs/access.log', baseUrl: base })) as any;
    expect(r).toMatchObject({ file: 'logs/access.log', format: 'combined', lines: 8, read: 7, skippedCount: 1, baseUrl: base, durationSec: 3, sent: false });
    expect(r.summary.requests).toBe(5);
    expect(r.summary.byMethod).toEqual({ GET: 4, HEAD: 1 });
    expect(r.summary.dropped).toEqual({ 'static file': 1, 'method POST': 1 });
    expect(r.skipped[0]).toMatchObject({ line: 8 });
    expect(typeof r.stages).toBe('string');
    expect(r.notes.join(' ')).toMatch(/query value that looks like a credential/);
    expect(JSON.stringify(r)).not.toContain('s3cr3t-value');
    // the options narrow it, the same as the CLI's flags
    const narrowed = (await be.invoke('load.accessLogPreview', {
      file: 'logs/access.log',
      baseUrl: base,
      include: ['/api/pets'],
      exclude: ['/api/pets/1'],
      maxRequests: 2,
      speed: 2,
      keepStatic: true,
    })) as any;
    expect(narrowed.summary.requests).toBe(2);
    expect(narrowed.summary.dropped).toMatchObject({ 'path left out': 4, 'method POST': 1 });
    // a file anywhere on this computer, by its path
    const there = (await be.invoke('load.accessLogPreview', { path: join(outside, 'elsewhere.log'), baseUrl: base })) as any;
    expect(there.summary.requests).toBe(5);
    expect(seen).toHaveLength(0);
  });

  it('says what is wrong: no file, a file outside the workspace, no base URL, writes without consent, a file that is no log', async () => {
    await expect(be.invoke('load.accessLogPreview', { baseUrl: base })).rejects.toThrow(/give the access log/);
    await expect(be.invoke('load.accessLogPreview', { file: 'logs/none.log', baseUrl: base })).rejects.toThrow(/No such access log/);
    await expect(be.invoke('load.accessLogPreview', { file: '../elsewhere.log', baseUrl: base })).rejects.toThrow();
    await expect(be.invoke('load.accessLogPreview', { file: 'logs/access.log' })).rejects.toThrow(/missing baseUrl/);
    await expect(be.invoke('load.accessLogPreview', { file: 'logs/access.log', baseUrl: 'ftp://files' })).rejects.toThrow(/base URL/);
    await expect(be.invoke('load.accessLogPreview', { file: 'logs/access.log', baseUrl: base, methods: ['GET', 'POST'] })).rejects.toThrow(/can change data/);
    await expect(be.invoke('load.accessLogPreview', { file: 'logs/access.log', baseUrl: base, speed: -1 })).rejects.toThrow(/speed is a number above 0/);
    await expect(be.invoke('load.accessLogPreview', { file: 'workspace.json', baseUrl: base })).rejects.toThrow(/no line of an access log/);
    // with consent the writes are in the plan, without a body
    const writes = (await be.invoke('load.accessLogPreview', { file: 'logs/access.log', baseUrl: base, allowWrites: true })) as any;
    expect(writes.summary.byMethod).toEqual({ GET: 4, HEAD: 1, POST: 1 });
    expect(writes.notes.join(' ')).toMatch(/DELETE are replayed without a body/);
    // no dialog on this host: the pick says so
    await expect(be.invoke('load.accessLogPick', {})).rejects.toThrow(/needs the desktop app/);
    expect(seen).toHaveLength(0);
  });

  it('load.start replays it: the recorded requests once each, in order, with the given headers and nothing of the log but method and path', async () => {
    const r = (await be.invoke('load.start', {
      config: { target: { kind: 'http', request: { method: 'GET', url: '' } }, virtualUsers: 40, durationSec: 600, allowRemoteHosts: false },
      plan: { stages: '1m:100', model: 'users', onError: 'continue' },
      accessLog: { file: 'logs/access.log', baseUrl: '{{baseUrl}}', speed: 2, headers: [{ key: 'X-Replay', value: 'yes' }] },
      environment: 'Dev',
    })) as any;
    expect(r.id).toMatch(/^load-/);
    expect(r.accessLog).toMatchObject({ requests: 5, durationSec: 2 });
    expect(r.feed).toMatchObject({ rows: 5, truncated: false });
    expect(r.unresolved).toEqual([]);
    const snap = await finished(r.id);
    expect(snap.requests).toBe(5);
    expect(snap.model).toBe('arrivals');
    expect(seen.map((s) => `${s.method} ${s.url}`).sort()).toEqual(['GET /api/owners', 'GET /api/pets', 'GET /api/pets/1', 'GET /api/pets/2?page=2', 'HEAD /api/health']);
    const at = (url: string) => seen.findIndex((s) => s.url === url);
    expect(at('/api/pets')).toBeLessThan(at('/api/owners'));
    expect(seen.every((s) => s.cookie === undefined && s.authorization === undefined && s.replay === 'yes')).toBe(true);
    // in the history under the log's name
    const history = (await be.invoke('load.history', {})) as Array<{ id: string; target: string }>;
    expect(history.find((h) => h.id === r.id)?.target).toBe('access log access.log → {{baseUrl}}');
  }, 60_000);

  it('load.start with a log is guarded like every load start: a production environment asks first, a remote host needs its opt-in', async () => {
    const before = seen.length;
    const config = { target: { kind: 'http', request: { method: 'GET', url: '' } }, virtualUsers: 1, durationSec: 1 };
    await expect(be.invoke('load.start', { config, accessLog: { file: 'logs/access.log', baseUrl: '{{baseUrl}}' }, environment: 'Production' })).rejects.toThrow(/production/i);
    await expect(be.invoke('load.start', { config, accessLog: { file: 'logs/access.log', baseUrl: 'https://example.com' } })).rejects.toThrow(/requires explicit opt-in/);
    await expect(be.invoke('load.start', { config, accessLog: { file: 'logs/access.log', baseUrl: base, methods: ['DELETE'] } })).rejects.toThrow(/can change data/);
    await expect(be.invoke('load.start', { config, accessLog: { path: join(outside, 'none.log'), baseUrl: base } })).rejects.toThrow(/No such access log/);
    expect(seen).toHaveLength(before);
  }, 30_000);
});

describe('a load test as a JMeter plan', () => {
  const url = () => ({
    config: {
      target: { kind: 'http', request: { method: 'GET', url: `${base}/api/pets?page=2`, headers: [{ key: 'Authorization', value: 'Bearer abc.def.ghi-123456' }] } },
      virtualUsers: 7,
      durationSec: 30,
      rampUpSec: 3,
      rampDownSec: 2,
    },
    plan: { think: '500', onError: 'continue' },
    name: 'Pets under load',
  });

  it('load.exportJmx answers the plan of a URL load test with notes; secrets are variables unless asked for; nothing is sent', async () => {
    const before = seen.length;
    const r = (await be.invoke('load.exportJmx', url())) as { xml: string; notes: string[]; summary: Record<string, unknown> };
    expect(r.summary).toMatchObject({ threadGroups: 1, samplers: 1, timers: 1 });
    expect(r.xml).toContain('<jmeterTestPlan');
    expect(r.xml).toContain('testname="Pets under load"');
    expect(r.xml).not.toContain('abc.def.ghi-123456');
    expect(r.notes.join('\n')).toMatch(/Authorization header .* is not written to the file/);
    expect(r.notes.join('\n')).toMatch(/ramp-down of 2 s is not carried/);
    const doc = parseJmx(r.xml);
    expect(JSON.stringify(doc.collections)).toContain('/api/pets');
    const open = (await be.invoke('load.exportJmx', { ...url(), includeSecrets: true })) as { xml: string };
    expect(open.xml).toContain('abc.def.ghi-123456');
    expect(seen).toHaveLength(before);
  });

  it('writes it inside the workspace (never outside, never over a file unless forced), or hands it over as a download', async () => {
    const r = (await be.invoke('load.exportJmx', { ...url(), file: 'load/pets.jmx' })) as { path: string; xml?: string; notes: string[] };
    expect(r.path).toBe('load/pets.jmx');
    expect(r.xml).toBeUndefined();
    expect(readFileSync(join(be.ws.root, 'load', 'pets.jmx'), 'utf8')).toContain('<jmeterTestPlan');
    await expect(be.invoke('load.exportJmx', { ...url(), file: 'load/pets.jmx' })).rejects.toThrow(/exists already/);
    await expect(be.invoke('load.exportJmx', { ...url(), file: 'load/pets.jmx', force: true })).resolves.toMatchObject({ path: 'load/pets.jmx' });
    await expect(be.invoke('load.exportJmx', { ...url(), file: 'load/pets.xml' })).rejects.toThrow(/\.jmx file/);
    await expect(be.invoke('load.exportJmx', { ...url(), file: '../escaped.jmx' })).rejects.toThrow();
    expect(existsSync(join(be.ws.root, '..', 'escaped.jmx'))).toBe(false);
    // no save dialog on this host: the content comes back to download
    const saved = (await be.invoke('load.exportJmx', { ...url(), save: true })) as { saved: { download?: { name: string; content: string; type: string } }; notes: string[] };
    expect(saved.saved.download).toMatchObject({ name: 'Pets-under-load.jmx', type: 'application/xml' });
    expect(Buffer.from(saved.saved.download!.content, 'base64').toString('utf8')).toContain('<jmeterTestPlan');
  });

  it('exports a collection, a flow with its transactions and pauses, and a saved shape; the environment gives the values, secrets by name', async () => {
    const col = (await be.invoke('load.exportJmx', {
      config: { target: { kind: 'sequence', requests: [] }, virtualUsers: 5, durationSec: 20 },
      collection: { collectionId: 'c-shop', scripts: true },
      plan: { stages: '10s:5, 10s:5' },
      feed: undefined,
      environment: 'Dev',
    })) as { xml: string; notes: string[]; summary: { samplers: number; variables: string[] } };
    expect(col.summary.samplers).toBe(2);
    expect(col.summary.variables).toEqual(expect.arrayContaining(['apiKey']));
    expect(col.xml).toContain('testname="List pets"');
    expect(col.xml).not.toContain('k-123456789');
    expect(col.xml).toContain(new URL(base).port);
    expect(col.notes.join('\n')).toMatch(/scripts of the collection .* do not run in JMeter/);
    expect(col.notes.join('\n')).toMatch(/Set apiKey when you run the plan/);
    const one = (await be.invoke('load.exportJmx', {
      config: { target: { kind: 'sequence', requests: [] }, virtualUsers: 1, durationSec: 5 },
      collection: { collectionId: 'c-shop', selection: ['r2'] },
    })) as { summary: { samplers: number } };
    expect(one.summary.samplers).toBe(1);

    const flow = (await be.invoke('load.exportJmx', { config: { target: { kind: 'flow', file: 'checkout.yaml' }, virtualUsers: 3, durationSec: 20 } })) as {
      xml: string;
      summary: Record<string, unknown>;
    };
    expect(flow.summary).toMatchObject({ threadGroups: 1, samplers: 2, timers: 1, extractors: 1 });
    expect(flow.xml).toContain('TransactionController');
    expect(flow.xml).toContain('testname="checkout"');
  });

  it('says what cannot be exported', async () => {
    await expect(
      be.invoke('load.exportJmx', { config: { target: { kind: 'grpc', request: { target: 'localhost:50051', method: 'a.B/C', message: '{}' } }, virtualUsers: 1, durationSec: 1 } }),
    ).rejects.toThrow(/no JMeter form/);
    await expect(be.invoke('load.exportJmx', { config: { target: { kind: 'http', request: { method: 'GET', url: ' ' } }, virtualUsers: 1, durationSec: 1 } })).rejects.toThrow(/has no URL/);
    await expect(be.invoke('load.exportJmx', { config: { target: { kind: 'flow', file: 'none.yaml' }, virtualUsers: 1, durationSec: 1 } })).rejects.toThrow(/No such test file/);
    await expect(be.invoke('load.exportJmx', { config: { target: { kind: 'sequence', requests: [] }, virtualUsers: 1, durationSec: 1 }, collection: { collectionId: 'c-none' } })).rejects.toThrow();
    await expect(be.invoke('load.exportJmx', { config: {} })).rejects.toThrow(/config.target is missing/);
  });
});

describe('an access log in the app (review fixes)', () => {
  it('refuses a speed that is not a number (the Load view sends the text as typed, never leaves it out), a folder, and a base URL with a query', async () => {
    const config = { target: { kind: 'http', request: { method: 'GET', url: '' } }, virtualUsers: 1, durationSec: 1 };
    await expect(be.invoke('load.start', { config, accessLog: { file: 'logs/access.log', baseUrl: base, speed: '1.2.3' } })).rejects.toThrow(/speed is a number above 0, not 1\.2\.3/);
    await expect(be.invoke('load.accessLogPreview', { file: 'logs', baseUrl: base })).rejects.toThrow(/a file, not a folder/);
    await expect(be.invoke('load.accessLogPreview', { file: 'logs/access.log', baseUrl: `${base}/api?v=1` })).rejects.toThrow(/query or a fragment/);
  });
});
