/**
 * The local address connections leave from. A load test can give its virtual users a list of this computer's addresses
 * (IP aliases on one card, or several cards): user 1 sends from the first, user 2 from the second, and round again, so a
 * server, a load balancer or a rate limit that looks at the client address sees several clients.
 *
 * The address travels with the user's async calls, so everything a user does (the requests of a sequence, every HTTP
 * step of a flow, a TCP step) leaves from its address without each caller passing it on.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { ApsError } from '../errors.js';

const current = new AsyncLocalStorage<string>();

/** The address this call's connections must leave from, if one was chosen. */
export const currentSourceAddress = (): string | undefined => current.getStore();

/** Run `fn` with its connections leaving from `address` (undefined: as usual). */
export const withSourceAddress = <T>(address: string | undefined, fn: () => T): T => (address ? current.run(address, fn) : fn());

/** The addresses of this computer's network cards (IPv6 link-local ones aside: they need a zone). */
export function localAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(networkInterfaces())) for (const a of list ?? []) if (!(a.family === 'IPv6' && a.address.toLowerCase().startsWith('fe80'))) out.push(a.address);
  return out;
}

/** The most addresses a test takes: each has connection pools of its own. */
export const MAX_SOURCE_ADDRESSES = 32;

/** "10.0.0.5, 10.0.0.6" or a list, as addresses. */
export function parseSourceAddresses(input: string | string[] | undefined): string[] {
  const parts = (Array.isArray(input) ? input : String(input ?? '').split(/[\s,;]+/)).flatMap((s) => String(s).split(/[\s,;]+/));
  return [...new Set(parts.map((s) => s.trim()).filter(Boolean))];
}

/** The list as it will be used; an address that is not one of this computer's is refused with the ones it has. */
export function checkSourceAddresses(input: string | string[] | undefined, mine: string[] = localAddresses()): string[] {
  const list = parseSourceAddresses(input);
  if (list.length > MAX_SOURCE_ADDRESSES) throw new ApsError('ValidationError', `A load test takes at most ${MAX_SOURCE_ADDRESSES} source addresses, not ${list.length}`);
  const own = new Set(mine.map((a) => a.toLowerCase()));
  for (const a of list) {
    if (!isIP(a)) throw new ApsError('ValidationError', `A source address is an IP address of this computer, not "${a}"`);
    // every 127.x.x.x is this computer
    if (!own.has(a.toLowerCase()) && !/^127\./.test(a))
      throw new ApsError('ValidationError', `${a} is not an address of this computer, so nothing can be sent from it`, {
        why: 'Each virtual user binds its connections to one of the addresses; the operating system only allows its own.',
        suggestions: [`This computer has: ${[...new Set(mine)].filter((x) => !/^(127\.|::1$)/.test(x)).join(', ') || 'no address beside loopback'}. Add IP aliases to a network card to have more.`],
      });
  }
  return list;
}
