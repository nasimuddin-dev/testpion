import { describe, expect, it } from 'vitest';
import type { CollectionFolder, SavedHttpRequest } from '../../packages/core/src/index.js';
import { parseApidog } from '../../packages/core/src/import/apidog-import.js';
import { parseHttpie } from '../../packages/core/src/import/httpie-import.js';
import { parseThunder } from '../../packages/core/src/import/thunder-import.js';
import { parseYaak } from '../../packages/core/src/import/yaak-import.js';

describe('Yaak import', () => {
  const yaak = (resources: Record<string, unknown>) => parseYaak(JSON.stringify({ yaakVersion: '2026.1.0', yaakSchema: 4, resources }));
  const v = (name: string, value: string) => ({ name, value, enabled: true });
  it('keeps several workspaces apart: headers, auth, environments', () => {
    const d = yaak({
      workspaces: [
        { id: 'w1', name: 'One', headers: [v('X-Key', '1')], authenticationType: 'bearer', authentication: { token: 't1' } },
        { id: 'w2', name: 'Two', settingFollowRedirects: false, settingRequestTimeout: 500, settingValidateCertificates: false },
      ],
      environments: [
        { id: 'b1', workspaceId: 'w1', name: 'Global', base: true, variables: [v('host', 'one')] },
        { id: 'b2', workspaceId: 'w2', name: 'Global', base: true, variables: [v('host', 'two')] },
        { id: 's1', workspaceId: 'w1', name: 'Staging', variables: [] },
        { id: 's2', workspaceId: 'w2', name: 'Staging', variables: [] },
      ],
    });
    const c = d.collections[0]!;
    expect([c.headers, c.auth]).toEqual([undefined, undefined]);
    expect(c.items).toMatchObject([
      { name: 'One', headers: [{ key: 'X-Key' }], auth: { type: 'bearer', token: 't1' } },
      { name: 'Two', settings: { followRedirects: false, timeoutMs: 500, insecure: true } },
    ]);
    expect((c.items[1] as CollectionFolder).headers).toBeUndefined();
    expect(d.environments.map((e) => [e.name, e.variables[0]!.value])).toEqual([['One Staging', 'one'], ['Two Staging', 'two']]);
  });
  it('the variables of a folder are the folder\'s; what names a missing folder stays', () => {
    const d = yaak({
      workspaces: [{ id: 'w', name: 'W' }],
      folders: [{ id: 'f', workspaceId: 'w', name: 'F' }, { id: 'g', workspaceId: 'w', folderId: 'gone', name: 'G' }],
      environments: [{ id: 'e', workspaceId: 'w', name: 'Folder Environment', parentModel: 'folder', parentId: 'f', variables: [v('a', '1')] }],
      httpRequests: [{ id: 'r', workspaceId: 'w', folderId: 'gone', name: 'R', url: 'https://x.test' }, { id: 's', workspaceId: 'w', folderId: 'g', name: 'S', url: 'https://x.test' }],
      websocketRequests: [{ id: 'ws', name: 'Chat', url: 'wss://x.test/:room', urlParameters: [v(':room', 'a b'), v('q', '${[ who ]}')], authenticationType: 'bearer', authentication: {} }],
    });
    expect(d.environments).toEqual([]);
    expect(d.collections[0]!.items).toMatchObject([{ name: 'F', variables: [{ key: 'a', value: '1' }] }, { name: 'G', items: [{ name: 'S' }] }, { name: 'R' }]);
    expect(d.savedItems!.websocket![0]!.data).toMatchObject({ url: 'wss://x.test/a%20b?q={{who}}' });
    expect(d.findings.map((f) => f.code).sort()).toEqual(['AUTH_CHANGED', 'NOT_IMPORTED']);
  });
});

describe('Thunder Client import', () => {
  const thunder = (r: Record<string, unknown>, folders: unknown[] = []) => parseThunder(JSON.stringify({ clientName: 'Thunder Client', collectionName: 'c', folders, requests: [{ _id: 'r', name: 'r', url: 'https://x.test', method: 'GET', ...r }] }));
  const t = (custom: string, action: string, value = '', type = 'json-query') => ({ type, custom, action, value });
  it('reads a list at the top, names with a dash, and "is JSON"', () => {
    const r = thunder({ tests: [t('json[0].id', 'equal', '7'), t('json.user-id', 'equal', 'a'), t('json[0].user-id', 'contains', 'b'), t('', 'isJson', '', 'res-body')], postReq: { setEnvVar: [{ key: 'k', value: 'json[0].x-y.z' }] } }).collections[0]!.items[0] as SavedHttpRequest;
    expect(r.assertions!.map((a) => a.path)).toEqual(['$[0].id', "$['user-id']"]);
    const run = (body: unknown) => {
      const out: unknown[] = [];
      const expectation = (v: unknown) => ({ to: { include: (x: string) => void out.push(String(v).includes(x)), satisfy: (f: (v: unknown) => boolean) => void out.push(f(v)) } });
      const tp = { test: (_n: string, f: () => void) => f(), expect: expectation, environment: { set: (_k: string, v: unknown) => void out.push(v) }, response: { json: () => body, text: () => JSON.stringify(body) } };
      new Function('tp', r.testScript!)(tp);
      return out;
    };
    expect(run([{ 'user-id': 'abc', 'x-y': { z: 5 } }])).toEqual([5, true, true]);
    expect(run([])).toEqual([undefined, false, true]);
  });
  it('a folder whose own folder is missing keeps its requests', () => {
    expect(thunder({ containerId: 'f' }, [{ _id: 'f', name: 'F', containerId: 'gone' }]).collections[0]!.items).toMatchObject([{ name: 'F', items: [{ name: 'r' }] }]);
  });
});

describe('HTTPie and Apidog import', () => {
  it('a query that is only in the address stays', () => {
    const url = (r: Record<string, unknown>) => ((parseHttpie(JSON.stringify({ meta: { format: 'httpie' }, entry: { name: 'c', requests: [{ name: 'r', ...r }] } })).collections[0]!.items[0] as SavedHttpRequest).request.url);
    expect(url({ url: 'https://x.test/a?b=1' })).toBe('https://x.test/a?b=1');
    expect(url({ url: 'https://x.test/a?b=1', queryParams: [{ name: 'b', value: '1' }] })).toBe('https://x.test/a');
  });
  it('a {{variable}} in a path stays one, and a list as an example is JSON', () => {
    const one = (path: string) => (parseApidog(JSON.stringify({ apidogProject: '1', apiCollection: [{ name: 'e', api: { path, method: 'get', parameters: { query: [{ name: 'ids', example: [1, 2] }] } } }] })).collections[0]!.items[0] as SavedHttpRequest).request;
    expect(one('/{{tenant}}/pets/{petId}').url).toBe('{{baseUrl}}/{{tenant}}/pets/:petId');
    expect(one('https://x.test/pets/{id}').url).toBe('https://x.test/pets/:id');
    expect(one('/a').params![0]!.value).toBe('[1,2]');
  });
});
