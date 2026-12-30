import { slugify } from '../util/ids.js';
import { readScript, type JsScript } from './js-literal.js';

/**
 * The API definitions a Scalar API reference page shows, so that the address of the page can be imported as the address of a
 * definition can. The page is read as text and nothing in it is run. The forms are those of Scalar's own packages:
 * `createApiReference(…)` (HTML, Express, Hono, NestJS, FastAPI, Java, Rust …), `initialize(…)` (.NET), the
 * `<script id="api-reference">` tag, and the Docker image, which keeps its list in `configuration.json`.
 */

/** One API definition a documentation page shows. */
export interface PageSource {
  title?: string;
  /** A name for links to the page (`?api=<slug>`, as Scalar writes them). */
  slug: string;
  /** Where the definition is, or the definition itself. */
  url?: string;
  content?: string;
}

export interface ScalarPage {
  sources: PageSource[];
  /** A file with the configuration (the Docker image): it counts before `sources` when it can be read. */
  configUrl?: string;
}

/** Is this HTML a Scalar API reference? */
export const isScalarPage = (html: string): boolean => /createApiReference\s*\(|@scalar\/|\bid\s*=\s*["']?api-reference\b|scalar\.(aspnetcore|azure|aws)\w*\.js|data-spec-url\s*=/i.test(html);

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const textIn = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

const ENTITIES: Record<string, string> = { quot: '"', apos: "'", amp: '&', lt: '<', gt: '>' };
const decodeEntities = (s: string): string =>
  s.replace(/&(?:#(\d+)|#x([\da-f]+)|(quot|apos|amp|lt|gt));/gi, (all, dec?: string, hex?: string, name?: string) => {
    if (name) return ENTITIES[name.toLowerCase()]!;
    const code = dec ? Number(dec) : parseInt(hex!, 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });
export function attributes(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) out[m[1]!.toLowerCase()] ??= decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
  return out;
}

/** The sources of a configuration: one object, or several, each with one definition or a list (`sources`). */
export function sourcesOfConfiguration(config: unknown, base: string, script?: JsScript): PageSource[] {
  const flat = (Array.isArray(config) ? config : [config]).filter(isObject).flatMap((c) => (Array.isArray(c.sources) && c.sources.length ? c.sources.filter(isObject) : [c]));
  const out: PageSource[] = [];
  const slugs = new Set<string>();
  for (const s of flat) {
    // `spec: { url, content }` is the form of older versions
    const spec = isObject(s.spec) ? s.spec : {};
    const given = s.content || spec.content;
    const url = given ? undefined : (textIn(s.url) ?? textIn(spec.url));
    const content = isObject(given) ? contentText(given, script) : textIn(given);
    let address: string | undefined;
    if (url) {
      try {
        address = new URL(url, base).toString();
      } catch {
        continue;
      }
    }
    if (!address && !content) continue;
    const title = textIn(s.title) ?? textIn(s.slug);
    const stem = textIn(s.slug) ?? slugify(title ?? '', { fallback: `api-${out.length + 1}` });
    let slug = stem;
    for (let n = 1; slugs.has(slug); n++) slug = `${stem}-${n}`;
    slugs.add(slug);
    out.push({ title, slug, ...(address ? { url: address } : { content }) });
  }
  return out;
}

/** The definition as the page has it when it is JSON there (numbers keep their digits), else written anew. */
function contentText(value: Record<string, unknown>, script?: JsScript): string {
  const raw = script?.textOf(value);
  if (raw) {
    try {
      JSON.parse(raw);
      return raw;
    } catch {
      // a JavaScript object ({ openapi: '3.1.0' })
    }
  }
  return JSON.stringify(value, null, 2);
}

/** What the page at `pageUrl` shows. No sources: it is not a Scalar page, or its definition is set by a program the page loads. */
export function readScalarPage(html: string, pageUrl: string): ScalarPage {
  if (!isScalarPage(html)) return { sources: [] };
  const page = new URL(pageUrl);
  let configUrl: string | undefined;
  let tag: PageSource[] = [];
  // comments are passed over, scripts are taken whole
  for (const m of html.matchAll(/<!--[\s\S]*?-->|<script\b((?:"[^"]*"|'[^']*'|[^"'>])*)>([\s\S]*?)<\/script\s*>|<\w[\w-]*\s(?:"[^"]*"|'[^']*'|[^"'<>])*>/gi)) {
    if (m[0].startsWith('<!--')) continue;
    const at = attributes(m[1] ?? m[0]);
    const code = m[2]?.trim() ?? '';
    if (at.id === 'api-reference' || at['data-spec-url'] || at['data-spec']) {
      let config: unknown;
      try {
        config = at['data-configuration'] ? JSON.parse(at['data-configuration']) : undefined;
      } catch {
        // not JSON: the page itself could not read it either
      }
      const inline = (at.id === 'api-reference' && code) || at['data-spec'];
      const own = isObject(config) && Array.isArray(config.sources) && config.sources.length ? [] : sourcesOfConfiguration({ ...(isObject(config) ? config : {}), ...(inline ? { content: inline } : at['data-url'] || at['data-spec-url'] ? { url: at['data-url'] || at['data-spec-url'] } : {}) }, pageUrl);
      tag = own.length ? own : sourcesOfConfiguration(config, pageUrl);
      if (at.id === 'api-reference') continue;
    }
    if (!code || /json/i.test(at.type ?? '')) continue;
    if (!/createApiReference|initialize|dataset/.test(code)) continue;
    const script = readScript(code, { origin: page.origin, href: page.href });
    // the Docker image: its own list first, then what the page was given
    if (/\bfetch\(\s*`\$\{basePath\}\/configuration\.json`/.test(code)) {
      const prefix = /\bbasePath\s*=\s*'([^'\\]*)'/.exec(code)?.[1]?.replace(/\/$/, '') ?? '';
      configUrl = new URL(`${prefix}/configuration.json`, pageUrl).toString();
    }
    for (const args of script.calls('createApiReference')) {
      const sources = args.flatMap((a) => sourcesOfConfiguration(a, pageUrl, script));
      if (sources.length) return { sources, configUrl };
    }
    // .NET: initialize('<path of this page>', …, { sources }): addresses are relative to the folder the application is served under
    for (const [path, , config] of script.calls('initialize')) {
      let suffix = typeof path === 'string' ? path : '';
      try {
        suffix = decodeURIComponent(suffix);
      } catch {
        // as it is
      }
      const base = suffix && page.pathname.endsWith(suffix) ? page.pathname.slice(0, -suffix.length) : '';
      const sources = sourcesOfConfiguration(config, `${page.origin}${base}/`, script);
      if (sources.length) return { sources, configUrl };
    }
    // the older form: document.getElementById('api-reference').dataset.configuration = JSON.stringify(configuration)
    for (const config of script.assigned('dataset.configuration')) {
      const sources = sourcesOfConfiguration(config, pageUrl, script);
      if (sources.length) tag = sources;
    }
  }
  return { sources: tag, configUrl };
}
