import type { Dispatcher } from 'undici';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Agent as HttpAgent, request as httpRequest, type AgentOptions, type IncomingMessage } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import * as tls from 'node:tls';
import { connect as tlsConnect, type ConnectionOptions } from 'node:tls';
import { X509Certificate } from 'node:crypto';
import { connect as netConnect, type LookupFunction } from 'node:net';
import type { Duplex } from 'node:stream';
import { assertLiteralAllowed, policyLookup, refusedAddress } from './policy.js';
import { isSocksUrl, parseSocks, connectSocks, socksConnector } from './socks.js';
import { PacProxy } from './pac.js';
import { mappedHost, mappedLookup, parseHostMap, type HostMapEntry } from './host-map.js';

/**
 * Outbound proxy for everything the engine sends over HTTP (requests, tp.sendRequest, OAuth token
 * calls, AI providers, MCP over HTTP, remote datasets, WebSocket and Socket.IO handshakes):
 * - `env` (default): the standard HTTP_PROXY / HTTPS_PROXY / NO_PROXY variables, as curl and most CLIs do;
 * - `custom`: one proxy URL (http, https or SOCKS; optionally with a user name and password) and a bypass list;
 * - `pac`: a proxy auto-configuration file, which names the proxy of each address (net/pac.ts);
 * - `off`: connect directly, even when the variables are set.
 * A request's own proxy setting wins over this. gRPC is not covered (grpc-js reads the same
 * environment variables itself).
 *
 * The settings and the trusted certificates are USER configuration, so they live in a `NetConfig` (one per session: the
 * backend makes one per user, the CLI uses the process default) that travels with the call (`withNet`, AsyncLocalStorage) and
 * on `ExecServices.net`. What stays process-wide is the operator's SAFETY policy (net/policy.ts: private networks, host
 * allow-list), which a server enforces for every user.
 */
export interface ProxySettings {
  mode: 'env' | 'custom' | 'pac' | 'off';
  /** custom: http://host:port, https:// or a SOCKS proxy (net/socks.ts: socks5h://, socks5://, socks4a://, socks4://). */
  url?: string;
  /** pac: the address (http, https) or the path of the PAC file. */
  pacUrl?: string;
  /** custom: hosts that go direct, comma separated, like NO_PROXY: `localhost, .internal.example, 10.0.0.1`. */
  bypass?: string;
  /** custom, pac: proxy user name; the password is passed separately (it lives in the secret store). */
  username?: string;
  password?: string;
  /**
   * Host addresses, like curl's --resolve or a hosts file that only TestPion reads: `api.example.com=10.0.0.5, *.shop.example=staging.internal`.
   * The request keeps its URL, Host header and TLS server name; only the address connected to changes. For direct connections
   * (a request that goes through a proxy is resolved by the proxy).
   */
  hosts?: string;
}

/**
 * Which certificate authorities HTTPS connections trust, besides Node's built-in list: the operating
 * system's store (where corporate root certificates usually are, e.g. for a TLS-inspecting proxy) and
 * extra CA certificates (PEM). Applies wherever the proxy settings apply.
 */
export interface TlsTrust {
  /** Also trust the operating system's certificate store. */
  systemCa?: boolean;
  /** Extra CA certificates, PEM (one or more). */
  extraCa?: string;
}

/*
 * undici loads with the first request, not at start-up (its module body is a noticeable part of starting the app):
 * the settings are kept, and applied (the global dispatcher, which global `fetch` uses too) once it has loaded, a
 * moment after start or at the first request, whichever comes first. `ensureProxyApplied` waits for that.
 */
type Undici = typeof import('undici');
let undici: Undici | undefined;
let loading: Promise<Undici> | undefined;
/** How long after the settings are first set undici loads by itself (when no request asked for it before). */
const LOAD_DELAY_MS = 1500;
let loadTimer: ReturnType<typeof setTimeout> | undefined;

function loadUndici(): Promise<Undici> {
  clearTimeout(loadTimer);
  return (loading ??= import('undici').then((m) => {
    undici = m;
    m.setGlobalDispatcher(defaultNet.baseDispatcher()); // global fetch follows the process default only
    return m;
  }));
}

/** Load undici and apply the proxy and certificate settings (global `fetch` follows them from then on). */
export async function ensureProxyApplied(): Promise<void> {
  await loadUndici();
}

/** Tell a request's handler that it was not sent. */
function failRequest(handler: Dispatcher.DispatchHandler, e: Error): void {
  const h = handler as { onResponseError?(c: null, e: Error): void; onError?(e: Error): void };
  if (h.onResponseError) h.onResponseError(null, e);
  else h.onError?.(e);
}

/** A dispatcher that asks which proxy each origin goes through, and keeps one pool per proxy (`undefined`: direct). */
function routed(route: (origin: string) => string | undefined | Promise<string | undefined>, make: (proxy: string | undefined) => Dispatcher): Dispatcher {
  const pools = new Map<string | undefined, Dispatcher>(); // bounded: one per proxy the settings name
  let closed = false;
  const send = (proxy: string | undefined, opts: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler): boolean => {
    if (closed) throw new Error('The connections were closed');
    let d = pools.get(proxy);
    if (!d) pools.set(proxy, (d = make(proxy)));
    return d.dispatch(opts, handler);
  };
  const end = async (f: (d: Dispatcher) => Promise<void>) => {
    closed = true;
    await Promise.all([...pools.values()].map(f));
  };
  return Object.assign(new EventEmitter(), {
    dispatch(opts: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler): boolean {
      const to = route(String(opts.origin));
      if (!(to instanceof Promise)) return send(to, opts, handler);
      to.then((proxy) => send(proxy, opts, handler)).catch((e: Error) => failRequest(handler, e));
      return true;
    },
    close: () => end((d) => d.close()),
    destroy: (err?: Error) => end((d) => d.destroy(err ?? null)),
  }) as unknown as Dispatcher;
}

/** A proxy as people type it: `proxy.example.com:8080` is an http proxy, as curl reads it. */
export const proxyUrl = (typed: string): string => (/^[a-z][a-z0-9+.-]*:\/\//i.test(typed.trim()) ? typed.trim() : `http://${typed.trim()}`);

/** Check a proxy address before it is saved or used; answers it as a URL. */
export function checkProxyUrl(typed: string): URL {
  const url = proxyUrl(typed);
  const u = URL.canParse(url) ? new URL(url) : undefined;
  if (!u?.hostname || !(/^https?:$/.test(u.protocol) || isSocksUrl(url))) throw new Error(`The proxy URL must be http://, https:// or a SOCKS address (socks5h://, socks5://, socks4a://, socks4://) with a host: ${typed}`);
  return u;
}

/** Whether the environment needs more than undici's own reading of it: a SOCKS proxy, or ALL_PROXY. */
const envRoutes = (env: NodeJS.ProcessEnv): boolean => {
  const pick = (n: string) => env[n.toLowerCase()] ?? env[n];
  return !!pick('ALL_PROXY') || ['HTTP_PROXY', 'HTTPS_PROXY'].some((n) => isSocksUrl(pick(n)));
};

/**
 * A dispatcher made once undici has loaded: right away when it has, else one that passes every request on to it as
 * soon as it is there (a request asks for its dispatcher before it is sent; this costs it a microtask, once).
 */
function whenLoaded(make: (u: Undici) => Dispatcher): Dispatcher {
  if (undici) return make(undici);
  let real: Dispatcher | undefined;
  const ready = loadUndici().then((u) => (real = make(u)));
  const lazy = Object.assign(new EventEmitter(), {
    dispatch(opts: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler): boolean {
      if (real) return real.dispatch(opts, handler);
      void ready.then(
        (d) => d.dispatch(opts, handler),
        (e: Error) => failRequest(handler, e),
      );
      return true;
    },
    close: () => ready.then((d) => d.close()),
    destroy: (err?: Error) => ready.then((d) => d.destroy(err ?? null)),
  });
  return lazy as unknown as Dispatcher;
}

const withAuth = (url: string, username?: string, password?: string) => {
  if (!username) return url;
  const u = new URL(url);
  u.username = encodeURIComponent(username);
  u.password = encodeURIComponent(password ?? '');
  return u.toString();
};

export const splitPem = (pem = '') => pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];

function systemCertificates(): string[] {
  const get = (tls as unknown as { getCACertificates?: (type: string) => string[] }).getCACertificates;
  try {
    return get?.('system') ?? [];
  } catch {
    return [];
  }
}

/** One user's network configuration: proxy, trusted certificates and the connection pools built from them. */
export class NetConfig {
  /** Names this configuration in pool keys (connection pools are never shared between configurations). */
  readonly id = randomUUID();
  settings: ProxySettings = { mode: 'env' };
  trust: TlsTrust = {};
  /** Changes whenever the proxy or the trust change, so callers can drop cached dispatchers. */
  generation = 0;
  private caList: string[] | undefined;
  private hostMap: HostMapEntry[] = [];
  private base: Dispatcher | undefined;
  private wsBase: Dispatcher | undefined;
  private pac: PacProxy | undefined;

  /** How direct connections find an address: the host map of the settings, then DNS under the network policy. */
  lookup(): LookupFunction {
    return mappedLookup(this.hostMap, policyLookup, refusedAddress) as unknown as LookupFunction;
  }

  /** Proxy options for undici's EnvHttpProxyAgent (undefined keys fall back to the environment). */
  private proxyOptions(): { httpProxy?: string; httpsProxy?: string; noProxy?: string } {
    const s = this.settings;
    if (s.mode !== 'custom' || !s.url?.trim()) return {};
    const uri = withAuth(proxyUrl(s.url), s.username, s.password);
    // with a custom proxy, NO_PROXY from the environment must not apply: the bypass list replaces it
    return { httpProxy: uri, httpsProxy: uri, noProxy: s.bypass?.trim() || '' };
  }

  /**
   * A dispatcher for these TLS / connect options that honours the proxy settings (a per-request proxy
   * overrides them). The SSRF guard (`policyLookup`) always applies to direct connections.
   */
  makeDispatcher(connect: Record<string, unknown> = {}, requestProxy?: string, pool: Record<string, unknown> = {}): Dispatcher {
    const ca = this.trustedCa();
    // a request's own CA (client certificate settings) wins over the trusted set
    const c = { lookup: this.lookup(), ...(ca ? { ca } : {}), ...connect };
    const mode = this.settings.mode;
    const options = this.proxyOptions();
    return whenLoaded(({ Agent, EnvHttpProxyAgent, ProxyAgent, buildConnector }) => {
      const through = (proxy: string | undefined): Dispatcher => {
        if (!proxy) return new Agent({ connect: c as never, ...pool });
        const socks = isSocksUrl(proxy) ? parseSocks(proxy) : undefined;
        if (socks) return new Agent({ ...pool, connect: socksConnector(buildConnector, socks, c, pool.allowH2 as boolean | undefined) as never });
        return new ProxyAgent({ uri: proxy, connect: c, requestTls: c as never, ...pool });
      };
      // a unix socket is on this machine: no proxy is between
      if (typeof (c as { socketPath?: unknown }).socketPath === 'string') return new Agent({ connect: c as never, ...pool });
      if (requestProxy?.trim()) return through(checkProxyUrl(requestProxy).href);
      if (mode === 'off') return new Agent({ connect: c as never, ...pool });
      if (this.byOrigin()) return routed((origin) => this.route(origin), through);
      return new EnvHttpProxyAgent({ ...options, connect: c as never, requestTls: c as never, ...pool } as never);
    });
  }

  /** The shared dispatcher for requests with default TLS settings. */
  baseDispatcher(): Dispatcher {
    return (this.base ??= this.makeDispatcher({}, undefined, { connections: 256, pipelining: 1, keepAliveTimeout: 10_000 }));
  }

  /** For WebSocket handshakes: always a CONNECT tunnel through the proxy (proxies can't forward a ws:// upgrade otherwise). */
  websocketDispatcher(): Dispatcher {
    return (this.wsBase ??= this.makeDispatcher({}, undefined, { proxyTunnel: true }));
  }

  /** The settings with the password masked (for the UI). */
  proxySettings(): ProxySettings {
    return { ...this.settings, password: this.settings.password ? '••••' : undefined };
  }

  /** Apply new proxy settings (the app's Settings, or the CLI's defaults). */
  setProxy(p: ProxySettings): void {
    if (p.mode === 'custom' && p.url) {
      // throws on a malformed URL before anything changes
      const u = checkProxyUrl(p.url);
      // where private networks are blocked a proxy is a connection like any other: not to an address of this computer or its network
      assertLiteralAllowed(u);
    }
    // throws on an entry that cannot be read, before anything changes
    const hostMap = parseHostMap(p.hosts);
    this.settings = { ...p };
    this.hostMap = hostMap;
    // (no file named yet: the environment variables, as with a custom proxy that has no URL)
    this.pac = p.mode === 'pac' && p.pacUrl?.trim() ? new PacProxy(p.pacUrl.trim(), (url, signal) => this.fetchDirect(url, signal)) : undefined;
    this.rebuild();
  }

  /** Where the host addresses of the settings send a name, or undefined when none names it. */
  mappedHost(hostname: string): string | undefined {
    return mappedHost(this.hostMap, hostname);
  }

  /** The CA list to use, or undefined for Node's default (nothing extra configured). */
  trustedCa(): string[] | undefined {
    if (!this.trust.systemCa && !splitPem(this.trust.extraCa).length) return undefined;
    return (this.caList ??= [...tls.rootCertificates, ...(this.trust.systemCa ? systemCertificates() : []), ...splitPem(this.trust.extraCa)]);
  }

  /** Validate PEM certificates (throws on a malformed one) and apply the trust settings. */
  setTrust(t: TlsTrust): void {
    describeCertificates(t.extraCa ?? '');
    this.trust = { ...t };
    this.caList = undefined;
    this.rebuild();
  }

  tlsTrust(): TlsTrust & { systemCertificates: number } {
    return { ...this.trust, systemCertificates: this.trust.systemCa ? systemCertificates().length : 0 };
  }

  /** Whether each address has to be asked for its proxy: undici's agent knows http proxies and the two variables only. */
  private byOrigin(): boolean {
    const s = this.settings;
    return !!this.pac || (s.mode === 'custom' && s.url?.trim() ? isSocksUrl(s.url) : s.mode !== 'off' && envRoutes(process.env));
  }

  /** The proxy URL (with its credentials) an address goes through, or undefined for a direct connection; a promise with a PAC file. */
  route(url: string): string | undefined | Promise<string | undefined> {
    if (!this.pac) return this.proxyUriFor(url);
    const { username, password } = this.settings;
    return this.pac.find(url).then((proxy) => proxy && withAuth(proxy, username, password));
  }

  /** Read a PAC file: never through a proxy (it is what names them). */
  private async fetchDirect(url: string, signal: AbortSignal): Promise<Response> {
    const { fetch: undiciFetch, Agent } = await loadUndici();
    const ca = this.trustedCa();
    const agent = new Agent({ connect: { lookup: this.lookup(), ...(ca ? { ca } : {}) } as never, connections: 1, keepAliveTimeout: 1000 });
    try {
      return (await undiciFetch(url, { dispatcher: agent, signal, redirect: 'manual' })) as unknown as Response;
    } finally {
      // graceful: the answer is still read to its end
      void agent.close().catch(() => undefined);
    }
  }

  /** Which proxy a URL would use under these settings (not with a PAC file, which answers later: `route`). */
  proxyFor(url: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
    const s = this.settings;
    if (s.mode === 'off' || this.pac) return undefined;
    const u = new URL(url);
    const custom = s.mode === 'custom' && s.url?.trim();
    const proxy = custom ? s.url! : (u.protocol === 'https:' ? env.HTTPS_PROXY ?? env.https_proxy ?? env.HTTP_PROXY ?? env.http_proxy : env.HTTP_PROXY ?? env.http_proxy) ?? env.ALL_PROXY ?? env.all_proxy;
    if (!proxy) return undefined;
    const noProxy = (custom ? s.bypass : env.NO_PROXY ?? env.no_proxy) ?? '';
    return bypassed(u, noProxy) ? undefined : proxyUrl(proxy);
  }

  /** The proxy URL for a target, with the custom proxy's credentials (for clients that aren't undici). */
  proxyUriFor(url: string): string | undefined {
    const proxy = this.proxyFor(url);
    if (!proxy) return undefined;
    return this.settings.mode === 'custom' ? withAuth(proxy, this.settings.username, this.settings.password) : proxy;
  }

  /** Run `fn` with this configuration for every network call inside it (also after awaits). */
  run<T>(fn: () => T): T {
    return als.run(this, fn);
  }

  /** Stop using the pools of this configuration (the session closed). */
  dispose(): void {
    // the process default is global fetch's dispatcher: hand that over to a fresh default before the pools close
    if (this === defaultNet) setDefaultNet(new NetConfig());
    this.generation++;
    for (const d of [this.base, this.wsBase]) void d?.close().catch(() => undefined);
    this.base = this.wsBase = undefined;
  }

  private rebuild(): void {
    this.generation++;
    const old = [this.base, this.wsBase];
    this.base = this.wsBase = undefined;
    if (this === defaultNet) {
      // the process default owns the global dispatcher (global fetch follows it)
      if (undici) undici.setGlobalDispatcher(this.baseDispatcher());
      else if (!loading && !loadTimer) {
        // not loaded yet: a moment after start (a request before that loads it itself)
        loadTimer = setTimeout(() => void loadUndici().catch(() => undefined), LOAD_DELAY_MS);
        (loadTimer as { unref?(): void }).unref?.();
      }
    }
    for (const d of old) void d?.close().catch(() => undefined);
  }
}

const als = new AsyncLocalStorage<NetConfig>();
let defaultNet = new NetConfig();

/**
 * The configuration of the process (the CLI's, or the desktop app's single session): what code outside any call uses (timers, the
 * monitor scheduler, global `fetch`). A server never replaces it: its sessions bring their own.
 */
export function setDefaultNet(net: NetConfig): void {
  const was = defaultNet;
  defaultNet = net;
  if (was !== net) {
    net.generation++;
    undici?.setGlobalDispatcher(net.baseDispatcher());
  }
}

/** The configuration the running code belongs to: its call's (or run's) session, else the process default. */
export function currentNet(): NetConfig {
  return als.getStore() ?? defaultNet;
}

/** Run `fn` with this configuration (a no-op wrapper when none is given). */
export function withNet<T>(net: NetConfig | undefined, fn: () => T): T {
  return net ? net.run(fn) : fn();
}

/**
 * `fetch` through the current configuration's proxy and trust. The process default keeps using the global dispatcher (which it
 * owns); any other session passes its own pool.
 */
export async function netFetch(input: string | URL, init?: RequestInit): Promise<Response> {
  const net = currentNet();
  if (net === defaultNet) return fetch(input, init);
  // undici's own fetch: the global one of an older Node hands a dispatcher of a newer undici a handler it does not accept
  const { fetch: undiciFetch } = await import('undici');
  return (await undiciFetch(input, { ...init, dispatcher: net.baseDispatcher() } as never)) as unknown as Response;
}

/** A GET whose body comes as it was sent: `fetch` unpacks a compressed answer, and a file that is checked against its checksum must stay as it is. Redirects are not followed. */
export async function netGetRaw(url: URL, o: { headers?: Record<string, string>; signal?: AbortSignal } = {}): Promise<Dispatcher.ResponseData> {
  const { request } = await import('undici');
  return request(url, { dispatcher: currentNet().baseDispatcher(), headers: o.headers, signal: o.signal });
}

export function makeDispatcher(connect: Record<string, unknown> = {}, requestProxy?: string, pool: Record<string, unknown> = {}): Dispatcher {
  return currentNet().makeDispatcher(connect, requestProxy, pool);
}
export const baseDispatcher = (): Dispatcher => currentNet().baseDispatcher();
export const websocketDispatcher = (): Dispatcher => currentNet().websocketDispatcher();
export const getProxySettings = (): ProxySettings => currentNet().proxySettings();
export const setProxySettings = (p: ProxySettings): void => currentNet().setProxy(p);
export const trustedCa = (): string[] | undefined => currentNet().trustedCa();
/** For `tls.connect` of the engine's own protocol clients: the certificate authorities of Settings (extra CAs, the system store), when any are set. */
export const tlsTrustOptions = (): { ca?: string[] } => {
  const ca = trustedCa();
  return ca ? { ca } : {};
};
export const setTlsTrust = (t: TlsTrust): void => currentNet().setTrust(t);
export const getTlsTrust = (): TlsTrust & { systemCertificates: number } => currentNet().tlsTrust();

/* ------------------------------------------------------------------ certificates and proxy lookup */

/** What a PEM bundle holds: subject, issuer, expiry (for the UI and for validation). */
export function describeCertificates(pem: string): Array<{ subject: string; issuer: string; validTo: string; expired: boolean; ca: boolean; fingerprint: string }> {
  return splitPem(pem).map((block, i) => {
    let c: X509Certificate;
    try {
      c = new X509Certificate(block);
    } catch (e) {
      throw new Error(`Certificate ${i + 1} is not a valid PEM certificate: ${(e as Error).message}`);
    }
    const cn = (dn: string) => /CN=([^\n,]+)/.exec(dn)?.[1] ?? dn.split('\n')[0] ?? dn;
    return { subject: cn(c.subject), issuer: cn(c.issuer), validTo: new Date(c.validTo).toISOString(), expired: Date.parse(c.validTo) < Date.now(), ca: c.ca, fingerprint: c.fingerprint256 };
  });
}

/** Which proxy a URL would use under the current settings (for the UI, `testpion` diagnostics and tests). */
export const proxyFor = (url: string, env: NodeJS.ProcessEnv = process.env): string | undefined => currentNet().proxyFor(url, env);

/** NO_PROXY rules: `*`, host names (also matching subdomains), `.suffix`, host:port, IP addresses. */
export function bypassed(u: URL, noProxy: string): boolean {
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const port = u.port || (u.protocol === 'https:' ? '443' : '80');
  return noProxy
    .split(/[,\s]+/)
    .map((r) => r.trim().toLowerCase())
    .filter(Boolean)
    .some((rule) => {
      if (rule === '*') return true;
      const [h, p] = rule.startsWith('[') ? [rule.slice(1, rule.indexOf(']')), rule.split(']:')[1]] : rule.split(':');
      if (p && p !== port) return false;
      const name = h!.replace(/^\*?\./, '');
      return host === name || host.endsWith(`.${name}`);
    });
}

/**
 * A Node `http.Agent` that tunnels through the proxy (CONNECT, or SOCKS), for clients built on Node's http
 * module (Socket.IO's engine.io); undefined when the target goes direct. ws:// and http:// targets get
 * a plain tunnel, wss:// and https:// a TLS connection inside it.
 */
export function proxyAgentFor(url: string): HttpAgent | undefined {
  const target = new URL(url.replace(/^ws(s?):/i, 'http$1:'));
  const net = currentNet(); // the call's configuration, also when the tunnel opens later
  const route = net.route(target.toString());
  if (!route) return undefined;
  const secure = target.protocol === 'https:';
  type Opts = ConnectionOptions & { host?: string; port?: number | string };
  type Done = (err: Error | null, socket?: Duplex) => void;
  const finish = (opts: Opts, socket: Duplex): Duplex => {
    const ca = net.trustedCa();
    return secure ? tlsConnect({ ...opts, ...(ca && !opts.ca ? { ca } : {}), socket: socket as never, servername: opts.servername ?? opts.host }) : socket;
  };
  const createConnection = (opts: Opts, cb: Done) => {
    void Promise.resolve(route)
      .then(async (uri) => {
        if (uri && !isSocksUrl(uri)) return httpTunnel(uri, opts, (err, socket) => (err || !socket ? cb(err) : cb(null, finish(opts, socket))));
        const [host, port] = [String(opts.host), Number(opts.port)];
        const lookup = net.lookup();
        const socket = uri ? await connectSocks(parseSocks(uri)!, host, port, { lookup }) : netConnect({ host, port, lookup });
        cb(null, finish(opts, socket));
      })
      .catch((e: Error) => cb(e));
    return undefined;
  };
  const Base = secure ? HttpsAgent : HttpAgent;
  const agent = new Base({ keepAlive: false } as AgentOptions);
  (agent as unknown as { createConnection: typeof createConnection }).createConnection = createConnection;
  return agent;
}

/** A CONNECT tunnel through an http(s) proxy. */
function httpTunnel(uri: string, opts: { host?: string; port?: number | string }, cb: (err: Error | null, socket?: Duplex) => void): void {
  const p = new URL(uri);
  const auth = p.username ? `Basic ${Buffer.from(`${decodeURIComponent(p.username)}:${decodeURIComponent(p.password)}`).toString('base64')}` : undefined;
  const hostPort = `${opts.host}:${opts.port}`;
  const req = (p.protocol === 'https:' ? httpsRequest : httpRequest)({
    host: p.hostname.replace(/^\[|\]$/g, ''),
    port: p.port || (p.protocol === 'https:' ? 443 : 80),
    method: 'CONNECT',
    path: hostPort,
    headers: { host: hostPort, ...(auth ? { 'proxy-authorization': auth } : {}) },
  });
  req.once('connect', (res: IncomingMessage, socket: Duplex) => {
    if (res.statusCode === 200) return cb(null, socket);
    socket.destroy();
    cb(new Error(`The proxy refused the connection to ${hostPort} (HTTP ${res.statusCode})`));
  });
  req.once('error', (e) => cb(e));
  req.end();
}
