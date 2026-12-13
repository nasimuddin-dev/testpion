// OAuth 2.0 beyond the classic grants: the issuer's discovery document, a signed client assertion, the device code grant.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { constants, createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { applyAuth, clearTokenCache, fetchOAuth2Token, Redactor, signJwtWithKey, type AuthConfig, type DeviceCodeNotice } from '../../packages/core/src/index.js';

type OAuth2 = Extract<AuthConfig, { type: 'oauth2' }>;

let server: Server;
let base: string;
const seen: Array<{ path: string; form: URLSearchParams; basic?: string }> = [];
/** What the token URL answers to a device code, in turn; the last one stays. */
let deviceAnswers: Array<{ status: number; body: object }> = [];
let deviceAnswer: object = {};
let discoveryHits = 0;
let wrongIssuer = false;

beforeAll(async () => {
  server = createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    const json = (status: number, body: object) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (u.pathname === '/realm/.well-known/openid-configuration') {
      discoveryHits++;
      return json(200, { issuer: wrongIssuer ? 'https://elsewhere.example' : `${base}/realm`, token_endpoint: `${base}/realm/token`, authorization_endpoint: `${base}/realm/authorize`, device_authorization_endpoint: `${base}/realm/device` });
    }
    if (u.pathname === '/.well-known/oauth-authorization-server/plain') return json(200, { issuer: `${base}/plain`, token_endpoint: `${base}/realm/token` });
    if (u.pathname.includes('/.well-known/')) return json(404, {});
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const form = new URLSearchParams(body);
      seen.push({ path: u.pathname, form, basic: req.headers.authorization });
      if (u.pathname.endsWith('/device')) return json(200, deviceAnswer);
      if (form.get('grant_type') === 'urn:ietf:params:oauth:grant-type:device_code') {
        const a = deviceAnswers.length > 1 ? deviceAnswers.shift()! : deviceAnswers[0]!;
        return json(a.status, a.body);
      }
      json(200, { access_token: 'access-secret-1', token_type: 'bearer', expires_in: form.get('scope') === 'odd-expiry' ? 'never' : 300 });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise((r) => server.close(r)));
beforeEach(() => {
  seen.length = 0;
  discoveryHits = 0;
  wrongIssuer = false;
  deviceAnswer = { device_code: 'device-secret-1', user_code: 'WDJB-MJHT', verification_uri: 'https://login.example.com/device', verification_uri_complete: 'https://login.example.com/device?user_code=WDJB-MJHT', expires_in: 600, interval: 0.05 };
  deviceAnswers = [{ status: 200, body: { access_token: 'device-access-1', token_type: 'Bearer', expires_in: 300, refresh_token: 'device-refresh-1' } }];
  clearTokenCache();
});

const send = async (auth: AuthConfig, ctx: Parameters<typeof applyAuth>[3] = {}) => {
  const headers = new Headers();
  await applyAuth(auth, headers, new URL('https://api.example.com/x'), ctx);
  return headers.get('authorization');
};

describe('the issuer instead of each URL', () => {
  it('the token URL comes from the discovery document, which is read once', async () => {
    const auth: OAuth2 = { type: 'oauth2', grantType: 'client_credentials', tokenUrl: '', issuer: `${base}/realm/`, clientId: 'c', clientSecret: 's' };
    expect(await send(auth)).toBe('Bearer access-secret-1');
    expect(seen.map((s) => s.path)).toEqual(['/realm/token']);
    clearTokenCache();
    expect(discoveryHits).toBe(1);
    const info = await fetchOAuth2Token(auth, {});
    expect(info.tokenUrl).toBe(`${base}/realm/token`);
    // clearing the tokens forgot the document too
    expect(discoveryHits).toBe(2);
    await fetchOAuth2Token({ ...auth, scope: 'other' }, {});
    expect(discoveryHits).toBe(2);
  });

  it('a URL that is filled in is used as it is, and nothing is asked when none is empty', async () => {
    await send({ type: 'oauth2', grantType: 'client_credentials', tokenUrl: `${base}/own/token`, issuer: `${base}/realm`, clientId: 'c' });
    expect(seen.map((s) => s.path)).toEqual(['/own/token']);
    expect(discoveryHits).toBe(0);
  });

  it('a document that names another issuer is not used, and the secret goes nowhere', async () => {
    wrongIssuer = true;
    await expect(send({ type: 'oauth2', grantType: 'client_credentials', tokenUrl: '', issuer: `${base}/realm`, clientId: 'c', clientSecret: 's' })).rejects.toThrow(/names another issuer/);
    expect(seen).toEqual([]);
  });

  it('RFC 8414 metadata is found when there is no OpenID document; no document at all says so', async () => {
    expect(await send({ type: 'oauth2', grantType: 'client_credentials', tokenUrl: '', issuer: `${base}/plain`, clientId: 'c' })).toBe('Bearer access-secret-1');
    await expect(send({ type: 'oauth2', grantType: 'client_credentials', tokenUrl: '', issuer: `${base}/none`, clientId: 'c' })).rejects.toThrow(/No discovery document for the issuer/);
    await expect(send({ type: 'oauth2', grantType: 'client_credentials', tokenUrl: '', issuer: 'file:///etc', clientId: 'c' })).rejects.toThrow(/not an http\(s\) URL/);
    await expect(fetchOAuth2Token({ type: 'oauth2', grantType: 'client_credentials', tokenUrl: '', clientId: 'c' }, {})).rejects.toThrow(/token URL is empty/);
  });
});

describe('what a provider answers is not trusted blindly', () => {
  const doc = (endpoint: string) => ({
    fetchImpl: (async (url: string | URL) =>
      String(url).includes('/.well-known/') ? new Response(JSON.stringify({ issuer: 'https://login.example.com', token_endpoint: endpoint }), { status: 200 }) : new Response(JSON.stringify({ access_token: 'access-secret-2', expires_in: 60 }), { status: 200 })) as typeof fetch,
  });
  const auth: OAuth2 = { type: 'oauth2', grantType: 'client_credentials', tokenUrl: '', issuer: 'https://login.example.com', clientId: 'c', clientSecret: 's' };

  it('an https issuer that names a plain http token address is not used; https and this computer are', async () => {
    await expect(send(auth, doc('http://login.example.com/token'))).rejects.toThrow(/names an address without https for token_endpoint \(http:\/\/login\.example\.com\)/);
    clearTokenCache();
    expect(await send(auth, doc('https://tokens.example.com/token'))).toBe('Bearer access-secret-2');
    clearTokenCache();
    expect(await send(auth, doc('http://localhost:8080/token'))).toBe('Bearer access-secret-2');
  });

  it('an expires_in that is not a number counts as an hour, and Get token still answers', async () => {
    const info = await fetchOAuth2Token({ type: 'oauth2', grantType: 'client_credentials', tokenUrl: `${base}/realm/token`, clientId: 'c', scope: 'odd-expiry' }, {});
    expect(info.expiresInSeconds).toBeGreaterThan(3590);
    expect(info.expiresInSeconds).toBeLessThanOrEqual(3600);
    // the token is kept: the next request asks for none
    await send({ type: 'oauth2', grantType: 'client_credentials', tokenUrl: `${base}/realm/token`, clientId: 'c', scope: 'odd-expiry' });
    expect(seen).toHaveLength(1);
  });
});

describe('a signed assertion instead of a client secret', () => {
  it('an RSA-PSS key signs PS256 with a salt as long as the hash', () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa-pss', { modulusLength: 2048 });
    const jwt = signJwtWithKey({ sub: 'c' }, privateKey.export({ type: 'pkcs8', format: 'pem' }) as string);
    const [h, b, sig] = jwt.split('.');
    expect(JSON.parse(Buffer.from(h!, 'base64url').toString()).alg).toBe('PS256');
    expect(verify('sha256', Buffer.from(`${h}.${b}`), { key: publicKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST }, Buffer.from(sig!, 'base64url'))).toBe(true);
  });

  const parts = (jwt: string) => jwt.split('.').map((p, i) => (i < 2 ? JSON.parse(Buffer.from(p, 'base64url').toString()) : p));

  it('RSA: the token URL gets an RS256 assertion for itself, and no secret', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
    const redactor = new Redactor();
    const tokenUrl = `${base}/realm/token`;
    await send({ type: 'oauth2', grantType: 'client_credentials', tokenUrl, clientId: 'shop', clientSecret: 'not-sent', clientAuth: 'private_key_jwt', privateKey: pem, keyId: 'key-7' }, { redactor });
    const f = seen[0]!.form;
    expect(f.get('client_secret')).toBeNull();
    expect(seen[0]!.basic).toBeUndefined();
    expect(f.get('client_id')).toBe('shop');
    expect(f.get('client_assertion_type')).toBe('urn:ietf:params:oauth:client-assertion-type:jwt-bearer');
    const jwt = f.get('client_assertion')!;
    const [head, claims] = parts(jwt);
    expect(head).toEqual({ alg: 'RS256', typ: 'JWT', kid: 'key-7' });
    expect(claims).toMatchObject({ iss: 'shop', sub: 'shop', aud: tokenUrl });
    expect(claims.exp - claims.iat).toBe(60);
    expect(claims.jti).toMatch(/^[0-9a-f-]{36}$/);
    const [h, b, sig] = jwt.split('.');
    expect(verify('sha256', Buffer.from(`${h}.${b}`), publicKey, Buffer.from(sig!, 'base64url'))).toBe(true);
    // neither the key nor the assertion shows in what is kept
    expect(redactor.redactString(`${pem} ${jwt}`)).not.toContain(jwt.slice(0, 40));
  });

  it('EC and Ed25519 keys sign ES256 / EdDSA; a JWK and a one-line PEM are read too', () => {
    const ec = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const ecJwt = signJwtWithKey({ a: 1 }, JSON.stringify(ec.privateKey.export({ format: 'jwk' })));
    const [h, b, sig] = ecJwt.split('.');
    expect(JSON.parse(Buffer.from(h!, 'base64url').toString())).toEqual({ alg: 'ES256', typ: 'JWT' });
    expect(verify('sha256', Buffer.from(`${h}.${b}`), { key: ec.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig!, 'base64url'))).toBe(true);
    const ed = generateKeyPairSync('ed25519');
    const oneLine = (ed.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string).trim().replace(/\n/g, '\\n');
    const edJwt = signJwtWithKey({ a: 1 }, oneLine);
    const [eh, eb, es] = edJwt.split('.');
    expect(JSON.parse(Buffer.from(eh!, 'base64url').toString()).alg).toBe('EdDSA');
    expect(verify(null, Buffer.from(`${eh}.${eb}`), createPublicKey(ed.privateKey), Buffer.from(es!, 'base64url'))).toBe(true);
  });

  it('a key that cannot be read, or none, is said before anything is sent', async () => {
    const auth: OAuth2 = { type: 'oauth2', grantType: 'client_credentials', tokenUrl: `${base}/realm/token`, clientId: 'c', clientAuth: 'private_key_jwt' };
    await expect(send(auth)).rejects.toThrow(/needs the private key/);
    await expect(send({ ...auth, privateKey: 'not a key' })).rejects.toThrow(/can't be read/);
    expect(seen).toEqual([]);
  });
});

describe('the device code grant', () => {
  const device = (more: Partial<OAuth2> = {}): OAuth2 => ({ type: 'oauth2', grantType: 'device_code', tokenUrl: `${base}/realm/token`, deviceUrl: `${base}/realm/device`, clientId: 'tv', scope: 'read', ...more });

  it('the code is shown, the token URL is asked until it is approved, and the token is cached', async () => {
    deviceAnswers.unshift({ status: 400, body: { error: 'authorization_pending' } }, { status: 400, body: { error: 'authorization_pending' } });
    const notices: DeviceCodeNotice[] = [];
    const opened: string[] = [];
    const redactor = new Redactor();
    const ctx = { redactor, onDeviceCode: (n: DeviceCodeNotice) => notices.push(n), openExternal: (u: string) => void opened.push(u) };
    const t0 = Date.now();
    expect(await send(device(), ctx)).toBe('Bearer device-access-1');
    // the provider named an interval of 0.05 s: the token URL is still asked once a second at most
    expect(Date.now() - t0).toBeGreaterThanOrEqual(2900);
    expect(notices).toEqual([{ userCode: 'WDJB-MJHT', verificationUri: 'https://login.example.com/device', verificationUriComplete: 'https://login.example.com/device?user_code=WDJB-MJHT', expiresInSec: 600, opened: true }]);
    expect(opened).toEqual(['https://login.example.com/device?user_code=WDJB-MJHT']);
    expect(seen.map((s) => s.path)).toEqual(['/realm/device', '/realm/token', '/realm/token', '/realm/token']);
    expect(seen[0]!.form.get('client_id')).toBe('tv');
    expect(seen[0]!.form.get('scope')).toBe('read');
    expect(seen[1]!.form.get('device_code')).toBe('device-secret-1');
    expect(redactor.redactString('device-secret-1 device-access-1')).not.toMatch(/device-secret-1|device-access-1/);
    // the next request uses the cached token: no new code
    await send(device(), ctx);
    expect(notices).toHaveLength(1);
  });

  it('the URLs come from the issuer when they are left empty', async () => {
    expect(await send(device({ tokenUrl: '', deviceUrl: undefined, issuer: `${base}/realm` }), { onDeviceCode: () => undefined })).toBe('Bearer device-access-1');
    expect(seen.map((s) => s.path)).toEqual(['/realm/device', '/realm/token']);
  });

  it('a refusal in the browser, a code that ended and a stopped run each say so', async () => {
    const quiet = { onDeviceCode: () => undefined };
    deviceAnswers = [{ status: 400, body: { error: 'access_denied' } }];
    await expect(send(device(), quiet)).rejects.toThrow(/was refused in the browser/);
    deviceAnswers = [{ status: 400, body: { error: 'expired_token' } }];
    await expect(send(device(), quiet)).rejects.toThrow(/ended before it was approved/);
    deviceAnswers = [{ status: 400, body: { error: 'invalid_client' } }];
    await expect(send(device(), quiet)).rejects.toThrow(/token request failed with HTTP 400/);
    deviceAnswers = [{ status: 400, body: { error: 'authorization_pending' } }];
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 150);
    await expect(send(device(), { ...quiet, signal: stop.signal })).rejects.toThrow(/Stopped while waiting|aborted/);
  });

  it('an address that is not http(s) is never opened or shown, and a missing device URL is said', async () => {
    deviceAnswer = { device_code: 'd', user_code: 'U', verification_uri: 'file:///C:/Windows/System32/calc.exe' };
    const opened: string[] = [];
    await expect(send(device(), { openExternal: (u) => void opened.push(u), onDeviceCode: () => undefined })).rejects.toThrow(/no device_code, user_code and verification_uri/);
    expect(opened).toEqual([]);
    await expect(send(device({ deviceUrl: undefined }))).rejects.toThrow(/needs the device authorization URL/);
  });
});
