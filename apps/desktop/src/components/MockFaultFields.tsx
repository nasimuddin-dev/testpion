import { usePersisted } from '../lib/sticky';
import { Field, Input } from './ui';

/** The settings of a mock's bad day as they are typed, kept per mock (`scope`: a collection's id, `graphql`), like its port. */
export function useMockFaults(scope: string) {
  const [failRate, setFailRate] = usePersisted(`aps.mockFail.${scope}`, '', { text: true });
  const [failStatus, setFailStatus] = usePersisted(`aps.mockFailStatus.${scope}`, '', { text: true });
  const [failFirst, setFailFirst] = usePersisted(`aps.mockFailFirst.${scope}`, '', { text: true });
  const [retryAfter, setRetryAfter] = usePersisted(`aps.mockRetryAfter.${scope}`, '', { text: true });
  const [dropRate, setDropRate] = usePersisted(`aps.mockDrop.${scope}`, '', { text: true });
  const [jitter, setJitter] = usePersisted(`aps.mockJitter.${scope}`, '', { text: true });
  const [rateLimit, setRateLimit] = usePersisted(`aps.mockRateLimit.${scope}`, '', { text: true });
  const setters = { failRate: setFailRate, failStatus: setFailStatus, failFirst: setFailFirst, retryAfter: setRetryAfter, dropRate: setDropRate, jitter: setJitter, rateLimit: setRateLimit };
  const on = failRate || failFirst || dropRate || jitter || rateLimit.trim();
  return {
    failRate,
    failStatus,
    failFirst,
    retryAfter,
    dropRate,
    jitter,
    rateLimit,
    set: (key: keyof typeof setters, value: string) => setters[key](value),
    /** What a mock is started with; undefined: no faults. The engine checks the values and says what is wrong. */
    params: on ? { errorRate: failRate, errorStatus: failStatus, dropRate, jitterMs: jitter, rateLimit: rateLimit.trim(), failFirst, retryAfter } : undefined,
  };
}

/** The fields of a mock's faults: the same in the Mock tab of a collection and for the GraphQL mock. */
export function MockFaultFields({ faults: f, disabled, graphql }: { faults: ReturnType<typeof useMockFaults>; disabled?: boolean; graphql?: boolean }) {
  return (
    <div className="flex flex-wrap items-start gap-3">
      <Field label="Errors (%)" hint="Share of the requests answered with an error" className="w-48">
        <Input value={f.failRate} onChange={(e) => f.set('failRate', e.target.value.replace(/[^\d.]/g, ''))} placeholder="0" className="w-28 mono" disabled={disabled} aria-label="Error rate in percent" data-mock-fail-rate />
      </Field>
      <Field label="Error status" hint={graphql ? '200 puts the errors in a normal answer' : 'The status of those answers'} className="w-48">
        <Input value={f.failStatus} onChange={(e) => f.set('failStatus', e.target.value.replace(/\D/g, ''))} placeholder="503" className="w-28 mono" disabled={disabled} aria-label="Error status" data-mock-fail-status />
      </Field>
      <Field label="Fail first (times)" hint="Each request gets the error this many times, then works" className="w-48">
        <Input value={f.failFirst} onChange={(e) => f.set('failFirst', e.target.value.replace(/\D/g, ''))} placeholder="0" className="w-28 mono" disabled={disabled} aria-label="Times each request fails first" data-mock-fail-first />
      </Field>
      <Field label="Retry after (s)" hint="The errors ask to wait so long (Retry-After)" className="w-48">
        <Input value={f.retryAfter} onChange={(e) => f.set('retryAfter', e.target.value.replace(/\D/g, ''))} placeholder="0" className="w-28 mono" disabled={disabled} aria-label="Seconds the errors ask to wait" data-mock-retry-after />
      </Field>
      <Field label="Dropped (%)" hint="Share whose connection is closed without an answer" className="w-48">
        <Input value={f.dropRate} onChange={(e) => f.set('dropRate', e.target.value.replace(/[^\d.]/g, ''))} placeholder="0" className="w-28 mono" disabled={disabled} aria-label="Drop rate in percent" data-mock-drop-rate />
      </Field>
      <Field label="Jitter (ms)" hint="Every answer is late by a random time up to this" className="w-48">
        <Input value={f.jitter} onChange={(e) => f.set('jitter', e.target.value.replace(/\D/g, ''))} placeholder="0" className="w-28 mono" disabled={disabled} aria-label="Jitter in ms" data-mock-jitter />
      </Field>
      <Field label="Rate limit" hint="5/10s, 100 total, or 5/10s per client (per path, per header x-tenant); the rest get 429" className="w-64">
        <Input value={f.rateLimit} onChange={(e) => f.set('rateLimit', e.target.value)} placeholder="60/min per client" className="w-44 mono" disabled={disabled} aria-label="Rate limit" data-mock-rate-limit />
      </Field>
    </div>
  );
}
