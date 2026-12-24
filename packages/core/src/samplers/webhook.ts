/**
 * The webhook step: opens an address on this computer that another system calls, and waits for the call. Two steps, because the
 * address has to exist before the request that makes the other system call it:
 *
 *   - name: Open the callback address
 *     type: webhook
 *     listen: true                                   # or { port, path, host, publicUrl, respond: { status, headers, body } }
 *     extract: { callbackUrl: $.url }
 *   - name: Pay
 *     type: http
 *     method: POST
 *     url: "{{baseUrl}}/payments"
 *     body: { amount: 10, callback: "{{callbackUrl}}" }
 *   - name: The payment is confirmed
 *     type: webhook
 *     url: "{{callbackUrl}}"
 *     where: { method: POST, json: { type: payment.succeeded } }
 *     verify: { scheme: stripe, secret: "{{webhookSecret}}" }
 *     timeoutMs: 20000
 *     extract: { paymentId: $.call.json.data.id }
 *
 * `listen` answers at once with `{ url, path, port }`. The wait answers with `{ call, calls }`: the calls that match `where`, in the
 * order they came, also the ones that came before the step ran; `call` is the first. A call is `{ method, path, query, headers, body,
 * json?, receivedAt, signature? }`. A call a step took is not given to a later one.
 *
 * The address listens on 127.0.0.1 unless `host` says otherwise, on a path nobody can guess unless `path` names one. Every address of
 * a run with the same host and port shares one server, so a load test with a thousand users opens one port. It closes with the run.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ApsError } from '../errors.js';
import type { CheckResult, TestBase } from '../model/types.js';
import type { Sampler } from '../runner/samplers.js';

interface Respond {
  status?: number;
  headers?: Record<string, string>;
  body?: unknown;
}
export interface WebhookListen {
  port?: number | string;
  path?: string;
  host?: string;
  /** What the other system calls when it is not on this computer: the address of the tunnel or proxy that leads here. */
  publicUrl?: string;
  respond?: Respond;
}
const SCHEMES = ['github', 'stripe', 'slack', 'standard', 'hmac'] as const;
interface WebhookVerify {
  scheme: (typeof SCHEMES)[number];
  secret: string;
  /** hmac: the header that holds the signature, its hash, how it is written and what stands before it. */
  header?: string;
  algorithm?: string;
  encoding?: string;
  prefix?: string;
  /** stripe, slack, standard: how old a call may be (default 300 s; 0: any age). */
  toleranceSec?: number;
}
export interface WebhookTest extends Omit<TestBase, 'type'> {
  type: 'webhook';
  listen?: WebhookListen;
  url?: string;
  calls?: number;
  forMs?: number;
  where?: { method?: string; headers?: Record<string, string>; query?: Record<string, string>; json?: unknown; contains?: string };
  verify?: WebhookVerify;
}

export interface WebhookCall {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: string;
  json?: unknown;
  receivedAt: string;
}
interface Kept extends WebhookCall {
  raw: Buffer;
}
interface Address {
  respond: Respond;
  calls: Kept[];
  waiting: Set<() => void>;
  /** Takes the address off its server. */
  drop: () => void;
}

const MAX_BODY = 5 * 1024 * 1024;
const MAX_CALLS = 1000;
const MAX_ADDRESSES = 10_000;

/** The open addresses of a run: one server for each host and port, one entry for each path. */
export class WebhookHub {
  private servers = new Map<string, Promise<{ server: Server; port: number; addresses: Map<string, Address> }>>(); // bounded: one per host and port a run listens on; emptied by close
  private byUrl = new Map<string, Address>(); // bounded: `most` (the oldest nobody waits on goes), emptied by close

  constructor(private most = MAX_ADDRESSES) {}

  async open(l: WebhookListen): Promise<{ url: string; path: string; port: number }> {
    const host = l.host?.trim() || '127.0.0.1';
    const wanted = Number(l.port ?? 0);
    if (!Number.isInteger(wanted) || wanted < 0 || wanted > 65535) throw new ApsError('ConfigurationError', `listen.port is a port number (0 or none: a free one), not "${String(l.port)}"`);
    const path = l.path?.trim() ? `/${l.path.trim().replace(/^\/+/, '')}` : `/${randomBytes(12).toString('hex')}`;
    const key = `${host}:${wanted}`;
    let opening = this.servers.get(key);
    if (!opening) {
      this.servers.set(key, (opening = this.listen(host, wanted)));
      opening.catch(() => this.servers.delete(key));
    }
    const { port, addresses } = await opening;
    // the same address opened again (a retry, the next round): a fresh start
    const address: Address = { respond: l.respond ?? {}, calls: [], waiting: new Set(), drop: () => addresses.get(path) === address && addresses.delete(path) };
    addresses.set(path, address);
    const shown = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
    const base = l.publicUrl?.trim() ? l.publicUrl.trim().replace(/\/+$/, '') : `http://${shown.includes(':') ? `[${shown}]` : shown}:${port}`;
    const url = `${base}${path}`;
    this.byUrl.delete(url); // (opened again: the newest of them)
    this.byUrl.set(url, address);
    // a long load test opens one per round: those of finished rounds go
    if (this.byUrl.size > this.most)
      for (const [u, a] of this.byUrl) {
        if (a === address || a.waiting.size) continue;
        a.drop();
        this.byUrl.delete(u);
        break;
      }
    return { url, path, port };
  }

  private listen(host: string, port: number) {
    const addresses = new Map<string, Address>(); // bounded: with byUrl
    const server = createServer((req, res) => void this.take(addresses, req, res));
    return new Promise<{ server: Server; port: number; addresses: Map<string, Address> }>((resolve, reject) => {
      server.once('error', (e: NodeJS.ErrnoException) =>
        reject(new ApsError('ConfigurationError', e.code === 'EADDRINUSE' ? `Port ${port} is in use: the webhook address cannot be opened there` : `The webhook address cannot be opened on ${host}:${port}: ${e.message}`, { suggestions: ['Leave out listen.port for a free one.'], cause: e })),
      );
      server.listen(port, host, () => {
        server.unref(); // a run that ends without closing never keeps the process
        resolve({ server, port: (server.address() as AddressInfo).port, addresses });
      });
    });
  }

  private async take(addresses: Map<string, Address>, req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const u = new URL(req.url ?? '/', 'http://localhost');
      const a = addresses.get(u.pathname);
      if (!a) {
        req.resume();
        return void res.writeHead(404, { connection: 'close' }).end();
      }
      const parts: Buffer[] = [];
      let size = 0;
      for await (const part of req as AsyncIterable<Buffer>) {
        size += part.length;
        if (size > MAX_BODY) return void res.writeHead(413, { connection: 'close' }).end();
        parts.push(part);
      }
      const raw = Buffer.concat(parts);
      const body = raw.toString('utf8');
      let json: unknown;
      try {
        json = body.trim() ? JSON.parse(body) : undefined;
      } catch {
        /* not JSON: the body is there as text */
      }
      const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : String(v ?? '')]));
      if (a.calls.length < MAX_CALLS)
        a.calls.push({ method: req.method ?? 'GET', path: u.pathname, query: Object.fromEntries(u.searchParams), headers, body, ...(json !== undefined ? { json } : {}), receivedAt: new Date().toISOString(), raw });
      const r = a.respond;
      const text = r.body === undefined ? '' : typeof r.body === 'string' ? r.body : JSON.stringify(r.body);
      res.writeHead(r.status ?? 200, { ...(text && typeof r.body !== 'string' ? { 'content-type': 'application/json' } : {}), ...(r.headers ?? {}) }).end(text);
      for (const wake of [...a.waiting]) wake();
    } catch {
      // the caller went away, or a header the answer cannot have: the server goes on
      res.destroy();
    }
  }

  at(url: string): Address | undefined {
    return this.byUrl.get(url.trim());
  }

  async close(): Promise<void> {
    const all = [...this.servers.values()];
    this.servers.clear();
    this.byUrl.clear();
    await Promise.all(
      all.map(async (p) => {
        const s = await p.catch(() => undefined);
        if (!s) return;
        s.server.closeAllConnections();
        await new Promise<void>((r) => s.server.close(() => r()));
      }),
    );
  }
}

/** For a step run outside an engine context. */
const shared = new WebhookHub();

/** Whether `have` holds everything `want` says: a map's named fields, a list's items in order, else the same value (as text). */
function holds(have: unknown, want: unknown): boolean {
  if (Array.isArray(want)) return Array.isArray(have) && want.length <= have.length && want.every((w, i) => holds(have[i], w));
  if (want && typeof want === 'object') return !!have && typeof have === 'object' && Object.entries(want).every(([k, w]) => Object.hasOwn(have, k) && holds((have as Record<string, unknown>)[k], w));
  return have === want || (have !== null && have !== undefined && typeof have !== 'object' && String(have) === String(want));
}

function matches(c: WebhookCall, w: WebhookTest['where']): boolean {
  if (!w) return true;
  if (w.method && c.method !== w.method.toUpperCase()) return false;
  if (w.headers && !Object.entries(w.headers).every(([k, v]) => c.headers[k.toLowerCase()] === String(v))) return false;
  if (w.query && !holds(c.query, w.query)) return false;
  if (w.json !== undefined && !holds(c.json, w.json)) return false;
  return w.contains === undefined || c.body.includes(String(w.contains));
}

const same = (a: Buffer, b: Buffer) => a.length === b.length && timingSafeEqual(a, b);

/** Why the call's signature is wrong, or undefined when it is right. `now` in ms. */
export function webhookSignatureProblem(c: { headers: Record<string, string>; raw: Buffer }, v: WebhookVerify, now = Date.now()): string | undefined {
  const { raw } = c;
  const mac = (algorithm: string, key: string | Buffer, ...parts: Array<string | Buffer>) => {
    const h = createHmac(algorithm, key);
    for (const p of parts) h.update(p);
    return h.digest();
  };
  const head = (name: string) => c.headers[name.toLowerCase()];
  const old = (t: string | undefined) => {
    const at = Number(t);
    if (!t || !Number.isFinite(at)) return 'the call has no time that can be read';
    const tolerance = v.toleranceSec ?? 300;
    return tolerance > 0 && Math.abs(now / 1000 - at) > tolerance ? `the call was signed ${Math.round(Math.abs(now / 1000 - at))} s from now (at most ${tolerance} s)` : undefined;
  };
  if (v.scheme === 'github') {
    const given = head('x-hub-signature-256');
    if (!given) return 'there is no X-Hub-Signature-256 header';
    return same(Buffer.from(given), Buffer.from(`sha256=${mac('sha256', v.secret, raw).toString('hex')}`)) ? undefined : 'X-Hub-Signature-256 is not the signature of this body with the secret';
  }
  if (v.scheme === 'stripe') {
    const given = head('stripe-signature');
    if (!given) return 'there is no Stripe-Signature header';
    const parts = given.split(',').map((x) => x.trim().split('=') as [string, string]);
    const t = parts.find(([k]) => k === 't')?.[1];
    const want = Buffer.from(mac('sha256', v.secret, `${t}.`, raw).toString('hex'));
    if (!parts.some(([k, s]) => k === 'v1' && same(Buffer.from(s ?? ''), want))) return 'Stripe-Signature is not the signature of this body with the secret';
    return old(t);
  }
  if (v.scheme === 'slack') {
    const given = head('x-slack-signature');
    const t = head('x-slack-request-timestamp');
    if (!given) return 'there is no X-Slack-Signature header';
    if (!same(Buffer.from(given), Buffer.from(`v0=${mac('sha256', v.secret, `v0:${t}:`, raw).toString('hex')}`))) return 'X-Slack-Signature is not the signature of this body with the secret';
    return old(t);
  }
  if (v.scheme === 'standard') {
    const given = head('webhook-signature');
    const t = head('webhook-timestamp');
    if (!given) return 'there is no webhook-signature header';
    const want = Buffer.from(mac('sha256', Buffer.from(v.secret.replace(/^whsec_/, ''), 'base64'), `${head('webhook-id')}.${t}.`, raw).toString('base64'));
    if (!given.split(' ').some((s) => s.startsWith('v1,') && same(Buffer.from(s.slice(3)), want))) return 'webhook-signature is not the signature of this body with the secret';
    return old(t);
  }
  const name = v.header ?? 'x-signature';
  const given = head(name);
  if (!given) return `there is no ${name} header`;
  const want = `${v.prefix ?? ''}${mac(v.algorithm ?? 'sha256', v.secret, raw).toString((v.encoding ?? 'hex') as 'hex')}`;
  return same(Buffer.from(given), Buffer.from(want)) ? undefined : `${name} is not the signature of this body with the secret`;
}

const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const has = (v: unknown) => v !== undefined && v !== null && v !== '';
const problem = (text: string, where: string) => new ApsError('ConfigurationError', `${text} ${where}`);
function known(o: Record<string, unknown>, keys: string[], what: string, where: string): void {
  const other = Object.keys(o).filter((k) => !keys.includes(k));
  if (other.length) throw problem(`${what} has ${keys.join(', ')}, not ${other.join(', ')}`, where);
}
function texts(v: unknown, what: string, where: string): Record<string, string> {
  if (!isMap(v)) throw problem(`${what} is a map of names and values`, where);
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, String(x)]));
}

const sampler: Pick<Sampler, 'type' | 'summary' | 'read'> & {
  run(test: WebhookTest, ...rest: Parameters<Sampler['run']> extends [unknown, ...infer R] ? R : never): ReturnType<Sampler['run']>;
  production(test: WebhookTest): { action: string; changesData: boolean };
  targets(): string[];
} = {
  type: 'webhook',
  summary: 'webhook (open an address another system calls, or wait for the call)',
  read(raw, where) {
    if (has(raw.listen) && raw.listen !== false) {
      if (has(raw.url) || has(raw.where) || has(raw.verify) || has(raw.calls)) throw problem('A webhook step opens an address (listen:) or waits for a call (url:, where:, verify:, calls:), not both: write two steps', where);
      const l = raw.listen === true || raw.listen === 'true' ? {} : raw.listen;
      if (!isMap(l)) throw problem('listen: is true or { port, path, host, publicUrl, respond }', where);
      known(l, ['port', 'path', 'host', 'publicUrl', 'respond'], 'listen:', where);
      if (has(l.respond)) {
        if (!isMap(l.respond)) throw problem('listen.respond is { status, headers, body }', where);
        known(l.respond, ['status', 'headers', 'body'], 'listen.respond', where);
        const status = Number(l.respond.status ?? 200);
        if (!Number.isInteger(status) || status < 200 || status > 599) throw problem('listen.respond.status is an HTTP status (200 to 599)', where);
        l.respond = { ...l.respond, ...(has(l.respond.status) ? { status } : {}), ...(has(l.respond.headers) ? { headers: texts(l.respond.headers, 'listen.respond.headers', where) } : {}) };
      }
      return { listen: l };
    }
    if (typeof raw.url !== 'string' || !raw.url.trim()) throw problem('A webhook step needs listen: true (open an address), or url: the address a step before it opened, such as "{{callbackUrl}}"', where);
    const out: Record<string, unknown> = { url: raw.url.trim() };
    if (has(raw.calls)) {
      const n = Number(raw.calls);
      if (!Number.isInteger(n) || n < 0 || n > MAX_CALLS) throw problem(`calls: is how many calls to wait for (1 to ${MAX_CALLS}; 0 with forMs: none may come)`, where);
      out.calls = n;
    }
    if (has(raw.forMs)) {
      const n = Number(raw.forMs);
      if (!Number.isFinite(n) || n < 1 || n > 3_600_000) throw problem('forMs: is how long to listen, in milliseconds (1 to 3600000)', where);
      out.forMs = n;
    }
    if (out.calls === 0 && !out.forMs) throw problem('calls: 0 (no call may come) needs forMs: how long to watch', where);
    if (has(raw.where)) {
      if (!isMap(raw.where)) throw problem('where: is { method, headers, query, json, contains }', where);
      known(raw.where, ['method', 'headers', 'query', 'json', 'contains'], 'where:', where);
      const w = raw.where;
      out.where = { ...w, ...(has(w.headers) ? { headers: texts(w.headers, 'where.headers', where) } : {}), ...(has(w.query) ? { query: texts(w.query, 'where.query', where) } : {}) };
    }
    if (has(raw.verify)) {
      if (!isMap(raw.verify)) throw problem('verify: is { scheme, secret }', where);
      const v = raw.verify;
      known(v, ['scheme', 'secret', 'header', 'algorithm', 'encoding', 'prefix', 'toleranceSec'], 'verify:', where);
      const scheme = v.scheme ?? 'hmac';
      if (!SCHEMES.includes(scheme as 'hmac')) throw problem(`verify.scheme is ${SCHEMES.join(', ')}, not "${String(scheme)}"`, where);
      if (!has(v.secret)) throw problem('verify: needs secret: the signing secret, from a {{secret variable}}', where);
      if (has(v.algorithm) && !['sha1', 'sha256', 'sha512'].includes(String(v.algorithm))) throw problem('verify.algorithm is sha256, sha1 or sha512', where);
      if (has(v.encoding) && !['hex', 'base64', 'base64url'].includes(String(v.encoding))) throw problem('verify.encoding is hex, base64 or base64url', where);
      if (has(v.toleranceSec) && !(Number(v.toleranceSec) >= 0)) throw problem('verify.toleranceSec is a number of seconds (0: any age)', where);
      out.verify = { ...v, scheme, secret: String(v.secret), ...(has(v.toleranceSec) ? { toleranceSec: Number(v.toleranceSec) } : {}) };
    }
    return out;
  },
  async run(test, scope, svc, span, signal) {
    const hub = svc.webhooks ?? shared;
    const t0 = performance.now();
    if (test.listen) {
      const r = await hub.open(scope.resolveDeep(test.listen));
      span.event('webhook address open', { port: r.port, path: r.path });
      return { ctx: { status: 200, body: r, text: JSON.stringify(r), latencyMs: performance.now() - t0 }, input: 'listen', output: r.url };
    }
    const url = scope.resolve(test.url!);
    const where = test.where && scope.resolveDeep(test.where);
    const verify = test.verify && scope.resolveDeep(test.verify);
    svc.redactor.addSecret(verify?.secret);
    const address = hub.at(url);
    if (!address)
      throw new ApsError('ConfigurationError', `No step of this run opened the webhook address ${url || '(empty)'}`, {
        why: 'An address is open from its listen: step to the end of the run.',
        suggestions: ['Put a webhook step with listen: true before the request that causes the call, and save its address: extract: { callbackUrl: $.url }.', 'Then wait on it with url: "{{callbackUrl}}".'],
      });
    const wanted = test.calls ?? 1;
    /** `forMs` alone: everything that comes in that time. */
    const everything = !!test.forMs && test.calls === undefined;
    // a little under the step's own limit, so what came is said instead of "timed out"
    const limit = test.timeoutMs ?? svc.defaultTimeoutMs;
    const waitMs = Math.min(test.forMs ?? Infinity, Math.max(20, limit - Math.min(250, limit / 10)));
    const found = () => address.calls.filter((c) => matches(c, where));
    await new Promise<void>((resolve, reject) => {
      // (calls: 0 watches the whole time, or until the call that may not come)
      const enough = () => !everything && found().length >= Math.max(wanted, 1);
      const end = () => {
        clearTimeout(timer);
        address.waiting.delete(wake);
        signal.removeEventListener('abort', stop);
      };
      const wake = () => enough() && (end(), resolve());
      const stop = () => (end(), reject(new ApsError('CancelledError', 'Cancelled')));
      const timer = setTimeout(() => (end(), resolve()), waitMs);
      address.waiting.add(wake);
      signal.addEventListener('abort', stop, { once: true });
      if (signal.aborted) stop();
      else wake();
    });
    const got = everything ? found() : found().slice(0, Math.max(wanted, 1));
    if (got.length < wanted && !test.forMs) {
      const others = address.calls.length - got.length;
      throw new ApsError('TimeoutError', `${got.length ? `Only ${got.length} of ${wanted} calls` : 'No call'} came to the webhook address in ${Math.round(waitMs / 1000)} s`, {
        why: others ? `${others} other call(s) came that where: does not match.` : 'Nothing called the address.',
        suggestions: ['Check that the request before this step gives the other system this address.', 'A system on another computer cannot reach 127.0.0.1: use listen: { host: 0.0.0.0 } in the same network, or a tunnel with listen.publicUrl.', 'Give the step more time: timeoutMs.'],
        details: { address: url, others: address.calls.slice(0, 5).map((c) => ({ method: c.method, body: svc.redactor.redactString(c.body.slice(0, 500)) })) },
      });
    }
    // taken: a later step waits for the next ones
    address.calls = address.calls.filter((c) => !got.includes(c));
    const checks: CheckResult[] = [];
    if (test.calls !== undefined && test.forMs)
      checks.push({ type: 'webhook-calls', name: `${wanted} call(s) in ${test.forMs} ms`, passed: got.length === wanted, source: 'deterministic', message: `${got.length} came`, expected: wanted, actual: got.length });
    const calls = got.map(({ raw, ...c }) => {
      if (!verify) return c;
      const why = webhookSignatureProblem({ headers: c.headers, raw }, verify);
      checks.push({ type: 'webhook-signature', name: `Signature (${verify.scheme})`, passed: !why, source: 'deterministic', message: why ?? 'The call is signed with the secret' });
      return { ...c, signature: why ? 'wrong' : 'ok' };
    });
    const body = { call: calls[0] ?? null, calls };
    return { ctx: { status: 200, headers: Object.entries(calls[0]?.headers ?? {}), body, text: JSON.stringify(body), latencyMs: performance.now() - t0 }, input: `${everything ? 'calls' : `${wanted} call(s)`} to ${url}`, output: calls.map((c) => `${c.method} ${c.path}\n${c.body}`).join('\n\n'), metadata: { calls: calls.length }, checks };
  },
  production: (test) => ({ action: `webhook step "${test.name}"`, changesData: false }),
  targets: () => [],
};

export const webhookSampler = sampler as unknown as Sampler;
