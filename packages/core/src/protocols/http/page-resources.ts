/**
 * A page like a browser loads it: after the HTML, its images, scripts, style sheets and frames, several at a time, with
 * a cache that asks again the way a browser does (a fresh copy is not asked for; a stale one is asked for with
 * If-None-Match / If-Modified-Since and a 304 costs no body).
 *
 * An HTTP step asks for it with `resources: true` (or a map: `{ parallel: 6, cache: true, only: "regex", max: 100 }`).
 * The step's time is then the page's: the HTML and everything it needed. Under load each virtual user has its own cache,
 * kept across its runs like its cookies (a returning visitor), or emptied for each run (a new visitor: `freshUsers`).
 */
import { createRequire } from 'node:module';
import type { HttpRequestSpec } from '../../model/types.js';
import { compileUserRegex, safeTest } from '../../util/safe-regex.js';

const nodeRequire = createRequire(import.meta.url);
let htmlMod: typeof import('node-html-parser') | undefined;
const htmlParser = (): typeof import('node-html-parser') => (htmlMod ??= typeof require === 'function' ? require('node-html-parser') : nodeRequire('node-html-parser'));

export interface PageResourcesOptions {
  /** How many are fetched at once (a browser opens six connections to a host). 1 to 32, default 6. */
  parallel?: number;
  /** false: every resource is fetched every time. */
  cache?: boolean;
  /** Only the resources whose URL matches this regular expression. */
  only?: string;
  /** The most resources of one page (default 100, at most 500). */
  max?: number;
}

/** A step's `resources:` checked: the options, undefined without it, or a text saying what is wrong. */
export function resourcesOf(v: unknown): PageResourcesOptions | string | undefined {
  if (v === undefined || v === null || v === false || v === 'false') return undefined;
  if (v === true || v === 'true') return {};
  if (typeof v !== 'object' || Array.isArray(v)) return 'resources: is true (fetch what the page embeds, like a browser) or a map: { parallel: 6, cache: true, only: "\\.(css|js)$", max: 100 }';
  const s = v as Record<string, unknown>;
  const unknown = Object.keys(s).filter((k) => !['parallel', 'cache', 'only', 'max'].includes(k));
  if (unknown.length) return `resources: has parallel, cache, only and max, not ${unknown.join(', ')}`;
  const out: PageResourcesOptions = {};
  if (s.parallel !== undefined) {
    const n = Number(s.parallel);
    if (!Number.isInteger(n) || n < 1 || n > 32) return `resources.parallel is how many are fetched at once (1 to 32), not ${JSON.stringify(s.parallel)}`;
    out.parallel = n;
  }
  if (s.max !== undefined) {
    const n = Number(s.max);
    if (!Number.isInteger(n) || n < 1 || n > 500) return `resources.max is the most resources of a page (1 to 500), not ${JSON.stringify(s.max)}`;
    out.max = n;
  }
  if (s.cache !== undefined) {
    if (typeof s.cache !== 'boolean') return `resources.cache is true or false, not ${JSON.stringify(s.cache)}`;
    out.cache = s.cache;
  }
  if (s.only !== undefined) {
    try {
      // through the guard every user expression goes through: a shape that can take minutes on a short address is refused
      compileUserRegex(String(s.only), '', 'resources.only');
    } catch (e) {
      return `resources.only is a regular expression: ${(e as Error).message}`;
    }
    out.only = String(s.only);
  }
  return out;
}

/** What a page embeds: [selector, attribute]. Links: only what a browser fetches to draw the page. */
const EMBEDS: Array<[string, string]> = [
  ['img[src]', 'src'],
  ['script[src]', 'src'],
  ['link[href]', 'href'],
  ['iframe[src]', 'src'],
  ['frame[src]', 'src'],
  ['embed[src]', 'src'],
  ['object[data]', 'data'],
  ['video[src]', 'src'],
  ['video[poster]', 'poster'],
  ['audio[src]', 'src'],
  ['source[src]', 'src'],
  ['input[type=image][src]', 'src'],
];
const LINK_RELS = /(^|\s)(stylesheet|icon|apple-touch-icon|preload|modulepreload|manifest)(\s|$)/i;

/** The URLs of the resources an HTML page embeds, absolute, in page order, each once; `<base href>` is honoured. */
export function pageResourceUrls(html: string, pageUrl: string, opts: { only?: string; max?: number } = {}): string[] {
  let root: ReturnType<ReturnType<typeof htmlParser>['parse']>;
  try {
    root = htmlParser().parse(html, { comment: false });
  } catch {
    return [];
  }
  let base = pageUrl;
  const baseHref = root.querySelector('base[href]')?.getAttribute('href');
  if (baseHref) {
    try {
      base = new URL(baseHref, pageUrl).href;
    } catch {
      // a broken <base>: the page's own address
    }
  }
  const only = opts.only ? compileUserRegex(opts.only, '', 'resources.only') : undefined;
  const max = opts.max ?? 100;
  const seen = new Set<string>();
  // in page order: every element once, with the attribute its tag keeps the address in
  for (const el of root.querySelectorAll(EMBEDS.map(([sel]) => sel).join(', '))) {
    const tag = el.rawTagName.toLowerCase();
    if (tag === 'link' && !LINK_RELS.test(el.getAttribute('rel') ?? '')) continue;
    for (const attr of tag === 'video' ? ['src', 'poster'] : tag === 'link' ? ['href'] : tag === 'object' ? ['data'] : ['src']) {
      const raw = el.getAttribute(attr)?.trim();
      if (!raw || /^(data|javascript|about|blob|mailto):/i.test(raw) || raw.startsWith('#')) continue;
      let abs: URL;
      try {
        abs = new URL(raw, base);
      } catch {
        continue;
      }
      if (abs.protocol !== 'http:' && abs.protocol !== 'https:') continue;
      abs.hash = '';
      // (with a deadline: an address the pattern is slow on counts as not matching)
      if (only && !safeTest(only, abs.href).matched) continue;
      seen.add(abs.href);
      if (seen.size >= max) return [...seen];
    }
  }
  return [...seen];
}

interface CacheEntry {
  etag?: string;
  lastModified?: string;
  /** Until when (ms since the epoch) the copy is used without asking. */
  freshUntil: number;
  size: number;
}

/** One user's cache of page resources: what a browser would remember between requests. */
export class ResourceCache {
  private entries = new Map<string, CacheEntry>();
  constructor(
    private now: () => number = Date.now,
    private limit = 5000,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }

  /** The copy can be used without a request. */
  fresh(url: string): boolean {
    const e = this.entries.get(url);
    return !!e && e.freshUntil > this.now();
  }

  /** The headers that ask "has it changed?" for a stale copy. */
  conditional(url: string): Array<{ key: string; value: string }> {
    const e = this.entries.get(url);
    if (!e) return [];
    return [...(e.etag ? [{ key: 'If-None-Match', value: e.etag }] : []), ...(e.lastModified ? [{ key: 'If-Modified-Since', value: e.lastModified }] : [])];
  }

  /** Remember (or forget) an answer, the way its headers allow. */
  store(url: string, status: number, headers: Array<[string, string]>, size: number): void {
    const h = (name: string) => headers.find(([k]) => k.toLowerCase() === name)?.[1];
    const cc = (h('cache-control') ?? '').toLowerCase();
    const old = this.entries.get(url);
    if (status === 304 && old) {
      // still the same: fresh again for as long as the answer says, by the rules of a 200 (no-store: forgotten; no-cache: asked for again every time)
      if (/no-store/.test(cc)) return void this.entries.delete(url);
      old.freshUntil = /no-cache/.test(cc) ? 0 : this.freshUntil(cc, h('expires'), h('date'));
      if (h('etag')) old.etag = h('etag');
      return;
    }
    if (status !== 200 || /no-store/.test(cc)) return void this.entries.delete(url);
    const etag = h('etag');
    const lastModified = h('last-modified');
    const freshUntil = /no-cache/.test(cc) ? 0 : this.freshUntil(cc, h('expires'), h('date'));
    // nothing to ask again with, and not fresh: not worth keeping
    if (!etag && !lastModified && freshUntil <= this.now()) return void this.entries.delete(url);
    if (!old && this.entries.size >= this.limit) this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(url, { etag, lastModified, freshUntil, size });
  }

  sizeOf(url: string): number {
    return this.entries.get(url)?.size ?? 0;
  }

  private freshUntil(cacheControl: string, expires?: string, date?: string): number {
    const m = /(?:^|[\s,])max-age=(\d+)/.exec(cacheControl);
    if (m) return this.now() + Number(m[1]) * 1000;
    if (expires) {
      const at = Date.parse(expires);
      const from = date ? Date.parse(date) : NaN;
      if (Number.isFinite(at)) return Number.isFinite(from) ? this.now() + (at - from) : at;
    }
    return 0;
  }
}

export interface PageResourcesResult {
  /** The resources the page embeds (after `only` and `max`). */
  count: number;
  /** Requests sent, of which the server said "not changed" (304). */
  fetched: number;
  notModified: number;
  /** Used from the cache without a request. */
  fromCache: number;
  failed: number;
  bytes: number;
  /** From the first request to the last answer. */
  ms: number;
  /** The first failures: what and why. */
  failures?: Array<{ url: string; status: number | string }>;
}

export type ResourceSender = (request: HttpRequestSpec) => Promise<{ status: number; headers: Array<[string, string]>; size: number }>;

/** Fetch what a page embeds (see the top of the file). `send` sends one GET; a thrown error is a failed resource. */
export async function fetchPageResources(o: { html: string; url: string; options?: PageResourcesOptions; cache?: ResourceCache; send: ResourceSender; signal?: AbortSignal; headers?: Array<{ key: string; value: string }> }): Promise<PageResourcesResult> {
  const opts = o.options ?? {};
  const urls = pageResourceUrls(o.html, o.url, opts);
  const cache = opts.cache === false ? undefined : o.cache;
  const out: PageResourcesResult = { count: urls.length, fetched: 0, notModified: 0, fromCache: 0, failed: 0, bytes: 0, ms: 0 };
  if (!urls.length) return out;
  const t0 = performance.now();
  let next = 0;
  const worker = async () => {
    while (next < urls.length && !o.signal?.aborted) {
      const url = urls[next++]!;
      if (cache?.fresh(url)) {
        out.fromCache++;
        continue;
      }
      try {
        const r = await o.send({ method: 'GET', url, headers: [...(o.headers ?? []), { key: 'Referer', value: o.url }, ...(cache?.conditional(url) ?? [])].map((h) => ({ ...h, enabled: true })) });
        out.fetched++;
        out.bytes += r.size;
        if (r.status === 304) out.notModified++;
        else if (r.status >= 400) {
          out.failed++;
          if ((out.failures ??= []).length < 5) out.failures.push({ url, status: r.status });
        }
        cache?.store(url, r.status, r.headers, r.size);
      } catch (e) {
        if (o.signal?.aborted) return;
        out.fetched++;
        out.failed++;
        if ((out.failures ??= []).length < 5) out.failures.push({ url, status: (e as { kind?: string }).kind ?? (e as Error).message ?? 'failed' });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(opts.parallel ?? 6, urls.length) }, worker));
  out.ms = Math.round((performance.now() - t0) * 10) / 10;
  return out;
}
