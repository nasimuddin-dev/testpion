/** `eval run --batch`: the calls of an evaluation through the provider's batch API, picked up again after an interruption. */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BatchProvider, createProvider, estimateCost, type LlmProvider } from '../../packages/core/src/index.js';
import { runCli, tempDir } from '../helpers.js';

const tmp = tempDir('tp-batch-');
let server: Server;
let base: string;
const seen: Array<{ method: string; path: string; body: string }> = [];
const files = new Map<string, string>();
/** OpenAI's files and batches, and Anthropic's message batches; `ready`: whether a batch has ended. */
let ready = true;
beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const path = req.url!;
      seen.push({ method: req.method!, path, body });
      const send = (v: unknown, status = 200) => res.writeHead(status, { 'content-type': 'application/json' }).end(typeof v === 'string' ? v : JSON.stringify(v));
      const n = seen.length;
      if (path === '/v1/files') return (files.set(`file-${n}`, /application\/jsonl\r\n\r\n([\s\S]*?)\r\n--/.exec(body)![1]!), send({ id: `file-${n}` }));
      if (path === '/v1/batches') {
        const input = files.get((JSON.parse(body) as { input_file_id: string }).input_file_id)!;
        const lines = input.split('\n').map((l) => JSON.parse(l) as { custom_id: string; body: { messages: Array<{ content: string }> } });
        const answers = lines.map((l) => {
          const asked = l.body.messages.at(-1)!.content;
          if (asked.includes('broken')) return { custom_id: l.custom_id, response: { status_code: 400, body: { error: { message: 'too long' } } } };
          return {
            custom_id: l.custom_id,
            response: {
              status_code: 200,
              body: { model: 'gpt-t', choices: [{ message: { content: asked.toUpperCase() }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } },
            },
          };
        });
        files.set(
          `out-${n}`,
          answers
            .reverse()
            .map((a) => JSON.stringify(a))
            .join('\n'),
        );
        return send({ id: `batch_${n}`, status: 'validating' });
      }
      const b = /^\/v1\/batches\/batch_(\d+)$/.exec(path);
      if (b) return send({ id: `batch_${b[1]}`, status: ready ? 'completed' : 'in_progress', output_file_id: ready ? `out-${b[1]}` : null, request_counts: { completed: 1 } });
      const f = /^\/v1\/files\/([\w-]+)\/content$/.exec(path);
      if (f) return send(files.get(f[1]!)!);
      if (path === '/v1/messages/batches') return (files.set('anthropic', body), send({ id: 'msgbatch_1', processing_status: 'in_progress', results_url: 'http://127.0.0.1:1/evil' }));
      if (path === '/v1/messages/batches/msgbatch_1') return send({ processing_status: 'ended', request_counts: { succeeded: 1, errored: 1 } });
      if (path === '/v1/messages/batches/msgbatch_1/results') {
        const [x, y] = (JSON.parse(files.get('anthropic')!) as { requests: Array<{ custom_id: string }> }).requests;
        return send(
          [
            {
              custom_id: x!.custom_id,
              result: { type: 'succeeded', message: { model: 'c', content: [{ type: 'text', text: 'hi' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } } },
            },
            { custom_id: y!.custom_id, result: { type: 'errored', error: { type: 'error', error: { type: 'invalid_request_error', message: 'bad field' } } } },
          ]
            .map((l) => JSON.stringify(l))
            .join('\n'),
        );
      }
      send({ error: { message: 'not here' } }, 404);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});
afterAll(() => (server.close(), tmp.cleanup()));

const ask = (p: LlmProvider, content: string, signal?: AbortSignal) => p.chat({ model: 'm', messages: [{ role: 'user', content }], signal });
const posts = (path: string) => seen.filter((s) => s.method === 'POST' && s.path === path).length;

describe('a provider in batch mode', () => {
  const dir = join(tmp.dir, 'notes');
  const openai = () => createProvider({ id: 'o', name: 'OpenAI', kind: 'openai-compatible', baseUrl: base }, 'k', undefined, { dir, quietMs: 20, pollMs: 20 }) as BatchProvider;

  it('sends the calls of a moment as one batch; each gets its own answer or error, also two equal ones', async () => {
    const p = openai();
    const r = await Promise.allSettled([ask(p, 'one'), ask(p, 'two'), ask(p, 'one'), ask(p, 'broken')]);
    expect(r.slice(0, 3).map((x) => (x as PromiseFulfilledResult<{ text: string }>).value?.text)).toEqual(['ONE', 'TWO', 'ONE']);
    expect(String((r[3] as PromiseRejectedResult).reason)).toMatch(/could not answer this call.*too long/);
    expect(posts('/v1/batches')).toBe(1);
    p.finish();
    expect(readdirSync(dir)).toEqual([]);
  });

  it('interrupted: the same calls made again take the batch that was sent, and nothing is sent twice', async () => {
    ready = false;
    const before = posts('/v1/batches');
    const stop = new AbortController();
    const first = ask(openai(), 'later', stop.signal);
    for (let i = 0; i < 200 && posts('/v1/batches') === before; i++) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 60));
    stop.abort();
    await expect(first).rejects.toThrow(/cancelled/);
    ready = true;
    expect((await ask(openai(), 'later')).text).toBe('LATER');
    expect(posts('/v1/batches')).toBe(before + 1);
  });

  it('Anthropic: message batches, read from the configured address', async () => {
    const p = createProvider({ id: 'a', name: 'Anthropic', kind: 'anthropic', baseUrl: base }, 'k', undefined, { dir, quietMs: 20, pollMs: 20 });
    const [x, y] = await Promise.allSettled([ask(p, 'a'), ask(p, 'b')]);
    expect(x).toMatchObject({ status: 'fulfilled', value: { text: 'hi' } });
    expect(String((y as PromiseRejectedResult).reason)).toContain('bad field');
    const sent = JSON.parse(files.get('anthropic')!) as { requests: Array<{ custom_id: string; params: { max_tokens: number } }> };
    expect(sent.requests.every((r) => /^[\w-]{1,64}$/.test(r.custom_id) && r.params.max_tokens > 0)).toBe(true);
  });

  it('costs half; a provider without a batch API is used live', () => {
    const price = [{ provider: '*', model: '*', inputPerMillion: 2, outputPerMillion: 4, version: '1' }] as never;
    const use = { inputTokens: 1_000_000, outputTokens: 0, totalTokens: 1_000_000 };
    expect([estimateCost(price, openai().config, 'm', use).cost, estimateCost(price, { ...openai().config, batched: undefined } as never, 'm', use).cost]).toEqual([1, 2]);
    expect(createProvider({ id: 'l', name: 'Ollama', kind: 'ollama', baseUrl: base }, undefined, undefined, { dir })).not.toBeInstanceOf(BatchProvider);
  });
});

describe('testpion eval run --batch', () => {
  it('runs a saved evaluation in one batch, and says when the provider has none', async () => {
    const root = join(tmp.dir, 'ws');
    mkdirSync(join(root, 'library'), { recursive: true });
    writeFileSync(join(root, 'workspace.json'), JSON.stringify({ schemaVersion: '1.0', id: 'b', name: 'B', variables: [] }));
    writeFileSync(
      join(root, 'providers.json'),
      JSON.stringify({
        providers: [
          { id: 'openai', name: 'OpenAI', kind: 'openai-compatible', baseUrl: base },
          { id: 'demo', name: 'Demo', kind: 'mock', baseUrl: 'mock://local' },
        ],
      }),
    );
    const evaluation = (id: string, provider: string) => ({
      id,
      name: id,
      provider,
      model: 'gpt-t',
      prompt: '{{word}}',
      dataset: '{"word":"tea"}\n{"word":"salt"}',
      datasetFormat: 'jsonl',
      evaluators: [{ type: 'regex', expected: '^[A-Z]+$' }],
      concurrency: 1,
      retries: 0,
    });
    writeFileSync(
      join(root, 'library', 'evaluations.json'),
      JSON.stringify({ schemaVersion: '1.0', folders: [], items: [evaluation('words', 'openai'), evaluation('offline', 'demo')].map((e) => ({ id: e.id, name: e.id, data: e })) }),
    );
    const before = posts('/v1/batches');
    const env = { TESTPION_BATCH_POLL_MS: '200' };
    const r = await runCli(['eval', 'run', 'words', '--batch', '--yes', '-w', root, '-r', 'json', '-o', join(tmp.dir, 'out')], { home: join(tmp.dir, 'home'), env });
    expect(r.status, r.err + r.out).toBe(0);
    expect(posts('/v1/batches')).toBe(before + 1);
    expect(r.err).toMatch(/2 calls to OpenAI gpt-t: sent as the batch/);
    expect(existsSync(join(root, '.local', 'batches')) ? readdirSync(join(root, '.local', 'batches')) : []).toEqual([]);
    const no = await runCli(['eval', 'run', 'offline', '--batch', '-w', root], { home: join(tmp.dir, 'home'), env });
    expect([no.status, no.err]).toEqual([2, expect.stringContaining('has no batch API')]);
  }, 60_000);
});
