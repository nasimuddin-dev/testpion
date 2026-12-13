import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { fakeServices, waitFor } from '../helpers.js';
import { setDnsResolverForTests } from '../../packages/core/src/net/policy.js';
import { Tracer } from '../../packages/core/src/index.js';
import { encodeCommands, isReadOnlyRedis, parseRedisAddress, parseResp, redisSampler, RespError, RespReader, splitCommand } from '../../packages/core/src/samplers/redis.js';

/*
 * A small Redis: it reads what a client sends as Redis reads it (lists of bulk texts, by their lengths) and keeps every
 * command of every connection, so a test sees the client's bytes were right.
 */
const PASSWORD = 'correct-horse-battery';
let server: Server;
let port: number;
const sockets = new Set<Socket>();
/** Every command received, in order, with the connection it came on. */
let received: Array<{ conn: number; words: string[] }> = [];
/** The bytes of each connection as they came. */
let rawOf = new Map<number, Buffer>();
const store = new Map<string, string>();
const subscribers: Array<{ socket: Socket; channel?: string; pattern?: string }> = [];
let requirePassword = false;

/** The commands in `buf` that are whole, and the rest. A byte that is not the protocol throws. */
function readCommands(buf: Buffer): { commands: string[][]; rest: Buffer } {
  const commands: string[][] = [];
  let at = 0;
  for (;;) {
    let p = at;
    const line = () => {
      const eol = buf.indexOf('\r\n', p);
      if (eol < 0) return undefined;
      const text = buf.toString('latin1', p, eol);
      p = eol + 2;
      return text;
    };
    const head = line();
    if (head === undefined) break;
    if (!/^\*\d+$/.test(head)) throw new Error(`not a command: ${JSON.stringify(head)}`);
    const words: string[] = [];
    let whole = true;
    for (let i = 0; i < Number(head.slice(1)); i++) {
      const len = line();
      if (len === undefined) {
        whole = false;
        break;
      }
      if (!/^\$\d+$/.test(len)) throw new Error(`not a bulk text: ${JSON.stringify(len)}`);
      const n = Number(len.slice(1));
      if (buf.length < p + n + 2) {
        whole = false;
        break;
      }
      if (buf.toString('latin1', p + n, p + n + 2) !== '\r\n') throw new Error('a bulk text does not end where its length says');
      words.push(buf.toString('utf8', p, p + n));
      p += n + 2;
    }
    if (!whole) break;
    commands.push(words);
    at = p;
  }
  return { commands, rest: buf.subarray(at) };
}

const bulk = (s: string | null) => (s === null ? '$-1\r\n' : `$${Buffer.byteLength(s)}\r\n${s}\r\n`);
const array = (items: string[]) => `*${items.length}\r\n${items.join('')}`;
const globToRegex = (g: string) => new RegExp(`^${g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);

function answer(s: Socket, state: { authed: boolean; db: number }, w: string[]): void {
  const name = w[0]!.toUpperCase();
  if (name === 'AUTH') {
    const pass = w[w.length - 1];
    if (pass === PASSWORD && (w.length === 2 || w[1] === 'tester')) {
      state.authed = true;
      s.write('+OK\r\n');
    } else s.write(`-WRONGPASS invalid username-password pair (got ${pass})\r\n`);
    return;
  }
  if (requirePassword && !state.authed) return void s.write('-NOAUTH Authentication required.\r\n');
  switch (name) {
    case 'SELECT':
      if (Number(w[1]) < 16) {
        state.db = Number(w[1]);
        s.write('+OK\r\n');
      } else s.write('-ERR DB index is out of range\r\n');
      return;
    case 'PING':
      return void s.write('+PONG\r\n');
    case 'ECHO':
      return void s.write(bulk(w[1]!));
    case 'SET':
      store.set(`${state.db}:${w[1]}`, w[2]!);
      return void s.write('+OK\r\n');
    case 'GET':
      return void s.write(bulk(store.get(`${state.db}:${w[1]}`) ?? null));
    case 'MGET':
      return void s.write(array(w.slice(1).map((k) => bulk(store.get(`${state.db}:${k}`) ?? null))));
    case 'INCR': {
      const n = Number(store.get(`${state.db}:${w[1]}`) ?? 0) + 1;
      if (!Number.isInteger(n)) return void s.write('-ERR value is not an integer or out of range\r\n');
      store.set(`${state.db}:${w[1]}`, String(n));
      return void s.write(`:${n}\r\n`);
    }
    case 'NESTED':
      return void s.write(`*4\r\n:7\r\n$-1\r\n*2\r\n$1\r\na\r\n*-1\r\n$0\r\n\r\n`);
    case 'BIN':
      return void s.write(Buffer.concat([Buffer.from('$4\r\n'), Buffer.from([0xff, 0xfe, 0x00, 0x01]), Buffer.from('\r\n')]));
    case 'SPLIT': {
      // one reply in three parts, cut inside a length, a text and a line end
      const whole = `*2\r\n$11\r\nhello world\r\n:42\r\n`;
      s.write(whole.slice(0, 6));
      setTimeout(() => s.write(whole.slice(6, 15)), 15);
      setTimeout(() => s.write(whole.slice(15)), 30);
      return;
    }
    case 'RESP3':
      return void s.write(`*7\r\n_\r\n,3.5\r\n(123456789012345678901234567890\r\n=7\r\ntxt:abc\r\n~2\r\n+x\r\n+y\r\n|1\r\n+ttl\r\n:5\r\n$2\r\nhi\r\n%2\r\n+a\r\n:1\r\n+b\r\n#t\r\n`);
    case 'SILENT':
      return;
    case 'HANGUP':
      return void s.end();
    case 'GARBAGE':
      return void s.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    case 'LEAK':
      return void s.write(bulk(`the password is ${PASSWORD}`));
    case 'PUBLISH': {
      const to = subscribers.filter((x) => (x.channel !== undefined ? x.channel === w[1] : globToRegex(x.pattern!).test(w[1]!)));
      for (const x of to) x.socket.write(x.channel !== undefined ? array([bulk('message'), bulk(w[1]!), bulk(w[2]!)]) : array([bulk('pmessage'), bulk(x.pattern!), bulk(w[1]!), bulk(w[2]!)]));
      return void s.write(`:${to.length}\r\n`);
    }
    case 'SUBSCRIBE':
    case 'PSUBSCRIBE':
      if (w[1] === 'forbidden') return void s.write('-NOPERM this user has no permissions to access one of the channels\r\n');
      for (const c of w.slice(1)) {
        subscribers.push(name === 'SUBSCRIBE' ? { socket: s, channel: c } : { socket: s, pattern: c });
        s.write(array([bulk(name.toLowerCase()), bulk(c), `:${subscribers.filter((x) => x.socket === s).length}\r\n`]));
      }
      return;
    default:
      s.write(`-ERR unknown command '${w[0]}'\r\n`);
  }
}

beforeAll(async () => {
  let n = 0;
  server = createServer((s) => {
    const conn = ++n;
    const state = { authed: false, db: 0 };
    let buf: Buffer = Buffer.alloc(0);
    sockets.add(s);
    s.on('close', () => {
      sockets.delete(s);
      for (let i = subscribers.length - 1; i >= 0; i--) if (subscribers[i]!.socket === s) subscribers.splice(i, 1);
    });
    s.on('error', () => undefined);
    s.on('data', (d) => {
      rawOf.set(conn, Buffer.concat([rawOf.get(conn) ?? Buffer.alloc(0), d]));
      const r = readCommands(Buffer.concat([buf, d]));
      buf = r.rest;
      for (const words of r.commands) {
        received.push({ conn, words });
        answer(s, state, words);
      }
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  for (const s of sockets) s.destroy();
  await new Promise((ok) => server.close(ok));
});
beforeEach(() => {
  received = [];
  rawOf = new Map();
  store.clear();
  requirePassword = false;
});

const WHERE = 'in t.yaml';
const read = (raw: Record<string, unknown>) => redisSampler.read(raw, WHERE);
async function run(raw: Record<string, unknown>, o: { vars?: Record<string, string>; timeoutMs?: number; signal?: AbortSignal } = {}) {
  const svc = fakeServices({ vars: o.vars, timeoutMs: 5000 });
  const tracer = new Tracer('t', svc.redactor);
  const test = { name: 'step', type: 'redis', ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}), ...read(raw) };
  const result = await redisSampler.run(test as never, svc.vars, svc, tracer.start('step', 'internal'), o.signal ?? new AbortController().signal);
  return { ...result, body: result.ctx.body as Record<string, unknown>, spans: tracer.trace.spans, test };
}
const words = () => received.map((r) => r.words);
const url = () => `redis://127.0.0.1:${port}`;

describe('the Redis protocol', () => {
  it('writes commands as lists of bulk texts, lengths in bytes', () => {
    expect(encodeCommands([['SET', 'k', 'héllo']]).toString('utf8')).toBe('*3\r\n$3\r\nSET\r\n$1\r\nk\r\n$6\r\nhéllo\r\n');
    expect(encodeCommands([['PING'], ['GET', '']]).toString()).toBe('*1\r\n$4\r\nPING\r\n*2\r\n$3\r\nGET\r\n$0\r\n\r\n');
  });

  it('reads every RESP2 reply, and says when one is not all there', () => {
    const one = (text: string) => parseResp(Buffer.from(text))?.value;
    expect(one('+OK\r\n')).toBe('OK');
    expect(one(':-12\r\n')).toBe(-12);
    expect(one(':9007199254740993\r\n')).toBe('9007199254740993');
    expect((one('$5\r\nhello\r\n') as Buffer).toString()).toBe('hello');
    expect((one('$0\r\n\r\n') as Buffer).length).toBe(0);
    expect(one('$-1\r\n')).toBeNull();
    expect(one('*-1\r\n')).toBeNull();
    expect(one('*0\r\n')).toEqual([]);
    const e = one('-ERR nope\r\n');
    expect(e).toBeInstanceOf(RespError);
    expect((e as RespError).message).toBe('ERR nope');
    expect(one('*2\r\n:1\r\n*1\r\n+a\r\n')).toEqual([1, ['a']]);
    // a bulk text may hold a line end: its length says where it stops
    const r = parseResp(Buffer.from('$4\r\na\r\nb\r\n+next\r\n'));
    expect((r!.value as Buffer).toString()).toBe('a\r\nb');
    expect(r!.next).toBe(10);
    for (const part of ['', '+O', '$5\r\nhel', '$5\r\nhello', '$5\r\nhello\r', '*2\r\n:1\r\n', '*2\r\n:1\r\n$3\r\nab']) expect(parseResp(Buffer.from(part))).toBeUndefined();
    expect(() => parseResp(Buffer.from('HTTP/1.1 200 OK\r\n'))).toThrow(/Redis protocol/);
    expect(() => parseResp(Buffer.from('$abc\r\n'))).toThrow(/length/);
  });

  it('reads the RESP3 kinds too', () => {
    const one = (text: string) => parseResp(Buffer.from(text))?.value;
    expect(one('_\r\n')).toBeNull();
    expect(one('#t\r\n')).toBe(true);
    expect(one('#f\r\n')).toBe(false);
    expect(one(',1.5\r\n')).toBe(1.5);
    expect(one(',inf\r\n')).toBe(Infinity);
    expect(one('(12\r\n')).toBe(12);
    expect((one('=7\r\ntxt:abc\r\n') as Buffer).toString()).toBe('abc');
    expect(one('!9\r\nERR blob!\r\n')).toBeInstanceOf(RespError);
    expect(one('~2\r\n:1\r\n:2\r\n')).toEqual([1, 2]);
    expect(one('>2\r\n+message\r\n+x\r\n')).toEqual(['message', 'x']);
    expect(one('%1\r\n+k\r\n:1\r\n')).toEqual({ k: 1 });
    expect(one('|1\r\n+ttl\r\n:5\r\n+value\r\n')).toBe('value');
  });

  it('splits a command written as a text, quotes and variables kept together', () => {
    expect(splitCommand('GET key')).toEqual(['GET', 'key']);
    expect(splitCommand('  SET  greeting "hello world"  ')).toEqual(['SET', 'greeting', 'hello world']);
    expect(splitCommand(`SET k 'it is "so"' ""`)).toEqual(['SET', 'k', 'it is "so"', '']);
    expect(splitCommand('SET k "a\\"b\\n"')).toEqual(['SET', 'k', 'a"b\n']);
    expect(splitCommand('SET {{ the key }} pre{{v}}post')).toEqual(['SET', '{{ the key }}', 'pre{{v}}post']);
    expect(splitCommand('SET k "never closed')).toBeUndefined();
  });

  it('reads an address', () => {
    expect(parseRedisAddress('redis://localhost')).toEqual({ host: 'localhost', port: 6379, tls: false });
    expect(parseRedisAddress('rediss://ada:p%40ss@cache.example.com:6380/3')).toEqual({ host: 'cache.example.com', port: 6380, tls: true, username: 'ada', password: 'p@ss', db: 3 });
    expect(parseRedisAddress('redis://:secret@[::1]:7000')).toEqual({ host: '::1', port: 7000, tls: false, password: 'secret' });
    expect(parseRedisAddress('cache:6379')).toEqual({ host: 'cache', port: 6379, tls: false });
    expect(parseRedisAddress('redis://host/notanumber')).toBeUndefined();
    expect(parseRedisAddress('http://host:6379')).toBeUndefined();
  });
});

describe('redis steps: what a step may say', () => {
  it('refuses a step that cannot run, with the place', () => {
    expect(() => read({ command: 'PING' })).toThrow(/needs url: .* in t\.yaml$/);
    expect(() => read({ url: 'nowhere', command: 'PING' })).toThrow(/redis:\/\/.* in t\.yaml$/);
    expect(() => read({ url: 'redis://h:1' })).toThrow(/does one thing: command, commands, publish or subscribe in t\.yaml$/);
    expect(() => read({ url: 'redis://h:1', command: 'PING', publish: { channel: 'a', message: 'b' } })).toThrow(/not command and publish/);
    expect(() => read({ url: 'redis://h:1', command: 'SET k "open' })).toThrow(/quote that never closes/);
    expect(() => read({ url: 'redis://h:1', command: [] })).toThrow(/is a Redis command/);
    expect(() => read({ url: 'redis://h:1', command: ['SET', 'k', null] })).toThrow(/empty \(null\)/);
    expect(() => read({ url: 'redis://h:1', commands: 'PING' })).toThrow(/list of commands/);
    expect(() => read({ url: 'redis://h:1', commands: [['PING'], ''] })).toThrow(/commands\[1\]/);
    expect(() => read({ url: 'redis://h:1', db: 'one', command: 'PING' })).toThrow(/number of a database/);
    expect(() => read({ url: 'redis://h:1', publish: { message: 'x' } })).toThrow(/needs channel/);
    expect(() => read({ url: 'redis://h:1', publish: { channel: 'c' } })).toThrow(/needs message/);
    expect(() => read({ url: 'redis://h:1', subscribe: {} })).toThrow(/needs channels/);
    expect(() => read({ url: 'redis://h:1', subscribe: { channels: ['a'], count: 2 } })).toThrow(/not count/);
    expect(() => read({ url: 'redis://h:1', subscribe: { channels: ['a'], messages: 0 } })).toThrow(/how many messages/);
    expect(() => read({ url: 'redis://h:1', subscribe: { channels: ['a'], forMs: -1 } })).toThrow(/how long to listen/);
    // a password in a refused address is not repeated
    expect(() => read({ url: 'redis://u:hunter2secret@h:1/x', command: 'PING' })).toThrow(expect.objectContaining({ message: expect.not.stringContaining('hunter2secret') }));
  });

  it('keeps the step as the engine runs it', () => {
    expect(read({ address: ' cache:6379 ', user: 'ada', password: '{{pw}}', database: 2, tls: true, insecure: true, command: 'GET "a b"' })).toEqual({
      address: 'cache:6379',
      username: 'ada',
      password: '{{pw}}',
      db: 2,
      tls: true,
      insecure: true,
      command: ['GET', 'a b'],
    });
    expect(read({ url: '{{REDIS_URL}}', db: '{{db}}', commands: [['SET', 'n', 5, true], 'GET n'] })).toEqual({
      address: '{{REDIS_URL}}',
      db: '{{db}}',
      commands: [
        ['SET', 'n', '5', 'true'],
        ['GET', 'n'],
      ],
    });
    expect(read({ url: 'redis://h:1', publish: { channel: 'jobs', message: { id: 7 } } })).toEqual({ address: 'redis://h:1', publish: { channel: 'jobs', message: '{"id":7}' } });
    expect(read({ url: 'redis://h:1', subscribe: { channel: 'a', pattern: 'b.*', messages: 2, forMs: 50 } })).toEqual({
      address: 'redis://h:1',
      subscribe: { channels: ['a'], patterns: ['b.*'], messages: 2, forMs: 50 },
    });
  });

  it('says what changes data and where it sends', () => {
    const svc = fakeServices({ vars: { verb: 'del', host: 'cache.internal' } });
    const production = (raw: Record<string, unknown>) => redisSampler.production!({ name: 's', type: 'redis', ...read(raw) } as never, svc.vars).changesData;
    expect(production({ url: 'redis://h:1', command: 'get k' })).toBe(false);
    expect(production({ url: 'redis://h:1', commands: ['MGET a b', 'TTL a', 'HGETALL h', 'LRANGE l 0 -1', 'SMEMBERS s', 'ZRANGE z 0 -1', 'DBSIZE', 'INFO', 'CONFIG GET maxmemory'] })).toBe(false);
    expect(production({ url: 'redis://h:1', commands: ['GET a', 'SET a 1'] })).toBe(true);
    expect(production({ url: 'redis://h:1', command: 'CONFIG SET maxmemory 1' })).toBe(true);
    expect(production({ url: 'redis://h:1', command: '{{verb}} k' })).toBe(true);
    expect(production({ url: 'redis://h:1', command: 'FLUSHALL' })).toBe(true);
    expect(production({ url: 'redis://h:1', publish: { channel: 'c', message: 'm' } })).toBe(true);
    expect(production({ url: 'redis://h:1', subscribe: { channels: ['c'] } })).toBe(false);
    expect(isReadOnlyRedis(['scan', '0'])).toBe(true);
    expect(isReadOnlyRedis(['EVAL', 'return 1', '0'])).toBe(false);
    const targets = (raw: Record<string, unknown>) => redisSampler.targets!({ name: 's', type: 'redis', ...read(raw) } as never, (t) => svc.vars.resolve(t));
    expect(targets({ url: 'rediss://u:p@{{host}}:6380/2', command: 'PING' })).toEqual(['http://cache.internal:6380']);
    expect(targets({ url: 'redis://[::1]:6379', command: 'PING' })).toEqual(['http://[::1]:6379']);
  });
});

describe('redis steps against a server', () => {
  it('sends one command and gives its reply', async () => {
    const set = await run({ url: url(), command: ['SET', 'order:{{id}}', '{{payload}}'] }, { vars: { id: '7', payload: 'two words, and a "quote"' } });
    expect(set.ctx.status).toBe(200);
    expect(set.body).toEqual({ reply: 'OK' });
    expect(set.checks).toBeUndefined();
    // the server read exactly one command: a value with spaces is one word
    expect(words()).toEqual([['SET', 'order:7', 'two words, and a "quote"']]);
    expect(rawOf.get(received[0]!.conn)!.toString()).toBe('*3\r\n$3\r\nSET\r\n$7\r\norder:7\r\n$24\r\ntwo words, and a "quote"\r\n');
    expect(set.input).toContain(`redis://127.0.0.1:${port} · SET order:7`);
    expect(set.metadata).toMatchObject({ address: `redis://127.0.0.1:${port}`, commands: 1 });
    expect(set.spans.find((s) => s.name === 'redis SET')?.status).toBe('ok');

    const get = await run({ url: url(), command: 'GET order:7' });
    expect(get.body.reply).toBe('two words, and a "quote"');
    expect(JSON.parse(get.ctx.text!)).toEqual(get.body);
    expect((await run({ url: url(), command: 'GET missing' })).body.reply).toBeNull();
    expect((await run({ url: url(), command: 'INCR hits' })).body.reply).toBe(1);
    expect((await run({ address: `127.0.0.1:${port}`, command: 'ECHO "héllo wörld"' })).body.reply).toBe('héllo wörld');
  });

  it('sends a pipeline together and gives each reply', async () => {
    const r = await run({ url: url(), commands: [['SET', 'a', '1'], 'INCR a', ['MGET', 'a', 'nope'], 'NESTED'] });
    expect(r.body).toEqual({ reply: [7, null, ['a', null], ''], replies: ['OK', 2, ['2', null], [7, null, ['a', null], '']] });
    expect(words()).toEqual([['SET', 'a', '1'], ['INCR', 'a'], ['MGET', 'a', 'nope'], ['NESTED']]);
    // one connection carried them all
    expect(new Set(received.map((x) => x.conn)).size).toBe(1);
    expect(r.metadata).toMatchObject({ commands: 4 });
  });

  it('reads a reply that comes in parts, bytes that are not text, and RESP3', async () => {
    expect((await run({ url: url(), command: 'SPLIT' })).body.reply).toEqual(['hello world', 42]);
    expect((await run({ url: url(), command: 'BIN' })).body.reply).toEqual({ base64: Buffer.from([0xff, 0xfe, 0x00, 0x01]).toString('base64'), binary: true });
    expect((await run({ url: url(), command: 'RESP3' })).body.reply).toEqual([null, 3.5, '123456789012345678901234567890', 'abc', ['x', 'y'], 'hi', { a: 1, b: true }]);
  });

  it('signs in and chooses the database first', async () => {
    requirePassword = true;
    const r = await run({ url: `redis://tester:{{REDIS_PASSWORD}}@127.0.0.1:${port}/3`, command: 'SET k v' }, { vars: { REDIS_PASSWORD: PASSWORD } });
    expect(r.body.reply).toBe('OK');
    expect(words()).toEqual([
      ['AUTH', 'tester', PASSWORD],
      ['SELECT', '3'],
      ['SET', 'k', 'v'],
    ]);
    expect(store.get('3:k')).toBe('v');
    expect(r.metadata).toMatchObject({ address: `redis://127.0.0.1:${port}/3` });

    received = [];
    await run({ address: `127.0.0.1:${port}`, password: '{{pw}}', db: '{{db}}', command: 'GET k' }, { vars: { pw: PASSWORD, db: '0' } });
    // (a password alone signs in the default user; database 0 needs no SELECT)
    expect(words()).toEqual([
      ['AUTH', PASSWORD],
      ['GET', 'k'],
    ]);
  });

  it('never shows the password', async () => {
    requirePassword = true;
    const r = await run({ url: `redis://tester:${PASSWORD}@127.0.0.1:${port}`, command: 'LEAK' });
    // (the body is what the checks read; what is kept and shown is masked)
    expect(r.body.reply).toContain(PASSWORD);
    for (const text of [r.input, r.output, JSON.stringify(r.metadata), JSON.stringify(r.spans)]) expect(text).not.toContain(PASSWORD);
    expect(r.output).toContain('the password is');

    // a wrong password: the server repeats it in its answer, the error does not
    const wrong = await run({ url: `redis://tester:not-the-password@127.0.0.1:${port}`, command: 'PING' }).catch((e: Error) => e);
    expect(wrong).toMatchObject({ kind: 'AuthenticationError' });
    expect((wrong as Error).message).toMatch(/refused the sign-in of tester: WRONGPASS/);
    expect((wrong as Error).message).not.toContain('not-the-password');
    // nothing was sent after the refused sign-in
    expect(words().filter((w) => w[0] !== 'AUTH' && w[0] !== 'LEAK')).toEqual([]);

    // AUTH written as a command of the step is not shown either
    const own = await run({ address: `127.0.0.1:${port}`, commands: [['AUTH', PASSWORD], 'PING'] });
    expect(own.body.replies).toEqual(['OK', 'PONG']);
    expect(own.input).toContain('AUTH *** ; PING');
  });

  it('a database the server does not have is an error, and nothing else is sent', async () => {
    const e = await run({ url: `${url()}/99`, command: 'SET k v' }).catch((x: Error) => x);
    expect(e).toMatchObject({ kind: 'ValidationError' });
    expect((e as Error).message).toMatch(/did not open database 99: ERR DB index is out of range/);
    expect(words()).toEqual([['SELECT', '99']]);
  });

  it('an error reply is a failed check with status 500, not a thrown error', async () => {
    const r = await run({ url: url(), command: 'BOOM now' });
    expect(r.ctx.status).toBe(500);
    expect(r.body).toEqual({ reply: { error: "ERR unknown command 'BOOM'" } });
    expect(r.checks).toEqual([expect.objectContaining({ passed: false, source: 'deterministic', message: "Redis answered an error to BOOM: ERR unknown command 'BOOM'" })]);
    expect(r.spans.find((s) => s.name === 'redis BOOM')?.status).toBe('error');

    const p = await run({ url: url(), commands: ['SET n abc', 'INCR n', 'GET n'] });
    expect(p.ctx.status).toBe(500);
    expect(p.body.replies).toEqual(['OK', { error: 'ERR value is not an integer or out of range' }, 'abc']);
    expect(p.checks).toHaveLength(1);
    expect(p.checks![0]!.message).toMatch(/command 2 \(INCR\)/);

    requirePassword = true;
    const noauth = await run({ url: url(), command: 'GET k' });
    expect(noauth.ctx.status).toBe(500);
    expect(noauth.body.reply).toEqual({ error: 'NOAUTH Authentication required.' });
  });

  it('publishes, and a subscription hears it', async () => {
    const listening = run({ url: url(), subscribe: { channels: ['jobs', 'other'], patterns: ['news.*'], messages: 3 } });
    await waitFor(() => subscribers.length === 3, 5000, 'the subscription');
    expect(words()).toEqual([
      ['SUBSCRIBE', 'jobs', 'other'],
      ['PSUBSCRIBE', 'news.*'],
    ]);
    const first = await run({ url: url(), publish: { channel: '{{channel}}', message: { id: 7, note: 'two words' } } }, { vars: { channel: 'jobs' } });
    expect(first.body).toEqual({ reply: 1 });
    expect(words().slice(2)).toEqual([['PUBLISH', 'jobs', '{"id":7,"note":"two words"}']]);
    expect((await run({ url: url(), publish: { channel: 'nobody', message: 'x' } })).body.reply).toBe(0);
    await run({ url: url(), publish: { channel: 'news.sport', message: 'goal' } });
    await run({ url: url(), publish: { channel: 'other', message: 'last' } });
    const heard = await listening;
    expect(heard.ctx.status).toBe(200);
    expect(heard.body).toEqual({
      reply: 3,
      messages: [
        { channel: 'jobs', message: '{"id":7,"note":"two words"}' },
        { pattern: 'news.*', channel: 'news.sport', message: 'goal' },
        { channel: 'other', message: 'last' },
      ],
    });
    expect(heard.checks).toBeUndefined();
    expect(heard.metadata).toMatchObject({ messages: 3 });
    // the connection is closed when the step ends
    await waitFor(() => subscribers.length === 0, 5000, 'the subscription to end');
  });

  it('a subscription with forMs ends then with what came', async () => {
    const quiet = await run({ url: url(), subscribe: { channels: ['quiet'], forMs: 120 } });
    expect(quiet.body).toEqual({ reply: 0, messages: [] });
    expect(quiet.checks).toBeUndefined();

    const listening = run({ url: url(), subscribe: { channels: ['few'], messages: 2, forMs: 400 } });
    await waitFor(() => subscribers.some((s) => s.channel === 'few'), 5000, 'the subscription');
    await run({ url: url(), publish: { channel: 'few', message: 'only one' } });
    const few = await listening;
    expect(few.body.messages).toEqual([{ channel: 'few', message: 'only one' }]);
    expect(few.checks).toEqual([expect.objectContaining({ passed: false, message: '1 of 2 messages came within 400 ms' })]);

    const refused = await run({ url: url(), subscribe: { channels: ['forbidden'] } });
    expect(refused.ctx.status).toBe(500);
    expect(refused.checks![0]!.message).toMatch(/refused the subscription: NOPERM/);
  });

  it('refuses a command whose answers never end', async () => {
    await expect(run({ url: url(), command: 'SUBSCRIBE jobs' })).rejects.toMatchObject({ kind: 'ConfigurationError', message: expect.stringMatching(/use subscribe:/) });
    expect(words()).toEqual([]);
  });

  it('times out, is cancelled, and says when the server is not there or not Redis', async () => {
    const t0 = Date.now();
    const slow = await run({ url: url(), command: 'SILENT' }, { timeoutMs: 150 }).catch((e: Error) => e);
    expect(slow).toMatchObject({ kind: 'TimeoutError' });
    expect((slow as Error).message).toBe(`redis://127.0.0.1:${port} did not answer SILENT within 150 ms`);
    expect(Date.now() - t0).toBeLessThan(4000);

    const nobody = await run({ url: url(), subscribe: { channels: ['silence'] } }, { timeoutMs: 150 }).catch((e: Error) => e);
    expect(nobody).toMatchObject({ kind: 'TimeoutError', message: expect.stringMatching(/did not send a message on silence within 150 ms/) });

    const stop = new AbortController();
    const cancelled = run({ url: url(), command: 'SILENT' }, { signal: stop.signal }).catch((e: Error) => e);
    await waitFor(() => words().length === 2, 5000, 'the command');
    stop.abort();
    expect(await cancelled).toMatchObject({ kind: 'CancelledError' });

    expect(await run({ url: url(), command: 'HANGUP' }).catch((e: Error) => e)).toMatchObject({
      kind: 'NetworkError',
      message: expect.stringMatching(/closed the connection before it could answer HANGUP/),
    });
    expect(await run({ url: url(), command: 'GARBAGE' }).catch((e: Error) => e)).toMatchObject({ kind: 'ValidationError', message: expect.stringMatching(/did not answer in the Redis protocol/) });
    expect(await run({ url: 'redis://127.0.0.1:1', command: 'PING' }).catch((e: Error) => e)).toMatchObject({ kind: 'NetworkError' });
    await expect(run({ url: '{{nowhere}}', command: 'PING' })).rejects.toMatchObject({ kind: 'ConfigurationError', message: expect.stringMatching(/is not redis:\/\/host:port/) });
    await expect(run({ url: url(), username: 'ada', command: 'PING' })).rejects.toMatchObject({ kind: 'ConfigurationError', message: expect.stringMatching(/username without a password/) });
  });
});

describe('the replies of a Redis connection, as they come in pieces', () => {
  it('gives in any pieces what reading the bytes whole gives', () => {
    const buf = Buffer.from('*3\r\n%2\r\n+a\r\n:1\r\n$1\r\nb\r\n*2\r\n$5\r\nhello\r\n_\r\n|1\r\n+ttl\r\n:3\r\n$4\r\na\r\nb\r\n~0\r\n+next\r\n-ERR no\r\n');
    const whole: unknown[] = [];
    let at = 0;
    for (let r = parseResp(buf, at); r; r = parseResp(buf, at)) {
      whole.push(r.value);
      at = r.next;
    }
    expect(at).toBe(buf.length);
    expect(whole).toHaveLength(3);
    expect(whole[0]).toEqual([{ a: 1, b: [Buffer.from('hello'), null] }, Buffer.from('a\r\nb'), []]);
    for (const size of [1, 2, 3, 7, 1000]) {
      const reader = new RespReader();
      const got: unknown[] = [];
      for (let i = 0; i < buf.length; i += size) got.push(...reader.push(Buffer.from(buf.subarray(i, i + size))));
      expect(got).toEqual(whole);
      expect(reader.held).toBe(0);
    }
  });

  it('reads a long list that comes in a thousand pieces once, not a thousand times from its start', () => {
    const entries = 200_000;
    const buf = Buffer.from(`*${entries}\r\n${':7\r\n'.repeat(entries)}+after\r\n`);
    const reader = new RespReader();
    const got: unknown[] = [];
    const t0 = Date.now();
    const size = Math.ceil(buf.length / 1000);
    for (let i = 0; i < buf.length; i += size) {
      got.push(...reader.push(buf.subarray(i, i + size)));
      // (what is read into the list still counts as held, so the limit of a reply holds for a list too)
      if (!got.length) expect(reader.held).toBe(Math.min(buf.length, i + size));
    }
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(got).toHaveLength(2);
    expect(got[0]).toHaveLength(entries);
    expect(got[1]).toBe('after');
  });

  it('keeps a key whatever its name, and refuses a text or a line that is longer than the step takes', () => {
    const map = parseResp(Buffer.from('%2\r\n+__proto__\r\n+x\r\n+constructor\r\n:1\r\n'))!.value as Record<string, unknown>;
    expect(Object.entries(map)).toEqual([
      ['__proto__', 'x'],
      ['constructor', 1],
    ]);
    expect(Object.getPrototypeOf(map)).toBe(Object.prototype);
    expect(() => new RespReader().push(Buffer.from('$99999999999\r\nabc'))).toThrow(/a text of 99999999999 bytes, more than the 33554432 this step takes/);
    expect(() => new RespReader().push(Buffer.from(`+${'a'.repeat(70_000)}`))).toThrow(/a line that never ends/);
    // a long text is waited for without reading its start again: nothing comes until it is whole
    const reader = new RespReader();
    expect(reader.push(Buffer.from('$10\r\n01234'))).toEqual([]);
    expect(reader.push(Buffer.from('5678'))).toEqual([]);
    expect(reader.push(Buffer.from('9\r\n:1\r\n'))).toEqual([Buffer.from('0123456789'), 1]);
  });

  it('a forMs that is not shorter than the time limit of the step is refused before anything is sent', async () => {
    await expect(run({ url: url(), subscribe: { channels: ['c'], forMs: 300 } }, { timeoutMs: 200 })).rejects.toMatchObject({
      kind: 'ConfigurationError',
      message: 'subscribe.forMs of "step" is 300 ms, but the step may take 200 ms at most: raise timeoutMs above forMs',
    });
    expect(words()).toEqual([]);
  });
});

describe('the connection of a redis step', () => {
  it('looks its host up through the network policy (the answer the policy checked is the one it connects to)', async () => {
    const asked: string[] = [];
    setDnsResolverForTests((host, options, cb) => {
      asked.push(host);
      if ((options as { all?: boolean }).all) cb(null, [{ address: '127.0.0.1', family: 4 }] as never);
      else cb(null, '127.0.0.1', 4);
    });
    try {
      await run({ url: `redis://cache.internal.test:${port}`, command: 'GET nothing' });
      expect(asked).toContain('cache.internal.test');
      expect(words()).toEqual([['GET', 'nothing']]);
    } finally {
      setDnsResolverForTests();
    }
  });
});
