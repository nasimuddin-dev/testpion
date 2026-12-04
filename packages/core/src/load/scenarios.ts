/**
 * Several scenarios in one load test. A scenario is what it always was, a flow (FlowLoadScenario); this puts several
 * behind one, so the engine, the plan, the stop rules and the results stay the ones of a single flow:
 *
 *  - together (default): every virtual user belongs to one scenario for the whole test, the users shared out by weight
 *    (70 / 30: seven users in ten browse, three buy). The share holds while the plan ramps, and across generators,
 *    because a user's scenario depends on its number only.
 *  - sequence: the scenarios run one after the other, each for its weight's share of the test's time, with all the users.
 *
 * The step rows are named `scenario / step`; each run says which scenario it was, so the results have a row per scenario.
 */
import { ApsError } from '../errors.js';
import type { FlowLoadScenario } from './flow-load.js';

export type ScenarioOrder = 'together' | 'sequence';

export interface LoadScenarioRef {
  /** The flow file (in tests/). */
  file: string;
  /** Its name in the results (default: the file's name without folder and extension). */
  name?: string;
  /** Its share of the users (together) or of the time (sequence); default 1. */
  weight?: number;
}

export const MAX_SCENARIOS = 20;

/** `browse=rest/browse.yaml:70`, `rest/checkout.yaml:30`, `rest/a.yaml`: name, file and weight of a scenario. */
export function parseScenario(text: string): LoadScenarioRef {
  const m = /^(?:([^=]+)=)?(.+?)(?::(\d+(?:\.\d+)?)%?)?$/.exec(text.trim());
  if (!m?.[2]?.trim()) throw new ApsError('ValidationError', `A scenario is "file", "file:weight" or "name=file:weight": ${text}`);
  return { file: m[2].trim(), ...(m[1]?.trim() ? { name: m[1].trim() } : {}), ...(m[3] ? { weight: Number(m[3]) } : {}) };
}

/** The scenarios with their names (unique) and weights (positive), or the reason they cannot run. */
export function checkScenarios(list: LoadScenarioRef[]): Array<Required<LoadScenarioRef>> {
  if (list.length < 2) throw new ApsError('ConfigurationError', 'Several scenarios need at least two flow files (one flow is the test file itself)');
  if (list.length > MAX_SCENARIOS) throw new ApsError('ConfigurationError', `A load test has at most ${MAX_SCENARIOS} scenarios`);
  const seen = new Set<string>();
  return list.map((s) => {
    const weight = s.weight ?? 1;
    if (!Number.isFinite(weight) || weight <= 0) throw new ApsError('ValidationError', `The weight of scenario ${s.file} must be above zero`);
    const base = s.name?.trim() || s.file.replace(/^.*[\\/]/, '').replace(/\.(ya?ml|json)$/i, '');
    let name = base;
    for (let n = 2; seen.has(name); n++) name = `${base} ${n}`;
    seen.add(name);
    return { file: s.file, name, weight };
  });
}

/**
 * Which scenario each user has: smooth weighted round-robin, so any first N users are as near the weights as N allows
 * (weights 3 and 1: a b a a, a b a a …) and user `n` always gets the same one.
 */
export function scenarioOfUser(weights: number[]): (user: number) => number {
  const total = weights.reduce((a, b) => a + b, 0);
  const current = weights.map(() => 0);
  const picked: number[] = [];
  return (user) => {
    while (picked.length <= user) {
      let best = 0;
      for (let i = 0; i < weights.length; i++) {
        current[i]! += weights[i]!;
        if (current[i]! > current[best]!) best = i;
      }
      current[best]! -= total;
      picked.push(best);
    }
    return picked[user]!;
  };
}

/** Several scenarios as one (see the top of the file). */
export function combineScenarios(parts: Array<{ name: string; weight: number; scenario: FlowLoadScenario }>, order: ScenarioOrder = 'together'): FlowLoadScenario {
  const total = parts.reduce((a, p) => a + p.weight, 0);
  const of = scenarioOfUser(parts.map((p) => p.weight));
  // sequence: where each scenario's time ends, as a part of the whole test
  let sum = 0;
  const ends = parts.map((p) => (sum += p.weight) / total);
  let startedAt: number | undefined;
  let totalMs = 0;
  const now = (): number => {
    if (startedAt === undefined || !totalMs) return 0;
    const at = (performance.now() - startedAt) / totalMs;
    const i = ends.findIndex((e) => at < e);
    return i < 0 ? parts.length - 1 : i;
  };
  const label = (i: number, step: string) => `${parts[i]!.name} / ${step}`;
  return {
    steps: parts.flatMap((p, i) => p.scenario.steps.map((s) => label(i, s))),
    transactions: parts.flatMap((p, i) => (p.scenario.transactions ?? []).map((t) => ({ name: label(i, t.name), steps: t.steps.map((s) => label(i, s)) }))),
    urls: [...new Set(parts.flatMap((p) => p.scenario.urls))],
    scenarios: parts.map((p) => ({ name: p.name, share: p.weight / total })),
    order,
    begin: (totalSec) => {
      startedAt = performance.now();
      totalMs = totalSec * 1000;
      for (const p of parts) p.scenario.begin?.(totalSec);
    },
    iterate: async (vu, signal, row) => {
      const i = order === 'sequence' ? now() : of(vu);
      // sequence: a user's variables, cookies and once-steps are its own in each scenario
      const r = await parts[i]!.scenario.iterate(vu, signal, { ...row, $scenario: parts[i]!.name });
      return { ...r, scenario: i, steps: r.steps.map((s) => ({ ...s, name: label(i, s.name) })) };
    },
  };
}
