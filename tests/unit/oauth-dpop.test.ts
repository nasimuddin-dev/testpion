// OAuth 2.0: DPoP proofs (RFC 9449) with the nonce retry, JWK thumbprints (RFC 7638) and the token exchange grant (RFC 8693).
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash, createPublicKey, generateKeyPairSync, verify, type JsonWebKey } from 'node:crypto';
import { createDpopKey, dpopHtu, dpopProof, jwkThumbprint, readDpopKey, tokenExchange, tokenTypeUrn, withDpop, type DpopAlg } from '../../packages/core/src/protocols/http/oauth-dpop.js';
import { Redactor } from '../../packages/core/src/util/redact.js';
import type { ApsError } from '../../packages/core/src/errors.js';

const part = (jwt: string, i: number) => JSON.parse(Buffer.from(jwt.split('.')[i]!, 'base64url').toString());

/** Check a proof's signature with the public key it carries, as a server does. */
function verifies(jwt: string): boolean {
  const [h, b, s] = jwt.split('.') as [string, string, string];
  const head = part(jwt, 0) as { alg: DpopAlg; jwk: JsonWebKey };
  const key = createPublicKey({ key: head.jwk, format: 'jwk' });
  const data = Buffer.from(`${h}.${b}`);
  const sig = Buffer.from(s, 'base64url');
  if (head.alg === 'ES256') return verify('sha256', data, { key, dsaEncoding: 'ieee-p1363' }, sig);
  if (head.alg === 'RS256') return verify('sha256', data, key, sig);
  return verify(null, data, key, sig);
}

let server: Server;
let base: string;
interface Seen {
  path: string;
  form: URLSearchParams;
  authorization?: string;
  dpop?: string;
}
const seen: Seen[] = [];
let tokenAnswer: { status: number; body: object | string; headers?: Record<string, string> } = { status: 200, body: {} };

beforeAll(async () => {
  server = createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const dpop = typeof req.headers.dpop === 'string' ? req.headers.dpop : undefined;
      seen.push({ path: u.pathname, form: new URLSearchParams(body), authorization: req.headers.authorization, dpop });
      const json = (status: number, b: object | string, headers: Record<string, string> = {}) =>
        res.writeHead(status, { 'content-type': typeof b === 'string' ? 'text/plain' : 'application/json', ...headers }).end(typeof b === 'string' ? b : JSON.stringify(b));
      const nonce = dpop ? (part(dpop, 1) as { nonce?: string }).nonce : undefined;
      // a token URL that wants its nonce in the proof: a JSON error
      if (u.pathname === '/nonce/token') {
        if (nonce !== 'server-nonce-1') return json(400, { error: 'use_dpop_nonce', error_description: 'a nonce is needed' }, { 'dpop-nonce': 'server-nonce-1' });
        return json(200, { access_token: 'bound-token-1', token_type: 'DPoP', expires_in: 60, issued_token_type: 'urn:ietf:params:oauth:token-type:access_token' }, { 'dpop-nonce': 'server-nonce-2' });
      }
      // a resource that wants it: WWW-Authenticate
      if (u.pathname === '/nonce/resource') {
        if (nonce !== 'resource-nonce')
          return json(401, 'no', { 'www-authenticate': 'DPoP error="use_dpop_nonce", error_description="Resource server requires nonce in DPoP proof"', 'dpop-nonce': 'resource-nonce' });
        return json(200, { ok: true });
      }
      // never satisfied: the retry happens once only
      if (u.pathname === '/nonce/always') return json(401, { error: 'use_dpop_nonce' }, { 'dpop-nonce': `n-${seen.length}` });
      // 401 for another reason, though a nonce is offered
      if (u.pathname === '/nonce/other') return json(401, { error: 'invalid_token' }, { 'dpop-nonce': 'unused' });
      json(tokenAnswer.status, tokenAnswer.body, tokenAnswer.headers);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r())));
});
beforeEach(() => {
  seen.length = 0;
  tokenAnswer = { status: 200, body: { access_token: 'new-token-1', token_type: 'bearer', expires_in: 120, issued_token_type: 'urn:ietf:params:oauth:token-type:access_token', scope: 'orders:read' } };
});

describe('DPoP proofs', () => {
  for (const alg of ['ES256', 'RS256', 'EdDSA'] as const)
    it(`${alg}: the proof carries the public key and its signature is good`, () => {
      const key = createDpopKey(alg);
      expect(key.alg).toBe(alg);
      expect(key.privateKey).toContain('-----BEGIN PRIVATE KEY-----');
      // the public JWK has no private member
      expect(key.publicJwk).not.toHaveProperty('d');
      expect(key.privateJwk).toHaveProperty('d');
      const jwt = dpopProof({ key, method: 'post', url: 'https://api.example.com/orders?page=2#top', now: 1_800_000_000_500, jti: 'proof-1' });
      const head = part(jwt, 0);
      expect(head).toEqual({ typ: 'dpop+jwt', alg, jwk: key.publicJwk });
      expect(part(jwt, 1)).toEqual({ jti: 'proof-1', htm: 'POST', htu: 'https://api.example.com/orders', iat: 1_800_000_000 });
      expect(verifies(jwt)).toBe(true);
      // a changed claim no longer fits the signature
      const [h, , s] = jwt.split('.');
      const forged = `${h}.${Buffer.from(JSON.stringify({ ...part(jwt, 1), htm: 'DELETE' })).toString('base64url')}.${s}`;
      expect(verifies(forged)).toBe(false);
    });

  it('an ES256 signature is r||s (64 bytes), not DER', () => {
    const key = createDpopKey();
    expect(key.alg).toBe('ES256');
    for (let i = 0; i < 20; i++) expect(Buffer.from(dpopProof({ key, method: 'GET', url: 'https://a.test/' }).split('.')[2]!, 'base64url')).toHaveLength(64);
  });

  it('htu is the URL without query and fragment, as URLs are written', () => {
    expect(dpopHtu('https://API.Example.com:443/Orders/1?x=1&y=2#frag')).toBe('https://api.example.com/Orders/1');
    expect(dpopHtu('http://localhost:8080')).toBe('http://localhost:8080/');
    expect(dpopHtu(new URL('https://a.test/p%20q/?z'))).toBe('https://a.test/p%20q/');
    expect(() => dpopHtu('/orders')).toThrow(/full URL/);
  });

  it('ath is the hash of the access token; the nonce is carried; jti and iat have defaults', () => {
    const key = createDpopKey('EdDSA');
    const token = 'Kz~8mXK1EalYznwH-LC-1fBAo.4Ljp~zsPE_NeO.gxU';
    const jwt = dpopProof({ key, method: 'GET', url: 'https://resource.example.org/protectedresource', accessToken: token, nonce: 'abc' });
    const claims = part(jwt, 1);
    expect(claims.ath).toBe(createHash('sha256').update(token).digest('base64url'));
    // the value RFC 9449 gives for this token (its figure 12)
    expect(claims.ath).toBe('fUHyO2r2Z3DZ53EsNrWBb0xWXoaNy59IiKCAqksmQEo');
    expect(claims.nonce).toBe('abc');
    expect(claims.jti).toMatch(/^[0-9a-f-]{36}$/);
    expect(Math.abs(claims.iat - Date.now() / 1000)).toBeLessThan(120);
    expect(part(dpopProof({ key, method: 'GET', url: 'https://a.test/' }), 1).jti).not.toBe(claims.jti);
    // the token is not in the proof
    expect(Buffer.from(jwt.split('.')[1]!, 'base64url').toString()).not.toContain(token);
  });

  it('a key someone already has: PEM, JWK, a PEM in one line; another kind of key is refused', () => {
    const made = createDpopKey('ES256');
    expect(readDpopKey(made.privateKey).publicJwk).toEqual(made.publicJwk);
    expect(readDpopKey(JSON.stringify(made.privateJwk)).publicJwk).toEqual(made.publicJwk);
    expect(readDpopKey(made.privateKey.trim().replace(/\n/g, '\\n')).alg).toBe('ES256');
    expect(verifies(dpopProof({ key: made.privateKey, method: 'GET', url: 'https://a.test/' }))).toBe(true);
    const p384 = generateKeyPairSync('ec', { namedCurve: 'P-384' }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
    expect(() => readDpopKey(p384)).toThrow(/P-256, RSA or Ed25519/);
    expect(() => readDpopKey('not a key')).toThrow(/can't be read/);
    try {
      readDpopKey('-----BEGIN PRIVATE KEY-----\nMIIsecretsecret\n-----END PRIVATE KEY-----');
    } catch (e) {
      expect((e as ApsError).kind).toBe('ConfigurationError');
      expect((e as Error).message).not.toContain('MIIsecret');
    }
  });
});

describe('JWK thumbprints', () => {
  it('the example of RFC 7638', () => {
    const jwk = {
      kty: 'RSA',
      n: '0vx7agoebGcQSuuPiLJXZptN9nndrQmbXEps2aiAFbWhM78LhWx4cbbfAAtVT86zwu1RK7aPFFxuhDR1L6tSoc_BJECPebWKRXjBZCiFV4n3oknjhMstn64tZ_2W-5JsGY4Hc5n9yBXArwl93lqt7_RN5w6Cf0h4QyQ5v-65YGjQR0_FDW2QvzqY368QQMicAtaSqzs8KJZgnYb9c7d0zgdAZHzu6qMQvRL5hajrn1n91CbOpbISD08qNLyrdkt-bFTWhAI4vMQFh6WeZu0fM4lFd2NcRwr3XPksINHaQ-G_xBniIqbw0Ls1jF44-csFCur-kEgU8awapJzKnqDKgw',
      e: 'AQAB',
      alg: 'RS256',
      kid: '2011-04-29',
    };
    expect(jwkThumbprint(jwk)).toBe('NzbLsXh8uDCcd-6MNwXF4W_7noWXFZAfHkxZsRGC9Xs');
  });

  it('only the required members count, in any order; private members are left out', () => {
    for (const alg of ['ES256', 'RS256', 'EdDSA'] as const) {
      const key = createDpopKey(alg);
      const t = jwkThumbprint(key.publicJwk);
      expect(t).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(jwkThumbprint(key.privateJwk)).toBe(t);
      expect(jwkThumbprint({ use: 'sig', kid: 'k1', ...Object.fromEntries(Object.entries(key.publicJwk).reverse()) })).toBe(t);
    }
    expect(jwkThumbprint(createDpopKey().publicJwk)).not.toBe(jwkThumbprint(createDpopKey().publicJwk));
    expect(() => jwkThumbprint({ kty: 'EC', crv: 'P-256', x: 'abc' })).toThrow(/incomplete/);
  });
});

describe('the DPoP nonce retry', () => {
  const key = createDpopKey();
  const call = (path: string, o: Parameters<typeof withDpop>[1] = {}) =>
    withDpop((nonce) => fetch(`${base}${path}`, { method: 'POST', headers: { dpop: dpopProof({ key, method: 'POST', url: `${base}${path}`, nonce }) } }), o);

  it('a token URL that answers use_dpop_nonce in JSON is asked again with the nonce', async () => {
    const heard: string[] = [];
    const res = await call('/nonce/token', { onNonce: (n) => heard.push(n) });
    expect(res.status).toBe(200);
    expect(seen).toHaveLength(2);
    expect(part(seen[0]!.dpop!, 1).nonce).toBeUndefined();
    expect(part(seen[1]!.dpop!, 1).nonce).toBe('server-nonce-1');
    // a new proof each time
    expect(part(seen[1]!.dpop!, 1).jti).not.toBe(part(seen[0]!.dpop!, 1).jti);
    expect(verifies(seen[1]!.dpop!)).toBe(true);
    // the nonce for the next request is the one of the last answer
    expect(heard).toEqual(['server-nonce-2']);
    expect(((await res.json()) as { access_token: string }).access_token).toBe('bound-token-1');
  });

  it('a resource that answers it in WWW-Authenticate is asked again too', async () => {
    const res = await call('/nonce/resource');
    expect(res.status).toBe(200);
    expect(seen.map((s) => part(s.dpop!, 1).nonce)).toEqual([undefined, 'resource-nonce']);
  });

  it('a nonce known beforehand is sent the first time', async () => {
    const res = await call('/nonce/resource', { nonce: 'resource-nonce' });
    expect(res.status).toBe(200);
    expect(seen).toHaveLength(1);
  });

  it('retries once only, and not for another error', async () => {
    const res = await call('/nonce/always');
    expect(res.status).toBe(401);
    expect(seen).toHaveLength(2);
    seen.length = 0;
    const other = await call('/nonce/other');
    expect(other.status).toBe(401);
    expect(seen).toHaveLength(1);
    // the answer can still be read by the caller
    expect(await other.json()).toEqual({ error: 'invalid_token' });
  });
});

describe('token exchange', () => {
  it('short token types become their URNs; a URN stays; an unknown name is refused', () => {
    expect(tokenTypeUrn('access_token')).toBe('urn:ietf:params:oauth:token-type:access_token');
    expect(tokenTypeUrn('id_token')).toBe('urn:ietf:params:oauth:token-type:id_token');
    expect(tokenTypeUrn('refresh_token')).toBe('urn:ietf:params:oauth:token-type:refresh_token');
    expect(tokenTypeUrn(' JWT ')).toBe('urn:ietf:params:oauth:token-type:jwt');
    expect(tokenTypeUrn('saml2')).toBe('urn:ietf:params:oauth:token-type:saml2');
    expect(tokenTypeUrn('urn:example:custom')).toBe('urn:example:custom');
    expect(() => tokenTypeUrn('opaque')).toThrow(/Unknown token type/);
  });

  it('sends the form RFC 8693 names, the client in the form', async () => {
    const before = Date.now();
    const tok = await tokenExchange({
      tokenUrl: `${base}/token`,
      subjectToken: 'subject-secret-1',
      subjectTokenType: 'access_token',
      actorToken: 'actor-secret-1',
      actorTokenType: 'jwt',
      audience: 'orders-api billing-api',
      resource: 'https://orders.example.com/',
      scope: 'orders:read orders:write',
      requestedTokenType: 'id_token',
      clientId: 'gateway',
      clientSecret: 'client-secret-1',
      clientAuth: 'body',
    });
    expect(seen).toHaveLength(1);
    const f = seen[0]!.form;
    expect(Object.fromEntries(f)).toMatchObject({
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      subject_token: 'subject-secret-1',
      subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
      actor_token: 'actor-secret-1',
      actor_token_type: 'urn:ietf:params:oauth:token-type:jwt',
      resource: 'https://orders.example.com/',
      scope: 'orders:read orders:write',
      requested_token_type: 'urn:ietf:params:oauth:token-type:id_token',
      client_id: 'gateway',
      client_secret: 'client-secret-1',
    });
    expect(f.getAll('audience')).toEqual(['orders-api', 'billing-api']);
    expect(seen[0]!.authorization).toBeUndefined();
    expect(seen[0]!.dpop).toBeUndefined();
    expect(tok).toMatchObject({ accessToken: 'new-token-1', tokenType: 'Bearer', issuedTokenType: 'urn:ietf:params:oauth:token-type:access_token', scope: 'orders:read' });
    expect(tok.refreshToken).toBeUndefined();
    expect(tok.expiresAt).toBeGreaterThanOrEqual(before + 120_000);
    expect(tok.expiresAt).toBeLessThan(Date.now() + 121_000);
  });

  it('the client as a Basic header; without a client nothing says who it is; what is not given is not sent', async () => {
    await tokenExchange({ tokenUrl: `${base}/token`, subjectToken: 's1', subjectTokenType: 'urn:ietf:params:oauth:token-type:jwt', clientId: 'gate way', clientSecret: 'p:w', clientAuth: 'basic' });
    expect(seen[0]!.authorization).toBe(`Basic ${Buffer.from('gate%20way:p%3Aw').toString('base64')}`);
    expect([...seen[0]!.form.keys()].sort()).toEqual(['grant_type', 'subject_token', 'subject_token_type']);
    expect(seen[0]!.form.get('subject_token_type')).toBe('urn:ietf:params:oauth:token-type:jwt');
    await tokenExchange({ tokenUrl: `${base}/token`, subjectToken: 's1', subjectTokenType: 'access_token' });
    expect(seen[1]!.authorization).toBeUndefined();
    expect(seen[1]!.form.has('client_id')).toBe(false);
  });

  it('a refusal is an AuthenticationError with the error code and the body, secrets redacted', async () => {
    tokenAnswer = { status: 400, body: { error: 'invalid_target', error_description: 'no audience billing for subject-secret-1' } };
    const redactor = new Redactor();
    const e = (await tokenExchange({ tokenUrl: `${base}/token`, subjectToken: 'subject-secret-1', subjectTokenType: 'access_token', audience: 'billing' }, { redactor }).catch((x) => x)) as ApsError;
    expect(e.kind).toBe('AuthenticationError');
    expect(e.message).toBe('OAuth 2.0 token exchange failed with HTTP 400');
    expect(e.details?.error).toBe('invalid_target');
    expect(String(e.details?.body)).toContain('invalid_target');
    expect(JSON.stringify(e.toJSON()) + JSON.stringify(e.details)).not.toContain('subject-secret-1');
  });

  it('other bad answers: no access token, not JSON, a redirect, missing fields', async () => {
    tokenAnswer = { status: 200, body: { token_type: 'Bearer' } };
    await expect(tokenExchange({ tokenUrl: `${base}/token`, subjectToken: 's', subjectTokenType: 'access_token' })).rejects.toThrow(/did not contain access_token/);
    tokenAnswer = { status: 200, body: '<html>login</html>' };
    await expect(tokenExchange({ tokenUrl: `${base}/token`, subjectToken: 's', subjectTokenType: 'access_token' })).rejects.toThrow(/did not answer with JSON/);
    tokenAnswer = { status: 302, body: '', headers: { location: 'https://elsewhere.example/token?code=abc' } };
    const e = (await tokenExchange({ tokenUrl: `${base}/token`, subjectToken: 's', subjectTokenType: 'access_token' }).catch((x) => x)) as ApsError;
    expect(e.kind).toBe('AuthenticationError');
    expect(e.message).toContain('redirect (302 to elsewhere.example)');
    expect(e.message).not.toContain('code=abc');
    seen.length = 0;
    await expect(tokenExchange({ tokenUrl: '', subjectToken: 's', subjectTokenType: 'access_token' })).rejects.toMatchObject({ kind: 'ConfigurationError' });
    await expect(tokenExchange({ tokenUrl: `${base}/token`, subjectToken: '', subjectTokenType: 'access_token' })).rejects.toThrow(/needs the subject token/);
    await expect(tokenExchange({ tokenUrl: `${base}/token`, subjectToken: 's', subjectTokenType: 'access_token', actorToken: 'a' })).rejects.toThrow(/actor token needs its type/);
    await expect(tokenExchange({ tokenUrl: `${base}/token`, subjectToken: 's', subjectTokenType: 'opaque' })).rejects.toThrow(/Unknown token type/);
    // nothing was sent for those
    expect(seen).toHaveLength(0);
  });

  it('with a DPoP key the request carries a proof, and the nonce retry applies; the new token is a secret', async () => {
    const key = createDpopKey();
    const redactor = new Redactor();
    const tok = await tokenExchange({ tokenUrl: `${base}/nonce/token?x=1`, subjectToken: 'subject-secret-2', subjectTokenType: 'access_token' }, { dpop: key, redactor });
    expect(tok).toMatchObject({ accessToken: 'bound-token-1', tokenType: 'DPoP' });
    expect(seen).toHaveLength(2);
    const proof = seen[1]!.dpop!;
    expect(verifies(proof)).toBe(true);
    expect(part(proof, 1)).toMatchObject({ htm: 'POST', htu: `${base}/nonce/token`, nonce: 'server-nonce-1' });
    expect(part(proof, 1).ath).toBeUndefined();
    expect(jwkThumbprint(part(proof, 0).jwk)).toBe(jwkThumbprint(key.publicJwk));
    expect(redactor.redactString('got bound-token-1 for subject-secret-2')).not.toMatch(/bound-token-1|subject-secret-2/);
  });
});
