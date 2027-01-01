import { splitOutsideQuotes as split, unquote } from './header-parts.js';

/**
 * How much of a quota is left, as the response's headers say it. There is no one spelling, so all the common ones are
 * read: the IETF draft (`RateLimit` + `RateLimit-Policy`) and its older forms, `X-RateLimit-Limit / -Remaining / -Reset`
 * (GitHub, GitLab and most gateways), one per kind (`x-ratelimit-remaining-tokens` of OpenAI, `-Minute` of Kong),
 * `anthropic-ratelimit-<kind>-remaining`, and `Retry-After`.
 */

export interface RateLimit {
  /** What is counted, when the headers name it: `requests`, `tokens`, `minute`, a policy's name. */
  name?: string;
  limit?: number;
  remaining?: number;
  /** The length of the window the limit is for, in seconds. */
  windowSeconds?: number;
  /** Seconds from the response until the quota is full again. */
  resetSeconds?: number;
}

export interface RateLimitInfo {
  limits: RateLimit[];
  /** `Retry-After`: how many seconds the server asks to wait. */
  retryAfterSeconds?: number;
  /** Nothing is left, a tenth or less is left, or the server asks to wait. */
  low: boolean;
  /** One line for people: "requests: 12 of 5,000 left, full again in 58 s". */
  text: string;
}

const MAX_LIMITS = 50;
const WINDOWS: Record<string, number> = { second: 1, minute: 60, hour: 3600, day: 86_400, month: 2_592_000 };
const UNIT_SECONDS: Record<string, number> = { ms: 0.001, s: 1, m: 60, h: 3600, d: 86_400 };

/** The first number of a value ("100, 100;w=60" → 100). */
const number = (v: string | undefined): number | undefined => {
  const m = /^\s*(-?\d{1,18}(?:\.\d{1,9})?)(?![\w.])/.exec(v ?? '');
  return m ? Number(m[1]) : undefined;
};
const round = (n: number) => Math.round(n * 1000) / 1000;

/** Seconds from `now`: a number of seconds, a moment (seconds or milliseconds since 1970, a date), or "6m0s" / "20ms". */
function secondsUntil(value: string, now: number): number | undefined {
  const v = value.trim().slice(0, 100);
  const n = /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : undefined;
  let s: number | undefined;
  if (n !== undefined) s = n > 1e11 ? (n - now) / 1000 : n > 1e9 ? n - now / 1000 : n;
  else if (/^(?:\d+(?:\.\d+)?(?:ms|[smhd]))+$/.test(v)) s = [...v.matchAll(/(\d+(?:\.\d+)?)(ms|[smhd])/g)].reduce((sum, [, x, u]) => sum + Number(x) * UNIT_SECONDS[u!]!, 0);
  else if (/[a-z-]/i.test(v)) s = (Date.parse(v) - now) / 1000;
  else s = number(v);
  return s !== undefined && Number.isFinite(s) ? round(Math.max(0, s)) : undefined;
}

/** `"burst";q=100;w=60` → its name and parameters. */
function item(text: string): { name: string; params: Map<string, string> } {
  const [name = '', ...rest] = split(text, ';').map((x) => x.trim());
  const params = new Map<string, string>();
  for (const p of rest.slice(0, 20)) {
    const eq = p.indexOf('=');
    if (eq > 0) params.set(p.slice(0, eq).trim().toLowerCase(), unquote(p.slice(eq + 1).trim()));
  }
  return { name: unquote(name).slice(0, 100), params };
}

const duration = (s: number): string => (s < 1 && s > 0 ? `${Math.round(s * 1000)} ms` : s < 120 ? `${Math.round(s)} s` : s < 7200 ? `${Math.round(s / 60)} min` : s < 172_800 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86_400)} days`);
const count = (n: number) => n.toLocaleString('en-US');

/** One limit in words: "requests: 12 of 5,000 left, full again in 58 s". */
export function rateLimitText(l: RateLimit): string {
  const left = l.remaining === undefined ? (l.limit === undefined ? '' : `limit ${count(l.limit)}`) : l.limit === undefined ? `${count(l.remaining)} left` : `${count(l.remaining)} of ${count(l.limit)} left`;
  const window = l.windowSeconds !== undefined && WINDOWS[l.name ?? ''] === undefined ? `per ${duration(l.windowSeconds)}` : '';
  const reset = l.resetSeconds !== undefined ? `full again in ${duration(l.resetSeconds)}` : '';
  return `${l.name ? `${l.name}: ` : ''}${[[left, window].filter(Boolean).join(' '), reset].filter(Boolean).join(', ')}`;
}

/** The share that is left (0–1); undefined when the headers do not say. */
const share = (l: RateLimit): number | undefined => (l.remaining === undefined ? undefined : l.remaining === 0 ? 0 : l.limit ? l.remaining / l.limit : undefined);

/**
 * What to know about a load test whose requests were refused by a rate limit (429, or RESOURCE_EXHAUSTED of gRPC):
 * such a test measures the limiter and not the server. Undefined when none was refused.
 */
export function loadLimitNote(s: { requests: number; statusCodes: Record<string, number> }): string | undefined {
  const [code, n] = s.statusCodes['429'] ? ['429', s.statusCodes['429']] : ['RESOURCE_EXHAUSTED', s.statusCodes.RESOURCE_EXHAUSTED ?? 0];
  if (!n || !s.requests) return undefined;
  const share = (n / s.requests) * 100;
  return `${share < 1 ? 'Less than 1' : share > 99 && n < s.requests ? 'More than 99' : Math.round(share)}% of the requests were refused by a rate limit (${code}). Those answers are quick and do little work, so the times and the throughput say more about the limiter than about the server. Send fewer requests a second, or lift the limit for the test.`;
}

/** What a response says about its rate limits, the one with the least left first; undefined when it says nothing. */
export function rateLimitOf(headers: Iterable<[string, string]>, now = Date.now()): RateLimitInfo | undefined {
  const standard = new Map<string, RateLimit>();
  const vendor = new Map<string, RateLimit>();
  const used = new Map<RateLimit, number>();
  const unnamedPolicies: Array<{ limit: number; windowSeconds?: number }> = [];
  const of = (map: Map<string, RateLimit>, name = ''): RateLimit => {
    const key = name.toLowerCase();
    let l = map.get(key);
    if (!l) {
      l = name ? { name: name.slice(0, 100) } : {};
      if (WINDOWS[key]) l.windowSeconds = WINDOWS[key];
      if (map.size < MAX_LIMITS) map.set(key, l);
    }
    return l;
  };
  const set = (map: Map<string, RateLimit>, name: string | undefined, what: string, value: string) => {
    if (what === 'resource') return;
    const n = what.startsWith('reset') ? secondsUntil(value, now) : number(value);
    if (n === undefined) return;
    const l = of(map, name);
    if (what.startsWith('reset')) l.resetSeconds ??= n;
    else if (what === 'limit' && n >= 0) {
      l.limit ??= n;
      const w = Number(/;\s*w=(\d{1,12})/.exec(value)?.[1] ?? NaN);
      if (Number.isFinite(w)) l.windowSeconds ??= w;
    } else if (what === 'remaining') l.remaining ??= Math.max(0, n);
    else if (what === 'used' && !used.has(l)) used.set(l, n);
  };

  const list = [...headers].filter(([k]) => /rate-?limit|^retry-after$|^date$/i.test(k)).slice(0, 200);
  // the server's own clock: a moment it names is compared with the time it answered, not with this computer's clock
  const date = Date.parse(list.find(([k]) => k.toLowerCase() === 'date')?.[1] ?? '');
  if (Number.isFinite(date)) now = date;
  const retry = list.find(([k]) => k.toLowerCase() === 'retry-after');
  const retryAfterSeconds = retry ? secondsUntil(retry[1], now) : undefined;

  for (const [k, raw] of list) {
    const key = k.toLowerCase();
    const value = raw.slice(0, 8192);
    if (key === 'ratelimit' || key === 'ratelimit-policy') {
      for (const part of split(value, ',').slice(0, MAX_LIMITS)) {
        const old = /^\s*(limit|remaining|reset)\s*=\s*(.+)$/i.exec(part);
        if (old) {
          set(standard, undefined, old[1]!.toLowerCase(), old[2]!);
          continue;
        }
        const { name, params } = item(part);
        const [q, w, r, t] = ['q', 'w', 'r', 't'].map((p) => number(params.get(p)));
        if (key === 'ratelimit-policy' && /^\d+$/.test(name) && q === undefined) unnamedPolicies.push({ limit: Number(name), ...(w !== undefined ? { windowSeconds: w } : {}) });
        else if (name && (q ?? w ?? r ?? t) !== undefined) {
          const l = of(standard, name);
          if (q !== undefined) l.limit ??= q;
          if (w !== undefined) l.windowSeconds ??= w;
          if (r !== undefined) l.remaining ??= Math.max(0, r);
          if (t !== undefined) l.resetSeconds ??= Math.max(0, t);
        }
      }
      continue;
    }
    const plain = /^(x-)?rate-?limit-(limit|remaining|reset-after|reset|used)(?:-(.{1,100}))?$/.exec(key);
    const named = plain ? null : /^[a-z]{1,40}-ratelimit-(.{1,100})-(limit|remaining|reset)$/.exec(key);
    if (plain) set(plain[1] ? vendor : standard, plain[3], plain[2]!, value);
    else if (named) set(vendor, named[1], named[2]!, value);
  }

  for (const [l, n] of used) if (l.remaining === undefined && l.limit !== undefined) l.remaining = Math.max(0, l.limit - n);
  const others: RateLimit[] = [];
  for (const p of unnamedPolicies) {
    const mine = standard.get('');
    if (mine && (mine.limit === undefined || mine.limit === p.limit) && mine.windowSeconds === undefined) Object.assign(mine, p);
    else if (!(mine && mine.limit === p.limit && mine.windowSeconds === p.windowSeconds)) others.push(p);
  }
  // many servers send the same limit in the old and the new spelling: it is told once
  const all = [...standard.values(), ...others];
  for (const v of vendor.values()) if (!all.some((s) => s.limit === v.limit && s.remaining === v.remaining && (!v.name || v.name === s.name))) all.push(v);
  const limits = all.filter((l) => l.limit !== undefined || l.remaining !== undefined).sort((a, b) => (share(a) ?? 2) - (share(b) ?? 2));
  if (!limits.length && retryAfterSeconds === undefined) return undefined;
  const text = [...(retryAfterSeconds !== undefined ? [`the server asks to wait ${duration(retryAfterSeconds)}`] : []), ...limits.map(rateLimitText)].join(' · ');
  return { limits, ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}), low: retryAfterSeconds !== undefined || limits.some((l) => (share(l) ?? 1) <= 0.1), text };
}
