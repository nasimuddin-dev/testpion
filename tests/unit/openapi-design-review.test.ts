import { describe, expect, it } from 'vitest';
import { editSpec, specDesign } from '../../packages/core/src/index.js';

/** Faults found when the designer's code was reviewed (2026-12-29). */
const doc = `openapi: 3.1.0
info: { title: Shop, version: 1.0.0 }
paths:
  /orders/{id}:
    parameters:
      - $ref: '#/components/parameters/Tenant'
      - $ref: '#/components/parameters/Id'
    get:
      parameters:
        - $ref: '#/components/parameters/Trace'
      responses:
        '200':
          description: OK
          content:
            application/json:
              schema: { $ref: '#/components/schemas/Order line' }
        '400':
          description: Bad
          content:
            application/json:
              schema: { $ref: '#/components/schemas/Discount%' }
    delete:
      responses: { '204': { description: Gone } }
components:
  parameters:
    Tenant: { name: tenant, in: header, schema: { type: string } }
    Trace: { name: trace, in: header, schema: { type: string } }
    Id: { name: id, in: path, required: true, schema: { type: string } }
  schemas:
    Order line: { type: object, properties: { next: { $ref: '#/components/schemas/Order%20line' } } }
    Discount%: { type: object, properties: { a: { type: string } } }
`;

describe('names of schemas that a reference can write in two ways', () => {
  it('are read, with a stray % too', () => {
    const d = specDesign(doc);
    const get = d.operations.find((o) => o.method === 'GET')!;
    expect(get.responses.map((r) => r.type)).toEqual(['Order line', 'Discount%']);
    expect(d.schemas.map((s) => [s.name, s.uses])).toEqual([['Order line', 2], ['Discount%', 1]]);
  });
  it('are renamed in every reference', () => {
    const out = editSpec(doc, [{ op: 'set-schema', name: 'Order line', set: { name: 'OrderLine' } }]);
    expect(out.match(/#\/components\/schemas\/OrderLine/g)).toHaveLength(2);
    expect(out).not.toMatch(/schemas\/Order( |%20)line/);
  });
  it('are not deleted while one is used', () => {
    for (const name of ['Order line', 'Discount%']) expect(() => editSpec(doc, [{ op: 'delete-schema', name }]), name).toThrow(/is used by GET \/orders/);
  });
});

describe('moving an operation', () => {
  it('takes the shared parameters of its old path along', () => {
    const out = editSpec(doc, [{ op: 'move-operation', method: 'get', path: '/orders/{id}', to: { path: '/lines/{id}' } }]);
    const moved = specDesign(out).operations.find((o) => o.path === '/lines/{id}')!;
    expect(moved.parameters.map((p) => p.name).sort()).toEqual(['id', 'tenant', 'trace']);
  });
});
