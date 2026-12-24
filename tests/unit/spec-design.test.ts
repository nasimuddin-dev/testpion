import { cpSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { editSpec, newSpec, specDesign, type DesignEdit } from '../../packages/core/src/openapi/design.js';
import { runCli, tempDir } from '../helpers.js';

const DOC = `# the clinic
openapi: 3.0.3
info:
  title: Clinic # its name
  version: 1.0.0
paths:
  /pets/{petId}:
    parameters:
      - { name: petId, in: path, required: true, schema: { type: string } }
    get:
      operationId: getPet
      tags: [pets]
      # what it gives
      responses:
        200:
          description: A pet
          content:
            application/json:
              schema: { $ref: '#/components/schemas/Pet' }
        '404': { $ref: '#/components/responses/Missing' }
components:
  responses:
    Missing: { description: Not there }
  schemas:
    Pet:
      type: object
      required: [id, name]
      properties:
        id: { type: string, format: uuid, description: Its number }
        name: { type: string, minLength: 1 } # shown
        kind: { type: string, enum: [cat, dog] }
        owner: { $ref: '#/components/schemas/Owner' }
    Owner:
      type: object
      properties:
        name: { type: string }
    Either:
      oneOf: [{ $ref: '#/components/schemas/Pet' }, { $ref: '#/components/schemas/Owner' }]
`;
const edit = (...e: DesignEdit[]) => editSpec(DOC, e);
const get = { method: 'GET', path: '/pets/{petId}' };

describe('designing an API definition', () => {
  it('shows operations, parameters, answers and schemas as fields', () => {
    const d = specDesign(DOC);
    expect(d).toMatchObject({ title: 'Clinic', tags: ['pets'] });
    expect(d.operations).toHaveLength(1);
    expect(d.operations[0]).toMatchObject({ method: 'GET', tag: 'pets', parameters: [{ name: 'petId', in: 'path', required: true, type: 'string', onPath: true }] });
    expect(d.operations[0]!.responses).toEqual([
      { status: '200', description: 'A pet', media: 'application/json', type: 'Pet' },
      { status: '404', description: 'Not there', shared: 'Missing' },
    ]);
    const pet = d.schemas.find((s) => s.name === 'Pet')!;
    expect(pet.uses).toBe(2);
    expect(pet.properties!.map((p) => [p.name, p.type, p.required])).toEqual(
      [
        ['id', 'uuid', true],
        ['name', 'string', true],
        ['kind', undefined, false],
        ['owner', 'Owner', false],
      ].map((r) => (r[0] === 'kind' ? ['kind', 'string', false] : r)),
    );
    expect(pet.properties![2]!.enum).toEqual(['cat', 'dog']);
    const either = d.schemas.find((s) => s.name === 'Either')!;
    expect(either.properties).toBeUndefined();
    expect(either.outline).toBeTruthy();
  });

  it('keeps comments, order and what it does not know', () => {
    const out = edit({ op: 'set-info', title: 'Vet' }, { op: 'set-response', ...get, status: '200', set: { description: 'The pet' } });
    for (const c of ['# the clinic', 'title: Vet # its name', '# what it gives', '# shown', 'description: The pet']) expect(out).toContain(c);
    expect(parse(out).paths['/pets/{petId}'].get.responses['200']).toBeTruthy();
    expect(Object.keys(parse(out).paths['/pets/{petId}'].get.responses)).toHaveLength(2);
  });

  it('adds an operation with its path parameters and a new answer', () => {
    const d = parse(
      edit(
        { op: 'add-operation', method: 'post', path: '/owners/{ownerId}/pets', summary: 'Add a pet', tag: 'pets' },
        { op: 'set-body', method: 'post', path: '/owners/{ownerId}/pets', set: { type: 'Pet' } },
        { op: 'set-response', method: 'post', path: '/owners/{ownerId}/pets', status: '201', set: { type: 'Pet[]' } },
      ),
    );
    const op = d.paths['/owners/{ownerId}/pets'].post;
    expect(op).toMatchObject({ operationId: 'postOwnersOwnerIdPets', tags: ['pets'], parameters: [{ name: 'ownerId', in: 'path', required: true }] });
    expect(op.requestBody).toEqual({ required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/Pet' } } } });
    expect(op.responses['201']).toEqual({ description: 'Created', content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/Pet' } } } } });
  });

  it('renames a path with its parameter, and moves an operation with what the path gave it', () => {
    expect(parse(edit({ op: 'rename-path', path: '/pets/{petId}', to: '/animals/{id}' })).paths['/animals/{id}'].parameters[0].name).toBe('id');
    const d = parse(edit({ op: 'move-operation', ...get, to: { method: 'put', path: '/animals/{petId}' } }));
    expect(Object.keys(d.paths)).toEqual(['/animals/{petId}']);
    expect(d.paths['/animals/{petId}'].put.parameters).toHaveLength(1);
    // another method on the same path stays in its place
    expect(Object.keys(parse(edit({ op: 'move-operation', ...get, to: { method: 'delete' } })).paths['/pets/{petId}'])).toEqual(['parameters', 'delete']);
  });

  it('changes parameters', () => {
    const d = parse(
      edit(
        { op: 'set-parameter', ...get, name: 'limit', in: 'query', set: { type: 'int32', description: 'How many' } },
        { op: 'set-parameter', ...get, name: 'limit', in: 'query', set: { name: 'max', required: true, type: 'integer' } },
      ),
    );
    expect(d.paths['/pets/{petId}'].get.parameters).toEqual([{ name: 'max', in: 'query', description: 'How many', schema: { type: 'integer' }, required: true }]);
    expect(() => edit({ op: 'delete-parameter', ...get, name: 'petId', in: 'path' })).toThrow(/is in the path/);
    expect(() => edit({ op: 'set-parameter', ...get, name: 'x', in: 'path' })).toThrow(/has no \{x\}/);
  });

  it('changes the fields of a schema and everything that names it', () => {
    const out = edit(
      { op: 'set-schema', name: 'Pet', set: { name: 'Animal' } },
      { op: 'set-property', schema: 'Animal', name: 'name', set: { name: 'title', nullable: true } },
      { op: 'set-property', schema: 'Animal', name: 'owner', set: { description: 'Whose it is', required: true } },
      { op: 'set-property', schema: 'Animal', name: 'age', set: { type: 'integer', enum: ['1', '2'] } },
      { op: 'delete-property', schema: 'Animal', name: 'id' },
    );
    const { Animal, Either } = parse(out).components.schemas;
    expect(Either.oneOf[0].$ref).toBe('#/components/schemas/Animal');
    expect(Animal.required).toEqual(['title', 'owner']);
    expect(Animal.properties).toEqual({
      title: { type: 'string', minLength: 1, nullable: true },
      kind: { type: 'string', enum: ['cat', 'dog'] },
      owner: { allOf: [{ $ref: '#/components/schemas/Owner' }], description: 'Whose it is' },
      age: { type: 'integer', enum: [1, 2] },
    });
    expect(specDesign(out).schemas[0]!.properties![2]).toMatchObject({ type: 'Owner', description: 'Whose it is' });
  });

  it('writes null as each version of OpenAPI does, and back', () => {
    const v31 = DOC.replace('3.0.3', '3.1.0');
    const on = editSpec(v31, [{ op: 'set-property', schema: 'Pet', name: 'name', set: { nullable: true } }]);
    expect(parse(on).components.schemas.Pet.properties.name.type).toEqual(['string', 'null']);
    expect(parse(editSpec(on, [{ op: 'set-property', schema: 'Pet', name: 'name', set: { nullable: false } }])).components.schemas.Pet.properties.name.type).toBe('string');
    // a reference that may be null is still read as that schema, and can be turned back
    for (const doc of [v31, DOC]) {
      const ref = editSpec(doc, [{ op: 'set-property', schema: 'Pet', name: 'owner', set: { nullable: true } }]);
      expect(specDesign(ref).schemas[0]!.properties![3]).toMatchObject({ type: 'Owner', nullable: true });
      const back = editSpec(ref, [{ op: 'set-property', schema: 'Pet', name: 'owner', set: { nullable: false } }]);
      expect(specDesign(back).schemas[0]!.properties![3]).toMatchObject({ type: 'Owner', nullable: false });
    }
  });

  it('refuses what would break the document, says why, and changes nothing', () => {
    expect(() => edit({ op: 'delete-schema', name: 'Owner' })).toThrow(/Owner is used by schema Pet, schema Either/);
    expect(() => edit({ op: 'delete-response', ...get, status: '999' })).toThrow(/no response 999/);
    expect(() => edit({ op: 'set-response', ...get, status: '404', set: { description: 'x' } })).toThrow(/shared one/);
    expect(() => edit({ op: 'set-info', title: 'x' }, { op: 'set-property', schema: 'Pet', name: 'x', set: { type: 'Nope' } })).toThrow(/Edit 2 \(set-property\): There is no type "Nope"/);
    expect(() => edit({ op: 'fly' } as never)).toThrow(/no edit "fly"/);
    expect(() => edit({ op: 'set-operation', ...get } as never)).toThrow(/lacks something/);
    expect(() => editSpec('swagger: "2.0"\npaths: {}\n', [{ op: 'set-info', title: 'x' }])).toThrow(/Swagger 2/);
    expect(() => edit({ op: 'add-operation', method: 'GET', path: 'pets' })).toThrow(/starts with \//);
  });

  it('works on JSON and on a new document', () => {
    const j = editSpec(JSON.stringify(parse(DOC)), [
      { op: 'set-response', ...get, status: '200', set: { status: '203' } },
      { op: 'rename-path', path: '/pets/{petId}', to: '/p/{petId}' },
    ]);
    expect(Object.keys(JSON.parse(j).paths['/p/{petId}'].get.responses).sort()).toEqual(['203', '404']);
    const n = editSpec(newSpec('My API: 2'), [
      { op: 'set-schema', name: 'A' },
      { op: 'set-property', schema: 'A', name: 'b', set: { type: 'string[]', required: true } },
      { op: 'add-operation', method: 'GET', path: '/a' },
    ]);
    expect(parse(n)).toMatchObject({ info: { title: 'My API: 2' }, components: { schemas: { A: { required: ['b'] } } }, paths: { '/a': { get: {} } } });
    // block style, not {} on one line
    expect(n).toMatch(/\n {2}\/a:\n {4}get:/);
  });

  it('the command makes a definition and changes it, or shows it; a wrong edit leaves no file', async () => {
    const t = tempDir('design-cli-');
    try {
      const ws = join(t.dir, 'ws');
      cpSync(join(process.cwd(), 'examples', 'veterinary-workspace'), ws, { recursive: true, filter: (p) => !/database\.sqlite|[\\/](runs|traces|payloads)([\\/]|$)/.test(p) });
      const cli = (...a: string[]) => runCli(['openapi', 'edit', ...a, '-w', ws, '--json'], { home: t.dir });
      const bad = await cli('Pet shop', '--new', '--edits', '[{"op":"set-parameter","method":"GET","path":"/x","name":"a","in":"query"}]');
      expect(bad.status).toBe(2);
      expect(bad.out + bad.err).toMatch(/no operation GET \/x/);
      const made = await cli('Pet shop', '--new', '--edits', '[{"op":"add-operation","method":"GET","path":"/pets"}]');
      expect(JSON.parse(made.out).data).toMatchObject({ path: 'specs/pet-shop.yaml', edits: 1, design: { operations: [{ path: '/pets' }] } });
      const shown = await cli('specs/pet-shop.yaml');
      expect(JSON.parse(shown.out).data.design.title).toBe('Pet shop');
      expect(readFileSync(join(ws, 'specs', 'pet-shop.yaml'), 'utf8')).toContain('operationId: getPets');
    } finally {
      t.cleanup();
    }
  }, 60_000);
});
