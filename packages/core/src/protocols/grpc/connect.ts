/**
 * The Connect protocol (connectrpc.com): the same service and messages as gRPC, as plain HTTP. A unary call is one POST whose
 * body is the message itself, answered with the message or, with another HTTP status, a JSON error. A streaming call sends and
 * answers frames (a flag byte, a 4-byte length, the bytes); the last frame (flag 0x02) is JSON with the error and the trailing
 * metadata. Messages go as binary protobuf, so the JSON shown is the one of a gRPC call. Unary, server-streaming and
 * client-streaming methods: a bidirectional stream needs HTTP/2 both ways at once.
 */
import { ApsError } from '../../errors.js';
import { netFetch } from '../../net/proxy.js';
import { assertHeaderMetadata, GRPC_STATUS, grpcWebFrame, type GrpcWebCall, messageJson } from './grpc-web.js';

/** What a server that gave no Connect error means by its HTTP status. */
const FROM_HTTP: Record<number, string> = {
  400: 'INTERNAL',
  401: 'UNAUTHENTICATED',
  403: 'PERMISSION_DENIED',
  404: 'UNIMPLEMENTED',
  429: 'UNAVAILABLE',
  502: 'UNAVAILABLE',
  503: 'UNAVAILABLE',
  504: 'UNAVAILABLE',
};

const MAX_ANSWER_BYTES = 64 * 1024 * 1024;

interface ConnectError {
  code?: unknown;
  message?: unknown;
  details?: Array<{ type?: string; value?: string; debug?: unknown }>;
}

/** A Connect error as a gRPC status: `not_found` is NOT_FOUND (5); `canceled` has one l there. */
function statusOf(e: ConnectError): { code: number; codeName: string; details: string } | undefined {
  if (typeof e.code !== 'string') return undefined;
  const codeName = e.code === 'canceled' ? 'CANCELLED' : e.code.toUpperCase();
  const code = GRPC_STATUS.indexOf(codeName);
  if (code < 1) return undefined;
  // the details' type, and their content where the server says it readably
  const more = (Array.isArray(e.details) ? e.details : []).map((d) => `${d.type ?? 'detail'}${d.debug === undefined ? '' : ` ${JSON.stringify(d.debug)}`}`);
  return { code, codeName, details: [typeof e.message === 'string' ? e.message : '', ...more].filter(Boolean).join(' · ') };
}
const parsed = (bytes: Buffer): unknown => {
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    return undefined;
  }
};

export async function executeConnectCall(c: GrpcWebCall) {
  const t0 = performance.now();
  const ms = () => Math.round((performance.now() - t0) * 100) / 100;
  const { requestStream, responseStream } = c.method;
  if (requestStream && responseStream) throw new ApsError('ValidationError', 'A bidirectional stream cannot be called over Connect here: call this method over gRPC');
  const streaming = !!(requestStream || responseStream);
  const reqType = c.method.resolvedRequestType!;
  const resType = c.method.resolvedResponseType!;
  const encoded = (requestStream && Array.isArray(c.message) ? c.message : [c.message]).map((m) => {
    const problem = reqType.verify(m as Record<string, unknown>);
    if (problem) throw new ApsError('ValidationError', `The request message: ${problem}`);
    return reqType.encode(reqType.fromObject(m as Record<string, unknown>)).finish();
  });
  assertHeaderMetadata(c.metadata, 'Connect');
  const timeout = AbortSignal.timeout(c.timeoutMs);
  const signal = c.signal ? AbortSignal.any([c.signal, timeout]) : timeout;
  const messages: Array<{ data: unknown; atMs: number }> = [];
  let metadata: Array<[string, string]> = [];
  let trailers: Array<[string, string]> = [];
  const redact = (p: Array<[string, string]>) => (c.redactor ? (c.redactor.redact(p) as Array<[string, string]>) : p);
  const result = (status: { code: number; codeName: string; details: string }, more: { streamStopped?: boolean } = {}) => ({
    ...status,
    ...(responseStream ? { messages } : messages[0] ? { response: messages[0].data } : {}),
    metadata: redact(metadata),
    trailers: redact(trailers),
    durationMs: ms(),
    ...more,
  });
  const take = (bytes: Uint8Array) => {
    const data = messageJson(resType, resType.decode(bytes));
    const at = ms();
    messages.push({ data, atMs: at });
    if (responseStream) c.onMessage?.(data, at);
  };
  let answered = false;
  /** The user's Stop or the deadline: what came until then is kept. */
  const stoppedEarly = () => {
    if (c.signal?.aborted) return result({ code: 1, codeName: 'CANCELLED', details: 'Stopped by the user' }, { streamStopped: true });
    if (!answered) throw new ApsError('TimeoutError', `DEADLINE_EXCEEDED: no answer in ${c.timeoutMs} ms`, { suggestions: ['Raise the deadline or check the server.'] });
    return result({ code: 4, codeName: 'DEADLINE_EXCEEDED', details: `The deadline (${c.timeoutMs} ms) passed` });
  };

  const type = streaming ? 'application/connect+proto' : 'application/proto';
  let res: Response;
  try {
    res = await netFetch(`${c.baseUrl.replace(/\/+$/, '')}/${c.service}/${c.method.name}`, {
      method: 'POST',
      headers: [
        ['content-type', type],
        ['connect-protocol-version', '1'],
        ['connect-timeout-ms', String(Math.min(9_999_999_999, Math.max(1, Math.round(c.timeoutMs))))],
        ...c.metadata.filter(([k]) => k),
      ],
      body: streaming ? Buffer.concat(encoded.map((m) => grpcWebFrame(0, m))) : Buffer.from(encoded[0]!),
      signal,
      // a redirect would send the call and its metadata elsewhere: it is said, not followed
      redirect: 'manual',
      ...(c.dispatcher ? { dispatcher: c.dispatcher } : {}),
    } as RequestInit);
  } catch (e) {
    if (signal.aborted) return stoppedEarly();
    throw new ApsError('NetworkError', `UNAVAILABLE: ${(e as Error).message}`, { suggestions: ['Check the address, and whether the server speaks Connect over http or https.'] });
  }
  answered = true;
  for (const [k, v] of res.headers) {
    if (/^(content-type|content-length|content-encoding|date|server|connection|keep-alive|transfer-encoding|vary|accept-encoding|connect-.*|access-control-.*)$/i.test(k)) continue;
    // a unary answer has its trailing metadata in headers, by a prefix
    if (!streaming && k.startsWith('trailer-')) trailers.push([k.slice(8), v]);
    else metadata.push([k, v]);
  }
  const answerType = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
  if (res.status === 200 && answerType !== type) {
    void res.body?.cancel().catch(() => undefined);
    throw new ApsError('ProtocolError', `The server answered HTTP 200 ${answerType ? `(${answerType})` : ''} instead of Connect`, {
      suggestions: ['Check that the address is the one of a Connect server, or choose gRPC or gRPC-Web in the call’s settings.'],
    });
  }

  let pending = Buffer.alloc(0);
  let chunks: Buffer[] = [];
  let total = 0;
  let have = 0;
  let need = 5;
  let end: { error?: ConnectError; metadata?: Record<string, unknown> } | undefined;
  const frames = () => {
    while (!end && pending.length >= 5) {
      const len = pending.readUInt32BE(1);
      if (pending.length < 5 + len) break;
      const flag = pending[0]!;
      const bytes = pending.subarray(5, 5 + len);
      pending = pending.subarray(5 + len);
      if (flag & 0x01) throw new ApsError('ProtocolError', 'The answer is compressed though the call did not ask for it');
      if (flag & 0x02) end = (parsed(bytes) as typeof end) ?? {};
      else take(bytes);
    }
  };
  try {
    for await (const chunk of (res.body ?? []) as AsyncIterable<Uint8Array>) {
      total += chunk.length;
      if (total > MAX_ANSWER_BYTES) {
        void res.body?.cancel().catch(() => undefined);
        throw new ApsError('ProtocolError', `The answer is larger than ${MAX_ANSWER_BYTES / 1024 / 1024} MB: stopped`);
      }
      chunks.push(Buffer.from(chunk));
      if (!streaming || res.status !== 200) continue;
      // (joined only when the next frame is complete: a long message in many chunks is not copied for each)
      have += chunk.length;
      if (have < need) continue;
      pending = Buffer.concat([pending, ...chunks]);
      chunks = [];
      frames();
      have = pending.length;
      need = have >= 5 ? 5 + pending.readUInt32BE(1) : 5;
    }
  } catch (e) {
    if (signal.aborted) return stoppedEarly();
    if (e instanceof ApsError) throw e;
    return result({ code: 14, codeName: 'UNAVAILABLE', details: `The connection ended before the answer was complete: ${(e as Error).message}` });
  }

  if (res.status !== 200) {
    const said = answerType === 'application/json' ? statusOf((parsed(Buffer.concat(chunks)) as ConnectError | undefined) ?? {}) : undefined;
    const codeName = FROM_HTTP[res.status] ?? 'UNKNOWN';
    return result(said ?? { code: GRPC_STATUS.indexOf(codeName), codeName, details: `HTTP ${res.status}${answerType ? ` (${answerType})` : ''} without a Connect error` });
  }
  if (!streaming) {
    take(Buffer.concat(chunks));
    return result({ code: 0, codeName: 'OK', details: '' });
  }
  if (!end) return result({ code: 13, codeName: 'INTERNAL', details: 'The stream ended without its closing message' });
  trailers = Object.entries(end.metadata ?? {}).flatMap(([k, v]) => (Array.isArray(v) ? v : [v]).map((x) => [k.toLowerCase(), String(x)] as [string, string]));
  if (end.error) return result(statusOf(end.error) ?? { code: 2, codeName: 'UNKNOWN', details: String(end.error.message ?? '') });
  return result({ code: 0, codeName: 'OK', details: '' });
}
