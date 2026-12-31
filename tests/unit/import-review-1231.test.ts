import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WorkspaceStore, fillWsReply, importBruno, type RunSummary, type SavedGraphQLRequest, type SavedHttpRequest } from '../../packages/core/src/index.js';
import { parseBruno } from '../../packages/core/src/import/bruno-import.js';
import { parseHoppscotch } from '../../packages/core/src/import/hoppscotch-import.js';
import { parseOpenCollection } from '../../packages/core/src/import/opencollection-import.js';
import { bodyFromMime } from '../../packages/core/src/import/import-helpers.js';
import { tagArgs } from '../../packages/core/src/import/insomnia-tags.js';
import { baselineRun } from '../../packages/core/src/runner/monitor-rag.js';

describe('Hoppscotch import', () => {
  const request = (body: unknown) =>
    (
      parseHoppscotch(JSON.stringify({ v: 10, name: 'c', folders: [], requests: [{ v: '10', name: 'r', method: 'POST', endpoint: 'https://x.test', params: [], headers: [], body }] })).collections[0]!
        .items[0] as SavedHttpRequest
    ).request.body;
  it('keeps the fields of a form, which the export holds as lines of text', () => {
    expect(request({ contentType: 'application/x-www-form-urlencoded', body: 'user: <<name>>\n# off: 1\n"a:b": "x # \\"y\\"\\nz"\nurl: https://a.test/?q=1\nalone\n\n' })).toEqual({
      type: 'form-urlencoded',
      fields: [
        { key: 'user', value: '{{name}}', enabled: true },
        { key: 'off', value: '1', enabled: false },
        { key: 'a:b', value: 'x # "y"\nz', enabled: true },
        { key: 'url', value: 'https://a.test/?q=1', enabled: true },
        { key: 'alone', value: '', enabled: true },
      ],
    });
  });
  it('a file field has no path to take over, and no [object Object]', () => {
    expect(request({ contentType: 'multipart/form-data', body: [{ key: 'f', value: [{}], isFile: true, active: true }] })).toMatchObject({ fields: [{ key: 'f', value: '', kind: 'file' }] });
  });
  it('an empty current value does not hide the initial one; two environments spelled alike keep their secrets apart', () => {
    const v = (key: string, initialValue: string, currentValue: string, secret = false) => ({ key, initialValue, currentValue, secret });
    const d = parseHoppscotch(
      JSON.stringify([
        { v: 2, id: '1', name: 'Dev', variables: [v('a', 'start', ''), v('s', 'one', '', true)] },
        { v: 2, id: '2', name: 'dev!', variables: [v('a', 'x', 'now'), v('s', 'two', '', true)] },
      ]),
    );
    expect(d.environments.map((e) => e.variables[0]!.value)).toEqual(['start', 'now']);
    expect(d.environments.map((e) => d.secretValues![e.id])).toEqual([{ s: 'one' }, { s: 'two' }]);
  });
});

describe('Bruno and OpenCollection import', () => {
  const bruno = (item: unknown) => JSON.stringify({ name: 'b', version: '1', items: [item], environments: [] });
  it('GraphQL variables that are JSON only once a variable is filled in are kept', () => {
    const vars = (variables: string) =>
      (
        importBruno(bruno({ type: 'graphql-request', name: 'g', seq: 1, request: { url: 'https://x.test', body: { mode: 'graphql', graphql: { query: '{ a }', variables } } } })).collection
          .items[0] as SavedGraphQLRequest
      ).request.variables;
    expect(vars('{ "n": {{ count }} }')).toBe('{ "n": {{count}} }');
    expect(vars('{ "n": "{{process.env.N}}" }')).toEqual({ n: '{{N}}' });
    expect(vars('')).toBeUndefined();
  });
  it('all messages of a WebSocket request come over, and more than one of a gRPC request is reported', () => {
    const ws = parseBruno(
      bruno({
        type: 'ws-request',
        name: 'w',
        request: {
          url: 'ws://x',
          body: {
            mode: 'ws',
            ws: [
              { name: 'hi', content: '1' },
              { name: 'hi', content: '{{ b }}' },
            ],
          },
        },
      }),
    );
    expect(ws.savedItems!.websocket![0]!.data).toMatchObject({
      message: '1',
      savedMessages: [
        { name: 'hi', message: '1' },
        { name: 'hi (2)', message: '{{b}}' },
      ],
    });
    const grpc = parseBruno(bruno({ type: 'grpc-request', name: 'g', request: { url: 'grpc://x', method: '/a.B/C', body: { mode: 'grpc', grpc: [{ content: '{}' }, { content: '{}' }] } } }));
    expect(grpc.findings.some((f) => /1 more was not imported/.test(f.message))).toBe(true);
    const oc = parseOpenCollection(
      "opencollection: 1.0.0\ninfo: { name: o }\nitems:\n  - info: { name: w, type: websocket }\n    websocket: { url: 'ws://x', message: [{ title: a, message: { type: text, data: '1' } }] }\n  - info: { name: v, type: websocket }\n    websocket: { url: 'ws://x', messages: [{ data: '1' }, { data: '2' }] }\n",
    );
    expect(oc.savedItems!.websocket![0]!.data).toMatchObject({ message: '1' });
    expect(oc.savedItems!.websocket![1]!.data).toMatchObject({
      message: '1',
      savedMessages: [
        { name: 'Message 1', message: '1' },
        { name: 'Message 2', message: '2' },
      ],
    });
  });
});

it('a form body that is only text becomes fields', () => {
  expect(bodyFromMime('application/x-www-form-urlencoded', 'a=1+2&b=%7Bx%7D&c=50%', undefined)).toMatchObject({
    fields: [
      { key: 'a', value: '1 2' },
      { key: 'b', value: '{x}' },
      { key: 'c', value: '50%' },
    ],
  });
  expect(bodyFromMime('application/x-www-form-urlencoded', 'a=1', [{ name: 'p', value: '2' }])).toMatchObject({ fields: [{ key: 'p', value: '2' }] });
});

it('an Insomnia tag reads a variable written without quotes', () => {
  expect(tagArgs("'md5', 'hex', _.secret")).toEqual(['md5', 'hex', '{{secret}}']);
  expect(tagArgs("_['api-key'], '_.quoted', 60")).toEqual(['{{api-key}}', '_.quoted', '60']);
});

it('a WebSocket mock answers JSON when the message holds quotes or line breaks', () => {
  const said = 'say "hi"\nC:\\x';
  expect(JSON.parse(fillWsReply('{"type":"echo","text":"{{message}}"}', said))).toEqual({ type: 'echo', text: said });
  expect(JSON.parse(fillWsReply('{"t":"a \\" b","v":"{{json.v}}","all":{{json}}}', JSON.stringify({ v: said })))).toEqual({ t: 'a " b', v: said, all: { v: said } });
  // text that is not JSON stays as it came
  expect(fillWsReply('you said "{{message}}"', said)).toBe(`you said "${said}"`);
  expect(fillWsReply('{{message}}', said)).toBe(said);
});

it('a monitor finds its last run also behind a hundred runs of others', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-baseline-'));
  const store = WorkspaceStore.create(join(dir, 'ws'), 'W');
  try {
    const add = (id: string, name: string, at: number) =>
      store.meta.addRun({ runId: id, name, startedAt: new Date(at).toISOString(), durationMs: 1, total: 1, passed: 1, failed: 0, skipped: 0, errors: 0 } as RunSummary, dir);
    add('mine', 'Monitor · 100%_night', 1000);
    for (let i = 0; i < 120; i++) add(`o${i}`, 'Monitor · health', 2000 + i);
    add('now', 'Monitor · 100%_night', 9000);
    expect(await baselineRun(store, { name: '100%_night', baseline: 'previous' }, 'now')).toBe('mine');
    expect(await baselineRun(store, { name: 'first', baseline: 'previous' }, 'now')).toBeUndefined();
  } finally {
    store.close?.();
    rmSync(dir, { recursive: true, force: true });
  }
});
