import { describe, expect, it } from 'vitest';
import { applyOverlay, fuzzCases, fuzzFindingsToTests, importArazzo, parseYaml, type FuzzReport } from '../../packages/core/src/index.js';
import { jsonPointerGet } from '../../packages/core/src/util/json-ref.js';

const API = JSON.stringify({
  openapi: '3.1.0',
  info: { title: 'Pets', version: '1' },
  servers: [{ url: 'http://localhost:1' }],
  paths: { '/pets/{name}': { get: { operationId: 'getPet', parameters: [{ name: 'name', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: {} } } }, '/pets': { post: { operationId: 'addPet', requestBody: { content: { 'application/json': {} } }, responses: { 201: {} } } } },
});
const arazzo = (workflows: unknown[]) => importArazzo(JSON.stringify({ arazzo: '1.0.1', info: { title: 'T', version: '1' }, sourceDescriptions: [{ name: 'pets', url: './pets.json', type: 'openapi' }], workflows }), { sources: { pets: API } });
const firstStep = (r: ReturnType<typeof arazzo>) => (parseYaml(r.flows[0]!.text) as { tests: Array<Record<string, any>> }).tests[0]!;

describe('Arazzo import: files that are not well meant, or only unusual', () => {
  it('a replacement cannot reach the object all others inherit from', () => {
    const r = arazzo([{ workflowId: 'w', steps: [{ stepId: 's', operationId: 'addPet', requestBody: { payload: { a: { b: 1 } }, replacements: [{ target: '/__proto__/polluted', value: 'yes' }, { target: '/constructor/prototype/polluted', value: 'yes' }, { target: '/a/__proto__', value: {} }, { target: '/a/b', value: 2 }] } }] }]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(firstStep(r).body).toEqual({ a: { b: 2 } });
    expect(r.notes.filter((n) => /replacement at .* is not imported/.test(n))).toHaveLength(3);
  });

  it('workflows whose ids differ only in case keep a file each, and calls find the right one', () => {
    const step = { stepId: 's', operationId: 'addPet' };
    const r = arazzo([{ workflowId: 'getPet', steps: [step] }, { workflowId: 'GetPet', steps: [step] }, { workflowId: 'caller', steps: [{ stepId: 'call', workflowId: 'GetPet' }] }]);
    expect(r.flows.map((f) => f.path)).toEqual(['tests/arazzo/getpet.yaml', 'tests/arazzo/getpet-2.yaml', 'tests/arazzo/caller.yaml']);
    expect(r.flows[2]!.text).toContain('./getpet-2.yaml');
  });

  it('a header name cannot end the script it is read in', () => {
    const r = arazzo([{ workflowId: 'w', steps: [{ stepId: 's', operationId: 'addPet', outputs: { x: "$response.header.a\\');evil();//" } }] }]);
    expect(firstStep(r).testScript).toBe(`tp.variables.set('s_x', tp.response.headers.get('a\\\\\\');evil();//'));`);
  });

  it('a value in the path is encoded, its variables are not; JSON with a type of its own stays JSON', () => {
    const get = (value: string) => firstStep(arazzo([{ workflowId: 'w', steps: [{ stepId: 's', operationId: 'getPet', parameters: [{ name: 'name', in: 'path', value }] }] }])).url;
    expect(get('a/b c?')).toBe('{{baseUrl}}/pets/a%2Fb%20c%3F');
    expect(get('$inputs.name')).toBe('{{baseUrl}}/pets/{{name}}');
    expect(get('x y-{$inputs.name}/{')).toBe('{{baseUrl}}/pets/x%20y-{{name}}%2F%7B');
    const body = firstStep(arazzo([{ workflowId: 'w', steps: [{ stepId: 's', operationId: 'addPet', requestBody: { payload: { type: 'text', value: 'hi' } } }] }])).body;
    expect(body.type).toBe('json');
    expect(JSON.parse(body.content)).toEqual({ type: 'text', value: 'hi' });
  });
});

describe('fuzzing: no false findings', () => {
  const spec = (properties: Record<string, unknown>, parameters: unknown[] = []) =>
    JSON.stringify({ openapi: '3.1.0', info: { title: 'T', version: '1' }, paths: { '/things': { post: { parameters, requestBody: { content: { 'application/json': { schema: { type: 'object', properties } } } }, responses: { 201: {} } } } } });

  it('a field of several types gets no made-up wrong type, but its limits are still tried', () => {
    const names = fuzzCases(spec({ code: { type: ['string', 'integer'], maxLength: 3 }, one: { type: ['string', 'null'] } }, [{ name: 'q', in: 'query', schema: { type: ['integer', 'string'] } }]), { baseUrl: 'http://localhost:1' }).cases.map((c) => c.name);
    expect(names.filter((n) => /wrong type/.test(n))).toEqual(['body "one" of the wrong type']);
    expect(names).toContain('body "code" longer than maxLength 3');
  });

  it('a huge maxItems is not built', () => {
    expect(fuzzCases(spec({ ids: { type: 'array', items: { type: 'string' }, maxItems: 4_000_000_000 } }), { baseUrl: 'http://localhost:1' }).cases.some((c) => /maxItems/.test(c.name))).toBe(false);
  });

  it('a finding whose body has a type of its own is written as JSON', () => {
    const c = fuzzCases(spec({ type: { type: 'string' } }), { baseUrl: 'http://localhost:1' }).cases[0]!;
    c.request.body = { type: 'json', content: '{"type":"text"}' };
    const { yaml } = fuzzFindingsToTests({ results: [{ case: c, verdict: 'server-error', message: '500', status: 500 }] } as unknown as FuzzReport);
    expect((parseYaml(yaml) as { tests: Array<{ body: { type: string } }> }).tests[0]!.body.type).toBe('json');
  });
});

it('an overlay changes only the place it names when YAML anchors share an object', () => {
  const r = applyOverlay('paths:\n  /a: { get: &op { tags: [x] } }\n  /b: { get: *op }\n', "overlay: 1.0.0\nactions:\n  - target: $.paths['/a'].get\n    update: { tags: [y] }\n");
  expect(parseYaml(r.text)).toEqual({ paths: { '/a': { get: { tags: ['x', 'y'] } }, '/b': { get: { tags: ['x'] } } } });
});

it('a reference with a stray % is looked up as written', () => {
  expect(jsonPointerGet({ a: { '100%': 1, 'b c': 2 } }, '#/a/100%')).toBe(1);
  expect(jsonPointerGet({ a: { '100%': 1, 'b c': 2 } }, '#/a/b%20c')).toBe(2);
});
