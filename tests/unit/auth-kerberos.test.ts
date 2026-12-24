import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { executeHttp, getNetworkPolicy, setNetworkPolicy } from '../../packages/core/src/index.js';
import { negotiateAuthorization } from '../../packages/core/src/protocols/http/negotiate.js';
import { tempDir } from '../helpers.js';

/**
 * A stand-in for the system's curl (a real ticket needs a domain): it asks the address of --connect-to for the URL, as curl
 * does, with a new "ticket" for the host each time. MODE: ticket, none (what Windows says without a domain), ntlm.
 */
const FAKE = `
const a = process.argv.slice(2);
const [, , ip, port] = a[a.indexOf('--connect-to') + 1].split(':');
const url = new URL(a.at(-1));
const mode = process.env.TP_FAKE_KERBEROS || 'ticket';
if (!a.includes('--negotiate') || a[0] !== '-q') process.exit(9);
if (mode === 'none') process.stderr.write('* InitializeSecurityContext failed: SEC_E_NO_CREDENTIALS (0x8009030e) - No credentials are available in the security package\\n');
const text = mode === 'ntlm' ? 'NTLMSSP\\0' : 'ticket for HTTP/' + url.hostname + ' ' + process.hrtime.bigint();
const headers = { host: url.host, ...(mode === 'none' ? {} : { authorization: 'Negotiate ' + Buffer.from(text).toString('base64') }) };
require('node:http').get({ host: ip, port, path: '/', headers }, (r) => r.resume().on('end', () => process.exit(0)));
`;

const temp = tempDir('tp-krb-');
const file = join(temp.dir, 'curl.cjs');
const curl = { file: process.execPath, args: [file] };
let server: Server;
let other: Server;
const seen: Array<{ at: string; url: string; auth?: string }> = [];
const port = (s: Server) => (s.address() as AddressInfo).port;
beforeAll(async () => {
  writeFileSync(file, FAKE);
  const make = (at: string) =>
    createServer((q, r) => {
      const auth = q.headers.authorization;
      seen.push({ at, url: q.url!, auth });
      if (q.url === '/same') return void r.writeHead(302, { location: '/end' }).end();
      if (q.url === '/away') return void r.writeHead(302, { location: `http://localhost:${port(other)}/end` }).end();
      r.writeHead(auth ? 200 : 401).end(auth ?? '');
    });
  server = make('own');
  other = make('other');
  for (const s of [server, other]) await new Promise<void>((ok) => s.listen(0, 'localhost', ok));
});
afterAll(() => {
  server.close();
  other.close();
  delete process.env.TP_FAKE_KERBEROS;
  temp.cleanup();
});
const send = (path: string, more: Record<string, unknown> = {}) => executeHttp({ method: 'GET', url: `http://localhost:${port(server)}${path}`, auth: { type: 'kerberos' }, ...more } as never, { kerberosCurl: curl });
const ticket = (h?: string) => (h ? Buffer.from(h.replace('Negotiate ', ''), 'base64').toString() : undefined);

describe('Kerberos (Negotiate)', () => {
  it('signs a request in with a ticket for its host, and a redirect on the same server with a new one', async () => {
    seen.length = 0;
    const r = await send('/same');
    expect(r.response.status).toBe(200);
    expect(seen.map((s) => s.url)).toEqual(['/same', '/end']);
    expect(ticket(seen[0]!.auth)).toMatch(/^ticket for HTTP\/localhost \d+$/);
    expect(seen[1]!.auth).toBeDefined();
    expect(seen[1]!.auth).not.toBe(seen[0]!.auth);
  });

  it('gives no ticket to another server a redirect names', async () => {
    seen.length = 0;
    const r = await send('/away');
    expect(r.response.status).toBe(401);
    expect(seen).toMatchObject([{ at: 'own' }, { at: 'other', auth: undefined }]);
  });

  it('says why there is no ticket: nobody signed in to a domain, only NTLM on offer, an address, no curl, a shared server', async () => {
    const why = (u: string, c = curl) =>
      negotiateAuthorization(new URL(u), { curl: c }).then(
        () => 'a ticket',
        (e: Error & { why?: string; kind?: string }) => `${e.kind}: ${e.message}: ${e.why}`,
      );
    process.env.TP_FAKE_KERBEROS = 'none';
    expect(await why('http://intranet.example.test/x')).toMatch(/^AuthenticationError: No Kerberos ticket for intranet\.example\.test: InitializeSecurityContext failed: SEC_E_NO_CREDENTIALS/);
    process.env.TP_FAKE_KERBEROS = 'ntlm';
    expect(await why('http://intranet.example.test/')).toMatch(/offered NTLM instead/);
    process.env.TP_FAKE_KERBEROS = 'ticket';
    expect(await why('http://10.0.0.5/')).toMatch(/this is an address/);
    expect(await why('http://[::1]:8080/')).toMatch(/this is an address/);
    expect(await why('http://intranet.example.test/', { file: join(temp.dir, 'no-such-curl'), args: [] })).toMatch(/needs the system's curl/);
    const before = getNetworkPolicy();
    try {
      setNetworkPolicy({ allowLocalFiles: false });
      expect(await why('http://intranet.example.test/')).toMatch(/not available on a shared server/);
    } finally {
      setNetworkPolicy({ ...before, allowLocalFiles: before.allowLocalFiles });
    }
    expect(await why('http://intranet.example.test/')).toBe('a ticket');
  });

  it('stops when the request is cancelled', async () => {
    const c = new AbortController();
    c.abort();
    await expect(negotiateAuthorization(new URL('http://intranet.example.test/'), { curl, signal: c.signal })).rejects.toThrow();
  });
});
