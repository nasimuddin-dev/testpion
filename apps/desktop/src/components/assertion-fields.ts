/**
 * What the fields of a check (AssertionEditor) hold while a person types: the text as typed, beside the value it
 * means. A field never rewrites the text under the cursor: `0.0` on the way to `0.05` stays `0.0` although it means 0,
 * and `200 ` on the way to `200 OK` keeps its space. Plain functions, so the rules are tested without a window.
 */

/** An integer written out in digits that a JavaScript number cannot hold exactly (an id of 19 digits). */
const isLossyInteger = (t: string): boolean => /^-?\d+$/.test(t) && !Number.isSafeInteger(Number(t)) && String(Number(t)) !== t;

/**
 * The value a typed "expected" means: JSON when the text is JSON (a number, true, null, a list, an object, a quoted
 * text), else the text itself. An integer too long for a number is kept as the text typed: its digits are never rounded.
 */
export function parseExpected(s: string): unknown {
  const t = s.trim();
  if (t === '') return '';
  if (isLossyInteger(t)) return t;
  try {
    return JSON.parse(t);
  } catch {
    return s;
  }
}

/**
 * The text of a stored "expected", written so that reading it again gives the same value of the same type: the number
 * 200 is `200`, the text "200" is `"200"` (plain `200` would come back as a number), other text is shown as it is.
 */
export function showExpected(v: unknown): string {
  if (v === undefined) return '';
  if (typeof v !== 'string') return JSON.stringify(v);
  return v !== '' && sameValue(parseExpected(v), v) ? v : v === '' ? '' : JSON.stringify(v);
}

/** Equal as JSON values (the order of an object's keys does not count). */
export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a as object);
  const kb = Object.keys(b as object);
  return ka.length === kb.length && ka.every((k) => k in (b as object) && sameValue((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/** What a field read from its text: a value to keep, or why the text is not one yet (nothing is kept, the text stays). */
export type Parsed = { ok: true; value: unknown } | { ok: false; problem: string };

/** The text being typed in a field, and the stored value it was typed over (`base`). */
export interface FieldDraft {
  text: string;
  base: unknown;
}

/**
 * The text a field shows: the text being typed while the stored value is still the one it was typed for, else the
 * stored value as text (the check was changed elsewhere, or the row now holds another check).
 */
export function fieldText(draft: FieldDraft | undefined, value: unknown, show: (v: unknown) => string): string {
  return draft && sameValue(draft.base, value) ? draft.text : show(value);
}

/** A keystroke: the new draft, and the value to store when the text is one (`commit`; absent = store nothing yet). */
export function typeInField(text: string, value: unknown, parse: (text: string) => Parsed): { draft: FieldDraft; commit?: { value: unknown }; problem?: string } {
  const p = parse(text);
  return p.ok ? { draft: { text, base: p.value }, commit: { value: p.value } } : { draft: { text, base: value }, problem: p.problem };
}

/** The "expected" field: any text is a value. */
export const expectedField = { parse: (text: string): Parsed => ({ ok: true, value: parseExpected(text) }), show: showExpected };

/** The JSON Schema field: empty is "no schema", else a JSON object; anything else is not kept until it is one. */
export const jsonSchemaField = {
  parse: (text: string): Parsed => {
    if (!text.trim()) return { ok: true, value: undefined };
    try {
      const v: unknown = JSON.parse(text);
      return v && typeof v === 'object' && !Array.isArray(v) ? { ok: true, value: v } : { ok: false, problem: 'A JSON Schema is an object: { "type": "object", … }' };
    } catch (e) {
      return { ok: false, problem: `Not JSON yet: ${(e as Error).message}` };
    }
  },
  show: (v: unknown): string => (v && typeof v === 'object' ? JSON.stringify(v) : ''),
};

/** A field that is text or nothing (an XML Schema written inline, a file path). */
export const textField = {
  parse: (text: string): Parsed => ({ ok: true, value: text === '' ? undefined : text }),
  show: (v: unknown): string => (typeof v === 'string' ? v : ''),
};
