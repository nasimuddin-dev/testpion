import type { BodyConfig, Collection, CollectionNode, KeyValue } from '../model/types.js';
import { SCHEMA_VERSION } from '../model/types.js';
import { shortId, slugify } from '../util/ids.js';
import { normalizeTemplate } from './templates.js';

/** Small builders the importers of other tools share (one place for what each of them needed). */

export type Any = Record<string, any>;

export const collectionOf = (name: string, items: CollectionNode[], extra: Partial<Collection> = {}): Collection => ({
  schemaVersion: SCHEMA_VERSION,
  id: `${slugify(name) || 'import'}-${shortId().slice(-4)}`,
  name,
  version: 0,
  variables: [],
  items,
  updatedAt: new Date().toISOString(),
  ...extra,
});

/** The finding for values an export holds encrypted (they were left empty): one line, naming the first few, for the report. */
export function encryptedValuesFinding(tool: string, names: readonly string[]): { code: 'NOT_IMPORTED'; severity: 'changed'; where: string[]; message: string } | undefined {
  const all = [...new Set(names)];
  if (!all.length) return undefined;
  return {
    code: 'NOT_IMPORTED',
    severity: 'changed',
    where: [],
    message: `${all.length} value${all.length > 1 ? 's are' : ' is'} encrypted in the ${tool} export (${all.slice(0, 4).join(', ')}${all.length > 4 ? ' …' : ''}) and TestPion has no key for ${all.length > 1 ? 'them' : 'it'}: ${all.length > 1 ? 'they were' : 'it was'} left empty, enter ${all.length > 1 ? 'them' : 'it'} again`,
  };
}

/** Nested variable objects become dotted keys: `{ api: { url } }` → `api.url`. */
export function flattenVars(data: unknown, prefix = ''): KeyValue[] {
  if (!data || typeof data !== 'object') return [];
  return Object.entries(data as Any).flatMap(([k, v]) =>
    v && typeof v === 'object' && !Array.isArray(v) ? flattenVars(v, `${prefix}${k}.`) : [{ key: `${prefix}${k}`, value: typeof v === 'string' ? normalizeTemplate(v) : JSON.stringify(v), enabled: true }],
  );
}

/** A list of `{ name, value, disabled }` (or the given field names) as key/value rows, templates normalised. */
export const kv = (list: unknown, name = 'name', enabled = (x: Any) => !x.disabled): KeyValue[] =>
  (Array.isArray(list) ? list : []).filter((x: Any) => x && x[name]).map((x: Any) => ({ key: normalizeTemplate(x[name]), value: normalizeTemplate(x.value ?? ''), enabled: enabled(x) }));

/** URL-decoded, or as it is when it cannot be (a stray `%`). */
const formText = (s: string): string => {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    return s;
  }
};

/** The extra messages of a WebSocket request, for its connection: `savedMessages` when there is more than one. */
export const savedMessagesOf = (messages: Array<{ name?: unknown; message: string }>): { savedMessages?: Array<{ name: string; message: string }> } => {
  const list = messages.filter((m) => m.message.trim());
  // (the app finds a saved message by its name: two of one name would be one)
  const taken = new Set<string>();
  const unique = (base: string) => {
    let name = base;
    for (let i = 2; taken.has(name); i++) name = `${base} (${i})`;
    taken.add(name);
    return name;
  };
  return list.length > 1 ? { savedMessages: list.map((m, i) => ({ name: unique(String(m.name || `Message ${i + 1}`)), message: m.message })) } : {};
};

/** A request body from a MIME type and its text / form parameters. */
export function bodyFromMime(mime: string, text: string | undefined, params: Any[] | undefined): BodyConfig | undefined {
  const m = (mime ?? '').toLowerCase();
  if (m.includes('x-www-form-urlencoded')) {
    // a form written as text (`a=1&b=2`): the same fields
    const written = params?.length ? [] : (text ?? '').trim().split('&').filter(Boolean).map((p) => p.split('='));
    return { type: 'form-urlencoded', fields: written.length ? written.map(([k, ...v]) => ({ key: normalizeTemplate(formText(k!)), value: normalizeTemplate(formText(v.join('='))), enabled: true })) : kv(params) };
  }
  if (m.includes('multipart/form-data'))
    return { type: 'multipart', fields: (params ?? []).filter((p) => p.name).map((p) => ({ key: p.name, value: p.type === 'file' ? p.fileName ?? '' : normalizeTemplate(p.value ?? ''), kind: p.type === 'file' ? 'file' : 'text', enabled: !p.disabled })) };
  if (text === undefined || text === '') return undefined;
  const content = normalizeTemplate(text);
  return { type: m.includes('json') ? 'json' : m.includes('xml') ? 'xml' : m.includes('html') ? 'html' : 'text', content };
}

/** Another tool's script, kept as comments (its API is not TestPion's `tp.*`). */
export function commented(tool: string, script: unknown): string | undefined {
  const s = String(script ?? '').trim();
  if (!s) return undefined;
  return [`// ${tool} script (not converted: it uses ${tool}'s own script API). Rewrite it with pm.* / tp.* to run it.`, ...s.split('\n').map((l) => `// ${l}`)].join('\n');
}
