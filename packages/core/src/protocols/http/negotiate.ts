/**
 * Kerberos sign-in (the `Negotiate` scheme, RFC 4559) as the person who is signed in: a domain account on Windows, or the
 * ticket of `kinit` on macOS and Linux. No user name or password is asked for or kept; the system makes a one-time ticket
 * for the server (HTTP/<host>).
 *
 * The system is asked through its own `curl`, which has Kerberos on Windows 10 and later, on macOS and in most Linux
 * packages: curl sends a request for that host to a listener on this computer, and the header it carries is used for the
 * real request. Nothing leaves the computer but the question to the domain's own ticket server.
 *
 * The ticket is always for the host the request goes to, never for one a request names: a workspace of somebody else cannot
 * have a ticket for one server made and sent to another.
 */
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { isIP, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { execFileChecked } from '../../net/process.js';
import { ApsError } from '../../errors.js';
import { getNetworkPolicy } from '../../net/policy.js';

const TIMEOUT_MS = 20_000;

/** The system's curl by its place, so that a program of that name in a project folder is not started. */
function systemCurl(): string {
  if (process.platform === 'win32') return join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'curl.exe');
  return ['/usr/bin/curl', '/bin/curl', '/usr/local/bin/curl', '/opt/homebrew/bin/curl'].find((p) => existsSync(p)) ?? '/usr/bin/curl';
}

const failed = (host: string, why: string, suggestions: string[]) => new ApsError('AuthenticationError', `No Kerberos ticket for ${host}`, { why, suggestions });

/** `Negotiate <ticket>` for a server; every request needs its own (a server refuses a ticket it has seen). `curl`: the program (tests). */
export async function negotiateAuthorization(url: URL, o: { signal?: AbortSignal; curl?: { file: string; args?: string[] } } = {}): Promise<string> {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  // the ticket would be that of the account the server runs under, not of the person who asked
  if (getNetworkPolicy().allowLocalFiles === false) throw failed(host, 'Kerberos signs in as the person at this computer, so it is not available on a shared server.', ['Use the desktop app or the command line.']);
  if (isIP(host)) throw failed(host, 'Kerberos tickets are for a host name, and this is an address.', ['Write the name of the server in the URL.']);
  const program = o.curl ?? { file: systemCurl() };
  let header: string | undefined;
  const server = createServer((req, res) => {
    header ??= req.headers.authorization;
    res.writeHead(204, { connection: 'close' }).end();
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address() as AddressInfo;
    const said = await new Promise<string>((resolve, reject) =>
      execFileChecked(
        'Kerberos ticket (curl)',
        program.file,
        // -q: no settings file; --connect-to: whatever the host is, the request goes to the listener above
        [...(program.args ?? []), '-q', '-sS', '-v', '--negotiate', '-u', ':', '--noproxy', '*', '--max-time', String(TIMEOUT_MS / 1000), '--connect-to', `::127.0.0.1:${port}`, `http://${url.hostname}/`],
        { windowsHide: true, timeout: TIMEOUT_MS + 2000, signal: o.signal, maxBuffer: 1024 * 1024 },
        (e, _out, err) => {
          if (e && (e as { code?: unknown }).code === 'ENOENT') reject(failed(host, `Kerberos needs the system's curl, and ${program.file} is not there.`, ['Install curl with the package manager of your system.']));
          else if (o.signal?.aborted) reject(o.signal.reason instanceof Error ? o.signal.reason : new Error('Cancelled'));
          else resolve(err); // (what curl says about a missing ticket is on its error output, and is no error to it)
        },
      ),
    );
    const token = /^Negotiate\s+([A-Za-z0-9+/=]+)$/i.exec(header ?? '')?.[1];
    if (!token) {
      const line = said.split(/\r?\n/).find((l) => /InitializeSecurityContext|gss_|SPNEGO|does not support|doesn't support/i.test(l));
      const why = line ? line.replace(/^[*\s]+|^curl:\s*(\(\d+\)\s*)?/g, '').trim() : 'The system gave no ticket.';
      throw failed(host, why, process.platform === 'win32' ? ['Sign in to Windows with a domain account (klist shows the tickets).', 'If the server also takes NTLM, choose NTLM with a user name and password.'] : ['Get a ticket first: kinit user@REALM (klist shows it).']);
    }
    // Windows falls back to NTLM inside Negotiate: that takes three messages on one connection, which is what the NTLM auth does
    if (Buffer.from(token, 'base64').includes('NTLMSSP')) throw failed(host, 'The system offered NTLM instead: the server has no Kerberos name (HTTP/' + host + ') in the domain, or this computer is not in it.', ['Use the full name of the server (server.example.com).', 'Or choose NTLM with a user name and password.']);
    return `Negotiate ${token}`;
  } finally {
    server.closeAllConnections();
    server.close();
  }
}
