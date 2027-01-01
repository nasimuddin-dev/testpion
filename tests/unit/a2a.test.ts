import { afterEach, describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { A2aClient, createProvider, loadTestsFromFile, runTests } from '../../packages/core/src/index.js';
import { a2aCardUrl, readA2aCard } from '../../packages/core/src/protocols/a2a/client.js';
import { startA2aAgent, type AgentOptions, type FakeAgent } from '../fixtures/a2a-agent.js';
import { fakeServices, runCli, tempDir } from '../helpers.js';

const open: FakeAgent[] = [];
const agent = async (o: AgentOptions) => {
  const a = await startA2aAgent(o);
  open.push(a);
  return a;
};
afterEach(async () => void (await Promise.all(open.splice(0).map((a) => a.close()))));

const KINDS = (['1.0', '0.3'] as const).flatMap((version) => (['JSONRPC', 'HTTP+JSON'] as const).map((binding) => ({ version, binding })));

describe.each(KINDS)('A2A $version over $binding', (kind) => {
  it('a message, a task, data, a question answered in its task, a failure', async () => {
    const a = await agent(kind);
    const c = await A2aClient.open(a.url);
    expect(c.agent).toMatchObject({ name: 'Clinic agent', protocol: kind.version, binding: kind.binding, streaming: false, problems: [] });
    expect(await c.send({ text: 'hi' })).toMatchObject({ text: 'Hello', contextId: 'c1' });
    expect(await c.send({ text: 'data' })).toMatchObject({ state: 'completed', text: '{"free":2}' });
    const asked = await c.send({ text: 'book' });
    expect(asked).toMatchObject({ state: 'input-required', text: 'Which day?' });
    const done = await c.send({ text: 'Friday', contextId: asked.contextId, taskId: asked.taskId });
    expect(done).toMatchObject({ state: 'completed', text: '2: Friday', taskId: asked.taskId });
    expect(await c.send({ text: 'fail' })).toMatchObject({ state: 'failed', text: 'No room' });
    expect(await c.cancel('t')).toMatchObject({ state: 'canceled' });
    await expect(c.get('none')).rejects.toThrow(/Task not found/);
    const call = a.calls[0]!;
    const v1 = kind.version === '1.0';
    expect(call.op).toBe(kind.binding === 'JSONRPC' ? (v1 ? 'SendMessage' : 'message/send') : v1 ? 'POST /message:send' : 'POST /v1/message:send');
    expect(call.headers['a2a-version']).toBe(v1 ? '1.0' : undefined);
    const m = (kind.binding === 'JSONRPC' ? call.body.params : call.body).message;
    expect(m).toMatchObject(v1 ? { role: 'ROLE_USER', parts: [{ text: 'hi' }] } : { kind: 'message', role: 'user', parts: [{ kind: 'text', text: 'hi' }] });
    expect('kind' in m).toBe(!v1);
  });

  it('streams the words as they come; a stream that ends early is asked for until the task is done', async () => {
    const c = await A2aClient.open((await agent({ ...kind, streaming: true })).url);
    const said: string[] = [];
    const t0 = Date.now();
    const r = await c.send({ text: 'one two three', stream: true, onText: (t) => said.push(t) });
    expect(r).toMatchObject({ state: 'completed', text: 'one two three', events: 6 });
    expect(said).toEqual(['one ', 'two ', 'three']);
    expect(Date.now() - t0).toBeLessThan(2500); // the open connection is not waited for
    expect(await c.send({ text: 'cut', stream: true })).toMatchObject({ state: 'completed', text: 'done' });
  });
});

describe('the A2A client', () => {
  it('waits for a task the agent is still working on, up to the time limit', async () => {
    const a = await agent({ version: '1.0' });
    expect(await (await A2aClient.open(a.url)).send({ text: 'slow' })).toMatchObject({ state: 'completed', text: 'done' });
    await expect((await A2aClient.open(a.url, { timeoutMs: 500 })).send({ text: 'slow' })).rejects.toThrow(/did not finish within .*the task is working/);
  });
  it('sends a key where the card says, and never to another server unasked', async () => {
    const other = await agent({ version: '1.0' });
    const a = await agent({ version: '1.0', url: `${other.url.replace('127.0.0.1', 'localhost')}/agent` });
    await expect(A2aClient.open(a.url, { apiKey: 'k' })).rejects.toThrow(/sends calls to another server .*not sent there/);
    expect(other.calls).toEqual([]);
    await (await A2aClient.open(a.url, { apiKey: 'k', trustInterface: true })).send({ text: 'hi' });
    expect(other.calls[0]!.headers.authorization).toBe('Bearer k');
    await (await A2aClient.open(a.url)).send({ text: 'hi' }); // without a key there is nothing to keep
    for (const scheme of [{ apiKeySecurityScheme: { location: 'header', name: 'X-Agent-Key' } }, { type: 'apiKey', in: 'header', name: 'X-Agent-Key' }]) {
      const keyed = await agent({ version: '1.0', card: { securitySchemes: { k: scheme } } });
      await (await A2aClient.open(keyed.url, { apiKey: 'k' })).send({ text: 'hi' });
      expect([keyed.calls[0]!.headers['x-agent-key'], keyed.calls[0]!.headers.authorization]).toEqual(['k', undefined]);
    }
    const shut = await agent({ version: '0.3', token: 'right', card: { securitySchemes: { main: { type: 'http', scheme: 'bearer' } } } });
    const e = await (await A2aClient.open(shut.url, { apiKey: 'wrong' })).send({ text: 'hi' }).catch((x) => x);
    expect([e.kind, e.suggestions[0]]).toEqual(['AuthenticationError', 'The agent asks for a sign-in: main (http).']);
  });
  it('finds the card, and says what is wrong with it', () => {
    expect(a2aCardUrl('https://a.example/x/')).toBe('https://a.example/x/.well-known/agent-card.json');
    expect(a2aCardUrl('https://a.example/card.json')).toBe('https://a.example/card.json');
    expect(() => a2aCardUrl('a.example')).toThrow(/not the address/);
    expect(readA2aCard({ url: 'http://0.0.0.0:9999/', skills: [{ id: 'x' }, { id: 'x', name: 'X', description: 'x', tags: [] }] }, 'http://127.0.0.1:9999/c.json')).toMatchObject({
      url: 'http://127.0.0.1:9999/',
      protocol: '0.3',
      problems: expect.arrayContaining(['name is missing', 'capabilities is missing', 'skill x: name is missing', 'skill x: another skill has the same id', 'protocolVersion is missing']),
    });
    expect(() => readA2aCard({ supportedInterfaces: [{ url: 'x', protocolBinding: 'GRPC' }] }, 'http://a/c.json')).toThrow(/offers GRPC: TestPion calls agents over JSONRPC and HTTP\+JSON/);
    expect(() => readA2aCard({ name: 'x' }, 'http://a/c.json')).toThrow(/does not say where/);
  });
});

describe('an A2A agent as a provider', () => {
  it("goes on in the agent's conversation, and gives a conversation it does not have as text", async () => {
    const a = await agent({ version: '1.0', streaming: true });
    const make = () => createProvider({ id: 'a', name: 'Clinic', kind: 'a2a', baseUrl: a.url }, undefined);
    const user = (content: string) => ({ role: 'user' as const, content });
    const p = make();
    expect(await p.listModels!()).toEqual(['Clinic agent']);
    const said: string[] = [];
    const first = [{ role: 'system' as const, content: 'Be brief.' }, user('book')];
    // the same first turn twice, then each goes on: not in one conversation
    const [x, y] = [await p.chat({ model: 'agent', messages: [user('book')] }), await p.chat({ model: 'agent', messages: [user('book')] })];
    expect([x.text, x.finishReason]).toEqual(['Which day?', 'input_required']);
    const next = (day: string) => make().chat({ model: 'agent', messages: [user('book'), { role: 'assistant', content: 'Which day?' }, user(day)] });
    expect([(await next('Friday')).text, (await next('Monday')).text]).toEqual(['2: Friday', '2: Monday']);
    expect(y.text).toBe(x.text);
    // both places are taken now: a third one sends what was said before
    expect((await next('Sunday')).text).toBe('1: The conversation so far:\n\nUser: book\n\nAssistant: Which day?\n\nAnswer this message: Sunday');
    await p.chat({ model: 'agent', messages: first, stream: true, onDelta: (t) => said.push(t) });
    expect(said.join('')).toBe('Be brief.\n\nbook');
    await expect(p.chat({ model: 'agent', messages: [user('fail')] })).rejects.toThrow(/the task was failed: No room/);
    await expect(p.chat({ model: 'agent', messages: [user('x')], tools: [{ name: 't', inputSchema: {} }] })).rejects.toThrow(/uses its own tools/);
  });
});

const load = async (text: string) => {
  const file = join(tempDir('a2a-step').dir, 'x.yaml');
  writeFileSync(file, text);
  const tests = [];
  for await (const t of loadTestsFromFile(file)) tests.push(t);
  return { tests };
};

describe('the a2a step', () => {
  it('shows the address in the trace without the key in it', async () => {
    const a = await agent({ version: '0.3' });
    const { tests } = await load(`name: x\ntests:\n  - { id: ask, name: ask, type: a2a, url: "${a.url}?api_key=sk-very-secret-123", message: hi }\n`);
    const names: string[] = [];
    await runTests({ name: 'x', tests, services: fakeServices({}) as never, traceMode: 'all', onTrace: (t) => void names.push(...t.spans.map((s) => s.name)) });
    expect(names.some((n) => n.startsWith('a2a http'))).toBe(true);
    expect(names.join()).not.toContain('sk-very-secret-123');
  });

  it('asks, goes on in the task, reads the card, and fails with the task', async () => {
    const a = await agent({ version: '0.3' });
    const { tests } = await load(
      `name: x
tests:
  - { id: card, name: card, type: a2a, url: "${a.url}", assertions: [{ type: equals, path: "$.agent.skills[0].id", expected: book }] }
  - { id: whole, name: whole, type: a2a, url: "${a.url}", assertions: [{ type: equals, path: $.problems, expected: [] }] }
  - { id: ask, name: ask, type: a2a, url: "${a.url}", message: book, state: input-required, extract: { c: $.contextId, t: $.taskId } }
  - { id: on, name: on, type: a2a, url: "${a.url}", message: Friday, contextId: "{{c}}", taskId: "{{t}}", dependsOn: [ask], assertions: [{ type: contains, expected: "2: Friday" }] }
  - { id: fails, name: fails, type: a2a, url: "${a.url}", message: fail }
  - { id: meant, name: meant, type: a2a, url: "${a.url}", message: fail, state: failed }
`,
    );
    const results: Array<{ name: string; status: string }> = [];
    await runTests({ name: 'x', tests, services: fakeServices({}) as never, traceMode: 'none', onEvent: (e) => void (e.type === 'test-end' && results.push(e.result)) });
    expect(Object.fromEntries(results.map((t) => [t.name, t.status]))).toEqual({ card: 'passed', whole: 'passed', ask: 'passed', on: 'passed', fails: 'failed', meant: 'passed' });
    await expect(load(`tests: [{ name: x, type: a2a, url: "http://a", message: a, state: done }]`)).rejects.toThrow(/state: is one of/);
  });
});

describe('testpion a2a', () => {
  it('prints the card and an answer', async () => {
    const a = await agent({ version: '1.0', streaming: true });
    const home = tempDir('a2a-cli');
    const card = await runCli(['a2a', 'card', a.url, '--strict'], { home: home.dir });
    expect([card.status, card.out]).toEqual([0, expect.stringMatching(/Clinic agent 2\.1\.0 · A2A 1\.0 over JSONRPC · streams[\s\S]*book {2}Book a visit/)]);
    const sent = await runCli(['a2a', 'send', a.url, 'one two', '--json'], { home: home.dir });
    expect(JSON.parse(sent.out).data).toMatchObject({ state: 'completed', text: 'one two' });
    expect((await runCli(['a2a', 'send', a.url, 'fail'], { home: home.dir })).status).toBe(1);
  });
});
