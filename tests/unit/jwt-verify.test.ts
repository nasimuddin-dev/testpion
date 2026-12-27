import { createHmac, createPublicKey, generateKeyPairSync, sign, constants, type KeyObject } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkStrength, clearJwksCache, runChecks, setNetworkPolicy, verifyJwt, type CheckContext } from '../../packages/core/src/index.js';

const b64 = (o: unknown) => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');
const claims = { sub: 'u1', exp: 4102444800 };
const make = (header: Record<string, unknown>, payload: Record<string, unknown>, signer: (data: Buffer) => Buffer) => {
  const head = `${b64({ typ: 'JWT', ...header })}.${b64(payload)}`;
  return `${head}.${signer(Buffer.from(head)).toString('base64url')}`;
};
const hs = (secret: string | Buffer, alg = 'HS256', payload: Record<string, unknown> = claims) => make({ alg }, payload, (d) => createHmac(`sha${alg.slice(2)}`, secret).update(d).digest());
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const ec384 = generateKeyPairSync('ec', { namedCurve: 'P-384' });
const ed = generateKeyPairSync('ed25519');
const pem = (k: KeyObject) => k.export({ type: 'spki', format: 'pem' }) as string;
const jwk = (k: KeyObject, more: Record<string, unknown> = {}) => ({ ...k.export({ format: 'jwk' }), ...more });
const rs = (key: KeyObject, header: Record<string, unknown> = {}, payload: Record<string, unknown> = claims) => make({ alg: 'RS256', ...header }, payload, (d) => sign('sha256', d, key));

describe('the signature of a JWT', () => {
  it('a shared secret, plain or base64', async () => {
    for (const alg of ['HS256', 'HS384', 'HS512']) expect(await verifyJwt(hs('s3cret-value', alg), 's3cret-value')).toMatchObject({ valid: true, algorithm: alg, keyType: 'secret' });
    const raw = Buffer.from([1, 2, 250, 251, 0, 9]);
    expect((await verifyJwt(hs(raw), `base64:${raw.toString('base64')}`)).valid).toBe(true);
    const wrong = await verifyJwt(hs('s3cret-value'), 'other-secret');
    expect(wrong.valid).toBe(false);
    expect(wrong.message).not.toContain('other-secret');
  });

  it('RSA, RSA-PSS, elliptic curve and Ed25519 keys, as PEM or JWK', async () => {
    const pss = make({ alg: 'PS256' }, claims, (d) => sign('sha256', d, { key: rsa.privateKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 }));
    const es = make({ alg: 'ES256' }, claims, (d) => sign('sha256', d, { key: ec.privateKey, dsaEncoding: 'ieee-p1363' }));
    const e3 = make({ alg: 'ES384' }, claims, (d) => sign('sha384', d, { key: ec384.privateKey, dsaEncoding: 'ieee-p1363' }));
    const eddsa = make({ alg: 'EdDSA' }, claims, (d) => sign(null, d, ed.privateKey));
    for (const [token, key] of [[rs(rsa.privateKey), rsa.publicKey], [pss, rsa.publicKey], [es, ec.publicKey], [e3, ec384.publicKey], [eddsa, ed.publicKey]] as Array<[string, KeyObject]>) {
      expect(await verifyJwt(token, pem(key))).toMatchObject({ valid: true });
      expect(await verifyJwt(token, pem(key).trim().replace(/\n/g, '\\n'))).toMatchObject({ valid: true });
      expect(await verifyJwt(token, JSON.stringify(jwk(key)))).toMatchObject({ valid: true });
      expect((await verifyJwt(token, pem(other.publicKey))).valid).toBe(false);
    }
    // the right kind of key on another curve
    expect((await verifyJwt(es, pem(ec384.publicKey))).message).toMatch(/signed with ES256, the key is ec/);
  });

  it('forgeries: alg none, a public key used as the secret, a changed claim, a key in the token itself', async () => {
    const none = `${b64({ alg: 'none' })}.${b64(claims)}.`;
    expect(await verifyJwt(none, 'x-secret')).toMatchObject({ valid: false, message: expect.stringContaining('not signed') });
    const publicPem = pem(rsa.publicKey);
    expect(await verifyJwt(hs(publicPem), publicPem)).toMatchObject({ valid: false, message: expect.stringContaining('needs a shared secret') });
    expect((await verifyJwt(hs(publicPem.trim()), publicPem.trim())).valid).toBe(false);
    const [h, , s] = rs(rsa.privateKey).split('.');
    expect((await verifyJwt(`${h}.${b64({ ...claims, sub: 'admin' })}.${s}`, publicPem)).valid).toBe(false);
    expect((await verifyJwt(rs(other.privateKey, { jwk: jwk(other.publicKey) }), JSON.stringify({ keys: [jwk(rsa.publicKey)] }))).valid).toBe(false);
    // an HMAC key in a public key set is not used
    expect((await verifyJwt(hs('abc'), JSON.stringify({ keys: [{ kty: 'oct', k: b64('abc') }] }))).valid).toBe(false);
    expect((await verifyJwt(rs(rsa.privateKey, { crit: ['exp2'] }), publicPem)).message).toMatch(/crit/);
    expect((await verifyJwt(rs(rsa.privateKey), 'a-secret')).message).toMatch(/public key is needed/);
  });

  it('a key that is missing or unreadable is an error, not a verdict', async () => {
    await expect(verifyJwt(hs('a'), ' ')).rejects.toThrow(/No key/);
    await expect(verifyJwt(hs('a'), '{{jwtSecret}}')).rejects.toThrow(/has no value/);
    await expect(verifyJwt(rs(rsa.privateKey), '{{authUrl}}/keys')).rejects.toThrow(/\{\{authUrl\}\} of the key has no value/);
    await expect(verifyJwt(rs(rsa.privateKey), '-----BEGIN PUBLIC KEY-----\nnope\n-----END PUBLIC KEY-----')).rejects.toThrow(/can't be read/);
    await expect(verifyJwt(rs(rsa.privateKey), '{ nope')).rejects.toThrow(/JWK/);
  });
});

describe('the keys of a provider', () => {
  let server: Server;
  let base = '';
  let hits: string[] = [];
  let keys: unknown[] = [];
  let issuer: string | undefined;
  beforeAll(async () => {
    server = createServer((req, res) => {
      hits.push(req.url!);
      const send = (o: unknown) => (res.writeHead(200, { 'content-type': 'application/json' }), res.end(JSON.stringify(o)));
      if (req.url === '/keys') return send({ keys });
      if (req.url === '/realm/.well-known/openid-configuration') return send({ issuer: issuer ?? `${base}/realm`, jwks_uri: `${base}/keys` });
      if (req.url === '/big') return (res.writeHead(200), res.end('x'.repeat(1_100_000)));
      if (req.url === '/moved') return (res.writeHead(302, { location: `${base}/keys` }), res.end());
      res.writeHead(404);
      res.end('no');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterAll(() => new Promise((r) => server.close(r)));
  beforeEach(() => {
    clearJwksCache();
    hits = [];
    issuer = undefined;
    keys = [jwk(other.publicKey, { kid: 'old', use: 'sig' }), jwk(rsa.publicKey, { kid: 'new', use: 'sig', alg: 'RS256' }), jwk(rsa.publicKey, { kid: 'enc', use: 'enc' })];
  });

  it('a key set address: the key the token names, kept for the next token', async () => {
    const good = rs(rsa.privateKey, { kid: 'new' });
    expect(await verifyJwt(good, `${base}/keys`)).toEqual({ valid: true, message: 'signature verified (RS256, key new)', algorithm: 'RS256', keyType: 'jwks', keyId: 'new', jwksUrl: `${base}/keys` });
    expect((await verifyJwt(rs(rsa.privateKey, { kid: 'old' }), `${base}/keys`)).message).toMatch(/does not match the key "old"/);
    expect((await verifyJwt(rs(rsa.privateKey, { kid: 'enc' }), `${base}/keys`)).message).toMatch(/no signing key "enc"/);
    expect((await verifyJwt(rs(rsa.privateKey), `${base}/keys`)).valid).toBe(true); // no key id: any signing key of the set
    expect(hits).toEqual(['/keys']);
  });

  it('a key id the kept set does not have asks again, once in ten seconds', async () => {
    const next = rs(rsa.privateKey, { kid: 'next' });
    expect((await verifyJwt(next, `${base}/keys`)).valid).toBe(false);
    keys = [jwk(rsa.publicKey, { kid: 'next' })];
    expect((await verifyJwt(next, `${base}/keys`)).valid).toBe(false);
    expect(hits.length).toBe(1);
    const at = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => at + 11_000);
    try {
      expect((await verifyJwt(next, `${base}/keys`)).valid).toBe(true);
      expect(hits.length).toBe(2);
    } finally {
      clock.mockRestore();
    }
  });

  it('the issuer: its discovery document names the set, and the token must name the issuer', async () => {
    const good = rs(rsa.privateKey, { kid: 'new' }, { ...claims, iss: `${base}/realm` });
    expect(await verifyJwt(good, `${base}/realm`)).toMatchObject({ valid: true, jwksUrl: `${base}/keys` });
    expect(await verifyJwt(good, `${base}/realm/`)).toMatchObject({ valid: true });
    expect((await verifyJwt(rs(rsa.privateKey, { kid: 'new' }), `${base}/realm`)).message).toMatch(/issuer is null/);
    clearJwksCache();
    issuer = 'https://someone-else.example';
    await expect(verifyJwt(good, `${base}/realm`)).rejects.toThrow(/names another issuer/);
  });

  it('addresses without keys, too large, that move, or that the network policy refuses', async () => {
    const t = rs(rsa.privateKey);
    await expect(verifyJwt(t, `${base}/nothing`)).rejects.toThrow(/No keys at .*HTTP 404/);
    await expect(verifyJwt(t, `${base}/big`)).rejects.toThrow(/No keys/);
    await expect(verifyJwt(t, `${base}/moved`)).rejects.toThrow(/No keys/);
    setNetworkPolicy({ blockPrivateNetworks: true });
    try {
      await expect(verifyJwt(t, `${base}/keys`)).rejects.toThrow();
    } finally {
      setNetworkPolicy({ blockPrivateNetworks: false });
    }
  });

  it('the jwt check verifies with key, and the strength of checks is judged without asking for keys', async () => {
    const good = rs(rsa.privateKey, { kid: 'new' });
    const ctx: CheckContext = { testType: 'http', status: 200, body: { access_token: good }, text: JSON.stringify({ access_token: good }), headers: [] };
    const [ok] = await runChecks([{ type: 'jwt', path: '$.access_token', key: `${base}/keys` }], ctx);
    expect(ok).toMatchObject({ passed: true, message: expect.stringMatching(/^valid JWT \(RS256\), signature verified \(RS256, key new\), expires in/) });
    const [asObject] = await runChecks([{ type: 'jwt', key: { keys } }], ctx);
    expect(asObject!.passed).toBe(true);
    const [forged] = await runChecks([{ type: 'jwt', key: pem(other.publicKey) }], ctx);
    expect(forged).toMatchObject({ passed: false, message: expect.stringContaining('does not match the public key') });
    const [missing] = await runChecks([{ type: 'jwt', key: '{{issuerUrl}}' }], ctx);
    expect(missing).toMatchObject({ passed: false, message: expect.stringContaining('has no value') });
    const [empty] = await runChecks([{ type: 'jwt', key: '' }], ctx); // a secret without a value resolves to this
    expect(empty).toMatchObject({ passed: false, message: expect.stringContaining('No key') });
    hits = [];
    clearJwksCache();
    const r = await checkStrength({ checks: [{ type: 'jwt', key: `${base}/keys` }], response: { status: 200, headers: [], body: ctx.text } });
    expect(r.unused).toEqual([]);
    expect(hits).toEqual([]);
  });
});
