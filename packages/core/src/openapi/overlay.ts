/**
 * OpenAPI Overlays (the OpenAPI Initiative's Overlay Specification 1.0): a small document of changes that is applied to
 * an API definition without editing it. A team keeps the definition as the provider publishes it and its own additions
 * apart: descriptions, examples, a server for staging, internal operations removed before the document is shared.
 *
 * ```yaml
 * overlay: 1.0.0
 * info: { title: Public version, version: 1.0.0 }
 * actions:
 *   - target: $.info
 *     update: { description: The clinic API, public operations only. }
 *   - target: $.paths[?(@property.match(/^\/internal/))]
 *     remove: true
 *   - target: $.paths.*.get.parameters
 *     update: [{ name: X-Trace, in: header, schema: { type: string } }]
 * ```
 *
 * Each action selects nodes with a JSONPath `target` and either merges `update` into every selected object (a list in
 * the update is appended to the list it meets; a selected list gets the update appended) or, with `remove: true`, takes
 * the selected nodes out of their parents. Actions are applied in order, each to the result of the one before.
 */
import { ApsError } from '../errors.js';
import { queryLocations, unsafeJsonPathReason } from '../util/jsonpath.js';
import { parseYaml, stringifyYaml } from '../util/lazy-yaml.js';

type Json = Record<string, unknown>;

export interface OverlayAction {
  target: string;
  description?: string;
  update?: unknown;
  remove?: boolean;
}

export interface OverlayDoc {
  overlay: string;
  info?: { title?: string; version?: string };
  extends?: string;
  actions: OverlayAction[];
}

export interface OverlayResult {
  /** The definition with the overlay applied, in the format it came in (YAML or JSON). */
  text: string;
  format: 'yaml' | 'json';
  /** One entry per action, in order: what it did and how many nodes its target selected. */
  actions: Array<{ target: string; action: 'update' | 'remove'; matched: number; description?: string }>;
  /** Actions that changed nothing (a target that selects no node is not an error in the specification, but usually a mistake). */
  warnings: string[];
  title?: string;
}

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

function parse(text: string, what: string): unknown {
  try {
    return parseYaml(text);
  } catch (e) {
    throw new ApsError('ValidationError', `${what} is not valid YAML or JSON: ${(e as Error).message}`);
  }
}

/** An overlay document from YAML or JSON text, checked. */
export function loadOverlay(text: string): OverlayDoc {
  const d = parse(text, 'The overlay');
  if (!isObject(d) || d.overlay === undefined) throw new ApsError('ValidationError', 'Not an overlay document: it has no "overlay" version (overlay: 1.0.0, info, actions)');
  if (!/^1\.\d+\.\d+$/.test(String(d.overlay))) throw new ApsError('ValidationError', `Overlay version ${String(d.overlay).slice(0, 20)} is not supported: this reads Overlay 1.x`);
  if (!Array.isArray(d.actions) || !d.actions.length) throw new ApsError('ValidationError', 'The overlay has no actions: `actions` is a list of { target, update } or { target, remove: true }');
  const actions = d.actions.map((a, i): OverlayAction => {
    const what = `Action ${i + 1}`;
    if (!isObject(a)) throw new ApsError('ValidationError', `${what} is not an object with a \`target\``);
    if (typeof a.target !== 'string' || !a.target.trim()) throw new ApsError('ValidationError', `${what} has no \`target\`: a JSONPath such as $.info or $.paths['/pets'].get`);
    if (!a.target.trim().startsWith('$')) throw new ApsError('ValidationError', `${what}: the target "${a.target.slice(0, 60)}" must be a JSONPath that starts with $`);
    if (a.remove !== undefined && typeof a.remove !== 'boolean') throw new ApsError('ValidationError', `${what}: \`remove\` is true or false`);
    if (a.remove !== true && a.update === undefined) throw new ApsError('ValidationError', `${what} does nothing: give it an \`update\` or \`remove: true\``);
    if (a.remove !== true && !isObject(a.update) && !Array.isArray(a.update)) throw new ApsError('ValidationError', `${what}: \`update\` is an object to merge in, or a list to append`);
    const unsafe = unsafeJsonPathReason(a.target.trim());
    if (unsafe) throw new ApsError('ValidationError', `${what}: the target is refused: ${unsafe}`, { suggestions: ['Write the pattern without nested repetition, or select the nodes by name.'] });
    if (a.remove !== true && hasProtoKey(a.update)) throw new ApsError('ValidationError', `${what}: \`update\` has a field named "__proto__", which no API definition has`);
    return { target: a.target.trim(), ...(typeof a.description === 'string' ? { description: a.description } : {}), ...(a.remove === true ? { remove: true } : { update: a.update }) };
  });
  const info = isObject(d.info) ? { ...(d.info.title !== undefined ? { title: String(d.info.title) } : {}), ...(d.info.version !== undefined ? { version: String(d.info.version) } : {}) } : undefined;
  return { overlay: String(d.overlay), ...(info ? { info } : {}), ...(typeof d.extends === 'string' ? { extends: d.extends } : {}), actions };
}

/** A copy in which no object is reached by two ways (what a YAML anchor and its aliases are). */
function unshared<T>(v: T): T {
  if (Array.isArray(v)) return v.map(unshared) as T;
  return isObject(v) ? (Object.fromEntries(Object.entries(v).map(([k, x]) => [k, unshared(x)])) as T) : v;
}

/** A field named `__proto__` anywhere in a value: assigning it would change what the object inherits from, not add a field. */
function hasProtoKey(v: unknown): boolean {
  if (Array.isArray(v)) return v.some(hasProtoKey);
  if (!isObject(v)) return false;
  return Object.keys(v).some((k) => k === '__proto__' || hasProtoKey(v[k]));
}

/**
 * `update` merged into `target`: objects field by field, a list appended to a list, anything else replaced. Only the
 * target's own fields are merged into (`constructor` is a field name like any other, never the inherited one), and
 * `__proto__` is never written: a merge must not reach Object.prototype, which every object of the process shares.
 */
function merge(target: unknown, update: unknown): unknown {
  if (Array.isArray(target) && Array.isArray(update)) return [...target, ...structuredClone(update)];
  if (isObject(target) && isObject(update)) {
    for (const [k, v] of Object.entries(update)) {
      if (k === '__proto__') continue;
      const next = Object.hasOwn(target, k) ? merge(target[k], v) : structuredClone(v);
      Object.defineProperty(target, k, { value: next, writable: true, enumerable: true, configurable: true });
    }
    return target;
  }
  return structuredClone(update);
}

/** The overlay's actions applied to a parsed definition (which is changed in place and returned). */
export function applyOverlayActions(doc: unknown, overlay: OverlayDoc): { doc: unknown; actions: OverlayResult['actions']; warnings: string[] } {
  if (!isObject(doc)) throw new ApsError('ValidationError', 'The definition to change is not an object');
  const done: OverlayResult['actions'] = [];
  const warnings: string[] = [];
  overlay.actions.forEach((a, i) => {
    const found = queryLocations(doc, a.target);
    const said = { target: a.target, action: a.remove ? ('remove' as const) : ('update' as const), matched: found.length, ...(a.description ? { description: a.description } : {}) };
    done.push(said);
    if (!found.length) return void warnings.push(`Action ${i + 1} changed nothing: ${a.target} selects no node`);
    if (a.remove) {
      // from the end of a list first, so the places of the others stay
      const byParent = new Map<object, Array<string | number>>();
      for (const f of found) {
        if (f.parent === null || f.key === null) throw new ApsError('ValidationError', `Action ${i + 1}: the whole document ($) cannot be removed`);
        byParent.set(f.parent, [...(byParent.get(f.parent) ?? []), f.key]);
      }
      for (const [parent, keys] of byParent) {
        if (Array.isArray(parent)) for (const k of [...new Set(keys.map(Number))].sort((x, y) => y - x)) parent.splice(k, 1);
        else for (const k of keys) delete (parent as Json)[String(k)];
      }
      return;
    }
    for (const f of found) {
      if (!isObject(f.value) && !Array.isArray(f.value))
        throw new ApsError(
          'ValidationError',
          `Action ${i + 1}: ${a.target} selects a value (${JSON.stringify(f.value)?.slice(0, 40)}), not an object or a list: target its parent and give the field in \`update\``,
        );
      if (Array.isArray(f.value)) {
        // a selected list gets the update appended (one item, or each item of a list)
        f.value.push(...(Array.isArray(a.update) ? structuredClone(a.update) : [structuredClone(a.update)]));
      } else if (!isObject(a.update)) throw new ApsError('ValidationError', `Action ${i + 1}: ${a.target} selects an object, and a list cannot be merged into an object`);
      else merge(f.value, a.update);
    }
  });
  return { doc, actions: done, warnings };
}

/**
 * An overlay applied to an API definition, text in and text out. With `strict`, an action whose target selects nothing
 * is an error (in CI, an overlay that silently stopped applying is a broken build, not a warning).
 */
export function applyOverlay(specText: string, overlayText: string, opts: { strict?: boolean } = {}): OverlayResult {
  const overlay = loadOverlay(overlayText);
  const format: OverlayResult['format'] = /^\s*[{[]/.test(specText) ? 'json' : 'yaml';
  // YAML anchors make several places one object: each gets a copy of its own, or changing one operation would change the others
  const spec = parse(specText, 'The definition');
  const r = applyOverlayActions(isObject(spec) ? unshared(spec) : spec, overlay);
  if (opts.strict && r.warnings.length)
    throw new ApsError('ValidationError', r.warnings.join('; '), { suggestions: ['Check the JSONPath of the target against the definition, or run without --strict to apply the rest.'] });
  const text = format === 'json' ? `${JSON.stringify(r.doc, null, 2)}\n` : stringifyYaml(r.doc, { lineWidth: 0 });
  return { text, format, actions: r.actions, warnings: r.warnings, ...(overlay.info?.title ? { title: overlay.info.title } : {}) };
}
