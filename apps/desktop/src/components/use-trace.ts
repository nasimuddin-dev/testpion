import { useEffect, useState } from 'react';
import { asError, call } from '../api';
import type { Trace } from '../types';

/** What was read for one trace id: the trace, nothing stored (null), or why it could not be read. */
export interface TraceLoad {
  id: string;
  trace?: Trace | null;
  error?: string;
}

/** What a Trace tab shows for the trace asked for: never the trace of another id. */
export type TraceShown = { state: 'ready'; trace: Trace } | { state: 'loading' } | { state: 'none' } | { state: 'error'; error: string };

/**
 * What to show for trace `id`, given what was read last (`load`): a result read for another id is not shown (the
 * response, result or sample on screen changed while its trace was on its way), no id is "no trace", and an answer that
 * failed is an error, not an endless wait.
 */
export function traceShown(load: TraceLoad | undefined, id: string | undefined): TraceShown {
  if (!id) return { state: 'none' };
  if (!load || load.id !== id) return { state: 'loading' };
  if (load.error !== undefined) return { state: 'error', error: load.error };
  return load.trace ? { state: 'ready', trace: load.trace } : { state: 'none' };
}

/**
 * The one way a view reads a trace (`traces.get`): the trace of `id`, read once `wanted` (its tab is open), for the
 * response viewer, a run's result and a RAG sample alike.
 */
export function useTrace(id: string | undefined, wanted: boolean): TraceShown {
  const [load, setLoad] = useState<TraceLoad>();
  useEffect(() => {
    if (!wanted || !id || load?.id === id) return;
    let live = true;
    call<Trace | null>('traces.get', { id }).then(
      (t) => live && setLoad({ id, trace: t ?? null }),
      (e) => live && setLoad({ id, error: asError(e).message }),
    );
    return () => {
      live = false;
    };
  }, [wanted, id, load?.id]);
  return traceShown(load, id);
}
