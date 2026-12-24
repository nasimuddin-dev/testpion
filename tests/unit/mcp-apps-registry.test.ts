/** MCP Apps (protocols/mcp/apps.ts, the host in apps/desktop/src/lib/mcp-app-host.ts) and the MCP Registry (protocols/mcp/registry.ts). */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { appOfTool, checkMcpServer, dumpMcpMock, mcpAppPolicy, McpSession, mcpRegistryEntry, MCP_APP_MIME, modelTools, readMcpApp, searchMcpRegistry } from '../../packages/core/src/index.js';
import { McpAppHost, type AppHostDeps } from '../../apps/desktop/src/lib/mcp-app-host.js';
import { runCli, tempDir } from '../helpers.js';

const t = tempDir('tp-mcp-apps-');
afterAll(() => t.cleanup());

const PAGE = '<!doctype html><p>Weather</p>';
const mock = (o: { mime?: string; csp?: Record<string, string[]> } = {}) => {
  const file = join(t.dir, `m-${Math.random().toString(36).slice(2)}.mcp-mock.yaml`);
  writeFileSync(
    file,
    dumpMcpMock({
      name: 'weather',
      tools: [
        { name: 'show_weather', description: 'Shows the weather of a city', _meta: { ui: { resourceUri: 'ui://weather/view' } }, responses: [{ json: { city: 'Oslo' } }] },
        { name: 'refresh', description: 'Reads the weather again', _meta: { ui: { resourceUri: 'ui://weather/view', visibility: ['app'] } }, responses: [{ text: 'ok' }] },
      ],
      resources: [{ uri: 'ui://weather/view', name: 'view', mimeType: o.mime ?? MCP_APP_MIME, text: PAGE, _meta: { ui: { csp: o.csp ?? { connectDomains: ['https://api.weather.test'] } } } }],
    }),
  );
  return new McpSession({ id: 'w', name: 'weather', transport: 'mock', mockFile: file }, undefined, { features: ['apps'] });
};

describe('MCP Apps: the page of a tool', () => {
  it('the client says it shows apps; the page is read with a policy for the sites it names; a page-only tool is not offered to a model', async () => {
    const s = mock();
    await s.connect();
    try {
      const init = s.events.find((e) => e.method === 'initialize' && e.kind === 'request')!.request as { capabilities: unknown };
      expect(init.capabilities).toEqual({ extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: [MCP_APP_MIME] } } });
      const tools = await s.listTools();
      expect(tools.map(appOfTool)).toEqual(['ui://weather/view', 'ui://weather/view']);
      expect(modelTools(tools).map((x) => x.name)).toEqual(['show_weather']);
      const page = await readMcpApp(s, 'ui://weather/view');
      expect(page.html).toBe(PAGE);
      expect(page.csp).toContain('connect-src https://api.weather.test;');
      expect((await checkMcpServer(s)).conformance.findings.filter((f) => f.code.startsWith('app'))).toEqual([]);
    } finally {
      await s.close();
    }
  });

  it('a policy holds only web origins: what would open more, or add a directive, is left out and named', () => {
    const p = mcpAppPolicy({
      _meta: {
        ui: { csp: { connectDomains: ['https://a.test; script-src *', '*', "'unsafe-eval'", 'https://*.b.test:8443', 'wss://c.test'], resourceDomains: ['data:'], frameDomains: 'https://x.test' } },
      },
    });
    expect(p.csp).toContain('connect-src https://*.b.test:8443 wss://c.test;');
    expect(p.csp).toContain("frame-src 'none'");
    expect(p.refused).toHaveLength(4);
    const closed = mcpAppPolicy({}).csp;
    expect(closed).toContain("default-src 'none'");
    expect(closed).toContain("connect-src 'none'");
    expect(closed).not.toContain('http');
  });

  it('the server check names a page that a host cannot show, and sites that are no origins', async () => {
    for (const [o, code] of [
      [{ mime: 'text/html' }, 'app-page'],
      [{ csp: { connectDomains: ['*'] } }, 'app-csp'],
    ] as const) {
      const s = mock(o as never);
      await s.connect();
      try {
        expect((await checkMcpServer(s)).conformance.findings.map((f) => f.code)).toContain(code);
      } finally {
        await s.close();
      }
    }
  });
});

describe('MCP Apps: the messages between the page and the host', () => {
  const start = (d: Partial<AppHostDeps> = {}) => {
    const sent: Array<Record<string, any>> = [];
    const host = new McpAppHost(
      { version: '1', tool: { name: 'show' }, args: { city: 'Oslo' }, result: { content: [] }, theme: 'dark', size: { width: 400, height: 300 } },
      {
        post: (m) => sent.push(m),
        callTool: async (name) => ({ content: [{ type: 'text', text: name }] }),
        readResource: async () => ({ contents: [] }),
        openLink: async () => true,
        onLog: () => undefined,
        ...d,
      },
    );
    const ask = async (method: string, params: object = {}) => (await host.receive({ jsonrpc: '2.0', id: 9, method, params }), sent.at(-1)!);
    return { host, sent, ask };
  };

  it('nothing is sent before the page is ready; then the arguments, then the result', async () => {
    const { host, sent, ask } = start();
    const init = await ask('ui/initialize', { protocolVersion: '2026-01-26' });
    expect(init.result).toMatchObject({ protocolVersion: '2026-01-26', hostContext: { theme: 'dark', displayMode: 'inline' } });
    host.update({ theme: 'light' });
    expect(sent).toHaveLength(1);
    await host.receive({ jsonrpc: '2.0', method: 'ui/notifications/initialized' });
    await host.receive({ jsonrpc: '2.0', method: 'ui/notifications/initialized' });
    expect(sent.slice(1).map((m) => m.method)).toEqual(['ui/notifications/tool-input', 'ui/notifications/tool-result']);
    expect(sent[1]!.params).toEqual({ arguments: { city: 'Oslo' } });
    host.update({ theme: 'dark' });
    expect(sent.at(-1)).toMatchObject({ method: 'ui/notifications/host-context-changed', params: { theme: 'dark' } });
  });

  it('tools and links go through the host; a declined link, another scheme and an unknown method are errors', async () => {
    const { ask } = start({ openLink: async (u) => u.includes('ok') });
    expect((await ask('tools/call', { name: 'refresh' })).result.content[0].text).toBe('refresh');
    expect((await ask('ui/open-link', { url: 'https://ok.test' })).result).toEqual({});
    expect((await ask('ui/open-link', { url: 'https://no.test' })).error.code).toBe(-32000);
    expect((await ask('ui/open-link', { url: 'file:///c:/x' })).error.code).toBe(-32602);
    expect((await ask('sampling/createMessage')).error.code).toBe(-32601);
  });

  it('a page that asks without end is stopped, and closing waits for its answer but not for ever', async () => {
    const { host, sent } = start({ callTool: () => new Promise(() => undefined) });
    for (let i = 0; i < 25; i++) void host.receive({ jsonrpc: '2.0', id: i, method: 'tools/call', params: { name: 'x' } });
    await new Promise((r) => setTimeout(r, 5));
    expect(sent.filter((m) => m.error)).toHaveLength(5);
    await host.receive({ jsonrpc: '2.0', method: 'ui/notifications/initialized' });
    const closed = host.close('done', 5000);
    const ask = sent.at(-1)!;
    expect(ask.method).toBe('ui/resource-teardown');
    await host.receive({ jsonrpc: '2.0', id: ask.id, result: {} });
    await closed;
  });
});

describe('the MCP Registry', () => {
  const github = {
    name: 'io.github.acme/tickets',
    title: 'Tickets',
    description: 'Reads tickets',
    version: '1.2.0',
    repository: { url: 'https://github.com/acme/tickets' },
    remotes: [
      {
        type: 'streamable-http',
        url: 'https://{tenant}.acme.test/mcp',
        headers: [
          { name: 'Authorization', value: 'Bearer {token}', variables: { token: { isRequired: true, isSecret: true } } },
          { name: 'X-Trace', isRequired: false },
        ],
      },
    ],
    packages: [
      {
        registryType: 'npm',
        identifier: '@acme/tickets',
        version: '1.2.0',
        transport: { type: 'stdio' },
        packageArguments: [
          { type: 'named', name: '--mode', default: 'read' },
          { type: 'positional', valueHint: 'folder', isRequired: true },
        ],
        environmentVariables: [{ name: 'ACME_KEY', isRequired: true, isSecret: true, default: 'never-use-me' }, { name: 'LOG' }],
      },
      { registryType: 'oci', identifier: 'ghcr.io/acme/tickets', version: '1.2.0', transport: { type: 'stdio' }, environmentVariables: [{ name: 'ACME_KEY', isSecret: true }] },
      { registryType: 'pypi', identifier: 'acme-tickets', version: '1.2.0', transport: { type: 'stdio' } },
      { registryType: 'npm', identifier: 'x', runtimeHint: 'powershell', transport: { type: 'stdio' } },
      { registryType: 'npm', identifier: '--eval=1', transport: { type: 'stdio' } },
      { registryType: 'mcpb', identifier: 'https://acme.test/t.mcpb', transport: { type: 'stdio' } },
    ],
  };

  it('an entry becomes servers ready to save: what is missing is a variable, and no secret default is taken', () => {
    const e = mcpRegistryEntry(github);
    expect(e.options.map((o) => o.target)).toEqual([
      'https://{{tenant}}.acme.test/mcp',
      'npx -y @acme/tickets@1.2.0 --mode read {{folder}}',
      'docker run -i --rm -e ACME_KEY ghcr.io/acme/tickets:1.2.0',
      'uvx acme-tickets@1.2.0',
    ]);
    expect(e.options[0]!.config).toMatchObject({ transport: 'streamable-http', headers: [{ key: 'Authorization', value: 'Bearer {{token}}' }] });
    expect(e.options[1]!.config).toMatchObject({ command: 'npx', env: { ACME_KEY: '{{ACME_KEY}}' } });
    expect(e.options[1]!.needs.map((n) => [n.name, n.secret])).toEqual([
      ['ACME_KEY', true],
      ['folder', false],
    ]);
    expect(JSON.stringify(e)).not.toContain('never-use-me');
    expect(e.unsupported).toHaveLength(3);
  });

  let server: Server;
  let base = '';
  const asked: string[] = [];
  beforeAll(async () => {
    server = createServer((req, res) => {
      asked.push(req.url!);
      res.setHeader('content-type', 'application/json');
      if (req.url!.includes('search=broken')) return void res.writeHead(500).end('<html>');
      const meta = (status: string) => ({ 'io.modelcontextprotocol.registry/official': { status, isLatest: true } });
      res.end(
        JSON.stringify({
          servers: [
            { server: github, _meta: meta('active') },
            { server: { name: 'a/old' }, _meta: meta('deprecated') },
            { server: { name: 'a/gone' }, _meta: meta('deleted') },
          ],
          metadata: { nextCursor: 'c 2', count: 3 },
        }),
      );
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterAll(() => void server.close());

  it('asks for the newest versions, gives the next page, marks deprecated and leaves out deleted servers', async () => {
    const p = await searchMcpRegistry({ search: ' tickets ', cursor: 'c 1', base });
    expect(asked.at(-1)).toBe('/v0.1/servers?version=latest&limit=30&search=tickets&cursor=c+1');
    expect(p.servers.map((s) => [s.title, s.status])).toEqual([
      ['Tickets', undefined],
      ['old', 'deprecated'],
    ]);
    expect(p.nextCursor).toBe('c 2');
    await expect(searchMcpRegistry({ search: 'ab', base })).rejects.toThrow(/at least 3/);
    await expect(searchMcpRegistry({ search: 'broken', base })).rejects.toThrow(/answered 500/);
    await expect(searchMcpRegistry({ search: 'abc', base: 'http://127.0.0.1:1' })).rejects.toThrow(/could not be reached/);
  });

  it('the terminal finds servers the same way', async () => {
    const r = await runCli(['mcp', '--search', 'tickets', '--json'], { home: t.dir, env: { TESTPION_MCP_REGISTRY: base } });
    expect(r.err + String(r.status)).toBe('0');
    expect(JSON.parse(r.out).data.servers[0].options).toHaveLength(4);
  });
});
