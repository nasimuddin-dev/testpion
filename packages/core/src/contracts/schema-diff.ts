import type { GraphQLSchema } from 'graphql';
import type * as protobuf from 'protobufjs';
import { ApsError } from '../errors.js';
import { diffOpenApi, type ApiChange, type OpenApiDiff } from '../openapi/diff.js';
import { protobufLib } from '../protocols/grpc/grpc-libs.js';

/**
 * Breaking-change reports for the two other kinds of API definition, in the shape of the OpenAPI one (openapi/diff.ts), so
 * one command, one MCP tool and one CI gate read all three:
 *
 * - GraphQL: two schemas (SDL, or an introspection result as JSON);
 * - Protocol Buffers: two `.proto` files (the messages, enums and services a gRPC client is built from).
 *
 * Breaking means an existing client can fail. `operations` counts what clients call: the root fields of a GraphQL schema,
 * the rpc methods of a proto file.
 */

export type DefinitionKind = 'openapi' | 'graphql' | 'proto';

/** What a definition text is: a proto file, a GraphQL schema, else an OpenAPI / Swagger document. */
export function definitionKind(text: string, name = ''): DefinitionKind {
  if (/\.proto$/i.test(name)) return 'proto';
  if (/\.(graphql|graphqls|gql)$/i.test(name)) return 'graphql';
  const t = text.replace(/^﻿/, '').trimStart();
  if (/^\{/.test(t)) return /"__schema"\s*:/.test(t.slice(0, 4000)) ? 'graphql' : 'openapi';
  const head = t.slice(0, 20_000);
  if (/^\s*(openapi|swagger)\s*:/m.test(head)) return 'openapi';
  if (/^\s*syntax\s*=\s*["']proto[23]["']\s*;/m.test(head) || (/^\s*(message|service)\s+\w+\s*\{/m.test(head) && /^\s*(package\s+[\w.]+\s*;|rpc\s+\w+\s*\()/m.test(head))) return 'proto';
  // a proto file without a syntax line and a package: its fields and enum values end in `= 3;`, which no GraphQL schema has
  if (/^\s*(message|enum)\s+\w+\s*\{/m.test(head) && /=\s*-?\d+\s*(\[[^\]\n]*\]\s*)?;/.test(head)) return 'proto';
  if (/^\s*(extend\s+)?(type|schema|interface|input|enum|union|scalar|directive)\s+@?\w*/m.test(head) && !/^\s*paths\s*:/m.test(head)) return 'graphql';
  return 'openapi';
}

/* ------------------------------------------------------------------ GraphQL */

async function graphqlSchema(text: string, side: string): Promise<GraphQLSchema> {
  const g = await import('graphql');
  try {
    const t = text.trim();
    if (t.startsWith('{')) {
      const j = JSON.parse(t) as { data?: { __schema?: unknown }; __schema?: unknown };
      const intro = j.data?.__schema ? j.data : j;
      return g.buildClientSchema(intro as never);
    }
    return g.buildSchema(t, { assumeValidSDL: false });
  } catch (e) {
    throw new ApsError('ValidationError', `The ${side} GraphQL schema can't be read: ${(e as Error).message.slice(0, 300)}`, { suggestions: ['Give the schema as SDL (type Query { … }) or as the JSON of an introspection query.'] });
  }
}

const kindOf = (type: string): string => type.toLowerCase().replace(/_/g, '-');
/**
 * Where a graphql-js change description is about: `Query.pets was removed.` → `Query.pets`; `CAT was removed from enum type Tag.`
 * → `Tag.CAT`; `A required field chip on input type NewPet was added.` → `NewPet.chip`; `A required arg v on Query.pet was added.`
 * → `Query.pet`.
 */
function split(description: string): { where: string; message: string } {
  const message = description.replace(/\.$/, '');
  const member = /^(\w+) was (?:removed from|added to) (?:enum|union) type (\w+)/.exec(description);
  if (member) return { where: `${member[2]}.${member[1]}`, message };
  const input = /^An? (?:required|optional) field (\w+) on input type (\w+)/.exec(description);
  if (input) return { where: `${input[2]}.${input[1]}`, message };
  const arg = /^An? (?:required|optional) arg \w+ on (\w+\.\w+)/.exec(description);
  if (arg) return { where: arg[1]!, message };
  return { where: /^([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?)/.exec(description)?.[1] ?? '', message };
}

/** Compare two GraphQL schemas (SDL or introspection JSON). */
export async function diffGraphQL(oldText: string, newText: string): Promise<OpenApiDiff> {
  const g = await import('graphql');
  const a = await graphqlSchema(oldText, 'previous');
  const b = await graphqlSchema(newText, 'new');
  const breaking: ApiChange[] = g.findBreakingChanges(a, b).map((c) => ({ level: 'breaking', kind: kindOf(c.type), ...split(c.description) }));
  // "dangerous": an existing client still works, but may meet something it does not know (a new enum value, a new union member)
  const nonBreaking: ApiChange[] = g.findDangerousChanges(a, b).map((c) => ({ level: 'non-breaking', kind: kindOf(c.type), ...split(c.description) }));
  const fieldsOf = (s: GraphQLSchema) => {
    const out = new Map<string, { deprecated: boolean }>();
    for (const t of Object.values(s.getTypeMap())) {
      if (t.name.startsWith('__') || !(g.isObjectType(t) || g.isInterfaceType(t) || g.isInputObjectType(t))) continue;
      for (const f of Object.values(t.getFields())) out.set(`${t.name}.${f.name}`, { deprecated: !!(f as { deprecationReason?: string | null }).deprecationReason });
    }
    return out;
  };
  const fa = fieldsOf(a);
  const fb = fieldsOf(b);
  const typesA = new Set(Object.keys(a.getTypeMap()));
  for (const name of Object.keys(b.getTypeMap())) if (!name.startsWith('__') && !typesA.has(name)) nonBreaking.push({ level: 'non-breaking', kind: 'type-added', where: name, message: `${name} was added` });
  for (const [k, f] of fb) {
    const was = fa.get(k);
    if (!was) {
      // a new field of a new type is said by the type; a new required input field is already breaking
      if (typesA.has(k.split('.')[0]!) && !breaking.some((c) => c.where === k)) nonBreaking.push({ level: 'non-breaking', kind: 'field-added', where: k, message: `${k} was added` });
    } else if (!was.deprecated && f.deprecated) nonBreaking.push({ level: 'non-breaking', kind: 'field-deprecated', where: k, message: `${k} was deprecated` });
  }
  const roots = (s: GraphQLSchema) => new Set([s.getQueryType(), s.getMutationType(), s.getSubscriptionType()].flatMap((t) => (t ? Object.keys(t.getFields()).map((f) => `${t.name}.${f}`) : [])));
  const ra = roots(a);
  const rb = roots(b);
  return { breaking, nonBreaking, operations: { old: ra.size, new: rb.size, added: [...rb].filter((x) => !ra.has(x)).length, removed: [...ra].filter((x) => !rb.has(x)).length } };
}

/* ------------------------------------------------------------------ Protocol Buffers */

interface ProtoShape {
  messages: Map<string, protobuf.Type>;
  enums: Map<string, protobuf.Enum>;
  methods: Map<string, protobuf.Method>;
  services: Set<string>;
}

function protoShape(text: string, side: string): ProtoShape {
  const pb = protobufLib();
  let root: protobuf.Root;
  try {
    root = pb.parse(text, { keepCase: true, alternateCommentMode: true }).root;
  } catch (e) {
    throw new ApsError('ValidationError', `The ${side} proto file can't be read: ${(e as Error).message.slice(0, 300)}`, { suggestions: ['Give one .proto file as text; what it imports is compared by name only.'] });
  }
  const shape: ProtoShape = { messages: new Map(), enums: new Map(), methods: new Map(), services: new Set() };
  const name = (o: protobuf.ReflectionObject) => o.fullName.replace(/^\./, '');
  const walk = (ns: protobuf.NamespaceBase) => {
    for (const o of ns.nestedArray) {
      if (o instanceof pb.Type) shape.messages.set(name(o), o);
      else if (o instanceof pb.Enum) shape.enums.set(name(o), o);
      else if (o instanceof pb.Service) {
        shape.services.add(name(o));
        for (const m of o.methodsArray) shape.methods.set(`${name(o)}.${m.name}`, m);
      }
      if ((o as protobuf.NamespaceBase).nestedArray) walk(o as protobuf.NamespaceBase);
    }
  };
  walk(root);
  return shape;
}

/** A type name as written, without a leading dot (the same type may be written with or without its package). */
const typeName = (t: string): string => t.replace(/^\./, '');
const SCALARS = new Set(['double', 'float', 'int32', 'int64', 'uint32', 'uint64', 'sint32', 'sint64', 'fixed32', 'fixed64', 'sfixed32', 'sfixed64', 'bool', 'string', 'bytes']);
/** The message or enum a type name stands for where it is written (a field's message, a method's service), by its full name; undefined for a scalar and for a type of another file. */
function fullTypeName(at: protobuf.ReflectionObject, type: string): string | undefined {
  if (SCALARS.has(type)) return undefined;
  const pb = protobufLib();
  try {
    return (at.parent as protobuf.NamespaceBase | null)?.lookup(type, [pb.Type, pb.Enum])?.fullName.replace(/^\./, '');
  } catch {
    return undefined;
  }
}
/**
 * Whether two type names, each where it is written, are one type. Types of the file are compared by their full names
 * (`billing.Money` is not `common.Money`, `Order.Status` is not `Payment.Status`); a type of another file is known by its
 * name only, which may be written with or without its package.
 */
function sameType(a: string, at: protobuf.ReflectionObject, b: string, bt: protobuf.ReflectionObject): boolean {
  if (SCALARS.has(a) || SCALARS.has(b)) return a === b;
  const fa = fullTypeName(at, a);
  const fb = fullTypeName(bt, b);
  if (fa !== undefined && fb !== undefined) return fa === fb;
  return typeName(a) === typeName(b) || typeName(a).split('.').pop() === typeName(b).split('.').pop();
}
const label = (f: protobuf.Field): string => (f instanceof protobufLib().MapField ? `map<${(f as protobuf.MapField).keyType}, ${f.type}>` : `${f.repeated ? 'repeated ' : ''}${f.type}`);

/**
 * Compare two `.proto` files. Breaking for a client built from the old file: a message, field, enum value, service or
 * method is gone; a field's number, type or repeated-ness changed, or its name (JSON and generated code use the name);
 * a field moved into or out of a oneof; a field became required; a method's request, response or streaming changed.
 */
export function diffProto(oldText: string, newText: string): OpenApiDiff {
  const a = protoShape(oldText, 'previous');
  const b = protoShape(newText, 'new');
  const breaking: ApiChange[] = [];
  const nonBreaking: ApiChange[] = [];
  const br = (kind: string, where: string, message: string) => breaking.push({ level: 'breaking', kind, where, message });
  const ok = (kind: string, where: string, message: string) => nonBreaking.push({ level: 'non-breaking', kind, where, message });

  for (const [name, m] of a.messages) {
    const n = b.messages.get(name);
    if (!n) {
      br('message-removed', name, 'message removed');
      continue;
    }
    const reserved = new Set<number>((n.reserved ?? []).flatMap((r) => (Array.isArray(r) ? Array.from({ length: Math.min(r[1]! - r[0]! + 1, 10_000) }, (_, i) => r[0]! + i) : [])));
    const byNumber = new Map(n.fieldsArray.map((f) => [f.id, f]));
    const byName = new Map(n.fieldsArray.map((f) => [f.name, f]));
    for (const f of m.fieldsArray) {
      const at = `${name}.${f.name}`;
      const g = byNumber.get(f.id);
      if (!g) {
        const moved = byName.get(f.name);
        if (moved) br('field-number-changed', at, `field number changed from ${f.id} to ${moved.id}`);
        else br('field-removed', at, `field ${f.id} removed${reserved.has(f.id) ? ' (its number is reserved)' : ': reserve its number so it is not used again'}`);
        continue;
      }
      if (g.name !== f.name) br('field-renamed', at, `field ${f.id} renamed to ${g.name} (JSON and generated code use the name)`);
      if (!sameType(f.type, f, g.type, g) || f.repeated !== g.repeated || f instanceof protobufLib().MapField !== g instanceof protobufLib().MapField) br('field-type-changed', at, `type changed from ${label(f)} to ${label(g)}`);
      if (!f.required && g.required) br('field-required', at, 'field is now required');
      if ((f.partOf?.name ?? '') !== (g.partOf?.name ?? '')) br('field-oneof-changed', at, g.partOf ? `moved into oneof ${g.partOf.name}` : `moved out of oneof ${f.partOf!.name}`);
      if (!f.options?.deprecated && g.options?.deprecated) ok('field-deprecated', at, 'deprecated');
    }
    const oldNumbers = new Set(m.fieldsArray.map((f) => f.id));
    const oldNames = new Set(m.fieldsArray.map((f) => f.name));
    for (const g of n.fieldsArray) {
      if (oldNumbers.has(g.id) || oldNames.has(g.name)) continue;
      if (g.required) br('field-required', `${name}.${g.name}`, 'new required field');
      else ok('field-added', `${name}.${g.name}`, `new field ${g.id}`);
    }
  }
  for (const name of b.messages.keys()) if (!a.messages.has(name)) ok('message-added', name, 'message added');

  for (const [name, e] of a.enums) {
    const n = b.enums.get(name);
    if (!n) {
      br('enum-removed', name, 'enum removed');
      continue;
    }
    for (const [value, number] of Object.entries(e.values)) {
      if (!(value in n.values)) br('enum-value-removed', `${name}.${value}`, `value ${number} removed`);
      else if (n.values[value] !== number) br('enum-value-number-changed', `${name}.${value}`, `number changed from ${number} to ${n.values[value]}`);
    }
    for (const value of Object.keys(n.values)) if (!(value in e.values)) ok('enum-value-added', `${name}.${value}`, 'value added');
  }
  for (const name of b.enums.keys()) if (!a.enums.has(name)) ok('enum-added', name, 'enum added');

  for (const name of a.services) if (!b.services.has(name)) br('service-removed', name, 'service removed');
  for (const name of b.services) if (!a.services.has(name)) ok('service-added', name, 'service added');
  let added = 0;
  let removed = 0;
  for (const [name, m] of a.methods) {
    const n = b.methods.get(name);
    if (!n) {
      removed++;
      if (b.services.has(name.slice(0, name.lastIndexOf('.')))) br('method-removed', name, 'method removed');
      continue;
    }
    if (!sameType(m.requestType, m, n.requestType, n)) br('method-request-changed', name, `request changed from ${typeName(m.requestType)} to ${typeName(n.requestType)}`);
    if (!sameType(m.responseType, m, n.responseType, n)) br('method-response-changed', name, `response changed from ${typeName(m.responseType)} to ${typeName(n.responseType)}`);
    if (!!m.requestStream !== !!n.requestStream) br('method-streaming-changed', name, n.requestStream ? 'the request is now a stream' : 'the request is no longer a stream');
    if (!!m.responseStream !== !!n.responseStream) br('method-streaming-changed', name, n.responseStream ? 'the response is now a stream' : 'the response is no longer a stream');
    if (!m.options?.deprecated && n.options?.deprecated) ok('method-deprecated', name, 'deprecated');
  }
  for (const name of b.methods.keys())
    if (!a.methods.has(name)) {
      added++;
      ok('method-added', name, 'method added');
    }
  return { breaking, nonBreaking, operations: { old: a.methods.size, new: b.methods.size, added, removed } };
}

/* ------------------------------------------------------------------ any of the three */

/**
 * Compare two versions of an API definition, whatever it is: OpenAPI / Swagger, a GraphQL schema or a proto file (told from
 * the text, or from the file names when given). Both sides must be the same kind.
 */
export async function diffDefinitions(oldText: string, newText: string, names: { old?: string; new?: string } = {}): Promise<OpenApiDiff & { kind: DefinitionKind }> {
  const ka = definitionKind(oldText, names.old);
  const kb = definitionKind(newText, names.new);
  if (ka !== kb) throw new ApsError('ValidationError', `The two definitions are not the same kind: the previous one is ${ka}, the new one ${kb}`, { suggestions: ['Compare two versions of one definition: two OpenAPI documents, two GraphQL schemas or two proto files.'] });
  const diff = ka === 'graphql' ? await diffGraphQL(oldText, newText) : ka === 'proto' ? diffProto(oldText, newText) : diffOpenApi(oldText, newText);
  return { ...diff, kind: ka };
}
