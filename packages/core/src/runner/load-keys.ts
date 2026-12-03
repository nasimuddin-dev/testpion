/**
 * A step's `load:` key: what the step does when its flow is the scenario of a load test (pure: no runner, no I/O).
 * In an ordinary run of the flow every step runs as written; under load each virtual user runs the flow again and
 * again, and these say which steps a run has:
 *
 *   load: { once: true }                  the user's first run only (log in); what it extracts stays for the later runs
 *   load: { share: 30% }                  in 30 % of the runs
 *   load: { oneOf: browse, weight: 3 }    of the steps naming the group, one a run, chosen at random by weight
 *   load: { inTurn: pages }               of the steps naming the group, one a run, in turn (the 1st, the 2nd, …)
 *   load: { lock: payment }               one user at a time through the steps naming the lock
 *   load: { transaction: Checkout }       timed and reported with the other steps of the transaction as one row
 *
 * A step that waits (dependsOn) for a step a run leaves out by share, oneOf or inTurn is left out with it; one that
 * waits for a `once` step runs without waiting (the once step ran in the first run).
 */
import type { TestCase } from '../model/types.js';

export interface StepLoad {
  once?: true;
  /** Per cent of the runs the step is in (0–100). */
  share?: number;
  oneOf?: string;
  /** With oneOf: how often against the others of the group (default 1). */
  weight?: number;
  inTurn?: string;
  lock?: string;
  transaction?: string;
}

const KEYS = ['once', 'share', 'oneOf', 'weight', 'inTurn', 'lock', 'transaction'];
const nameOf = (v: unknown): string | undefined => ((typeof v === 'string' || typeof v === 'number') && String(v).trim() ? String(v).trim() : undefined);

/** A step's `load:`: the checked value, undefined without one, or a text saying what is wrong. */
export function loadOf(raw: Record<string, unknown>): StepLoad | string | undefined {
  const l = raw.load;
  if (l === undefined || l === null) return undefined;
  if (typeof l !== 'object' || Array.isArray(l)) return 'load: is a map of what the step does under load, e.g. load: { once: true } or load: { share: 30%, transaction: Checkout }';
  const s = l as Record<string, unknown>;
  const unknown = Object.keys(s).filter((k) => !KEYS.includes(k));
  if (unknown.length) return `load: has ${KEYS.join(', ')}, not ${unknown.join(', ')}`;
  const out: StepLoad = {};
  if (s.once !== undefined && s.once !== false && s.once !== 'false') {
    if (s.once !== true && s.once !== 'true') return `load.once is true (the user's first run only), not ${JSON.stringify(s.once)}`;
    out.once = true;
  }
  if (s.share !== undefined && s.share !== null) {
    const n = Number(String(s.share).replace(/\s*%\s*$/, ''));
    if (!Number.isFinite(n) || n < 0 || n > 100) return `load.share is the per cent of the runs the step is in (30%, 0 to 100), not ${JSON.stringify(s.share)}`;
    out.share = n;
  }
  for (const k of ['oneOf', 'inTurn', 'lock', 'transaction'] as const) {
    if (s[k] === undefined || s[k] === null) continue;
    const v = nameOf(s[k]);
    if (!v) return `load.${k} is a name (${k === 'lock' ? 'the lock the step waits for' : k === 'transaction' ? 'the transaction the step is timed in' : 'the group the step is one of'}), not ${JSON.stringify(s[k])}`;
    out[k] = v;
  }
  if (out.oneOf && out.inTurn) return 'load: a step is oneOf a group (chosen at random) or inTurn of one, not both';
  if (s.weight !== undefined && s.weight !== null) {
    const w = Number(s.weight);
    if (!out.oneOf) return 'load.weight goes with load.oneOf (how often the step is chosen against the others of its group)';
    if (!Number.isFinite(w) || w <= 0 || w > 1_000_000) return `load.weight is a number above 0, not ${JSON.stringify(s.weight)}`;
    out.weight = w;
  }
  if (out.once && (out.share !== undefined || out.oneOf || out.inTurn)) return 'load: a once step runs in the first run only: leave out share, oneOf and inTurn';
  return Object.keys(out).length ? out : undefined;
}

/** What a user remembers between its runs of a flow. */
export interface UserLoadState {
  /** The runs started. */
  runs: number;
  /** The once steps have passed (they are left out from now on). */
  onceDone?: boolean;
  /** How many times each inTurn group was run. */
  turns: Map<string, number>;
}

export const newUserLoadState = (): UserLoadState => ({ runs: 0, turns: new Map() });

/** Whether any step has a key that changes which steps a run has. */
export function hasLoadChoices(tests: TestCase[]): boolean {
  return tests.some((t) => t.load && (t.load.once || t.load.share !== undefined || t.load.oneOf || t.load.inTurn));
}

/** The steps of one run of a user (the state's turns move on). The same list when nothing is left out. */
export function iterationSteps(tests: TestCase[], state: UserLoadState, random: () => number = Math.random): TestCase[] {
  const idOf = (t: TestCase) => t.id ?? t.name;
  const gone = new Set<string>(); // once steps after the first run: left out, and nobody waits for them
  const out = new Set<string>(); // not in this run: steps that wait for them are not either
  const groups = new Map<string, { turn: boolean; steps: TestCase[] }>();
  for (const t of tests) {
    const l = t.load;
    if (!l) continue;
    if (l.once && state.onceDone) gone.add(idOf(t));
    else if (l.share !== undefined && random() * 100 >= l.share) out.add(idOf(t));
    const g = l.oneOf ?? l.inTurn;
    if (g) {
      const key = `${l.inTurn ? 'turn' : 'one'}:${g}`;
      if (!groups.has(key)) groups.set(key, { turn: !!l.inTurn, steps: [] });
      groups.get(key)!.steps.push(t);
    }
  }
  for (const [key, g] of groups) {
    let pick: TestCase;
    if (g.turn) {
      const n = state.turns.get(key) ?? 0;
      state.turns.set(key, n + 1);
      pick = g.steps[n % g.steps.length]!;
    } else {
      const total = g.steps.reduce((sum, t) => sum + (t.load?.weight ?? 1), 0);
      let at = random() * total;
      pick = g.steps[g.steps.length - 1]!;
      for (const t of g.steps) {
        at -= t.load?.weight ?? 1;
        if (at < 0) {
          pick = t;
          break;
        }
      }
    }
    for (const t of g.steps) if (t !== pick) out.add(idOf(t));
  }
  if (!gone.size && !out.size) return tests;
  // left out with what they wait for (file order is not enough: a step may wait for a later one)
  for (let changed = true; changed; ) {
    changed = false;
    for (const t of tests) {
      if (out.has(idOf(t)) || gone.has(idOf(t)) || !t.dependsOn?.some((d) => out.has(d))) continue;
      out.add(idOf(t));
      changed = true;
    }
  }
  return tests.filter((t) => !out.has(idOf(t)) && !gone.has(idOf(t))).map((t) => (t.dependsOn?.some((d) => gone.has(d)) ? { ...t, dependsOn: t.dependsOn.filter((d) => !gone.has(d)) } : t));
}

/** The transactions of a flow: each name with its steps' names, in file order. */
export function transactionsOf(tests: TestCase[]): Array<{ name: string; steps: string[] }> {
  const by = new Map<string, string[]>();
  for (const t of tests) if (t.load?.transaction) by.set(t.load.transaction, [...(by.get(t.load.transaction) ?? []), t.name]);
  return [...by].map(([name, steps]) => ({ name, steps }));
}

/** Locks by name: `lock(name)` waits for its turn and answers the release. A stopped wait throws. */
export function stepLocks(): (name: string, signal?: AbortSignal) => Promise<() => void> {
  const tails = new Map<string, Promise<void>>();
  return async (name, signal) => {
    const before = tails.get(name) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    tails.set(name, before.then(() => mine));
    await before;
    if (signal?.aborted) {
      release();
      throw signal.reason ?? new Error('stopped');
    }
    return release;
  };
}
