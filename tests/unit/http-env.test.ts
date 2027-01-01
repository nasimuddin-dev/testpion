import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { collectionToHttpFile, detectFormat, expandImportFiles, importDocument, importHttpFile, importIntoWorkspace, WorkspaceStore, type SavedGraphQLRequest, type SavedHttpRequest } from '../../packages/core/src/index.js';
import { httpFileVariables } from '../../packages/core/src/import/http-env.js';

const PUBLIC = { $shared: { version: 'v1', host: 'http://shared' }, dev: { host: 'http://localhost:8080', retries: 3, password: '' }, prod: { host: 'https://api.test', 'api-key': 'typed-in' } };
const PRIVATE = { dev: { password: 'p1', user: 'rex' }, staging: { host: 'https://staging.test' } };
const files = (...list: Array<[string, unknown]>) => list.map(([path, d]) => ({ path, data: typeof d === 'string' ? d : JSON.stringify(d) }));
const NAME = 'http-client.env.json';
const named = (text: string) => importDocument(text, { name: NAME }).document;
const made: string[] = [];
const open: WorkspaceStore[] = [];
const workspace = () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-http-env-'));
  made.push(dir);
  const store = WorkspaceStore.create(join(dir, 'ws'), 'W');
  open.push(store);
  return store;
};
afterEach(() => {
  for (const s of open.splice(0)) s.close();
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 3 });
});

describe('http-client.env.json', () => {
  it('is told from other JSON', () => {
    expect(named(JSON.stringify(PUBLIC)).environments).toHaveLength(2);
    // without the name of such a file it is any JSON: no environments out of an API's answer
    expect(detectFormat(JSON.stringify(PUBLIC))).toBe('unknown');
    expect(expandImportFiles(files(['answer.json', PUBLIC])).inputs).toEqual([]);
    for (const other of ['{}', '{"a":1}', '{"a":{}}', '{"a":{"b":{"c":1}}}', '{"name":"x","scripts":{"a":"b"}}', '[{"a":{"b":1}}]']) expect(() => named(other)).toThrow(/Unrecognised/);
  });

  it('reads both files of a folder as one: the private one wins, its values are secrets', () => {
    const r = expandImportFiles(files(['api/a.http', 'GET {{host}}/x'], ['api/http-client.private.env.json', PRIVATE], ['api/http-client.env.json', PUBLIC]));
    expect(r.skipped).toEqual([]);
    expect(r.inputs.map((i) => [i.name, i.fileCount])).toEqual([['http-client', 2], ['a', 1]]);
    const d = importDocument(r.inputs[0]!.text).document;
    expect(d.environments.map((e) => e.name)).toEqual(['dev', 'prod', 'staging']);
    expect(Object.fromEntries(d.environments[0]!.variables.map((v) => [v.key, v.secret ? 'SECRET' : v.value]))).toEqual({ version: 'v1', host: 'http://localhost:8080', retries: '3', password: 'SECRET', user: 'SECRET' });
    expect(d.environments[0]!.variables.find((v) => v.key === 'password')!.value).toBe('');
    expect(d.secretValues).toEqual({ dev: { password: 'p1', user: 'rex' }, prod: { 'api-key': 'typed-in' }, staging: { host: 'https://staging.test' } });
  });

  it('a private file on its own, a user file of Visual Studio, and a broken one', () => {
    expect(importDocument(JSON.stringify(PRIVATE), { name: 'http-client.private.env.json' }).document.secretValues!.dev).toEqual({ password: 'p1', user: 'rex' });
    const r = expandImportFiles(files(['http-client.env.json', { dev: { a: { provider: 'AspnetUserSecrets', secretName: 'x' }, list: [1], Security: { Auth: {} } } }], ['http-client.env.json.user', { dev: { b: 'mine' } }]));
    const d = importDocument(r.inputs[0]!.text).document;
    expect(d.environments[0]!.variables).toEqual([
      { key: 'a', value: '', secret: true, enabled: true },
      { key: 'list', value: '[1]', enabled: true },
      { key: 'b', value: '', secret: true, enabled: true },
    ]);
    expect(d.findings.map((f) => f.code).sort()).toEqual(['NOT_IMPORTED', 'VALUE_NEEDED']);
    expect(expandImportFiles(files(['http-client.env.json', '{ no']))).toMatchObject({ inputs: [], skipped: [{ path: 'http-client.env.json', why: expect.stringContaining('JSON') }] });
  });

  it('only $shared is one environment; names spelled alike stay apart; __proto__ is a name', () => {
    expect(named('{"$shared":{"a":"1"}}').environments).toMatchObject([{ name: 'Shared', variables: [{ key: 'a', value: '1' }] }]);
    const d = named('{"Dev":{"token":"1"},"dev!":{"token":"2"},"__proto__":{"x":"3"}}');
    expect(new Set(d.environments.map((e) => e.id)).size).toBe(3);
    expect(d.secretValues![d.environments[1]!.id]).toEqual({ token: '2' });
    expect(({} as { x?: string }).x).toBeUndefined();
  });

  it('a second import adds what is new, with its secret values', () => {
    const ws = workspace();
    importIntoWorkspace(ws, '{"dev":{"host":"a"}}', { name: NAME, update: true });
    const r = importIntoWorkspace(ws, '{"dev":{"host":"b","token":"t"}}', { name: NAME, update: true });
    expect(r.secretsToSet).toEqual(['dev › token']);
    const env = ws.listEnvironments().find((e) => e.name === 'dev')!;
    expect(env.variables).toMatchObject([{ key: 'host', value: 'a' }, { key: 'token', value: '', secret: true }]);
    const kept: Record<string, string> = {};
    const secrets = { writable: true, get: (k: string) => kept[k], set: async (k: string, v: string) => void (kept[k] = v), delete: async () => {}, list: () => Object.keys(kept) };
    importIntoWorkspace(ws, '{"dev":{"token":"other","apiKey":"k"}}', { name: NAME, update: true, secrets: secrets as never });
    expect(Object.values(kept)).toEqual(['k']);
  });
});

describe('.http files: comments and built-in variables', () => {
  const http = (text: string) => {
    const r = importHttpFile(text);
    return { request: (r.collection.items[0] as SavedHttpRequest).request, notes: r.notes, collection: r.collection };
  };
  it('reads how a request is sent', () => {
    const r = http('### a\n# @no-redirect\n// @no-cookie-jar\n# @no-auto-encoding\n# @timeout 1500 ms\n# @connection-timeout 2 m\n# @no-log\n# plain words\nGET https://x.test/\n\n### b\nGET https://x.test/b');
    expect(r.request.settings).toEqual({ followRedirects: false, disableCookieJar: true, encodeUrl: false, timeoutMs: 1500 });
    expect((r.collection.items[1] as SavedHttpRequest).request.settings).toBeUndefined();
    expect(r.notes).toEqual(['a: # @connection-timeout has no equivalent and was left out']);
    expect(http('# @timeout 2\nGET https://x.test').request.settings).toEqual({ timeoutMs: 2000 });
    expect(http('# @timeout soon\nGET https://x.test').notes[0]).toContain('not a time');
    const gql = importHttpFile('# @no-redirect\nGRAPHQL https://x.test/g\n\n{ a }').collection.items[0] as SavedGraphQLRequest;
    expect(gql.request.settings).toEqual({ followRedirects: false });
  });
  it('asks for what @prompt asks for, in this request only', () => {
    const r = http('# @prompt otp One-time code\n# @prompt page\nPOST https://x.test/{{page}}\nX-Otp: {{ otp }}\n\n{"otp": "{{otp}}"}\n\n###\nGET https://x.test/{{otp}}');
    expect(r.request.url).toBe('https://x.test/{{?page}}');
    expect(r.request.headers![0]!.value).toBe('{{?One-time code}}');
    expect(r.request.body).toMatchObject({ content: '{"otp": "{{?One-time code}}"}' });
    expect((r.collection.items[1] as SavedHttpRequest).request.url).toBe('https://x.test/{{otp}}');
  });
  it('translates built-in variables and names what it has not', () => {
    expect(httpFileVariables('{{$random.uuid}} {{ $guid }} {{$randomInt 1 10}} {{$random.integer(5, 6)}} {{$datetime iso8601}} {{$shared host}} {{$randomInt(1,10)}} {{host}}')).toEqual({
      text: '{{$guid}} {{$guid}} {{$randomInt(1,9)}} {{$randomInt(5,5)}} {{$isoTimestamp}} {{host}} {{$randomInt(1,10)}} {{host}}',
      unknown: [],
    });
    expect(http('GET https://x.test/{{$timestamp -1 d}}').notes[0]).toMatch(/\{\{\$timestamp -1 d\}\} has no TestPion variable/);
    const t = performance.now();
    httpFileVariables(`{{$a${' '.repeat(300_000)}`.repeat(2));
    expect(performance.now() - t).toBeLessThan(1000);
  });
  it('writes them back', () => {
    const src = http('### a\n# @no-redirect\n# @timeout 1500 ms\n# @prompt otp One-time code\nGET https://x.test/{{otp}}').collection;
    src.settings = { disableCookieJar: true, insecure: true };
    const out = collectionToHttpFile(src);
    expect(out.text).toContain('# @no-redirect\n# @no-cookie-jar\n# @timeout 1500 ms\n# @prompt one_time_code One-time code\nGET https://x.test/{{one_time_code}}\n');
    expect(out.notes).toEqual([expect.stringContaining('insecure')]);
    const again = http(out.text).request;
    expect(again.url).toBe('https://x.test/{{?One-time code}}');
    expect(again.settings).toEqual({ followRedirects: false, disableCookieJar: true, timeoutMs: 1500 });
  });
});
