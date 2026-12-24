import { posix } from 'node:path';
import { parseYaml, stringifyYaml } from '../util/lazy-yaml.js';

/**
 * An OpenAPI description written over several files (`$ref: './schemas/order.yaml#/Order'`) as one: each file it points at is
 * put under `x-files` of the main one and the references follow it there, so nothing else has to know about files.
 * Links (http…) are never fetched, and a path that leaves the folder is left as it is: the importer names both.
 */

const OUTSIDE = /["']?\$ref["']?\s*:\s*["']?(?!#|https?:)[^\s"'#]/;
/** Worth reading for references to other files (a cheap look at the text). */
export const refersToFiles = (text: string): boolean => OUTSIDE.test(text);

/** The file a reference written in `from` points at, from the root folder; undefined for a link, or one that leaves the folder. */
export function referredFile(ref: string, from: string): string | undefined {
  const file = ref.split('#')[0]!;
  if (!file || /^[a-z][a-z0-9+.-]*:/i.test(file) || file.startsWith('/') || file.includes('\\')) return undefined;
  let name = file;
  try {
    name = decodeURIComponent(file);
  } catch {
    /* as written */
  }
  const path = posix.normalize(posix.join(posix.dirname(from), name));
  return path === '..' || path.startsWith('../') || !/\.(ya?ml|json)$/i.test(path) ? undefined : path;
}

/** Every `$ref` text of a document. */
export function refsOf(text: string): string[] {
  return [...text.matchAll(/["']?\$ref["']?\s*:\s*(?:"([^"\n]+)"|'([^'\n]+)'|([^\s"'#,}\]][^\s,}\]]*))/g)].map((m) => (m[1] ?? m[2] ?? m[3])!);
}

export function joinSpecFiles(root: string, read: (path: string) => string | undefined): { text: string; used: string[] } {
  const text = read(root) ?? '';
  const files: Record<string, unknown> = {};
  /** The name of a file under `x-files`: without characters a JSON pointer has to escape. */
  const names = new Map<string, string>();
  const nameOf = (path: string): string | undefined => {
    const have = names.get(path);
    if (have !== undefined) return have;
    const source = read(path);
    if (source === undefined) return undefined;
    let doc: unknown;
    try {
      doc = parseYaml(source);
    } catch {
      return undefined;
    }
    const plain = path.replace(/[^\w.-]+/g, '_');
    let name = plain;
    for (let i = 2; name in files; i++) name = `${plain}_${i}`;
    names.set(path, name);
    files[name] = null; // (its place, before its own references are followed: files may point at each other)
    files[name] = rewrite(doc, path);
    return name;
  };
  const rewrite = (node: unknown, file: string): unknown => {
    if (Array.isArray(node)) return node.map((x) => rewrite(x, file));
    if (!node || typeof node !== 'object') return node;
    return Object.fromEntries(
      Object.entries(node).map(([k, v]) => {
        if (k !== '$ref' || typeof v !== 'string') return [k, rewrite(v, file)];
        const hash = v.indexOf('#');
        const pointer = hash < 0 ? '' : v.slice(hash + 1);
        if (hash === 0) return [k, file === root ? v : `#/x-files/${names.get(file)}${pointer}`];
        const target = referredFile(v, file);
        if (target === root) return [k, `#${pointer}`];
        const name = target && nameOf(target);
        return [k, name ? `#/x-files/${name}${pointer}` : v];
      }),
    );
  };
  let doc: unknown;
  try {
    doc = rewrite(parseYaml(text), root);
  } catch {
    return { text, used: [] };
  }
  if (!names.size) return { text, used: [] };
  const joined = { ...(doc as Record<string, unknown>), 'x-files': files };
  return { text: text.trimStart().startsWith('{') ? JSON.stringify(joined, null, 2) + '\n' : stringifyYaml(joined, { aliasDuplicateObjects: false }), used: [...names.keys()] };
}
