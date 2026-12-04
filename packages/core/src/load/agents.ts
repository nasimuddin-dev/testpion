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
 *   - One test at a time; when the controller goes away, the test stops.
 */
import { createServer, request as httpsRequest, type Server } from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { connect as tlsConnect } from 'node:tls';
import { createHash, randomBytes, timingSafeEqual, X509Certificate } from 'node:crypto';
import { availableParallelism } from 'node:os';
import { ApsError, normalizeError } from '../errors.js';
import { ENGINE_VERSION } from '../version.js';
import { nodeRequire } from '../util/lazy-require.js';
import { peakUsers, prepareLoadTest, runLoadTest, isLocalHost, type LoadSnapshot, type LoadTestConfig, type LoadTestDeps } from './load.js';
import { findLoadWorkerFile, runLoad, runLoadOn, threadGenerator, type GeneratorMessage, type LoadGenerator } from './parallel.js';
import type { HttpRequestSpec } from '../model/types.js';

/** The default port of an agent. */
export const LOAD_AGENT_PORT = 7411;
const MAX_BODY = 64 * 1024 * 1024;
const USERS_PER_GENERATOR = 50;
/** An agent says its counts every second: one that says nothing for this long is gone. */
const AGENT_SILENCE_MS = 15_000;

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

const hostAllowed = (host: string, list: string[]): boolean => list.some((p) => (p.startsWith('*.') ? host.toLowerCase().endsWith(p.slice(1).toLowerCase()) : host.toLowerCase() === p.toLowerCase()));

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
  if (!Array.isArray(shards) || !shards.length || shards.length > 64 || shards.some((s) => !Number.isInteger(s?.index) || !Number.isInteger(s?.count) || s.index < 0 || s.count < 1 || s.index >= s.count))
    throw new ApsError('ValidationError', 'The agent was given no valid share of the test');
  const all = requestsOf(cfg);
  if (all.some(readsFile)) throw new ApsError('ValidationError', 'A request that sends a file or uses a client certificate file cannot run on an agent: the file is on the controller’s machine');
  for (const r of all) {
    let host: string;
    try {
      host = new URL(r.url).hostname;
    } catch {
      throw new ApsError('ValidationError', `The agent got a request without a full URL: ${String(r.url).slice(0, 80)}`);
    }
    if (o.allowHosts?.length && !hostAllowed(host, o.allowHosts)) throw new ApsError('ValidationError', `This agent does not send to ${host}: it was started with --allow-host ${o.allowHosts.join(' ')}`);
  }
  const users = Math.ceil((peakUsers(cfg) * shards.length) / shards[0]!.count);
  const maxVus = o.maxVus ?? 1000;
  if (users > maxVus) throw new ApsError('ValidationError', `This agent takes at most ${maxVus} virtual users (--max-vus); its share of the test is ${users}`);
  const seconds = cfg.stages?.length ? cfg.stages.reduce((n, s) => n + s.durationSec, 0) : cfg.durationSec;
  const maxSec = o.maxDurationSec ?? 3600;
  if (!(seconds > 0) || seconds > maxSec) throw new ApsError('ValidationError', `This agent runs a test for at most ${maxSec} s (--max-duration), not ${seconds} s`);
  // the controller's own addresses, start delay and whole-test rules mean nothing here
  const { sourceAddresses: _s, abortOn: _a, startDelaySec: _d, ...rest } = cfg;
  return rest;
}

const readBody = (req: IncomingMessage): Promise<string> =>
  new Promise((ok, fail) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (d: Buffer) => {
      size += d.length;
      if (size > MAX_BODY) {
        fail(new ApsError('ValidationError', 'The test is too large for an agent (64 MB)'));
        req.destroy();
      } else chunks.push(d);
    });
    req.on('end', () => ok(Buffer.concat(chunks).toString('utf8')));
    req.on('error', fail);
  });

/** Start an agent. It runs until `close()`. */
export async function startLoadAgent(o: LoadAgentOptions = {}): Promise<LoadAgent> {
  const token = o.token?.trim() || randomBytes(24).toString('base64url');
  if (token.length < 16) throw new ApsError('ValidationError', 'An agent’s token has at least 16 characters (leave it out and one is made)');
  if (token.includes('.')) throw new ApsError('ValidationError', 'An agent’s token has no dot in it (the pairing code is token.fingerprint)');
  const tls = o.identity ? readIdentity(o.identity) : agentCertificate();
  const cores = availableParallelism();
  const capacity = Math.max(1, Math.floor(cores / 2));
  let stopCurrent: (() => void) | undefined;
  let running = false;

  const json = (res: ServerResponse, status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const auth = String(req.headers.authorization ?? '');
    if (!auth.startsWith('Bearer ') || !sameText(auth.slice(7), token)) return void json(res, 401, { error: { kind: 'AuthenticationError', message: 'This load agent does not know you: the pairing code is wrong or from an earlier start of the agent' } });
    const path = (req.url ?? '').split('?')[0];
    if (req.method === 'GET' && path === '/info') return void json(res, 200, { version: ENGINE_VERSION, generators: capacity, busy: running, maxVus: o.maxVus ?? 1000 });
    if (req.method === 'POST' && path === '/stop') {
      stopCurrent?.();
      return void json(res, 200, { stopped: true });
    }
    if (req.method !== 'POST' || path !== '/run') return void json(res, 404, { error: { kind: 'ValidationError', message: 'A load agent has /info, /run and /stop' } });
    if (running) return void json(res, 409, { error: { kind: 'ConflictError', message: 'This agent is running a test already' } });
    running = true;
    let released = false;
    try {
      const asked = JSON.parse(await readBody(req)) as { version?: string; cfg: LoadTestConfig; shards: Array<{ index: number; count: number }> };
      if (asked.version !== ENGINE_VERSION) throw new ApsError('ValidationError', `The agent is TestPion ${ENGINE_VERSION}, the controller ${asked.version ?? 'unknown'}: both must be the same version to add their numbers up`);
      const cfg = checkAgentRun(asked.cfg, asked.shards, o);
      const shards = asked.shards;
      if (shards.length > capacity) throw new ApsError('ValidationError', `This agent has ${capacity} generator${capacity === 1 ? '' : 's'}, not ${shards.length}`);
      await prepareLoadTest(cfg, {}); // the test's safeguards, as this machine sees them
      const file = shards.length > 1 ? findLoadWorkerFile(o.workerFile) : undefined;
      const ctrl = new AbortController();
      stopCurrent = () => ctrl.abort();
      res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' });
      const say = (k: number, m: GeneratorMessage) => void (res.writableEnded || res.write(toWire({ k, m }) + '\n'));
      // the controller went away: the test stops
      res.on('close', () => ctrl.abort());
      o.onEvent?.({ type: 'run', users: Math.ceil((peakUsers(cfg) * shards.length) / shards[0]!.count), durationSec: cfg.durationSec, generators: shards.length, target: (() => { const u = new URL(requestsOf(cfg)[0]!.url); return `${u.protocol}//${u.host}`; })() });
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
      if (res.headersSent) res.end(JSON.stringify({ k: 0, m: { type: 'error', error: err } }) + '\n');
      else json(res, err.kind === 'ValidationError' || err.kind === 'ConfigurationError' ? 400 : 500, { error: { kind: err.kind, message: err.message } });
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

/** One request to an agent; the answer's stream when it is 200, else its error. */
async function agentCall(a: LoadAgentRef, method: string, path: string, body?: string): Promise<IncomingMessage> {
  const ca = await agentCertificateOf(a);
  return new Promise((ok, fail) => {
    // the certificate is the agent's identity (its name is not): the fingerprint is compared once more on this very connection
    const checkServerIdentity = (_host: string, cert: { fingerprint256?: string }) => (pin(cert.fingerprint256) === a.fingerprint ? undefined : new Error('another certificate than the pairing code’s'));
    const req = httpsRequest({ agent: false, ca: [ca], rejectUnauthorized: true, checkServerIdentity, host: a.host, port: a.port, method, path, headers: { authorization: `Bearer ${a.token}`, ...(body !== undefined ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {}) } }, (res) => {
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
    req.once('error', (e) => fail(new ApsError('NetworkError', `The load agent at ${nameOf(a)}: ${e.message}`)));
    req.end(body);
  });
}

const readJson = async (res: IncomingMessage): Promise<unknown> => {
  const chunks: Buffer[] = [];
  for await (const d of res) chunks.push(d as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
};

/** What an agent says about itself. */
export async function loadAgentInfo(a: LoadAgentRef): Promise<{ version: string; generators: number; busy: boolean; maxVus: number }> {
  return (await readJson(await agentCall(a, 'GET', '/info'))) as { version: string; generators: number; busy: boolean; maxVus: number };
}

/** The generators one agent gives: they share one connection, opened when the first is told to run. */
function agentGenerators(a: LoadAgentRef, n: number): LoadGenerator[] {
  const on: Array<Parameters<LoadGenerator['open']>[0] | undefined> = [];
  const asked: Array<{ index: number; count: number }> = [];
  const finished: boolean[] = [];
  let cfg: LoadTestConfig | undefined;
  let stream: IncomingMessage | undefined;
  let sent = false;
  let closed = false;
  let heard = 0;
  let watch: ReturnType<typeof setInterval> | undefined;
  const lostAll = (e: Error) => {
    clearInterval(watch);
    on.forEach((h, k) => void (finished[k] || h?.lost(e)));
  };
  const send = () => {
    if (sent || closed) return;
    sent = true;
    heard = Date.now();
    watch = setInterval(() => {
      if (finished.filter(Boolean).length === n) return clearInterval(watch);
      if (Date.now() - heard > AGENT_SILENCE_MS) {
        stream?.destroy();
        lostAll(new ApsError('NetworkError', `The load agent at ${nameOf(a)} has said nothing for ${AGENT_SILENCE_MS / 1000} s: it is gone, or the network between you is`));
      }
    }, 1000);
    watch.unref();
    agentCall(a, 'POST', '/run', JSON.stringify({ version: ENGINE_VERSION, cfg, shards: asked })).then((res) => {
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
    }, lostAll);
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
      if (k === 0 && sent && !closed) void agentCall(a, 'POST', '/stop').then((r) => r.resume(), () => undefined);
    },
    close: async () => {
      closed = true;
      clearInterval(watch);
      stream?.destroy();
    },
  }));
}

/**
 * Run a test on agents: each is asked what it has, the users are shared out (a generator for each 50 users, as many
 * as the agents have between them), and the results come back as one. HTTP targets only.
 */
export async function runLoadOnAgents(cfg: LoadTestConfig, deps: LoadTestDeps, agents: LoadAgentRef[], o: { waitSec?: number } = {}): Promise<LoadSnapshot> {
  if (!agents.length) throw new ApsError('ValidationError', 'No load agent was given');
  if (cfg.target.kind !== 'http' && cfg.target.kind !== 'sequence')
    throw new ApsError('ValidationError', `Agents send HTTP requests (a URL or a collection without its scripts): a ${cfg.target.kind} test runs on the machine that has the workspace`, { suggestions: ['Run it without --agent, or put the requests in a collection.'] });
  const all = requestsOf(cfg);
  if (all.some(readsFile)) throw new ApsError('ValidationError', 'A request that sends a file or uses a client certificate file cannot run on agents: the file is on this machine');
  // "localhost" would be each agent's own machine
  const far = agents.filter((a) => !isLocalHost(a.host));
  const local = all.map((r) => new URL(r.url).hostname).find((h) => /^(localhost|127\.|\[?::1\]?$)/i.test(h));
  if (far.length && local) throw new ApsError('ValidationError', `The test sends to ${local}, which on an agent is the agent’s own machine: give the server an address the agents can reach`);
  if (!deps.prepared) await prepareLoadTest(cfg, deps); // every check here, before an agent is asked
  // agents that are still starting (CI jobs started together): asked again until they answer, for as long as was said
  const until = Date.now() + Math.max(0, o.waitSec ?? 0) * 1000;
  const ask = async (a: LoadAgentRef): Promise<Awaited<ReturnType<typeof loadAgentInfo>>> => {
    for (;;) {
      try {
        return await loadAgentInfo(a);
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
  const generators = agents.flatMap((a, i) => agentGenerators(a, each[i]!));
  return runLoadOn(generators, cfg, deps, { agents: agents.length });
}

/** runLoad on this machine's threads, or on agents when some are given. */
export function runLoadAnywhere(cfg: LoadTestConfig, deps: LoadTestDeps, opts: Parameters<typeof runLoad>[2] & { agents?: LoadAgentRef[]; agentWaitSec?: number } = {}): Promise<LoadSnapshot> {
  return opts.agents?.length ? runLoadOnAgents(cfg, deps, opts.agents, { waitSec: opts.agentWaitSec }) : runLoad(cfg, deps, opts);
}
