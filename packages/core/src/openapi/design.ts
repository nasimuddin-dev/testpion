/**
 * An OpenAPI document as something to design: its paths, parameters, bodies, responses and schemas as plain fields, and the
 * edits a designer makes to them. Every edit changes the document's own text (YAML keeps its comments and its order), so the
 * file is never written anew from a model that knows less than the document does. What the fields cannot say (a schema with
 * alternatives, a shared response) is shown and left alone.
 *
 * A type is one word: string, integer, number, boolean, object, any, date, date-time, uuid, email, uri, binary, int32, int64,
 * float, double, the name of a schema of the document, or one of these with [] for a list.
 */
import { OPENAPI_METHODS, isOpenApiMethod, mediaSchema, openApiAtLeast, operationPlace, pathOperation, pathOperations } from './operations.js';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isRecord } from '@testpion/shared';
import { ApsError } from '../errors.js';
import { parseYaml } from '../util/lazy-yaml.js';
import { decodePart, deref } from '../util/json-ref.js';
import { schemaOutline } from './outline.js';
import { specEditor, type Editor } from './spec-patch.js';
import type { WorkspaceStore } from '../storage/workspace.js';
import { checkFileName, checkKindPath } from '../storage/kind-files.js';
import { atomicWrite } from '../storage/fsutil.js';

type Json = Record<string, any>;
type At = Array<string | number>;

export const DESIGN_METHODS = OPENAPI_METHODS;
const PLACES = ['query', 'path', 'header', 'cookie'] as const;

const WORDS: Record<string, Json> = {
  string: { type: 'string' },
  integer: { type: 'integer' },
  number: { type: 'number' },
  boolean: { type: 'boolean' },
  object: { type: 'object' },
  any: {},
  date: { type: 'string', format: 'date' },
  'date-time': { type: 'string', format: 'date-time' },
  uuid: { type: 'string', format: 'uuid' },
  email: { type: 'string', format: 'email' },
  uri: { type: 'string', format: 'uri' },
  binary: { type: 'string', format: 'binary' },
  int32: { type: 'integer', format: 'int32' },
  int64: { type: 'integer', format: 'int64' },
  float: { type: 'number', format: 'float' },
  double: { type: 'number', format: 'double' },
};
export const DESIGN_TYPES = Object.keys(WORDS);

/** A schema as fields: `type` as one word, or `outline` when one word does not say it. */
interface DesignType {
  type?: string;
  outline?: string;
}
interface DesignParameter extends DesignType {
  name: string;
  in: string;
  required: boolean;
  description?: string;
  /** It stands on the path: every method has it. */
  onPath?: boolean;
  /** A shared one (components/parameters): changed in the document. */
  shared?: string;
}
interface DesignBody extends DesignType {
  media: string;
  required: boolean;
  description?: string;
  shared?: string;
  /** Other media types the body may have. */
  more?: string[];
}
interface DesignResponse extends DesignType {
  status: string;
  description: string;
  media?: string;
  shared?: string;
  more?: string[];
}
export interface DesignOperation {
  method: string;
  path: string;
  operationId?: string;
  summary?: string;
  description?: string;
  tag?: string;
  deprecated: boolean;
  parameters: DesignParameter[];
  body?: DesignBody;
  responses: DesignResponse[];
}
interface DesignProperty extends DesignType {
  name: string;
  required: boolean;
  nullable: boolean;
  description?: string;
  enum?: string[];
}
export interface DesignSchema {
  name: string;
  description?: string;
  /** The fields of an object; undefined for a schema of another form (`outline` shows it). */
  properties?: DesignProperty[];
  outline?: string;
  /** How many places of the document use it. */
  uses: number;
}
export interface SpecDesign {
  openapi: string;
  title: string;
  version: string;
  description?: string;
  servers: Array<{ url: string; description?: string }>;
  tags: string[];
  operations: DesignOperation[];
  schemas: DesignSchema[];
}

type OpAt = { method: string; path: string };
/** One change; a text of '' (or null) takes an optional text away. `set-…` makes what is not there yet. */
export type DesignEdit =
  | { op: 'set-info'; title?: string; version?: string; description?: string | null }
  | { op: 'set-servers'; servers: Array<{ url: string; description?: string }> }
  | ({ op: 'add-operation'; summary?: string; tag?: string } & OpAt)
  | ({ op: 'set-operation'; set: { summary?: string | null; description?: string | null; operationId?: string | null; tag?: string | null; deprecated?: boolean } } & OpAt)
  | ({ op: 'move-operation'; to: { method?: string; path?: string } } & OpAt)
  | { op: 'rename-path'; path: string; to: string }
  | ({ op: 'delete-operation' } & OpAt)
  | ({ op: 'set-parameter'; name: string; in: string; set?: { name?: string; in?: string; type?: string; required?: boolean; description?: string | null } } & OpAt)
  | ({ op: 'delete-parameter'; name: string; in: string } & OpAt)
  | ({ op: 'set-body'; set: { media?: string; type?: string; required?: boolean; description?: string | null } } & OpAt)
  | ({ op: 'delete-body' } & OpAt)
  | ({ op: 'set-response'; status: string; set?: { status?: string; description?: string; media?: string; type?: string | null } } & OpAt)
  | ({ op: 'delete-response'; status: string } & OpAt)
  | { op: 'set-schema'; name: string; set?: { name?: string; description?: string | null } }
  | { op: 'delete-schema'; name: string }
  | { op: 'set-property'; schema: string; name: string; set?: { name?: string; type?: string; required?: boolean; nullable?: boolean; description?: string | null; enum?: string[] | null } }
  | { op: 'delete-property'; schema: string; name: string };
export const DESIGN_EDITS = [
  'set-info',
  'set-servers',
  'add-operation',
  'set-operation',
  'move-operation',
  'rename-path',
  'delete-operation',
  'set-parameter',
  'delete-parameter',
  'set-body',
  'delete-body',
  'set-response',
  'delete-response',
  'set-schema',
  'delete-schema',
  'set-property',
  'delete-property',
] as const satisfies ReadonlyArray<DesignEdit['op']>;

const REF = '#/components/schemas/';
/** The schema a reference points at, however its name is written there (`Order%20line`, `Order line`, `Discount%`), and what follows the name. */
const schemaRef = (ref: string): { name: string; rest: string } | undefined => {
  if (!ref.startsWith(REF)) return undefined;
  const written = ref.slice(REF.length);
  const end = written.indexOf('/');
  const name = end < 0 ? written : written.slice(0, end);
  return { name: decodePart(name.replace(/~1/g, '/').replace(/~0/g, '~')), rest: end < 0 ? '' : written.slice(end) };
};
const wrong = (message: string, ...suggestions: string[]) => new ApsError('ValidationError', message, { suggestions });
const text = (v: any): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined);

function parsed(source: string): Json {
  let doc: unknown;
  try {
    doc = source.trim().startsWith('{') ? JSON.parse(source) : parseYaml(source);
  } catch (e) {
    throw wrong(`The document is not valid YAML or JSON: ${(e as Error).message.split('\n')[0]}`, 'Correct it in the Definition tab first.');
  }
  if (isRecord(doc) && doc.swagger) throw wrong('The designer edits OpenAPI 3 documents, and this one is Swagger 2', 'Edit it in the Definition tab, or convert it to OpenAPI 3.');
  if (!isRecord(doc) || !doc.openapi) throw wrong('Not an OpenAPI 3 document (it has no "openapi" version)');
  return doc as Json;
}

/** `oneOf: [{ $ref }, { type: 'null' }]`, how OpenAPI 3.1 says that a reference may be null. */
const refOrNull = (s: Json): Json | undefined => {
  const list = s.oneOf ?? s.anyOf;
  return Array.isArray(list) && list.length === 2 && list.some((x) => x?.type === 'null') ? list.find((x) => x?.$ref) : undefined;
};
const nullIn = (s: Json): boolean => s.nullable === true || (Array.isArray(s.type) && s.type.includes('null')) || !!refOrNull(s);
/** A reference that is wrapped because of what stands beside it, unwrapped. */
function bare(s: Json): Json {
  const ref = refOrNull(s) ?? (Array.isArray(s.allOf) && s.allOf.length === 1 && s.allOf[0]?.$ref ? s.allOf[0] : undefined);
  if (!ref) return s;
  const { oneOf: _o, anyOf: _a, allOf: _l, ...beside } = s;
  return { $ref: ref.$ref, ...beside };
}

/** The one word for a schema, or undefined when it says more than a word can. */
function wordOf(s: unknown): string | undefined {
  if (!isRecord(s)) return s === undefined ? 'any' : undefined;
  if (typeof s.$ref === 'string') {
    const to = schemaRef(s.$ref);
    return to && !to.rest ? to.name : undefined;
  }
  if (bare(s) !== s && !s.properties) return wordOf(bare(s));
  if (s.oneOf || s.anyOf || s.allOf || s.properties || s.not) return undefined;
  const types = (Array.isArray(s.type) ? s.type : [s.type]).filter((t) => t !== 'null');
  if (types.length > 1) return undefined;
  const type = types[0];
  if (type === 'array' || (type === undefined && s.items)) {
    const of = wordOf(s.items);
    return of && `${of}[]`;
  }
  if (type === undefined) return s.enum || s.const !== undefined || s.additionalProperties ? undefined : 'any';
  if (type === 'object' && isRecord(s.additionalProperties)) return undefined;
  const format = typeof s.format === 'string' && WORDS[s.format]?.type === type ? s.format : undefined;
  return format ?? (typeof type === 'string' && WORDS[type] ? type : undefined);
}
const typed = (doc: Json, s: unknown): DesignType => {
  const type = wordOf(s);
  return type ? { type } : { outline: schemaOutline(doc, s) };
};

const contentOf = (doc: Json, content: unknown): (DesignType & { media: string; more?: string[] }) | undefined => {
  if (!isRecord(content)) return undefined;
  const all = Object.keys(content);
  const media = all.find((k) => /json/.test(k)) ?? all[0];
  if (!media) return undefined;
  const more = all.filter((k) => k !== media);
  return { media, ...typed(doc, mediaSchema(doc, content[media])), ...(more.length ? { more } : {}) };
};
const sharedName = (x: unknown): string | undefined => (isRecord(x) && typeof x.$ref === 'string' ? x.$ref.split('/').pop() : undefined);

/** The document as a designer shows it. */
export function specDesign(source: string): SpecDesign {
  const doc = parsed(source);
  const uses = new Map<string, number>();
  const count = (o: unknown): void => {
    if (!o || typeof o !== 'object') return;
    for (const [k, v] of Object.entries(o)) {
      if (k === '$ref' && typeof v === 'string' && v.startsWith(REF)) {
        const n = schemaRef(v)!.name;
        uses.set(n, (uses.get(n) ?? 0) + 1);
      } else count(v);
    }
  };
  count(doc);
  const operations: DesignOperation[] = [];
  const tags = new Set<string>((Array.isArray(doc.tags) ? doc.tags : []).map((t: Json) => String(t?.name ?? '')).filter(Boolean));
  for (const [path, item0] of Object.entries(isRecord(doc.paths) ? doc.paths : {})) {
    const item = deref(doc, item0) as Json | undefined;
    if (!isRecord(item)) continue;
    const parameters = (list: unknown, onPath: boolean): DesignParameter[] =>
      (Array.isArray(list) ? list : []).flatMap((p0) => {
        const p = deref(doc, p0) as Json | undefined;
        if (!isRecord(p) || !p.name) return [];
        const shared = sharedName(p0);
        return [
          {
            name: String(p.name),
            in: String(p.in ?? 'query'),
            required: !!p.required,
            ...(text(p.description) ? { description: String(p.description) } : {}),
            ...typed(doc, p.schema ?? contentSchema(p.content)),
            ...(onPath ? { onPath } : {}),
            ...(shared ? { shared } : {}),
          },
        ];
      });
    for (const { method, op } of pathOperations(item)) {
      const own = parameters(op.parameters, false);
      const body = isRecord(op.requestBody) ? (deref(doc, op.requestBody) as Json) : undefined;
      const content = body && contentOf(doc, body.content);
      const tag = Array.isArray(op.tags) && op.tags.length ? String(op.tags[0]) : undefined;
      if (tag) tags.add(tag);
      operations.push({
        method,
        path,
        ...(text(op.operationId) ? { operationId: String(op.operationId) } : {}),
        ...(text(op.summary) ? { summary: String(op.summary) } : {}),
        ...(text(op.description) ? { description: String(op.description) } : {}),
        ...(tag ? { tag } : {}),
        deprecated: op.deprecated === true,
        parameters: [...own, ...parameters(item.parameters, true).filter((p) => !own.some((o) => o.name === p.name && o.in === p.in))],
        ...(content
          ? {
              body: {
                ...content,
                required: !!body.required,
                ...(text(body.description) ? { description: String(body.description) } : {}),
                ...(sharedName(op.requestBody) ? { shared: sharedName(op.requestBody) } : {}),
              },
            }
          : {}),
        responses: Object.entries(isRecord(op.responses) ? op.responses : {}).map(([status, r0]) => {
          const r = (deref(doc, r0) ?? {}) as Json;
          const shared = sharedName(r0);
          return { status, description: String(r.description ?? r.summary ?? ''), ...contentOf(doc, r.content), ...(shared ? { shared } : {}) };
        }),
      });
    }
  }
  const schemas = Object.entries(isRecord(doc.components?.schemas) ? doc.components.schemas : {}).map(([name, s0]): DesignSchema => {
    const s = (isRecord(s0) ? s0 : {}) as Json;
    const plain = !s.$ref && !s.allOf && !s.oneOf && !s.anyOf && (s.type === 'object' || s.properties || (Array.isArray(s.type) && s.type.includes('object')));
    const required = new Set<string>(Array.isArray(s.required) ? s.required.map(String) : []);
    return {
      name,
      uses: uses.get(name) ?? 0,
      ...(text(s.description) ? { description: String(s.description) } : {}),
      ...(plain
        ? {
            properties: Object.entries(isRecord(s.properties) ? s.properties : {}).map(([k, p0]) => {
              const p = (isRecord(p0) ? p0 : {}) as Json;
              return {
                name: k,
                required: required.has(k),
                nullable: nullIn(p),
                ...typed(doc, p0),
                ...(text(p.description) ? { description: String(p.description) } : {}),
                ...(Array.isArray(p.enum) ? { enum: p.enum.filter((x: unknown) => x !== null).map(String) } : {}),
              };
            }),
          }
        : { outline: schemaOutline(doc, s0) }),
    };
  });
  const info = isRecord(doc.info) ? doc.info : {};
  return {
    openapi: String(doc.openapi),
    title: String(info.title ?? ''),
    version: String(info.version ?? ''),
    ...(text(info.description) ? { description: String(info.description) } : {}),
    servers: (Array.isArray(doc.servers) ? doc.servers : []).filter(isRecord).map((s) => ({ url: String(s.url ?? ''), ...(text(s.description) ? { description: String(s.description) } : {}) })),
    tags: [...tags],
    operations,
    schemas,
  };
}
const contentSchema = (content: unknown): unknown => (isRecord(content) ? (Object.values(content)[0] as Json | undefined)?.schema : undefined);

/* ------------------------------------------------------------------ the edits */

const inPath = (path: string): string[] => [...path.matchAll(/\{([^}/]+)\}/g)].map((m) => m[1]!);

class Designer {
  private readonly v31: boolean;
  private readonly v32: boolean;
  constructor(
    private ed: Editor,
    version: string,
  ) {
    this.v31 = !/^3\.0/.test(version);
    this.v32 = openApiAtLeast({ openapi: version }, '3.2');
  }

  private has = (at: At): boolean => this.ed.get(at) !== undefined;
  /** An optional text: set, or taken away when it is empty. */
  private put(at: At, v: string | null | undefined): void {
    if (v === undefined) return;
    if (v === null || !v.trim()) {
      if (this.has(at)) this.ed.del(at);
    } else if (this.ed.get(at) !== v) this.ed.set(at, v);
  }
  private flag(at: At, on: boolean | undefined): void {
    if (on === undefined || !!this.ed.get(at) === on) return;
    if (on) this.ed.set(at, true);
    else this.ed.del(at);
  }
  /** Take a list or map away when nothing is left in it. */
  private tidy(at: At): void {
    const v = this.ed.get(at);
    if ((Array.isArray(v) && !v.length) || (isRecord(v) && !Object.keys(v).length)) this.ed.del(at);
  }

  /** Where an operation stands, or would stand. */
  private placeOf(path: string, method: string): At {
    return ['paths', path, ...(pathOperation(this.ed.get(['paths', path]), method)?.at ?? operationPlace(method))];
  }
  /** After an operation went: no empty list of own methods, and no path without a method. */
  private tidyPath(path: string): void {
    this.tidy(['paths', path, 'additionalOperations']);
    if (!pathOperations(this.ed.get(['paths', path])).length && this.has(['paths', path])) this.ed.del(['paths', path]);
  }
  private operation(o: OpAt): At {
    const at = this.placeOf(o.path, o.method);
    if (!this.has(at)) throw wrong(`There is no operation ${o.method.toUpperCase()} ${o.path} in the document`, ...this.like(o.path));
    return at;
  }
  private like(path: string): string[] {
    const all = Object.keys((this.ed.get(['paths']) as Json) ?? {});
    const near = all.filter((p) => p.toLowerCase().includes(path.toLowerCase().replace(/^\//, ''))).slice(0, 5);
    return all.length ? [`Its paths: ${(near.length ? near : all.slice(0, 5)).join(', ')}.`] : [];
  }
  private address(method: string | undefined, path: string | undefined): void {
    if (method !== undefined) {
      if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(method) || /^connect$/i.test(method)) throw wrong(`${method} is not a method of an OpenAPI operation (${DESIGN_METHODS.join(', ').toUpperCase()}, or one of your own)`);
      if (!this.v32 && (method.toLowerCase() === 'query' || !isOpenApiMethod(method)))
        throw wrong(`${method.toUpperCase()} is not a method of an OpenAPI operation before version 3.2`, 'Write openapi: 3.2.0 at the top of the document first: the rest of a 3.1 document stays valid.');
    }
    if (path === undefined) return;
    if (!path.startsWith('/') || /[\s?#]/.test(path)) throw wrong(`A path starts with / and has no blanks, ? or #: "${path}"`, 'Query parameters are added to the operation, not to its path.');
    const names = inPath(path);
    if (new Set(names).size !== names.length) throw wrong(`"${path}" has the same parameter twice`);
  }

  private schemas = (): Json => (this.ed.get(['components', 'schemas']) as Json | undefined) ?? {};
  /** A schema from its word. */
  private schemaOf(word: string): Json {
    const w = word.trim();
    if (w.endsWith('[]')) return { type: 'array', items: this.schemaOf(w.slice(0, -2)) };
    if (Object.hasOwn(this.schemas(), w)) return { $ref: `${REF}${encodeURIComponent(w)}` };
    if (Object.hasOwn(WORDS, w)) return { ...WORDS[w] };
    const names = Object.keys(this.schemas());
    throw wrong(
      `There is no type "${w}"`,
      `Types: ${DESIGN_TYPES.join(', ')}; [] after one makes a list.`,
      names.length ? `Schemas of the document: ${names.slice(0, 12).join(', ')}.` : 'Add a schema of that name first.',
    );
  }
  /** Give the schema at a place another type: what described the old one (its format, limits, choices) goes, its description stays. */
  private retype(at: At, word: string | undefined): void {
    if (word === undefined || (this.has(at) && wordOf(this.ed.get(at)) === word.trim())) return;
    const old = this.ed.get(at);
    const next = this.schemaOf(word);
    if (!isRecord(old)) return this.ed.set(at, next);
    const s: Json = { ...next, ...(text(old.description) ? { description: String(old.description) } : {}) };
    this.ed.set(at, this.shaped(s, nullIn(old)));
  }
  /** A schema with null allowed or not, and a reference that has something beside it as its version of OpenAPI writes that. */
  private shaped(s: Json, nullable: boolean): Json {
    const { nullable: _n, ...rest } = bare(s);
    if (rest.$ref && !this.v31 && Object.keys(rest).length + Number(nullable) > 1) {
      const { $ref, ...beside } = rest;
      return { allOf: [{ $ref }], ...beside, ...(nullable ? { nullable: true } : {}) };
    }
    if (!nullable) return Array.isArray(rest.type) ? { ...rest, type: one(rest.type.filter((t: string) => t !== 'null')) } : rest;
    if (!this.v31) return { ...rest, nullable: true };
    if (rest.$ref) {
      const { $ref, ...beside } = rest;
      return { oneOf: [{ $ref }, { type: 'null' }], ...beside };
    }
    return rest.type === undefined ? rest : { ...rest, type: [...new Set([rest.type, 'null'].flat())] };
  }
  /** A text beside a reference: OpenAPI 3.0 ignores it there, so the reference moves into allOf. */
  private describe(at: At, v: string | null | undefined): void {
    const s = this.ed.get(at);
    if (v && !this.v31 && isRecord(s) && s.$ref) this.ed.set(at, { allOf: [{ $ref: s.$ref }], description: v });
    else this.put([...at, 'description'], v);
  }

  /** Path parameters as the path says: those it lost go, new ones are added (text, required). */
  private matchPath(op: At, path: string): void {
    const wanted = inPath(path);
    const shared = ((this.ed.get(['paths', path, 'parameters']) as unknown[]) ?? []).filter(isRecord);
    const list = (this.ed.get([...op, 'parameters']) as unknown[]) ?? [];
    for (let i = list.length - 1; i >= 0; i--) {
      const p = list[i];
      if (isRecord(p) && p.in === 'path' && !wanted.includes(String(p.name))) this.ed.del([...op, 'parameters', i]);
    }
    this.tidy([...op, 'parameters']);
    const now = [...((this.ed.get([...op, 'parameters']) as unknown[]) ?? []), ...shared].filter(isRecord);
    // (one behind a $ref may be the one: it is not doubled)
    for (const name of wanted)
      if (!now.some((p) => (p.in === 'path' && p.name === name) || (typeof p.$ref === 'string' && p.$ref.toLowerCase().includes(name.toLowerCase()))))
        this.ed.push([...op, 'parameters'], { name, in: 'path', required: true, schema: { type: 'string' } });
  }

  private parameter(o: OpAt, name: string, place: string): At | undefined {
    const op = this.operation(o);
    for (const at of [
      [...op, 'parameters'],
      ['paths', o.path, 'parameters'],
    ] as At[]) {
      const i = ((this.ed.get(at) as unknown[]) ?? []).findIndex((p) => isRecord(p) && p.name === name && (p.in ?? 'query') === place);
      if (i >= 0) return [...at, i];
    }
    return undefined;
  }

  /** The media type that is shown, given another name or a type. */
  private content(at: At, set: { media?: string; type?: string | null }, first: string): void {
    const now = this.ed.get(at) as Json | undefined;
    const all = Object.keys(now ?? {});
    let media = all.find((k) => /json/.test(k)) ?? all[0];
    if (set.type === null) return void (this.has(at) && this.ed.del(at));
    if (set.media !== undefined && !/^[\w.+*-]+\/[\w.+*-]+(;.*)?$/.test(set.media)) throw wrong(`"${set.media}" is not a media type such as application/json`);
    if (media && set.media && set.media !== media) {
      if (all.includes(set.media)) throw wrong(`${set.media} is there already`);
      this.ed.rename([...at, media], set.media);
      media = set.media;
    }
    media ??= set.media ?? first;
    if (set.type !== undefined || !all.length) this.retype([...at, media, 'schema'], set.type ?? 'object');
  }

  apply(e: DesignEdit): void {
    const { ed } = this;
    switch (e.op) {
      case 'set-info':
        if (e.title !== undefined) {
          if (!e.title.trim()) throw wrong('An API definition needs a title');
          ed.set(['info', 'title'], e.title);
        }
        if (e.version !== undefined) {
          if (!e.version.trim()) throw wrong('An API definition needs a version');
          ed.set(['info', 'version'], e.version);
        }
        return this.put(['info', 'description'], e.description);
      case 'set-servers': {
        const servers = e.servers.filter((s) => s.url?.trim());
        if (servers.length)
          ed.set(
            ['servers'],
            servers.map((s) => ({ url: s.url.trim(), ...(text(s.description) ? { description: String(s.description) } : {}) })),
          );
        else if (this.has(['servers'])) ed.del(['servers']);
        return;
      }
      case 'add-operation': {
        this.address(e.method, e.path);
        const at = this.placeOf(e.path, e.method);
        if (this.has(at)) throw wrong(`${e.method.toUpperCase()} ${e.path} is there already`);
        const taken = new Set<unknown>();
        for (const item of Object.values((ed.get(['paths']) as Json) ?? {})) for (const o of pathOperations(item)) taken.add(o.op.operationId);
        const base =
          e.method.toLowerCase() +
          e.path
            .split(/[^A-Za-z0-9]+/)
            .filter(Boolean)
            .map((w) => w[0]!.toUpperCase() + w.slice(1))
            .join('');
        let id = base;
        for (let i = 2; taken.has(id); i++) id = `${base}${i}`;
        if (!isRecord(ed.get(['paths']))) ed.set(['paths'], {});
        ed.set(at, { operationId: id, ...(text(e.summary) ? { summary: String(e.summary) } : {}), ...(text(e.tag) ? { tags: [e.tag] } : {}), responses: { 200: { description: 'OK' } } });
        return this.matchPath(at, e.path);
      }
      case 'set-operation': {
        const at = this.operation(e);
        for (const k of ['summary', 'description', 'operationId'] as const) this.put([...at, k], e.set[k]);
        if (e.set.tag !== undefined) {
          const rest = ((ed.get([...at, 'tags']) as unknown[]) ?? []).slice(1);
          if (text(e.set.tag)) ed.set([...at, 'tags'], [e.set.tag, ...rest]);
          else if (this.has([...at, 'tags'])) ed.del([...at, 'tags']);
        }
        return this.flag([...at, 'deprecated'], e.set.deprecated);
      }
      case 'move-operation': {
        const at = this.operation(e);
        const method = e.to.method ?? e.method;
        const path = e.to.path ?? e.path;
        this.address(method, path);
        const to = this.placeOf(path, method);
        if (to.join('\n') === at.join('\n')) return;
        if (this.has(to)) throw wrong(`${method.toUpperCase()} ${path} is there already`);
        if (path === e.path && to.length === at.length) return ed.rename(at, String(to.at(-1)));
        // (what stood on the old path for all its methods goes along)
        const onPath = ((ed.get(['paths', e.path, 'parameters']) as unknown[]) ?? []).filter(isRecord);
        const op = ed.get(at) as Json;
        ed.del(at);
        if (path === e.path) {
          ed.set(to, op);
          return this.tidyPath(path);
        }
        this.tidyPath(e.path);
        const own = (Array.isArray(op.parameters) ? op.parameters : []) as Json[];
        // (a shared one has no name of its own here: two of them are the same only when they point at the same place)
        const same = (o: Json, p: Json) => (o.$ref || p.$ref ? o.$ref === p.$ref : o.name === p.name && o.in === p.in);
        const all = [...own, ...onPath.filter((p) => !own.some((o) => same(o as Json, p)))];
        ed.set(to, { ...op, ...(all.length ? { parameters: all } : {}) });
        return this.matchPath(to, path);
      }
      case 'rename-path': {
        this.address(undefined, e.to);
        const item = ed.get(['paths', e.path]);
        if (!isRecord(item)) throw wrong(`There is no path ${e.path} in the document`, ...this.like(e.path));
        if (e.to === e.path) return;
        if (this.has(['paths', e.to])) throw wrong(`${e.to} is there already`, 'Move the operations to it one by one.');
        ed.rename(['paths', e.path], e.to);
        const before = inPath(e.path);
        const after = inPath(e.to);
        const lists: At[] = [['paths', e.to, 'parameters'], ...pathOperations(item).map((o): At => ['paths', e.to, ...o.at, 'parameters'])];
        // the same places with other names: the parameters are renamed; otherwise they follow the path
        if (before.length === after.length) {
          for (const at of lists)
            for (const [i, p] of ((ed.get(at) as unknown[]) ?? []).entries())
              if (isRecord(p) && p.in === 'path' && before.includes(String(p.name))) ed.set([...at, i, 'name'], after[before.indexOf(String(p.name))]);
          return;
        }
        const onPath = (ed.get(lists[0]!) as unknown[]) ?? [];
        for (let i = onPath.length - 1; i >= 0; i--) if (isRecord(onPath[i]) && (onPath[i] as Json).in === 'path' && !after.includes(String((onPath[i] as Json).name))) ed.del([...lists[0]!, i]);
        this.tidy(lists[0]!);
        for (const o of pathOperations(item)) this.matchPath(['paths', e.to, ...o.at], e.to);
        return;
      }
      case 'delete-operation': {
        ed.del(this.operation(e));
        return this.tidyPath(e.path);
      }
      case 'set-parameter': {
        const set = e.set ?? {};
        const name = (set.name ?? e.name).trim();
        const place = set.in ?? e.in;
        if (!name) throw wrong('A parameter needs a name');
        if (!PLACES.includes(place as 'query')) throw wrong(`A parameter is in ${PLACES.join(', ')}, not "${place}"`);
        if (place === 'path' && !inPath(e.path).includes(name)) throw wrong(`The path ${e.path} has no {${name}}`, `Write it into the path first: ${e.path.replace(/\/$/, '')}/{${name}}.`);
        const found = this.parameter(e, e.name, e.in);
        if ((name !== e.name || place !== e.in || !found) && this.parameter(e, name, place)) throw wrong(`${e.method.toUpperCase()} ${e.path} has a ${place} parameter ${name} already`);
        if (!found) {
          ed.push([...this.operation(e), 'parameters'], {
            name,
            in: place,
            ...(set.required || place === 'path' ? { required: true } : {}),
            ...(text(set.description) ? { description: String(set.description) } : {}),
            schema: this.schemaOf(set.type ?? 'string'),
          });
          return;
        }
        if (name !== e.name) ed.set([...found, 'name'], name);
        if (place !== e.in) ed.set([...found, 'in'], place);
        this.put([...found, 'description'], set.description);
        this.flag([...found, 'required'], place === 'path' ? true : set.required);
        return this.retype([...found, 'schema'], set.type);
      }
      case 'delete-parameter': {
        const at = this.parameter(e, e.name, e.in) ?? this.sharedParameter(e);
        if (!at) throw wrong(`${e.method.toUpperCase()} ${e.path} has no ${e.in} parameter ${e.name}`);
        if (e.in === 'path' && inPath(e.path).includes(e.name)) throw wrong(`{${e.name}} is in the path, so the operation needs it`, 'Take it out of the path instead.');
        ed.del(at);
        return this.tidy(at.slice(0, -1));
      }
      case 'set-body': {
        const at: At = [...this.operation(e), 'requestBody'];
        const now = ed.get(at);
        if (isRecord(now) && now.$ref) throw wrong('The body is a shared one (components/requestBodies): change it in the Definition tab');
        if (!isRecord(now)) ed.set(at, { required: e.set.required ?? true, content: {} });
        this.content([...at, 'content'], e.set, 'application/json');
        this.put([...at, 'description'], e.set.description);
        return this.flag([...at, 'required'], e.set.required);
      }
      case 'delete-body': {
        const at: At = [...this.operation(e), 'requestBody'];
        if (this.has(at)) ed.del(at);
        return;
      }
      case 'set-response': {
        const op = this.operation(e);
        const set = e.set ?? {};
        const status = set.status ?? e.status;
        for (const s of [status, e.status]) if (!/^([1-5]\d\d|[1-5]XX|default)$/.test(s)) throw wrong(`"${s}" is not a status: 200, 4XX or default`);
        const at: At = [...op, 'responses', e.status];
        const now = ed.get(at);
        if (isRecord(now) && now.$ref) {
          if (set.status === undefined || Object.keys(set).length > 1) throw wrong('The response is a shared one (components/responses): change it in the Definition tab');
        }
        if (status !== e.status && this.has([...op, 'responses', status])) throw wrong(`The response ${status} is there already`);
        const to: At = [...op, 'responses', status];
        if (now === undefined) ed.set(to, { description: text(set.description) ?? WORDS_OF_STATUS[status] ?? 'Response' });
        else if (status !== e.status) ed.rename(at, status);
        // (a response must have a description)
        if (set.description !== undefined && now !== undefined) ed.set([...to, 'description'], text(set.description) ?? WORDS_OF_STATUS[status] ?? 'Response');
        if (set.type !== undefined || set.media !== undefined) this.content([...to, 'content'], set, 'application/json');
        return;
      }
      case 'delete-response': {
        const at: At = [...this.operation(e), 'responses'];
        if (!this.has([...at, e.status])) throw wrong(`${e.method.toUpperCase()} ${e.path} has no response ${e.status}`);
        if (Object.keys(ed.get(at) as Json).length === 1) throw wrong('An operation needs one response at least');
        return ed.del([...at, e.status]);
      }
      case 'set-schema': {
        const set = e.set ?? {};
        const name = (set.name ?? e.name).trim();
        if (!/^[A-Za-z0-9._-]+$/.test(name)) throw wrong(`"${name}" is not a schema name: letters, digits, . _ - and no blanks`);
        if (Object.hasOwn(WORDS, name)) throw wrong(`${name} is the name of a type: give the schema another one`);
        const at: At = ['components', 'schemas', name];
        if (!this.has(['components', 'schemas', e.name])) {
          if (this.has(at)) throw wrong(`There is no schema ${e.name}`);
          ed.set(at, { type: 'object', ...(text(set.description) ? { description: String(set.description) } : {}), properties: {} });
          return;
        }
        if (name !== e.name) {
          if (this.has(at)) throw wrong(`There is a schema ${name} already`);
          ed.rename(['components', 'schemas', e.name], name);
          ed.mapText((s) => {
            const to = schemaRef(s);
            return to?.name === e.name ? `${REF}${name}${to.rest}` : s;
          });
        }
        return this.put([...at, 'description'], set.description);
      }
      case 'delete-schema': {
        if (!this.has(['components', 'schemas', e.name])) throw wrong(`There is no schema ${e.name}`);
        const users = usersOf(ed.get([]) as Json, e.name);
        if (users.length) throw wrong(`${e.name} is used by ${users.slice(0, 4).join(', ')}${users.length > 4 ? ` and ${users.length - 4} more` : ''}`, 'Give them another type first.');
        ed.del(['components', 'schemas', e.name]);
        this.tidy(['components', 'schemas']);
        return this.tidy(['components']);
      }
      case 'set-property': {
        const schema: At = ['components', 'schemas', e.schema];
        const s = ed.get(schema);
        if (!isRecord(s)) throw wrong(`There is no schema ${e.schema}`);
        if (s.$ref || s.allOf || s.oneOf || s.anyOf || (s.type !== undefined && ![s.type].flat().includes('object'))) throw wrong(`${e.schema} is no plain object: change it in the Definition tab`);
        const set = e.set ?? {};
        const name = (set.name ?? e.name).trim();
        if (!name) throw wrong('A field needs a name');
        const at: At = [...schema, 'properties', name];
        const isNew = !this.has([...schema, 'properties', e.name]);
        if ((name !== e.name || isNew) && this.has(at)) throw wrong(`${e.schema} has a field ${name} already`);
        const required = ((ed.get([...schema, 'required']) as unknown[]) ?? []).map(String);
        if (isNew) ed.set(at, this.schemaOf(set.type ?? 'string'));
        else {
          if (name !== e.name) {
            ed.rename([...schema, 'properties', e.name], name);
            if (required.includes(e.name)) ed.set([...schema, 'required', required.indexOf(e.name)], name);
          }
          this.retype(at, set.type);
        }
        if (set.nullable !== undefined && set.nullable !== nullIn(ed.get(at) as Json)) ed.set(at, this.shaped(ed.get(at) as Json, set.nullable));
        if (set.enum !== undefined) this.choices(at, set.enum);
        this.describe(at, set.description);
        if (set.required !== undefined) {
          const list = ((ed.get([...schema, 'required']) as unknown[]) ?? []).map(String);
          if (set.required && !list.includes(name)) ed.push([...schema, 'required'], name);
          if (!set.required && list.includes(name)) {
            ed.del([...schema, 'required', list.indexOf(name)]);
            this.tidy([...schema, 'required']);
          }
        }
        return;
      }
      case 'delete-property': {
        const schema: At = ['components', 'schemas', e.schema];
        if (!this.has([...schema, 'properties', e.name])) throw wrong(`${e.schema} has no field ${e.name}`);
        ed.del([...schema, 'properties', e.name]);
        const list = ((ed.get([...schema, 'required']) as unknown[]) ?? []).map(String);
        if (list.includes(e.name)) ed.del([...schema, 'required', list.indexOf(e.name)]);
        return this.tidy([...schema, 'required']);
      }
      default:
        throw wrong(`There is no edit "${String((e as { op?: unknown }).op)}"`, `Edits: ${DESIGN_EDITS.join(', ')}.`);
    }
  }

  /** A field's choices: numbers for a number, texts otherwise. */
  private choices(at: At, list: string[] | null): void {
    const values = (list ?? []).map((v) => v.trim()).filter(Boolean);
    if (!values.length) return void (this.has([...at, 'enum']) && this.ed.del([...at, 'enum']));
    const word = wordOf({ ...(this.ed.get(at) as Json), enum: undefined }) ?? '';
    const type = WORDS[word]?.type;
    if (type !== 'string' && type !== 'integer' && type !== 'number') throw wrong('Only a text or a number has a list of choices');
    const out = values.map((v) => {
      if (type === 'string') return v;
      const n = Number(v);
      if (!Number.isFinite(n) || (type === 'integer' && !Number.isInteger(n))) throw wrong(`"${v}" is no ${type}`);
      return n;
    });
    this.ed.set([...at, 'enum'], nullIn(this.ed.get(at) as Json) ? [...out, null] : out);
  }

  /** A parameter behind a $ref, by the name it has there. */
  private sharedParameter(e: OpAt & { name: string; in: string }): At | undefined {
    const at: At = [...this.operation(e), 'parameters'];
    const i = ((this.ed.get(at) as unknown[]) ?? []).findIndex((p) => {
      const shared = sharedName(p);
      const target = shared && (this.ed.get(['components', 'parameters', shared]) as Json | undefined);
      return target && target.name === e.name && target.in === e.in;
    });
    return i >= 0 ? [...at, i] : undefined;
  }
}
const one = <T>(l: T[]): T | T[] => (l.length === 1 ? l[0]! : l);

const WORDS_OF_STATUS: Record<string, string> = {
  200: 'OK',
  201: 'Created',
  202: 'Accepted',
  204: 'No content',
  301: 'Moved',
  302: 'Found',
  304: 'Not modified',
  400: 'Bad request',
  401: 'Not signed in',
  403: 'Not allowed',
  404: 'Not found',
  409: 'Conflict',
  412: 'Precondition failed',
  415: 'Unsupported media type',
  422: 'Invalid content',
  429: 'Too many requests',
  500: 'Server error',
  502: 'Bad gateway',
  503: 'Not available',
  default: 'Any other answer',
};

/** Where a schema is used, in words: `GET /pets`, `schema Owner`. */
function usersOf(doc: Json, self: string): string[] {
  const out = new Set<string>();
  const walk = (o: unknown, at: string[]): void => {
    if (!o || typeof o !== 'object') return;
    for (const [k, v] of Object.entries(o)) {
      if (typeof v === 'string' && schemaRef(v)?.name === self) {
        const [a, b, c0, d0] = at;
        const c = c0 === 'additionalOperations' ? d0 : c0;
        if (a === 'components' && b === 'schemas' && c === self) continue;
        out.add(a === 'paths' ? `${c && (isOpenApiMethod(c) || c !== c0) ? `${c !== c0 ? c : c.toUpperCase()} ` : ''}${b}` : a === 'components' ? `${b === 'schemas' ? 'schema' : b} ${c}` : at.join('/'));
      } else walk(v, [...at, k]);
    }
  };
  walk(doc, []);
  return [...out];
}

/** The document's text after the edits, all of them or none: the first that cannot be made is said, with its number when there are several. */
export function editSpec(source: string, edits: DesignEdit[]): string {
  const doc = parsed(source);
  if (!Array.isArray(edits) || !edits.length) throw wrong('Say what to change: a list of edits', `Edits: ${DESIGN_EDITS.join(', ')}.`);
  const ed = specEditor(source, source.trim().startsWith('{'));
  const d = new Designer(ed, String(doc.openapi));
  for (const [i, e] of edits.entries())
    try {
      if (!isRecord(e)) throw wrong('An edit is a map with op:');
      d.apply(e);
    } catch (x) {
      if (x instanceof ApsError && edits.length > 1) throw new ApsError(x.kind, `Edit ${i + 1} (${String((e as Json)?.op)}): ${x.message}`, { suggestions: x.suggestions });
      if (x instanceof ApsError) throw x;
      throw wrong(`Edit ${i + 1} (${String((e as Json)?.op)}) lacks something it needs: ${(x as Error).message}`);
    }
  return ed.text();
}

/** A new, empty document. */
export const newSpec = (title: string): string => `openapi: 3.1.0\ninfo:\n  title: ${JSON.stringify(title)}\n  version: 0.1.0\npaths: {}\n`;

/** Make an API definition in specs/, named after its title (`Orders API` → specs/orders-api.yaml, or `-2` when that is taken); its path. */
export function createSpecFile(store: WorkspaceStore, title: string): string {
  const name = String(title ?? '').trim();
  if (!name) throw wrong('Give the API definition a name');
  if (name.length > 200) throw wrong('The name is longer than 200 characters');
  const base = name.toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'api';
  let path = `specs/${checkFileName(`${base}.yaml`)}`;
  for (let i = 2; existsSync(store.safePath(path)); i++) path = `specs/${base}-${i}.yaml`;
  mkdirSync(dirname(store.safePath(path)), { recursive: true });
  atomicWrite(store.safePath(path), newSpec(name));
  return path;
}

/** Make the edits in an API definition of the workspace. */
export function editSpecFile(store: WorkspaceStore, rel: string, edits: DesignEdit[]): { path: string; text: string } {
  const path = checkKindPath(rel, 'specs');
  const file = store.safePath(path);
  if (!/\.(ya?ml|json)$/i.test(path) || !existsSync(file)) throw new ApsError('ConfigurationError', `No API definition ${path}`, { suggestions: ['Definitions are files in specs/, for example specs/orders.yaml.'] });
  const text = editSpec(readFileSync(file, 'utf8'), edits);
  atomicWrite(file, text);
  return { path, text };
}
