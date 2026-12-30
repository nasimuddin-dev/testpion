import { afterAll, describe, expect, it } from 'vitest';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { request } from 'node:http';
import { collectionToHttpFile, collectionToInsomniaV4, collectionToInsomniaV5, collectionToOpenCollection, exchangesFromSaz, importHttpFile, parseInsomnia, schemaFromSdl, startGraphQLMockServer, type Collection, type Environment, type SavedHttpRequest } from '../../packages/core/src/index.js';
import { writeZipAsync } from '../../packages/core/src/transfer/zip.js';
import { parseYaml } from '../../packages/core/src/util/lazy-yaml.js';

/* What the review of 2026-12-30 (afternoon) found in the exporters, the .http import, the GraphQL mock and the SAZ reader. */

const http = (id: string, name: string, request: Partial<SavedHttpRequest['request']>): SavedHttpRequest => ({ kind: 'http', id, name, request: { method: 'GET', url: 'https://api.test/x', headers: [], ...request } }) as SavedHttpRequest;
const kv = (key: string, value: string, enabled = true) => ({ key, value, enabled });
const collection = (over: Partial<Collection>): Collection => ({ schemaVersion: 1, id: 'c', name: 'Shop', version: 0, variables: [], items: [], updatedAt: '2026-01-01T00:00:00.000Z', ...over }) as Collection;
const env = (id: string, name: string, group?: string): Environment => ({ id, name, ...(group ? { group } : {}), variables: [{ key: 'host', value: id, enabled: true }] }) as Environment;
const ACME = [env('a', 'Staging', 'Acme'), env('g', 'Staging', 'Globex'), env('l', 'Local')];

describe('.http export', () => {
  const file = (c: Collection) => collectionToHttpFile(c);
  it('writes the headers of the collection and the folders, one further in replacing the same name', () => {
    const { text } = file(collection({ headers: [kv('X-Tenant', 'all'), kv('X-App', 'shop')], items: [{ kind: 'folder', id: 'f', name: 'F', headers: [kv('x-tenant', 'folder')], items: [http('r', 'R', { headers: [kv('X-App', 'own'), kv('X-Off', '1', false)] })] } as never] }));
    expect(text).toContain('GET https://api.test/x\nx-tenant: folder\nX-App: own\n');
    expect(text).not.toMatch(/X-Tenant: all|X-Off|X-App: shop/);
  });
  it('fills in path values, keeps & # and spaces of a query value in it, and writes the cookies', () => {
    const { text } = file(collection({ items: [http('r', 'R', { url: 'https://api.test/users/:id/:part', pathVariables: [kv('id', 'a b'), kv('part', '{{part}}')], params: [kv('q', 'a&b #1'), kv('t', '{{now | x}}')], cookies: [kv('s', '1'), kv('off', '2', false)] } as never)] }));
    expect(text).toContain('GET https://api.test/users/a%20b/{{part}}?q=a%26b%20%231&t={{now | x}}\nCookie: s=1\n');
  });
  it('writes a Content-Type when the one that is there is off, and the prefix of a token', () => {
    const { text } = file(collection({ items: [http('r', 'R', { method: 'POST', headers: [kv('Content-Type', 'text/plain', false)], auth: { type: 'bearer', token: 't', prefix: 'Token' }, body: { type: 'json', content: '{}' } } as never)] }));
    expect(text).toContain('Authorization: Token t\nContent-Type: application/json\n\n{}');
  });
  it('says what is left out of a folder and the collection', () => {
    const { notes } = file(collection({ preRequestScript: 'x', items: [{ kind: 'folder', id: 'f', name: 'F', testScript: 'y', variables: [kv('a', '1')], items: [] } as never] }));
    expect(notes.join('\n')).toMatch(/Shop: the collection's scripts[\s\S]*F: a folder's variables[\s\S]*F: scripts/);
  });
});

describe('.http import', () => {
  const one = (text: string) => importHttpFile(text).collection.items[0] as SavedHttpRequest;
  it('a header that is commented out is not sent', () => {
    expect(one('GET https://a.test/\n# X-Old: 1\n// X-Older: 2\nX-New: 3\n').request.headers).toEqual([kv('X-New', '3')]);
  });
  it('Basic user:password is basic auth; what is encoded already stays a header', () => {
    expect(one('GET https://a.test/\nAuthorization: Basic ada:s3:cret\n').request.auth).toEqual({ type: 'basic', username: 'ada', password: 's3:cret' });
    expect(one('GET https://a.test/\nAuthorization: Basic YWRhOnB3\n').request.headers).toEqual([kv('Authorization', 'Basic YWRhOnB3')]);
  });
  it('a body from a file with variables (<@) is that file', () => {
    for (const mark of ['<', '<@', '<@latin1']) expect(one(`POST https://a.test/\n\n${mark} ./my body.json\n`).request.body).toEqual({ type: 'binary', filePath: './my body.json' });
  });
});

describe('Insomnia export', () => {
  const gql = (variables: unknown) => collection({ items: [{ kind: 'graphql', id: 'q', name: 'Q', request: { endpoint: 'https://a.test', query: 'query($id: ID){ x(id: $id) }', variables } } as never] });
  const body = (c: Collection) => (parseYaml(collectionToInsomniaV5(c).text) as { collection: Array<{ body: { text: string } }> }).collection[0]!.body.text;
  it('GraphQL variables get Insomnia\'s spelling, and are not lost when they are JSON only once filled in', () => {
    expect(JSON.parse(body(gql({ id: '{{petId}}', n: 2 }))).variables).toEqual({ id: '{{ _.petId }}', n: 2 });
    expect(body(gql('{ "n": {{count}} }'))).toContain('"variables":{ "n": {{ _.count }} }');
    expect(collectionToInsomniaV5(gql('{ "n": {{count}} }')).notes.join()).toMatch(/JSON only after/);
    expect(JSON.parse(body(gql(''))).variables).toEqual({});
  });
  it('and come back on import as they were', () => {
    const back = (variables: unknown) => (parseInsomnia(collectionToInsomniaV5(gql(variables)).text).collections[0]!.items[0] as unknown as { request: { variables: unknown; query: string } }).request;
    expect(back({ id: '{{petId}}', n: 2 })).toMatchObject({ query: 'query($id: ID){ x(id: $id) }', variables: { id: '{{petId}}', n: 2 } });
    expect(back('{ "n": {{count}} }')).toMatchObject({ query: 'query($id: ID){ x(id: $id) }', variables: '{ "n": {{count}} }' });
  });
  it('two groups with an environment of the same name keep both', () => {
    const v4 = JSON.parse(collectionToInsomniaV4(collection({}), ACME).text) as { resources: Array<{ _id: string; _type: string; name: string }> };
    const envs = v4.resources.filter((r) => r._type === 'environment');
    expect(new Set(envs.map((e) => e._id)).size).toBe(4);
    expect(envs.map((e) => e.name)).toEqual(['Base Environment', 'Acme ▸ Staging', 'Globex ▸ Staging', 'Local']);
  });
});

describe('OpenCollection export', () => {
  it('no file overwrites another: environments of one name, a request called folder, a folder called environments', () => {
    const { files } = collectionToOpenCollection(collection({ items: [http('1', 'OpenCollection', {}), { kind: 'folder', id: 'f', name: 'Environments', items: [http('2', 'Folder', {})] } as never] }), ACME);
    const paths = files.map((f) => f.path);
    expect(new Set(paths).size).toBe(paths.length);
    expect(paths).toEqual(['opencollection.yml', 'opencollection-2.yml', 'environments-2/folder.yml', 'environments-2/folder-2.yml', 'environments/acme-staging.yml', 'environments/globex-staging.yml', 'environments/local.yml']);
  });
});

describe('GraphQL mock', () => {
  let server: Awaited<ReturnType<typeof startGraphQLMockServer>> | undefined;
  afterAll(() => server?.close());
  const ask = (path: string, o: { method?: string; host?: string; body?: string } = {}) =>
    new Promise<{ status: number; text: string }>((ok, fail) => {
      const r = request({ host: '127.0.0.1', port: server!.port, path, method: o.method ?? 'GET', headers: { ...(o.host ? { host: o.host } : {}), 'content-type': 'application/json' } }, (res) => {
        let text = '';
        res.on('data', (d) => (text += d)).on('end', () => ok({ status: res.statusCode!, text }));
      });
      r.on('error', fail);
      r.end(o.body);
    });
  it('answers to localhost only, and says what is wrong with a request instead of failing', async () => {
    server = await startGraphQLMockServer(schemaFromSdl('type Query { name: String }'));
    expect((await ask('/graphql?query=%7Bname%7D')).status).toBe(200);
    expect((await ask('/graphql?query=%7Bname%7D', { host: 'evil.example' })).status).toBe(421);
    expect((await ask('/graphql?query=%7Bname%7D&variables=%7Bx')).status).toBe(400);
    for (const body of ['null', '[]', '"x"', '{"query":5}']) expect((await ask('/graphql', { method: 'POST', body })).status, body).toBe(400);
  });
});

describe('SAZ (Fiddler)', () => {
  const session = async (response: Buffer | string) =>
    exchangesFromSaz(
      await writeZipAsync([
        { name: 'raw/1_c.txt', data: Buffer.from('GET https://a.test/ HTTP/1.1\r\nHost: a.test\r\n\r\n') },
        { name: 'raw/1_s.txt', data: Buffer.isBuffer(response) ? response : Buffer.from(response) },
      ]),
    )[0]!;
  const head = (...h: string[]) => Buffer.from(`HTTP/1.1 200 OK\r\n${h.join('\r\n')}\r\n\r\n`);
  const chunk = (b: Buffer) => Buffer.concat([Buffer.from(`${b.length.toString(16)}\r\n`), b, Buffer.from('\r\n')]);
  const text = '{"name":"Zoë","n":1}';
  it('opens compressed and chunked bodies', async () => {
    const zipped = gzipSync(text);
    const chunked = Buffer.concat([chunk(zipped.subarray(0, 10)), chunk(zipped.subarray(10)), Buffer.from('0\r\n\r\n')]);
    const e = await session(Buffer.concat([head('Content-Type: application/json', 'Content-Encoding: gzip', 'Transfer-Encoding: chunked'), chunked]));
    expect(e.responseBody).toBe(text);
    expect(e.responseBodyBytes).toBe(zipped.length);
    expect((await session(Buffer.concat([head('Content-Encoding: br'), brotliCompressSync(text)]))).responseBody).toBe(text);
  });
  it('takes a body that is text already as it is, whatever its headers say', async () => {
    const e = await session(Buffer.concat([head('Content-Encoding: gzip', 'Transfer-Encoding: chunked'), Buffer.from(text)]));
    expect(e.responseBody).toBe(text);
  });
  it('keeps every Set-Cookie, shows an image, and makes no text of other bytes', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 0xff]);
    const image = await session(Buffer.concat([head('Content-Type: image/png', 'Set-Cookie: a=1', 'Set-Cookie: b=2'), png]));
    expect(image.responseHeaders!['set-cookie']).toBe('a=1, b=2');
    expect(image.responseBodyBase64).toBe(png.toString('base64'));
    expect(image.responseBody).toBeUndefined();
    const bin = await session(Buffer.concat([head('Content-Type: application/zip'), png]));
    expect(bin.responseBody).toBeUndefined();
    expect(bin.responseBodyBytes).toBe(png.length);
  });
});
