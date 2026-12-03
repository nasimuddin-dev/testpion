/** One request a load test kept whole: a failure, or one in N (the sample log). */
export interface LoadSample {
  /** Seconds into the test when it was sent, and how long it took (ms). */
  t: number;
  ms: number;
  /** The virtual user (1-based), when known. */
  user?: number;
  /** The request or step of the collection or flow. */
  name?: string;
  method?: string;
  url?: string;
  /** The HTTP status, a gRPC code or the kind of error. */
  status?: number | string;
  failed: boolean;
  /** Why it failed (the same text as the errors by cause). */
  cause?: string;
  request?: { headers: Array<[string, string]>; body?: string };
  response?: { headers: Array<[string, string]>; body?: string; size: number; truncated?: boolean };
}

/** One sample a line (JSON Lines). */
export function samplesJsonl(samples: readonly LoadSample[]): string {
  return samples.map((s) => JSON.stringify(s)).join('\n') + (samples.length ? '\n' : '');
}

const csvCell = (v: unknown) => {
  const s = v === undefined || v === null ? '' : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** The samples in the columns of a JMeter results file (.jtl, CSV), so JMeter's listeners and other tools read them. */
export function samplesJtl(samples: readonly LoadSample[], startedAt?: string | number): string {
  const t0 = typeof startedAt === 'number' ? startedAt : (startedAt && Date.parse(startedAt)) || 0;
  const head = 'timeStamp,elapsed,label,responseCode,responseMessage,threadName,dataType,success,failureMessage,bytes,sentBytes,grpThreads,allThreads,URL,Latency,IdleTime,Connect';
  const rows = samples.map((s) =>
    [Math.round(t0 + s.t * 1000), Math.round(s.ms), s.name ?? (s.method && s.url ? `${s.method} ${s.url}` : 'request'), s.status ?? '', s.failed ? (s.cause ?? '') : 'OK', s.user !== undefined ? `Users 1-${s.user}` : '', 'text', !s.failed, s.failed ? (s.cause ?? '') : '', s.response?.size ?? 0, s.request?.body?.length ?? 0, 0, 0, s.url ?? '', 0, 0, 0]
      .map(csvCell)
      .join(','),
  );
  return [head, ...rows].join('\n') + '\n';
}
