import { readScript, type JsScript } from './js-literal.js';
import { attributes, isScalarPage, readScalarPage, sourcesOfConfiguration, type PageSource } from './scalar-page.js';

/**
 * API documentation pages, so that the address people have (the page) can be imported as the address of the definition can:
 * Scalar (its own file), Swagger UI (as swagger-ui-dist, Express, NestJS, FastAPI, springdoc and Swashbuckle serve it), Redoc,
 * RapiDoc and Stoplight Elements. Pages are read as text; nothing in them is run.
 */
export interface DocsPage {
  /** The program that shows the page; absent when it is no API documentation this reader knows. */
  tool?: 'Scalar' | 'Swagger UI' | 'Redoc' | 'RapiDoc' | 'Stoplight';
  sources: PageSource[];
  /** A JSON file with the configuration, which counts before `sources` when it can be read. */
  configUrl?: string;
  /** Files of the same site that may hold the configuration (Swagger UI keeps it in `swagger-initializer.js`): for `readSwaggerScript`. */
  scripts?: string[];
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const textIn = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
/** At most this many files of a page are looked at for its configuration. */
const MAX_SCRIPTS = 5;

export function readDocsPage(html: string, pageUrl: string): DocsPage {
  if (isScalarPage(html)) return { tool: 'Scalar', ...readScalarPage(html, pageUrl) };
  const body = html.replace(/<!--[\s\S]*?-->/g, '');
  const tag = (name: string): Record<string, string> | undefined => {
    const m = new RegExp(`<${name}\\b((?:"[^"]*"|'[^']*'|[^"'>])*)>`, 'i').exec(body);
    return m ? attributes(m[1]!) : undefined;
  };
  const byAddress = (tool: DocsPage['tool'], url: unknown, content?: unknown): DocsPage => ({ tool, sources: sourcesOfConfiguration({ url, content }, pageUrl) });

  const redoc = tag('redoc');
  if (redoc) return byAddress('Redoc', redoc['spec-url']);
  const rapidoc = tag('rapi-doc');
  if (rapidoc) return byAddress('RapiDoc', rapidoc['spec-url']);
  const elements = tag('elements-api');
  if (elements) return byAddress('Stoplight', elements.apidescriptionurl, elements.apidescriptiondocument);

  const page = new URL(pageUrl);
  const scripts: string[] = [];
  const inline: string[] = [];
  for (const m of body.matchAll(/<script\b((?:"[^"]*"|'[^']*'|[^"'>])*)>([\s\S]*?)<\/script\s*>/gi)) {
    const src = attributes(m[1]!).src;
    if (!src) inline.push(m[2]!);
    else if (!/(bundle|preset|standalone|jquery|\.min)[\w.-]*\.js/i.test(src)) {
      try {
        const u = new URL(src, pageUrl);
        if (u.origin === page.origin) scripts.push(u.toString());
      } catch {
        // not an address
      }
    }
  }
  const code = inline.join('\n;\n');
  if (/\bRedoc\.init\s*\(|__redoc_state\s*=/.test(code)) {
    const script = readScript(code, { origin: page.origin, href: page.href });
    const state = script.variable('__redoc_state');
    const data = isObject(state) && isObject(state.spec) ? state.spec.data : undefined;
    if (data) return { tool: 'Redoc', sources: sourcesOfConfiguration({ content: data }, pageUrl, script) };
    const given = script.calls('init').map((args) => args[0]).find((a) => typeof a === 'string' || isObject(a));
    return { tool: 'Redoc', sources: sourcesOfConfiguration(typeof given === 'string' ? { url: given } : { content: given }, pageUrl, script) };
  }
  if (!/swagger-?ui/i.test(body)) return { sources: [] };
  const own = readSwaggerScript(code, pageUrl);
  return { tool: 'Swagger UI', ...own, scripts: own.sources.length || own.configUrl ? undefined : scripts.slice(0, MAX_SCRIPTS) };
}

/** The definitions a script gives Swagger UI: `SwaggerUIBundle({ urls | spec | url | configUrl })`. */
export function readSwaggerScript(code: string, pageUrl: string): { sources: PageSource[]; configUrl?: string } {
  if (!/SwaggerUI(Bundle)?\s*\(/.test(code)) return { sources: [] };
  const page = new URL(pageUrl);
  const script = readScript(code, { origin: page.origin, href: page.href });
  const config = [...script.calls('SwaggerUIBundle'), ...script.calls('SwaggerUI')].map((args) => args[0]).find(isObject);
  // swagger-ui-express and NestJS: the page's program chooses between its options and the address of the page
  const options = script.variable('options');
  const chosen: Record<string, unknown> = { ...config, ...(isObject(options) && textIn(options.swaggerUrl) ? { url: options.swaggerUrl, spec: undefined } : {}) };
  // an address in the page's own link (`?url=`), where the page allows it
  const asked = chosen.queryConfigEnabled === true ? page.searchParams.get('url') : null;
  let configUrl: string | undefined;
  try {
    configUrl = textIn(chosen.configUrl) && new URL(String(chosen.configUrl), pageUrl).toString();
  } catch {
    // not an address
  }
  const sources = asked ? sourcesOfConfiguration({ url: asked }, pageUrl) : swaggerSources(chosen, pageUrl, script);
  if (sources.length || configUrl) return { sources, configUrl };
  // fetched by the page's own program first (Flask's flasgger, httpbin): the one address it fetches
  const fetched = new Set(script.calls('fetch').map((args) => textIn(args[0])).filter((u) => u !== undefined));
  if (fetched.size === 1) return { sources: sourcesOfConfiguration({ url: [...fetched][0] }, pageUrl) };
  // chosen by a program from a list (the sites of swagger.io): the one definition the script names on this very host
  const here = new Set([...code.matchAll(/https?:\/\/[^\s"'`,;|<>\\]+\.(?:json|ya?ml)\b/gi)].map((m) => m[0]).filter((u) => URL.canParse(u) && new URL(u).host === page.host));
  return { sources: here.size === 1 ? sourcesOfConfiguration({ url: [...here][0] }, pageUrl) : [] };
}

/** The definitions of a Swagger UI configuration, also when it is a file (springdoc's `swagger-config`). */
export function swaggerSources(config: unknown, pageUrl: string, script?: JsScript): PageSource[] {
  if (!isObject(config)) return [];
  if (Array.isArray(config.urls) && config.urls.length) {
    // `?urls.primaryName=` in a link to the page names one of them
    const wanted = new URL(pageUrl).searchParams.get('urls.primaryName');
    const list = config.urls.filter(isObject).map((u) => ({ title: u.name, url: u.url }));
    const one = wanted ? list.filter((u) => u.title === wanted) : [];
    return sourcesOfConfiguration(one.length ? one : list, pageUrl);
  }
  if (isObject(config.spec) && Object.keys(config.spec).length) return sourcesOfConfiguration({ content: config.spec }, pageUrl, script);
  return sourcesOfConfiguration({ url: config.url }, pageUrl);
}
