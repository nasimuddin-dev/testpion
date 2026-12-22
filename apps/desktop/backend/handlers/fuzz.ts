/**
 * RPC handlers: fuzzing an API from an API definition (specs/…): the requests that break one rule of the schema at a
 * time, sent to the API, with progress for the window and a way to stop. Requests resolve {{variables}} (tokens,
 * {{baseUrl}}) in the chosen environment; production environments are refused, remote hosts need the person's opt-in.
 */
import { readFileSync } from 'node:fs';
import { ApsError, fuzzCases, runFuzz, runStatefulFuzz, shortId, statefulResources, writeFuzzFindingTests, type FuzzReport, type StatefulFuzzReport } from '@testpion/core';
import type { Backend, Handlers } from '../backend.js';
import { linkedController } from '../request-context.js';

const SPEC_PATH = /^specs\/[^/\\]+\.(ya?ml|json)$/i;

const registry = new WeakMap<Backend, Map<string, AbortController>>(); // registry: each session's fuzz runs
/** This session's fuzz runs in progress, by run id (the Running list, a workspace switch). */
export const fuzzRuns = (be: Backend): Map<string, AbortController> => registry.get(be) ?? new Map();

export function fuzzHandlers(be: Backend): Handlers {
  /** This session's fuzz runs by run id: a second user (session) never stops the first one's. */
  const runs = new Map<string, AbortController>();
  registry.set(be, runs);
  return {
    'openapi.fuzz': async (p: {
      path: string;
      environment?: string;
      baseUrl?: string;
      includeDelete?: boolean;
      allowRemote?: boolean;
      operations?: string[];
      maxPerOperation?: number;
      /** Names this run for `openapi.fuzzStop { runId }`; without it, a new run replaces the session's earlier ones (the window shows one). */
      runId?: string;
    }): Promise<FuzzReport> => {
      if (!SPEC_PATH.test(p.path ?? '')) throw new ApsError('ValidationError', `Not an API definition in specs/: ${p.path ?? ''}`);
      if (p.environment && be.ws.getEnvironment(p.environment)?.isProduction)
        throw new ApsError('ConfigurationError', 'Fuzzing is not run against a production environment', { why: 'It sends invalid and data-changing requests.' });
      const text = readFileSync(be.ws.safePath(p.path), 'utf8');
      const runId = p.runId ?? shortId('fz-');
      if (!p.runId) for (const c of runs.values()) c.abort();
      runs.get(runId)?.abort();
      const ctrl = linkedController();
      runs.set(runId, ctrl);
      const ctx = be.context({ environment: p.environment });
      try {
        const envBase = ctx.vars.resolve('{{baseUrl}}');
        const baseUrl = p.baseUrl?.trim() ? ctx.vars.resolve(p.baseUrl.trim()) : envBase.includes('{{') ? undefined : envBase;
        const { cases } = fuzzCases(text, { baseUrl, includeDelete: p.includeDelete, operations: p.operations?.length ? p.operations : undefined, maxPerOperation: p.maxPerOperation });
        if (!cases.length) throw new ApsError('ValidationError', 'No operations to fuzz (DELETE is left out unless you include it)');
        be.host.emit('fuzz.progress', { done: 0, total: cases.length });
        const report = await runFuzz(text, cases, {
          resolve: (r) => ctx.vars.resolveDeep(r),
          allowRemote: p.allowRemote,
          signal: ctrl.signal,
          onResult: (_r, done) => be.host.emit('fuzz.progress', { done, total: cases.length }),
        });
        // what the window shows and keeps: response bodies redacted like everything else
        return { ...report, baseUrl, results: report.results.map((r) => ({ ...r, bodyPreview: r.bodyPreview ? ctx.redactor.redactString(r.bodyPreview) : undefined })) } as FuzzReport;
      } finally {
        if (runs.get(runId) === ctrl) runs.delete(runId);
        await ctx.dispose();
      }
    },
    /**
     * Sequences per resource (create, read, change, delete, use after the delete): what one request at a time cannot
     * find. Every sequence works on a resource it created itself. The same refusals as `openapi.fuzz`.
     */
    'openapi.fuzzStateful': async (p: { path: string; environment?: string; baseUrl?: string; allowRemote?: boolean; operations?: string[]; runId?: string }): Promise<StatefulFuzzReport & { baseUrl?: string }> => {
      if (!SPEC_PATH.test(p.path ?? '')) throw new ApsError('ValidationError', `Not an API definition in specs/: ${p.path ?? ''}`);
      if (p.environment && be.ws.getEnvironment(p.environment)?.isProduction)
        throw new ApsError('ConfigurationError', 'Fuzzing is not run against a production environment', { why: 'It creates, changes and deletes data.' });
      const text = readFileSync(be.ws.safePath(p.path), 'utf8');
      const runId = p.runId ?? shortId('fz-');
      if (!p.runId) for (const c of runs.values()) c.abort();
      runs.get(runId)?.abort();
      const ctrl = linkedController();
      runs.set(runId, ctrl);
      const ctx = be.context({ environment: p.environment });
      try {
        const envBase = ctx.vars.resolve('{{baseUrl}}');
        const baseUrl = p.baseUrl?.trim() ? ctx.vars.resolve(p.baseUrl.trim()) : envBase.includes('{{') ? undefined : envBase;
        const operations = p.operations?.length ? p.operations : undefined;
        // (at most eight requests per resource: the bar moves by what was sent)
        const total = statefulResources(text, { operations }).length * 8;
        let done = 0;
        be.host.emit('fuzz.progress', { done: 0, total });
        const report = await runStatefulFuzz(text, {
          baseUrl,
          operations,
          resolve: (r) => ctx.vars.resolveDeep(r),
          allowRemote: p.allowRemote,
          signal: ctrl.signal,
          onStep: () => be.host.emit('fuzz.progress', { done: ++done, total }),
        });
        return {
          ...report,
          baseUrl,
          sequences: report.sequences.map((s) => ({ ...s, steps: s.steps.map((st) => ({ ...st, ...(st.bodyPreview ? { bodyPreview: ctx.redactor.redactString(st.bodyPreview) } : {}) })) })),
        };
      } finally {
        if (runs.get(runId) === ctrl) runs.delete(runId);
        await ctx.dispose();
      }
    },
    /** A run's server errors and accepted invalid inputs as regression tests (tests/<api>/fuzz-findings.yaml). */
    'openapi.fuzzSaveTests': ({ path, report, baseUrl }: { path: string; report: FuzzReport; baseUrl?: string }) => {
      if (!SPEC_PATH.test(path ?? '')) throw new ApsError('ValidationError', `Not an API definition in specs/: ${path ?? ''}`);
      const out = writeFuzzFindingTests(be.ws, path, report, { baseUrl });
      if (!out) throw new ApsError('ValidationError', 'No server errors or accepted invalid inputs to save as tests');
      return out; // its data.changed names the file (own-writes.ts)
    },
    'openapi.fuzzStop': (p?: { runId?: string }) => {
      if (p?.runId) runs.get(p.runId)?.abort();
      else for (const c of runs.values()) c.abort();
      return true;
    },
  };
}
