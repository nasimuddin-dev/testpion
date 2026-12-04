import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fakeServices } from '../helpers.js';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractProblem, extractProblems, extractValue, lintTestFile, normalizeTest, runChecks, runTests, selectAll, xmlProblem, type ExtractSource } from '../../packages/core/src/index.js';

const HTML = '<html><body><h1 class="title"> Welcome </h1><form><input name="csrf" value="tok-1"><input name="csrf" value="tok-2"></form><a href="/next?orderId=77&x=1">Next</a><a href="/last?orderId=78">Last</a></body></html>';
const XML = '<?xml version="1.0"?><orders xmlns:p="urn:pay"><order id="1" status="paid"><price>12.50</price><p:ref>R-1</p:ref></order><order id="2" status="open"><price>8</price></order></orders>';
const JSON_BODY = { items: [{ name: 'Rex', price: 12 }, { name: 'Tom', price: 30 }], total: 2 };
const src = (text: string, more: Partial<ExtractSource> = {}): ExtractSource => {
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* text */
  }
  return { status: 201, headers: [['Location', '/orders/77'], ['Set-Cookie', 'sid=abc; Path=/'], ['X-Trace', 't-1'], ['x-trace', 't-2']], body, text, cookies: { sid: 'abc' }, url: 'http://shop.test/pay?step=3', ...more };
};

describe('extractors', () => {
  it('a text is a JSONPath as before; $status and $text', () => {
    const s = src(JSON.stringify(JSON_BODY));
    expect(extractValue('$.items[1].name', s)).toBe('Tom');
    expect(extractValue('total', s)).toBe(2);
    expect(extractValue('$status', s)).toBe(201);
    expect(extractValue('$text', s)).toBe(JSON.stringify(JSON_BODY));
    expect(extractValue('$.none', s)).toBeUndefined();
  });

  it('regular expression: the first group, a numbered or named one, the match asked for, all, a default', () => {
    const s = src(HTML);
    expect(extractValue({ regex: 'name="csrf" value="([^"]+)"' }, s)).toBe('tok-1');
    expect(extractValue({ regex: 'name="csrf" value="([^"]+)"', match: 2 }, s)).toBe('tok-2');
    expect(extractValue({ regex: 'name="csrf" value="([^"]+)"', match: 'all' }, s)).toEqual(['tok-1', 'tok-2']);
    expect(extractValue({ regex: 'name="(\\w+)" value="(?<v>[^"]+)"', group: 'v' }, s)).toBe('tok-1');
    expect(extractValue({ regex: 'name="(\\w+)" value="([^"]+)"', group: 2 }, s)).toBe('tok-1');
    expect(extractValue({ regex: 'Welcome' }, s)).toBe('Welcome');
    expect(extractValue({ regex: 'nothing(\\d)' }, s)).toBeUndefined();
    expect(extractValue({ regex: 'nothing(\\d)', default: 'none' }, s)).toBe('none');
    expect(extractValue({ regex: 'name="csrf" value="([^"]+)"', match: 'random' }, s, () => 0.99)).toBe('tok-2');
    expect(extractValue({ regex: 'name="csrf" value="([^"]+)"', match: 3, default: '' }, s)).toBe('');
  });

  it('between two boundaries; an empty right boundary reads to the end', () => {
    const s = src(HTML);
    expect(extractValue({ between: ['orderId=', '&'] }, s)).toBe('77');
    expect(extractValue({ between: ['orderId=', '"'], match: 'all' }, s)).toEqual(['77&x=1', '78']);
    expect(extractValue({ between: ['step=', ''], from: 'url' }, s)).toBe('3');
    expect(extractValue({ between: ['nothing', '!'] }, s)).toBeUndefined();
  });

  it('CSS selector: the text, or an attribute', () => {
    const s = src(HTML);
    expect(extractValue({ css: 'h1.title' }, s)).toBe('Welcome');
    expect(extractValue({ css: 'a', attr: 'href', match: 2 }, s)).toBe('/last?orderId=78');
    expect(extractValue({ css: 'input[name=csrf]', attr: 'value', match: 'all' }, s)).toEqual(['tok-1', 'tok-2']);
    expect(extractValue({ css: 'h2' }, s)).toBeUndefined();
  });

  it('XPath: a node\'s text, an attribute, a number, a namespace', () => {
    const s = src(XML);
    expect(extractValue({ xpath: '//order[1]/price' }, s)).toBe('12.50');
    expect(extractValue({ xpath: '//order/@status', match: 'all' }, s)).toEqual(['paid', 'open']);
    expect(extractValue({ xpath: 'count(//order)' }, s)).toBe(2);
    expect(extractValue({ xpath: 'string(//order[@id="2"]/@status)' }, s)).toBe('open');
    expect(extractValue({ xpath: '//p:ref', namespaces: { p: 'urn:pay' } }, s)).toBe('R-1');
    expect(extractValue({ xpath: '//none' }, s)).toBeUndefined();
    expect(extractValue({ xpath: '//order[' }, s)).toBeUndefined();
    expect(extractValue({ xpath: '//order[', default: 0 }, s)).toBe(0);
  });

  it('JMESPath: one answer, or each match', () => {
    const s = src(JSON.stringify(JSON_BODY));
    expect(extractValue({ jmespath: 'items[0].name' }, s)).toBe('Rex');
    expect(extractValue({ jmespath: 'items[?price > `20`].name' }, s)).toEqual(['Tom']);
    expect(extractValue({ jmespath: 'items[].name', match: 2 }, s)).toBe('Tom');
    expect(extractValue({ jmespath: 'length(items)' }, s)).toBe(2);
    expect(extractValue({ jmespath: 'nope' }, s)).toBeUndefined();
    expect(extractValue({ jsonpath: '$.items[*].price', match: 'all' }, s)).toEqual([12, 30]);
  });

  it('from a header, a cookie, the status, the URL, all headers', () => {
    const s = src('{}');
    expect(extractValue({ header: 'location' }, s)).toBe('/orders/77');
    expect(extractValue({ header: 'Location', regex: '(\\d+)$' }, s)).toBe('77');
    expect(extractValue({ header: 'x-trace', regex: 't-\\d', match: 'all' }, s)).toEqual(['t-1', 't-2']);
    expect(extractValue({ header: 'x-none' }, s)).toBeUndefined();
    expect(extractValue({ header: 'x-none', default: '-' }, s)).toBe('-');
    expect(extractValue({ cookie: 'sid' }, s)).toBe('abc');
    expect(extractValue({ cookie: 'other', default: 'none' }, s)).toBe('none');
    expect(extractValue({ from: 'status' }, s)).toBe(201);
    expect(extractValue({ from: 'status', regex: '^2' }, s)).toBe('2');
    expect(extractValue({ from: 'url', regex: 'step=(\\d+)' }, s)).toBe('3');
    expect(extractValue({ from: 'headers', regex: 'sid=([^;]+)' }, s)).toBe('abc');
    // a header that holds JSON can be read into
    expect(extractValue({ header: 'X-Info', jsonpath: '$.id' }, src('{}', { headers: [['X-Info', '{"id":9}']] }))).toBe(9);
  });

  it('a map saved as text by an editor of texts is read as the map', () => {
    expect(extractValue('{"regex":"value=\\"([^\\"]+)\\""}', src(HTML))).toBe('tok-1');
    expect(extractProblem('x', '{"regex":"("}')).toMatch(/not a regular expression/);
  });

  it('a wrong one says what it takes', () => {
    expect(extractProblem('t', '$.a')).toBeUndefined();
    expect(extractProblem('t', { regex: 'a(b)', match: 'all', default: [] })).toBeUndefined();
    expect(extractProblem('t', '')).toMatch(/is empty/);
    expect(extractProblem('t', 5)).toMatch(/a JSONPath .* or a map/);
    expect(extractProblem('t', { rexeg: 'a' })).toMatch(/not rexeg/);
    expect(extractProblem('t', { regex: 'a', css: 'b' })).toMatch(/one of regex, css/);
    expect(extractProblem('t', { match: 2 })).toMatch(/neither how .* nor from where/);
    expect(extractProblem('t', { regex: '(' })).toMatch(/not a regular expression/);
    expect(extractProblem('t', { regex: '(a+)+$' })).toMatch(/refused/);
    expect(extractProblem('t', { jmespath: 'items[' })).toMatch(/not a JMESPath/);
    expect(extractProblem('t', { between: ['a'] })).toMatch(/two texts around/);
    expect(extractProblem('t', { css: 'a', group: 1 })).toMatch(/group goes with regex/);
    expect(extractProblem('t', { regex: 'a', attr: 'href' })).toMatch(/attr goes with css/);
    expect(extractProblem('t', { regex: 'a', match: 0 })).toMatch(/match is 1, 2/);
    expect(extractProblem('t', { regex: 'a', from: 'footer' })).toMatch(/from is body, headers, status, url/);
    expect(extractProblem('t', { header: 'a', cookie: 'b' })).toMatch(/reads one place/);
    expect(extractProblems('token')).toEqual([expect.stringMatching(/is a map of variable/)]);
    expect(extractProblems({ a: '$.a', b: { regex: '(' } })).toHaveLength(1);
    expect(() => normalizeTest({ name: 'Log in', url: 'http://x/login', extract: { t: { regex: '(' } } }, 'shop.yaml')).toThrow(/extract\.t: not a regular expression.*in shop.yaml \(Log in\)/);
  });

  it('XML: well-formed or why not', () => {
    expect(xmlProblem(XML)).toBeUndefined();
    expect(xmlProblem('<a><b></a>')).toMatch(/not well-formed XML: .* \(line 1\)/);
    expect(xmlProblem('  ')).toMatch(/empty/);
    expect(selectAll({ xpath: '//price' }, XML, XML)).toEqual(['12.50', '8']);
  });
});

describe('checks to match', () => {
  const ctx = (text: string) => ({ testType: 'http' as const, status: 200, headers: [], body: src(text).body, text });
  const run = async (cfg: Record<string, unknown>, text: string) => (await runChecks([cfg as never], ctx(text) as never))[0]!;

  it('jmespath, xpath and css: the value is there, or equals what is expected', async () => {
    const json = JSON.stringify(JSON_BODY);
    expect(await run({ type: 'jmespath', path: 'items[0].name', expected: 'Rex' }, json)).toMatchObject({ passed: true });
    expect(await run({ type: 'jmespath', path: 'items[?price > `10`] | length(@)', expected: 2 }, json)).toMatchObject({ passed: true });
    expect(await run({ type: 'jmespath', path: 'items[5]' }, json)).toMatchObject({ passed: false, message: 'items[5] not found' });
    expect(await run({ type: 'jmespath', path: 'items[' }, json)).toMatchObject({ passed: false });
    expect(await run({ type: 'xpath', path: '//order[1]/@status', expected: 'paid' }, XML)).toMatchObject({ passed: true });
    expect(await run({ type: 'xpath', path: '//order[1]/price', expected: 12.5 }, XML)).toMatchObject({ passed: true });
    expect(await run({ type: 'xpath', path: 'count(//order)', expected: 3 }, XML)).toMatchObject({ passed: false, message: 'expected 3, got 2' });
    expect(await run({ type: 'xpath', path: '//refund' }, XML)).toMatchObject({ passed: false });
    expect(await run({ type: 'css', path: 'h1.title', expected: 'Welcome' }, HTML)).toMatchObject({ passed: true });
    expect(await run({ type: 'css', path: 'a', attr: 'href', expected: '/next?orderId=77&x=1' }, HTML)).toMatchObject({ passed: true });
    expect(await run({ type: 'css', path: 'table' }, HTML)).toMatchObject({ passed: false });
  });

  it('size: the body in bytes; is-xml: well-formed', async () => {
    expect(await run({ type: 'size', max: 10 }, 'héllo')).toMatchObject({ passed: true, actual: 6 });
    expect(await run({ type: 'size', min: 100 }, 'hello')).toMatchObject({ passed: false });
    expect(await run({ type: 'size', expected: 5 }, 'hello')).toMatchObject({ passed: true });
    expect(await run({ type: 'size', expected: 5 }, 'hello!')).toMatchObject({ passed: false });
    expect(await run({ type: 'is-xml' }, XML)).toMatchObject({ passed: true });
    expect(await run({ type: 'is-xml' }, '<a>')).toMatchObject({ passed: false });
  });

  it('is-html: every element is closed, in the right order', async () => {
    const page = `<!doctype html><html><head><title>a < b</title><script>if (a < b) { x = "</div>"; }</script><style>p > a { }</style></head>
<body><!-- <div> in a comment -->
<p>one<p>two <br> <img src="a.png" alt="1 > 0"> <input disabled>
<ul><li>a<li>b</ul><table><tr><td>1<td>2<tr><td>3</table>
<svg viewBox="0 0 1 1"><path d="M0 0"/><g><circle r="1"/></g></svg>
<div class="a"><span>x</span></div></body></html>`;
    expect(await run({ type: 'is-html' }, page)).toMatchObject({ passed: true });
    expect(await run({ type: 'is-html' }, HTML)).toMatchObject({ passed: true });
    const unclosed = await run({ type: 'is-html' }, '<html><body>\n<div><span>x</div>\n</body></html>');
    expect(unclosed).toMatchObject({ passed: false });
    expect(unclosed.message).toMatch(/line 2: <\/div> comes while <span> \(line 2\) is still open/);
    expect((await run({ type: 'is-html' }, '<div>\n<section>text')).message).toMatch(/2 problems.*line 1: <div> is never closed/);
    expect((await run({ type: 'is-html' }, '<p>x</p></div>')).message).toMatch(/<\/div> closes nothing/);
    expect((await run({ type: 'is-html' }, '<div><!-- never')).message).toMatch(/comment is never closed/);
    expect(await run({ type: 'is-html' }, '{"json":true}')).toMatchObject({ passed: false, message: expect.stringMatching(/no HTML element/) });
    expect(await run({ type: 'is-html' }, '')).toMatchObject({ passed: false });
    // an old page being cleaned up: so many problems are allowed
    expect(await run({ type: 'is-html', max: 1 }, '<p>x</p></div>')).toMatchObject({ passed: true, actual: 1 });
  });

  it('hash: the body, or a part of it, by md5 / sha1 / sha256 / sha512', async () => {
    expect(await run({ type: 'hash', expected: '5D41402ABC4B2A76B9719D911017C592' }, 'hello')).toMatchObject({ passed: true });
    expect(await run({ type: 'hash', algorithm: 'SHA-256', expected: '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824' }, 'hello')).toMatchObject({ passed: true });
    const off = await run({ type: 'hash', algorithm: 'sha1', expected: '00' }, 'hello');
    expect(off).toMatchObject({ passed: false, actual: 'aaf4c61ddcc5e8a2dabede0f3b482cd9aea9434d' });
    expect((await run({ type: 'hash', algorithm: 'crc32', expected: '00' }, 'hello')).message).toMatch(/knows md5, sha1, sha256 and sha512/);
    expect((await run({ type: 'hash' }, 'hello')).message).toMatch(/needs expected/);
    expect(await run({ type: 'hash', path: '$.items[0].name', expected: '2fb99e3d70d3f38a9ba22b5e0a4b3b0e' }, JSON.stringify(JSON_BODY))).toMatchObject({ passed: false });
  });

  it('same-as: two responses say the same, what changes every time left out', async () => {
    expect(await run({ type: 'same-as', expected: 'a\nb' }, 'a\r\nb')).toMatchObject({ passed: true });
    const diff = await run({ type: 'same-as', expected: 'a\nb\nc' }, 'a\nB\nc');
    expect(diff).toMatchObject({ passed: false });
    expect(diff.message).toMatch(/differ at line 2: B \/ b/);
    expect((await run({ type: 'same-as', expected: 'a' }, 'a\nb')).message).toMatch(/line 2: b \/ \(nothing\)/);
    const stamped = (t: string) => `{"id":7,"at":"${t}","items":[1,2]}`;
    expect(await run({ type: 'same-as', expected: stamped('2026-01-01T00:00:00Z') }, stamped('2026-12-03T10:11:12Z'))).toMatchObject({ passed: false });
    expect(await run({ type: 'same-as', expected: stamped('2026-01-01T00:00:00Z'), ignore: ['"at":"[^"]*"'] }, stamped('2026-12-03T10:11:12Z'))).toMatchObject({ passed: true });
    expect((await run({ type: 'same-as' }, 'a')).message).toMatch(/needs expected/);
    expect((await run({ type: 'same-as', expected: 'a', ignore: '(a+)+$' }, 'a')).passed).toBe(false);
  });
});

describe('in a flow', () => {
  let server: Server;
  let base: string;
  let dir: string;
  const seen: string[] = [];
  beforeAll(async () => {
    server = createServer((req, res) => {
      seen.push(req.url ?? '');
      if (req.url === '/login') return res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'sid=s-9; Path=/', location: '/home/42' }).end(HTML);
      if (req.url === '/orders.xml') return res.writeHead(200, { 'content-type': 'application/xml' }).end(XML);
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    dir = mkdtempSync(join(tmpdir(), 'tp-extract-'));
    writeFileSync(
      join(dir, 'shop.yaml'),
      `tests:
  - name: Log in
    url: "{{base}}/login"
    extract:
      csrf: { regex: 'name="csrf" value="([^"]+)"' }
      order: { between: ['orderId=', '&'] }
      title: { css: h1.title }
      home: { header: Location, regex: '(\\d+)$' }
      sid: { cookie: sid }
      code: { from: status }
      missing: { regex: 'nope(\\d)', default: none }
    assertions:
      - { type: css, path: h1.title, expected: Welcome }
      - { type: size, max: 5000 }
  - name: Orders
    url: "{{base}}/orders.xml"
    dependsOn: [shop:log-in]
    extract:
      price: { xpath: '//order[1]/price' }
    assertions:
      - { type: is-xml }
      - { type: xpath, path: 'count(//order)', expected: 2 }
  - name: Use
    url: "{{base}}/use?csrf={{csrf}}&order={{order}}&title={{title}}&home={{home}}&sid={{sid}}&code={{code}}&missing={{missing}}&price={{price}}"
    dependsOn: [shop:orders]
`,
    );
    writeFileSync(join(dir, 'bad.yaml'), `tests:\n  - name: Bad\n    url: "http://x/"\n    extract: { t: { regex: 'a', css: 'b' } }\n`);
  });
  afterAll(async () => {
    await new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r())));
    rmSync(dir, { recursive: true, force: true });
  });

  it('what the extractors take reaches the next steps, and the new checks pass', async () => {
    const { loadTestsFromFile } = await import('../../packages/core/src/index.js');
    const tests = [];
    for await (const t of loadTestsFromFile(join(dir, 'shop.yaml'))) tests.push(t);
    const summary = await runTests({ name: 'shop', tests, services: fakeServices({ vars: { base }, timeoutMs: 5000 }), traceMode: 'none' });
    expect(summary).toMatchObject({ passed: 3, failed: 0 });
    expect(seen[seen.length - 1]).toBe('/use?csrf=tok-1&order=77&title=Welcome&home=42&sid=s-9&code=200&missing=none&price=12.50');
  });

  it('the lint names a wrong extractor', async () => {
    expect(lintTestFile(`tests:\n  - name: Bad\n    url: "http://x/"\n    extract: { t: { regex: 'a', css: 'b' } }\n`).map((p) => p.message).join('\n')).toMatch(/extract\.t takes one of regex, css/);
    expect(lintTestFile(`tests:\n  - name: Ok\n    url: "http://x/"\n    extract: { t: { regex: 'a(b)' }, u: $.id }\n`).filter((p) => p.severity === 'error')).toEqual([]);
  });
});
