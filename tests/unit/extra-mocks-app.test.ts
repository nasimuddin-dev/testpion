// The app's handlers for the gRPC mock, the WebSocket mock, OpenAPI overlays and sequence (stateful) fuzzing.
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { Backend } from '../../apps/desktop/backend/backend.js';

const home = mkdtempSync(join(tmpdir(), 'tp-extra-mocks-'));
const emitted: string[] = [];
const be = new Backend({ appDir: home, emit: (channel: string) => void emitted.push(channel) });
let api: Server;
let base = '';

beforeAll(async () => {
  // a small API with one resource; a deleted pet is still served (the bug a sequence finds)
  const pets = new Map<string, unknown>();
  api = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const id = /^\/pets\/([^/]+)$/.exec(req.url ?? '')?.[1];
      const send = (status: number, json?: unknown) => (res.writeHead(status, { 'content-type': 'application/json' }), res.end(json === undefined ? undefined : JSON.stringify(json)));
      if (req.method === 'POST') {
        const pet = { id: '7', ...JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') };
        pets.set('7', pet);
        return send(201, pet);
      }
      if (req.method === 'DELETE') return send(204);
      return id && pets.has(id) ? send(200, pets.get(id)) : send(404, { error: 'not found' });
    });
  });
  await new Promise<void>((ok) => api.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await be.dispose();
  await new Promise<void>((ok) => api.close(() => ok()));
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
});

type Item = { kind: string; label: string; detail?: string };
const PROTO = { name: 'vet.proto', text: 'syntax = "proto3";\npackage vet.v1;\nmessage PetRequest { string id = 1; }\nmessage Pet { string id = 1; string name = 2; }\nservice Pets { rpc GetPet (PetRequest) returns (Pet); }\n' };

describe('the gRPC mock', () => {
  it('serves the methods of the proto files, is in the running list, and stops', async () => {
    await expect(be.invoke('mock.grpc.start', { protos: [] })).rejects.toThrow(/Load the proto files of the service first/);
    const r = (await be.invoke('mock.grpc.start', { protos: [PROTO] })) as { address: string; methods: Array<{ name: string }> };
    expect(r.address).toMatch(/^127\.0\.0\.1:\d+$/);
    expect(r.methods.map((m) => m.name)).toEqual(['vet.v1.Pets/GetPet']);
    expect(((await be.invoke('app.running', {})) as Item[]).map((i) => [i.kind, i.label, i.detail])).toEqual([['grpc-mock', 'gRPC mock', r.address]]);
    // a call through the app's own gRPC handler gets a typed answer
    const sent = (await be.invoke('grpc.send', { id: 'g1', target: r.address, method: 'vet.v1.Pets/GetPet', message: '{"id":"p-1"}', metadata: [], protoFiles: [PROTO] })) as { status?: { code: number }; messages?: unknown[] };
    expect(JSON.stringify(sent)).toContain('p-1');
    expect(await be.invoke('app.stopRunning', { kind: 'grpc-mock', id: 'grpc-mock' })).toEqual([]);
    expect(await be.invoke('mock.grpc.status', {})).toBeNull();
  });
});

describe('the WebSocket mock', () => {
  it('starts from the sample, answers by its rules, pushes, keeps a log, and saves the definition in the workspace', async () => {
    const read = (await be.invoke('mock.ws.read', {})) as { text: string; path: string; saved: boolean };
    expect([read.path, read.saved]).toEqual(['mocks/websocket.ws-mock.yaml', false]);
    expect(await be.invoke('mock.ws.check', { text: read.text })).toEqual({ name: 'Orders feed', rules: 3, onConnect: 1, every: 5000, echo: true });
    await expect(be.invoke('mock.ws.check', { text: 'rules: 5' })).rejects.toThrow(/`rules` is a list/);
    await expect(be.invoke('mock.ws.broadcast', { text: 'x' })).rejects.toThrow(/not running/);

    const started = (await be.invoke('mock.ws.start', { text: read.text })) as { url: string };
    expect(started.url).toMatch(/^ws:\/\/127\.0\.0\.1:\d+$/);
    expect(existsSync(be.ws.safePath('mocks/websocket.ws-mock.yaml'))).toBe(true);
    expect(((await be.invoke('mock.ws.read', {})) as { saved: boolean }).saved).toBe(true);
    expect(((await be.invoke('app.running', {})) as Item[]).map((i) => i.kind)).toEqual(['ws-mock']);

    const got: string[] = [];
    const ws = new WebSocket(started.url);
    const next = (n: number) =>
      new Promise<void>((ok, fail) => {
        const t = setTimeout(() => fail(new Error(`only ${got.length} of ${n} messages: ${got.join(' | ')}`)), 4000);
        const look = () => got.length >= n && (clearTimeout(t), ok());
        ws.on('message', look);
        look();
      });
    ws.on('message', (d) => got.push(String(d)));
    await next(1);
    expect(JSON.parse(got[0]!).type).toBe('welcome');
    ws.send('ping');
    await next(2);
    expect(got[1]).toBe('pong');
    expect(await be.invoke('mock.ws.broadcast', { text: 'news' })).toEqual({ sent: 1 });
    await next(3);
    expect(got[2]).toBe('news');
    const status = (await be.invoke('mock.ws.status', {})) as { clients: number; log: Array<{ kind: string; text?: string }> };
    expect(status.clients).toBe(1);
    expect(status.log.map((e) => e.kind)).toEqual(expect.arrayContaining(['open', 'message', 'reply']));
    ws.close();
    expect(await be.invoke('app.stopRunning', { kind: 'ws-mock', id: 'ws-mock' })).toEqual([]);
    expect(await be.invoke('mock.ws.status', {})).toBeNull();
  });
});

describe('starts, stops and what the window hears', () => {
  it('two starts at once leave one mock running, and none that nobody can stop', async () => {
    const text = 'echo: true\n';
    const first = (await be.invoke('mock.ws.start', { text })) as { url: string };
    const [a, b] = (await Promise.all([be.invoke('mock.ws.start', { text }), be.invoke('mock.ws.start', { text })])) as Array<{ url: string }>;
    const now = (await be.invoke('mock.ws.status', {})) as { url: string };
    expect(now.url).toBe(b!.url);
    const open = (url: string) =>
      new Promise<boolean>((ok) => {
        const ws = new WebSocket(url);
        ws.once('open', () => (ws.terminate(), ok(true)));
        ws.once('error', () => ok(false));
      });
    // the one before them and the first of the two are closed; only the last answers
    expect([await open(first.url), await open(a!.url), await open(b!.url)]).toEqual([false, false, true]);
    await be.invoke('mock.ws.stop', {});
    expect(await open(b!.url)).toBe(false);
    // the same for the gRPC mock: what the status names is the only one
    const [g1, g2] = (await Promise.all([be.invoke('mock.grpc.start', { protos: [PROTO] }), be.invoke('mock.grpc.start', { protos: [PROTO] })])) as Array<{ address: string }>;
    expect(((await be.invoke('mock.grpc.status', {})) as { address: string }).address).toBe(g2!.address);
    expect(g1!.address).not.toBe(g2!.address);
    await be.invoke('mock.grpc.stop', {});
  });

  it('the window hears of a busy mock a few times a second, not once per message', async () => {
    const started = (await be.invoke('mock.ws.start', { text: 'echo: true\n' })) as { url: string };
    const ws = new WebSocket(started.url);
    await new Promise<void>((ok) => ws.once('open', () => ok()));
    let got = 0;
    ws.on('message', () => got++);
    emitted.length = 0;
    for (let i = 0; i < 200; i++) ws.send(`m${i}`);
    for (let i = 0; i < 300 && got < 200; i++) await new Promise((r) => setTimeout(r, 10));
    expect(got).toBe(200);
    await new Promise((r) => setTimeout(r, 300));
    const told = emitted.filter((c) => c === 'mock.ws.event').length;
    // 400 log entries (a message and its echo each); the last one is always told
    expect(told).toBeGreaterThanOrEqual(1);
    expect(told).toBeLessThan(20);
    ws.terminate();
    await be.invoke('mock.ws.stop', {});
  });
});

const SPEC = () => `openapi: 3.0.3
info: { title: Clinic, version: 1.0.0 }
servers: [{ url: ${base} }]
paths:
  /pets:
    post:
      requestBody: { content: { application/json: { schema: { type: object, properties: { name: { type: string } } }, example: { name: Rex } } } }
      responses: { '201': { description: created } }
  /pets/{id}:
    get: { parameters: [{ name: id, in: path, required: true, schema: { type: string } }], responses: { '200': { description: ok } } }
    delete: { parameters: [{ name: id, in: path, required: true, schema: { type: string } }], responses: { '204': { description: gone } } }
  /internal/metrics:
    get: { responses: { '200': { description: ok } } }
`;

describe('an overlay for a definition', () => {
  it('is applied without touching the definition; the overlay and the result are saved only when asked', async () => {
    await be.invoke('openapi.spec.save', { path: 'specs/clinic.yaml', text: SPEC() });
    const sample = (await be.invoke('openapi.overlay.read', { path: 'specs/clinic.yaml' })) as { text: string; path: string; saved: boolean };
    expect([sample.path, sample.saved]).toEqual(['overlays/clinic.overlay.yaml', false]);
    // the sample itself applies: a description added, the internal path removed
    const r = (await be.invoke('openapi.overlay.apply', { path: 'specs/clinic.yaml', overlay: sample.text })) as { text: string; actions: Array<{ action: string; matched: number }>; warnings: string[]; savedAs?: string };
    expect(r.actions.map((a) => `${a.action} ${a.matched}`)).toEqual(['update 1', 'remove 1']);
    expect(r.text).toContain('Public operations only.');
    expect(r.text).not.toContain('/internal/metrics');
    expect(r.savedAs).toBeUndefined();
    expect(readFileSync(be.ws.safePath('specs/clinic.yaml'), 'utf8')).toBe(SPEC());
    expect(existsSync(be.ws.safePath('overlays/clinic.overlay.yaml'))).toBe(false);

    const saved = (await be.invoke('openapi.overlay.apply', { path: 'specs/clinic.yaml', overlay: sample.text, saveOverlay: true, saveAs: 'clinic-public' })) as { overlayPath: string; savedAs: string };
    expect([saved.overlayPath, saved.savedAs]).toEqual(['overlays/clinic.overlay.yaml', 'specs/clinic-public.yaml']);
    expect(readFileSync(be.ws.safePath('specs/clinic-public.yaml'), 'utf8')).not.toContain('/internal/metrics');
    expect(((await be.invoke('openapi.overlay.read', { path: 'specs/clinic.yaml' })) as { saved: boolean }).saved).toBe(true);

    // another definition that is there is not replaced unless that is asked for
    await be.invoke('openapi.spec.save', { path: 'specs/billing.yaml', text: SPEC() });
    const refused = await be.invoke('openapi.overlay.apply', { path: 'specs/clinic.yaml', overlay: sample.text, saveAs: 'billing' }).catch((e: unknown) => e as { message: string; details?: { exists?: boolean; path?: string } });
    expect(refused).toMatchObject({ message: 'specs/billing.yaml is already there: another API definition would be replaced', details: { exists: true, path: 'specs/billing.yaml' } });
    expect(readFileSync(be.ws.safePath('specs/billing.yaml'), 'utf8')).toBe(SPEC());
    const replaced = (await be.invoke('openapi.overlay.apply', { path: 'specs/clinic.yaml', overlay: sample.text, saveAs: 'billing', overwrite: true })) as { savedAs: string };
    expect(replaced.savedAs).toBe('specs/billing.yaml');
    expect(readFileSync(be.ws.safePath('specs/billing.yaml'), 'utf8')).not.toContain('/internal/metrics');

    await expect(be.invoke('openapi.overlay.apply', { path: 'specs/clinic.yaml', overlay: sample.text, saveAs: 'clinic.yaml' })).rejects.toThrow(/under another name/);
    await expect(be.invoke('openapi.overlay.apply', { path: 'specs/clinic.yaml', overlay: sample.text, saveAs: '../out' })).rejects.toThrow(/not a file name for specs/);
    await expect(be.invoke('openapi.overlay.apply', { path: 'specs/clinic.yaml', overlay: 'overlay: 1.0.0\nactions:\n  - target: $.nothing\n    update: { a: 1 }\n', strict: true })).rejects.toThrow(/changed nothing/);
    await expect(be.invoke('openapi.overlay.read', { path: 'tests/x.yaml' })).rejects.toThrow(/Not an API definition/);
  });
});

describe('sequence fuzzing from the app', () => {
  it('runs one sequence per resource and reports what was found', async () => {
    await be.invoke('openapi.spec.save', { path: 'specs/clinic.yaml', text: SPEC() });
    const r = (await be.invoke('openapi.fuzzStateful', { path: 'specs/clinic.yaml' })) as { resources: number; findings: number; sequences: Array<{ id?: string; steps: Array<{ step: string; verdict: string }> }> };
    expect(r.resources).toBe(1);
    expect(r.sequences[0]!.id).toBe('7');
    expect(r.sequences[0]!.steps.map((s) => `${s.step}: ${s.verdict}`)).toEqual(['create: ok', 'read: ok', 'delete: ok', 'read-after-delete: use-after-delete', 'delete-again: ok']);
    expect(r.findings).toBe(1);
    await expect(be.invoke('openapi.fuzzStateful', { path: 'tests/x.yaml' })).rejects.toThrow(/Not an API definition/);
  });
});
