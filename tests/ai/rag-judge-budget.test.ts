/**
 * The judge budget and the alignment of verdicts (review 2026-12-17): a failed judge call counts against the run's limit,
 * calls started together cannot pass the limit together, and a verdict list that does not line up with the claims asked is
 * matched by text, sent back to the judge, or refused; it is never read by position into the wrong claims. Mock provider only.
 */
import { describe, expect, it } from 'vitest';
import { ApsError, FAITHFULNESS, createRagJudgeHost, judgeCall, type AppSettings, type CheckContext } from '../../packages/core/src/index.js';
import { alignItems } from '../../packages/core/src/eval/rag/align.js';
import { answerVsContexts, envOf } from '../../packages/core/src/eval/rag/claim-passes.js';
import { harness } from './harness.js';

const VERDICT = { reasoning: 'checked', items: [{ text: 'It opens at 8am.', verdict: true, reason: '[doc-1] "opens at 8am"' }] };
const input = (answer: string) => ({ answer, contexts: [{ id: 'doc-1', text: 'The clinic opens at 8am.' }] });

function setup(rules: Array<{ match: string; response?: string; responses?: string[] }>) {
  const h = harness({ rules });
  const host = createRagJudgeHost({ store: h.store, providers: h.deps.providers, redactor: h.redactor, settings: h.deps.settings as AppSettings, surface: 'cli' });
  return { h, host };
}

describe('the judge budget', () => {
  it('a judge that never answers in the format still uses the budget, so the limit stops it', async () => {
    const { h, host } = setup([{ match: 'faithfulness-v1|That answer has problems', response: 'I think it is fine.' }]);
    try {
      await expect(judgeCall(host, FAITHFULNESS, input('It opens at 8am.'), { judge: { maxCalls: 3 } })).rejects.toThrow(/did not answer in the verdict format/);
      // the first answer and its two repairs were model calls: they are counted
      expect(host.budget.calls).toBe(3);
      expect(host.budget.inputTokens).toBeGreaterThan(0);
      const sent = h.rec.requests.length;
      await expect(judgeCall(host, FAITHFULNESS, input('It opens at 9am.'), { judge: { maxCalls: 3 } })).rejects.toThrow(/judge budget is used up \(3 of 3 model calls\)/);
      expect(h.rec.requests.length).toBe(sent);
    } finally {
      h.cleanup();
    }
  });

  it('calls started at the same time cannot pass the limit together', async () => {
    const { h, host } = setup([{ match: 'faithfulness-v1', response: JSON.stringify(VERDICT) }]);
    try {
      const all = await Promise.allSettled(['8am', '9am', '10am', '11am'].map((t) => judgeCall(host, FAITHFULNESS, input(`It opens at ${t}.`), { judge: { maxCalls: 1 } })));
      expect(all.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const refused = all.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(refused).toHaveLength(3);
      for (const r of refused) expect(String((r.reason as Error).message)).toMatch(/judge budget is used up/);
      expect(h.rec.requests.length).toBe(1);
      expect(host.budget.calls).toBe(1);
      // nothing stays reserved once the calls are over
      expect(host.budget.pending ?? 0).toBe(0);
    } finally {
      h.cleanup();
    }
  });

  it('a call that failed on its way counts; one refused before anything was sent does not', async () => {
    const { h, host } = setup([{ match: 'faithfulness-v1', response: JSON.stringify(VERDICT) }]);
    try {
      const run = host.tasks.run;
      host.tasks = { ...host.tasks, run: (async () => Promise.reject(new ApsError('NetworkError', 'connection reset'))) as never };
      await expect(judgeCall(host, FAITHFULNESS, input('It opens at 8am.'))).rejects.toThrow(/connection reset/);
      expect(host.budget.calls).toBe(1);
      host.tasks = { ...host.tasks, run: (async () => Promise.reject(new ApsError('ConfigurationError', 'over the daily cap', { why: 'Nothing was sent.' }))) as never };
      await expect(judgeCall(host, FAITHFULNESS, input('It opens at 9am.'))).rejects.toThrow(/daily cap/);
      expect(host.budget.calls).toBe(1);
      expect(host.budget.pending ?? 0).toBe(0);
      host.tasks = { ...host.tasks, run };
    } finally {
      h.cleanup();
    }
  });
});

describe('verdicts are matched to the claims they are about', () => {
  const claims = ['The clinic opens at 8am.', 'Parking is free.', 'Dogs are welcome.'];

  it('alignItems: by text when the judge reordered or dropped a claim, by position when the counts are equal', () => {
    // reordered: every item names its claim
    expect(alignItems(claims, [{ text: 'Dogs are welcome.' }, { text: 'the clinic opens at 8am' }, { text: '"Parking is free."' }])).toMatchObject({ index: [1, 2, 0], by: 'text' });
    // one dropped, the others named: the dropped claim has no verdict (not the verdict of its neighbour)
    const dropped = alignItems(claims, [{ text: 'The clinic opens at 8am.' }, { text: 'Dogs are welcome.' }]);
    expect(dropped).toMatchObject({ index: [0, -1, 1], by: 'text' });
    expect(dropped.problem).toBeUndefined();
    // reworded but one per claim: the order given is the order asked
    expect(alignItems(claims, [{ text: 'opens 8' }, { text: 'free parking' }, { text: 'dogs ok' }])).toMatchObject({ index: [0, 1, 2], by: 'position' });
    // fewer, and not the claims' own text: which claim is missing cannot be told
    expect(alignItems(claims, [{ text: 'opens 8' }, { text: 'dogs ok' }]).problem).toMatch(/exactly one item for each of the 3 given/);
    // more than asked
    expect(
      alignItems(
        claims,
        [...claims, 'It is cheap.'].map((text) => ({ text })),
      ).problem,
    ).toMatch(/there are 4/);
    expect(alignItems(claims, []).problem).toMatch(/there are none/);
    // the same claim twice is two claims
    expect(alignItems(['a b', 'a b'], [{ text: 'A b' }, { text: 'a  b' }])).toMatchObject({ index: [0, 1], by: 'text' });
  });

  const ctx = (): CheckContext => ({
    testType: 'rag',
    body: '',
    text: claims.join(' '),
    question: 'What about the clinic?',
    contexts: [{ id: 'doc-1', text: 'The clinic opens at 8am. Dogs are welcome.' }],
  });
  const item = (text: string, verdict: boolean) => ({ text, verdict, reason: verdict ? '[doc-1]' : 'not in the documents' });

  it('a reordered answer gives every claim its own verdict', async () => {
    const reordered = { reasoning: 'checked', items: [item(claims[2]!, true), item(claims[1]!, false), item(claims[0]!, true)] };
    const { h, host } = setup([{ match: 'faithfulness-claims-v1', response: JSON.stringify(reordered) }]);
    try {
      const c = ctx();
      const p = await answerVsContexts(envOf({ type: 'faithfulness' }, c, host, 0.5, 'higher', 'faithfulness'), 'all', claims, c.contexts as Array<{ id: string; text: string }>);
      // by position this would be [true, false, true] too; a judge that puts the unsupported claim first shows the difference
      expect(p.flags).toEqual([true, false, true]);
      expect(h.rec.requests.length).toBe(1);
    } finally {
      h.cleanup();
    }
    const moved = { reasoning: 'checked', items: [item(claims[1]!, false), item(claims[0]!, true), item(claims[2]!, true)] };
    const second = setup([{ match: 'faithfulness-claims-v1', response: JSON.stringify(moved) }]);
    try {
      const c = ctx();
      const p = await answerVsContexts(envOf({ type: 'faithfulness' }, c, second.host, 0.5, 'higher', 'faithfulness'), 'all', claims, c.contexts as Array<{ id: string; text: string }>);
      // "Parking is free." is the unsupported one, wherever the judge put it
      expect(p.flags).toEqual([true, false, true]);
    } finally {
      second.h.cleanup();
    }
  });

  it('a verdict list that cannot be matched is sent back to the judge, and the corrected one is used', async () => {
    const merged = { reasoning: 'checked', items: [item('The clinic opens at 8am and parking is free.', false), item('Dogs.', true)] };
    const right = { reasoning: 'checked', items: [item(claims[0]!, true), item(claims[1]!, false), item(claims[2]!, true)] };
    const { h, host } = setup([{ match: 'faithfulness-claims-v1|That answer has problems', responses: [JSON.stringify(merged), JSON.stringify(right)] }]);
    try {
      const c = ctx();
      const p = await answerVsContexts(envOf({ type: 'faithfulness' }, c, host, 0.5, 'higher', 'faithfulness'), 'all', claims, c.contexts as Array<{ id: string; text: string }>);
      expect(p.flags).toEqual([true, false, true]);
      // the first answer and its correction
      expect(h.rec.requests.length).toBe(2);
      expect(h.rec.requests[1]!.messages.map((m) => m.content).join('\n')).toMatch(/exactly one item for each of the 3 given/);
    } finally {
      h.cleanup();
    }
  });

  it('a judge that keeps merging claims gives no score (and nothing is cached for the next run)', async () => {
    const merged = { reasoning: 'checked', items: [item('The clinic opens at 8am and parking is free.', true), item('Dogs.', true)] };
    const { h, host } = setup([{ match: 'faithfulness-claims-v1|That answer has problems', response: JSON.stringify(merged) }]);
    try {
      const c = ctx();
      const env = envOf({ type: 'faithfulness' }, c, host, 0.5, 'higher', 'faithfulness');
      await expect(answerVsContexts(env, 'all', claims, c.contexts as Array<{ id: string; text: string }>)).rejects.toThrow(
        /did not answer in the verdict format: .*exactly one item for each of the 3/,
      );
      const sent = h.rec.requests.length;
      expect(sent).toBe(3);
      // a second sample object (no pass memory): the judge is asked again, the bad verdict was not kept
      const again = ctx();
      await expect(answerVsContexts(envOf({ type: 'faithfulness' }, again, host, 0.5, 'higher', 'faithfulness'), 'all', claims, again.contexts as Array<{ id: string; text: string }>)).rejects.toThrow(
        /verdict format/,
      );
      expect(h.rec.requests.length).toBeGreaterThan(sent);
    } finally {
      h.cleanup();
    }
  });
});
