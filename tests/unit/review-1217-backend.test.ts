import { afterAll, describe, expect, it } from 'vitest';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Backend } from '../../apps/desktop/backend/backend.js';
import { appFileName, workspaceAppFile } from '../../apps/desktop/backend/app-files.js';
import { fuzzRuns } from '../../apps/desktop/backend/handlers/fuzz.js';
import { tempDir } from '../helpers.js';

// The fixes of the 2026-12-17 review in the desktop backend (planning/review-2026-12-17.md): each test fails without its fix.
// The app folder is one level down in the temp folder: a file name that escaped it would still land inside the temp folder.
const tmp = tempDir('tp-review-backend-');
const appDir = join(tmp.dir, 'app');
mkdirSync(appDir);
const be = new Backend({ appDir, emit: () => undefined, noMonitors: true });
const held: ServerResponse[] = [];
let arrived: () => void = () => undefined;
const server = createServer((_req, res) => {
  held.push(res); // answered when the test says so
  arrived();
});
afterAll(async () => {
  for (const r of held) r.destroy();
  server.close();
  await be.dispose();
  tmp.cleanup();
});

const har = (n: number, host: string) =>
  JSON.stringify({
    log: {
      version: '1.2',
      creator: { name: 't', version: '1' },
      entries: Array.from({ length: n }, (_, i) => ({
        startedDateTime: new Date(Date.parse('2026-10-01T10:00:00Z') + i * 1000).toISOString(),
        time: 10,
        request: { method: 'GET', url: `http://${host}/items/${i}`, httpVersion: 'HTTP/1.1', headers: [], queryString: [], cookies: [], headersSize: -1, bodySize: 0 },
        response: { status: 200, statusText: 'OK', httpVersion: 'HTTP/1.1', headers: [], cookies: [], content: { size: 2, mimeType: 'application/json', text: '{}' }, redirectURL: '', headersSize: -1, bodySize: 2 },
        cache: {},
        timings: { send: 0, wait: 10, receive: 0 },
      })),
    },
  });

describe('files the app keeps per workspace are named safely (finding 2)', () => {
  it('an id of the shape the app gives is the file name as before; any other id becomes a hash, inside its folder', () => {
    for (const id of ['ws-k3j9x2ab', 'examples', 'My_Workspace-2', 'a']) expect(appFileName(id), id).toBe(id);
    for (const id of ['../../secrets', '..', 'a/b', 'a\\b', 'C:evil', 'CON', 'nul', 'com1', 'a.b', '', ' ', 'x'.repeat(200), 'a\u0000b']) {
      const name = appFileName(id);
      expect(name, JSON.stringify(id)).toMatch(/^id-[0-9a-f]{32}$/);
      expect(workspaceAppFile(appDir, 'current-values', id)).toBe(join(appDir, 'current-values', `${name}.json`));
    }
    // one file per id, and not the same as a safe id's
    expect(appFileName('../a')).not.toBe(appFileName('../b'));
    expect(appFileName(undefined as unknown as string)).toMatch(/^id-/);
  });

  it('a workspace whose id is a path writes its monitor approvals inside the app folder, not where the id points', async () => {
    await be.invoke('col.save', { schemaVersion: '1.0', id: 'api', name: 'API', version: 0, variables: [], updatedAt: '', items: [{ kind: 'http', id: 'r', name: 'Health', request: { method: 'GET', url: 'http://127.0.0.1:9/health' } }] });
    const inner = (be.ws as unknown as { ws: { id: string } }).ws;
    const real = inner.id;
    inner.id = '../../escaped';
    try {
      await be.invoke('monitor.save', { monitor: { name: 'Nightly', collectionId: 'api', everyMinutes: 60, enabled: false } });
    } finally {
      inner.id = real;
    }
    expect(existsSync(join(tmp.dir, 'escaped.json'))).toBe(false);
    expect(readdirSync(join(appDir, 'monitor-trust'))).toEqual([expect.stringMatching(new RegExp(`^${appFileName('../../escaped')}-[0-9a-f]+\\.json$`))]);
  });

  it('every per-workspace file of the app goes through the one helper', () => {
    const src = (f: string) => readFileSync(join(__dirname, '..', '..', 'apps', 'desktop', 'backend', f), 'utf8');
    expect(src('backend.ts')).toContain('workspaceMemory(this.host.appDir, this.secrets, this.store)');
    expect(src('monitor-trust.ts')).toContain("scopedAppFile(be.host.appDir, 'monitor-trust', be.ws)");
    expect(src('debugger-rules-trust.ts')).toContain("scopedAppFile(be.host.appDir, 'debugger-trust', be.ws)");
    for (const f of ['backend.ts', 'monitor-trust.ts', 'debugger-rules-trust.ts']) expect(src(f), f).not.toMatch(/\$\{(be\.ws|this\.store)\.id\}\.json/);
  });
});

describe('a run that cannot start leaves nothing behind (finding 4)', () => {
  it('no run entry and no run folder when the context cannot be made', () => {
    const runsDir = be.ws.path('runs');
    const folders = () => (existsSync(runsDir) ? readdirSync(runsDir).filter((n) => n.startsWith('run-')) : []);
    const before = folders();
    const context = be.context.bind(be);
    be.context = () => {
      throw new Error('the environment file cannot be read');
    };
    try {
      expect(() => be.startRun('Broken', (async function* () {})(), {})).toThrow(/cannot be read/);
    } finally {
      be.context = context;
    }
    expect(be.runs.size).toBe(0);
    expect(folders()).toEqual(before);
  });
});

describe('the Debugger session (finding 7)', () => {
  it('a session joined to the one on screen is unsaved work: the next autosave writes it; one opened in its place is not', async () => {
    await be.invoke('debug.openSession', { text: har(2, 'first.test') });
    expect(be.debugger!.dirty).toBe(false);
    await be.invoke('debug.openSession', { text: har(3, 'second.test'), append: true });
    expect(be.debugger!.exchanges.length).toBe(5);
    expect(be.debugger!.dirty).toBe(true);
    await be.invoke('debug.openSession', { text: har(1, 'third.test') });
    expect(be.debugger!.dirty).toBe(false);
  });
});

describe('a message to a connection that is gone (finding 8)', () => {
  it('wsock.send says the WebSocket is not connected instead of answering as if it was sent', async () => {
    await expect(be.invoke('wsock.send', { id: 'ws-gone', data: 'hello' })).rejects.toMatchObject({ kind: 'ProtocolError', message: 'WebSocket is not connected' });
  });
});

describe('moving a test file (tests.move)', () => {
  it('says what is missing and what is in the way, and never replaces a file', async () => {
    const tests = be.ws.path('tests');
    mkdirSync(join(tests, 'orders'), { recursive: true });
    const text = (name: string) => `name: ${name}\ntests:\n  - id: t1\n    name: ${name}\n    type: http\n    request:\n      method: GET\n      url: http://127.0.0.1:9/\n`;
    writeFileSync(join(tests, 'orders', 'a.yaml'), text('A'));
    writeFileSync(join(tests, 'orders', 'b.yaml'), text('B'));
    await expect(be.invoke('tests.move', { from: 'orders/missing.yaml', to: 'orders/c.yaml' })).rejects.toMatchObject({ kind: 'ValidationError', message: 'tests/orders/missing.yaml does not exist' });
    // without the check a.yaml was written over b.yaml and b's tests were gone
    await expect(be.invoke('tests.move', { from: 'orders/a.yaml', to: 'orders/b.yaml' })).rejects.toMatchObject({ kind: 'ValidationError', message: 'tests/orders/b.yaml exists already' });
    expect(readFileSync(join(tests, 'orders', 'b.yaml'), 'utf8')).toContain('name: B');
    expect(existsSync(join(tests, 'orders', 'a.yaml'))).toBe(true);
    await expect(be.invoke('tests.move', { from: 'orders/a.yaml', to: '../../outside.yaml' })).rejects.toMatchObject({ kind: 'ValidationError', message: expect.stringMatching(/escapes the workspace/) });
    // a move that can be done is done as before
    expect(await be.invoke('tests.move', { from: 'orders/a.yaml', to: 'orders/c.yaml' })).toEqual([{ from: 'orders/a.yaml', to: 'orders/c.yaml' }]);
    expect(existsSync(join(tests, 'orders', 'c.yaml'))).toBe(true);
    expect(existsSync(join(tests, 'orders', 'a.yaml'))).toBe(false);
  });
});

describe('what runs for a workspace stops with it (finding 3)', () => {
  it('load tests and fuzz runs are in the Running list and are stopped from it', async () => {
    const load = new AbortController();
    const fuzz = new AbortController();
    be.controllers.set('load-abc12345', load);
    be.controllers.set('req-1', new AbortController()); // a request being sent is not listed
    fuzzRuns(be).set('fz-1', fuzz);
    type Item = { kind: string; id: string; label: string };
    const kinds = async () => ((await be.invoke('app.running', {})) as Item[]).filter((i) => i.kind === 'load' || i.kind === 'fuzz').map((i) => [i.kind, i.id, i.label]);
    expect(await kinds()).toEqual([
      ['load', 'load-abc12345', 'Load test in progress'],
      ['fuzz', 'fz-1', 'Fuzz run in progress'],
    ]);
    await be.invoke('app.stopRunning', { kind: 'load', id: 'load-abc12345' });
    expect(load.signal.aborted).toBe(true);
    expect(fuzz.signal.aborted).toBe(false);
    await be.invoke('app.stopRunning', { kind: 'fuzz', id: 'fz-1' });
    expect(fuzz.signal.aborted).toBe(true);
    expect(await kinds()).toEqual([]);
    be.controllers.delete('load-abc12345');
    be.controllers.delete('req-1');
    fuzzRuns(be).delete('fz-1');
  });

  it('a request still being sent when another workspace opens is stopped, and nothing of it is kept in the new workspace', async () => {
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/slow-answer`;
    const reached = new Promise<void>((r) => (arrived = r));
    const first = be.ws.root;
    const sent = be.invoke('http.send', { request: { method: 'GET', url }, name: 'Slow answer' }) as Promise<{ error?: { kind: string }; response?: unknown }>;
    await reached;
    const ai = new AbortController();
    be.controllers.set('ai-1', ai); // an AI answer being written, a gRPC call, a load test: the same list
    const fuzz = new AbortController();
    fuzzRuns(be).set('fz-2', fuzz);
    await be.invoke('ws.create', { name: 'Second workspace' });
    expect(be.ws.root).not.toBe(first);
    expect(ai.signal.aborted).toBe(true);
    expect(fuzz.signal.aborted).toBe(true);
    // the server answers now: too late for a send that was stopped, and (without the fix) a history row in the wrong workspace
    for (const r of held) r.end('{"late":true}');
    const result = await sent;
    expect(result.response).toBeUndefined();
    expect(result.error).toBeDefined();
    expect(JSON.stringify(await be.invoke('history.list', {}))).not.toContain('slow-answer');
    expect(JSON.stringify(await be.invoke('traces.list', {}))).not.toContain('Slow answer');
    be.controllers.delete('ai-1');
    fuzzRuns(be).delete('fz-2');
  });
});
