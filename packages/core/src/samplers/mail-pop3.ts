/**
 * POP3 for the mail step (RFC 1939): sign in with USER and PASS (after STLS when the step asks for it), then list the
 * messages, read one (RETR) or delete one (DELE), and QUIT. A deletion happens at QUIT: that is when the server does it.
 */
import { ApsError } from '../errors.js';
import type { MailConn } from './mail.js';
import { clearPasswordError, MAX_MESSAGE_BYTES, parseMessage, refuseLineBreak, type ParsedMail } from './mail-message.js';

export type Pop3Body = { count: number; messages: Array<{ number: number; size: number }> } | (ParsedMail & { number: number }) | { deleted: number };

/** The first line of an answer: +OK with its words, else the step is refused with the server's. */
async function status(conn: MailConn, doing: string): Promise<string> {
  const line = (await conn.readLine()).toString('utf8');
  if (/^\+OK\b/i.test(line) || line === '+OK') return line.slice(3).trim();
  if (/^-ERR\b/i.test(line) || line.startsWith('-ERR')) throw conn.refused(`${doing}: ${line}`);
  throw new ApsError('ProtocolError', `${conn.name} did not answer like a mail server (POP3): ${line.slice(0, 120)}`);
}

async function command(conn: MailConn, line: string, doing: string): Promise<string> {
  conn.write(`${line}\r\n`);
  return status(conn, doing);
}

/** The lines after +OK up to the lone dot; a line that begins with two dots has one taken away. */
async function lines(conn: MailConn): Promise<Buffer[]> {
  const out: Buffer[] = [];
  let size = 0;
  for (;;) {
    const line = await conn.readLine();
    if (line.length === 1 && line[0] === 0x2e) return out;
    const real = line[0] === 0x2e ? line.subarray(1) : line;
    size += real.length + 2;
    if (size > MAX_MESSAGE_BYTES) throw new ApsError('ValidationError', `The message is larger than ${MAX_MESSAGE_BYTES} bytes: the step does not read it`);
    out.push(real);
  }
}

export async function pop3Run(conn: MailConn, o: { user?: string; password?: string; startTls: boolean; clearPassword: boolean; list?: true; fetch?: number | 'last'; delete?: number }): Promise<Pop3Body> {
  if (o.user !== undefined) refuseLineBreak(o.user, 'The user');
  if (o.password !== undefined) refuseLineBreak(o.password, 'The password');
  await status(conn, 'The server did not welcome the connection');
  const quit = () => command(conn, 'QUIT', 'QUIT').then(() => undefined);
  try {
    if (o.startTls && !conn.secure) {
      await command(conn, 'STLS', 'The server refused STLS (startTls: true asks for TLS before the password is sent)');
      await conn.startTls();
    } else if (o.user && !conn.secure && !o.clearPassword) {
      // the password would travel in the clear: TLS when the server has it, else the step stops here
      if (!(await command(conn, 'STLS', 'STLS').then(() => true, () => false))) throw clearPasswordError(conn.name, 'pop3s://');
      await conn.startTls();
    }
    if (o.user) {
      await command(conn, `USER ${o.user}`, 'The server refused the user');
      await command(conn, `PASS ${o.password ?? ''}`, 'The server refused the user and password');
    }
    let body: Pop3Body;
    if (o.list) {
      await command(conn, 'LIST', 'The server refused LIST');
      const messages = (await lines(conn)).map((l) => /^(\d+)\s+(\d+)/.exec(l.toString('latin1'))).flatMap((m) => (m ? [{ number: Number(m[1]), size: Number(m[2]) }] : []));
      body = { count: messages.length, messages };
    } else if (o.fetch !== undefined) {
      let number = o.fetch;
      if (number === 'last') {
        // STAT says how many there are; the last one has the highest number that is still there
        const stat = /^(\d+)/.exec(await command(conn, 'STAT', 'The server refused STAT'));
        if (!stat || Number(stat[1]) === 0) throw conn.refused('The mailbox is empty: there is no last message');
        await command(conn, 'LIST', 'The server refused LIST');
        const numbers = (await lines(conn)).map((l) => Number(/^(\d+)/.exec(l.toString('latin1'))?.[1] ?? 0));
        number = Math.max(...numbers, 0) || Number(stat[1]);
      }
      await command(conn, `RETR ${number}`, `The server refused to give message ${number}`);
      const raw = Buffer.concat((await lines(conn)).flatMap((l) => [l, Buffer.from('\r\n')]));
      body = { number, ...parseMessage(raw) };
    } else {
      await command(conn, `DELE ${o.delete}`, `The server refused to delete message ${o.delete}`);
      body = { deleted: o.delete! };
    }
    // (the server deletes at QUIT: a refusal here means the deletion did not happen)
    if (o.delete !== undefined) await command(conn, 'QUIT', 'The server did not carry out the deletion');
    else await quit().catch(() => undefined);
    return body;
  } catch (e) {
    await quit().catch(() => undefined);
    throw e;
  }
}
