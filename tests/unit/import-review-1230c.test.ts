import { Agent, createServer, get } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import { WorkspaceManager, ocFilesToBundle, parseInsomnia, parseOpenCollection, type SavedGraphQLRequest } from '../../packages/core/src/index.js';
import { parseHostsFile, redirectTarget, rewriteBody, rewritePath, writeCutResponse } from '../../packages/core/src/debugger/shaping.js';
import { importIntoWorkspace } from '../../packages/core/src/import/workspace-import.js';
import { convertScript } from '../../packages/core/src/scripts/convert/index.js';
import { tempDir } from '../helpers.js';

/* What the review of 2026-12-30 (evening) found in the Debugger's traffic shaping, the Insomnia and OpenCollection imports and the script converter. */

describe('the Debugger: redirect and rewrite', () => {
  it('a very long query is not cut, whether the rule matches or not', () => {
    const long = `/v1/x?q=${'a'.repeat(20_000)}END`;
    expect(rewritePath(long, { from: '/v1', to: '/v2' })).toBe(long.replace('/v1', '/v2'));
    expect(rewritePath(long, { from: '^/v1/', to: '/v2/', regex: true })).toBe(long.replace('/v1', '/v2'));
    expect(rewritePath(long, { from: '^/nothing$', to: '/', regex: true })).toBe(long);
    expect(rewritePath(long, { from: '/nothing/*', to: '/' })).toBe(long);
  });
  it('a port that is the old scheme’s own is kept with the new one', () => {
    expect(redirectTarget(new URL('http://a.test/x'), { host: 'b.test:80', scheme: 'https' }).href).toBe('https://b.test:80/x');
    expect(redirectTarget(new URL('https://a.test/x'), { host: 'b.test:443', scheme: 'http' }).href).toBe('http://b.test:443/x');
    expect(redirectTarget(new URL('http://a.test:3000/x'), { host: 'b.test', scheme: 'https' }).href).toBe('https://b.test/x');
    expect(redirectTarget(new URL('http://a.test:3000/x'), { scheme: 'https' }).href).toBe('https://a.test:3000/x');
  });
  it('a hosts file with many names is read at once', () => {
    const t0 = performance.now();
    expect(parseHostsFile(Array.from({ length: 100_000 }, (_, i) => `0.0.0.0 n${i}.test`).join('\n'))).toHaveLength(100_000);
    expect(performance.now() - t0).toBeLessThan(3000);
  });
  it('a replacement leaves a text that is not UTF-8 as it is around it', () => {
    const page = Buffer.from('<p>Grüße an Alice</p>', 'latin1');
    expect(rewriteBody(page, 'text/html; charset=iso-8859-1', undefined, [{ find: 'Alice', replace: 'Zoë' }])).toEqual(Buffer.from('<p>Grüße an Zoë</p>', 'latin1'));
    expect(rewriteBody(page, 'text/html', undefined, [{ find: 'Alice', replace: '李' }])).toBeUndefined();
    expect(rewriteBody(Buffer.from('Grüße \uFFFD Alice'), 'text/plain', undefined, [{ find: 'Alice', replace: '李' }])?.toString()).toBe('Grüße \uFFFD 李');
  });
  it('a response cut after no byte still has its head', async () => {
    const server = createServer((_, res) => writeCutResponse(res, 200, { 'content-length': '5', 'x-cut': 'yes' }, Buffer.from('hello'), 0));
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    const agent = new Agent();
    try {
      const head = await new Promise((ok, fail) => get({ port: (server.address() as AddressInfo).port, host: '127.0.0.1', agent }, (res) => (res.on('error', () => undefined).resume(), ok([res.statusCode, res.headers['x-cut']]))).on('error', fail));
      expect(head).toEqual([200, 'yes']);
    } finally {
      agent.destroy();
      server.close();
    }
  });
});

describe('Insomnia import', () => {
  const v4 = (resources: unknown[]) => parseInsomnia(JSON.stringify({ _type: 'export', __export_format: 4, resources }));
  it('an export of several workspaces brings the environments of each', () => {
    const doc = v4([
      { _id: 'w1', _type: 'workspace', name: 'Shop' },
      { _id: 'w2', _type: 'workspace', name: 'Bank' },
      { _id: 'e1', _type: 'environment', parentId: 'w1', name: 'Base', data: { a: '1' } },
      { _id: 's1', _type: 'environment', parentId: 'e1', name: 'Dev', data: {} },
      { _id: 'e2', _type: 'environment', parentId: 'w2', name: 'Base', data: { b: '2' } },
      { _id: 's2', _type: 'environment', parentId: 'e2', name: 'Dev', data: { c: '3' } },
      { _id: 's3', _type: 'environment', parentId: 'e2', name: 'Live', data: {} },
    ]);
    expect(doc.environments.map((e) => [e.name, e.variables.map((v) => v.key).join()])).toEqual([['Dev', 'a'], ['Bank: Dev', 'b,c'], ['Live', 'b']]);
    expect(new Set(doc.environments.map((e) => e.id)).size).toBe(3);
    // whichever comes first in the file
    const turned = v4([{ _id: 'w1', _type: 'workspace', name: 'Shop' }, { _id: 'w2', _type: 'workspace', name: 'Bank' }, { _id: 'e2', _type: 'environment', parentId: 'w2', name: 'Base', data: { b: '2' } }, { _id: 'e1', _type: 'environment', parentId: 'w1', name: 'Base', data: { a: '1' } }]);
    expect(turned.environments.map((e) => e.variables.map((v) => v.key).join())).toEqual(['b', 'a']);
  });
  it('what stands in a folder that is not in the file is imported at the top; what is in folders that hold each other is named', () => {
    const doc = v4([
      { _id: 'w', _type: 'workspace', name: 'Shop' },
      { _id: 'r1', _type: 'request', parentId: 'w', name: 'One', url: 'https://a.test' },
      { _id: 'r2', _type: 'request', parentId: 'gone', name: 'Two', url: 'https://a.test' },
      { _id: 'f1', _type: 'request_group', parentId: 'f2', name: 'F1' },
      { _id: 'f2', _type: 'request_group', parentId: 'f1', name: 'F2' },
      { _id: 'r3', _type: 'request', parentId: 'f2', name: 'Three', url: 'https://a.test' },
    ]);
    const items = doc.collections[0]!.items;
    expect(items.map((i) => i.name)).toEqual(['One', 'Two']);
    const said = doc.findings.map((f) => f.message).join('\n');
    expect(said).toMatch(/1 item of the export stands in a folder that is not in the file/);
    expect(said).toMatch(/1 request was not imported.*Three/);
    // a file without a workspace, whose only folder is its own parent, ended in a stack overflow
    expect(v4([{ _id: 'f', _type: 'request_group', parentId: 'f', name: 'F' }]).collections[0]!.items).toHaveLength(1);
  });
  it('templates in gRPC and WebSocket messages, and an empty GraphQL body', () => {
    const doc = v4([
      { _id: 'w', _type: 'workspace', name: 'Shop' },
      { _id: 'g', _type: 'grpc_request', parentId: 'w', name: 'G', url: 'x:1', body: { text: '{"id":"{{ _.petId }}"}' } },
      { _id: 's', _type: 'websocket_request', parentId: 'w', name: 'S', url: 'wss://x' },
      { _id: 'p', _type: 'websocket_payload', parentId: 's', value: 'hi {{ _.name }}' },
      { _id: 'q', _type: 'request', parentId: 'w', name: 'Q', url: 'https://a.test', body: { mimeType: 'application/graphql', text: 'null' } },
    ]);
    expect((doc.savedItems!.grpc![0]!.data as { message: string }).message).toBe('{"id":"{{petId}}"}');
    expect((doc.savedItems!.websocket![0]!.data as { message: string }).message).toBe('hi {{name}}');
    expect(doc.collections[0]!.items[0]).toMatchObject({ kind: 'graphql', request: { query: '' } });
  });
});

describe('OpenCollection import', () => {
  it('a file that is not YAML is named and does not stop the others; GraphQL variables with a template stay', () => {
    const bundle = ocFilesToBundle([
      { path: 'opencollection.yml', text: 'opencollection: 1.0.0\ninfo: { name: Shop }\n' },
      { path: 'good.yml', text: 'info: { name: 404 }\ngraphql: { url: "https://a.test", body: { query: "{ a }", variables: "{ \\"id\\": {{ petId }} }" } }\n' },
      { path: 'bad.yml', text: 'info: { name: "x\nhttp: [' },
      { path: 'environments/broken.yml', text: 'a: [' },
      { path: 'environments/dev.yml', text: 'name: 2024\nvariables: [{ name: a, value: "1" }]\n' },
    ]);
    const doc = parseOpenCollection(JSON.stringify(bundle));
    const [good] = doc.collections[0]!.items as SavedGraphQLRequest[];
    expect([good!.name, good!.request.variables]).toEqual(['404', '{ "id": {{petId}} }']);
    expect(doc.environments.map((e) => e.name)).toEqual(['2024']);
    expect(doc.findings.map((f) => f.message).join('\n')).toMatch(/2 files are not valid YAML and were not imported: bad\.yml, environments\/broken\.yml/);
  });
});

describe('an import into the workspace', () => {
  const tmp = tempDir('tp-import-review-');
  afterAll(() => tmp.cleanup());
  it('two environments of one name in the file are both kept', () => {
    const store = new WorkspaceManager(tmp.dir).create('W', `${tmp.dir}/w`);
    const sub = (id: string, v: string) => ({ _id: id, _type: 'environment', parentId: 'e', name: 'Dev', data: { v } });
    try {
      importIntoWorkspace(store, JSON.stringify({ _type: 'export', __export_format: 4, resources: [{ _id: 'w', _type: 'workspace', name: 'Shop' }, { _id: 'r', _type: 'request', parentId: 'w', name: 'R', url: 'https://a.test' }, { _id: 'e', _type: 'environment', parentId: 'w', name: 'Base', data: {} }, sub('a', 'first'), sub('b', 'second')] }));
      expect(store.listEnvironments().filter((e) => /^Dev( |$)/.test(e.name)).map((e) => [e.name, e.variables.find((v) => v.key === 'v')?.value]).sort((a, b) => String(a[1]).localeCompare(String(b[1])))).toEqual([['Dev', 'first'], ['Dev (imported)', 'second']]);
    } finally {
      store.close();
    }
  });
});

describe('the script converter', () => {
  it('puts no comment into a text of several lines', () => {
    const { code, findings } = convertScript('const a = 1;\n  const t = `one\n${pm.vault.get("k")} two`;', 'postman');
    if (findings.length) expect(code).toBe('const a = 1;\n  // TODO(import): pm.vault has no TestPion equivalent yet: rewrite this line\n  const t = `one\n${tp.vault.get("k")} two`;');
    const b = convertScript('const t = `one\n${bru.nothingLikeIt("k")} two`;', 'bruno');
    expect(b.code).toMatch(/^\/\/ TODO\(import\): [^\n]*bru\.nothingLikeIt[^\n]*\nconst t = `one\n\$\{/);
    expect(b.findings[0]!.line).toBe(2);
    expect(convertScript(b.code, 'bruno').code).toBe(b.code);
  });
  it('a script with a tp of its own is left alone, also with only the old assertions', () => {
    for (const code of ['const tp = 1;\ntests["a"] = tp === 1;', 'const tp = JSON.parse(responseBody);']) expect(convertScript(code, 'postman')).toMatchObject({ status: 'kept', code });
  });
});
