/**
 * The `Server-Timing` header (W3C): where the server itself says its time went (`db;dur=53.2;desc="Users query"`,
 * `cache;desc=HIT`). It divides the wait for the first byte, which from the outside is one number.
 */

import { splitOutsideQuotes as split, unquote } from './header-parts.js';

export interface ServerTiming {
  name: string;
  /** Milliseconds; absent when the entry only says something (`cache;desc=HIT`). */
  durationMs?: number;
  description?: string;
}

const MAX_ENTRIES = 100;

/** The entries of every Server-Timing header of a response, in order (at most 100); none when it has no such header. */
export function serverTimingOf(headers: Iterable<[string, string]>): ServerTiming[] {
  const out: ServerTiming[] = [];
  for (const [k, v] of headers) {
    if (k.toLowerCase() !== 'server-timing') continue;
    for (const entry of split(v.slice(0, 32_768), ',')) {
      const [name, ...params] = split(entry, ';').map((s) => s.trim());
      if (!name || out.length >= MAX_ENTRIES) continue;
      const t: ServerTiming = { name: name.slice(0, 200) };
      for (const p of params) {
        const eq = p.indexOf('=');
        const key = (eq < 0 ? p : p.slice(0, eq)).trim().toLowerCase();
        const value = eq < 0 ? '' : unquote(p.slice(eq + 1).trim());
        // the first of a repeated parameter counts, as the specification says
        if (key === 'dur' && t.durationMs === undefined && value !== '' && Number.isFinite(Number(value)) && Number(value) >= 0) t.durationMs = Number(value);
        if (key === 'desc' && t.description === undefined && value) t.description = value.slice(0, 500);
      }
      out.push(t);
    }
  }
  return out;
}

/** One line: "db 53.2 ms (Users query) · cache: HIT". */
export const serverTimingText = (list: ServerTiming[]): string =>
  list.map((t) => (t.durationMs !== undefined ? `${t.name} ${Math.round(t.durationMs * 100) / 100} ms${t.description ? ` (${t.description})` : ''}` : t.description ? `${t.name}: ${t.description}` : t.name)).join(' · ');
