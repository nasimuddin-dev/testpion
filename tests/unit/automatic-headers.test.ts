import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { automaticHeaders, omittedHeaders, OMITTABLE_HEADERS, splitOmitted } from '../../packages/shared/src/index.js';
import { ENGINE_VERSION, executeHttp, generateCode, parseCurl, type Collection, type HttpRequestSpec } from '../../packages/core/src/index.js';
import { parsePostman } from '../../packages/core/src/import/postman-import.js';
import { exportPostmanCollection } from '../../packages/core/src/import/postman-export.js';
import { fastHttpSender } from '../../packages/core/src/protocols/http/fast-send.js';
import { requestFrom } from '../../packages/core/src/mcp-server/tools/server-kit.js';

/** The headers a request gets by itself: the list the app shows is what goes over the wire, and each can be left out. */
let server: Server;
let base = '';
const received: string[][] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    received.push(req.rawHeaders);
    req.resume();
    if (req.url === '/moved') return void res.writeHead(302, { location: '/there' }).end();
    res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const names = (raw: string[]) => raw.filter((_, i) => i % 2 === 0).map((n) => n.toLowerCase()).sort();
const valueOf = (raw: string[], name: string) => raw[raw.findIndex((n, i) => i % 2 === 0 && n.toLowerCase() === name) + 1];
const wire = async (spec: Partial<HttpRequestSpec>) => {
  received.length = 0;
  const { prepared } = await executeHttp({ method: 'GET', url: base, ...spec } as HttpRequestSpec);
  return { raw: received.at(-1)!, prepared };
};
const all = [...OMITTABLE_HEADERS];
const json: Partial<HttpRequestSpec> = { method: 'POST', body: { type: 'json', content: '{"a":1}' } };

describe('the list says what is sent', () => {
  it.each([
    ['GET', {}],
    ['POST with JSON', json],
    ['POST with a form', { method: 'POST', body: { type: 'form-urlencoded', fields: [{ key: 'a', value: '1' }] } }],
    ['a header of its own', { headers: [{ key: 'accept', value: 'text/csv' }] }],
  ] as Array<[string, Partial<HttpRequestSpec>]>)('%s', async (_n, spec) => {
    const { raw } = await wire(spec);
    const list = automaticHeaders({ method: 'GET', url: base, ...spec }, ENGINE_VERSION);
    expect(names(raw)).toEqual(list.map((h) => h.name.toLowerCase()).sort());
    for (const h of list) if (h.state === 'sent' && h.name !== 'Content-Length') expect(valueOf(raw, h.name.toLowerCase()), h.name).toBe(h.value);
  });

  it('marks a header that is written, and the ones that cannot be left out', () => {
    const list = automaticHeaders({ url: 'https://u:p@api.test:8443/x', headers: [{ key: 'ACCEPT', value: 'a/b' }, { key: 'User-Agent', value: 'x', enabled: false }], settings: { omitHeaders: ['accept', 'host', 'user-agent'] } });
    const state = Object.fromEntries(list.map((h) => [h.name, h.state]));
    expect(state).toMatchObject({ Accept: 'replaced', 'User-Agent': 'left-out', Host: 'sent' });
    expect(list.find((h) => h.name === 'Host')).toMatchObject({ value: 'api.test:8443', fixed: true });
  });
});

describe('leaving them out', () => {
  it('sends only what HTTP needs', async () => {
    const { raw, prepared } = await wire({ ...json, settings: { omitHeaders: all } });
    expect(names(raw)).toEqual(['connection', 'content-length', 'host']);
    expect(prepared.headers).toEqual([]);
  });

  it('leaves out one and keeps the others', async () => {
    expect(names((await wire({ settings: { omitHeaders: ['user-agent'] } })).raw)).toEqual(['accept', 'accept-encoding', 'accept-language', 'connection', 'host', 'sec-fetch-mode']);
  });

  it('still sends a header the request or its authorization writes', async () => {
    expect(valueOf((await wire({ headers: [{ key: 'User-Agent', value: 'mine/1' }], settings: { omitHeaders: all } })).raw, 'user-agent')).toBe('mine/1');
    const auth = { type: 'headers', headers: [{ key: 'Accept', value: 'application/vnd.x' }] } as HttpRequestSpec['auth'];
    expect(valueOf((await wire({ auth, settings: { omitHeaders: all } })).raw, 'accept')).toBe('application/vnd.x');
  });

  it('holds after a redirect, and in the load generator', async () => {
    await wire({ url: `${base}/moved`, settings: { omitHeaders: all } });
    expect(received.map(names)).toEqual([['connection', 'host'], ['connection', 'host']]);
    received.length = 0;
    await (await fastHttpSender({ method: 'GET', url: base, settings: { omitHeaders: all } }))!.send();
    expect(names(received[0]!)).toEqual(['connection', 'host']);
  });

  it('is computed before a request is signed', async () => {
    const auth = { type: 'awsv4', accessKey: 'a', secretKey: 'b', region: 'eu-west-1', service: 'execute-api' } as HttpRequestSpec['auth'];
    const { raw } = await wire({ ...json, auth, settings: { omitHeaders: ['Content-Type'] } });
    expect(names(raw)).not.toContain('content-type');
    expect(valueOf(raw, 'authorization')).not.toContain('content-type');
  });

  it('ignores what is no list, and names it does not know', () => {
    expect(omittedHeaders('accept')).toEqual([]);
    expect(omittedHeaders(['Accept', 'ACCEPT ', 'Host', 'X-Mine', 3])).toEqual(['accept']);
  });
});

describe('from and to other tools', () => {
  it('reads and writes it as cURL does', () => {
    const r = parseCurl("curl https://api.test/x -H 'User-Agent:' -H 'accept: ' -H 'X-Gone:' -H 'X-Empty;' -H 'X-A: 1'");
    expect(r.settings).toEqual({ omitHeaders: ['User-Agent', 'Accept'] });
    expect(r.headers).toEqual([{ key: 'X-Empty', value: '' }, { key: 'X-A', value: '1' }]);
    const code = generateCode({ method: 'POST', url: 'https://api.test/x', headers: [['accept', 'a/b']], body: 'x', omit: ['user-agent', 'accept', 'content-type', 'accept-language'] }, 'curl');
    expect(code).toContain("--header 'User-Agent:'");
    expect(code).toContain("--header 'Content-Type:'");
    expect(code).not.toContain("--header 'Accept:'");
    expect(parseCurl(code).settings?.omitHeaders).toEqual(['User-Agent', 'Content-Type']);
  });

  it("carries Postman's switched-off system headers both ways", () => {
    const text = JSON.stringify({
      info: { name: 'P', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
      item: [{ name: 'a', request: { method: 'GET', url: 'https://api.test' }, protocolProfileBehavior: { disabledSystemHeaders: { 'user-agent': true, accept: false, 'postman-token': true, host: true } } }],
    });
    const doc = JSON.stringify(parsePostman(text));
    expect(doc).toContain('"omitHeaders":["User-Agent"]');
    expect(doc).toContain('Postman leaves out host; TestPion always sends it');
    const c = { id: 'c', name: 'C', variables: [], items: [{ kind: 'http', id: 'r', name: 'r', request: { method: 'GET', url: 'https://api.test', settings: { omitHeaders: ['Accept'] } } }] } as unknown as Collection;
    expect(JSON.stringify(exportPostmanCollection(c))).toContain('"disabledSystemHeaders":{"accept":true}');
  });

  it('takes null for an automatic header in the MCP tools', () => {
    const { request } = requestFrom({ url: 'https://api.test', headers: { 'User-Agent': null, 'X-A': '1' } });
    expect(request).toMatchObject({ headers: [{ key: 'X-A', value: '1' }], settings: { omitHeaders: ['User-Agent'] } });
    expect(splitOmitted([{ key: 'X-Empty', value: '' }])).toEqual({ headers: [{ key: 'X-Empty', value: '' }] });
  });
});
