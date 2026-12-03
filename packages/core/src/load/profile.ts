import { ApsError } from '../errors.js';

/**
 * The shape of a load test over time (planning/jmeter-gap-backlog.md, JM-101 to JM-104): a list of stages instead of
 * one ramp up, one plateau and one ramp down, and two ways to read a stage's number.
 *
 * - `users` (closed model): the number is how many virtual users are active. Each sends again as soon as it has its
 *   answer, so a slow server is asked less: the load follows the server.
 * - `arrivals` (open model): the number is how many iterations START each second, whatever the server does. A slow
 *   server does not slow the arrivals down, which is how real traffic behaves; iterations that find no free user are
 *   counted as dropped instead of silently lowering the load.
 */
export type LoadModel = 'users' | 'arrivals';

export interface LoadStage {
  durationSec: number;
  /** Users (or arrivals per second) at the end of the stage. */
  target: number;
  /** `ramp` (default): move there in a straight line over the stage. `step`: be there from the stage's first moment. */
  mode?: 'ramp' | 'step';
}

export interface LoadProfile {
  stages: LoadStage[];
  totalSec: number;
  /** The highest target of any stage. */
  peak: number;
  /** The target `sec` seconds into the test (a fraction: the caller rounds as its model needs). */
  at(sec: number): number;
}

const MAX_STAGES = 200;

/** A profile from stages: the test starts at 0 and moves through them in order. */
export function loadProfile(stages: LoadStage[]): LoadProfile {
  if (!stages.length) throw new ApsError('ConfigurationError', 'A load test needs at least one stage');
  if (stages.length > MAX_STAGES) throw new ApsError('ConfigurationError', `A load test has at most ${MAX_STAGES} stages (it has ${stages.length})`);
  for (const [i, s] of stages.entries()) {
    if (!Number.isFinite(s.durationSec) || s.durationSec <= 0) throw new ApsError('ConfigurationError', `Stage ${i + 1}: its duration must be more than 0 seconds`);
    if (!Number.isFinite(s.target) || s.target < 0) throw new ApsError('ConfigurationError', `Stage ${i + 1}: its target must be 0 or more`);
  }
  const ends: number[] = [];
  let total = 0;
  for (const s of stages) ends.push((total += s.durationSec));
  const peak = Math.max(...stages.map((s) => s.target));
  if (peak <= 0) throw new ApsError('ConfigurationError', 'Every stage has a target of 0: the test would send nothing');
  return {
    stages,
    totalSec: total,
    peak,
    at(sec) {
      if (sec <= 0) return stages[0]!.mode === 'step' ? stages[0]!.target : 0;
      if (sec >= total) return stages[stages.length - 1]!.target;
      let i = 0;
      while (ends[i]! <= sec) i++;
      const s = stages[i]!;
      if (s.mode === 'step') return s.target;
      const from = i ? stages[i - 1]!.target : 0;
      const begin = i ? ends[i - 1]! : 0;
      return from + ((s.target - from) * (sec - begin)) / s.durationSec;
    },
  };
}

/** The stages of the classic settings: ramp up, hold, ramp down (the hold is what is left of the duration, at least a moment). */
export function classicStages(users: number, durationSec: number, rampUpSec = 0, rampDownSec = 0): LoadStage[] {
  const up = Math.max(0, Math.min(rampUpSec, durationSec));
  const down = Math.max(0, Math.min(rampDownSec, durationSec - up));
  const hold = durationSec - up - down;
  return [...(up > 0 ? [{ durationSec: up, target: users }] : []), ...(hold > 0 ? [{ durationSec: hold, target: users, mode: (up > 0 ? 'ramp' : 'step') as 'ramp' | 'step' }] : []), ...(down > 0 ? [{ durationSec: down, target: 0 }] : [])];
}

const DURATION = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/;
/** "30", "30s", "2m", "1h", "500ms" as seconds. */
export function parseDurationSec(text: string): number {
  const m = DURATION.exec(text.trim());
  if (!m) throw new ApsError('ValidationError', `"${text}" is not a duration`, { suggestions: ['Write seconds or a unit: 30, 30s, 2m, 1h.'] });
  return Number(m[1]) * ({ ms: 0.001, s: 1, m: 60, h: 3600 }[m[2] ?? 's'] ?? 1);
}

/**
 * Stages as text: `duration:target` separated by commas, a `!` after the target for a step.
 * "30s:50, 2m:50, 10s:0" ramps to 50 in 30 s, holds 2 minutes, ramps down in 10 s; "1m:10!, 1m:20!, 1m:30!" is three steps.
 */
export function parseStages(text: string): LoadStage[] {
  const parts = text.split(/[,\n]/).map((p) => p.trim()).filter(Boolean);
  if (!parts.length) throw new ApsError('ValidationError', 'No stages given', { suggestions: ['Write duration:target pairs, for example 30s:50, 2m:50, 10s:0.'] });
  return parts.map((p) => {
    const m = /^([^:]+):\s*(\d+(?:\.\d+)?)\s*(!)?$/.exec(p);
    if (!m) throw new ApsError('ValidationError', `"${p}" is not a stage`, { suggestions: ['A stage is duration:target, for example 30s:50 (ramp to 50 over 30 seconds) or 1m:20! (20 at once, for a minute).'] });
    return { durationSec: parseDurationSec(m[1]!), target: Number(m[2]), ...(m[3] ? { mode: 'step' as const } : {}) };
  });
}

const secText = (s: number) => (s >= 3600 && s % 3600 === 0 ? `${s / 3600}h` : s >= 60 && s % 60 === 0 ? `${s / 60}m` : `${Number(s.toFixed(3))}s`);
/** The text parseStages reads back. */
export function formatStages(stages: LoadStage[]): string {
  return stages.map((s) => `${secText(s.durationSec)}:${s.target}${s.mode === 'step' ? '!' : ''}`).join(', ');
}

export type StagePreset = 'ramp' | 'steps' | 'spike' | 'soak' | 'stress';
/** Ready shapes for a peak and a total duration (the Load view's presets, `--shape` in the CLI). */
export function presetStages(preset: StagePreset, peak: number, durationSec: number): LoadStage[] {
  const d = Math.max(1, durationSec);
  // whole seconds per stage; the longest stage takes what the rounding left, so the plan lasts what was asked
  const stages = presetParts(preset, peak, d);
  const rest = d - stages.reduce((sum, st) => sum + st.durationSec, 0);
  const longest = stages.reduce((m, st) => (st.durationSec > m.durationSec ? st : m));
  if (rest && longest.durationSec + rest >= 1) longest.durationSec += rest;
  return stages;
}

function presetParts(preset: StagePreset, peak: number, d: number): LoadStage[] {
  const n = (x: number) => Math.max(1, Math.round(x));
  const sec = (f: number) => Math.max(1, Math.round(d * f));
  switch (preset) {
    case 'ramp':
      return [{ durationSec: sec(0.2), target: peak }, { durationSec: sec(0.7), target: peak }, { durationSec: sec(0.1), target: 0 }];
    case 'steps': {
      // five equal steps up, then down
      const each = Math.max(1, Math.round((d * 0.9) / 5));
      return [...[1, 2, 3, 4, 5].map((k) => ({ durationSec: each, target: n((peak * k) / 5), mode: 'step' as const })), { durationSec: sec(0.1), target: 0 }];
    }
    case 'spike':
      return [{ durationSec: sec(0.3), target: n(peak * 0.1), mode: 'step' }, { durationSec: sec(0.05), target: peak }, { durationSec: sec(0.25), target: peak }, { durationSec: sec(0.05), target: n(peak * 0.1) }, { durationSec: sec(0.35), target: n(peak * 0.1) }];
    case 'soak':
      return [{ durationSec: sec(0.05), target: peak }, { durationSec: sec(0.9), target: peak }, { durationSec: sec(0.05), target: 0 }];
    case 'stress':
      // keeps climbing past the expected peak to find where the server gives way
      return [{ durationSec: sec(0.2), target: peak }, { durationSec: sec(0.2), target: n(peak * 1.5) }, { durationSec: sec(0.2), target: peak * 2 }, { durationSec: sec(0.2), target: n(peak * 3) }, { durationSec: sec(0.2), target: 0 }];
  }
}

/** A pause between iterations (JM-104): always the same, or drawn anew each time. */
export type ThinkTime =
  | number
  /** Evenly between ms - spreadMs and ms + spreadMs. */
  | { kind: 'uniform'; ms: number; spreadMs: number }
  /** Around ms with standard deviation spreadMs (never below 0). */
  | { kind: 'gaussian'; ms: number; spreadMs: number }
  /** Exponential with mean ms: users that act independently of each other (a Poisson process). */
  | { kind: 'poisson'; ms: number };

/** "500", "500±200" or "500+-200" (uniform), "uniform:300-700", "gaussian:500/100", "poisson:500"; undefined for none. */
export function parseThinkTime(text: string | number | undefined): ThinkTime | undefined {
  if (text === undefined || text === '' || text === 0 || text === '0') return undefined;
  if (typeof text === 'number') return text > 0 ? text : undefined;
  const t = text.trim().toLowerCase();
  let m: RegExpExecArray | null;
  if ((m = /^(\d+(?:\.\d+)?)$/.exec(t))) return Number(m[1]) || undefined;
  if ((m = /^(\d+(?:\.\d+)?)\s*(?:±|\+-|\+\/-)\s*(\d+(?:\.\d+)?)$/.exec(t))) return { kind: 'uniform', ms: Number(m[1]), spreadMs: Number(m[2]) };
  if ((m = /^uniform:(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)$/.exec(t))) return { kind: 'uniform', ms: (Number(m[1]) + Number(m[2])) / 2, spreadMs: Math.abs(Number(m[2]) - Number(m[1])) / 2 };
  if ((m = /^gaussian:(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/.exec(t))) return { kind: 'gaussian', ms: Number(m[1]), spreadMs: Number(m[2]) };
  if ((m = /^poisson:(\d+(?:\.\d+)?)$/.exec(t))) return { kind: 'poisson', ms: Number(m[1]) };
  throw new ApsError('ValidationError', `"${text}" is not a think time`, { suggestions: ['Milliseconds: 500 (fixed), 500±200 or uniform:300-700, gaussian:500/100 (mean/deviation), poisson:500 (mean).'] });
}

/** The next pause in ms for a think time (0 for none). `random`: 0 ≤ x < 1. */
export function thinkSampler(think: ThinkTime | undefined, random: () => number = Math.random): () => number {
  if (think === undefined) return () => 0;
  if (typeof think === 'number') return () => think;
  switch (think.kind) {
    case 'uniform':
      return () => Math.max(0, think.ms - think.spreadMs + random() * 2 * think.spreadMs);
    case 'gaussian':
      // Box-Muller
      return () => Math.max(0, think.ms + think.spreadMs * Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random()));
    case 'poisson':
      return () => -think.ms * Math.log(1 - random());
  }
}

/** What a virtual user does when an iteration fails (JM-106). */
export type OnError = 'continue' | 'nextIteration' | 'stopUser' | 'stopTest';
export const ON_ERROR: readonly OnError[] = ['continue', 'nextIteration', 'stopUser', 'stopTest'];

/**
 * A load plan as people and agents give it (the Load view's fields, `testpion load` options, the `plan` of the
 * load_test MCP tool): text and loose numbers, read into the engine's settings in one place so the three say the same.
 */
export interface LoadPlanInput {
  /** "30s:50, 2m:50, 10s:0" (see parseStages), or the stages themselves. */
  stages?: string | LoadStage[];
  /** A preset instead of stages: ramp, steps, spike, soak or stress, for `users` at the peak over `durationSec`. */
  shape?: string;
  model?: string;
  users?: number;
  durationSec?: number;
  /** With neither stages nor a shape: the classic ramp up, hold, ramp down. */
  rampUpSec?: number;
  rampDownSec?: number;
  maxUsers?: number | string;
  /** The most requests a second: a number (50), or a schedule like stages ("30s:10, 2m:100, 1m:100"). */
  rate?: string | number;
  think?: string | number;
  pacingMs?: number | string;
  iterationsPerUser?: number | string;
  maxIterations?: number | string;
  startDelaySec?: number | string;
  onError?: string;
  abortOn?: string[];
  abortGraceSec?: number | string;
}

export interface LoadPlanConfig {
  stages?: LoadStage[];
  requestsPerSecond?: number;
  /** The most requests a second over time (the last rate stays to the end of the test). */
  rateStages?: LoadStage[];
  model?: LoadModel;
  maxUsers?: number;
  think?: ThinkTime;
  pacingMs?: number;
  iterationsPerUser?: number;
  maxIterations?: number;
  startDelaySec?: number;
  onError?: OnError;
  abortOn?: string[];
  abortGraceSec?: number;
}

const PRESETS: readonly StagePreset[] = ['ramp', 'steps', 'spike', 'soak', 'stress'];
const positive = (v: number | string | undefined, what: string): number | undefined => {
  if (v === undefined || v === '' || v === null) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new ApsError('ValidationError', `${what}: "${String(v)}" is not a number of 0 or more`);
  return n || undefined;
};

/** The engine's settings for a plan; only what was given is set, so it merges over the classic settings. */
export function loadPlan(p: LoadPlanInput): LoadPlanConfig {
  const out: LoadPlanConfig = {};
  const model = (p.model ?? '').trim().toLowerCase();
  if (model && model !== 'users' && model !== 'arrivals') throw new ApsError('ValidationError', `"${p.model}" is not a load model`, { suggestions: ['users: the number is active virtual users. arrivals: iterations started per second, whatever the server does.'] });
  const shape = (p.shape ?? '').trim().toLowerCase();
  if (typeof p.stages === 'string' ? p.stages.trim() : p.stages?.length) out.stages = typeof p.stages === 'string' ? parseStages(p.stages) : p.stages;
  else if (shape && shape !== 'classic') {
    if (!PRESETS.includes(shape as StagePreset)) throw new ApsError('ValidationError', `"${p.shape}" is not a shape`, { suggestions: [`Shapes: ${PRESETS.join(', ')}; or give stages such as 30s:50, 2m:50, 10s:0.`] });
    out.stages = presetStages(shape as StagePreset, Math.max(1, p.users ?? 1), Math.max(1, p.durationSec ?? 1));
  }
  if (out.stages) loadProfile(out.stages);
  if (model === 'arrivals') {
    // a rate and a duration alone: that rate for that long (with the classic ramps)
    if (!out.stages && p.users && p.durationSec) out.stages = classicStages(p.users, p.durationSec, p.rampUpSec, p.rampDownSec);
    if (!out.stages) throw new ApsError('ValidationError', 'The arrivals model needs stages: how many iterations start each second, and for how long', { suggestions: ['For example 30s:20, 2m:20 (ramp to 20 a second in 30 s, hold two minutes).'] });
    out.model = 'arrivals';
    out.maxUsers = positive(p.maxUsers, 'Most users at once');
  }
  const rate = typeof p.rate === 'number' ? String(p.rate) : (p.rate ?? '').trim();
  if (rate) {
    if (/^\d+(\.\d+)?$/.test(rate)) out.requestsPerSecond = Number(rate) || undefined;
    else {
      try {
        out.rateStages = parseStages(rate);
        loadProfile(out.rateStages);
      } catch (e) {
        throw new ApsError('ValidationError', `The request rate "${rate}" is not a number or a schedule: ${(e as Error).message}`, { suggestions: ['A number is the most requests a second (50). A schedule is duration:rate pairs: 30s:10, 2m:100, 1m:100 (ramp to 10 a second, then to 100, hold).'] });
      }
    }
  }
  out.think = parseThinkTime(p.think);
  out.pacingMs = positive(p.pacingMs, 'Pacing');
  out.iterationsPerUser = positive(p.iterationsPerUser, 'Iterations per user');
  out.maxIterations = positive(p.maxIterations, 'Iterations in all');
  out.startDelaySec = positive(p.startDelaySec, 'Start delay');
  const onError = (p.onError ?? '').trim();
  if (onError && onError !== 'continue') {
    const known = ON_ERROR.find((k) => k.toLowerCase() === onError.toLowerCase().replace(/[-_ ]/g, ''));
    if (!known) throw new ApsError('ValidationError', `"${p.onError}" is not something to do on an error`, { suggestions: ['continue, nextIteration (skip the rest of the sequence), stopUser or stopTest.'] });
    out.onError = known;
  }
  if (p.abortOn?.length) {
    out.abortOn = p.abortOn;
    out.abortGraceSec = positive(p.abortGraceSec, 'Grace before a lost rule stops the test');
  }
  for (const k of Object.keys(out) as Array<keyof LoadPlanConfig>) if (out[k] === undefined) delete out[k];
  return out;
}

/** What a plan will do, for a chart before it runs: its length, its peak, and the target at each of `points` moments. */
export function previewPlan(stages: LoadStage[], points = 120): { totalSec: number; peak: number; series: Array<{ t: number; target: number }> } {
  const p = loadProfile(stages);
  const n = Math.max(2, Math.min(600, points));
  return { totalSec: p.totalSec, peak: p.peak, series: Array.from({ length: n + 1 }, (_, i) => ({ t: Number(((p.totalSec * i) / n).toFixed(2)), target: Number(p.at((p.totalSec * i) / n).toFixed(2)) })) };
}
