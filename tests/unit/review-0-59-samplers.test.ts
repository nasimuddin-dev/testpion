import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fakeServices } from '../helpers.js';
import {
  WorkspaceStore,
  extractValue,
  isCommandTrusted,
  isReadOnlySql,
  loadTestsFromFile,
  pageResourceUrls,
  ResourceCache,
  resourcesOf,
  runChecks,
  runTests,
  setSqlPoolFactory,
  trustCommand,
  trustedCommands,
} from '../../packages/core/src/index.js';
import type { ExecServices, TestResult } from '../../packages/core/src/index.js';
import { commandRefusal, findOnPath } from '../../packages/core/src/samplers/command.js';
import { tlsServerName } from '../../packages/core/src/samplers/tcp.js';
import { redactDbUrl } from '../../packages/core/src/runner/db-datasets.js';
import { compileUserRegex, MAX_REGEX_INPUT, safeMatchAll } from '../../packages/core/src/util/safe-regex.js';

// The fixes of the 0.59 review of the sql, command and tcp steps, the selector checks and the page resources.

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'tp-review-059-'));
});
afterAll(() => {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {
    // Windows: a program that was just stopped (or a virus scan of a file written here) can hold the folder a while longer; it is a temporary folder
  }
});

const run = async (yaml: string, extra: Partial<ExecServices> = {}, vars: Record<string, string> = {}) => {
  const file = join(dir, `t${Math.random().toString(36).slice(2)}.yaml`);
  writeFileSync(file, yaml);
  const tests = [];
  for await (const t of loadTestsFromFile(file)) tests.push(t);
  const results: TestResult[] = [];
  await runTests({
    name: 't',
    tests,
    services: { ...fakeServices({ timeoutMs: 5000, vars }), workspaceRoot: dir, ...extra },
    traceMode: 'none',
    onEvent: (e) => void (e.type === 'test-end' && results.push(e.result)),
  });
  return Object.fromEntries(results.map((r) => [r.name, r]));
};
const problem = (r: TestResult) => r.error?.message ?? r.checks.find((c) => !c.passed)?.message ?? '';
const check = async (cfg: Record<string, unknown>, ctx: Record<string, unknown>) => (await runChecks([cfg as never], { testType: 'http', status: 200, headers: [], ...ctx } as never))[0]!;

describe('1. a reading sql step is one statement that reads', () => {
  it('a text or a comment cannot hide a second statement', () => {
    expect(isReadOnlySql("select '--'; commit; begin read write; delete from orders; commit")).toBe(false);
    expect(isReadOnlySql("select '/*'; drop table t; select '*/'")).toBe(false);
    expect(isReadOnlySql('select "--"; delete from orders')).toBe(false);
    expect(isReadOnlySql('select 1; select 2')).toBe(false);
    expect(isReadOnlySql('select 1;;')).toBe(false);
    // still reads: the marks are inside texts, quoted names and comments
    expect(isReadOnlySql("select ';' as x, '--' as y, '/* delete */' as z")).toBe(true);
    expect(isReadOnlySql("select 'it''s; delete' /* ; drop table t */ from t -- ; delete from t\n;")).toBe(true);
    expect(isReadOnlySql('select "update", "a;b" from t;')).toBe(true);
  });

  it('each database ends a text where it really ends', () => {
    // PostgreSQL: $$ … $$ is a text; MySQL has no such text, so the statements inside are real there
    expect(isReadOnlySql('select $$ ; delete from t; $$', 'postgres')).toBe(true);
    expect(isReadOnlySql('select $tag$ ; $$ delete $tag$ as x', 'postgres')).toBe(true);
    expect(isReadOnlySql('select $$ ; delete from t; $$', 'mysql')).toBe(false);
    expect(isReadOnlySql('select $$ ; delete from t; $$')).toBe(false);
    expect(isReadOnlySql('select $1, $2 from t where id = $1', 'postgres')).toBe(true);
    // MySQL: a backtick quotes a name and # starts a comment; PostgreSQL knows neither
    expect(isReadOnlySql('select `a;b` from t # ; delete from t', 'mysql')).toBe(true);
    expect(isReadOnlySql('select `a;b` from t', 'postgres')).toBe(false);
    expect(isReadOnlySql("select 1 # '\n; delete from t -- '", 'mysql')).toBe(false);
    expect(isReadOnlySql("select 1 # '\n; delete from t -- '")).toBe(false);
    // -- without a space: a comment in PostgreSQL, two minus signs in MySQL
    expect(isReadOnlySql("select 1 --'\n; delete from t --'", 'postgres')).toBe(false);
    expect(isReadOnlySql('select 1 --; delete from t', 'mysql')).toBe(false);
    expect(isReadOnlySql('select 1 --note', 'postgres')).toBe(true);
    // a comment inside a comment: part of it in PostgreSQL only
    expect(isReadOnlySql('select 1 /* /* */ ; delete from t; /* */ */', 'postgres')).toBe(true);
    expect(isReadOnlySql('select 1 /* /* */ ; delete from t; /* */ */', 'mysql')).toBe(false);
    // a backslash before a quote ends the text or not, by a server setting: refused; so is what never ends
    expect(isReadOnlySql("select '\\'; delete from t; --'")).toBe(false);
    expect(isReadOnlySql("select 'never ends")).toBe(false);
    expect(isReadOnlySql('select 1 /* never ends')).toBe(false);
    // comments the server acts on
    expect(isReadOnlySql('select 1 /*! ; delete from t */')).toBe(false);
    expect(isReadOnlySql('select /*+ SET_VAR(x=1) */ 1')).toBe(false);
    expect(isReadOnlySql('select 1 /*M! ; delete from t */')).toBe(false);
  });

  it('only statements that read; what writes inside them is seen', () => {
    for (const q of [
      'select 1',
      '(select 1) union (select 2)',
      'show tables',
      'SHOW CHARACTER SET',
      'explain select 1',
      'explain analyze select 1',
      'explain (analyze, buffers) select 1',
      'EXPLAIN ANALYZE VERBOSE WITH a AS (select 1) SELECT * FROM a',
      'explain format=json select 1',
      'describe orders',
      'desc orders',
      'values (1), (2)',
      'table orders',
      'with a as (select 1) select * from a',
      'select start, "end" from spans',
    ])
      expect([q, isReadOnlySql(q)]).toEqual([q, true]);
    for (const q of [
      'with d as (delete from orders returning *) select * from d',
      'with d as (insert into orders values (1) returning *) select * from d',
      'explain analyze delete from orders',
      'explain (analyze) update orders set total = 0',
      'explain analyze execute plan_a',
      'select * into copy_of_orders from orders',
      "select * from orders into outfile '/tmp/orders.csv'",
      "select 1.into outfile '/tmp/x'",
      'commit',
      'begin',
      'start transaction read write',
      'set default_transaction_read_only = off',
      'call refresh_all()',
      'do $$ begin delete from t; end $$',
      'copy orders to stdout',
      'lock table orders',
      'update orders set total = 0',
      'delete from orders',
      'drop table orders',
      '',
      ';',
    ])
      expect([q, isReadOnlySql(q)]).toEqual([q, false]);
  });

  it('a reading step runs in a read-only transaction of its own (PostgreSQL)', async () => {
    const sent: string[] = [];
    let released = 0;
    const { default: pg } = await import('pg');
    const realConnect = pg.Pool.prototype.connect;
    // the real pool code, on a pool whose connections only record what they are sent
    (pg.Pool.prototype as unknown as { connect: unknown }).connect = async function () {
      return { query: async (q: { text: string }) => (sent.push(q.text), { rows: [{ n: 1 }], rowCount: 1 }), release: () => void released++ };
    };
    try {
      const r = await run(
        `tests:\n  - name: q\n    type: sql\n    connection: postgres://app:pw@127.0.0.1:5432/review059\n    query: select 1 as n\n    assertions: [{ type: equals, path: "$.rows[0].n", expected: 1 }]\n`,
      );
      expect(problem(r.q!)).toBe('');
      expect(sent).toEqual(['BEGIN READ ONLY', 'select 1 as n', 'ROLLBACK']);
      expect(released).toBe(1);
    } finally {
      pg.Pool.prototype.connect = realConnect;
    }
  });
});

describe('2. an approval of a command covers its folder and environment variables', () => {
  const ws = (name: string) => WorkspaceStore.create(mkdtempSync(join(tmpdir(), `tp-review-059-${name}-`)), name);

  it('an approval without them is not one for a step with them, and the other way round', () => {
    const s = ws('env');
    trustCommand(s, 'node', ['seed.js']);
    expect(isCommandTrusted(s, 'node', ['seed.js'])).toBe(true);
    expect(isCommandTrusted(s, 'node', ['seed.js'], {})).toBe(true);
    expect(isCommandTrusted(s, 'node', ['seed.js'], { env: { NODE_OPTIONS: '--require ./x.js' } })).toBe(false);
    expect(isCommandTrusted(s, 'node', ['seed.js'], { cwd: 'other' })).toBe(false);
    trustCommand(s, 'node', ['seed.js'], { cwd: 'scripts', env: { B: '2', A: '{{a}}' } });
    // the order of the variables does not matter; their values and the folder do
    expect(isCommandTrusted(s, 'node', ['seed.js'], { cwd: 'scripts', env: { A: '{{a}}', B: '2' } })).toBe(true);
    expect(isCommandTrusted(s, 'node', ['seed.js'], { cwd: 'scripts', env: { A: 'other', B: '2' } })).toBe(false);
    expect(isCommandTrusted(s, 'node', ['seed.js'], { cwd: 'scripts' })).toBe(false);
    expect(isCommandTrusted(s, 'node', ['seed.js'], { cwd: 'elsewhere', env: { A: '{{a}}', B: '2' } })).toBe(false);
    expect(trustedCommands(s).map((c) => [c.cwd, c.env])).toEqual([
      [undefined, undefined],
      ['scripts', { B: '2', A: '{{a}}' }],
    ]);
    // an argument cannot pass for a variable
    expect(isCommandTrusted(s, 'node', ['seed.js', 'env A={{a}}'])).toBe(false);
  });

  it('the step asks with what it sets, as written, and the refusal says how to allow it', async () => {
    const asked: unknown[] = [];
    const r = await run(
      `tests:\n  - name: c\n    type: command\n    command: node\n    args: ["-e", "1"]\n    cwd: scripts\n    env: { NODE_OPTIONS: "--require ./x.js", WHO: "{{who}}" }\n`,
      { commandAllowed: (c, a, setting) => (asked.push([c, a, setting]), false) },
      { who: 'me' },
    );
    expect(asked).toEqual([['node', ['-e', '1'], { cwd: 'scripts', env: { NODE_OPTIONS: '--require ./x.js', WHO: '{{who}}' } }]]);
    expect(problem(r.c!)).toMatch(/sets the environment variables NODE_OPTIONS, WHO and runs in the folder scripts, which an approval of the program and arguments alone does not cover/);
    expect(problem(r.c!)).toMatch(/testpion trust command --cwd scripts --env "NODE_OPTIONS=--require \.\/x\.js" --env WHO=\{\{who\}\} -- node -e 1/);
    expect(commandRefusal('node', ['a.js'])).toMatch(/Allow exactly this program and arguments with: testpion trust command -- node a\.js/);
    // a step without them asks without them
    const plain: unknown[] = [];
    await run(`tests:\n  - name: c\n    type: command\n    command: node\n    args: ["-e", "1"]\n`, { commandAllowed: (_c, _a, setting) => (plain.push(setting), false) });
    expect(plain).toEqual([{}]);
  });

  it('a program named without a folder is looked for on PATH only, never in the folders left out', () => {
    const bin = mkdtempSync(join(tmpdir(), 'tp-review-059-bin-'));
    const work = mkdtempSync(join(tmpdir(), 'tp-review-059-work-'));
    writeFileSync(join(bin, 'tool.exe'), '');
    writeFileSync(join(work, 'tool.exe'), '');
    writeFileSync(join(work, 'only-here.exe'), '');
    mkdirSync(join(bin, 'folder.exe'));
    const path = ['', '.', work, `"${bin}"`].join(delimiter);
    expect(findOnPath('tool', path, [work])).toBe(join(bin, 'tool.exe'));
    expect(findOnPath('tool.exe', path, [work])).toBe(join(bin, 'tool.exe'));
    expect(findOnPath('only-here', path, [work])).toBeUndefined();
    expect(findOnPath('folder', path, [work])).toBeUndefined();
    expect(findOnPath('tool', path)).toBe(join(work, 'tool.exe'));
    rmSync(bin, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  });

  it.runIf(process.platform === 'win32')("Windows: a program of the same name in the step's folder does not run in place of the one on PATH", async () => {
    // not a program at all: started from the step's folder it could only fail to start
    writeFileSync(join(dir, 'node.exe'), 'not a program');
    try {
      const r = await run(
        `tests:\n  - name: c\n    type: command\n    command: node\n    args: ["-e", "console.log('the real one')"]\n    assertions: [{ type: contains, expected: the real one }]\n`,
        { commandAllowed: () => true },
      );
      expect(problem(r.c!)).toBe('');
      const missing = await run(`tests:\n  - name: m\n    type: command\n    command: tp-review-059-here\n`, { commandAllowed: () => true });
      expect(problem(missing.m!)).toMatch(/was not found on PATH/);
    } finally {
      rmSync(join(dir, 'node.exe'), { force: true });
    }
  });
});

describe('3. the database a sql step reaches is the one in its URL', () => {
  it('a query that names another host, address, socket or port is refused before anything connects', async () => {
    let made = 0;
    const restore = [
      setSqlPoolFactory('postgres', () => (made++, { query: async () => ({ rows: [], rowCount: 0 }), end: async () => undefined })),
      setSqlPoolFactory('mysql', () => (made++, { query: async () => ({ rows: [], rowCount: 0 }), end: async () => undefined })),
    ];
    try {
      for (const [url, named] of [
        ['postgres://u:p@127.0.0.1/app?host=10.0.0.5', 'host'],
        ['postgres://u:p@127.0.0.1/app?sslmode=require&hostaddr=10.0.0.5', 'hostaddr'],
        ['postgres://u:p@127.0.0.1/app?port=6543', 'port'],
        ['mysql://u:p@127.0.0.1/app?socketPath=/var/run/mysqld.sock', 'socketPath'],
        ['mysql://u:p@127.0.0.1/app?multipleStatements=true', 'multipleStatements'],
        ['mysql://u:p@127.0.0.1/app?HOST=10.0.0.5&socket=x', 'HOST, socket'],
      ] as const) {
        const r = await run(`tests:\n  - name: q\n    type: sql\n    connection: "${url}"\n    query: select 1\n`);
        expect([url, r.q!.status === 'passed']).toEqual([url, false]);
        expect(problem(r.q!)).toContain(`sets ${named} after the ? of its URL, which is refused: put the host and port in the URL itself`);
      }
      expect(made).toBe(0);
      const ok = await run(`tests:\n  - name: q\n    type: sql\n    connection: "postgres://u:p@127.0.0.1/app?sslmode=disable&application_name=tp"\n    query: select 1\n`);
      expect(problem(ok.q!)).toBe('');
      expect(made).toBe(1);
    } finally {
      for (const r of restore) r();
    }
  });

  it('a password in the query is hidden like the one before the host', () => {
    expect(redactDbUrl('postgres://host/db?user=u&password=secret')).toBe('postgres://host/db?user=u&password=***');
    const shown = redactDbUrl('postgres://u:pw1@host/db?sslmode=require&sslpassword=pw2&sslkey=/keys/k.pem&passfile=/home/u/.pgpass&PASSWORD=pw3');
    for (const secret of ['pw1', 'pw2', 'pw3', 'k.pem', '.pgpass']) expect(shown).not.toContain(secret);
    expect(shown).toContain('sslmode=require');
    for (const key of ['sslpassword=***', 'sslkey=***', 'passfile=***', 'PASSWORD=***']) expect(shown).toContain(key);
    // a query without such a key is left as written
    expect(redactDbUrl('mysql://u:p@host/db?charset=utf8mb4&timezone=Z')).toBe('mysql://u:***@host/db?charset=utf8mb4&timezone=Z');
    // not a URL: still hidden
    expect(redactDbUrl('postgres://u:p w@ho st/db?password=se cret&x=1')).not.toMatch(/p w|se cret/);
  });
});

describe('4. size and hash are about the bytes that came', () => {
  it('size reads the real byte count when the response has it', async () => {
    expect(await check({ type: 'size', expected: 2_000_000 }, { body: 'cut', text: 'x'.repeat(1000), bodyBytes: 2_000_000, bodyTruncated: true })).toMatchObject({ passed: true, actual: 2_000_000 });
    expect(await check({ type: 'size', max: 100 }, { body: '', text: '<binary data 5000 bytes — use "Save response" to download>', bodyBytes: 5000 })).toMatchObject({ passed: false, actual: 5000 });
    expect(await check({ type: 'size', expected: 6 }, { body: 'héllo', text: 'héllo' })).toMatchObject({ passed: true });
  });

  it('hash says when the text kept is not the body, and does not compare a hash of something else', async () => {
    const md5OfHello = '5d41402abc4b2a76b9719d911017c592';
    expect(await check({ type: 'hash', expected: md5OfHello }, { body: 'hello', text: 'hello', bodyBytes: 5, bodyTruncated: false })).toMatchObject({ passed: true });
    expect(await check({ type: 'hash', expected: md5OfHello }, { body: 'hello', text: 'hello' })).toMatchObject({ passed: true });
    const cut = await check({ type: 'hash', expected: md5OfHello }, { body: 'hello', text: 'hello', bodyBytes: 3_000_000, bodyTruncated: true });
    expect(cut).toMatchObject({ passed: false });
    expect(cut.message).toMatch(/larger than the kept preview, so its hash cannot be checked here/);
    const binary = await check({ type: 'hash', expected: md5OfHello }, { body: '', text: '<binary data 5000 bytes — use "Save response" to download>', bodyBytes: 5000 });
    expect(binary).toMatchObject({ passed: false });
    expect(binary.message).toMatch(/binary or not UTF-8 text \(5000 bytes\).*cannot be checked here/);
    // another charset, as many bytes by chance: still not the bytes that came
    const latin = await check({ type: 'hash', expected: md5OfHello }, { body: 'é', text: 'é', bodyBytes: 2, headers: [['Content-Type', 'text/plain; charset=iso-8859-1']] });
    expect(latin.message).toMatch(/iso-8859-1 text.*cannot be checked here/);
    expect(await check({ type: 'hash', expected: md5OfHello }, { body: 'hello', text: 'hello', bodyBytes: 5, headers: [['Content-Type', 'text/plain; charset=iso-8859-1']] })).toMatchObject({
      passed: true,
    });
    // a part of the body is a value read from it: its text is hashed (md5 of "Rex")
    expect(
      await check(
        { type: 'hash', path: '$.name', expected: createHash('md5').update('Rex').digest('hex') },
        { body: { name: 'Rex' }, text: '{"name":"Rex"}', bodyBytes: 9_000_000, bodyTruncated: true },
      ),
    ).toMatchObject({ passed: true });
  });
});

describe('5. every user regular expression runs under the guard', () => {
  it('safeMatchAll: the matches with their groups, a limit, a deadline, the first MAX_REGEX_INPUT characters', () => {
    const re = compileUserRegex('(\\w)=(?<v>\\d+)', 'g');
    const r = safeMatchAll(re, 'a=1 b=22 c=333');
    expect(r.cut).toBe(false);
    expect(r.matches.map((m) => [m[1], m.groups?.v])).toEqual([
      ['a', '1'],
      ['b', '22'],
      ['c', '333'],
    ]);
    expect(safeMatchAll(re, 'a=1 b=22 c=333', 2).matches).toHaveLength(2);
    expect(safeMatchAll(compileUserRegex('x*', 'g'), 'ab', 10).matches.length).toBe(3);
    const long = safeMatchAll(compileUserRegex('END', 'g'), `${'x'.repeat(MAX_REGEX_INPUT)}END`);
    expect(long).toMatchObject({ cut: true, matches: [] });
    // a shape the check lets through but watches: stopped, not waited for
    const slow = compileUserRegex('(x+x+a?)+y', 'g');
    const t0 = Date.now();
    expect(() => safeMatchAll(slow, 'x'.repeat(40), 10, 100)).toThrow(/took longer than 100 ms/);
    expect(Date.now() - t0).toBeLessThan(3000);
    // the watched path gives the same matches
    expect(safeMatchAll(compileUserRegex('(a+b?)+c', 'g'), `${'ab'.repeat(30)}c abc`, 10).matches.map((m) => m[0])).toEqual([`${'ab'.repeat(30)}c`, 'abc']);
  });

  it('a regex extractor is stopped by its deadline and says so; a long text is searched in its first part, and that is said too', () => {
    const src = (text: string) => ({ status: 200, headers: [] as Array<[string, string]>, body: text, text });
    const notes: string[] = [];
    const t0 = Date.now();
    expect(extractValue({ regex: '(x+x+a?)+y', default: 'none' }, src('x'.repeat(40)), undefined, notes)).toBe('none');
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(notes.join('\n')).toMatch(/was stopped: The pattern took longer than/);
    const cut: string[] = [];
    expect(extractValue({ regex: 'id=(\\d+)' }, src(`id=1 ${'x'.repeat(MAX_REGEX_INPUT)} id=2`), undefined, cut)).toBe('1');
    expect(extractValue({ regex: 'id=(\\d+)', match: 2 }, src(`id=1 ${'x'.repeat(MAX_REGEX_INPUT)} id=2`), undefined, cut)).toBeUndefined();
    expect(cut[0]).toMatch(/looked at the first 1000000 characters of a text of \d+: the rest was not searched/);
    // a refused shape that reached the run anyway takes the default
    expect(extractValue({ regex: '(a+)+$', default: 'd' }, src('aaaa'))).toBe('d');
  });

  it('same-as: an ignore pattern runs with the deadline', async () => {
    const t0 = Date.now();
    const r = await check({ type: 'same-as', expected: 'a', ignore: ['(x+x+a?)+y'] }, { body: '', text: 'x'.repeat(40) });
    expect(r.passed).toBe(false);
    expect(r.message).toMatch(/^ignore: The pattern took longer than/);
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(await check({ type: 'same-as', expected: 'id 1', ignore: ['\\d+'] }, { body: '', text: 'id 22' })).toMatchObject({ passed: true });
  });

  it('resources.only: a shape that can take minutes is refused when the step is read', () => {
    expect(resourcesOf({ only: '(a+)+$' })).toMatch(/resources\.only is a regular expression: resources\.only is refused/);
    expect(resourcesOf({ only: '\\.(css|js)$' })).toEqual({ only: '\\.(css|js)$' });
    expect(() => pageResourceUrls('<img src="/a.png">', 'http://shop.test/', { only: '(a+)+$' })).toThrow(/refused/);
    expect(pageResourceUrls('<img src="/a.png"><img src="/b.gif">', 'http://shop.test/', { only: 'png$' })).toEqual(['http://shop.test/a.png']);
  });
});

describe('6. a jmespath check compares the whole answer', () => {
  const body = { items: [{ id: 1 }, { id: 2 }, { id: 3 }], none: [] as unknown[] };
  const ctx = { body, text: JSON.stringify(body) };
  it('a list is one value', async () => {
    expect(await check({ type: 'jmespath', path: 'items[*].id', expected: [1, 2, 3] }, ctx)).toMatchObject({ passed: true });
    expect(await check({ type: 'jmespath', path: 'items[*].id', expected: 1 }, ctx)).toMatchObject({ passed: false });
    expect(await check({ type: 'jmespath', path: 'items[*].id', expected: [1, 2] }, ctx)).toMatchObject({ passed: false });
    expect(await check({ type: 'jmespath', path: 'items[0]', expected: { id: 1 } }, ctx)).toMatchObject({ passed: true });
    expect(await check({ type: 'jmespath', path: 'length(items)', expected: 3 }, ctx)).toMatchObject({ passed: true });
    expect(await check({ type: 'jmespath', path: 'items[*].id' }, ctx)).toMatchObject({ passed: true });
    expect(await check({ type: 'jmespath', path: 'items[?id > `9`]' }, ctx)).toMatchObject({ passed: false });
    expect(await check({ type: 'jmespath', path: 'none', expected: [] }, ctx)).toMatchObject({ passed: true });
    expect(await check({ type: 'jmespath', path: 'missing' }, ctx)).toMatchObject({ passed: false, message: 'missing not found' });
  });
});

describe('7. an xpath check without expected: a count of 0 and false are not "there"', () => {
  const XML = '<orders><order id="1"><price>12.50</price><note/></order></orders>';
  const ctx = { body: XML, text: XML };
  it('true, a number above 0, a text that is not empty, nodes that exist', async () => {
    expect(await check({ type: 'xpath', path: 'count(//error)' }, ctx)).toMatchObject({ passed: false, actual: 0, message: expect.stringMatching(/is 0 \(a number passes when it is more than 0/) });
    expect(await check({ type: 'xpath', path: 'count(//order)' }, ctx)).toMatchObject({ passed: true, actual: 1 });
    expect(await check({ type: 'xpath', path: 'boolean(//error)' }, ctx)).toMatchObject({ passed: false, message: 'boolean(//error) is false' });
    expect(await check({ type: 'xpath', path: 'boolean(//order)' }, ctx)).toMatchObject({ passed: true });
    expect(await check({ type: 'xpath', path: 'string(//error)' }, ctx)).toMatchObject({ passed: false, message: 'string(//error) is an empty text' });
    expect(await check({ type: 'xpath', path: 'string(//price)' }, ctx)).toMatchObject({ passed: true });
    // nodes: there when the expression selects any, even an empty element
    expect(await check({ type: 'xpath', path: '//note' }, ctx)).toMatchObject({ passed: true });
    expect(await check({ type: 'xpath', path: '//error' }, ctx)).toMatchObject({ passed: false });
    // with expected, a count of 0 can be what is wanted
    expect(await check({ type: 'xpath', path: 'count(//error)', expected: 0 }, ctx)).toMatchObject({ passed: true });
    expect(await check({ type: 'xpath', path: 'boolean(//error)', expected: false }, ctx)).toMatchObject({ passed: true });
  });
});

describe('8. "not changed" keeps a copy by the same rules as a new one', () => {
  it('no-cache: asked for again every time; no-store: forgotten', () => {
    const now = 1_000_000;
    const c = new ResourceCache(() => now);
    c.store(
      'http://x/a.js',
      200,
      [
        ['Cache-Control', 'max-age=60'],
        ['ETag', '"a"'],
      ],
      10,
    );
    c.store('http://x/a.js', 304, [['Cache-Control', 'no-cache, max-age=600']], 0);
    expect(c.fresh('http://x/a.js')).toBe(false);
    expect(c.conditional('http://x/a.js')).toEqual([{ key: 'If-None-Match', value: '"a"' }]);
    c.store('http://x/a.js', 304, [['Cache-Control', 'max-age=600']], 0);
    expect(c.fresh('http://x/a.js')).toBe(true);
    c.store('http://x/a.js', 304, [['Cache-Control', 'no-store, max-age=600']], 0);
    expect(c.size).toBe(0);
    expect(c.fresh('http://x/a.js')).toBe(false);
  });
});

describe('9. the TLS server name goes with every host name', () => {
  it('names made of hex letters and digits are names; addresses are not', () => {
    for (const name of ['db', 'feed.de', 'cafe.cc', 'bad.beef', 'localhost', 'db.example.com']) expect(tlsServerName(name)).toBe(name);
    for (const address of ['127.0.0.1', '10.0.0.5', '::1', 'fe80::1', '2001:db8::dead:beef']) expect(tlsServerName(address)).toBeUndefined();
  });
});

describe('10. the output of a command', () => {
  it('a character whose bytes come in two pieces is one character', async () => {
    // "é€😀" written one byte at a time
    const script = "const b = Buffer.from('é€😀', 'utf8'); let i = 0; const next = () => { if (i < b.length) process.stdout.write(b.subarray(i, ++i), () => setTimeout(next, 5)); }; next();";
    const r = await run(
      `tests:\n  - name: c\n    type: command\n    command: node\n    args: ["-e", ${JSON.stringify(script)}]\n    assertions: [{ type: equals, path: $.stdout, expected: "é€😀" }]\n`,
      { commandAllowed: () => true },
    );
    expect(problem(r.c!)).toBe('');
    expect(r.c!.status).toBe('passed');
  });

  it("after a timeout nothing is left listening on the run's signal", async () => {
    const controller = new AbortController();
    let added = 0;
    let removed = 0;
    const add = controller.signal.addEventListener.bind(controller.signal);
    const remove = controller.signal.removeEventListener.bind(controller.signal);
    controller.signal.addEventListener = ((...a: Parameters<typeof add>) => (added++, add(...a))) as typeof add;
    controller.signal.removeEventListener = ((...a: Parameters<typeof remove>) => (removed++, remove(...a))) as typeof remove;
    const { commandSampler } = await import('../../packages/core/src/samplers/command.js');
    const { VariableScope } = await import('../../packages/core/src/index.js');
    const span = { child: () => ({ setAttributes: () => undefined, end: () => undefined, fail: () => undefined }) };
    const test = { name: 'slow', type: 'command', command: 'node', args: ['-e', 'setTimeout(() => {}, 20000)'], timeoutMs: 300 };
    await expect(
      commandSampler.run(test as never, new VariableScope(), { ...fakeServices(), workspaceRoot: dir, commandAllowed: () => true } as never, span as never, controller.signal),
    ).rejects.toThrow(/did not end within 300 ms/);
    expect(added).toBe(1);
    expect(removed).toBe(added);
  });
});
