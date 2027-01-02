/**
 * Whole numbers that JavaScript cannot hold (the id 9007199254740993 becomes 9007199254740992 when JSON is parsed). JSON itself has no
 * such limit, and ids of this size are common (snowflakes, database keys). What only shows or hands on a value reads it with the
 * functions here: as text (`extract:`, `send --jq`, a saved variable) or as a BigInt (the JSON tree and table, which draw it as a number).
 * Arithmetic and checks keep JavaScript's number.
 */

/** A string, or a number with its fraction and exponent (so that the digits of `0.1234567890123456789` are not taken for a whole number). */
const TOKENS = /"[^"\\]*(?:\\[\s\S][^"\\]*)*"|-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?/g;
const LONG = /\d{16}/;

/** Whether a number may be a whole number that lost digits when it was parsed. */
const inexact = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && !Number.isSafeInteger(v);

/** JSON text with its whole numbers that JavaScript cannot hold put in quotes; the others are left. */
export function quoteLongIntegers(json: string): string {
  if (!LONG.test(json)) return json;
  return json.replace(TOKENS, (t) => (t.length > 15 && /^-?\d+$/.test(t) && !Number.isSafeInteger(Number(t)) ? `"${t}"` : t));
}

/** `value` with each whole number that lost digits replaced by what `digits`, the same value read with its long numbers as texts, has there. */
function merged(value: unknown, digits: unknown, as: (digits: string) => unknown): unknown {
  if (inexact(value)) return typeof digits === 'string' && /^-?\d+$/.test(digits) && Number(digits) === value ? as(digits) : value;
  if (value === null || typeof value !== 'object' || digits === null || typeof digits !== 'object') return value;
  // (what did not change stays the same object)
  if (Array.isArray(value)) {
    if (!Array.isArray(digits) || digits.length !== value.length) return value;
    let out: unknown[] | undefined;
    for (let i = 0; i < value.length; i++) {
      const v = merged(value[i], digits[i], as);
      if (v !== value[i]) (out ??= value.slice())[i] = v;
    }
    return out ?? value;
  }
  let out: Record<string, unknown> | undefined;
  for (const k of Object.keys(value)) {
    if (!Object.prototype.hasOwnProperty.call(digits, k)) continue;
    const old = (value as Record<string, unknown>)[k];
    const v = merged(old, (digits as Record<string, unknown>)[k], as);
    // (a field named __proto__ is a field)
    if (v !== old) Object.defineProperty((out ??= copyOf(value as Record<string, unknown>)), k, { value: v, enumerable: true, configurable: true, writable: true });
  }
  return out ?? value;
}

/** A copy with the same own fields, `__proto__` among them (`{ ...o }` copies it as a field too). */
const copyOf = (o: Record<string, unknown>): Record<string, unknown> => ({ ...o });

/** Whether a value has a whole number in it that lost digits. */
function hasInexact(v: unknown): boolean {
  if (inexact(v)) return true;
  if (v === null || typeof v !== 'object') return false;
  for (const x of Array.isArray(v) ? v : Object.values(v)) if (hasInexact(x)) return true;
  return false;
}

/**
 * What `select` finds in a parsed JSON text, its long whole numbers as they are written in the text. The selection is made on the parsed
 * value, as always; when a number in it lost digits it is made once more on the same document with those numbers as texts. A selection
 * that finds something else there (a condition on the number itself) keeps the first result.
 */
export function selectExact(text: string, parsed: unknown, select: (body: unknown) => unknown, as: (digits: string) => unknown = (d) => d): unknown {
  const value = select(parsed);
  if (!LONG.test(text)) return value;
  try {
    return hasInexact(value) ? merged(value, select(JSON.parse(quoteLongIntegers(text))), as) : value;
  } catch {
    return value; // (a selector that cannot take a text there, or a document nested too deep to be walked)
  }
}

/** JSON parsed for display: a whole number JavaScript cannot hold is a BigInt. Throws when the text is not JSON. */
export function parseJsonForView(text: string): unknown {
  return selectExact(text, JSON.parse(text), (v) => v, BigInt);
}

/** The parsed body of an answer for display, like `parseJsonForView` (the body is parsed already, and its text may be cut). */
export const jsonForView = (r: { json?: unknown; bodyPreview: string }): unknown => (r.json === undefined ? undefined : selectExact(r.bodyPreview, r.json, (v) => v, BigInt));

/** A value of `parseJsonForView` with its BigInts as something else: `Number` for the value as JSON.parse gives it, `String` for the digits. */
export function mapBigInts(v: unknown, to: (n: bigint) => unknown): unknown {
  if (typeof v === 'bigint') return to(v);
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) {
    const out = v.map((x) => mapBigInts(x, to));
    return out.some((x, i) => x !== v[i]) ? out : v;
  }
  let out: Record<string, unknown> | undefined;
  for (const [k, x] of Object.entries(v)) {
    const y = mapBigInts(x, to);
    if (y !== x) Object.defineProperty((out ??= copyOf(v as Record<string, unknown>)), k, { value: y, enumerable: true, configurable: true, writable: true });
  }
  return out ?? v;
}

/** What `select` finds in a value of `parseJsonForView`, for a selector that knows no BigInt (jq). */
export function selectInView(view: unknown, select: (body: unknown) => unknown): unknown {
  const plain = mapBigInts(view, Number);
  const value = select(plain);
  if (plain === view || !hasInexact(value)) return value;
  try {
    return merged(value, select(mapBigInts(view, String)), BigInt);
  } catch {
    return value;
  }
}

/** `JSON.stringify` of a value of `parseJsonForView`: a BigInt as its digits. */
export function stringifyView(v: unknown, indent?: number): string {
  const raw = (JSON as unknown as { rawJSON?(text: string): unknown }).rawJSON;
  return JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? (raw ? raw(String(x)) : Number(x)) : x), indent);
}
