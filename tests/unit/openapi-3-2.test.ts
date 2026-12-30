/** OpenAPI 3.2 in every reader of a definition: `query`, `additionalOperations`, `itemSchema`, `querystring`, tags under tags, shared media types, `$self`. */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import {
  apiCoverage,
  collectionToOpenApi,
  diffOpenApi,
  editSpec,
  executeHttp,
  findOperation,
  fuzzCases,
  importOpenApi,
  lintOpenApi,
  loadOpenApi,
  openApiOutline,
  requestBodySchema,
  sequenceItems,
  sequenceText,
  specDesign,
  startMockServer,
  validateAgainstOpenApi,
  type Collection,
  type CollectionNode,
  type SavedHttpRequest,
} from '@testpion/core';

const SPEC = `openapi: 3.2.0
$self: https://api.example.com/clinic.yaml
info: { title: Clinic, version: 1.0.0 }
servers: [{ url: 'https://api.example.com', name: production }]
tags:
  - { name: records, summary: Everything on file }
  - { name: pets, summary: The animals, parent: records }
paths:
  /pets:
    query:
      operationId: searchPets
      summary: Search pets
      tags: [pets]
      requestBody:
        required: true
        content:
          application/json: { schema: { $ref: 'https://api.example.com/clinic.yaml#/components/schemas/Search' } }
      responses:
        200: { summary: The pets found, content: { application/json: { $ref: '#/components/mediaTypes/Pets' } } }
        400: { description: Not a search }
    additionalOperations:
      COPY:
        operationId: copyPets
        summary: Copy pets
        tags: [records]
        responses: { 201: { description: Copied } }
  /pets/find:
    get:
      operationId: findPets
      summary: Find pets
      tags: [pets]
      parameters:
        - name: q
          in: querystring
          description: The search
          content:
            application/x-www-form-urlencoded:
              schema: { type: object, required: [kind], properties: { kind: { type: string, example: cat }, limit: { type: integer, minimum: 1 } } }
      responses:
        200:
          description: One pet a line
          content:
            application/jsonl: { itemSchema: { $ref: '#/components/schemas/Pet' } }
  /pets/watch:
    get:
      operationId: watchPets
      summary: Watch pets
      tags: [pets]
      responses:
        200:
          description: Changes as they happen
          content:
            text/event-stream:
              itemSchema: { type: object, required: [data], properties: { event: { enum: [added, removed] }, data: { type: string } } }
              examples: { one: { dataValue: [{ event: added, data: Rex }], serializedValue: "event: added\\ndata: Rex\\n\\n" } }
components:
  mediaTypes:
    Pets: { schema: { type: array, items: { $ref: '#/components/schemas/Pet' } } }
  schemas:
    Search: { type: object, required: [kind], properties: { kind: { type: string, example: cat } } }
    Pet: { type: object, required: [name], properties: { name: { type: string, example: Rex } } }
`;

const requests = (c: Collection): SavedHttpRequest[] => {
  const walk = (nodes: CollectionNode[]): SavedHttpRequest[] => nodes.flatMap((n) => (n.kind === 'folder' ? walk(n.items) : n.kind === 'http' ? [n] : []));
  return walk(c.items);
};

describe('OpenAPI 3.2: import', () => {
  const { collection, notes } = importOpenApi(SPEC);
  const byName = new Map(requests(collection).map((r) => [r.name, r]));

  it('makes a request for a query operation and for a method of the API’s own', () => {
    expect(byName.get('Search pets')!.request).toMatchObject({ method: 'QUERY', body: { type: 'json' } });
    expect(JSON.parse((byName.get('Search pets')!.request.body as { content: string }).content)).toEqual({ kind: 'cat' });
    expect(byName.get('Copy pets')!.request.method).toBe('COPY');
    expect(notes).toEqual([]);
  });
  it('reads a shared media type, and the summary of a response without a description', () => {
    const [ok] = byName.get('Search pets')!.examples!;
    expect(ok).toMatchObject({ status: 200, name: '200 The pets found' });
    expect(JSON.parse(ok!.body)).toEqual([{ name: 'Rex' }]);
  });
  it('puts a tag’s folder into its parent’s', () => {
    expect(collection.items.map((n) => n.name)).toEqual(['records']);
    const records = collection.items[0] as { items: CollectionNode[] };
    expect(records.items.map((n) => `${n.kind} ${n.name}`).sort()).toEqual(['folder pets', 'http Copy pets']);
  });
  it('makes the whole query string its fields', () => {
    expect(byName.get('Find pets')!.request.params).toMatchObject([
      { key: 'kind', value: 'cat', enabled: true },
      { key: 'limit', value: '1', enabled: false },
    ]);
  });
  it('writes the example of a stream as the stream it is', () => {
    expect(byName.get('Find pets')!.examples![0]!.body).toBe('{"name":"Rex"}\n');
    expect(byName.get('Watch pets')!.examples![0]!.body).toBe('event: added\ndata: Rex\n\n');
  });
  it('tags that are each other’s parent do not hang it', () => {
    const c = importOpenApi(`openapi: 3.2.0\ninfo: { title: T, version: '1' }\ntags: [{ name: a, parent: b }, { name: b, parent: a }]\npaths: { /x: { get: { tags: [a], responses: { 200: { description: ok } } } } }`).collection;
    expect(requests(c)).toHaveLength(1);
  });
  it('a query string that is no form is named in the notes', () => {
    const r = importOpenApi(`openapi: 3.2.0\ninfo: { title: T, version: '1' }\npaths: { /x: { get: { parameters: [{ name: q, in: querystring, content: { application/json: { schema: { type: object } } } }], responses: { 200: { description: ok } } } } }`);
    expect(r.notes.join()).toMatch(/query string is written as application\/json/);
  });
});

describe('OpenAPI 3.2: a response against its definition', () => {
  const doc = loadOpenApi(SPEC);
  const get = (url: string, contentType: string, text: string, method = 'GET') => validateAgainstOpenApi(doc, { method, url: `https://api.example.com${url}` }, { status: 200, contentType, body: text, text });

  it('finds the operation by its method', () => {
    expect(findOperation(doc, 'QUERY', '/pets')?.operationId).toBe('searchPets');
    expect(findOperation(doc, 'copy', '/pets')).toMatchObject({ operationId: 'copyPets', method: 'COPY', at: ['additionalOperations', 'COPY'] });
    expect(findOperation(doc, 'PURGE', '/pets')).toBeUndefined();
    expect(requestBodySchema(doc, 'QUERY', '/pets')).toMatchObject({ path: 'QUERY /pets', operationId: 'searchPets' });
  });
  it('checks the body of a query, through a shared media type', () => {
    expect(get('/pets', 'application/json', '[{"name":"Rex"}]', 'QUERY').passed).toBe(true);
    expect(get('/pets', 'application/json', '[{}]', 'QUERY').message).toMatch(/required property 'name'/);
  });
  it('checks each line of JSON Lines and says which is wrong', () => {
    expect(get('/pets/find', 'application/jsonl', '{"name":"Rex"}\n{"name":"Tom"}\n')).toMatchObject({ passed: true, message: expect.stringContaining('2 items') });
    expect(get('/pets/find', 'application/jsonl', '{"name":"Rex"}\n{"age":3}\n').message).toMatch(/item 2: .*required property 'name'/);
    expect(get('/pets/find', 'application/jsonl', '{"name":"Rex"}\n{oops\n').message).toMatch(/item 2 is not valid JSON/);
  });
  it('checks each event of a stream', () => {
    expect(get('/pets/watch', 'text/event-stream; charset=utf-8', ': hello\nevent: added\ndata: Rex\n\n').passed).toBe(true);
    expect(get('/pets/watch', 'text/event-stream', 'event: added\ndata: Rex\n\nevent: lost\ndata: Tom\n\n').message).toMatch(/item 2: \/event/);
  });
  it('a document whose YAML stands inside itself does not hang it', () => {
    const d = loadOpenApi(`openapi: 3.2.0\n$self: https://x.example/a\ninfo: { title: T, version: '1' }\npaths: { /x: { get: { responses: { 200: { description: ok } } } } }\nx-loop: &a { again: *a }\n`);
    expect(findOperation(d, 'GET', '/x')).toBeDefined();
  });
  it('a stream in an older document is checked as it was: its schema is about the text', () => {
    const old = loadOpenApi(`openapi: 3.1.0\ninfo: { title: T, version: '1' }\npaths: { /s: { get: { responses: { 200: { description: ok, content: { text/event-stream: { schema: { type: string } } } } } } } }`);
    expect(validateAgainstOpenApi(old, { method: 'GET', url: '/s' }, { status: 200, contentType: 'text/event-stream', body: 'data: x\n\n', text: 'data: x\n\n' }).passed).toBe(true);
  });
});

describe('sequences', () => {
  it('are written and read back', () => {
    for (const ct of ['application/jsonl', 'application/json-seq', 'application/x-ndjson']) expect(sequenceItems(ct, sequenceText(ct, [{ a: 1 }, 'b'])).items).toEqual([{ a: 1 }, 'b']);
    expect(sequenceItems('text/event-stream', sequenceText('text/event-stream', [{ id: '7', retry: 100, data: 'one\ntwo' }])).items).toEqual([{ id: '7', retry: 100, data: 'one\ntwo' }]);
  });
});

describe('OpenAPI 3.2: outline, diff, coverage, fuzzing', () => {
  it('the outline lists every operation, with the type of a stream', () => {
    const o = openApiOutline(SPEC);
    expect(o.operations).toBe(4);
    const all = o.tags.flatMap((t) => t.operations);
    expect(all.map((x) => x.method).sort()).toEqual(['COPY', 'GET', 'GET', 'QUERY']);
    expect(all.every((x) => x.request)).toBe(true);
    expect(o.tags.find((t) => t.name === 'pets')).toMatchObject({ parent: 'records', description: 'The animals' });
    expect(all.find((x) => x.operationId === 'findPets')!.responses[0]!.schema).toMatch(/name: string[\s\S]*\[\]$/);
  });
  it('a removed query operation, and a field gone from a stream’s items, are breaking', () => {
    const next = SPEC.replace(/ {4}query:[\s\S]*?(?= {4}additionalOperations:)/, '').replace('required: [name], properties: { name: { type: string, example: Rex } }', 'properties: {}');
    const d = diffOpenApi(SPEC, next);
    expect(d.breaking.map((c) => `${c.kind} ${c.where}`).join('\n')).toMatch(/QUERY \/pets/);
    expect(d.breaking.some((c) => c.kind === 'response-property-removed' && c.where.includes('/pets/find'))).toBe(true);
  });
  it('coverage counts them', () => {
    const r = apiCoverage(loadOpenApi(SPEC), [
      { method: 'QUERY', url: 'https://api.example.com/pets', status: 200 },
      { method: 'COPY', url: 'https://api.example.com/pets', status: 201 },
    ]);
    expect(r.unmatched).toEqual([]);
    expect(r.operations.filter((o) => o.covered).map((o) => o.method)).toEqual(['QUERY', 'COPY']);
  });
  it('fuzzing tries a query, and a method of the API’s own only when DELETE is allowed too', () => {
    const methods = (includeDelete: boolean) => [...new Set(fuzzCases(SPEC, { baseUrl: 'http://localhost', includeDelete }).cases.map((c) => c.request.method))].sort();
    expect(methods(false)).toEqual(['GET', 'QUERY']);
    expect(methods(true)).toEqual(['COPY', 'GET', 'QUERY']);
  });
});

describe('OpenAPI 3.2: lint', () => {
  const NEW = ['additional-operations', 'querystring-parameter', 'tag-parent', 'example-fields', 'openapi-version'];
  const found = (text: string) => lintOpenApi(text).problems.filter((p) => NEW.includes(p.rule) || p.severity === 'error');

  it('has nothing against a good document', () => expect(found(SPEC)).toEqual([]));
  it('says that the document is of an older version', () => {
    const p = found(SPEC.replace('3.2.0', '3.1.0'));
    expect(p.every((x) => x.rule === 'openapi-version')).toBe(true);
    expect(p.map((x) => x.message).join('\n')).toMatch(/additionalOperations is new[\s\S]*/);
    expect(p.map((x) => x.message.split(' is new')[0]).sort()).toEqual(['A query operation', 'additionalOperations', 'dataValue', 'in: querystring', 'itemSchema', 'itemSchema', 'parent of a tag']);
  });
  it('finds what 3.2 forbids, at its line', () => {
    const bad = SPEC.replace('      COPY:', '      POST: { responses: { 200: { description: x } } }\n      COPY:')
      .replace('parent: records', 'parent: nobody')
      .replace("        - name: q\n", "        - { name: page, in: query, description: p, schema: { type: integer } }\n        - name: q\n")
      .replace('dataValue: [', 'value: 1, dataValue: [');
    const p = found(bad);
    expect(p.map((x) => x.rule).sort()).toEqual(['additional-operations', 'example-fields', 'querystring-parameter', 'tag-parent']);
    expect(bad.split('\n')[p.find((x) => x.rule === 'additional-operations')!.line - 1]).toContain('POST');
  });
  it('tags in a circle', () => {
    const p = found(SPEC.replace('summary: Everything on file', 'summary: Everything on file, parent: pets'));
    expect(p.map((x) => x.rule)).toEqual(['tag-parent', 'tag-parent']);
    expect(p[0]!.message).toMatch(/records → pets → records/);
  });
  it('a security scheme named by its address', () => {
    const p = (name: string) => found(SPEC.replace('paths:\n', `security: [{ '${name}': [] }]\npaths:\n`) + `  securitySchemes: { key: { type: http, scheme: bearer } }\n`);
    expect(p('#/components/securitySchemes/key')).toEqual([]);
    expect(p('https://api.example.com/clinic.yaml#/components/securitySchemes/key')).toEqual([]);
    expect(p('https://elsewhere.example.com/x.yaml#/components/securitySchemes/key')).toEqual([]);
    expect(p('nokey').map((x) => x.rule)).toEqual(['security-scheme-defined']);
  });
});

describe('OpenAPI 3.2: design and export', () => {
  it('shows, moves and deletes operations wherever they stand', () => {
    expect(specDesign(SPEC).operations.map((o) => `${o.method} ${o.path}`)).toEqual(['QUERY /pets', 'COPY /pets', 'GET /pets/find', 'GET /pets/watch']);
    const at = { method: 'COPY', path: '/pets' };
    expect(loadOpenApi(editSpec(SPEC, [{ op: 'set-operation', ...at, set: { summary: 'Twice' } }])).paths!['/pets']!.additionalOperations).toMatchObject({ COPY: { summary: 'Twice' } });
    const moved = loadOpenApi(editSpec(SPEC, [{ op: 'move-operation', ...at, to: { method: 'POST' } }])).paths!['/pets']!;
    expect(moved).toMatchObject({ post: { operationId: 'copyPets' } });
    expect(moved).not.toHaveProperty('additionalOperations');
    const gone = loadOpenApi(editSpec(SPEC, [{ op: 'delete-operation', ...at }, { op: 'delete-operation', method: 'QUERY', path: '/pets' }]));
    expect(gone.paths).not.toHaveProperty('/pets');
    expect(loadOpenApi(editSpec(SPEC, [{ op: 'add-operation', method: 'PURGE', path: '/cache' }])).paths!['/cache']).toMatchObject({ additionalOperations: { PURGE: { operationId: 'purgeCache' } } });
  });
  it('QUERY in an older document is refused with the way to it', () => {
    expect(() => editSpec(SPEC.replace('3.2.0', '3.1.0'), [{ op: 'add-operation', method: 'QUERY', path: '/x' }])).toThrow(/before version 3\.2/);
  });
  it('a collection is described as 3.2 only when it needs it, and comes back the same', () => {
    const { collection } = importOpenApi(SPEC);
    const doc = collectionToOpenApi(collection) as { openapi: string; paths: Record<string, Record<string, unknown>> };
    expect(doc.openapi).toBe('3.2.0');
    expect(Object.keys(doc.paths['/pets']!)).toEqual(['query', 'additionalOperations']);
    expect(requests(importOpenApi(JSON.stringify(doc)).collection).map((r) => r.request.method).sort()).toEqual(['COPY', 'GET', 'GET', 'QUERY']);
    const plain = { ...collection, items: requests(collection).filter((r) => r.request.method === 'GET') };
    expect(collectionToOpenApi(plain)).toMatchObject({ openapi: '3.1.0' });
  });
});

describe('a QUERY request', () => {
  it('is answered by the mock server of the imported collection', async () => {
    const mock = await startMockServer(importOpenApi(SPEC).collection, { port: 0 });
    try {
      const r = await fetch(`${mock.url}/pets`, { method: 'QUERY', body: '{"kind":"cat"}' });
      expect([r.status, await r.json()]).toEqual([200, [{ name: 'Rex' }]]);
    } finally {
      await mock.close();
    }
  });
  it('is sent with its body', async () => {
    const s = createServer((q, r) => {
      let b = '';
      q.on('data', (d) => (b += d)).on('end', () => r.end(`${q.method} ${b}`));
    });
    await new Promise<void>((ok) => s.listen(0, '127.0.0.1', ok));
    try {
      const { response } = await executeHttp({ method: 'QUERY', url: `http://127.0.0.1:${(s.address() as AddressInfo).port}/`, body: { type: 'json', content: '{}' } });
      expect(response.bodyPreview).toBe('QUERY {}');
    } finally {
      s.close();
    }
  });
});
