import type { ProviderConfig } from '../../model/types.js';
import type { ChatMessage, ChatRequest, ChatResponse, LlmProvider, ToolCall } from '../types.js';
import { estimateTokens } from '../types.js';
import { configuredHeaders, doFetch, parseToolCall, postJson, sseEvents, StreamTimer } from '../http.js';
import type { Redactor } from '../../util/redact.js';
import { randomUUID } from 'node:crypto';
import { jsonLines, type BatchApi } from '../batch.js';

/**
 * OpenAI-compatible Chat Completions provider. Also used for Azure OpenAI, Ollama, vLLM,
 * LM Studio, OpenRouter and any other server implementing `/chat/completions`.
 */
export class OpenAICompatibleProvider implements LlmProvider {
  constructor(
    readonly config: ProviderConfig,
    protected apiKey: string | undefined,
    protected redactor?: Redactor,
  ) {}

  private get isAzure(): boolean {
    return this.config.kind === 'azure-openai';
  }

  protected url(path: string): string {
    const base = this.config.baseUrl.replace(/\/+$/, '');
    const u = `${base}${path}`;
    if (this.isAzure) return `${u}${u.includes('?') ? '&' : '?'}api-version=${encodeURIComponent(this.config.apiVersion || '2024-10-21')}`;
    return u;
  }

  protected headers(): Record<string, string> {
    const h: Record<string, string> = {};
    if (this.apiKey) {
      if (this.isAzure) h['api-key'] = this.apiKey;
      else h.authorization = `Bearer ${this.apiKey}`;
    }
    for (const [k, v] of configuredHeaders(this.config)) h[k] = v;
    return h;
  }

  private toWire(m: ChatMessage): Record<string, unknown> {
    if (m.role === 'tool') return { role: 'tool', tool_call_id: m.toolCallId, content: m.content };
    if (m.role === 'assistant' && m.toolCalls?.length)
      return {
        role: 'assistant',
        content: m.content || null,
        tool_calls: m.toolCalls.map((t) => ({ id: t.id, type: 'function', function: { name: t.name, arguments: t.rawArguments ?? JSON.stringify(t.arguments) } })),
      };
    // images go as data URIs, so the provider never fetches a URL of ours
    if (m.images?.length) return { role: m.role, content: [{ type: 'text', text: m.content }, ...m.images.map((i) => ({ type: 'image_url', image_url: { url: `data:${i.mime};base64,${i.data}` } }))] };
    return { role: m.role, content: m.content };
  }

  /** The request's body (also the line of a batch file). */
  body(req: ChatRequest): Record<string, unknown> {
    const body: Record<string, unknown> = { model: req.model, messages: req.messages.map((m) => this.toWire(m)) };
    if (req.temperature !== undefined) body.temperature = req.temperature;
    if (req.topP !== undefined) body.top_p = req.topP;
    if (req.maxTokens !== undefined) body.max_tokens = req.maxTokens;
    if (req.seed !== undefined) body.seed = req.seed;
    if (req.tools?.length)
      body.tools = req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description ?? '', parameters: t.inputSchema ?? { type: 'object', properties: {} } } }));
    if (req.responseFormat?.type === 'json') body.response_format = { type: 'json_object' };
    else if (req.responseFormat?.type === 'json_schema' && req.responseFormat.schema)
      body.response_format = { type: 'json_schema', json_schema: { name: req.responseFormat.name ?? 'output', schema: req.responseFormat.schema, strict: false } };
    return body;
  }

  async chat(req: ChatRequest): Promise<ChatResponse> {
    const startedAt = Date.now();
    const body = this.body(req);
    const opts = { signal: req.signal, redactor: this.redactor, provider: this.config.name };
    const timer = new StreamTimer();

    if (!req.stream) {
      const j = await postJson(this.url('/chat/completions'), body, this.headers(), opts);
      return this.answer(j, req, timer.result(startedAt), j);
    }

    body.stream = true;
    body.stream_options = { include_usage: true };
    const res = await doFetch(this.url('/chat/completions'), body, this.headers(), opts);
    let text = '';
    let usage: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } | undefined;
    let finish: string | undefined;
    let model = req.model;
    const partial = new Map<number, { id: string; name: string; args: string }>();
    for await (const ev of sseEvents(res)) {
      if (ev.data === '[DONE]') break;
      let chunk: {
        model?: string;
        usage?: typeof usage;
        choices?: Array<{ delta?: { content?: string; tool_calls?: Array<{ index: number; id?: string; function?: { name?: string; arguments?: string } }> }; finish_reason?: string }>;
      };
      try {
        chunk = JSON.parse(ev.data);
      } catch {
        continue;
      }
      if (chunk.model) model = chunk.model;
      if (chunk.usage) usage = chunk.usage;
      const c = chunk.choices?.[0];
      if (c?.finish_reason) finish = c.finish_reason;
      const d = c?.delta;
      if (d?.content) {
        timer.tick();
        text += d.content;
        req.onDelta?.(d.content);
      }
      for (const tc of d?.tool_calls ?? []) {
        timer.tick();
        const p = partial.get(tc.index) ?? { id: tc.id ?? `call_${tc.index}`, name: '', args: '' };
        if (tc.id) p.id = tc.id;
        if (tc.function?.name) p.name += tc.function.name;
        if (tc.function?.arguments) p.args += tc.function.arguments;
        partial.set(tc.index, p);
      }
    }
    const toolCalls = [...partial.values()].map((p) => parseToolCall(p.id, p.name, p.args));
    return this.finish(text, toolCalls, usage, finish, model, timer.result(startedAt), undefined, req);
  }

  /** Where a chat goes, below the base URL. */
  protected readonly chatPath: string = '/chat/completions';

  /** OpenAI's Batch API: a file of requests, a batch over it, a file of answers. Only at OpenAI itself: other servers do not have it. */
  get batch(): BatchApi | undefined {
    if (this.config.kind !== 'openai-compatible' && this.config.kind !== 'openai-responses') return undefined;
    const opts = (signal?: AbortSignal) => ({ signal, redactor: this.redactor, provider: this.config.name });
    const read = async (path: string, signal?: AbortSignal) => (await doFetch(this.url(path), undefined, this.headers(), { ...opts(signal), method: 'GET' })).text();
    return {
      body: (req) => this.body(req),
      answer: (raw, req, timing, keep) => this.answer(raw, req, timing, keep),
      submit: async (items, signal) => {
        const lines = items.map((i) => JSON.stringify({ custom_id: i.id, method: 'POST', url: `/v1${this.chatPath}`, body: i.body })).join('\n');
        const mark = `testpion-${randomUUID()}`;
        const form = `--${mark}\r\ncontent-disposition: form-data; name="purpose"\r\n\r\nbatch\r\n--${mark}\r\ncontent-disposition: form-data; name="file"; filename="batch.jsonl"\r\ncontent-type: application/jsonl\r\n\r\n${lines}\r\n--${mark}--\r\n`;
        const file = (await (await doFetch(this.url('/files'), undefined, this.headers(), { ...opts(signal), raw: { body: form, type: `multipart/form-data; boundary=${mark}` } })).json()) as { id: string };
        const b = (await postJson(this.url('/batches'), { input_file_id: file.id, endpoint: `/v1${this.chatPath}`, completion_window: '24h' }, this.headers(), opts(signal))) as { id: string };
        return b.id;
      },
      status: async (id, signal) => {
        const b = JSON.parse(await read(`/batches/${encodeURIComponent(id)}`, signal)) as { status: string; request_counts?: { completed?: number; failed?: number }; output_file_id?: string | null; error_file_id?: string | null; errors?: { data?: Array<{ message?: string }> } | null };
        return {
          ended: ['completed', 'expired', 'cancelled'].includes(b.status),
          done: (b.request_counts?.completed ?? 0) + (b.request_counts?.failed ?? 0),
          failed: b.status === 'failed' ? (b.errors?.data?.[0]?.message ?? 'no reason was given') : undefined,
          files: [b.output_file_id, b.error_file_id].filter((f): f is string => !!f),
        };
      },
      results: async (_id, files, signal) => {
        const out: Awaited<ReturnType<BatchApi['results']>> = new Map();
        for (const f of files ?? [])
          for (const l of jsonLines(await read(`/files/${encodeURIComponent(f)}/content`, signal))) {
            const r = l as { custom_id: string; response?: { status_code: number; body: { error?: { message?: string } } } | null; error?: { message?: string } | null };
            const ok = r.response && r.response.status_code < 300;
            out.set(r.custom_id, ok ? { answer: r.response!.body } : { error: r.response?.body?.error?.message ?? r.error?.message ?? 'no reason was given' });
          }
        return out;
      },
    };
  }

  /** What a whole answer (not a stream) says. `keep`: what the caller may show as the raw answer. */
  answer(raw: unknown, req: ChatRequest, timing: ChatResponse['timing'], keep: unknown): ChatResponse {
    const j = raw as {
      model?: string;
      choices?: Array<{ message?: { content?: string | null; tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }> }; finish_reason?: string }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
    };
    const msg = j.choices?.[0]?.message;
    const toolCalls = (msg?.tool_calls ?? []).map((t) => parseToolCall(t.id, t.function.name, t.function.arguments));
    return this.finish(msg?.content ?? '', toolCalls, j.usage, j.choices?.[0]?.finish_reason, j.model ?? req.model, timing, keep, req);
  }

  private finish(
    text: string,
    toolCalls: ToolCall[],
    usage: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } | undefined,
    finishReason: string | undefined,
    model: string,
    timing: ChatResponse['timing'],
    raw: unknown,
    req: ChatRequest,
  ): ChatResponse {
    const estimated = !usage;
    const input = usage?.prompt_tokens ?? estimateTokens(req.messages.map((m) => m.content).join('\n'));
    const output = usage?.completion_tokens ?? estimateTokens(text);
    return {
      text,
      toolCalls,
      usage: { inputTokens: input, outputTokens: output, totalTokens: usage?.total_tokens ?? input + output },
      usageEstimated: estimated || undefined,
      finishReason,
      model,
      timing,
      raw,
    };
  }

  async embed(texts: string[], model?: string, signal?: AbortSignal): Promise<number[][]> {
    const j = (await postJson(this.url('/embeddings'), { model: model ?? this.config.embeddingModel, input: texts }, this.headers(), {
      signal,
      redactor: this.redactor,
      provider: this.config.name,
    })) as { data?: Array<{ embedding: number[]; index: number }> };
    return (j.data ?? []).sort((a, b) => a.index - b.index).map((d) => d.embedding);
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    const res = await doFetch(this.url('/models'), undefined, this.headers(), { signal, provider: this.config.name, method: 'GET', redactor: this.redactor });
    const j = (await res.json()) as { data?: Array<{ id: string }>; models?: Array<{ name: string }> };
    return (j.data?.map((d) => d.id) ?? j.models?.map((m) => m.name) ?? []).sort();
  }
}

