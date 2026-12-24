import type { ChatMessage, ChatRequest, ChatResponse, ToolCall } from '../types.js';
import { estimateTokens } from '../types.js';
import { ApsError } from '../../errors.js';
import { doFetch, parseToolCall, postJson, sseEvents, StreamTimer } from '../http.js';
import { OpenAICompatibleProvider } from './openai.js';

type OutputItem = { type: string; call_id?: string; id?: string; name?: string; arguments?: string; content?: Array<{ type: string; text?: string; refusal?: string }> };
type ApiResponse = {
  model?: string;
  status?: string;
  error?: { code?: string; message?: string } | null;
  incomplete_details?: { reason?: string } | null;
  output?: OutputItem[];
  usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number } | null;
};

/**
 * OpenAI's Responses API (`/responses`): the one its newest models are made for. Embeddings and the model list are the same as in the
 * OpenAI-compatible provider. Nothing is kept at OpenAI (`store: false`): the whole conversation is sent each time, as everywhere here.
 * The API has no `seed`, so a seed in the request is not sent.
 */
export class OpenAIResponsesProvider extends OpenAICompatibleProvider {
  protected override readonly chatPath: string = '/responses';

  private toInput(m: ChatMessage): unknown[] {
    if (m.role === 'tool') return [{ type: 'function_call_output', call_id: m.toolCallId, output: m.content }];
    if (m.role === 'assistant')
      return [
        ...(m.content ? [{ role: 'assistant', content: m.content }] : []),
        ...(m.toolCalls ?? []).map((t) => ({ type: 'function_call', call_id: t.id, name: t.name, arguments: t.rawArguments ?? JSON.stringify(t.arguments) })),
      ];
    if (m.images?.length)
      return [{ role: m.role, content: [{ type: 'input_text', text: m.content }, ...m.images.map((i) => ({ type: 'input_image', image_url: `data:${i.mime};base64,${i.data}` }))] }];
    return [{ role: m.role, content: m.content }];
  }

  /** The request's body (also the line of a batch file). */
  override body(req: ChatRequest): Record<string, unknown> {
    const body: Record<string, unknown> = { model: req.model, input: req.messages.flatMap((m) => this.toInput(m)), store: false };
    if (req.temperature !== undefined) body.temperature = req.temperature;
    if (req.topP !== undefined) body.top_p = req.topP;
    if (req.maxTokens !== undefined) body.max_output_tokens = req.maxTokens;
    if (req.tools?.length)
      body.tools = req.tools.map((t) => ({ type: 'function', name: t.name, description: t.description ?? '', parameters: t.inputSchema ?? { type: 'object', properties: {} }, strict: false }));
    const f = req.responseFormat;
    if (f?.type === 'json') body.text = { format: { type: 'json_object' } };
    else if (f?.type === 'json_schema' && f.schema) body.text = { format: { type: 'json_schema', name: f.name ?? 'output', schema: f.schema, strict: false } };
    return body;
  }

  override async chat(req: ChatRequest): Promise<ChatResponse> {
    const startedAt = Date.now();
    const timer = new StreamTimer();
    const opts = { signal: req.signal, redactor: this.redactor, provider: this.config.name };
    if (!req.stream) {
      const j = (await postJson(this.url('/responses'), this.body(req), this.headers(), opts)) as ApiResponse;
      return this.answer(j, req, timer.result(startedAt), j);
    }
    const res = await doFetch(this.url('/responses'), { ...this.body(req), stream: true }, this.headers(), opts);
    let text = '';
    let done: ApiResponse | undefined;
    for await (const ev of sseEvents(res)) {
      if (ev.data === '[DONE]') break;
      let e: { type?: string; delta?: string; message?: string; response?: ApiResponse };
      try {
        e = JSON.parse(ev.data);
      } catch {
        continue;
      }
      if ((e.type === 'response.output_text.delta' || e.type === 'response.refusal.delta') && e.delta) {
        timer.tick();
        text += e.delta;
        req.onDelta?.(e.delta);
      } else if (e.type === 'response.function_call_arguments.delta') timer.tick();
      else if (e.type === 'error') throw this.failed(e.message);
      else if (e.type === 'response.completed' || e.type === 'response.incomplete' || e.type === 'response.failed') done = e.response;
    }
    if (!done) throw new ApsError('ProtocolError', `${this.config.name} ended the stream before the answer was complete`, { details: { text: text.slice(0, 1000) } });
    return this.answer(done, req, timer.result(startedAt), undefined);
  }

  private failed(message: string | undefined): ApsError {
    return new ApsError('ServerError', `${this.config.name} could not answer: ${(this.redactor?.redactString(message ?? '') ?? message ?? '').slice(0, 500) || 'no reason was given'}`);
  }

  /** What the response object says, as every provider here says it. */
  override answer(raw: unknown, req: ChatRequest, timing: ChatResponse['timing'], keep: unknown): ChatResponse {
    const j = raw as ApiResponse;
    if (j.status === 'failed' || j.error) throw this.failed(j.error?.message);
    let text = '';
    const toolCalls: ToolCall[] = [];
    for (const o of j.output ?? []) {
      if (o.type === 'message') for (const c of o.content ?? []) text += c.text ?? c.refusal ?? '';
      else if (o.type === 'function_call') toolCalls.push(parseToolCall(o.call_id ?? o.id ?? `call_${toolCalls.length}`, o.name ?? '', o.arguments));
    }
    const input = j.usage?.input_tokens ?? estimateTokens(req.messages.map((m) => m.content).join('\n'));
    const output = j.usage?.output_tokens ?? estimateTokens(text);
    const cut = j.incomplete_details?.reason;
    return {
      text,
      toolCalls,
      usage: { inputTokens: input, outputTokens: output, totalTokens: j.usage?.total_tokens ?? input + output },
      usageEstimated: !j.usage || undefined,
      // the words of the chat API, so a check on the finish reason reads the same with both
      finishReason: cut ? (cut === 'max_output_tokens' ? 'length' : cut) : toolCalls.length ? 'tool_calls' : 'stop',
      model: j.model ?? req.model,
      timing,
      raw: keep,
    };
  }
}
