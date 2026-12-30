import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { EnvSecretStore, WorkspaceManager, WorkspaceStore, createTestPionMcpServer, fetchImportInputs, fetchImportText, importIntoWorkspace, isScalarPage, readScalarPage } from '../../packages/core/src/index.js';
import { readScript } from '../../packages/core/src/import/js-literal.js';

const spec = (title: string, path = '/pets') => ({ openapi: '3.1.0', info: { title, version: '1' }, paths: { [path]: { get: { summary: `List ${title}`, responses: { 200: { description: 'ok' } } } } } });
const page = (body: string, head = '') => `<!doctype html>\n<html lang="en"><head><title>API</title>${head}</head><body><div id="app"></div>${body}</body></html>`;
const cdn = '<script src="https://cdn.jsdelivr.net/npm/@scalar/api-reference"></script>';
const AT = 'https://api.example.com/docs/reference';
const urls = (html: string, at = AT) => readScalarPage(html, at).sources.map((s) => s.url ?? s.content);

describe('reading the configuration a Scalar page passes', () => {
  it('createApiReference, as the HTML guide and the server packages write it', () => {
    expect(urls(page(`${cdn}<script>Scalar.createApiReference('#app', {\n // The URL of the document\n url: '/openapi.json',\n proxyUrl: 'https://proxy.scalar.com',\n})</script>`))).toEqual(['https://api.example.com/openapi.json']);
    expect(urls(page(`<script type="module">import { createApiReference } from 'https://cdn.jsdelivr.net/npm/@scalar/api-reference/esm.js'\n createApiReference("#app", {"_integration":"hono","url":"openapi.json?a=1\\u0026b=2"})</script>`))).toEqual(['https://api.example.com/docs/openapi.json?a=1&b=2']);
    // mounted by hand: the configuration is the first argument
    expect(urls(page(`<script>const app = createApiReference({ url: "../v1.yaml" }); app.mount('#app')</script>`))).toEqual(['https://api.example.com/v1.yaml']);
  });

  it('several definitions: names, the links Scalar gives them, configurations in a list', () => {
    const { sources } = readScalarPage(page(`<script>Scalar.createApiReference('#app', { theme: 'moon', sources: [
      { title: 'Public API', url: '/public.json' }, { title: 'Admin', slug: 'internal', url: '/admin.json', default: true }, { url: '/third.json' }, { title: 'Public API', url: '/again.json' }, { title: 'nothing' } ] })</script>`), AT);
    expect(sources.map((s) => [s.title, s.slug, s.url?.split('/').pop()])).toEqual([['Public API', 'public-api', 'public.json'], ['Admin', 'internal', 'admin.json'], [undefined, 'api-3', 'third.json'], ['Public API', 'public-api-1', 'again.json']]);
    expect(urls(page(`<script>Scalar.createApiReference('#app', [{ url: '/a.json', customCss: \`body { color: red }\` }, { sources: [{ url: '/b.json' }] }])</script>`))).toEqual(['https://api.example.com/a.json', 'https://api.example.com/b.json']);
  });

  it('functions, conditions and comments in the configuration do not hide what comes after them', () => {
    const html = page(`<script>
      // Scalar.createApiReference('#app', { url: '/old.json' })
      /* createApiReference('#app', { url: '/older.json' }) */
      const origin = window.location.origin
      const config = {
        onLoaded: () => { console.log("}, url: '/wrong.json'") },
        fetch(input, init) { return fetch(input, { ...init, credentials: 'include' }) },
        'theme': dark ? 'moon' : 'default',
        ...shared,
        [computed]: 1,
        url: origin + '/openapi.json',
      }
      Scalar.createApiReference('#app', config)
    </script>`);
    expect(urls(html)).toEqual(['https://api.example.com/openapi.json']);
    expect(urls(page('<script>Scalar.createApiReference("#app", { url: `${location.origin}/v${2}/openapi.json` })</script>'))).toEqual(['https://api.example.com/v2/openapi.json']);
    // an address that only the page's program knows is not guessed
    expect(urls(page('<script>Scalar.createApiReference("#app", { url: getUrl() })</script>'))).toEqual([]);
  });

  it('a definition inside the page keeps its digits', () => {
    const text = '{"openapi":"3.1.0","info":{"title":"In \\u003cpage\\u003e","version":"1"},"paths":{},"x-max":9223372036854775807}';
    const [s] = readScalarPage(page(`<script>Scalar.createApiReference('#app', {"content": ${text}})</script>`), AT).sources;
    expect(s!.content).toBe(text);
    expect(JSON.parse(urls(page(`<script>Scalar.createApiReference('#app', { content: { openapi: '3.1.0', info: { title: 'Js' } } })</script>`))[0]!)).toEqual({ openapi: '3.1.0', info: { title: 'Js' } });
    expect(urls(page(`<script>Scalar.createApiReference('#app', { content: 'openapi: 3.1.0\\ninfo: {}' })</script>`))).toEqual(['openapi: 3.1.0\ninfo: {}']);
  });

  it('the .NET package: addresses are relative to the folder the application is served under', () => {
    const net = page(`<script src="scalar.js"></script><script type="module">import { initialize } from './scalar.aspnetcore.js'\n initialize(\n '%2Fscalar%2F',\n false,\n {"sources":[{"title":"v1","url":"openapi/v1.json"},{"title":"v2","url":"openapi/v2.json"}]},\n '')</script>`);
    expect(urls(net, 'https://shop.example.com/my-app/scalar/')).toEqual(['https://shop.example.com/my-app/openapi/v1.json', 'https://shop.example.com/my-app/openapi/v2.json']);
    expect(urls(net, 'https://shop.example.com/scalar/')).toEqual(['https://shop.example.com/openapi/v1.json', 'https://shop.example.com/openapi/v2.json']);
  });

  it('the script tag of older versions', () => {
    expect(urls(page(`<!-- <script id="api-reference" data-url="/old.json"></script> --><script id="api-reference" data-url="/openapi.json?x=1&amp;y=2"></script>${cdn}`))).toEqual(['https://api.example.com/openapi.json?x=1&y=2']);
    expect(urls(page(`<script id='api-reference' type="application/json">${JSON.stringify(spec('Inline'))}</script>${cdn}`))).toEqual([JSON.stringify(spec('Inline'))]);
    expect(urls(page(`<script id="api-reference" data-configuration="{&quot;sources&quot;:[{&quot;url&quot;:&quot;/a.json&quot;}]}"></script>${cdn}`))).toEqual(['https://api.example.com/a.json']);
    expect(urls(page(`<script id="api-reference"></script><script>var configuration = { spec: { url: '/spec.json' } }\n document.getElementById('api-reference').dataset.configuration = JSON.stringify(configuration)</script>${cdn}`))).toEqual(['https://api.example.com/spec.json']);
    expect(urls(page(`<div data-spec-url="/div.json"></div>${cdn}`))).toEqual(['https://api.example.com/div.json']);
  });

  it('another page is not taken for one, and damaged scripts end', () => {
    expect(isScalarPage(page('<p>GraphQL scalar types</p>'))).toBe(false);
    expect(urls(page(`<script>initialize('/x', true, { sources: [{ url: '/a.json' }] })</script>`))).toEqual([]);
    for (const broken of ['{ url: ', "{ url: '/a", '{ a: ]]], }', '[[[[', '{ ...', '{ "a" "b" : , : }', 'x => {', '`${`${', "{ re: /['\"]/, u: 1 }"]) expect(() => readScript(`createApiReference('#app', ${broken}`).calls('createApiReference')).not.toThrow();
    const started = Date.now();
    readScript(`createApiReference(${'['.repeat(20_000)}`).calls('createApiReference');
    readScript(`const a = a + b; const b = a; createApiReference({ url: a, x: ${'{"a":'.repeat(20_000)}`).calls('createApiReference');
    readScalarPage(page(`<script>${'createApiReference( '.repeat(5_000)}</script>`), AT);
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});

describe('importing the link of a Scalar page', () => {
  let server: Server;
  let base: string;
  const asked: string[] = [];
  const reference = (config: string) => page(`${cdn}<script>Scalar.createApiReference('#app', ${config})</script>`);
  beforeAll(async () => {
    server = createServer((req, res) => {
      asked.push(req.url!);
      const html = (s: string) => void res.writeHead(200, { 'content-type': 'text/html' }).end(s);
      const json = (v: unknown) => void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(v));
      const path = req.url!.split('?')[0];
      if (path === '/scalar') return html(reference(`{ url: '/openapi.json', authentication: { http: { bearer: { token: 'page-token-1' } } } }`));
      if (path === '/two') return html(reference(`{ sources: [{ title: 'Pets', url: '/openapi.json' }, { title: 'Owners', url: '/owners.json' }, { title: 'Pets again', url: '/openapi.json' }] }`));
      if (path === '/partly') return html(reference(`{ sources: [{ title: 'Pets', url: '/openapi.json' }, { title: 'Gone', url: '/gone.json' }, { title: 'Sign in', url: '/login' }] }`));
      if (path === '/inline') return html(reference(JSON.stringify({ title: 'Inline', content: spec('Inline') })));
      if (path === '/bundled') return html(page('<div id="api-reference"></div><script src="/app.js"></script>'));
      if (path === '/docker') return html(page(`${cdn}<script>const basePath = '/sub/'.replace(/\\/$/, '')\n async function init() { let mounted = []\n const response = await fetch(\`\${basePath}/configuration.json\`)\n const configuration = null\n if (configuration) Scalar.createApiReference('#app', configuration) }</script>`));
      if (path === '/sub/configuration.json') return json({ sources: [{ title: 'Owners', url: '/owners.json' }] });
      if (path === '/openapi.json') return json(spec('Pets'));
      if (path === '/owners.json') return json(spec('Owners', '/owners'));
      if (path === '/login') return html(page('sign in'));
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise((r) => server.close(r)));

  it('one definition is read like its own link, everywhere a link is taken', async () => {
    const f = await fetchImportText(`${base}/scalar`);
    expect(f).toMatchObject({ url: `${base}/openapi.json`, fileName: 'openapi.json', text: JSON.stringify(spec('Pets')) });
    // the token the page shows is not taken along
    expect(JSON.stringify(await fetchImportInputs(`${base}/scalar`))).not.toContain('page-token-1');
    expect((await fetchImportInputs(`${base}/docker`)).inputs.map((i) => i.source)).toEqual([`${base}/owners.json`]);
    const inline = await fetchImportInputs(`${base}/inline`);
    expect(inline.inputs).toMatchObject([{ name: 'inline.json', source: `${base}/inline?api=inline` }]);
  });

  it('several: all of them, or the one the link names; a caller that takes one is told their links', async () => {
    const all = await fetchImportInputs(`${base}/two`);
    expect(all.inputs.map((i) => i.source)).toEqual([`${base}/openapi.json`, `${base}/owners.json`]);
    expect((await fetchImportInputs(`${base}/two?api=owners`)).inputs.map((i) => i.source)).toEqual([`${base}/owners.json`]);
    const refused = await fetchImportText(`${base}/two`).then(() => undefined, (e: Error & { suggestions?: string[] }) => e);
    expect(refused?.message).toMatch(/shows 2 API definitions/);
    expect(refused?.suggestions).toEqual([`Pets: ${base}/openapi.json`, `Owners: ${base}/owners.json`]);
  });

  it('what cannot be read is said', async () => {
    const r = await fetchImportInputs(`${base}/partly`);
    expect(r.inputs).toHaveLength(1);
    expect(r.skipped).toMatchObject([{ path: 'Gone', why: expect.stringMatching(/HTTP 404/) }, { path: 'Sign in', why: expect.stringMatching(/opens a web page/) }]);
    await expect(fetchImportInputs(`${base}/bundled`)).rejects.toThrow(/does not say where its API definition is/);
    await expect(fetchImportInputs(`${base}/login`)).rejects.toThrow(/opens a web page, not a file/);
  });

  it('imports into a workspace, and an AI agent gets every definition of the page', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tp-scalar-'));
    const store = WorkspaceStore.create(join(dir, 'ws'), 'W');
    try {
      expect(importIntoWorkspace(store, (await fetchImportText(`${base}/scalar`)).text)).toMatchObject({ format: 'openapi', collection: { name: 'Pets' }, contractChecks: 1 });
      const mcp = createTestPionMcpServer({ store, secrets: new EnvSecretStore(), settings: new WorkspaceManager(join(dir, 'home')).loadSettings() });
      const [a, b] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'test', version: '1' });
      await Promise.all([mcp.connect(a as never), client.connect(b)]);
      const call = async (url: string) => JSON.parse(((await client.callTool({ name: 'import_definition', arguments: { url, confirm: true } })).content as Array<{ text: string }>)[0]!.text) as { source?: string; imported?: Array<{ collection?: { name: string } }> };
      expect((await call(`${base}/two`)).imported?.map((i) => i.collection?.name)).toEqual(['Pets', 'Owners']);
      expect((await call(`${base}/scalar`)).source).toBe(`${base}/openapi.json`);
      await client.close();
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
