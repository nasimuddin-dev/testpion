import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ApsError } from '../../errors.js';

/** A callback URL the app can listen on: http on localhost / 127.0.0.1 / [::1], with an explicit port. */
export function loopbackRedirect(uri: string): { hosts: string[]; port: number; path: string } {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    throw new ApsError('ConfigurationError', `Callback URL "${uri}" is not a URL`);
  }
  const host = u.hostname === 'localhost' ? '127.0.0.1' : u.hostname === '[::1]' ? '::1' : u.hostname;
  if (u.protocol !== 'http:' || !['127.0.0.1', '::1'].includes(host) || !u.port)
    throw new ApsError('ConfigurationError', 'The callback URL must be http://localhost:<port>/… or http://127.0.0.1:<port>/… (TestPion listens there for the redirect)', {
      suggestions: ['Register a loopback callback such as http://localhost:8080/callback with the provider.'],
    });
  return { hosts: u.hostname === 'localhost' ? ['127.0.0.1', '::1'] : [host], port: Number(u.port), path: u.pathname || '/' };
}

export interface OAuthCallback {
  /** The address the provider sends the browser back to. */
  redirectUri: string;
  /** What the browser brought back: its `state` is the one given, and it holds a `code`. */
  params: Promise<URLSearchParams>;
  close(): void;
}

/**
 * Listens on this computer for the browser coming back from an OAuth sign-in, once (5 minutes at most). `redirectUri` is a callback
 * registered with the provider (a loopback address with its port); without one a free port is taken.
 */
export async function listenForOAuthCallback(o: { state: string; redirectUri?: string; port?: number; signal?: AbortSignal }): Promise<OAuthCallback> {
  const fixed = o.redirectUri?.trim() ? loopbackRedirect(o.redirectUri.trim()) : undefined;
  const servers: Server[] = [];
  let settle: { resolve(p: URLSearchParams): void; reject(e: Error): void };
  const params = new Promise<URLSearchParams>((resolve, reject) => (settle = { resolve, reject }));
  params.catch(() => undefined); // (closed before anyone waits for it)
  const onAbort = () => finish(() => settle.reject(new ApsError('CancelledError', 'The sign-in was cancelled')));
  let settled = false;
  const finish = (fn: () => void) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    o.signal?.removeEventListener('abort', onAbort);
    // close keep-alive connections too: a browser reusing one would reach this finished listener next time
    for (const x of servers) x.close(), x.closeAllConnections();
    fn();
  };
  const timer = setTimeout(() => finish(() => settle.reject(new ApsError('TimeoutError', 'Timed out waiting for the OAuth redirect'))), 5 * 60_000);
  const handler = (req: IncomingMessage, res: ServerResponse) => {
    // (`//` is an address any page or program can ask this port for, and no URL: an error here would end the whole process)
    let u: URL | undefined;
    try {
      u = new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      u = undefined;
    }
    // only the callback path counts (a browser may also ask for /favicon.ico)
    if (u?.pathname !== (fixed?.path ?? '/callback')) {
      res.writeHead(404, { connection: 'close' }).end();
      return;
    }
    const code = u.searchParams.get('code');
    const err = u.searchParams.get('error');
    const complete = !!code && !err && u.searchParams.get('state') === o.state;
    res.writeHead(200, { 'content-type': 'text/html', connection: 'close' });
    res.end(`<html><body style="font-family:sans-serif"><h3>${complete ? 'Authorization complete' : 'Authorization failed'}</h3><p>You can close this window and return to TestPion.</p></body></html>`);
    finish(() => {
      if (err || !code) return settle.reject(new ApsError('AuthenticationError', `Authorization failed: ${err ?? 'no code returned'}`));
      if (u.searchParams.get('state') !== o.state) return settle.reject(new ApsError('AuthenticationError', 'OAuth state mismatch'));
      settle.resolve(u.searchParams);
    });
  };
  const listen = (host: string, port: number) =>
    new Promise<number>((ok, fail) => {
      const srv = createServer(handler);
      srv.once('error', fail);
      srv.listen(port, host, () => {
        servers.push(srv);
        ok((srv.address() as AddressInfo).port);
      });
    });
  const [first, ...more] = fixed?.hosts ?? ['127.0.0.1'];
  let port: number;
  try {
    port = await listen(first!, fixed?.port ?? o.port ?? 0);
  } catch (e) {
    finish(() => undefined);
    const x = e as NodeJS.ErrnoException;
    throw new ApsError('ConfigurationError', x.code === 'EADDRINUSE' ? `Port ${fixed?.port ?? o.port} of the callback URL is in use` : `Couldn't listen for the OAuth callback: ${x.message}`, {
      suggestions: ['Close the program using that port, or use another callback URL (it must also be registered with the provider).'],
    });
  }
  // "localhost" may resolve to ::1 in the browser: listen there too when the machine has IPv6
  for (const h of more) await listen(h, port).catch(() => undefined);
  if (o.signal?.aborted) onAbort();
  else o.signal?.addEventListener('abort', onAbort, { once: true });
  return { redirectUri: fixed ? o.redirectUri!.trim() : `http://127.0.0.1:${port}/callback`, params, close: () => finish(() => settle.reject(new ApsError('CancelledError', 'The sign-in was cancelled'))) };
}

/** Whether a text is an http(s) address. */
export function webAddress(url: string): boolean {
  try {
    return /^https?:$/.test(new URL(url.trim()).protocol);
  } catch {
    return false;
  }
}
