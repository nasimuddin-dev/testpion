/**
 * A team's own lint rules for API definitions, in the file format teams already have for them: a Spectral ruleset
 * (`.spectral.yaml` in the workspace or its specs/ folder). Rules of a place (`given`, a JSONPath), a function and its
 * options; built-in rules turned off or given another level. Read without running code: rulesets that bring functions of
 * their own (JavaScript) and rulesets behind a link are named, not loaded.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { parseDocument } from '../util/lazy-yaml.js';
import { ApsError } from '../errors.js';
import { compileSchema } from '../util/json-schema.js';
import { compileTimedRegex, safeTest } from '../util/safe-regex.js';
import { queryPaths } from '../util/jsonpath.js';
import type { OpenApiLintSeverity } from './lint.js';

type Json = Record<string, unknown>;
type Seg = string | number;
type Level = OpenApiLintSeverity | 'off';

interface OwnRule {
  id: string;
  severity: OpenApiLintSeverity;
  description?: string;
  message?: string;
  given: string[];
  then: Array<{ field?: string; fn: string; options: Json }>;
  formats?: string[];
}

export interface LintRuleset {
  /** The file it was read from, as a person names it. */
  file: string;
  /** False: the built-in rules are off but for those in `levels` (`extends: [[spectral:oas, off]]`). */
  builtIn: boolean;
  /** Levels given to built-in rules. */
  levels: Record<string, Level>;
  rules: OwnRule[];
  /** What the file asks for that is not done here. */
  notes: string[];
}

export const RULESET_FILES = ['.spectral.yaml', '.spectral.yml', '.spectral.json'];
const MAX_FILE = 1_000_000;

/** Spectral's names for rules TestPion has under another name. */
const SAME_RULE: Record<string, string[]> = {
  'operation-operationId': ['operation-id'],
  'operation-operationId-unique': ['operation-id-unique'],
  'operation-parameters': ['parameter-duplicate'],
  'operation-description': ['operation-summary'],
  'operation-tag-defined': ['operation-tags'],
  'path-params': ['path-param-undeclared', 'path-param-unused', 'path-param-required'],
  'path-keys-no-trailing-slash': ['path-trailing-slash'],
  'oas3-api-servers': ['servers'],
  'oas2-api-host': ['servers'],
  'oas3-unused-component': ['component-unused'],
  'oas2-unused-definition': ['component-unused'],
  'oas3-valid-media-example': ['example-valid'],
  'oas3-valid-schema-example': ['example-valid'],
  'oas2-valid-media-example': ['example-valid'],
  'oas2-valid-schema-example': ['example-valid'],
  'oas3-operation-security-defined': ['security-scheme-defined'],
  'oas2-operation-security-defined': ['security-scheme-defined'],
  'oas3-parameter-description': ['parameter-description'],
  'oas2-parameter-description': ['parameter-description'],
  'no-$ref-siblings': [],
};

function levelOf(v: unknown): Level | undefined {
  if (v === 'off' || v === false || v === -1) return 'off';
  if (v === 'error' || v === 0) return 'error';
  if (v === 'warn' || v === 'warning' || v === 1) return 'warning';
  if (v === 'info' || v === 'hint' || v === 2 || v === 3) return 'info';
  return undefined;
}

const list = <T>(v: T | T[] | undefined | null): T[] => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);
const isObject = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);

/** Reads a ruleset. `readOther` reads a ruleset named beside it (`extends: ./style.yaml`); undefined: it may not. */
export function parseLintRules(text: string, opts: { file?: string; knownRules: readonly string[]; readOther?: (path: string) => { text: string; file: string } | undefined }, depth = 0): LintRuleset {
  const file = opts.file ?? 'the ruleset';
  let doc: unknown;
  try {
    const yd = parseDocument(text);
    if (yd.errors.length) throw yd.errors[0]!;
    doc = yd.toJS({ maxAliasCount: 1000 });
  } catch (e) {
    throw new ApsError('ConfigurationError', `${file} cannot be read: ${(e as Error).message.split('\n')[0]}`);
  }
  if (!isObject(doc)) throw new ApsError('ConfigurationError', `${file} is not a ruleset: it has no "rules" and no "extends"`);
  const out: LintRuleset = { file, builtIn: true, levels: {}, rules: [], notes: [] };
  if (doc.functions || doc.functionsDir) out.notes.push(`${file} brings functions of its own (JavaScript), which are not run`);
  if (doc.overrides) out.notes.push(`${file}: "overrides" (rules for some files only) is not read`);

  // extends: 'spectral:oas' | './x.yaml' | ['spectral:oas', 'off'] | a list of those
  const ext = Array.isArray(doc.extends) ? doc.extends : list(doc.extends);
  for (const e of ext) {
    const [name, mode] = Array.isArray(e) ? [String(e[0]), String(e[1] ?? '')] : [String(e), ''];
    if (name === 'spectral:oas') {
      if (mode === 'off') out.builtIn = false;
    } else if (/^spectral:/.test(name)) continue;
    else {
      const other = depth < 5 && !/^https?:/i.test(name) ? opts.readOther?.(name) : undefined;
      if (!other) {
        out.notes.push(`${file} extends ${name}, which ${/^https?:/i.test(name) ? 'is behind a link and is not fetched' : 'is not a file of this workspace'}`);
        continue;
      }
      const base = parseLintRules(other.text, { ...opts, file: other.file }, depth + 1);
      out.builtIn &&= base.builtIn;
      Object.assign(out.levels, base.levels);
      if (mode !== 'off') out.rules.push(...base.rules);
      out.notes.push(...base.notes);
    }
  }

  const aliases = isObject(doc.aliases) ? doc.aliases : {};
  const expand = (given: string, seen = 0): string[] => {
    const m = /^#([\w-]+)(.*)$/s.exec(given);
    if (!m || seen > 5) return [given];
    const a = aliases[m[1]!];
    const paths =
      typeof a === 'string' || Array.isArray(a)
        ? list(a as string | string[])
        : isObject(a) && Array.isArray(a.targets)
          ? (a.targets as Json[]).flatMap((t) => list(t.given as string | string[]))
          : [];
    if (!paths.length) out.notes.push(`${file} uses the alias #${m[1]}, which it does not define`);
    return paths.flatMap((p) => expand(`${p}${m[2]}`, seen + 1));
  };

  for (const [id, r] of Object.entries(isObject(doc.rules) ? doc.rules : {})) {
    if (!isObject(r)) {
      // a level for a rule that exists: a built-in one, or one of a ruleset this one extends
      const level = r === true || r === 'on' ? undefined : levelOf(r);
      const own = out.rules.findIndex((x) => x.id === id);
      const ids = opts.knownRules.includes(id) ? [id] : (SAME_RULE[id] ?? []);
      if (own >= 0) level === 'off' ? out.rules.splice(own, 1) : level && (out.rules[own] = { ...out.rules[own]!, severity: level });
      else if (ids.length) for (const k of ids) out.levels[k] = level ?? out.levels[k] ?? 'warning';
      else if (level !== 'off' && !(id in SAME_RULE)) out.notes.push(`${file}: there is no rule ${id} here`);
      continue;
    }
    const severity = r.severity === undefined ? 'warning' : levelOf(r.severity);
    out.rules = out.rules.filter((x) => x.id !== id);
    if (severity === 'off') continue;
    const then = list(r.then as Json | Json[])
      .filter(isObject)
      .map((t) => ({ field: typeof t.field === 'string' ? t.field : undefined, fn: String(t.function ?? ''), options: isObject(t.functionOptions) ? t.functionOptions : {} }));
    const given = list(r.given as string | string[])
      .map(String)
      .flatMap((g) => expand(g));
    const problem = !severity ? `has the level ${JSON.stringify(r.severity)}, which is none` : !given.length ? 'has no "given"' : !then.length ? 'has no "then"' : undefined;
    const unknown = then.find((t) => !(t.fn in FUNCTIONS));
    if (problem || unknown) {
      out.notes.push(`${file}: the rule ${id} ${problem ?? `uses the function "${unknown!.fn}", which is not one of ${Object.keys(FUNCTIONS).join(', ')}`} and was left out`);
      continue;
    }
    out.rules.push({
      id,
      severity: severity as OpenApiLintSeverity,
      description: typeof r.description === 'string' ? r.description : undefined,
      message: typeof r.message === 'string' ? r.message : undefined,
      given,
      then,
      formats: Array.isArray(r.formats) ? r.formats.map(String) : undefined,
    });
  }
  return out;
}

/** The ruleset of a workspace (or of the folder a document is in): the first of RULESET_FILES in specs/, then in the workspace folder. */
export function findLintRules(root: string, knownRules: readonly string[]): LintRuleset | undefined {
  return readRules(
    root,
    [join(root, 'specs'), root].flatMap((dir) => RULESET_FILES.map((name) => join(dir, name))),
    knownRules,
  );
}

/** A ruleset by its path; files it extends are read from its own folder only. */
export const readLintRulesFile = (path: string, knownRules: readonly string[]): LintRuleset | undefined => readRules(dirname(resolve(path)), [resolve(path)], knownRules);

function readRules(root: string, candidates: string[], knownRules: readonly string[]): LintRuleset | undefined {
  const inside = (abs: string) => !relative(root, abs).startsWith('..') && !/^[a-z]:/i.test(relative(root, abs));
  const read = (abs: string) => {
    if (!inside(abs) || !existsSync(abs)) return undefined;
    const st = statSync(abs);
    if (!st.isFile()) return undefined;
    const file = relative(root, abs).split(sep).join('/');
    if (st.size > MAX_FILE) throw new ApsError('ConfigurationError', `${file} is larger than 1 MB`);
    return { text: readFileSync(abs, 'utf8'), file };
  };
  for (const file of candidates) {
    const own = read(file);
    if (!own) continue;
    const from = (path: string) => {
      const abs = join(dirname(file), path);
      return read(abs) ?? read(`${abs}.yaml`);
    };
    return parseLintRules(own.text, { file: own.file, knownRules, readOther: from });
  }
  return undefined;
}

/* ------------------------------------------------------------------ functions */

const shown = (v: unknown) => (typeof v === 'string' ? `"${v.length > 80 ? `${v.slice(0, 80)}…` : v}"` : JSON.stringify(v)?.slice(0, 80));
const regex = (src: string) => {
  const m = /^\/(.*)\/([a-z]*)$/s.exec(src);
  return m ? compileTimedRegex(m[1]!, m[2]!.replace(/[gy]/g, '')) : compileTimedRegex(src);
};
const matches = (src: unknown, text: string): boolean => {
  const r = safeTest(regex(String(src)), text);
  if (r.timedOut) throw new Error(`its pattern takes too long on ${shown(text)}`);
  return r.matched;
};
const CASING: Record<string, RegExp> = {
  flat: /^[a-z][a-z0-9]*$/,
  camel: /^[a-z][A-Za-z0-9]*$/,
  pascal: /^[A-Z][A-Za-z0-9]*$/,
  kebab: /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/,
  cobol: /^[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*$/,
  snake: /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/,
  macro: /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/,
};
const casingOk = (v: string, o: Json): boolean => {
  const one = (s: string) => CASING[String(o.type)]!.test(s);
  if (o.disallowDigits === true && /\d/.test(v)) return false;
  const sep = isObject(o.separator) && typeof o.separator.char === 'string' ? o.separator : undefined;
  if (!sep) return one(v);
  const s = sep.allowLeading === true && v.startsWith(String(sep.char)) ? v.slice(1) : v;
  return s === '' ? v !== '' : s.split(String(sep.char)).every(one);
};

/** Each answers what is wrong with a value, or nothing. */
const FUNCTIONS: Record<string, (v: unknown, o: Json) => string | undefined> = {
  truthy: (v) => (v ? undefined : 'must be there and not empty'),
  falsy: (v) => (v ? 'must not be there' : undefined),
  defined: (v) => (v === undefined ? 'must be there' : undefined),
  undefined: (v) => (v === undefined ? undefined : 'must not be there'),
  pattern: (v, o) => {
    if (typeof v !== 'string') return undefined;
    if (o.match !== undefined && !matches(o.match, v)) return `${shown(v)} must match ${String(o.match)}`;
    if (o.notMatch !== undefined && matches(o.notMatch, v)) return `${shown(v)} must not match ${String(o.notMatch)}`;
    return undefined;
  },
  casing: (v, o) => {
    if (typeof v !== 'string' || !v) return undefined;
    if (!(String(o.type) in CASING)) throw new Error(`casing "${String(o.type)}" is not one of ${Object.keys(CASING).join(', ')}`);
    return casingOk(v, o) ? undefined : `${shown(v)} must be ${String(o.type)} case`;
  },
  length: (v, o) => {
    const n = typeof v === 'number' ? v : typeof v === 'string' || Array.isArray(v) ? v.length : isObject(v) ? Object.keys(v).length : undefined;
    if (n === undefined) return undefined;
    if (o.min !== undefined && n < Number(o.min)) return `is ${n}, at least ${Number(o.min)} is needed`;
    if (o.max !== undefined && n > Number(o.max)) return `is ${n}, at most ${Number(o.max)} is allowed`;
    return undefined;
  },
  enumeration: (v, o) =>
    v === undefined || (typeof v === 'object' && v !== null) || list(o.values as unknown[]).includes(v)
      ? undefined
      : `${shown(v)} must be one of ${list(o.values as unknown[])
          .map(String)
          .join(', ')}`,
  schema: (v, o) => {
    if (v === undefined || !o.schema) return undefined;
    const check = compileSchema(o.schema);
    return check(v)
      ? undefined
      : (check.errors ?? [])
          .slice(0, 3)
          .map((e) => `${e.instancePath || 'it'} ${e.message ?? 'is not valid'}`)
          .join('; ');
  },
  xor: (v, o) => {
    if (!isObject(v)) return undefined;
    const names = list(o.properties as string[]).map(String);
    const n = names.filter((k) => v[k] !== undefined).length;
    return n === 1 ? undefined : `must have exactly one of ${names.join(', ')}, and has ${n || 'none'}`;
  },
  alphabetical: (v, o) => {
    const keys = Array.isArray(v) ? v.map((x) => (o.keyedBy && isObject(x) ? x[String(o.keyedBy)] : x)) : isObject(v) ? Object.keys(v) : [];
    const at = keys.findIndex((k, i) => i > 0 && (typeof k === 'number' && typeof keys[i - 1] === 'number' ? k < (keys[i - 1] as number) : String(k) < String(keys[i - 1])));
    return at < 0 ? undefined : `must be in alphabetical order: ${shown(keys[at])} comes after ${shown(keys[at - 1])}`;
  },
};

const formatFits = (doc: Json, formats: string[] | undefined): boolean => {
  if (!formats?.length) return true;
  const v = String(doc.openapi ?? doc.swagger ?? '');
  return formats.some((f) => (f === 'oas3' ? /^3\./ : f === 'oas2' ? /^2\./ : /^oas3[._]0$/.test(f) ? /^3\.0/ : /^oas3[._]1$/.test(f) ? /^3\.1/ : /^$/).test(v));
};

/** Runs a team's rules over a document; each problem with its place. References are followed at the place a rule looks at. */
export function runLintRules(doc: Json, set: LintRuleset, deref: (v: unknown) => unknown, add: (rule: OwnRule, message: string, path: Seg[]) => void, note: (text: string) => void): void {
  for (const rule of set.rules) {
    if (!formatFits(doc, rule.formats)) continue;
    try {
      const seen = new Set<string>();
      for (const given of rule.given)
        for (const hit of queryPaths(doc, given)) {
          const base = deref(hit.value);
          for (const t of rule.then) {
            // field: a property of the place, @key its property names (or, at a list, nothing), a.b a path below it
            const targets: Array<{ v: unknown; path: Seg[]; name: string }> =
              t.field === '@key'
                ? isObject(base)
                  ? Object.keys(base).map((k) => ({ v: k, path: [...hit.path, k], name: k }))
                  : []
                : t.field?.startsWith('$')
                  ? isObject(base)
                    ? queryPaths(base, t.field).map((x) => ({ v: deref(x.value), path: [...hit.path, ...x.path], name: String(x.path.at(-1) ?? '') }))
                    : []
                  : t.field
                    ? base === null || typeof base !== 'object'
                      ? []
                      : [{ v: fieldOf(base, t.field, deref), path: [...hit.path, ...(t.field in base ? [t.field] : t.field.split('.'))], name: t.field }]
                    : [{ v: hit.keyName ? String(hit.path.at(-1) ?? '') : base, path: hit.path, name: String(hit.path.at(-1) ?? 'the document') }];
            for (const x of targets) {
              const error = FUNCTIONS[t.fn]!(x.v, t.options);
              if (!error) continue;
              const key = JSON.stringify([x.path, error]);
              if (seen.has(key)) continue;
              seen.add(key);
              const full = `${x.name} ${error}`;
              const said: Record<string, string> = {
                error: full,
                description: rule.description ?? full,
                path: x.path.join('.'),
                property: x.name,
                value: typeof x.v === 'string' ? x.v : (shown(x.v) ?? ''),
              };
              add(
                rule,
                (rule.message ?? (rule.description ? '{{description}} ({{error}})' : '{{error}}')).replace(/\{\{\s*(\w+)\s*\}\}/g, (m, k: string) => said[k] ?? m),
                x.path,
              );
              if (seen.size >= 500) return note(`the rule ${rule.id} found 500 problems; the rest is not listed`);
            }
          }
        }
    } catch (e) {
      note(`the rule ${rule.id} could not run: ${(e as Error).message}`);
    }
  }
}

function fieldOf(base: object, field: string, deref: (v: unknown) => unknown): unknown {
  if (field in base) return deref((base as Json)[field]);
  return field.split('.').reduce<unknown>((o, k) => (o !== null && typeof o === 'object' ? deref((o as Json)[k]) : undefined), base);
}
