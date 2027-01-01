import { Copy, Play, Radio, RotateCcw, Square } from 'lucide-react';
import { useEffect, useState } from 'react';
import { call, on } from '../api';
import { attempt, toastError, useApp } from '../store';
import { Badge, Button, cx, Empty, Field, Input, LinkButton, statusTone, Toggle } from './ui';
import { usePersisted } from '../lib/sticky';
import { copyText } from '../lib/clipboard';
import { plural } from '../lib/format';

interface MockInfo {
  running: boolean;
  url?: string;
  port?: number;
  stateful?: boolean;
  /** The faults it runs with, in words (`10% answered 503, 2% dropped`). */
  faults?: string;
  routes: Array<{ method: string; path: string; status: number; example: string; request: string; requestId: string }>;
}
interface MockHit {
  collectionId: string;
  method: string;
  path: string;
  status: number;
  example?: string;
  requestId?: string;
  forwarded?: boolean;
  /** Refused by the rate limit, and sent again before the wait of Retry-After was over. */
  early?: boolean;
  time: string;
}

const portKey = (id: string) => `aps.mockPort.${id}`;

/**
 * Mock server for a collection: serves the collection's saved examples on localhost, picking the
 * example by method and path (and `x-mock-response-name` / `x-mock-response-code` headers).
 */
export function MockPanel({ collectionId, onOpenRequest, onShowRequests }: { collectionId: string; onOpenRequest(requestId: string): void; /** The collection's requests (the empty route list's first step: send one, save an example). */ onShowRequests(): void }) {
  const toast = useApp((s) => s.toast);
  const [info, setInfo] = useState<MockInfo>({ running: false, routes: [] });
  const [port, setPort] = usePersisted(portKey(collectionId), '', { text: true });
  const [delay, setDelay] = useState('');
  const [fallback, setFallback] = usePersisted(`aps.mockFallback.${collectionId}`, '', { text: true });
  const [stateful, setStateful] = usePersisted(`aps.mockStateful.${collectionId}`, false);
  // a bad day on purpose (kept per collection, like the port): a share of errors, a share of dropped connections, a random delay
  const [failRate, setFailRate] = usePersisted(`aps.mockFail.${collectionId}`, '', { text: true });
  const [failStatus, setFailStatus] = usePersisted(`aps.mockFailStatus.${collectionId}`, '', { text: true });
  const [failFirst, setFailFirst] = usePersisted(`aps.mockFailFirst.${collectionId}`, '', { text: true });
  const [retryAfter, setRetryAfter] = usePersisted(`aps.mockRetryAfter.${collectionId}`, '', { text: true });
  const [dropRate, setDropRate] = usePersisted(`aps.mockDrop.${collectionId}`, '', { text: true });
  const [jitter, setJitter] = usePersisted(`aps.mockJitter.${collectionId}`, '', { text: true });
  const [rateLimit, setRateLimit] = usePersisted(`aps.mockRateLimit.${collectionId}`, '', { text: true });
  const [busy, setBusy] = useState(false);
  const [hits, setHits] = useState<MockHit[]>([]);

  useEffect(() => {
    void call<MockInfo>('mock.status', { collectionId }).then(setInfo);
    setHits([]);
    return on<MockHit>('mock.request', (e) => e.collectionId === collectionId && setHits((h) => [e, ...h].slice(0, 100)));
  }, [collectionId]);

  const start = async () => {
    setBusy(true);
    try {
      const p = port.trim() ? Number(port) : undefined;
      if (p !== undefined && !(p > 0 && p < 65536)) throw new Error('Port must be between 1 and 65535, or empty for any free port');
      const r = await call<MockInfo>('mock.start', { collectionId, port: p, delayMs: delay ? Number(delay) : undefined, fallbackUrl: fallback.trim() || undefined, stateful, faults: failRate || failFirst || dropRate || jitter || rateLimit.trim() ? { errorRate: failRate, errorStatus: failStatus, dropRate, jitterMs: jitter, rateLimit: rateLimit.trim(), failFirst, retryAfter } : undefined });
      setInfo(r);
      toast(`Mock server running on ${r.url}`, 'success');
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  };
  /** "Use as {{baseUrl}}": a "Mock" environment (made when missing) gets baseUrl = the mock's address, and becomes the active one. */
  const useAsBaseUrl = async () => {
    if (!info.url) return;
    const app = useApp.getState();
    try {
      const mock = app.workspace?.environments.find((e) => e.name === 'Mock');
      if (mock) await call('vars.setInEnvironment', { environment: mock.id, name: 'baseUrl', value: info.url });
      else await call('env.save', { env: { id: `env-mock-${Date.now().toString(36)}`, name: 'Mock', variables: [{ key: 'baseUrl', value: info.url, enabled: true }] } });
      await app.refreshWorkspace();
      app.setEnvironment('Mock');
      app.toast(`{{baseUrl}} is ${info.url} in the Mock environment, now active`, 'success');
    } catch (e) {
      toastError(e);
    }
  };
  const stop = async () => {
    await attempt(async () => {
      await call('mock.stop', { collectionId });
      setInfo(await call<MockInfo>('mock.status', { collectionId }));
    });
  };
  const routes = info.routes;
  // hits per route (by request and example served), and how requests were answered
  const hitsOf = (r: (typeof routes)[number]) => hits.filter((h) => h.requestId === r.requestId && h.example === r.example).length;
  const faulted = hits.filter((h) => h.example === 'fault').length;
  const early = hits.filter((h) => h.early).length;
  const served = hits.filter((h) => h.example).length - faulted;
  const forwarded = hits.filter((h) => !h.example && h.forwarded).length;
  const unmatched = hits.length - served - forwarded - faulted;

  return (
    <div className="p-4 flex flex-col gap-4 max-w-4xl">
      <p className="text-sm text-muted">
        The mock server answers requests with the <b>saved examples</b> of this collection, on this computer only. Point <span className="mono">{'{{baseUrl}}'}</span> at it to develop or test a client before the real API exists. Send
        the header <span className="mono">x-mock-response-code: 404</span> or <span className="mono">x-mock-response-name</span> to pick a specific example. Your application needs more than one service?{' '}
        <LinkButton onClick={() => useApp.getState().set({ simulationsOpen: true })} data-open-simulations>
          Start several mocks together
        </LinkButton>
        .
      </p>
      <div className="flex flex-wrap items-start gap-3">
        <Field label="Port" hint="Empty = any free port">
          <Input value={port} onChange={(e) => setPort(e.target.value.replace(/\D/g, ''))} placeholder="auto" className="w-28 mono" disabled={info.running} />
        </Field>
        <Field label="Delay (ms)">
          <Input value={delay} onChange={(e) => setDelay(e.target.value.replace(/\D/g, ''))} placeholder="0" className="w-28 mono" disabled={info.running} />
        </Field>
        <Field label="Forward the rest to" hint="Optional: requests without an example go to this API" className="flex-1 min-w-64">
          <Input value={fallback} onChange={(e) => setFallback(e.target.value)} placeholder="https://api.example.com" className="mono" disabled={info.running} aria-label="Fallback URL" />
        </Field>
        <Field label="Stateful" hint="POST creates, GET returns it, PUT / PATCH change it, DELETE removes it; the examples seed and answer the rest" className="w-72 shrink-0">
          <div className="h-8 flex items-center">
            {info.running ? (
              <span className="text-sm" data-mock-stateful={String(!!info.stateful)}>{info.stateful ? 'On' : 'Off'}</span>
            ) : (
              <Toggle checked={stateful} onChange={setStateful} label={stateful ? 'On' : 'Off'} data-mock-stateful-toggle="1" />
            )}
          </div>
        </Field>
        {info.running && info.stateful && (
          <Button className="mt-6" icon={<RotateCcw size={12} />} title="Forget what was created and changed: the next request starts from the examples again" onClick={() => void call('mock.resetState', { collectionId }).then(() => toast('Mock state reset', 'success'), toastError)} data-mock-reset-state>
            Reset state
          </Button>
        )}
        {info.running ? (
          <Button variant="danger" className="mt-6" icon={<Square size={12} />} onClick={() => void stop()}>
            Stop
          </Button>
        ) : (
          <Button variant="primary" className="mt-6" icon={<Play size={12} />} loading={busy} disabled={!routes.length} reason="Save an example first: the mock serves the saved examples" onClick={() => void start()}>
            Start mock server
          </Button>
        )}
        {info.running && info.url && (
          <div className="flex items-center gap-2 text-sm">
            <Badge tone="ok">
              <Radio size={11} className="inline mr-1" />
              running
            </Badge>
            <span className="mono">{info.url}</span>
            <Button
              size="sm"
              variant="ghost"
              icon={<Copy size={12} />}
              onClick={() => void copyText(info.url!, 'the mock server URL')}
            >
              Copy URL
            </Button>
            <Button size="sm" onClick={() => void useAsBaseUrl()} title="Make a Mock environment whose {{baseUrl}} is this address, and switch to it" data-mock-use-base-url>
              Use as {'{{baseUrl}}'}
            </Button>
          </div>
        )}
      </div>

      <div className="flex flex-col gap-1.5" data-mock-faults={info.running ? (info.faults ?? '') : undefined}>
        <div className="flex flex-wrap items-start gap-3">
        <Field label="Errors (%)" hint="Share of the requests answered with an error" className="w-48">
          <Input value={failRate} onChange={(e) => setFailRate(e.target.value.replace(/[^\d.]/g, ''))} placeholder="0" className="w-28 mono" disabled={info.running} aria-label="Error rate in percent" data-mock-fail-rate />
        </Field>
        <Field label="Error status" hint="The status of those answers" className="w-48">
          <Input value={failStatus} onChange={(e) => setFailStatus(e.target.value.replace(/\D/g, ''))} placeholder="503" className="w-28 mono" disabled={info.running} aria-label="Error status" data-mock-fail-status />
        </Field>
        <Field label="Fail first (times)" hint="Each request gets the error this many times, then works" className="w-48">
          <Input value={failFirst} onChange={(e) => setFailFirst(e.target.value.replace(/\D/g, ''))} placeholder="0" className="w-28 mono" disabled={info.running} aria-label="Times each request fails first" data-mock-fail-first />
        </Field>
        <Field label="Retry after (s)" hint="The errors ask to wait so long (Retry-After)" className="w-48">
          <Input value={retryAfter} onChange={(e) => setRetryAfter(e.target.value.replace(/\D/g, ''))} placeholder="0" className="w-28 mono" disabled={info.running} aria-label="Seconds the errors ask to wait" data-mock-retry-after />
        </Field>
        <Field label="Dropped (%)" hint="Share whose connection is closed without an answer" className="w-48">
          <Input value={dropRate} onChange={(e) => setDropRate(e.target.value.replace(/[^\d.]/g, ''))} placeholder="0" className="w-28 mono" disabled={info.running} aria-label="Drop rate in percent" data-mock-drop-rate />
        </Field>
        <Field label="Jitter (ms)" hint="Every answer is late by a random time up to this" className="w-48">
          <Input value={jitter} onChange={(e) => setJitter(e.target.value.replace(/\D/g, ''))} placeholder="0" className="w-28 mono" disabled={info.running} aria-label="Jitter in ms" data-mock-jitter />
        </Field>
        <Field label="Rate limit" hint="5/10s, 100 total, or 5/10s per client (per path, per header x-tenant); the rest get 429" className="w-64">
          <Input value={rateLimit} onChange={(e) => setRateLimit(e.target.value)} placeholder="60/min per client" className="w-44 mono" disabled={info.running} aria-label="Rate limit" data-mock-rate-limit />
        </Field>
        </div>
        <p className="text-xs text-muted">
          {info.running && info.faults ? <span className="text-warn">Faults on: {info.faults}. </span> : null}
          Faults test what the client does when the API has a bad day (retries, timeouts, error handling). One request can ask for its own with the header <span className="mono">x-mock-fault: error=429</span>,{' '}
          <span className="mono">drop</span>, <span className="mono">delay=800</span> or <span className="mono">none</span>.
        </p>
      </div>

      <section>
        <h3 className="text-xs font-medium text-muted mb-1.5">Routes ({routes.length})</h3>
        {routes.length ? (
          <table className="w-full text-sm border border-line rounded-md overflow-hidden">
            <tbody>
              {routes.map((r, i) => (
                <tr key={i} className="border-t border-line first:border-t-0 hover:bg-hover cursor-pointer" onClick={() => onOpenRequest(r.requestId)} title="Open the request">
                  <td className="px-3 py-1.5 mono text-xs w-20">{r.method}</td>
                  <td className="mono">{r.path}</td>
                  <td className="w-16">
                    <Badge tone={statusTone(r.status)}>{r.status}</Badge>
                  </td>
                  <td className="text-muted truncate">
                    {r.example} <span className="text-xs">· {r.request}</span>
                  </td>
                  {info.running && <td className="w-16 pr-3 text-right text-xs tabular-nums" title="Requests answered with this example">{hitsOf(r) ? `${plural(hitsOf(r), 'hit')}` : <span className="text-muted">—</span>}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <Empty title="No examples to serve" actions={[{ label: 'Show the requests', onClick: onShowRequests }]}>
            Every example becomes a route: open a request, send it and click “Save as example”.
          </Empty>
        )}
      </section>

      {info.running && (
        <section>
          <h3 className="text-xs font-medium text-muted mb-1.5">Requests</h3>
          {hits.length > 0 && (
            <div className="mb-2">
              <div className="flex h-2 gap-0.5 rounded-full overflow-hidden" role="img" aria-label={`${served} served from examples, ${forwarded} forwarded, ${faulted} failed on purpose, ${unmatched} without a matching example`}>
                {served > 0 && <span className="bg-ok" style={{ flex: served }} />}
                {forwarded > 0 && <span className="bg-accent" style={{ flex: forwarded }} />}
                {faulted > 0 && <span className="bg-bad" style={{ flex: faulted }} />}
                {unmatched > 0 && <span className="bg-warn" style={{ flex: unmatched }} />}
              </div>
              <div className="flex flex-wrap gap-x-4 mt-1 text-xs text-muted">
                <span>
                  <span className="text-ok">●</span> {served} from examples
                </span>
                {forwarded > 0 && (
                  <span>
                    <span className="text-accent">●</span> {forwarded} forwarded
                  </span>
                )}
                {faulted > 0 && (
                  <span data-mock-faulted={faulted}>
                    <span className="text-bad">●</span> {faulted} failed on purpose
                  </span>
                )}
                {early > 0 && (
                  <span className="text-warn" title="The mock answered 429 with Retry-After, and the client sent the same request again before that time was over" data-mock-early={early}>
                    {early} came again before Retry-After was over
                  </span>
                )}
                {unmatched > 0 && (
                  <span>
                    <span className="text-warn">●</span> {unmatched} without a matching example
                  </span>
                )}
              </div>
            </div>
          )}
          {hits.length ? (
            <div className="border border-line rounded-md max-h-64 overflow-auto text-sm">
              {hits.map((h, i) => (
                <div key={i} className={cx('flex items-center gap-3 px-3 py-1 border-t border-line first:border-t-0', !h.example && !h.forwarded && 'text-muted')}>
                  <span className="text-xs text-muted tabular-nums">{new Date(h.time).toLocaleTimeString()}</span>
                  <span className="mono text-xs w-14">{h.method}</span>
                  <span className="mono flex-1 truncate">{h.path}</span>
                  {h.status ? <Badge tone={statusTone(h.status)}>{h.status}</Badge> : <Badge tone="bad">dropped</Badge>}
                  <span className="text-xs w-48 truncate">{h.early ? <span className="text-warn" title="Sent again before the wait of Retry-After was over">did not wait</span> : h.example === 'fault' ? 'fault (on purpose)' : h.example ?? (h.forwarded ? 'forwarded to the API' : 'no matching example')}</span>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-xs text-muted">Requests to the mock server appear here.</p>
          )}
        </section>
      )}
    </div>
  );
}

