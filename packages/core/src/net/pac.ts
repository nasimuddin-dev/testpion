import { lookup } from 'node:dns/promises';
import { readFile } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { connect as netConnect } from 'node:net';
import { fileURLToPath } from 'node:url';
import { ApsError } from '../errors.js';
import { assertHostPath, assertLiteralAllowed, assertUrlAllowed } from './policy.js';

/**
 * A proxy auto-configuration (PAC) file: a script whose `FindProxyForURL(url, host)` names the proxies of an address. It comes
 * from the network, so it runs in the script engine of its own heap (scripts/sandbox.ts): no files, no processes, no requests;
 * the name lookups it asks for are made here and handed in. The path and query of an address are never shown to it.
 */
const MAX_BYTES = 1024 * 1024;
const LOAD_TIMEOUT_MS = 10_000;
const RELOAD_MS = 10 * 60_000;
const RETRY_MS = 30_000;
/** How long an answer is kept: a file may look at the time, and names move. */
const ANSWER_MS = 5 * 60_000;
const MAX_ANSWERS = 500;
const MAX_LOOKUPS = 20;
const PROBE_MS = 2000;

/** The functions a PAC file may call. `__dns` holds the names already looked up; a name that is missing is asked for in `__need`. */
const FUNCTIONS = String.raw`
let __need;
const __ip = (h) => /^\d{1,3}(\.\d{1,3}){3}$/.test(h);
const __int = (ip) => ip.split('.').reduce((a, o) => ((a << 8) | (o & 255)) >>> 0, 0);
function dnsResolve(host) {
  host = String(host).toLowerCase();
  if (__ip(host)) return host;
  if (!Object.prototype.hasOwnProperty.call(__dns, host)) { __need = __need || host; return null; }
  return __dns[host];
}
function isResolvable(host) { return dnsResolve(host) !== null; }
function myIpAddress() { return __me; }
function isPlainHostName(host) { return !String(host).includes('.'); }
function dnsDomainIs(host, domain) { return String(host).toLowerCase().endsWith(String(domain).toLowerCase()); }
function localHostOrDomainIs(host, full) { return host === full || (!host.includes('.') && full.startsWith(host + '.')); }
function dnsDomainLevels(host) { return String(host).split('.').length - 1; }
function isInNet(host, pattern, mask) {
  const ip = dnsResolve(host);
  return ip !== null && ((__int(ip) & __int(mask)) >>> 0) === ((__int(pattern) & __int(mask)) >>> 0);
}
function shExpMatch(text, glob) {
  return new RegExp('^' + String(glob).replace(/[.+^$(){}|\[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i').test(String(text));
}
function alert() {}
const __now = (args) => {
  const gmt = args[args.length - 1] === 'GMT';
  const d = new Date(__time + (gmt ? 0 : __offset));
  return { args: gmt ? args.slice(0, -1) : args, day: d.getUTCDay(), date: d.getUTCDate(), month: d.getUTCMonth(), year: d.getUTCFullYear(), s: d.getUTCHours() * 3600 + d.getUTCMinutes() * 60 + d.getUTCSeconds() };
};
const __between = (v, a, b) => (a <= b ? v >= a && v <= b : v >= a || v <= b);
const __DAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
const __MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
function weekdayRange(...all) {
  const n = __now(all);
  const a = __DAYS.indexOf(n.args[0]);
  return a >= 0 && __between(n.day, a, n.args[1] === undefined ? a : __DAYS.indexOf(n.args[1]));
}
function timeRange(...all) {
  const n = __now(all);
  const v = n.args.map(Number);
  if (v.length === 1) return Math.floor(n.s / 3600) === v[0];
  if (v.length === 2) return v[0] <= v[1] ? n.s >= v[0] * 3600 && n.s < v[1] * 3600 : n.s >= v[0] * 3600 || n.s < v[1] * 3600;
  const h = v.length / 2;
  const at = (p) => p[0] * 3600 + (p[1] || 0) * 60 + (p[2] || 0);
  return __between(n.s, at(v.slice(0, h)), at(v.slice(h)));
}
function dateRange(...all) {
  const n = __now(all);
  const part = (x) => (typeof x === 'string' && __MONTHS.includes(x) ? { month: __MONTHS.indexOf(x) } : Number(x) > 31 ? { year: Number(x) } : { date: Number(x) });
  const parts = n.args.map(part);
  const single = new Set(parts.map((p) => Object.keys(p)[0])).size === parts.length;
  const from = Object.assign({}, ...(single ? parts : parts.slice(0, parts.length / 2)));
  const to = single ? from : Object.assign({}, ...parts.slice(parts.length / 2));
  const key = (o) => (from.year === undefined ? 0 : o.year * 10000) + (from.month === undefined ? 0 : o.month * 100) + (from.date === undefined ? 0 : o.date);
  return __between(key(n), key(from), key(to));
}
`;

/** `PROXY a:8080; SOCKS5 b:1080; DIRECT` as proxy URLs in order; `undefined` is a direct connection. */
export function parsePacAnswer(answer: string): Array<string | undefined> {
  const out: Array<string | undefined> = [];
  for (const part of answer.split(';')) {
    const [kind = '', at = ''] = part.trim().split(/\s+/);
    const scheme = { PROXY: 'http', HTTP: 'http', HTTPS: 'https', SOCKS: 'socks4', SOCKS4: 'socks4', SOCKS5: 'socks5h' }[kind.toUpperCase()];
    if (kind.toUpperCase() === 'DIRECT') out.push(undefined);
    else if (scheme && URL.canParse(`${scheme}://${at}`) && at) out.push(`${scheme}://${at}`);
  }
  return out.length ? out : [undefined];
}

function myAddress(): string {
  const all = Object.values(networkInterfaces()).flatMap((l) => l ?? []);
  return all.find((a) => a.family === 'IPv4' && !a.internal)?.address ?? '127.0.0.1';
}

async function resolveName(host: string): Promise<string | null> {
  try {
    return (await lookup(host, { family: 4 })).address;
  } catch {
    return null; // "no such name" is an answer for a PAC file
  }
}

/** What a PAC script answers for one address. */
export async function evaluatePac(script: string, url: string, o: { resolve?: (host: string) => Promise<string | null>; now?: Date; myIp?: string } = {}): Promise<Array<string | undefined>> {
  const { evaluateSourceInThread } = await import('../scripts/sandbox.js');
  const u = new URL(url);
  const now = o.now ?? new Date();
  const dns: Record<string, string | null> = {};
  const host = u.hostname.replace(/^\[|\]$/g, '');
  for (let i = 0; i <= MAX_LOOKUPS; i++) {
    const given = { dns, me: o.myIp ?? myAddress(), time: now.getTime(), offset: -now.getTimezoneOffset() * 60_000, url: `${u.protocol}//${u.host}/`, host };
    const r = await evaluateSourceInThread(
      `const { dns: __dns, me: __me, time: __time, offset: __offset, url: __url, host: __host } = JSON.parse(${JSON.stringify(JSON.stringify(given))});
${FUNCTIONS}
${script}
;(() => { let r, e; try { r = FindProxyForURL(__url, __host); } catch (x) { e = String(x); } return JSON.stringify({ need: __need, r: r == null ? '' : String(r), e }); })()`,
      'proxy.pac',
      { timeoutMs: 1000, memoryMb: 32 },
    );
    if (r.error !== undefined) throw new Error(r.error);
    const got = JSON.parse(r.value ?? '{}') as { need?: string; r: string; e?: string };
    // a name it asked about: look it up and ask again, whatever it answered without it
    if (got.need !== undefined) {
      dns[got.need] = await (o.resolve ?? resolveName)(got.need);
      continue;
    }
    if (got.e) throw new Error(got.e);
    return parsePacAnswer(got.r);
  }
  throw new Error(`it looks up more than ${MAX_LOOKUPS} names for one address`);
}

export type PacFetch = (url: string, signal: AbortSignal) => Promise<Response>;

/** The text of a PAC file at a URL (redirects followed, each address checked against the network policy) or a path of this computer. */
export async function readPac(location: string, fetchDirect: PacFetch): Promise<string> {
  if (!/^https?:/i.test(location)) {
    const path = /^file:/i.test(location) ? fileURLToPath(location) : location;
    const text = await readFile(assertHostPath(path, 'PAC file'), 'utf8');
    if (text.length > MAX_BYTES) throw new Error('the file is larger than 1 MB');
    return text;
  }
  const signal = AbortSignal.timeout(LOAD_TIMEOUT_MS);
  let url = location;
  for (let hop = 0; hop < 5; hop++) {
    await assertUrlAllowed(url);
    const res = await fetchDirect(url, signal);
    const next = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
    if (next) {
      await res.body?.cancel();
      url = new URL(next, url).toString();
      if (!/^https?:/i.test(url)) throw new Error('it redirects to an address that is not http or https');
      continue;
    }
    if (!res.ok) throw new Error(`the server answered ${res.status}`);
    const parts: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of (res.body ?? []) as AsyncIterable<Uint8Array>) {
      if ((size += chunk.length) > MAX_BYTES) throw new Error('the file is larger than 1 MB');
      parts.push(chunk);
    }
    return Buffer.concat(parts).toString('utf8');
  }
  throw new Error('it redirects too often');
}

/** Whether something listens at a proxy's address (asked only when the file names more than one way). */
function reachable(proxy: string): Promise<boolean> {
  const u = new URL(proxy);
  return new Promise((resolve) => {
    const s = netConnect({ host: u.hostname.replace(/^\[|\]$/g, ''), port: Number(u.port) || ({ 'http:': 80, 'https:': 443 }[u.protocol] ?? 1080), timeout: PROBE_MS });
    const done = (ok: boolean) => {
      s.destroy();
      resolve(ok);
    };
    s.once('connect', () => done(true)).once('timeout', () => done(false)).once('error', () => done(false));
  });
}

/** One PAC file in use: read once, read again now and then, and its answers kept for a while. */
export class PacProxy {
  private script?: { text: string; at: number };
  private failed?: { error: ApsError; at: number };
  private loading?: Promise<string>;
  /** bounded: MAX_ANSWERS, the oldest go first */
  private answers = new Map<string, { proxy: Promise<string | undefined>; at: number }>();

  constructor(
    readonly location: string,
    private readonly fetchDirect: PacFetch,
  ) {}

  private load(): Promise<string> {
    const now = Date.now();
    if (this.script && now - this.script.at < RELOAD_MS) return Promise.resolve(this.script.text);
    if (this.failed && now - this.failed.at < RETRY_MS) return Promise.reject(this.failed.error);
    return (this.loading ??= readPac(this.location, this.fetchDirect)
      .then((text) => {
        this.failed = undefined;
        this.script = { text, at: Date.now() };
        return text;
      })
      .catch((e: Error) => {
        // the file that worked before goes on when it cannot be read again
        if (this.script) return (this.script.at = Date.now()), this.script.text;
        const error = new ApsError('ConfigurationError', `The PAC file ${this.location} could not be read: ${(e.cause as Error | undefined)?.message || e.message}`, { suggestions: ['Check the address of the PAC file in Settings ▸ Proxy (TESTPION_PAC in a terminal), or choose another proxy setting.'] });
        this.failed = { error, at: Date.now() };
        throw error;
      })
      .finally(() => (this.loading = undefined)));
  }

  /** The proxy of an address, or undefined for a direct connection: the first way of the file that can be reached. */
  find(url: string): Promise<string | undefined> {
    const key = new URL(url).origin;
    const known = this.answers.get(key);
    if (known && Date.now() - known.at < ANSWER_MS) return known.proxy;
    const proxy = this.ask(key);
    this.answers.delete(key);
    this.answers.set(key, { proxy, at: Date.now() });
    if (this.answers.size > MAX_ANSWERS) this.answers.delete(this.answers.keys().next().value!);
    // an error is said, not remembered
    proxy.catch(() => this.answers.get(key)?.proxy === proxy && this.answers.delete(key));
    return proxy;
  }

  private async ask(origin: string): Promise<string | undefined> {
    const script = await this.load();
    let ways: Array<string | undefined>;
    try {
      ways = await evaluatePac(script, origin);
    } catch (e) {
      throw new ApsError('ConfigurationError', `The PAC file ${this.location} failed for ${origin}: ${(e as Error).message}`, { suggestions: ['A PAC file is JavaScript with a function FindProxyForURL(url, host).'] });
    }
    for (const w of ways) if (w) assertLiteralAllowed(w);
    for (const w of ways.slice(0, -1)) if (w === undefined || (await reachable(w))) return w;
    return ways.at(-1);
  }
}
