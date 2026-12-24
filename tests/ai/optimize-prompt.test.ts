/** The prompt optimisation loop with a scripted model: what it runs, what it sends, what it keeps and what it refuses. */
import { afterEach, describe, expect, it } from 'vitest';
import { EVALUATIONS_LIBRARY, evalCaseKey, findSavedEvaluation, heldBackKeys, listPromptVersions, optimizable, optimizePlan, optimizePrompt, rewriteProblems, runResults, type EngineContext, type MockRule, type SavedEvaluation } from '../../packages/core/src/index.js';
import { fakeServices } from '../helpers.js';
import { harness, type Harness } from './harness.js';

let h: Harness;
afterEach(() => h?.cleanup());

const rewrite = (prompt: string, changes = 'Says the allowed answers.', system?: string) => JSON.stringify({ prompt, changes, ...(system ? { system } : {}) });
/** Case n is easy (the first prompt passes it) when it is in `easy`; every case wants "refund". */
function setup(o: { answers: MockRule[]; rewrites: string[]; cases?: number; easy?: number[]; edit?: Partial<SavedEvaluation> }) {
  const easy = o.easy ?? [1, 2, 3, 4];
  h = harness({ rules: [{ match: '"failures"|failures:', responses: o.rewrites }, ...o.answers, { match: '^First.*easy', response: 'refund' }, { match: '.', response: 'other' }] });
  const dataset = Array.from({ length: o.cases ?? 12 }, (_, i) => JSON.stringify({ input: `c${i + 1}; ${easy.includes(i + 1) ? 'easy' : 'hard'}`, expected: 'refund' })).join('\n');
  const data = { name: 'Intents', type: 'llm', provider: 'mock-ai', model: 'mock-model', prompt: 'First: {{input}}', format: 'text', datasetFormat: 'jsonl', dataset, expectedField: 'expected', evaluators: [{ type: 'equals', expected: '{{expected}}' }], concurrency: 4, retries: 0, ...o.edit } as unknown as SavedEvaluation;
  h.store.saveLibrary(EVALUATIONS_LIBRARY, { folders: [], items: [{ id: 'ev', name: 'Intents', data, updatedAt: new Date().toISOString() }] });
  const services = fakeServices({ extra: { providers: h.deps.providers, pricing: h.deps.settings.pricing ?? [] } });
  return { store: h.store, ai: h.deps, ctx: { services } as Pick<EngineContext, 'services'> };
}
const sentRewrites = () => h.rec.requests.map((r) => r.messages.map((m) => m.content).join('\n')).filter((t) => t.includes('failedChecks'));

describe('optimizePrompt', () => {
  it('keeps the rewrite that does better as a version, with its run, and leaves the evaluation alone', async () => {
    const deps = setup({ answers: [{ match: '^Good', response: 'refund' }], rewrites: [rewrite('Bad: {{input}}', 'Shorter.'), rewrite('Good: {{input}}')] });
    const steps: string[] = [];
    const r = await optimizePrompt({ ...deps, onProgress: (p) => steps.push(`${p.step}${p.round}`) }, { evaluation: 'Intents' });
    expect(r.rounds.map((x) => [x.score.passed, x.better])).toEqual([[4, false], [0, false], [12, true]]);
    expect(r.saved).toMatchObject({ name: 'Improved by AI', round: 2 });
    expect(r.text).toContain('"Improved by AI" passes 12 of 12; the prompt in use passes 4 of 12.');
    expect(r.stopped).toBe('every case that may be shown to the model passes');
    expect([...new Set(steps)]).toEqual(['run0', 'rewrite1', 'run1', 'rewrite2', 'run2']);
    expect(findSavedEvaluation(h.store, 'ev').prompt).toBe('First: {{input}}');
    const v = await listPromptVersions(h.store, 'ev');
    expect(v.versions[0]).toMatchObject({ prompt: 'Good: {{input}}', current: false, note: 'Says the allowed answers.', run: { passed: 12, total: 12 } });
    // the second rewrite is told what the first one did; the cost is the runs and the rewrites
    expect(sentRewrites()[1]).toContain('Shorter.');
    expect(r.costUsd).toBeGreaterThan(0);
  });

  it('never shows the model the cases held back, and does not keep a prompt that only learned the shown ones', async () => {
    // which cases are held back depends on their keys only: find them, then make exactly those the ones the first prompt passes
    let deps = setup({ answers: [], rewrites: [rewrite('Bad: {{input}}')] });
    const probe = await optimizePrompt(deps, { evaluation: 'ev', rounds: 1 });
    const inputs = new Map<string, number>();
    for await (const t of runResults(h.store, probe.rounds[0]!.runId)) inputs.set(evalCaseKey(t.id), Number(/c(\d+);/.exec(t.input ?? '')![1]));
    const held = [...heldBackKeys([...inputs.keys()])].map((k) => inputs.get(k)!);
    expect(held).toHaveLength(4);
    h.cleanup();
    deps = setup({ easy: held, answers: [{ match: `^Memo: c(${held.join('|')});`, response: 'other' }, { match: '^Memo', response: 'refund' }], rewrites: [rewrite('Memo: {{input}}')] });
    const r = await optimizePrompt(deps, { evaluation: 'ev', rounds: 1 });
    expect(r.rounds[1]!.score).toMatchObject({ shown: { passed: 8, total: 8 }, heldBack: { passed: 0, total: 4 } });
    expect(r.saved).toBeUndefined();
    expect(r.text).toContain('it learned the cases, not the task');
    expect((await listPromptVersions(h.store, 'ev')).versions).toEqual([]);
    for (const n of held) expect(sentRewrites().join('\n')).not.toMatch(new RegExp(`c${n};`));
  });

  it('a rewrite that loses its placeholder is sent back, not run', async () => {
    const deps = setup({ answers: [{ match: 'keep every placeholder', response: rewrite('Good: {{input}}') }, { match: '^Good', response: 'refund' }], rewrites: [rewrite('Good: the text')] });
    const r = await optimizePrompt(deps, { evaluation: 'ev', rounds: 1 });
    expect(r.rounds).toHaveLength(2);
    expect(r.rounds[1]!.prompt).toBe('Good: {{input}}');
  });

  it('stops at the cap for all runs together, and saves nothing it did not finish', async () => {
    const good = { answers: [{ match: '^Good', response: 'refund' }], rewrites: [rewrite('Good: {{input}}')] };
    const free = await optimizePrompt(setup(good), { evaluation: 'ev', rounds: 1 });
    expect(free.saved).toBeDefined();
    h.cleanup();
    // before the first prompt was run on every case
    const none = await optimizePrompt(setup(good), { evaluation: 'ev', rounds: 1, maxCostUsd: 0.000001 });
    expect(none).toMatchObject({ stopped: 'cap' });
    expect(none.rounds).toHaveLength(1);
    expect(none.saved).toBeUndefined();
    h.cleanup();
    // in the rewrite's own run: part of the cases is not a score
    const part = await optimizePrompt(setup(good), { evaluation: 'ev', rounds: 1, maxCostUsd: free.costUsd * 0.98 });
    expect(part.stopped).toMatch(/the cap of .* was reached/);
    expect(part.rounds).toHaveLength(1);
    expect((await listPromptVersions(h.store, 'ev')).versions).toEqual([]);
  });

  it('says when there is nothing to improve or to judge by, and asks for no rewrite', async () => {
    const deps = setup({ easy: Array.from({ length: 12 }, (_, i) => i + 1), answers: [], rewrites: [] });
    const r = await optimizePrompt(deps, { evaluation: 'ev' });
    expect(r.text).toContain('passes all 12 cases');
    expect(sentRewrites()).toEqual([]);
    h.cleanup();
    await expect(optimizePrompt(setup({ answers: [], rewrites: [], edit: { evaluators: [] } }), { evaluation: 'ev' })).rejects.toThrow(/has no checks/);
  });

  it('with few cases none are held back and it says so', async () => {
    const r = await optimizePrompt(setup({ cases: 5, answers: [{ match: '^Good', response: 'refund' }], rewrites: [rewrite('Good: {{input}}')] }), { evaluation: 'ev', rounds: 1 });
    expect(r.saved).toBeDefined();
    expect(r.text).toContain('With only 5 cases none were held back');
    expect(r.text).toContain('One case more can be chance');
  });

  it('a stop ends it without a version', async () => {
    const deps = setup({ answers: [{ match: '^Good', response: 'refund' }], rewrites: [rewrite('Good: {{input}}')] });
    const ctrl = new AbortController();
    await expect(optimizePrompt({ ...deps, signal: ctrl.signal, onProgress: (p) => p.step === 'rewrite' && ctrl.abort() }, { evaluation: 'ev' })).rejects.toThrow(/Stopped|cancel/i);
    expect((await listPromptVersions(h.store, 'ev')).versions).toEqual([]);
  });

  it('the plan counts every run', () => {
    const deps = setup({ answers: [], rewrites: [] });
    expect(optimizePlan(deps.ctx.services, findSavedEvaluation(h.store, 'ev'), { rounds: 2 })).toMatchObject({ rounds: 2, cases: 12, heldBack: 4, calls: 38 });
    expect(optimizePlan(deps.ctx.services, optimizable(h.store, 'ev', 6), { rounds: 1 })).toMatchObject({ cases: 6, heldBack: 0, calls: 13 });
    expect(() => optimizePlan(deps.ctx.services, findSavedEvaluation(h.store, 'ev'), { rounds: 0 })).toThrow(/1 to 8/);
  });
});

it('rewriteProblems: placeholders moved or invented, hidden values, a wording tried before', () => {
  const was = { prompt: 'Say {{input}}', system: 'You are {{role}}' };
  expect(rewriteProblems({ prompt: 'Tell {{ input }}', system: 'Be {{role}}' }, was, new Set())).toEqual([]);
  expect(rewriteProblems({ prompt: 'Tell {{input}} {{role}}', system: 'Be' }, was, new Set())).toHaveLength(2);
  expect(rewriteProblems({ prompt: 'Mail [REDACTED:email] {{input}}', system: was.system }, was, new Set())[0]).toMatch(/hidden/);
});
