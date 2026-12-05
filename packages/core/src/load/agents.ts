/**
 * Load agents: generators on your other machines (planning/jmeter-gap-backlog.md, JM-402).
 *
 * `testpion load agent` on another computer or a CI runner waits for a controller. The controller (`testpion load …
 * --agent host:port=code`) gives each agent its share of the test, the same shards a worker thread gets
 * (load/parallel.ts), reads their counts each second and adds them up into the one result; stopping the controller
 * stops every agent. Nothing is hosted: the machines are yours, and they talk to each other directly.
 *
 * What keeps an agent from being a tool for somebody else:
 *   - It answers only over TLS, with a certificate it makes when it starts. The pairing code it prints holds a token
 *     and the certificate's fingerprint: the controller checks the fingerprint before it sends the token, and the
 *     agent checks the token before it does anything.
 *   - It runs HTTP requests only (a request or a sequence of them, with their data rows): no scripts, no flows, no
 *     programs, and no request that reads a file of the agent's machine.
 *   - Its own limits hold whatever the controller asks: the most users, the longest test, the hosts it may send to
 *     (--allow-host), and its network policy. The test's safeguards are checked again on the agent.
 *   - With --allow-host nothing leaves for another host: redirects are not followed (a redirect is counted as the
 *     answer it is), and a sign-in that calls a URL of its own (OAuth 2.0) must name an allowed host too. A request
 *     never brings a proxy of its own: an agent sends through its own network settings.
 *   - One test at a time; when the controller goes away, the test stops.
 */
import { createServer, request as httpsRequest, type Server } from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { connect as tlsConnect } from 'node:tls';
import { createHash, randomBytes, timingSafeEqual, X509Certificate } from 'node:crypto';
import { availableParallelism, hostname } from 'node:os';
import { ApsError, normalizeError } from '../errors.js';
import { ENGINE_VERSION } from '../version.js';
import { nodeRequire } from '../util/lazy-require.js';
import { localAddresses } from '../net/source-address.js';
import { buildUrl } from '../protocols/http/client.js';
import { peakUsers, prepareLoadTest, runLoadTest, type LoadSnapshot, type LoadTestConfig, type LoadTestDeps } from './load.js';
import { findLoadWorkerFile, runLoad, runLoadOn, threadGenerator, type GeneratorMessage, type LoadGenerator } from './parallel.js';
import type { HttpRequestSpec } from '../model/types.js';

/** The default port of an agent. */
export const LOAD_AGENT_PORT = 7411;
const MAX_BODY = 64 * 1024 * 1024;
const USERS_PER_GENERATOR = 50;
/** An agent says its counts every second: one that says nothing for this long is gone. */
const AGENT_SILENCE_MS = 15_000;
/** A question to an agent (/info, /stop) is answered at once: one that is not within this long has failed. */
const AGENT_ANSWER_MS = 10_000;
/** A controller sends its test in one go: an agent that gets no more of it for this long gives up on it. */
const BODY_IDLE_MS = 30_000;
/** The most generators a test is cut into, all agents together (a share's arithmetic, and its list of users, stay small). */
const MAX_SHARD_COUNT = 1024;
/** What a token is made of (the controller reads the pairing code with the same letters: parseLoadAgent). */
const TOKEN = /^[A-Za-z0-9_-]{16,}$/;

export interface LoadAgentOptions {
  port?: number;
  /** The address to listen on (default: every address of the machine; 127.0.0.1 for a try on one machine). */
  host?: string;
  /** The secret a controller must show (default: one made at start). */
  token?: string;
  /** The hosts the agent may send to (`api.example.com`, `*.example.com`); empty: any host its network policy allows. */
  allowHosts?: string[];
  /** The most virtual users the agent takes (default 1000) and the longest test in seconds (default 3600). */
  maxVus?: number;
  maxDurationSec?: number;
  /** The agent's certificate and key as PEM text (one after the other), to keep its pairing code across starts; default: made at each start. */
  identity?: string;
  workerFile?: string;
  /** How long the agent waits for more of a test that is being sent to it (default 30 s). */
  bodyTimeoutMs?: number;
  /** What happens, for the agent's console. */
  onEvent?: (e: { type: 'run'; users: number; durationSec: number; generators: number; target: string } | { type: 'done'; requests: number; errors: number; stopped: boolean } | { type: 'refused'; why: string }) => void;
}

export interface LoadAgent {
  port: number;
  token: string;
  /** SHA-256 of the agent's certificate (hex). */
  fingerprint: string;
  /** What the controller is given: `<token>.<fingerprint>`. */
  code: string;
  busy(): boolean;
  close(): Promise<void>;
}

let forgeMod: typeof import('node-forge') | undefined;
const forge = (): typeof import('node-forge') => (forgeMod ??= typeof require === 'function' ? require('node-forge') : nodeRequire('node-forge'));

/** A new identity for an agent: its certificate and its key as PEM text, to keep in a file only the agent's machine reads. */
export function newLoadAgentIdentity(): string {
  const made = agentCertificate();
  return `${made.cert.trim()}\n${made.key.trim()}\n`;
}

/** The certificate and key of an identity text. */
function readIdentity(text: string): { cert: string; key: string; fingerprint: string } {
  const cert = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/.exec(text)?.[0];
  const key = /-----BEGIN (?:RSA |EC )?PRIVATE KEY-----[\s\S]+?-----END (?:RSA |EC )?PRIVATE KEY-----/.exec(text)?.[0];
  if (!cert || !key) throw new ApsError('ConfigurationError', 'An agent’s identity is a certificate and its private key as PEM text (testpion load agent --identity <file> makes one)');
  return { cert, key, fingerprint: createHash('sha256').update(new X509Certificate(cert).raw).digest('hex') };
}

/** A certificate for this run of the agent (it is identified by its fingerprint, not by a name). */
function agentCertificate(): { cert: string; key: string; fingerprint: string } {
  const f = forge();
  const keys = f.pki.rsa.generateKeyPair({ bits: 2048 });
  const cert = f.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01' + randomBytes(15).toString('hex');
  cert.validity.notBefore = new Date(Date.now() - 24 * 3600_000);
  cert.validity.notAfter = new Date(Date.now() + 365 * 24 * 3600_000);
  const subject = [{ name: 'commonName', value: 'TestPion load agent' }];
  cert.setSubject(subject);
  cert.setIssuer(subject);
  cert.sign(keys.privateKey, f.md.sha256.create());
  const pem = f.pki.certificateToPem(cert);
  return { cert: pem, key: f.pki.privateKeyToPem(keys.privateKey), fingerprint: createHash('sha256').update(new X509Certificate(pem).raw).digest('hex') };
}

/**
 * A generator's counts on the wire: JSON, with the latencies (typed arrays, which JSON would turn into objects) as
 * base64 of their bytes.
 */
const toWire = (value: unknown): string =>
  JSON.stringify(value, (_k, v: unknown) =>
    v instanceof Float64Array ? { $f64: Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64') } : v instanceof Uint32Array ? { $u32: Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64') } : v,
  );
const fromWire = (text: string): unknown =>
  JSON.parse(text, (_k, v: unknown) => {
    const o = v as { $f64?: unknown; $u32?: unknown } | null;
    if (o && typeof o === 'object' && (typeof o.$f64 === 'string' || typeof o.$u32 === 'string')) {
      const b = Buffer.from(String(o.$f64 ?? o.$u32), 'base64');
      // (a copy: the bytes of a Buffer may sit anywhere in a shared pool, a typed array needs them aligned)
      const bytes = b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
      return typeof o.$f64 === 'string' ? new Float64Array(bytes, 0, Math.floor(b.byteLength / 8)) : new Uint32Array(bytes, 0, Math.floor(b.byteLength / 4));
    }
    return v;
  });

const sameText = (a: string, b: string): boolean => {
  const x = createHash('sha256').update(a).digest();
  const y = createHash('sha256').update(b).digest();
  return timingSafeEqual(x, y);
};

/** A host as it is compared: lower case, an IPv6 address without its brackets. */
const bare = (host: string): string => host.replace(/^\[|\]$/g, '').toLowerCase();
const hostAllowed = (host: string, list: string[]): boolean => list.some((p) => (p.startsWith('*.') ? bare(host).endsWith(p.slice(1).toLowerCase()) : bare(host) === bare(p)));

/**
 * Is this host this very computer: a loopback name or address, the computer's own name, or an address of one of its
 * network cards. (Not "a private address": 192.168.1.20 is usually another machine.)
 */
export function isThisMachine(host: string, mine: string[] = localAddresses()): boolean {
  const h = bare(host.trim());
  if (h === 'localhost' || h.endsWith('.localhost') || h === '::1' || /^127(\.\d{1,3}){3}$/.test(h) || h === hostname().toLowerCase()) return true;
  return mine.some((a) => a.toLowerCase() === h);
}

/** How many of a test's `total` users the generators with these shares run: user i is generator (i modulo the count)'s, as in runLoadTest. */
export function agentShareOfUsers(total: number, shards: Array<{ index: number; count: number }>): number {
  return shards.reduce((n, s) => n + Math.floor(total / s.count) + (s.index < total % s.count ? 1 : 0), 0);
}

/** A number of a test as an agent takes it: finite and not negative, whole where it counts things; refused otherwise. */
function checkNumber(v: unknown, what: string, o: { whole?: boolean; min?: number; needed?: boolean } = {}): void {
  if ((v === undefined || v === null) && !o.needed) return;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < (o.min ?? 0) || (o.whole && !Number.isInteger(v)))
    throw new ApsError('ValidationError', `The agent was given a test whose ${what} is not a ${o.whole ? 'whole ' : ''}number of ${o.min ?? 0} or more (${String(v).slice(0, 40)})`);
}

/** Stages as an agent takes them: a list of lengths and targets that are numbers. */
function checkStages(list: unknown, what: string): void {
  if (list === undefined || list === null) return;
  if (!Array.isArray(list) || list.length > 1000) throw new ApsError('ValidationError', `The agent was given a test whose ${what} are not a list of at most 1000 stages`);
  for (const s of list as Array<{ durationSec?: unknown; target?: unknown } | null>) {
    checkNumber(s?.durationSec, `${what}’ length`, { needed: true });
    checkNumber(s?.target, `${what}’ target`, { needed: true });
  }
}

/** A test with each of its requests (those of its data rows too) changed by `fn`. */
function withRequests(cfg: LoadTestConfig, fn: (r: HttpRequestSpec) => HttpRequestSpec): LoadTestConfig {
  const t = cfg.target;
  if (t.kind === 'http') return { ...cfg, target: { ...t, request: fn(t.request), ...(t.variants ? { variants: t.variants.map(fn) } : {}) } };
  if (t.kind === 'sequence') return { ...cfg, target: { ...t, requests: t.requests.map((r) => ({ ...r, request: fn(r.request), ...(r.variants ? { variants: r.variants.map(fn) } : {}) })) } };
  return cfg;
}

/** The requests a test sends (its target's, with the rows of a data feed). */
function requestsOf(cfg: LoadTestConfig): HttpRequestSpec[] {
  const t = cfg.target;
  if (t.kind === 'http') return [t.request, ...(t.variants ?? [])];
  if (t.kind === 'sequence') return t.requests.flatMap((r) => [r.request, ...((r as { variants?: HttpRequestSpec[] }).variants ?? [])]);
  return [];
}

/** A request that would read a file of the machine it is sent from. */
const readsFile = (r: HttpRequestSpec): boolean => r.body?.type === 'binary' || (r.body?.type === 'multipart' && r.body.fields.some((f) => f.kind === 'file')) || !!r.settings?.clientCert;

/**
 * What an agent runs of what it was asked: refused when it is not a plain HTTP test, reads files, or is beyond the
 * agent's limits. The answer is the test as the agent runs it (nothing of the controller's machine left in it).
 */
export function checkAgentRun(cfg: LoadTestConfig, shards: Array<{ index: number; count: number }>, o: Pick<LoadAgentOptions, 'allowHosts' | 'maxVus' | 'maxDurationSec'> = {}): LoadTestConfig {
  if (!cfg || typeof cfg !== 'object' || !cfg.target) throw new ApsError('ValidationError', 'The agent was asked to run nothing');
  if (cfg.target.kind !== 'http' && cfg.target.kind !== 'sequence') throw new ApsError('ValidationError', `An agent sends HTTP requests (a URL, a collection): a ${cfg.target.kind} test runs on the machine that has the workspace`);
  // its shares: generators of one cut of the test (the same count), each another one of them
  if (
    !Array.isArray(shards) ||
    !shards.length ||
    shards.length > 64 ||
    shards.some((s) => !Number.isInteger(s?.index) || !Number.isInteger(s?.count) || s.index < 0 || s.count < 1 || s.count > MAX_SHARD_COUNT || s.index >= s.count || s.count !== shards[0]!.count) ||
    new Set(shards.map((s) => s.index)).size !== shards.length
  )
    throw new ApsError('ValidationError', 'The agent was given no valid share of the test');
  const t = cfg.target as { request?: unknown; variants?: unknown; requests?: unknown };
  const isRequest = (r: unknown): boolean => !!r && typeof r === 'object' && typeof (r as HttpRequestSpec).url === 'string';
  const areRequests = (v: unknown): boolean => v === undefined || v === null || (Array.isArray(v) && v.every(isRequest));
  const whole = cfg.target.kind === 'http' ? isRequest(t.request) && areRequests(t.variants) : Array.isArray(t.requests) && t.requests.length > 0 && t.requests.every((r: { request?: unknown; variants?: unknown } | null) => isRequest(r?.request) && areRequests(r?.variants));
  if (!whole) throw new ApsError('ValidationError', 'The agent was given a test without its requests');
  const all = requestsOf(cfg);
  if (all.some(readsFile)) throw new ApsError('ValidationError', 'A request that sends a file or uses a client certificate file cannot run on an agent: the file is on the controller’s machine');
  const allow = o.allowHosts?.length ? o.allowHosts : undefined;
  for (const r of all) {
    let host: string;
    try {
      if (!/^https?:$/.test(new URL(r.url).protocol)) throw new Error('not http');
      // the host the engine sends to (the URL as it builds it)
      host = buildUrl(r.url, r.params, r.pathVariables).hostname;
    } catch {
      throw new ApsError('ValidationError', `The agent got a request without a full URL: ${String(r.url).slice(0, 80)}`);
    }
    if (allow && !hostAllowed(host, allow)) throw new ApsError('ValidationError', `This agent does not send to ${host}: it was started with --allow-host ${allow.join(' ')}`);
    // a proxy is another host everything would go to, and it would be the controller's choice
    if (r.settings?.proxy) throw new ApsError('ValidationError', 'A request with a proxy of its own cannot run on an agent: an agent sends through its own network settings, not through a proxy the controller names');
    if (r.settings?.socketPath) throw new ApsError('ValidationError', 'A request to a unix socket cannot run on an agent: the socket would be one of the agent’s machine, chosen by the controller');
    // a device code is approved by a person, and an agent has none
    if (r.auth?.type === 'oauth2' && r.auth.grantType === 'device_code') throw new ApsError('ValidationError', 'A request with the OAuth 2.0 device code grant cannot run on an agent: nobody is there to approve the code');
    // a sign-in that calls a URL of its own (OAuth 2.0 asks its token URL): that host is checked like the request's
    if (allow && r.auth?.type === 'oauth2') {
      if (r.auth.issuer?.trim() && !r.auth.tokenUrl) throw new ApsError('ValidationError', 'This agent was started with --allow-host and does not read an OAuth 2.0 token URL from an issuer: give the token URL itself');
      for (const u of [r.auth.tokenUrl, ...(r.auth.grantType === 'authorization_code' ? [r.auth.authUrl] : [])]) {
        let asked = '';
        try {
          const p = new URL(String(u ?? ''));
          if (/^https?:$/.test(p.protocol)) asked = p.hostname;
        } catch {
          /* not a URL: refused below */
        }
        if (!asked || !hostAllowed(asked, allow)) throw new ApsError('ValidationError', `This agent does not ask ${asked || 'an address it cannot read'} for an OAuth 2.0 token: it was started with --allow-host ${allow.join(' ')}`);
      }
    }
  }
  // every number of the plan is a number (a huge or broken one would be the agent's memory, or a limit that does not hold)
  checkStages(cfg.stages, 'stages');
  checkStages(cfg.rateStages, 'rate stages');
  const staged = !!cfg.stages?.length;
  checkNumber(cfg.virtualUsers, 'number of users', staged ? {} : { whole: true, min: 1, needed: true });
  checkNumber(cfg.durationSec, 'length', staged ? {} : { needed: true });
  checkNumber(cfg.maxUsers, 'most users at once', { whole: true, min: 1 });
  checkNumber(cfg.iterationsPerUser, 'iterations for each user', { whole: true });
  checkNumber(cfg.maxIterations, 'iterations in all', { whole: true });
  checkNumber(cfg.rampUpSec, 'ramp-up');
  checkNumber(cfg.rampDownSec, 'ramp-down');
  checkNumber(cfg.requestsPerSecond, 'request rate');
  checkNumber(cfg.thinkTimeMs, 'pause');
  checkNumber(cfg.pacingMs, 'pacing');
  checkNumber(cfg.apdexMs, 'APDEX time');
  if (typeof cfg.think === 'number') checkNumber(cfg.think, 'pause');
  else if (cfg.think && typeof cfg.think === 'object') for (const [k, v] of Object.entries(cfg.think)) if (k !== 'kind') checkNumber(v, `pause (${k})`, { needed: true });
  // the controller's own addresses, start delay and whole-test rules mean nothing here; nor does its limit on users: the agent has its own
  const { sourceAddresses: _s, abortOn: _a, startDelaySec: _d, maxVirtualUsers: theirs, ...rest } = cfg;
  // the users of the whole test, as the controller counts them (its limit can only make them fewer), then this agent's share of them
  const total = peakUsers({ ...rest, ...(typeof theirs === 'number' && theirs >= 1 ? { maxVirtualUsers: theirs } : {}) });
  if (!Number.isSafeInteger(total) || total < 1) throw new ApsError('ValidationError', 'The agent was given a test without a number of users it can count');
  const users = agentShareOfUsers(total, shards);
  const maxVus = o.maxVus ?? 1000;
  if (users > maxVus) throw new ApsError('ValidationError', `This agent takes at most ${maxVus} virtual users (--max-vus); its share of the test is ${users}`);
  const seconds = staged ? cfg.stages!.reduce((n, s) => n + s.durationSec, 0) : cfg.durationSec;
  const maxSec = o.maxDurationSec ?? 3600;
  if (!(seconds > 0) || seconds > maxSec) throw new ApsError('ValidationError', `This agent runs a test for at most ${maxSec} s (--max-duration), not ${seconds} s`);
  // (arrivals: the users in all are written down, so they do not hang on a limit the agent does not keep)
  const run: LoadTestConfig = { ...rest, ...(staged && rest.model === 'arrivals' ? { maxUsers: total } : {}) };
  // with a list of hosts, a redirect is not followed: it could lead anywhere, and the answer would come back in the sample log
  return allow ? withRequests(run, (r) => ({ ...r, settings: { ...r.settings, followRedirects: false } })) : run;
}

/**
 * The body of a request to the agent. It fails when it is too large, when nothing more of it comes for `idleMs`
 * (`status` 408 on the error), and when `signal` says the test was stopped or its controller left (`status` 409).
 */
const readBody = (req: IncomingMessage, o: { idleMs?: number; signal?: AbortSignal } = {}): Promise<string> =>
  new Promise((ok, fail) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const over = () => {
      clearTimeout(timer);
      o.signal?.removeEventListener('abort', stopped);
    };
    const failed = (e: Error, status?: number) => (over(), fail(status ? Object.assign(e, { status }) : e));
    const stopped = () => failed(new ApsError('ConflictError', 'The test was stopped while it was being sent to the agent'), 409);
    const wait = () => {
      clearTimeout(timer);
      if (o.idleMs) timer = setTimeout(() => failed(new ApsError('NetworkError', `The agent got no more of the test for ${Math.round(o.idleMs! / 1000)} s: it gave up on it`), 408), o.idleMs);
    };
    if (o.signal?.aborted) return stopped();
    o.signal?.addEventListener('abort', stopped, { once: true });
    wait();
    req.on('data', (d: Buffer) => {
      size += d.length;
      wait();
      if (size > MAX_BODY) {
        failed(new ApsError('ValidationError', 'The test is too large for an agent (64 MB)'));
        req.destroy();
      } else chunks.push(d);
    });
    req.on('end', () => (over(), ok(Buffer.concat(chunks).toString('utf8'))));
    req.on('error', (e) => failed(e));
  });

/** Start an agent. It runs until `close()`. */
export async function startLoadAgent(o: LoadAgentOptions = {}): Promise<LoadAgent> {
  const token = o.token?.trim() || randomBytes(24).toString('base64url');
  if (token.length < 16) throw new ApsError('ValidationError', 'An agent’s token has at least 16 characters (leave it out and one is made)');
  if (token.includes('.')) throw new ApsError('ValidationError', 'An agent’s token has no dot in it (the pairing code is token.fingerprint)');
  // (a base64 token with + / = would start an agent whose pairing code no controller can read)
  if (!TOKEN.test(token)) throw new ApsError('ValidationError', 'An agent’s token is made of letters, digits, - and _ only (A-Z a-z 0-9 - _): leave it out and one is made');
  const tls = o.identity ? readIdentity(o.identity) : agentCertificate();
  const cores = availableParallelism();
  // a generator is a thread of its own: without the worker file there is one, this thread (two shares in one thread would count each other's connections)
  const workerFile = findLoadWorkerFile(o.workerFile);
  const capacity = workerFile ? Math.max(1, Math.floor(cores / 2)) : 1;
  let stopCurrent: (() => void) | undefined;
  let running = false;

  const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body));
  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const auth = String(req.headers.authorization ?? '');
    if (!auth.startsWith('Bearer ') || !sameText(auth.slice(7), token)) return void json(res, 401, { error: { kind: 'AuthenticationError', message: 'This load agent does not know you: the pairing code is wrong or from an earlier start of the agent' } });
    const path = (req.url ?? '').split('?')[0];
    // (redirects: false with --allow-host, where a redirect is not followed but counted as the answer it is)
    if (req.method === 'GET' && path === '/info') return void json(res, 200, { version: ENGINE_VERSION, generators: capacity, busy: running, maxVus: o.maxVus ?? 1000, redirects: !o.allowHosts?.length });
    if (req.method === 'POST' && path === '/stop') {
      stopCurrent?.();
      return void json(res, 200, { stopped: true });
    }
    if (req.method !== 'POST' || path !== '/run') return void json(res, 404, { error: { kind: 'ValidationError', message: 'A load agent has /info, /run and /stop' } });
    if (running) return void json(res, 409, { error: { kind: 'ConflictError', message: 'This agent is running a test already' } });
    running = true;
    let released = false;
    // from the first moment: /stop stops this test, also while it is still being sent or prepared, and so does a controller that goes away
    const ctrl = new AbortController();
    let gone = false;
    stopCurrent = () => ctrl.abort();
    res.on('close', () => {
      if (!res.writableFinished) gone = true;
      ctrl.abort();
    });
    try {
      const asked = JSON.parse(await readBody(req, { idleMs: o.bodyTimeoutMs ?? BODY_IDLE_MS, signal: ctrl.signal })) as { version?: string; cfg: LoadTestConfig; shards: Array<{ index: number; count: number }> };
      if (asked.version !== ENGINE_VERSION) throw new ApsError('ValidationError', `The agent is TestPion ${ENGINE_VERSION}, the controller ${asked.version ?? 'unknown'}: both must be the same version to add their numbers up`);
      const cfg = checkAgentRun(asked.cfg, asked.shards, o);
      const shards = asked.shards;
      if (shards.length > capacity) throw new ApsError('ValidationError', `This agent has ${capacity} generator${capacity === 1 ? '' : 's'}, not ${shards.length}`);
      await prepareLoadTest(cfg, {}); // the test's safeguards, as this machine sees them
      // the controller left while the test was being prepared: there is nobody to send for
      if (gone) throw new ApsError('NetworkError', 'The controller went away before the test started');
      // (a stop that came meanwhile: no thread is started; each share ends at once in this thread and says its empty counts, so the controller's numbers still add up)
      const file = shards.length > 1 && !ctrl.signal.aborted ? workerFile : undefined;
      res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' });
      const say = (k: number, m: GeneratorMessage) => void (res.writableEnded || res.write(toWire({ k, m }) + '\n'));
      o.onEvent?.({ type: 'run', users: agentShareOfUsers(peakUsers(cfg), shards), durationSec: cfg.durationSec, generators: shards.length, target: (() => { const u = new URL(requestsOf(cfg)[0]!.url); return `${u.protocol}//${u.host}`; })() });
      let requests = 0;
      let errors = 0;
      const each = shards.map((shard, k) => {
        const count = (m: GeneratorMessage) => {
          if (m.type === 'raw' && m.done) {
            const t = m.raw as unknown as { requests?: number; errors?: number };
            requests += t.requests ?? 0;
            errors += t.errors ?? 0;
          }
          say(k, m);
        };
        if (file) {
          // a thread for each share, like on the controller's own machine
          const g = threadGenerator(file);
          return new Promise<void>((done) => {
            let over = false;
            const end = () => void (over || ((over = true), void g.close(), done()));
            ctrl.signal.addEventListener('abort', () => (g.stop(), setTimeout(end, 5000).unref()), { once: true });
            g.open({ message: (m) => (count(m), ((m.type === 'raw' && m.done) || m.type === 'error') && end()), lost: (e) => (count({ type: 'error', error: normalizeError(e) }), end()) }).then(
              () => (ctrl.signal.aborted ? end() : g.run(cfg, shard)),
              (e) => (count({ type: 'error', error: normalizeError(e) }), end()),
            );
          });
        }
        return runLoadTest(cfg, { signal: ctrl.signal, shard, onRaw: (raw, done) => count({ type: 'raw', raw, done }) }).then(
          () => undefined,
          (e) => count({ type: 'error', error: normalizeError(e) }),
        );
      });
      await Promise.all(each);
      const stopped = ctrl.signal.aborted;
      // the test is over: the agent can take the next one while the last bytes of this one leave
      running = false;
      stopCurrent = undefined;
      released = true;
      // the last counts are out before anybody hears that the test is over (an agent started with --once ends then)
      // (the controller asks for the connection to be closed after the answer: the socket's close says the bytes left this
      // machine; a response's own 'close' comes before that. Two seconds at most.)
      await new Promise<void>((ok) => {
        const socket = res.socket;
        if (res.destroyed || !socket || socket.destroyed) return ok();
        socket.once('close', () => ok());
        setTimeout(ok, 2000).unref();
        res.end();
      });
      o.onEvent?.({ type: 'done', requests, errors, stopped });
    } catch (e) {
      const err = normalizeError(e);
      o.onEvent?.({ type: 'refused', why: err.message });
      if (res.destroyed) return; // nobody is there to hear it
      if (res.headersSent) res.end(JSON.stringify({ k: 0, m: { type: 'error', error: err } }) + '\n');
      else {
        // a test that was not read to its end (it stalled, or was stopped): the connection ends with the answer
        const half = !req.complete;
        json(res, (e as { status?: number }).status ?? (err.kind === 'ValidationError' || err.kind === 'ConfigurationError' ? 400 : 500), { error: { kind: err.kind, message: err.message } }, half ? { connection: 'close' } : {});
        if (half) {
          res.once('finish', () => req.destroy());
          setTimeout(() => req.destroy(), 1000).unref();
        }
      }
    } finally {
      if (!released) {
        running = false;
        stopCurrent = undefined;
      }
    }
  };

  const server: Server = createServer({ cert: tls.cert, key: tls.key, minVersion: 'TLSv1.2' }, (req, res) => void handle(req, res).catch(() => res.destroy()));
  server.requestTimeout = 0; // a test's stream lasts as long as the test
  await new Promise<void>((ok, fail) => {
    server.once('error', (e: NodeJS.ErrnoException) => fail(new ApsError('ConfigurationError', e.code === 'EADDRINUSE' ? `Port ${o.port ?? LOAD_AGENT_PORT} is in use: another agent is running, or pick another with --port` : `The agent could not listen: ${e.message}`)));
    server.listen(o.port ?? LOAD_AGENT_PORT, o.host ?? '0.0.0.0', ok);
  });
  const port = (server.address() as { port: number }).port;
  return {
    port,
    token,
    fingerprint: tls.fingerprint,
    code: `${token}.${tls.fingerprint}`,
    busy: () => running,
    close: async () => {
      stopCurrent?.();
      // a test that was stopped still says its last counts: wait for it, but not for ever
      for (let i = 0; running && i < 120; i++) await new Promise((r) => setTimeout(r, 50));
      const closed = new Promise<void>((ok) => server.close(() => ok()));
      server.closeIdleConnections();
      const force = setTimeout(() => server.closeAllConnections(), 1000);
      await closed;
      clearTimeout(force);
    },
  };
}

/* ------------------------------------------------------------------ the controller's side */

export interface LoadAgentRef {
  host: string;
  port: number;
  token: string;
  fingerprint: string;
}

/** `host:port=token.fingerprint` (the port may be left out: 7411). */
export function parseLoadAgent(text: string): LoadAgentRef {
  const m = /^\s*(?:https:\/\/)?(\[[^\]]+\]|[^:=\s/]+)(?::(\d{1,5}))?\/?=([A-Za-z0-9_-]{16,})\.([0-9a-fA-F]{64})\s*$/.exec(text);
  if (!m) throw new ApsError('ValidationError', `An agent is given as host:port=code, the code being what the agent printed when it started (not "${text.replace(/=.*/, '=…').slice(0, 60)}")`);
  return { host: m[1]!.replace(/^\[|\]$/g, ''), port: m[2] ? Number(m[2]) : LOAD_AGENT_PORT, token: m[3]!, fingerprint: m[4]!.toLowerCase() };
}

/** The agents of a run: what was given (each `host:port=code`, or several separated by commas or spaces), no agent twice. */
export function parseLoadAgents(input: string[] | string | undefined): LoadAgentRef[] {
  const parts = (Array.isArray(input) ? input : [input ?? '']).flatMap((s) => String(s).split(/[\s,]+/)).filter(Boolean);
  const out = parts.map(parseLoadAgent);
  const seen = new Set<string>();
  for (const a of out) {
    const key = `${a.host.toLowerCase()}:${a.port}`;
    if (seen.has(key)) throw new ApsError('ValidationError', `The agent ${key} is given twice`);
    seen.add(key);
  }
  return out;
}

const nameOf = (a: LoadAgentRef) => `${a.host}:${a.port}`;

const pin = (text: string | undefined) => (text ?? '').replace(/:/g, '').toLowerCase();
const certificates = new Map<string, Promise<string>>(); // bounded: the oldest goes above 100 agents; a failed one is dropped

/**
 * The agent's certificate, when it is the one of the pairing code (nothing but the TLS greeting is exchanged to learn
 * it). The requests then trust exactly this certificate, so the token only ever goes to the holder of its key.
 */
function agentCertificateOf(a: LoadAgentRef, timeoutMs = 10_000): Promise<string> {
  const key = `${a.host}:${a.port}:${a.fingerprint}`;
  let known = certificates.get(key);
  if (!known) {
    known = new Promise<string>((ok, fail) => {
      const s = tlsConnect({ host: a.host, port: a.port, rejectUnauthorized: false }, () => {
        clearTimeout(timer);
        const cert = s.getPeerX509Certificate();
        s.destroy();
        if (cert && pin(cert.fingerprint256) === a.fingerprint) return ok(cert.toString());
        fail(new ApsError('AuthenticationError', `The machine at ${nameOf(a)} is not the agent of this pairing code (another certificate): nothing was sent to it. Use the code the agent printed at its last start.`));
      });
      const timer = setTimeout(() => (s.destroy(), fail(new ApsError('NetworkError', `The load agent at ${nameOf(a)} did not answer within ${timeoutMs / 1000} s`))), timeoutMs);
      s.once('error', (e) => (clearTimeout(timer), fail(new ApsError('NetworkError', `The load agent at ${nameOf(a)} cannot be reached: ${e.message}`))));
    });
    certificates.set(key, known);
    known.catch(() => certificates.delete(key));
    if (certificates.size > 100) certificates.delete(certificates.keys().next().value!);
  }
  return known;
}

/**
 * One request to an agent; the answer's stream when it is 200, else its error. `timeoutMs`: the whole answer is there
 * within this long, or the request ends. `signal`: the request (and the answer's stream, once it came) ends when it
 * says so, with its reason when that is an error.
 */
async function agentCall(a: LoadAgentRef, method: string, path: string, body?: string, o: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<IncomingMessage> {
  const stopped = (): Error => (o.signal?.reason instanceof ApsError ? o.signal.reason : new ApsError('CancelledError', `Stopped before the load agent at ${nameOf(a)} answered`));
  if (o.signal?.aborted) throw stopped();
  const ca = await agentCertificateOf(a);
  if (o.signal?.aborted) throw stopped();
  return new Promise((ok, fail) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const over = () => {
      clearTimeout(timer);
      o.signal?.removeEventListener('abort', onAbort);
    };
    // the request itself is ended, whether or not the answer's headers came: nothing is left open
    const end = (e: Error) => {
      over();
      fail(e);
      req.destroy(e);
    };
    const onAbort = () => end(stopped());
    // the certificate is the agent's identity (its name is not): the fingerprint is compared once more on this very connection
    const checkServerIdentity = (_host: string, cert: { fingerprint256?: string }) => (pin(cert.fingerprint256) === a.fingerprint ? undefined : new Error('another certificate than the pairing code’s'));
    const req = httpsRequest({ agent: false, ca: [ca], rejectUnauthorized: true, checkServerIdentity, host: a.host, port: a.port, method, path, headers: { authorization: `Bearer ${a.token}`, ...(body !== undefined ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {}) } }, (res) => {
      res.once('close', over);
      if (res.statusCode === 200) return ok(res);
      const chunks: Buffer[] = [];
      res.on('data', (d: Buffer) => chunks.push(d));
      res.on('end', () => {
        let said: { error?: { kind?: string; message?: string } } = {};
        try {
          said = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          /* not an agent's answer */
        }
        fail(new ApsError((said.error?.kind as 'ValidationError') ?? 'NetworkError', `The load agent at ${nameOf(a)}: ${said.error?.message ?? `answered ${res.statusCode}`}`));
      });
    });
    req.on('error', (e) => (over(), fail(e instanceof ApsError ? e : new ApsError('NetworkError', `The load agent at ${nameOf(a)}: ${e.message}`))));
    if (o.timeoutMs) timer = setTimeout(() => end(new ApsError('NetworkError', `The load agent at ${nameOf(a)} did not answer within ${o.timeoutMs! / 1000} s`)), o.timeoutMs);
    o.signal?.addEventListener('abort', onAbort, { once: true });
    req.end(body);
  });
}

const readJson = async (res: IncomingMessage): Promise<unknown> => {
  const chunks: Buffer[] = [];
  for await (const d of res) chunks.push(d as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
};

/** What an agent says about itself (`redirects: false`: it has a list of hosts and does not follow redirects). Within 10 s, or it fails; `signal` ends the wait. */
export async function loadAgentInfo(a: LoadAgentRef, o: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<{ version: string; generators: number; busy: boolean; maxVus: number; redirects?: boolean }> {
  const timeoutMs = o.timeoutMs ?? AGENT_ANSWER_MS;
  const res = await agentCall(a, 'GET', '/info', undefined, { timeoutMs, signal: o.signal });
  try {
    return (await readJson(res)) as { version: string; generators: number; busy: boolean; maxVus: number; redirects?: boolean };
  } catch (e) {
    // the answer began and did not end (the request was ended by its time limit or by a stop), or it is not an agent's
    if (e instanceof ApsError) throw e;
    if (o.signal?.aborted) throw new ApsError('CancelledError', `Stopped before the load agent at ${nameOf(a)} answered`);
    throw new ApsError('NetworkError', `The load agent at ${nameOf(a)} did not answer in full within ${timeoutMs / 1000} s`);
  }
}

/** The generators one agent gives: they share one connection, opened when the first is told to run. */
function agentGenerators(a: LoadAgentRef, n: number, silenceMs = AGENT_SILENCE_MS): LoadGenerator[] {
  const on: Array<Parameters<LoadGenerator['open']>[0] | undefined> = [];
  const asked: Array<{ index: number; count: number }> = [];
  const finished: boolean[] = [];
  let cfg: LoadTestConfig | undefined;
  let stream: IncomingMessage | undefined;
  let sent = false;
  let closed = false;
  let heard = 0;
  let watch: ReturnType<typeof setInterval> | undefined;
  let lost = false;
  // ends the request to the agent, whether its answer has begun or not
  const hangUp = new AbortController();
  const lostAll = (e: Error) => {
    clearInterval(watch);
    if (lost) return;
    lost = true;
    on.forEach((h, k) => void (finished[k] || h?.lost(e)));
  };
  const send = () => {
    if (sent || closed) return;
    sent = true;
    heard = Date.now();
    watch = setInterval(() => {
      if (finished.filter(Boolean).length === n) return clearInterval(watch);
      if (Date.now() - heard > silenceMs) {
        const e = new ApsError('NetworkError', `The load agent at ${nameOf(a)} has said nothing for ${silenceMs / 1000} s: it is gone, or the network between you is`);
        lostAll(e);
        hangUp.abort(e);
      }
    }, Math.min(1000, silenceMs));
    watch.unref();
    agentCall(a, 'POST', '/run', JSON.stringify({ version: ENGINE_VERSION, cfg, shards: asked }), { signal: hangUp.signal }).then((res) => {
      stream = res;
      if (closed) return void res.destroy();
      let rest = '';
      res.setEncoding('utf8');
      res.on('data', (text: string) => {
        heard = Date.now();
        const lines = (rest + text).split('\n');
        rest = lines.pop() ?? '';
        for (const line of lines) {
          if (!line) continue;
          const { k, m } = fromWire(line) as { k: number; m: GeneratorMessage };
          if (m.type === 'raw' && m.done) finished[k] = true;
          on[k]?.message(m);
        }
      });
      res.on('close', () => void (closed || lostAll(new ApsError('NetworkError', `The load agent at ${nameOf(a)} went away during the test`))));
      res.on('error', () => undefined);
    }, (e: Error) => void (closed || lostAll(e)));
  };
  return Array.from({ length: n }, (_, k) => ({
    open: async (handlers) => void (on[k] = handlers),
    run: (c, shard) => {
      cfg = c;
      asked[k] = shard;
      // every generator of this agent is told in the same turn: one request with all their shares
      if (asked.filter(Boolean).length === n) send();
    },
    stop: () => {
      if (k === 0 && sent && !closed) void agentCall(a, 'POST', '/stop', undefined, { timeoutMs: AGENT_ANSWER_MS }).then((r) => r.resume(), () => undefined);
    },
    close: async () => {
      closed = true;
      clearInterval(watch);
      stream?.destroy();
      hangUp.abort(); // a request whose answer has not begun ends too
    },
  }));
}

/**
 * Run a test on agents: each is asked what it has, the users are shared out (a generator for each 50 users, as many
 * as the agents have between them), and the results come back as one. HTTP targets only.
 */
export async function runLoadOnAgents(cfg: LoadTestConfig, deps: LoadTestDeps, agents: LoadAgentRef[], o: { waitSec?: number; silenceSec?: number } = {}): Promise<LoadSnapshot> {
  if (!agents.length) throw new ApsError('ValidationError', 'No load agent was given');
  // (said here, before this computer's own checks: they would compare the addresses with its network cards, and the agents would then leave them out without a word)
  if (cfg.sourceAddresses?.length)
    throw new ApsError('ConfigurationError', 'Send from is for this computer’s own addresses; with agents each agent sends from its own address', { suggestions: ['Leave out the source addresses (--source-address) when the test runs on agents, or run it without --agent.'] });
  if (cfg.target.kind !== 'http' && cfg.target.kind !== 'sequence')
    throw new ApsError('ValidationError', `Agents send HTTP requests (a URL or a collection without its scripts): a ${cfg.target.kind} test runs on the machine that has the workspace`, { suggestions: ['Run it without --agent, or put the requests in a collection.'] });
  const all = requestsOf(cfg);
  if (all.some(readsFile)) throw new ApsError('ValidationError', 'A request that sends a file or uses a client certificate file cannot run on agents: the file is on this machine');
  // "localhost" would be each agent's own machine
  const far = agents.filter((a) => !isThisMachine(a.host));
  const local = all.map((r) => new URL(r.url).hostname).find((h) => /^(localhost|127\.|\[?::1\]?$)/i.test(h));
  if (far.length && local) throw new ApsError('ValidationError', `The test sends to ${local}, which on an agent is the agent’s own machine: give the server an address the agents can reach`);
  if (!deps.prepared) await prepareLoadTest(cfg, deps); // every check here, before an agent is asked
  // agents that are still starting (CI jobs started together): asked again until they answer, for as long as was said
  const until = Date.now() + Math.max(0, o.waitSec ?? 0) * 1000;
  const ask = async (a: LoadAgentRef): Promise<Awaited<ReturnType<typeof loadAgentInfo>>> => {
    for (;;) {
      try {
        return await loadAgentInfo(a, { signal: deps.signal });
      } catch (e) {
        if (!(e instanceof ApsError) || e.kind !== 'NetworkError' || Date.now() >= until || deps.signal?.aborted) throw e;
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  };
  const infos = await Promise.all(agents.map(ask));
  infos.forEach((info, i) => {
    if (info.version !== ENGINE_VERSION) throw new ApsError('ValidationError', `The agent at ${nameOf(agents[i]!)} is TestPion ${info.version}, this is ${ENGINE_VERSION}: both must be the same version to add their numbers up`);
    if (info.busy) throw new ApsError('ConflictError', `The agent at ${nameOf(agents[i]!)} is running another test`);
  });
  // a generator for each 50 users, an agent after the other, none more than it has cores for; every agent at least one
  const users = peakUsers(cfg);
  const want = Math.max(agents.length, Math.min(Math.ceil(users / USERS_PER_GENERATOR), users));
  const each = agents.map(() => 1);
  for (let left = want - agents.length, moved = true; left > 0 && moved; ) {
    moved = false;
    for (let i = 0; i < agents.length && left > 0; i++)
      if (each[i]! < infos[i]!.generators) {
        each[i]!++;
        left--;
        moved = true;
      }
  }
  if (users < agents.length) throw new ApsError('ValidationError', `${users} virtual user${users === 1 ? '' : 's'} cannot be shared out over ${agents.length} agents`);
  const generators = agents.flatMap((a, i) => agentGenerators(a, each[i]!, o.silenceSec ? o.silenceSec * 1000 : undefined));
  return runLoadOn(generators, cfg, deps, { agents: agents.length });
}

/**
 * The agents of a run as the app and an AI agent give them: texts (`host:port=code`, several in one text too) whose code may be a
 * `{{variable}}`, so the code stays in a secret variable and out of the saved load test. Every code is masked from then on.
 */
export function resolveLoadAgents(input: unknown, resolve: (text: string) => string, redactor?: { addSecret(value: string): void }): LoadAgentRef[] {
  if (input === undefined || input === null || input === '') return [];
  if (typeof input !== 'string' && !(Array.isArray(input) && input.every((x) => typeof x === 'string'))) throw new ApsError('ValidationError', 'agents: is a list of "host:port=code" texts (the code is what the agent printed when it started)');
  const agents = parseLoadAgents((Array.isArray(input) ? (input as string[]) : [input as string]).map((t) => resolve(t)));
  for (const a of agents) redactor?.addSecret(a.token);
  return agents;
}

/** runLoad on this machine's threads, or on agents when some are given. */
export function runLoadAnywhere(cfg: LoadTestConfig, deps: LoadTestDeps, opts: Parameters<typeof runLoad>[2] & { agents?: LoadAgentRef[]; agentWaitSec?: number } = {}): Promise<LoadSnapshot> {
  return opts.agents?.length ? runLoadOnAgents(cfg, deps, opts.agents, { waitSec: opts.agentWaitSec }) : runLoad(cfg, deps, opts);
}
