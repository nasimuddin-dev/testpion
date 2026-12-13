// Stateful fuzzing: one create → read → change → delete → use-after-delete sequence per resource of an OpenAPI document.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openApiTools } from '../../packages/core/src/mcp-server/tools/openapi-tools.js';
import { confirmsWrite, createdId, createdIdOf, lostWrites, runStatefulFuzz, statefulFuzzMarkdown, statefulResources } from '../../packages/core/src/index.js';

const SPEC = (base: string) => `openapi: 3.0.3
info: { title: Clinic, version: 1.0.0 }
servers: [{ url: ${base} }]
paths:
  /pets:
    get: { responses: { '200': { description: ok } } }
    post:
      requestBody:
        required: true
        content:
          application/json:
            schema: { type: object, required: [name], properties: { name: { type: string }, age: { type: integer } } }
            example: { name: Rex, age: 3 }
      responses: { '201': { description: created } }
  /pets/{petId}:
    get: { parameters: [{ name: petId, in: path, required: true, schema: { type: string } }], responses: { '200': { description: ok } } }
    put:
      parameters: [{ name: petId, in: path, required: true, schema: { type: string } }]
      requestBody: { content: { application/json: { schema: { type: object, properties: { name: { type: string } } }, example: { name: Tom } } } }
      responses: { '200': { description: ok } }
    delete: { parameters: [{ name: petId, in: path, required: true, schema: { type: string } }], responses: { '204': { description: gone } } }
  /owners:
    post:
      requestBody: { content: { application/json: { schema: { type: object, properties: { email: { type: string } } }, example: { email: a@b.test } } } }
      responses: { '201': { description: created } }
  /owners/{id}:
    get: { parameters: [{ name: id, in: path, required: true, schema: { type: string } }], responses: { '200': { description: ok } } }
  /reports:
    post: { responses: { '202': { description: accepted } } }
  /health:
    get: { responses: { '200': { description: ok } } }
`;

/** What the API does wrong, switched per test. */
const bugs = { softDelete: false, crashOnSecondDelete: false, resurrect: false, lowercases: false, noId: false, readNeedsAuth: false, foreignId: false, renamedId: false };
let server: Server;
let base = '';
const seen: string[] = [];

beforeAll(async () => {
  const pets = new Map<string, Record<string, unknown>>();
  const deleted = new Set<string>();
  let next = 100;
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
      const url = new URL(req.url ?? '/', 'http://x');
      seen.push(`${req.method} ${url.pathname}`);
      const send = (status: number, json?: unknown, headers: Record<string, string> = {}) => {
        res.writeHead(status, { 'content-type': 'application/json', ...headers });
        res.end(json === undefined ? undefined : JSON.stringify(json));
      };
      const m = /^\/(pets|owners)(?:\/([^/]+))?$/.exec(url.pathname);
      if (!m) return send(404, { error: 'no such path' });
      const [, kind, id] = m;
      if (kind === 'owners') {
        // owners answer with a Location header and no body
        if (req.method === 'POST') return send(201, undefined, { location: `${base}/owners/o-7` });
        return send(id === 'o-7' ? 200 : 404, { id, email: 'a@b.test' });
      }
      if (req.method === 'POST' && !id) {
        const pet = { petId: String(next++), ...body, ...(bugs.lowercases ? { name: String(body.name).toLowerCase() } : {}) };
        pets.set(pet.petId, pet);
        // the answer names another resource's id (the owner's), which is the id of a pet that was there before
        if (bugs.foreignId) {
          pets.set('55', { petId: '55', name: 'Old', age: 12 });
          return send(201, { number: 'A1', ownerId: '55' });
        }
        if (bugs.renamedId) return send(201, { animalId: pet.petId, name: pet.name });
        return send(201, bugs.noId ? { created: true } : pet);
      }
      if (!id) return send(200, [...pets.values()]);
      const pet = pets.get(id);
      if (req.method === 'GET') {
        if (bugs.readNeedsAuth) return send(401, { error: 'token' });
        if (pet && (!deleted.has(id) || bugs.softDelete)) return send(200, pet);
        return send(404, { error: 'not found' });
      }
      if (req.method === 'PUT') {
        if (deleted.has(id) && !bugs.resurrect) return send(404, { error: 'not found' });
        if (!pet) return send(404, { error: 'not found' });
        deleted.delete(id);
        Object.assign(pet, body);
        return send(200, pet);
      }
      if (req.method === 'DELETE') {
        if (deleted.has(id)) return bugs.crashOnSecondDelete ? send(500, { error: "Cannot read properties of undefined (reading 'id')" }) : send(404, { error: 'not found' });
        if (!pet) return send(404, { error: 'not found' });
        deleted.add(id);
        return send(204);
      }
      send(405);
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((ok) => server.close(() => ok())));

const reset = () => {
  for (const k of Object.keys(bugs) as Array<keyof typeof bugs>) bugs[k] = false;
  seen.length = 0;
};
const verdicts = (r: Awaited<ReturnType<typeof runStatefulFuzz>>, collection = '/pets') => r.sequences.find((s) => s.resource.collection === collection)!.steps.map((s) => `${s.step}: ${s.verdict}`);

describe('the resources of a document', () => {
  it('a path that takes POST and the same path one parameter longer; the rest is not a resource', () => {
    expect(statefulResources(SPEC('http://x'))).toEqual([
      { collection: '/pets', item: '/pets/{petId}', idParam: 'petId', read: true, update: 'PUT', delete: true },
      { collection: '/owners', item: '/owners/{id}', idParam: 'id', read: true, delete: false },
    ]);
    expect(statefulResources(SPEC('http://x'), { operations: ['POST /owners'] }).map((r) => r.collection)).toEqual(['/owners']);
  });

  it('the id of what was created: the field the path names, id, a field that ends in id, one level in, the Location header', () => {
    const r = { collection: '/pets', item: '/pets/{petId}', idParam: 'petId', read: true, delete: true };
    expect(createdId(r, { petId: 7, id: 'other' })).toBe('7');
    expect(createdId(r, { id: 'abc' })).toBe('abc');
    expect(createdId(r, { animalId: 'x1' })).toBe('x1');
    expect(createdId(r, { data: { id: 5 } })).toBe('5');
    expect(createdId(r, undefined, 'https://api.example/pets/a%20b/?x=1')).toBe('a b');
    expect(createdId(r, { created: true })).toBeUndefined();
    // a Location header that cannot be decoded is taken as it is written
    expect(createdId(r, undefined, '/pets/%zz')).toBe('%zz');
  });

  it('says when the id is only a guess: a field that ends in id, one of several wrapped objects', () => {
    const r = { collection: '/orders', item: '/orders/{orderId}', idParam: 'orderId', read: true, delete: true };
    expect(createdIdOf(r, { orderId: 3, customerId: 7 })).toEqual({ id: '3', guessed: false, from: 'orderId' });
    expect(createdIdOf(r, { orderNumber: 'A1', customerId: 7 })).toEqual({ id: '7', guessed: true, from: 'customerId' });
    expect(createdIdOf(r, { paid: 12 })).toEqual({ id: '12', guessed: true, from: 'paid' });
    // the Location header before a guess; one wrapped object is the resource, one of two is a guess
    expect(createdIdOf(r, { orderNumber: 'A1', customerId: 7 }, '/orders/A1')).toEqual({ id: 'A1', guessed: false, from: 'Location' });
    expect(createdIdOf(r, { data: { id: 5 } })).toEqual({ id: '5', guessed: false, from: 'id' });
    expect(createdIdOf(r, { owner: { id: 5 }, order: { id: 9 } })).toEqual({ id: '5', guessed: true, from: 'id' });
    // what was read is what was sent: a value came back, none came back changed
    expect(confirmsWrite({ name: 'Rex', age: 3 }, { id: 1, name: 'Rex', age: '3' })).toBe(true);
    expect(confirmsWrite({ name: 'Rex', age: 3 }, { id: 1, name: 'Old', age: 3 })).toBe(false);
    expect(confirmsWrite({ name: 'Rex' }, { id: 1 })).toBe(false);
  });

  it('a field sent and returned with another value is a lost write; what the API adds or nests is not', () => {
    expect(lostWrites({ name: 'Rex', age: 3, tags: ['a'] }, { name: 'rex', age: '3', tags: [], id: 1 })).toEqual(['name']);
    expect(lostWrites({ name: 'Rex' }, { id: 1 })).toEqual([]);
    expect(lostWrites({ name: 'Rex' }, [])).toEqual([]);
  });
});

describe('a run', () => {
  it('a correct API: every step as expected, in order, on the resource the run created', async () => {
    reset();
    const steps: string[] = [];
    const r = await runStatefulFuzz(SPEC(base), { onStep: (s) => steps.push(s.step) });
    expect(verdicts(r)).toEqual(['create: ok', 'read: ok', 'update: ok', 'read-after-update: ok', 'delete: ok', 'read-after-delete: ok', 'update-after-delete: ok', 'delete-again: ok']);
    // owners: the id from the Location header, no update and no delete in the document
    expect(verdicts(r, '/owners')).toEqual(['create: ok', 'read: ok']);
    expect(r.sequences.map((s) => s.id)).toEqual(['100', 'o-7']);
    expect([r.resources, r.requests, r.findings, r.serverErrors]).toEqual([2, 10, 0, 0]);
    expect(seen).toEqual([
      'POST /pets',
      'GET /pets/100',
      'PUT /pets/100',
      'GET /pets/100',
      'DELETE /pets/100',
      'GET /pets/100',
      'PUT /pets/100',
      'DELETE /pets/100',
      'POST /owners',
      'GET /owners/o-7',
    ]);
    expect(steps).toHaveLength(10);
    expect(statefulFuzzMarkdown(r)).toContain('All 8 steps as expected.');
  });

  it('finds what single requests cannot: a deleted resource still served, brought back by a change, a crash on the second delete', async () => {
    reset();
    Object.assign(bugs, { softDelete: true, resurrect: true, crashOnSecondDelete: true });
    const r = await runStatefulFuzz(SPEC(base), { operations: ['/pets'] });
    expect(verdicts(r)).toEqual([
      'create: ok',
      'read: ok',
      'update: ok',
      'read-after-update: ok',
      'delete: ok',
      'read-after-delete: use-after-delete',
      'update-after-delete: changed-after-delete',
      'delete-again: ok',
    ]);
    expect(r.sequences[0]!.steps[5]!.message).toMatch(/^200: the deleted resource \(\d+\) is still served$/);
    expect([r.findings, r.serverErrors]).toEqual([2, 0]);
    // (the change brought it back, so the second delete deleted it again: the crash needs a resource that stays deleted)
    Object.assign(bugs, { softDelete: false, resurrect: false });
    const again = await runStatefulFuzz(SPEC(base), { operations: ['/pets'] });
    expect(verdicts(again).slice(-1)).toEqual(['delete-again: server-error']);
    expect(again.sequences[0]!.steps.at(-1)!.message).toBe('500: the server failed on delete again');
    expect([again.findings, again.serverErrors]).toEqual([1, 1]);
    expect(statefulFuzzMarkdown(again)).toMatch(/- \*\*delete-again\*\* `DELETE http:\/\/127\.0\.0\.1:\d+\/pets\/\d+`: 500: the server failed on delete again/);
  });

  it('a value that comes back changed is a lost write; an answer without an id ends the sequence; a refused read is not a finding', async () => {
    reset();
    bugs.lowercases = true;
    const lost = await runStatefulFuzz(SPEC(base), { operations: ['/pets'] });
    expect(lost.sequences[0]!.steps[1]).toMatchObject({ step: 'read', verdict: 'lost-write', message: '200: "name" came back with another value than was sent' });
    reset();
    bugs.noId = true;
    const noId = await runStatefulFuzz(SPEC(base), { operations: ['/pets'] });
    expect(verdicts(noId)).toEqual(['create: no-id']);
    expect(noId.sequences[0]!.steps[0]!.message).toMatch(/names no id \(no "petId" or "id" field, no Location header\)/);
    expect(noId.findings).toBe(0);
    reset();
    bugs.readNeedsAuth = true;
    const auth = await runStatefulFuzz(SPEC(base), { operations: ['/pets'] });
    expect(verdicts(auth).filter((v) => /not-authorized/.test(v))).toEqual(['read: not-authorized', 'read-after-update: not-authorized', 'read-after-delete: not-authorized']);
    expect(auth.findings).toBe(0);
  });

  it('an id that is only a guess: nothing is changed or deleted unless the read shows what was sent', async () => {
    reset();
    bugs.foreignId = true;
    const r = await runStatefulFuzz(SPEC(base), { operations: ['/pets'] });
    // the pet that was there before is read, and left alone
    expect(seen).toEqual(['POST /pets', 'GET /pets/55']);
    expect(verdicts(r)).toEqual(['create: ok', 'read: no-id']);
    expect(r.sequences[0]!.steps[1]!.message).toMatch(/the id is only a guess \(55, from "ownerId"\) and what was read is not what was sent, so nothing was changed or deleted$/);
    expect(r.findings).toBe(0);
    // a guess the read confirms (the id under another name) runs the whole sequence
    reset();
    bugs.renamedId = true;
    const ok = await runStatefulFuzz(SPEC(base), { operations: ['/pets'] });
    expect(verdicts(ok)).toHaveLength(8);
    expect(ok.findings).toBe(0);
  });

  it('a run that is stopped sends nothing more and counts no step it did not finish', async () => {
    reset();
    const stop = new AbortController();
    const r = await runStatefulFuzz(SPEC(base), { signal: stop.signal, onStep: (s) => s.step === 'read' && stop.abort() });
    expect(seen).toEqual(['POST /pets', 'GET /pets/' + r.sequences[0]!.id]);
    expect(r.sequences.map((s) => s.steps.map((x) => `${x.step}: ${x.verdict}`))).toEqual([['create: ok', 'read: ok']]);
    expect(r.findings).toBe(0);
  });

  it('is refused for a remote host without the opt-in, and for a document without a resource', async () => {
    await expect(runStatefulFuzz(SPEC('https://api.example.com'))).rejects.toThrow(/Fuzzing the remote host "api\.example\.com" needs explicit opt-in/);
    await expect(runStatefulFuzz(`openapi: 3.0.3\ninfo: { title: t, version: '1' }\npaths:\n  /health:\n    get: { responses: { '200': { description: ok } } }\n`)).rejects.toThrow(
      /describes no resource to run a sequence on/,
    );
  });

  it('from an agent: a sequence deletes what it creates, so it needs the same opt-in as DELETE', async () => {
    reset();
    const fuzz = openApiTools({ store: { getEnvironment: () => undefined } as never, readSpecRef: async () => SPEC(base) }).find((t) => t.name === 'api_fuzz')!;
    await expect(fuzz.run({ spec: 'specs/clinic.yaml', stateful: true, operations: ['/pets'] })).rejects.toThrow(/A stateful run changes and deletes the resources it creates: pass includeDelete: true/);
    expect(seen).toEqual([]);
    const r = (await fuzz.run({ spec: 'specs/clinic.yaml', stateful: true, includeDelete: true, operations: ['/pets'] })) as { stateful: boolean; findings: number };
    expect([r.stateful, r.findings]).toEqual([true, 0]);
    expect(seen).toContain('DELETE /pets/' + seen[1]!.split('/').pop());
  });
});
