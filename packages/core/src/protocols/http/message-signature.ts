import { constants, createHash, createHmac, createPrivateKey, createPublicKey, randomBytes, sign, type JsonWebKey, type KeyObject } from 'node:crypto';
import type { AuthConfig } from '../../model/types.js';
import { ApsError } from '../../errors.js';
import type { Redactor } from '../../util/redact.js';
import { jwkThumbprint } from './oauth-dpop.js';

/**
 * HTTP Message Signatures (RFC 9421) with Content-Digest (RFC 9530): the parts of a request that are named (its method,
 * its address, headers, the digest of its body) are written as lines of text, the signature base, and signed with a private
 * key or a shared secret. The request then carries `Signature-Input` (what was signed, when, with which key) and `Signature`.
 */

export type MessageSignatureAuth = Extract<AuthConfig, { type: 'httpsig' }>;

/** What is signed when nothing is named. The digest of a body comes on top of it. */
export const DEFAULT_COMPONENTS = '@method, @target-uri';

/** The parts of a request a name with @ stands for. */
const DERIVED = ['@method', '@target-uri', '@authority', '@scheme', '@request-target', '@path', '@query', '@query-param'];
/** Headers a request has only with a body: a folder's list may name them, and a GET below it is signed without them. */
const BODY_HEADERS = new Set(['content-digest', 'content-type', 'content-length']);

const invalid = (message: string, ...suggestions: string[]) => new ApsError('ConfigurationError', message, suggestions.length ? { suggestions } : {});

/** A structured field string (RFC 8941 §3.3.3): printable ASCII between quotes. */
function quoted(value: string, what: string): string {
  if (!/^[\x20-\x7e]*$/.test(value)) throw invalid(`${what} of a message signature may only hold printable ASCII characters`);
  return `"${value.replace(/[\\"]/g, '\\$&')}"`;
}

/** The names in a list such as `@method, "@authority", content-type`: commas, spaces and new lines part them, except inside quotes. */
export function parseComponents(list: string | undefined): string[] {
  const text = list?.trim() ? list : DEFAULT_COMPONENTS;
  const out: string[] = [];
  for (const m of text.matchAll(/(?:"[^"]*"|[^\s,"])+/g)) {
    // written as in the header ("@method"), or without the quotes; a parameter's name keeps its own
    const name = m[0].replace(/^"([^"]*)"/, '$1');
    if (name && !out.includes(name)) out.push(name);
  }
  return out;
}

/** application/x-www-form-urlencoded percent-encoding, with %20 for a space (RFC 9421 §2.2.8). */
const formEncode = (s: string) => encodeURIComponent(s).replace(/[!'()~]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

interface Component {
  /** As it is written in the base and in Signature-Input. */
  id: string;
  value: string;
}

/** One line of the signature base, or undefined for a body header of a request without a body. */
function component(raw: string, method: string, url: URL, headers: Headers, bodyLength: number | undefined): Component | undefined {
  const [head = '', ...params] = raw.split(';');
  const name = head.trim().toLowerCase();
  const id = quoted(name, 'A component name');
  if (name.startsWith('@')) {
    if (name === '@query-param') {
      const m = /^@query-param\s*;\s*name="([^"]*)"$/i.exec(raw.trim());
      if (!m) throw invalid('@query-param needs the name of the parameter: @query-param;name="page"');
      let wanted = m[1]!;
      try {
        wanted = decodeURIComponent(wanted);
      } catch {
        /* a % that encodes nothing: the name as it is */
      }
      const values = url.searchParams.getAll(wanted);
      if (values.length !== 1)
        throw invalid(values.length ? `The query parameter "${wanted}" is there ${values.length} times: it cannot be signed on its own` : `The request has no query parameter "${wanted}" to sign`, 'Sign @query instead: it covers the whole query.');
      return { id: `${id};name=${quoted(formEncode(wanted), 'A parameter name')}`, value: formEncode(values[0]!) };
    }
    if (params.length) throw invalid(`"${raw}": ${name} takes no parameters`);
    switch (name) {
      case '@method':
        return { id, value: method };
      case '@target-uri':
        return { id, value: url.href.replace(/#.*$/, '') };
      case '@authority':
        return { id, value: url.host.toLowerCase() };
      case '@scheme':
        return { id, value: url.protocol.replace(':', '') };
      case '@request-target':
        return { id, value: url.pathname + url.search };
      case '@path':
        return { id, value: url.pathname };
      case '@query':
        return { id, value: url.search || '?' };
      default:
        throw invalid(`"${name}" is not a part of a request that can be signed`, `Use a header's name or one of ${DERIVED.join(', ')}.`);
    }
  }
  if (params.length) throw invalid(`"${raw}": header parameters (;${params[0]!.trim()}) are not supported in a message signature`, 'Give the name of the header only.');
  if (!/^[a-z0-9!#$%&'*+.^_`|~-]+$/.test(name)) throw invalid(`"${name}" is not a header name`);
  let value = headers.get(name) ?? undefined;
  // added by the connection, so the request does not hold them yet
  if (value === undefined && name === 'host') value = url.host;
  if (value === undefined && name === 'content-length' && bodyLength !== undefined) value = String(bodyLength);
  if (value === undefined) {
    if (BODY_HEADERS.has(name) && bodyLength === undefined) return undefined;
    throw invalid(`The message signature covers the header "${name}", which the request does not have`, `Add the header, or take ${name} out of Signed parts.`);
  }
  return { id, value: value.trim() };
}

function readKey(text: string): KeyObject {
  const t = text.trim();
  try {
    if (t.startsWith('{')) return createPrivateKey({ key: JSON.parse(t) as JsonWebKey, format: 'jwk' });
    // a key kept in one line of an environment file has its line ends as \n
    return createPrivateKey(t.includes('\\n') && !t.includes('\n') ? t.replace(/\\n/g, '\n') : t);
  } catch (e) {
    throw new ApsError('ConfigurationError', "The private key of the message signature can't be read: give a PEM (-----BEGIN PRIVATE KEY-----) or a JWK", {
      cause: e,
      suggestions: ['Keep the key in a secret variable and put {{thatVariable}} in the Private key field.'],
    });
  }
}

interface Signer {
  alg: string;
  /** Who signed, when no key id is given: the thumbprint of the public key (RFC 7638), as Web Bot Auth asks for. */
  thumbprint?: string;
  sign(base: Buffer): Buffer;
}

function signerOf(a: MessageSignatureAuth): Signer {
  if (a.algorithm === 'hmac-sha256') {
    if (!a.secret) throw invalid('HMAC message signatures need a shared secret', 'Reference a secret variable, e.g. {{signingSecret}}.');
    const key = a.secretIsBase64 ? Buffer.from(a.secret.trim(), 'base64') : Buffer.from(a.secret);
    if (!key.length) throw invalid('The shared secret of the message signature is not Base64');
    return { alg: 'hmac-sha256', sign: (d) => createHmac('sha256', key).update(d).digest() };
  }
  if (!a.privateKey?.trim()) throw invalid('Message signatures need a private key', 'Reference a secret variable, e.g. {{signingKey}}.', 'With a shared secret, choose the algorithm HMAC SHA-256.');
  const key = readKey(a.privateKey);
  const type = key.asymmetricKeyType;
  const fit = (alg: string, does: Signer['sign']): Signer => {
    if (a.algorithm && a.algorithm !== alg) throw invalid(`The private key signs with ${alg}, not with ${a.algorithm}`, 'Choose the algorithm From the key, or give the key that belongs to it.');
    return { alg, thumbprint: type === 'rsa-pss' ? undefined : jwkThumbprint(createPublicKey(key).export({ format: 'jwk' })), sign: does };
  };
  if (type === 'ed25519') return fit('ed25519', (d) => sign(null, d, key));
  if (type === 'ec') {
    const curve = key.asymmetricKeyDetails?.namedCurve;
    if (curve === 'prime256v1') return fit('ecdsa-p256-sha256', (d) => sign('sha256', d, { key, dsaEncoding: 'ieee-p1363' }));
    if (curve === 'secp384r1') return fit('ecdsa-p384-sha384', (d) => sign('sha384', d, { key, dsaEncoding: 'ieee-p1363' }));
    throw invalid(`The curve ${curve ?? '(unknown)'} cannot sign a message (RFC 9421): use P-256 or P-384`);
  }
  if (type === 'rsa' && a.algorithm === 'rsa-v1_5-sha256') return fit('rsa-v1_5-sha256', (d) => sign('sha256', d, key));
  if (type === 'rsa' || type === 'rsa-pss') return fit('rsa-pss-sha512', (d) => sign('sha512', d, { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 64 }));
  throw invalid(`A ${type ?? 'key of this kind'} cannot sign a message (RFC 9421): use an RSA, EC or Ed25519 private key`);
}

/** The bytes of a body, piece by piece: a file is never held in memory as a whole. */
async function digestOf(body: unknown, algorithm: 'sha-256' | 'sha-512'): Promise<string> {
  const hash = createHash(algorithm === 'sha-512' ? 'sha512' : 'sha256');
  if (body instanceof Blob) for await (const chunk of body.stream()) hash.update(chunk);
  else hash.update(body as string | Uint8Array);
  return `${algorithm}=:${hash.digest('base64')}:`;
}

function lengthOf(body: unknown): number | undefined {
  if (body === undefined || body === null || body === '') return undefined;
  if (typeof body === 'string') return Buffer.byteLength(body);
  if (body instanceof Uint8Array) return body.byteLength;
  if (body instanceof Blob) return body.size;
  throw new ApsError('InternalError', 'A form with files has to be written out before it is signed');
}

/**
 * Sign a request as it goes out: sets `Content-Digest` (when there is a body and none was written), `Signature-Input` and
 * `Signature`. Answers the signature base, the text that was signed, so that both sides can compare it.
 */
export async function signMessage(method: string, url: URL, headers: Headers, body: unknown, a: MessageSignatureAuth, fixed: { created?: number; nonce?: string } = {}): Promise<{ base: string; signature: string }> {
  const signer = signerOf(a);
  const length = lengthOf(body);
  const names = parseComponents(a.components);
  const digest = a.digest ?? 'sha-256';
  if (length !== undefined && digest !== 'none') {
    if (!headers.has('content-digest')) headers.set('content-digest', await digestOf(body, digest));
    if (!names.some((n) => n.toLowerCase() === 'content-digest')) names.push('content-digest');
  }
  // `Date` is often signed and never written by hand
  if (names.some((n) => n.toLowerCase() === 'date') && !headers.has('date')) headers.set('date', new Date().toUTCString());

  const parts = names.map((n) => component(n, method, url, headers, length)).filter((c) => c !== undefined);
  const twice = parts.find((c, i) => parts.findIndex((o) => o.id === c.id) !== i);
  if (twice) throw invalid(`${twice.id} is named twice in Signed parts`);

  const created = fixed.created ?? Math.floor(Date.now() / 1000);
  const keyId = a.keyId?.trim() || signer.thumbprint;
  const params = [
    `(${parts.map((c) => c.id).join(' ')})`,
    `created=${created}`,
    a.expiresInSec && a.expiresInSec > 0 ? `expires=${created + Math.floor(a.expiresInSec)}` : '',
    keyId ? `keyid=${quoted(keyId, 'The key ID')}` : '',
    a.includeAlg ? `alg=${quoted(signer.alg, 'The algorithm')}` : '',
    a.nonce ? `nonce=${quoted(fixed.nonce ?? randomBytes(16).toString('base64url'), 'The nonce')}` : '',
    a.tag?.trim() ? `tag=${quoted(a.tag.trim(), 'The tag')}` : '',
  ]
    .filter(Boolean)
    .join(';');
  const base = [...parts.map((c) => `${c.id}: ${c.value}`), `"@signature-params": ${params}`].join('\n');
  const label = a.label?.trim() || 'sig1';
  if (!/^[a-z*][a-z0-9_.*-]*$/.test(label)) throw invalid(`"${label}" cannot be the label of a signature: use small letters, digits, _ - . and *, starting with a letter`);
  // header values are bytes (Latin-1), and so is what is signed
  const signature = signer.sign(Buffer.from(base, 'latin1')).toString('base64');
  headers.set('signature-input', `${label}=${params}`);
  headers.set('signature', `${label}=:${signature}:`);
  return { base, signature };
}

/** The signature base as it may be shown and kept: the secrets in its headers, its address and its query are covered. */
export function redactSignatureBase(base: string, r: Redactor | undefined): string {
  if (!r) return base;
  // (a query without its address: read as one, and given back without it)
  const at = (origin: string, v: string) => r.redactUrl(origin + v).slice(origin.length);
  return base
    .split('\n')
    .map((line) => {
      const m = /^("([^"]+)"(?:;name="([^"]*)")?: )(.*)$/.exec(line);
      if (!m) return r.redactString(line);
      const [, head = '', name = '', param, value = ''] = m;
      if (name === '@target-uri') return head + r.redactUrl(value);
      if (name === '@request-target') return head + at('http://host', value);
      if (name === '@query') return head + at('http://host/', value);
      if (name === '@query-param' && r.isSensitiveKey(decodeURIComponent(param ?? ''))) return `${head}***`;
      return head + (name.startsWith('@') ? r.redactString(value) : r.redactString(r.redactHeaders({ [name]: value })[name] ?? ''));
    })
    .join('\n');
}
