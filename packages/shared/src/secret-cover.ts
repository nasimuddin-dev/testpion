/**
 * "Hide secrets": where a text on the screen shows a secret, so the app can cover it (for a shared screen).
 *
 * Three signs: the value of a secret variable, a value with the shape of a secret (secrets.ts), and a value whose name
 * says it is one (`Authorization: …`, `"password": "…"`).
 *
 * The values of secret variables never go to the window. It gets a fingerprint of each: the length and a keyed hash of
 * 52 bits with a key of this session, checked against every piece of that length in a text. A fingerprint cannot be
 * turned back into a value of a dozen random characters; for a very short value it says about as much as the value,
 * so it is never written to a file or a log.
 */
import { findSecretValues, isSecretKey, isSecretReference, secretKeyFields } from './secrets.js';

/** The key of a session's fingerprints: an odd 32-bit multiplier for the quick test and two bases for the hash. */
export interface CoverKey {
  quick: number;
  a: number;
  b: number;
}

/** The fingerprints of the secret values, and the field names that hold secrets. */
export interface SecretPrints {
  key: CoverKey;
  /** [length, quick test (16 bits), hash (two halves of 26 bits)] of each value. */
  prints: Array<[number, number, number, number]>;
  fields: string[];
}

/** A part of a text to cover. */
export interface CoverRange {
  start: number;
  end: number;
}

const P = 67_108_859; // the largest prime under 2^26: a product stays exact in a double
const MIN = 4;
/** A line of a value of several lines (a private key) counts by itself from this length on. */
const MIN_LINE = 16;

/** `random` gives a whole number from 0 up to (not including) its argument, from a good source (node:crypto). */
export const coverKey = (random: (below: number) => number): CoverKey => ({ quick: (random(2 ** 31) * 2 + 1) >>> 0, a: 256 + random(P - 256), b: 256 + random(P - 256) });

const hash = (text: string, from: number, n: number, base: number): number => {
  let h = 0;
  for (let i = from; i < from + n; i++) h = (h * base + text.charCodeAt(i) + 1) % P;
  return h;
};
const quickHash = (text: string, from: number, n: number, m: number): number => {
  let h = 0;
  for (let i = from; i < from + n; i++) h = (Math.imul(h, m) + text.charCodeAt(i)) | 0;
  return h;
};

/** The ways a value is written on the screen: as it is, inside JSON, in an address, and line by line. */
function spellings(value: string): string[] {
  const out = new Set<string>();
  const add = (s: string) => {
    if (s.length >= MIN) out.add(s);
  };
  const forms = (s: string) => {
    add(s);
    add(JSON.stringify(s).slice(1, -1));
    try {
      add(encodeURIComponent(s));
    } catch {
      /* half of a surrogate pair: it has no address form */
    }
  };
  forms(value);
  if (/[\r\n]/.test(value)) for (const line of value.split(/\r\n|\r|\n/)) if (line.trim().length >= MIN_LINE) add(line.trim());
  return [...out];
}

/** Fingerprints of the values (those under four characters are left out: they would cover half the screen). */
export function fingerprintSecrets(values: Iterable<string>, key: CoverKey, fields: string[]): SecretPrints {
  const all = new Set<string>();
  for (const v of values) if (typeof v === 'string' && v.trim().length >= MIN && !isSecretReference(v)) for (const s of spellings(v)) all.add(s);
  const prints = [...all].map((s): [number, number, number, number] => [s.length, quickHash(s, 0, s.length, key.quick) >>> 16, hash(s, 0, s.length, key.a), hash(s, 0, s.length, key.b)]);
  return { key, prints: prints.sort((x, y) => y[0] - x[0] || x[2] - y[2]), fields };
}

/** `"name": "value"`, `name: value` at the start of a line or after a quote, `NAME=value`. */
const NAMED = [
  /(["'])([\w.$-]{2,64})\1\s*[:=]\s*(["'])((?:(?!\3)[^\\\n]|\\.)*)\3/g,
  /(^|["'])[ \t]*(?:[<>] ?)?([\w-]{2,64})(:[ \t]+)([^\s'"{[][^'"\n]*)/gm,
  /(^)[ \t]*(?:export |set )?([A-Z][A-Z0-9_]{2,64})(=["']?)([^\s"'(]+)/gm,
];
/** Not a value: a mask, a type, a word of the language. */
const NOT_A_VALUE = /^(?:\*+|[•·]+|x{3,}|\[?REDACTED.*|<[^>]*>.*|true|false|null|undefined|none|string|number|boolean|\W*)[,;]?$/i;

/** Whether `value` under `name` is to be covered: a name that says so, and a value that is one. */
export type SecretFinder = {
  (text: string): CoverRange[];
  named(name: string | undefined, value: string): boolean;
};

/** A function that says which parts of a text to cover (merged, in order). */
export function secretFinder(given?: SecretPrints): SecretFinder {
  const fields = secretKeyFields(given?.fields);
  const byLength = new Map<number, Array<[number, number, number, number]>>();
  for (const p of given?.prints ?? []) byLength.set(p[0], [...(byLength.get(p[0]) ?? []), p]);
  const lengths = [...byLength].map(([n, list]) => {
    const quick = new Set(list.map((p) => p[1]));
    let drop = 1; // quick^(n-1): what the leftmost character counts for
    for (let i = 1; i < n; i++) drop = Math.imul(drop, given!.key.quick);
    return { n, list, quick, drop };
  });

  const named = (name: string | undefined, value: string): boolean => !!name && !!value.trim() && isSecretKey(name.trim(), fields) && !isSecretReference(value) && !NOT_A_VALUE.test(value.trim());

  const find = (text: string): CoverRange[] => {
    if (!text || text.length < MIN) return [];
    const out: CoverRange[] = [];
    if (given)
      for (const { n, list, quick, drop } of lengths) {
        if (n > text.length) continue;
        const m = given.key.quick;
        let h = quickHash(text, 0, n, m);
        for (let i = 0; ; i++) {
          if (quick.has(h >>> 16)) {
            const a = hash(text, i, n, given.key.a);
            if (list.some((p) => p[2] === a) && list.some((p) => p[2] === a && p[3] === hash(text, i, n, given.key.b))) out.push({ start: i, end: i + n });
          }
          if (i + n >= text.length) break;
          h = (Math.imul((h - Math.imul(text.charCodeAt(i), drop)) | 0, m) + text.charCodeAt(i + n)) | 0;
        }
      }
    for (const f of findSecretValues(text)) out.push({ start: f.index, end: f.index + f.secret.length });
    for (const re of NAMED)
      for (const m of text.matchAll(re)) {
        const value = m[4]!;
        if (named(m[2], value)) {
          const start = m.index + m[0].lastIndexOf(value);
          out.push({ start, end: start + value.trimEnd().length });
        }
      }
    if (out.length < 2) return out;
    out.sort((x, y) => x.start - y.start || y.end - x.end);
    const merged = [out[0]!];
    for (const r of out.slice(1)) {
      const last = merged[merged.length - 1]!;
      if (r.start <= last.end) last.end = Math.max(last.end, r.end);
      else merged.push(r);
    }
    return merged;
  };
  return Object.assign(find, { named });
}
