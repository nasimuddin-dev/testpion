/**
 * The sampler contract: what a protocol implements to be a step of a flow. A step is also a load target (a flow under
 * load runs its steps for every virtual user), so one contract gives both.
 *
 * A sampler reads its own keys from the step as written (YAML or JSON), runs it, and says what it would change (for the
 * production question) and where it sends (for the load safeguards). The runner does the rest for every step alike:
 * variables, `if`, `repeat`, retries, the time limit, scripts, `extract`, checks, traces.
 *
 * The step types added after it exist are written on it (sql, tcp, command, redis, nats, amqp, stomp, kafka, ftp, ldap,
 * mail, webhook, browser, a2a: packages/core/src/samplers). The older
 * ones (http, graphql, grpc, websocket, mcp, llm, rag, agent) are still dispatched by name in execute.ts.
 */
import type { CheckResult, TestBase } from '../model/types.js';
import type { CheckContext } from '../eval/check-registry.js';
import type { VariableScope } from '../vars/variables.js';
import type { SpanHandle } from '../trace/tracer.js';
import type { ExecServices } from './execute.js';
import { sqlSampler } from '../samplers/sql.js';
import { tcpSampler } from '../samplers/tcp.js';
import { commandSampler } from '../samplers/command.js';
import { redisSampler } from '../samplers/redis.js';
import { natsSampler } from '../samplers/nats.js';
import { amqpSampler } from '../samplers/amqp.js';
import { stompSampler } from '../samplers/stomp.js';
import { kafkaSampler } from '../samplers/kafka.js';
import { ftpSampler } from '../samplers/ftp.js';
import { ldapSampler } from '../samplers/ldap.js';
import { mailSampler } from '../samplers/mail.js';
import { webhookSampler } from '../samplers/webhook.js';
import { browserSampler } from '../samplers/browser.js';
import { a2aSampler } from '../samplers/a2a.js';

export interface SamplerResult {
  /** What the checks and `extract` see: the status, the body (JSONPath runs on it), the text, the time. */
  ctx: Omit<CheckContext, 'testType'>;
  /** One line of what was sent, and the answer as text, for the results. */
  input?: string;
  output?: string;
  metadata?: Record<string, unknown>;
  /** Checks of the sampler's own (an answer that was cut short …). */
  checks?: CheckResult[];
}

export interface Sampler<T extends TestBase = TestBase> {
  /** The step's `type:`. */
  type: string;
  aliases?: string[];
  /** One line for the list of step types in messages. */
  summary: string;
  /** The step's own fields from the step as written; a problem is thrown as a ConfigurationError that ends with `where`. */
  read(raw: Record<string, unknown>, where: string): Record<string, unknown>;
  run(test: T, scope: VariableScope, svc: ExecServices, span: SpanHandle, signal: AbortSignal): Promise<SamplerResult>;
  /** What the step does, for the question before a production environment is changed. */
  production?(test: T, scope: VariableScope): { action: string; changesData: boolean };
  /** Where the step sends, as http(s) URLs of its hosts (the load safeguards look at the host). */
  targets?(test: T, resolve: (text: string) => string): string[];
}

const samplers = new Map<string, Sampler>(); // registry: the step types on the sampler contract, registered when the module loads

/** Add a sampler (a second one of the same type or alias is refused). */
export function registerSampler(s: Sampler<never>): void {
  for (const name of [s.type, ...(s.aliases ?? [])]) {
    if (samplers.has(name)) throw new Error(`A sampler for the step type "${name}" is already there`);
    samplers.set(name, s as unknown as Sampler);
  }
}

export const samplerOf = (type: string): Sampler | undefined => samplers.get(type);
/** The step type a written type (or alias: jms, rabbitmq …) is run as; undefined for a type that is no sampler. */
export const samplerTypeOf = (type: string): string | undefined => samplers.get(type)?.type;

const isMap = (v: unknown): boolean => !!v && typeof v === 'object' && !Array.isArray(v);
/**
 * `type: kafka` is two things: the kafka step (brokers, produce / consume, sasl, registry) and, from before it, a realtime
 * test over kafka:// (url with send / subscribe, like websocket and mqtt). The step is the one that says produce: or
 * consume: as a map, or names its brokers; what has send, subscribe or mode stays the realtime test.
 */
export function isKafkaStep(raw: Record<string, unknown>): boolean {
  if (raw.send !== undefined || raw.subscribe !== undefined || raw.messages !== undefined || raw.message !== undefined || raw.mode !== undefined) return false;
  return isMap(raw.produce) || isMap(raw.consume) || raw.brokers !== undefined || raw.broker !== undefined || raw.bootstrapServers !== undefined;
}
/** The samplers, each once. */
export const samplerList = (): Sampler[] => [...new Set(samplers.values())];

for (const s of [sqlSampler, tcpSampler, commandSampler, redisSampler, natsSampler, amqpSampler, stompSampler, kafkaSampler, ftpSampler, ldapSampler, mailSampler, webhookSampler, browserSampler, a2aSampler]) registerSampler(s as unknown as Sampler<never>);
