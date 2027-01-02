/**
 * "Save to variable…" for any text selected in a response (gap 11 of planning/market-comparison-2026-12-27.md): from what
 * was selected, how a test script finds the same thing in the next answer. The rule is tried on this answer before it is
 * offered; when none finds exactly the selected text, there is no rule, and the value is only kept as it is.
 */
export type SelectionSource =
  /** `before`: the text left of the selection on its line, to tell equal pieces apart. */
  | { kind: 'body'; text: string; json?: unknown; before?: string }
  | { kind: 'header'; name: string; value: string; before?: string }
  | { kind: 'cookie'; name: string; value: string };

export interface SelectionValue {
  /** A name to propose for the variable. */
  name: string;
  value: unknown;
  /** The JavaScript expression that reads it from `tp.response` (undefined when the next answer does not have it). */
  read?: string;
}

/** A variable name for a key: `access_token` stays, `user-id` → `userId`, an index → `item0`. */
export const variableNameOf = (key: string): string => (/^\d+$/.test(key) ? `item${key}` : key.replace(/[^A-Za-z0-9_]+(.)?/g, (_, c: string | undefined) => (c ? c.toUpperCase() : '')) || 'value');

const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const identifier = /^[A-Za-z_$][\w$]*$/;
/** The most text before the selection a rule may lean on. */
const MAX_LEFT = 60;
/** JSON values looked at for the one that was selected. */
const MAX_LEAVES = 200_000;

/** The field of the document whose value is the selected text, when there is exactly one (or one under the key left of the selection). */
function fieldOf(json: unknown, selected: string, before: string): SelectionValue | undefined {
  const quoted = /^"[^"]*"$/.test(selected);
  const text = quoted ? selected.slice(1, -1) : selected;
  // the tree shows the first 500 characters of a long value (a token) and an ellipsis: the whole value is meant
  const cut = text.length > 400 && text.endsWith('…') ? text.slice(0, -1) : undefined;
  const found: Array<{ key: string; access: string; value: unknown }> = [];
  const todo: Array<{ v: unknown; key: string; access: string }> = [{ v: json, key: '', access: '' }];
  let seen = 0;
  while (todo.length) {
    const { v, key, access } = todo.pop()!;
    if (++seen > MAX_LEAVES) return undefined;
    if (v !== null && typeof v === 'object') {
      const inArray = Array.isArray(v);
      for (const [k, x] of Object.entries(v)) todo.push({ v: x, key: k, access: `${access}${inArray ? `[${k}]` : identifier.test(k) ? `.${k}` : `[${JSON.stringify(k)}]`}` });
    } else if (key && (String(v) === text || (cut !== undefined && typeof v === 'string' && v.startsWith(cut))) && (!quoted || typeof v === 'string')) found.push({ key, access, value: v });
  }
  const label = /"((?:[^"\\]|\\.)*)"\s*:\s*"?$/.exec(before)?.[1] ?? /(?:^|[\s,{])([\w$-]+)\s*:\s*"?$/.exec(before)?.[1];
  const hits = found.length > 1 && label !== undefined ? found.filter((f) => f.key === label) : found;
  // (a selected piece that happens to equal another field's value: only the field it stands in counts)
  if (hits.length !== 1 || (label !== undefined && hits[0]!.key !== label)) return undefined;
  const { key, access, value } = hits[0]!;
  // (a number too long for JavaScript, of a view that has it exactly: see exact-integers.ts)
  if (typeof value === 'bigint') return { name: variableNameOf(key), value: String(value), read: `tp.response.json({ exact: true })${access}` };
  return { name: variableNameOf(key), value, read: `tp.response.json()${access}` };
}

/** A pattern whose first match in `text` captures exactly text[at … at + length]: some text left of it, up to the character right of it. */
function patternFor(text: string, at: number, length: number): string | undefined {
  const selected = text.slice(at, at + length);
  if (/[\r\n]/.test(selected)) return undefined;
  const lineStart = text.lastIndexOf('\n', at - 1) + 1;
  const next = text[at + length];
  const atEnd = next === undefined || next === '\n' || next === '\r';
  const value = atEnd ? '([^\\r\\n]+)' : selected.includes(next) ? `(.+?)${escaped(text.slice(at + length, at + length + 4).split(/[\r\n]/)[0]!)}` : `([^${/[\]\\^-]/.test(next) ? `\\${next}` : next}\\r\\n]+)`;
  const most = Math.min(MAX_LEFT, at - lineStart);
  for (let n = Math.min(4, most); ; n = Math.min(most, n + 4)) {
    const whole = n === at - lineStart;
    const pattern = `${whole ? '(?:^|\\n)' : ''}${escaped(text.slice(at - n, at))}${value}`;
    const m = new RegExp(pattern).exec(text);
    if (m && m[1] === selected && m.index + m[0].indexOf(selected, m[0].startsWith('\n') ? n + 1 : n) === at) return pattern;
    if (n >= most) return undefined;
  }
}

const matchOf = (subject: string, pattern: string) => `${subject}?.match(/${new RegExp(pattern).source}/)?.[1]`;

/** The last word of what stands before a value names it: `token=`, `"id": `, `<name>`. */
const nameFrom = (before: string, otherwise: string) => variableNameOf(/([A-Za-z_][\w-]*)[^\w]{0,6}$/.exec(before)?.[1] ?? otherwise);

/** The variable to make of a selected text, or undefined when nothing is selected. */
export function selectionValue(selection: string, source: SelectionSource): SelectionValue | undefined {
  const selected = selection.trim();
  if (!selected) return undefined;
  if (source.kind === 'cookie') return { name: variableNameOf(source.name), value: selected, ...(selected === source.value ? { read: `tp.cookies.get(${JSON.stringify(source.name)})` } : {}) };
  // (blanks at the start of what was selected belong to what stands before it)
  const before = (source.before ?? '') + /^\s*/.exec(selection)![0];
  if (source.kind === 'header') {
    const read = `tp.response.headers.get(${JSON.stringify(source.name)})`;
    if (selected === source.value.trim()) return { name: variableNameOf(source.name), value: selected, read };
    const at = placeOf(source.value, selected, before);
    const pattern = at === undefined ? undefined : patternFor(source.value, at, selected.length);
    return { name: nameFrom(at === undefined ? '' : source.value.slice(0, at), source.name), value: selected, ...(pattern ? { read: matchOf(read, pattern) } : {}) };
  }
  // (a whole value of the document, not a piece of a longer one)
  if (source.json !== undefined && (/^".*"$/s.test(selected) || !before.trim() || /[[,:]\s*"?$/.test(before))) {
    const field = fieldOf(source.json, selected, before);
    if (field) return field;
  }
  if (selected === source.text.trim()) return { name: 'body', value: selected, read: 'tp.response.text().trim()' };
  const at = placeOf(source.text, selected, before);
  const pattern = at === undefined ? undefined : patternFor(source.text, at, selected.length);
  return { name: nameFrom(at === undefined ? before : source.text.slice(Math.max(0, at - 80), at), 'value'), value: selected, ...(pattern ? { read: matchOf('tp.response.text()', pattern) } : {}) };
}

/** Where the selected text stands: after `before`, or where it occurs when that is one place only (a view may lay the text out differently). */
function placeOf(text: string, selected: string, before: string): number | undefined {
  if (before) {
    const i = text.indexOf(before + selected);
    if (i >= 0 && text.indexOf(before + selected, i + 1) < 0) return i + before.length;
  }
  const first = text.indexOf(selected);
  return first >= 0 && text.indexOf(selected, first + 1) < 0 ? first : undefined;
}
