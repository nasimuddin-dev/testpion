/** What an earlier run's results say about its state: the variables, responses and branches a run that goes on from it starts with. */
import type { TestResult } from '../model/types.js';
import type { StepResponse } from './flow-blocks.js';
import { isPartialValue, type RunSeed } from './debug-hooks.js';

/** In-memory data of a recent run (the app keeps the last few): each step's variables and response as they were, unredacted. */
export type RunMemory = (runId: string) => Map<string, { vars?: Record<string, unknown>; response?: StepResponse }> | undefined;

/** A step's response as an earlier run recorded it: the status, and the output (JSON when it parses). */
export function responseOfResult(r: TestResult): StepResponse | undefined {
  const status = (r.metadata as { status?: unknown } | undefined)?.status;
  if (typeof status !== 'number' && r.output === undefined) return undefined;
  let body: unknown = r.output;
  try {
    body = r.output !== undefined ? JSON.parse(r.output) : undefined;
  } catch {
    /* text */
  }
  return { ...(typeof status === 'number' ? { status } : {}), body, text: r.output };
}

/** Collects a seed from results given one after the other, in the order they were recorded. */
export class SeedCollector {
  readonly vars: Record<string, unknown> = {};
  readonly conditions: Record<string, boolean> = {};
  readonly branchSkipped: string[] = [];
  private responses = new Map<string, StepResponse>(); // bounded: `keep`, the latest
  /** Variables whose value was not recorded in full (a secret, or cut): the environment has to give them. */
  private missing = new Set<string>(); // bounded: the names a result records are capped (MAX_RECORDED_VARIABLES)

  constructor(private keep = Infinity) {}

  add(r: TestResult, kept?: { vars?: Record<string, unknown>; response?: StepResponse }): void {
    for (const [k, v] of Object.entries(kept?.vars ?? r.variables ?? {})) {
      if (isPartialValue(v)) this.missing.add(k);
      else {
        this.vars[k] = v;
        this.missing.delete(k);
      }
    }
    const resp = kept?.response ?? responseOfResult(r);
    if (resp) {
      this.responses.delete(r.id);
      this.responses.set(r.id, resp);
      if (this.responses.size > this.keep) this.responses.delete(this.responses.keys().next().value!);
    }
    if (r.type === 'condition' && r.status === 'passed' && typeof r.metadata?.condition === 'boolean') this.conditions[r.id] = r.metadata.condition;
    if (r.status === 'skipped' && /branch|^if: .* is false$/.test(String(r.metadata?.reason ?? ''))) this.branchSkipped.push(r.id);
  }

  /** Variables whose last value was not recorded, so the seed does not have it. */
  get lost(): string[] {
    return [...this.missing].filter((k) => !(k in this.vars));
  }

  seed(): RunSeed {
    return { vars: this.vars, responses: Object.fromEntries(this.responses), conditions: this.conditions, branchSkipped: this.branchSkipped };
  }
}
