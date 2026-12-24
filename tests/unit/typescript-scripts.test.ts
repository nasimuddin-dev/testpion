/** TypeScript in scripts: run with the types left out, errors at the lines of the source (scripts/typescript.ts). */
import { describe, expect, it } from 'vitest';
import { runMetricScript, runScript } from '../../packages/core/src/index.js';
import { parseScript } from '../../packages/core/src/scripts/convert/ast.js';
import { withoutTypes } from '../../packages/core/src/scripts/typescript.js';

const input = { variables: {}, environment: {}, response: { status: 200, headers: [], body: '{"id":7,"tags":["a"]}' } } as never;

describe('scripts in TypeScript', () => {
  it('types, interfaces, generics, assertions and top-level await run', async () => {
    const r = await runScript(
      `interface Pet { id: number; tags: string[] }
const pet = tp.response.json() as Pet;
const first = <T,>(xs: T[]): T | undefined => xs[0];
await new Promise<void>((r) => setTimeout(r, 1));
tp.environment.set('first', first(pet.tags)!);
tp.test('has an id', (): void => { tp.expect(pet.id satisfies number).to.equal(7); });`,
      input,
    );
    expect(r.error).toBeUndefined();
    expect(r.scopeSets.environment).toEqual({ first: 'a' });
    expect(r.tests).toEqual([expect.objectContaining({ name: 'has an id' })]);
  });

  it('an error is at the line and column of the source', async () => {
    const r = await runScript(`type Id = {\n  a: number;\n};\nconst x: Id | null = null;\nx!.a;`, input);
    expect(r.error).toMatch(/at line 5:/);
  });

  it('what needs more than leaving types out says so; a broken script keeps the engine’s message; JavaScript is untouched', async () => {
    expect((await runScript('enum A { B }', input)).error).toBe('SyntaxError: TypeScript enum is not supported in a script: types are only left out, so write it in plain JavaScript (an object instead of an enum)');
    expect((await runScript('const = 1;', input)).error).toMatch(/^SyntaxError/);
    for (const js of ['const a = b < c, d = e > (f);', 'return 1', 'const o = { a: 1 }; // x: number', '}); (function () {']) expect(withoutTypes(js)).toEqual({ code: js });
  });

  it('packages, metric scripts and the converter take it too', async () => {
    const r = await runScript(`tp.environment.set('sum', tp.require('math').add(1, 2));`, input, { requirePackage: () => 'module.exports = { add: (a: number, b: number): number => a + b };' });
    expect([r.error, r.scopeSets.environment]).toEqual([undefined, { sum: 3 }]);
    expect((await runScript(`tp.require('math')`, input, { requirePackage: () => 'enum A { B }' })).error).toContain('enum is not supported');
    expect((await runMetricScript('const n: number = 1; return { score: n };', {})).value).toEqual({ score: 1 });
    const code = 'const é: string = pm.variables.get("a") as string;';
    expect(parseScript(code).topLevel).toEqual(new Set(['é']));
    expect(withoutTypes(code).code).toHaveLength(code.length);
  });
});
