/**
 * SMTP for the mail step (RFC 5321): greet, switch to TLS when the server offers it, sign in with AUTH PLAIN or LOGIN,
 * name the sender and every recipient, send the message, say goodbye.
 *
 * A recipient the server refuses is noted with the server's code and words and the others still get the message. When
 * every recipient is refused, or the server says no anywhere else, the step fails with what the server said.
 */
import { ApsError } from '../errors.js';
import type { MailConn } from './mail.js';
import { buildMessage, clearPasswordError, envelopeAddress, refuseLineBreak, type MailToSend } from './mail-message.js';

export interface SmtpReply {
  code: number;
  /** The lines of the answer without the code. */
  lines: string[];
  text: string;
}

export interface SmtpSendBody {
  accepted: string[];
  rejected: Array<{ address: string; code: number; message: string }>;
  /** The server's answer to the message itself. */
  response: string;
  messageId: string;
}

/** The longest answer read (a line of SMTP has at most 512 characters; an answer has a handful of lines). */
const MAX_REPLY_CHARS = 64 * 1024;

/** One answer: lines `250-…` and a last line `250 …`. */
async function reply(conn: MailConn): Promise<SmtpReply> {
  const lines: string[] = [];
  let size = 0;
  for (;;) {
    const line = (await conn.readLine()).toString('utf8');
    size += line.length;
    if (size > MAX_REPLY_CHARS) throw new ApsError('ProtocolError', `${conn.name} sent an answer of more than ${MAX_REPLY_CHARS} characters`);
    const m = /^(\d{3})([ -]?)(.*)$/.exec(line);
    if (!m) throw new ApsError('ProtocolError', `${conn.name} did not answer like a mail server (SMTP): ${line.slice(0, 120)}`);
    lines.push(m[3]!);
    if (m[2] !== '-') return { code: Number(m[1]), lines, text: `${m[1]} ${lines.join(' ')}`.trim() };
    if (lines.length > 500) throw new ApsError('ProtocolError', `${conn.name} sent an answer that does not end`);
  }
}

async function command(conn: MailConn, line: string): Promise<SmtpReply> {
  conn.write(`${line}\r\n`);
  return reply(conn);
}

/** The answer when it is a yes (2xx, 3xx), else the step is refused with it. */
function expect(conn: MailConn, r: SmtpReply, doing: string): SmtpReply {
  if (r.code >= 400 || r.code < 200) throw conn.refused(`${doing}: ${r.text}`, r.code);
  return r;
}

/** What EHLO lists: the keyword in upper case and what follows it. */
function extensions(r: SmtpReply): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of r.lines.slice(1)) {
    const m = /^([A-Za-z0-9-]+)(?:[ =](.*))?$/.exec(line.trim());
    if (m) out.set(m[1]!.toUpperCase(), (m[2] ?? '').trim());
  }
  return out;
}

/** A line that begins with a dot gets a second one, so the lone dot that ends the message cannot come early. */
export function dotStuff(message: Buffer): Buffer {
  const text = message
    .toString('latin1')
    .replace(/\r\n|\r|\n/g, '\r\n')
    .replace(/^\./gm, '..');
  return Buffer.from(text.endsWith('\r\n') ? text : `${text}\r\n`, 'latin1');
}

/**
 * The message and the addresses are checked and built here, before there is a connection; what comes back sends them
 * on one.
 */
export function smtpSend(o: {
  message: MailToSend;
  user?: string;
  password?: string;
  requireTls: boolean;
  /** The password may travel without TLS. */
  clearPassword: boolean;
  clientName?: string;
}): (conn: MailConn) => Promise<{ body: SmtpSendBody; recipients: number; auth: string; bytes: number }> {
  const from = envelopeAddress(o.message.from, 'from:');
  const recipients = [...new Set([...o.message.to, ...(o.message.cc ?? []), ...(o.message.bcc ?? [])].map((a) => envelopeAddress(a, 'A recipient')))];
  const built = buildMessage(o.message);
  const clientName = refuseLineBreak(o.clientName ?? '[127.0.0.1]', 'clientName:').trim();
  if (!/^[A-Za-z0-9.[\]:-]+$/.test(clientName)) throw new ApsError('ConfigurationError', `clientName: is a host name or an address in brackets ([127.0.0.1]), not "${clientName.slice(0, 60)}"`);
  if (o.user !== undefined) refuseLineBreak(o.user, 'The user');
  const data = dotStuff(built.raw);
  return (conn) => talk(conn, { ...o, from, recipients, clientName, data, messageId: built.messageId });
}

async function talk(
  conn: MailConn,
  o: { user?: string; password?: string; requireTls: boolean; clearPassword: boolean; from: string; recipients: string[]; clientName: string; data: Buffer; messageId: string },
): Promise<{ body: SmtpSendBody; recipients: number; auth: string; bytes: number }> {
  const { from, recipients, clientName, data } = o;
  expect(conn, await reply(conn), 'The server did not welcome the connection');
  const hello = async () => {
    const r = await command(conn, `EHLO ${clientName}`);
    if (r.code < 400) return extensions(r);
    // a server from before EHLO
    expect(conn, await command(conn, `HELO ${clientName}`), 'The server refused the greeting');
    return new Map<string, string>();
  };
  let ext = await hello();
  if (!conn.secure && ext.has('STARTTLS')) {
    expect(conn, await command(conn, 'STARTTLS'), 'The server refused STARTTLS');
    await conn.startTls();
    ext = await hello();
  }
  if (o.requireTls && !conn.secure) {
    await command(conn, 'QUIT').catch(() => undefined);
    throw conn.refused('The server does not offer STARTTLS, and requireTls: true does not go on without TLS (use smtps:// when the server speaks TLS from the start)');
  }

  let auth = 'none';
  if (o.user) {
    if (!conn.secure && !o.clearPassword) {
      await command(conn, 'QUIT').catch(() => undefined);
      throw clearPasswordError(conn.name, 'smtps://');
    }
    const offered = (ext.get('AUTH') ?? '').toUpperCase().split(/\s+/).filter(Boolean);
    const password = o.password ?? '';
    if (offered.includes('PLAIN')) {
      expect(conn, await command(conn, `AUTH PLAIN ${Buffer.from(`\0${o.user}\0${password}`, 'utf8').toString('base64')}`), 'The server refused the user and password');
      auth = 'PLAIN';
    } else if (offered.includes('LOGIN')) {
      expect(conn, await command(conn, 'AUTH LOGIN'), 'The server refused AUTH LOGIN');
      expect(conn, await command(conn, Buffer.from(o.user, 'utf8').toString('base64')), 'The server refused the user');
      expect(conn, await command(conn, Buffer.from(password, 'utf8').toString('base64')), 'The server refused the user and password');
      auth = 'LOGIN';
    } else {
      await command(conn, 'QUIT').catch(() => undefined);
      throw conn.refused(
        `The server offers no way to sign in that the step speaks (AUTH PLAIN or LOGIN): it offers ${offered.length ? offered.join(', ') : 'none'}${conn.secure ? '' : ' on a connection without TLS'}. Leave the user out of the url to send without signing in`,
      );
    }
  }

  // an address outside ASCII needs a server that takes one
  const utf8 = [from, ...recipients].some((a) => /[^\x20-\x7e]/.test(a));
  if (utf8 && !ext.has('SMTPUTF8')) throw new ApsError('ConfigurationError', 'An address has letters outside ASCII and the server does not take those (no SMTPUTF8)');
  expect(conn, await command(conn, `MAIL FROM:<${from}>${utf8 ? ' SMTPUTF8' : ''}`), `The server refused the sender ${from}`);
  const accepted: string[] = [];
  const rejected: SmtpSendBody['rejected'] = [];
  for (const address of recipients) {
    const r = await command(conn, `RCPT TO:<${address}>`);
    if (r.code >= 200 && r.code < 300) accepted.push(address);
    else rejected.push({ address, code: r.code, message: r.lines.join(' ') });
  }
  if (!accepted.length) {
    await command(conn, 'QUIT').catch(() => undefined);
    throw conn.refused(`The server refused every recipient: ${rejected.map((r) => `${r.address} (${r.code} ${r.message})`).join('; ')}`, rejected[0]?.code);
  }
  expect(conn, await command(conn, 'DATA'), 'The server refused the message');
  conn.write(data);
  const done = expect(conn, await command(conn, '.'), 'The server refused the message');
  await command(conn, 'QUIT').catch(() => undefined);
  return { body: { accepted, rejected, response: done.text, messageId: o.messageId }, recipients: recipients.length, auth, bytes: data.length };
}
