import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { parseCurl, shellSplit } from '../../packages/core/src/index.js';
import { parseFetch } from '../../packages/core/src/import/snippet.js';
import { importHar, parseHar } from '../../packages/core/src/import/har-import.js';
import { parseBruno } from '../../packages/core/src/import/bruno-import.js';
import { parsePostman } from '../../packages/core/src/import/postman-import.js';

/** Review 2026-12-17, findings 6, 7, 9, 10 and 12: importers (cURL, fetch, Bruno, HAR, Insomnia, Postman). */

/**
 * Run `body` (an ES module that imports `./subject.mjs`, the bundled `entry`) in a child process with little memory and a
 * time limit, and give back what it printed last. A loop that never ends cannot be stopped by a test's own time limit (it
 * never gives the event loop a turn): this way the defect is a failed test, not a test run that hangs.
 */
function inChild(entry: string, body: string): { status: number | null; error?: Error; last: string; stderr: string } {
  const dir = mkdtempSync(join(tmpdir(), 'tp-child-'));
  try {
    buildSync({ entryPoints: [fileURLToPath(new URL(entry, import.meta.url))], bundle: true, platform: 'node', format: 'esm', outfile: join(dir, 'subject.mjs'), logLevel: 'silent' });
    const main = join(dir, 'main.mjs');
    writeFileSync(main, body);
    const run = spawnSync(process.execPath, ['--max-old-space-size=128', main], { timeout: 12000, encoding: 'utf8', windowsHide: true });
    return { status: run.status, error: run.error, last: run.stdout.trim().split('\n').pop() ?? '', stderr: run.stderr.slice(-600) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('cURL import (review 2026-12-17 #6)', () => {
  it("reads the escapes of a browser's $'…' string", () => {
    // Chrome writes "!" as \u0021 and every non-ASCII character as \uXXXX
    expect(shellSplit(`curl --data-raw $'Hello\\u0021 caf\\u00e9 \\x41\\101 tab\\there \\U0001F600 it\\'s'`)).toEqual(['curl', '--data-raw', "Hello! caf\u00e9 AA tab\there \u{1F600} it's"]);
    expect(parseCurl(`curl 'https://api.test/x' --data-raw $'{"msg":"Hi\\u0021"}'`).body).toMatchObject({ type: 'json', content: expect.stringContaining('Hi!') });
  });

  it('reads short options written together', () => {
    expect(parseCurl('curl -XDELETE https://api.test/pets/1')).toMatchObject({ method: 'DELETE', url: 'https://api.test/pets/1' });
    expect(parseCurl('curl -sSLo out.json https://api.test/pets')).toMatchObject({ method: 'GET', url: 'https://api.test/pets' });
    expect(parseCurl(`curl -sXPOST -H'X-A: 1' -d'{"a":1}' https://api.test/pets`)).toMatchObject({
      method: 'POST',
      url: 'https://api.test/pets',
      headers: [expect.objectContaining({ key: 'X-A', value: '1' })],
    });
    expect(parseCurl('curl -ksS https://api.test/pets').settings).toMatchObject({ insecure: true });
  });

  it('the value of an option it does not use is never taken for the URL', () => {
    expect(parseCurl('curl --retry-delay 5 --resolve api.test:443:127.0.0.1 --limit-rate 100k https://api.test/pets').url).toBe('https://api.test/pets');
    expect(parseCurl('curl --trace-ascii trace.txt -D headers.txt https://api.test/pets').url).toBe('https://api.test/pets');
  });

  it('-d and --data-urlencode together are one form body', () => {
    const r = parseCurl(`curl https://auth.test/token -d grant_type=password -d 'username=ann&scope=a+b' --data-urlencode 'password=p&ss w%rd'`);
    expect(r.method).toBe('POST');
    expect(r.body).toEqual({
      type: 'form-urlencoded',
      fields: [
        { key: 'grant_type', value: 'password' },
        { key: 'username', value: 'ann' },
        { key: 'scope', value: 'a b' },
        { key: 'password', value: 'p&ss w%rd' },
      ],
    });
  });

  it('a body from a file is the file, not the text "@name"', () => {
    const json = parseCurl(`curl https://api.test/pets -H 'Content-Type: application/json' -d @body.json`);
    expect(json.body).toEqual({ type: 'binary', filePath: 'body.json', contentType: 'application/json' });
    expect(json.method).toBe('POST');
    expect(parseCurl('curl https://api.test/img --data-binary @pic.png').body).toMatchObject({ type: 'binary', filePath: 'pic.png' });
    expect(parseCurl('curl -T report.pdf https://api.test/files/report.pdf')).toMatchObject({ method: 'PUT', body: { type: 'binary', filePath: 'report.pdf' } });
    // --data-raw sends an @ as it is
    expect(parseCurl(`curl https://api.test/x --data-raw '@not-a-file'`).body).toMatchObject({ content: '@not-a-file' });
  });

  it('reads --oauth2-bearer and --max-redirs', () => {
    const r = parseCurl('curl --oauth2-bearer tok123 --max-redirs 3 https://api.test/me');
    expect(r.url).toBe('https://api.test/me');
    expect(r.auth).toEqual({ type: 'bearer', token: 'tok123' });
    expect(r.settings).toMatchObject({ maxRedirects: 3 });
  });
});

describe('fetch snippet import (review 2026-12-17 #7)', () => {
  it('a list that is not closed, or closed by the wrong bracket, is an error and not an endless loop', { timeout: 20000 }, () => {
    const run = inChild(
      '../../packages/core/src/import/snippet.ts',
      `import { parseFetch } from './subject.mjs';
const out = [];
for (const text of ['fetch("https://x.test/a", { headers: [ })', 'fetch("https://x.test/a", { headers: [', 'fetch("https://x.test/a", { headers: ["a" } })', 'fetch("https://x.test/a", { method: "POST" ']) {
  try { parseFetch(text); out.push('read'); } catch (e) { out.push(e.name); }
}
console.log(JSON.stringify(out));
`,
    );
    expect(run.error, String(run.error)).toBeUndefined();
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.last)).toEqual(['ValidationError', 'ValidationError', 'ValidationError', 'ValidationError']);
  });

  it('well-formed options are still read, trailing commas and all', () => {
    const r = parseFetch(
      `fetch("https://x.test/a?b=1", { method: 'POST', headers: { "content-type": "application/json", 'x-list': 'a', }, body: JSON.stringify({ tags: ['a', 'b',], n: [1, [2, 3]], }), });`,
    );
    expect(r.method).toBe('POST');
    expect(r.headers).toEqual(expect.arrayContaining([expect.objectContaining({ key: 'x-list', value: 'a' })]));
    expect(JSON.parse((r.body as { content: string }).content)).toEqual({ tags: ['a', 'b'], n: [1, [2, 3]] });
  });
});

describe('Bruno import: OAuth 2 (review 2026-12-17 #9)', () => {
  const bru = (auth: string) => `meta {\n  name: Token\n  type: http\n  seq: 1\n}\n\npost {\n  url: https://api.test/me\n  body: none\n  auth: oauth2\n}\n\nauth:oauth2 {\n${auth}\n}\n`;
  const authOf = (text: string) => {
    const doc = parseBruno(text);
    return { auth: (doc.collections[0]!.items[0] as { request: { auth: Record<string, unknown> } }).request.auth, findings: doc.findings.map((f) => f.message).join('\n') };
  };

  it('the password grant keeps its user and password', () => {
    const { auth } = authOf(
      bru('  grant_type: password\n  access_token_url: https://auth.test/token\n  username: ann\n  password: {{pw}}\n  client_id: app\n  client_secret: {{secret}}\n  scope: read'),
    );
    expect(auth).toMatchObject({ type: 'oauth2', grantType: 'password', tokenUrl: 'https://auth.test/token', username: 'ann', password: '{{pw}}', clientId: 'app', scope: 'read' });
  });

  it('the authorization code grant keeps its addresses, PKCE and where the client id goes', () => {
    const { auth } = authOf(
      bru(
        '  grant_type: authorization_code\n  callback_url: http://localhost:8080/callback\n  authorization_url: https://auth.test/authorize\n  access_token_url: https://auth.test/token\n  client_id: app\n  client_secret: \n  scope: openid\n  pkce: true\n  credentials_placement: basic_auth_header',
      ),
    );
    expect(auth).toMatchObject({
      type: 'oauth2',
      grantType: 'authorization_code',
      authUrl: 'https://auth.test/authorize',
      tokenUrl: 'https://auth.test/token',
      redirectUri: 'http://localhost:8080/callback',
      usePkce: true,
      clientAuth: 'header',
    });
  });

  it('the implicit grant is imported as authorization code, with a note (what docs/migrate/bruno.md says)', () => {
    const { auth, findings } = authOf(bru('  grant_type: implicit\n  authorization_url: https://auth.test/authorize\n  client_id: app'));
    expect(auth).toMatchObject({ type: 'oauth2', grantType: 'authorization_code', authUrl: 'https://auth.test/authorize' });
    expect(findings).toMatch(/implicit/);
    expect(findings).toMatch(/authorization code/);
  });
});

describe('HAR import (review 2026-12-17 #10)', () => {
  const entry = (request: Record<string, unknown>, status = 200) => ({
    request: { method: 'GET', headers: [], cookies: [], ...request },
    response: { status, headers: [], content: { mimeType: 'application/json', text: '{}' } },
  });
  const har = (...entries: unknown[]) => JSON.stringify({ log: { version: '1.2', entries } });
  const SECRETS = ['eyJhbGciOi.LIVE.token', 'sess-9f8e7d6c', 'k-live-1234567890'];

  it('credentials become {{variables}}: the collection holds none of them', () => {
    const r = importHar(
      har(
        entry({
          method: 'POST',
          url: 'https://api.test/pets?api_key=k-live-1234567890&page=2',
          headers: [
            { name: 'Authorization', value: 'Bearer eyJhbGciOi.LIVE.token' },
            { name: 'Cookie', value: 'sid=sess-9f8e7d6c' },
            { name: 'Accept', value: 'application/json' },
            { name: ':authority', value: 'api.test' },
          ],
          cookies: [{ name: 'sid', value: 'sess-9f8e7d6c' }],
          postData: { mimeType: 'application/json', text: '{"name":"Rex"}' },
        }),
      ),
    );
    const text = JSON.stringify(r.collection);
    for (const s of SECRETS) expect(text, s).not.toContain(s);
    const req = (
      r.collection.items[0] as {
        request: { headers: Array<{ key: string; value: string }>; cookies?: Array<{ key: string; value: string }>; params: Array<{ key: string; value: string }>; body: unknown };
      }
    ).request;
    expect(req.headers.find((h) => h.key === 'Authorization')!.value).toMatch(/\{\{[\w.-]+\}\}/);
    expect(req.headers.map((h) => h.key)).toEqual(['Authorization', 'Accept']);
    expect(req.cookies).toEqual([{ key: 'sid', value: expect.stringMatching(/^\{\{[\w.-]+\}\}$/) }]);
    expect(req.params.find((p) => p.key === 'page')!.value).toBe('2');
    expect(req.params.find((p) => p.key === 'api_key')!.value).toMatch(/^\{\{[\w.-]+\}\}$/);
    expect(JSON.parse((req.body as { type: string; content: string }).content)).toEqual({ name: 'Rex' });
    // named as values to enter, without the values
    expect(r.notes.join('\n')).toMatch(/^Values needed: /);
    for (const s of SECRETS) expect(r.notes.join('\n')).not.toContain(s);
    expect(parseHar(har(entry({ url: 'https://api.test/a', headers: [{ name: 'Authorization', value: 'Bearer eyJhbGciOi.LIVE.token' }] }))).findings.length).toBeGreaterThan(0);
  });

  it('an entry without a usable address is left out and counted; the others are imported', () => {
    const r = importHar(
      har(entry({ url: '/relative/path' }), entry({ url: 'https://api.test/ok' }), entry({ url: 'data:text/plain,hi' }), { comment: 'no request' }, entry({ url: 'wss://api.test/socket' })),
    );
    expect(r.collection.items.map((i) => i.name)).toEqual(['GET /ok']);
    expect(r.notes.join('\n')).toMatch(/4 HAR entries were not imported/);
  });

  it('only whole header names are left out', () => {
    const r = importHar(
      har(
        entry({
          url: 'https://api.test/a',
          headers: [
            { name: 'Cookie-Consent', value: 'yes' },
            { name: 'Hostname-Hint', value: 'eu' },
            { name: 'Connection-Id', value: '7' },
            { name: 'Host', value: 'api.test' },
            { name: 'Content-Length', value: '0' },
            { name: 'Connection', value: 'keep-alive' },
          ],
        }),
      ),
    );
    expect((r.collection.items[0] as { request: { headers: Array<{ key: string }> } }).request.headers.map((h) => h.key)).toEqual(['Cookie-Consent', 'Hostname-Hint', 'Connection-Id']);
  });

  it('a multipart form keeps its fields', () => {
    const r = importHar(
      har(
        entry({
          method: 'POST',
          url: 'https://api.test/upload',
          headers: [{ name: 'Content-Type', value: 'multipart/form-data; boundary=----x' }],
          postData: {
            mimeType: 'multipart/form-data; boundary=----x',
            params: [
              { name: 'title', value: 'Report' },
              { name: 'doc', fileName: 'r.pdf', contentType: 'application/pdf' },
            ],
          },
        }),
      ),
    );
    const req = (r.collection.items[0] as { request: { headers: unknown[]; body: unknown } }).request;
    expect(req.body).toEqual({
      type: 'multipart',
      fields: [
        { key: 'title', value: 'Report', kind: 'text' },
        { key: 'doc', value: 'r.pdf', kind: 'file', contentType: 'application/pdf' },
      ],
    });
    // (the boundary of the recording is not the boundary of the next send)
    expect(req.headers).toEqual([]);
  });
});

describe('damaged exports (review 2026-12-17 #12)', () => {
  it('Insomnia: a folder that is its own parent, or two that hold each other, does not hang the import', { timeout: 20000 }, () => {
    const damaged = {
      _type: 'export',
      __export_format: 4,
      resources: [
        { _id: 'wrk_1', _type: 'workspace', name: 'W', parentId: null },
        { _id: 'fld_self', _type: 'request_group', name: 'Self', parentId: 'fld_self' },
        { _id: 'fld_a', _type: 'request_group', name: 'A', parentId: 'fld_b' },
        { _id: 'fld_b', _type: 'request_group', name: 'B', parentId: 'fld_a' },
        { _id: 'grpc_1', _type: 'grpc_request', name: 'Call', parentId: 'fld_self', url: 'grpc://localhost:50051', protoMethodName: '/a.S/M' },
        { _id: 'ws_1', _type: 'websocket_request', name: 'Socket', parentId: 'fld_a', url: 'wss://api.test/ws' },
        { _id: 'req_1', _type: 'request', name: 'Ping', parentId: 'wrk_1', method: 'GET', url: 'https://api.test/ping' },
      ],
    };
    // (in a child process: the defect was a loop that never ended)
    const run = inChild(
      '../../packages/core/src/import/insomnia-import.ts',
      `import { parseInsomnia } from './subject.mjs';
const doc = parseInsomnia(${JSON.stringify(JSON.stringify(damaged))});
const text = JSON.stringify(doc);
console.log(JSON.stringify({ items: doc.collections[0].items.map((i) => i.name), call: text.includes('Call'), socket: text.includes('Socket') }));
`,
    );
    expect(run.error, String(run.error)).toBeUndefined();
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.last)).toEqual({ items: ['Ping'], call: true, socket: true });
  });

  const postman = (...item: unknown[]) => JSON.stringify({ info: { name: 'P', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, item });

  it('Postman: a URL without its raw text is put together from its parts', () => {
    const doc = parsePostman(
      postman({
        name: 'Parts',
        request: { method: 'GET', url: { protocol: 'https', host: ['api', 'test'], port: '8443', path: ['pets', ':id'], query: [{ key: 'full', value: '1' }], variable: [{ key: 'id', value: '7' }] } },
      }),
    );
    const req = (doc.collections[0]!.items[0] as { request: { url: string; params: Array<{ key: string; value: string }>; pathVariables?: unknown[] } }).request;
    expect(req.url).toBe('https://api.test:8443/pets/:id');
    expect(req.params).toEqual([expect.objectContaining({ key: 'full', value: '1' })]);
    expect(req.pathVariables).toEqual([expect.objectContaining({ key: 'id', value: '7' })]);
  });

  it('Postman: a request with no URL at all is imported and named as needing one', () => {
    const doc = parsePostman(postman({ name: 'Empty', request: { method: 'GET', url: {} } }));
    expect(doc.collections[0]!.items).toHaveLength(1);
    expect(doc.findings.map((f) => f.message).join('\n')).toMatch(/"Empty": the request has no URL/);
  });

  it('Postman: a body mode without its list, and lists that are not lists, do not stop the import', () => {
    const doc = parsePostman(
      postman(
        { name: 'Form', request: { method: 'POST', url: 'https://api.test/a', body: { mode: 'urlencoded' } } },
        { name: 'Multi', request: { method: 'POST', url: 'https://api.test/b', header: {}, body: { mode: 'formdata', formdata: null } } },
        { name: 'Query', request: { method: 'GET', url: { raw: 'https://api.test/c?x=1', query: 'x=1', variable: {} }, header: [null, { key: 'A', value: '1' }] } },
      ),
    );
    const items = doc.collections[0]!.items as Array<{ name: string; request: { body?: unknown; headers: Array<{ key: string }> } }>;
    expect(items.map((i) => i.name)).toEqual(['Form', 'Multi', 'Query']);
    expect(items[0]!.request.body).toEqual({ type: 'form-urlencoded', fields: [] });
    expect(items[1]!.request.body).toEqual({ type: 'multipart', fields: [] });
    expect(items[2]!.request.headers.map((h) => h.key)).toEqual(['A']);
  });

  it('Postman: what a GraphQL request cannot keep is named', () => {
    const doc = parsePostman(
      postman({
        name: 'Query',
        request: { method: 'POST', url: 'https://api.test/graphql', description: 'Lists pets', body: { mode: 'graphql', graphql: { query: '{ pets { id } }' } } },
        response: [{ name: 'ok', code: 200, body: '{}' }],
      }),
    );
    expect(doc.collections[0]!.items[0]).toMatchObject({ kind: 'graphql' });
    const notes = doc.findings.map((f) => f.message).join('\n');
    expect(notes).toMatch(/"Query": a GraphQL request keeps no description, 1 saved response\(s\)/);
  });
});
