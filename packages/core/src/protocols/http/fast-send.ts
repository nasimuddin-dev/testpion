import type { Dispatcher } from 'undici';
import type { HttpRequestSpec } from '../../model/types.js';
import { getNetworkPolicy } from '../../net/policy.js';
import { ensureProxyApplied } from '../../net/proxy.js';
import type { CookieJar } from '../../cookies/cookie-jar.js';
import type { Redactor } from '../../util/redact.js';
import { dispatcherFor, prepareHttpRequest } from './client.js';

/**
 * The load generator's way to send a request (planning/jmeter-gap-backlog.md, JM-001): the request is prepared once
 * (URL, headers, authorization, body) and every send hands those bytes to the connection pool and counts what comes
 * back. Nothing is built per request that a load test does not read: no fetch Request / Response / Headers objects, no
 * web streams, no body decoding (the bytes are counted as they arrive, still compressed), no timers (the pool's own
 * header and body timeouts apply), no listener on the run's signal.
 *
 * The same request through executeHttp costs about three times as much of the generator's time, and that time is
 * what limits how much load one machine can produce.
 *
 * Only a request whose bytes are the same on every send takes this way (see `fastHttpSender`); any other keeps
 * executeHttp. A redirect to follow is answered with `redirect: true`, and the caller sends that one the full way.
 */
export interface FastResult {
  status: number;
  /** Bytes of the body as received (compressed when the server compressed it). */
  size: number;
  /** Until the status line and headers arrived. */
  ttfbMs: number;
  totalMs: number;
  /** A redirect the request's settings say to follow: not followed here. */
  redirect?: boolean;
  /** Where that redirect leads (a whole URL). */
  location?: string;
}

/**
 * The request that follows a redirect answer, by the rules executeHttp follows one with: 303 (and a POST answered 301 or 302)
 * goes on as a GET without its body, and the authorization does not travel to another origin.
 */
export function afterRedirect(spec: HttpRequestSpec, status: number, location: string, from: string): HttpRequestSpec {
  const method = spec.method.toUpperCase();
  const asGet = status === 303 ? method !== 'HEAD' : (status === 301 || status === 302) && method === 'POST';
  let elsewhere = true;
  try {
    elsewhere = new URL(location).origin !== from;
  } catch {
    /* not a URL: treated as another origin */
  }
  const dropped = new Set([...(asGet ? ['content-type', 'content-length'] : []), ...(elsewhere ? ['authorization', 'proxy-authorization', 'cookie'] : [])]);
  const next: HttpRequestSpec = { ...spec, url: location, params: undefined, pathVariables: undefined, headers: spec.headers?.filter((h) => !dropped.has(h.key.toLowerCase())) };
  if (asGet) {
    next.method = 'GET';
    next.body = undefined;
  }
  if (elsewhere && next.auth) next.auth = { type: 'none' } as HttpRequestSpec['auth'];
  if (elsewhere && next.cookies) next.cookies = undefined; // the request's own cookies stay with the origin they were written for
  return next;
}

export interface FastSender {
  origin: string;
  send(jar?: CookieJar): Promise<FastResult>;
  /** Abort every request in flight (the run was stopped). */
  abort(reason?: unknown): void;
}

/** Authorizations that are the same bytes on every request (the others sign each request, or answer a challenge). */
const STATIC_AUTH = new Set(['none', 'inherit', 'apiKey', 'basic', 'bearer', 'headers']);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const IDEMPOTENT = new Set(['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE', 'TRACE']);
const DEFAULT_TIMEOUT_MS = 30_000;

/** Why a request cannot take the fast way, or undefined when it can. */
export function fastHttpRefusal(spec: HttpRequestSpec): string | undefined {
  const s = spec.settings ?? {};
  if (spec.auth && !STATIC_AUTH.has(spec.auth.type)) return `its ${spec.auth.type} authorization is computed for each request`;
  if (spec.body && (spec.body.type === 'multipart' || spec.body.type === 'binary')) return 'its body is read from files';
  if (s.retries) return 'it retries';
  if (s.followOriginalMethod || s.followAuthorizationHeader || s.removeRefererOnRedirect) return 'it has redirect options';
  if (s.maxResponseBytes) return 'its response size is limited';
  // every hop is checked against the policy by executeHttp
  if (getNetworkPolicy().blockPrivateNetworks) return 'private networks are blocked (each address is checked)';
  return undefined;
}

interface Controller {
  abort(reason: Error): void;
}

/**
 * A sender for this request, or undefined when it must go through executeHttp. `poolConnections`: as for executeHttp
 * (one connection per virtual user).
 */
export async function fastHttpSender(spec: HttpRequestSpec, opts: { poolConnections?: number; redactor?: Redactor } = {}): Promise<FastSender | undefined> {
  if (fastHttpRefusal(spec)) return undefined;
  await ensureProxyApplied();
  const dispatcher: Dispatcher | undefined = dispatcherFor(spec, undefined, opts.poolConnections);
  if (!dispatcher) return undefined;
  const p = await prepareHttpRequest(spec, { redactor: opts.redactor });
  if (p.body !== undefined && typeof p.body !== 'string') return undefined;
  const s = spec.settings ?? {};
  const follow = s.followRedirects !== false;
  const headers: Record<string, string> = {};
  for (const [k, v] of p.headers.entries()) headers[k] = v;
  // as fetch asks; the body is counted, never decoded
  if (!('accept-encoding' in headers) && !p.leaveOut.includes('accept-encoding')) headers['accept-encoding'] = 'gzip, deflate, br';
  const body = p.body === undefined ? null : Buffer.from(p.body);
  const url = p.url;
  const own = new Set((p.explicitCookie ?? '').split(/;\s*/).map((c) => c.slice(0, Math.max(0, c.indexOf('='))).trim()).filter(Boolean));
  const raw = s.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const timeout = Number.isFinite(raw) && raw > 0 ? raw : 0;
  const base = { origin: url.origin, path: url.pathname + url.search, method: p.method, body, headersTimeout: timeout, bodyTimeout: timeout } as const;
  const idempotent = IDEMPOTENT.has(p.method);
  const live = new Set<Controller>();
  let stoppedWith: Error | undefined;

  const attempt = (jar: CookieJar | undefined, retried: boolean): Promise<FastResult> =>
    new Promise<FastResult>((resolve, reject) => {
      let h = headers;
      if (jar) {
        const cookie = [p.explicitCookie, jar.headerFor(url, own)].filter(Boolean).join('; ');
        if (cookie) h = { ...headers, cookie };
      }
      const t0 = performance.now();
      let status = 0;
      let ttfbMs = 0;
      let size = 0;
      let redirect = false;
      let location: string | undefined;
      let ctl: Controller | undefined;
      dispatcher.dispatch({ ...base, headers: h } as unknown as Dispatcher.DispatchOptions, {
        onRequestStart(controller: Controller) {
          ctl = controller;
          if (stoppedWith) return void controller.abort(stoppedWith); // it was still waiting for a connection when the test stopped
          live.add(controller);
        },
        onResponseStart(_c: Controller, statusCode: number, resHeaders: Record<string, string | string[] | undefined>) {
          status = statusCode;
          ttfbMs = performance.now() - t0;
          if (jar) {
            const set = resHeaders['set-cookie'];
            if (set) jar.storeFromResponse(url, Array.isArray(set) ? set : [set]);
          }
          redirect = follow && REDIRECTS.has(statusCode) && !!resHeaders.location;
          if (redirect) {
            try {
              location = new URL(String(Array.isArray(resHeaders.location) ? resHeaders.location[0] : resHeaders.location), url).href;
            } catch {
              /* an address that cannot be read: the caller sends the request the full way */
            }
          }
        },
        onResponseData(_c: Controller, chunk: Buffer) {
          size += chunk.length;
        },
        onResponseEnd() {
          if (ctl) live.delete(ctl);
          resolve({ status, size, ttfbMs, totalMs: performance.now() - t0, ...(redirect ? { redirect, ...(location ? { location } : {}) } : {}) });
        },
        onResponseError(_c: Controller, error: Error) {
          if (ctl) live.delete(ctl);
          // a pooled connection the server had already closed: the request never reached it, so it goes once more (as executeHttp does)
          const code = (error as { code?: string }).code;
          if (!retried && !status && idempotent && (code === 'UND_ERR_SOCKET' || code === 'ECONNRESET' || code === 'EPIPE')) return void attempt(jar, true).then(resolve, reject);
          reject(error);
        },
      } as unknown as Dispatcher.DispatchHandler);
    });

  return {
    origin: url.origin,
    send: (jar) => attempt(jar, false),
    abort(reason) {
      const err = reason instanceof Error ? reason : Object.assign(new Error('Request cancelled'), { name: 'AbortError' });
      stoppedWith = err;
      for (const c of [...live]) c.abort(err);
      live.clear();
    },
  };
}
