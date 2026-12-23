/**
 * A mail message (RFC 5322 with MIME): built for sending, and read into what a test looks at.
 *
 * Built: Date and Message-ID, headers with non-ASCII text as RFC 2047 encoded words, a text and an HTML part as
 * multipart/alternative, attachments as multipart/mixed in base64, lines ending with CRLF. A header value with a line
 * break in it is refused (it would add headers of its own).
 *
 * Read: the headers unfolded and decoded, the first text and HTML parts (base64 and quoted-printable, in their
 * charset), the attachments by name, type and size, and the links found in the text and the HTML.
 */
import { randomBytes } from 'node:crypto';
import { ApsError } from '../errors.js';

export interface MailAttachment {
  name: string;
  /** The content as text; or `contentBase64` for bytes. */
  content?: string;
  contentBase64?: string;
  contentType?: string;
}

export interface MailToSend {
  from: string;
  to: string[];
  cc?: string[];
  /** In the envelope only: never in the headers. */
  bcc?: string[];
  subject?: string;
  text?: string;
  html?: string;
  headers?: Record<string, string>;
  attachments?: MailAttachment[];
  /** For tests: a fixed date, Message-ID and boundary seed. */
  date?: Date;
  messageId?: string;
}

export interface ParsedMail {
  from: string;
  to: string[];
  cc: string[];
  subject: string;
  /** ISO 8601 when the Date header could be read, else the header as written. */
  date: string;
  messageId: string;
  text: string;
  html: string;
  /** Header names in lower case; a header that comes more than once has its values joined with ", ". */
  headers: Record<string, string>;
  attachments: Array<{ name: string; contentType: string; size: number }>;
  links: string[];
  /** The text or the HTML was longer than what is kept. */
  truncated?: true;
}

/** The most characters kept of a text or HTML part, and the most links. */
const MAX_PART_CHARS = 256 * 1024;
const MAX_LINKS = 200;
const MAX_DEPTH = 10;
/** The largest message a step reads from a server. */
export const MAX_MESSAGE_BYTES = 8 * 1024 * 1024;

const isAscii = (s: string) => /^[\x20-\x7e]*$/.test(s);

/** Refuse a value that would start a line of its own in the headers or in a command. */
export function refuseLineBreak(value: string, what: string): string {
  if (/[\r\n\0]/.test(value))
    throw new ApsError('ConfigurationError', `${what} has a line break in it, which is refused: a mail header is one line`, {
      why: 'A line break in a header value would add headers (or a body) of its own to the message: header injection.',
    });
  return value;
}

/** `Ada <ada@example.com>` or `ada@example.com`: the address alone. */
export function addressOf(entry: string): string {
  const angle = /<([^<>]*)>\s*$/.exec(entry);
  return (angle ? angle[1]! : entry).trim();
}

/** An address for MAIL FROM / RCPT TO: one word with an @, nothing a command could be broken with. */
export function envelopeAddress(entry: string, what: string): string {
  refuseLineBreak(entry, what);
  const a = addressOf(entry);
  if (!/^[^\s<>()"',;:\\@]+@[^\s<>()"',;:\\@]+$/.test(a))
    throw new ApsError('ConfigurationError', `${what} is not a mail address: "${entry.slice(0, 80)}" (write ada@example.com or Ada <ada@example.com>)`);
  return a;
}

/** "a@x, Bob <b@x>" as its entries (a comma inside quotes or angle brackets does not split). */
export function splitAddresses(text: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  let angle = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      cur += c;
      if (c === '\\' && i + 1 < text.length) cur += text[++i];
      else if (c === '"') quoted = false;
    } else if (c === '"') {
      quoted = true;
      cur += c;
    } else if (c === '<') {
      angle = true;
      cur += c;
    } else if (c === '>') {
      angle = false;
      cur += c;
    } else if ((c === ',' || c === ';') && !angle) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
    } else cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/* ------------------------------------------------------------------ building */

/** Text as RFC 2047 encoded words (UTF-8, base64), each at most 75 characters, never cutting a character in two. */
export function encodeWords(text: string): string {
  if (isAscii(text)) return text;
  const words: string[] = [];
  let chunk = '';
  for (const ch of text) {
    // 39 bytes are 52 base64 characters: with =?UTF-8?B? and ?= that is 64, which leaves room for the header's name
    if (Buffer.byteLength(chunk + ch, 'utf8') > 39) {
      words.push(chunk);
      chunk = '';
    }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, 'utf8').toString('base64')}?=`).join('\r\n ');
}

/** An address entry for a header: the name encoded when it needs it, the address as it is. */
function headerAddress(entry: string): string {
  const angle = /^(.*)<([^<>]*)>\s*$/.exec(entry);
  if (!angle) return entry.trim();
  const name = angle[1]!.trim().replace(/^"(.*)"$/, '$1');
  const addr = `<${angle[2]!.trim()}>`;
  if (!name) return addr;
  if (!isAscii(name)) return `${encodeWords(name)} ${addr}`;
  return /^[A-Za-z0-9 !#$%&'*+/=?^_`{|}~-]*$/.test(name) ? `${name} ${addr}` : `"${name.replace(/(["\\])/g, '\\$1')}" ${addr}`;
}

/** A long header line folded at its spaces (lines of at most 78 characters where a space allows it). */
function fold(line: string): string {
  if (line.length <= 78 || line.includes('\r\n')) return line;
  const out: string[] = [];
  let cur = '';
  for (const word of line.split(' ')) {
    if (cur && cur.length + 1 + word.length > 78) {
      out.push(cur);
      cur = word;
    } else cur = cur ? `${cur} ${word}` : word;
  }
  out.push(cur);
  return out.join('\r\n ');
}

const crlf = (s: string) => s.replace(/\r\n|\r|\n/g, '\r\n');

/** Quoted-printable (RFC 2045): lines of at most 76 characters, CRLF kept as the line break. */
export function encodeQuotedPrintable(text: string): string {
  const lines = crlf(text).split('\r\n');
  return lines
    .map((line) => {
      const bytes = Buffer.from(line, 'utf8');
      const out: string[] = [];
      let cur = '';
      for (let i = 0; i < bytes.length; i++) {
        const b = bytes[i]!;
        const last = i === bytes.length - 1;
        // a space or tab at the end of a line would be lost on the way: it is written as =20 / =09
        const plain = (b >= 33 && b <= 126 && b !== 61) || ((b === 32 || b === 9) && !last);
        const piece = plain ? String.fromCharCode(b) : `=${b.toString(16).toUpperCase().padStart(2, '0')}`;
        if (cur.length + piece.length > 75) {
          out.push(`${cur}=`);
          cur = '';
        }
        cur += piece;
      }
      out.push(cur);
      return out.join('\r\n');
    })
    .join('\r\n');
}

const base64Lines = (data: Buffer) => (data.toString('base64').match(/.{1,76}/g) ?? []).join('\r\n');

/** A text part: 7bit when it is plain ASCII in short lines, else quoted-printable. */
function textPart(type: 'plain' | 'html', text: string): string {
  const body = crlf(text);
  const simple = /^[\x09\x0a\x0d\x20-\x7e]*$/.test(body) && body.split('\r\n').every((l) => l.length <= 78);
  return `Content-Type: text/${type}; charset=utf-8\r\nContent-Transfer-Encoding: ${simple ? '7bit' : 'quoted-printable'}\r\n\r\n${simple ? body : encodeQuotedPrintable(body)}`;
}

function attachmentPart(a: MailAttachment, n: number): string {
  const name = refuseLineBreak(String(a.name ?? ''), `The name of attachment ${n}`);
  const type = refuseLineBreak(a.contentType ?? 'application/octet-stream', `The contentType of attachment ${n}`).trim();
  if (!/^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+(\s*;.*)?$/.test(type))
    throw new ApsError('ConfigurationError', `The contentType of attachment ${n} is a media type (text/csv, application/pdf), not "${type.slice(0, 60)}"`);
  const data = a.contentBase64 !== undefined ? Buffer.from(a.contentBase64, 'base64') : Buffer.from(a.content ?? '', 'utf8');
  const quoted = `"${name.replace(/[^\x20-\x7e]/g, '_').replace(/(["\\])/g, '\\$1')}"`;
  // a name that is not ASCII: as an encoded word for older readers, and by RFC 2231 for the others
  const fileName = isAscii(name)
    ? `filename=${quoted}`
    : `filename=${quoted};\r\n filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;
  const typeName = isAscii(name) ? quoted : `"${encodeWords(name).replace(/\r\n /g, ' ')}"`;
  return `Content-Type: ${type}; name=${typeName}\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment; ${fileName}\r\n\r\n${base64Lines(data)}`;
}

const multipart = (kind: string, boundary: string, parts: string[]) => ({
  type: `multipart/${kind}; boundary="${boundary}"`,
  body: `${parts.map((p) => `--${boundary}\r\n${p}\r\n`).join('')}--${boundary}--`,
});

/** Headers the message writes itself: a step's `headers:` cannot set them a second time. */
const OWN_HEADERS = ['from', 'to', 'cc', 'bcc', 'subject', 'date', 'message-id', 'mime-version', 'content-type', 'content-transfer-encoding'];

/** The message as the bytes that are sent (CRLF line endings, not yet dot-stuffed), and its Message-ID. */
export function buildMessage(m: MailToSend): { raw: Buffer; messageId: string } {
  const from = refuseLineBreak(m.from, 'from:');
  const fromAddress = envelopeAddress(from, 'from:');
  const to = m.to.map((a) => refuseLineBreak(a, 'to:'));
  const cc = (m.cc ?? []).map((a) => refuseLineBreak(a, 'cc:'));
  const subject = refuseLineBreak(m.subject ?? '', 'subject:');
  const domain = fromAddress.slice(fromAddress.lastIndexOf('@') + 1).replace(/[^A-Za-z0-9.-]/g, '') || 'localhost';
  const messageId = m.messageId ? refuseLineBreak(m.messageId, 'messageId:') : `<${randomBytes(12).toString('hex')}.${Date.now().toString(36)}@${domain}>`;
  const lines: string[] = [];
  lines.push(fold(`From: ${headerAddress(from)}`));
  if (to.length) lines.push(`To: ${to.map(headerAddress).join(',\r\n ')}`);
  if (cc.length) lines.push(`Cc: ${cc.map(headerAddress).join(',\r\n ')}`);
  lines.push(fold(`Subject: ${encodeWords(subject)}`));
  lines.push(`Date: ${(m.date ?? new Date()).toUTCString().replace(/GMT$/, '+0000')}`);
  lines.push(`Message-ID: ${messageId}`);
  for (const [name, value] of Object.entries(m.headers ?? {})) {
    if (!/^[!-9;-~]+$/.test(name)) throw new ApsError('ConfigurationError', `headers: "${name.slice(0, 40)}" is not a header name (letters, digits and dashes, no colon or space)`);
    if (OWN_HEADERS.includes(name.toLowerCase()))
      throw new ApsError('ConfigurationError', `headers: ${name} is written by the step itself: use the step's own key for it (from, to, cc, subject) or leave it out`);
    lines.push(fold(`${name}: ${encodeWords(refuseLineBreak(String(value), `The header ${name}`))}`));
  }
  lines.push('MIME-Version: 1.0');
  const boundary = () => `=_tp_${randomBytes(12).toString('hex')}`;
  let content: string;
  if (m.text !== undefined && m.html !== undefined) {
    const alt = multipart('alternative', boundary(), [textPart('plain', m.text), textPart('html', m.html)]);
    content = `Content-Type: ${alt.type}\r\n\r\n${alt.body}`;
  } else content = m.html !== undefined ? textPart('html', m.html) : textPart('plain', m.text ?? '');
  if (m.attachments?.length) {
    const mixed = multipart('mixed', boundary(), [content, ...m.attachments.map((a, i) => attachmentPart(a, i + 1))]);
    content = `Content-Type: ${mixed.type}\r\n\r\n${mixed.body}`;
  }
  return { raw: Buffer.from(`${lines.join('\r\n')}\r\n${content}\r\n`, 'utf8'), messageId };
}

/* ------------------------------------------------------------------ reading */

function decodeCharset(bytes: Buffer, charset: string | undefined): string {
  const name = (charset ?? 'utf-8').trim().toLowerCase();
  try {
    return new TextDecoder(name === 'us-ascii' || name === 'ascii' ? 'utf-8' : name).decode(bytes);
  } catch {
    // a charset this runtime does not know: the bytes as UTF-8, or one character per byte when they are not UTF-8
    const text = bytes.toString('utf8');
    return text.includes('\ufffd') ? bytes.toString('latin1') : text;
  }
}

/** Quoted-printable back to bytes (a soft line break `=` at the end of a line joins the lines). */
export function decodeQuotedPrintable(text: string): Buffer {
  const s = text.replace(/[ \t]+(\r?\n)/g, '$1').replace(/=\r?\n/g, '');
  const out: number[] = [];
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 61 && /^[0-9A-Fa-f]{2}$/.test(s.slice(i + 1, i + 3))) {
      out.push(parseInt(s.slice(i + 1, i + 3), 16));
      i += 2;
    } else out.push(c & 0xff);
  }
  return Buffer.from(out);
}

/** A header value with its RFC 2047 encoded words decoded (the space between two encoded words is not part of the text). */
export function decodeWords(value: string): string {
  return value
    .replace(/(=\?[^?\s]+\?[bBqQ]\?[^?\s]*\?=)\s+(?==\?[^?\s]+\?[bBqQ]\?[^?\s]*\?=)/g, '$1')
    .replace(/=\?([^?\s*]+)(?:\*[^?\s]*)?\?([bBqQ])\?([^?\s]*)\?=/g, (_all, charset: string, enc: string, data: string) =>
      decodeCharset(enc.toLowerCase() === 'b' ? Buffer.from(data, 'base64') : decodeQuotedPrintable(data.replace(/_/g, ' ')), charset),
    );
}

/** `text/plain; charset="utf-8"; name*=UTF-8''a%20b`: the value and its parameters (names in lower case). */
export function parseHeaderParams(value: string): { value: string; params: Record<string, string> } {
  // (maps, not objects: a parameter may be named constructor or __proto__)
  const params = new Map<string, string>();
  const parts = new Map<string, Array<{ n: number; text: string; encoded: boolean }>>();
  const semi = value.indexOf(';');
  const main = (semi < 0 ? value : value.slice(0, semi)).trim().toLowerCase();
  const re = /;\s*([^\s=;]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]*))/g;
  let m: RegExpExecArray | null;
  const rest = semi < 0 ? '' : value.slice(semi);
  while ((m = re.exec(rest))) {
    const key = m[1]!.toLowerCase();
    const text = m[2] !== undefined ? m[2].replace(/\\(.)/g, '$1') : (m[3] ?? '').trim();
    // RFC 2231: name*=charset'lang'percent-encoded, and name*0=, name*1= for a value in pieces
    const ext = /^([^*]+)(?:\*(\d+))?(\*)?$/.exec(key);
    if (ext && (ext[2] !== undefined || ext[3])) {
      const list = parts.get(ext[1]!) ?? [];
      list.push({ n: Number(ext[2] ?? 0), text, encoded: !!ext[3] });
      parts.set(ext[1]!, list);
    } else if (!params.has(key)) params.set(key, decodeWords(text));
  }
  for (const [key, list] of parts) {
    list.sort((a, b) => a.n - b.n);
    let charset: string | undefined;
    const bytes: Buffer[] = [];
    list.forEach((p, i) => {
      let text = p.text;
      if (p.encoded) {
        if (i === 0) {
          const q = /^([^']*)'[^']*'(.*)$/.exec(text);
          if (q) {
            charset = q[1] || undefined;
            text = q[2]!;
          }
        }
        bytes.push(
          Buffer.from(
            text.replace(/%([0-9A-Fa-f]{2})/g, (_x, h: string) => String.fromCharCode(parseInt(h, 16))),
            'latin1',
          ),
        );
      } else bytes.push(Buffer.from(text, 'utf8'));
    });
    params.set(key, decodeCharset(Buffer.concat(bytes), charset));
  }
  return { value: main, params: Object.fromEntries(params) };
}

interface Entity {
  /** Lower-case name and the value, unfolded, in the order of the message. */
  headers: Array<[string, string]>;
  body: Buffer;
}

/** The headers (unfolded) and the body of a message or of one part. */
function splitEntity(raw: Buffer): Entity {
  // the headers end at the first empty line; a part may have no headers at all (it starts with the empty line)
  let end = -1;
  let bodyAt = raw.length;
  if (raw[0] === 0x0a || (raw[0] === 0x0d && raw[1] === 0x0a)) {
    end = 0;
    bodyAt = raw[0] === 0x0a ? 1 : 2;
  } else {
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] !== 0x0a) continue;
      if (raw[i + 1] === 0x0a) {
        end = i;
        bodyAt = i + 2;
        break;
      }
      if (raw[i + 1] === 0x0d && raw[i + 2] === 0x0a) {
        end = i;
        bodyAt = i + 3;
        break;
      }
    }
  }
  const head = raw.subarray(0, end < 0 ? raw.length : end);
  // header bytes outside ASCII: UTF-8 when they are UTF-8, else one character per byte
  let text = head.toString('utf8');
  if (text.includes('\ufffd')) text = head.toString('latin1');
  const headers: Array<[string, string]> = [];
  for (const line of text.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon > 0) headers.push([line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim()]);
  }
  return { headers, body: raw.subarray(bodyAt) };
}

const headerOf = (e: Entity, name: string): string | undefined => e.headers.find(([k]) => k === name)?.[1];

function decodeBody(body: Buffer, encoding: string | undefined): Buffer {
  const enc = (encoding ?? '').trim().toLowerCase();
  if (enc === 'base64') return Buffer.from(body.toString('latin1').replace(/[^A-Za-z0-9+/=]/g, ''), 'base64');
  if (enc === 'quoted-printable') return decodeQuotedPrintable(body.toString('latin1'));
  return body;
}

/** The parts of a multipart body, between its boundary lines. */
function splitParts(body: Buffer, boundary: string): Buffer[] {
  const mark = Buffer.from(`--${boundary}`, 'latin1');
  const parts: Buffer[] = [];
  let start = -1;
  let at = 0;
  for (;;) {
    const i = body.indexOf(mark, at);
    if (i < 0) break;
    const atLineStart = i === 0 || body[i - 1] === 0x0a;
    const after = i + mark.length;
    const closing = body[after] === 0x2d && body[after + 1] === 0x2d;
    // the boundary is the whole line (spaces may follow it): "--abc" does not end a part at the line "--abcdef" of a multipart inside
    const next = body[after];
    const wholeLine = closing || after >= body.length || next === 0x0d || next === 0x0a || next === 0x20 || next === 0x09;
    if (!atLineStart || !wholeLine) {
      at = after;
      continue;
    }
    if (start >= 0) {
      // the line break before a boundary belongs to the boundary
      let end = i;
      if (body[end - 1] === 0x0a) end--;
      if (body[end - 1] === 0x0d) end--;
      parts.push(body.subarray(start, Math.max(start, end)));
    }
    if (closing) return parts;
    const nl = body.indexOf(0x0a, after);
    if (nl < 0) return parts;
    start = nl + 1;
    at = start;
  }
  // (no closing boundary: what follows the last one is the last part)
  if (start >= 0 && start < body.length) parts.push(body.subarray(start));
  return parts;
}

interface Collected {
  text?: string;
  html?: string;
  attachments: ParsedMail['attachments'];
}

function walk(e: Entity, into: Collected, depth: number): void {
  const type = parseHeaderParams(headerOf(e, 'content-type') ?? 'text/plain');
  const disposition = parseHeaderParams(headerOf(e, 'content-disposition') ?? '');
  const name = disposition.params.filename ?? type.params.name;
  if (type.value.startsWith('multipart/') && type.params.boundary && depth < MAX_DEPTH) {
    for (const part of splitParts(e.body, type.params.boundary)) walk(splitEntity(part), into, depth + 1);
    return;
  }
  const data = decodeBody(e.body, headerOf(e, 'content-transfer-encoding'));
  const attached = disposition.value === 'attachment' || (name !== undefined && disposition.value !== 'inline') || !type.value.startsWith('text/');
  if (!attached && type.value === 'text/plain' && into.text === undefined) into.text = decodeCharset(data, type.params.charset);
  else if (!attached && type.value === 'text/html' && into.html === undefined) into.html = decodeCharset(data, type.params.charset);
  else into.attachments.push({ name: name ?? '', contentType: type.value || 'application/octet-stream', size: data.length });
}

/** `&#x41;` / `&#65;` as its character; a number that is no character stays as it is written. */
const charOf = (all: string, code: number) => (Number.isInteger(code) && code >= 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : all);
const unescapeHtml = (s: string) =>
  s
    .replace(/&amp;/gi, '&')
    .replace(/&#x([0-9a-f]{1,8});/gi, (m, h: string) => charOf(m, parseInt(h, 16)))
    .replace(/&#(\d{1,8});/g, (m, d: string) => charOf(m, Number(d)))
    .replace(/&quot;/gi, '"')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');

/** The text of an HTML without its tags, in one pass (a `<` that no `>` follows is text). */
function withoutTags(html: string): string {
  let out = '';
  let at = 0;
  for (;;) {
    const open = html.indexOf('<', at);
    const close = open < 0 ? -1 : html.indexOf('>', open + 1);
    if (close < 0) return out + html.slice(at);
    out += `${html.slice(at, open)} `;
    at = close + 1;
  }
}

/** The punctuation a sentence puts after a link is not part of it. */
function withoutTrailingPunctuation(url: string): string {
  let end = url.length;
  while (end > 0 && '.,;:!?)]}>\'"'.includes(url[end - 1]!)) end--;
  return url.slice(0, end);
}

/** The longest address read as a link. */
const MAX_LINK_CHARS = 4096;

/**
 * The http(s) links of a text and of an HTML (href values first, then what is written out), each once, in order. Only
 * the first `MAX_PART_CHARS` of each are looked at, and every step is linear in their length: a message is not trusted.
 */
export function linksOf(fullText: string, fullHtml: string): string[] {
  const text = fullText.slice(0, MAX_PART_CHARS);
  const html = fullHtml.slice(0, MAX_PART_CHARS);
  const seen = new Set<string>();
  const add = (url: string) => {
    const u = withoutTrailingPunctuation(url);
    if (/^https?:\/\/[^/]/i.test(u) && seen.size < MAX_LINKS) seen.add(u);
  };
  const bare = /https?:\/\/[^\s<>"'`\\^{}|]+/gi;
  for (const m of text.match(bare) ?? []) add(m);
  // (bounded: an opening quote that nothing closes is not looked for to the end of the message, once for every href)
  const href = new RegExp(`\\bhref\\s{0,20}=\\s{0,20}(?:"([^"]{0,${MAX_LINK_CHARS}})"|'([^']{0,${MAX_LINK_CHARS}})'|([^\\s>]{1,${MAX_LINK_CHARS}}))`, 'gi');
  for (const m of html.matchAll(href)) add(unescapeHtml((m[1] ?? m[2] ?? m[3] ?? '').trim()));
  for (const m of withoutTags(html).match(bare) ?? []) add(unescapeHtml(m));
  return [...seen];
}

/** The headers of a message (or the whole message) as what a test reads. `headersOnly`: there is no body to look at. */
export function parseMessage(raw: Buffer, headersOnly = false): ParsedMail {
  const e = splitEntity(raw);
  // (a map, not an object: a header may be named constructor or __proto__)
  const byName = new Map<string, string>();
  for (const [k, v] of e.headers) {
    const value = decodeWords(v);
    const before = byName.get(k);
    byName.set(k, before !== undefined ? `${before}, ${value}` : value);
  }
  // the addresses are split as they are written, then decoded: a comma inside an encoded name does not split it
  const addresses = (name: string) =>
    splitAddresses(
      e.headers
        .filter(([k]) => k === name)
        .map(([, v]) => v)
        .join(', '),
    ).map(decodeWords);
  const into: Collected = { attachments: [] };
  if (!headersOnly) walk(e, into, 0);
  const truncated = (into.text ?? '').length > MAX_PART_CHARS || (into.html ?? '').length > MAX_PART_CHARS;
  const text = (into.text ?? '').slice(0, MAX_PART_CHARS);
  const html = (into.html ?? '').slice(0, MAX_PART_CHARS);
  const links = linksOf(text, html);
  const dateText = byName.get('date') ?? '';
  const date = dateText ? new Date(dateText.replace(/\s*\([^)]*\)\s*$/, '')) : undefined;
  return {
    from: byName.get('from') ?? '',
    to: addresses('to'),
    cc: addresses('cc'),
    subject: byName.get('subject') ?? '',
    date: date && !isNaN(date.getTime()) ? date.toISOString() : dateText,
    messageId: byName.get('message-id') ?? '',
    text,
    html,
    headers: Object.fromEntries(byName),
    attachments: into.attachments,
    links,
    ...(truncated ? { truncated: true as const } : {}),
  };
}

/** A sign-in that would send the password in the clear to a server outside this computer's network. `tls` is the scheme with TLS from the start. */
export const clearPasswordError = (server: string, tls: string): ApsError =>
  new ApsError('ConfigurationError', `${server} offers no TLS, so the password would be readable on the way: it was not sent`, {
    suggestions: [`Use ${tls} when the server speaks TLS from the start.`, 'allowClearPassword: true on the step sends it all the same (a test server only).'],
  });
