// Faults found by the review of 2026-12-30: cURL import, Bruno export, and JSON laid out for reading.
import { describe, expect, it } from 'vitest';
import { bruFilesToBrunoExport, collectionMarkdown, collectionToBru, exchangesFromHar, parseCurl, parseCurlArgs, type Collection } from '../../packages/core/src/index.js';
import { importAny } from '../helpers-import.js';
import { minifyJsonText, prettyJsonText } from '../../packages/shared/src/index.js';
import { prettyBody, prettyJsonBody, prettyJsonTemplate } from '../../apps/desktop/src/lib/pretty.js';

const LONG = '{"id":1234567890123456789,"price":1.50,"n":1e3,"list":[],"o":{"a":-0}}';

describe('JSON laid out for reading keeps its numbers', () => {
  it('as they were written, where JSON.parse would change them', () => {
    const laid = prettyJsonText(LONG);
    expect(laid).toBe('{\n  "id": 1234567890123456789,\n  "price": 1.50,\n  "n": 1e3,\n  "list": [],\n  "o": {\n    "a": -0\n  }\n}');
    expect(minifyJsonText(laid)).toBe(LONG);
    expect(prettyJsonText('{"a":[1,2.5,"x"]}')).toBe(JSON.stringify({ a: [1, 2.5, 'x'] }, null, 2));
    expect(() => prettyJsonText('{"a":1234567890123456789')).toThrow();
    expect(() => minifyJsonText('{a}')).toThrow();
  });
  it('in the response, and in the body of a request, also with variables in and outside texts', () => {
    expect(prettyBody(LONG, 'application/json')).toContain('1234567890123456789');
    expect(prettyJsonBody(JSON.parse(LONG), LONG)).toContain('1234567890123456789');
    // a preview that was cut is no JSON: the parsed value is shown
    expect(prettyJsonBody({ a: 1 }, '{"a":1,"b":1234567890123456789')).toBe('{\n  "a": 1\n}');
    expect(prettyJsonTemplate('{"id":1234567890123456789,"who":"{{user}}","age":{{age}}}')).toBe('{\n  "id": 1234567890123456789,\n  "who": "{{user}}",\n  "age": {{age}}\n}');
  });
  it('in the documentation of a collection', () => {
    const c = { schemaVersion: '1.0', id: 'c', name: 'C', version: 1, variables: [], updatedAt: '', items: [{ kind: 'http', id: 'r', name: 'R', request: { method: 'GET', url: 'https://a.example' }, examples: [{ id: 'e', name: 'E', status: 200, headers: [], body: LONG }] }] } as unknown as Collection;
    expect(collectionMarkdown(c)).toContain('1234567890123456789');
  });
});

describe('cURL import', () => {
  it('keeps the digits of a long number in a JSON body', () => {
    expect((parseCurl(`curl https://a.example -d '{"id":1234567890123456789}'`).body as { content: string }).content).toContain('1234567890123456789');
  });
  it('-G: a --data-urlencode value is one field, whatever it holds, and an encoded -d value is not encoded twice', () => {
    expect(parseCurl(`curl -G https://a.example/s --data-urlencode "q=a&b=c d" -d 'name=J%20D&x=1+2'`).params).toEqual([{ key: 'q', value: 'a&b=c d' }, { key: 'name', value: 'J D' }, { key: 'x', value: '1 2' }]);
  });
  it('-F: the type and file name of a part are not part of its value', () => {
    const { body } = parseCurl(`curl https://a.example -F 'meta={"a":1};type=application/json' -F 'pic=@"cat.png";filename=x.png;type=image/png' -F 'note=a;b' --form-string 'raw=@x;type=y'`);
    expect((body as { fields: unknown[] }).fields).toEqual([
      { key: 'meta', value: '{"a":1}', kind: 'text', contentType: 'application/json' },
      { key: 'pic', value: 'cat.png', kind: 'file', contentType: 'image/png' },
      { key: 'note', value: 'a;b', kind: 'text' },
      { key: 'raw', value: '@x;type=y', kind: 'text' },
    ]);
    expect(() => parseCurlArgs(['curl', 'https://a.example', '-F', 'novalue'])).toThrow(/-F is name=value/);
  });
  it('a line break inside a quoted value stays, one between options does not count', () => {
    const { body, headers } = parseCurl("curl https://a.example \\\n  -H 'Content-Type: text/plain' \\\r\n  --data-raw 'one^\ntwo`\nthree\\\nfour'");
    expect((body as { content: string }).content).toBe('one^\ntwo`\nthree\\\nfour');
    expect(headers).toEqual([{ key: 'Content-Type', value: 'text/plain' }]);
    expect((parseCurl('curl https://a.example -H "Content-Type: text/plain" -d "one\\\ntwo"').body as { content: string }).content).toBe('onetwo');
  });
  it('several --json are one document; a time limit that is no number is left out', () => {
    const r = parseCurl(`curl https://a.example --json '{"a":1,' --json '"b":2}' -m soon`);
    expect(JSON.parse((r.body as { content: string }).content)).toEqual({ a: 1, b: 2 });
    expect(r.settings).toBeUndefined();
  });
});

describe('Bruno export', () => {
  const http = (id: string, name: string, request: Record<string, unknown>) => ({ kind: 'http', id, name, request: { method: 'POST', url: 'https://a.example', ...request } });
  const collection = {
    schemaVersion: '1.0', id: 'c', name: 'Shop', version: 1, variables: [], updatedAt: '',
    headers: [{ key: 'X-Team', value: 'blue' }],
    items: [
      { kind: 'folder', id: 'f', name: 'Orders', description: 'What was bought.', headers: [{ key: 'X-Folder', value: '1' }], items: [http('fo', 'Folder', {})] },
      http('a', 'Collection', { body: { type: 'binary', filePath: 'files/cat.png', contentType: 'image/png' } }),
      http('b', 'Signed', { auth: { type: 'hawk', id: 'x', key: 'y' }, params: [{ key: 'q', value: 'a&b#c {{x}}' }] }),
    ],
  } as unknown as Collection;
  const env = (id: string, group: string) => ({ id, name: 'Dev', group, variables: [{ key: 'where', value: group }] });

  it('keeps the headers of the collection and of folders, a folder’s text, a file body, and every environment', async () => {
    const notes: string[] = [];
    const files = collectionToBru(collection, [env('1', 'EU'), env('2', 'US')] as never, notes);
    const paths = files.map((f) => f.path);
    expect(new Set(paths.map((p) => p.toLowerCase())).size).toBe(paths.length); // a request called "Collection" or "Folder" replaces nothing
    expect(paths.filter((p) => p.startsWith('environments/'))).toHaveLength(2);
    const text = (path: string) => files.find((f) => f.path === path)!.text;
    expect(text('collection.bru')).toMatch(/headers \{\n {2}X-Team: blue\n\}/);
    expect(text('Orders/folder.bru')).toMatch(/X-Folder: 1[\s\S]*docs \{\n {2}What was bought\./);
    expect(files.map((f) => f.text).join('\n')).toContain('file: @file(files/cat.png) @contentType(image/png)');
    expect(text('Signed.bru')).toContain('url: https://a.example?q=a%26b%23c {{x}}');
    expect(notes).toEqual(['"Signed": Bruno has no hawk authorization, so it is exported without one']);
    // and back
    const back = importAny(JSON.stringify(bruFilesToBrunoExport(files))) as unknown as { collections?: Collection[]; collection?: Collection };
    const c = back.collection ?? back.collections![0]!;
    expect(c.headers).toMatchObject([{ key: 'X-Team', value: 'blue' }]);
    expect(JSON.stringify(c.items)).toContain('"type":"binary","filePath":"files/cat.png","contentType":"image/png"');
  });
});

describe('opening a HAR file of another tool', () => {
  const open = (request: object, response: object) => exchangesFromHar({ log: { entries: [{ startedDateTime: '2026-12-30T10:00:00Z', time: 5, request: { method: 'POST', url: 'https://a.example/x', headers: [], ...request }, response: { status: 200, headers: [], ...response } }] } })[0]!;
  it('keeps every value of a header that is there more than once', () => {
    const e = open({ headers: [{ name: 'Cookie', value: 'a=1' }, { name: 'cookie', value: 'b=2' }] }, { headers: [{ name: 'Set-Cookie', value: 'a=1; Path=/' }, { name: 'set-cookie', value: 'b=2; HttpOnly' }] });
    expect(e.responseHeaders!['set-cookie']).toBe('a=1; Path=/, b=2; HttpOnly');
    expect(e.requestHeaders.cookie).toBe('a=1; b=2');
  });
  it('reads a text body that is written as base64, and a form that is written as fields', () => {
    const body = '{"name":"Zoë"}';
    const e = open({ postData: { mimeType: 'application/x-www-form-urlencoded', params: [{ name: 'q', value: 'a&b' }, { name: 'n', value: '1' }] } }, { content: { size: 15, mimeType: 'application/json; charset=utf-8', encoding: 'base64', text: Buffer.from(body).toString('base64') } });
    expect(e.responseBody).toBe(body);
    expect(e.requestBody).toBe('q=a%26b&n=1');
    // bytes that are no text stay out
    expect(open({}, { content: { size: 3, mimeType: 'application/octet-stream', encoding: 'base64', text: 'AAEC' } }).responseBody).toBeUndefined();
    expect(open({}, { content: { size: 3, encoding: 'base64', text: 'AAEC' } }).responseBody).toBeUndefined();
  });
});
