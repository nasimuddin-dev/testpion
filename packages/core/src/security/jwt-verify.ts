import { constants, createHmac, createPublicKey, timingSafeEqual, verify, X509Certificate, type JsonWebKey, type KeyObject } from 'node:crypto';
import { ApsError, normalizeError } from '../errors.js';
import { BoundedMap } from '../util/collections.js';
import { decodeJwt, type DecodedJwt } from '../util/jwt.js';
import { netFetch } from '../net/proxy.js';
import { assertUrlAllowed } from '../net/policy.js';

/**
 * Whether a JSON Web Token was signed by who it should be: its signature checked with a key the person gives. The key is one
 * text, and what it is decides what it can check:
 *
 * - a PEM (public key or certificate), a JWK or a JWKS document: the RSA, elliptic curve and Ed25519 signatures;
 * - an http(s) address: the provider's key set, or the provider itself (its issuer), whose discovery document names the set;
 * - anything else is the shared secret of HS256 / HS384 / HS512 (`base64:` in front of one that is kept encoded).
 *
 * The token never chooses: a public key is not taken as a secret because the token says HS256 (the classic forgery), `none`
 * is never valid, and the addresses and keys a token's own header names (`jku`, `x5u`, `jwk`) are not looked at.
 */

export interface JwtVerification {
  /** The signature is right (says nothing about expiry or claims: those are in the decoded token). */
  valid: boolean;
  /** In words: what it was checked with, or why it is not valid. */
  message: string;
  algorithm?: string;
  /** What the key was. */
  keyType?: 'secret' | 'public-key' | 'jwks';
  /** The key of the set that was used. */
  keyId?: string;
  /** Where the key set was read from. */
  jwksUrl?: string;
}

export interface JwtVerifyOptions {
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

interface KeySet {
  keys: JsonWebKey[];
  url?: string;
  /** Set when the address was the issuer (or its discovery document): the token must name it. */
  issuer?: string;
  at: number;
}

const HASH: Record<string, string> = { '256': 'sha256', '384': 'sha384', '512': 'sha512' };
const CURVE: Record<string, string> = { ES256: 'prime256v1', ES384: 'secp384r1', ES512: 'secp521r1' };
const MAX_BYTES = 1_048_576;
const TIMEOUT_MS = 15_000;
const TTL_MS = 300_000;
/** A key id that is not in a kept set asks for the set again (the provider may have changed its keys), but not more often than this. */
const REFRESH_MS = 10_000;

// bounded: at most 50 addresses, each kept five minutes
const sets = new BoundedMap<string, KeySet>(50);

/** Forget the key sets that were read (with the cached tokens). */
export function clearJwksCache(): void {
  sets.clear();
}

const bad = (message: string, more: Partial<JwtVerification> = {}): JwtVerification => ({ valid: false, message, ...more });
const configError = (message: string, suggestions?: string[]) => new ApsError('ConfigurationError', message, suggestions ? { suggestions } : undefined);
const noSlash = (s: string) => s.replace(/\/+$/, '');

async function readJson(url: string, o: JwtVerifyOptions): Promise<{ doc?: Record<string, unknown>; why?: string }> {
  await assertUrlAllowed(url); // the network policy applies to the provider too
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const res = await (o.fetchImpl ?? netFetch)(url, { headers: { accept: 'application/json' }, redirect: 'manual', signal: o.signal ? AbortSignal.any([o.signal, timeout]) : timeout });
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    return { why: `HTTP ${res.status} from ${url}` };
  }
  const parts: Uint8Array[] = [];
  let size = 0;
  const reader = res.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      return { why: `${url} answered with more than 1 MB` };
    }
    parts.push(value);
  }
  try {
    const doc = JSON.parse(Buffer.concat(parts).toString('utf8')) as unknown;
    if (doc && typeof doc === 'object' && !Array.isArray(doc)) return { doc: doc as Record<string, unknown> };
  } catch {
    /* said below */
  }
  return { why: `${url} did not answer with a JSON object` };
}

const keysOf = (doc: Record<string, unknown> | undefined): JsonWebKey[] | undefined => (Array.isArray(doc?.keys) ? (doc.keys as unknown[]).filter((k): k is JsonWebKey => !!k && typeof k === 'object') : undefined);

/** The key set at an address: the set itself, a discovery document, or an issuer whose discovery document names the set. */
async function fetchKeySet(address: string, o: JwtVerifyOptions): Promise<KeySet> {
  let base: URL;
  try {
    base = new URL(address);
  } catch {
    throw configError(`The key address "${address.slice(0, 120)}" is not a URL`);
  }
  const first = await readJson(address, o);
  const direct = keysOf(first.doc);
  if (direct) return { keys: direct, url: address, at: Date.now() };
  let doc = typeof first.doc?.jwks_uri === 'string' ? first.doc : undefined;
  let why = first.why ?? `${address} is neither a key set nor a discovery document`;
  if (!doc) {
    const issuer = noSlash(address);
    for (const url of [`${issuer}/.well-known/openid-configuration`, `${base.origin}/.well-known/oauth-authorization-server${noSlash(base.pathname)}`]) {
      const r = await readJson(url, o);
      if (typeof r.doc?.jwks_uri === 'string') {
        // a document of another issuer would vouch for tokens nobody asked about
        if (noSlash(String(r.doc.issuer ?? '')) !== issuer) throw configError(`The discovery document of ${issuer} names another issuer (${String(r.doc.issuer ?? 'none').slice(0, 120)}): its keys are not used`);
        doc = r.doc;
        break;
      }
      why = r.why ?? `${url} names no jwks_uri`;
    }
  }
  if (!doc) throw configError(`No keys at ${address}: ${why}`, ["Give the address of the provider's key set (its jwks_uri), or its issuer: the address before /.well-known/openid-configuration."]);
  const jwksUrl = String(doc.jwks_uri);
  if (!/^https?:\/\//i.test(jwksUrl)) throw configError(`The discovery document of ${address} names a jwks_uri that is not an http(s) address`);
  // keys read without https can be swapped on the way: an https provider does not get to name such an address
  if (base.protocol === 'https:' && !/^https:/i.test(jwksUrl)) throw configError(`The discovery document of ${address} names a jwks_uri without https (${jwksUrl.slice(0, 120)}): it is not used`);
  const r = await readJson(jwksUrl, o);
  const keys = keysOf(r.doc);
  if (!keys) throw configError(`No keys at ${jwksUrl}: ${r.why ?? 'the document has no "keys" list'}`);
  return { keys, url: jwksUrl, issuer: typeof doc.issuer === 'string' ? doc.issuer : undefined, at: Date.now() };
}

async function keySet(address: string, wanted: string | undefined, o: JwtVerifyOptions): Promise<KeySet> {
  const kept = sets.get(address);
  const age = kept ? Date.now() - kept.at : Infinity;
  if (kept && age >= 0 && age < TTL_MS && (!wanted || age < REFRESH_MS || kept.keys.some((k) => k.kid === wanted))) return kept;
  const fresh = await fetchKeySet(address, o);
  sets.set(address, fresh);
  return fresh;
}

/** Checks an asymmetric signature; answers why the key cannot be used for this algorithm, or whether the signature is right. */
function verifyWith(alg: string, key: KeyObject, data: Buffer, signature: Buffer): boolean | string {
  const type = key.asymmetricKeyType;
  if (alg === 'EdDSA' || alg === 'Ed25519') return type === 'ed25519' || (alg === 'EdDSA' && type === 'ed448') ? verify(null, data, key, signature) : `the token is signed with ${alg}, the key is ${type}`;
  const hash = HASH[alg.slice(2)]!;
  if (alg.startsWith('ES')) {
    const curve = key.asymmetricKeyDetails?.namedCurve;
    return type === 'ec' && curve === CURVE[alg] ? verify(hash, data, { key, dsaEncoding: 'ieee-p1363' }, signature) : `the token is signed with ${alg}, the key is ${type}${curve ? ` (${curve})` : ''}`;
  }
  if (alg.startsWith('PS')) return type === 'rsa' || type === 'rsa-pss' ? verify(hash, data, { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST }, signature) : `the token is signed with ${alg}, the key is ${type}`;
  return type === 'rsa' ? verify(hash, data, { key, padding: constants.RSA_PKCS1_PADDING }, signature) : `the token is signed with ${alg}, the key is ${type}`;
}

const SUPPORTED = /^(?:(?:HS|RS|PS|ES)(?:256|384|512)|EdDSA|Ed25519)$/;

/**
 * Check the signature of a JWT with `key` (see above for what it can be). A token that is not valid is an answer, not an
 * error; a key that cannot be read, or an address without keys, throws.
 */
export async function verifyJwt(token: string, key: string, o: JwtVerifyOptions = {}): Promise<JwtVerification> {
  let d: DecodedJwt;
  try {
    d = decodeJwt(token);
  } catch (e) {
    return bad((e as Error).message);
  }
  if (!key.trim()) throw configError('No key to check the signature with', ['Give the shared secret, a public key (PEM or JWK), the address of a key set (JWKS) or the issuer.']);
  const left = /\{\{[^{}]+\}\}/.exec(key)?.[0];
  if (left) throw configError(`The variable ${left} of the key has no value`, ['Set it in the environment, or choose the environment that has it.']);
  const alg = String(d.header.alg ?? '');
  const [head, body, sig = ''] = d.token.split('.');
  if (/^none$/i.test(alg) || !alg) return bad('the token is not signed (alg none): anyone could have written it', { algorithm: alg || undefined });
  if (!SUPPORTED.test(alg)) return bad(`the algorithm ${alg.slice(0, 40)} is not one TestPion can check`, { algorithm: alg });
  if (!sig) return bad('the token has no signature', { algorithm: alg });
  // extensions the token says must be understood: none are, so it may not be accepted (RFC 7515, 4.1.11)
  if (d.header.crit !== undefined) return bad('the token has critical header fields (crit) that TestPion does not know', { algorithm: alg });
  const data = Buffer.from(`${head}.${body}`);
  const signature = Buffer.from(sig, 'base64url');
  const text = key.trim();
  const url = /^https?:\/\//i.test(text);
  const json = text.startsWith('{');
  const pem = text.startsWith('-----BEGIN');

  if (alg.startsWith('HS')) {
    if (url || json || pem) return bad(`the token says ${alg}, which needs a shared secret; a public key was given (a token forged from the public key looks like this)`, { algorithm: alg, keyType: url || json ? 'jwks' : 'public-key' });
    // the secret as it was given: spaces around it would be part of it for the server too
    const secret = key.startsWith('base64:') ? Buffer.from(key.slice(7).trim(), 'base64') : Buffer.from(key);
    const want = createHmac(HASH[alg.slice(2)]!, secret).update(data).digest();
    const ok = want.length === signature.length && timingSafeEqual(want, signature);
    return { valid: ok, message: ok ? `signature verified (${alg}, shared secret)` : 'the signature does not match the shared secret: another secret signed it, or the token was changed', algorithm: alg, keyType: 'secret' };
  }

  if (!url && !json && !pem) return bad(`the token is signed with ${alg}: a public key is needed (PEM, JWK, or the address of the key set or issuer), not a secret`, { algorithm: alg, keyType: 'secret' });
  if (pem) {
    let k: KeyObject;
    try {
      // a key kept in one line of an environment file has its line ends as \n
      const t = text.includes('\\n') && !text.includes('\n') ? text.replace(/\\n/g, '\n') : text;
      k = t.startsWith('-----BEGIN CERTIFICATE') ? new X509Certificate(t).publicKey : createPublicKey(t);
    } catch (e) {
      throw new ApsError('ConfigurationError', "The public key can't be read: give a PEM (-----BEGIN PUBLIC KEY-----), a certificate or a JWK", { cause: e });
    }
    const r = verifyWith(alg, k, data, signature);
    return { valid: r === true, message: typeof r === 'string' ? r : r ? `signature verified (${alg}, public key)` : 'the signature does not match the public key: another key signed it, or the token was changed', algorithm: alg, keyType: 'public-key' };
  }

  const kid = typeof d.header.kid === 'string' ? d.header.kid : undefined;
  let set: KeySet;
  if (url) set = await keySet(text, kid, o);
  else {
    let doc: Record<string, unknown>;
    try {
      doc = JSON.parse(text) as Record<string, unknown>;
    } catch (e) {
      throw new ApsError('ConfigurationError', "The key is not a JWK or JWKS: its JSON can't be read", { cause: e });
    }
    set = { keys: keysOf(doc) ?? [doc as JsonWebKey], at: 0 };
  }
  const about = { algorithm: alg, keyType: 'jwks' as const, ...(set.url ? { jwksUrl: set.url } : {}) };
  if (set.issuer && d.payload.iss !== set.issuer) return bad(`the token's issuer is ${JSON.stringify(d.payload.iss ?? null)}, not ${set.issuer}`, about);
  // keys for encryption, or for another algorithm, are not for this; a set of one key without an id serves any token
  const usable = set.keys.filter((k) => (k.use === undefined || k.use === 'sig') && (k.alg === undefined || k.alg === alg || (/^Ed/.test(alg) && /^Ed/.test(String(k.alg)))) && k.kty !== 'oct');
  const named = kid ? usable.filter((k) => k.kid === kid) : usable;
  const tries = named.length ? named : usable.filter((k) => k.kid === undefined);
  if (!tries.length) return bad(kid ? `the key set has no signing key "${kid.slice(0, 80)}" for ${alg}${set.keys.length ? ` (it has ${set.keys.slice(0, 6).map((k) => String(k.kid ?? 'one without id')).join(', ')})` : ' (it is empty)'}` : `the key set has no signing key for ${alg}`, about);
  let why: string | undefined;
  for (const jwk of tries.slice(0, 50)) {
    try {
      const r = verifyWith(alg, createPublicKey({ key: jwk, format: 'jwk' }), data, signature);
      if (r === true) return { valid: true, message: `signature verified (${alg}${jwk.kid ? `, key ${String(jwk.kid)}` : ''})`, ...about, ...(jwk.kid ? { keyId: String(jwk.kid) } : {}) };
      if (typeof r === 'string') why = r;
    } catch (e) {
      why = `a key of the set can't be read: ${normalizeError(e).message}`;
    }
  }
  return bad(why ?? `the signature does not match ${kid && named.length ? `the key "${kid.slice(0, 80)}"` : 'any key of the set'}: another key signed it, or the token was changed`, { ...about, ...(kid && named.length ? { keyId: kid } : {}) });
}
