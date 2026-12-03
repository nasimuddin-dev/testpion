/**
 * Set-up and tear-down of a load test: a flow file that runs once before the load and one that runs once after it,
 * for every kind of target. What the set-up leaves in the variables (a token, the id of what it created) reaches the
 * test: requests and collections are resolved with it, every run of a flow starts from it, and the tear-down has it.
 *
 * A set-up that does not pass stops the test before a request is sent. The tear-down runs whatever happened to the
 * test (finished, stopped, failed), and its own failure is reported, never thrown.
 */
import { ApsError, normalizeError } from '../errors.js';
import type { ExecServices } from '../runner/execute.js';
import { runFlowOnce } from '../runner/flow-data-run.js';
import type { VariableScope } from '../vars/variables.js';
import { flowLoadFile } from './flow-load.js';

export interface LoadHookResult {
  file: string;
  passed: boolean;
  durationMs: number;
  steps: number;
  /** The first step that failed, and why. */
  failedStep?: string;
  error?: string;
}

/** The variables a hook left (never shown): given to the scopes the test and the tear-down use. */
export type LoadHookVars = Record<string, unknown>;

export function applyLoadHookVars(vars: LoadHookVars | undefined, scope: VariableScope): void {
  for (const [k, v] of Object.entries(vars ?? {})) scope.set(k, v, 'runtime');
}

async function runHook(what: string, o: { file: string; testsDir: string; services: ExecServices; signal?: AbortSignal }): Promise<{ result: LoadHookResult; vars: LoadHookVars }> {
  const file = flowLoadFile(o.file, o.testsDir);
  const r = await runFlowOnce({ file, services: o.services, keepRuntime: true, signal: o.signal, name: `load ${what}` });
  const failed = r.failedStep ? r.steps.find((s) => s.id === r.failedStep)?.name : undefined;
  return {
    result: { file: o.file, passed: r.status === 'passed', durationMs: r.durationMs, steps: r.steps.length, ...(failed ? { failedStep: failed } : {}), ...(r.error ? { error: r.error } : {}) },
    vars: r.runtime ?? {},
  };
}

/** Run the set-up flow: its variables are set on the services' scope and answered. Throws when it does not pass. */
export async function runLoadSetup(o: { file: string; testsDir: string; services: ExecServices; signal?: AbortSignal }): Promise<{ result: LoadHookResult; vars: LoadHookVars }> {
  const r = await runHook('set-up', o);
  if (!r.result.passed)
    throw new ApsError('ConfigurationError', `The set-up flow ${o.file} did not pass${r.result.failedStep ? ` at "${r.result.failedStep}"` : ''}${r.result.error ? `: ${r.result.error}` : ''}`, {
      why: 'A load test starts only after its set-up has passed: no request of the test was sent.',
      suggestions: ['Run the flow by itself (Tests) to see the failing step.', 'Check the environment the load test uses.'],
    });
  applyLoadHookVars(r.vars, o.services.vars);
  return r;
}

/** Run the tear-down flow (with the set-up's variables already on the scope). Never throws: a failure is in the result. */
export async function runLoadTeardown(o: { file: string; testsDir: string; services: ExecServices; signal?: AbortSignal }): Promise<LoadHookResult> {
  try {
    return (await runHook('tear-down', o)).result;
  } catch (e) {
    return { file: o.file, passed: false, durationMs: 0, steps: 0, error: normalizeError(e).message };
  }
}
