// Breaking changes between two versions of a GraphQL schema or a proto file, in the shape of the OpenAPI comparison.
import { describe, expect, it } from 'vitest';
import { graphql, buildSchema, getIntrospectionQuery } from 'graphql';
import { definitionKind, diffDefinitions, diffGraphQL, diffProto } from '../../packages/core/src/index.js';

const GQL_OLD = `
type Query { pet(id: ID!): Pet pets(tag: Tag): [Pet!]! }
type Mutation { addPet(input: NewPet!): Pet! }
type Pet { id: ID! name: String tag: Tag owner: Owner }
type Owner { id: ID! email: String }
input NewPet { name: String! tag: Tag }
enum Tag { DOG CAT }
`;
const GQL_NEW = `
type Query { pet(id: ID!, version: Int!): Pet search(text: String!): [Pet!]! }
type Mutation { addPet(input: NewPet!): Pet! }
type Pet { id: ID! name: Int tag: Tag age: Int owner: Owner @deprecated(reason: "use ownerId") }
type Owner { id: ID! email: String }
type Clinic { id: ID! }
input NewPet { name: String! tag: Tag chip: String! }
enum Tag { DOG BIRD }
`;

describe('telling the three kinds apart', () => {
  it('by the text, and by the file name when there is one', () => {
    expect(definitionKind('openapi: 3.1.0\npaths: {}')).toBe('openapi');
    expect(definitionKind('{"swagger":"2.0","paths":{}}')).toBe('openapi');
    expect(definitionKind(GQL_OLD)).toBe('graphql');
    expect(definitionKind('{"data":{"__schema":{"types":[]}}}')).toBe('graphql');
    expect(definitionKind('syntax = "proto3";\npackage shop;\nmessage A {}')).toBe('proto');
    expect(definitionKind('// no syntax line\npackage shop;\nservice S { rpc Get (A) returns (A); }\nmessage A {}')).toBe('proto');
    expect(definitionKind('anything', 'api/shop.proto')).toBe('proto');
    // a proto file with neither a syntax line nor a package is still one (its enum once read as a GraphQL enum)
    expect(definitionKind('enum Status {\n  UNKNOWN = 0;\n  PAID = 1;\n}\nmessage Order {\n  string id = 1;\n  Status status = 2 [deprecated = true];\n}')).toBe('proto');
    expect(definitionKind('enum Tag { DOG CAT }\ntype Query { pets(first: Int = 10): [String] }')).toBe('graphql');
    expect(definitionKind('anything', 'schema.graphqls')).toBe('graphql');
    // an OpenAPI document that describes a "type" field is still OpenAPI
    expect(definitionKind('openapi: 3.0.0\ninfo:\n  title: x\npaths:\n  /a:\n    get:\n      responses: {}\ncomponents:\n  schemas:\n    A:\n      type: object')).toBe('openapi');
  });
});

describe('GraphQL', () => {
  it('what breaks a client, what may surprise one, and what was only added', async () => {
    const d = await diffGraphQL(GQL_OLD, GQL_NEW);
    expect(d.breaking.map((c) => `${c.kind} ${c.where}`).sort()).toEqual(['field-changed-kind Pet.name', 'field-removed Query.pets', 'required-arg-added Query.pet', 'required-input-field-added NewPet.chip', 'value-removed-from-enum Tag.CAT'].sort());
    expect(d.breaking.find((c) => c.kind === 'field-removed')).toEqual({ level: 'breaking', kind: 'field-removed', where: 'Query.pets', message: 'Query.pets was removed' });
    const others = d.nonBreaking.map((c) => `${c.kind} ${c.where}`);
    expect(others).toContain('value-added-to-enum Tag.BIRD');
    expect(others).toContain('type-added Clinic');
    expect(others).toContain('field-added Pet.age');
    expect(others).toContain('field-added Query.search');
    expect(others).toContain('field-deprecated Pet.owner');
    // the fields of a new type are said by the type, a new required input field by the breaking change
    expect(others).not.toContain('field-added Clinic.id');
    expect(others).not.toContain('field-added NewPet.chip');
    expect(d.operations).toEqual({ old: 3, new: 3, added: 1, removed: 1 });
  });

  it('reads an introspection result, and the same schema twice has no changes', async () => {
    const intro = JSON.stringify(await graphql({ schema: buildSchema(GQL_OLD), source: getIntrospectionQuery() }));
    const same = await diffGraphQL(intro, GQL_OLD);
    expect([same.breaking, same.nonBreaking]).toEqual([[], []]);
    const d = await diffDefinitions(intro, GQL_NEW);
    expect(d.kind).toBe('graphql');
    expect(d.breaking.length).toBe(5);
  });

  it('a schema that cannot be read says which side', async () => {
    await expect(diffGraphQL('type Query {', GQL_NEW)).rejects.toThrow(/The previous GraphQL schema can't be read/);
    await expect(diffGraphQL(GQL_OLD, 'type Query { a: Missing }')).rejects.toThrow(/The new GraphQL schema can't be read/);
  });
});

const PROTO_OLD = `
syntax = "proto3";
package shop.v1;
service Orders {
  rpc Get (GetOrder) returns (Order);
  rpc Watch (GetOrder) returns (stream Order);
  rpc Cancel (GetOrder) returns (Order);
}
service Legacy { rpc Ping (GetOrder) returns (Order); }
message GetOrder { string id = 1; }
message Order {
  string id = 1;
  int32 quantity = 2;
  repeated string tags = 3;
  Status status = 4;
  string note = 5;
  string coupon = 6;
  oneof payment { string card = 7; string iban = 8; }
  map<string, string> labels = 9;
}
message Dropped { string a = 1; }
enum Status { UNKNOWN = 0; OPEN = 1; PAID = 2; }
`;
const PROTO_NEW = `
syntax = "proto3";
package shop.v1;
service Orders {
  rpc Get (GetOrder) returns (OrderView);
  rpc Watch (GetOrder) returns (Order);
  rpc List (GetOrder) returns (stream Order);
}
service Billing { rpc Charge (GetOrder) returns (Order); }
message GetOrder { string id = 1; }
message OrderView { string id = 1; }
message Order {
  reserved 6;
  string order_id = 1;
  int64 quantity = 2;
  string tags = 3;
  Status status = 4;
  string note = 15;
  oneof payment { string card = 7; }
  string iban = 8;
  map<string, string> labels = 9;
  string currency = 10 [deprecated = true];
}
enum Status { UNKNOWN = 0; OPEN = 1; PAID = 3; CLOSED = 4; }
`;

describe('Protocol Buffers', () => {
  it('what breaks a client built from the old file', () => {
    const d = diffProto(PROTO_OLD, PROTO_NEW);
    expect(d.breaking.map((c) => `${c.kind} ${c.where}: ${c.message}`).sort()).toEqual(
      [
        'field-renamed shop.v1.Order.id: field 1 renamed to order_id (JSON and generated code use the name)',
        'field-type-changed shop.v1.Order.quantity: type changed from int32 to int64',
        'field-type-changed shop.v1.Order.tags: type changed from repeated string to string',
        'field-number-changed shop.v1.Order.note: field number changed from 5 to 15',
        'field-removed shop.v1.Order.coupon: field 6 removed (its number is reserved)',
        'field-oneof-changed shop.v1.Order.iban: moved out of oneof payment',
        'message-removed shop.v1.Dropped: message removed',
        'enum-value-number-changed shop.v1.Status.PAID: number changed from 2 to 3',
        'service-removed shop.v1.Legacy: service removed',
        'method-removed shop.v1.Orders.Cancel: method removed',
        'method-response-changed shop.v1.Orders.Get: response changed from Order to OrderView',
        'method-streaming-changed shop.v1.Orders.Watch: the response is no longer a stream',
      ].sort(),
    );
    expect(d.nonBreaking.map((c) => `${c.kind} ${c.where}`).sort()).toEqual(['enum-value-added shop.v1.Status.CLOSED', 'field-added shop.v1.Order.currency', 'message-added shop.v1.OrderView', 'method-added shop.v1.Billing.Charge', 'method-added shop.v1.Orders.List', 'service-added shop.v1.Billing'].sort());
    // the methods of a removed service are said by the service
    expect(d.operations).toEqual({ old: 4, new: 4, added: 2, removed: 2 });
  });

  it('two types with the same last name are not one type; a type of another file is known by its name', () => {
    const file = (money: string, status: string, rpc: string) => `syntax = "proto3";
package shop;
import "common.proto";
message Billing { message Money { int64 cents = 1; } message Status { bool paid = 1; } }
message Common { message Money { string text = 1; } message Status { int32 code = 1; } }
message Order { ${money} total = 1; ${status} status = 2; other.Thing thing = 3; int32 n = 4; }
service Orders { rpc Get (${rpc}) returns (Order); }`;
    const d = diffProto(file('Billing.Money', 'Billing.Status', 'Billing.Money'), file('Common.Money', 'shop.Common.Status', 'Common.Money'));
    expect(d.breaking.map((c) => `${c.kind} ${c.where}`).sort()).toEqual(['field-type-changed shop.Order.status', 'field-type-changed shop.Order.total', 'method-request-changed shop.Orders.Get']);
    // the same type written with and without its package, and a type the file imports, are no change
    expect(diffProto(file('Billing.Money', 'Billing.Status', 'Billing.Money'), file('shop.Billing.Money', '.shop.Billing.Status', 'shop.Billing.Money').replace('other.Thing', 'Thing')).breaking).toEqual([]);
    // a scalar that becomes a message of that name's end is a change
    expect(diffProto('syntax = "proto3"; message A { string v = 1; }', 'syntax = "proto3"; message A { x.string v = 1; }').breaking.map((c) => c.kind)).toEqual(['field-type-changed']);
  });

  it('the same file twice has no changes; a removed field without a reservation says to reserve it', () => {
    const same = diffProto(PROTO_OLD, PROTO_OLD);
    expect([same.breaking, same.nonBreaking]).toEqual([[], []]);
    const d = diffProto('syntax = "proto3"; message A { string a = 1; string b = 2; }', 'syntax = "proto3"; message A { string a = 1; }');
    expect(d.breaking).toEqual([{ level: 'breaking', kind: 'field-removed', where: 'A.b', message: 'field 2 removed: reserve its number so it is not used again' }]);
    expect(() => diffProto('message {', PROTO_NEW)).toThrow(/The previous proto file can't be read/);
  });
});

describe('any of the three', () => {
  it('OpenAPI still goes to the OpenAPI comparison, and two different kinds are refused', async () => {
    const api = (extra: string) => `openapi: 3.0.0\ninfo: { title: t, version: '1' }\npaths:\n  /pets:\n    get:\n      responses: { '200': { description: ok } }\n${extra}`;
    const d = await diffDefinitions(api("  /owners:\n    get:\n      responses: { '200': { description: ok } }\n"), api(''));
    expect(d.kind).toBe('openapi');
    expect(d.breaking.map((c) => c.kind)).toEqual(['operation-removed']);
    expect((await diffDefinitions(PROTO_OLD, PROTO_NEW, { old: 'a.proto', new: 'b.proto' })).kind).toBe('proto');
    await expect(diffDefinitions(GQL_OLD, PROTO_NEW)).rejects.toThrow(/not the same kind: the previous one is graphql, the new one proto/);
  });
});
