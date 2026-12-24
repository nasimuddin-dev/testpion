import type { KeyValue } from '../types';

/**
 * Rows the text of Bulk edit cannot carry, so they stay as they are: a secret's value is never shown in plain text, and a line break
 * or a colon in the name would read back as something else.
 */
const held = (r: KeyValue): boolean => !!r.secret || /[\r\n]/.test(r.value) || /[\r\n:]/.test(r.key);

/** The rows as text: one `key:value` a line, `//` before one that is off. `kept`: how many rows are left out of it. */
export function bulkText(rows: KeyValue[]): { text: string; kept: number } {
  const shown = rows.filter((r) => !held(r));
  return { text: shown.map((r) => `${r.enabled === false ? '//' : ''}${r.key}:${r.value}`).join('\n'), kept: rows.length - shown.length };
}

/** The rows a text stands for. `before` are the rows the text was made from: a name that is still there keeps its type and description. `noToggle`: rows cannot be off, so `//` means nothing. */
export function rowsOfBulk(text: string, before: KeyValue[], noToggle = false): KeyValue[] {
  const left = before.filter((r) => !held(r));
  const rows = text
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => {
      const off = !noToggle && l.trimStart().startsWith('//');
      const line = off ? l.trimStart().slice(2) : l;
      const c = line.indexOf(':');
      const key = (c >= 0 ? line.slice(0, c) : line).trim();
      // the same name twice: each line takes the next row of that name
      const at = left.findIndex((r) => r.key === key);
      const prev = at >= 0 ? left.splice(at, 1)[0] : undefined;
      return { ...prev, key, value: c >= 0 ? line.slice(c + 1).trim() : '', enabled: !off };
    });
  return [...rows, ...before.filter(held)];
}
