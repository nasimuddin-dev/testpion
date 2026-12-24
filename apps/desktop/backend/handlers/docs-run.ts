/** RPC handlers: the runnable blocks of a Markdown page (core runner/doc-blocks.ts): what they are, and running one or all of them in place. */
import { ApsError, docBlocks, docTests, normalizeError, normalizeTest, runTests, shortId, type DocBlock, type StepResponse, type TestCase, type TestResult } from '@testpion/core';
import type { Backend, Handlers } from '../backend.js';

/** The variables of the pages run here, so a block can use what one run before it gave: in memory only, the newest few. */
interface Session {
  vars: Record<string, unknown>;
  done: Set<string>;
}
const KEEP_SESSIONS = 20;
const SHOWN_BODY = 200_000;

export function docsRunHandlers(be: Backend): Handlers {
  const sessions = new Map<string, Session>();
  const read = (markdown: string): { blocks: DocBlock[]; tests: Array<TestCase & { line: number }> } => {
    const blocks = docBlocks(markdown);
    return { blocks, tests: docTests(blocks, undefined, normalizeTest) };
  };
  return {
    /** The blocks of a page that run, in order: `{ code, line, id?, name? }` each (a block of `@variables` only has no id), or why the page cannot be run. */
    'docs.blocks': ({ markdown }: { markdown: string }) => {
      try {
        const { blocks, tests } = read(markdown);
        const byLine = new Map(tests.map((t) => [t.line, t]));
        return { blocks: blocks.map((b) => ({ code: b.code, line: b.line, id: byLine.get(b.line)?.id, name: byLine.get(b.line)?.name })) };
      } catch (e) {
        return { blocks: [], error: normalizeError(e).message };
      }
    },
    /**
     * Run one block (`step`, with the blocks it needs that have not run yet) or the whole page. What a block extracts stays for
     * the next one, per collection and environment. Not recorded as a run: it is a page being read.
     */
    'docs.run': async ({ id = shortId('docs-'), markdown, step, collectionId, environment }: { id?: string; markdown: string; step?: string; collectionId?: string; environment?: string }) => {
      const { tests } = read(markdown);
      const byId = new Map(tests.map((t) => [t.id!, t]));
      if (step && !byId.has(step)) throw new ApsError('ValidationError', 'This block is not in the page any more');
      const key = JSON.stringify([be.ws.root, collectionId ?? '', environment ?? '']);
      const session: Session = (step && sessions.get(key)) || { vars: {}, done: new Set() };
      const only = new Set<string>();
      const need = (x: string) => {
        if (only.has(x)) return;
        only.add(x);
        for (const d of byId.get(x)?.dependsOn ?? []) if (!session.done.has(d)) need(d);
      };
      if (step) need(step);
      const ctrl = new AbortController();
      be.controllers.set(id, ctrl);
      const ctx = be.context({ environment, collectionId });
      const results: Array<TestResult & { response?: StepResponse }> = [];
      const responses = new Map<string, StepResponse>();
      try {
        for (const [k, v] of Object.entries(session.vars)) ctx.vars.set(k, v, 'runtime');
        await runTests({
          name: 'Documentation',
          tests,
          services: ctx.services,
          signal: ctrl.signal,
          environment,
          concurrency: 1,
          traceMode: 'none',
          ...(step ? { onlyIds: only } : {}),
          onStepEnd: (x, info) => void (info.response && responses.set(x, info.response)),
          onEvent: (e) => void (e.type === 'test-end' && (!step || only.has(e.result.id)) && results.push(e.result)),
        });
        session.vars = ctx.vars.scopeValues('runtime');
        for (const r of results) if (r.status === 'passed') session.done.add(r.id);
        sessions.delete(key);
        sessions.set(key, session);
        while (sessions.size > KEEP_SESSIONS) sessions.delete(sessions.keys().next().value!);
        return {
          cancelled: ctrl.signal.aborted,
          results: results.map((r) => {
            const response = responses.get(r.id);
            const text = response?.text ?? (response?.body === undefined ? '' : JSON.stringify(response.body, null, 2));
            return {
              id: r.id,
              name: r.name,
              status: r.status,
              durationMs: r.durationMs,
              ...(r.error ? { error: r.error } : {}),
              checks: r.checks ?? [],
              ...(response ? { httpStatus: response.status, body: ctx.redactor.redactString(text.slice(0, SHOWN_BODY)), cut: text.length > SHOWN_BODY } : {}),
            };
          }),
        };
      } finally {
        be.controllers.delete(id);
        await ctx.dispose();
      }
    },
    'docs.cancel': ({ id }: { id: string }) => be.controllers.get(id)?.abort(),
  };
}
