import { isIP } from 'node:net';
import { currentNet } from './proxy.js';

const PRIVATE_V4 = [/^127\./, /^10\./, /^192\.168\./, /^172\.(1[6-9]|2\d|3[01])\./, /^169\.254\./, /^0\.0\.0\.0$/];

/**
 * Whether a host is this computer or its private network (what load tests and fuzzing may reach without being asked, and
 * where a password may travel without TLS). A name that the host addresses of Settings send elsewhere is judged by where it goes.
 */
export function isLocalHost(host: string): boolean {
  const named = host.replace(/^\[|\]$/g, '').toLowerCase();
  const h = currentNet().mappedHost(named) ?? named;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.test') || h.endsWith('.local') || h === '::1') return true;
  if (isIP(h) === 4) return PRIVATE_V4.some((r) => r.test(h));
  if (isIP(h) === 6) return h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80');
  return false;
}
