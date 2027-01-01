/**
 * Core domain model for TestPion.
 * Everything persisted to disk or exchanged between the engine, the desktop UI and
 * the CLI is described here. Types are intentionally plain JSON-serialisable data.
 */

export const SCHEMA_VERSION = '1.0';

export type { KeyValue } from '@testpion/shared';
import { DEFAULT_REDACT_FIELDS } from '@testpion/shared';
export { DEFAULT_REDACT_FIELDS };
import type { RunOverTime, SuiteLimits } from './run-limit-types.js'; import type { KeyValue, RagJudgeSetup, RagTarget } from '@testpion/shared';
import type { AssertTest, ConditionTest, DelayTest, FlowTest, ForEachSpec, LogTest, ScriptTest, SetTest, UntilSpec } from './flow-types.js';
// the flow blocks' types (a flow's own steps: delay, condition, script, sub-flow, log, set, assert) live in flow-types.ts
export type * from './flow-types.js';

/* ------------------------------------------------------------------ auth */

// the auth types live in auth-types.ts (this file stays under its size cap)
import type { AuthConfig, McpOAuthConfig } from './auth-types.js';
export type { AuthConfig };

/* ------------------------------------------------------------------ http */

export type BodyConfig =
  | { type: 'none' }
  | { type: 'json' | 'xml' | 'text' | 'html'; content: string }
  | { type: 'form-urlencoded'; fields: KeyValue[] }
  | { type: 'multipart'; fields: Array<KeyValue & { kind?: 'text' | 'file'; contentType?: string }> }
  | { type: 'binary'; filePath: string; contentType?: string };

export interface HttpSettings {
  timeoutMs?: number;
  followRedirects?: boolean; maxRedirects?: number;
  omitHeaders?: string[]; // automatic headers not to send (names of OMITTABLE_HEADERS, shared/automatic-headers.ts); a header the request writes itself is always sent
  /** Disable TLS verification (development only). */
  insecure?: boolean;
  proxy?: string;
  socketPath?: string; // connect to this unix socket (Windows: a named pipe, \\.\pipe\name) instead of the URL's host: http://localhost/v1.44/info with /var/run/docker.sock
  clientCert?: { certPath: string; keyPath: string; caPath?: string; passphrase?: string };
  /** Maximum number of body bytes kept in memory for preview. The full body is streamed to disk. */
  maxPreviewBytes?: number; maxResponseBytes?: number; // maxResponseBytes: a longer body stops the download and fails the request (0 or unset: no limit)
  /** Retry a failed attempt this many times (0–5): network errors, timeouts, 429 and 5xx for safe methods; POST and PATCH only when the connection failed (the server may have acted otherwise). */
  retries?: number;
  /** First wait between attempts in ms (doubles each time, max 10 s; Retry-After wins). Default 500. */
  retryDelayMs?: number;
  /** An event stream whose server sends nothing for this long (ms) ends with the events it had and `streamStopped` (never an error). 0 or unset: it stays open until cancelled. */
  streamIdleMs?: number;
  /** Spread the waits between retries randomly (default on): parallel requests that failed together do not retry together. false: exactly base * 2^attempt. */
  retryJitter?: boolean;
  /** Use HTTP/1.1 only. By default HTTP/2 is offered over https (ALPN) and used when the server supports it. */
  http1Only?: boolean;
  /** On a 301/302 redirect keep the original method and body (by default POST becomes GET; 303 is always GET). */
  followOriginalMethod?: boolean;
  /** Keep the Authorization header when a redirect goes to another host (by default it's removed). */
  followAuthorizationHeader?: boolean;
  /** Remove the Referer header from redirected requests. */
  removeRefererOnRedirect?: boolean;
  /** Percent-encode the URL's query and path variable values (default true). Off sends them as typed, apart from characters that can't be sent at all (spaces, non-ASCII). */
  encodeUrl?: boolean;
  /** Don't send cookies from the workspace cookie jar and don't store this request's cookies in it. */
  disableCookieJar?: boolean;
  /** Oldest / newest TLS version to negotiate (Postman's "TLS protocols disabled during handshake"). */
  tlsMinVersion?: TlsVersion;
  tlsMaxVersion?: TlsVersion;
  /** OpenSSL cipher list for the handshake, in order of preference, e.g. `ECDHE-RSA-AES128-GCM-SHA256:ECDHE-RSA-AES256-GCM-SHA384`. */
  ciphers?: string;
}

type TlsVersion = 'TLSv1' | 'TLSv1.1' | 'TLSv1.2' | 'TLSv1.3';

export interface HttpRequestSpec {
  method: string;
  url: string;
  params?: KeyValue[];
  /** Values for `:name` segments in the URL path (Postman path variables). */
  pathVariables?: KeyValue[];
  /** Free-form documentation shown in collection docs. */
  description?: string;
  headers?: KeyValue[];
  cookies?: KeyValue[];
  auth?: AuthConfig;
  body?: BodyConfig;
  settings?: HttpSettings;
}

export interface TimelinePhase {
  name: string;
  startMs: number;
  durationMs: number;
}

export interface HttpResponseData {
  status: number;
  statusText: string;
  /** How many attempts it took (when the request has retries). */
  attempts?: number;
  /** The HTTP version the response came over: "1.1" or "2". */
  httpVersion?: string;
  headers: Array<[string, string]>;
  cookies: Array<{ name: string; value: string; attributes: Record<string, string> }>;
  /** Body preview (UTF-8 decoded, possibly truncated). */
  bodyPreview: string;
  truncated: boolean;
  /** Total body size in bytes. */
  size: number;
  contentType: string;
  /** Path on disk of the full payload when persisted. */
  payloadPath?: string;
  durationMs: number;
  timeline: TimelinePhase[];
  /** The connection the request went over: reused from the pool or new (then the timeline has DNS / TCP / TLS), its peer and TLS version. */
  connection?: {
    reused: boolean;
    remoteAddress?: string;
    remotePort?: number;
    tlsProtocol?: string;
    cipher?: string;
    /** HTTPS: the server's certificate (subject, issuer, validity and days left). */
    certificate?: { subject?: string; issuer?: string; validFrom?: string; validTo?: string; daysLeft?: number; altNames?: string[]; fingerprint256?: string };
  };
  /** Final URL (after redirects) with secrets redacted. */
  url: string;
  redirected: boolean; redirects?: Array<{ status: number; method: string; url: string; location: string; durationMs: number }>; // each hop that was followed, in order (addresses redacted)
  /** A request with a message signature (RFC 9421): the text that was signed, with secrets redacted. */
  signatureBase?: string;
  /** Parsed JSON body when the preview is complete and parses. */
  json?: unknown;
  /** Server-Sent Events of a text/event-stream response, in arrival order. */
  events?: Array<{ event: string; data: string; id?: string; retry?: number; atMs: number }>;
  /** Events not kept because the stream exceeded the limit. */
  eventsDropped?: number;
  /** The stream was stopped by the user (the response holds what arrived until then). */
  streamStopped?: boolean;
}

/* ------------------------------------------------------------------ graphql */

export interface GraphQLRequestSpec {
  endpoint: string;
  query: string;
  variables?: string | Record<string, unknown>;
  operationName?: string;
  headers?: KeyValue[];
  auth?: AuthConfig;
  settings?: HttpSettings;
  connectionParams?: string | Record<string, unknown>; // a subscription over WebSocket: the data of connection_init (JSON)
  persistedQueries?: boolean; subscriptionTransport?: 'sse'; // automatic persisted queries (APQ): the query's hash first, the query once the server asks; subscriptions over server-sent events instead of WebSocket
}

/* ------------------------------------------------------------------ mcp */

type McpTransportConfig =
  | { transport: 'stdio'; command: string; args?: string[]; env?: Record<string, string>; cwd?: string }
  | { transport: 'streamable-http'; url: string; headers?: KeyValue[]; oauth?: McpOAuthConfig }
  | { transport: 'sse'; url: string; headers?: KeyValue[]; oauth?: McpOAuthConfig }
  /** An MCP mock running in-process from a definition file (`mocks/*.mcp-mock.yaml`, relative to the workspace). */
  | { transport: 'mock'; mockFile: string };

export type McpServerConfig = { id: string; name: string; /** Folder in the server list of older versions (storage/loose-servers.ts places such a server in a collection). */ folder?: string; /** The collection it belongs to, among its requests: in `folderId` (none: its top level), after the sibling `after` (as a gRPC call is placed). */ collectionId?: string; folderId?: string; after?: string; /** Which MCP revisions to speak: `auto` asks the server first (2026-07-28 when it offers it), `legacy` uses the 2025 handshake only. Default: auto over Streamable HTTP, legacy elsewhere. */ protocol?: 'auto' | 'legacy' } & McpTransportConfig;

/* ------------------------------------------------------------------ ai */

export type ProviderKind = 'openai-compatible' | 'openai-responses' | 'azure-openai' | 'anthropic' | 'gemini' | 'vertex' | 'bedrock' | 'ollama' | 'a2a' | 'mock';

interface RateLimitConfig {
  requestsPerSecond?: number;
  requestsPerMinute?: number;
  tokensPerMinute?: number;
  concurrency?: number;
}

export interface ProviderConfig {
  id: string;
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  /** Template or secret reference, e.g. `{{$secret.provider.openai.apiKey}}` or `{{$env.OPENAI_API_KEY}}`. Never a literal key on disk. */
  apiKey?: string;
  defaultModel?: string;
  embeddingModel?: string;
  /** Models that take images (names or `*` globs); unset: decided by the kind and the model name (ai/vision.ts). */
  visionModels?: string[];
  /** Azure OpenAI api-version, Anthropic version header, etc. */
  apiVersion?: string;
  /** AWS region (Amazon Bedrock); defaults to the one in the base URL. */
  region?: string;
  headers?: KeyValue[];
  rateLimit?: RateLimitConfig;
  timeoutMs?: number;
}

export interface ModelRef {
  /** Provider id, provider name, or provider kind. */
  provider: string;
  name?: string;
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  seed?: number;
}

export interface PriceEntry {
  /** Provider kind or id; `*` matches any. */
  provider: string;
  /** Exact model name or a glob with `*`. */
  model: string;
  inputPerMillion: number;
  outputPerMillion: number;
  currency?: string;
  /** Version / effective date so reports record which price table was used. */
  version: string;
}

/* ------------------------------------------------------------------ checks */

/**
 * A check is an assertion (deterministic) or an evaluator (heuristic, semantic or AI judge).
 * Every check result records its `source` so AI-generated judgements are never confused
 * with deterministic results.
 */
export interface CheckConfig {
  type: string;
  name?: string;
  path?: string;
  expected?: unknown;
  [option: string]: unknown;
}

export type CheckSource = 'deterministic' | 'heuristic' | 'semantic' | 'ai-judge';

export interface CheckResult {
  type: string;
  name: string;
  passed: boolean;
  source: CheckSource;
  score?: number;
  message: string;
  expected?: unknown;
  actual?: unknown;
  explanation?: string;
  metadata?: Record<string, unknown>;
}

/* ------------------------------------------------------------------ tests */

export type TestType = 'http' | 'graphql' | 'grpc' | 'websocket' | 'mcp' | 'llm' | 'rag' | 'agent' | 'delay' | 'condition' | 'script' | 'flow' | 'log' | 'set' | 'assert' | 'sql' | 'tcp' | 'command' | 'redis' | 'nats' | 'amqp' | 'stomp' | 'kafka' | 'ftp' | 'ldap' | 'mail' | 'webhook' | 'browser' | 'a2a';

export interface TestBase {
  id?: string;
  name: string;
  type: TestType;
  description?: string;
  tags?: string[];
  skip?: boolean;
  timeoutMs?: number;
  retries?: number;
  dependsOn?: string[];
  variables?: Record<string, unknown>; dataKeys?: string[]; // dataKeys: the names among `variables` that are a data row's fields (data: their {{placeholders}} are text)
  preRequestScript?: string;
  testScript?: string;
  /** For requests run from a collection: collection, folder and request names (tp.execution.location). */
  location?: string[];
  /** Extract values from the result body into runtime variables: `{ token: "$.access_token" }`. */
  extract?: Record<string, string | import('../util/extractors.js').ExtractSpec>;
  assertions?: CheckConfig[];
  evaluators?: CheckConfig[];
  /** Source file this test was loaded from (set by the loader). */
  file?: string;
  /** Run the step only when this expression is true (`status == 200 && {{count}} > 0`); else it is skipped with the reason. */
  if?: string;
  /** A branch of a condition step it depends on: runs when the condition came out true (or false); else it is skipped. */
  when?: boolean;
  /** Run the step this many times ({{$index}} is 0, 1, …). */
  repeat?: number;
  /** Run the step once per row: the row's fields, {{$index}} and {{$item}} are its variables. */
  forEach?: ForEachSpec;
  /** Poll: run the step again until this is true on its response (a Wait until block). */
  until?: UntilSpec;
  /** Clean-up: runs after every other step of its file, whatever happened (also after failures and a stop). */
  finally?: boolean;
  /** A parallel group: the steps of the file with the same group may run at the same time (dependsOn still applies). */
  parallel?: string;
  /** A rate limit: the least time (ms) between the starts of two paced steps of a run (`pace: 250ms`), whatever the concurrency. */
  paceMs?: number;
  load?: import('../runner/load-keys.js').StepLoad; // what the step does when its flow is under load: once, share, oneOf, inTurn, lock, transaction
}

export interface HttpTest extends TestBase {
  type: 'http';
  request: HttpRequestSpec; resources?: import('../protocols/http/page-resources.js').PageResourcesOptions; // resources: an HTML page with what it embeds, like a browser
}

export interface GraphQLTest extends TestBase {
  type: 'graphql';
  endpoint: string;
  query: string;
  graphqlVariables?: Record<string, unknown> | string;
  operationName?: string;
  headers?: KeyValue[];
  auth?: AuthConfig;
  connectionParams?: string | Record<string, unknown>; settings?: HttpSettings; // as in GraphQLRequestSpec (settings: of its collection and folders)
  persistedQueries?: boolean; subscriptionTransport?: 'sse'; // APQ (graphql.ts): the query's hash first; subscription.ts
  events?: number; // a subscription: stop after this many events (default 1)
  /** A subscription: listen at most this long, in milliseconds (default 10000). */
  waitMs?: number;
}

export interface GrpcTest extends TestBase {
  type: 'grpc';
  /** `host:port`, `grpcs://host:port` for TLS. */
  target: string;
  /** `package.Service/Method` */
  method: string;
  /** Request message; a list of messages for client-streaming methods. */
  message?: unknown;
  metadata?: KeyValue[];
  /** .proto files (workspace paths); imports resolve by path, e.g. `import "vet/v1/common.proto"` finds `protos/vet/v1/common.proto`. Empty: the server is asked through gRPC server reflection. */
  protos: string[];
  /** .proto files given inline (a gRPC call saved in the app keeps its files); used instead of `protos`. */
  protoFiles?: Array<{ name: string; text: string }>;
  /** A FileDescriptorSet (base64) from an earlier server reflection; used when there are no .proto files. */
  descriptorSet?: string;
  tls?: boolean;
  web?: boolean; connect?: boolean; // gRPC-Web (HTTP/1.1, grpc-web.ts) or the Connect protocol (connect.ts) instead of gRPC
}

/**
 * Connect to a WebSocket (or Socket.IO) server, send messages / emit events in order, listen for `waitMs`,
 * close. Assertions run on `{ connected, received: [...], messages: [...] }`: `received` holds each
 * received payload (parsed as JSON when it is JSON; Socket.IO: `{ event, data }`).
 */
export interface WebSocketTest extends TestBase {
  type: 'websocket';
  /** ws:// or wss:// (WebSocket), http(s)://host/namespace (Socket.IO), mqtt(s):// (MQTT), kafka(s)://broker:9092 (Kafka). */
  url: string;
  mode?: 'websocket' | 'socketio' | 'mqtt' | 'kafka'; events?: number; // events: stop listening once this many messages arrived (waitMs is then the longest wait)
  /** WebSocket: text frames (objects are sent as JSON). Socket.IO: `{ event, args?, ack? }`. MQTT: `{ topic, payload?, qos?, retain? }`. Kafka: `{ topic, payload?, key?, headers?, partition? }`. */
  send?: Array<string | Record<string, unknown>>;
  /** MQTT: topic filters to subscribe to first. Kafka: topics to read (`fromBeginning` to read what is already there). */
  subscribe?: Array<string | { topic: string; qos?: 0 | 1 | 2; fromBeginning?: boolean }>;
  /** Kafka: the consumer group (default: one of its own) and the SASL mechanism for username / password. */
  groupId?: string;
  mechanism?: 'plain' | 'scram-sha-256' | 'scram-sha-512';
  /** MQTT: client ID, username and password (use {{variables}} for secrets). */
  clientId?: string;
  username?: string;
  password?: string;
  /** How long to listen after the last message (ms, default 1500). */
  waitMs?: number;
  headers?: KeyValue[];
  protocols?: string[];
  auth?: Record<string, unknown>;
  path?: string;
}

export interface McpTest extends TestBase {
  type: 'mcp';
  server: string | McpServerConfig;
  tool?: string;
  arguments?: Record<string, unknown>;
  resource?: string;
  prompt?: { name: string; arguments?: Record<string, string> };
  /** How to answer the server's elicitation requests (it asks the user for input): accept with content, decline or cancel. */
  elicitation?: { action?: 'accept' | 'decline' | 'cancel'; content?: Record<string, unknown> };
  /** How to answer the server's sampling requests (it asks for an LLM completion): a fixed reply. */
  sampling?: { text: string; model?: string };
  /** Roots (folders) the client offers the server: paths or file:// URIs. */
  roots?: string[];
}

export interface ResponseFormat {
  type: 'text' | 'json' | 'json_schema';
  name?: string;
  schema?: Record<string, unknown>;
}

export interface LlmTest extends TestBase {
  type: 'llm';
  model: ModelRef;
  system?: string;
  prompt: string | { template: string; system?: string };
  input?: Record<string, unknown>;
  expected?: unknown;
  responseFormat?: ResponseFormat;
  limits?: { latency_ms?: number; tokens?: number; output_tokens?: number; cost?: number };
}

export interface RetrievedDoc {
  id: string;
  text: string;
  score?: number;
  source?: string;
  /** An image this chunk holds: a data URI, an http(s) URL or a workspace path (eval/rag/images.ts). */
  image?: string;
}

export interface RagTest extends TestBase {
  type: 'rag';
  question: string;
  contexts: RetrievedDoc[];
  /** `contexts: "{{var}}"`: the contexts come from a variable when the test runs. */
  contextsFrom?: string;
  expected?: string;
  /** Pre-computed answer from the system under test. When omitted, `model` generates one. */
  answer?: string;
  model?: ModelRef;
  prompt?: string;
  /** A RAG system to call (eval/rag/run-target.ts): the question goes to it and its answer and contexts are scored. */
  target?: RagTarget;
  /** The gold chunks and their ids of the dataset record (the metrics that compare the retrieval with them). */
  referenceContexts?: string[];
  referenceIds?: string[];
  /** The judge of the judged metrics (else the AI settings' large model; never a silent mock) and its limits for the run. */
  judge?: RagJudgeSetup;
  /** Call the target this many times per question (2 to 10) and score the mean of the calls (runner/rag-repeat.ts). */
  targetRepeats?: number;
}

export interface MockTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  /** Static result returned when the agent calls the tool (templated with `{{args.x}}`). */
  result?: unknown;
}

export interface AgentTest extends TestBase {
  type: 'agent';
  model: ModelRef;
  system?: string;
  input: string;
  tools?: MockTool[];
  /** MCP server names/ids whose tools are exposed to the agent. */
  mcpServers?: string[];
  maxSteps?: number;
}

export type TestCase = HttpTest | GraphQLTest | GrpcTest | WebSocketTest | McpTest | LlmTest | RagTest | AgentTest | DelayTest | ConditionTest | ScriptTest | FlowTest | LogTest | SetTest | AssertTest | import('../samplers/sql.js').SqlTest | import('../samplers/tcp.js').TcpTest | import('../samplers/command.js').CommandTest | import('../samplers/redis.js').RedisTest | import('../samplers/nats.js').NatsTest | import('../samplers/amqp.js').AmqpTest | import('../samplers/stomp.js').StompTest | import('../samplers/kafka.js').KafkaTest | import('../samplers/ftp.js').FtpTest | import('../samplers/ldap.js').LdapTest | import('../samplers/mail.js').MailTest;

export interface SuiteConfig extends SuiteLimits {
  name: string;
  description?: string;
  /** Paths or globs (relative to suite file) of test files/directories. */
  tests: string[];
  setup?: string[];
  teardown?: string[];
  concurrency?: number;
  retries?: number;
  timeoutMs?: number;
  environment?: string;
  tags?: string[];
  file?: string;
  /** The suite offered to AI agents as an MCP tool (expose: { tool, description, inputs }). */
  expose?: { tool: string; description?: string; inputs?: Array<{ name: string; description?: string; default?: string; required?: boolean }> };
}

/* ------------------------------------------------------------------ results */

export type TestStatus = 'passed' | 'failed' | 'skipped' | 'error';

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface TestResult {
  id: string;
  name: string;
  type: TestType;
  status: TestStatus;
  file?: string;
  startedAt: string;
  durationMs: number;
  attempts: number;
  checks: CheckResult[];
  error?: NormalizedError;
  latencyMs?: number;
  tokens?: TokenUsage;
  costUsd?: number;
  model?: string;
  traceId?: string;
  /** Small, redacted summary of the output (for reports). */
  output?: string;
  input?: string;
  metadata?: Record<string, unknown>;
  /**
   * The run's variables after the step: what earlier steps extracted or scripts set, and any other value that changed
   * since the run started (the flow debugger's history and variables timeline). Bounded: each value at most 4 KB,
   * secrets redacted; absent when the run has no such variables.
   */
  variables?: Record<string, unknown>;
  /** A person's verdict on the result (kept beside the run, in reviews.json; added when results are read). */
  review?: ResultReview;
  /** The test's tags (an evaluation case's: its dataset record's `tags`), when it has any. */
  tags?: string[];
}

/** A person's verdict on a result: good or bad, and why. The checks measure; a reviewer decides. */
export interface ResultReview {
  rating?: 'good' | 'bad';
  note?: string;
  /** ISO time of the last change. */
  at: string;
  /** Who reviewed (the app's user name, an agent's name), when known. */
  by?: string;
}

export interface LatencyStats {
  count: number;
  min: number;
  max: number;
  mean: number;
  p50: number;
  p90: number;
  p95: number;
  p99: number;
}

export interface RunSummary extends RunOverTime {
  runId: string;
  name: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  errors: number;
  latency: LatencyStats;
  tokens: TokenUsage;
  costUsd: number;
  /** RAG evaluations: what the judge models cost (USD, from the price table; cached verdicts cost nothing), apart from `costUsd` of the systems under test. */
  judgeCostUsd?: number;
  cancelled: boolean;
  environment?: string;
  /** Averages of scored checks by type, e.g. `{ "llm-judge": 0.87 }`. */
  scores: Record<string, { mean: number; count: number }>;
  reproducibility: Record<string, unknown>;
  /** The test files the run included (at most 50, as the results name them): a flow's run history finds its runs by them. */
  files?: string[];
  /** What started it, so it can be run again the same way (WF-08: Run again, Rerun last run). */
  origin?: RunOrigin;
}

/** What a run ran: test files (under tests/, with their filters) or a collection (some of its folders and requests). */
export type RunOrigin =
  /** `ids`: only these tests of the files ran (Run again on some results); running it again runs only them again. */
  | { kind: 'tests'; paths: string[]; ids?: string[]; grep?: string; tags?: string[] }
  /** `rerun`: the selection was failed requests run again, with the earlier requests they need as setup. */
  | { kind: 'collection'; collectionId: string; selection?: string[]; iterations?: number; rerun?: boolean };

/* ------------------------------------------------------------------ errors */

export type ErrorKind =
  | 'NetworkError'
  | 'TimeoutError'
  | 'AuthenticationError'
  | 'AuthorizationError'
  | 'ValidationError'
  | 'RateLimitError'
  | 'ServerError'
  | 'ProtocolError'
  | 'SchemaError'
  | 'EvaluationError'
  | 'ConfigurationError'
  | 'CancelledError'
  | 'ScriptError'
  /** A save over a newer version of the same thing (another window, a git pull, the CLI): nothing was written. details: { theirs, mine }. */
  | 'ConflictError'
  /** This user may not use this part of TestPion (a server host's permission for a method group; the desktop owner may use all). */
  | 'Forbidden'
  /** A bug in TestPion itself (a TypeError, an unexpected exception): not the user's request or server. */
  | 'InternalError';

export interface NormalizedError {
  kind: ErrorKind;
  message: string;
  /** What happened. */
  what: string;
  /** Why it (probably) happened. */
  why: string;
  suggestions: string[];
  details?: Record<string, unknown>;
}

/* ------------------------------------------------------------------ trace */

export type SpanKind = 'http' | 'graphql' | 'grpc' | 'llm' | 'tool' | 'mcp' | 'evaluation' | 'script' | 'test' | 'internal';

export interface Span {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: SpanKind;
  startTime: number;
  endTime?: number;
  durationMs?: number;
  status: 'ok' | 'error' | 'unset';
  attributes: Record<string, unknown>;
  input?: unknown;
  output?: unknown;
  error?: string;
  events?: Array<{ time: number; name: string; attributes?: Record<string, unknown> }>;
}

export interface Trace {
  traceId: string;
  name: string;
  startTime: number;
  endTime?: number;
  status: 'ok' | 'error' | 'unset';
  spans: Span[];
}

/* ------------------------------------------------------------------ workspace */

export interface Workspace {
  schemaVersion: string;
  id: string;
  name: string;
  description?: string;
  variables: KeyValue[];
  createdAt: string;
  updatedAt: string;
  shared?: Array<{ path: string; kinds: Array<'environments' | 'specs' | 'datasets' | 'prompts'> }>; // other workspaces' folders read here, read-only (storage/shared-sources.ts)
}

export interface EnvironmentVariable {
  key: string;
  /** For secret variables this is empty on disk; the value lives in the secret store. */
  value: string;
  secret?: boolean;
  enabled?: boolean; valueType?: KeyValue['valueType']; // (the type: number, boolean or JSON instead of text, shared/variable-types.ts)
}

export interface Environment {
  /** The version of the file this was read from (never written to it): a save that carries it is refused when someone else changed the file since. */
  etag?: string;
  id: string;
  name: string;
  variables: EnvironmentVariable[];
  /** Marks the environment as production: anything that can change data there (load tests too) asks first, or needs --allow-production. */
  isProduction?: boolean; ownCookies?: boolean; // ownCookies: a cookie jar of its own, not the workspace's (cookie-jar.ts)
  color?: string;
  /** A tenant, a customer or a deployment the environment belongs to ("Acme"): lists and pickers show "Acme ▸ Staging" and keep a group together. */
  group?: string;
  /** Position in environment lists and pickers (lowest first); environments without one follow, by file name. */
  order?: number;
  /** Set on a listed environment whose file cannot be read (invalid JSON): why. It has no variables then; never saved. */
  problem?: string;
  /** From another workspace's folder (workspace.json `shared`): that folder's name; changed there (`readOnly`), never saved here. */
  shared?: string;
  readOnly?: boolean;
}

/** A saved response of a request (Postman "example"): documents the API and feeds the mock server. */
export interface SavedExample {
  id: string;
  name: string;
  status: number;
  statusText?: string;
  headers: KeyValue[];
  body: string;
  /** The request that produced this response, when it differs from the saved request. */
  request?: { method: string; url: string; headers?: KeyValue[]; body?: string };
  createdAt?: string;
}

export interface SavedHttpRequest {
  kind: 'http';
  id: string;
  name: string;
  /** Marked as a favourite: the explorer lists it at the top (Favorites). */
  favorite?: boolean;
  request: HttpRequestSpec;
  /** Markdown documentation for the request. */
  description?: string;
  preRequestScript?: string;
  testScript?: string;
  assertions?: CheckConfig[];
  examples?: SavedExample[];
}

export interface SavedGraphQLRequest {
  kind: 'graphql';
  id: string;
  name: string;
  /** Marked as a favourite: the explorer lists it at the top (Favorites). */
  favorite?: boolean;
  request: GraphQLRequestSpec;
  assertions?: CheckConfig[];
  /** Run before the request (after the collection's and folders'); tp.request.url is the endpoint, headers can be changed. */
  preRequestScript?: string;
  /** Run after the response (tp.response is the GraphQL HTTP response). */
  testScript?: string;
}

export interface CollectionFolder {
  kind: 'folder';
  id: string;
  name: string;
  items: CollectionNode[];
  auth?: AuthConfig;
  /** What the folder is for (shown in the docs; Postman, Insomnia and Bruno folders carry one). */
  description?: string;
  /** Headers sent with every request inside (the request's own win; an inner folder's win over an outer one's). */
  headers?: KeyValue[];
  /** Request settings the requests inside inherit (their own win). */
  settings?: HttpSettings;
  /** Folder variables: visible to the requests inside (inner folders win), below request and data variables. */
  variables?: KeyValue[];
  /** Run before the pre-request script of every request inside (after the collection's and outer folders'). */
  preRequestScript?: string;
  /** Run after every request inside (after the collection's and outer folders' test scripts). */
  testScript?: string;
}

export type CollectionNode = CollectionFolder | SavedHttpRequest | SavedGraphQLRequest;

export interface Collection {
  /** The version of the file this was read from (never written to it): a save that carries it is refused when someone else changed the file since. */
  etag?: string;
  schemaVersion: string;
  id: string;
  name: string;
  description?: string;
  version: number;
  variables: KeyValue[];
  auth?: AuthConfig;
  /** Headers sent with every request of the collection (folders and requests override them). */
  headers?: KeyValue[];
  /** Request settings every request of the collection inherits. */
  settings?: HttpSettings;
  preRequestScript?: string;
  testScript?: string;
  items: CollectionNode[];
  updatedAt: string;
}

export interface HistoryEntry {
  id: string;
  timestamp: string;
  /** `capture`: a Debugger capture session made into something (a collection, a flow, a saved HAR session). */
  kind: 'http' | 'graphql' | 'grpc' | 'mcp' | 'llm' | 'websocket' | 'capture';
  name: string;
  /** A `capture` entry: what was captured and what it became (debugger/capture-history.ts). */
  capture?: CaptureSessionInfo;
  method?: string;
  url?: string;
  status?: number | string;
  durationMs?: number;
  size?: number;
  request?: unknown;
  responseMeta?: unknown;
  payloadPath?: string;
  traceId?: string;
  /** The saved request this entry was sent from (for per-request response history). */
  collectionId?: string;
  requestId?: string;
  /** `request` is a preview: a value (a body, a prompt) longer than 64 KB was cut when it was stored. */
  requestPreview?: boolean;
}

/** A Debugger capture session in History: the exchanges it covered and what was made of them. */
export interface CaptureSessionInfo {
  /** What the exchanges became: a collection (Save to collection), a flow (Create flow), a saved HAR session. */
  result: 'collection' | 'flow' | 'session';
  /** Opens the result (an ItemRef: a collection, a flow file, a saved capture session). */
  ref: import('@testpion/shared').ItemRef;
  /** How many exchanges, and how they came in: through the proxy (`proxy`) or the reverse proxy (`reverse`). */
  exchanges: number;
  sources: Array<'proxy' | 'reverse'>;
  /** The hosts they went to (the first 20, most requests first). */
  hosts: string[];
  /** The first and the last exchange's start (ISO). */
  from?: string;
  to?: string;
  /** How many requests / steps the result has, when it is not one per exchange (noise left out). */
  items?: number;
}

export interface AppSettings {
  schemaVersion: string;
  theme: 'system' | 'light' | 'dark';
  fontSize: number;
  /** Where responses go in the request editors: side by side, below, or auto (side by side when there is room). */
  responseLayout?: 'auto' | 'below' | 'side';
  reducedMotion: boolean;
  logLevel: 'ERROR' | 'WARN' | 'INFO' | 'DEBUG' | 'TRACE';
  /** Field names always redacted in logs, traces, reports and exports. */
  redactFields: string[];
  /**
   * OS environment variables that `{{$env.NAME}}` may read in the app (none unless added here): a shared or imported
   * collection could otherwise read any of them and send it anywhere when run. The CLI reads all of them.
   */
  envVariables?: string[];
  pricing: PriceEntry[];
  maxPreviewBytes: number;
  defaultTimeoutMs: number;
  telemetry: false;
  loadTesting: { allowRemoteHosts: boolean; maxVirtualUsers: number };
  lastWorkspace?: string;
  /** The app version whose new examples were last added to the examples workspace (once per version). */
  examplesOfferedVersion?: string;
  assistantProvider?: string;
  assistantModel?: string;
  /** AI features: small/large models, local only, privacy level, cost caps (ai/ai-settings.ts). */
  ai?: import('../ai/ai-settings.js').AiSettings;
  /** How long a workspace keeps its runs: the newest `keepRuns` (default 500) and none older than `keepDays` (default 90); 0 = no limit on that one. Applied when a workspace opens and by `testpion runs prune`. */
  retention?: { keepRuns?: number; keepDays?: number };
  workspacePaths: string[];
  /** Lowest-precedence variables shared by all workspaces. */
  globalVariables: KeyValue[];
  /** Check GitHub for a newer version when the desktop app starts. */
  checkForUpdates: boolean; /** which versions are offered: finished ones (default), or test versions too */ updateChannel?: 'stable' | 'beta'; /** closing the window keeps the app running beside the clock (monitors, mocks) */ keepInTray?: boolean;
  /** Ask before a POST / PUT / PATCH / DELETE is sent with a {{variable}} that has no value. Default on. */
  confirmUnresolvedSend?: boolean;
  /** Show a desktop notification when a run (tests, collection, evaluation) finishes while the app isn't in front. Default on. */
  notifyRunFinished?: boolean;
  /** Outbound proxy: environment variables (default), a custom proxy, a PAC file, or none. The password is in the secret store. */
  proxy?: { mode: 'env' | 'custom' | 'pac' | 'off'; url?: string; pacUrl?: string; bypass?: string; username?: string; hosts?: string };
  /** Certificate authorities HTTPS trusts besides the built-in list: the OS store and/or extra PEM certificates. */
  tls?: { systemCa?: boolean; extraCa?: string };
  /**
   * Git: how often the app fetches in the background (minutes; 0 = off, default 5) while a workspace in git with a remote is open;
   * and `autoPull`: when the fetch finds new commits and the workspace has no changes of yours, pull them (a plain fast-forward, never a merge).
   */
  git?: { autoFetchMinutes?: number; autoPull?: boolean; /** your teams (`@org/payments`): a comment mentioning one is for you */ teams?: string[] };
  /** The rail of the desktop app (per computer): the order of its views and which are shown; the rest are under More…. */
  rail?: { order?: string[]; shown?: string[] };
  /** Row heights, paddings and text sizes of the desktop app: comfortable (default) or compact. */
  density?: 'comfortable' | 'compact';
  /** Cover secret values, tokens and cookies on the app's screen until they are clicked (for a shared screen). Default off. */
  screenPrivacy?: boolean;
  /** Rebound keyboard shortcuts of the desktop app: command id → key combination ("Mod+Shift+P"; "" turns it off). */
  keybindings?: Record<string, string>;
  /** Settings layout revision, used for one-time migrations of defaults. */
  settingsRevision?: number;
}


export function defaultSettings(): AppSettings {
  return {
    schemaVersion: SCHEMA_VERSION,
    theme: 'system',
    fontSize: 14,
    reducedMotion: false,
    logLevel: 'INFO',
    redactFields: [...DEFAULT_REDACT_FIELDS],
    pricing: [],
    maxPreviewBytes: 2 * 1024 * 1024,
    defaultTimeoutMs: 30_000,
    telemetry: false,
    loadTesting: { allowRemoteHosts: false, maxVirtualUsers: 200 },
    workspacePaths: [],
    globalVariables: [],
    settingsRevision: 2,
    checkForUpdates: true,
    confirmUnresolvedSend: true,
  };
}

/** Saved items of one kind with folders (library/<kind>.json in a workspace). */
export interface LibraryItem<T = unknown> {
  id: string;
  name: string;
  /** Folder name; empty or missing is the top level. */
  folder?: string;
  /** The collection it's shown in (gRPC calls and WebSocket connections are saved outside collection files). */
  collectionId?: string;
  /** Its folder in that collection (a gRPC call or connection next to the collection's requests); none: the collection's top level. */
  folderId?: string;
  /** The sibling it follows in that folder (a request, a folder or another call); none: after the collection's own requests. */
  after?: string;
  data: T;
  updatedAt?: string;
}

export interface Library<T = unknown> {
  /** The version of the file this was read from (never written to it); see Collection.etag. */
  etag?: string;
  schemaVersion: string;
  /** Every folder, including empty ones. */
  folders: string[];
  items: Array<LibraryItem<T>>;
}
