import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { askTemplate, parseAsk, questionsIn, templateVariables } from '../../packages/shared/src/index.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createTestPionMcpServer, EnvSecretStore, executeGrpc, executeHttp, openQuestions, prepareLoadTest, savedRequestQuestions, VariableScope, WorkspaceManager, WorkspaceStore } from '../../packages/core/src/index.js';
import { Redactor } from '../../packages/core/src/util/redact.js';
import { normalizeTemplate } from '../../packages/core/src/import/templates.js';
import { toInsomniaTemplate } from '../../packages/core/src/import/insomnia-export.js';
import { Backend } from '../../apps/desktop/backend/backend.js';
import { executeSend } from '../../packages/cli/src/run.js';
import { tempDir } from '../helpers.js';

/** `{{?One-time code}}`: a value the person is asked for when the request is sent. */
describe('the question', () => {
  it('has a label, a default and choices', () => {
    expect(parseAsk('?Order number')).toEqual({ label: 'Order number' });
    expect(parseAsk('?Page | 1')).toEqual({ label: 'Page', defaultValue: '1' });
    expect(parseAsk('?Country|NL|DE|NL')).toEqual({ label: 'Country', defaultValue: 'NL', choices: ['NL', 'DE'] });
    expect(parseAsk('?Note|')).toEqual({ label: 'Note', defaultValue: '' });
    for (const l of ['One-time code', 'Password', 'API key', 'PIN', 'accessToken']) expect(parseAsk(`?${l}`)?.secret, l).toBe(true);
    for (const l of ['Page', 'Shipping address', 'Country']) expect(parseAsk(`?${l}`)?.secret, l).toBeUndefined();
  });
  it('is not a condition of a template language, nor a variable', () => {
    for (const t of ['? it.name', '?', '??', '?|a', 'name']) expect(parseAsk(t), t).toBeUndefined();
    expect(templateVariables('{{a}} {{?Version 1.2}} {{b.c}}')).toEqual(['a', 'b']);
  });
  it('is asked once per label, with the fullest form', () => {
    expect(questionsIn('{{?A}} {{?B}} {{?A|1|2}} {{x}}')).toEqual([{ label: 'A', defaultValue: '1', choices: ['1', '2'] }, { label: 'B' }]);
    expect(askTemplate('Say {{it}} | now', ['a|b'])).toBe('{{?Say it now|a b}}');
  });
});

describe('the answer', () => {
  it('fills every place; without one the default does, wherever it is written', () => {
    const v = new VariableScope();
    expect(v.resolve('{{?Page|1}}-{{?Page}}')).toBe('1-1');
    v.answer('Page', '7');
    expect(v.resolve('{{?Page|1}}-{{?Page}}-{{ ?Page }}')).toBe('7-7-7');
    v.answer('Page', '');
    expect(v.resolve('[{{?Page|1}}]')).toBe('[]');
  });
  it('is text: what is typed never reads another variable', () => {
    const v = new VariableScope();
    v.setScope('environment', { hidden: 'S3CRET', token: 'Bearer {{?Code}}' });
    v.answer('Code', '{{hidden}}');
    expect(v.resolve('{{token}}')).toBe('Bearer {{hidden}}');
    expect(v.resolveDeep({ a: '{{?Code}}' })).toEqual({ a: '{{hidden}}' });
  });
  it('is hidden when its label names a secret, also when it came as a variable', () => {
    const redactor = new Redactor();
    const v = new VariableScope(undefined, redactor);
    v.answer('Password', 'hunter22');
    expect(redactor.redactString('p=hunter22')).not.toContain('hunter22');
    v.setScope('runtime', { '?One-time code': '884422' });
    expect(v.resolve('{{?One-time code}}')).toBe('884422');
    expect(redactor.redactString('p=884422')).not.toContain('884422');
  });
  it('questions are found in variables too, not in rows that are off, and answered ones are left out', () => {
    const v = new VariableScope();
    v.setScope('environment', { token: '{{?Code}}' });
    const sent = { url: 'http://x/{{?Id}}', headers: [{ key: 'A', value: '{{token}}' }, { key: 'B', value: '{{?Never}}', enabled: false }] };
    expect(openQuestions(v, sent).map((q) => q.label)).toEqual(['Id', 'Code']);
    v.answer('Id', '');
    expect(openQuestions(v, sent).map((q) => q.label)).toEqual(['Code']);
    expect(v.questions.size).toBe(0);
  });
});

describe('sending', () => {
  let server: Server;
  let base = '';
  const received: Array<{ url: string; auth?: string; body: string }> = [];
  let tmp: ReturnType<typeof tempDir>;
  let be: Backend;
  const get = (id: string, url: string) => ({ kind: 'http', id, name: id, assertions: [], request: { method: 'GET', url, headers: [] } });
  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        received.push({ url: req.url!, auth: req.headers.authorization, body });
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"data":{"ok":true}}');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    tmp = tempDir('tp-ask-');
    const s = WorkspaceStore.create(join(tmp.dir, 'ws'), 'Ask');
    s.saveCollection({
      schemaVersion: '1.0', id: 'c1', name: 'Shop', version: 0, updatedAt: '',
      variables: [{ key: 'token', value: '{{?One-time code}}', enabled: true }],
      auth: { type: 'bearer', token: '{{token}}' },
      items: [{ kind: 'folder', id: 'f1', name: 'Orders', items: [get('order', `${base}/orders/{{?Order}}?country={{?Country|NL|DE}}`)] }, get('plain', `${base}/plain`)],
    } as never);
    s.close();
    be = new Backend({ appDir: join(tmp.dir, 'app'), emit: () => undefined, noMonitors: true });
    be.openStore(join(tmp.dir, 'ws'));
  });
  afterAll(async () => {
    await be.dispose();
    await new Promise<void>((r) => server.close(() => r()));
    tmp.cleanup();
  });

  it('is refused by the engine while a question is open, and says how to answer', async () => {
    received.length = 0;
    const e = await executeHttp({ method: 'POST', url: base, headers: [], body: { type: 'json', content: '{"a":"{{?Name}}"}' } }).catch((x) => x);
    expect(e).toMatchObject({ kind: 'ConfigurationError', message: 'The request asks for "Name", and nobody answered' });
    expect(e.suggestions[0]).toContain('--var "?Name=…"');
    expect(received).toEqual([]);
    // a template of another language is a body like any other
    await executeHttp({ method: 'POST', url: base, headers: [], body: { type: 'text', content: '{{? it.name }}' } });
    expect(received[0]!.body).toBe('{{? it.name }}');
  });

  it('a load test and a gRPC call are refused too, before anything is sent', async () => {
    received.length = 0;
    const request = { method: 'POST', url: base, headers: [], body: { type: 'json' as const, content: '{"a":"{{?Name}}"}' } };
    const cfg = { virtualUsers: 1, durationSec: 1, rampUpSec: 0 };
    for (const target of [{ kind: 'http' as const, request }, { kind: 'sequence' as const, requests: [{ name: 'a', request }] }])
      await expect(prepareLoadTest({ ...cfg, target } as never)).rejects.toThrow(/asks for "Name"/);
    await expect(executeGrpc({ target: '127.0.0.1:1', method: 'a.B/C', message: '{"a":"{{?Name}}"}' })).rejects.toThrow(/asks for "Name"/);
    expect(received).toEqual([]);
  });

  it('the app asks before a script runs, then sends with the answers and keeps the secret one out of the history', async () => {
    received.length = 0;
    const p = { id: 'a1', request: { method: 'GET', url: `${base}/orders/{{?Order}}?country={{?Country|NL|DE}}`, headers: [] }, collectionId: 'c1', requestId: 'order', preRequestScript: 'tp.variables.set("ran", "1")' };
    const asked = (await be.invoke('http.send', { ...p, canAsk: true })) as { asks: Array<{ label: string }>; response?: unknown };
    expect(asked.asks.map((q) => q.label).sort()).toEqual(['Country', 'One-time code', 'Order']);
    expect(asked.response).toBeUndefined();
    expect(received).toEqual([]);
    const sent = (await be.invoke('http.send', { ...p, answers: { Order: '4711', Country: 'DE', 'One-time code': '99887766' } })) as { response: { status: number }; unresolved: string[] };
    expect(sent.response.status).toBe(200);
    expect(sent.unresolved).toEqual([]);
    expect(received).toEqual([{ url: '/orders/4711?country=DE', auth: 'Bearer 99887766', body: '' }]);
    expect(JSON.stringify(await be.invoke('history.list', {}))).not.toContain('99887766');
  });

  it('asks nothing when nothing is asked, and a question is not a variable without a value', async () => {
    const r = (await be.invoke('http.send', { id: 'a2', canAsk: true, request: { method: 'GET', url: `${base}/plain`, headers: [] } })) as { response: { status: number } };
    expect(r.response.status).toBe(200);
    expect(await be.invoke('http.unresolved', { request: { method: 'POST', url: `${base}/{{?Order}}/{{nope}}`, headers: [] } })).toEqual({ unresolved: ['nope'] });
  });

  it('GraphQL asks too, also inside its variables', async () => {
    received.length = 0;
    const request = { endpoint: `${base}/graphql`, query: 'query($id: ID) { a(id: $id) }', variables: '{"id":"{{?Id}}"}', headers: [] };
    expect(await be.invoke('gql.send', { request, canAsk: true })).toMatchObject({ asks: [{ label: 'Id' }] });
    await be.invoke('gql.send', { request, answers: { Id: '5' } });
    expect(received).toHaveLength(1);
    expect(JSON.parse(received[0]!.body).variables).toEqual({ id: '5' });
  });

  it('the command line takes the answer from --var, uses the default, and refuses without either', async () => {
    received.length = 0;
    const out = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const err = vi.spyOn(console, 'error').mockReturnValue(undefined);
    try {
      const o = { workspace: join(tmp.dir, 'ws'), method: 'GET' };
      expect(await executeSend('Shop/Orders/order', { ...o, var: { '?Order': '12', '?One-time code': 'abcd1234' } })).toBe(0);
      expect(received).toEqual([{ url: '/orders/12?country=NL', auth: 'Bearer abcd1234', body: '' }]);
      expect(await executeSend(`${base}/{{?Page|3}}`, o)).toBe(0);
      expect(received.at(-1)!.url).toBe('/3');
      expect(await executeSend('Shop/Orders/order', o)).not.toBe(0);
      expect(received).toHaveLength(2);
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  });

  it('a saved request brings the questions of its collection along', () => {
    const vars = new VariableScope();
    const c = be.ws.getCollection('c1');
    vars.setScope('collection', c.variables as never);
    expect(savedRequestQuestions(vars, c, 'order').map((q) => q.label).sort()).toEqual(['Country', 'One-time code', 'Order']);
    expect(savedRequestQuestions(vars, c, 'f1')).toEqual([]);
  });
});

describe('other tools', () => {
  it("Bruno's prompt variables stay questions, with or without a space", () => {
    for (const s of ['{{?Your name}}', '{{? Your name}}', '{{ ? Your name }}']) expect(questionsIn(normalizeTemplate(s)), s).toEqual([{ label: 'Your name' }]);
  });
});

describe('the MCP tool', () => {
  it('send_request takes the answer in `variables`, and says what is asked without it', async () => {
    const received: string[] = [];
    const server = createServer((req, res) => (received.push(req.url!), res.end('ok')));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const tmp = tempDir('tp-ask-mcp-');
    const store = WorkspaceStore.create(join(tmp.dir, 'ws'), 'Mcp');
    const mcp = createTestPionMcpServer({ store, secrets: new EnvSecretStore(), settings: new WorkspaceManager(join(tmp.dir, 'home')).loadSettings() });
    const client = new Client({ name: 'test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([mcp.connect(a), client.connect(b)]);
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/{{?Order}}`;
      const refused = await client.callTool({ name: 'send_request', arguments: { url } });
      expect(JSON.stringify(refused)).toContain('The request asks for');
      await client.callTool({ name: 'send_request', arguments: { url, variables: { '?Order': '42' } } });
      expect(received).toEqual(['/42']);
    } finally {
      await client.close();
      store.close();
      await new Promise<void>((r) => server.close(() => r()));
      tmp.cleanup();
    }
  });
});

describe("Insomnia's prompt", () => {
  it('is written from a question', () => {
    const notes = new Set<string>();
    expect(toInsomniaTemplate("{{?Who's there|me}}", notes)).toBe("{% prompt 'TestPion', 'Who\\'s there', 'me', '', false, true %}");
    expect(notes.size).toBe(0);
    toInsomniaTemplate('{{?Country|NL|DE}}', notes);
    expect([...notes][0]).toContain('the choices are left out');
  });
});
