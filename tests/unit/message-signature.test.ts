import { createHash, createHmac, createPublicKey, constants, generateKeyPairSync, verify } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { executeHttp, prepareHttpRequest } from '../../packages/core/src/protocols/http/client.js';
import { parseComponents, redactSignatureBase, signMessage, type MessageSignatureAuth } from '../../packages/core/src/protocols/http/message-signature.js';
import { jwkThumbprint } from '../../packages/core/src/protocols/http/oauth-dpop.js';
import { literalAuthSecrets } from '../../packages/core/src/eval/security.js';
import { Redactor } from '../../packages/core/src/util/redact.js';

/* The example keys and request of RFC 9421, appendix B. */
const RFC_SECRET = 'uzvJfB4u3N0Jy4T7NZ75MDVcr8zSTInedJtkgcu46YW4XByzNJjxBdtjUkdJPBtbmHhIDi6pcl8jsasjlTMtDQ==';
const RFC_ED25519 = '-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIJ+DYvh6SEqVTm50DFtMDoQikTmiCqirVv9mWG9qfSnF\n-----END PRIVATE KEY-----\n';
const rfcHeaders = () => new Headers({ date: 'Tue, 20 Apr 2021 02:07:55 GMT', 'content-type': 'application/json' });
const RFC_URL = new URL('https://example.com/foo?param=Value&Pet=dog');
const RFC_BODY = '{"hello": "world"}';
const AT = { created: 1618884473 };

const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const pem = (k: { export(o: { type: 'pkcs8'; format: 'pem' }): string | Buffer }) => String(k.export({ type: 'pkcs8', format: 'pem' }));

describe('the examples of RFC 9421', () => {
  it('HMAC with a shared secret (B.2.5)', async () => {
    const h = rfcHeaders();
    const { base } = await signMessage('POST', RFC_URL, h, RFC_BODY, { type: 'httpsig', algorithm: 'hmac-sha256', secret: RFC_SECRET, secretIsBase64: true, keyId: 'test-shared-secret', components: 'date, @authority, content-type', digest: 'none', label: 'sig-b25' }, AT);
    expect(base).toBe('"date": Tue, 20 Apr 2021 02:07:55 GMT\n"@authority": example.com\n"content-type": application/json\n"@signature-params": ("date" "@authority" "content-type");created=1618884473;keyid="test-shared-secret"');
    expect(h.get('signature-input')).toBe('sig-b25=("date" "@authority" "content-type");created=1618884473;keyid="test-shared-secret"');
    expect(h.get('signature')).toBe('sig-b25=:pxcQw6G3AjtMBQjwo8XzkZf/bws5LelbaMk5rGIGtE8=:');
    expect(h.has('content-digest')).toBe(false);
  });

  it('Ed25519 (B.2.6), with the length of the body, which only the connection adds', async () => {
    const h = rfcHeaders();
    await signMessage('POST', RFC_URL, h, RFC_BODY, { type: 'httpsig', privateKey: RFC_ED25519, keyId: 'test-key-ed25519', components: 'date @method @path @authority content-type content-length', digest: 'none', label: 'sig-b26' }, AT);
    expect(h.get('signature')).toBe('sig-b26=:wqcAqbmYJ2ji2glfAMaRy4gruYYnx2nEFN2HN6jrnDnQCK1u02Gb04v9EDgwUPiu4A0w6vuQv5lIp5WPpBKRCw==:');
  });

  it('the digest of the body (B.2: sha-512)', async () => {
    const h = rfcHeaders();
    await signMessage('POST', RFC_URL, h, RFC_BODY, { type: 'httpsig', privateKey: RFC_ED25519, digest: 'sha-512' }, AT);
    expect(h.get('content-digest')).toBe('sha-512=:WZDPaVn/7XgHaAy8pmojAkGWoRx2UFChF41A2svX+TaPm+AbwAgBWnrIiYllu7BNNyealdVLvRwEmTHWXvJwew==:');
    expect(h.get('signature-input')).toContain('("@method" "@target-uri" "content-digest");');
  });

  it('the parts of an address (2.2)', async () => {
    const line = async (url: string, components: string) => (await signMessage('GET', new URL(url), new Headers(), undefined, { type: 'httpsig', privateKey: RFC_ED25519, components }, AT)).base.split('\n')[0];
    expect(await line('https://www.Example.com:443/path?param=value#here', '@target-uri')).toBe('"@target-uri": https://www.example.com/path?param=value');
    expect(await line('http://www.example.com:8080/path', '@authority')).toBe('"@authority": www.example.com:8080');
    expect(await line('http://www.example.com/path?param=value', '@scheme')).toBe('"@scheme": http');
    expect(await line('https://www.example.com/path?param=value', '@request-target')).toBe('"@request-target": /path?param=value');
    expect(await line('https://www.example.com/path?param=value&foo=bar&baz=bat%2Dman', '@query')).toBe('"@query": ?param=value&foo=bar&baz=bat%2Dman');
    expect(await line('https://www.example.com/path', '@query')).toBe('"@query": ?');
    const q = 'https://www.example.com/parameters?var=this%20is%20a%20big%0Amultiline%20value&bar=with+plus+whitespace&fa%C3%A7ade%22%3A%20=something';
    expect(await line(q, '@query-param;name="var"')).toBe('"@query-param";name="var": this%20is%20a%20big%0Amultiline%20value');
    expect(await line(q, '@query-param;name="bar"')).toBe('"@query-param";name="bar": with%20plus%20whitespace');
    expect(await line(q, '@query-param;name="fa%C3%A7ade%22%3A%20"')).toBe('"@query-param";name="fa%C3%A7ade%22%3A%20": something');
  });
});

describe('keys', () => {
  const checks: Array<[string, () => { publicKey: ReturnType<typeof createPublicKey>; privateKey: string }, string | undefined, (d: Buffer, k: ReturnType<typeof createPublicKey>, s: Buffer) => boolean]> = [
    ['ecdsa-p256-sha256', () => ({ publicKey: ec.publicKey, privateKey: pem(ec.privateKey) }), undefined, (d, key, s) => s.length === 64 && verify('sha256', d, { key, dsaEncoding: 'ieee-p1363' }, s)],
    ['ecdsa-p384-sha384', () => { const k = generateKeyPairSync('ec', { namedCurve: 'P-384' }); return { publicKey: k.publicKey, privateKey: JSON.stringify(k.privateKey.export({ format: 'jwk' })) }; }, undefined, (d, key, s) => s.length === 96 && verify('sha384', d, { key, dsaEncoding: 'ieee-p1363' }, s)],
    ['rsa-pss-sha512', () => { const k = generateKeyPairSync('rsa', { modulusLength: 2048 }); return { publicKey: k.publicKey, privateKey: pem(k.privateKey).replace(/\n/g, '\\n') }; }, undefined, (d, key, s) => verify('sha512', d, { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 64 }, s)],
    ['rsa-v1_5-sha256', () => { const k = generateKeyPairSync('rsa', { modulusLength: 2048 }); return { publicKey: k.publicKey, privateKey: pem(k.privateKey) }; }, 'rsa-v1_5-sha256', (d, key, s) => verify('sha256', d, key, s)],
  ];
  it.each(checks)('%s', async (alg, make, algorithm, ok) => {
    const k = make();
    const h = new Headers();
    const { base, signature } = await signMessage('GET', RFC_URL, h, undefined, { type: 'httpsig', privateKey: k.privateKey, includeAlg: true, ...(algorithm ? { algorithm: algorithm as never } : {}) });
    expect(ok(Buffer.from(base), k.publicKey, Buffer.from(signature, 'base64'))).toBe(true);
    expect(h.get('signature-input')).toContain(`;alg="${alg}"`);
    expect(h.get('signature-input')).toContain(`;keyid="${jwkThumbprint(k.publicKey.export({ format: 'jwk' }))}"`);
  });

  it('says what is wrong with one', async () => {
    const run = (a: Partial<MessageSignatureAuth>) => signMessage('GET', RFC_URL, new Headers(), undefined, { type: 'httpsig', ...a });
    await expect(run({})).rejects.toThrow(/need a private key/);
    await expect(run({ privateKey: 'nonsense' })).rejects.toThrow(/can't be read/);
    await expect(run({ privateKey: RFC_ED25519, algorithm: 'rsa-pss-sha512' })).rejects.toThrow(/signs with ed25519, not with rsa-pss-sha512/);
    await expect(run({ privateKey: pem(generateKeyPairSync('ec', { namedCurve: 'P-521' }).privateKey) })).rejects.toThrow(/P-256 or P-384/);
    await expect(run({ algorithm: 'hmac-sha256' })).rejects.toThrow(/shared secret/);
    await expect(run({ algorithm: 'hmac-sha256', secret: '***', secretIsBase64: true })).rejects.toThrow(/not Base64/);
    await expect(run({ privateKey: RFC_ED25519, label: 'My sig' })).rejects.toThrow(/label/);
    await expect(run({ privateKey: RFC_ED25519, keyId: 'schlüssel' })).rejects.toThrow(/ASCII/);
  });
});

describe('signed parts', () => {
  const sign = (components: string, headers = new Headers(), body?: string, url = RFC_URL) => signMessage(body === undefined ? 'GET' : 'POST', url, headers, body, { type: 'httpsig', privateKey: RFC_ED25519, components }, AT);

  it('reads a list written in several ways', () => {
    expect(parseComponents('"@method" "@path"')).toEqual(['@method', '@path']);
    expect(parseComponents('@method,\n @query-param;name="a, b" ,@method')).toEqual(['@method', '@query-param;name="a, b"']);
    expect(parseComponents('"@query-param";name="page"')).toEqual(['@query-param;name="page"']);
    expect(parseComponents('  ')).toEqual(['@method', '@target-uri']);
  });

  it('a list for a whole folder fits its requests without a body', async () => {
    const { base } = await sign('@method content-type content-digest content-length');
    expect(base).toBe(`"@method": GET\n"@signature-params": ("@method");created=1618884473;keyid="${jwkThumbprint(createPublicKey(RFC_ED25519).export({ format: 'jwk' }))}"`);
  });

  it('refuses what cannot be signed', async () => {
    await expect(sign('x-missing')).rejects.toThrow(/"x-missing", which the request does not have/);
    await expect(sign('@status')).rejects.toThrow(/not a part of a request/);
    await expect(sign('@query-param')).rejects.toThrow(/needs the name/);
    await expect(sign('@query-param;name="nope"')).rejects.toThrow(/no query parameter "nope"/);
    await expect(sign('@query-param;name="a"', undefined, undefined, new URL('http://x/?a=1&a=2'))).rejects.toThrow(/there 2 times/);
    await expect(sign('content-type;sf', undefined, '{}')).rejects.toThrow(/not supported/);
    await expect(sign('Date, date')).rejects.toThrow(/named twice/);
  });

  it('adds a Date when it is signed, and keeps a Content-Digest that was written', async () => {
    const h = new Headers({ 'content-digest': 'sha-256=:mine:' });
    const { base } = await sign('date', h, '{}');
    expect(Date.parse(h.get('date')!)).toBeGreaterThan(0);
    expect(base).toContain('"content-digest": sha-256=:mine:');
  });

  it('expiry, nonce and tag', async () => {
    const h = new Headers();
    await signMessage('GET', RFC_URL, h, undefined, { type: 'httpsig', privateKey: RFC_ED25519, keyId: 'k"1', components: '@authority', expiresInSec: 60, nonce: true, tag: 'web-bot-auth' }, { ...AT, nonce: 'n1' });
    expect(h.get('signature-input')).toBe('sig1=("@authority");created=1618884473;expires=1618884533;keyid="k\\"1";nonce="n1";tag="web-bot-auth"');
  });

  it('is shown without its secrets', () => {
    const r = new Redactor();
    r.addSecret('s3cret-value');
    const base = ['"@target-uri": https://x.test/a?api_key=abc123&q=1', '"@query": ?api_key=abc123&q=1', '"@request-target": /a?api_key=abc123', '"@query-param";name="api_key": abc123', '"authorization": Bearer abc123', '"x-note": has s3cret-value in it', '"@method": GET'].join('\n');
    const shown = redactSignatureBase(base, r);
    expect(shown).not.toContain('abc123');
    expect(shown).not.toContain('s3cret-value');
    expect(shown.split('\n')).toHaveLength(7);
    expect(shown).toContain('"@query": ?api_key=REDACTED&q=1');
    expect(shown).toContain('"@method": GET');
  });
});

/** A server that checks what arrived, as RFC 9421 §3.2 describes it: with nothing of the code above. */
function verifyArrived(req: IncomingMessage, body: Buffer, base: string): string {
  const h = req.headers;
  if (!h.signature) return 'unsigned';
  const input = /^sig1=(\((.*?)\);.*)$/.exec(String(h['signature-input']))!;
  const lines = [...input[2]!.matchAll(/"([^"]+)"/g)].map(([, n]) => {
    const v = n === '@method' ? req.method : n === '@target-uri' ? base + req.url : n === '@authority' ? h.host : h[n!];
    return `"${n}": ${v}`;
  });
  const text = [...lines, `"@signature-params": ${input[1]}`].join('\n');
  const sig = Buffer.from(/^sig1=:(.*):$/.exec(String(h.signature))![1]!, 'base64');
  if (h['content-digest'] && h['content-digest'] !== `sha-256=:${createHash('sha256').update(body).digest('base64')}:`) return 'wrong digest';
  return verify('sha256', Buffer.from(text, 'latin1'), { key: ec.publicKey, dsaEncoding: 'ieee-p1363' }, sig) ? `valid ${lines.length}` : 'invalid';
}

describe('over the wire', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-httpsig-'));
  const seen: string[] = [];
  let base = '';
  let other = '';
  const make = (self: () => string) =>
    createServer((req, res) => {
      const parts: Buffer[] = [];
      req.on('data', (c: Buffer) => parts.push(c));
      req.on('end', () => {
        seen.push(`${req.method} ${req.url} ${verifyArrived(req, Buffer.concat(parts), self())}`);
        const to = /^\/to\/(\d+)\/(here|there)/.exec(req.url!);
        if (to) return void res.writeHead(Number(to[1]), { location: to[2] === 'here' ? '/end?x=1' : `${other}/end` }).end();
        res.end('ok');
      });
    });
  const a = make(() => base);
  const b = make(() => other);
  const auth: MessageSignatureAuth = { type: 'httpsig', privateKey: pem(ec.privateKey), components: '@method, @target-uri, @authority, content-type, user-agent, cookie' };
  const headers = [{ key: 'Cookie', value: 'a=1' }];
  beforeAll(async () => {
    const listen = (s: typeof a) => new Promise<string>((r) => s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(s.address() as { port: number }).port}`)));
    base = await listen(a);
    other = await listen(b);
  });
  afterAll(() => {
    a.close();
    b.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const send = async (spec: Partial<Parameters<typeof executeHttp>[0]>, opts: Parameters<typeof executeHttp>[1] = {}) => {
    seen.length = 0;
    return (await executeHttp({ method: 'GET', url: base, headers, auth, ...spec } as Parameters<typeof executeHttp>[0], opts)).response;
  };

  it('text, a file and a form with a file arrive as they were signed', async () => {
    const file = join(dir, 'a.bin');
    writeFileSync(file, Buffer.alloc(200_000, 7));
    await send({ method: 'POST', url: `${base}/t?q=a%20b`, body: { type: 'json', content: '{"name":"Zoë"}' } });
    expect(seen).toEqual(['POST /t?q=a%20b valid 7']);
    await send({ method: 'PUT', url: `${base}/f`, body: { type: 'binary', filePath: file } });
    expect(seen).toEqual(['PUT /f valid 7']);
    await send({ method: 'POST', url: `${base}/m`, body: { type: 'multipart', fields: [{ key: 'n', value: 'v' }, { key: 'f', value: file, kind: 'file' }] } as never });
    expect(seen).toEqual(['POST /m valid 7']);
  });

  it('a redirect gets a signature of its own, and another origin none', async () => {
    const r = await send({ method: 'POST', url: `${base}/to/302/here`, body: { type: 'json', content: '{}' } });
    expect(seen).toEqual(['POST /to/302/here valid 7', 'GET /end?x=1 valid 5']);
    expect(r.signatureBase).toContain('"@method": GET');
    await send({ method: 'POST', url: `${base}/to/307/here`, body: { type: 'json', content: '{}' } });
    expect(seen).toEqual(['POST /to/307/here valid 7', 'POST /end?x=1 valid 7']);
    const away = await send({ url: `${base}/to/302/there` });
    expect(seen).toEqual(['GET /to/302/there valid 5', 'GET /end unsigned']);
    expect(away.signatureBase).toBeUndefined();
  });

  it('answers what was signed, without the secrets, and keeps the signature out of what is stored', async () => {
    const redactor = new Redactor();
    const { response, prepared } = await executeHttp({ method: 'GET', url: `${base}/x?token=abc123`, headers, auth }, { redactor });
    expect(response.signatureBase).toContain('"@method": GET');
    expect(response.signatureBase).not.toContain('abc123');
    expect(response.signatureBase).not.toContain('a=1');
    const h = Object.fromEntries(prepared.headers);
    expect(h['signature-input']).toContain('"@target-uri"');
    expect(h.signature).not.toMatch(/=:[\w+/]{20}/);
    expect(redactor.redactString(auth.privateKey!)).not.toContain('PRIVATE KEY');
  });

  it('is on a prepared request too (code snippets)', async () => {
    const p = await prepareHttpRequest({ method: 'GET', url: `${base}/x`, auth: { type: 'httpsig', algorithm: 'hmac-sha256', secret: 'k', keyId: 'me', components: '@path' } });
    const params = p.headers.get('signature-input')!.slice('sig1='.length);
    expect(p.headers.get('signature')).toBe(`sig1=:${createHmac('sha256', 'k').update(`"@path": /x\n"@signature-params": ${params}`).digest('base64')}:`);
  });
});

it('a key typed into the auth is reported', () => {
  expect(literalAuthSecrets({ type: 'httpsig', privateKey: RFC_ED25519 }).map((s) => s.field)).toEqual(['privateKey']);
  expect(literalAuthSecrets({ type: 'httpsig', algorithm: 'hmac-sha256', secret: '{{s}}' })).toEqual([]);
  expect(literalAuthSecrets({ type: 'oauth2', grantType: 'client_credentials', tokenUrl: 'u', clientId: 'c', clientAuth: 'private_key_jwt', privateKey: RFC_ED25519 }).map((s) => s.field)).toEqual(['privateKey']);
  expect(literalAuthSecrets({ type: 'awsv4', accessKey: 'a', secretKey: '{{k}}', sessionToken: 'typed', region: 'r', service: 's' }).map((s) => s.field)).toEqual(['sessionToken']);
});
