import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { bundleWsdl, isWsdl } from './wsdl.js';
import type { ImportInput, SkippedFile } from './inputs.js';
import { readDocsPage, readSwaggerScript, swaggerSources } from './docs-page.js';
import { sourcesOfConfiguration, type PageSource } from './scalar-page.js';
import { assertUrlAllowed, isPlainHttpAllowed, isPrivateAddress } from '../net/policy.js';
import { ApsError } from '../errors.js';
import { netFetch } from '../net/proxy.js';

/** Largest document fetched for an import. */
export const MAX_IMPORT_BYTES = 20 * 1024 * 1024;
/** Redirects followed for one link. */
const MAX_REDIRECTS = 5;
/** API definitions read from one documentation page. */
const MAX_PAGE_SOURCES = 30;

interface FetchOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  noWsdlImports?: boolean;
}
interface FetchedText {
  text: string;
  url: string;
  fileName?: string;
}

/**
 * The URL to download for an import link: GitHub / GitLab / Bitbucket "view file" pages become their raw
 * file, so a link copied from the browser works.
 */
export function rawImportUrl(link: string): string {
  const u = new URL(link.trim());
  if (u.hostname === 'github.com') {
    const m = /^\/([^/]+)\/([^/]+)\/blob\/(.+)$/.exec(u.pathname);
    if (m) return `https://raw.githubusercontent.com/${m[1]}/${m[2]}/${m[3]}`;
  }
  if (u.hostname === 'gitlab.com' && u.pathname.includes('/-/blob/')) return `${u.origin}${u.pathname.replace('/-/blob/', '/-/raw/')}`;
  if (u.hostname === 'bitbucket.org' && /\/src\//.test(u.pathname)) return `${u.origin}${u.pathname.replace(/\/src\//, '/raw/')}`;
  return u.toString();
}

/**
 * Download an API definition or collection from a link (OpenAPI URL, a Postman collection link, a raw
 * GitHub file, an API documentation page …) for import. http(s) only, at most 20 MB, through the app's proxy settings; the
 * text then goes through the normal importers. Returns the text and a file name taken from the URL. A page that shows
 * several definitions is refused with their links: a caller that can take them all uses `fetchImportInputs`.
 */
export async function fetchImportText(link: string, opts: FetchOptions = {}): Promise<FetchedText> {
  const got = await download(link, opts);
  if (!isWebPage(got.text)) return asImport(got, opts);
  const sources = await sourcesOfPage(got, link, opts);
  if (sources.length > 1)
    throw new ApsError('ValidationError', `This page shows ${sources.length} API definitions: give the link of one of them`, {
      suggestions: sources.slice(0, MAX_PAGE_SOURCES).map((s) => `${s.title ?? s.slug}: ${s.url ?? sourceLink(got.url, s)}`),
    });
  return fetchSource(sources[0]!, got.url, opts);
}

/**
 * What a link brings for an import: one document, or every API definition a documentation page shows (`?api=<name>` in the
 * link of a Scalar page: only that one). A definition that cannot be read is listed in `skipped`; when none can, that is the error.
 */
export async function fetchImportInputs(link: string, opts: FetchOptions = {}): Promise<{ inputs: ImportInput[]; skipped: SkippedFile[] }> {
  const input = (f: FetchedText): ImportInput => ({ name: f.fileName ?? link, text: f.text, source: f.url, fileCount: 1 });
  const got = await download(link, opts);
  if (!isWebPage(got.text)) return { inputs: [input(await asImport(got, opts))], skipped: [] };
  const sources = await sourcesOfPage(got, link, opts);
  const read = await Promise.allSettled(sources.slice(0, MAX_PAGE_SOURCES).map((s) => fetchSource(s, got.url, opts)));
  const inputs = read.flatMap((r) => (r.status === 'fulfilled' ? [input(r.value)] : []));
  const failed = read.flatMap((r, i) => (r.status === 'rejected' ? [{ source: sources[i]!, error: r.reason as Error }] : []));
  if (!inputs.length) throw failed[0]!.error;
  return {
    inputs,
    skipped: [
      ...failed.map((f) => ({ path: f.source.title ?? f.source.slug, why: f.error.message })),
      ...sources.slice(MAX_PAGE_SOURCES).map((s) => ({ path: s.title ?? s.slug, why: `a page's first ${MAX_PAGE_SOURCES} definitions are read` })),
    ],
  };
}

/** A page starts with its doctype or `<html`, after any comments (skipped one by one: a pattern that tries every way to split them does not end). */
function isWebPage(text: string): boolean {
  const space = /\s*/y;
  let at = 0;
  for (;;) {
    space.lastIndex = at;
    at += space.exec(text)![0].length;
    if (!text.startsWith('<!--', at)) return /^<(!doctype html|html)/i.test(text.slice(at, at + 20));
    const end = text.indexOf('-->', at + 4);
    if (end < 0) return false;
    at = end + 3;
  }
}
const sourceLink = (page: string, s: PageSource): string => {
  const u = new URL(page);
  u.searchParams.set('api', s.slug);
  return u.toString();
};

/** The API definitions a downloaded web page shows; an error that says what to do when it shows none. */
async function sourcesOfPage(page: { text: string; url: string }, link: string, opts: FetchOptions): Promise<PageSource[]> {
  const docs = readDocsPage(page.text, page.url);
  let { sources, configUrl } = docs;
  // Swagger UI keeps its configuration in a file beside the page
  for (const url of docs.scripts ?? []) {
    const found = await download(url, opts, page.url).then((f) => readSwaggerScript(f.text, page.url), () => undefined);
    if (!found?.sources.length && !found?.configUrl) continue;
    ({ sources, configUrl } = found);
    break;
  }
  if (configUrl) {
    // a list the server makes (Scalar's Docker image, springdoc); without one the page's own configuration counts
    const read = docs.tool === 'Scalar' ? sourcesOfConfiguration : swaggerSources;
    const listed = await download(configUrl, opts, page.url).then((f) => read(JSON.parse(f.text), page.url), () => []);
    if (listed.length) sources = listed;
  }
  if (!sources.length) {
    if (docs.tool)
      throw new ApsError('ValidationError', `This ${docs.tool} page does not say where its API definition is`, {
        suggestions: [docs.tool === 'Scalar' ? 'Open the page, choose Download OpenAPI Document, and import that file.' : 'Open the page and use the link to the definition that it shows under its title (often /openapi.json or /swagger.json).'],
      });
    throw new ApsError('ValidationError', 'The link opens a web page, not a file', {
      suggestions: ['Use the link of the raw file (for example the "Raw" button on GitHub).', 'For an API documentation page, use the address of its definition (often /openapi.json or /swagger.json). Swagger UI, Scalar, Redoc, RapiDoc and Stoplight pages are read as they are.'],
    });
  }
  const wanted = new URL(link.trim()).searchParams.get('api') ?? new URL(page.url).searchParams.get('api');
  const one = wanted ? sources.filter((s) => s.slug === wanted) : [];
  if (one.length) return one;
  // the same definition under two titles comes once
  return sources.filter((s, i) => !s.url || sources.findIndex((o) => o.url === s.url) === i);
}

/** One definition of a page: downloaded like any link, or the text the page holds. */
async function fetchSource(s: PageSource, page: string, opts: FetchOptions): Promise<FetchedText> {
  if (s.content !== undefined) return { text: s.content, url: sourceLink(page, s), fileName: `${s.slug}.${/^\s*\{/.test(s.content) ? 'json' : 'yaml'}` };
  const got = await download(s.url!, opts, page);
  if (isWebPage(got.text)) throw new ApsError('ValidationError', `${s.url} opens a web page, not an API definition`, { suggestions: ['Sign-in may be needed: download the definition in the browser and import the file.'] });
  return asImport(got, opts);
}

async function isPrivateHost(host: string): Promise<boolean> {
  const name = host.replace(/^\[|\]$/g, '');
  if (isIP(name)) return isPrivateAddress(name);
  if (/(^|\.)localhost\.?$/i.test(name)) return true;
  // a name that does not resolve here (behind a proxy) is not a private one
  return lookup(name, { all: true }).then((all) => all.some((a) => isPrivateAddress(a.address)), () => false);
}

/** The text and the final address of a link. `page`: the web page that names it, when it is not the person who does. */
async function download(link: string, opts: FetchOptions, page?: string): Promise<{ text: string; url: string }> {
  let url: string;
  try {
    url = rawImportUrl(link);
  } catch {
    throw new ApsError('ValidationError', `"${link}" is not a URL`, { suggestions: ['Paste a link starting with https://'] });
  }
  const timeout = AbortSignal.timeout(opts.timeoutMs ?? 30_000);
  // a page on the internet does not make this computer ask addresses of its own network, by a redirect neither
  const outside = page !== undefined && !(await isPrivateHost(new URL(page).hostname));
  let res!: Response;
  // redirects are followed by hand: the network policy is asked about the link and about every hop (a public address can
  // redirect to cloud metadata or localhost); the connection itself is checked again at connect time (policyLookup)
  for (let hop = 0; ; hop++) {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) throw new ApsError('ValidationError', 'Only http and https links can be imported', { suggestions: [] });
    if (u.protocol === 'http:' && !isPlainHttpAllowed(u)) throw new ApsError('ConfigurationError', `Blocked by the network policy: ${u.hostname} is not allowed over plain http`, { suggestions: ['Use an https:// link.'] });
    await assertUrlAllowed(u);
    if (outside && (await isPrivateHost(u.hostname)))
      throw new ApsError('ValidationError', `The page ${hop ? 'leads to' : 'names'} ${url}, an address on this computer or in a private network`, { suggestions: ['If you trust it, import that link itself.'] });
    try {
      res = await netFetch(url, {
        headers: { accept: 'application/json, application/yaml, text/yaml, text/plain;q=0.9, */*;q=0.5' },
        signal: opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout,
        redirect: 'manual',
      });
    } catch (e) {
      throw new ApsError('NetworkError', `Couldn't download ${url}: ${(e as Error).message}`, { suggestions: ['Check the link, the internet connection, and the proxy in Settings ▸ Proxy.'] });
    }
    if (res.status < 300 || res.status >= 400) break;
    const location = res.headers.get('location');
    await res.body?.cancel().catch(() => undefined);
    if (!location) throw new ApsError('NetworkError', `${url} answered a redirect with no address`, { suggestions: [] });
    if (hop >= MAX_REDIRECTS) throw new ApsError('NetworkError', `${link} redirects too many times`, { suggestions: [] });
    try {
      url = new URL(location, url).toString();
    } catch {
      throw new ApsError('NetworkError', `${u.hostname} redirected to something that is not a link`, { suggestions: [] });
    }
  }
  if (!res.ok) {
    throw new ApsError(res.status === 401 || res.status === 403 || res.status === 404 ? 'ValidationError' : 'NetworkError', `${url} answered HTTP ${res.status}`, {
      suggestions: res.status === 401 || res.status === 403 || res.status === 404 ? ['A private file needs to be downloaded and imported as a file.'] : [],
    });
  }
  const declared = Number(res.headers.get('content-length') ?? 0);
  if (declared > MAX_IMPORT_BYTES) throw new ApsError('ValidationError', `The file is larger than ${MAX_IMPORT_BYTES / 1024 / 1024} MB`, { suggestions: [] });
  // read with a running limit: content-length can be missing or wrong
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = res.body?.getReader();
  for (;;) {
    const r = reader ? await reader.read() : { done: true as const, value: undefined };
    if (r.done) break;
    size += r.value.byteLength;
    if (size > MAX_IMPORT_BYTES) {
      await reader?.cancel();
      throw new ApsError('ValidationError', `The file is larger than ${MAX_IMPORT_BYTES / 1024 / 1024} MB`, { suggestions: [] });
    }
    chunks.push(r.value);
  }
  return { text: new TextDecoder().decode(Buffer.concat(chunks)), url };
}

/** A downloaded document as the importers take it: a WSDL with the files it names, a Postman API answer unwrapped. */
async function asImport({ text, url: finalUrl }: { text: string; url: string }, opts: FetchOptions): Promise<FetchedText> {
  const last = decodeURIComponent(new URL(finalUrl).pathname.split('/').pop() ?? '');
  // a WSDL's imported schemas (…?xsd=1) and WSDLs: fetched from the same site only, like the WSDL itself
  if (!opts.noWsdlImports && isWsdl(text)) {
    const origin = new URL(finalUrl).origin;
    const bundled = await bundleWsdl(text, finalUrl, async (loc) => {
      if (new URL(loc).origin !== origin) return undefined;
      await assertUrlAllowed(loc);
      return (await fetchImportText(loc, { ...opts, noWsdlImports: true })).text;
    });
    return { text: bundled, url: finalUrl, fileName: last || undefined };
  }
  return { text: unwrapPostmanApi(text), url: finalUrl, fileName: last || undefined };
}

/** Postman's API (a collection's "share via API" link) wraps the document: {"collection": {...}} / {"environment": {...}}. */
function unwrapPostmanApi(text: string): string {
  if (!/^\s*\{\s*"(collection|environment)"\s*:/.test(text)) return text;
  try {
    const d = JSON.parse(text) as { collection?: { info?: unknown }; environment?: { values?: unknown } };
    const inner = d.collection?.info ? d.collection : Array.isArray(d.environment?.values) ? d.environment : undefined;
    return inner && Object.keys(d).length === 1 ? JSON.stringify(inner) : text;
  } catch {
    return text;
  }
}
