import { ApsError } from '../../errors.js';
import type { ProviderConfig } from '../../model/types.js';
import { A2aClient } from '../../protocols/a2a/client.js';
import { sha256Hex } from '../../util/hash.js';
import type { Redactor } from '../../util/redact.js';
import { configuredHeaders, StreamTimer } from '../http.js';
import { estimateTokens, type ChatMessage, type ChatRequest, type ChatResponse, type LlmProvider } from '../types.js';

type Place = { contextId: string; taskId?: string };
const REMEMBERED = 500;
/**
 * The conversations of the answers given here, by agent and the messages up to and with the answer. Shared by the providers made for one
 * agent (each run makes its own). A place is taken by the one that goes on from it, so two equal conversations do not land in one.
 */
const places = new Map<string, Place[]>(); // bounded: REMEMBERED keys, the oldest goes first

/**
 * An agent that speaks A2A as a provider: the Playground, prompts, evaluations and security tests talk to it like to a model. The agent
 * keeps its own conversation, a chat request brings all of it: a request that goes on from an answer given here sends only the new
 * message, in the agent's conversation; one that does not (a prompt with turns written in it) sends the turns before as text.
 */
export class A2aProvider implements LlmProvider {
  constructor(
    readonly config: ProviderConfig,
    private apiKey: string | undefined,
    private redactor?: Redactor,
  ) {}

  private open(signal?: AbortSignal): Promise<A2aClient> {
    return A2aClient.open(this.config.baseUrl ?? '', { apiKey: this.apiKey || undefined, headers: Object.fromEntries(configuredHeaders(this.config)), signal, redactor: this.redactor });
  }

  async chat(req: ChatRequest): Promise<ChatResponse> {
    if (req.tools?.length) throw new ApsError('ConfigurationError', `${this.config.name} is an A2A agent: it uses its own tools, and takes none from here`);
    if (req.messages.some((m) => m.images?.length)) throw new ApsError('ConfigurationError', `Images are not sent to an A2A agent (${this.config.name})`);
    const last = req.messages.at(-1);
    if (!last) throw new ApsError('ValidationError', 'There is no message to send');
    const before = req.messages.slice(0, -1);
    const client = await this.open(req.signal);
    const at = this.take(before);
    const text = at ? last.content : transcript(before, last);
    const startedAt = Date.now();
    const timer = new StreamTimer();
    let said = '';
    const r = await client.send({
      text,
      ...at,
      stream: req.stream,
      onText: (t) => {
        timer.tick();
        said += t;
        req.onDelta?.(t);
      },
    });
    if (r.state === 'failed' || r.state === 'rejected' || r.state === 'canceled')
      throw new ApsError('ServerError', `${this.config.name}: the task was ${r.state}${r.text ? `: ${(this.redactor?.redactString(r.text) ?? r.text).slice(0, 500)}` : ''}`);
    if (r.state === 'auth-required') throw new ApsError('AuthenticationError', `${this.config.name} asks for a sign-in before it goes on${r.text ? `: ${r.text.slice(0, 300)}` : ''}`);
    if (!said && r.text) (timer.tick(), req.onDelta?.(r.text));
    // a task that asks something is answered in the same task; a finished one is not taken up again
    if (r.contextId) this.keep([...req.messages, { role: 'assistant', content: r.text }], { contextId: r.contextId, ...(r.state === 'input-required' ? { taskId: r.taskId } : {}) });
    const inputTokens = estimateTokens(text);
    const outputTokens = estimateTokens(r.text);
    return {
      text: r.text,
      toolCalls: [],
      usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens },
      usageEstimated: true,
      finishReason: r.state === 'input-required' ? 'input_required' : 'stop',
      model: req.model,
      timing: timer.result(startedAt),
      raw: r,
    };
  }

  /** The agent's name: there is one "model". Reading it also checks that the agent is there. */
  async listModels(signal?: AbortSignal): Promise<string[]> {
    return [(await this.open(signal)).agent.name];
  }

  private keyOf = (messages: ChatMessage[]): string => sha256Hex(JSON.stringify([this.config.id, this.config.baseUrl, this.apiKey ?? '', messages.map((m) => [m.role, m.content])]));

  private take(messages: ChatMessage[]): Place | undefined {
    if (!messages.length) return undefined;
    const key = this.keyOf(messages);
    const free = places.get(key);
    const at = free?.pop();
    if (free && !free.length) places.delete(key);
    return at;
  }

  private keep(messages: ChatMessage[], at: Place): void {
    const key = this.keyOf(messages);
    const free = places.get(key) ?? [];
    free.push(at);
    if (free.length > REMEMBERED) free.shift();
    places.set(key, free);
    if (places.size > REMEMBERED) places.delete(places.keys().next().value!);
  }
}

/** A conversation the agent does not have, as one message. */
function transcript(before: ChatMessage[], last: ChatMessage): string {
  const system = before.filter((m) => m.role === 'system').map((m) => m.content);
  const turns = before.filter((m) => m.role !== 'system');
  if (!turns.length) return [...system, last.content].filter(Boolean).join('\n\n');
  const who = (m: ChatMessage) => (m.role === 'user' ? 'User' : 'Assistant');
  return [...system, 'The conversation so far:', ...turns.map((m) => `${who(m)}: ${m.content}`), `Answer this message: ${last.content}`].filter(Boolean).join('\n\n');
}
