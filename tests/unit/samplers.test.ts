import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { newDb } from 'pg-mem';
import { createServer, type Server, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import { fakeServices } from '../helpers.js';

// The real PostgreSQL driver runs against pg-mem, an in-memory PostgreSQL, through the `pg` module it imports.
const mem = newDb();
mem.public.none(`
  CREATE TABLE orders (id integer PRIMARY KEY, customer text NOT NULL, total integer);
  INSERT INTO orders VALUES (1, 'ada', 30), (2, 'ada', 12), (3, 'bob', 7);
`);
vi.mock('pg', () => ({ default: mem.adapters.createPg() }));

const { isReadOnlySql, loadTestsFromFile, parseTcpAddress, productionStep, runLoadTest, runTests, samplerList, samplerOf, setSqlPoolFactory, SqlPools, lintTestFile, VariableScope } = await import('../../packages/core/src/index.js');
type TestResult = import('../../packages/core/src/index.js').TestResult;
type ExecServices = import('../../packages/core/src/index.js').ExecServices;

let dir: string;
let tcp: Server;
let tcpPort: number;
let wss: WebSocketServer;
let wsPort: number;
const sockets = new Set<Socket>();

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'tp-samplers-'));
  mkdirSync(join(dir, 'scripts'));
  // a line protocol: PING → PONG, SLOW → an answer in two parts, HALF → half an answer and the end, BIN → four bytes
  tcp = createServer((s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
    s.on('error', () => undefined);
    s.on('data', (d) => {
      const line = d.toString().trim();
      if (line === 'PING') s.write('PONG\r\n');
      else if (line === 'SLOW') {
        s.write('PART');
        setTimeout(() => s.write('-TWO\r\nand more'), 20);
      } else if (line === 'HALF') s.end('no end mark');
      else if (line === 'BIN') s.write(Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x00]));
      else if (line === 'BYE') s.end('bye');
    });
  });
  await new Promise<void>((ok) => tcp.listen(0, '127.0.0.1', ok));
  tcpPort = (tcp.address() as AddressInfo).port;
  wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((ok) => wss.once('listening', ok));
  wsPort = (wss.address() as AddressInfo).port;
  // every message is answered once; "three" is answered three times
  wss.on('connection', (c) => c.on('message', (m) => (String(m) === 'three' ? [1, 2, 3].forEach((n) => c.send(`n${n}`)) : c.send(`echo ${String(m)}`))));
});
afterAll(async () => {
  for (const s of sockets) s.destroy();
  await new Promise((ok) => tcp.close(ok));
  for (const c of wss.clients) c.terminate();
  await new Promise((ok) => wss.close(ok));
  rmSync(dir, { recursive: true, force: true });
});

const run = async (yaml: string, extra: Partial<ExecServices> = {}, vars: Record<string, string> = {}) => {
  const file = join(dir, `t${Math.random().toString(36).slice(2)}.yaml`);
  writeFileSync(file, yaml);
  const tests = [];
  for await (const t of loadTestsFromFile(file)) tests.push(t);
  const results: TestResult[] = [];
  await runTests({ name: 't', tests, services: { ...fakeServices({ timeoutMs: 5000, vars }), workspaceRoot: dir, ...extra }, traceMode: 'none', onEvent: (e) => void (e.type === 'test-end' && results.push(e.result)) });
  return Object.fromEntries(results.map((r) => [r.name, r]));
};
const problem = (r: TestResult) => r.error?.message ?? r.checks.find((c) => !c.passed)?.message ?? '';
const read = async (yaml: string) => {
  const file = join(dir, `r${Math.random().toString(36).slice(2)}.yaml`);
  writeFileSync(file, yaml);
  const tests = [];
  for await (const t of loadTestsFromFile(file)) tests.push(t);
  return tests;
};

describe('the sampler contract', () => {
  it('lists the step types written on it, each with its aliases', () => {
    expect(samplerList().map((s) => s.type).sort()).toEqual(['a2a', 'amqp', 'browser', 'command', 'ftp', 'kafka', 'ldap', 'mail', 'nats', 'redis', 'sql', 'stomp', 'tcp', 'webhook']);
    expect(samplerOf('jdbc')?.type).toBe('sql');
    expect(samplerOf('exec')?.type).toBe('command');
    expect(samplerOf('http')).toBeUndefined();
  });
  it('the editor knows their keys', () => {
    const problems = lintTestFile(`tests:\n  - name: q\n    type: sql\n    connection: "{{DB}}"\n    query: select 1\n    params: [1]\n  - name: t\n    type: tcp\n    address: localhost:1\n    read: { bytes: 1 }\n  - name: c\n    type: command\n    command: node\n    args: [a.js]\n`);
    expect(problems.filter((p) => p.severity === 'error')).toEqual([]);
    expect(problems.map((p) => p.message).join('\n')).not.toMatch(/Unknown key/i);
  });
});

describe('sql steps', () => {
  const conn = 'postgres://app:secret-pw@127.0.0.1:5432/shop';
  it('runs a query with parameters; checks and extract see the rows', async () => {
    const r = await run(
      `tests:
  - name: orders
    id: orders
    type: sql
    connection: "{{DB}}"
    query: select id, total from orders where customer = $1 order by id
    params: ["{{who}}"]
    extract: { first: "$.rows[0].id" }
    assertions:
      - { type: equals, path: $.rowCount, expected: 2 }
      - { type: equals, path: "$.rows[1].total", expected: 12 }
  - name: one
    type: jdbc
    dependsOn: orders
    connection: "{{DB}}"
    query: select customer from orders where id = $1
    params: ["{{first}}"]
    assertions: [{ type: equals, path: "$.rows[0].customer", expected: ada }]
`,
      {},
      { DB: conn, who: 'ada' },
    );
    expect(problem(r.orders!)).toBe('');
    expect(r.orders!.status).toBe('passed');
    expect(r.one!.status).toBe('passed');
    // the password is never in what is kept
    expect(JSON.stringify(r)).not.toContain('secret-pw');
    expect(r.orders!.metadata).toMatchObject({ rowCount: 2 });
  });

  it('only reads unless the step says write: true', async () => {
    expect(isReadOnlySql('select 1')).toBe(true);
    expect(isReadOnlySql('  -- note\n WITH a AS (select 1) SELECT * FROM a;')).toBe(true);
    expect(isReadOnlySql("select ';' as x")).toBe(true);
    expect(isReadOnlySql('select 1; delete from orders')).toBe(false);
    expect(isReadOnlySql('with d as (delete from orders returning *) select * from d')).toBe(false);
    expect(isReadOnlySql('update orders set total = 0')).toBe(false);
    await expect(read(`tests:\n  - name: w\n    type: sql\n    connection: ${conn}\n    query: delete from orders\n`)).rejects.toThrow(/write: true/);
    await expect(read(`tests:\n  - name: w\n    type: sql\n    query: select 1\n`)).rejects.toThrow(/connection/);
    // a statement that only becomes a write when its variables are in
    const r = await run(`tests:\n  - name: sneaky\n    type: sql\n    connection: ${conn}\n    query: "select 1 {{tail}}"\n`, {}, { tail: '; delete from orders' });
    expect(r.sneaky!.status).not.toBe('passed');
    expect(problem(r.sneaky!)).toMatch(/would change data/);
  });

  it('a writing step writes, asks on production, and uses a pool of its own kind', async () => {
    const [w] = await read(`tests:\n  - name: add\n    type: sql\n    connection: ${conn}\n    write: true\n    query: insert into orders values (9, 'cy', 1)\n`);
    expect(productionStep(w!, new VariableScope())).toEqual({ action: 'SQL statement "add"', changesData: true });
    const [q] = await read(`tests:\n  - name: q\n    type: sql\n    connection: ${conn}\n    query: select 1\n`);
    expect(productionStep(q!, new VariableScope()).changesData).toBe(false);
    const made: Array<{ url: string; readOnly: boolean }> = [];
    let ended = 0;
    const restore = setSqlPoolFactory('postgres', (url, o) => {
      made.push({ url, readOnly: o.readOnly });
      return { query: async (sql) => (/^insert/i.test(sql) ? { rows: [], rowCount: 1 } : { rows: [{ n: 1 }], rowCount: 1 }), end: async () => void ended++ };
    });
    try {
      const sqlPools = new SqlPools();
      const r = await run(
        `tests:\n  - name: add\n    type: sql\n    connection: ${conn}\n    write: true\n    query: insert into orders values (9, 'cy', 1)\n    assertions: [{ type: equals, path: $.rowCount, expected: 1 }]\n  - name: a\n    type: sql\n    connection: ${conn}\n    query: select 1 as n\n  - name: b\n    type: sql\n    connection: ${conn}\n    query: select 1 as n\n`,
        { sqlPools },
      );
      expect([r.add!.status, r.a!.status, r.b!.status]).toEqual(['passed', 'passed', 'passed']);
      // one pool that writes, one that reads: the two reading steps share theirs
      expect(made.map((m) => m.readOnly).sort()).toEqual([false, true]);
      await sqlPools.closeAll();
      expect(ended).toBe(2);
    } finally {
      restore();
    }
  });

  it('says where it sends, for the load safeguards', async () => {
    const [q] = await read(`tests:\n  - name: q\n    type: sql\n    connection: "{{DB}}"\n    query: select 1\n`);
    expect(samplerOf('sql')!.targets!(q!, (t) => t.replace('{{DB}}', conn))).toEqual(['http://127.0.0.1:5432/shop']);
  });
});

describe('tcp steps', () => {
  it('reads addresses', () => {
    expect(parseTcpAddress('localhost:6379')).toEqual({ host: 'localhost', port: 6379, tls: false });
    expect(parseTcpAddress('tls://db.example.com:443')).toEqual({ host: 'db.example.com', port: 443, tls: true });
    expect(parseTcpAddress('tcp://[::1]:9000')).toEqual({ host: '::1', port: 9000, tls: false });
    expect(parseTcpAddress('localhost')).toBeUndefined();
    expect(parseTcpAddress('host:99999')).toBeUndefined();
  });

  it('sends text or bytes and reads to a mark, a length or the end', async () => {
    const r = await run(
      `tests:
  - name: ping
    type: tcp
    address: "127.0.0.1:{{port}}"
    send: 'PING\\r\\n'
    read: { until: '\\r\\n' }
    extract: { answer: $.text }
    assertions: [{ type: contains, expected: PONG }]
  - name: split
    type: tcp
    address: "tcp://127.0.0.1:{{port}}"
    sendHex: "534c4f57 0d0a"
    read: { untilHex: "0d0a" }
    assertions: [{ type: equals, path: $.text, expected: "PART-TWO\\r\\n" }]
  - name: bytes
    type: tcp
    address: "127.0.0.1:{{port}}"
    sendBase64: QklOCg==
    read: { bytes: 4 }
    assertions:
      - { type: equals, path: $.hex, expected: deadbeef }
      - { type: equals, path: $.bytes, expected: 4 }
  - name: to the end
    type: tcp
    address: "127.0.0.1:{{port}}"
    send: "BYE\\n"
    assertions: [{ type: equals, path: $.text, expected: bye }]
  - name: mark from a variable
    type: tcp
    address: "127.0.0.1:{{port}}"
    send: "PING\\n"
    read: { until: "{{mark}}" }
    assertions: [{ type: equals, path: $.text, expected: PON }]
  - name: cut short
    type: tcp
    address: "127.0.0.1:{{port}}"
    send: "HALF\\n"
    read: { until: "\\r\\n" }
`,
      {},
      { port: String(tcpPort), mark: 'ON' },
    );
    for (const name of ['ping', 'split', 'bytes', 'to the end', 'mark from a variable']) expect([name, problem(r[name]!), r[name]!.status]).toEqual([name, '', 'passed']);
    expect(r.ping!.metadata).toMatchObject({ ended: 'mark', bytesSent: 6, bytesReceived: 6 });
    expect(typeof (r.ping!.metadata as { connectMs?: number }).connectMs).toBe('number');
    expect(r['cut short']!.status).toBe('failed');
    expect(problem(r['cut short']!)).toMatch(/closed the connection before the end mark/);
  });

  it('a closed port and a silent server are problems that say so', async () => {
    const closed = await run(`tests:\n  - name: nobody\n    type: tcp\n    address: 127.0.0.1:1\n    send: hi\n`);
    expect(closed.nobody!.status).not.toBe('passed');
    expect(closed.nobody!.error?.kind).toBe('NetworkError');
    const silent = await run(`tests:\n  - name: silent\n    type: tcp\n    timeout: 150\n    address: 127.0.0.1:${tcpPort}\n    send: "NOTHING\\n"\n    read: { bytes: 1 }\n`);
    expect(silent.silent!.status).not.toBe('passed');
    expect(problem(silent.silent!)).toMatch(/1 bytes|timed out|within/i);
    await expect(read(`tests:\n  - name: x\n    type: tcp\n    address: nowhere\n`)).rejects.toThrow(/host:port/);
    await expect(read(`tests:\n  - name: x\n    type: tcp\n    address: a:1\n    send: a\n    sendHex: "00"\n`)).rejects.toThrow(/one thing/);
  });

  it('runs under load, with its host in the safeguards', async () => {
    writeFileSync(join(dir, 'tcp-load.yaml'), `tests:\n  - name: ping\n    type: tcp\n    address: "127.0.0.1:${tcpPort}"\n    send: "PING\\n"\n    read: { until: "\\n" }\n    assertions: [{ type: contains, expected: PONG }]\n`);
    const snap = await runLoadTest({ target: { kind: 'flow', file: 'tcp-load.yaml' }, virtualUsers: 2, durationSec: 30, iterationsPerUser: 5 }, { services: { ...fakeServices({ timeoutMs: 5000 }), workspaceRoot: dir }, testsDir: dir });
    expect(snap.requests).toBe(10);
    expect(snap.errors).toBe(0);
    expect(snap.perRequest?.[0]).toMatchObject({ name: 'ping', requests: 10, errors: 0 });
  });
});

describe('command steps', () => {
  const step = (more = '') => `tests:\n  - name: say\n    type: command\n    command: node\n    args: ["-e", "process.stdin.on('data', d => console.log(JSON.stringify({ got: String(d), who: process.env.WHO, arg: process.argv[1] })))", "{{value}}"]\n    env: { WHO: "{{who}}" }\n    stdin: "{{value}}!"\n${more}`;

  it('is refused until this program and arguments are allowed', async () => {
    const blocked: string[] = [];
    const r = await run(step(), { onCommandBlocked: (c) => void blocked.push(c) }, { value: 'v', who: 'w' });
    expect(r.say!.status).not.toBe('passed');
    expect(problem(r.say!)).toMatch(/not allowed to run "node -e/);
    // the step sets an environment variable: the approval names it too
    expect(problem(r.say!)).toMatch(/sets the environment variable WHO/);
    expect(problem(r.say!)).toMatch(/testpion trust command --env WHO=\{\{who\}\} -- node/);
    expect(blocked).toEqual(['node']);
  });

  it('runs the program without a shell: arguments, environment, stdin, JSON output', async () => {
    const asked: string[][] = [];
    const r = await run(
      step(`    extract: { got: $.json.got }\n    assertions:\n      - { type: equals, path: $.exitCode, expected: 0 }\n      - { type: equals, path: $.json.who, expected: "me & you" }\n      - { type: equals, path: $.json.arg, expected: "a b; echo" }\n`),
      { commandAllowed: (c, a) => (asked.push([c, ...a]), true) },
      { value: 'a b; echo', who: 'me & you' },
    );
    expect(problem(r.say!)).toBe('');
    expect(r.say!.status).toBe('passed');
    // the decision is about the step as written, not about the values of a run
    expect(asked[0]![3]).toBe('{{value}}');
  });

  it('a non-zero exit fails the step unless a check looks at the exit code', async () => {
    const allow = { commandAllowed: () => true };
    const fail = await run(`tests:\n  - name: bad\n    type: command\n    command: node\n    args: ["-e", "console.error('went wrong'); process.exit(3)"]\n`, allow);
    expect(fail.bad!.status).toBe('failed');
    expect(problem(fail.bad!)).toMatch(/exit code 3: went wrong/);
    const meant = await run(`tests:\n  - name: bad\n    type: command\n    command: node\n    args: ["-e", "process.exit(3)"]\n    assertions: [{ type: equals, path: $.exitCode, expected: 3 }]\n`, allow);
    expect(meant.bad!.status).toBe('passed');
  });

  it('a missing program, a long run and a folder outside the workspace', async () => {
    const allow = { commandAllowed: () => true };
    const missing = await run(`tests:\n  - name: m\n    type: command\n    command: no-such-program-tp\n`, allow);
    expect(problem(missing.m!)).toMatch(/was not found/);
    const slow = await run(`tests:\n  - name: s\n    type: exec\n    timeout: 300\n    command: node\n    args: ["-e", "setTimeout(() => {}, 20000)"]\n`, allow);
    expect(slow.s!.status).not.toBe('passed');
    expect(problem(slow.s!)).toMatch(/did not end within 300 ms|timed out/i);
    const outside = await run(`tests:\n  - name: o\n    type: command\n    command: node\n    cwd: ..\n`, allow);
    expect(problem(outside.o!)).toMatch(/inside the workspace/);
    const inside = await run(`tests:\n  - name: i\n    type: command\n    command: node\n    cwd: scripts\n    args: ["-e", "console.log(process.cwd())"]\n    assertions: [{ type: contains, expected: scripts }]\n`, allow);
    expect(problem(inside.i!)).toBe('');
    await expect(read(`tests:\n  - name: x\n    type: command\n    command: echo hi\n    shell: true\n`)).rejects.toThrow(/never through a shell/);
  });

  it('always asks on a production environment', async () => {
    const [c] = await read(`tests:\n  - name: c\n    type: command\n    command: node\n`);
    expect(productionStep(c!, new VariableScope()).changesData).toBe(true);
  });
});

describe('realtime steps: what is measured', () => {
  it('times the connection and the first message, and stops when the messages asked for are there', async () => {
    const t0 = Date.now();
    const r = await run(
      `tests:\n  - name: echo\n    type: websocket\n    url: ws://127.0.0.1:${wsPort}\n    send: [hello]\n    waitMs: 4000\n    events: 1\n    assertions: [{ type: contains, expected: echo hello }]\n  - name: three\n    type: websocket\n    url: ws://127.0.0.1:${wsPort}\n    send: [three]\n    waitMs: 4000\n    events: 3\n`,
    );
    expect(problem(r.echo!)).toBe('');
    expect(r.three!.status).toBe('passed');
    // not the four seconds of the wait
    expect(Date.now() - t0).toBeLessThan(3500);
    const m = r.echo!.metadata as { connectMs: number; messageMs: number; sent: number; received: number };
    expect(m).toMatchObject({ sent: 1, received: 1 });
    expect(m.connectMs).toBeGreaterThanOrEqual(0);
    expect(m.messageMs).toBeGreaterThanOrEqual(0);
    expect((r.three!.metadata as { received: number }).received).toBe(3);
  });

  it('fewer messages than asked for fails the step', async () => {
    const r = await run(`tests:\n  - name: two\n    type: websocket\n    url: ws://127.0.0.1:${wsPort}\n    send: [hello]\n    waitMs: 200\n    events: 2\n`);
    expect(r.two!.status).toBe('failed');
    expect(problem(r.two!)).toMatch(/1 of 2 messages arrived within 200 ms/);
  });

  it('a load test reports the connection and the first message apart from the step', async () => {
    writeFileSync(join(dir, 'ws-load.yaml'), `tests:\n  - name: echo\n    type: websocket\n    url: ws://127.0.0.1:${wsPort}\n    send: [hello]\n    waitMs: 3000\n    events: 1\n`);
    const snap = await runLoadTest({ target: { kind: 'flow', file: 'ws-load.yaml' }, virtualUsers: 2, durationSec: 30, iterationsPerUser: 3 }, { services: { ...fakeServices({ timeoutMs: 5000 }), workspaceRoot: dir }, testsDir: dir });
    expect(snap.errors).toBe(0);
    expect(snap.realtime).toMatchObject({ sent: 6, received: 6 });
    expect(snap.realtime!.connect.count).toBe(6);
    expect(snap.realtime!.message.count).toBe(6);
  });
});
