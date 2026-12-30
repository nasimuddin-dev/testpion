import { connect as netConnect, isIP, type LookupFunction, type Socket } from 'node:net';
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import type { buildConnector } from 'undici';
import { ApsError } from '../errors.js';

/**
 * Connections through a SOCKS proxy, with the schemes of curl:
 * - `socks5h://` (also `socks://`) SOCKS 5, the proxy resolves the name; `socks5://` this computer resolves it;
 * - `socks4a://` SOCKS 4, the proxy resolves the name; `socks4://` this computer does (IPv4 only).
 * A user name and password are SOCKS 5's own (RFC 1929); SOCKS 4 has a user name only.
 */
export interface SocksProxy {
  version: 4 | 5;
  /** The proxy resolves the host name. */
  remoteDns: boolean;
  host: string;
  port: number;
  username?: string;
  password?: string;
}

const SCHEMES: Record<string, Pick<SocksProxy, 'version' | 'remoteDns'>> = {
  'socks:': { version: 5, remoteDns: true },
  'socks5h:': { version: 5, remoteDns: true },
  'socks5:': { version: 5, remoteDns: false },
  'socks4a:': { version: 4, remoteDns: true },
  'socks4:': { version: 4, remoteDns: false },
};
const CONNECT_TIMEOUT_MS = 10_000;

export const isSocksUrl = (url: string | undefined): boolean => /^socks(4a?|5h?)?:/i.test(url?.trim() ?? '');

export function parseSocks(url: string): SocksProxy | undefined {
  const u = new URL(url.trim());
  const kind = SCHEMES[u.protocol];
  if (!kind) return undefined;
  return {
    ...kind,
    host: u.hostname.replace(/^\[|\]$/g, ''),
    port: Number(u.port) || 1080,
    ...(u.username ? { username: decodeURIComponent(u.username), password: decodeURIComponent(u.password) } : {}),
  };
}

const REPLIES5 = ['', 'it failed', 'its rules do not allow the connection', 'the network cannot be reached', 'the host cannot be reached', 'the host refused the connection', 'the connection timed out', 'it does not support this command', 'it does not support this kind of address'];
const REPLIES4: Record<number, string> = { 91: 'the request was rejected or failed', 92: 'it could not reach identd on this computer', 93: 'the user name was not accepted' };

type Read = (n: number) => Promise<Buffer>;

/**
 * Reads exact numbers of bytes; what comes after them stays in the socket for the protocol that follows. One listener for the
 * whole handshake: adding a `readable` listener while part of an answer is there reports that part again, and so for ever.
 */
function reader(socket: Socket, who: string): { read: Read; done(): void } {
  let wake: (() => void) | undefined;
  let failed: Error | undefined;
  const more = () => wake?.();
  const fail = (e: Error) => {
    failed = e;
    more();
  };
  socket.on('readable', more).on('end', more).on('close', more).on('error', fail);
  return {
    async read(n) {
      for (;;) {
        if (failed) throw failed;
        // (asking an ended socket for more than it holds gives what is left)
        const got = socket.read(n) as Buffer | null;
        if (got?.length === n) return got;
        if (got || socket.readableEnded || socket.destroyed) throw new Error(`${who} closed the connection before it answered (is it a SOCKS proxy?)`);
        await new Promise<void>((resolve) => (wake = resolve));
      }
    },
    done: () => void socket.off('readable', more).off('end', more).off('close', more).off('error', fail),
  };
}

const ipv4 = (ip: string) => Buffer.from(ip.split('.').map(Number));
function ipv6(ip: string): Buffer {
  // the URL parser writes every IPv6 address in one form (hex groups, at most one "::")
  const [head = '', tail] = new URL(`http://[${ip.split('%')[0]}]`).hostname.slice(1, -1).split('::');
  const a = head ? head.split(':') : [];
  const b = tail ? tail.split(':') : [];
  const groups = [...a, ...Array<string>(tail === undefined ? 0 : 8 - a.length - b.length).fill('0'), ...b];
  const out = Buffer.alloc(16);
  groups.forEach((g, i) => out.writeUInt16BE(parseInt(g, 16), i * 2));
  return out;
}

const short = (text: string, what: string): Buffer => {
  const b = Buffer.from(text, 'utf8');
  if (b.length > 255) throw new Error(`The ${what} is too long for a SOCKS proxy (at most 255 bytes)`);
  return Buffer.concat([Buffer.from([b.length]), b]);
};

async function handshake5(socket: Socket, read: Read, p: SocksProxy, host: string, port: number, who: string): Promise<void> {
  socket.write(Buffer.from(p.username ? [5, 2, 0, 2] : [5, 1, 0]));
  const [version, method] = await read(2);
  if (version !== 5) throw new Error(`${who} does not answer as a SOCKS 5 proxy`);
  if (method === 2 && p.username) {
    socket.write(Buffer.concat([Buffer.from([1]), short(p.username, 'proxy user name'), short(p.password ?? '', 'proxy password')]));
    if ((await read(2))[1] !== 0) throw new Error(`${who} did not accept the user name and password`);
  } else if (method !== 0) throw new Error(p.username ? `${who} accepts neither the user name and password nor a connection without them` : `${who} asks for a user name and password`);
  const v = isIP(host);
  const address = v === 4 ? Buffer.concat([Buffer.from([1]), ipv4(host)]) : v === 6 ? Buffer.concat([Buffer.from([4]), ipv6(host)]) : Buffer.concat([Buffer.from([3]), short(host, 'host name')]);
  socket.write(Buffer.concat([Buffer.from([5, 1, 0]), address, Buffer.from([port >> 8, port & 255])]));
  const [, reply, , type] = await read(4);
  if (reply !== 0) throw new Error(`${who} could not connect to ${host}:${port}: ${REPLIES5[reply!] ?? `error ${reply}`}`);
  // the address it connected from: read past it
  await read((type === 1 ? 4 : type === 4 ? 16 : (await read(1))[0]!) + 2);
}

async function handshake4(socket: Socket, read: Read, p: SocksProxy, host: string, port: number, who: string): Promise<void> {
  const v = isIP(host);
  if (v === 6) throw new Error(`${who} is a SOCKS 4 proxy, which cannot connect to an IPv6 address (${host})`);
  const zero = Buffer.from([0]);
  socket.write(Buffer.concat([Buffer.from([4, 1, port >> 8, port & 255]), v ? ipv4(host) : Buffer.from([0, 0, 0, 1]), Buffer.from(p.username ?? '', 'utf8'), zero, ...(v ? [] : [Buffer.from(host, 'utf8'), zero])]));
  const reply = (await read(8))[1]!;
  if (reply !== 90) throw new Error(`${who} could not connect to ${host}:${port}: ${REPLIES4[reply] ?? `error ${reply}`}`);
}

export interface SocksOptions {
  /** Resolves the proxy's name, and the target's when this computer does that (the network policy's lookup). */
  lookup?: LookupFunction;
  localAddress?: string;
  timeoutMs?: number;
}

/** A connection to host:port through the proxy: a plain socket, ready for the protocol (TLS included) that follows. */
export async function connectSocks(p: SocksProxy, host: string, port: number, o: SocksOptions = {}): Promise<Socket> {
  const who = `The SOCKS proxy ${p.host}:${p.port}`;
  const lookup = o.lookup ?? (dnsLookup as unknown as LookupFunction);
  let target = host.replace(/^\[|\]$/g, '');
  if (!p.remoteDns && !isIP(target)) {
    target = await new Promise<string>((resolve, reject) =>
      lookup(target, { all: true, ...(p.version === 4 ? { family: 4 } : {}) }, (e, list) => {
        const first = Array.isArray(list) ? (list as LookupAddress[])[0]?.address : (list as string | undefined);
        if (e || !first) reject(e ?? new Error(`No address found for ${host}`));
        else resolve(first);
      }),
    );
  }
  const socket = netConnect({ host: p.host, port: p.port, lookup, ...(o.localAddress ? { localAddress: o.localAddress } : {}), keepAlive: true, noDelay: true });
  const ms = o.timeoutMs ?? CONNECT_TIMEOUT_MS;
  // one timer for connecting and the handshake
  const timer = setTimeout(() => socket.destroy(Object.assign(new Error(`${who} did not answer within ${ms} ms`), { code: 'ETIMEDOUT' })), ms);
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', (e: NodeJS.ErrnoException) => reject(e.code === 'ETIMEDOUT' ? e : new Error(`${who} could not be reached (${e.code ?? e.message})`)));
    });
    const { read, done } = reader(socket, who);
    await (p.version === 5 ? handshake5 : handshake4)(socket, read, p, target, port, who);
    done();
    return socket;
  } catch (e) {
    socket.on('error', () => undefined);
    socket.destroy();
    const slow = (e as NodeJS.ErrnoException).code === 'ETIMEDOUT';
    throw new ApsError(slow ? 'TimeoutError' : 'NetworkError', (e as Error).message, { why: 'The connection goes through a SOCKS proxy, and the proxy did not open it.', suggestions: ['Check the proxy in Settings ▸ Proxy, or in the Settings tab of the request.'] });
  } finally {
    clearTimeout(timer);
  }
}

/** undici's `connect` for a pool behind a SOCKS proxy: the tunnel, then its own connector for TLS (session cache, ALPN). */
export function socksConnector(make: typeof buildConnector, p: SocksProxy, tls: Record<string, unknown>, allowH2?: boolean): buildConnector.connector {
  const { lookup, ...rest } = tls as { lookup?: LookupFunction };
  const secure = make({ ...rest, ...(allowH2 === undefined ? {} : { allowH2 }) } as buildConnector.BuildOptions);
  return (opts, callback) => {
    const port = Number(opts.port) || (opts.protocol === 'https:' ? 443 : 80);
    connectSocks(p, opts.hostname, port, { lookup, localAddress: opts.localAddress ?? undefined }).then(
      (socket) => (opts.protocol === 'https:' ? secure({ ...opts, httpSocket: socket }, callback) : callback(null, socket)),
      (e: Error) => callback(e, null),
    );
  };
}
