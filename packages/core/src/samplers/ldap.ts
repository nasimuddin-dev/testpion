/**
 * The LDAP step: bind to a directory, then search, compare, or (with `write: true`) add, modify or delete an entry.
 * LDAP v3 over node:net / node:tls, written here (BER in ber.ts); one connection for the step, unbound at the end.
 *
 *   - name: People named Jo
 *     type: ldap
 *     url: "ldap://{{ldapHost}}:389"          # or ldaps://host:636; startTls: true upgrades an ldap:// connection
 *     bind: { dn: "cn=reader,dc=example,dc=org", password: "{{ldapPassword}}" }   # without it: anonymous
 *     search:
 *       base: "ou=people,dc=example,dc=org"
 *       scope: sub                            # base | one | sub (the default)
 *       filter: "(&(objectClass=person)(uid=jo*))"
 *       attributes: [cn, mail]
 *       sizeLimit: 100                        # the default; at most 1000
 *     assertions: [{ type: equals, path: "$.entries[0].attributes.cn[0]", expected: Jo }]
 *
 * Other operations (one for a step): `compare: { dn, attribute, value }`; and with `write: true` on the step
 * `add: { dn, attributes: { cn: [Jo], objectClass: [person] } }`,
 * `modify: { dn, changes: [{ operation: add | delete | replace, attribute, values: [...] }] }`, `delete: dn`.
 * A step with only `bind:` tests a sign-in.
 *
 * A `{{variable}}` in a filter gives a value (or the name of an attribute) as text: brackets, stars and backslashes in
 * what it holds are those characters, so a value cannot change what the filter asks. A `*` written in the filter itself
 * is the wildcard. A filter that is one variable and nothing else (`filter: "{{peopleFilter}}"`) is that variable's filter.
 *
 * The body the checks see: `{ entries: [{ dn, attributes: { name: [values] } }], count, resultCode, resultName,
 * message?, matchedDn?, matched? }`. A value that is not UTF-8 text is `{ base64: "…" }`. `matched` is the answer of
 * a compare. Result code 0 is success (5 and 6 for a compare); any other fails the step with the code's name and the
 * server's message, and `ctx.status` is then the code. References to other servers are skipped.
 */
import { connect as netConnect, type Socket } from 'node:net';
import { connect as tlsConnect, type ConnectionOptions } from 'node:tls';
import { readStepTls, stepTls, type StepTlsKeys } from './step-tls.js';
import { ApsError } from '../errors.js';
import { assertUrlAllowed, policyLookup } from '../net/policy.js';
import { currentSourceAddress } from '../net/source-address.js';
import type { CheckResult, TestBase } from '../model/types.js';
import type { Sampler } from '../runner/samplers.js';
import { tlsServerName } from './tcp.js';
import { ber, berBool, berChildren, berInt, berRead, berText, berToInt, berToText, type BerNode } from './ber.js';

/** A value of an attribute: text, or bytes as base64. */
export type LdapValue = string | { base64: string };

export interface LdapSearch {
  base: string;
  scope?: 'base' | 'one' | 'sub';
  filter?: string;
  attributes?: string[];
  /** The most entries asked for and kept (default 100, at most 1000). */
  sizeLimit?: number;
  /** Seconds the server may spend (0, the default: no limit of its own). */
  timeLimit?: number;
}

export interface LdapChange {
  operation: 'add' | 'delete' | 'replace';
  attribute: string;
  values?: LdapValue[];
}

// (`type: 'ldap'` is not in TestType yet, so the step is not declared as `extends TestBase`)
export interface LdapTest extends Omit<TestBase, 'type'> {
  type: 'ldap';
  /** ldap://host:389 or ldaps://host:636. */
  url: string;
  /** Upgrade an ldap:// connection to TLS before anything else is sent. */
  startTls?: boolean;
  /** TLS: do not check the certificate (development only). */
  insecure?: boolean;
  clientCert?: StepTlsKeys['clientCert'];
  bind?: { dn: string; password: string };
  search?: LdapSearch;
  compare?: { dn: string; attribute: string; value: LdapValue };
  add?: { dn: string; attributes: Record<string, LdapValue[]> };
  modify?: { dn: string; changes: LdapChange[] };
  delete?: string;
  /** The step changes the directory (add, modify, delete). */
  write?: boolean;
}

const utf8 = new TextDecoder('utf-8', { fatal: true });
const SIZE_LIMIT = 100;
const MAX_SIZE_LIMIT = 1000;
/** The most bytes of entries kept (8 MiB): a search that brings more is cut there. */
const MAX_ENTRY_BYTES = 8 * 1024 * 1024;
const OPERATIONS = ['search', 'compare', 'add', 'modify', 'delete'] as const;
const WRITES = ['add', 'modify', 'delete'];
const SCOPES: Record<string, 'base' | 'one' | 'sub'> = { base: 'base', object: 'base', one: 'one', onelevel: 'one', sub: 'sub', subtree: 'sub' };
const CHANGES = ['add', 'delete', 'replace'];

/** The result codes of RFC 4511 by name. */
const RESULT_NAMES: Record<number, string> = {
  0: 'success',
  1: 'operationsError',
  2: 'protocolError',
  3: 'timeLimitExceeded',
  4: 'sizeLimitExceeded',
  5: 'compareFalse',
  6: 'compareTrue',
  7: 'authMethodNotSupported',
  8: 'strongerAuthRequired',
  10: 'referral',
  11: 'adminLimitExceeded',
  12: 'unavailableCriticalExtension',
  13: 'confidentialityRequired',
  14: 'saslBindInProgress',
  16: 'noSuchAttribute',
  17: 'undefinedAttributeType',
  18: 'inappropriateMatching',
  19: 'constraintViolation',
  20: 'attributeOrValueExists',
  21: 'invalidAttributeSyntax',
  32: 'noSuchObject',
  33: 'aliasProblem',
  34: 'invalidDNSyntax',
  36: 'aliasDereferencingProblem',
  48: 'inappropriateAuthentication',
  49: 'invalidCredentials',
  50: 'insufficientAccessRights',
  51: 'busy',
  52: 'unavailable',
  53: 'unwillingToPerform',
  54: 'loopDetect',
  64: 'namingViolation',
  65: 'objectClassViolation',
  66: 'notAllowedOnNonLeaf',
  67: 'notAllowedOnRDN',
  68: 'entryAlreadyExists',
  69: 'objectClassModsProhibited',
  71: 'affectsMultipleDSAs',
  80: 'other',
};
export const ldapResultName = (code: number): string => RESULT_NAMES[code] ?? `result ${code}`;

/** What to do about a result, where there is something to say. */
const HINTS: Record<number, string> = {
  4: 'More entries match than sizeLimit: raise it (at most 1000) or narrow the filter.',
  3: 'Narrow the search or raise timeLimit.',
  32: 'Check the DN (matchedDn in the body is the part of it that exists).',
  34: 'Check how the DN is written.',
  49: 'Check bind.dn and bind.password.',
  50: 'The user the step binds as may not do this.',
  53: 'The server refuses this operation for this connection (it may want TLS or a bind first).',
  8: 'The server wants a bind, or TLS (ldaps:// or startTls: true), before this.',
  13: 'The server wants TLS: use ldaps:// or startTls: true.',
};

/* ------------------------------------------------------------------ the filter (RFC 4515) */

export type LdapFilter =
  | { op: 'and' | 'or'; filters: LdapFilter[] }
  | { op: 'not'; filter: LdapFilter }
  | { op: 'equal' | 'gte' | 'lte' | 'approx'; attribute: string; value: Buffer }
  | { op: 'present'; attribute: string }
  | { op: 'substring'; attribute: string; initial?: Buffer; any: Buffer[]; final?: Buffer };

/**
 * A filter as written — `(&(objectClass=person)(|(uid=jo*)(!(mail=*))))` — as a tree. Values are bytes: `\XX` is the
 * byte with that hex code (`\2a` a star, `\28` and `\29` brackets, `\5c` a backslash). A filter without its outer
 * brackets (`uid=jo`) is taken as one item. Extensible match (`cn:caseExactMatch:=x`) is refused.
 *
 * `resolve`: the filter is given as the step writes it, its `{{variables}}` still in it, and they are filled in here,
 * after the filter was taken apart. What a variable holds is then the text of a value (or the name of an attribute) and
 * nothing else: brackets, stars and backslashes in it are those characters, they cannot add an item or a wildcard. Only
 * a `*` the filter itself writes is a wildcard. A filter that is one variable and nothing else is that variable's filter.
 */
export function parseLdapFilter(text: string, resolve?: (text: string) => string): LdapFilter {
  const src = text.trim();
  const bad = (what: string, at: number) => new ApsError('ConfigurationError', `The LDAP filter ${what} (character ${Math.min(at, src.length) + 1} of ${src.slice(0, 200)})`);
  if (!src) throw new ApsError('ConfigurationError', 'The LDAP filter is empty: write one like (objectClass=*)');
  if (resolve && /^\{\{(?:(?!\}\})[^])*\}\}$/.test(src)) return parseLdapFilter(resolve(src));
  const s = src.startsWith('(') ? src : `(${src})`;
  const shift = s.length - src.length;
  let i = 0;
  /** Where the {{variable}} that starts at `at` ends; -1 when none starts there. */
  const variableEnd = (at: number): number => {
    if (!resolve || s[at] !== '{' || s[at + 1] !== '{') return -1;
    const end = s.indexOf('}}', at + 2);
    return end < 0 ? -1 : end + 2;
  };
  const spaces = () => {
    while (s[i] === ' ' || s[i] === '\n' || s[i] === '\t' || s[i] === '\r') i++;
  };
  const item = (): LdapFilter => {
    const start = i;
    while (i < s.length && !'=~<>()'.includes(s[i]!)) {
      const v = variableEnd(i);
      i = v > 0 ? v : i + 1;
    }
    const written = s.slice(start, i).trim();
    // (a name from a variable is checked like one that is written: letters, digits, dots, dashes)
    const attribute = resolve && written.includes('{{') ? resolve(written).trim() : written;
    if (attribute.includes(':'))
      throw new ApsError('ConfigurationError', `The LDAP filter uses an extensible match (${attribute.slice(0, 60)}=), which the ldap step does not send: write it with =, >=, <=, ~= or a substring`);
    if (!/^[A-Za-z0-9][A-Za-z0-9.;-]*$/.test(attribute)) throw bad('needs an attribute name here (like uid or objectClass)', start - shift);
    let op: '=' | '~' | '<' | '>';
    if (s[i] === '=') {
      op = '=';
      i++;
    } else if ((s[i] === '~' || s[i] === '<' || s[i] === '>') && s[i + 1] === '=') {
      op = s[i] as '~' | '<' | '>';
      i += 2;
    } else throw bad('needs =, >=, <= or ~= after the attribute', i - shift);
    // the value, to the closing bracket; in an = item a star cuts it into the parts of a substring match
    const parts: Buffer[] = [];
    let cur: number[] = [];
    while (i < s.length && s[i] !== ')') {
      const v = variableEnd(i);
      if (v > 0) {
        // what the variable holds, byte for byte: nothing in it is read as part of the filter
        for (const b of Buffer.from(resolve!(s.slice(i, v)), 'utf8')) cur.push(b);
        i = v;
        continue;
      }
      const ch = s[i]!;
      if (ch === '(') throw bad('has a ( inside a value: write it as \\28', i - shift);
      if (ch === '\\') {
        const hex = s.slice(i + 1, i + 3);
        if (!/^[0-9a-fA-F]{2}$/.test(hex)) throw bad('has a \\ that two hex digits must follow (\\2a is *, \\28 is (, \\29 is ), \\5c is \\)', i - shift);
        cur.push(parseInt(hex, 16));
        i += 3;
      } else if (ch === '*' && op === '=') {
        parts.push(Buffer.from(cur));
        cur = [];
        i++;
      } else {
        const one = String.fromCodePoint(s.codePointAt(i)!);
        cur.push(...Buffer.from(one, 'utf8'));
        i += one.length;
      }
    }
    parts.push(Buffer.from(cur));
    if (op === '~') return { op: 'approx', attribute, value: parts[0]! };
    if (op === '>') return { op: 'gte', attribute, value: parts[0]! };
    if (op === '<') return { op: 'lte', attribute, value: parts[0]! };
    if (parts.length === 1) return { op: 'equal', attribute, value: parts[0]! };
    const initial = parts[0]!;
    const final = parts[parts.length - 1]!;
    const any = parts.slice(1, -1).filter((p) => p.length > 0);
    // (attr=*) and nothing but stars: the attribute is there
    if (!initial.length && !final.length && !any.length) return { op: 'present', attribute };
    return { op: 'substring', attribute, ...(initial.length ? { initial } : {}), any, ...(final.length ? { final } : {}) };
  };
  const filter = (depth: number): LdapFilter => {
    if (depth > 50) throw bad('is nested more than 50 deep', i - shift);
    if (variableEnd(i) > 0) throw bad('has a variable where an item in brackets belongs: a variable gives the name of an attribute or a value, or it is the whole filter', i - shift);
    if (s[i] !== '(') throw bad('needs a ( here', i - shift);
    i++;
    let out: LdapFilter;
    const c = s[i];
    if (c === '&' || c === '|') {
      i++;
      const filters: LdapFilter[] = [];
      for (spaces(); s[i] === '('; spaces()) filters.push(filter(depth + 1));
      out = { op: c === '&' ? 'and' : 'or', filters };
    } else if (c === '!') {
      i++;
      spaces();
      out = { op: 'not', filter: filter(depth + 1) };
      spaces();
    } else out = item();
    if (variableEnd(i) > 0) throw bad('has a variable where an item in brackets belongs: a variable gives the name of an attribute or a value, or it is the whole filter', i - shift);
    if (s[i] !== ')') throw bad(i >= s.length ? 'is not closed: a ) is missing' : 'needs a ) here', i - shift);
    i++;
    return out;
  };
  const out = filter(0);
  if (i !== s.length) throw bad('has text after its last ): several filters go inside (&…) or (|…)', i - shift);
  return out;
}

/** The filter as text again (RFC 4515): a value's brackets, stars and backslashes as `\XX`, so it reads as what is sent. */
export function formatLdapFilter(f: LdapFilter): string {
  const value = (b: Buffer): string => {
    let text: string | undefined;
    try {
      text = utf8.decode(b);
    } catch {
      // (bytes that are not text: every one by its code)
    }
    if (text === undefined) return [...b].map((x) => `\\${x.toString(16).padStart(2, '0')}`).join('');
    return text.replace(/[\\*()\0]/g, (c) => `\\${c.charCodeAt(0).toString(16).padStart(2, '0')}`);
  };
  switch (f.op) {
    case 'and':
    case 'or':
      return `(${f.op === 'and' ? '&' : '|'}${f.filters.map(formatLdapFilter).join('')})`;
    case 'not':
      return `(!${formatLdapFilter(f.filter)})`;
    case 'present':
      return `(${f.attribute}=*)`;
    case 'substring':
      return `(${f.attribute}=${[f.initial ? value(f.initial) : '', ...f.any.map(value), f.final ? value(f.final) : ''].join('*')})`;
    default:
      return `(${f.attribute}${f.op === 'equal' ? '=' : f.op === 'gte' ? '>=' : f.op === 'lte' ? '<=' : '~='}${value(f.value)})`;
  }
}

/** The filter as the bytes of a search request (RFC 4511, 4.5.1). */
export function encodeLdapFilter(f: LdapFilter): Buffer {
  switch (f.op) {
    case 'and':
      return ber(0xa0, ...f.filters.map(encodeLdapFilter));
    case 'or':
      return ber(0xa1, ...f.filters.map(encodeLdapFilter));
    case 'not':
      return ber(0xa2, encodeLdapFilter(f.filter));
    case 'equal':
      return ber(0xa3, berText(f.attribute), berText(f.value));
    case 'substring':
      return ber(0xa4, berText(f.attribute), ber(0x30, ...(f.initial ? [berText(f.initial, 0x80)] : []), ...f.any.map((a) => berText(a, 0x81)), ...(f.final ? [berText(f.final, 0x82)] : [])));
    case 'gte':
      return ber(0xa5, berText(f.attribute), berText(f.value));
    case 'lte':
      return ber(0xa6, berText(f.attribute), berText(f.value));
    case 'present':
      return berText(f.attribute, 0x87);
    case 'approx':
      return ber(0xa8, berText(f.attribute), berText(f.value));
  }
}

/* ------------------------------------------------------------------ the step as written */

/** ldap://host[:389] or ldaps://host[:636] (IPv6 in brackets). */
export function parseLdapUrl(text: string): { host: string; port: number; tls: boolean } | undefined {
  const m = /^(ldaps?):\/\/(\[[^\]]+\]|[^:/\s@?#]+)(?::(\d{1,5}))?\/?$/i.exec(text.trim());
  if (!m) return undefined;
  const tls = m[1]!.toLowerCase() === 'ldaps';
  const port = m[3] ? Number(m[3]) : tls ? 636 : 389;
  if (port < 1 || port > 65535) return undefined;
  return { host: m[2]!.replace(/^\[|\]$/g, ''), port, tls };
}

const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const hasVars = (s: string) => /\{\{/.test(s);

function onlyKeys(o: Record<string, unknown>, keys: string[], what: string, where: string): void {
  const unknown = Object.keys(o).filter((k) => !keys.includes(k));
  if (unknown.length) throw new ApsError('ConfigurationError', `${what} has ${keys.join(', ')}, not ${unknown.join(', ')} ${where}`);
}

function textOf(v: unknown, what: string, where: string, allowEmpty = false): string {
  if (typeof v !== 'string' || (!allowEmpty && !v.trim())) throw new ApsError('ConfigurationError', `${what} ${where}`);
  return v;
}

function valuesOf(v: unknown, what: string, where: string): LdapValue[] {
  return (Array.isArray(v) ? v : [v]).map((x): LdapValue => {
    if (typeof x === 'string') return x;
    if (typeof x === 'number' || typeof x === 'bigint') return String(x);
    if (typeof x === 'boolean') return x ? 'TRUE' : 'FALSE';
    if (isMap(x) && typeof x.base64 === 'string' && Object.keys(x).length === 1) return { base64: x.base64 };
    throw new ApsError('ConfigurationError', `${what} is a text, a number, true / false or { base64: "…" } for bytes ${where}`);
  });
}

function readSearch(v: unknown, where: string): LdapSearch {
  if (!isMap(v)) throw new ApsError('ConfigurationError', `search: is { base, scope, filter, attributes, sizeLimit, timeLimit } ${where}`);
  onlyKeys(v, ['base', 'scope', 'filter', 'attributes', 'sizeLimit', 'timeLimit'], 'search:', where);
  // (an empty base with scope: base is the server's own entry, the root DSE)
  const base = textOf(v.base, 'search.base is the DN the search starts at (like "dc=example,dc=org")', where, true);
  const scope = v.scope === undefined || v.scope === null ? undefined : SCOPES[String(v.scope).toLowerCase()];
  if (v.scope !== undefined && v.scope !== null && !scope)
    throw new ApsError('ConfigurationError', `search.scope is base (the entry itself), one (its children) or sub (everything below; the default), not "${String(v.scope)}" ${where}`);
  let filter: string | undefined;
  if (v.filter !== undefined && v.filter !== null) {
    filter = textOf(v.filter, 'search.filter is an LDAP filter like "(&(objectClass=person)(uid=jo*))"', where);
    // (a filter with {{variables}} is read when they are filled in)
    if (!hasVars(filter)) {
      try {
        parseLdapFilter(filter);
      } catch (e) {
        throw new ApsError('ConfigurationError', `${(e as Error).message} ${where}`);
      }
    }
  }
  if (v.attributes !== undefined && v.attributes !== null && (!Array.isArray(v.attributes) || v.attributes.some((a) => typeof a !== 'string' || !a.trim())))
    throw new ApsError('ConfigurationError', `search.attributes is a list of attribute names ([cn, mail]) ${where}`);
  const sizeLimit = v.sizeLimit === undefined || v.sizeLimit === null ? undefined : Number(v.sizeLimit);
  if (sizeLimit !== undefined && (!Number.isInteger(sizeLimit) || sizeLimit < 1 || sizeLimit > MAX_SIZE_LIMIT))
    throw new ApsError('ConfigurationError', `search.sizeLimit is the most entries to bring (1 to ${MAX_SIZE_LIMIT}; the default is ${SIZE_LIMIT}) ${where}`);
  const timeLimit = v.timeLimit === undefined || v.timeLimit === null ? undefined : Number(v.timeLimit);
  if (timeLimit !== undefined && (!Number.isInteger(timeLimit) || timeLimit < 0 || timeLimit > 3600))
    throw new ApsError('ConfigurationError', `search.timeLimit is the seconds the server may spend (0 to 3600) ${where}`);
  return {
    base,
    ...(scope ? { scope } : {}),
    ...(filter ? { filter } : {}),
    ...(Array.isArray(v.attributes) ? { attributes: v.attributes.map((a) => String(a).trim()) } : {}),
    ...(sizeLimit ? { sizeLimit } : {}),
    ...(timeLimit ? { timeLimit } : {}),
  };
}

function readOperation(name: (typeof OPERATIONS)[number], v: unknown, where: string): unknown {
  if (name === 'search') return readSearch(v, where);
  if (name === 'delete') {
    const dn = isMap(v) ? v.dn : v;
    return textOf(dn, 'delete: is the DN of the entry to delete', where);
  }
  if (name === 'compare') {
    if (!isMap(v)) throw new ApsError('ConfigurationError', `compare: is { dn, attribute, value } ${where}`);
    onlyKeys(v, ['dn', 'attribute', 'value'], 'compare:', where);
    if (v.value === undefined || v.value === null || Array.isArray(v.value)) throw new ApsError('ConfigurationError', `compare.value is the one value to compare with ${where}`);
    return {
      dn: textOf(v.dn, 'compare.dn is the DN of the entry', where),
      attribute: textOf(v.attribute, 'compare.attribute is the name of the attribute', where),
      value: valuesOf(v.value, 'compare.value', where)[0]!,
    };
  }
  if (name === 'add') {
    if (!isMap(v)) throw new ApsError('ConfigurationError', `add: is { dn, attributes: { cn: [Jo], objectClass: [person] } } ${where}`);
    onlyKeys(v, ['dn', 'attributes'], 'add:', where);
    if (!isMap(v.attributes) || !Object.keys(v.attributes).length)
      throw new ApsError('ConfigurationError', `add.attributes is a map of the entry's attributes ({ cn: [Jo], objectClass: [person] }) ${where}`);
    const attributes = Object.fromEntries(Object.entries(v.attributes).map(([k, x]) => [k, valuesOf(x, `add.attributes.${k}`, where)]));
    return { dn: textOf(v.dn, 'add.dn is the DN of the new entry', where), attributes };
  }
  if (!isMap(v)) throw new ApsError('ConfigurationError', `modify: is { dn, changes: [{ operation: replace, attribute: mail, values: [jo@example.org] }] } ${where}`);
  onlyKeys(v, ['dn', 'changes'], 'modify:', where);
  if (!Array.isArray(v.changes) || !v.changes.length) throw new ApsError('ConfigurationError', `modify.changes is a list of { operation: add | delete | replace, attribute, values } ${where}`);
  const changes = v.changes.map((c, n): LdapChange => {
    if (!isMap(c)) throw new ApsError('ConfigurationError', `modify.changes[${n}] is { operation: add | delete | replace, attribute, values } ${where}`);
    onlyKeys(c, ['operation', 'attribute', 'values'], `modify.changes[${n}]`, where);
    const operation = String(c.operation ?? '').toLowerCase();
    if (!CHANGES.includes(operation)) throw new ApsError('ConfigurationError', `modify.changes[${n}].operation is add, delete or replace ${where}`);
    const attribute = textOf(c.attribute, `modify.changes[${n}].attribute is the name of the attribute`, where);
    const none = c.values === undefined || c.values === null;
    // (delete without values takes the whole attribute away; replace without values does the same)
    if (none && operation === 'add') throw new ApsError('ConfigurationError', `modify.changes[${n}] adds nothing: give values: [...] ${where}`);
    return { operation: operation as LdapChange['operation'], attribute, ...(none ? {} : { values: valuesOf(c.values, `modify.changes[${n}].values`, where) }) };
  });
  return { dn: textOf(v.dn, 'modify.dn is the DN of the entry', where), changes };
}

/* ------------------------------------------------------------------ the connection */

/** A socket whose LDAP messages are read one at a time. */
class Wire {
  private buf: Buffer = Buffer.alloc(0);
  private error?: Error;
  private ended = false;
  private wake?: () => void;

  constructor(
    public socket: Socket,
    private readonly name: string,
  ) {
    this.attach();
  }

  private attach(): void {
    const woken = () => {
      const w = this.wake;
      this.wake = undefined;
      w?.();
    };
    this.socket.on('data', (d: Buffer) => {
      this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
      woken();
    });
    const end = () => {
      this.ended = true;
      woken();
    };
    this.socket.on('end', end);
    this.socket.on('close', end);
    this.socket.on('error', (e: NodeJS.ErrnoException) => {
      const cert = /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ALTNAME/i.test(`${e.code ?? ''} ${e.message}`);
      this.error ??= new ApsError('NetworkError', `${this.name}: ${e.message}${cert ? ' (the certificate was not accepted; insecure: true skips the check, for development only)' : ''}`);
      woken();
    });
  }

  /** End everything that waits on this connection with `e` (the time limit, a cancel). */
  fail(e: Error): void {
    this.error ??= e;
    this.socket.destroy();
    const w = this.wake;
    this.wake = undefined;
    w?.();
  }

  private more(): Promise<void> {
    return new Promise<void>((ok) => (this.wake = ok));
  }

  /** Wait for `connect` or `secureConnect`. */
  async ready(event: 'connect' | 'secureConnect'): Promise<void> {
    let done = false;
    this.socket.once(event, () => {
      done = true;
      const w = this.wake;
      this.wake = undefined;
      w?.();
    });
    while (!done) {
      if (this.error) throw this.error;
      if (this.ended) throw new ApsError('NetworkError', `${this.name} closed the connection`);
      await this.more();
    }
  }

  /** The next whole message. */
  async message(): Promise<BerNode> {
    for (;;) {
      if (this.error) throw this.error;
      const got = berRead(this.buf);
      if (got) {
        this.buf = this.buf.subarray(got.end);
        return got.node;
      }
      if (this.ended) throw new ApsError('NetworkError', `${this.name} closed the connection before it answered`);
      await this.more();
    }
  }

  /**
   * TLS over this connection from here on (after StartTLS was accepted). `host`: the host of the url, which the
   * certificate is checked against (a connection handed to node:tls has no name of its own: the check would be against
   * "localhost").
   */
  async secure(host: string, tls: ConnectionOptions): Promise<void> {
    // bytes that came in the clear after the server's yes are not the server's: they must not be read as if TLS covered them
    if (this.buf.length) throw new ApsError('ProtocolError', `${this.name} sent more after agreeing to TLS, before TLS began: the connection is not trusted`);
    const plain = this.socket;
    for (const e of ['data', 'end', 'close', 'error']) plain.removeAllListeners(e);
    plain.on('error', () => undefined); // (the TLS socket reports it)
    this.socket = tlsConnect({ socket: plain, host, servername: tlsServerName(host), ...tls });
    this.attach();
    await this.ready('secureConnect');
  }
}

interface LdapResult {
  code: number;
  matchedDn: string;
  message: string;
}

const resultOf = (node: BerNode): LdapResult => {
  const c = berChildren(node);
  return { code: berToInt(c[0]), matchedDn: berToText(c[1]), message: berToText(c[2]) };
};

/** A value as the body shows it: text when it is UTF-8, else `{ base64 }`. */
function shown(value: Buffer): string | { base64: string } {
  try {
    return utf8.decode(value);
  } catch {
    return { base64: value.toString('base64') };
  }
}

type Resolve = (text: string) => string;
const bytesOf = (v: LdapValue, resolve: Resolve): Buffer => (typeof v === 'string' ? Buffer.from(resolve(v), 'utf8') : Buffer.from(resolve(v.base64), 'base64'));

/** The step's one operation as the bytes to send, the tag of its answer, and one line that says what it is. */
function requestOf(test: LdapTest, resolve: Resolve): { kind: string; op: Buffer; done: number; line: string; sizeLimit: number } | undefined {
  const set = (name: string, values: LdapValue[] | undefined) => ber(0x30, berText(resolve(name)), ber(0x31, ...(values ?? []).map((v) => berText(bytesOf(v, resolve)))));
  if (test.search) {
    const s = test.search;
    const base = resolve(s.base);
    // the variables are filled in after the filter is taken apart: a value cannot change what the filter asks
    const filter = parseLdapFilter(s.filter ?? '(objectClass=*)', resolve);
    const filterText = formatLdapFilter(filter);
    const scope = s.scope ?? 'sub';
    const sizeLimit = Math.min(s.sizeLimit ?? SIZE_LIMIT, MAX_SIZE_LIMIT);
    const op = ber(
      0x63,
      berText(base),
      berInt(scope === 'base' ? 0 : scope === 'one' ? 1 : 2, 0x0a),
      berInt(0, 0x0a), // aliases are not followed
      berInt(sizeLimit),
      berInt(s.timeLimit ?? 0),
      berBool(false), // values too, not only the names
      encodeLdapFilter(filter),
      ber(0x30, ...(s.attributes ?? []).map((a) => berText(resolve(a)))),
    );
    return { kind: 'search', op, done: 0x65, line: `search ${base || '(root)'} ${scope} ${filterText}`, sizeLimit };
  }
  if (test.compare) {
    const c = test.compare;
    const dn = resolve(c.dn);
    return {
      kind: 'compare',
      op: ber(0x6e, berText(dn), ber(0x30, berText(resolve(c.attribute)), berText(bytesOf(c.value, resolve)))),
      done: 0x6f,
      line: `compare ${dn} ${resolve(c.attribute)}`,
      sizeLimit: 0,
    };
  }
  if (test.add) {
    const dn = resolve(test.add.dn);
    return { kind: 'add', op: ber(0x68, berText(dn), ber(0x30, ...Object.entries(test.add.attributes).map(([k, v]) => set(k, v)))), done: 0x69, line: `add ${dn}`, sizeLimit: 0 };
  }
  if (test.modify) {
    const dn = resolve(test.modify.dn);
    const changes = test.modify.changes.map((c) => ber(0x30, berInt(CHANGES.indexOf(c.operation), 0x0a), set(c.attribute, c.values)));
    return {
      kind: 'modify',
      op: ber(0x66, berText(dn), ber(0x30, ...changes)),
      done: 0x67,
      line: `modify ${dn} (${test.modify.changes.map((c) => `${c.operation} ${c.attribute}`).join(', ')})`,
      sizeLimit: 0,
    };
  }
  if (test.delete !== undefined) {
    const dn = resolve(test.delete);
    return { kind: 'delete', op: berText(dn, 0x4a), done: 0x6b, line: `delete ${dn}`, sizeLimit: 0 };
  }
  return undefined;
}

const START_TLS = '1.3.6.1.4.1.1466.20037';

export const ldapSampler: Sampler = {
  type: 'ldap',
  summary: 'ldap (search, compare or change a directory)',
  read(raw, where) {
    const url = raw.url ?? raw.address ?? raw.server;
    if (typeof url !== 'string' || !url.trim()) throw new ApsError('ConfigurationError', `An ldap step needs url: ldap://host:389 (or ldaps://host:636) ${where}`);
    const at = hasVars(url) ? undefined : parseLdapUrl(url);
    if (!hasVars(url) && !at)
      throw new ApsError(
        'ConfigurationError',
        `url: is ldap://host:port or ldaps://host:port (the base of a search goes in search.base, the user in bind:), not "${url.replace(/\/\/.*@/, '//***@')}" ${where}`,
      );
    const startTls = raw.startTls === true || raw.startTls === 'true' || raw.starttls === true;
    if (startTls && at?.tls) throw new ApsError('ConfigurationError', `startTls: is for ldap:// connections; ldaps:// is TLS from the start ${where}`);
    let bind: LdapTest['bind'];
    if (raw.bind !== undefined && raw.bind !== null) {
      if (!isMap(raw.bind)) throw new ApsError('ConfigurationError', `bind: is { dn, password } ${where}`);
      onlyKeys(raw.bind, ['dn', 'password'], 'bind:', where);
      const password = typeof raw.bind.password === 'number' ? String(raw.bind.password) : raw.bind.password;
      bind = {
        dn: textOf(raw.bind.dn, 'bind.dn is the DN of the user (like "cn=reader,dc=example,dc=org")', where),
        password: textOf(password, 'bind.password is the password of bind.dn (use a {{variable}}); leave bind: out for an anonymous session', where),
      };
    }
    const given = OPERATIONS.filter((k) => raw[k] !== undefined && raw[k] !== null);
    if (given.length > 1) throw new ApsError('ConfigurationError', `An ldap step does one thing: ${given.join(' or ')}, not both ${where}`);
    if (!given.length && !bind) throw new ApsError('ConfigurationError', `An ldap step needs search:, compare:, add:, modify: or delete: (or only bind: { dn, password } to test a sign-in) ${where}`);
    const name = given[0];
    const write = raw.write === true || raw.write === 'true';
    if (name && WRITES.includes(name) && !write)
      throw new ApsError('ConfigurationError', `The ldap step changes the directory (${name}): say write: true if that is meant ${where}`, {
        why: 'An ldap step only reads unless it says otherwise; a writing step is asked about before it runs on a production environment.',
      });
    return {
      url: url.trim(),
      ...(startTls ? { startTls: true } : {}),
      ...readStepTls(raw, where),
      ...(bind ? { bind } : {}),
      ...(name ? { [name]: readOperation(name, raw[name], where) } : {}),
      ...(write ? { write: true } : {}),
    };
  },
  async run(test0, scope, svc, span, signal) {
    const test = test0 as unknown as LdapTest;
    const resolve: Resolve = (t) => scope.resolve(t);
    const at = parseLdapUrl(resolve(test.url));
    if (!at) throw new ApsError('ConfigurationError', `The url of "${test.name}" is not ldap://host:port or ldaps://host:port`);
    if (at.tls && test.startTls) throw new ApsError('ConfigurationError', `"${test.name}" says startTls: on an ldaps:// connection, which is TLS from the start: leave one of them out`);
    const written = OPERATIONS.find((k) => test[k] !== undefined);
    if (written && WRITES.includes(written) && !test.write) throw new ApsError('ValidationError', `The ldap step "${test.name}" changes the directory (${written}): say write: true if that is meant`);
    // everything is read and filled in before a connection is made
    const bind = test.bind ? { dn: resolve(test.bind.dn), password: resolve(test.bind.password) } : undefined;
    if (bind) {
      // (a DN with an empty password is taken by servers as an anonymous bind that succeeds: never what was meant)
      if (!bind.password) throw new ApsError('ValidationError', `The password of bind.dn in "${test.name}" is empty: set the variable it comes from, or leave bind: out for an anonymous session`);
      svc.redactor.addSecret(bind.password);
    }
    // (a short password is not one the redactor keeps: it is taken out of the server's words here as well)
    const short = bind && bind.password.length < 4 ? bind.password : undefined;
    const request = requestOf(test, resolve);
    const hostPort = `${at.host.includes(':') ? `[${at.host}]` : at.host}:${at.port}`;
    const name = `${at.tls ? 'ldaps' : 'ldap'}://${hostPort}`;
    const redact = (s: string) => svc.redactor.redactString(s);
    /** The words of the server: they may repeat the password. */
    const said = (s: string) => redact(short ? s.split(short).join('***') : s);
    await assertUrlAllowed(new URL(`http://${hostPort}`));
    const tlsWith = stepTls(test, (t) => scope.resolve(t), svc);
    if (signal.aborted) throw new ApsError('CancelledError', 'Cancelled');
    const timeoutMs = test.timeoutMs ?? svc.defaultTimeoutMs;
    const kind = request?.kind ?? 'bind';
    const s = span.child(`${name} ${kind}`, 'internal', { attributes: { server: name, operation: kind } });
    const from = currentSourceAddress(); // under load: this user's own address
    const t0 = performance.now();
    const socket: Socket = at.tls
      ? tlsConnect({
          host: at.host,
          port: at.port,
          lookup: policyLookup as never,
          ...(from ? { localAddress: from } : {}),
          servername: tlsServerName(at.host),
          ...tlsWith,
        })
      : netConnect({ host: at.host, port: at.port, lookup: policyLookup as never, ...(from ? { localAddress: from } : {}) });
    const wire = new Wire(socket, name);
    let stage = 'connect';
    const timer = setTimeout(() => wire.fail(new ApsError('TimeoutError', `${name} did not ${stage} within ${timeoutMs} ms`)), timeoutMs);
    const onAbort = () => wire.fail(new ApsError('CancelledError', 'Cancelled'));
    signal.addEventListener('abort', onAbort, { once: true });
    let lastId = 0;
    let unbind = false;
    /** Send one operation and read to its closing answer; `other` gets what comes before it and may say stop (true). */
    const exchange = async (op: Buffer, done: number, other?: (body: BerNode) => boolean): Promise<LdapResult | undefined> => {
      const id = ++lastId;
      wire.socket.write(ber(0x30, berInt(id), op));
      for (;;) {
        const msg = await wire.message();
        const parts = msg.tag === 0x30 ? berChildren(msg) : [];
        const body = parts[1];
        if (!body) throw new ApsError('NetworkError', `${name} did not answer as an LDAP server`);
        const mid = berToInt(parts[0]);
        // message 0 is the server saying it ends the session
        if (mid === 0 && body.tag === 0x78) {
          const r = resultOf(body);
          throw new ApsError('NetworkError', `${name} ended the session: ${ldapResultName(r.code)}${r.message ? `: ${said(r.message)}` : ''}`);
        }
        if (mid !== id) continue;
        if (body.tag === done) return resultOf(body);
        if (other?.(body)) return undefined;
      }
    };
    try {
      const entries: Array<{ dn: string; attributes: Record<string, Array<string | { base64: string }>> }> = [];
      const checks: CheckResult[] = [];
      let result: LdapResult = { code: 0, matchedDn: '', message: '' };
      let failedAt: string | undefined;
      let matched: boolean | undefined;
      let references = 0;
      let cut: string | undefined;
      let connectMs: number | undefined;
      const steps = async (): Promise<void> => {
        await wire.ready(at.tls ? 'secureConnect' : 'connect');
        connectMs = performance.now() - t0;
        unbind = true;
        if (test.startTls) {
          stage = 'answer StartTLS';
          const r = (await exchange(ber(0x77, berText(START_TLS, 0x80)), 0x78))!;
          if (r.code !== 0) {
            result = r;
            failedAt = 'StartTLS';
            return;
          }
          stage = 'finish the TLS handshake';
          await wire.secure(at.host, tlsWith);
        }
        if (bind) {
          stage = 'answer the bind';
          const r = (await exchange(ber(0x60, berInt(3), berText(bind.dn), berText(bind.password, 0x80)), 0x61))!;
          result = r;
          if (r.code !== 0) {
            failedAt = `The bind as ${bind.dn}`;
            return;
          }
        }
        if (!request) return;
        stage = `answer the ${request.kind}`;
        let bytes = 0;
        const r = await exchange(request.op, request.done, (body) => {
          if (body.tag === 0x73) {
            references++; // a reference to another server: not followed
            return false;
          }
          if (body.tag !== 0x64) return false;
          if (entries.length >= request.sizeLimit) {
            cut = `The server sent more than the ${request.sizeLimit} entries of sizeLimit`;
            return true;
          }
          bytes += body.value.length;
          if (bytes > MAX_ENTRY_BYTES) {
            cut = `The entries are more than ${MAX_ENTRY_BYTES} bytes together`;
            return true;
          }
          const [dn, attrs] = berChildren(body);
          const map = new Map<string, Array<string | { base64: string }>>();
          for (const a of attrs ? berChildren(attrs) : []) {
            const [type, vals] = berChildren(a);
            const key = berToText(type);
            map.set(key, [...(map.get(key) ?? []), ...(vals ? berChildren(vals).map((v) => shown(v.value)) : [])]);
          }
          entries.push({ dn: berToText(dn), attributes: Object.fromEntries(map) });
          return false;
        });
        if (!r) return; // cut short: nothing more is read
        result = r;
        if (request.kind === 'compare' && (r.code === 5 || r.code === 6)) matched = r.code === 6;
        else if (r.code !== 0) failedAt = `The ${request.kind}`;
      };
      await steps();
      const ms = Math.round((performance.now() - t0) * 100) / 100;
      const resultName = ldapResultName(result.code);
      const message = said(result.message);
      if (failedAt) {
        const hint = HINTS[result.code];
        checks.push({
          type: 'ldap',
          name: 'ldap result',
          passed: false,
          source: 'deterministic',
          message: `${failedAt} was refused by ${name}: ${resultName} (${result.code})${message ? `: ${message}` : ''}${hint ? `. ${hint}` : ''}`,
          expected: 0,
          actual: result.code,
        });
      }
      if (cut)
        checks.push({
          type: 'ldap',
          name: 'ldap entries',
          passed: false,
          source: 'deterministic',
          message: `${cut}: the first ${entries.length} are in the body. Narrow the filter or the attributes.`,
        });
      const body = {
        entries,
        count: entries.length,
        resultCode: result.code,
        resultName,
        ...(message ? { message } : {}),
        ...(result.matchedDn ? { matchedDn: result.matchedDn } : {}),
        ...(matched !== undefined ? { matched } : {}),
        ...(cut ? { truncated: true } : {}),
      };
      const text = JSON.stringify(body);
      s.setAttributes({ resultCode: result.code, entries: entries.length, durationMs: ms });
      s.end({ status: checks.length ? 'error' : 'ok', output: redact(text.slice(0, 16_000)) });
      return {
        ctx: { status: failedAt ? result.code : 200, body, text, latencyMs: ms },
        input: redact(`${name}${bind ? ` · bind ${bind.dn}` : ''}${request ? ` · ${request.line.slice(0, 300)}` : ''}`),
        output: redact(text.slice(0, 20_000)),
        metadata: {
          server: name,
          operation: kind,
          resultCode: result.code,
          resultName,
          entries: entries.length,
          tls: at.tls || !!test.startTls,
          ...(bind ? { boundAs: bind.dn } : {}),
          ...(references ? { referencesSkipped: references } : {}),
          ...(connectMs !== undefined ? { connectMs: Math.round(connectMs * 100) / 100 } : {}),
          ...(test.write ? { write: true } : {}),
        },
        ...(checks.length ? { checks } : {}),
      };
    } catch (e) {
      s.fail(e);
      throw e;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      const last = wire.socket;
      // unbind (it has no answer), then close
      if (unbind && !last.destroyed && last.writable) last.end(ber(0x30, berInt(++lastId), Buffer.from([0x42, 0x00])), () => last.destroy());
      else last.destroy();
      last.on('error', () => undefined);
    }
  },
  production(test0) {
    const test = test0 as unknown as LdapTest;
    const kind = OPERATIONS.find((k) => test[k] !== undefined) ?? 'bind';
    return { action: `LDAP ${kind} "${test.name}"`, changesData: WRITES.includes(kind) };
  },
  targets(test0, resolve) {
    const a = parseLdapUrl(resolve((test0 as unknown as LdapTest).url));
    return a ? [`http://${a.host.includes(':') ? `[${a.host}]` : a.host}:${a.port}`] : [];
  },
};
