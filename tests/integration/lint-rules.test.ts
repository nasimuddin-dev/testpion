import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { lintOpenApi, OPENAPI_LINT_RULES } from '../../packages/core/src/index.js';
import { parseLintRules } from '../../packages/core/src/openapi/lint-rules.js';
import { runCli, tempDir } from '../helpers.js';

const known = OPENAPI_LINT_RULES.map((r) => r.id);
const spec = `openapi: 3.0.3
info: { title: Shop, version: '1' }
servers: [{ url: https://shop.test }]
tags: [{ name: b }, { name: a }]
paths:
  /Orders/{order_id}:
    get:
      operationId: Get-Order
      parameters:
        - $ref: '#/components/parameters/Id'
        - { name: Page, in: query, schema: { type: integer } }
      responses:
        '200': { description: ok, content: { application/json: { schema: { type: object, properties: { createdAt: { type: string }, bad_name: { type: string } } } } } }
components:
  parameters:
    Id: { name: order_id, in: path, required: true, schema: { type: string } }
`;
const lint = (rules: string, text = spec) => lintOpenApi(text, { ruleset: parseLintRules(rules, { file: '.spectral.yaml', knownRules: known }) });
const own = (rules: string, text = spec) => lint(`extends: [[spectral:oas, off]]\nrules:\n${rules}`, text).problems;

describe('a team’s own lint rules (.spectral.yaml)', () => {
  it('places, keys, fields and functions, each at its line', () => {
    const p = own(`
  kebab-paths:
    description: Paths are kebab case
    message: "{{property}} is not kebab case"
    severity: error
    given: $.paths[*]~
    then: { function: pattern, functionOptions: { match: "^(/[a-z0-9-]+|/{[^}]+})+$" } }
  operation-id-camel:
    given: $.paths[*][get,post,put,patch,delete]
    then: { field: operationId, function: casing, functionOptions: { type: camel } }
  query-camel:
    given: $.paths[*][*].parameters[?(@.in=='query')]
    then: { field: name, function: casing, functionOptions: { type: camel } }
  property-names:
    given: $..properties
    severity: hint
    then: { field: "@key", function: casing, functionOptions: { type: camel } }
  tags-sorted:
    given: $
    then: { field: tags, function: alphabetical, functionOptions: { keyedBy: name } }
  contact:
    given: $.info
    then: [{ field: contact, function: truthy }, { field: contact.email, function: defined }]
  versions:
    given: $.info
    then: { field: version, function: schema, functionOptions: { schema: { type: string, minLength: 3 } } }
`);
    const by = Object.fromEntries(p.map((x) => [x.rule, x]));
    expect(by['kebab-paths']).toMatchObject({ severity: 'error', line: 6, message: '/Orders/{order_id} is not kebab case', where: '/Orders/{order_id}' });
    expect(by['operation-id-camel']).toMatchObject({ severity: 'warning', line: 8, where: 'GET /Orders/{order_id}' });
    expect(by['query-camel']).toMatchObject({ line: 11 });
    expect(by['property-names']).toMatchObject({ severity: 'info', message: 'bad_name "bad_name" must be camel case' });
    expect(by['tags-sorted']!.message).toContain('"a" comes after "b"');
    expect(p.filter((x) => x.rule === 'contact')).toHaveLength(2);
    expect(by.versions!.message).toContain('must NOT have fewer than 3 characters');
    expect(new Set(p.map((x) => x.rule)).size).toBe(7);
  });

  it('references are followed at the place a rule looks at', () => {
    expect(
      own(`
  snake:
    given: $.paths[*][*].parameters[*]
    then: { field: name, function: enumeration, functionOptions: { values: [order_id] } }
`).map((x) => x.message),
    ).toEqual(['name "Page" must be one of order_id']);
  });

  it('built-in rules: off, another level, Spectral’s names for them', () => {
    const plain = lintOpenApi(spec).problems.map((x) => x.rule);
    expect(plain).toEqual(expect.arrayContaining(['operation-tags', 'parameter-description', 'error-responses']));
    const p = lint('extends: spectral:oas\nrules:\n  operation-tags: off\n  error-responses: error\n  oas3-parameter-description: warn\n').problems;
    expect(p.map((x) => x.rule)).not.toContain('operation-tags');
    expect(p.find((x) => x.rule === 'error-responses')!.severity).toBe('error');
    expect(p.find((x) => x.rule === 'parameter-description')!.severity).toBe('warning');
    expect(new Set(lint('extends: [[spectral:oas, off]]\nrules: { error-responses: warn }').problems.map((x) => x.rule))).toEqual(new Set(['error-responses']));
  });

  it('what it cannot do is said, and never fails the run', () => {
    const notes = own(
      `
  mine: { given: $.info, then: { function: myOwn } }
  no-place: { then: { function: truthy } }
  slow: { given: $.info, then: { field: title, function: pattern, functionOptions: { match: "^(([a-zA-Z ])+)+$" } } }
  code: { given: "$.paths[?(@.constructor.constructor('return process')())]", then: { function: truthy } }
  nothing-here: warn
`,
      spec.replace('title: Shop', `title: '${'a'.repeat(40)}!'`),
    );
    expect(notes.every((x) => x.rule === 'ruleset' && x.severity === 'info')).toBe(true);
    const text = notes.map((x) => x.message).join('\n');
    expect(text).toContain('uses the function "myOwn"');
    expect(text).toContain('no-place has no "given"');
    expect(text).toContain('slow could not run: its pattern takes too long');
    expect(text).toContain('there is no rule nothing-here');
    expect(() => parseLintRules('- 1', { knownRules: known })).toThrow(/not a ruleset/);
    expect(() => parseLintRules('a: [', { knownRules: known })).toThrow(/cannot be read/);
  });

  it('the command line finds the file of the workspace, reads the ones it extends, and lists the rules', async () => {
    const { dir } = tempDir('tp-ruleset-');
    const ws = join(dir, 'ws');
    const home = join(dir, 'home');
    const made = await runCli(['workspace', 'create', 'S', '--path', ws], { home });
    expect(made.status, made.err).toBe(0);
    mkdirSync(join(ws, 'specs'), { recursive: true });
    writeFileSync(join(ws, 'specs', 'shop.yaml'), spec);
    writeFileSync(join(dir, 'outside.yaml'), 'rules: { x: { given: $, then: { field: nope, function: truthy } } }');
    writeFileSync(
      join(ws, 'style.yaml'),
      'rules: { title-short: { description: Short titles, severity: error, given: $.info, then: { field: title, function: length, functionOptions: { max: 2 } } } }',
    );
    writeFileSync(join(ws, '.spectral.yaml'), 'extends: [spectral:oas, ./style.yaml, ../outside.yaml, "https://x.test/r.yaml"]\nrules: { operation-tags: off }');
    const r = await runCli(['lint', 'openapi', '-w', ws, '--json'], { home });
    expect(r.status, r.err).toBe(1);
    const problems = JSON.parse(r.out).data[0].problems as Array<{ rule: string; message: string }>;
    expect(problems.find((p) => p.rule === 'title-short')!.message).toBe('Short titles (title is 4, at most 2 is allowed)');
    expect(problems.filter((p) => p.rule === 'ruleset').map((p) => p.message)).toEqual([
      expect.stringContaining('../outside.yaml, which is not a file of this workspace'),
      expect.stringContaining('behind a link'),
    ]);
    expect(problems.map((p) => p.rule)).not.toContain('operation-tags');
    const rules = JSON.parse((await runCli(['lint', 'openapi', '-w', ws, '--rules', '--json'], { home })).out).data as Array<{ id: string; severity: string }>;
    expect(rules).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'title-short', severity: 'error', file: '.spectral.yaml' }), expect.objectContaining({ id: 'operation-tags', severity: 'off' })]),
    );
    // a file named, a document outside a workspace
    writeFileSync(join(dir, 'alone.yaml'), spec);
    const named = await runCli(['lint', 'openapi', join(dir, 'alone.yaml'), '--ruleset', join(ws, 'style.yaml'), '--json'], { home });
    expect(JSON.parse(named.out).data[0].problems.map((p: { rule: string }) => p.rule)).toContain('title-short');
  }, 60_000);
});
