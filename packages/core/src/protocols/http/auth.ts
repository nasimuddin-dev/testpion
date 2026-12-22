import { createHash, createHmac, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { AuthConfig } from '../../model/types.js';
import { ApsError } from '../../errors.js';
import type { Redactor } from '../../util/redact.js';
import { BoundedMap } from '../../util/collections.js';
import { currentNet, netFetch } from '../../net/proxy.js';
import { assertUrlAllowed } from '../../net/policy.js';
import { createDpopKey, dpopProof, readDpopKey, tokenExchange, tokenLifetimeSec, withDpop, type DpopKey } from './oauth-dpop.js';
import { clearDiscoveryCache, clientAssertionFields, DEVICE_GRANT, discoverEndpoints, pause, requestDeviceCode, type DeviceCodeNotice } from './oauth-more.js';

export interface AuthContext {
  redactor?: Redactor;
  signal?: AbortSignal;
  /** Opens a URL in the user's browser (desktop only) — required for authorization_code flows. */
  openExternal?: (url: string) => Promise<void> | void;
  fetchImpl?: typeof fetch;
  /** Shows the code of a device code grant (default: a line on stderr). */
  onDeviceCode?: (notice: DeviceCodeNotice) => void;
}

interface CachedToken {
  accessToken: string;
  tokenType: string;
  expiresAt: number;
  /** Used for a new access token when this one expires, so the browser isn't needed again. */
  refreshToken?: string;
}

/** Cached OAuth 2.0 tokens: at most 500 (the oldest go first); an expired one is dropped when it is next asked for. */
const tokenCache = new BoundedMap<string, CachedToken>(500);

/** DPoP keys made for a session, by the auth they belong to: at most 500. A token stays bound to the key it was asked with. */
const dpopKeys = new BoundedMap<string, DpopKey>(500);

/** The key the proofs of this auth are signed with: its own (`dpopKey`), else one made once and kept as long as the cached token. */
export function dpopKeyOf(auth: Extract<AuthConfig, { type: 'oauth2' }>, redactor?: Redactor, cacheKey?: string): DpopKey {
  if (auth.dpopKey?.trim()) {
    redactor?.addSecret(auth.dpopKey);
    return readDpopKey(auth.dpopKey);
  }
  // (the auth as it was given: the token call knows it with the URLs its issuer filled in, the request without them)
  const k = cacheKey ?? oauth2Key(auth);
  let key = dpopKeys.get(k);
  if (!key) dpopKeys.set(k, (key = createDpopKey()));
  return key;
}

/** Forget cached OAuth 2.0 tokens, so the next request gets a new one. Returns how many were dropped. */
export function clearTokenCache(): number {
  const n = tokenCache.size;
  tokenCache.clear();
  dpopKeys.clear();
  clearDiscoveryCache();
  return n;
}

/**
 * Apply an (already variable-resolved) auth config to request headers/url.
 * Mutates and returns the given headers map and URL.
 */
/**
 * The auth that travels as one header, for what is not a plain HTTP request (a WebSocket handshake, gRPC metadata):
 * bearer, basic and an API key in a header. undefined: none, or a kind that needs the HTTP request itself (signing,
 * digest, OAuth flows…).
 */
export function headerAuth(auth: AuthConfig | undefined): { key: string; value: string; enabled: true } | undefined {
  if (auth?.type === 'bearer' && auth.token) return { key: 'Authorization', value: `Bearer ${auth.token}`, enabled: true };
  if (auth?.type === 'basic') return { key: 'Authorization', value: `Basic ${Buffer.from(`${auth.username ?? ''}:${auth.password ?? ''}`).toString('base64')}`, enabled: true };
  if (auth?.type === 'apiKey' && (auth.in ?? 'header') === 'header' && auth.key) return { key: auth.key, value: auth.value ?? '', enabled: true };
  return undefined;
}

export async function applyAuth(auth: AuthConfig | undefined, headers: Headers, url: URL, ctx: AuthContext = {}): Promise<void> {
  if (!auth || auth.type === 'none' || auth.type === 'inherit') return;
  const r = ctx.redactor;
  switch (auth.type) {
    case 'apiKey': {
      r?.addSecret(auth.value);
      if (auth.in === 'query') url.searchParams.set(auth.key, auth.value);
      else headers.set(auth.key, auth.value);
      return;
    }
    case 'basic': {
      r?.addSecret(auth.password);
      const enc = Buffer.from(`${auth.username}:${auth.password}`).toString('base64');
      r?.addSecret(enc);
      headers.set('Authorization', `Basic ${enc}`);
      return;
    }
    case 'bearer': {
      r?.addSecret(auth.token);
      headers.set('Authorization', `${auth.prefix ?? 'Bearer'} ${auth.token}`);
      return;
    }
    case 'jwt': {
      r?.addSecret(auth.secret);
      const token = signJwt(auth.payload, auth.secret, auth.algorithm ?? 'HS256', auth.expiresInSec);
      r?.addSecret(token);
      headers.set('Authorization', `${auth.prefix ?? 'Bearer'} ${token}`);
      return;
    }
    case 'headers': {
      for (const h of auth.headers) if (h.enabled !== false && h.key) headers.set(h.key, h.value);
      return;
    }
    // signed from the final request by the HTTP client (see signing.ts, hawk.ts, edgegrid.ts, ntlm.ts)
    case 'digest':
      r?.addSecret(auth.password);
      return;
    case 'oauth1':
      r?.addSecret(auth.consumerSecret);
      r?.addSecret(auth.tokenSecret);
      return;
    case 'awsv4':
      r?.addSecret(auth.secretKey);
      r?.addSecret(auth.sessionToken);
      return;
    case 'ntlm':
      r?.addSecret(auth.password);
      return;
    case 'hawk':
      r?.addSecret(auth.key);
      return;
    case 'edgegrid':
      r?.addSecret(auth.clientSecret);
      r?.addSecret(auth.accessToken);
      return;
    case 'oauth2': {
      const tok = await getOAuth2Token(auth, ctx);
      r?.addSecret(tok.accessToken);
      // a bound token goes with the DPoP scheme; its proof is added by the HTTP client, which knows the method and the address.
      // A server that did not bind the token (it answered token_type Bearer) gets a plain Bearer request.
      headers.set('Authorization', `${auth.dpop && !/^bearer$/i.test(tok.tokenType) ? 'DPoP' : tok.tokenType || 'Bearer'} ${tok.accessToken}`);
      return;
    }
  }
}

function b64url(buf: Buffer | string): string {
  return Buffer.from(buf).toString('base64url');
}

export function signJwt(payloadJson: string, secret: string, alg: 'HS256' | 'HS384' | 'HS512', expiresInSec?: number): string {
  let payload: Record<string, unknown>;
  try {
    payload = payloadJson.trim() ? JSON.parse(payloadJson) : {};
  } catch (e) {
    throw new ApsError('ConfigurationError', 'JWT payload is not valid JSON', { cause: e });
  }
  const now = Math.floor(Date.now() / 1000);
  if (expiresInSec) {
    payload.iat ??= now;
    payload.exp ??= now + expiresInSec;
  }
  const header = b64url(JSON.stringify({ alg, typ: 'JWT' }));
  const body = b64url(JSON.stringify(payload));
  const hash = { HS256: 'sha256', HS384: 'sha384', HS512: 'sha512' }[alg];
  const sig = createHmac(hash, secret).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${sig}`;
}

// (a token is bound to the key it was asked with: another DPoP key is another token; the key itself is not kept in the name)
const dpopMark = (auth: Extract<AuthConfig, { type: 'oauth2' }>) => (!auth.dpop ? '' : auth.dpopKey?.trim() ? `dpop:${createHash('sha256').update(auth.dpopKey.trim()).digest('hex').slice(0, 16)}` : 'dpop');
/**
 * The secrets a token was asked with, as a short hash (never the values: a cache key is kept and compared, and may be logged). A
 * wrong secret or password is then another entry, so it is sent to the server and refused there, not answered from a token an
 * earlier, right one got.
 */
const secretMark = (auth: Extract<AuthConfig, { type: 'oauth2' }>) => {
  const parts = [auth.clientSecret, auth.password, auth.privateKey, auth.subjectToken, auth.actorToken].map((x) => x ?? '');
  return parts.some(Boolean) ? createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16) : '';
};
// (per session, `currentNet().id`: on a server with several users one user's token is never another's)
const oauth2Key = (auth: Extract<AuthConfig, { type: 'oauth2' }>) =>
  [currentNet().id, auth.grantType, auth.tokenUrl, auth.clientId, auth.scope ?? '', auth.username ?? '', auth.audience ?? '', auth.issuer ?? '', auth.resource ?? '', secretMark(auth), dpopMark(auth)].join('|');

/** What "Get token" shows: whether the token call works, when the token ends, its scope, and the token itself masked. */
export interface OAuth2TokenInfo {
  tokenType: string;
  /** `Bearer 1a2b…9z8y` */
  tokenMasked: string;
  expiresAt: string;
  expiresInSeconds: number;
  scope?: string;
  grantType: string;
  tokenUrl: string;
  hasRefreshToken: boolean;
}

/**
 * Run the OAuth 2.0 grant now (what the first send would do) and say what came back, the secret masked. `fresh` (the default)
 * asks the server for a new token even when one is cached; the new one is cached for the next send. An error is the
 * token endpoint's own, with its body (redacted).
 */
export async function fetchOAuth2Token(auth: AuthConfig, ctx: AuthContext, o: { fresh?: boolean } = {}): Promise<OAuth2TokenInfo> {
  if (auth.type !== 'oauth2') throw new ApsError('ValidationError', 'Get token is for OAuth 2.0 auth', { suggestions: ['Choose the OAuth 2.0 type in the Authorization tab.'] });
  if (!auth.tokenUrl && !auth.issuer?.trim()) throw new ApsError('ConfigurationError', 'The token URL is empty', { suggestions: ['Fill in the access token URL of the OAuth 2.0 auth, or the issuer (the URL is then read from its discovery document).'] });
  if (o.fresh !== false) tokenCache.delete(oauth2Key(auth));
  const t = await getOAuth2Token(auth, ctx);
  const tok = t.accessToken;
  return {
    tokenType: t.tokenType,
    tokenMasked: `${t.tokenType} ${tok.length > 12 ? `${tok.slice(0, 4)}…${tok.slice(-4)}` : '••••'}`,
    expiresAt: new Date(t.expiresAt).toISOString(),
    expiresInSeconds: Math.max(0, Math.round((t.expiresAt - Date.now()) / 1000)),
    ...(auth.scope ? { scope: auth.scope } : {}),
    grantType: auth.grantType,
    tokenUrl: auth.tokenUrl || (await discoverEndpoints(auth, ctx)).tokenUrl,
    hasRefreshToken: !!t.refreshToken,
  };
}

async function getOAuth2Token(given: Extract<AuthConfig, { type: 'oauth2' }>, ctx: AuthContext): Promise<CachedToken> {
  const key = oauth2Key(given);
  const cached = tokenCache.get(key);
  if (cached && cached.expiresAt > Date.now() + 10_000) return cached;
  // the URLs left empty come from the issuer's discovery document
  const auth = await discoverEndpoints(given, ctx);
  ctx.redactor?.addSecret(auth.clientSecret);
  ctx.redactor?.addSecret(auth.password);

  // an expired token with a refresh token: refresh it (no browser); if the server refuses, start over
  if (cached?.refreshToken) {
    ctx.redactor?.addSecret(cached.refreshToken);
    const form = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: cached.refreshToken });
    if (auth.scope) form.set('scope', auth.scope);
    try {
      return await requestToken(auth, form, key, ctx, cached.refreshToken);
    } catch (e) {
      if ((e as ApsError).kind !== 'AuthenticationError') throw e;
      tokenCache.delete(key);
    }
  }

  if (auth.grantType === 'device_code') return deviceCodeFlow(auth, key, ctx);

  if (auth.grantType === 'token-exchange') {
    if (!auth.subjectToken?.trim()) throw new ApsError('ConfigurationError', 'A token exchange needs the token to exchange: subjectToken (usually a {{variable}} that holds the token a sign-in gave)');
    if (auth.clientAuth === 'private_key_jwt') throw new ApsError('ConfigurationError', 'A token exchange sends the client id and secret in the body or as a Basic header: private_key_jwt is not offered for it');
    const t = await tokenExchange(
      {
        tokenUrl: auth.tokenUrl,
        subjectToken: auth.subjectToken,
        subjectTokenType: auth.subjectTokenType || 'access_token',
        actorToken: auth.actorToken || undefined,
        actorTokenType: auth.actorTokenType || undefined,
        audience: auth.audience || undefined,
        resource: auth.resource || undefined,
        scope: auth.scope || undefined,
        requestedTokenType: auth.requestedTokenType || undefined,
        clientId: auth.clientId || undefined,
        clientSecret: auth.clientSecret || undefined,
        clientAuth: auth.clientAuth === 'header' ? 'basic' : 'body',
      },
      { redactor: ctx.redactor, signal: ctx.signal, fetchImpl: ctx.fetchImpl, ...(auth.dpop ? { dpop: dpopKeyOf(auth, ctx.redactor, key) } : {}) },
    );
    const tok: CachedToken = { accessToken: t.accessToken, tokenType: t.tokenType, expiresAt: t.expiresAt, ...(t.refreshToken ? { refreshToken: t.refreshToken } : {}) };
    tokenCache.set(key, tok);
    return tok;
  }

  const form = new URLSearchParams();
  form.set('grant_type', auth.grantType);
  if (auth.scope) form.set('scope', auth.scope);
  if (auth.audience) form.set('audience', auth.audience);

  if (auth.grantType === 'password') {
    form.set('username', auth.username ?? '');
    form.set('password', auth.password ?? '');
  } else if (auth.grantType === 'authorization_code') {
    const { code, verifier, redirectUri } = await authorizationCodeFlow(auth, ctx);
    form.set('code', code);
    form.set('redirect_uri', redirectUri);
    if (verifier) form.set('code_verifier', verifier);
  }
  return requestToken(auth, form, key, ctx);
}

/**
 * The device code grant (RFC 8628): a code is shown (and the address opened when there is a browser), then the token URL is
 * asked every few seconds until the person approved, refused, or the code ended.
 */
async function deviceCodeFlow(auth: Extract<AuthConfig, { type: 'oauth2' }>, key: string, ctx: AuthContext): Promise<CachedToken> {
  const d = await requestDeviceCode(auth, ctx, (form, headers, url) => clientCredentials(auth, form, headers, ctx, url));
  let wait = d.intervalSec;
  for (;;) {
    await pause(wait * 1000, ctx.signal);
    if (Date.now() > d.expiresAt) throw new ApsError('TimeoutError', 'The device code ended before it was approved', { suggestions: ['Send again for a new code, and approve it in the browser within the time shown.'] });
    try {
      return await requestToken(auth, new URLSearchParams({ grant_type: DEVICE_GRANT, device_code: d.deviceCode }), key, ctx);
    } catch (e) {
      const code = (e as ApsError).details?.error;
      if (code === 'authorization_pending') continue;
      if (code === 'slow_down') wait += 5;
      else if (code === 'access_denied') throw new ApsError('AuthenticationError', 'The device code was refused in the browser');
      else if (code === 'expired_token') throw new ApsError('TimeoutError', 'The device code ended before it was approved', { suggestions: ['Send again for a new code.'] });
      else throw e;
    }
  }
}

/** Who the client is, added to a request to the provider: id and secret in the form (default), a Basic header, or a signed assertion. */
function clientCredentials(auth: Extract<AuthConfig, { type: 'oauth2' }>, form: URLSearchParams, headers: Record<string, string>, ctx: AuthContext, url: string): void {
  if (auth.clientAuth === 'private_key_jwt') {
    // the audience is the token URL (what providers check), also for the device authorization request
    for (const [k, v] of Object.entries(clientAssertionFields(auth, auth.tokenUrl || url, ctx.redactor))) form.set(k, v);
  } else if (auth.clientAuth === 'header') {
    // RFC 6749 §2.3.1: form-urlencode id and secret, then Basic
    const basic = Buffer.from(`${encodeURIComponent(auth.clientId)}:${encodeURIComponent(auth.clientSecret ?? '')}`).toString('base64');
    ctx.redactor?.addSecret(basic);
    headers.authorization = `Basic ${basic}`;
  } else {
    form.set('client_id', auth.clientId);
    if (auth.clientSecret) form.set('client_secret', auth.clientSecret);
  }
}

/** POST to the token URL with the client's credentials (form body, a Basic header, or a signed assertion) and cache the answer. */
async function requestToken(auth: Extract<AuthConfig, { type: 'oauth2' }>, form: URLSearchParams, key: string, ctx: AuthContext, previousRefresh?: string): Promise<CachedToken> {
  const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
  clientCredentials(auth, form, headers, ctx, auth.tokenUrl);
  const f = ctx.fetchImpl ?? netFetch;
  // the network policy applies to the provider too (an address written out is never looked up, so only this check sees it)
  await assertUrlAllowed(auth.tokenUrl);
  // (redirect manual: the client's secret goes to the address that was given, and nowhere else)
  const post = (nonce?: string) =>
    f(auth.tokenUrl, {
      method: 'POST',
      headers: auth.dpop ? { ...headers, dpop: dpopProof({ key: dpopKeyOf(auth, ctx.redactor, key), method: 'POST', url: auth.tokenUrl, nonce }) } : headers,
      body: form.toString(),
      signal: ctx.signal,
      redirect: 'manual',
    });
  // DPoP: a server that wants its own nonce in the proof says so once, and is asked again with it
  const res = auth.dpop ? await withDpop(post) : await post();
  if (res.status >= 300 && res.status < 400)
    throw new ApsError('AuthenticationError', `The token address answered with a redirect (${res.status}${res.headers.get('location') ? ` to ${redirectHost(res.headers.get('location')!, auth.tokenUrl)}` : ''}): give the address it leads to as the token URL`);
  const text = await res.text();
  if (!res.ok)
    throw new ApsError('AuthenticationError', `OAuth 2.0 token request failed with HTTP ${res.status}`, {
      details: { body: ctx.redactor?.redactString(text.slice(0, 2000)) ?? text.slice(0, 2000), ...oauthError(text) },
      suggestions: ['Check client id/secret and token URL.', 'Check the requested scopes are allowed for this client.'],
    });
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(text);
  } catch {
    data = Object.fromEntries(new URLSearchParams(text));
  }
  const accessToken = String(data.access_token ?? '');
  if (!accessToken) throw new ApsError('AuthenticationError', 'OAuth 2.0 token response did not contain access_token');
  // a refresh answer may leave out the refresh token: keep using the previous one
  const refreshToken = typeof data.refresh_token === 'string' && data.refresh_token ? data.refresh_token : previousRefresh;
  ctx.redactor?.addSecret(refreshToken);
  const tok: CachedToken = {
    accessToken,
    tokenType: String(data.token_type ?? 'Bearer')
      .replace(/^bearer$/i, 'Bearer')
      .replace(/^dpop$/i, 'DPoP'),
    expiresAt: Date.now() + tokenLifetimeSec(data.expires_in) * 1000,
    ...(refreshToken ? { refreshToken } : {}),
  };
  tokenCache.set(key, tok);
  return tok;
}

/** The `error` code of a token endpoint's refusal (RFC 6749 §5.2), when its body is JSON with one. */
function oauthError(text: string): { error?: string } {
  try {
    const e = (JSON.parse(text) as { error?: unknown }).error;
    return typeof e === 'string' ? { error: e.slice(0, 80) } : {};
  } catch {
    return {};
  }
}

/** A callback URL the app can listen on: http on localhost / 127.0.0.1 / [::1], with an explicit port. */
export function loopbackRedirect(uri: string): { hosts: string[]; port: number; path: string } {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    throw new ApsError('ConfigurationError', `Callback URL "${uri}" is not a URL`);
  }
  const host = u.hostname === 'localhost' ? '127.0.0.1' : u.hostname === '[::1]' ? '::1' : u.hostname;
  if (u.protocol !== 'http:' || !['127.0.0.1', '::1'].includes(host) || !u.port)
    throw new ApsError('ConfigurationError', 'The callback URL must be http://localhost:<port>/… or http://127.0.0.1:<port>/… (TestPion listens there for the redirect)', {
      suggestions: ['Register a loopback callback such as http://localhost:8080/callback with the provider.'],
    });
  return { hosts: u.hostname === 'localhost' ? ['127.0.0.1', '::1'] : [host], port: Number(u.port), path: u.pathname || '/' };
}

/** Authorization Code (+PKCE) flow using a loopback redirect listener. */
async function authorizationCodeFlow(
  auth: Extract<AuthConfig, { type: 'oauth2' }>,
  ctx: AuthContext,
): Promise<{ code: string; verifier?: string; redirectUri: string }> {
  if (!auth.authUrl) throw new ApsError('ConfigurationError', 'Authorization URL is required for the authorization_code grant');
  // the address is handed to the operating system to open: only a web address (a file, a UNC path or another program's scheme in a
  // collection someone else wrote would start that program)
  if (!webAddress(auth.authUrl))
    throw new ApsError('ConfigurationError', 'The authorization URL must be an http:// or https:// address', { suggestions: ['Check the Auth URL of the OAuth 2.0 auth: it is the page of the provider where you sign in.'] });
  if (!ctx.openExternal)
    throw new ApsError('ConfigurationError', 'The authorization_code grant needs a browser and is only available in the desktop app', {
      suggestions: ['Use client_credentials in CI, or obtain a token in the desktop app and store it as a secret variable.'],
    });

  const verifier = auth.usePkce !== false ? b64url(randomBytes(32)) : undefined;
  const challenge = verifier ? b64url(createHash('sha256').update(verifier).digest()) : undefined;
  const state = b64url(randomBytes(16));
  const fixed = auth.redirectUri?.trim() ? loopbackRedirect(auth.redirectUri.trim()) : undefined;

  return new Promise((resolve, reject) => {
    const servers: Server[] = [];
    // close keep-alive connections too: a browser reusing one would reach this finished listener next time
    const closeAll = () => servers.forEach((x) => (x.close(), x.closeAllConnections()));
    let redirectUri = '';
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      closeAll();
      fn();
    };
    const handler = (req: IncomingMessage, res: ServerResponse) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      // only the callback path counts (a browser may also ask for /favicon.ico)
      if (u.pathname !== (fixed?.path ?? '/callback')) {
        res.writeHead(404, { connection: 'close' }).end();
        return;
      }
      const code = u.searchParams.get('code');
      const err = u.searchParams.get('error');
      res.writeHead(200, { 'content-type': 'text/html', connection: 'close' });
      res.end(`<html><body style="font-family:sans-serif"><h3>${code ? 'Authorization complete' : 'Authorization failed'}</h3><p>You can close this window and return to TestPion.</p></body></html>`);
      finish(() => {
        if (err || !code) return reject(new ApsError('AuthenticationError', `Authorization failed: ${err ?? 'no code returned'}`));
        if (u.searchParams.get('state') !== state) return reject(new ApsError('AuthenticationError', 'OAuth state mismatch'));
        resolve({ code, verifier, redirectUri });
      });
    };
    const timer = setTimeout(() => finish(() => reject(new ApsError('TimeoutError', 'Timed out waiting for the OAuth redirect'))), 5 * 60_000);
    const listen = (host: string, port: number) =>
      new Promise<number>((ok, fail) => {
        const srv = createServer(handler);
        srv.once('error', fail);
        srv.listen(port, host, () => {
          servers.push(srv);
          ok((srv.address() as AddressInfo).port);
        });
      });
    const openBrowser = (port: number) => {
      redirectUri = fixed ? auth.redirectUri!.trim() : `http://127.0.0.1:${port}/callback`;
      const u = new URL(auth.authUrl!);
      u.searchParams.set('response_type', 'code');
      u.searchParams.set('client_id', auth.clientId);
      u.searchParams.set('redirect_uri', redirectUri);
      u.searchParams.set('state', state);
      if (auth.scope) u.searchParams.set('scope', auth.scope);
      if (auth.audience) u.searchParams.set('audience', auth.audience);
      if (challenge) {
        u.searchParams.set('code_challenge', challenge);
        u.searchParams.set('code_challenge_method', 'S256');
      }
      Promise.resolve(ctx.openExternal!(u.toString())).catch((e) => finish(() => reject(e)));
    };
    const [first, ...more] = fixed?.hosts ?? ['127.0.0.1'];
    listen(first!, fixed?.port ?? auth.redirectPort ?? 0)
      .then(async (port) => {
        // "localhost" may resolve to ::1 in the browser: listen there too when the machine has IPv6
        for (const h of more) await listen(h, port).catch(() => undefined);
        openBrowser(port);
      })
      .catch((e: NodeJS.ErrnoException) =>
        finish(() =>
          reject(
            new ApsError('ConfigurationError', e.code === 'EADDRINUSE' ? `Port ${fixed?.port ?? auth.redirectPort} of the callback URL is in use` : `Couldn't listen for the OAuth callback: ${e.message}`, {
              suggestions: ['Close the program using that port, or use another callback URL (it must also be registered with the provider).'],
            }),
          ),
        ),
      );
  });
}

/** Whether a text is an http(s) address. */
function webAddress(url: string): boolean {
  try {
    return /^https?:$/.test(new URL(url.trim()).protocol);
  } catch {
    return false;
  }
}

/** Where a redirect leads, as its host only (an address may carry a token in its path or query). */
function redirectHost(location: string, base: string): string {
  try {
    return new URL(location, base).host;
  } catch {
    return 'another address';
  }
}
