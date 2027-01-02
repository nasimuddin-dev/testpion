import { Play, Square } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { formatDuration, parseJsonForView } from '@testpion/shared';
import { call } from '../api';
import { toastError, useApp } from '../store';
import type { CheckResult } from '../types';
import { JsonTree, RawView } from './JsonView';
import { Markdown } from './Markdown';
import { CheckList } from './Results';
import { Badge, Button, statusTone, useDebounced } from './ui';

interface Block {
  code: string;
  line: number;
  id?: string;
  name?: string;
}
interface BlockResult {
  id: string;
  name: string;
  status: string;
  durationMs: number;
  error?: { message: string };
  checks: CheckResult[];
  httpStatus?: number;
  body?: string;
  cut?: boolean;
}

const same = (a: string, b: string) => a.replace(/\s+$/, '') === b.replace(/\s+$/, '');

function jsonOf(text: string): unknown {
  try {
    const v = parseJsonForView(text);
    return typeof v === 'object' && v !== null ? v : undefined;
  } catch {
    return undefined;
  }
}

function ResultView({ r }: { r: BlockResult }) {
  const json = r.body ? jsonOf(r.body) : undefined;
  const ok = r.status === 'passed';
  return (
    <div className="rounded border border-line text-sm" data-doc-result={r.status}>
      <div className="flex flex-wrap items-center gap-2 px-3 py-1.5 border-b border-line">
        {r.httpStatus !== undefined && <Badge tone={statusTone(r.httpStatus)}>{r.httpStatus}</Badge>}
        <Badge tone={ok ? 'ok' : r.status === 'skipped' ? 'default' : 'bad'}>{r.status}</Badge>
        <span className="text-xs text-muted">{formatDuration(r.durationMs)}</span>
      </div>
      {r.error && <div className="px-3 py-2 text-bad">{r.error.message}</div>}
      {!ok && r.checks.length > 0 && <CheckList checks={r.checks} compact />}
      {!!r.body && <div className="h-56 overflow-auto">{json !== undefined ? <JsonTree data={json} /> : <RawView text={r.body} />}</div>}
      {r.cut && <div className="px-3 py-1 text-xs text-muted border-t border-line">The start of a larger body.</div>}
    </div>
  );
}

/**
 * Markdown whose ```http and ```yaml test blocks run in place (core runner/doc-blocks.ts): each has a Run button and shows its answer
 * under it. A block that uses a value of an earlier one runs that one first.
 */
export function RunnableMarkdown({ source, className, collectionId }: { source: string; className?: string; collectionId?: string }) {
  const environment = useApp((s) => s.environment);
  const host = useRef<HTMLDivElement>(null);
  const text = useDebounced(source, 300);
  const [page, setPage] = useState<{ of: string; blocks: Block[]; error?: string }>();
  const [slots, setSlots] = useState<Array<{ block: Block; el: HTMLElement }>>([]);
  const [results, setResults] = useState<Record<string, BlockResult>>({});
  const [busy, setBusy] = useState<{ id: string; step?: string }>();
  const mayRun = /(`{3}|~{3})\s*(http|rest|ya?ml)\b/i.test(text);
  useEffect(() => {
    let live = true;
    setResults({});
    if (!mayRun) return setPage(undefined);
    void call<{ blocks: Block[]; error?: string }>('docs.blocks', { markdown: text }).then((r) => live && setPage({ of: text, ...r }), toastError);
    return () => {
      live = false;
    };
  }, [text, mayRun]);
  // the page's HTML is drawn by Markdown (once its parser has loaded): each block gets a place under it for its controls
  useLayoutEffect(() => {
    const root = host.current;
    if (!root) return;
    const place = () => {
      const codes = [...root.querySelectorAll<HTMLElement>('pre > code')];
      let from = 0;
      const next: Array<{ block: Block; el: HTMLElement }> = [];
      for (const block of page?.of === source ? page.blocks : []) {
        const at = codes.findIndex((c, i) => i >= from && same(c.textContent ?? '', block.code));
        if (at < 0) continue;
        from = at + 1;
        if (!block.id) continue;
        const pre = codes[at]!.parentElement!;
        let el = pre.nextElementSibling as HTMLElement | null;
        if (!el?.hasAttribute('data-doc-block')) {
          el = document.createElement('div');
          el.setAttribute('data-doc-block', '');
          pre.after(el);
        }
        next.push({ block, el });
      }
      setSlots((old) => (old.length === next.length && old.every((o, i) => o.el === next[i]!.el && o.block === next[i]!.block) ? old : next));
    };
    place();
    const seen = new MutationObserver((m) => m.some((x) => (x.target as HTMLElement).classList?.contains('markdown')) && place());
    seen.observe(root, { childList: true, subtree: true });
    return () => seen.disconnect();
  }, [page, source]);
  const run = async (step?: string) => {
    const id = crypto.randomUUID();
    setBusy({ id, step });
    try {
      const r = await call<{ results: BlockResult[] }>('docs.run', { id, markdown: text, step, collectionId, environment });
      setResults((old) => ({ ...(step ? old : {}), ...Object.fromEntries(r.results.map((x) => [x.id, x])) }));
    } catch (e) {
      toastError(e, 'Could not run the documentation');
    } finally {
      setBusy(undefined);
    }
  };
  const stop = (
    <Button size="sm" variant="danger" icon={<Square size={11} />} onClick={() => busy && void call('docs.cancel', { id: busy.id }).catch(toastError)}>
      Stop
    </Button>
  );
  const all = Object.values(results);
  const failed = all.filter((r) => r.status !== 'passed').length;
  return (
    <div ref={host}>
      {page?.error && (
        <div className="px-8 pt-3 text-sm text-warn" data-doc-error>
          The blocks of this page do not run: {page.error}
        </div>
      )}
      {slots.length > 1 && (
        <div className="px-8 pt-4 flex items-center gap-2" data-doc-all>
          {busy && !busy.step ? (
            stop
          ) : (
            <Button size="sm" icon={<Play size={11} />} disabled={!!busy} reason="A block is running" onClick={() => void run()}>
              Run all {slots.length} blocks
            </Button>
          )}
          {all.length > 0 && <Badge tone={failed ? 'bad' : 'ok'}>{failed ? `${failed} failed` : `${all.length} passed`}</Badge>}
        </div>
      )}
      <Markdown source={source} className={className} />
      {slots.map(({ block, el }) =>
        createPortal(
          <div className="not-markdown grid gap-2 mb-4">
            <div>
              {busy?.step === block.id ? (
                stop
              ) : (
                <Button size="sm" icon={<Play size={11} />} aria-label={`Run ${block.name}`} disabled={!!busy} reason="A block is running" onClick={() => void run(block.id)}>
                  Run
                </Button>
              )}
            </div>
            {results[block.id!] && <ResultView r={results[block.id!]!} />}
          </div>,
          el,
          `${block.line}`,
        ),
      )}
    </div>
  );
}
