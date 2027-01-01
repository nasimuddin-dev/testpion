import { afterAll, describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { csvDelimiter, csvRecords, datasetRecords } from '../../packages/shared/src/index.js';
import { environmentToDotenv, isDotenv, parseDotenv, readDataset } from '../../packages/core/src/index.js';
import { parseThreshold } from '../../packages/core/src/load/thresholds.js';
import { harEntry, strictHarRedactor } from '../../packages/core/src/debugger/har.js';
import { readJtl } from '../../packages/core/src/load/jtl.js';
import { tempDir } from '../helpers.js';

/** Faults found when the readers of data files were reviewed (2027-01-01). */
const temp = tempDir('tp-data-');
afterAll(() => temp.cleanup());
const rows = async (name: string, text: string | undefined, query?: string) => {
  const path = join(temp.dir, name);
  if (text !== undefined) writeFileSync(path, text);
  const out = [];
  for await (const r of readDataset({ path, query })) out.push(r);
  return out;
};

describe('CSV', () => {
  it('a quote inside a cell is a character: the rows after it are not lost', async () => {
    const text = 'name,size\nScreen,5" wide\nTable,2 m\n"a ""b"", c",1\n';
    const want = [{ name: 'Screen', size: '5" wide' }, { name: 'Table', size: '2 m' }, { name: 'a "b", c', size: 1 }];
    expect(await rows('q.csv', text)).toEqual(want);
    expect(datasetRecords(text, 'csv')).toHaveLength(3);
  });
  it('a quote that is never closed is an error that names its line', async () => {
    await expect(rows('open.csv', 'a,b\n1,2\n"x,3\n4,5\n')).rejects.toThrow(/line 3 of the CSV is never closed/);
  });
  it('semicolons (Excel where the comma is the decimal sign) and tabs separate cells too', async () => {
    expect(await rows('s.csv', '\uFEFFname;price\r\nRex;"1,5"\r\n')).toEqual([{ name: 'Rex', price: '1,5' }]);
    expect(await rows('T.TSV', 'a\tb\n1\tx;y\n')).toEqual([{ a: 1, b: 'x;y' }]);
    expect(csvDelimiter('"a,b";c\n')).toBe(';');
    expect(csvDelimiter('a;b,c\n')).toBe(',');
    expect(csvRecords('a\n"x\n\ny"\n\nz')).toEqual([['a'], ['x\n\ny'], ['z']]);
  });
  it('a long quoted cell of many lines is read in one pass', () => {
    const started = performance.now();
    expect(csvRecords(`a,b\n"${'line\n'.repeat(200_000)}",1`)).toHaveLength(2);
    expect(performance.now() - started).toBeLessThan(3000);
  });
});

describe('other data files', () => {
  it('JSON that starts with a byte order mark', async () => {
    expect(await rows('b.json', '\uFEFF[{"a":1}]')).toEqual([{ a: 1 }]);
  });
  it('Markdown: a cell with dashes is a row, an escaped bar is a bar', async () => {
    const md = '| flag | does |\n| - | :-: |\n| --all | a \\| b |\n| --- x | c |\n| - | - |\n';
    const want = [{ flag: '--all', does: 'a | b' }, { flag: '--- x', does: 'c' }, { flag: '-', does: '-' }];
    expect(await rows('m.md', md)).toEqual(want);
    expect(datasetRecords(md, 'md')).toEqual(want);
  });
  it('SQLite: an id no number can hold is text, the others stay numbers', async () => {
    const db = new DatabaseSync(join(temp.dir, 'x.db'));
    db.exec('CREATE TABLE t(id INTEGER, n INTEGER, r REAL); INSERT INTO t VALUES (1234567890123456789, 7, 1.5)');
    db.close();
    expect(await rows('x.db', undefined, 'SELECT * FROM t')).toEqual([{ id: '1234567890123456789', n: 7, r: 1.5 }]);
  });
});

describe('.env files', () => {
  const read = (text: string) => Object.fromEntries(parseDotenv(text).map((v) => [v.key, v.value]));
  it('what an environment exports comes back the same', () => {
    const values = { PATH_: 'C:\\new\\temp\\readme', Q: 'say "hi" # now', TWO: 'a\r\nb', PLAIN: 'x', NONE: '' };
    expect(read(environmentToDotenv({ id: 'e', name: 'E', variables: Object.entries(values).map(([key, value]) => ({ key, value, enabled: true })) }))).toEqual(values);
  });
  it('comments after values, also after quotes that hold quotes', () => {
    expect(read('A= # nothing\nB="x" # say "hi"\nC=\'y\' # it\'s\nD=#fff\nE=a#b')).toEqual({ A: '', B: 'x', C: 'y', D: '#fff', E: 'a#b' });
  });
  it('a private key over several lines is recognised and read, and a quote that never ends takes only its line', () => {
    const key = '-----BEGIN KEY-----\nMII=\n\n-----END KEY-----';
    const text = `KEY="${key}"\nNEXT='${key}'\nLAST=1\n`;
    expect(isDotenv(text)).toBe(true);
    expect(read(text)).toEqual({ KEY: key, NEXT: key, LAST: '1' });
    expect(read('A="open\nB=2')).toEqual({ A: 'open', B: '2' });
    expect(isDotenv('A=1\nnot a line')).toBe(false);
  });
});

it('a load rule with a number that is none is refused', () => {
  expect(() => parseThreshold('p95<1.2.3')).toThrow(/Not a load threshold/);
  expect(parseThreshold('p95<.5s')).toMatchObject({ value: 500 });
});

describe('a saved Debugger session', () => {
  it('lists query parameters, cookies and the redirect of an entry, masked like the headers', () => {
    const e = {
      id: '1', kind: 'http', method: 'GET', url: 'https://x.test/a?q=a%20b&q=2#h', startedAt: '2027-01-01T00:00:00Z', requestHeaders: { cookie: 'sid=abc=; theme=dark' }, requestBodyBytes: 0, status: 302,
      responseHeaders: { location: '/login', 'set-cookie': 'sid=1; Path=/; Expires=Wed, 21 Oct 2026 07:28:00 GMT; HttpOnly; Secure; SameSite=Lax, theme=light' }, responseBodyBytes: 0,
    };
    const open = { redactHeaders: (h: Record<string, string>) => h, redactUrl: (u: string) => u, redactString: (s: string) => s };
    const { request, response } = harEntry(e as never, open as never);
    expect(request.queryString).toEqual([{ name: 'q', value: 'a b' }, { name: 'q', value: '2' }]);
    expect(request.cookies).toEqual([{ name: 'sid', value: 'abc=' }, { name: 'theme', value: 'dark' }]);
    expect(response.cookies).toEqual([{ name: 'sid', value: '1', path: '/', expires: '2026-10-21T07:28:00.000Z', httpOnly: true, secure: true, sameSite: 'Lax' }, { name: 'theme', value: 'light' }]);
    expect(response.redirectURL).toBe('/login');
    const masked = harEntry(e as never, strictHarRedactor(open as never));
    expect(JSON.stringify([masked.request.cookies, masked.response.cookies])).toBe('[[],[]]');
  });
});

it('a JMeter results file with a quote that stays open is read in one pass', async () => {
  const path = join(temp.dir, 'r.jtl');
  const row = (label: string, msg: string) => `1700000000000,12,${label},200,${msg},true,,100,1,5,1`;
  writeFileSync(path, ['timeStamp,elapsed,label,responseCode,responseMessage,success,failureMessage,bytes,allThreads,Latency,Connect', row('a', 'OK'), row('b', '"two\nlines"'), row('c', '"open'), ...Array.from({ length: 30_000 }, () => 'a line without the mark')].join('\n'));
  const started = performance.now();
  const r = await readJtl(path);
  expect(performance.now() - started).toBeLessThan(5000);
  expect(JSON.stringify(r)).toContain('"b"');
});
