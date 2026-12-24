/** The OpenAI Responses and Google Vertex AI providers against a local server that answers as they do. */
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createProvider, Redactor, visionCapable } from '../../packages/core/src/index.js';

const seen: Array<{ url: string; headers: IncomingMessage['headers']; body: string }> = [];
let server: Server;
let base: string;
let reply: (url: string, body: string) => unknown;
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ url: req.url!, headers: req.headers, body });
      const r = reply(req.url!, body);
      if (typeof r === 'string') return res.setHeader('content-type', 'text/event-stream').end(r);
      res.setHeader('content-type', 'application/json').end(JSON.stringify(r));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());
beforeEach(() => void (seen.length = 0));

const sse = (...events: object[]) => events.map((e) => `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
const message = (text: string) => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });

describe('OpenAI Responses', () => {
  const provider = () => createProvider({ id: 'r', name: 'OpenAI', kind: 'openai-responses', baseUrl: `${base}/v1` }, 'sk-test');

  it('sends a conversation with a tool call, and reads text, calls, usage', async () => {
    reply = () => ({
      model: 'gpt-x-1',
      status: 'completed',
      output: [{ type: 'reasoning', id: 'rs_1' }, message('Let me look.'), { type: 'function_call', id: 'fc_1', call_id: 'c2', name: 'weather', arguments: '{"city":"Oslo"}' }],
      usage: { input_tokens: 9, output_tokens: 4, total_tokens: 13 },
    });
    const r = await provider().chat({
      model: 'gpt-x',
      maxTokens: 50,
      seed: 1,
      messages: [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'Hi', images: [{ mime: 'image/png', data: 'AAAA' }] as never },
        { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'weather', arguments: { city: 'Rome' } }] },
        { role: 'tool', content: 'sunny', toolCallId: 'c1' },
      ],
      tools: [{ name: 'weather', inputSchema: { type: 'object' } }] as never,
      responseFormat: { type: 'json_schema', schema: { type: 'object' } },
    });
    expect(r).toMatchObject({
      text: 'Let me look.',
      finishReason: 'tool_calls',
      model: 'gpt-x-1',
      usage: { inputTokens: 9, outputTokens: 4, totalTokens: 13 },
      toolCalls: [{ id: 'c2', name: 'weather', arguments: { city: 'Oslo' } }],
    });
    expect(seen[0]!.url).toBe('/v1/responses');
    expect(seen[0]!.headers.authorization).toBe('Bearer sk-test');
    expect(JSON.parse(seen[0]!.body)).toEqual({
      model: 'gpt-x',
      store: false,
      max_output_tokens: 50,
      input: [
        { role: 'system', content: 'Be brief.' },
        {
          role: 'user',
          content: [
            { type: 'input_text', text: 'Hi' },
            { type: 'input_image', image_url: 'data:image/png;base64,AAAA' },
          ],
        },
        { type: 'function_call', call_id: 'c1', name: 'weather', arguments: '{"city":"Rome"}' },
        { type: 'function_call_output', call_id: 'c1', output: 'sunny' },
      ],
      tools: [{ type: 'function', name: 'weather', description: '', parameters: { type: 'object' }, strict: false }],
      text: { format: { type: 'json_schema', name: 'output', schema: { type: 'object' }, strict: false } },
    });
  });

  it('streams; an answer cut short, a failure and a stream that breaks off are told apart', async () => {
    const parts: string[] = [];
    const ask = () => provider().chat({ model: 'm', messages: [{ role: 'user', content: 'x' }], stream: true, onDelta: (d) => void parts.push(d) });
    reply = () =>
      sse(
        { type: 'response.output_text.delta', delta: 'Hel' },
        { type: 'response.output_text.delta', delta: 'lo' },
        {
          type: 'response.incomplete',
          response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [message('Hello')], usage: { input_tokens: 1, output_tokens: 2 } },
        },
      );
    expect(await ask()).toMatchObject({ text: 'Hello', finishReason: 'length', usage: { totalTokens: 3 } });
    expect(parts).toEqual(['Hel', 'lo']);
    reply = () => sse({ type: 'response.failed', response: { status: 'failed', error: { message: 'The model is overloaded' } } });
    await expect(provider().chat({ model: 'm', messages: [{ role: 'user', content: 'x' }], stream: true, signal: AbortSignal.timeout(500) })).rejects.toThrow(/overloaded|cancel|abort/i);
    reply = () => sse({ type: 'response.output_text.delta', delta: 'Hel' });
    await expect(ask()).rejects.toThrow(/before the answer was complete/);
  });
});

describe('Google Vertex AI', () => {
  const project = '/v1/projects/shop/locations/us-central1';
  const account = () => JSON.stringify({ type: 'service_account', client_email: 'ci@shop.iam.gserviceaccount.com', private_key: privateKey, private_key_id: 'k1', token_uri: `${base}/token` });
  const provider = (key: string, baseUrl = base + project, redactor?: Redactor) => createProvider({ id: 'v', name: 'Vertex', kind: 'vertex', baseUrl }, key, redactor);
  const hi = { model: 'gemini-x', messages: [{ role: 'user' as const, content: 'Hi' }] };

  it('asks Google for a token with the signed service account key, once for calls at the same time', async () => {
    reply = (url) =>
      url === '/token'
        ? { access_token: 'ya29.secret-token', expires_in: 3600 }
        : { candidates: [{ content: { parts: [{ text: 'Hello' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1 } };
    const redactor = new Redactor();
    const p = provider(account(), undefined, redactor);
    const [a] = await Promise.all([p.chat(hi), p.chat(hi)]);
    await p.chat(hi);
    expect(a.text).toBe('Hello');
    expect(seen.map((s) => s.url).sort()).toEqual(['/token', ...Array(3).fill(`${project}/publishers/google/models/gemini-x:generateContent`)]);
    const jwt = new URLSearchParams(seen.find((s) => s.url === '/token')!.body).get('assertion')!;
    const [h, c, s] = jwt.split('.');
    expect(createVerify('sha256').update(`${h}.${c}`).verify(publicKey, s!, 'base64url')).toBe(true);
    expect(JSON.parse(Buffer.from(c!, 'base64url').toString())).toMatchObject({
      iss: 'ci@shop.iam.gserviceaccount.com',
      aud: `${base}/token`,
      scope: 'https://www.googleapis.com/auth/cloud-platform',
    });
    expect(seen.find((x) => x.url !== '/token')!.headers.authorization).toBe('Bearer ya29.secret-token');
    expect(redactor.redactString('x ya29.secret-token')).not.toContain('secret-token');
  });

  it('takes an access token or an API key; embeds by predict', async () => {
    reply = (_u, body) => ({ predictions: (JSON.parse(body) as { instances: unknown[] }).instances.map((_, i) => ({ embeddings: { values: [i, 1] } })) });
    expect(await provider('ya29.mine').embed!(['a', 'b'])).toEqual([
      [0, 1],
      [1, 1],
    ]);
    expect(seen[0]).toMatchObject({ url: `${project}/publishers/google/models/text-embedding-005:predict`, headers: { authorization: 'Bearer ya29.mine' } });
    expect(await provider('AIzaSyExample').embed!(['a', 'b'], 'gemini-embedding-001')).toHaveLength(2);
    expect(seen.slice(1).map((s) => [s.headers['x-goog-api-key'], s.headers.authorization])).toEqual([
      ['AIzaSyExample', undefined],
      ['AIzaSyExample', undefined],
    ]);
  });

  it('says what is wrong before anything is sent', async () => {
    await expect(provider('t', 'https://us-central1-aiplatform.googleapis.com/v1').chat(hi)).rejects.toThrow(/project and region/);
    await expect(provider('{"type":"authorized_user"}').chat(hi)).rejects.toThrow(/authorized_user/);
    await expect(provider('{"type":').chat(hi)).rejects.toThrow(/not valid JSON/);
    await expect(provider(JSON.stringify({ client_email: 'a', private_key: privateKey, token_uri: 'http://evil.example/token' })).chat(hi)).rejects.toThrow(/https/);
    expect(seen).toEqual([]);
    expect([visionCapable({ kind: 'vertex' }, 'gemini-2.5-pro'), visionCapable({ kind: 'openai-responses' }, 'gpt-6.2-sol')]).toEqual([true, true]);
  });
});
