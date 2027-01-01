import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { layoutJsonWithComments, withoutJsonComments } from '../../packages/shared/src/index.js';
import { securityLint } from '../../packages/core/src/eval/security.js';
import { executeHttp } from '../../packages/core/src/index.js';
import { prettyJsonTemplate } from '../../apps/desktop/src/lib/pretty.js';

const BODY = `{
  // the customer, as in the CRM
  "id": 1234567890123456789, /* long */
  "url": "https://x.test/a//b /* not a comment */",
  "note": "say \\"hi\\" // here",
  "tags": ["a", "b", /* "c" */],
  // "discount": 10
}`;

describe('comments in a JSON body', () => {
  it('are taken out, with the commas they leave; texts and long numbers stay', () => {
    const sent = withoutJsonComments(BODY);
    expect(sent).toContain('"id": 1234567890123456789,\n  "url": "https://x.test/a//b /* not a comment */",\n  "note": "say \\"hi\\" // here",\n');
    expect(sent).not.toMatch(/customer|long|discount/);
    expect(JSON.parse(sent).tags).toEqual(['a', 'b']);
  });
  it('every other text stays as it is', () => {
    for (const t of ['{"a": "//x"}', '{"a":1,}', '{ "a": /* open', '{"a": nope} // x', 'a // b', '', '// only', '{"a":"/*"}  ']) expect(withoutJsonComments(t)).toBe(t);
  });
  it('{{variables}} outside texts count as values', () => {
    expect(withoutJsonComments('{"n": {{count}}, // how many\n"u": "{{base}}//x"}')).toBe('{"n": {{count}},\n"u": "{{base}}//x"}');
  });
  it('a large body is read in one pass', () => {
    const big = `[${'{"a":"x//y"}, // c\n'.repeat(60_000)}1]`;
    const t = performance.now();
    expect(JSON.parse(withoutJsonComments(big))).toHaveLength(60_001);
    expect(withoutJsonComments('/*'.repeat(200_000))).toHaveLength(400_000);
    expect(performance.now() - t).toBeLessThan(5000);
  });
  it('Beautify keeps them, and doing it twice changes nothing', () => {
    const once = prettyJsonTemplate('{ // who\n"id":1, /* long */\n/* before */ "b":[1,2 // two\n], "e":{}, "l":[],\n// last\n"n":{{count}} }');
    expect(once).toBe(`{ // who\n  "id": 1, /* long */\n  /* before */ "b": [\n    1,\n    2 // two\n  ],\n  "e": {},\n  "l": [],\n  // last\n  "n": {{count}}\n}`);
    expect(prettyJsonTemplate(once)).toBe(once);
    expect(layoutJsonWithComments('{"a":1}')).toBeUndefined();
    expect(JSON.parse(withoutJsonComments(layoutJsonWithComments(BODY)!))).toEqual(JSON.parse(withoutJsonComments(BODY)));
  });
});

describe('a request with such a body', () => {
  let server: Server;
  let got = '';
  beforeAll(async () => {
    server = createServer((q, s) => {
      got = '';
      q.on('data', (c) => (got += c)).on('end', () => s.end('{}'));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  });
  afterAll(() => new Promise((r) => server.close(r)));
  it('sends JSON without the comments; a text body goes as it is', async () => {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    await executeHttp({ method: 'POST', url, body: { type: 'json', content: BODY } } as never);
    expect(JSON.parse(got)).toMatchObject({ tags: ['a', 'b'] });
    await executeHttp({ method: 'POST', url, body: { type: 'text', content: '{"a":1} // x' } } as never);
    expect(got).toBe('{"a":1} // x');
  });
});

it('a password in a body with comments is still found before it is committed', () => {
  const request = { method: 'POST', url: 'https://x.test', body: { type: 'json', content: '{ // login\n"password": "hunter2-hunter2" }' } };
  const found = securityLint({ schemaVersion: '1.0', id: 'c', name: 'C', version: 1, variables: [], items: [{ kind: 'http', id: 'r', name: 'R', request }] } as never);
  expect(found.map((f) => f.field)).toContain('password');
});
