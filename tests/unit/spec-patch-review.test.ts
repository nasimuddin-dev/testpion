import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { applyPatchOps, planPatch, type PatchOp } from '../../packages/core/src/openapi/spec-patch';

// Faults of the OpenAPI drift patches found in the review of 2026-12-28.

const spec = (version: string, status: string, response: string) => `${version}\ninfo: { title: T, version: '1' }\npaths:\n  /pets:\n    get:\n      responses:\n        ${status}:\n${response}`;
const inline = (schema: string) => `          description: ok\n          content:\n            application/json:\n              schema:\n                type: object\n                properties:\n                  state: ${schema}\n`;
const patch = (text: string, finding: object, sample?: unknown) => {
  const plan = planPatch(parse(text), { operation: 'GET /pets', status: '200', observed: [], ...finding } as never, sample);
  if ('skip' in plan) throw new Error(plan.skip);
  return parse(applyPatchOps(text, false, plan.ops as PatchOp[]));
};
const state = (doc: any) => (Object.values(doc.paths['/pets'].get.responses)[0] as any).content['application/json'].schema.properties.state;

describe('patches of an OpenAPI document', () => {
  it('a new enum value goes into the response it belongs to when its status is written without quotes', () => {
    const doc = patch(spec('openapi: 3.0.3', '200', inline('{ type: string, enum: [open] }')), { kind: 'enum-value', pointer: '$.state', observed: ['closed'] }, 'closed');
    expect(Object.keys(doc.paths['/pets'].get.responses)).toEqual(['200']);
    expect(state(doc).enum).toEqual(['open', 'closed']);
  });

  it('a type that allowed null still does after it changed', () => {
    const doc = patch(spec('openapi: 3.1.0', "'200'", inline("{ type: [string, 'null'] }")), { kind: 'type-change', pointer: '$.state', observed: ['integer'], seenTypes: ['integer'] });
    expect(state(doc).type).toEqual(['integer', 'null']);
  });

  it('null is added to the allowed values too, and OpenAPI 3.2 writes it as a type', () => {
    expect(state(patch(spec('openapi: 3.0.3', "'200'", inline('{ type: string, enum: [open] }')), { kind: 'nullable', pointer: '$.state', observed: ['null'] }))).toEqual({ type: 'string', enum: ['open', null], nullable: true });
    expect(state(patch(spec('openapi: 3.2.0', "'200'", inline('{ type: string }')), { kind: 'nullable', pointer: '$.state', observed: ['null'] }))).toEqual({ type: ['string', 'null'] });
  });

  it('a new response of a Swagger 2 document has its schema where Swagger 2 looks for it', () => {
    const doc = patch(spec("swagger: '2.0'", "'200'", '          description: ok\n'), { kind: 'undocumented-status', status: '404' }, { error: 'x' });
    expect(doc.paths['/pets'].get.responses['404']).toEqual({ description: 'Observed in traffic', schema: { type: 'object', properties: { error: { type: 'string' } } } });
  });

  it('a response kept in components is patched there', () => {
    const text = `${spec('openapi: 3.0.3', "'200'", "          $ref: '#/components/responses/Pet'\n")}components:\n  responses:\n    Pet:\n      description: ok\n      content: { application/json: { schema: { type: object, properties: { id: { type: integer } } } } }\n`;
    const doc = patch(text, { kind: 'undocumented-field', pointer: '$.name', observed: ['string'] }, 'Rex');
    expect(doc.components.responses.Pet.content['application/json'].schema.properties.name).toEqual({ type: 'string' });
  });
});
