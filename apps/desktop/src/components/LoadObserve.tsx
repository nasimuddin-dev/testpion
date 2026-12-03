import { PointLine, ChartCard } from './charts';
import { Field, Input } from './ui';
import { VarInput } from './VarInput';

/** What a load test has around it: where its live numbers go, and where the server's numbers are read. */
export interface LoadObserveDraft {
  metricsOut?: string;
  metricsAuth?: string;
  serverMetrics?: string;
  serverMetricNames?: string;
}

export interface ServerMetricsView {
  from: string;
  series: Array<{ name: string; unit: string; points: Array<{ t: number; v: number }> }>;
  failed?: number;
  error?: string;
}

export interface MetricsOutView {
  kind: string;
  to: string;
  sent: number;
  failed: number;
  error?: string;
}

/** The draft as the `observe` of load.start (undefined when nothing is asked for). */
export function observeOf(d: LoadObserveDraft): { metricsOut?: string; metricsAuth?: string; serverMetrics?: string; serverMetricNames?: string[] } | undefined {
  const out = d.metricsOut?.trim();
  const from = d.serverMetrics?.trim();
  if (!out && !from) return undefined;
  return {
    ...(out ? { metricsOut: out, ...(d.metricsAuth?.trim() ? { metricsAuth: d.metricsAuth.trim() } : {}) } : {}),
    ...(from ? { serverMetrics: from, serverMetricNames: (d.serverMetricNames ?? '').split(/[\n,]/).map((m) => m.trim()).filter(Boolean) } : {}),
  };
}

export function LoadObserveFields({ value: d, onChange }: { value: LoadObserveDraft; onChange(patch: LoadObserveDraft): void }) {
  return (
    <>
      <Field
        label="Server metrics from"
        hint="A Prometheus endpoint of the system under test (node_exporter, windows_exporter or the application's own /metrics), read every two seconds while the test runs. Its CPU and memory are drawn under the load's charts, on the same time axis. Empty: nothing is read."
      >
        <VarInput className="mono" ariaLabel="Server metrics from" value={d.serverMetrics ?? ''} placeholder="http://server:9100/metrics" onChange={(serverMetrics) => onChange({ serverMetrics })} />
      </Field>
      {!!d.serverMetrics?.trim() && (
        <Field label="Metrics to follow" hint='Names of metrics of that endpoint, separated by commas: a gauge (http_requests_in_flight), a counter as its increase per second (rate(http_requests_total)), with labels (db_pool{state="idle"}) or a title (Pool = db_pool). Empty: CPU and memory.'>
          <Input className="mono" data-testid="load-server-metric-names" value={d.serverMetricNames ?? ''} placeholder="CPU and memory" onChange={(e) => onChange({ serverMetricNames: e.target.value })} />
        </Field>
      )}
      <Field
        label="Send live numbers to"
        hint="While the test runs, its numbers of each second (requests, errors, p95, users) go to your time-series store: influxdb:http://localhost:8086/api/v2/write?org=me&bucket=load, prometheus:http://localhost:9090/api/v1/write or otlp:http://localhost:4318. A write that fails never slows the test; the results say how many did. Empty: nothing is sent."
      >
        <VarInput className="mono" ariaLabel="Send live numbers to" value={d.metricsOut ?? ''} placeholder="influxdb:… / prometheus:… / otlp:…" onChange={(metricsOut) => onChange({ metricsOut })} />
      </Field>
      {!!d.metricsOut?.trim() && (
        <Field label="Authorization for the store" hint="What the store asks for, if anything: Token {{influxToken}}, Bearer {{token}} (keep the secret in a variable).">
          <VarInput className="mono" ariaLabel="Authorization for the store" value={d.metricsAuth ?? ''} placeholder="Token {{influxToken}}" onChange={(metricsAuth) => onChange({ metricsAuth })} />
        </Field>
      )}
    </>
  );
}

const say = (v: number, unit: string) => `${Math.round(v * 10) / 10}${unit === '%' ? '%' : unit ? ` ${unit}` : ''}`;

/** The server's numbers over the test's time, a chart for each (one axis each), and how the live metrics went. */
export function LoadObserved({ server, metricsOut, done }: { server?: ServerMetricsView; metricsOut?: MetricsOutView; done: boolean }) {
  if (!server && !metricsOut) return null;
  const drawn = (server?.series ?? []).filter((s) => s.points.length > 0);
  return (
    <div className="space-y-2" data-testid="load-observed">
      {server && (
        <div>
          <div className="text-xs text-muted font-semibold mb-1">
            The server · {server.from}
            {server.error && (
              <span className="text-warn font-normal">
                {' '}
                · {server.failed} {server.failed === 1 ? 'reading' : 'readings'} failed: {server.error}
              </span>
            )}
          </div>
          {drawn.length ? (
            <div className="grid gap-2" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))' }}>
              {drawn.map((s) => {
                const values = s.points.map((p) => p.v);
                return (
                  <ChartCard
                    key={s.name}
                    title={s.unit ? `${s.name} (${s.unit})` : s.name}
                    aside={
                      <span>
                        now <b className="text-fg tabular-nums">{say(values[values.length - 1]!, s.unit)}</b> · max <b className="text-fg tabular-nums">{say(Math.max(...values), s.unit)}</b>
                      </span>
                    }
                  >
                    <PointLine
                      items={s.points}
                      value={(p) => p.v}
                      color={() => 'var(--accent)'}
                      keyOf={(p) => String(p.t)}
                      axis={(v) => say(v, s.unit === '%' ? '%' : '')}
                      tip={(p) => (
                        <>
                          <div className="font-medium text-fg">At {Math.round(p.t)}s</div>
                          <div className="text-muted">
                            {s.name}: <span className="text-fg tabular-nums">{say(p.v, s.unit)}</span>
                          </div>
                        </>
                      )}
                      ends={(p) => `${Math.round(p.t)}s`}
                      label={`${s.name} of the server over the test`}
                      height={120}
                    />
                  </ChartCard>
                );
              })}
            </div>
          ) : (
            !server.error && <div className="text-xs text-muted">Waiting for the second reading (a rate needs two).</div>
          )}
        </div>
      )}
      {metricsOut && done && (
        <div className="text-xs text-muted" data-testid="load-metrics-out-result">
          Live numbers: {metricsOut.sent.toLocaleString()} {metricsOut.sent === 1 ? 'second' : 'seconds'} sent to {metricsOut.to} ({metricsOut.kind})
          {metricsOut.failed ? (
            <span className="text-warn">
              ; {metricsOut.failed.toLocaleString()} not sent: {metricsOut.error}
            </span>
          ) : null}
          .
        </div>
      )}
    </div>
  );
}
