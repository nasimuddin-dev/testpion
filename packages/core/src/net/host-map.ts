import { isIP } from 'node:net';
import type { LookupAddress } from 'node:dns';
import { ApsError } from '../errors.js';

/**
 * "Send requests for this name to that address": what curl's --resolve and a line in the hosts file do, without touching
 * the machine. The request keeps its URL, its Host header and its TLS server name (so the certificate is still checked for
 * the name); only the address that is connected to changes. For a deployment that is not in DNS yet, one node behind a load
 * balancer, or staging under production's name.
 */

export interface HostMapEntry {
  /** A host name, or `*.example.com` for every name under it. Lower case. */
  host: string;
  /** An IPv4 or IPv6 address, or another host name (resolved as usual). */
  to: string;
}

const NAME = /^(\*\.)?[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?(\.[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?)*$/;

/**
 * Read a host map: entries separated by commas, semicolons or line ends, each `name=address` (also `name address`, and
 * curl's `name:port:address`, whose port is not used: the address is for every port). `#` starts a comment. Throws with
 * the entry that cannot be read.
 */
export function parseHostMap(text: string | string[] | undefined): HostMapEntry[] {
  const parts = (Array.isArray(text) ? text : [text ?? ''])
    .flatMap((t) => String(t).split(/[\n,;]/))
    .map((p) => p.replace(/#.*$/, '').trim())
    .filter(Boolean);
  const out = new Map<string, string>();
  for (const p of parts) {
    let host = '';
    let to = '';
    const curl = /^([^\s=:]+):\d+:(.+)$/.exec(p);
    const eq = /^([^\s=]+)\s*(?:=|\s)\s*(\S+)$/.exec(p);
    if (curl) [host, to] = [curl[1]!, curl[2]!];
    else if (eq) [host, to] = [eq[1]!, eq[2]!];
    host = host.toLowerCase().replace(/\.$/, '');
    to = to.replace(/^\[|\]$/g, '').toLowerCase();
    if (!host || !to || !NAME.test(host) || isIP(host) || !(isIP(to) || NAME.test(to)) || to.startsWith('*'))
      throw new ApsError('ValidationError', `"${p.slice(0, 80)}" is not a host address: write name=address, for example api.example.com=10.0.0.5 or *.shop.example=staging.internal`);
    out.set(host, to);
  }
  if (out.size > 200) throw new ApsError('ValidationError', 'At most 200 host addresses');
  return [...out].map(([host, to]) => ({ host, to }));
}

/** Where a name is sent under a map: the entry of the name itself, else the longest `*.suffix` it falls under. */
export function mappedHost(entries: HostMapEntry[], hostname: string): string | undefined {
  if (!entries.length) return undefined;
  const h = hostname.toLowerCase().replace(/\.$/, '');
  let best: HostMapEntry | undefined;
  for (const e of entries) {
    if (e.host === h) return e.to;
    if (e.host.startsWith('*.') && h.endsWith(e.host.slice(1)) && (!best || e.host.length > best.host.length)) best = e;
  }
  return best?.to;
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;
type Lookup = (hostname: string, options: object, callback: LookupCallback) => void;

/**
 * A socket `lookup` that answers mapped names itself and leaves the rest to `next`. A name mapped to another name is
 * resolved by `next`; an address goes through `check` first (the network policy: a map must not reach what the policy
 * refuses).
 */
export function mappedLookup(entries: HostMapEntry[], next: Lookup, check?: (hostname: string, address: string) => NodeJS.ErrnoException | undefined): Lookup {
  if (!entries.length) return next;
  return (hostname, options, callback) => {
    const to = mappedHost(entries, hostname);
    if (!to) return next(hostname, options, callback);
    const family = isIP(to);
    if (!family) return next(to, options, callback);
    const refused = check?.(hostname, to);
    if (refused) return process.nextTick(callback, refused, to, family);
    const all = (options as { all?: boolean }).all;
    process.nextTick(callback, null, all ? [{ address: to, family }] : to, family);
  };
}
