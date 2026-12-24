import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { discoverFiles, docBlocks, docTests, loadTestsFromFile, normalizeTest, runTests, type TestCase, type TestResult } from '../../packages/core/src/index.js';
import { Backend } from '../../apps/desktop/backend/backend.js';
import { fakeServices, tempDir } from '../helpers.js';

const tmp = tempDir('tp-docs-');
let base = '';
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    res.writeHead(req.method === 'POST' ? 201 : req.url === '/orders/7' ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(req.method === 'POST' ? { id: 7, sent: JSON.parse(body) } : { id: 7, status: 'open' }));
  });
});
beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.close();
  tmp.cleanup();
});

const tests = (md: string): TestCase[] => docTests(docBlocks(md), undefined, normalizeTest);
const PAGE = (url: string) => `# Orders

\`\`\`http
@base = ${url}

# @name create
# @expect 201
# @expect $.sent.pet = Rex
# @extract orderId = $.id
POST {{base}}/orders
Content-Type: application/json

{ "pet": "Rex" }
\`\`\`

It answers:

\`\`\`http
HTTP/1.1 201 Created
\`\`\`

> 1. In a list and a quote:
>    \`\`\`http
>    # @expect $.status = open
>    GET {{base}}/orders/{{orderId}}
>    \`\`\`

~~~yaml test
name: The same by its answer
type: http
request: { method: GET, url: "{{base}}/orders/{{create.response.body.id}}" }
checks: [{ type: equals, path: $.id, expected: 7 }]
~~~

\`\`\`http no-run
DELETE {{base}}/everything
\`\`\`
`;

describe('the blocks of a Markdown page', () => {
  it('are the requests and the yaml tests, with their lines; answers and no-run blocks are text', () => {
    const b = docBlocks(PAGE('http://x'));
    expect(b.map((x) => [x.lang, x.line])).toEqual([
      ['http', 4],
      ['http', 24],
      ['yaml', 29],
    ]);
    expect(b[1]!.code).toBe('# @expect $.status = open\nGET {{base}}/orders/{{orderId}}');
  });
  it('a block waits for the block whose value it uses, not for the others', () => {
    const [create, read, same] = tests(PAGE('http://x'));
    expect(create!.dependsOn).toBeUndefined();
    expect(read!.dependsOn).toEqual([create!.id]);
    expect(same!.dependsOn).toEqual([create!.id]);
    const two = tests('```http\n# @name a\nGET http://x/1\n```\n```http\nGET http://x/2\n```\n```http\n# @after a\nGET http://x/2\n```');
    expect(two.map((t) => [t.name, t.dependsOn?.length ?? 0])).toEqual([
      ['a', 0],
      ['/2'.replace('/', 'GET /'), 0],
      ['GET /2 (2)', 1],
    ]);
  });
  it('expects: status by default, a list, a path, any check', () => {
    const [t] = tests('```http\n# @expect 200, 204\n# @expect $.id\n# @expect $.n = 3\n# @expect { type: latency, max: 500 }\nGET http://x\n```');
    expect(t!.assertions).toEqual([
      { type: 'status', expected: [200, 204] },
      { type: 'exists', path: '$.id' },
      { type: 'equals', path: '$.n', expected: 3 },
      { type: 'latency', max: 500 },
    ]);
    expect(tests('```http\nGET http://x\n```')[0]!.assertions).toEqual([{ type: 'status', expected: 'success' }]);
  });
  it('says what is wrong, and on which line', () => {
    expect(() => tests('text\n```http\nthis is not a request\n```')).toThrow(/no request line.*line 3/);
    expect(() => tests('```http\n# @expect maybe\nGET http://x\n```')).toThrow(/@expect maybe.*line 2/);
    expect(() => tests('```http\nGET http://x\n###\nGET http://y\n```')).toThrow(/One request per block/);
    expect(() => tests('```http\n# @after b\nGET http://x\n```')).toThrow(/@after b/);
  });
  it('a block of @variables only is no step, and its values hold for the page', () => {
    const t = tests('```http\n@host = http://x\n```\n```http\nGET {{host}}/a\n```');
    expect(t).toHaveLength(1);
    expect(t[0]!.variables).toMatchObject({ host: 'http://x' });
  });
});

describe('a page as a test file', () => {
  it('runs in order of what each block needs, and its checks count', async () => {
    const file = join(tmp.dir, 'guide.md');
    writeFileSync(file, PAGE(base));
    const results: TestResult[] = [];
    const svc = fakeServices({});
    const s = await runTests({ tests: loadTestsFromFile(file), services: svc, onEvent: (e) => e.type === 'test-end' && results.push(e.result) } as never);
    expect(results.map((r) => [r.name, r.status, r.error?.message])).toEqual(results.map((r) => [r.name, 'passed', undefined]));
    expect(s).toMatchObject({ total: 3, passed: 3 });
  });
  it('a folder gives no pages; a pattern that names them does', async () => {
    mkdirSync(join(tmp.dir, 'd'), { recursive: true });
    writeFileSync(join(tmp.dir, 'd', 'a.md'), '');
    writeFileSync(join(tmp.dir, 'd', 'b.yaml'), '');
    const list = async (p: string) => {
      const out: string[] = [];
      for await (const f of discoverFiles(p, tmp.dir)) out.push(f.split(/[\\/]/).pop()!);
      return out;
    };
    expect(await list('d')).toEqual(['b.yaml']);
    expect(await list('d/*.md')).toEqual(['a.md']);
    expect(await list('d/a.md')).toEqual(['a.md']);
  });
});

describe('running blocks in the app', () => {
  const appDir = join(tmp.dir, 'app');
  mkdirSync(appDir);
  const be = new Backend({ appDir, emit: () => undefined, noMonitors: true });
  afterAll(() => be.dispose());
  type Run = { results: Array<{ id: string; name: string; status: string; httpStatus?: number; body?: string }> };
  const run = (step?: string) => be.handlers['docs.run']!({ markdown: PAGE(base), step } as never) as Promise<Run>;

  it('lists the blocks; a page with a mistake says it instead', async () => {
    const r = (await be.handlers['docs.blocks']!({ markdown: PAGE(base) } as never)) as { blocks: Array<{ id?: string; line: number }> };
    expect(r.blocks.map((b) => [b.line, !!b.id])).toEqual([
      [4, true],
      [24, true],
      [29, true],
    ]);
    expect(await be.handlers['docs.blocks']!({ markdown: '```http\nnope\n```' } as never)).toMatchObject({ blocks: [], error: expect.stringContaining('no request line') });
  });
  it('a block runs the one it needs first, once; then it uses what that one gave', async () => {
    const { blocks } = (await be.handlers['docs.blocks']!({ markdown: PAGE(base) } as never)) as { blocks: Array<{ id: string }> };
    const first = await run(blocks[1]!.id);
    expect(first.results.map((r) => [r.name, r.status, r.httpStatus])).toEqual([
      ['create', 'passed', 201],
      ['GET /orders/{{orderId}}', 'passed', 200],
    ]);
    expect(JSON.parse(first.results[1]!.body!)).toEqual({ id: 7, status: 'open' });
    const again = await run(blocks[2]!.id);
    expect(again.results.map((r) => [r.name, r.status])).toEqual([['The same by its answer', 'passed']]);
    expect((await run()).results).toHaveLength(3);
  });
});
