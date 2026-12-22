import { constants, createPrivateKey, randomUUID, sign, type KeyObject } from 'node:crypto';
import type { AuthConfig } from '../../model/types.js';
import { ApsError } from '../../errors.js';
import type { Redactor } from '../../util/redact.js';
import { BoundedMap } from '../../util/collections.js';
import { netFetch } from '../../net/proxy.js';
import { assertUrlAllowed } from '../../net/policy.js';

/**
 * The parts of OAuth 2.0 beyond the three classic grants (auth.ts calls these):
 *
 * - discovery: the provider's `issuer` instead of each URL (OpenID Connect Discovery, RFC 8414);
 * - a signed client assertion instead of a client secret (`private_key_jwt`, RFC 7523);
 * - the device authorization grant (RFC 8628): a code a person approves in a browser on any device.
 */

type OAuth2 = Extract<AuthConfig, { type: 'oauth2' }>;

interface Ctx {
  redactor?: Redactor;
  signal?: AbortSignal;
  openExternal?: (url: string) => Promise<void> | void;
  fetchImpl?: typeof fetch;
  onDeviceCode?: (notice: DeviceCodeNotice) => void;
}

export const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';

/* ------------------------------------------------------------------ discovery */

interface Discovered {
  tokenUrl?: string;
  authUrl?: string;
  deviceUrl?: string;
  at: number;
}

// bounded: at most 100 issuers, each kept an hour (a provider's addresses do not move)
const discovered = new BoundedMap<string, Discovered>(100);
const DISCOVERY_TTL_MS = 3_600_000;

/** Forget what discovery documents said (with the cached tokens). */
export function clearDiscoveryCache(): void {
  discovered.clear();
}

const noSlash = (s: string) => s.replace(/\/+$/, '');

function httpUrl(v: unknown): string | undefined {
  if (typeof v !== 'string' || !v) return undefined;
  try {
    return /^https?:$/.test(new URL(v).protocol) ? v : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The auth with the URLs it left empty read from the issuer's discovery document: `<issuer>/.well-known/openid-configuration`,
 * else RFC 8414's `/.well-known/oauth-authorization-server`. The document must name the same issuer (a document of another
 * one would send the client's secret to an address nobody chose). Without an `issuer`, or with nothing empty, the auth is
 * returned as it is and nothing is asked.
 */
export async function discoverEndpoints(auth: OAuth2, ctx: Ctx): Promise<OAuth2> {
  const issuer = noSlash((auth.issuer ?? '').trim());
  const needs = !auth.tokenUrl || (auth.grantType === 'authorization_code' && !auth.authUrl) || (auth.grantType === 'device_code' && !auth.deviceUrl);
  if (!issuer || !needs) return auth;
  let base: URL;
  try {
    base = new URL(issuer);
    if (!/^https?:$/.test(base.protocol)) throw new Error('not http');
  } catch {
    throw new ApsError('ConfigurationError', `The issuer "${issuer.slice(0, 120)}" is not an http(s) URL`, { suggestions: ['Give the provider address its documentation calls the issuer, for example https://login.example.com/realms/shop.'] });
  }
  let d = discovered.get(issuer);
  if (!d || Date.now() - d.at > DISCOVERY_TTL_MS) {
    const f = ctx.fetchImpl ?? netFetch;
    const tries = [`${issuer}/.well-known/openid-configuration`, `${base.origin}/.well-known/oauth-authorization-server${noSlash(base.pathname)}`];
    let doc: Record<string, unknown> | undefined;
    let last = '';
    for (const url of tries) {
      await assertUrlAllowed(url); // the network policy applies to the provider too
      const res = await f(url, { headers: { accept: 'application/json' }, signal: ctx.signal, redirect: 'manual' });
      const text = (await res.text()).slice(0, 262_144);
      if (!res.ok) {
        last = `HTTP ${res.status} from ${url}`;
        continue;
      }
      try {
        doc = JSON.parse(text) as Record<string, unknown>;
        break;
      } catch {
        last = `${url} did not answer with JSON`;
      }
    }
    if (!doc) throw new ApsError('ConfigurationError', `No discovery document for the issuer ${issuer}: ${last}`, { suggestions: ['Check the issuer (it is the address before /.well-known/openid-configuration).', 'Or leave the issuer empty and fill in the token URL yourself.'] });
    if (noSlash(String(doc.issuer ?? '')) !== issuer)
      throw new ApsError('AuthenticationError', `The discovery document of ${issuer} names another issuer (${String(doc.issuer ?? 'none').slice(0, 120)}): its addresses are not used`, {
        suggestions: ['Give the issuer exactly as the document names it, or fill in the token URL yourself.'],
      });
    // an issuer read over https names https addresses: a plain http one would carry the client's secret in the clear
    const endpoint = (name: string): string | undefined => {
      const url = httpUrl(doc![name]);
      if (!url || base.protocol !== 'https:') return url;
      const u = new URL(url);
      if (u.protocol === 'https:' || /^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname) || u.hostname.endsWith('.localhost')) return url;
      throw new ApsError('AuthenticationError', `The discovery document of ${issuer} names an address without https for ${name} (${u.origin}): it is not used`, {
        suggestions: ['Fill in the URL yourself when the provider really answers there.'],
      });
    };
    d = { tokenUrl: endpoint('token_endpoint'), authUrl: endpoint('authorization_endpoint'), deviceUrl: endpoint('device_authorization_endpoint'), at: Date.now() };
    discovered.set(issuer, d);
  }
  const out: OAuth2 = { ...auth, tokenUrl: auth.tokenUrl || d.tokenUrl || '', authUrl: auth.authUrl || d.authUrl, deviceUrl: auth.deviceUrl || d.deviceUrl };
  if (!out.tokenUrl) throw new ApsError('ConfigurationError', `The discovery document of ${issuer} has no token_endpoint`);
  if (auth.grantType === 'device_code' && !out.deviceUrl)
    throw new ApsError('ConfigurationError', `The provider at ${issuer} names no device authorization address (device_authorization_endpoint): it may not offer the device code grant`, { suggestions: ['Fill in the device authorization URL yourself when the provider has one.'] });
  return out;
}

/* ------------------------------------------------------------------ private_key_jwt */

function readKey(text: string): KeyObject {
  const t = text.trim();
  try {
    if (t.startsWith('{')) return createPrivateKey({ key: JSON.parse(t), format: 'jwk' });
    // a key kept in one line of an environment file has its line ends as \n
    return createPrivateKey(t.includes('\\n') && !t.includes('\n') ? t.replace(/\\n/g, '\n') : t);
  } catch (e) {
    throw new ApsError('ConfigurationError', "The private key of the client assertion can't be read: give a PEM (-----BEGIN PRIVATE KEY-----) or a JWK", { cause: e, suggestions: ['Keep the key in a secret variable and put {{thatVariable}} in the Private key field.'] });
  }
}

const b64 = (x: string | Buffer) => Buffer.from(x).toString('base64url');

/** A JWT signed with a private key: RSA → RS256, RSA-PSS → PS256, EC → ES256/ES384/ES512 by its curve, Ed25519 → EdDSA. */
export function signJwtWithKey(claims: Record<string, unknown>, privateKey: string, keyId?: string): string {
  const key = readKey(privateKey);
  let alg: string;
  let make: (data: Buffer) => Buffer;
  const type = key.asymmetricKeyType;
  if (type === 'rsa') [alg, make] = ['RS256', (d) => sign('sha256', d, key)];
  // PS256 (RFC 7518 �3.5): the salt is as long as the hash, not as long as the key allows (node's default)
  else if (type === 'rsa-pss') [alg, make] = ['PS256', (d) => sign('sha256', d, { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST })];
  else if (type === 'ed25519') [alg, make] = ['EdDSA', (d) => sign(null, d, key)];
  else if (type === 'ec') {
    const curve = key.asymmetricKeyDetails?.namedCurve;
    const found = ({ prime256v1: ['ES256', 'sha256'], secp384r1: ['ES384', 'sha384'], secp521r1: ['ES512', 'sha512'] } as Record<string, [string, string]>)[curve ?? ''];
    if (!found) throw new ApsError('ConfigurationError', `The private key's curve ${curve ?? '(unknown)'} cannot sign a client assertion: use P-256, P-384 or P-521`);
    [alg, make] = [found[0], (d) => sign(found[1], d, { key, dsaEncoding: 'ieee-p1363' })];
  } else throw new ApsError('ConfigurationError', `A ${type ?? 'key of this kind'} cannot sign a client assertion: use an RSA, EC or Ed25519 private key`);
  const head = b64(JSON.stringify({ alg, typ: 'JWT', ...(keyId ? { kid: keyId } : {}) }));
  const body = b64(JSON.stringify(claims));
  return `${head}.${body}.${make(Buffer.from(`${head}.${body}`)).toString('base64url')}`;
}

/** The form fields that say who the client is with a signed assertion (RFC 7523 §2.2): good for one minute, for this token URL only. */
export function clientAssertionFields(auth: OAuth2, audience: string, redactor?: Redactor): Record<string, string> {
  if (!auth.privateKey?.trim()) throw new ApsError('ConfigurationError', 'Client authentication "private key (JWT)" needs the private key', { suggestions: ['Fill in the Private key field (a secret variable holding the PEM).'] });
  redactor?.addSecret(auth.privateKey);
  const now = Math.floor(Date.now() / 1000);
  const assertion = signJwtWithKey({ iss: auth.clientId, sub: auth.clientId, aud: audience, jti: randomUUID(), iat: now, nbf: now - 5, exp: now + 60 }, auth.privateKey, auth.keyId?.trim() || undefined);
  redactor?.addSecret(assertion);
  return { client_id: auth.clientId, client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer', client_assertion: assertion };
}

/* ------------------------------------------------------------------ device code */

/** What a person needs to approve a device code grant. */
export interface DeviceCodeNotice {
  userCode: string;
  /** Where to type the code. */
  verificationUri: string;
  /** The same address with the code already in it, when the provider gives one. */
  verificationUriComplete?: string;
  expiresInSec: number;
  /** Whether the address was opened in the person's browser. */
  opened: boolean;
}

export interface DeviceCode {
  deviceCode: string;
  /** Seconds between two asks of the token URL. */
  intervalSec: number;
  expiresAt: number;
}

/**
 * Ask the device authorization URL for a code and show it. `clientAuth` adds the client's own credentials to the form
 * and headers (the same way the token URL gets them).
 */
export async function requestDeviceCode(auth: OAuth2, ctx: Ctx, clientAuth: (form: URLSearchParams, headers: Record<string, string>, url: string) => void): Promise<DeviceCode> {
  if (!auth.deviceUrl) throw new ApsError('ConfigurationError', 'The device code grant needs the device authorization URL', { suggestions: ['Fill in the Device authorization URL, or the issuer (the URL is then read from its discovery document).'] });
  const form = new URLSearchParams();
  if (auth.scope) form.set('scope', auth.scope);
  if (auth.audience) form.set('audience', auth.audience);
  const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
  clientAuth(form, headers, auth.deviceUrl);
  await assertUrlAllowed(auth.deviceUrl); // the network policy applies to the provider too
  const res = await (ctx.fetchImpl ?? netFetch)(auth.deviceUrl, { method: 'POST', headers, body: form.toString(), signal: ctx.signal, redirect: 'manual' });
  const text = await res.text();
  if (!res.ok)
    throw new ApsError('AuthenticationError', `The device authorization request failed with HTTP ${res.status}`, {
      details: { body: ctx.redactor?.redactString(text.slice(0, 2000)) ?? text.slice(0, 2000) },
      suggestions: ['Check the device authorization URL and the client id.', 'Check that the client is allowed to use the device code grant.'],
    });
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new ApsError('AuthenticationError', 'The device authorization address did not answer with JSON');
  }
  const deviceCode = String(data.device_code ?? '');
  const userCode = String(data.user_code ?? '');
  // Google names it verification_url
  const verificationUri = httpUrl(data.verification_uri ?? data.verification_url);
  if (!deviceCode || !userCode || !verificationUri) throw new ApsError('AuthenticationError', 'The device authorization answer has no device_code, user_code and verification_uri (an http or https address)');
  ctx.redactor?.addSecret(deviceCode);
  const complete = httpUrl(data.verification_uri_complete);
  const expiresInSec = Math.min(Math.max(Number(data.expires_in) || 600, 1), 1800);
  let opened = false;
  if (ctx.openExternal) {
    try {
      await ctx.openExternal(complete ?? verificationUri);
      opened = true;
    } catch {
      /* the notice still says where to go */
    }
  }
  const n: DeviceCodeNotice = { userCode, verificationUri, ...(complete ? { verificationUriComplete: complete } : {}), expiresInSec, opened };
  // the app shows it in its window; a terminal gets it on stderr (stdout may be --json)
  if (ctx.onDeviceCode) ctx.onDeviceCode(n);
  else process.stderr.write(`\nOAuth 2.0 device code: open ${verificationUri} and enter the code ${userCode} (within ${Math.round(expiresInSec / 60) || 1} min). Waiting for the approval…\n`);
  const interval = Number(data.interval);
  // (between one second and a minute: a provider that names a fraction of a second is not asked a hundred times a second)
  return { deviceCode, intervalSec: Number.isFinite(interval) && interval > 0 ? Math.min(Math.max(interval, 1), 60) : 5, expiresAt: Date.now() + expiresInSec * 1000 };
}

/** Wait, or end early when the run is stopped. */
export function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new ApsError('TimeoutError', 'Stopped while waiting for the device code to be approved'));
    const onAbort = () => {
      clearTimeout(t);
      reject(new ApsError('TimeoutError', 'Stopped while waiting for the device code to be approved'));
    };
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
