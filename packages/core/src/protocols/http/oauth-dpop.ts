import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign, type JsonWebKey, type KeyObject } from 'node:crypto';
import { ApsError } from '../../errors.js';
import type { Redactor } from '../../util/redact.js';
import { netFetch } from '../../net/proxy.js';
import { assertUrlAllowed } from '../../net/policy.js';

/**
 * Two more parts of OAuth 2.0, beside oauth-more.ts:
 *
 * - DPoP (RFC 9449): a token bound to a key of the client. Every request carries a small signed proof (the `DPoP` header)
 *   that names the method and the address, so a stolen token is of no use without the key;
 * - token exchange (RFC 8693): one token is given to the token URL and another comes back (for another audience, or to
 *   act for someone).
 */

/* ------------------------------------------------------------------ DPoP */

export type DpopAlg = 'ES256' | 'RS256' | 'EdDSA';

/** A key that signs DPoP proofs. The private part stays with the client; the public JWK travels in every proof. */
export interface DpopKey {
  alg: DpopAlg;
  /** The private key as PEM (PKCS #8). */
  privateKey: string;
  privateJwk: JsonWebKey;
  /** The public key with only the members RFC 7638 names, so its thumbprint is the token's `jkt`. */
  publicJwk: JsonWebKey;
}

const b64 = (x: string | Buffer) => Buffer.from(x).toString('base64url');

/** Only the members of a public key that RFC 7638 names (never the private ones). */
function publicMembers(jwk: JsonWebKey): JsonWebKey {
  if (jwk.kty === 'EC') return { kty: 'EC', crv: jwk.crv, x: jwk.x, y: jwk.y };
  if (jwk.kty === 'RSA') return { kty: 'RSA', n: jwk.n, e: jwk.e };
  if (jwk.kty === 'OKP') return { kty: 'OKP', crv: jwk.crv, x: jwk.x };
  throw new ApsError('ConfigurationError', `A ${String(jwk.kty ?? 'key of this kind')} key cannot sign a DPoP proof: use an EC P-256, RSA or Ed25519 key`);
}

function algOf(key: KeyObject): DpopAlg {
  const type = key.asymmetricKeyType;
  if (type === 'rsa') return 'RS256';
  if (type === 'ed25519') return 'EdDSA';
  if (type === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1') return 'ES256';
  throw new ApsError(
    'ConfigurationError',
    `A ${type === 'ec' ? `key on the curve ${key.asymmetricKeyDetails?.namedCurve ?? '(unknown)'}` : (type ?? 'key of this kind')} cannot sign a DPoP proof: use an EC P-256, RSA or Ed25519 private key`,
  );
}

function keyFrom(priv: KeyObject): DpopKey {
  return {
    alg: algOf(priv),
    privateKey: priv.export({ type: 'pkcs8', format: 'pem' }) as string,
    privateJwk: priv.export({ format: 'jwk' }),
    publicJwk: publicMembers(createPublicKey(priv).export({ format: 'jwk' })),
  };
}

/** A new key pair for DPoP proofs: EC P-256 (the default, what every server takes), RSA 2048 or Ed25519. */
export function createDpopKey(alg: DpopAlg = 'ES256'): DpopKey {
  if (alg === 'ES256') return keyFrom(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey);
  if (alg === 'RS256') return keyFrom(generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey);
  if (alg === 'EdDSA') return keyFrom(generateKeyPairSync('ed25519').privateKey);
  throw new ApsError('ConfigurationError', `DPoP proofs are signed with ES256, RS256 or EdDSA, not ${String(alg)}`);
}

/** A DPoP key from a private key someone already has: a PEM or a JWK (as text). */
export function readDpopKey(privateKey: string): DpopKey {
  const t = privateKey.trim();
  let key: KeyObject;
  try {
    // a key kept in one line of an environment file has its line ends as \n
    key = t.startsWith('{') ? createPrivateKey({ key: JSON.parse(t), format: 'jwk' }) : createPrivateKey(t.includes('\\n') && !t.includes('\n') ? t.replace(/\\n/g, '\n') : t);
  } catch (e) {
    throw new ApsError('ConfigurationError', "The DPoP private key can't be read: give a PEM (-----BEGIN PRIVATE KEY-----) or a JWK", {
      cause: e,
      suggestions: ['Keep the key in a secret variable and put {{thatVariable}} in the DPoP key field.', 'Or leave the field empty: a key is then made for the run.'],
    });
  }
  return keyFrom(key);
}

/**
 * The thumbprint of a JWK (RFC 7638): the SHA-256 of its required members, in alphabetical order and without spaces, as
 * base64url. For a DPoP key this is the `jkt` a bound token carries in `cnf`.
 */
export function jwkThumbprint(jwk: JsonWebKey): string {
  const members = jwk.kty === 'oct' ? { k: jwk.k, kty: 'oct' } : publicMembers(jwk);
  const sorted = Object.fromEntries(
    Object.entries(members)
      .filter(([, v]) => typeof v === 'string' && v)
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  );
  const need = jwk.kty === 'EC' ? 4 : jwk.kty === 'RSA' || jwk.kty === 'OKP' ? 3 : 2;
  if (Object.keys(sorted).length !== need)
    throw new ApsError(
      'ConfigurationError',
      `The ${String(jwk.kty)} key is incomplete: a thumbprint needs ${jwk.kty === 'EC' ? 'crv, x and y' : jwk.kty === 'RSA' ? 'n and e' : jwk.kty === 'OKP' ? 'crv and x' : 'k'}`,
    );
  return createHash('sha256').update(JSON.stringify(sorted)).digest('base64url');
}

/** The address a proof names (`htu`): the request's URL without its query and fragment (RFC 9449 §4.2). */
export function dpopHtu(url: string | URL): string {
  let u: URL;
  try {
    u = new URL(String(url));
  } catch {
    throw new ApsError('ConfigurationError', `A DPoP proof needs the request's full URL; "${String(url).slice(0, 120)}" is not one`);
  }
  return `${u.origin}${u.pathname}`;
}

export interface DpopProofInput {
  /** The key from createDpopKey or readDpopKey, or a private key as PEM / JWK text. */
  key: DpopKey | string;
  method: string;
  /** The request's URL; its query and fragment are left out of the proof. */
  url: string | URL;
  /** The token the request carries: the proof then holds its hash (`ath`). Not for the token URL itself. */
  accessToken?: string;
  /** The server's nonce (its `DPoP-Nonce` header), when it gave one. */
  nonce?: string;
  /** The time the proof is made, in milliseconds (default: now). */
  now?: number;
  /** The proof's own id (default: a random UUID); a server refuses a proof it has seen. */
  jti?: string;
}

/** A DPoP proof (RFC 9449 §4): a JWT of type dpop+jwt that carries the public key and is signed with the private one. */
export function dpopProof(o: DpopProofInput): string {
  const key = typeof o.key === 'string' ? readDpopKey(o.key) : o.key;
  const priv = createPrivateKey(key.privateKey);
  const head = b64(JSON.stringify({ typ: 'dpop+jwt', alg: key.alg, jwk: key.publicJwk }));
  const body = b64(
    JSON.stringify({
      jti: o.jti ?? randomUUID(),
      htm: o.method.toUpperCase(),
      htu: dpopHtu(o.url),
      iat: Math.floor((o.now ?? Date.now()) / 1000),
      ...(o.accessToken ? { ath: createHash('sha256').update(o.accessToken).digest('base64url') } : {}),
      ...(o.nonce ? { nonce: o.nonce } : {}),
    }),
  );
  const data = Buffer.from(`${head}.${body}`);
  // ES256 as r||s (JOSE), not the DER that node gives by default
  const sig = key.alg === 'ES256' ? sign('sha256', data, { key: priv, dsaEncoding: 'ieee-p1363' }) : key.alg === 'RS256' ? sign('sha256', data, priv) : sign(null, data, priv);
  return `${head}.${body}.${sig.toString('base64url')}`;
}

/** Whether an answer asks for a proof with the server's nonce: `use_dpop_nonce` in WWW-Authenticate (a resource) or in the JSON body (the token URL). */
async function wantsNonce(res: Response): Promise<boolean> {
  if (res.status !== 400 && res.status !== 401) return false;
  if (!res.headers.get('dpop-nonce')) return false;
  if (/error\s*=\s*"?use_dpop_nonce\b/i.test(res.headers.get('www-authenticate') ?? '')) return true;
  if (!/json/i.test(res.headers.get('content-type') ?? '')) return false;
  try {
    return ((await res.clone().json()) as { error?: unknown } | null)?.error === 'use_dpop_nonce';
  } catch {
    return false;
  }
}

/**
 * Send a request that carries a DPoP proof, and once more when the server answers that it wants its nonce in the proof
 * (400 or 401 with `use_dpop_nonce` and a `DPoP-Nonce` header). `send` makes the request, with the nonce to put in the
 * proof when there is one. `onNonce` hears every nonce a server gives, so the next request can start with it.
 */
export async function withDpop(send: (nonce?: string) => Promise<Response>, o: { nonce?: string; onNonce?: (nonce: string) => void } = {}): Promise<Response> {
  let res = await send(o.nonce);
  if (await wantsNonce(res)) {
    const nonce = res.headers.get('dpop-nonce')!;
    // the first answer is not read by anyone: let its connection go
    await res.body?.cancel().catch(() => undefined);
    res = await send(nonce);
  }
  const latest = res.headers.get('dpop-nonce');
  if (latest) o.onNonce?.(latest);
  return res;
}

/* ------------------------------------------------------------------ token exchange */

export const TOKEN_EXCHANGE_GRANT = 'urn:ietf:params:oauth:grant-type:token-exchange';

const TOKEN_TYPES: Record<string, string> = {
  access_token: 'urn:ietf:params:oauth:token-type:access_token',
  refresh_token: 'urn:ietf:params:oauth:token-type:refresh_token',
  id_token: 'urn:ietf:params:oauth:token-type:id_token',
  saml1: 'urn:ietf:params:oauth:token-type:saml1',
  saml2: 'urn:ietf:params:oauth:token-type:saml2',
  jwt: 'urn:ietf:params:oauth:token-type:jwt',
};

/** A token type as the token URL wants it: the short names (access_token, id_token, refresh_token, jwt, saml2) become their URNs; a URN or URI stays. */
export function tokenTypeUrn(type: string): string {
  const t = type.trim();
  const known = TOKEN_TYPES[t.toLowerCase()];
  if (known) return known;
  if (t.includes(':')) return t;
  throw new ApsError('ConfigurationError', `Unknown token type "${t.slice(0, 80)}"`, { suggestions: [`Use one of ${Object.keys(TOKEN_TYPES).join(', ')}, or the type's full URN.`] });
}

export interface TokenExchangeInput {
  tokenUrl: string;
  /** The token that is exchanged, and what it is. */
  subjectToken: string;
  subjectTokenType: string;
  /** The token of who acts for the subject (delegation), and what it is. */
  actorToken?: string;
  actorTokenType?: string;
  /** Where the new token will be used: a name the provider knows, or the address of the API (several, separated by spaces). */
  audience?: string;
  resource?: string;
  scope?: string;
  requestedTokenType?: string;
  clientId?: string;
  clientSecret?: string;
  /** How the client says who it is: an HTTP Basic header, or id and secret in the form (default). */
  clientAuth?: 'basic' | 'body';
}

export interface TokenExchangeContext {
  redactor?: Redactor;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  /** Ask for a token bound to this key: the request carries a DPoP proof. */
  dpop?: DpopKey;
}

/** What a grant gives back (the shape auth.ts caches), with what a token exchange adds. */
export interface ExchangedToken {
  accessToken: string;
  tokenType: string;
  expiresAt: number;
  refreshToken?: string;
  /** What the new token is, as a URN (RFC 8693 §2.2.1). */
  issuedTokenType?: string;
  scope?: string;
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

/** How long a token lives, from its `expires_in`: an hour when the answer has none or one that is not a number (at most ten years). */
export function tokenLifetimeSec(expiresIn: unknown): number {
  const n = typeof expiresIn === 'number' ? expiresIn : typeof expiresIn === 'string' && expiresIn.trim() ? Number(expiresIn) : NaN;
  return Number.isFinite(n) && n >= 0 ? Math.min(n, 315_360_000) : 3600;
}

/** Where a redirect leads, as its host only (an address may carry a token in its path or query). */
function redirectHost(location: string, base: string): string {
  try {
    return new URL(location, base).host;
  } catch {
    return 'another address';
  }
}

/**
 * Exchange a token for another one (RFC 8693). A refusal is an AuthenticationError with the provider's `error` code and
 * its body (redacted) in the details, like the other grants.
 */
export async function tokenExchange(o: TokenExchangeInput, ctx: TokenExchangeContext = {}): Promise<ExchangedToken> {
  if (!o.tokenUrl) throw new ApsError('ConfigurationError', 'The token URL is empty', { suggestions: ['Fill in the access token URL of the OAuth 2.0 auth.'] });
  if (!o.subjectToken)
    throw new ApsError('ConfigurationError', 'A token exchange needs the subject token: the token that is exchanged', {
      suggestions: ['Fill in the Subject token field, for example {{userToken}} from an earlier step.'],
    });
  if (o.actorToken && !o.actorTokenType) throw new ApsError('ConfigurationError', 'The actor token needs its type', { suggestions: ['Set the actor token type, for example access_token.'] });
  const r = ctx.redactor;
  r?.addSecret(o.subjectToken);
  r?.addSecret(o.actorToken);
  r?.addSecret(o.clientSecret);

  const form = new URLSearchParams({ grant_type: TOKEN_EXCHANGE_GRANT, subject_token: o.subjectToken, subject_token_type: tokenTypeUrn(o.subjectTokenType || 'access_token') });
  if (o.actorToken) {
    form.set('actor_token', o.actorToken);
    form.set('actor_token_type', tokenTypeUrn(o.actorTokenType!));
  }
  if (o.requestedTokenType) form.set('requested_token_type', tokenTypeUrn(o.requestedTokenType));
  // several audiences or resources: one field each
  for (const a of (o.audience ?? '').split(/\s+/).filter(Boolean)) form.append('audience', a);
  for (const a of (o.resource ?? '').split(/\s+/).filter(Boolean)) form.append('resource', a);
  if (o.scope) form.set('scope', o.scope);

  const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
  if (o.clientId && o.clientAuth === 'basic') {
    // RFC 6749 §2.3.1: form-urlencode id and secret, then Basic
    const basic = Buffer.from(`${encodeURIComponent(o.clientId)}:${encodeURIComponent(o.clientSecret ?? '')}`).toString('base64');
    r?.addSecret(basic);
    headers.authorization = `Basic ${basic}`;
  } else if (o.clientId) {
    form.set('client_id', o.clientId);
    if (o.clientSecret) form.set('client_secret', o.clientSecret);
  }

  const f = ctx.fetchImpl ?? netFetch;
  await assertUrlAllowed(o.tokenUrl); // the network policy applies to the provider too
  const post = (nonce?: string) =>
    f(o.tokenUrl, {
      method: 'POST',
      headers: ctx.dpop ? { ...headers, dpop: dpopProof({ key: ctx.dpop, method: 'POST', url: o.tokenUrl, nonce }) } : headers,
      body: form.toString(),
      signal: ctx.signal,
      redirect: 'manual', // the tokens go to the address that was given, and nowhere else
    });
  const res = ctx.dpop ? await withDpop(post) : await post();
  if (res.status >= 300 && res.status < 400)
    throw new ApsError(
      'AuthenticationError',
      `The token address answered with a redirect (${res.status}${res.headers.get('location') ? ` to ${redirectHost(res.headers.get('location')!, o.tokenUrl)}` : ''}): give the address it leads to as the token URL`,
    );
  const text = await res.text();
  if (!res.ok)
    throw new ApsError('AuthenticationError', `OAuth 2.0 token exchange failed with HTTP ${res.status}`, {
      details: { body: r?.redactString(text.slice(0, 2000)) ?? text.slice(0, 2000), ...oauthError(text) },
      suggestions: ['Check that the subject token is still valid and of the type given.', 'Check that the client may exchange tokens for this audience and scope.'],
    });
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new ApsError('AuthenticationError', 'The token address did not answer with JSON');
  }
  const accessToken = String(data.access_token ?? '');
  if (!accessToken) throw new ApsError('AuthenticationError', 'OAuth 2.0 token response did not contain access_token');
  r?.addSecret(accessToken);
  const refreshToken = typeof data.refresh_token === 'string' && data.refresh_token ? data.refresh_token : undefined;
  r?.addSecret(refreshToken);
  return {
    accessToken,
    tokenType: String(data.token_type ?? 'Bearer')
      .replace(/^bearer$/i, 'Bearer')
      .replace(/^dpop$/i, 'DPoP'),
    expiresAt: Date.now() + tokenLifetimeSec(data.expires_in) * 1000,
    ...(refreshToken ? { refreshToken } : {}),
    ...(typeof data.issued_token_type === 'string' ? { issuedTokenType: data.issued_token_type } : {}),
    ...(typeof data.scope === 'string' ? { scope: data.scope } : {}),
  };
}
