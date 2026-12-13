/**
 * BER, as LDAP uses it (RFC 4511 section 5.1): a tag byte, a definite length, the content. Enough to write and read
 * LDAP messages; nothing else of ASN.1 (no tags above 30, no indefinite lengths).
 *
 * A value is `{ tag, value }`: `tag` is the whole first byte (0x30 a sequence, 0x04 an octet string, 0xa0 the first
 * context tag with parts inside …), `value` its content. `berChildren` reads the parts of a constructed value.
 */
import { ApsError } from '../errors.js';

export interface BerNode {
  /** The identifier byte: class (top two bits), constructed (0x20), number (low five bits). */
  tag: number;
  value: Buffer;
}

/** The largest value read (4 MiB): a longer one is refused before it is kept in memory. */
export const BER_MAX_BYTES = 4 * 1024 * 1024;

const notBer = (what: string) => new ApsError('NetworkError', `The answer is not an LDAP message: ${what}`);

function lengthBytes(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const out: number[] = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) out.unshift(v % 256);
  return Buffer.from([0x80 | out.length, ...out]);
}

/** One value: the tag, the length of the parts together, the parts. */
export function ber(tag: number, ...parts: Buffer[]): Buffer {
  const content = parts.length === 1 ? parts[0]! : Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), lengthBytes(content.length), content]);
}

/** An INTEGER (or with tag 0x0a an ENUMERATED): two's complement in the fewest bytes. 32 bits is all LDAP needs. */
export function berInt(n: number, tag = 0x02): Buffer {
  if (!Number.isInteger(n) || n < -(2 ** 31) || n > 2 ** 31 - 1) throw new ApsError('ValidationError', `${n} is not a whole number LDAP can carry (32 bits)`);
  let len = 1;
  while (len < 4 && (n < -(2 ** (8 * len - 1)) || n >= 2 ** (8 * len - 1))) len++;
  const b = Buffer.alloc(len);
  b.writeIntBE(n, 0, len);
  return ber(tag, b);
}

/** An OCTET STRING (text as UTF-8, or bytes as they are); `tag` for the context tags LDAP puts on some of them. */
export const berText = (s: string | Buffer, tag = 0x04): Buffer => ber(tag, typeof s === 'string' ? Buffer.from(s, 'utf8') : s);

export const berBool = (b: boolean, tag = 0x01): Buffer => ber(tag, Buffer.from([b ? 0xff : 0x00]));

/**
 * The value that starts at `at`, and where the next one starts. `undefined`: its bytes are not all there yet (read more
 * and ask again). What is not BER as LDAP writes it is an error.
 */
export function berRead(buf: Buffer, at = 0): { node: BerNode; end: number } | undefined {
  if (buf.length < at + 2) return undefined;
  const tag = buf[at]!;
  if ((tag & 0x1f) === 0x1f) throw notBer('a tag above 30');
  const first = buf[at + 1]!;
  let start = at + 2;
  let len = first;
  if (first === 0x80) throw notBer('a length that is not given');
  if (first > 0x80) {
    const n = first & 0x7f;
    if (n > 4) throw notBer('a length of more than four bytes');
    if (buf.length < start + n) return undefined;
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + buf[start + i]!;
    start += n;
  }
  // (not "this is not LDAP": an entry with a large photo or a list of certificates is LDAP, only more than is read)
  if (len > BER_MAX_BYTES)
    throw new ApsError(
      'NetworkError',
      `The server sent an LDAP value of ${len} bytes, and the most the step reads is ${BER_MAX_BYTES} bytes: ask for fewer attributes (search.attributes), or leave the large one out`,
    );
  if (buf.length < start + len) return undefined;
  return { node: { tag, value: buf.subarray(start, start + len) }, end: start + len };
}

/** The parts of a constructed value (a sequence, a set, an LDAP operation), in order. */
export function berChildren(node: BerNode): BerNode[] {
  const out: BerNode[] = [];
  let at = 0;
  while (at < node.value.length) {
    const got = berRead(node.value, at);
    if (!got) throw notBer('a value that ends before its length says');
    out.push(got.node);
    at = got.end;
  }
  return out;
}

/** The number of an INTEGER or ENUMERATED. */
export function berToInt(node: BerNode | undefined): number {
  if (!node || node.value.length < 1 || node.value.length > 6) throw notBer('a number is missing or too long');
  return node.value.readIntBE(0, node.value.length);
}

export const berToText = (node: BerNode | undefined): string => (node ? node.value.toString('utf8') : '');
