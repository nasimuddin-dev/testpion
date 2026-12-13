import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { fakeServices, waitFor } from '../helpers.js';
import { Tracer } from '../../packages/core/src/trace/tracer.js';
import { ber, berBool, berChildren, berInt, berRead, berText, berToInt } from '../../packages/core/src/samplers/ber.js';
import { setDnsResolverForTests, setNetworkPolicy } from '../../packages/core/src/net/policy.js';
import { encodeLdapFilter, formatLdapFilter, ldapResultName, ldapSampler, parseLdapFilter, parseLdapUrl } from '../../packages/core/src/samplers/ldap.js';

/* A BER reader and writer of the test's own (not the client's ber.ts): the fake server proves the client's bytes with it. */
interface Tlv {
  tag: number;
  value: Buffer;
  kids: Tlv[];
}
function dec(buf: Buffer, at = 0): { tlv: Tlv; end: number } | undefined {
  if (buf.length < at + 2) return undefined;
  const tag = buf[at]!;
  let len = buf[at + 1]!;
  let p = at + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (buf.length < p + n) return undefined;
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + buf[p++]!;
  }
  if (buf.length < p + len) return undefined;
  const value = buf.subarray(p, p + len);
  const kids: Tlv[] = [];
  if (tag & 0x20)
    for (let q = 0; q < value.length;) {
      const k = dec(value, q)!;
      kids.push(k.tlv);
      q = k.end;
    }
  return { tlv: { tag, value, kids }, end: p + len };
}
const enc = (tag: number, ...parts: Buffer[]): Buffer => {
  const c = Buffer.concat(parts);
  const l = c.length < 128 ? [c.length] : c.length < 256 ? [0x81, c.length] : [0x82, c.length >> 8, c.length & 255];
  return Buffer.concat([Buffer.from([tag, ...l]), c]);
};
const str = (s: string | Buffer, tag = 0x04) => enc(tag, Buffer.from(s));
const int = (n: number, tag = 0x02) => enc(tag, Buffer.from([n]));
const num = (t: Tlv) => t.value.readIntBE(0, t.value.length);
const txt = (t: Tlv) => t.value.toString('utf8');
const resultMsg = (id: number, tag: number, code: number, diag = '', matched = '') => enc(0x30, int(id), enc(tag, int(code, 0x0a), str(matched), str(diag)));

/** A filter as the server decoded it, as a tree that reads easily. */
function filterTree(t: Tlv): unknown {
  switch (t.tag) {
    case 0xa0:
      return { and: t.kids.map(filterTree) };
    case 0xa1:
      return { or: t.kids.map(filterTree) };
    case 0xa2:
      return { not: filterTree(t.kids[0]!) };
    case 0xa3:
      return { equal: [txt(t.kids[0]!), txt(t.kids[1]!)] };
    case 0xa4:
      return { substring: [txt(t.kids[0]!), ...t.kids[1]!.kids.map((k) => `${k.tag === 0x80 ? 'initial' : k.tag === 0x81 ? 'any' : k.tag === 0x82 ? 'final' : '?'}:${txt(k)}`)] };
    case 0xa5:
      return { gte: [txt(t.kids[0]!), txt(t.kids[1]!)] };
    case 0xa6:
      return { lte: [txt(t.kids[0]!), txt(t.kids[1]!)] };
    case 0x87:
      return { present: txt(t) };
    case 0xa8:
      return { approx: [txt(t.kids[0]!), txt(t.kids[1]!)] };
    default:
      return { unknown: t.tag };
  }
}
const attrList = (seq: Tlv) => seq.kids.map((a) => [txt(a.kids[0]!), a.kids[1]!.kids.map((v) => v.value.toString('latin1'))]);

const ADMIN = 'cn=admin,dc=example,dc=org';
const PEOPLE = [
  { dn: 'uid=jo,ou=people,dc=example,dc=org', attrs: { cn: ['Jo Ünger'], mail: ['jo@example.org', 'j@example.org'], jpegPhoto: [Buffer.from([0xff, 0xd8, 0xff, 0x00])] } },
  { dn: 'uid=jon,ou=people,dc=example,dc=org', attrs: { cn: ['Jon'], mail: ['jon@example.org'] } },
  { dn: 'uid=joy,ou=people,dc=example,dc=org', attrs: { cn: ['Joy'], cn2: [] } },
] as Array<{ dn: string; attrs: Record<string, Array<string | Buffer>> }>;

interface FakeLdap {
  port: number;
  /** Every request, decoded. */
  seen: Array<Record<string, unknown>>;
  /** Every request as the bytes that came. */
  raw: Buffer[];
  close(): Promise<void>;
}

async function startLdap(opts: { silent?: boolean; halves?: boolean; ignoreSizeLimit?: boolean; notLdap?: boolean; notice?: boolean } = {}): Promise<FakeLdap> {
  const seen: FakeLdap['seen'] = [];
  const raw: Buffer[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((c) => {
    sockets.add(c);
    c.on('close', () => sockets.delete(c));
    c.on('error', () => undefined);
    // an answer in one piece, or cut in two with a pause (a message may come in parts)
    const send = (b: Buffer) => {
      if (!opts.halves) return void c.write(b);
      const cut = Math.max(1, Math.floor(b.length / 2) - 1);
      c.write(b.subarray(0, cut));
      setTimeout(() => !c.destroyed && c.write(b.subarray(cut)), 15);
    };
    const handle = (m: Tlv): void => {
      const id = num(m.kids[0]!);
      const op = m.kids[1]!;
      const k = op.kids;
      if (op.tag === 0x42) return void seen.push({ op: 'unbind', id });
      if (opts.silent) return void seen.push({ op: 'ignored', id });
      if (opts.notLdap) return void c.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      if (opts.notice) return void send(enc(0x30, int(0), enc(0x78, int(52, 0x0a), str(''), str('shutting down'), str('1.3.6.1.4.1.1466.20036', 0x8a))));
      if (op.tag === 0x60) {
        const password = txt(k[2]!);
        seen.push({ op: 'bind', id, version: num(k[0]!), dn: txt(k[1]!), authTag: k[2]!.tag, password });
        send(txt(k[1]!) === ADMIN && password === 's3cret-pw' ? resultMsg(id, 0x61, 0) : resultMsg(id, 0x61, 49, `80090308: wrong password "${password}"`));
      } else if (op.tag === 0x63) {
        const sizeLimit = num(k[3]!);
        seen.push({
          op: 'search',
          id,
          base: txt(k[0]!),
          scope: num(k[1]!),
          scopeTag: k[1]!.tag,
          deref: num(k[2]!),
          sizeLimit,
          timeLimit: num(k[4]!),
          typesOnly: k[5]!.value[0] !== 0,
          filter: filterTree(k[6]!),
          attributes: k[7]!.kids.map(txt),
        });
        if (txt(k[0]!) === 'dc=missing,dc=org') return void send(resultMsg(id, 0x65, 32, 'no such entry', 'dc=org'));
        const all = opts.ignoreSizeLimit ? PEOPLE : PEOPLE.slice(0, sizeLimit);
        const out = all.map((p) => enc(0x30, int(id), enc(0x64, str(p.dn), enc(0x30, ...Object.entries(p.attrs).map(([n, vals]) => enc(0x30, str(n), enc(0x31, ...vals.map((v) => str(v)))))))));
        // a reference to another server, which the client skips; and an answer to some other request, which is not its
        out.splice(1, 0, enc(0x30, int(id), enc(0x73, str('ldap://other.example/dc=example,dc=org'))), resultMsg(id + 100, 0x65, 80));
        send(Buffer.concat([...out, resultMsg(id, 0x65, !opts.ignoreSizeLimit && PEOPLE.length > sizeLimit ? 4 : 0, PEOPLE.length > sizeLimit ? 'size limit' : '')]));
      } else if (op.tag === 0x6e) {
        const dn = txt(k[0]!);
        seen.push({ op: 'compare', id, dn, attribute: txt(k[1]!.kids[0]!), value: txt(k[1]!.kids[1]!) });
        send(dn.startsWith('uid=ghost') ? resultMsg(id, 0x6f, 32, '', 'ou=people,dc=example,dc=org') : resultMsg(id, 0x6f, txt(k[1]!.kids[1]!) === 'jo@example.org' ? 6 : 5));
      } else if (op.tag === 0x68) {
        seen.push({ op: 'add', id, dn: txt(k[0]!), attributes: attrList(k[1]!) });
        send(PEOPLE.some((p) => p.dn === txt(k[0]!)) ? resultMsg(id, 0x69, 68, 'already there') : resultMsg(id, 0x69, 0));
      } else if (op.tag === 0x66) {
        seen.push({
          op: 'modify',
          id,
          dn: txt(k[0]!),
          changes: k[1]!.kids.map((ch) => ({
            operation: num(ch.kids[0]!),
            opTag: ch.kids[0]!.tag,
            attribute: txt(ch.kids[1]!.kids[0]!),
            values: ch.kids[1]!.kids[1]!.kids.map(txt),
            setTag: ch.kids[1]!.kids[1]!.tag,
          })),
        });
        send(resultMsg(id, 0x67, 0));
      } else if (op.tag === 0x4a) {
        seen.push({ op: 'delete', id, dn: txt(op) });
        send(txt(op) === 'ou=people,dc=example,dc=org' ? resultMsg(id, 0x6b, 66, 'has children') : resultMsg(id, 0x6b, 0));
      } else if (op.tag === 0x77) {
        seen.push({ op: 'extended', id, name: txt(k[0]!), nameTag: k[0]!.tag });
        send(resultMsg(id, 0x78, 2, 'StartTLS is not offered here'));
      } else seen.push({ op: 'unknown', tag: op.tag });
    };
    let buf: Buffer = Buffer.alloc(0);
    c.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (let got = dec(buf); got; got = dec(buf)) {
        raw.push(buf.subarray(0, got.end));
        buf = buf.subarray(got.end);
        handle(got.tlv);
      }
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  return {
    port: (server.address() as AddressInfo).port,
    seen,
    raw,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise((ok) => server.close(ok));
    },
  };
}

let ldap: FakeLdap | undefined;
afterEach(async () => {
  await ldap?.close();
  ldap = undefined;
});

const where = 'in step "x"';
const read = (raw: Record<string, unknown>) => ldapSampler.read(raw, where);
async function runTest(test: Record<string, unknown>, o: { vars?: Record<string, string>; signal?: AbortSignal } = {}) {
  const svc = fakeServices({ timeoutMs: 5000, vars: o.vars });
  return ldapSampler.run({ name: 'step', type: 'ldap', ...test } as never, svc.vars, svc, new Tracer('t').start('step', 'internal'), o.signal ?? new AbortController().signal);
}
const run = (raw: Record<string, unknown>, o: { vars?: Record<string, string>; timeoutMs?: number; signal?: AbortSignal } = {}) =>
  runTest({ ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}), ...read(raw) }, o);
const url = () => `ldap://127.0.0.1:${ldap!.port}`;
const admin = { dn: ADMIN, password: 's3cret-pw' };
const failed = (r: Awaited<ReturnType<typeof run>>) => r.checks?.find((c) => !c.passed)?.message ?? '';
const unbound = () => waitFor(() => ldap!.seen.some((s) => s.op === 'unbind'), 5000, 'the unbind');
const tree = (filter: string) => filterTree(dec(encodeLdapFilter(parseLdapFilter(filter)))!.tlv);

describe('BER', () => {
  it('writes numbers, texts and lengths as LDAP wants them', () => {
    expect(berInt(0).toString('hex')).toBe('020100');
    expect(berInt(127).toString('hex')).toBe('02017f');
    expect(berInt(128).toString('hex')).toBe('02020080');
    expect(berInt(256).toString('hex')).toBe('02020100');
    expect(berInt(-1).toString('hex')).toBe('0201ff');
    expect(berInt(-129).toString('hex')).toBe('0202ff7f');
    expect(berInt(2147483647).toString('hex')).toBe('02047fffffff');
    expect(berInt(2, 0x0a).toString('hex')).toBe('0a0102');
    expect(() => berInt(2 ** 31)).toThrow(/32 bits/);
    expect(() => berInt(1.5)).toThrow();
    expect(berText('cn').toString('hex')).toBe('0402636e');
    expect(berText('é', 0x80).toString('hex')).toBe('8002c3a9');
    expect(berBool(true).toString('hex')).toBe('0101ff');
    expect(berBool(false).toString('hex')).toBe('010100');
    expect(ber(0x30).toString('hex')).toBe('3000');
    expect(berText(Buffer.alloc(127)).subarray(0, 2).toString('hex')).toBe('047f');
    expect(berText(Buffer.alloc(200)).subarray(0, 3).toString('hex')).toBe('0481c8');
    expect(berText(Buffer.alloc(300)).subarray(0, 4).toString('hex')).toBe('0482012c');
    expect(berText(Buffer.alloc(70000)).subarray(0, 5).toString('hex')).toBe('0483011170');
  });

  it('reads what it wrote, waits for the rest of a value, and refuses what is not BER', () => {
    const msg = ber(0x30, berInt(7), ber(0x64, berText('dc=x'), ber(0x30, berText(Buffer.alloc(300, 1)))));
    const got = berRead(Buffer.concat([msg, Buffer.from([0x30])]))!;
    expect(got.end).toBe(msg.length);
    const [id, op] = berChildren(got.node);
    expect(berToInt(id)).toBe(7);
    expect(op!.tag).toBe(0x64);
    expect(berChildren(berChildren(op!)[1]!)[0]!.value.length).toBe(300);
    for (const n of [-129, -1, 0, 127, 128, 65535, 2147483647]) expect(berToInt(berRead(berInt(n))!.node)).toBe(n);
    for (let cut = 0; cut < msg.length; cut += 7) expect(berRead(msg.subarray(0, cut))).toBeUndefined();
    expect(() => berRead(Buffer.from([0x30, 0x80, 0x00, 0x00]))).toThrow(/not an LDAP message/);
    expect(() => berRead(Buffer.from([0x1f, 0x81, 0x00]))).toThrow(/not an LDAP message/);
    // more than is read is said as that, not as "this is not LDAP"
    expect(() => berRead(Buffer.from([0x04, 0x84, 0x7f, 0xff, 0xff, 0xff]))).toThrow(/sent an LDAP value of 2147483647 bytes, and the most the step reads is 4194304 bytes: ask for fewer attributes/);
    expect(() => berChildren({ tag: 0x30, value: Buffer.from([0x04, 0x05, 0x61]) })).toThrow(/ends before/);
    // the test's own reader agrees
    expect(dec(msg)!.tlv.kids[1]!.kids[0]!.value.toString()).toBe('dc=x');
  });
});

describe('LDAP filters (RFC 4515)', () => {
  it('reads every kind of item', () => {
    expect(tree('(&(objectClass=person)(uid=jo*))')).toEqual({ and: [{ equal: ['objectClass', 'person'] }, { substring: ['uid', 'initial:jo'] }] });
    expect(tree('(|(cn=a*b*c*d)(!(mail=*))(age>=18)(age<=65)(cn~=jon)(sn=*son)(o=*corp*))')).toEqual({
      or: [
        { substring: ['cn', 'initial:a', 'any:b', 'any:c', 'final:d'] },
        { not: { present: 'mail' } },
        { gte: ['age', '18'] },
        { lte: ['age', '65'] },
        { approx: ['cn', 'jon'] },
        { substring: ['sn', 'final:son'] },
        { substring: ['o', 'any:corp'] },
      ],
    });
    expect(tree('uid=jo')).toEqual({ equal: ['uid', 'jo'] });
    expect(tree(' (& (a=1)\n  (|(b=2)(c=3)) ) ')).toEqual({ and: [{ equal: ['a', '1'] }, { or: [{ equal: ['b', '2'] }, { equal: ['c', '3'] }] }] });
    expect(tree('(&)')).toEqual({ and: [] });
    expect(tree('(cn=)')).toEqual({ equal: ['cn', ''] });
    expect(tree('(cn=**)')).toEqual({ present: 'cn' });
    expect(tree('(1.2.840.113556.1.4.1941=x)')).toEqual({ equal: ['1.2.840.113556.1.4.1941', 'x'] });
    expect(tree('(cn;lang-de=Jo Ünger)')).toEqual({ equal: ['cn;lang-de', 'Jo Ünger'] });
    // only = cuts a value at a star
    expect(tree('(n>=1*2)')).toEqual({ gte: ['n', '1*2'] });
  });

  it('reads escapes as bytes', () => {
    expect(tree('(cn=a\\2ab\\28c\\29\\5cd)')).toEqual({ equal: ['cn', 'a*b(c)\\d'] });
    expect(tree('(cn=\\2a*\\2A)')).toEqual({ substring: ['cn', 'initial:*', 'final:*'] });
    const bytes = parseLdapFilter('(objectGUID=\\00\\ff\\c3é)');
    expect(bytes).toEqual({ op: 'equal', attribute: 'objectGUID', value: Buffer.from([0x00, 0xff, 0xc3, 0xc3, 0xa9]) });
  });

  it('writes the bytes of RFC 4511', () => {
    const hex = (f: string) => encodeLdapFilter(parseLdapFilter(f)).toString('hex');
    expect(hex('(cn=a)')).toBe('a3070402636e040161');
    expect(hex('(objectClass=*)')).toBe('870b6f626a656374436c617373');
    expect(hex('(cn=a*b*c)')).toBe('a40f0402636e3009800161810162820163');
    expect(hex('(!(cn=a))')).toBe('a209a3070402636e040161');
    expect(hex('(&(cn=a)(cn>=a))')).toBe('a012a3070402636e040161a5070402636e040161');
    expect(hex('(|(cn<=a)(cn~=a))')).toBe('a112a6070402636e040161a8070402636e040161');
  });

  it('fills in variables after the filter is taken apart: a value is text, never part of the filter', () => {
    const vars: Record<string, string> = { user: '*)(|(uid=*', star: '*', esc: '\\2a', attr: 'mail', whole: '(|(a=1)(b=2))', fn: 'x' };
    const resolve = (t: string) => t.replace(/\{\{\s*([^}]*?)\s*\}\}/g, (_m, k: string) => vars[k.replace(/\(.*$/, '')] ?? '');
    const f = (text: string) => filterTree(dec(encodeLdapFilter(parseLdapFilter(text, resolve)))!.tlv);
    expect(f('(&(uid={{user}})(active=TRUE))')).toEqual({ and: [{ equal: ['uid', '*)(|(uid=*'] }, { equal: ['active', 'TRUE'] }] });
    // a star of the filter is a wildcard, a star of a variable is a star; an escape in a variable is a backslash and two characters
    expect(f('(cn={{star}}*{{star}})')).toEqual({ substring: ['cn', 'initial:*', 'final:*'] });
    expect(f('(cn={{star}})')).toEqual({ equal: ['cn', '*'] });
    expect(f('(cn=a{{esc}}\\2a)')).toEqual({ equal: ['cn', 'a\\2a*'] });
    expect(f('({{attr}}>={{ star }})')).toEqual({ gte: ['mail', '*'] });
    // a variable's own brackets (a function) are not the filter's
    expect(f('(cn={{fn(1, 2)}})')).toEqual({ equal: ['cn', 'x'] });
    // the whole filter from one variable is a filter
    expect(f(' {{whole}} ')).toEqual({ or: [{ equal: ['a', '1'] }, { equal: ['b', '2'] }] });
    expect(f('uid={{user}}')).toEqual({ equal: ['uid', '*)(|(uid=*'] });
    expect(() => parseLdapFilter('(&{{whole}})', resolve)).toThrow(/a variable where an item in brackets belongs/);
    expect(() => parseLdapFilter('({{user}}=x)', resolve)).toThrow(/needs an attribute name/);
    // without a resolver the braces are characters, as before
    expect(tree('(cn={{x}})')).toEqual({ equal: ['cn', '{{x}}'] });
    // and the filter written out again says what is sent
    const text = (t: string) => formatLdapFilter(parseLdapFilter(t, resolve));
    expect(text('(&(uid={{user}})(!(cn=a*b*))(mail=*)(n>=1)(m<=2)(k~=3))')).toBe('(&(uid=\\2a\\29\\28|\\28uid=\\2a)(!(cn=a*b*))(mail=*)(n>=1)(m<=2)(k~=3))');
    expect(text('(|(g=\\ff\\00)(cn=*x))')).toBe('(|(g=\\ff\\00)(cn=*x))');
    expect(parseLdapFilter(text('(uid={{user}})'))).toEqual(parseLdapFilter('(uid={{user}})', resolve));
  });

  it('says what is wrong with a filter', () => {
    const bad = (f: string) => {
      try {
        parseLdapFilter(f);
      } catch (e) {
        expect((e as { kind: string }).kind).toBe('ConfigurationError');
        return (e as Error).message;
      }
      return 'no error';
    };
    expect(bad('')).toMatch(/is empty/);
    expect(bad('(cn=a')).toMatch(/not closed: a \) is missing/);
    expect(bad('(&(cn=a)(sn=b)')).toMatch(/not closed/);
    expect(bad('(cn=a(b)')).toMatch(/\( inside a value: write it as \\28 \(character 6 /);
    expect(bad('(cn=a\\zz)')).toMatch(/two hex digits must follow/);
    expect(bad('(cn=a\\2)')).toMatch(/two hex digits must follow/);
    expect(bad('(=x)')).toMatch(/needs an attribute name/);
    expect(bad('(cn)')).toMatch(/needs =, >=, <= or ~=/);
    expect(bad('(cn>5)')).toMatch(/needs =, >=, <= or ~=/);
    expect(bad('(a=b)(c=d)')).toMatch(/text after its last \)/);
    expect(bad('(!(a=b)(c=d))')).toMatch(/needs a \) here/);
    expect(bad('(&(a=b)c=d)')).toMatch(/needs a \) here/);
    expect(bad('(cn:caseExactMatch:=Jo)')).toMatch(/extensible match/);
    expect(bad('(:dn:2.4.6.8.10:=x)')).toMatch(/extensible match/);
    expect(bad('('.repeat(60) + 'a=b' + ')'.repeat(60))).toMatch(/needs an attribute name/);
    expect(bad('(!'.repeat(60) + '(a=b)' + ')'.repeat(60))).toMatch(/nested more than 50 deep/);
  });
});

describe('ldap steps: the step as written', () => {
  it('reads the url', () => {
    expect(parseLdapUrl('ldap://dir.example')).toEqual({ host: 'dir.example', port: 389, tls: false });
    expect(parseLdapUrl('ldaps://dir.example')).toEqual({ host: 'dir.example', port: 636, tls: true });
    expect(parseLdapUrl('LDAP://[::1]:3890/')).toEqual({ host: '::1', port: 3890, tls: false });
    expect(parseLdapUrl('ldap://dir.example/dc=example')).toBeUndefined();
    expect(parseLdapUrl('ldap://u:p@dir.example')).toBeUndefined();
    expect(parseLdapUrl('dir.example:389')).toBeUndefined();
    expect(ldapResultName(49)).toBe('invalidCredentials');
    expect(ldapResultName(999)).toBe('result 999');
  });

  it('keeps the fields of the step', () => {
    expect(
      read({
        url: 'ldap://h',
        startTls: true,
        insecure: true,
        bind: { dn: 'cn=a', password: 12345 },
        search: { base: '', scope: 'onelevel', filter: '(a=b)', attributes: ['cn'], sizeLimit: 5, timeLimit: 3 },
      }),
    ).toEqual({
      url: 'ldap://h',
      startTls: true,
      insecure: true,
      bind: { dn: 'cn=a', password: '12345' },
      search: { base: '', scope: 'one', filter: '(a=b)', attributes: ['cn'], sizeLimit: 5, timeLimit: 3 },
    });
    expect(read({ url: '{{LDAP}}', search: { base: 'dc=x', filter: '{{filter}}' } })).toEqual({ url: '{{LDAP}}', search: { base: 'dc=x', filter: '{{filter}}' } });
    expect(read({ url: 'ldap://h', write: true, add: { dn: 'cn=a', attributes: { cn: 'a', n: 5, on: true, photo: { base64: '/9j/' } } } })).toEqual({
      url: 'ldap://h',
      add: { dn: 'cn=a', attributes: { cn: ['a'], n: ['5'], on: ['TRUE'], photo: [{ base64: '/9j/' }] } },
      write: true,
    });
    expect(read({ url: 'ldap://h', write: true, delete: { dn: 'cn=a' } })).toEqual({ url: 'ldap://h', delete: 'cn=a', write: true });
    expect(read({ url: 'ldap://h', bind: { dn: 'cn=a', password: 'p' } })).toEqual({ url: 'ldap://h', bind: { dn: 'cn=a', password: 'p' } });
  });

  it('refuses what is not a step, and says where', () => {
    const search = { base: 'dc=x' };
    expect(() => read({ search })).toThrow(/needs url: ldap:\/\/host:389.*in step "x"/);
    expect(() => read({ url: 'ldap://u:secretpw@h/dc=x', search })).toThrow(/not "ldap:\/\/\*\*\*@h\/dc=x" in step "x"/);
    expect(() => read({ url: 'ldaps://h', startTls: true, search })).toThrow(/startTls: is for ldap:\/\/ connections/);
    expect(() => read({ url: 'ldap://h' })).toThrow(/needs search:, compare:, add:, modify: or delete:/);
    expect(() => read({ url: 'ldap://h', search, compare: { dn: 'a', attribute: 'b', value: 'c' } })).toThrow(/does one thing: search or compare/);
    expect(() => read({ url: 'ldap://h', bind: { dn: 'cn=a' }, search })).toThrow(/bind\.password is the password/);
    expect(() => read({ url: 'ldap://h', bind: { dn: 'cn=a', password: 'p', method: 'sasl' }, search })).toThrow(/not method/);
    expect(() => read({ url: 'ldap://h', search: {} })).toThrow(/search\.base is the DN/);
    expect(() => read({ url: 'ldap://h', search: { base: 'dc=x', scope: 'deep' } })).toThrow(/search\.scope is base .* one .* or sub/);
    expect(() => read({ url: 'ldap://h', search: { base: 'dc=x', filter: '(cn=a' } })).toThrow(/not closed.*in step "x"/);
    expect(() => read({ url: 'ldap://h', search: { base: 'dc=x', filter: '(cn:dn:=a)' } })).toThrow(/extensible match/);
    expect(() => read({ url: 'ldap://h', search: { base: 'dc=x', sizeLimit: 1001 } })).toThrow(/sizeLimit is the most entries to bring \(1 to 1000/);
    expect(() => read({ url: 'ldap://h', search: { base: 'dc=x', timeLimit: -1 } })).toThrow(/timeLimit/);
    expect(() => read({ url: 'ldap://h', search: { base: 'dc=x', attributes: 'cn' } })).toThrow(/list of attribute names/);
    expect(() => read({ url: 'ldap://h', search: { base: 'dc=x', deref: 'always' } })).toThrow(/not deref/);
    expect(() => read({ url: 'ldap://h', compare: { dn: 'a', attribute: 'b' } })).toThrow(/compare\.value/);
    expect(() => read({ url: 'ldap://h', write: true, add: { dn: 'cn=a', attributes: {} } })).toThrow(/add\.attributes is a map/);
    expect(() => read({ url: 'ldap://h', write: true, add: { dn: 'cn=a', attributes: { cn: [{ a: 1 }] } } })).toThrow(/add\.attributes\.cn is a text/);
    expect(() => read({ url: 'ldap://h', write: true, modify: { dn: 'cn=a', changes: [] } })).toThrow(/modify\.changes is a list/);
    expect(() => read({ url: 'ldap://h', write: true, modify: { dn: 'cn=a', changes: [{ operation: 'increment', attribute: 'n', values: [1] }] } })).toThrow(/operation is add, delete or replace/);
    expect(() => read({ url: 'ldap://h', write: true, modify: { dn: 'cn=a', changes: [{ operation: 'add', attribute: 'n' }] } })).toThrow(/adds nothing/);
  });

  it('writes only with write: true', () => {
    for (const raw of [{ add: { dn: 'cn=a', attributes: { cn: 'a' } } }, { modify: { dn: 'cn=a', changes: [{ operation: 'delete', attribute: 'mail' }] } }, { delete: 'cn=a' }]) {
      expect(() => read({ url: 'ldap://h', ...raw })).toThrow(/changes the directory \((add|modify|delete)\): say write: true/);
      expect(read({ url: 'ldap://h', write: true, ...raw }).write).toBe(true);
    }
  });

  it('says what changes data and where it sends', () => {
    const changes = (raw: Record<string, unknown>) => ldapSampler.production!({ name: 's', type: 'ldap', ...read({ url: 'ldap://h', write: true, ...raw }) } as never, undefined as never).changesData;
    expect(changes({ search: { base: 'dc=x' } })).toBe(false);
    expect(changes({ compare: { dn: 'a', attribute: 'b', value: 'c' } })).toBe(false);
    expect(changes({ bind: admin })).toBe(false);
    expect(changes({ add: { dn: 'cn=a', attributes: { cn: 'a' } } })).toBe(true);
    expect(changes({ modify: { dn: 'cn=a', changes: [{ operation: 'replace', attribute: 'mail', values: ['a@b'] }] } })).toBe(true);
    expect(changes({ delete: 'cn=a' })).toBe(true);
    expect(ldapSampler.targets!({ name: 's', type: 'ldap', url: 'ldaps://{{host}}', search: { base: '' } } as never, (t) => t.replace('{{host}}', 'dir.example'))).toEqual(['http://dir.example:636']);
  });
});

describe('ldap steps: against a server', () => {
  it('binds, searches and unbinds; the server decodes what it was sent', async () => {
    ldap = await startLdap();
    const r = await run({ url: url(), bind: admin, search: { base: 'ou=people,dc=example,dc=org', filter: '(&(objectClass=person)(|(uid=jo*)(!(mail=*\\2a))))', attributes: ['cn', 'mail'] } });
    expect(r.ctx.status).toBe(200);
    expect(r.checks).toBeUndefined();
    expect(r.ctx.body).toEqual({
      entries: [
        {
          dn: 'uid=jo,ou=people,dc=example,dc=org',
          attributes: { cn: ['Jo Ünger'], mail: ['jo@example.org', 'j@example.org'], jpegPhoto: [{ base64: Buffer.from([0xff, 0xd8, 0xff, 0x00]).toString('base64') }] },
        },
        { dn: 'uid=jon,ou=people,dc=example,dc=org', attributes: { cn: ['Jon'], mail: ['jon@example.org'] } },
        { dn: 'uid=joy,ou=people,dc=example,dc=org', attributes: { cn: ['Joy'], cn2: [] } },
      ],
      count: 3,
      resultCode: 0,
      resultName: 'success',
    });
    expect(JSON.parse(r.ctx.text!)).toEqual(r.ctx.body);
    await unbound();
    expect(ldap.seen).toEqual([
      { op: 'bind', id: 1, version: 3, dn: ADMIN, authTag: 0x80, password: 's3cret-pw' },
      {
        op: 'search',
        id: 2,
        base: 'ou=people,dc=example,dc=org',
        scope: 2,
        scopeTag: 0x0a,
        deref: 0,
        sizeLimit: 100,
        timeLimit: 0,
        typesOnly: false,
        filter: { and: [{ equal: ['objectClass', 'person'] }, { or: [{ substring: ['uid', 'initial:jo'] }, { not: { substring: ['mail', 'final:*'] } }] }] },
        attributes: ['cn', 'mail'],
      },
      { op: 'unbind', id: 3 },
    ]);
    expect(ldap.raw[2]!.toString('hex')).toBe('30050201034200');
    expect(r.metadata).toMatchObject({ server: url(), operation: 'search', resultCode: 0, entries: 3, tls: false, boundAs: ADMIN, referencesSkipped: 1 });
    expect(r.input).toBe(`${url()} · bind ${ADMIN} · search ou=people,dc=example,dc=org sub (&(objectClass=person)(|(uid=jo*)(!(mail=*\\2a))))`);
    expect(JSON.stringify(r)).not.toContain('s3cret-pw');
  });

  it('sends a bind request byte for byte as RFC 4511 writes it', async () => {
    ldap = await startLdap();
    const r = await run({ url: url(), bind: { dn: 'cn=a', password: 'pw' } });
    expect(r.ctx.status).toBe(49);
    //   30 12  02 01 01  60 0d  02 01 03  04 04 "cn=a"  80 02 "pw"
    expect(ldap.raw[0]!.toString('hex')).toBe('30120201016' + '00d020103' + '0404636e3d61' + '80027077');
  });

  it('searches without a bind, with variables, a scope and limits', async () => {
    ldap = await startLdap({ halves: true });
    const r = await run(
      { url: 'ldap://127.0.0.1:{{port}}', search: { base: '{{base}}', scope: 'base', filter: '(uid={{uid}})', sizeLimit: 1000, timeLimit: 30 } },
      { vars: { port: String(ldap.port), base: 'dc=example,dc=org', uid: 'j*o' } },
    );
    // (the answers came cut in two: they are put together)
    expect(r.ctx.status).toBe(200);
    expect((r.ctx.body as { count: number }).count).toBe(3);
    await unbound();
    expect(ldap.seen.map((s) => s.op)).toEqual(['search', 'unbind']);
    expect(ldap.seen[0]).toMatchObject({ id: 1, base: 'dc=example,dc=org', scope: 0, sizeLimit: 1000, timeLimit: 30, filter: { equal: ['uid', 'j*o'] }, attributes: [] });
    // (the star came from a variable: it is the character, not a wildcard, and the step says what it sent)
    expect(r.input).toContain('(uid=j\\2ao)');
    const all = await run({ url: url(), search: { base: '', scope: 'one' } });
    expect(all.ctx.status).toBe(200);
    expect(ldap.seen.find((s) => s.base === '')).toMatchObject({ scope: 1, filter: { present: 'objectClass' } });
  });

  it('sizeLimitExceeded fails the step with the entries that came', async () => {
    ldap = await startLdap();
    const r = await run({ url: url(), bind: admin, search: { base: 'dc=example,dc=org', sizeLimit: 2 } });
    expect(r.ctx.status).toBe(4);
    expect(r.ctx.body).toMatchObject({ count: 2, resultCode: 4, resultName: 'sizeLimitExceeded', message: 'size limit' });
    expect((r.ctx.body as { entries: Array<{ dn: string }> }).entries.map((e) => e.dn)).toEqual([PEOPLE[0]!.dn, PEOPLE[1]!.dn]);
    expect(failed(r)).toMatch(/The search was refused by ldap:\/\/127\.0\.0\.1:\d+: sizeLimitExceeded \(4\): size limit\. More entries match than sizeLimit/);
    expect(r.checks![0]).toMatchObject({ type: 'ldap', passed: false, source: 'deterministic', expected: 0, actual: 4 });
  });

  it('a server that sends more than was asked for is cut at sizeLimit', async () => {
    ldap = await startLdap({ ignoreSizeLimit: true });
    const r = await run({ url: url(), search: { base: 'dc=example,dc=org', sizeLimit: 2 } });
    expect(r.ctx.status).toBe(200);
    expect(r.ctx.body).toMatchObject({ count: 2, truncated: true });
    expect(failed(r)).toMatch(/more than the 2 entries of sizeLimit: the first 2 are in the body/);
  });

  it('noSuchObject is a failed result with the server’s message and the part of the DN that exists', async () => {
    ldap = await startLdap();
    const r = await run({ url: url(), bind: admin, search: { base: 'dc=missing,dc=org' } });
    expect(r.ctx.status).toBe(32);
    expect(r.ctx.body).toEqual({ entries: [], count: 0, resultCode: 32, resultName: 'noSuchObject', message: 'no such entry', matchedDn: 'dc=org' });
    expect(failed(r)).toMatch(/noSuchObject \(32\): no such entry\. Check the DN/);
    await unbound();
  });

  it('a wrong password is invalidCredentials, and the password is nowhere in the result', async () => {
    ldap = await startLdap();
    const r = await run({ url: url(), bind: { dn: ADMIN, password: '{{pw}}' }, search: { base: 'dc=example,dc=org' } }, { vars: { pw: 'wrong-pass-123' } });
    expect(r.ctx.status).toBe(49);
    expect(r.ctx.body).toMatchObject({ entries: [], count: 0, resultCode: 49, resultName: 'invalidCredentials' });
    expect(failed(r)).toMatch(/The bind as cn=admin,dc=example,dc=org was refused.*invalidCredentials \(49\): 80090308.*Check bind\.dn and bind\.password/);
    // (the server repeats the password in its message: it is masked)
    expect(JSON.stringify(r)).not.toContain('wrong-pass-123');
    await unbound();
    // the search was not sent
    expect(ldap.seen.map((s) => s.op)).toEqual(['bind', 'unbind']);
    expect(ldap.seen[0]).toMatchObject({ password: 'wrong-pass-123' });
  });

  it('an empty password is refused before anything is sent', async () => {
    ldap = await startLdap();
    await expect(run({ url: url(), bind: { dn: ADMIN, password: '{{pw}}' }, search: { base: 'dc=x' } }, { vars: { pw: '' } })).rejects.toMatchObject({
      kind: 'ValidationError',
      message: expect.stringMatching(/password of bind\.dn .* is empty/),
    });
    expect(ldap.seen).toEqual([]);
  });

  it('a bind alone tests a sign-in', async () => {
    ldap = await startLdap();
    const r = await run({ url: url(), bind: admin });
    expect(r.ctx.status).toBe(200);
    expect(r.ctx.body).toEqual({ entries: [], count: 0, resultCode: 0, resultName: 'success' });
    expect(r.metadata).toMatchObject({ operation: 'bind' });
    await unbound();
    expect(ldap.seen.map((s) => s.op)).toEqual(['bind', 'unbind']);
  });

  it('compares', async () => {
    ldap = await startLdap();
    const yes = await run({ url: url(), bind: admin, compare: { dn: PEOPLE[0]!.dn, attribute: 'mail', value: '{{mail}}' } }, { vars: { mail: 'jo@example.org' } });
    expect(yes.ctx.status).toBe(200);
    expect(yes.checks).toBeUndefined();
    expect(yes.ctx.body).toEqual({ entries: [], count: 0, resultCode: 6, resultName: 'compareTrue', matched: true });
    expect(ldap.seen[1]).toEqual({ op: 'compare', id: 2, dn: PEOPLE[0]!.dn, attribute: 'mail', value: 'jo@example.org' });
    const no = await run({ url: url(), bind: admin, compare: { dn: PEOPLE[0]!.dn, attribute: 'mail', value: 'other@example.org' } });
    expect(no.ctx.status).toBe(200);
    expect(no.ctx.body).toMatchObject({ resultCode: 5, resultName: 'compareFalse', matched: false });
    const ghost = await run({ url: url(), bind: admin, compare: { dn: 'uid=ghost,ou=people,dc=example,dc=org', attribute: 'mail', value: 'x' } });
    expect(ghost.ctx.status).toBe(32);
    expect(ghost.ctx.body).toMatchObject({ resultName: 'noSuchObject', matchedDn: 'ou=people,dc=example,dc=org' });
    expect((ghost.ctx.body as { matched?: boolean }).matched).toBeUndefined();
  });

  it('adds, modifies and deletes with write: true', async () => {
    ldap = await startLdap();
    const added = await run(
      {
        url: url(),
        write: true,
        bind: admin,
        add: {
          dn: 'uid={{uid}},ou=people,dc=example,dc=org',
          attributes: { objectClass: ['person', 'inetOrgPerson'], cn: '{{name}}', enabled: true, photo: { base64: Buffer.from([0xff, 0x00, 0xfe]).toString('base64') } },
        },
      },
      { vars: { uid: 'kim', name: 'Kim' } },
    );
    expect(added.ctx.status).toBe(200);
    expect(added.ctx.body).toEqual({ entries: [], count: 0, resultCode: 0, resultName: 'success' });
    expect(ldap.seen[1]).toEqual({
      op: 'add',
      id: 2,
      dn: 'uid=kim,ou=people,dc=example,dc=org',
      attributes: [
        ['objectClass', ['person', 'inetOrgPerson']],
        ['cn', ['Kim']],
        ['enabled', ['TRUE']],
        ['photo', ['\xff\x00\xfe']],
      ],
    });
    expect(added.metadata).toMatchObject({ operation: 'add', write: true });
    const exists = await run({ url: url(), write: true, bind: admin, add: { dn: PEOPLE[0]!.dn, attributes: { cn: 'Jo' } } });
    expect(exists.ctx.status).toBe(68);
    expect(failed(exists)).toMatch(/The add was refused.*entryAlreadyExists \(68\): already there/);

    const modified = await run({
      url: url(),
      write: true,
      bind: admin,
      modify: {
        dn: PEOPLE[1]!.dn,
        changes: [
          { operation: 'add', attribute: 'mail', values: ['a@example.org', 'b@example.org'] },
          { operation: 'delete', attribute: 'fax' },
          { operation: 'replace', attribute: 'cn', values: 'Jonny' },
        ],
      },
    });
    expect(modified.ctx.status).toBe(200);
    expect(ldap.seen.find((s) => s.op === 'modify')).toEqual({
      op: 'modify',
      id: 2,
      dn: PEOPLE[1]!.dn,
      changes: [
        { operation: 0, opTag: 0x0a, attribute: 'mail', values: ['a@example.org', 'b@example.org'], setTag: 0x31 },
        { operation: 1, opTag: 0x0a, attribute: 'fax', values: [], setTag: 0x31 },
        { operation: 2, opTag: 0x0a, attribute: 'cn', values: ['Jonny'], setTag: 0x31 },
      ],
    });

    const deleted = await run({ url: url(), write: true, bind: admin, delete: 'uid=kim,ou=people,dc=example,dc=org' });
    expect(deleted.ctx.status).toBe(200);
    expect(ldap.seen.find((s) => s.op === 'delete')).toEqual({ op: 'delete', id: 2, dn: 'uid=kim,ou=people,dc=example,dc=org' });
    //   30 28  02 01 02  4a 23 "uid=kim,…" (a delete is the DN itself, not a sequence)
    expect(
      ldap.raw
        .find((b) => b.includes(Buffer.from([0x4a, 0x23])))!
        .subarray(0, 7)
        .toString('hex'),
    ).toBe('30280201024a23');
    const parent = await run({ url: url(), write: true, bind: admin, delete: 'ou=people,dc=example,dc=org' });
    expect(parent.ctx.status).toBe(66);
    expect(failed(parent)).toMatch(/notAllowedOnNonLeaf \(66\): has children/);
    // a step that was not read by read() does not write either
    await expect(runTest({ url: url(), delete: 'cn=a' })).rejects.toMatchObject({ kind: 'ValidationError', message: expect.stringMatching(/say write: true/) });
  });

  it('StartTLS that the server refuses is a failed result, and nothing follows it', async () => {
    ldap = await startLdap();
    const r = await run({ url: url(), startTls: true, bind: admin, search: { base: 'dc=x' } });
    expect(r.ctx.status).toBe(2);
    expect(failed(r)).toMatch(/StartTLS was refused.*protocolError \(2\): StartTLS is not offered here/);
    await unbound();
    expect(ldap.seen).toEqual([
      { op: 'extended', id: 1, name: '1.3.6.1.4.1.1466.20037', nameTag: 0x80 },
      { op: 'unbind', id: 2 },
    ]);
  });

  it('times out, is cancelled, and says so when nobody listens or it is not LDAP', async () => {
    ldap = await startLdap({ silent: true });
    const t0 = Date.now();
    await expect(run({ url: url(), bind: admin, search: { base: 'dc=x' } }, { timeoutMs: 300 })).rejects.toMatchObject({
      kind: 'TimeoutError',
      message: expect.stringMatching(/did not answer the bind within 300 ms/),
    });
    await expect(run({ url: url(), search: { base: 'dc=x' } }, { timeoutMs: 300 })).rejects.toMatchObject({
      kind: 'TimeoutError',
      message: expect.stringMatching(/did not answer the search within 300 ms/),
    });
    expect(Date.now() - t0).toBeLessThan(4000);
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 100);
    await expect(run({ url: url(), search: { base: 'dc=x' } }, { signal: stop.signal })).rejects.toMatchObject({ kind: 'CancelledError' });
    await expect(run({ url: 'ldap://127.0.0.1:1', search: { base: 'dc=x' } })).rejects.toMatchObject({ kind: 'NetworkError' });
    await expect(run({ url: '{{nothing}}', search: { base: 'dc=x' } })).rejects.toMatchObject({ kind: 'ConfigurationError' });
    await ldap.close();
    ldap = await startLdap({ notLdap: true });
    await expect(run({ url: url(), search: { base: 'dc=x' } }, { timeoutMs: 1500 })).rejects.toMatchObject({ kind: expect.stringMatching(/NetworkError|TimeoutError/) });
    await ldap.close();
    ldap = await startLdap({ notice: true });
    await expect(run({ url: url(), search: { base: 'dc=x' } })).rejects.toMatchObject({ kind: 'NetworkError', message: expect.stringMatching(/ended the session: unavailable: shutting down/) });
  });

  it('a filter that is wrong once its variables are in is said so, before connecting', async () => {
    ldap = await startLdap();
    // (a variable that is the whole filter is read as a filter)
    await expect(run({ url: url(), search: { base: 'dc=x', filter: '{{f}}' } }, { vars: { f: '(uid=a)(b' } })).rejects.toMatchObject({
      kind: 'ConfigurationError',
      message: expect.stringMatching(/LDAP filter/),
    });
    await expect(run({ url: url(), search: { base: 'dc=x', filter: '(&(a=b){{more}})' } }, { vars: { more: '(c=d)' } })).rejects.toMatchObject({
      kind: 'ConfigurationError',
      message: expect.stringMatching(/a variable where an item in brackets belongs/),
    });
    await expect(run({ url: url(), search: { base: 'dc=x', filter: '({{attr}}=x)' } }, { vars: { attr: 'cn=*)(uid' } })).rejects.toMatchObject({
      kind: 'ConfigurationError',
      message: expect.stringMatching(/needs an attribute name/),
    });
    expect(ldap.seen).toEqual([]);
  });

  it('what a variable holds cannot change the filter: brackets, stars and backslashes in it are sent as characters', async () => {
    ldap = await startLdap();
    const attack = '*)(|(uid=*';
    const r = await run({ url: url(), search: { base: 'dc=x', filter: '(&(uid={{user}})(active=TRUE)(cn={{start}}*))' } }, { vars: { user: attack, start: 'a\\2a(b' } });
    expect(r.ctx.status).toBe(200);
    await unbound();
    expect(ldap.seen[0]).toMatchObject({ filter: { and: [{ equal: ['uid', attack] }, { equal: ['active', 'TRUE'] }, { substring: ['cn', 'initial:a\\2a(b'] }] } });
    expect(r.input).toContain('search dc=x sub (&(uid=\\2a\\29\\28|\\28uid=\\2a)(active=TRUE)(cn=a\\5c2a\\28b*))');
  });
});

describe('ldap steps: what is kept out of the results, and the network policy', () => {
  it('a password too short for the redactor is taken out of what the server says', async () => {
    ldap = await startLdap();
    const r = await run({ url: url(), bind: { dn: ADMIN, password: 'pw1' } });
    expect(r.ctx.status).toBe(49);
    expect(failed(r)).toMatch(/invalidCredentials \(49\): 80090308: wrong password "\*\*\*"/);
    expect(JSON.stringify(r)).not.toContain('pw1');
  });

  it('a url that is refused is shown without what stands before its last @', () => {
    let message = '';
    try {
      read({ url: 'ldap://cn=admin:se/cr@t-w0rd@ldap.example.org', search: { base: 'dc=x' } });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/not "ldap:\/\/\*\*\*@ldap\.example\.org"/);
    expect(message).not.toMatch(/se\/|w0rd/);
  });

  it('the name is looked up under the network policy when the connection is made: a name that answers differently then is refused', async () => {
    ldap = await startLdap();
    const asked: string[] = [];
    try {
      // without the policy the name is this computer, through the engine's own lookup
      setDnsResolverForTests((host, options, cb) => {
        asked.push(host);
        if ((options as { all?: boolean }).all) cb(null, [{ address: '127.0.0.1', family: 4 }]);
        else cb(null, '127.0.0.1', 4);
      });
      const ok = await run({ url: `ldap://ldap.tp-test.example:${ldap.port}`, search: { base: 'dc=example,dc=org' } });
      expect(ok.ctx.status).toBe(200);
      expect(asked).toContain('ldap.tp-test.example');
      await unbound();
      // with it: a public address when the url is checked, a private one when the connection is made (DNS rebinding)
      let calls = 0;
      setDnsResolverForTests((_host, options, cb) => {
        const address = calls++ ? '127.0.0.1' : '93.184.216.34';
        if ((options as { all?: boolean }).all) cb(null, [{ address, family: 4 }]);
        else cb(null, address, 4);
      });
      setNetworkPolicy({ blockPrivateNetworks: true });
      ldap.seen.length = 0;
      await expect(run({ url: `ldap://ldap.tp-test.example:${ldap.port}`, search: { base: 'dc=example,dc=org' } })).rejects.toMatchObject({
        kind: 'NetworkError',
        message: expect.stringMatching(/Blocked by the network policy: ldap\.tp-test\.example \(127\.0\.0\.1\)/),
      });
      expect(calls).toBeGreaterThanOrEqual(2);
      expect(ldap.seen).toEqual([]);
    } finally {
      setNetworkPolicy({ blockPrivateNetworks: false });
      setDnsResolverForTests();
    }
  });
});
