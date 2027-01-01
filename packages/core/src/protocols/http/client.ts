import { assertHostPath, assertUrlAllowed, getNetworkPolicy } from '../../net/policy.js';
import { ENGINE_VERSION } from '../../version.js';
import { currentNet, ensureProxyApplied, proxyUrl } from '../../net/proxy.js';
import { currentSourceAddress } from '../../net/source-address.js';
import { createWriteStream, openAsBlob, readFileSync, mkdirSync, rmSync, type WriteStream } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { subscribe } from 'node:diagnostics_channel';
import { STATUS_CODES } from 'node:http';
import { endAndClose } from '../../storage/fsutil.js';
import { omittedHeaders, withoutJsonComments } from '@testpion/shared';
import type { Dispatcher } from 'undici';
import type { BodyConfig, HttpRequestSpec, HttpResponseData, KeyValue, TimelinePhase } from '../../model/types.js';
import { ApsError, normalizeError } from '../../errors.js';
import { unansweredError } from '../../vars/unanswered.js';
import { applyAuth, dpopKeyOf, type AuthContext } from './auth.js';
import { dpopProof } from './oauth-dpop.js';
import { digestAuthorization, parseDigestChallenge, signAwsV4, signOAuth1 } from './signing.js';
import { hawkAuthorization } from './hawk.js';
import { edgeGridAuthorization } from './edgegrid.js';
import { redactSignatureBase, signMessage } from './message-signature.js';
import { negotiateAuthorization } from './negotiate.js';
import { ntlmAuthenticate, ntlmNegotiate, ntlmTokenOf, parseNtlmChallenge } from './ntlm.js';
import { isEventStream, SseParser, type SseEvent } from './sse.js';
import { watchSend } from './socket-timing.js';

/** Events kept per SSE response (the stream itself can be endless). */
const MAX_SSE_EVENTS = 10_000;
/** ...and at most this many characters of event data kept (10,000 events of 1 MB each were 10 GB); the rest are counted, not kept. */
const MAX_SSE_EVENT_CHARS = 32 * 1024 * 1024;
import type { Redactor } from '../../util/redact.js';
import { shortId } from '../../util/ids.js';
import { levenshtein } from '../../util/text-distance.js';
import type { CookieJar } from '../../cookies/cookie-jar.js';

const DEFAULT_MAX_PREVIEW = 2 * 1024 * 1024;

export interface HttpExecOptions extends AuthContext {
  signal?: AbortSignal;
  /** The curl that makes Kerberos tickets, instead of the system's (tests). */
  kerberosCurl?: { file: string; args?: string[] };
  /** When set, the full response body is streamed to a file in this directory. */
  payloadDir?: string;
  /** A pool of at least this many connections per origin (a load test with more virtual users than the shared pool's 256 would queue the rest inside undici, counted as server time). */
  poolConnections?: number;
  maxPreviewBytes?: number;
  /** Receives decoded chunks while the body streams (SSE, chunked responses). */
  onChunk?: (chunk: string) => void;
  /** Called once the final response's status and headers have arrived, before the body is read. */
  onResponseStart?: (status: number, headers: Headers) => void;
  /** Receives each Server-Sent Event as it arrives (text/event-stream responses). */
  onSseEvent?: (event: SseEvent) => void;
  redactor?: Redactor;
  /** Skip body preview decoding entirely (load testing). */
  discardBody?: boolean;
  /** Workspace cookie jar: matching cookies are sent and Set-Cookie responses stored (also across redirects). */
  cookieJar?: CookieJar;
  /** The variable names defined where the request was resolved: a `{{name}}` left in the host names the one it likely meant. */
  variableNames?: () => string[];
  /**
   * How long one attempt may take, in ms (until its body has arrived; for an event stream, until the stream starts).
   * Default: the request's `settings.timeoutMs`, else DEFAULT_HTTP_TIMEOUT_MS. 0: no timeout.
   */
  timeoutMs?: number;
}

/** The timeout of a request that sets none (and whose caller passes none). */
const DEFAULT_HTTP_TIMEOUT_MS = 30_000;

export interface PreparedRequest {
  method: string;
  url: string;
  headers: Array<[string, string]>;
  bodyPreview?: string;
}

// undici (fetch, its connection pools) loads with the first request, not at startup
let undiciMod: Promise<typeof import('undici')> | undefined;
const undici = () => (undiciMod ??= import('undici'));

/** The shared pool's connections per origin (net/proxy.ts). */
const BASE_POOL_CONNECTIONS = 256;

/** The pool a run with this many concurrent requests needs when the shared one is too small: a multiple of 256, or undefined when the shared pool does. */
export function widePoolSize(connections: number | undefined): number | undefined {
  return connections && connections > BASE_POOL_CONNECTIONS ? Math.ceil(connections / BASE_POOL_CONNECTIONS) * BASE_POOL_CONNECTIONS : undefined;
}

/** Connection pools by TLS / proxy settings: at most this many are kept, the least recently used is closed (a host that serves many users with different client certificates must not collect pools without end). */
const DISPATCHERS_MAX = 64;
const dispatchers = new Map<string, Dispatcher>(); // bounded: DISPATCHERS_MAX, least recently used

// the protocol each connection negotiated (ALPN), by origin: how an HTTP/2 response is recognised
const alpnByOrigin = new Map<string, string>(); // bounded: cleared above 500 origins
subscribe('undici:client:connected', (message) => {
  const m = message as { connectParams?: { protocol?: string; host?: string }; socket?: { alpnProtocol?: string | false } };
  if (!m.connectParams?.host || m.connectParams.protocol !== 'https:') return;
  if (alpnByOrigin.size > 500) alpnByOrigin.clear();
  const origin = `https://${m.connectParams.host}`;
  // an HTTP/1.1-only request's connection doesn't mean the server lost HTTP/2
  if (alpnByOrigin.get(origin) === 'h2' && m.socket?.alpnProtocol !== 'h2') return;
  alpnByOrigin.set(origin, m.socket?.alpnProtocol || 'http/1.1');
});

/** A request's unix socket (or Windows named pipe): a way into this machine, so not where private networks are refused. */
function localSocketPath(path: string): string {
  const policy = getNetworkPolicy();
  if (policy.blockPrivateNetworks) throw new ApsError('ConfigurationError', 'Blocked by the network policy: a request to a unix socket reaches this machine itself', { suggestions: ['This TestPion server only allows requests to public internet addresses.'] });
  // a socket is a way to a program of this machine (the Docker socket starts containers): not where programs are refused
  if (!policy.allowProcesses) throw new ApsError('ConfigurationError', 'Blocked by the policy of this server: a request to a unix socket talks to a program on this machine', { suggestions: ['This TestPion server does not start or reach local programs.'] });
  // Windows: a named pipe of this computer only. \\server\pipe\name is a pipe on another computer, reached over the network
  // with the Windows account of the person (past the proxy and the network policy)
  if (process.platform === 'win32' && !/^[\\/]{2}[.?][\\/]pipe[\\/][^\\/]/i.test(path))
    throw new ApsError('ValidationError', `"${path.slice(0, 80)}" is not a named pipe of this computer`, { suggestions: ['On Windows the socket is a named pipe, written \\\\.\\pipe\\name.'] });
  // a file of the host computer, like a certificate: only inside the user's own folder where local files are off
  return assertHostPath(path, 'Unix socket');
}

/** Reuse connection pools per TLS / proxy / HTTP version configuration (the app-wide proxy settings apply; see net/proxy.ts). */
export function dispatcherFor(spec: HttpRequestSpec, pool?: Record<string, unknown>, connections?: number): Dispatcher | undefined {
  const s = spec.settings ?? {};
  if (s.socketPath?.trim()) localSocketPath(s.socketPath.trim()); // refused before a pool made earlier is found
  const wide = widePoolSize(connections);
  if (wide && !pool) pool = { connections: wide, pipelining: 1, keepAliveTimeout: 10_000, shared: wide };
  // (a pool of its own, e.g. one connection for NTLM, is never shared: see executeHttpAttempt)
  const net = currentNet(); // this call's session: its proxy, its trusted certificates, its pools
  // a load test's user with an address of its own (net/source-address.ts): pools of that address
  const from = currentSourceAddress();
  if (!from && !wide && !pool && !s.insecure && !s.proxy && !s.socketPath?.trim() && !s.clientCert && !s.http1Only && !s.tlsMinVersion && !s.tlsMaxVersion && !s.ciphers?.trim()) return net.baseDispatcher();
  const key = JSON.stringify([from, net.id, wide, net.generation, s.insecure, s.proxy, s.socketPath?.trim(), s.clientCert, !!s.http1Only, s.tlsMinVersion, s.tlsMaxVersion, s.ciphers?.trim()]);
  let d = pool && !wide ? undefined : dispatchers.get(key);
  if (d) {
    // most recently used last
    dispatchers.delete(key);
    dispatchers.set(key, d);
  }
  if (!d) {
    const connect: Record<string, unknown> = {};
    if (s.insecure) connect.rejectUnauthorized = false;
    if (s.socketPath?.trim()) connect.socketPath = localSocketPath(s.socketPath.trim());
    if (s.tlsMinVersion) connect.minVersion = s.tlsMinVersion;
    if (s.tlsMaxVersion) connect.maxVersion = s.tlsMaxVersion;
    if (s.ciphers?.trim()) connect.ciphers = s.ciphers.trim();
    if (s.clientCert) {
      connect.cert = readFileSync(assertHostPath(s.clientCert.certPath, 'Client certificate'));
      connect.key = readFileSync(assertHostPath(s.clientCert.keyPath, 'Client certificate key'));
      if (s.clientCert.caPath) connect.ca = readFileSync(assertHostPath(s.clientCert.caPath, 'Client certificate CA'));
      if (s.clientCert.passphrase) connect.passphrase = s.clientCert.passphrase;
    }
    const { shared: _shared, ...poolOptions } = (pool ?? {}) as Record<string, unknown>;
    d = net.makeDispatcher(connect, s.proxy, { ...(s.http1Only ? { allowH2: false } : {}), ...poolOptions, ...(from ? { localAddress: from } : {}) }); // (undici: the pool's address, handed to every connect)
    if (!pool || wide) {
      dispatchers.set(key, d);
      while (dispatchers.size > DISPATCHERS_MAX) {
        const oldest = dispatchers.keys().next().value!;
        const old = dispatchers.get(oldest);
        dispatchers.delete(oldest);
        // a graceful close: requests in flight on it finish first
        void old?.close().catch(() => undefined);
      }
    }
  }
  return d;
}

/** Names of `:name` path segments in a URL, e.g. `/users/:id/posts/:postId` → ["id", "postId"]. */
export { pathVariableNames } from '@testpion/shared';

/** Replace `/:name` path segments with their (URL-encoded) values. Unknown names are left as-is. */
export function applyPathVariables(url: string, vars?: KeyValue[], encode = true): string {
  if (!vars?.length) return url;
  const map = new Map(vars.filter((v) => v.enabled !== false && v.key).map((v) => [v.key, v.value]));
  const m = /^([a-z][a-z0-9+.-]*:\/\/[^/]*)?(.*)$/i.exec(url)!;
  const [head = '', rest = ''] = [m[1], m[2]];
  const q = rest.search(/[?#]/);
  const path = q >= 0 ? rest.slice(0, q) : rest;
  const tail = q >= 0 ? rest.slice(q) : '';
  return head + path.replace(/\/:([A-Za-z_][\w-]*)/g, (whole, name: string) => (map.has(name) ? '/' + (encode ? encodeURIComponent(map.get(name)!) : map.get(name)!) : whole)) + tail;
}

/** The closest defined name to a missing one: the same name in another case first, then one or two letters off. */
function closestName(name: string, known: string[]): string | undefined {
  const lower = name.toLowerCase();
  const same = known.find((k) => k.toLowerCase() === lower);
  if (same) return same;
  const best = known.map((k) => ({ k, d: levenshtein(lower, k.toLowerCase()) })).sort((a, b) => a.d - b.d)[0];
  return best && best.d <= 2 && best.d < name.length / 2 ? best.k : undefined;
}

/**
 * A `{{variable}}` still in the URL's scheme or host once variables are filled in: the request cannot reach anything
 * (the lookup fails with ENOTFOUND {{name}}), so it is not sent, and the error names the variable, the defined name
 * it most likely meant, and where to set it. `known` are the names defined in any scope.
 */
export function unresolvedHostError(url: string, known: string[] = []): ApsError | undefined {
  const head = /^([a-z][a-z0-9+.-]*:\/\/)?[^/?#]*/i.exec(url.trim())?.[0] ?? '';
  const name = /\{\{\s*([^{}\s]+)\s*\}\}/.exec(head)?.[1];
  if (!name || name.startsWith('$') || name.startsWith('?')) return undefined;
  const meant = closestName(name, known);
  return new ApsError('ConfigurationError', `{{${name}}} has no value`, {
    why: `The URL starts with {{${name}}}, but no variable named "${name}" is set in the selected environment, the collection or the globals, so the request was not sent.`,
    suggestions: [
      ...(meant ? [`Did you mean {{${meant}}}? Variable names are case-sensitive: rename it in the URL, or add "${name}" as well.`] : []),
      `Choose an environment that defines ${name} in the top bar, or add ${name} to the current environment.`,
      `Or set it on the collection (its Variables tab) or as a global, so every environment has it.`,
    ],
    details: { setup: { variable: name, ...(meant ? { meant } : {}) } },
  });
}

export function buildUrl(raw: string, params?: KeyValue[], pathVariables?: KeyValue[], opts: { encode?: boolean } = {}): URL {
  const encode = opts.encode !== false;
  let s = applyPathVariables(raw.trim(), pathVariables, encode);
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `http://${s}`;
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    throw new ApsError('ConfigurationError', `Invalid URL: ${raw}`, {
      suggestions: ['Check for unresolved {{variables}} in the URL.', 'Make sure the selected environment defines the base URL.'],
    });
  }
  const on = (params ?? []).filter((p) => p.enabled !== false && p.key);
  if (encode) for (const p of on) url.searchParams.append(p.key, p.value);
  // as typed: the URL parser still escapes what can't be sent (spaces, non-ASCII) but keeps + / ? = & etc.
  else if (on.length) url.search = [url.search.replace(/^\?/, ''), ...on.map((p) => `${p.key}=${p.value}`)].filter(Boolean).join('&');
  return url;
}

async function buildBody(body: BodyConfig | undefined, headers: Headers): Promise<{ body?: unknown; preview?: string }> {
  if (!body || body.type === 'none') return {};
  const setCT = (ct: string) => {
    if (!headers.has('content-type')) headers.set('content-type', ct);
  };
  switch (body.type) {
    case 'json': {
      setCT('application/json');
      const json = withoutJsonComments(body.content);
      return { body: json, preview: json };
    }
    case 'xml':
      setCT('application/xml');
      return { body: body.content, preview: body.content };
    case 'html':
      setCT('text/html');
      return { body: body.content, preview: body.content };
    case 'text':
      setCT('text/plain');
      return { body: body.content, preview: body.content };
    case 'form-urlencoded': {
      const f = new URLSearchParams();
      for (const kv of body.fields) if (kv.enabled !== false && kv.key) f.append(kv.key, kv.value);
      setCT('application/x-www-form-urlencoded');
      const s = f.toString();
      return { body: s, preview: s };
    }
    case 'multipart': {
      const fd = new (await undici()).FormData();
      const preview: string[] = [];
      for (const f of body.fields) {
        if (f.enabled === false || !f.key) continue;
        if (f.kind === 'file') {
          // a file of the host computer, like a certificate: only inside the user's own folder where local files are off
          const blob = await openAsBlob(assertHostPath(f.value, 'Body file'), { type: f.contentType });
          fd.append(f.key, blob, basename(f.value));
          preview.push(`${f.key}=@${basename(f.value)} (${blob.size} bytes)`);
        } else {
          fd.append(f.key, f.value);
          preview.push(`${f.key}=${f.value}`);
        }
      }
      // content-type with boundary is set by fetch
      headers.delete('content-type');
      return { body: fd, preview: preview.join('\n') };
    }
    case 'binary': {
      const blob = await openAsBlob(assertHostPath(body.filePath, 'Body file'));
      setCT(body.contentType ?? 'application/octet-stream');
      return { body: blob, preview: `<binary ${basename(body.filePath)} ${blob.size} bytes>` };
    }
  }
}

function parseSetCookie(h: string): { name: string; value: string; attributes: Record<string, string> } {
  const [pair, ...attrs] = h.split(';');
  const eq = (pair ?? '').indexOf('=');
  const attributes: Record<string, string> = {};
  for (const a of attrs) {
    const i = a.indexOf('=');
    const k = (i < 0 ? a : a.slice(0, i)).trim();
    if (k) attributes[k] = i < 0 ? 'true' : a.slice(i + 1).trim();
  }
  return { name: (pair ?? '').slice(0, eq).trim(), value: (pair ?? '').slice(eq + 1).trim(), attributes };
}

/**
 * Prepare a request without sending it (used for "code snippet"/preview and by the executor).
 * The spec must already have variables resolved.
 */
export async function prepareHttpRequest(spec: HttpRequestSpec, opts: HttpExecOptions = {}) {
  const url = buildUrl(spec.url, spec.params, spec.pathVariables, { encode: spec.settings?.encodeUrl });
  const headers = new Headers();
  for (const h of spec.headers ?? []) if (h.enabled !== false && h.key) headers.append(h.key, h.value);
  const cookies = (spec.cookies ?? []).filter((c) => c.enabled !== false && c.key).map((c) => `${c.key}=${c.value}`);
  if (cookies.length) headers.set('cookie', [headers.get('cookie'), ...cookies].filter(Boolean).join('; '));
  // the request's own cookies win over jar cookies with the same name
  const explicitCookie = headers.get('cookie') ?? undefined;
  if (opts.cookieJar) setJarCookies(headers, opts.cookieJar, url, explicitCookie);
  const omit = omittedHeaders(spec.settings?.omitHeaders);
  if (!headers.has('user-agent') && !omit.includes('user-agent')) headers.set('user-agent', `TestPion/${ENGINE_VERSION}`);
  if (!headers.has('accept') && !omit.includes('accept')) headers.set('accept', '*/*');
  await applyAuth(spec.auth, headers, url, opts);
  // what a header row or the authorization wrote is sent: only the client's own additions are left out
  const leaveOut = omit.filter((n) => !headers.has(n));
  const { body, preview } = await buildBody(spec.body, headers);
  if (leaveOut.includes('content-type')) headers.delete('content-type'); // (before anything is signed)
  const method = (spec.method || 'GET').toUpperCase();
  let sent = method === 'GET' || method === 'HEAD' ? undefined : body;
  if (spec.auth?.type === 'oauth1') {
    signOAuth1(method, url, headers, sent, spec.auth);
    opts.redactor?.addSecret(headers.get('authorization') ?? undefined);
  }
  if (spec.auth?.type === 'awsv4') {
    // a file body is signed by its bytes: only S3 takes a request whose payload is not signed (UNSIGNED-PAYLOAD), every other
    // service compares the signature with the hash of what arrived. (A form with files has no bytes before it is sent.)
    const file = spec.auth.service !== 's3' && typeof Blob !== 'undefined' && sent instanceof Blob && sent.size <= MAX_SIGNED_FILE_BYTES ? Buffer.from(await sent.arrayBuffer()) : undefined;
    signAwsV4(method, url, headers, file ?? sent, spec.auth);
    opts.redactor?.addSecret(headers.get('authorization') ?? undefined);
  }
  // Hawk and EdgeGrid sign what is sent: a body that is a form or a file (not text or bytes) is left out of the signature
  const signable = typeof sent === 'string' || Buffer.isBuffer(sent) ? sent : undefined;
  if (spec.auth?.type === 'hawk') {
    headers.set('authorization', hawkAuthorization(method, url, signable, headers.get('content-type') ?? '', spec.auth));
    opts.redactor?.addSecret(headers.get('authorization') ?? undefined);
  }
  if (spec.auth?.type === 'edgegrid') {
    headers.set('authorization', edgeGridAuthorization(method, url, headers, signable, spec.auth));
    opts.redactor?.addSecret(headers.get('authorization') ?? undefined);
  }
  let signatureBase: string | undefined;
  if (spec.auth?.type === 'httpsig') {
    const { FormData: Form, Response: Res } = await undici();
    if (sent instanceof Form) {
      // a form with files is written out here, so that what is signed is what is sent (its boundary is part of both)
      const written = new Res(sent);
      headers.set('content-type', written.headers.get('content-type')!);
      sent = Buffer.from(await written.arrayBuffer());
    }
    const signed = await signMessage(method, url, headers, sent, spec.auth);
    signatureBase = signed.base;
    opts.redactor?.addSecret(signed.signature);
  }
  return { signatureBase, url, headers, body: sent, bodyPreview: preview, method, explicitCookie, leaveOut };
}

/**
 * A way to the connections that drops these headers (lowercase names) as a request goes out: fetch adds some of its own
 * (Accept-Language, Sec-Fetch-Mode, Accept-Encoding, a User-Agent, the type of a text body) and has no way to be told not to.
 */
function withoutHeaders(to: Dispatcher | undefined, names: string[]): Dispatcher | undefined {
  if (!to || !names.length) return to;
  const drop = new Set(names);
  return {
    dispatch: (o: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler) =>
      to.dispatch({ ...o, headers: Object.fromEntries(Object.entries((o.headers ?? {}) as Record<string, string>).filter(([k]) => !drop.has(k.toLowerCase()))) }, handler),
  } as unknown as Dispatcher;
}

function setJarCookies(headers: Headers, jar: CookieJar, url: URL, explicitCookie: string | undefined): void {
  const own = new Set((explicitCookie ?? '').split(/;\s*/).map((p) => p.slice(0, Math.max(0, p.indexOf('='))).trim()).filter(Boolean));
  const value = [explicitCookie, jar.headerFor(url, own)].filter(Boolean).join('; ');
  if (value) headers.set('cookie', value);
  else headers.delete('cookie');
}

const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);
/** The largest file body read into memory to be hashed for an AWS signature (a larger one is sent unsigned, as before). */
const MAX_SIGNED_FILE_BYTES = 64 * 1024 * 1024;

/**
 * The headers of a request that carry its credentials besides Authorization and Cookie: the API key header, the headers of a
 * "headers" auth, the session token of an AWS signature. They stay with the origin the request was written for.
 */
function credentialHeaderNames(auth: HttpRequestSpec['auth']): string[] {
  if (auth?.type === 'apiKey') return auth.in === 'query' || !auth.key ? [] : [auth.key];
  if (auth?.type === 'headers') return auth.headers.filter((h) => h.enabled !== false && h.key).map((h) => h.key);
  if (auth?.type === 'awsv4') return ['x-amz-security-token'];
  if (auth?.type === 'httpsig') return ['signature', 'signature-input'];
  return [];
}

/**
 * The wait before a retry: the server's Retry-After when it gave one (exact), else base * 2^attempt capped at 10 s, spread over its upper
 * half when `jitter` is on (so workers that failed together do not retry at the same instant against a server that just said 429).
 */
export function retryDelayMs(base: number, attempt: number, retryAfterMs?: number, jitter = true, random: () => number = Math.random): number {
  if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) return Math.min(10_000, retryAfterMs);
  const exp = Math.min(10_000, base * 2 ** attempt);
  return jitter ? Math.round(exp / 2 + (random() * exp) / 2) : exp;
}

/** Execute an HTTP request, streaming the response with bounded memory. */
export async function executeHttp(spec: HttpRequestSpec, opts: HttpExecOptions = {}): Promise<{ response: HttpResponseData; prepared: PreparedRequest }> {
  const unresolved = unresolvedHostError(spec.url, opts.variableNames?.());
  if (unresolved) throw unresolved;
  const unanswered = unansweredError([spec.url, spec.params, spec.pathVariables, spec.headers, spec.auth, spec.body]);
  if (unanswered) throw unanswered;
  if (spec.settings?.disableCookieJar && opts.cookieJar) opts = { ...opts, cookieJar: undefined };
  const retries = Math.max(0, Math.min(5, Math.floor(spec.settings?.retries ?? 0)));
  if (!retries) return executeHttpOnce(spec, opts);
  const method = (spec.method || 'GET').toUpperCase();
  const safe = !['POST', 'PATCH'].includes(method);
  const base = Math.max(0, spec.settings?.retryDelayMs ?? 500);
  const wait = (attempt: number, retryAfter?: string | null) => {
    const ra = retryAfter ? (/^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now()) : NaN;
    const ms = retryDelayMs(base, attempt, Number.isFinite(ra) ? ra : undefined, spec.settings?.retryJitter !== false);
    return new Promise<void>((resolve, reject) => {
      const signal = opts.signal;
      if (signal?.aborted) return reject(new ApsError('CancelledError', 'Request cancelled'));
      // the listener goes when the wait ends: a long-lived signal (a whole run) must not keep every request reachable
      const onAbort = () => {
        clearTimeout(t);
        reject(new ApsError('CancelledError', 'Request cancelled'));
      };
      const t = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  };
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await executeHttpOnce(spec, opts);
      const retryable = safe && (r.response.status === 429 || r.response.status >= 500);
      if (retryable && attempt < retries) {
        await wait(attempt, r.response.headers.find(([k]) => k.toLowerCase() === 'retry-after')?.[1]);
        continue;
      }
      r.response.attempts = attempt + 1;
      return r;
    } catch (e) {
      const kind = normalizeError(e).kind;
      if (opts.signal?.aborted || attempt >= retries) throw e;
      // a refused / reset connection never reached the server; a timeout might have, so only safe methods retry it
      const retryable = kind === 'NetworkError' || (safe && kind === 'TimeoutError');
      if (!retryable) throw e;
      await wait(attempt);
    }
  }
}

/**
 * One attempt, within the request's timeout: the caller's signal and the timer abort it, and the timer stops once an
 * event stream has started (a stream may stay open for as long as the user wants). Listeners on the caller's signal
 * are removed when the attempt ends.
 */
async function executeHttpOnce(spec: HttpRequestSpec, opts: HttpExecOptions = {}): Promise<{ response: HttpResponseData; prepared: PreparedRequest }> {
  const raw = opts.timeoutMs ?? spec.settings?.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const timeoutMs = Number.isFinite(raw) && raw > 0 ? raw : 0;
  if (!timeoutMs) return executeHttpAttempt(spec, opts);
  const ctrl = new AbortController();
  // made when the timer fires, not for every request (an error captures a stack: a load test sends thousands a second)
  let timeoutError: ApsError | undefined;
  const timer = setTimeout(() => {
    timeoutError = new ApsError('TimeoutError', `Request timed out after ${timeoutMs} ms`, {
      why: `The server did not answer within ${timeoutMs} ms.`,
      suggestions: ['Increase the timeout in the request settings (or Settings ▸ default timeout).', 'Check whether the server is overloaded or the URL points at the right host.'],
      details: { timeoutMs },
    });
    ctrl.abort(timeoutError);
  }, timeoutMs);
  const outer = opts.signal;
  const onAbort = () => ctrl.abort(outer?.reason);
  if (outer?.aborted) onAbort();
  else outer?.addEventListener('abort', onAbort, { once: true });
  try {
    return await executeHttpAttempt(spec, {
      ...opts,
      signal: ctrl.signal,
      onResponseStart: (status, headers) => {
        if (isEventStream(headers.get('content-type'))) clearTimeout(timer);
        opts.onResponseStart?.(status, headers);
      },
    });
  } catch (e) {
    if (timeoutError && ctrl.signal.reason === timeoutError && !outer?.aborted) throw timeoutError;

    throw e;
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener('abort', onAbort);
  }
}

/**
 * One attempt. NTLM authenticates a CONNECTION (negotiate, challenge and authenticate are three messages on one socket),
 * so its requests get a pool of their own with a single connection, closed when the attempt ends.
 */
async function executeHttpAttempt(spec: HttpRequestSpec, opts: HttpExecOptions = {}): Promise<{ response: HttpResponseData; prepared: PreparedRequest }> {
  if (spec.auth?.type !== 'ntlm') return executeHttpAttemptOn(spec, opts);
  await ensureProxyApplied();
  const agent = dispatcherFor(spec, { connections: 1, pipelining: 1, allowH2: false, keepAliveTimeout: 5000 });
  try {
    return await executeHttpAttemptOn(spec, opts, agent);
  } finally {
    void agent?.close().catch(() => undefined);
  }
}

const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE', 'TRACE']);
/** undici reports a connection closed under a request as UND_ERR_SOCKET ("other side closed"); a reset or broken pipe is the same event. */
function isStaleConnectionError(e: unknown): boolean {
  const code = (e as { cause?: { code?: string }; code?: string } | undefined)?.cause?.code ?? (e as { code?: string } | undefined)?.code;
  return code === 'UND_ERR_SOCKET' || code === 'ECONNRESET' || code === 'EPIPE';
}
/** A body that can be written again: not a stream. */
function isReplayableBody(body: unknown): boolean {
  return body === undefined || body === null || typeof body === 'string' || body instanceof Uint8Array || body instanceof ArrayBuffer || (typeof Blob !== 'undefined' && body instanceof Blob) || body instanceof URLSearchParams || (typeof FormData !== 'undefined' && body instanceof FormData);
}

async function executeHttpAttemptOn(spec: HttpRequestSpec, opts: HttpExecOptions, pool?: Dispatcher): Promise<{ response: HttpResponseData; prepared: PreparedRequest }> {
  const t0 = performance.now();
  const timeline: TimelinePhase[] = [];
  const mark = (name: string, start: number) => timeline.push({ name, startMs: round(start - t0), durationMs: round(performance.now() - start) });

  const { url, headers, body, bodyPreview, method, explicitCookie, leaveOut, signatureBase: signedFirst } = await prepareHttpRequest(spec, opts);
  let signatureBase = signedFirst;
  mark('prepare', t0);
  const redact = (s: string) => opts.redactor?.redactUrl(s) ?? s;
  const prepared: PreparedRequest = {
    method,
    url: redact(url.toString()),
    headers: [...headers.entries()].map(([k, v]) => [k, v] as [string, string]),
    bodyPreview: bodyPreview && bodyPreview.length > 64 * 1024 ? bodyPreview.slice(0, 64 * 1024) + '…' : bodyPreview,
  };
  if (opts.redactor) prepared.headers = opts.redactor.redact(prepared.headers);

  const s = spec.settings ?? {};
  const jar = opts.cookieJar;
  const follow = s.followRedirects !== false;
  let tSend = performance.now();
  // With a cookie jar, redirects are followed here so cookies set by each hop (login flows) are kept.
  let current = url;
  let curMethod = method;
  let curBody = body;
  let hops = 0;
  const redirects: NonNullable<HttpResponseData['redirects']> = [];
  let tHop = tSend;
  let digestAnswered = false;
  // DPoP: every request (and every redirect hop) carries a proof for its own method and address; a server's nonce is answered once
  const dpop = spec.auth?.type === 'oauth2' && spec.auth.dpop ? spec.auth : undefined;
  const dpopToken = dpop ? (headers.get('authorization') ?? '').replace(/^\S+\s+/, '') : '';
  let dpopNonce: string | undefined;
  let dpopNonceAnswered = false;
  // NTLM: stage 1 sends the negotiate message without the body, stage 2 (after the server's challenge) the real request
  const ntlm = spec.auth?.type === 'ntlm' ? spec.auth : undefined;
  let ntlmStage: 0 | 1 | 2 = ntlm ? 1 : 0;
  if (ntlm) headers.set('authorization', `NTLM ${ntlmNegotiate(ntlm)}`);
  let res;
  // Redirects are always followed here, hop by hop (never inside undici): every hop is checked against the network policy, takes
  // the cookies of its own address, and gets the request's credentials only while it stays on the origin they were written for.
  // The request's own Cookie header, until a redirect leaves that origin
  let ownCookie = explicitCookie;
  // a request's own proxy is a connection like any other: not to an address of this computer or its network where those are blocked
  if (s.proxy?.trim()) {
    try {
      await assertUrlAllowed(proxyUrl(s.proxy));
    } catch (e) {
      if (e instanceof ApsError) throw e; // (a proxy that is not a URL is reported when the connection is made)
    }
  }
  // the connection the (first) request goes over: DNS, TCP and TLS phases when it is a new one
  let watch = watchSend(url, method);
  let staleRetried = false;
  // undici loads with the first request, with the app's proxy and certificate settings applied
  await ensureProxyApplied();
  const { fetch: undiciFetch } = await undici();
  for (;;) {
    await assertUrlAllowed(current);
    // (only a token the server bound goes with a proof: one it gave as a plain Bearer token is sent as such)
    if (dpop && /^dpop\s/i.test(headers.get('authorization') ?? '')) headers.set('dpop', dpopProof({ key: dpopKeyOf(dpop, opts.redactor), method: curMethod, url: current.href, accessToken: dpopToken, nonce: dpopNonce }));
    else if (dpop) headers.delete('dpop');
    // Kerberos: a ticket is good for one request, and only for the host it was made for; none for another origin a redirect names
    if (spec.auth?.type === 'kerberos' && (current.origin === url.origin || s.followAuthorizationHeader)) {
      const ticket = await negotiateAuthorization(current, { signal: opts.signal, curl: opts.kerberosCurl });
      opts.redactor?.addSecret(ticket.slice(10));
      headers.set('authorization', ticket);
    }
    try {
      res = await undiciFetch(current, {
        method: curMethod,
        headers: headers as unknown as Record<string, string>,
        body: (ntlmStage === 1 ? undefined : curBody) as never,
        redirect: 'manual',
        signal: opts.signal,
        dispatcher: withoutHeaders(pool ?? dispatcherFor(spec, undefined, opts.poolConnections), leaveOut),
        // duplex is required by undici for streamed (Blob/FormData) bodies
        ...({ duplex: 'half' } as object),
      });
    } catch (e) {
      // A pooled connection the server had already closed (its keep-alive timer ran out, a load balancer recycled it): the
      // request never reached the server, so a request that can be sent again goes once more over a new connection, as a
      // browser does. (A busy machine lost one request of thousands this way.)
      const sentOver = watch.result();
      if (!staleRetried && !opts.signal?.aborted && sentOver?.times && sentOver.times.created < tSend - 1 && isStaleConnectionError(e) && IDEMPOTENT_METHODS.has(curMethod) && isReplayableBody(curBody)) {
        staleRetried = true;
        watch.stop();
        watch = watchSend(current, curMethod);
        tSend = performance.now();
        continue;
      }
      watch.stop();
      throw e;
    }
    // NTLM: the server's challenge (message 2) is answered on the same connection; a server that does not challenge
    // (it needs no auth) keeps this response
    if (ntlm && ntlmStage === 1) {
      ntlmStage = 2;
      const token = res.status === 401 ? ntlmTokenOf(res.headers.get('www-authenticate')) : undefined;
      if (token) {
        jar?.storeFromResponse(current, res.headers.getSetCookie());
        await res.body?.cancel().catch(() => undefined);
        const answer = ntlmAuthenticate(ntlm, parseNtlmChallenge(token));
        opts.redactor?.addSecret(answer);
        headers.set('authorization', `NTLM ${answer}`);
        continue;
      }
      // No challenge (the address needs no NTLM): the first message went without the body, so this answer is to a request nobody
      // wrote. The real request is sent now, with its body. (A redirect that is followed sends it on by itself.)
      const moves = follow && REDIRECT_CODES.has(res.status) && !!res.headers.get('location');
      if (curBody !== undefined && curBody !== null && isReplayableBody(curBody) && !moves) {
        jar?.storeFromResponse(current, res.headers.getSetCookie());
        await res.body?.cancel().catch(() => undefined);
        headers.delete('authorization');
        continue;
      }
    }
    if (dpop && res.status === 401 && !dpopNonceAnswered && res.headers.get('dpop-nonce') && /use_dpop_nonce/i.test(res.headers.get('www-authenticate') ?? '') && isReplayableBody(curBody)) {
      dpopNonceAnswered = true;
      dpopNonce = res.headers.get('dpop-nonce')!;
      jar?.storeFromResponse(current, res.headers.getSetCookie());
      await res.body?.cancel().catch(() => undefined);
      continue;
    }
    // Digest: answer the server's challenge once, on the same URL
    if (spec.auth?.type === 'digest' && res.status === 401 && !digestAnswered) {
      const challenge = parseDigestChallenge(res.headers.get('www-authenticate'));
      if (challenge) {
        digestAnswered = true;
        jar?.storeFromResponse(current, res.headers.getSetCookie());
        await res.body?.cancel().catch(() => undefined);
        const answer = digestAuthorization(challenge, { username: spec.auth.username, password: spec.auth.password, method: curMethod, uri: current.pathname + current.search });
        opts.redactor?.addSecret(answer);
        headers.set('authorization', answer);
        continue;
      }
    }
    jar?.storeFromResponse(current, res.headers.getSetCookie());
    const location = res.headers.get('location');
    if (!follow || !REDIRECT_CODES.has(res.status) || !location || hops >= (s.maxRedirects ?? 20)) break;
    await res.body?.cancel().catch(() => undefined);
    const next = new URL(location, current);
    redirects.push({ status: res.status, method: curMethod, url: redact(current.toString()), location: redact(next.toString()), durationMs: round(performance.now() - tHop) });
    tHop = performance.now();
    if (res.status === 303 ? curMethod !== 'HEAD' : (res.status === 301 || res.status === 302) && curMethod === 'POST' && !s.followOriginalMethod) {
      curMethod = curMethod === 'HEAD' ? 'HEAD' : 'GET';
      curBody = undefined;
      headers.delete('content-type');
      headers.delete('content-length');
      headers.delete('content-digest');
    }
    // credentials don't follow a redirect to another origin (unless the request says so): Authorization, the request's own Cookie
    // header, and the headers its auth added (an API key, an AWS session token). The jar's cookies for the new address still go.
    if (next.origin !== current.origin && !s.followAuthorizationHeader) {
      for (const name of ['authorization', 'proxy-authorization', 'cookie', ...credentialHeaderNames(spec.auth)]) headers.delete(name);
      ownCookie = undefined;
    }
    if (s.removeRefererOnRedirect) headers.delete('referer');
    current = next;
    hops++;
    if (jar) setJarCookies(headers, jar, current, ownCookie);
    // a signature covers the method and the address: the next hop gets one of its own (none for another origin, see above)
    if (spec.auth?.type === 'httpsig') {
      signatureBase = undefined;
      if (headers.has('signature')) {
        const signed = await signMessage(curMethod, current, headers, curBody, spec.auth);
        signatureBase = signed.base;
        opts.redactor?.addSecret(signed.signature);
      }
    }
  }
  const sent = watch.result();
  watch.stop();
  let connection: HttpResponseData['connection'];
  if (sent) {
    const t = sent.times;
    // a socket opened after the request started is this request's own new connection
    const fresh = staleRetried || (!!t && t.created >= tSend - 1);
    if (fresh) {
      const phase = (name: string, from: number, to?: number) => to !== undefined && timeline.push({ name, startMs: round(from - t0), durationMs: round(to - from) });
      if (t) phase('DNS lookup', t.created, t.lookup);
      if (t) phase('TCP connect', t.lookup ?? t.created, t.connect);
      if (t?.connect !== undefined) phase('TLS handshake', t.connect, t.secure);
    }
    connection = { reused: !fresh, remoteAddress: sent.remoteAddress, remotePort: sent.remotePort, tlsProtocol: sent.tlsProtocol, cipher: sent.cipher, certificate: sent.certificate };
    timeline.push({ name: 'waiting (TTFB)', startMs: round(sent.sentAt - t0), durationMs: round(performance.now() - sent.sentAt) });
  } else mark('waiting (TTFB)', tSend);
  opts.onResponseStart?.(res.status, res.headers);

  const tDown = performance.now();
  const maxBytes = s.maxResponseBytes && s.maxResponseBytes > 0 ? s.maxResponseBytes : Infinity;
  const maxPreview = opts.maxPreviewBytes ?? s.maxPreviewBytes ?? DEFAULT_MAX_PREVIEW;
  const chunks: Buffer[] = [];
  let kept = 0;
  let size = 0;
  let file: WriteStream | undefined;
  let payloadPath: string | undefined;
  const decoder = opts.onChunk ? new TextDecoder() : undefined;
  // Server-Sent Events: parsed as they arrive; stopping the request keeps the events received so far
  const sse = !opts.discardBody && isEventStream(res.headers.get('content-type')) ? { parser: new SseParser(), decoder: new TextDecoder(), events: [] as SseEvent[], total: 0, chars: 0 } : undefined;
  let streamStopped = false;

  if (res.body && method !== 'HEAD') {
    const reader = res.body.getReader();
    // an event stream whose server went silent (a half-open connection) ends after settings.streamIdleMs with what it had (0 = never)
    const idleMs = sse && s.streamIdleMs && s.streamIdleMs > 0 ? s.streamIdleMs : 0;
    let idled = false;
    const readStep = async (): ReturnType<typeof reader.read> => {
      if (!idleMs) return reader.read();
      let t: NodeJS.Timeout | undefined;
      const quiet = new Promise<Awaited<ReturnType<typeof reader.read>>>((resolve) => {
        t = setTimeout(() => {
          idled = true;
          void reader.cancel().catch(() => undefined);
          resolve({ done: true, value: undefined } as Awaited<ReturnType<typeof reader.read>>);
        }, idleMs);
      });
      try {
        return await Promise.race([reader.read(), quiet]);
      } finally {
        clearTimeout(t);
      }
    };
    try {
      for (;;) {
        let step;
        try {
          step = await readStep();
        } catch (e) {
          if (sse && opts.signal?.aborted) {
            streamStopped = true;
            break;
          }
          throw bodyDecodeError(e, res.headers.get('content-encoding')) ?? e;
        }
        const { done, value } = step;
        if (done) {
          if (idled) streamStopped = true;
          break;
        }
        if (sse) {
          const atMs = round(performance.now() - t0);
          for (const ev of sse.parser.push(sse.decoder.decode(value, { stream: true }), atMs)) {
            sse.total++;
            if (sse.events.length < MAX_SSE_EVENTS && sse.chars < MAX_SSE_EVENT_CHARS) {
              sse.events.push(ev);
              sse.chars += ev.data.length;
            }
            opts.onSseEvent?.(ev);
          }
        }
        size += value.byteLength;
        if (size > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw tooLong(maxBytes, res.headers.get('content-length'));
        }
        if (opts.discardBody) continue;
        const before = chunks.length;
        if (kept < maxPreview) {
          const take = Math.min(value.byteLength, maxPreview - kept);
          chunks.push(Buffer.from(value.buffer, value.byteOffset, take));
          kept += take;
        }
        // The full body goes to a file only when it does not fit the preview (a body that fits is the preview: no folder, no file, no
        // handle per response; a small binary one is written after the loop, because its preview is not its bytes).
        if (opts.payloadDir && size > maxPreview) {
          if (!file) {
            mkdirSync(opts.payloadDir, { recursive: true });
            payloadPath = join(opts.payloadDir, `${shortId('resp-')}.bin`);
            file = createWriteStream(payloadPath);
            for (const c of chunks.slice(0, before)) file.write(c);
          }
          if (!file.write(value)) await new Promise<void>((r) => file!.once('drain', () => r()));
        }
        if (decoder) opts.onChunk!(decoder.decode(value, { stream: true }));
      }
    } catch (e) {
      // a download that failed keeps no half file
      if (file && payloadPath) {
        await endAndClose(file).catch(() => undefined);
        file = undefined;
        rmSync(payloadPath, { force: true });
      }
      throw e;
    } finally {
      reader.releaseLock();
      if (file) await endAndClose(file);
    }
  }
  mark('download', tDown);
  const durationMs = round(performance.now() - t0);
  timeline.push({ name: 'total', startMs: 0, durationMs });

  const truncated = size > kept;
  const bodyBuf = Buffer.concat(chunks);
  chunks.length = 0; // (the pieces and the joined body were both held until the response was built)
  const contentType = res.headers.get('content-type') ?? '';
  if (opts.payloadDir && !file && !opts.discardBody && !truncated && bodyBuf.length && isBinaryBody(bodyBuf, contentType)) {
    // "Save response" needs the bytes of a small binary body too (its preview is a placeholder)
    mkdirSync(opts.payloadDir, { recursive: true });
    payloadPath = join(opts.payloadDir, `${shortId('resp-')}.bin`);
    await writeFile(payloadPath, bodyBuf);
  }
  let bodyPreviewText = opts.discardBody ? '' : decodeBody(bodyBuf, contentType);
  if (truncated) bodyPreviewText = trimToCharBoundary(bodyPreviewText);
  let json: unknown;
  if (!truncated && bodyPreviewText && /json|\+json/i.test(contentType)) {
    try {
      json = JSON.parse(bodyPreviewText);
    } catch {
      /* not json */
    }
  } else if (!truncated && bodyPreviewText && /^\s*[[{]/.test(bodyPreviewText)) {
    try {
      json = JSON.parse(bodyPreviewText);
    } catch {
      /* not json */
    }
  }

  const response: HttpResponseData = {
    status: res.status,
    // HTTP/2 has no reason phrase: use the standard one
    statusText: res.statusText || STATUS_CODES[res.status] || '',
    headers: [...res.headers.entries()].map(([k, v]) => [k, v] as [string, string]),
    cookies: res.headers.getSetCookie().map(parseSetCookie),
    bodyPreview: bodyPreviewText,
    truncated,
    size,
    contentType,
    payloadPath,
    durationMs,
    timeline,
    connection,
    url: redact(hops ? current.toString() : res.url || url.toString()),
    redirected: hops > 0 || res.redirected,
    ...(redirects.length ? { redirects } : {}),
    ...(signatureBase !== undefined ? { signatureBase: redactSignatureBase(signatureBase, opts.redactor) } : {}),
    httpVersion: !s.http1Only && alpnByOrigin.get(new URL(res.url || current.toString()).origin) === 'h2' ? '2' : '1.1',
    json,
  };
  if (sse) {
    response.events = sse.events;
    if (sse.total > sse.events.length) response.eventsDropped = sse.total - sse.events.length;
  }
  if (streamStopped) response.streamStopped = true;
  return { response, prepared };
}

/** A body over the request's `maxResponseBytes`: the download was stopped. */
function tooLong(max: number, declared: string | null): ApsError {
  return new ApsError('ProtocolError', `The response is larger than the ${max.toLocaleString('en')} bytes this request allows${declared ? ` (the server announced ${Number(declared).toLocaleString('en')})` : ''}`, {
    suggestions: ['Raise or clear Maximum response size in the request settings (settings.maxResponseBytes), or ask for less data.'],
  });
}

/** A body that does not decode with its Content-Encoding (zlib's Z_DATA_ERROR …): say so, with the encoding. */
function bodyDecodeError(e: unknown, encoding: string | null): ApsError | undefined {
  const err = e as { code?: string; message?: string; cause?: { code?: string; message?: string } };
  const code = err?.cause?.code ?? err?.code;
  if (!code || !/^Z_/.test(code)) return undefined;
  const detail = err?.cause?.message ?? err?.message ?? code;
  return new ApsError('ProtocolError', `The server's compressed response body is invalid (content-encoding ${encoding || 'unknown'} could not be decoded)`, {
    why: `The body did not decode with its Content-Encoding (${detail}).`,
    suggestions: ['Check the server: it sent a body that is not in the encoding its Content-Encoding header names.', 'Or send Accept-Encoding: identity to ask for an uncompressed body.'],
    details: { code, contentEncoding: encoding ?? undefined },
    cause: e,
  });
}

function isBinaryBody(buf: Buffer, contentType: string): boolean {
  return /image\/(?!svg)|audio\/|video\/|octet-stream|application\/(zip|pdf|gzip)/i.test(contentType) || looksBinary(buf);
}

function decodeBody(buf: Buffer, contentType: string): string {
  if (!buf.length) return '';
  if (isBinaryBody(buf, contentType))
    return `<binary data ${buf.length} bytes — use "Save response" to download>`;
  const charset = /charset=([^;]+)/i.exec(contentType)?.[1]?.trim().toLowerCase();
  try {
    return new TextDecoder(charset && charset !== 'utf8' ? charset : 'utf-8').decode(buf);
  } catch {
    return buf.toString('utf8');
  }
}

function looksBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 512);
  let ctrl = 0;
  for (let i = 0; i < n; i++) {
    const c = buf[i]!;
    if (c === 0) return true;
    if (c < 9 || (c > 13 && c < 32)) ctrl++;
  }
  return ctrl / n > 0.1;
}

function trimToCharBoundary(s: string): string {
  return s.endsWith('�') ? s.slice(0, -1) : s;
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Generate a cURL command for a prepared request (secrets already redacted). */
/** Where a response's time went, in ms per phase (DNS / TCP / TLS only on a new connection), for agents and scripts. */
export function timingSummary(r: Pick<HttpResponseData, 'timeline' | 'connection' | 'durationMs'>): { dnsMs?: number; tcpMs?: number; tlsMs?: number; ttfbMs?: number; downloadMs?: number; totalMs: number; reusedConnection?: boolean; tlsProtocol?: string; certificateDaysLeft?: number } {
  const ms = (name: string) => r.timeline?.find((p) => p.name === name)?.durationMs;
  const out = { dnsMs: ms('DNS lookup'), tcpMs: ms('TCP connect'), tlsMs: ms('TLS handshake'), ttfbMs: ms('waiting (TTFB)'), downloadMs: ms('download'), totalMs: r.durationMs, reusedConnection: r.connection?.reused, tlsProtocol: r.connection?.tlsProtocol, certificateDaysLeft: r.connection?.certificate?.daysLeft };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined)) as typeof out;
}
