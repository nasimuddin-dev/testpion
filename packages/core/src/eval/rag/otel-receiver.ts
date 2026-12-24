/**
 * A small OTLP receiver for traces: point an AI application's OpenTelemetry exporter at it for a while, and what
 * arrives becomes dataset records (otel-traces.ts) without an export file in between. It takes OTLP over HTTP as
 * protobuf (what exporters send by default) or as JSON, and over gRPC when a gRPC port is given, on this computer only (127.0.0.1), and keeps what it gets in memory up to a
 * cap. It is a way to collect test data, not a collector: nothing is forwarded or stored.
 */
import { createServer, type Server } from 'node:http';
import { gunzipSync } from 'node:zlib';
import { ApsError } from '../../errors.js';
import { ReceiverFull, startOtlpGrpc } from './otel-grpc.js';
import { decodeOtlpTraces } from './otlp-proto.js';

const MAX_REQUEST = 16 * 1024 * 1024;
const MAX_TOTAL = 128 * 1024 * 1024;

export interface OtlpReceiver {
  port: number;
  /** The endpoint to give the exporter (OTEL_EXPORTER_OTLP_ENDPOINT). */
  endpoint: string;
  /** The endpoint for an exporter set to gRPC, when a gRPC port was asked for. */
  grpcEndpoint?: string;
  /** What arrived so far: one object per accepted request, each with `resourceSpans`. */
  batches(): Array<Record<string, unknown>>;
  /** Accepted requests, spans in them, and requests refused (not protobuf or JSON, too large, not traces). */
  stats(): { requests: number; spans: number; refused: number; full: boolean };
  close(): Promise<void>;
}

const countSpans = (batch: Record<string, unknown>): number => {
  let n = 0;
  for (const rs of (batch.resourceSpans as Array<{ scopeSpans?: Array<{ spans?: unknown[] }> }> | undefined) ?? []) for (const ss of rs.scopeSpans ?? []) n += ss.spans?.length ?? 0;
  return n;
};

/** Whether a Host header names this computer by a loopback address (127.x.x.x, [::1], localhost), with any port. */
export function loopbackHost(host: string | undefined): boolean {
  const h = String(host ?? '').trim().toLowerCase();
  const name = h.startsWith('[') ? h.slice(1, h.indexOf(']')) : h.replace(/:\d+$/, '');
  return name === 'localhost' || name === '::1' || /^127(?:\.\d{1,3}){3}$/.test(name);
}

/** Starts the receiver on 127.0.0.1. Port 0 takes a free port; `grpcPort` (0 too) takes OTLP over gRPC as well. */
export async function startOtlpReceiver(o: { port?: number; grpcPort?: number; onBatch?: (spans: number) => void } = {}): Promise<OtlpReceiver> {
  const batches: Array<Record<string, unknown>> = [];
  let total = 0;
  let spans = 0;
  let refused = 0;
  const FULL = 'TestPion holds 128 MB of traces at most: stop the receiver and import what it has';
  /** One export that was read: counted and kept. */
  const keep = (batch: Record<string, unknown>, bytes: number) => {
    if (!batch || typeof batch !== 'object' || !Array.isArray(batch.resourceSpans)) throw new Error('no resourceSpans');
    total += bytes;
    const n = countSpans(batch);
    spans += n;
    batches.push(batch);
    o.onBatch?.(n);
  };
  const reply = (res: import('node:http').ServerResponse, status: number, body: unknown) => {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
    res.end(text);
  };
  const server: Server = createServer((req, res) => {
    const path = (req.url ?? '').split('?')[0];
    if (req.method !== 'POST' || path !== '/v1/traces') {
      refused++;
      req.resume();
      return reply(res, path === '/v1/metrics' || path === '/v1/logs' ? 200 : 404, path === '/v1/metrics' || path === '/v1/logs' ? {} : { message: 'TestPion receives traces only: POST /v1/traces' });
    }
    // only a program on this computer that addresses this computer: a web page open in a browser can reach 127.0.0.1 too, and
    // must not be able to put its own "traces" among the records (a browser always names the page in Origin on such a request)
    if (req.headers.origin !== undefined || !loopbackHost(req.headers.host)) {
      refused++;
      req.resume();
      return reply(res, 403, { message: 'TestPion takes traces from an exporter on this computer (http://127.0.0.1), not from a web page or another host name.' });
    }
    // the media type itself, not a word somewhere in the header ("text/plain; x=json" is what a web page may send without asking)
    const type = String(req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
    const proto = type === 'application/x-protobuf' || type === 'application/protobuf';
    if (!proto && type !== 'application/json') {
      refused++;
      req.resume();
      return reply(res, 415, { message: 'TestPion reads OTLP over HTTP as protobuf or JSON. Set OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf or http/json on the application (an exporter set to gRPC needs the gRPC port: --grpc).' });
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_REQUEST || total + size > MAX_TOTAL) over = true;
      else chunks.push(c);
    });
    req.on('error', () => undefined);
    req.on('end', () => {
      if (over) {
        refused++;
        return reply(res, 413, { message: total + size > MAX_TOTAL ? FULL : 'A request of more than 16 MB' });
      }
      try {
        let body: Buffer = Buffer.concat(chunks);
        if (String(req.headers['content-encoding'] ?? '').toLowerCase() === 'gzip') body = gunzipSync(body, { maxOutputLength: MAX_REQUEST });
        const batch = proto ? (decodeOtlpTraces(body) as Record<string, unknown>) : (JSON.parse(body.toString('utf8')) as Record<string, unknown>);
        keep(batch, body.length);
        // the answer in the form the request came in (an empty ExportTraceServiceResponse is no bytes at all)
        if (proto) res.writeHead(200, { 'content-type': 'application/x-protobuf', 'content-length': 0 }).end();
        else reply(res, 200, { partialSuccess: {} });
      } catch {
        refused++;
        reply(res, 400, { message: proto ? 'Not an OTLP trace export in protobuf (ExportTraceServiceRequest)' : 'Not an OTLP/JSON trace export (an object with resourceSpans)' });
      }
    });
  });
  const grpc =
    o.grpcPort === undefined
      ? undefined
      : await startOtlpGrpc({
          port: o.grpcPort,
          maxBytes: MAX_REQUEST,
          take: (body) => {
            try {
              if (total + body.length > MAX_TOTAL) throw new ReceiverFull(FULL);
              keep(decodeOtlpTraces(body) as Record<string, unknown>, body.length);
            } catch (e) {
              refused++;
              throw e;
            }
          },
        });
  return new Promise<OtlpReceiver>((resolve, reject) => {
    server.once('error', (e: NodeJS.ErrnoException) => {
      void grpc?.close();
      reject(
        new ApsError('ConfigurationError', e.code === 'EADDRINUSE' ? `Port ${o.port} is in use` : `The receiver could not start: ${e.message}`, {
          suggestions: ['Choose another port, or 0 for a free one.'],
        }),
      );
    });
    server.listen(o.port ?? 4318, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port;
      resolve({
        port,
        endpoint: `http://127.0.0.1:${port}`,
        ...(grpc ? { grpcEndpoint: `http://127.0.0.1:${grpc.port}` } : {}),
        batches: () => batches,
        stats: () => ({ requests: batches.length, spans, refused, full: total >= MAX_TOTAL }),
        close: async () => {
          await grpc?.close();
          await new Promise<void>((done) => {
            server.close(() => done());
            server.closeAllConnections?.();
          });
        },
      });
    });
  });
}
