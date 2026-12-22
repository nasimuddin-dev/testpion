// Review of 2026-12-17, the HTTP client: body files on a shared server, credentials across a redirect, NTLM without a
// challenge, Digest beside other schemes, an AWS signature of a file body, cookie prefixes.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { join } from 'node:path';
import { CookieJar, executeHttp, parseDigestChallenge, parseSetCookieHeader, setNetworkPolicy, signAwsV4 } from '../../packages/core/src/index.js';
import { prepareHttpRequest } from '../../packages/core/src/protocols/http/client.js';
import { afterRedirect } from '../../packages/core/src/protocols/http/fast-send.js';
import { tempDir } from '../helpers.js';

interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
}
let a: Server;
let b: Server;
let A = '';
let B = '';
const seenA: Seen[] = [];
const seenB: Seen[] = [];
const read = (req: IncomingMessage) =>
  new Promise<string>((r) => {
    let t = '';
    req.on('data', (c) => (t += c));
    req.on('end', () => r(t));
  });
beforeAll(async () => {
  // A: where the request is written for. /go leaves for B, /stay moves on A, /echo answers what it got
  a = createServer(async (req, res) => {
    const body = await read(req);
    seenA.push({ method: req.method!, url: req.url!, headers: req.headers, body });
    if (req.url === '/go') return void res.writeHead(302, { location: `${B}/landing` }).end();
    if (req.url === '/stay') return void res.writeHead(302, { location: '/echo' }).end();
    res.writeHead(200, { 'content-type': 'text/plain' }).end(`${req.method} ${body}`);
  });
  b = createServer(async (req, res) => {
    seenB.push({ method: req.method!, url: req.url!, headers: req.headers, body: await read(req) });
    res.writeHead(200, { 'content-type': 'text/plain' }).end('landed');
  });
  await new Promise<void>((r) => a.listen(0, '127.0.0.1', () => r()));
  await new Promise<void>((r) => b.listen(0, '127.0.0.1', () => r()));
  A = `http://127.0.0.1:${(a.address() as { port: number }).port}`;
  B = `http://127.0.0.1:${(b.address() as { port: number }).port}`;
});
afterAll(async () => {
  for (const s of [a, b]) {
    s.closeAllConnections();
    await new Promise<void>((r) => s.close(() => r()));
  }
});
afterEach(() => {
  seenA.length = 0;
  seenB.length = 0;
});

describe('credentials and a redirect to another origin', () => {
  const request = (path: string, settings: Record<string, unknown> = {}) => ({
    method: 'GET',
    url: `${A}${path}`,
    headers: [
      { key: 'Cookie', value: 'session=abc' },
      { key: 'Proxy-Authorization', value: 'Basic cHJveHk=' },
      { key: 'X-Trace', value: 'kept' },
    ],
    auth: { type: 'apiKey' as const, key: 'X-API-Key', value: 'k-123', in: 'header' as const },
    settings: { disableCookieJar: false, ...settings },
  });

  for (const withJar of [false, true]) {
    const jarOf = () => {
      if (!withJar) return undefined;
      const jar = new CookieJar();
      jar.set({ name: 'fromjar', value: '1', domain: '127.0.0.1' });
      return jar;
    };
    const mode = withJar ? 'with a cookie jar' : 'without a cookie jar';

    it(`${mode}: the request’s own Cookie, its API key and Proxy-Authorization stay behind`, async () => {
      const { response } = await executeHttp(request('/go'), { cookieJar: jarOf(), timeoutMs: 5000 });
      expect(response.bodyPreview).toBe('landed');
      expect(response.redirected).toBe(true);
      expect(response.url).toBe(`${B}/landing`);
      expect(seenA[0]!.headers['x-api-key']).toBe('k-123');
      expect(seenA[0]!.headers.cookie).toContain('session=abc');
      const h = seenB[0]!.headers;
      expect(h['x-api-key']).toBeUndefined();
      expect(h['proxy-authorization']).toBeUndefined();
      expect(h.authorization).toBeUndefined();
      // what the jar holds for the new address still goes; the request's own cookie does not
      expect(h.cookie).toBe(withJar ? 'fromjar=1' : undefined);
      expect(h['x-trace']).toBe('kept');
    });

    it(`${mode}: a redirect on the same origin keeps them`, async () => {
      await executeHttp(request('/stay'), { cookieJar: jarOf(), timeoutMs: 5000 });
      const h = seenA[1]!.headers;
      expect(seenA[1]!.url).toBe('/echo');
      expect(h['x-api-key']).toBe('k-123');
      expect(h.cookie).toContain('session=abc');
      expect(h['proxy-authorization']).toBe('Basic cHJveHk=');
    });

    it(`${mode}: "follow the Authorization header" sends them along`, async () => {
      await executeHttp(request('/go', { followAuthorizationHeader: true }), { cookieJar: jarOf(), timeoutMs: 5000 });
      const h = seenB[0]!.headers;
      expect(h['x-api-key']).toBe('k-123');
      expect(h.cookie).toContain('session=abc');
    });
  }

  it('a Bearer token and the session token of an AWS signature stay behind too', async () => {
    await executeHttp(
      { method: 'GET', url: `${A}/go`, auth: { type: 'awsv4', accessKey: 'AKIDEXAMPLE', secretKey: 's', sessionToken: 'session-token', region: 'us-east-1', service: 'execute-api' } },
      { timeoutMs: 5000 },
    );
    expect(seenA[0]!.headers['x-amz-security-token']).toBe('session-token');
    expect(seenB[0]!.headers['x-amz-security-token']).toBeUndefined();
    expect(seenB[0]!.headers.authorization).toBeUndefined();
  });

  it('redirects are not followed when the request says so', async () => {
    const { response } = await executeHttp(request('/go', { followRedirects: false }), { timeoutMs: 5000 });
    expect(response.status).toBe(302);
    expect(seenB).toHaveLength(0);
  });

  it('the fast sender of a load test follows the same rule', () => {
    const spec = {
      method: 'GET',
      url: `${A}/go`,
      headers: [
        { key: 'Cookie', value: 's=1' },
        { key: 'X-Trace', value: 'kept' },
      ],
      cookies: [{ key: 'c', value: '1' }],
    };
    const away = afterRedirect(spec, 302, `${B}/landing`, A);
    expect(away.headers).toEqual([{ key: 'X-Trace', value: 'kept' }]);
    expect(away.cookies).toBeUndefined();
    const here = afterRedirect(spec, 302, `${A}/echo`, A);
    expect(here.headers).toHaveLength(2);
    expect(here.cookies).toHaveLength(1);
  });
});

describe('NTLM where the server does not challenge', () => {
  it('the request is sent with its body (the first NTLM message goes without one)', async () => {
    const { response } = await executeHttp(
      { method: 'POST', url: `${A}/echo`, body: { type: 'text', content: 'hello' }, auth: { type: 'ntlm', username: 'User', password: 'Password', domain: 'Domain' } },
      { timeoutMs: 5000 },
    );
    expect(response.bodyPreview).toBe('POST hello');
    // the answer is to the request as it was written: no NTLM message on it
    expect(seenA.at(-1)!.body).toBe('hello');
    expect(seenA.at(-1)!.headers.authorization).toBeUndefined();
  });

  it('a request without a body is not sent twice', async () => {
    await executeHttp({ method: 'GET', url: `${A}/echo`, auth: { type: 'ntlm', username: 'User', password: 'Password' } }, { timeoutMs: 5000 });
    expect(seenA).toHaveLength(1);
  });
});

describe('a Digest challenge beside other schemes', () => {
  it('is found after another scheme, and keeps its own realm', () => {
    expect(parseDigestChallenge('Basic realm="plain", Digest realm="api", nonce="n1", qop="auth", opaque="o"')).toEqual({ realm: 'api', nonce: 'n1', qop: 'auth', opaque: 'o' });
    expect(parseDigestChallenge('Negotiate, NTLM, Digest realm="api", nonce="n1"')).toEqual({ realm: 'api', nonce: 'n1' });
    expect(parseDigestChallenge('Basic dXNlcg==, Digest realm="api", nonce="n1"')).toEqual({ realm: 'api', nonce: 'n1' });
  });

  it('is not changed by a scheme that follows it', () => {
    expect(parseDigestChallenge('Digest realm="api", nonce="n1", algorithm=SHA-256, Basic realm="plain"')).toEqual({ realm: 'api', nonce: 'n1', algorithm: 'SHA-256' });
    // of two Digest challenges the first is answered
    expect(parseDigestChallenge('Digest realm="api", nonce="n1", Digest realm="api", nonce="n2", algorithm=MD5')).toEqual({ realm: 'api', nonce: 'n1' });
  });

  it('a comma inside a quoted value is part of the value; a header without Digest is none', () => {
    expect(parseDigestChallenge('Digest realm="a, b", nonce="x\\"y", qop="auth,auth-int"')).toEqual({ realm: 'a, b', nonce: 'x"y', qop: 'auth,auth-int' });
    expect(parseDigestChallenge('Digest realm="solo", nonce="n"')).toEqual({ realm: 'solo', nonce: 'n' });
    expect(parseDigestChallenge('Basic realm="Digest realm"')).toBeUndefined();
    expect(parseDigestChallenge(null)).toBeUndefined();
  });

  it('a server that offers Basic and Digest is answered with Digest', async () => {
    const srv = createServer((req, res) => {
      if (!/^Digest /.test(req.headers.authorization ?? '')) return void res.writeHead(401, { 'www-authenticate': ['Basic realm="plain"', 'Digest realm="api", nonce="abc", qop="auth"'] }).end();
      res.end(/realm="api"/.test(req.headers.authorization!) ? 'in' : 'wrong realm');
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    try {
      const { response } = await executeHttp(
        { method: 'GET', url: `http://127.0.0.1:${(srv.address() as { port: number }).port}/x`, auth: { type: 'digest', username: 'u', password: 'p' } },
        { timeoutMs: 5000 },
      );
      expect(response.status).toBe(200);
      expect(response.bodyPreview).toBe('in');
    } finally {
      srv.closeAllConnections();
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});

describe('files as a request body', () => {
  const tmp = tempDir('tp-bodyfile-');
  const inside = join(tmp.real, 'user');
  mkdirSync(inside, { recursive: true });
  const mine = join(inside, 'mine.bin');
  const theirs = join(tmp.real, 'server-secret.txt');
  writeFileSync(mine, 'my own file');
  writeFileSync(theirs, 'TOP SECRET');
  afterAll(() => {
    setNetworkPolicy({ allowLocalFiles: true, localFileRoots: undefined });
    tmp.cleanup();
  });
  const refused = /does not read or write files on its own computer/;

  it('a shared server sends only files of the user’s own folder', async () => {
    setNetworkPolicy({ allowLocalFiles: false, localFileRoots: [inside] });
    try {
      await expect(executeHttp({ method: 'POST', url: `${A}/echo`, body: { type: 'binary', filePath: theirs } }, { timeoutMs: 5000 })).rejects.toThrow(refused);
      await expect(executeHttp({ method: 'POST', url: `${A}/echo`, body: { type: 'multipart', fields: [{ key: 'f', value: theirs, kind: 'file' }] } }, { timeoutMs: 5000 })).rejects.toThrow(refused);
      expect(seenA).toHaveLength(0);
      const { response } = await executeHttp({ method: 'POST', url: `${A}/echo`, body: { type: 'binary', filePath: mine } }, { timeoutMs: 5000 });
      expect(response.bodyPreview).toBe('POST my own file');
    } finally {
      setNetworkPolicy({ allowLocalFiles: true, localFileRoots: undefined });
    }
  });

  it('the desktop sends the file the person picked', async () => {
    const { response } = await executeHttp({ method: 'POST', url: `${A}/echo`, body: { type: 'binary', filePath: theirs } }, { timeoutMs: 5000 });
    expect(response.bodyPreview).toBe('POST TOP SECRET');
  });

  it('an AWS signature of a file body signs its bytes (only S3 takes an unsigned payload)', async () => {
    const auth = { type: 'awsv4' as const, accessKey: 'AKIDEXAMPLE', secretKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY', region: 'us-east-1', service: 'execute-api' };
    const p = await prepareHttpRequest({ method: 'PUT', url: 'https://api.example.com/upload', body: { type: 'binary', filePath: mine }, auth });
    const stamp = p.headers.get('x-amz-date')!;
    const at = new Date(stamp.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, '$1-$2-$3T$4:$5:$6Z'));
    const expected = new Headers({ 'content-type': 'application/octet-stream' });
    signAwsV4('PUT', new URL('https://api.example.com/upload'), expected, Buffer.from('my own file'), auth, at);
    expect(p.headers.get('authorization')).toBe(expected.get('authorization'));
    // the file itself is what is sent
    expect(p.body).toBeInstanceOf(Blob);
    // S3: as before
    const s3 = await prepareHttpRequest({ method: 'PUT', url: 'https://bucket.s3.amazonaws.com/key', body: { type: 'binary', filePath: mine }, auth: { ...auth, service: 's3' } });
    expect(s3.headers.get('x-amz-content-sha256')).toBe('UNSIGNED-PAYLOAD');
  });
});

describe('cookie rules', () => {
  it('__Secure- and __Host- cookies are kept only as their prefix promises', () => {
    expect(parseSetCookieHeader('__Secure-id=1; Path=/', 'https://shop.example/')).toBeUndefined();
    expect(parseSetCookieHeader('__Secure-id=1; Secure', 'https://shop.example/')?.name).toBe('__Secure-id');
    expect(parseSetCookieHeader('__Host-id=1; Path=/', 'https://shop.example/')).toBeUndefined();
    expect(parseSetCookieHeader('__Host-id=1; Secure; Path=/; Domain=shop.example', 'https://shop.example/')).toBeUndefined();
    expect(parseSetCookieHeader('__Host-id=1; Secure; Path=/account', 'https://shop.example/')).toBeUndefined();
    expect(parseSetCookieHeader('__Host-id=1; Secure; Path=/', 'https://shop.example/')).toMatchObject({ name: '__Host-id', hostOnly: true, path: '/' });
    // an ordinary cookie is as before
    expect(parseSetCookieHeader('id=1', 'http://shop.example/a/b')).toMatchObject({ name: 'id', path: '/a' });
  });

  it('an answer over plain http does not replace or delete a Secure cookie', () => {
    const jar = new CookieJar();
    jar.storeFromResponse('https://shop.example/', ['sid=real; Secure; Path=/']);
    expect(jar.storeFromResponse('http://shop.example/', ['sid=forged; Path=/'])).toBe(0);
    expect(jar.storeFromResponse('http://shop.example/', ['sid=; Max-Age=0; Path=/'])).toBe(0);
    expect(jar.storeFromResponse('http://sub.shop.example/', ['sid=forged; Domain=shop.example; Path=/'])).toBe(0);
    expect(jar.headerFor('https://shop.example/')).toBe('sid=real');
    // another name, and https itself, are as before
    expect(jar.storeFromResponse('http://shop.example/', ['other=1'])).toBe(1);
    expect(jar.storeFromResponse('https://shop.example/', ['sid=new; Secure; Path=/'])).toBe(1);
    expect(jar.headerFor('https://shop.example/')).toContain('sid=new');
  });
});
