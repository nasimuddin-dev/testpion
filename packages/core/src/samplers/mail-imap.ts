/**
 * IMAP for the mail step (RFC 3501): LOGIN, open a mailbox (EXAMINE, which cannot change it; SELECT when the step says
 * write: true), then search, read a message, wait for one, delete one or mark one as seen, and LOGOUT.
 *
 * Messages are named by their UID, which stays the same while the mailbox lives. Reading never marks a message as seen
 * (BODY.PEEK). Text the step puts into a command goes as a quoted string, or as a literal ({n} and then the bytes)
 * when it has a line break, a character outside ASCII or is long: it cannot end the command or begin another one.
 */
import { ApsError } from '../errors.js';
import type { MailConn } from './mail.js';
import { clearPasswordError, MAX_MESSAGE_BYTES, parseMessage, type ParsedMail } from './mail-message.js';

export interface ImapCriteria {
  subject?: string;
  from?: string;
  to?: string;
  text?: string;
  since?: Date;
  unseen?: boolean;
}

export interface ImapSummary {
  uid: number;
  size: number;
  seen: boolean;
  flags: string[];
  from: string;
  to: string[];
  cc: string[];
  subject: string;
  date: string;
  messageId: string;
  headers: Record<string, string>;
}

export type ImapBody =
  | { count: number; messages: ImapSummary[] }
  | (ParsedMail & { uid: number; seen: boolean; flags: string[] })
  /** `expungedAll`: the server has no UID EXPUNGE, so every message that was marked as deleted went with this one. */
  | { deleted: number; expungedAll?: true }
  | { seen: number };

/** One answer of the server: its text, with the literals it carries as bytes in between. */
type Parts = Array<string | Buffer>;
export type ImapValue = string | Buffer | null | ImapValue[];
/** Text of the step in a command: sent quoted or as a literal. */
type Arg = string | { text: string };

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const POLL_MS = 1000;

/** The most bytes of answers kept for one command (the answers before the tagged one). */
const MAX_ANSWER_BYTES = 2 * MAX_MESSAGE_BYTES;
const sizeOf = (parts: Parts) => parts.reduce((n, p) => n + p.length, 0);

/**
 * A line, and after every `{n}` at its end the n bytes and the line that goes on after them. Only data (`* 12 FETCH …`)
 * carries such bytes: in a tagged answer, a `+` and a status (`* OK`, `* NO`, `* BAD`, `* BYE`) the line is words for a
 * person, and a `{5}` at its end is part of them.
 */
async function readResponse(conn: MailConn): Promise<Parts> {
  const parts: Parts = [];
  let size = 0;
  let data = false;
  for (;;) {
    const line = (await conn.readLine()).toString('utf8');
    if (!parts.length) data = line.startsWith('* ') && !/^\* (OK|NO|BAD|BYE|PREAUTH)\b/i.test(line);
    const m = data ? /\{(\d+)\+?\}$/.exec(line) : null;
    if (!m) {
      parts.push(line);
      return parts;
    }
    const n = Number(m[1]);
    size += n;
    if (size > MAX_MESSAGE_BYTES) throw new ApsError('ValidationError', `The message is larger than ${MAX_MESSAGE_BYTES} bytes: the step does not read it`);
    parts.push(line.slice(0, m.index));
    parts.push(await conn.readBytes(n));
  }
}

/** An answer as its values: atoms and quoted strings as text, literals as bytes, NIL as null, ( … ) as a list. */
export function imapValues(parts: Parts): ImapValue[] {
  const stack: ImapValue[][] = [[]];
  const top = () => stack[stack.length - 1]!;
  for (const part of parts) {
    if (Buffer.isBuffer(part)) {
      top().push(part);
      continue;
    }
    let i = 0;
    while (i < part.length) {
      const c = part[i]!;
      if (c === ' ') i++;
      else if (c === '(') {
        const list: ImapValue[] = [];
        top().push(list);
        stack.push(list);
        i++;
      } else if (c === ')') {
        if (stack.length > 1) stack.pop();
        i++;
      } else if (c === '"') {
        let text = '';
        for (i++; i < part.length && part[i] !== '"'; i++) {
          if (part[i] === '\\' && i + 1 < part.length) i++;
          text += part[i];
        }
        i++;
        top().push(text);
      } else {
        // an atom; BODY[HEADER.FIELDS (FROM TO)] is one, spaces and brackets and all
        let depth = 0;
        let j = i;
        for (; j < part.length; j++) {
          const d = part[j]!;
          if (d === '[') depth++;
          else if (d === ']') depth = Math.max(0, depth - 1);
          else if (depth === 0 && (d === ' ' || d === '(' || d === ')')) break;
        }
        const atom = part.slice(i, j);
        top().push(atom.toUpperCase() === 'NIL' ? null : atom);
        i = j;
      }
    }
  }
  return stack[0]!;
}

/** `* 12 FETCH (UID 5 FLAGS (\Seen) BODY[] {n}…)`: the items by name (upper case), or nothing when it is not a FETCH. */
function fetchItems(parts: Parts): Map<string, ImapValue> | undefined {
  if (typeof parts[0] !== 'string' || !/^\* \d+ FETCH\b/i.test(parts[0])) return undefined;
  const list = imapValues(parts)[3];
  if (!Array.isArray(list)) return undefined;
  const out = new Map<string, ImapValue>();
  for (let i = 0; i + 1 < list.length; i += 2) if (typeof list[i] === 'string') out.set((list[i] as string).toUpperCase(), list[i + 1]!);
  return out;
}

const bytesOf = (v: ImapValue | undefined): Buffer => (Buffer.isBuffer(v) ? v : typeof v === 'string' ? Buffer.from(v, 'utf8') : Buffer.alloc(0));
const flagsOf = (v: ImapValue | undefined): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const seenIn = (flags: string[]) => flags.some((f) => f.toLowerCase() === '\\seen');

/** Text that is safe between double quotes; anything else goes as a literal. */
const quotable = (s: string) => s.length <= 200 && /^[\x20-\x7e]*$/.test(s);
const quoted = (s: string) => `"${s.replace(/(["\\])/g, '\\$1')}"`;

/** The date of a SEARCH: 5-Dec-2026. */
export const imapDate = (d: Date) => `${d.getUTCDate()}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()}`;

/** The SEARCH that finds what the step describes (the step's texts as arguments to quote; `ALL` when it names nothing). */
export function searchCommand(c: ImapCriteria): Arg[] {
  const texts = [c.subject, c.from, c.to, c.text].filter((x): x is string => x !== undefined && x !== '');
  const args: Arg[] = ['UID SEARCH'];
  // a text outside ASCII is sent as UTF-8, and the server is told so
  if (texts.some((t) => /[^\x00-\x7f]/.test(t))) args.push('CHARSET UTF-8');
  const before = args.length;
  if (c.unseen) args.push('UNSEEN');
  if (c.since) args.push(`SINCE ${imapDate(c.since)}`);
  for (const [key, value] of [
    ['SUBJECT', c.subject],
    ['FROM', c.from],
    ['TO', c.to],
    ['TEXT', c.text],
  ] as const)
    if (value !== undefined && value !== '') args.push(key, { text: value });
  if (args.length === before) args.push('ALL');
  return args;
}

const describe = (c: ImapCriteria) =>
  [
    c.subject ? `subject "${c.subject}"` : '',
    c.from ? `from "${c.from}"` : '',
    c.to ? `to "${c.to}"` : '',
    c.text ? `text "${c.text}"` : '',
    c.unseen ? 'unseen' : '',
    c.since ? `since ${imapDate(c.since)}` : '',
  ]
    .filter(Boolean)
    .join(', ') || 'any';

class Imap {
  private n = 0;
  constructor(private conn: MailConn) {}

  /** Send a command and read to its tagged answer. NO and BAD refuse the step with the server's words. */
  async run(args: Arg[], doing: string): Promise<{ untagged: Parts[]; text: string }> {
    const tag = `A${++this.n}`;
    const untagged: Parts[] = [];
    let kept = 0;
    /** An answer before the tagged one is kept, up to a limit: a server that never ends the command does not fill the memory. */
    const keep = (parts: Parts) => {
      kept += sizeOf(parts) + 64;
      if (kept > MAX_ANSWER_BYTES) throw new ApsError('ProtocolError', `${this.conn.name} sent more than ${MAX_ANSWER_BYTES} bytes of answers to one command`);
      untagged.push(parts);
    };
    const tagged = (parts: Parts): string | undefined => {
      const first = parts[0] as string;
      if (!first.startsWith(`${tag} `)) return undefined;
      const m = /^(OK|NO|BAD)\b\s*(.*)$/i.exec(first.slice(tag.length + 1));
      if (!m) throw new ApsError('ProtocolError', `${this.conn.name} did not answer like a mail server (IMAP): ${first.slice(0, 120)}`);
      if (m[1]!.toUpperCase() !== 'OK') throw this.conn.refused(`${doing}: ${m[1]!.toUpperCase()} ${m[2]}`);
      return m[2]!;
    };
    let line = tag;
    for (const a of args) {
      if (typeof a === 'string') line += ` ${a}`;
      else if (quotable(a.text)) line += ` ${quoted(a.text)}`;
      else {
        // a literal: the length, then the bytes once the server says go on
        const bytes = Buffer.from(a.text, 'utf8');
        this.conn.write(`${line} {${bytes.length}}\r\n`);
        for (;;) {
          const parts = await readResponse(this.conn);
          if ((parts[0] as string).startsWith('+')) break;
          const done = tagged(parts);
          if (done !== undefined) throw this.conn.refused(`${doing}: the server ended the command early: ${done}`);
          keep(parts);
        }
        this.conn.write(bytes);
        line = '';
      }
    }
    this.conn.write(`${line}\r\n`);
    for (;;) {
      const parts = await readResponse(this.conn);
      const done = tagged(parts);
      if (done !== undefined) return { untagged, text: done };
      keep(parts);
    }
  }
}

const uidsOf = (untagged: Parts[]): number[] => {
  const out = new Set<number>();
  for (const p of untagged) {
    const m = typeof p[0] === 'string' ? /^\* SEARCH\b(.*)$/i.exec(p[0]) : null;
    if (m) for (const n of m[1]!.trim().split(/\s+/)) if (/^\d+$/.test(n)) out.add(Number(n));
  }
  return [...out].sort((a, b) => a - b);
};

export async function imapRun(
  conn: MailConn,
  o: {
    user?: string;
    password?: string;
    startTls: boolean;
    clearPassword: boolean;
    mailbox: string;
    write: boolean;
    signal: AbortSignal;
    search?: ImapCriteria;
    limit?: number;
    fetch?: number | 'last';
    waitFor?: ImapCriteria;
    waitMs?: number;
    delete?: number;
    markSeen?: number;
  },
): Promise<ImapBody> {
  const hello = (await readResponse(conn))[0] as string;
  const greeting = /^\* (OK|PREAUTH|BYE)\b\s*(.*)$/i.exec(hello);
  if (!greeting) throw new ApsError('ProtocolError', `${conn.name} did not answer like a mail server (IMAP): ${hello.slice(0, 120)}`);
  if (greeting[1]!.toUpperCase() === 'BYE') throw conn.refused(`The server did not welcome the connection: BYE ${greeting[2]}`);
  const imap = new Imap(conn);
  const logout = () =>
    imap
      .run(['LOGOUT'], 'LOGOUT')
      .then(() => undefined)
      .catch(() => undefined);

  /** A whole message by a FETCH that names one message. */
  const message = async (command: string, missing: string): Promise<ParsedMail & { uid: number; seen: boolean; flags: string[] }> => {
    const r = await imap.run([`${command} (UID FLAGS BODY.PEEK[])`], 'The server refused to give the message');
    const items = r.untagged.map(fetchItems).find((x) => x?.has('BODY[]'));
    if (!items) throw conn.refused(missing);
    const flags = flagsOf(items.get('FLAGS'));
    return { uid: Number(items.get('UID') ?? 0), seen: seenIn(flags), flags, ...parseMessage(bytesOf(items.get('BODY[]'))) };
  };
  const search = async (c: ImapCriteria) => uidsOf((await imap.run(searchCommand(c), 'The server refused the search')).untagged);
  /** Set a flag on one message; the server shows the message's flags when it is there. */
  const store = async (uid: number, flag: string) => {
    const r = await imap.run([`UID STORE ${uid} +FLAGS (${flag})`], `The server refused to change message ${uid}`);
    if (!r.untagged.some((p) => fetchItems(p))) throw conn.refused(`There is no message with uid ${uid} in ${o.mailbox}`);
  };

  try {
    if (o.startTls && !conn.secure) {
      await imap.run(['STARTTLS'], 'The server refused STARTTLS (startTls: true asks for TLS before the password is sent)');
      await conn.startTls();
    } else if (o.user && greeting[1]!.toUpperCase() !== 'PREAUTH' && !conn.secure && !o.clearPassword) {
      // the password would travel in the clear: TLS when the server has it, else the step stops here
      if (!(await imap.run(['STARTTLS'], 'STARTTLS').then(() => true, () => false))) throw clearPasswordError(conn.name, 'imaps://');
      await conn.startTls();
    }
    if (o.user && greeting[1]!.toUpperCase() !== 'PREAUTH') await imap.run(['LOGIN', { text: o.user }, { text: o.password ?? '' }], 'The server refused the user and password');
    const opened = await imap.run([o.write ? 'SELECT' : 'EXAMINE', { text: o.mailbox }], `The server refused to open the mailbox ${o.mailbox}`);
    let exists = 0;
    for (const p of opened.untagged) {
      const m = typeof p[0] === 'string' ? /^\* (\d+) EXISTS\b/i.exec(p[0]) : null;
      if (m) exists = Number(m[1]);
    }

    let body: ImapBody;
    if (o.search) {
      const uids = await search(o.search);
      // the newest first: a mailbox gives its messages rising UIDs
      const wanted = uids.slice(-(o.limit ?? 10)).reverse();
      const messages: ImapSummary[] = [];
      if (wanted.length) {
        const r = await imap.run([`UID FETCH ${wanted.join(',')} (UID FLAGS RFC822.SIZE BODY.PEEK[HEADER])`], 'The server refused to give the messages');
        for (const p of r.untagged) {
          const items = fetchItems(p);
          if (!items?.has('UID')) continue;
          const head = parseMessage(bytesOf(items.get('BODY[HEADER]')), true);
          const flags = flagsOf(items.get('FLAGS'));
          messages.push({
            uid: Number(items.get('UID')),
            size: Number(items.get('RFC822.SIZE') ?? 0),
            seen: seenIn(flags),
            flags,
            from: head.from,
            to: head.to,
            cc: head.cc,
            subject: head.subject,
            date: head.date,
            messageId: head.messageId,
            headers: head.headers,
          });
        }
        messages.sort((a, b) => b.uid - a.uid);
      }
      body = { count: uids.length, messages };
    } else if (o.fetch !== undefined) {
      if (o.fetch === 'last') {
        if (!exists) throw conn.refused(`${o.mailbox} is empty: there is no last message`);
        body = await message(`FETCH ${exists}`, `${o.mailbox} gave no last message`);
      } else body = await message(`UID FETCH ${o.fetch}`, `There is no message with uid ${o.fetch} in ${o.mailbox}`);
    } else if (o.waitFor) {
      const waitMs = o.waitMs ?? 30_000;
      const until = performance.now() + waitMs;
      let looks = 0;
      for (;;) {
        // (NOOP lets the server say what came since the last look)
        if (looks++) await imap.run(['NOOP'], 'The server refused NOOP');
        const uids = await search(o.waitFor);
        if (uids.length) {
          const uid = uids[uids.length - 1]!;
          body = await message(`UID FETCH ${uid}`, `There is no message with uid ${uid} in ${o.mailbox}`);
          break;
        }
        const left = until - performance.now();
        if (left <= 0)
          throw new ApsError('TimeoutError', `No message (${describe(o.waitFor)}) came to ${o.mailbox} within ${waitMs} ms`, {
            suggestions: ['Check that the mail was sent to this mailbox, and what it is known by (subject, from, to, text).', 'Give it longer: waitFor.timeoutMs, and a step timeoutMs above it.'],
          });
        await new Promise<void>((ok) => {
          const done = () => {
            clearTimeout(timer);
            o.signal.removeEventListener('abort', done);
            ok();
          };
          const timer = setTimeout(done, Math.min(POLL_MS, left));
          o.signal.addEventListener('abort', done, { once: true });
        });
        if (o.signal.aborted) throw new ApsError('CancelledError', 'Cancelled');
      }
    } else if (o.delete !== undefined) {
      // UID EXPUNGE takes away this message only; a server without it (no UIDPLUS) takes away every message marked as deleted
      const caps = (await imap.run(['CAPABILITY'], 'The server refused CAPABILITY')).untagged.map((p) => String(p[0])).join(' ');
      const one = /\bUIDPLUS\b/i.test(caps);
      await store(o.delete, '\\Deleted');
      await imap.run([one ? `UID EXPUNGE ${o.delete}` : 'EXPUNGE'], `The server refused to delete message ${o.delete}`);
      body = { deleted: o.delete, ...(one ? {} : { expungedAll: true as const }) };
    } else {
      await store(o.markSeen!, '\\Seen');
      body = { seen: o.markSeen! };
    }
    await logout();
    return body;
  } catch (e) {
    await logout();
    throw e;
  }
}
