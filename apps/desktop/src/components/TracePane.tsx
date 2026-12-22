import { TraceView } from './TraceView';
import { Busy, Empty } from './ui';
import { useTrace, type TraceShown } from './use-trace';

/** A trace as read (use-trace): the trace, the wait, "no trace" or "could not read it", the same wherever one is shown. */
export function TraceStates({ shown, none = 'No trace was stored for this call' }: { shown: TraceShown; none?: string }) {
  if (shown.state === 'ready') return <TraceView trace={shown.trace} />;
  if (shown.state === 'loading') return <Busy>Loading the trace…</Busy>;
  return shown.state === 'error' ? (
    <Empty title="The trace could not be read">{shown.error}</Empty>
  ) : (
    <Empty title={none} />
  );
}

/**
 * The trace of one call, wherever a view shows one (a run's result, a RAG sample): read when `wanted`. `none` says what
 * has no trace. A view that needs the trace itself too (the response viewer saves it) calls `useTrace` and draws
 * `TraceStates`.
 */
export function TracePane({ id, wanted = true, none }: { id: string | undefined; wanted?: boolean; none?: string }) {
  return <TraceStates shown={useTrace(id, wanted)} none={none} />;
}
