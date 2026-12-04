/**
 * A load test with its surroundings: its live numbers sent out (load/metrics-out.ts) and the server's numbers read
 * beside it (load/server-metrics.ts). Both are checked before anything is sent, neither can slow or fail the test, and
 * the results say how each went.
 */
import type { LoadSnapshot, LoadTestConfig, LoadTestDeps } from './load.js';
import { runLoadAnywhere as runLoad } from './agents.js';
import { metricsSink, parseMetricsOut } from './metrics-out.js';
import { parseServerMetric, scrapeServerMetrics } from './server-metrics.js';
import { ApsError } from '../errors.js';

export interface LoadObserve {
  /** `influxdb:<url>`, `prometheus:<url>` or `otlp:<url>`. */
  metricsOut?: string;
  /** Headers for the receiver (Authorization: Token …). */
  metricsHeaders?: Record<string, string>;
  /** Labels on every point: the test's name, the environment. */
  labels?: Record<string, string>;
  /** A Prometheus endpoint of the system under test. */
  serverMetrics?: string;
  /** The metrics to follow there (default: CPU and memory). */
  serverMetricNames?: string[];
  serverHeaders?: Record<string, string>;
  serverEveryMs?: number;
}

/** `Name: value` lines (or a list of them) as headers. */
export function headerMap(lines: string[] | string | undefined): Record<string, string> | undefined {
  const list = (Array.isArray(lines) ? lines : (lines ?? '').split('\n')).map((l) => l.trim()).filter(Boolean);
  if (!list.length) return undefined;
  const out: Record<string, string> = {};
  for (const l of list) {
    const i = l.indexOf(':');
    // (a bare value is an Authorization header: "Token abc", "Bearer abc")
    if (i <= 0 || /\s/.test(l.slice(0, i))) out.Authorization = l;
    else out[l.slice(0, i).trim()] = l.slice(i + 1).trim();
  }
  return out;
}

/** What is wrong with the settings, before a test starts (nothing is contacted). */
export function checkLoadObserve(o: LoadObserve | undefined): void {
  if (!o) return;
  if (o.metricsOut?.trim()) parseMetricsOut(o.metricsOut);
  if (o.serverMetrics?.trim()) {
    try {
      const u = new URL(o.serverMetrics.trim());
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('not http');
    } catch {
      throw new ApsError('ValidationError', `The server's metrics are read from an http or https address (a Prometheus endpoint such as http://server:9100/metrics), not "${o.serverMetrics}"`);
    }
  } else if (o.serverMetricNames?.some((m) => m.trim())) throw new ApsError('ValidationError', 'Metrics to follow need the address they are read from (the server\'s Prometheus endpoint)');
  for (const m of o.serverMetricNames ?? []) if (m.trim()) parseServerMetric(m);
}

/** runLoad with the observers around it (see the top of the file). Without any, it is runLoad. */
export async function runLoadObserved(cfg: LoadTestConfig, deps: LoadTestDeps, opts: Parameters<typeof runLoad>[2], observe?: LoadObserve): Promise<LoadSnapshot> {
  const out = observe?.metricsOut?.trim();
  const from = observe?.serverMetrics?.trim();
  if (!out && !from) return runLoad(cfg, deps, opts);
  checkLoadObserve(observe);
  const sink = out ? metricsSink(parseMetricsOut(out), { labels: observe!.labels, headers: observe!.metricsHeaders }) : undefined;
  const scraper = from ? scrapeServerMetrics({ url: from, metrics: observe!.serverMetricNames, headers: observe!.serverHeaders, everyMs: observe!.serverEveryMs }) : undefined;
  const finish = async (snap: LoadSnapshot): Promise<LoadSnapshot> => ({ ...snap, ...(scraper ? { server: await scraper.stop() } : {}), ...(sink ? { metricsOut: await sink.close() } : {}) });
  try {
    const snap = await runLoad(
      cfg,
      {
        ...deps,
        onSnapshot: (s) => {
          // the last snapshot waits for the observers: it is sent below, complete
          if (s.done) return;
          sink?.push(s);
          deps.onSnapshot?.(scraper ? { ...s, server: scraper.result() } : s);
        },
      },
      opts,
    );
    // the last second of the test is only in the last snapshot: it goes out before the sink is closed (the sink sends what it has not sent yet)
    sink?.push(snap);
    const done = await finish(snap);
    deps.onSnapshot?.(done);
    return done;
  } catch (e) {
    await scraper?.stop().catch(() => undefined);
    await sink?.close().catch(() => undefined);
    throw e;
  }
}
