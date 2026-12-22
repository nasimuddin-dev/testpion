import { describe, expect, it } from 'vitest';
import { diffOpenApi, loadOpenApi, validateAgainstOpenApi } from '../../packages/core/src/index.js';
import { requestBodySchema } from '../../packages/core/src/openapi/contract.js';
import { importOpenApi, parseOpenApi } from '../../packages/core/src/import/openapi-import.js';

/** Review 2026-12-17, findings 1, 2, 3 and 8: references in an OpenAPI document (contract check, diff, import). */

const spec = (petRequired: string[]) => ({
  openapi: '3.0.3',
  info: { title: 'Vet', version: '1.0' },
  paths: {
    '/pets/{id}': {
      get: {
        operationId: 'getPet',
        responses: { '200': { $ref: '#/components/responses/PetResponse' }, '404': { $ref: 'common.yaml#/components/responses/NotFound' }, '410': { $ref: '#/components/responses/Nowhere' } },
      },
      put: { operationId: 'putPet', requestBody: { $ref: '#/components/requestBodies/PetBody' }, responses: { '204': { description: 'saved' } } },
    },
    '/owners': { $ref: '#/components/pathItems/Owners' },
  },
  components: {
    responses: { PetResponse: { description: 'a pet', content: { 'application/json': { schema: { $ref: '#/components/schemas/Pet' } } } } },
    requestBodies: { PetBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Pet' } } } } },
    pathItems: {
      Owners: { get: { operationId: 'listOwners', responses: { '200': { description: 'ok', content: { 'application/json': { schema: { type: 'array', items: { type: 'string' } } } } } } } },
    },
    schemas: { Pet: { type: 'object', required: petRequired, properties: { id: { type: 'integer' }, name: { type: 'string' }, chip: { type: 'string' } } } },
  },
});
const check = (doc: ReturnType<typeof loadOpenApi>, method: string, url: string, status: number, body: unknown) =>
  validateAgainstOpenApi(doc, { method, url }, { status, contentType: 'application/json', body });

describe('contract check: references (review 2026-12-17 #1, #2)', () => {
  it('a response that is a $ref is checked against what it points at', () => {
    const doc = loadOpenApi(JSON.stringify(spec(['id', 'name'])));
    expect(check(doc, 'GET', 'https://api.test/pets/1', 200, { id: 1, name: 'Rex' })).toMatchObject({ passed: true });
    const bad = check(doc, 'GET', 'https://api.test/pets/1', 200, { id: 'one' });
    expect(bad.passed).toBe(false);
    expect(bad.errors.join('\n')).toMatch(/name/);
    expect(bad.errors.join('\n')).toMatch(/integer/);
  });

  it('a reference that cannot be followed fails the check and says so; it is never passed unseen, and never fetched', () => {
    const doc = loadOpenApi(JSON.stringify(spec(['id'])));
    const outside = check(doc, 'GET', 'https://api.test/pets/1', 404, { anything: true });
    expect(outside.passed).toBe(false);
    expect(outside.message).toContain('common.yaml#/components/responses/NotFound');
    expect(outside.message).toMatch(/cannot be followed/);
    const nowhere = check(doc, 'GET', 'https://api.test/pets/1', 410, {});
    expect(nowhere.passed).toBe(false);
    expect(nowhere.message).toContain('#/components/responses/Nowhere');
  });

  it('a path item and a request body that are references are read', () => {
    const doc = loadOpenApi(JSON.stringify(spec(['id'])));
    expect(check(doc, 'GET', 'https://api.test/owners', 200, ['Ann'])).toMatchObject({ passed: true });
    expect(check(doc, 'GET', 'https://api.test/owners', 200, [1]).passed).toBe(false);
    expect(validateAgainstOpenApi(doc, { method: 'GET', url: 'x' }, { status: 200, contentType: 'application/json', body: [1] }, { operationId: 'listOwners' }).passed).toBe(false);
    const body = requestBodySchema(doc, 'PUT', 'https://api.test/pets/1');
    expect(body?.contentType).toBe('application/json');
    expect(JSON.stringify(body?.schema)).toContain('Pet');
  });

  it('a document whose components changed is checked with the new components, not a validator kept from the old one', () => {
    const body = { id: 1, name: 'Rex' };
    // same title, version and operation; only the schema the operation points at differs
    expect(check(loadOpenApi(JSON.stringify(spec(['id']))), 'GET', 'https://api.test/pets/1', 200, body).passed).toBe(true);
    const stricter = check(loadOpenApi(JSON.stringify(spec(['id', 'chip']))), 'GET', 'https://api.test/pets/1', 200, body);
    expect(stricter.passed).toBe(false);
    expect(stricter.errors.join('\n')).toMatch(/chip/);
    // and back again
    expect(check(loadOpenApi(JSON.stringify(spec(['id']))), 'GET', 'https://api.test/pets/1', 200, body).passed).toBe(true);
  });
});

describe('OpenAPI diff: composed schemas (review 2026-12-17 #3)', () => {
  const api = (pet: unknown, payment: unknown) =>
    JSON.stringify({
      openapi: '3.0.3',
      info: { title: 'A', version: '1' },
      paths: {
        '/pets': { get: { responses: { '200': { description: 'ok', content: { 'application/json': { schema: { $ref: '#/components/schemas/Pet' } } } } } } },
        '/pay': { post: { requestBody: { content: { 'application/json': { schema: payment } } }, responses: { '204': { description: 'ok' } } } },
      },
      components: {
        schemas: {
          Base: { type: 'object', required: ['id'], properties: { id: { type: 'integer' } } },
          Card: { type: 'object', properties: { number: { type: 'string' } } },
          Iban: { type: 'object', properties: { iban: { type: 'string' } } },
          Pet: pet,
        },
      },
    });
  const both = { oneOf: [{ $ref: '#/components/schemas/Card' }, { $ref: '#/components/schemas/Iban' }] };

  it('a field removed from, or retyped in, a part of an allOf is a breaking change', () => {
    const before = api({ allOf: [{ $ref: '#/components/schemas/Base' }, { type: 'object', properties: { name: { type: 'string' }, age: { type: 'integer' } } }] }, both);
    const after = api({ allOf: [{ $ref: '#/components/schemas/Base' }, { type: 'object', properties: { age: { type: 'string' } } }] }, both);
    const d = diffOpenApi(before, after);
    const breaking = d.breaking.map((c) => `${c.kind} ${c.where} ${c.message}`).join('\n');
    expect(breaking).toMatch(/name/);
    expect(breaking).toMatch(/age/);
    expect(d.breaking.length).toBeGreaterThanOrEqual(2);
    // unchanged composed schemas give no change
    expect(diffOpenApi(before, before)).toMatchObject({ breaking: [], nonBreaking: [] });
  });

  it('a variant taken out of a request oneOf is breaking; one added is not', () => {
    const base = { allOf: [{ $ref: '#/components/schemas/Base' }] };
    const removed = diffOpenApi(api(base, both), api(base, { oneOf: [{ $ref: '#/components/schemas/Card' }] }));
    expect(removed.breaking.map((c) => c.kind)).toContain('request-variant-removed');
    expect(removed.breaking.map((c) => `${c.where} ${c.message}`).join('\n')).toMatch(/Iban/);
    const added = diffOpenApi(api(base, { oneOf: [{ $ref: '#/components/schemas/Card' }] }), api(base, both));
    expect(added.breaking).toEqual([]);
    expect(added.nonBreaking.map((c) => c.kind)).toContain('request-variant-added');
  });

  it('a schema that refers to itself through allOf ends', { timeout: 5000 }, () => {
    const loop = { allOf: [{ $ref: '#/components/schemas/Pet' }, { type: 'object', properties: { a: { type: 'string' } } }] };
    expect(() => diffOpenApi(api(loop, both), api({ ...loop, allOf: [loop.allOf[0], { type: 'object', properties: {} }] }, both))).not.toThrow();
  });
});

describe('OpenAPI import: references and Swagger 2 forms (review 2026-12-17 #8)', () => {
  const doc = {
    openapi: '3.0.3',
    info: { title: 'Refs', version: '1' },
    servers: [{ url: 'https://api.test' }],
    paths: {
      '/pets': {
        get: {
          operationId: 'listPets',
          parameters: [{ $ref: './params.yaml#/Limit' }, { $ref: '#/components/parameters/Alias' }, { $ref: '#/components/parameters/Gone' }, { $ref: 'https://example.invalid/params.json#/Page' }],
          responses: { '200': { $ref: 'responses.yaml#/Ok' } },
        },
        post: { operationId: 'addPet', requestBody: { $ref: 'bodies.yaml#/Pet' }, responses: { '201': { description: 'made' } } },
      },
    },
    components: { parameters: { Alias: { $ref: '#/components/parameters/Real' }, Real: { name: 'q', in: 'query', example: 'rex' }, Self: { $ref: '#/components/parameters/Self' } } },
  };

  it('a reference to another file or a link is reported and left out: no crash, no fetch; a chain inside the document is followed', () => {
    const r = importOpenApi(JSON.stringify(doc));
    const list = r.collection.items.find((i) => i.name === 'listPets') as { request: { params?: Array<{ key: string; value: string }> } };
    expect(list.request.params).toEqual([expect.objectContaining({ key: 'q', value: 'rex' })]);
    const notes = r.notes.join('\n');
    expect(notes).toContain('./params.yaml#/Limit');
    expect(notes).toContain('https://example.invalid/params.json#/Page');
    expect(notes).toContain('#/components/parameters/Gone');
    expect(notes).toContain('responses.yaml#/Ok');
    expect(notes).toContain('bodies.yaml#/Pet');
    expect(notes).toMatch(/not read/);
    // the import document carries them as findings
    const parsed = parseOpenApi(JSON.stringify(doc), 'openapi');
    expect(parsed.findings.length).toBeGreaterThanOrEqual(5);
    expect(parsed.findings.map((f) => f.message).join('\n')).toContain('./params.yaml#/Limit');
  });

  it('a reference that points at itself ends', { timeout: 5000 }, () => {
    const self = { ...doc, paths: { '/x': { get: { operationId: 'x', parameters: [{ $ref: '#/components/parameters/Self' }], responses: {} } } } };
    const r = importOpenApi(JSON.stringify(self));
    expect(r.collection.items).toHaveLength(1);
    expect(r.notes.join('\n')).toContain('#/components/parameters/Self');
  });

  it('Swagger 2 formData parameters become a form body', () => {
    const swagger = {
      swagger: '2.0',
      info: { title: 'Forms', version: '1' },
      host: 'api.test',
      schemes: ['https'],
      paths: {
        '/login': {
          post: {
            operationId: 'login',
            consumes: ['application/x-www-form-urlencoded'],
            parameters: [
              { name: 'user', in: 'formData', type: 'string', default: 'ann' },
              { name: 'pass', in: 'formData', type: 'string' },
            ],
            responses: { '200': { description: 'ok' } },
          },
        },
        '/upload': {
          post: {
            operationId: 'upload',
            consumes: ['multipart/form-data'],
            parameters: [
              { name: 'title', in: 'formData', type: 'string' },
              { name: 'doc', in: 'formData', type: 'file' },
            ],
            responses: { '200': { description: 'ok' } },
          },
        },
      },
    };
    const items = importOpenApi(JSON.stringify(swagger)).collection.items as Array<{
      name: string;
      request: { body?: { type: string; fields?: Array<{ key: string; value: string; kind?: string }> } };
    }>;
    const login = items.find((i) => i.name === 'login')!.request.body!;
    expect(login.type).toBe('form-urlencoded');
    expect(login.fields!.map((f) => [f.key, f.value])).toEqual([
      ['user', 'ann'],
      ['pass', ''],
    ]);
    const upload = items.find((i) => i.name === 'upload')!.request.body!;
    expect(upload.type).toBe('multipart');
    expect(upload.fields!.map((f) => [f.key, f.kind])).toEqual([
      ['title', 'text'],
      ['doc', 'file'],
    ]);
  });
});
