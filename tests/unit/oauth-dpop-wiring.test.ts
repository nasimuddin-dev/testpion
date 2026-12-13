// DPoP and token exchange as a request's auth: the token call and the request itself, against a server that checks the proofs.
import { createHash, createPublicKey, generateKeyPairSync, verify, type JsonWebKey } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clearTokenCache, executeHttp, jwkThumbprint, Redactor } from '../../packages/core/src/index.js';

interface Proof {
  header: { typ: string; alg: string; jwk: JsonWebKey };
  payload: { htm: string; htu: string; iat: number; jti: string; ath?: string; nonce?: string };
  valid: boolean;
}
const readProof = (jwt: string): Proof => {
  const [h, p, s] = jwt.split('.');
  const header = JSON.parse(Buffer.from(h!, 'base64url').toString('utf8'));
  const payload = JSON.parse(Buffer.from(p!, 'base64url').toString('utf8'));
  const valid = verify('sha256', Buffer.from(`${h}.${p}`), { key: createPublicKey({ key: header.jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, Buffer.from(s!, 'base64url'));
  return { header, payload, valid };
};

let server: Server;
let base = '';
const seen: Array<{ path: string; method: string; form?: Record<string, string>; authorization?: string; proof?: Proof }> = [];
let wantNonce = false;
let plainBearer = false;

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const path = (req.url ?? '/').split('?')[0]!;
      const proof = typeof req.headers.dpop === 'string' ? readProof(req.headers.dpop) : undefined;
      seen.push({ path, method: req.method!, authorization: req.headers.authorization, proof, ...(path === '/token' ? { form: Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString('utf8'))) } : {}) });
      const json = (status: number, body: unknown, headers: Record<string, string> = {}) => (res.writeHead(status, { 'content-type': 'application/json', ...headers }), res.end(JSON.stringify(body)));
      if (path === '/.well-known/openid-configuration') return json(200, { issuer: base, token_endpoint: `${base}/token` });
      if (path === '/token') return json(200, { access_token: 'tok-bound-1', token_type: proof && !plainBearer ? 'DPoP' : 'Bearer', expires_in: 300, issued_token_type: 'urn:ietf:params:oauth:token-type:access_token' });
      if (path === '/moved') return (res.writeHead(307, { location: `${base}/orders` }), res.end());
      if (wantNonce && proof?.payload.nonce !== 'n-42') return json(401, { error: 'use_dpop_nonce' }, { 'www-authenticate': 'DPoP error="use_dpop_nonce"', 'dpop-nonce': 'n-42' });
      json(200, { ok: true });
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((ok) => server.close(() => ok())));

const auth = (more: Record<string, unknown> = {}) => ({ type: 'oauth2' as const, grantType: 'client_credentials' as const, tokenUrl: `${base}/token`, clientId: 'app', clientSecret: 's3cret-value', ...more });
const reset = () => ((seen.length = 0), (wantNonce = false), (plainBearer = false), clearTokenCache());

describe('a token bound to a key (DPoP)', () => {
  it('the token call and the request each carry a proof for their own method and address, signed with one key', async () => {
    reset();
    const r = await executeHttp({ method: 'POST', url: `${base}/orders?x=1`, auth: auth({ dpop: true }), body: { type: 'json', content: '{"a":1}' } } as never);
    expect(r.response.status).toBe(200);
    const [token, order] = seen;
    expect([token!.path, order!.path]).toEqual(['/token', '/orders']);
    expect(token!.proof).toMatchObject({ valid: true, header: { typ: 'dpop+jwt', alg: 'ES256' }, payload: { htm: 'POST', htu: `${base}/token` } });
    expect(token!.proof!.payload.ath).toBeUndefined();
    expect(order!.authorization).toBe('DPoP tok-bound-1');
    // (the address without its query; the token's hash ties the proof to the token)
    expect(order!.proof).toMatchObject({ valid: true, payload: { htm: 'POST', htu: `${base}/orders`, ath: createHash('sha256').update('tok-bound-1').digest('base64url') } });
    expect(jwkThumbprint(order!.proof!.header.jwk as never)).toBe(jwkThumbprint(token!.proof!.header.jwk as never));
    expect(order!.proof!.payload.jti).not.toBe(token!.proof!.payload.jti);
  });

  it("a server's nonce is answered once, and a redirect gets a proof of its own", async () => {
    reset();
    wantNonce = true;
    const r = await executeHttp({ method: 'GET', url: `${base}/orders`, auth: auth({ dpop: true }) } as never);
    expect(r.response.status).toBe(200);
    expect(seen.filter((s) => s.path === '/orders').map((s) => s.proof!.payload.nonce)).toEqual([undefined, 'n-42']);
    reset();
    const moved = await executeHttp({ method: 'GET', url: `${base}/moved`, auth: auth({ dpop: true }) } as never);
    expect(moved.response.status).toBe(200);
    expect(seen.filter((s) => s.path !== '/token').map((s) => [s.path, s.proof!.payload.htu, s.proof!.valid])).toEqual([
      ['/moved', `${base}/moved`, true],
      ['/orders', `${base}/orders`, true],
    ]);
  });

  it('with the token URL read from the issuer, the token call and the request still sign with one key', async () => {
    reset();
    const r = await executeHttp({ method: 'GET', url: `${base}/orders`, auth: auth({ tokenUrl: '', issuer: base, dpop: true }) } as never);
    expect(r.response.status).toBe(200);
    const token = seen.find((s) => s.path === '/token')!;
    const order = seen.find((s) => s.path === '/orders')!;
    expect(order.authorization).toBe('DPoP tok-bound-1');
    expect(order.proof!.valid).toBe(true);
    expect(jwkThumbprint(order.proof!.header.jwk as never)).toBe(jwkThumbprint(token.proof!.header.jwk as never));
  });

  it('a server that answers with a plain Bearer token gets a Bearer request without a proof', async () => {
    reset();
    plainBearer = true;
    await executeHttp({ method: 'GET', url: `${base}/orders`, auth: auth({ dpop: true }) } as never);
    expect(seen.map((s) => [s.path, s.authorization ?? '', !!s.proof])).toEqual([
      ['/token', '', true],
      ['/orders', 'Bearer tok-bound-1', false],
    ]);
  });

  it('another DPoP key is another token: the one bound to the first key is not used with the second', async () => {
    reset();
    const pem = () => generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
    const [k1, k2] = [pem(), pem()];
    await executeHttp({ method: 'GET', url: `${base}/orders`, auth: auth({ dpop: true, dpopKey: k1 }) } as never);
    await executeHttp({ method: 'GET', url: `${base}/orders`, auth: auth({ dpop: true, dpopKey: k1 }) } as never);
    await executeHttp({ method: 'GET', url: `${base}/orders`, auth: auth({ dpop: true, dpopKey: k2 }) } as never);
    expect(seen.map((s) => s.path)).toEqual(['/token', '/orders', '/orders', '/token', '/orders']);
    const prints = seen.map((s) => jwkThumbprint(s.proof!.header.jwk as never));
    expect(new Set(prints.slice(0, 3)).size).toBe(1);
    expect(prints[3]).toBe(prints[4]);
    expect(prints[3]).not.toBe(prints[0]);
  });

  it('without dpop nothing changes: a Bearer token and no proof', async () => {
    reset();
    await executeHttp({ method: 'GET', url: `${base}/orders`, auth: auth() } as never);
    expect(seen.map((s) => [s.path, s.authorization ?? '', !!s.proof])).toEqual([
      ['/token', '', false],
      ['/orders', 'Bearer tok-bound-1', false],
    ]);
  });
});

describe('a token exchange as the grant', () => {
  it('sends the token to exchange with its type, and uses the token that comes back', async () => {
    reset();
    const redactor = new Redactor();
    const r = await executeHttp({ method: 'GET', url: `${base}/orders`, auth: auth({ grantType: 'token-exchange', subjectToken: 'user-token-abc', subjectTokenType: 'id_token', audience: 'orders-api' }) } as never, { redactor });
    expect(r.response.status).toBe(200);
    expect(seen[0]!.form).toMatchObject({
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      subject_token: 'user-token-abc',
      subject_token_type: 'urn:ietf:params:oauth:token-type:id_token',
      audience: 'orders-api',
      client_id: 'app',
    });
    expect(seen[1]!.authorization).toBe('Bearer tok-bound-1');
    expect(redactor.redactString('user-token-abc and tok-bound-1')).not.toMatch(/user-token-abc|tok-bound-1/);
  });

  it('says what is missing', async () => {
    reset();
    await expect(executeHttp({ method: 'GET', url: `${base}/orders`, auth: auth({ grantType: 'token-exchange' }) } as never)).rejects.toThrow(/needs the token to exchange: subjectToken/);
    await expect(executeHttp({ method: 'GET', url: `${base}/orders`, auth: auth({ grantType: 'token-exchange', subjectToken: 'x', clientAuth: 'private_key_jwt' }) } as never)).rejects.toThrow(/private_key_jwt is not offered/);
    expect(seen).toEqual([]);
  });
});
