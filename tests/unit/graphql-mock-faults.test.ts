// A GraphQL mock with a bad day: errors by chance and each first time, in an error status or in a 200, a rate limit, dropped connections.
import { afterEach, describe, expect, it } from 'vitest';
import { describeMockFaults, parseMockFaults, parseSimulation, schemaFromSdl, startGraphQLMockServer, type GraphQLMockRequest, type GraphQLMockServer } from '../../packages/core/src/index.js';

const schema = schemaFromSdl('type Query { patients: [Patient!]! }\ntype Patient { id: ID! name: String! }\ntype Mutation { addPatient(name: String!): Patient }');
let server: GraphQLMockServer | undefined;
const seen: GraphQLMockRequest[] = [];
afterEach(async () => {
  await server?.close();
  server = undefined;
  seen.length = 0;
});
const start = async (faults: Parameters<typeof parseMockFaults>[0]) => (server = await startGraphQLMockServer(schema, { faults: parseMockFaults(faults, true), onRequest: (e) => void seen.push(e) }));
const ask = async (query = 'query Patients { patients { name } }', headers: Record<string, string> = {}) => {
  const r = await fetch(server!.url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ query }) });
  return { status: r.status, headers: r.headers, body: (await r.json()) as { data?: unknown; errors?: Array<{ message: string; extensions?: { code: string } }> } };
};

describe('faults of a GraphQL mock', () => {
  it('answers each request with the error first, then works; who does not come back gave up', async () => {
    await start({ failFirst: 1, retryAfter: 1 });
    const first = await ask();
    expect(first.status).toBe(503);
    expect(first.body).toEqual({ errors: [{ message: 'The mock server answered 503 on purpose (a fault)', extensions: { code: 'MOCK_FAULT' } }] });
    expect(first.headers.get('retry-after')).toBe('1');
    expect(server!.gaveUp).toBe(1);
    const again = await ask();
    expect(again.status).toBe(200);
    expect(again.body.data).toMatchObject({ patients: [{ name: expect.any(String) }, { name: expect.any(String) }] });
    expect({ gaveUp: server!.gaveUp, earlyRetries: server!.earlyRetries }).toEqual({ gaveUp: 0, earlyRetries: 1 });
    // another operation is another request
    expect((await ask('mutation { addPatient(name: "Rex") { id } }')).status).toBe(503);
    expect(seen.map((e) => `${e.status} ${e.example}`)).toEqual(['503 fault', '200 query Patients', '503 fault']);
  });

  it('can say its errors in a 200, as most GraphQL servers do', async () => {
    await start({ errorRate: 100, errorStatus: 200 });
    const r = await ask();
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ errors: [expect.objectContaining({ extensions: { code: 'MOCK_FAULT' } })] });
    expect(() => parseMockFaults({ errorRate: 5, errorStatus: 200 })).toThrow(/400 to 599, not "200"/);
    expect(() => parseMockFaults({ errorRate: 5, errorStatus: 201 }, true)).toThrow(/or 200 for errors in a normal answer, not "201"/);
    expect(describeMockFaults(parseMockFaults({ errorRate: 5, errorStatus: 200 }, true))).toBe('5% answered 200 with errors');
  });

  it('has a rate limit, per client', async () => {
    await start({ rateLimit: '1/60s per client' });
    const ann = { authorization: 'Bearer ann' };
    expect((await ask(undefined, ann)).headers.get('x-ratelimit-remaining')).toBe('0');
    const over = await ask(undefined, ann);
    expect(over.status).toBe(429);
    expect(over.body.errors![0]).toMatchObject({ message: expect.stringMatching(/^The GraphQL mock allows 1 request a minute for each client: try again in \d+ s$/), extensions: { code: 'RATE_LIMITED' } });
    expect((await ask(undefined, { authorization: 'Bearer ben' })).status).toBe(200);
  });

  it('does what a request asks for with x-mock-fault', async () => {
    await start({ errorRate: 100 });
    expect((await ask(undefined, { 'x-mock-fault': 'none' })).status).toBe(200);
    expect((await ask(undefined, { 'x-mock-fault': 'error=200' })).body.errors).toHaveLength(1);
    await expect(ask(undefined, { 'x-mock-fault': 'drop' })).rejects.toThrow();
    expect(seen.at(-1)).toMatchObject({ status: 0, example: 'fault' });
  });

  it('without faults: as before, and what was asked is told', async () => {
    await start({});
    expect((await ask()).status).toBe(200);
    expect((await ask('{ patients { nope } }')).status).toBe(400);
    expect((await ask('{ patients {')).status).toBe(400);
    expect(seen.map((e) => [e.status, e.example])).toEqual([[200, 'query Patients'], [400, 'query patients'], [400, undefined]]);
    expect({ gaveUp: server!.gaveUp, earlyRetries: server!.earlyRetries }).toEqual({ gaveUp: undefined, earlyRetries: undefined });
  });

  it('a simulation gives them to a GraphQL service', () => {
    const def = (faults: string) => parseSimulation(`services: [{ name: catalog, graphql: shop.graphql, faults: ${faults} }]`).services[0]!.faults;
    expect(def('{ errorRate: 10, errorStatus: 200, failFirst: 1 }')).toEqual({ errorRate: 10, errorStatus: 200, failFirst: 1 });
    expect(() => def('{ nope: 1 }')).toThrow(/`faults` has no "nope"/);
  });
});
