import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { fakeServices } from '../helpers.js';
import { Tracer } from '../../packages/core/src/trace/tracer.js';
import { ftpSampler, parseFtpListing, parseFtpUrl } from '../../packages/core/src/samplers/ftp.js';
import { setDnsResolverForTests, setNetworkPolicy } from '../../packages/core/src/net/policy.js';

/**
 * A small FTP server: it reads commands line by line, keeps files in memory and opens a real passive data connection
 * for every listing and transfer. `seen` is every command it received, in order.
 */
interface FakeFtp {
  port: number;
  seen: string[];
  files: Map<string, Buffer>;
  dirs: Set<string>;
  /** The local ports data connections arrived on. */
  dataPorts: number[];
  close(): Promise<void>;
}

async function startFtp(opts: { mlsd?: boolean; epsv?: boolean; silent?: string; greeting?: string; epsvReply?: string; pasvReply?: string } = {}): Promise<FakeFtp> {
  const seen: string[] = [];
  const files = new Map<string, Buffer>([
    ['hello.txt', Buffer.from('hello, wörld\n')],
    ['photo.bin', Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x80])],
    ['big.txt', Buffer.from('x'.repeat(5000))],
  ]);
  const dirs = new Set<string>(['/exports']);
  const dataPorts: number[] = [];
  const sockets = new Set<Socket>();
  const servers = new Set<Server>();
  const keep = (s: Socket) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
    s.on('error', () => undefined);
  };
  const server = createServer((c) => {
    keep(c);
    let user = '';
    let renameFrom = '';
    let data: Promise<Socket> | undefined;
    const say = (text: string) => c.write(`${text}\r\n`);
    const passive = async (): Promise<number> => {
      const d = createServer();
      servers.add(d);
      await new Promise<void>((ok) => d.listen(0, '127.0.0.1', ok));
      data = new Promise<Socket>((ok) =>
        d.once('connection', (s) => {
          keep(s);
          dataPorts.push(s.localPort!);
          d.close();
          servers.delete(d);
          ok(s);
        }),
      );
      return (d.address() as AddressInfo).port;
    };
    const handle = async (line: string): Promise<void> => {
      seen.push(line);
      const sp = line.indexOf(' ');
      const verb = (sp < 0 ? line : line.slice(0, sp)).toUpperCase();
      const arg = sp < 0 ? '' : line.slice(sp + 1);
      if (verb === opts.silent) return;
      if (verb === 'USER') {
        user = arg;
        say('331 Password, please');
      } else if (verb === 'PASS') {
        // a reply of several lines; one of them starts with a number, and one with the code but no space after it
        if (user === 'anonymous' || (user === 'ada' && arg === 's3cret-pw')) c.write('230-Welcome\r\n 230 is not the end\r\n226 files here\r\n230-still going\r\n230 Signed in\r\n');
        else say(`530 Login incorrect (tried ${arg})`);
      } else if (verb === 'TYPE') say('200 Type set');
      else if (verb === 'CWD') say(dirs.has(arg) ? '250 OK' : '550 No such folder');
      else if (verb === 'FEAT') {
        if (opts.mlsd) c.write('211-Features:\r\n MLST type*;size*;modify*;\r\n UTF8\r\n211 End\r\n');
        else say('502 Not implemented');
      } else if (verb === 'EPSV') {
        if (opts.epsvReply) say(opts.epsvReply);
        else if (opts.epsv === false) say('500 Unknown command');
        else say(`229 Entering Extended Passive Mode (|||${await passive()}|)`);
      } else if (verb === 'PASV') {
        if (opts.pasvReply) return void say(opts.pasvReply);
        // the address is one the client must not connect to
        const p = await passive();
        say(`227 Entering Passive Mode (10,9,9,9,${p >> 8},${p & 255})`);
      } else if (verb === 'LIST' || verb === 'MLSD') {
        if (arg === 'nowhere') return void say('550 No such folder');
        const s = await data!;
        say('150 Here it comes');
        const lines =
          verb === 'MLSD'
            ? [
                'type=cdir;modify=20240102030405; .',
                'type=pdir;modify=20240102030405; ..',
                'type=file;size=14;modify=20240102030405; hello.txt',
                'type=dir;modify=20231231235959.123; sub folder',
                'type=OS.unix=symlink;; link',
              ]
            : [
                'total 8',
                '-rw-r--r--   1 ada  staff        14 Jan  2 03:04 hello.txt',
                'drwxr-xr-x   2 ada  staff      4096 Dec 31  2023 sub folder',
                'lrwxrwxrwx   1 ada  staff         9 Jan  2 03:04 link -> hello.txt',
              ];
        s.end(lines.join('\r\n') + '\r\n');
        say('226 Done');
      } else if (verb === 'RETR') {
        const f = files.get(arg);
        if (!f) return void say(`550 ${arg}: No such file`);
        const s = await data!;
        say('150 Opening');
        s.end(f);
        say('226 Transfer complete');
      } else if (verb === 'STOR') {
        if (arg.startsWith('readonly/')) return void say('553 Not allowed here');
        const s = await data!;
        say('150 Send it');
        const parts: Buffer[] = [];
        s.on('data', (d) => parts.push(d));
        await new Promise((ok) => s.once('end', ok));
        files.set(arg, Buffer.concat(parts));
        s.end();
        say('226 Stored');
      } else if (verb === 'DELE') say(files.delete(arg) ? '250 Deleted' : `550 ${arg}: No such file`);
      else if (verb === 'MKD') {
        dirs.add(arg);
        say(`257 "/home/ada/${arg.replace(/"/g, '""')}" created`);
      } else if (verb === 'RNFR') {
        renameFrom = arg;
        say(files.has(arg) ? '350 Ready for the new name' : `550 ${arg}: No such file`);
      } else if (verb === 'RNTO') {
        files.set(arg, files.get(renameFrom)!);
        files.delete(renameFrom);
        say('250 Renamed');
      } else if (verb === 'SIZE') say(files.has(arg) ? `213 ${files.get(arg)!.length}` : `550 ${arg}: No such file`);
      else if (verb === 'QUIT') c.end('221 Bye\r\n');
      else say('500 Unknown command');
    };
    let buf = '';
    let chain = Promise.resolve();
    c.on('data', (d) => {
      buf += d.toString('utf8');
      for (let at = buf.indexOf('\r\n'); at >= 0; at = buf.indexOf('\r\n')) {
        const line = buf.slice(0, at);
        buf = buf.slice(at + 2);
        chain = chain.then(() => handle(line)).catch(() => undefined);
      }
    });
    if (opts.greeting !== '') c.write(opts.greeting ?? '220-FakeFTP\r\n220 Ready\r\n');
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  return {
    port: (server.address() as AddressInfo).port,
    seen,
    files,
    dirs,
    dataPorts,
    close: async () => {
      for (const s of sockets) s.destroy();
      for (const d of servers) d.close();
      await new Promise((ok) => server.close(ok));
    },
  };
}

let ftp: FakeFtp | undefined;
afterEach(async () => {
  await ftp?.close();
  ftp = undefined;
});

const where = 'in step "x"';
const read = (raw: Record<string, unknown>) => ftpSampler.read(raw, where);
async function run(raw: Record<string, unknown>, o: { vars?: Record<string, string>; timeoutMs?: number; signal?: AbortSignal } = {}) {
  const svc = fakeServices({ timeoutMs: 5000, vars: o.vars });
  const test = { name: 'step', type: 'ftp', ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}), ...read(raw) };
  return ftpSampler.run(test as never, svc.vars, svc, new Tracer('t').start('step', 'internal'), o.signal ?? new AbortController().signal);
}
const url = (path = '') => `ftp://ada:s3cret-pw@127.0.0.1:${ftp!.port}${path}`;
const failed = (r: Awaited<ReturnType<typeof run>>) => r.checks?.find((c) => !c.passed)?.message ?? '';

describe('ftp steps: the step as written', () => {
  it('reads the url', () => {
    expect(parseFtpUrl('ftp://host')).toEqual({ host: 'host', port: 21, tls: false });
    expect(parseFtpUrl('ftps://ada:p%40ss@files.example:2121/out/2024')).toEqual({ host: 'files.example', port: 2121, tls: true, user: 'ada', password: 'p@ss', folder: '/out/2024' });
    expect(parseFtpUrl('ftp://[::1]:21/')).toEqual({ host: '::1', port: 21, tls: false });
    expect(parseFtpUrl('http://host')).toBeUndefined();
    expect(parseFtpUrl('host:21')).toBeUndefined();
  });

  it('keeps the fields of the step', () => {
    expect(read({ url: 'ftp://h', get: 'a.txt', maxBytes: 10, username: 'u', password: 'p', tls: true, insecure: true })).toEqual({
      url: 'ftp://h',
      user: 'u',
      password: 'p',
      tls: true,
      insecure: true,
      get: 'a.txt',
      maxBytes: 10,
    });
    expect(read({ url: '{{FTP}}', list: null })).toEqual({ url: '{{FTP}}', list: '' });
    expect(read({ url: 'ftp://h', put: { path: 'a', content: { a: 1 } } })).toEqual({ url: 'ftp://h', put: { path: 'a', content: '{"a":1}' } });
    expect(read({ url: 'ftp://h', rename: { from: 'a', to: 'b' } })).toEqual({ url: 'ftp://h', rename: { from: 'a', to: 'b' } });
  });

  it('refuses what is not a step, and says where', () => {
    expect(() => read({ get: 'a' })).toThrow(/needs url: ftp:\/\/host:21.*in step "x"/);
    expect(() => read({ url: 'sftp://u:secretpw@h', get: 'a' })).toThrow(/not "sftp:\/\/\*\*\*@h" in step "x"/);
    expect(() => read({ url: 'ftp://h' })).toThrow(/needs one of list, get, put, delete, mkdir, rename, size/);
    expect(() => read({ url: 'ftp://h', get: 'a', size: 'a' })).toThrow(/does one thing: get or size/);
    expect(() => read({ url: 'ftp://h', get: 'a', saveTo: 'out.bin' })).toThrow(/saveTo: is not supported/);
    expect(() => read({ url: 'ftp://h', get: '' })).toThrow(/get: is the path on the server/);
    expect(() => read({ url: 'ftp://h', put: { path: 'a' } })).toThrow(/content: \(text\) or contentBase64:/);
    expect(() => read({ url: 'ftp://h', put: { path: 'a', content: 'x', contentBase64: 'eA==' } })).toThrow(/one of them/);
    expect(() => read({ url: 'ftp://h', put: { path: 'a', contentBase64: 'not base64!' } })).toThrow(/bytes as base64/);
    expect(() => read({ url: 'ftp://h', put: { path: 'a', content: 'x', mode: 'ascii' } })).toThrow(/not mode/);
    expect(() => read({ url: 'ftp://h', rename: { from: 'a' } })).toThrow(/rename\.to is the new path/);
    expect(() => read({ url: 'ftp://h', get: 'a', maxBytes: 0 })).toThrow(/maxBytes: is the most bytes kept/);
    try {
      read({ url: 'ftp://h' });
    } catch (e) {
      expect((e as { kind: string }).kind).toBe('ConfigurationError');
    }
  });

  it('says what changes data and where it sends', () => {
    const changes = (raw: Record<string, unknown>) => ftpSampler.production!({ name: 's', type: 'ftp', ...read({ url: 'ftp://h', ...raw }) } as never, undefined as never).changesData;
    expect(changes({ list: '/' })).toBe(false);
    expect(changes({ get: 'a' })).toBe(false);
    expect(changes({ size: 'a' })).toBe(false);
    expect(changes({ put: { path: 'a', content: 'x' } })).toBe(true);
    expect(changes({ delete: 'a' })).toBe(true);
    expect(changes({ mkdir: 'a' })).toBe(true);
    expect(changes({ rename: { from: 'a', to: 'b' } })).toBe(true);
    expect(ftpSampler.targets!({ name: 's', type: 'ftp', url: 'ftp://u:p@{{host}}:2121/x', get: 'a' } as never, (t) => t.replace('{{host}}', 'files.example'))).toEqual(['http://files.example:2121']);
  });

  it('reads listings: MLSD, ls -l and DOS dir', () => {
    expect(parseFtpListing('type=cdir; .\r\ntype=file;size=14;modify=20240102030405; hello.txt\r\nType=dir;Modify=20231231235959.123; sub folder\r\n', true)).toEqual([
      { name: 'hello.txt', type: 'file', size: 14, modified: '2024-01-02T03:04:05Z' },
      { name: 'sub folder', type: 'dir', modified: '2023-12-31T23:59:59.123Z' },
    ]);
    expect(
      parseFtpListing(
        'total 8\n-rw-r--r-- 1 ada staff 14 Jan  2 03:04 hello.txt\ndrwxr-xr-x 2 ada staff 4096 Dec 31 2023 sub folder\nlrwxrwxrwx 1 ada staff 9 Jan 2 03:04 link -> hello.txt\ndrwxr-xr-x 2 ada staff 4096 Dec 31 2023 ..\n',
        false,
      ),
    ).toEqual([
      { name: 'hello.txt', type: 'file', size: 14, modified: 'Jan 2 03:04' },
      { name: 'sub folder', type: 'dir', size: 4096, modified: 'Dec 31 2023' },
      { name: 'link', type: 'link', size: 9, modified: 'Jan 2 03:04' },
    ]);
    expect(parseFtpListing('01-02-24  03:04PM       <DIR>          logs\r\n01-02-24  03:05PM                 1234 report.csv\r\nsomething else\r\n', false)).toEqual([
      { name: 'logs', type: 'dir', modified: '01-02-24 03:04PM' },
      { name: 'report.csv', type: 'file', size: 1234, modified: '01-02-24 03:05PM' },
      { name: 'something else', type: 'other' },
    ]);
  });
});

describe('ftp steps: against a server', () => {
  it('gets a text file: signs in, binary, EPSV, RETR, QUIT', async () => {
    ftp = await startFtp();
    const r = await run({ url: url(), get: 'hello.txt' });
    expect(r.ctx.status).toBe(200);
    expect(r.ctx.body).toEqual({ text: 'hello, wörld\n', bytes: 14 });
    expect(r.ctx.text).toBe('hello, wörld\n');
    expect(r.checks).toBeUndefined();
    expect(ftp.seen).toEqual(['USER ada', 'PASS s3cret-pw', 'TYPE I', 'EPSV', 'RETR hello.txt', 'QUIT']);
    expect(r.metadata).toMatchObject({ server: `ftp://127.0.0.1:${ftp.port}`, operation: 'get', path: 'hello.txt', user: 'ada', code: 226, tls: false, passive: 'EPSV', bytes: 14 });
    expect(r.input).toBe(`ftp://127.0.0.1:${ftp.port} · ada · get hello.txt`);
    expect(typeof r.ctx.latencyMs).toBe('number');
  });

  it('gets bytes as base64, and takes the user and password from the step and its variables', async () => {
    ftp = await startFtp();
    const r = await run({ url: 'ftp://127.0.0.1:{{port}}', user: '{{who}}', password: '{{pw}}', get: 'photo.bin' }, { vars: { port: String(ftp.port), who: 'ada', pw: 's3cret-pw' } });
    expect(r.ctx.body).toEqual({ base64: Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x80]).toString('base64'), bytes: 5 });
    expect(ftp.seen.slice(0, 2)).toEqual(['USER ada', 'PASS s3cret-pw']);
    expect(JSON.stringify(r)).not.toContain('s3cret-pw');
  });

  it('a file longer than maxBytes is a failed check with the first bytes', async () => {
    ftp = await startFtp();
    const r = await run({ url: url(), get: 'big.txt', maxBytes: 1000 });
    expect(r.ctx.status).toBe(200);
    expect(r.ctx.body).toEqual({ text: 'x'.repeat(1000), bytes: 1000, truncated: true });
    expect(failed(r)).toMatch(/big\.txt is longer than 1000 bytes.*Raise maxBytes/);
  });

  it('is anonymous without a user, and starts in the folder of the url', async () => {
    ftp = await startFtp();
    const r = await run({ url: `ftp://127.0.0.1:${ftp.port}/exports`, size: 'hello.txt' });
    expect(r.ctx.status).toBe(200);
    expect(r.ctx.body).toEqual({ path: 'hello.txt', size: 14 });
    expect(ftp.seen).toEqual(['USER anonymous', 'PASS anonymous@', 'TYPE I', 'CWD /exports', 'SIZE hello.txt', 'QUIT']);
    const missing = await run({ url: `ftp://127.0.0.1:${ftp.port}/nope`, size: 'hello.txt' });
    expect(missing.ctx.status).toBe(550);
    expect(failed(missing)).toMatch(/The folder \/nope of the url was refused/);
  });

  it('lists with MLSD when FEAT has it', async () => {
    ftp = await startFtp({ mlsd: true });
    const r = await run({ url: url(), list: 'docs' });
    expect(r.ctx.status).toBe(200);
    const body = r.ctx.body as { entries: unknown[]; raw: string };
    expect(body.entries).toEqual([
      { name: 'hello.txt', type: 'file', size: 14, modified: '2024-01-02T03:04:05Z' },
      { name: 'sub folder', type: 'dir', modified: '2023-12-31T23:59:59.123Z' },
      { name: 'link', type: 'link' },
    ]);
    expect(body.raw).toContain('type=file;size=14;modify=20240102030405; hello.txt');
    expect(ftp.seen).toEqual(['USER ada', 'PASS s3cret-pw', 'TYPE I', 'FEAT', 'EPSV', 'MLSD docs', 'QUIT']);
    expect(r.metadata).toMatchObject({ listing: 'MLSD', entries: 3 });
  });

  it('lists with LIST otherwise, and falls back to PASV without using the address it names', async () => {
    ftp = await startFtp({ epsv: false });
    const r = await run({ url: url(), list: '' });
    expect(r.ctx.status).toBe(200);
    expect((r.ctx.body as { entries: unknown[] }).entries).toEqual([
      { name: 'hello.txt', type: 'file', size: 14, modified: 'Jan 2 03:04' },
      { name: 'sub folder', type: 'dir', size: 4096, modified: 'Dec 31 2023' },
      { name: 'link', type: 'link', size: 9, modified: 'Jan 2 03:04' },
    ]);
    expect(ftp.seen).toEqual(['USER ada', 'PASS s3cret-pw', 'TYPE I', 'FEAT', 'EPSV', 'PASV', 'LIST', 'QUIT']);
    // the reply named 10.9.9.9; the data connection came to this server all the same
    expect(ftp.dataPorts).toHaveLength(1);
    expect(r.metadata).toMatchObject({ listing: 'LIST', passive: 'PASV' });
  });

  it('puts text and bytes', async () => {
    ftp = await startFtp();
    const text = await run({ url: url(), put: { path: 'in/{{name}}.csv', content: 'id,total\n{{id}},30\n' } }, { vars: { name: 'orders', id: '7' } });
    expect(text.ctx.status).toBe(200);
    expect(text.ctx.body).toEqual({ path: 'in/orders.csv', bytes: 14 });
    expect(ftp.files.get('in/orders.csv')!.toString()).toBe('id,total\n7,30\n');
    expect(ftp.seen).toEqual(['USER ada', 'PASS s3cret-pw', 'TYPE I', 'EPSV', 'STOR in/orders.csv', 'QUIT']);
    const bytes = await run({ url: url(), put: { path: 'raw.bin', contentBase64: Buffer.from([0, 1, 2, 0xff]).toString('base64') } });
    expect(bytes.ctx.body).toEqual({ path: 'raw.bin', bytes: 4 });
    expect([...ftp.files.get('raw.bin')!]).toEqual([0, 1, 2, 0xff]);
    const refused = await run({ url: url(), put: { path: 'readonly/a', content: 'x' } });
    expect(refused.ctx.status).toBe(553);
    expect(failed(refused)).toMatch(/Putting readonly\/a was refused by ftp:\/\/127\.0\.0\.1:\d+: 553 Not allowed here\. Check the path/);
  });

  it('deletes, makes a folder, renames and asks a size', async () => {
    ftp = await startFtp();
    const size = await run({ url: url(), size: 'big.txt' });
    expect(size.ctx.body).toEqual({ path: 'big.txt', size: 5000 });
    const renamed = await run({ url: url(), rename: { from: 'big.txt', to: 'small.txt' } });
    expect(renamed.ctx.status).toBe(200);
    expect(renamed.ctx.body).toEqual({ from: 'big.txt', to: 'small.txt' });
    expect(ftp.files.has('small.txt') && !ftp.files.has('big.txt')).toBe(true);
    expect(ftp.seen.slice(-3)).toEqual(['RNFR big.txt', 'RNTO small.txt', 'QUIT']);
    const made = await run({ url: url(), mkdir: 'new "one"' });
    expect(made.ctx.body).toEqual({ path: '/home/ada/new "one"' });
    expect(ftp.dirs.has('new "one"')).toBe(true);
    const gone = await run({ url: url(), delete: 'small.txt' });
    expect(gone.ctx.status).toBe(200);
    expect(gone.ctx.body).toEqual({ path: 'small.txt' });
    expect(ftp.files.has('small.txt')).toBe(false);
    expect(ftp.seen.slice(-2)).toEqual(['DELE small.txt', 'QUIT']);
  });

  it('a refusal of the server is a failed result with its code and its words', async () => {
    ftp = await startFtp();
    const r = await run({ url: url(), get: 'missing.txt' });
    expect(r.ctx.status).toBe(550);
    expect(r.ctx.body).toEqual({ code: 550, message: 'missing.txt: No such file' });
    expect(r.checks).toEqual([expect.objectContaining({ type: 'ftp', passed: false, source: 'deterministic', actual: 550 })]);
    expect(failed(r)).toMatch(/Getting missing\.txt was refused.*550 missing\.txt: No such file/);
    expect(ftp.seen[ftp.seen.length - 1]).toBe('QUIT');
    for (const raw of [{ delete: 'missing.txt' }, { size: 'missing.txt' }, { rename: { from: 'missing.txt', to: 'b' } }, { list: 'nowhere' }])
      expect((await run({ url: url(), ...raw })).ctx.status).toBe(550);
  });

  it('a wrong password is a failed result, and the password is nowhere in it', async () => {
    ftp = await startFtp();
    const r = await run({ url: `ftp://ada@127.0.0.1:${ftp.port}`, password: '{{pw}}', get: 'hello.txt' }, { vars: { pw: 'wrong-pass-123' } });
    expect(r.ctx.status).toBe(530);
    expect(failed(r)).toMatch(/Signing in as ada was refused.*530 Login incorrect.*Check the user and the password/);
    // (the server repeats the password in its reply: it is masked)
    expect(JSON.stringify(r)).not.toContain('wrong-pass-123');
    expect(ftp.seen).toEqual(['USER ada', 'PASS wrong-pass-123', 'QUIT']);
    const inUrl = await run({ url: `ftp://ada:other-pass-456@127.0.0.1:${ftp.port}`, get: 'hello.txt' });
    expect(inUrl.ctx.status).toBe(530);
    expect(JSON.stringify(inUrl)).not.toContain('other-pass-456');
  });

  it('a server that does not take the connection is a failed result', async () => {
    ftp = await startFtp({ greeting: '421 Too many users\r\n' });
    const r = await run({ url: url(), get: 'hello.txt' });
    expect(r.ctx.status).toBe(421);
    expect(failed(r)).toMatch(/The connection was refused.*421 Too many users.*try again later/);
    expect(ftp.seen).toEqual([]);
  });

  it('a line break in a path is refused before anything is sent', async () => {
    ftp = await startFtp();
    await expect(run({ url: url(), delete: '{{p}}' }, { vars: { p: 'a\r\nDELE hello.txt' } })).rejects.toMatchObject({ kind: 'ValidationError', message: expect.stringMatching(/line break/) });
    expect(ftp.seen).toEqual([]);
    expect(ftp.files.has('hello.txt')).toBe(true);
  });

  it('times out, is cancelled, and says so when nobody listens', async () => {
    ftp = await startFtp({ silent: 'RETR' });
    const t0 = Date.now();
    await expect(run({ url: url(), get: 'hello.txt' }, { timeoutMs: 300 })).rejects.toMatchObject({ kind: 'TimeoutError', message: expect.stringMatching(/did not answer RETR within 300 ms/) });
    expect(Date.now() - t0).toBeLessThan(4000);
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 100);
    await expect(run({ url: url(), get: 'hello.txt' }, { signal: stop.signal })).rejects.toMatchObject({ kind: 'CancelledError' });
    await ftp.close();
    ftp = await startFtp({ greeting: '' });
    await expect(run({ url: url(), get: 'hello.txt' }, { timeoutMs: 300 })).rejects.toMatchObject({ kind: 'TimeoutError', message: expect.stringMatching(/did not greet/) });
    await expect(run({ url: 'ftp://127.0.0.1:1', get: 'a' })).rejects.toMatchObject({ kind: 'NetworkError' });
    await expect(run({ url: '{{nothing}}', get: 'a' })).rejects.toMatchObject({ kind: 'ConfigurationError' });
  });

  it('what is not an FTP server is said so', async () => {
    ftp = await startFtp({ greeting: 'HTTP/1.1 400 Bad Request\r\n\r\n' });
    await expect(run({ url: url(), get: 'hello.txt' })).rejects.toMatchObject({ kind: 'NetworkError', message: expect.stringMatching(/did not answer as an FTP server/) });
  });
});

describe('ftp steps: a server that is wrong, and what is kept out of the results', () => {
  const failed = (r: Awaited<ReturnType<typeof run>>) => r.checks?.find((c) => !c.passed)?.message ?? '';

  it('a passive port that is no port is a failed result with the server’s words, not an error of the program', async () => {
    ftp = await startFtp({ epsvReply: '229 Entering Extended Passive Mode (|||99999|)' });
    const epsv = await run({ url: `ftp://127.0.0.1:${ftp.port}`, get: 'hello.txt' });
    expect(epsv.ctx.status).toBe(229);
    expect(failed(epsv)).toMatch(/Passive mode \(EPSV names a port that is not one\) was refused by ftp:\/\/127\.0\.0\.1:\d+: 229 Entering Extended Passive Mode/);
    expect(ftp.seen).toContain('QUIT');
    expect(ftp.seen).not.toContain('RETR hello.txt');
    await ftp.close();
    for (const reply of ['227 Entering Passive Mode (127,0,0,1,999,999)', '227 Entering Passive Mode (127,0,0,1,0,0)', '227 Entering Passive Mode (127,0,0,1,256,1)']) {
      ftp = await startFtp({ epsv: false, pasvReply: reply });
      const pasv = await run({ url: `ftp://127.0.0.1:${ftp.port}`, list: '' });
      expect(pasv.ctx.status).toBe(227);
      expect(failed(pasv)).toMatch(/PASV names a port that is not one/);
      await ftp.close();
    }
    ftp = undefined;
  });

  it('a url that is refused is shown without its password, also when the password has a / or an @ in it', () => {
    for (const url of ['ftp://bob:pa/ss-w0rd@files.example.com', 'ftp://bob:se/cr@t-w0rd@files.example.com']) {
      let message = '';
      try {
        read({ url, list: '' });
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).toMatch(/url: is ftp:\/\/host:port\/folder or ftps:\/\/…, not "ftp:\/\/\*\*\*@files\.example\.com/);
      expect(message).not.toMatch(/pa\/|se\/|w0rd/);
    }
  });

  it('a password too short for the redactor is taken out of what the server says', async () => {
    ftp = await startFtp();
    const r = await run({ url: `ftp://ada:pw1@127.0.0.1:${ftp.port}`, list: '' });
    expect(r.ctx.status).toBe(530);
    expect(ftp.seen).toContain('PASS pw1');
    expect(failed(r)).toMatch(/530 Login incorrect \(tried \*\*\*\)/);
    expect(JSON.stringify(r)).not.toContain('pw1');
  });

  it('the name is looked up under the network policy when the connection is made: a name that answers differently then is refused', async () => {
    ftp = await startFtp();
    const asked: string[] = [];
    try {
      // without the policy the name is this computer, through the engine's own lookup
      setDnsResolverForTests((host, options, cb) => {
        asked.push(host);
        if ((options as { all?: boolean }).all) cb(null, [{ address: '127.0.0.1', family: 4 }]);
        else cb(null, '127.0.0.1', 4);
      });
      const ok = await run({ url: `ftp://files.tp-test.example:${ftp.port}`, get: 'hello.txt' });
      expect(ok.ctx.status).toBe(200);
      expect(asked).toContain('files.tp-test.example');
      // with it: a public address when the url is checked, a private one when the connection is made (DNS rebinding)
      let calls = 0;
      setDnsResolverForTests((_host, options, cb) => {
        const address = calls++ ? '127.0.0.1' : '93.184.216.34';
        if ((options as { all?: boolean }).all) cb(null, [{ address, family: 4 }]);
        else cb(null, address, 4);
      });
      setNetworkPolicy({ blockPrivateNetworks: true });
      ftp.seen.length = 0;
      await expect(run({ url: `ftp://files.tp-test.example:${ftp.port}`, get: 'hello.txt' })).rejects.toMatchObject({
        kind: 'NetworkError',
        message: expect.stringMatching(/Blocked by the network policy: files\.tp-test\.example \(127\.0\.0\.1\)/),
      });
      expect(calls).toBeGreaterThanOrEqual(2);
      expect(ftp.seen).toEqual([]);
    } finally {
      setNetworkPolicy({ blockPrivateNetworks: false });
      setDnsResolverForTests();
    }
  });
});
