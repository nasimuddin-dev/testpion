import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { decideRequest } from '../../packages/core/src/debugger/rules.js';
import { AiCache, aiQuestionOf, checkRuleShape, describeRule, exchangesFromHar, exchangesToHar, Redactor, startDebuggerProxy, type DebuggerProxy, type DebuggerRule } from '../../packages/core/src/index.js';

const chat = (content: string, more: object = {}) => ({ model: 'gpt-4o', messages: [{ role: 'user', content }], ...more });
const cacheRule = (cache: DebuggerRule['cache'] = {}, match: DebuggerRule['match'] = {}): DebuggerRule => ({ id: 'c', name: 'Cache AI answers', enabled: true, kind: 'cache', match, cache });
const keyOf = (body: object | string, url = 'https://api.openai.com/v1/chat/completions', headers = {}) => aiQuestionOf({ method: 'POST', url, headers, body: typeof body === 'string' ? body : JSON.stringify(body) })?.key;

describe('when two questions are the same', () => {
  it('the order of fields, the end user and the API key do not matter; everything the model reads does', () => {
    const k = keyOf(chat('hi', { temperature: 0 }));
    expect(k).toBeTruthy();
    expect(keyOf({ temperature: 0, user: 'u-1', messages: [{ content: 'hi', role: 'user' }], model: 'gpt-4o' })).toBe(k);
    for (const other of [chat('hello', { temperature: 0 }), chat('hi', { temperature: 1 }), { ...chat('hi', { temperature: 0 }), model: 'gpt-4o-mini' }, chat('hi', { temperature: 0, stream: true }), chat('hi', { temperature: 0, tools: [{ type: 'function', function: { name: 'x' } }] })]) expect(keyOf(other)).not.toBe(k);
    expect(keyOf(chat('hi', { temperature: 0 }), 'https://other.test/v1/chat/completions')).not.toBe(k);
    const gemini = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent';
    expect(keyOf({ contents: [] }, `${gemini}?key=a`)).toBe(keyOf({ contents: [] }, `${gemini}?key=b`));
    const claude = 'https://api.anthropic.com/v1/messages';
    expect(keyOf(chat('hi'), claude, { 'anthropic-version': '1' })).not.toBe(keyOf(chat('hi'), claude, { 'anthropic-version': '2' }));
  });

  it('made-up ids of tool calls do not matter, their order does; ids that mean something do', () => {
    const turn = (id: string, used = id) => chat('go', { messages: [{ role: 'assistant', tool_calls: [{ id, type: 'function', function: { name: 'f', arguments: '{}' } }, { id: 'z', type: 'function', function: { name: 'g', arguments: '{}' } }] }, { role: 'tool', tool_call_id: used, content: 'ok' }] });
    expect(keyOf(turn('call_1'))).toBe(keyOf(turn('call_2')));
    expect(keyOf(turn('call_1'))).not.toBe(keyOf(turn('call_1', 'z')));
    const file = (id: string) => chat('x', { messages: [{ role: 'user', content: [{ type: 'file', id }] }] });
    expect(keyOf(file('a'))).not.toBe(keyOf(file('b')));
    // numbers JavaScript cannot tell apart
    expect(keyOf('{"model":"m","messages":[],"seed":12345678901234567890}')).not.toBe(keyOf('{"model":"m","messages":[],"seed":12345678901234567891}'));
  });

  it('only questions to a model', () => {
    expect(keyOf({ a: 1 }, 'https://api.example.com/orders')).toBeUndefined();
    expect(keyOf('not json')).toBeUndefined();
    expect(keyOf({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {} }, 'https://api.example.com/mcp')).toBeUndefined();
    expect(aiQuestionOf({ method: 'GET', url: 'https://api.openai.com/v1/responses', headers: {}, body: '{}' })).toBeUndefined();
  });
});

describe('a cache rule in the proxy', () => {
  let model: Server;
  let base: string;
  let asked = 0;
  let fail = '';
  let rules: DebuggerRule[] = [];
  let proxy: DebuggerProxy;
  let root: string;
  const sse = (n: number) => `data: {"model":"gpt-4o","choices":[{"delta":{"content":"answer "}}]}\n\ndata: {"choices":[{"delta":{"content":"${n}"},"finish_reason":"stop"}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":10,"total_tokens":1010}}\n\ndata: [DONE]\n\n`;

  beforeAll(async () => {
    model = createServer((req, res) => {
      const parts: Buffer[] = [];
      req.on('data', (c: Buffer) => parts.push(c));
      req.on('end', () => {
        asked++;
        const body = Buffer.concat(parts).toString('utf8');
        if (fail === 'status') return void res.writeHead(500, { 'content-type': 'application/json' }).end('{"error":{"message":"down"}}');
        if (fail === 'stream') return void res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: {"error":{"message":"overloaded"}}\n\n');
        if (fail === 'cut') return void (res.writeHead(200, { 'content-type': 'text/event-stream' }), res.write('data: {"choices":[{"delta":{"content":"ha"}}]}\n\n'), setTimeout(() => res.destroy(), 30));
        if (/"stream":true/.test(body)) return void res.writeHead(200, { 'content-type': 'text/event-stream', 'set-cookie': 'session=abc' }).end(sse(asked));
        const json = JSON.stringify({ model: 'gpt-4o', choices: [{ message: { content: `answer ${asked}` }, finish_reason: 'stop' }], usage: { prompt_tokens: 1000, completion_tokens: 10, total_tokens: 1010 } });
        if (/zipped/.test(body)) return void res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' }).end(gzipSync(json));
        res.writeHead(200, { 'content-type': 'application/json' }).end(json);
      });
    });
    await new Promise<void>((r) => model.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(model.address() as AddressInfo).port}`;
    root = mkdtempSync(join(tmpdir(), 'tp-ai-cache-'));
  });
  afterAll(async () => {
    await new Promise((r) => model.close(r));
    rmSync(root, { recursive: true, force: true });
  });
  beforeEach(() => {
    asked = 0;
    fail = '';
    rules = [cacheRule()];
  });

  const post = (body: object, path = '/v1/chat/completions', extra: Record<string, string> = {}) =>
    new Promise<{ status: number; headers: Record<string, unknown>; text: string }>((resolve, reject) => {
      const data = JSON.stringify(body);
      const req = request({ host: '127.0.0.1', port: proxy.port, method: 'POST', path: base + path, headers: { ...extra, 'content-type': 'application/json', authorization: 'Bearer sk-secret', 'content-length': Buffer.byteLength(data) } }, (res) => {
        const parts: Buffer[] = [];
        res.on('data', (c: Buffer) => parts.push(c));
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, text: Buffer.concat(parts).toString('utf8') }));
        res.on('error', () => resolve({ status: res.statusCode!, headers: res.headers, text: 'cut' }));
      });
      req.on('error', reject);
      req.end(data);
    });
  const withProxy = async (cache: AiCache, run: () => Promise<void>) => {
    proxy = await startDebuggerProxy({ applicationOf: async () => 'vitest', rules: () => rules, aiCache: cache });
    try {
      await run();
    } finally {
      await proxy.close();
    }
  };

  it('asks the model once for the same question, streamed or not, and says so on the row', () =>
    withProxy(new AiCache(), async () => {
      const first = await post(chat('one'));
      expect(first.headers['x-testpion-cache']).toBeUndefined();
      const again = await post(chat('one'));
      expect(again).toMatchObject({ status: 200, text: first.text, headers: { 'x-testpion-cache': 'hit' } });
      expect(asked).toBe(1);
      expect(JSON.parse((await post(chat('two'))).text).choices[0].message.content).toBe('answer 2');
      const stream = await post(chat('one', { stream: true }));
      const replay = await post(chat('one', { stream: true }));
      expect(replay.text).toBe(stream.text);
      expect(replay.headers['content-type']).toBe('text/event-stream');
      expect(replay.headers['set-cookie']).toBeUndefined();
      expect(asked).toBe(3);
      const last = proxy.exchanges.at(-1)!;
      expect(last.fromCache).toBeTruthy();
      expect(last.repliedByRule).toBeUndefined();
      expect(last.events).toHaveLength(4);
      expect(exchangesFromHar(exchangesToHar([last], new Redactor()))[0]!.fromCache).toBe(last.fromCache);
      expect(proxy.exchanges.at(-2)!.fromCache).toBeUndefined();
      expect(proxy.ruleHits().c).toBe(5);
      // compressed answers, and requests that are no questions
      const zipped = await post(chat('zipped'));
      expect(zipped.headers['content-encoding']).toBe('gzip');
      expect(JSON.parse((await post(chat('zipped'))).text).choices[0].message.content).toBe('answer 4');
      await post({ a: 1 }, '/orders');
      await post({ a: 1 }, '/orders');
      expect(asked).toBe(6);
      expect(proxy.exchanges.at(-1)!.rules).toBeUndefined();
    }));

  it('never keeps an error, an error inside a stream, or an answer that was cut off', () =>
    withProxy(new AiCache(), async () => {
      for (const kind of ['status', 'stream', 'cut']) {
        fail = kind;
        await post(chat(kind, { stream: kind !== 'status' })).catch(() => undefined);
        fail = '';
        const r = await post(chat(kind, { stream: kind !== 'status' }));
        expect(r.headers['x-testpion-cache'], kind).toBeUndefined();
        expect(r.text, kind).toContain('answer');
      }
    }));

  it('keeps the server’s answer while other rules change what the program gets; failures and replies come first', () =>
    withProxy(new AiCache(), async () => {
      rules = [cacheRule(), { id: 'm', name: 'm', enabled: true, kind: 'modify', match: {}, responseReplace: [{ find: 'answer', replace: 'changed' }] }];
      expect((await post(chat('held'))).text).toContain('changed 1');
      const again = await post(chat('held'));
      expect(again.text).toContain('changed 1');
      expect(again.headers['x-testpion-cache']).toBe('hit');
      expect(proxy.exchanges.at(-1)).toMatchObject({ changedByRule: true, fromCache: expect.any(String) });
      rules = [cacheRule()];
      expect((await post(chat('held'))).text).toContain('answer 1');
      rules = [cacheRule(), { id: 'f', name: 'f', enabled: true, kind: 'fault', match: {}, fault: { action: 'error', status: 503 } }];
      expect((await post(chat('held'))).status).toBe(503);
    }));

  it('a named cache is a file: read by the next run, never asks the model with "only", masks secrets, joins what others wrote', async () => {
    const file = join(root, 'debugger/ai-cache/agent.json');
    rules = [cacheRule({ save: 'agent' })];
    const saved: string[] = [];
    const open = () => new AiCache({ root: () => root, redact: (t) => t.replaceAll('hunter2', '***'), onSaved: (n) => saved.push(n) });
    let cache = open();
    await withProxy(cache, async () => void (await post(chat('say hunter2 and sk-abcdefghijklmnopqrstuvwxyz0123'))));
    const text = readFileSync(file, 'utf8');
    expect(text).not.toMatch(/hunter2|sk-abc|sk-secret/);
    expect(JSON.parse(text).answers).toMatchObject([{ model: 'gpt-4o', status: 200, tokens: 1010 }]);
    expect(saved).toEqual(['agent']);

    rules = [cacheRule({ save: 'agent', only: true })];
    cache = open();
    await withProxy(cache, async () => {
      expect((await post(chat('say hunter2 and sk-abcdefghijklmnopqrstuvwxyz0123'))).text).toContain('answer 1');
      const miss = await post(chat('new question'));
      expect(miss.status).toBe(424);
      expect(JSON.parse(miss.text).error.message).toMatch(/no stored answer.*debugger\/ai-cache\/agent\.json/);
      expect(asked).toBe(1);
      const list = await cache.list({ save: 'agent' });
      expect(list).toMatchObject({ name: 'agent', file: 'debugger/ai-cache/agent.json', hits: 1, savedTokens: 1010 });
      expect(list.savedUsd).toBeGreaterThan(0);
      // a pull brings another answer while the proxy runs, and an answer comes in here
      const other = JSON.parse(text);
      other.answers.push({ ...other.answers[0], key: 'from-a-colleague' });
      rules = [cacheRule({ save: 'agent' })];
      writeFileSync(file, JSON.stringify(other));
      await post(chat('new question'));
      await cache.flush();
      expect(JSON.parse(readFileSync(file, 'utf8')).answers).toHaveLength(3);
      expect(await cache.forget({ save: 'agent' }, 'from-a-colleague')).toBe(1);
      expect(JSON.parse(readFileSync(file, 'utf8')).answers).toHaveLength(2);
      // deleting the file starts again
      rmSync(file);
      await post(chat('new question'));
      expect(asked).toBe(3);
      await cache.flush();
      expect(existsSync(file)).toBe(true);
      // a file that a merge broke is left for the person to repair
      const broken = '<<<<<<< HEAD\n{}';
      writeFileSync(file, broken);
      await post(chat('another'));
      await cache.flush();
      expect(readFileSync(file, 'utf8')).toBe(broken);
    });
  });

  it('what is posted to another API is always sent, though its address looks like a model’s', () =>
    withProxy(new AiCache(), async () => {
      for (const only of [false, true]) {
        rules = [cacheRule({ only })];
        asked = 0;
        for (const path of ['/v1/forms/7/responses', '/tasks/9/completions']) for (let i = 0; i < 2; i++) expect((await post({ score: 5 }, path)).headers['x-testpion-cache']).toBeUndefined();
        expect(asked).toBe(4);
      }
    }));

  it('"only" lets nothing through to a model, also when the question cannot be read', async () => {
    const cache = new AiCache();
    const at = { method: 'POST', headers: { 'content-type': 'application/json' } };
    const url = 'https://api.openai.com/v1/chat/completions';
    const ask = (o: object, only = true) => cache.ask({ only }, { ...at, url, body: Buffer.from('{}'), ...o });
    expect(await ask({ body: undefined, tooLarge: true })).toMatchObject({ missing: expect.stringMatching(/cannot be answered from a cache/) });
    expect(await ask({ body: Buffer.from('not json') })).toMatchObject({ missing: expect.any(String) });
    expect(await ask({ url: 'https://llm.test/v1/chat/completions', body: undefined, tooLarge: true })).toMatchObject({ missing: expect.any(String) });
    expect(await ask({ url: 'https://api.openai.com/v1/audio/transcriptions', body: Buffer.from('--x\r\n') })).toMatchObject({ missing: expect.any(String) });
    expect(await ask({ url: 'https://api.openai.com/v1/files', body: Buffer.from('--x\r\n') })).toBeUndefined();
    expect(await ask({ body: undefined, tooLarge: true }, false)).toBeUndefined();
    expect(await ask({ url: 'https://shop.test/orders', body: undefined, tooLarge: true })).toBeUndefined();
    expect(decideRequest([cacheRule({ only: true })], { id: 'x', method: 'POST', url: 'https://api.openai.com/v1/audio/transcriptions', host: 'api.openai.com', requestHeaders: {} } as never).cache).toEqual({ only: true });
  });

  it('a page in a browser may read a stored answer, and the refusal', () =>
    withProxy(new AiCache(), async () => {
      const from = { origin: 'http://localhost:3000' };
      await post(chat('page'), undefined, from);
      expect((await post(chat('page'), undefined, from)).headers).toMatchObject({ 'x-testpion-cache': 'hit', 'access-control-allow-origin': 'http://localhost:3000' });
      expect((await post(chat('page'))).headers['access-control-allow-origin']).toBeUndefined();
      rules = [cacheRule({ only: true })];
      expect((await post(chat('page 2'), undefined, from)).headers).toMatchObject({ 'x-testpion-cache': 'miss', 'access-control-allow-origin': 'http://localhost:3000' });
    }));

  it('every rule on the response acts on a stored answer too', () =>
    withProxy(new AiCache(), async () => {
      await post(chat('rules'));
      rules = [cacheRule(), { id: 'm', name: 'm', enabled: true, kind: 'modify', match: {}, setStatus: 500, responseHeaders: [{ op: 'set', name: 'x-mine', value: '1' }] } as DebuggerRule];
      const r = await post(chat('rules'));
      expect(r).toMatchObject({ status: 500, headers: { 'x-mine': '1', 'x-testpion-cache': 'hit' } });
      expect(asked).toBe(1);
    }));

  it('Undo brings back the answer it is about', async () => {
    const cache = new AiCache();
    const e = (q: string) => ({ id: q, method: 'POST', url: 'https://api.openai.com/v1/chat/completions', requestHeaders: {}, requestBody: JSON.stringify(chat(q)), status: 200, responseHeaders: {}, responseBody: '{"choices":[]}' }) as never;
    for (const q of ['a', 'b']) expect(await cache.add({}, e(q))).toBe(true);
    const [a, b] = (await cache.list()).answers;
    await cache.forget({}, a!.key);
    await cache.forget({}, b!.key);
    expect(await cache.restore({}, a!.key)).toBe(1);
    expect((await cache.list()).answers.map((x) => x.question)).toEqual(['a']);
    expect(await cache.restore({}, b!.key)).toBe(1);
    expect(await cache.restore({}, b!.key)).toBe(0);
    await cache.forget();
    expect(await cache.restore()).toBe(2);
  });

  it('an answer captured before the rule was there can be added', () =>
    withProxy(new AiCache(), async () => {
      rules = [];
      await post(chat('before'));
      const cache = new AiCache();
      const e = proxy.exchanges.at(-1)!;
      expect(await cache.add({}, e)).toBe(true);
      // what is stored stays, and what a rule made or changed is not what the model said
      expect(await cache.add({}, { ...e, responseBody: e.responseBody!.replace('answer', 'other') })).toBe(false);
      expect((await cache.list()).answers).toHaveLength(1);
      for (const no of [{ responseBodyTruncated: true }, { repliedByRule: true }, { changedByRule: true }]) expect(await new AiCache().add({}, { ...e, ...no })).toBe(false);
      expect(await cache.add({}, { ...e, url: 'http://x.test/orders' })).toBe(false);
      expect((await cache.list()).answers).toMatchObject([{ question: 'before' }]);
    }));
});

it('the rule in words, and what it refuses', () => {
  expect(describeRule(cacheRule({ save: 'ci', only: true }, { host: 'api.openai.com' }))).toBe('Answer AI calls to api.openai.com from the stored answers "ci", never asking the model');
  for (const save of ['../x', 'a/b', '', 'x.', '.hidden']) expect(checkRuleShape(cacheRule({ save })), save).toMatch(/name of the cache file/);
  expect(checkRuleShape(cacheRule({ save: 'My agent-1' }))).toBeUndefined();
});
