import { describe, expect, it } from 'vitest';
import { chatStructured, extractJson, runChecks, runScript, type ChatResponse, type LlmProvider } from '../../packages/core/src/index.js';
import { checksOfValue, tpTestScript } from '../../packages/core/src/ai/tasks/registry.js';

/** Faults found when the AI task runner was reviewed (2026-12-29). */
function scripted(answers: Array<{ text: string; finish?: string }>): LlmProvider {
  let i = 0;
  return {
    config: { id: 'p', name: 'P', kind: 'anthropic', baseUrl: 'https://x' },
    async chat(): Promise<ChatResponse> {
      const a = answers[Math.min(i++, answers.length - 1)]!;
      return { text: a.text, toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, finishReason: a.finish ?? 'stop', model: 'm', timing: { startedAt: 0, totalMs: 1 } };
    },
  };
}
const schema = { type: 'object', required: ['a'], properties: { a: { type: 'number' } } };
const ask = { model: 'm', messages: [{ role: 'user' as const, content: 'go' }], schema };
const run = (code: string) =>
  runScript(tpTestScript('Status', code, 'm'), { variables: {}, environment: {}, globals: {}, collectionVariables: {}, response: { status: 200, headers: [], body: '{}', time: 1 } } as never);

describe('checks the model suggests', () => {
  it('compare with null when it says so; a null elsewhere is a field left open', async () => {
    const checks = checksOfValue({ checks: [{ type: 'equals', path: '$.deletedAt', expected: null, pattern: null }, { type: 'exists', path: '$.id', expected: null }] });
    expect(checks).toEqual([{ type: 'equals', path: '$.deletedAt', expected: null }, { type: 'exists', path: '$.id' }]);
    const [r] = await runChecks(checks.slice(0, 1), { testType: 'http', status: 200, body: { deletedAt: null }, text: '' } as never);
    expect(r!.passed).toBe(true);
  });
});

describe('tests the model writes', () => {
  it('are not put inside a second test that always passes', async () => {
    const failing = "tp.test('inner', () => { tp.expect(1).to.equal(2); });";
    for (const code of [failing, `// the status\n${failing}`, `/* the\n status */\n${failing}`, `const want = 2;\n${failing}`]) {
      const out = await run(code);
      expect(out.error, code).toBeUndefined();
      expect(out.tests.map((t) => [t.name, t.passed]), code).toEqual([['inner', false]]);
    }
    expect((await run('tp.expect(tp.response.code).to.equal(200);')).tests).toEqual([expect.objectContaining({ name: 'Status', passed: true })]);
  });
  it('of several items can use the same names', async () => {
    const code = "const body = tp.response.json();\ntp.test('t', () => { tp.expect(body).to.be.an('object'); });";
    const two = [tpTestScript('a', code, 'm'), tpTestScript('b', code, 'm')].join('\n');
    const out = await runScript(two, { variables: {}, environment: {}, globals: {}, collectionVariables: {}, response: { status: 200, headers: [], body: '{}', time: 1 } } as never);
    expect(out.error).toBeUndefined();
    expect(out.tests).toHaveLength(2);
  });
});

describe('a JSON answer', () => {
  it('is found after a bracket in the prose, but never taken from the inside of a broken one', () => {
    expect(extractJson('[Note] the plan is {"a":1} as asked')).toEqual({ ok: true, value: { a: 1 } });
    expect(extractJson('{"a": {"b": 1},}').ok).toBe(false);
    expect(extractJson('see [1], [2] and {"a": 2}').ok).toBe(true);
  });
  it('that is whole is kept when its repair is cut off', async () => {
    const r = await chatStructured({ ...ask, provider: scripted([{ text: '{"a":1}' }, { text: '{"a":', finish: 'length' }]), check: () => ['too small'] });
    expect(r).toMatchObject({ ok: false, value: { a: 1 }, problems: ['too small'] });
    await expect(chatStructured({ ...ask, provider: scripted([{ text: 'no' }, { text: '{"a":', finish: 'length' }]) })).rejects.toThrow(/cut at the output limit/);
  });
  it('of the right form is kept when a repair breaks the form', async () => {
    const r = await chatStructured({ ...ask, maxRepairs: 1, provider: scripted([{ text: '{"a":1}' }, { text: '{"a":"one"}' }]), check: () => ['one', 'two'] });
    expect(r).toMatchObject({ value: { a: 1 }, problems: ['one', 'two'] });
  });
});
