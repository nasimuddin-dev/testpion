import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fetchImportInputs, readDocsPage, readSwaggerScript } from '../../packages/core/src/index.js';

const spec = (title: string) => ({ openapi: '3.0.3', info: { title, version: '1' }, paths: { '/x': { get: { responses: { 200: { description: 'ok' } } } } } });
const AT = 'https://api.example.com/app/swagger-ui/index.html';
const page = (body: string) => `<!-- HTML for static distribution bundle build -->\n<!DOCTYPE html>\n<html><head><title>API</title></head><body>${body}</body></html>`;
const swagger = (js: string) => page(`<div id="swagger-ui"></div><script src="./swagger-ui-bundle.js"></script><script>${js}</script>`);
const found = (html: string, at = AT) => readDocsPage(html, at).sources.map((s) => s.url ?? s.content);

describe('the definition behind a documentation page', () => {
  it('Swagger UI: FastAPI, a list of definitions, a configuration made with JSON', () => {
    expect(found(swagger(`const ui = SwaggerUIBundle({\n url: '/openapi.json',\n "dom_id": "#swagger-ui", presets: [SwaggerUIBundle.presets.apis, SwaggerUIBundle.SwaggerUIStandalonePreset] })`))).toEqual(['https://api.example.com/openapi.json']);
    const several = swagger(`var configObject = {"urls":[{"url":"v1/swagger.json","name":"V1"},{"url":"/v2/swagger.json","name":"V2"}],"deepLinking":false};\n configObject.urls.forEach(function (item) { if (item.url.startsWith("http")) return; });\n const ui = SwaggerUIBundle(configObject);`);
    expect(found(several)).toEqual(['https://api.example.com/app/swagger-ui/v1/swagger.json', 'https://api.example.com/v2/swagger.json']);
    expect(readDocsPage(several, AT).sources.map((s) => s.title)).toEqual(['V1', 'V2']);
    expect(found(several, `${AT}?urls.primaryName=V2`)).toEqual(['https://api.example.com/v2/swagger.json']);
    expect(found(swagger(`var configObject = JSON.parse('{"url":"/a.json"}'); SwaggerUIBundle(configObject)`))).toEqual(['https://api.example.com/a.json']);
  });

  it('swagger-ui-express and NestJS: the definition is in the page’s script, or its address is an option', () => {
    const script = (options: string) => `window.onload = function() {
      var url = window.location.search.match(/url=([^&]+)/);
      if (url && url.length > 1) { url = decodeURIComponent(url[1]); } else { url = window.location.origin; }
      var options = ${options};
      url = options.swaggerUrl || url
      var urls = options.swaggerUrls
      var spec1 = options.swaggerDoc
      var swaggerOptions = { spec: spec1, url: url, urls: urls, dom_id: '#swagger-ui' }
      var ui = SwaggerUIBundle(swaggerOptions) }`;
    const doc = JSON.stringify({ ...spec('Express'), 'x-id': 'BIG' }).replace('"BIG"', '12345678901234567890');
    expect(readSwaggerScript(script(`{ "swaggerDoc": ${doc}, "customOptions": {} }`), AT).sources).toMatchObject([{ content: doc }]);
    expect(readSwaggerScript(script(`{ "swaggerUrl": "/api-json", "customOptions": {} }`), AT).sources).toMatchObject([{ url: 'https://api.example.com/api-json' }]);
    expect(readSwaggerScript(script(`{ "swaggerUrls": [{ "url": "/a.json", "name": "A" }] }`), AT).sources).toMatchObject([{ url: 'https://api.example.com/a.json', title: 'A' }]);
  });

  it('an address in the link counts only where the page allows it; one the script chooses by host is found', () => {
    const js = (allow: boolean) => swagger(`SwaggerUIBundle({ url: '/own.json', queryConfigEnabled: ${allow} })`);
    expect(found(js(true), `${AT}?url=/asked.json`)).toEqual(['https://api.example.com/asked.json']);
    expect(found(js(false), `${AT}?url=/asked.json`)).toEqual(['https://api.example.com/own.json']);
    expect(found(swagger(`fetch("/spec.json").then((r) => r.json().then((json) => { const ui = SwaggerUIBundle({ spec: json }) }))`))).toEqual(['https://api.example.com/spec.json']);
    const byHost = swagger("const all = `api.example.com=https://api.example.com/v3/openapi.json,other.example.com=https://other.example.com/openapi.json`;\n const match = all.split(',').find((x) => x);\n SwaggerUIBundle({ url: match ? match[1] : 'https://other.example.com/default.json' })");
    expect(found(byHost)).toEqual(['https://api.example.com/v3/openapi.json']);
  });

  it('Redoc, RapiDoc and Stoplight', () => {
    expect(readDocsPage(page(`<redoc spec-url="/openapi.json"></redoc>`), AT)).toMatchObject({ tool: 'Redoc', sources: [{ url: 'https://api.example.com/openapi.json' }] });
    expect(found(page(`<div id="r"></div><script>Redoc.init('openapi.yaml', { scrollYOffset: 50 }, document.getElementById('r'))</script>`))).toEqual(['https://api.example.com/app/swagger-ui/openapi.yaml']);
    expect(JSON.parse(found(page(`<script>const __redoc_state = {"menu":{},"spec":{"data":${JSON.stringify(spec('Built'))}}};</script>`))[0]!)).toEqual(spec('Built'));
    expect(readDocsPage(page(`<rapi-doc theme="dark" spec-url='/r.json'></rapi-doc>`), AT)).toMatchObject({ tool: 'RapiDoc', sources: [{ url: 'https://api.example.com/r.json' }] });
    expect(readDocsPage(page(`<elements-api apiDescriptionUrl="/s.yaml" router="hash" />`), AT)).toMatchObject({ tool: 'Stoplight', sources: [{ url: 'https://api.example.com/s.yaml' }] });
    expect(readDocsPage(page('<!-- <redoc spec-url="/old.json"></redoc> --><p>A blog about APIs</p>'), AT)).toEqual({ sources: [] });
  });
});

describe('importing the address of a Swagger UI page', () => {
  let server: Server;
  let base: string;
  beforeAll(async () => {
    server = createServer((req, res) => {
      const send = (type: string, text: string) => void res.writeHead(200, { 'content-type': type }).end(text);
      const shell = page('<div id="swagger-ui"></div><script src="./swagger-ui-bundle.js"></script><script src="https://cdn.example.com/other.js"></script><script src="./swagger-initializer.js"></script>');
      if (req.url === '/swagger-ui.html') return void res.writeHead(302, { location: '/swagger-ui/index.html' }).end();
      if (req.url === '/swagger-ui/index.html' || req.url === '/plain/index.html' || req.url === '/empty/index.html') return send('text/html', shell);
      // springdoc: the definition named here is the default of Swagger UI, the real one is in the file of configUrl
      if (req.url === '/swagger-ui/swagger-initializer.js') return send('text/javascript', `window.onload = function() { window.ui = SwaggerUIBundle({ url: "/not-this.json", dom_id: '#swagger-ui', "configUrl" : "/v3/api-docs/swagger-config" , layout: "StandaloneLayout" }); };`);
      if (req.url === '/v3/api-docs/swagger-config') return send('application/json', JSON.stringify({ configUrl: '/v3/api-docs/swagger-config', url: '/v3/api-docs' }));
      if (req.url === '/v3/api-docs') return send('application/json', JSON.stringify(spec('Spring')));
      if (req.url === '/plain/swagger-initializer.js') return send('text/javascript', `window.ui = SwaggerUIBundle({ url: "../v3/api-docs" })`);
      if (req.url === '/swagger-ui/swagger-ui-bundle.js') throw new Error('the program itself is not downloaded');
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise((r) => server.close(r)));

  it('reads the file beside the page, and springdoc’s list', async () => {
    expect((await fetchImportInputs(`${base}/swagger-ui.html`)).inputs).toMatchObject([{ source: `${base}/v3/api-docs`, text: JSON.stringify(spec('Spring')) }]);
    expect((await fetchImportInputs(`${base}/plain/index.html`)).inputs).toMatchObject([{ source: `${base}/v3/api-docs` }]);
    await expect(fetchImportInputs(`${base}/empty/index.html`)).rejects.toThrow(/Swagger UI page does not say where/);
  });
});
