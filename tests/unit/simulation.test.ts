// Simulations: several mocks started together from mocks/<name>.simulation.yaml (engine, MCP tool, the app's handlers).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Backend } from '../../apps/desktop/backend/backend.js';
import { createTestPionMcpServer, EnvSecretStore, findSimulation, listSimulations, parseSimulation, simulationText, simulationVariable, startSimulation, WorkspaceManager, type Collection } from '../../packages/core/src/index.js';

const home = mkdtempSync(join(tmpdir(), 'tp-simulation-'));
const events: string[] = [];
const be = new Backend({ appDir: home, emit: (channel: string) => void events.push(channel) });
const api = (id: string, name: string, path: string, body: string): Collection =>
  ({ schemaVersion: '1.0', id, name, version: 1, variables: [], updatedAt: '', items: [{ kind: 'http', id: `${id}-r`, name: 'Read', request: { method: 'GET', url: `{{baseUrl}}${path}` }, examples: [{ id: 'e', name: 'Found', status: 200, headers: [], body }] }] }) as Collection;
const write = (file: string, text: string) => {
  const full = be.ws.safePath(file);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, text);
};
const freePort = () =>
  new Promise<number>((ok) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => ok(port));
    });
  });
const refused = (url: string) => expect(fetch(url)).rejects.toThrow();

beforeAll(() => {
  be.ws.saveCollection(api('pay', 'Payments API', '/payments', '[{"id":1,"paid":true}]'));
  be.ws.saveCollection(api('cat', 'Catalog', '/items', '["book"]'));
  be.ws.saveCollection({ ...api('empty', 'Empty', '/x', ''), items: [] });
  write('specs/shop.graphql', 'type Query { product(id: ID!): Product }\ntype Product { id: ID! name: String! }');
  write('protos/stock.proto', 'syntax = "proto3";\npackage stock.v1;\nmessage Ask { string id = 1; }\nmessage Level { string id = 1; int32 count = 2; }\nservice Stock { rpc Get (Ask) returns (Level); }\n');
  write('mocks/orders.ws-mock.yaml', 'rules:\n  - when: { equals: ping }\n    reply: pong\n');
  write('mocks/weather.mcp-mock.yaml', 'name: Weather\ntools:\n  - name: forecast\n    responses: [{ text: sunny }]\n');
});
afterAll(async () => {
  await be.dispose();
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
});

describe('a definition', () => {
  it('names what each service is, with a variable of its own', () => {
    const d = parseSimulation('name: Shop\nservices:\n  - { name: payments api, collection: Payments API, port: 4101, faults: { errorRate: "20%", jitterMs: 50 } }\n  - { real: "https://ship.example.com/v2", variable: ship }\n  - { graphql: specs/shop.graphql }\n');
    expect(d.services).toEqual([
      { name: 'payments api', kind: 'collection', source: 'Payments API', variable: 'paymentsApiUrl', port: 4101, faults: { errorRate: 20, jitterMs: 50 } },
      { name: 'ship.example.com', kind: 'real', source: 'https://ship.example.com/v2', variable: 'ship' },
      { name: 'shop', kind: 'graphql', source: 'specs/shop.graphql', variable: 'shopUrl' },
    ]);
    expect([simulationVariable('Payments'), simulationVariable('base-url'), simulationVariable('日本')]).toEqual(['paymentsUrl', 'baseUrl', 'serviceUrl']);
  });

  it.each([
    ['services: []', /at least one service/],
    ['services: [{ name: a }]', /names nothing to serve/],
    ['services: [{ name: a, collection: x, real: "http://y" }]', /collection and real: only one/],
    ['services: [{ name: a, collection: x, prot: 1 }]', /has no "prot"/],
    ['services: [{ name: a, mcp: mocks/a.mcp-mock.yaml, faults: { errorRate: 5 } }]', /\(mcp\) has no "faults"/],
    ['services: [{ name: a, grpc: a.proto, faults: { dropRate: 5 } }]', /"dropRate" for a gRPC service/],
    ['services: [{ name: a, collection: x, faults: { errorRate: 500 } }]', /Service "a": The error rate is a percentage/],
    ['services: [{ name: a, collection: x, port: 99999 }]', /`port` is a whole number from 1 to 65535/],
    ['services: [{ name: a, collection: x, fallback: "file:///etc" }]', /`fallback` is an http\(s\) address/],
    ['services: [{ name: a, collection: x, variable: "a b" }]', /`variable` is a name/],
    ['services: [{ name: a, collection: x }, { name: b, collection: y, variable: aUrl }]', /"a" and "b" are given the same variable: aUrl/],
    ['services: [{ name: a, collection: x, port: 5 }, { name: b, collection: y, port: 5 }]', /the same port: 5/],
    ['services: [{ name: a, collection: x }]\nservice: 1', /has no "service"/],
    ['- a', /an object with `name` and `services`/],
  ])('is refused with the reason: %s', (text, why) => {
    expect(() => parseSimulation(text)).toThrow(why);
  });

  it('is listed with its problem when it cannot be read, and found by file or name', () => {
    write('mocks/shop.simulation.yaml', 'name: The shop\nservices: [{ name: payments, collection: Payments API }]');
    write('mocks/broken.simulation.yaml', 'services: 5');
    expect(listSimulations(be.ws).map((s) => [s.file, s.name, !!s.problem])).toEqual([['mocks/broken.simulation.yaml', 'broken', true], ['mocks/shop.simulation.yaml', 'The shop', false]]);
    for (const ref of ['shop', 'the SHOP', 'shop.simulation.yaml', 'mocks/shop.simulation.yaml', 'mocks\\shop.simulation.yaml']) expect(findSimulation(be.ws, ref).name).toBe('The shop');
    expect(() => findSimulation(be.ws, 'broken')).toThrow(/broken\.simulation\.yaml: `services` is a list/);
    expect(() => findSimulation(be.ws, 'nope')).toThrow(/No simulation "nope"/);
  });

  it('made for collections has a variable for each, also for names that look alike', () => {
    const d = parseSimulation(simulationText('New', [{ name: 'Pay: v1' }, { name: 'pay v1' }]));
    expect(d.services.map((s) => [s.source, s.variable])).toEqual([['Pay: v1', 'payV1Url'], ['pay v1', 'payV1Url2']]);
  });
});

describe('running one', () => {
  it('starts every kind of service, says where each is, counts requests and stops them all', async () => {
    const seen: string[] = [];
    const sim = await startSimulation(
      be.ws,
      parseSimulation(`name: All
services:
  - { name: payments, collection: pay, stateful: true }
  - { name: catalog, collection: catalog }
  - { name: shop, graphql: specs/shop.graphql }
  - { name: stock, grpc: protos/stock.proto, faults: { errorRate: 10 } }
  - { name: orders, websocket: mocks/orders.ws-mock.yaml }
  - { name: weather, mcp: mocks/weather.mcp-mock.yaml }
  - { name: shipping, real: "https://ship.example.com/" }
`),
      { onRequest: (s, e, at) => seen.push(`${s.name} ${e.path} ${at.collectionId}`) },
    );
    const v = sim.variables;
    expect(Object.keys(v)).toEqual(['paymentsUrl', 'catalogUrl', 'shopUrl', 'stockUrl', 'ordersUrl', 'weatherUrl', 'shippingUrl']);
    expect(v.shippingUrl).toBe('https://ship.example.com');
    expect(await (await fetch(`${v.paymentsUrl}/payments/1`)).json()).toEqual({ id: 1, paid: true }); // (stateful: the list example seeds it)
    expect(await (await fetch(`${v.catalogUrl}/items`)).json()).toEqual(['book']);
    const gql = await fetch(v.shopUrl!, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"query":"{ product(id: 1) { name } }"}' });
    expect(((await gql.json()) as { data: { product: { name: string } } }).data.product.name).toBeTruthy();
    const ws = new WebSocket(v.ordersUrl!);
    const reply = await new Promise((ok, fail) => (ws.on('open', () => ws.send('ping')), ws.on('message', (m) => ok(String(m))), ws.on('error', fail)));
    expect(reply).toBe('pong');
    ws.close();
    const mcp = new Client({ name: 't', version: '1' });
    await mcp.connect(new StreamableHTTPClientTransport(new URL(v.weatherUrl!)));
    await mcp.listTools();
    expect(JSON.stringify(await mcp.callTool({ name: 'forecast', arguments: {} }))).toContain('sunny');
    await mcp.close();
    expect(seen).toEqual(['payments /payments/1 pay', 'catalog /items cat', expect.stringMatching(/^shop \/graphql /)]);
    const by = Object.fromEntries(sim.services().map((s) => [s.name, s]));
    expect([by.payments!.requests, by.payments!.routes, by.payments!.stateful, by.orders!.requests, by.shop!.requests, by.weather!.requests, by.shipping!.requests]).toEqual([1, 1, true, 1, 1, 1, undefined]);
    expect(by.stock!.faults).toBe('10% answered UNAVAILABLE');
    // an edited collection is served as it is now
    sim.update(api('cat', 'Catalog', '/items', '["film"]'));
    expect(await (await fetch(`${v.catalogUrl}/items`)).json()).toEqual(['film']);
    await sim.close();
    await refused(`${v.paymentsUrl}/payments/1`);
    await refused(v.weatherUrl!);
  });

  it('starts none when one cannot: the port is in use, a file or a collection is not there', async () => {
    const port = await freePort();
    const other = createServer().listen(0, '127.0.0.1');
    await new Promise((ok) => other.once('listening', ok));
    const taken = (other.address() as AddressInfo).port;
    for (const kind of ['collection: catalog', 'graphql: specs/shop.graphql', 'websocket: mocks/orders.ws-mock.yaml', 'mcp: mocks/weather.mcp-mock.yaml'])
      await expect(startSimulation(be.ws, parseSimulation(`services: [{ name: ok, collection: pay, port: ${port} }, { name: second, ${kind}, port: ${taken} }]`))).rejects.toThrow(`"second" can't start: Port ${taken} is already in use`);
    await refused(`http://127.0.0.1:${port}/payments/1`); // the first one was closed again
    await new Promise((ok) => other.close(ok));
    await expect(startSimulation(be.ws, parseSimulation('services: [{ name: a, graphql: specs/no.graphql }]'))).rejects.toThrow(/"a" can't start: There is no file specs\/no\.graphql/);
    await expect(startSimulation(be.ws, parseSimulation('services: [{ name: a, graphql: ../../secret.graphql }]'))).rejects.toThrow(/escapes the workspace/);
    await expect(startSimulation(be.ws, parseSimulation('services: [{ name: a, collection: Nope }]'))).rejects.toThrow(/There is no collection "Nope"/);
    await expect(startSimulation(be.ws, parseSimulation('services: [{ name: a, collection: Empty }]'))).rejects.toThrow(/no saved examples/);
  });
});

describe('the MCP tool', () => {
  const connect = async () => {
    const server = createTestPionMcpServer({ store: be.ws, secrets: new EnvSecretStore(), settings: new WorkspaceManager(join(home, 'mcp-home')).loadSettings() });
    const client = new Client({ name: 'test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    const tool = async (name: string, args: Record<string, unknown>) => {
      const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }>; structuredContent?: Record<string, unknown> };
      if (r.isError) throw new Error(r.content[0]!.text);
      return r.structuredContent ?? (JSON.parse(r.content[0]!.text) as Record<string, unknown>);
    };
    return { client, tool };
  };

  it('starts one with its addresses in an environment, never in a production one, and stops it when the client is gone', async () => {
    const { client, tool } = await connect();
    const listed = (await tool('simulation', { action: 'list' })) as { simulations: unknown[]; running: boolean };
    expect([listed.simulations.length, listed.running]).toEqual([2, false]);
    be.ws.saveEnvironment({ id: 'live', name: 'Live', isProduction: true, variables: [] } as never);
    await expect(tool('simulation', { action: 'start', name: 'shop', environment: 'Live' })).rejects.toThrow(/production environment/);
    const r = (await tool('simulation', { action: 'start', name: 'shop', environment: 'Simulation' })) as { variables: Record<string, string>; environment: string };
    expect(be.ws.getEnvironment('Simulation')!.variables).toMatchObject([{ key: 'paymentsUrl', value: r.variables.paymentsUrl }]);
    expect((await fetch(`${r.variables.paymentsUrl}/payments`)).status).toBe(200);
    await client.close();
    await expect.poll(() => fetch(r.variables.paymentsUrl!).then(() => 'up', () => 'down')).toBe('down');
  });

  it('a capture of the Debugger ends with its client too (else the server process never ended, with the proxy still on)', async () => {
    const { client, tool } = await connect();
    const { url } = (await tool('debugger_capture', { action: 'start' })) as { url: string };
    expect(await fetch(url).then(() => 'up', () => 'down')).toBe('up');
    await client.close();
    await expect.poll(() => fetch(url).then(() => 'up', () => 'down')).toBe('down');
  });
});

describe('in the app', () => {
  type Status = { file: string; services: Array<{ requests: number }>; variables: Record<string, string> } | null;
  it('a new one starts from the collections with examples, is saved under its name, runs, and is stopped from the Running list', async () => {
    const draft = (await be.invoke('mock.simulation.read', {})) as { text: string };
    expect(parseSimulation(draft.text).services.map((s) => s.name).sort()).toEqual(['Catalog', 'Payments API']);
    const text = draft.text.replace('New simulation', 'The shop');
    const { file } = (await be.invoke('mock.simulation.save', { text })) as { file: string };
    expect(file).toBe('mocks/the-shop.simulation.yaml');
    expect(((await be.invoke('mock.simulation.save', { text })) as { file: string }).file).toBe('mocks/the-shop-2.simulation.yaml');
    const r = (await be.invoke('mock.simulation.start', { file })) as NonNullable<Status>;
    expect((await fetch(`${r.variables.catalogUrl}/items`)).status).toBe(200);
    expect(((await be.invoke('mock.simulation.status', {})) as NonNullable<Status>).services.reduce((n, s) => n + (s.requests ?? 0), 0)).toBe(1);
    await expect.poll(() => events.includes('simulation.event')).toBe(true);
    expect(((await be.invoke('debug.incoming', {})) as Array<{ server?: string }>).some((x) => x.server === 'The shop: Catalog')).toBe(true);
    // an example edited while it runs is served at once
    await be.invoke('col.save', api('cat', 'Catalog', '/items', '["game"]'));
    expect(await (await fetch(`${r.variables.catalogUrl}/items`)).json()).toEqual(['game']);
    expect(await be.invoke('mock.simulation.useInEnvironment', {})).toEqual({ environment: 'Simulation' });
    expect(((await be.invoke('app.running', {})) as Array<{ kind: string; label: string }>).map((i) => [i.kind, i.label])).toEqual([['simulation', 'Simulation The shop']]);
    expect(await be.invoke('app.stopRunning', { kind: 'simulation', id: 'simulation' })).toEqual([]);
    await refused(`${r.variables.catalogUrl}/items`);
    expect(await be.invoke('mock.simulation.status', {})).toBeNull();
  });

  it('two starts at once leave one running; what someone else changed is not overwritten; only simulation files are read', async () => {
    const file = 'mocks/the-shop.simulation.yaml';
    const [a, b] = (await Promise.all([be.invoke('mock.simulation.start', { file }), be.invoke('mock.simulation.start', { file })])) as Array<NonNullable<Status>>;
    await refused(a!.variables.catalogUrl!);
    expect((await fetch(`${b!.variables.catalogUrl}/items`)).status).toBe(200);
    await be.invoke('mock.simulation.stop', {});
    const was = readFileSync(be.ws.safePath(file), 'utf8');
    write(file, `# by hand\n${was}`);
    await expect(be.invoke('mock.simulation.save', { file, text: `${was}# mine\n`, was })).rejects.toThrow(/changed outside this window/);
    expect(readFileSync(be.ws.safePath(file), 'utf8')).toContain('# by hand');
    await expect(be.invoke('mock.simulation.read', { file: 'workspace.json' })).rejects.toThrow(/Not a simulation/);
    await expect(be.invoke('mock.simulation.save', { file: 'mocks/../tests/x.simulation.yaml', text: was })).rejects.toThrow();
    expect(existsSync(be.ws.safePath('tests/x.simulation.yaml'))).toBe(false);
  });
});
