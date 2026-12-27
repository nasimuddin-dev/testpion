import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createTestPionMcpServer, MemorySecretStore, secretKeys, WorkspaceManager, WorkspaceStore } from '../../packages/core/src/index.js';
import { tempDir } from '../helpers.js';

// decode_jwt with a key: a secret is used, never shown and never sent to an address the agent wrote
const t = tempDir('tp-jwt-mcp-');
const SECRET = 'signing-secret-value';
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const head = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: 'vet' })}`;
const token = `${head}.${createHmac('sha256', SECRET).update(head).digest('base64url')}`;
let store: WorkspaceStore;
const clients: Client[] = [];
const connect = async (readOnly: boolean) => {
  const secrets = new MemorySecretStore();
  await secrets.set(secretKeys.envVar('dev', 'signingKey'), SECRET);
  const server = createTestPionMcpServer({ store, secrets, settings: new WorkspaceManager(t.dir).loadSettings(), readOnly });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 't', version: '1' });
  await Promise.all([server.connect(a), client.connect(b)]);
  clients.push(client);
  return client;
};
const call = async (c: Client, args: Record<string, unknown>) => {
  const r = (await c.callTool({ name: 'decode_jwt', arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
  return { isError: !!r.isError, text: r.content.map((x) => x.text).join('\n') };
};

beforeAll(() => {
  store = WorkspaceStore.create(`${t.dir}/ws`, 'JWT');
});
afterAll(async () => {
  for (const c of clients) await c.close();
  store.close();
  t.cleanup();
});

describe('decode_jwt over MCP', () => {
  it('verifies with a secret variable without showing it; a variable in the token is not filled in', async () => {
    store.saveEnvironment({ id: 'dev', name: 'Dev', variables: [{ key: 'signingKey', value: '', enabled: true, secret: true }] } as never);
    const c = await connect(false);
    const ok = await call(c, { token, key: '{{signingKey}}', environment: 'Dev' });
    expect(ok.text).toMatch(/signature verified \(HS256, shared secret\)/);
    expect(ok.text).not.toContain(SECRET);
    const asToken = await call(c, { token: '{{signingKey}}', key: '{{signingKey}}', environment: 'Dev' });
    expect(asToken.isError).toBe(true);
    expect(asToken.text).not.toContain(SECRET);
  });

  it('a secret inside an address is not sent there', async () => {
    const seen: string[] = [];
    const s = createServer((req, res) => (seen.push(req.url!), res.end('{}')));
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    try {
      const rs = `${b64({ alg: 'RS256' })}.${b64({ sub: 'x' })}.c2ln`;
      const r = await call(await connect(false), { token: rs, key: `http://127.0.0.1:${(s.address() as { port: number }).port}/{{signingKey}}`, environment: 'Dev' });
      expect(r.isError).toBe(true);
      expect(seen).toEqual([]);
    } finally {
      s.closeAllConnections();
      s.close();
    }
  });

  it('a read-only server decodes and does not read keys', async () => {
    const c = await connect(true);
    expect((await call(c, { token })).text).toContain('vet');
    expect((await call(c, { token, key: 'https://example.com/keys' })).isError).toBe(true);
    const tool = (await c.listTools()).tools.find((x) => x.name === 'decode_jwt')!;
    expect(Object.keys(tool.inputSchema.properties ?? {})).toEqual(['token']);
  });
});
