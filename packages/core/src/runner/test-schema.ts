import { isPact } from '../contracts/pact.js';
import type { Node, Pair } from 'yaml';
import { isMap, isSeq, isScalar, lineCounter, parseDocument } from '../util/lazy-yaml.js';
import { checkTypes } from '../eval/checks.js';
import { delayMsOf, loopOf, normalizeTest, whenOf } from './loader.js';
import { isKafkaStep, samplerTypeOf } from './samplers.js';
import { slugify } from '../util/ids.js';
import { levenshtein } from '../util/text-distance.js';
import { parseExpose } from './exposed-flows.js';
import { parseWebhook, testsRelative, webhookPathOf } from './flow-webhook-config.js';
import { controlProblems } from './control-keys.js';
import { FLOW_COLORS, flowChecks, type FlowStep } from '@testpion/shared';

/**
 * What a test file may say, as the loader reads it (loader.ts): the keys of a test, by type, with a line of help for
 * each. One source for the editor's completion and hover, the lint (lintTestFile), the JSON Schema an agent or a
 * JSON editor gets (testFileJsonSchema), and the docs.
 */
export interface TestKeyDoc {
  key: string;
  description: string;
  /** Allowed values, when there is a fixed set. */
  values?: string[];
  /** What goes under the key: a text, a list, a map, a yes/no, a number. */
  shape?: 'text' | 'list' | 'map' | 'boolean' | 'number';
}

const COMMON: TestKeyDoc[] = [
  { key: 'id', description: 'Its id: what other tests name in dependsOn (default: the file name and the test name).', shape: 'text' },
  { key: 'name', description: 'What the test checks, in words.', shape: 'text' },
  {
    key: 'type',
    description: 'The kind of test; left out, it is guessed: url → http, query → graphql, proto → grpc, tool → mcp, prompt → llm. wait is a request polled with until:.',
    values: ['http', 'graphql', 'grpc', 'websocket', 'mcp', 'llm', 'rag', 'agent', 'delay', 'condition', 'script', 'flow', 'log', 'set', 'assert', 'sql', 'tcp', 'command', 'redis', 'nats', 'amqp', 'stomp', 'kafka', 'ftp', 'ldap', 'mail', 'webhook', 'browser', 'a2a', 'wait'],
    shape: 'text',
  },
  { key: 'description', description: 'Notes for the reader (Markdown).', shape: 'text' },
  { key: 'tags', description: 'Labels to run a selection with (testpion test -t smoke).', shape: 'list' },
  { key: 'skip', description: 'true: the test is listed but not run.', shape: 'boolean' },
  { key: 'timeout', description: 'Milliseconds before the test gives up (timeoutMs works too).', shape: 'number' },
  { key: 'retries', description: 'How often a failing test is tried again.', shape: 'number' },
  { key: 'dependsOn', description: 'The id (or a list of ids) of tests that run first; this one is skipped when they fail. Values they extract are available here.', shape: 'list' },
  { key: 'vars', description: 'Variables for this test only: { key: value }.', shape: 'map' },
  { key: 'extract', description: 'Values taken from the response into variables for later tests: { token: "$.access_token" } (a JSONPath; $status, $text), or a map: { regex: \'id=(\\d+)\' } · { between: [\'orderId=\', \'&\'] } · { css: \'h1\', attr: href } · { xpath: \'//price\' } · { jmespath: \'items[0].name\' } · { jq: \'.items[0].name\' } · { header: Location } · { cookie: sid } · { from: status | url | headers }; with match: 1 | 2 | all | random and default: when nothing matches.', shape: 'map' },
  { key: 'assertions', description: 'The checks: a list of { type, … } (see the check types; checks works too).', shape: 'list' },
  { key: 'evaluators', description: 'For AI tests: scorers such as similarity, groundedness, llm-judge: a list of { type, … }.', shape: 'list' },
  { key: 'preRequestScript', description: 'A tp.* script that runs before the request (pre_request_script works too).', shape: 'text' },
  { key: 'testScript', description: 'A tp.* script that runs after the response: tp.test(…), tp.expect(…) (script works too).', shape: 'text' },
  {
    key: 'if',
    description: "Run the step only when this is true: comparisons and && || ! over status, $.json.path of the previous step's response and {{variables}} (status == 200 && $.role == 'admin'). Else it is skipped with the reason.",
    shape: 'text',
  },
  { key: 'when', description: 'A branch of a condition step this one depends on: true runs it when the condition came out true, false when it came out false; else it is skipped.', shape: 'boolean' },
  { key: 'repeat', description: 'Run the step this many times (at most 10000); {{$index}} is 0, 1, … Results list each iteration; what the last one extracts flows on.', shape: 'number' },
  {
    key: 'forEach',
    description: 'Run the step once per row: a list ([{ id: 1 }, { id: 2 }]) or { dataset: datasets/users.csv } (CSV, JSON, JSONL, Markdown). The row\'s fields, {{$index}} and {{$item}} are its variables; at most 10000 rows.',
    shape: 'map',
  },
  {
    key: 'until',
    description:
      "Wait until: run the step again until this is true on its response: { if: \"$.status == 'done'\", every: 2s, timeout: 60s, backoff: 1.5, maxEvery: 30s } (or just the expression). It fails when the time is up; results show the tries.",
    shape: 'map',
  },
  { key: 'finally', description: 'true: a clean-up step that runs after every other step of the file, whatever happened (failures, skips, a stop). Its result does not change the others.', shape: 'boolean' },
  {
    key: 'parallel',
    description: 'A parallel group: steps of the file with the same group may run at the same time, even with --concurrency 1 (dependsOn still applies). Steps that wait for nothing already run side by side.',
    shape: 'text',
  },
  {
    key: 'pace',
    description: 'A rate limit: steps with pace start at least this far apart across the whole run, even in parallel (pace: 250ms is four requests a second; 1ms to 1m). Put it in defaults: to pace every step of the file.',
    shape: 'text',
  },
  {
    key: 'load',
    description:
      'What the step does when the flow is the scenario of a load test (an ordinary run runs every step): { once: true } the user\'s first run only (log in; what it extracts stays) · { share: 30% } in 30 % of the runs · { oneOf: group, weight: 3 } one step of the group a run, at random · { inTurn: group } one a run, in turn · { lock: name } one user at a time · { transaction: Checkout } timed with the other steps of the transaction as one row · { rate: 5 } at most 5 of this step a second across the users (5/s, 300/m) · { together: 10, within: 5s } users wait here until 10 are waiting, then go at once (a spike on one request).',
    shape: 'map',
  },
];

const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];

/** Of every protocol step that can use TLS (samplers/step-tls.ts). */
const CLIENT_CERT: TestKeyDoc = { key: 'clientCert', description: 'TLS: the certificate the step shows (mutual TLS) and the authority it trusts: { certPath, keyPath, caPath, passphrase }. Relative paths are in the workspace.', shape: 'map' };

const BY_TYPE: Record<string, TestKeyDoc[]> = {
  http: [
    { key: 'method', description: 'The HTTP method.', values: HTTP_METHODS, shape: 'text' },
    { key: 'url', description: 'The URL, with {{variables}}; /:name in the path is a path variable.', shape: 'text' },
    { key: 'params', description: 'Query parameters: { key: value } or a list of { key, value } (query works too).', shape: 'map' },
    { key: 'headers', description: 'Headers: { Name: value } or a list of { key, value }.', shape: 'map' },
    { key: 'cookies', description: 'Cookies sent with the request: { name: value }.', shape: 'map' },
    {
      key: 'auth',
      description: 'Authentication: { type: bearer, token } · { type: basic, username, password } · { type: apiKey, key, value, in: header } · oauth2, digest, awsv4, jwt …',
      shape: 'map',
    },
    { key: 'body', description: 'The body: a text, or { type: json | text | form-urlencoded | multipart | xml, content / fields }.', shape: 'map' },
    { key: 'json', description: 'A JSON body, written as YAML (a shorthand for body: { type: json }).', shape: 'map' },
    { key: 'request', description: 'The request as one map (method, url, headers, body …) instead of the keys at the top.', shape: 'map' },
    { key: 'settings', description: 'followRedirects, timeoutMs, maxResponseBytes, insecure (TLS), omitHeaders … of this request.', shape: 'map' },
  ],
  graphql: [
    { key: 'endpoint', description: 'The GraphQL endpoint (url works too).', shape: 'text' },
    { key: 'query', description: 'The operation (query, mutation or subscription).', shape: 'text' },
    { key: 'variables', description: "The operation's variables: { id: 1 } (graphqlVariables works too).", shape: 'map' },
    { key: 'operationName', description: 'Which operation of the document to run.', shape: 'text' },
    { key: 'headers', description: 'Headers: { Name: value }.', shape: 'map' },
    { key: 'auth', description: 'Authentication, as for http.', shape: 'map' },
    { key: 'persistedQueries', description: "true: automatic persisted queries (Apollo's APQ): the query's hash first, the query once the server asks.", shape: 'boolean' },
    { key: 'subscriptionTransport', description: 'A subscription over server-sent events (graphql-sse) instead of WebSocket: sse.', values: ['sse'] },
    { key: 'connectionParams', description: 'A subscription: the data of connection_init, e.g. { authorization: "Bearer {{token}}" }.', shape: 'map' },
    { key: 'events', description: 'A subscription: stop after this many events (default 1). The body is the first event ($.data…), every event is in $.events.', shape: 'number' },
    { key: 'wait', description: 'A subscription: milliseconds to listen at most (default 10000; waitMs works too).', shape: 'number' },
  ],
  grpc: [
    { key: 'target', description: 'host:port of the server (address or url work too).', shape: 'text' },
    { key: 'method', description: 'package.Service/Method.', shape: 'text' },
    { key: 'message', description: 'The request message, as YAML (request works too).', shape: 'map' },
    { key: 'metadata', description: 'gRPC metadata: { key: value }.', shape: 'map' },
    { key: 'protos', description: 'The .proto files (a path or a list); left out, the server is asked through reflection (proto works too).', shape: 'list' },
    { key: 'tls', description: 'true for a TLS connection.', shape: 'boolean' },
    { key: 'web', description: 'true: gRPC-Web over HTTP/1.1 (Envoy, a grpc-web proxy); the target may be an http(s) URL. Unary and server-streaming.', shape: 'boolean' },
    { key: 'connect', description: 'true: the Connect protocol (connectrpc.com) over HTTP; the target may be an http(s) URL. Not for bidirectional streams.', shape: 'boolean' },
  ],
  websocket: [
    { key: 'url', description: 'ws://, wss:// (WebSocket), http(s):// (Socket.IO), mqtt:// (MQTT) or kafka://broker:9092 (Kafka; several brokers separated by commas).', shape: 'text' },
    { key: 'mode', description: 'websocket (default), socketio, mqtt or kafka.', values: ['websocket', 'socketio', 'mqtt', 'kafka'], shape: 'text' },
    { key: 'send', description: 'What to send, in order: texts, or { event, data } (Socket.IO), or { topic, message } (MQTT), or { topic, value, key, headers } (Kafka) (messages, message, publish, produce work too).', shape: 'list' },
    { key: 'subscribe', description: 'MQTT: topics to subscribe to (a text, or { topic, qos }). Kafka: topics to read (a text, or { topic, fromBeginning: true }).', shape: 'list' },
    { key: 'groupId', description: 'Kafka: the consumer group (default: one of its own, so it never takes messages from a real consumer).', shape: 'text' },
    { key: 'mechanism', description: 'Kafka SASL: plain (default), scram-sha-256 or scram-sha-512, with username and password.', values: ['plain', 'scram-sha-256', 'scram-sha-512'], shape: 'text' },
    { key: 'wait', description: 'Milliseconds to listen after sending (waitMs works too).', shape: 'number' },
    { key: 'events', description: 'Stop listening as soon as this many messages arrived (wait is then the longest wait); fewer in time fails the step.', shape: 'number' },
    { key: 'headers', description: 'Handshake headers.', shape: 'map' },
    { key: 'protocols', description: 'WebSocket sub-protocols.', shape: 'list' },
    { key: 'auth', description: 'Socket.IO handshake auth payload.', shape: 'map' },
    { key: 'path', description: 'Socket.IO path (default /socket.io).', shape: 'text' },
    { key: 'clientId', description: 'MQTT client id; Kafka client id.', shape: 'text' },
    { key: 'username', description: 'MQTT or Kafka (SASL) username.', shape: 'text' },
    { key: 'password', description: 'MQTT or Kafka (SASL) password: use a {{secret variable}}.', shape: 'text' },
  ],
  mcp: [
    { key: 'server', description: 'The MCP server, by name or id from the workspace (mcp-servers.json).', shape: 'text' },
    { key: 'tool', description: 'The tool to call.', shape: 'text' },
    { key: 'arguments', description: "The tool's arguments (args works too).", shape: 'map' },
    { key: 'resource', description: 'A resource URI to read instead of calling a tool.', shape: 'text' },
    { key: 'prompt', description: 'A prompt to get: { name, arguments }.', shape: 'map' },
    { key: 'elicitation', description: 'The answer to give when the server asks the user something.', shape: 'map' },
    { key: 'sampling', description: 'The completion to give when the server asks for one (a text, or { text, model }).', shape: 'map' },
    { key: 'roots', description: 'Folders offered to the server as roots.', shape: 'list' },
  ],
  llm: [
    { key: 'model', description: 'The model: "provider/name", or { provider, name, temperature, maxTokens }.', shape: 'text' },
    { key: 'prompt', description: 'The user prompt (with {{variables}}), or { template, system }.', shape: 'text' },
    { key: 'system', description: 'The system prompt.', shape: 'text' },
    { key: 'input', description: 'Values for the {{placeholders}} of the prompt: { key: value }.', shape: 'map' },
    { key: 'expected', description: 'What a good answer looks like, for similarity and judge evaluators.', shape: 'text' },
    { key: 'responseFormat', description: 'json for a JSON answer, or a JSON Schema the answer must match (response_format works too).', shape: 'map' },
    { key: 'stream', description: 'true to stream the answer.', shape: 'boolean' },
    { key: 'tools', description: 'Tools the model may call (function definitions).', shape: 'list' },
    { key: 'limits', description: 'Caps: { latency_ms, tokens, cost }.', shape: 'map' },
    { key: 'dataset', description: 'One test per record of a data file: { file, inputField, expectedField, idField }.', shape: 'map' },
  ],
  rag: [
    { key: 'question', description: 'The question (query works too).', shape: 'text' },
    { key: 'contexts', description: 'The retrieved documents: a list of texts or { id, text, score } (documents, retrieved work too), or "{{var}}" filled by a variable (a dataset column) when the test runs.', shape: 'list' },
    { key: 'answer', description: 'The answer to judge, when it was produced elsewhere; else the model answers.', shape: 'text' },
    { key: 'expected', description: 'The reference answer.', shape: 'text' },
    { key: 'model', description: 'The model that answers from the documents (when answer is not given).', shape: 'text' },
    { key: 'prompt', description: 'The prompt template for the model.', shape: 'text' },
    { key: 'system', description: 'The system prompt.', shape: 'text' },
    { key: 'target', description: 'A RAG system to ask the question: { protocol, step, mapping } (AI Lab ▸ RAG makes one by clicking).', shape: 'map' },
    { key: 'judge', description: 'The judge of the judged metrics: { provider, model, maxCostUsd, maxCalls }.', shape: 'map' },
    { key: 'reference_contexts', description: 'The gold documents (texts) of the question.', shape: 'list' },
    { key: 'reference_ids', description: 'The gold documents (ids) the retriever should return.', shape: 'list' },
  ],
  agent: [
    { key: 'model', description: 'The model that drives the agent.', shape: 'text' },
    { key: 'input', description: 'The task for the agent (prompt works too).', shape: 'text' },
    { key: 'system', description: 'The system prompt.', shape: 'text' },
    { key: 'mcpServers', description: 'MCP servers (by name) whose tools the agent may use (mcp_servers works too).', shape: 'list' },
    { key: 'tools', description: 'Tools defined inline.', shape: 'list' },
    { key: 'maxSteps', description: 'The most tool calls before the run stops (max_steps works too).', shape: 'number' },
    { key: 'expected', description: 'The expected outcome, for the judge.', shape: 'text' },
    { key: 'dataset', description: 'One test per record of a data file: { file, inputField, expectedField, idField }.', shape: 'map' },
  ],
  condition: [],
  script: [{ key: 'script', description: 'The tp.* code to run (no request): compute or reshape values; tp.variables.set(…) passes them to the steps after it, tp.test(…) checks.', shape: 'text' }],
  flow: [
    { key: 'file', description: 'The test file to run as one step (relative to this file, or inside tests/). Its output: (or the values it extracts) come back as variables.', shape: 'text' },
    { key: 'inputs', description: "The sub-flow's variables: { name: value } (with {{variables}} of this flow).", shape: 'map' },
  ],
  log: [{ key: 'message', description: 'The text to show in the run results, with {{variables}}.', shape: 'text' }],
  set: [
    { key: 'set', description: 'The variables to write: { name: "{{template}}" } (templates resolved; "{{x}}" alone keeps its type).', shape: 'map' },
    {
      key: 'scope',
      description: 'Where they go: run (default: this run only), environment, collection or global (kept like tp.environment.set in a script: current values in the app, this run only in the CLI).',
      values: ['run', 'environment', 'collection', 'global'],
      shape: 'text',
    },
  ],
  sql: [
    { key: 'connection', description: 'The database: postgres://user:password@host:5432/db or mysql://… ("{{DATABASE_URL}}" keeps the password out of the file).', shape: 'text' },
    { key: 'connectionEnv', description: 'Or the name of an OS environment variable that holds the connection URL.', shape: 'text' },
    { key: 'query', description: 'One statement. The checks see { rows, rowCount }: $.rows[0].id, $.rowCount.', shape: 'text' },
    { key: 'params', description: 'Values for the placeholders: a list for $1, $2 … (PostgreSQL) or ? (MySQL); a map for :name (MySQL).', shape: 'list' },
    { key: 'write', description: 'true: the statement changes data (INSERT, UPDATE, DELETE, DDL). Without it only reading statements are sent, on a read-only session.', shape: 'boolean' },
    { key: 'maxRows', description: 'The most rows kept in the result (default 1000; rowCount is the whole count).', shape: 'number' },
  ],
  tcp: [
    { key: 'address', description: 'host:port, tcp://host:port or tls://host:port.', shape: 'text' },
    { key: 'tls', description: 'true for a TLS connection (insecure: true skips the certificate check).', shape: 'boolean' },
    { key: 'insecure', description: 'TLS: do not check the certificate (development only).', shape: 'boolean' },
    CLIENT_CERT,
    { key: 'send', description: 'Text to send (\\r \\n \\t \\xNN are understood).', shape: 'text' },
    { key: 'sendHex', description: 'Bytes to send as hex pairs (0d0a).', shape: 'text' },
    { key: 'sendBase64', description: 'Bytes to send as base64.', shape: 'text' },
    { key: 'read', description: 'When reading ends: { until: "\\n" }, { untilHex: "0d0a" } or { bytes: 4 }; without it, when the server closes. The checks see { text, hex, bytes }.', shape: 'map' },
    { key: 'maxBytes', description: 'The most bytes kept of the answer (default and most: 1048576); a longer answer ends the read.', shape: 'number' },
  ],
  command: [
    { key: 'command', description: 'The program to run on this computer (no shell). It must be allowed first, with its cwd and env when it has them: testpion trust command [--cwd dir] [--env NAME=value] -- <program> <args>. The checks see { exitCode, stdout, stderr, json }.', shape: 'text' },
    { key: 'args', description: 'Its arguments, one each.', shape: 'list' },
    { key: 'cwd', description: 'The folder to run in, inside the workspace (default: the workspace folder).', shape: 'text' },
    { key: 'env', description: 'Environment variables for the program: { NAME: "{{value}}" }.', shape: 'map' },
    { key: 'stdin', description: 'Text given to the program on its standard input.', shape: 'text' },
    { key: 'maxOutput', description: 'The most characters kept of stdout and of stderr (default 100000).', shape: 'number' },
  ],
  redis: [
    { key: 'url', description: 'The server: redis://[user:password@]host:6379[/db], rediss://… (TLS) or host:port.', shape: 'text' },
    { key: 'username', description: 'The ACL user to sign in as.', shape: 'text' },
    { key: 'password', description: 'The password (AUTH is sent first); use a {{variable}}.', shape: 'text' },
    { key: 'db', description: 'The database number (SELECT is sent after the sign-in).', shape: 'number' },
    { key: 'tls', description: 'true for TLS when the address does not say rediss://.', shape: 'boolean' },
    { key: 'insecure', description: 'TLS: do not check the certificate (development only).', shape: 'boolean' },
    CLIENT_CERT,
    { key: 'command', description: 'One command: a list of words ([SET, key, value]) or one text ("GET key"). The checks see { reply }.', shape: 'list' },
    { key: 'commands', description: 'Several commands sent together (a pipeline). The checks see { replies }.', shape: 'list' },
    { key: 'publish', description: 'Publish a message: { channel, message }.', shape: 'map' },
    { key: 'subscribe', description: 'Listen: { channels | patterns, messages: 1, forMs }. The checks see { messages }.', shape: 'map' },
  ],
  nats: [
    { key: 'url', description: 'The server: nats://[user:password@ | token@]host:4222, tls://… or host:port.', shape: 'text' },
    { key: 'username', description: 'The user to sign in as.', shape: 'text' },
    { key: 'password', description: 'The password; use a {{variable}}.', shape: 'text' },
    { key: 'token', description: 'A token instead of user and password.', shape: 'text' },
    { key: 'tls', description: 'true for TLS when the url does not say tls://.', shape: 'boolean' },
    { key: 'insecure', description: 'TLS: do not check the certificate (development only).', shape: 'boolean' },
    CLIENT_CERT,
    { key: 'publish', description: 'Send a message: { subject, data, headers }. jetstream: true waits until a stream stored it; the checks see { stream, seq }.', shape: 'map' },
    { key: 'request', description: 'Send a message and wait for its one reply: { subject, data, headers }. The checks see { reply }.', shape: 'map' },
    { key: 'subscribe', description: 'Listen on a subject: { subject, queue, messages: 1, forMs }. The checks see { messages }.', shape: 'map' },
    { key: 'consume', description: 'Read a JetStream stream: { stream, subject, consumer, from: all | new | last | sequence | time, messages: 1, forMs, ack }. The checks see { stream, messages }.', shape: 'map' },
  ],
  amqp: [
    { key: 'url', description: 'The broker: amqp://user:password@host:5672/vhost or amqps://… (RabbitMQ, AMQP 0-9-1).', shape: 'text' },
    { key: 'username', description: 'Instead of the user of the URL.', shape: 'text' },
    { key: 'password', description: 'Instead of the password of the URL.', shape: 'text' },
    { key: 'vhost', description: 'Instead of the path of the URL.', shape: 'text' },
    { key: 'insecure', description: 'TLS: do not check the certificate (development only).', shape: 'boolean' },
    CLIENT_CERT,
    { key: 'declare', description: 'Made before the operation (or alone): { queue, exchange, bind: { queue, exchange, routingKey } }.', shape: 'map' },
    { key: 'publish', description: 'Publish: { exchange, routingKey, body, properties, confirm, mandatory }.', shape: 'map' },
    { key: 'get', description: 'Read a queue: its name, or { queue, messages: 1, ack: true, forMs }. The checks see { messages }.', shape: 'map' },
    { key: 'purge', description: 'The queue to empty.', shape: 'text' },
  ],
  stomp: [
    { key: 'url', description: "The broker's STOMP listener: stomp://user:password@host:61613 or stomps://… (ActiveMQ, Artemis, RabbitMQ).", shape: 'text' },
    { key: 'username', description: 'Instead of the user of the URL.', shape: 'text' },
    { key: 'password', description: 'Instead of the password of the URL.', shape: 'text' },
    { key: 'host', description: "The broker's virtual host (default: the host of the URL).", shape: 'text' },
    { key: 'insecure', description: 'TLS: do not check the certificate (development only).', shape: 'boolean' },
    CLIENT_CERT,
    { key: 'send', description: 'Send: { destination: /queue/x or /topic/x, body, headers, contentType, receipt, contentLength }.', shape: 'map' },
    { key: 'subscribe', description: 'Read a destination: its name, or { destination, messages: 1, forMs, ack, selector }. The checks see { messages }.', shape: 'map' },
    { key: 'request', description: 'Send and wait for one reply: { destination, body, replyTo, headers }. The checks see { reply }.', shape: 'map' },
  ],
  kafka: [
    { key: 'brokers', description: 'The bootstrap brokers: host:9092 (several with commas) or a list; or url: kafka://… (kafkas:// for TLS).', shape: 'text' },
    { key: 'tls', description: 'true to reach the brokers over TLS.', shape: 'boolean' },
    { key: 'insecure', description: 'TLS: do not check the certificate (development only).', shape: 'boolean' },
    CLIENT_CERT,
    { key: 'clientId', description: 'The client id sent to the brokers (default testpion).', shape: 'text' },
    { key: 'sasl', description: 'The login: { mechanism: plain | scram-sha-256 | scram-sha-512, username, password }.', shape: 'map' },
    { key: 'registry', description: 'The Schema Registry: { url, username, password } or { url, token }.', shape: 'map' },
    { key: 'produce', description: 'Send one message: { topic, value, key, headers, partition, schema: true | subject | schemaId }. The checks see { produced }.', shape: 'map' },
    { key: 'consume', description: 'Read a topic: { topic, messages: 1, forMs, fromBeginning, groupId, match: { key, contains, jsonPath, equals } }. The checks see { messages }.', shape: 'map' },
  ],
  ftp: [
    { key: 'url', description: 'The server: ftp://[user[:password]@]host[:21][/folder] or ftps://… (explicit TLS).', shape: 'text' },
    { key: 'user', description: 'The user (default: anonymous).', shape: 'text' },
    { key: 'password', description: 'The password; use a {{variable}}.', shape: 'text' },
    { key: 'tls', description: 'true for explicit TLS on an ftp:// URL.', shape: 'boolean' },
    { key: 'implicit', description: 'true for implicit TLS (TLS from the first byte; port 990 when the URL has none). ftps://host:990 is implicit by itself.', shape: 'boolean' },
    { key: 'insecure', description: 'TLS: do not check the certificate (development only).', shape: 'boolean' },
    CLIENT_CERT,
    { key: 'maxBytes', description: 'The most bytes kept of a file or a listing (default 1048576, at most 16777216).', shape: 'number' },
    { key: 'list', description: 'The folder to list. The checks see { entries }.', shape: 'text' },
    { key: 'get', description: 'The file to read. The checks see { text, bytes }.', shape: 'text' },
    { key: 'put', description: 'A file to write: { path, content } or { path, contentBase64 }.', shape: 'map' },
    { key: 'delete', description: 'The file to delete.', shape: 'text' },
    { key: 'mkdir', description: 'The folder to make.', shape: 'text' },
    { key: 'rename', description: '{ from, to }.', shape: 'map' },
    { key: 'size', description: 'The file whose size is asked.', shape: 'text' },
  ],
  ldap: [
    { key: 'url', description: 'The directory server: ldap://host[:389] or ldaps://host[:636].', shape: 'text' },
    { key: 'startTls', description: 'true: upgrade an ldap:// connection to TLS before anything else is sent.', shape: 'boolean' },
    { key: 'insecure', description: 'TLS: do not check the certificate (development only).', shape: 'boolean' },
    CLIENT_CERT,
    { key: 'bind', description: 'Sign in: { dn, password }; without it the session is anonymous.', shape: 'map' },
    { key: 'write', description: 'true: the step may change the directory (needed for add, modify, delete).', shape: 'boolean' },
    { key: 'search', description: 'Search: { base, scope: base | one | sub, filter: "(uid=jo*)", attributes, sizeLimit, timeLimit }. The checks see { entries, count, resultCode }.', shape: 'map' },
    { key: 'compare', description: 'Compare: { dn, attribute, value }. The checks see { matched }.', shape: 'map' },
    { key: 'add', description: 'Add an entry: { dn, attributes } (needs write: true).', shape: 'map' },
    { key: 'modify', description: 'Change an entry: { dn, changes: [{ operation: add | delete | replace, attribute, values }] } (needs write: true).', shape: 'map' },
    { key: 'delete', description: 'The DN to delete (needs write: true).', shape: 'text' },
  ],
  mail: [
    { key: 'url', description: 'The server; the scheme chooses the protocol: smtp:// (587), smtps:// (465), pop3://, pop3s://, imap://, imaps://, with user and password before the host.', shape: 'text' },
    { key: 'user', description: 'The user, instead of the one in the URL.', shape: 'text' },
    { key: 'password', description: 'The password, instead of the one in the URL.', shape: 'text' },
    { key: 'insecure', description: 'TLS: do not check the certificate (development only).', shape: 'boolean' },
    CLIENT_CERT,
    { key: 'requireTls', description: 'SMTP: fail when the connection cannot be made secure.', shape: 'boolean' },
    { key: 'startTls', description: 'POP3 / IMAP: switch to TLS before the password is sent.', shape: 'boolean' },
    { key: 'allowClearPassword', description: 'true: send the password without TLS to a server outside your own network (refused otherwise).', shape: 'boolean' },
    { key: 'write', description: 'true: the step may delete or mark messages.', shape: 'boolean' },
    { key: 'clientName', description: 'SMTP: the name given in EHLO.', shape: 'text' },
    { key: 'send', description: 'SMTP: the message: { from, to, cc, bcc, subject, text, html, headers, attachments }. The checks see { accepted, rejected, messageId }.', shape: 'map' },
    { key: 'list', description: 'POP3: true lists the messages by number and size.', shape: 'boolean' },
    { key: 'fetch', description: 'A message: its number (POP3) or uid (IMAP), or last. The checks see { subject, from, text, html, links }.', shape: 'text' },
    { key: 'delete', description: 'A message number (POP3) or uid (IMAP) to delete (needs write: true).', shape: 'text' },
    { key: 'mailbox', description: 'IMAP: the mailbox (default INBOX).', shape: 'text' },
    { key: 'search', description: 'IMAP: true (all) or { subject, from, to, text, since, unseen }. The checks see { messages }.', shape: 'map' },
    { key: 'limit', description: 'IMAP search: how many of the newest messages come back (default 10, at most 50).', shape: 'number' },
    { key: 'waitFor', description: 'IMAP: wait until a matching message is there: { subject | from | to | text, timeoutMs }.', shape: 'map' },
    { key: 'markSeen', description: 'IMAP: a uid to mark as seen (needs write: true).', shape: 'text' },
  ],
  webhook: [
    { key: 'listen', description: 'Open an address another system calls: true, or { port, path, host, publicUrl, respond: { status, headers, body } }. The checks see { url, path, port }: extract: { callbackUrl: $.url }.', shape: 'map' },
    { key: 'url', description: 'Wait for a call to an address a step before this one opened: "{{callbackUrl}}". The checks see { call, calls }; a call is { method, path, query, headers, body, json }.', shape: 'text' },
    { key: 'where', description: 'Only a call that matches: { method, headers, query, json (the fields it must hold), contains }.', shape: 'map' },
    { key: 'verify', description: 'Check the signature: { scheme: github | stripe | slack | standard | hmac, secret } (hmac: header, algorithm, encoding, prefix).', shape: 'map' },
    { key: 'calls', description: 'How many calls to wait for (default 1; 0 with forMs: none may come).', shape: 'number' },
    { key: 'forMs', description: 'Listen this long and take what came, instead of failing at the time limit.', shape: 'number' },
  ],
  a2a: [
    { key: 'url', description: 'The agent (its card is read from /.well-known/agent-card.json below it), or the address of the card.', shape: 'text' },
    { key: 'message', description: 'What to say to it. Without message and parts only the card is read: the checks see { agent, card, problems }.', shape: 'text' },
    { key: 'parts', description: 'Instead of message: a list of { text }, { data }, { url, mediaType } or { raw (base64), mediaType, filename }.', shape: 'list' },
    { key: 'contextId', description: 'The conversation to go on with (extract: { contextId: $.contextId }).', shape: 'text' },
    { key: 'taskId', description: 'The task to go on with, when the agent asked something (state input-required).', shape: 'text' },
    { key: 'state', description: 'How the task must end. Without it failed, rejected, canceled and auth-required fail the step. The checks see { state, text, contextId, taskId, artifacts, message, agent }.', values: ['completed', 'input-required', 'auth-required', 'failed', 'rejected', 'canceled'], shape: 'text' },
    { key: 'stream', description: 'true: ask for the answer as a stream when the agent offers it.', shape: 'boolean' },
    { key: 'headers', description: 'Sent with the card request and every call (Authorization).', shape: 'map' },
    { key: 'trustInterface', description: 'true: send the headers also when the card names an address on another server.', shape: 'boolean' },
  ],
  browser: [
    { key: 'url', description: 'The page to open first (http or https).', shape: 'text' },
    { key: 'do', description: 'What to do on it, in order, one action in each entry: goto, click, fill: { Label: value }, select: { Label: choice }, check, uncheck, upload: { Label: file of the workspace }, press, hover, waitFor, waitForGone, waitForUrl, back, reload. A field is named by its label, a button by its text; #id, .class and css=… are CSS selectors.', shape: 'list' },
    { key: 'read', description: 'What to read at the end: { name: element } or { name: { from, what: text | all | count, attribute } }. The checks see { url, title, text, read, errors, dialogs }.', shape: 'map' },
    { key: 'session', description: 'Steps with the same name go on in one window, signed in as before. Without it each step has a new private one.', shape: 'text' },
    { key: 'viewport', description: 'The size of the window: 1280x800 (default).', shape: 'text' },
    { key: 'dialogs', description: 'How alert, confirm and prompt windows are answered: accept (default) or dismiss.', values: ['accept', 'dismiss'], shape: 'text' },
    { key: 'insecure', description: 'Take a self-signed certificate.', shape: 'boolean' },
    { key: 'screenshot', description: 'Keep a picture of the page in reports/browser/ (one is always kept when an action fails).', shape: 'boolean' },
  ],
  assert: [{ key: 'subject', description: "What the assertions check: response (default: the previous step's response) or variables (path: $.name reads a variable).", values: ['response', 'variables'], shape: 'text' }],
  delay: [{ key: 'ms', description: 'A pause in the flow: the milliseconds to wait (0 to 600000, ten minutes; duration: 2s works too). Never longer than the timeout; a cancelled run stops it at once.', shape: 'number' }],
};

/** Keys the loader also accepts (older names and shorthands), per type, never offered but never flagged either. */
const ALIASES: Record<string, string[]> = {
  '*': ['timeoutMs', 'timeout_ms', 'pre_request_script', 'test_script', 'script', 'variables', 'metadata', 'checks', 'expose', 'for_each'],
  http: ['query'],
  graphql: ['url', 'graphqlVariables', 'waitMs'],
  grpc: ['address', 'url', 'request', 'proto'],
  websocket: ['messages', 'message', 'publish', 'produce', 'waitMs'],
  mcp: ['args'],
  llm: ['response_format', 'question', 'messages', 'answer'],
  rag: ['query', 'documents', 'retrieved'],
  agent: ['prompt', 'mcp_servers', 'max_steps'],
  delay: ['duration'],
  condition: ['condition'],
  script: ['code'],
  flow: ['flow'],
  log: ['log'],
  set: ['values'],
  sql: ['sql', 'statement'],
  tcp: ['url', 'target'],
  redis: ['address', 'connection', 'user', 'database'],
  nats: ['address', 'server', 'user'],
  amqp: ['address', 'connection', 'user', 'consume'],
  stomp: ['address', 'connection', 'user', 'login', 'passcode', 'vhost'],
  kafka: ['broker', 'url', 'bootstrapServers', 'schemaRegistry'],
  ftp: ['address', 'server', 'username'],
  ldap: ['address', 'server'],
  mail: ['address', 'server'],
};

const FILE_KEYS: TestKeyDoc[] = [
  { key: 'name', description: "The file's name in reports.", shape: 'text' },
  { key: 'description', description: 'Notes for the reader.', shape: 'text' },
  { key: 'defaults', description: 'Keys every test of the file starts with (type, dependsOn, headers …).', shape: 'map' },
  { key: 'tests', description: 'The tests, in order.', shape: 'list' },
  { key: 'expose', description: 'Offer the file to AI agents as an MCP tool: { tool: checkout_flow, description, inputs: [{ name, description, default, required }] }.', shape: 'map' },
  {
    key: 'layout',
    description:
      "The flow designer's canvas: where each step is drawn ({ step id: [x, y] }), sticky notes (notes: [{ id, x, y, w, h, color, text }], Markdown) and coloured frames around steps (frames: [{ id, title, color, steps: [ids] }]). Only the Flow tab reads it; the runner ignores it.",
    shape: 'map',
  },
  {
    key: 'webhook',
    description:
      'Serve the flow behind a webhook (`testpion serve flows`, or the Deploy panel of the app): { path: /hooks/new-order, secret: "{{HOOK_SECRET}}" }. A POST with a JSON body runs it with the fields as inputs and answers its output:; path defaults to /hooks/<file>, secret is checked against X-TestPion-Secret or Authorization: Bearer.',
    shape: 'map',
  },
  {
    key: 'output',
    description: 'What the flow returns: { name: "{{template}}" }, resolved after the run. A sub-flow step gets these values; a flow exposed as an MCP tool returns them in its result.',
    shape: 'map',
  },  {
    key: 'data',
    description:
      'Rows for a data-driven run (`testpion test <file> --data`, Run with data… in the app): a data file (datasets/users.csv, JSON, JSONL, SQLite), a dataset block ({ path, query, connectionEnv, limit }) or the rows themselves; the flow runs once per row with its fields, $row and $index as variables. A plain run ignores it.',
  },
];

const SUITE_KEYS: TestKeyDoc[] = [
  { key: 'name', description: "The suite's name.", shape: 'text' },
  { key: 'description', description: 'What it covers.', shape: 'text' },
  { key: 'tests', description: 'Test files or folders under tests/, in order.', shape: 'list' },
  { key: 'setup', description: 'Test files that run first, one after the other; when one fails, the tests are skipped.', shape: 'list' },
  { key: 'teardown', description: 'Test files that run last, whatever happened.', shape: 'list' },
  { key: 'requires', description: 'What must be up before the run starts: a list of URLs and host:port addresses, or { targets: [...], wait: 60s }.', shape: 'list' },
  { key: 'maxDuration', description: 'The longest the whole run may take (90s, 10m): then it is stopped and fails.', shape: 'text' },
  { key: 'timeoutMs', description: 'The time limit of each test, in milliseconds.', shape: 'number' },
  { key: 'concurrency', description: 'How many tests run at once.', shape: 'number' },
  { key: 'retries', description: 'Retries per failing test.', shape: 'number' },
  { key: 'environment', description: 'The environment the suite runs with.', shape: 'text' },
  { key: 'tags', description: 'Only tests with these tags.', shape: 'list' },
  { key: 'expose', description: 'Offer the suite to AI agents as an MCP tool: { tool: checkout_flow, description, inputs: [{ name, description, default, required }] }.', shape: 'map' },
];

const ASSERTION_KEYS: TestKeyDoc[] = [
  { key: 'type', description: 'The check type.', values: checkTypes(), shape: 'text' },
  { key: 'name', description: 'What the check is called in reports.', shape: 'text' },
  { key: 'path', description: 'A JSONPath into the body ($.items[0].id) for value checks.', shape: 'text' },
  { key: 'expected', description: 'The value, status, pattern or schema the check compares with.', shape: 'text' },
  { key: 'header', description: 'For header checks: the header name.', shape: 'text' },
  { key: 'max', description: 'For latency / length checks: the most allowed.', shape: 'number' },
  { key: 'min', description: 'For length / threshold checks: the least allowed.', shape: 'number' },
  { key: 'schema', description: 'For json-schema: the schema (or a path to it).', shape: 'map' },
  { key: 'threshold', description: 'For scored checks: the score to pass (0–1).', shape: 'number' },
  { key: 'spec', description: 'For openapi / asyncapi: the document (a workspace file, or the document inline).', shape: 'text' },
  { key: 'channel', description: 'For asyncapi on plain WebSocket: the channel the messages belong to.', shape: 'text' },
];

type TestKeyContext = 'file' | 'suite' | 'test' | 'assertion';

/** The keys the editor offers at a place: a test (of a type, when known), the file, a suite, a check. */
export function testKeys(context: TestKeyContext, type?: string): TestKeyDoc[] {
  if (context === 'file') return FILE_KEYS;
  if (context === 'suite') return SUITE_KEYS;
  if (context === 'assertion') return ASSERTION_KEYS;
  const t = type && BY_TYPE[type] ? type : undefined;
  return [
    ...COMMON,
    ...(t
      ? BY_TYPE[t]!
      : Object.values(BY_TYPE)
          .flat()
          .filter((k, i, all) => all.findIndex((x) => x.key === k.key) === i)),
  ];
}

/** Everything the editor needs, in one object (the app fetches it once over RPC). */
export function testEditorGuide(): {
  file: TestKeyDoc[];
  suite: TestKeyDoc[];
  common: TestKeyDoc[];
  byType: Record<string, TestKeyDoc[]>;
  assertion: TestKeyDoc[];
  checkTypes: string[];
  httpMethods: string[];
} {
  return { file: FILE_KEYS, suite: SUITE_KEYS, common: COMMON, byType: BY_TYPE, assertion: ASSERTION_KEYS, checkTypes: checkTypes(), httpMethods: HTTP_METHODS };
}

/** A JSON Schema (draft-07) of a test file: for JSON test files, agents and validation elsewhere. */
export function testFileJsonSchema(): Record<string, unknown> {
  const prop = (k: TestKeyDoc) => ({
    description: k.description,
    ...(k.values
      ? { enum: k.values }
      : k.shape === 'list'
        ? { type: 'array' }
        : k.shape === 'map'
          ? { type: ['object', 'array', 'string'] }
          : k.shape === 'boolean'
            ? { type: 'boolean' }
            : k.shape === 'number'
              ? { type: 'number' }
              : { type: ['string', 'number', 'boolean', 'object', 'array'] }),
  });
  const test = {
    type: 'object',
    properties: Object.fromEntries([...COMMON, ...Object.values(BY_TYPE).flat()].filter((k, i, all) => all.findIndex((x) => x.key === k.key) === i).map((k) => [k.key, prop(k)])),
    additionalProperties: true,
  };
  return {
    $schema: 'http://json-schema.org/draft-07/schema#',
    title: 'TestPion test file',
    description: 'A test file: either one test, or { name, defaults, tests: [...] }.',
    oneOf: [
      { type: 'object', properties: { ...Object.fromEntries(FILE_KEYS.map((k) => [k.key, prop(k)])), tests: { type: 'array', items: test }, defaults: test }, required: ['tests'] },
      { ...test, required: ['name'] },
    ],
    definitions: { assertion: { type: 'object', properties: Object.fromEntries(ASSERTION_KEYS.map((k) => [k.key, prop(k)])), required: ['type'] } },
  };
}

/** The known key a misspelt one most likely meant (one or two letters off, or a different case), if any. */
function nearest(key: string, known: string[]): string | undefined {
  const k = key.toLowerCase();
  const exact = known.find((x) => x.toLowerCase() === k);
  if (exact) return exact;
  let best: { key: string; d: number } | undefined;
  for (const x of known) {
    const d = levenshtein(k, x.toLowerCase());
    if (d <= 2 && (!best || d < best.d)) best = { key: x, d };
  }
  return best?.key;
}

interface TestLintProblem {
  severity: 'error' | 'warning' | 'info';
  message: string;
  /** 1-based. */
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
}

/**
 * What is wrong or doubtful in a test file, with positions: an unknown type or check type, a key the loader does
 * not read (a typo), a dependsOn nobody defines in the file, a method that is not one, a test the loader refuses.
 */
export function lintTestFile(text: string, opts: { file?: string; suite?: boolean; webhooks?: Array<{ file: string; path: string }> } = {}): TestLintProblem[] {
  const out: TestLintProblem[] = [];
  const lc = lineCounter();
  const doc = parseDocument(text, { lineCounter: lc, keepSourceTokens: true });
  const pos = (node: Node | Pair | undefined | null, fallback = 0): [number, number, number, number] => {
    const own = node && 'range' in node ? (node.range as [number, number, number] | null | undefined) : undefined;
    const key = !own && node && 'key' in node ? ((node as Pair).key as Node | null)?.range : undefined;
    const r: [number, number] = own ? [own[0], own[1]] : key ? [key[0], key[1]] : [fallback, fallback + 1];
    const a = lc.linePos(r[0]);
    const b = lc.linePos(r[1]);
    return [a.line, a.col, b.line, b.col];
  };
  const add = (severity: TestLintProblem['severity'], message: string, node?: Node | Pair | null, fallback = 0) => {
    const [line, column, endLine, endColumn] = pos(node, fallback);
    out.push({ severity, message, line, column, endLine, endColumn });
  };
  for (const e of doc.errors) add('error', e.message.split('\n')[0] ?? e.message, undefined, e.pos?.[0] ?? 0);
  if (doc.errors.length) return out;
  const root = doc.contents;
  if (!root) return out;
  // a Pact file (a consumer's contract) is a test file of its own form
  if (isMap(root) && root.has('consumer') && root.has('provider') && isPact(root.toJSON())) return out;
  if (!isMap(root)) {
    add('error', 'A test file is a map: name, tests: … (or one test with its keys at the top)', root);
    return out;
  }
  const keyOf = (p: Pair) => (isScalar(p.key) ? String(p.key.value) : String(p.key));
  const known = (docs: TestKeyDoc[], extra: string[] = []) => new Set([...docs.map((k) => k.key), ...extra]);
  // expose: { tool, description, inputs } offers the file or suite to agents as an MCP tool; what the loader refuses is an error here
  const exposePair = root.items.find((p) => keyOf(p) === 'expose');
  if (exposePair)
    try {
      parseExpose(exposePair.value && 'toJSON' in (exposePair.value as object) ? (exposePair.value as Node).toJSON() : exposePair.value);
    } catch (e) {
      add('error', (e as Error).message, exposePair);
    }

  if (opts.suite) {
    const ok = known(SUITE_KEYS);
    for (const p of root.items) if (!ok.has(keyOf(p))) add('warning', `"${keyOf(p)}" is not a suite key (name, description, tests, setup, teardown, requires, maxDuration, timeoutMs, concurrency, retries, environment, tags, expose)`, p);
    return out;
  }

  const testsPair = root.items.find((p) => keyOf(p) === 'tests');
  const defaultsPair = root.items.find((p) => keyOf(p) === 'defaults');
  const defaults = defaultsPair && isMap(defaultsPair.value) ? (defaultsPair.value.toJSON() as Record<string, unknown>) : {};
  const ids = new Set<string>();
  const items: Array<{ node: Node; raw: Record<string, unknown> }> = [];
  if (testsPair) {
    const ok = known(FILE_KEYS);
    for (const p of root.items) if (!ok.has(keyOf(p))) add('warning', `"${keyOf(p)}" is not read at the top of a test file (name, description, defaults, tests, expose, layout, output, webhook, data)`, p);
    if (!isSeq(testsPair.value)) add('error', 'tests: must be a list of tests', testsPair);
    else
      for (const n of testsPair.value.items)
        if (isMap(n)) items.push({ node: n, raw: n.toJSON() as Record<string, unknown> });
        else add('error', 'Each test is a map with name, type, … keys', n as Node);
  } else items.push({ node: root, raw: root.toJSON() as Record<string, unknown> });

  for (const it of items) if (typeof it.raw.id === 'string') ids.add(it.raw.id);
  // webhook: { path, secret } serves the flow behind a webhook; its path must be one and no other file's
  const webhookPair = root.items.find((p) => keyOf(p) === 'webhook');
  if (webhookPair)
    try {
      const w = parseWebhook(webhookPair.value && typeof webhookPair.value === 'object' && 'toJSON' in webhookPair.value ? (webhookPair.value as Node).toJSON() : webhookPair.value);
      if (w && opts.webhooks?.length) {
        const own = testsRelative(opts.file ?? '');
        const path = own ? webhookPathOf(own, w) : w.path;
        const other = path ? opts.webhooks.find((h) => h.path === path && testsRelative(h.file) !== own) : undefined;
        if (other) add('error', `The webhook path ${path} is also used by tests/${testsRelative(other.file)}: give one of them another path`, webhookPair);
      }
    } catch (e) {
      add('error', (e as Error).message, webhookPair);
    }
  // output: { name: template } is what the flow returns
  const outputPair = root.items.find((p) => keyOf(p) === 'output');
  if (outputPair && !isMap(outputPair.value)) add('error', 'output: is a map of what the flow returns: { token: "{{token}}" }', outputPair);
  // the condition steps of the file, by every name dependsOn may use for them (id, name, the runner's file:name id)
  const conditionRefs = new Set<string>();
  for (const it of items)
    if ((it.raw.type ?? defaults.type) === 'condition') {
      if (typeof it.raw.id === 'string') conditionRefs.add(it.raw.id);
      if (typeof it.raw.name === 'string') {
        conditionRefs.add(it.raw.name);
        conditionRefs.add(slugify(it.raw.name));
        if (opts.file) conditionRefs.add(`${slugify(opts.file.replace(/\\/g, '/').split('/').pop()!.replace(/\.[^.]+$/, ''))}:${slugify(it.raw.name)}`);
      }
    }
  // the finally steps (they run last: nothing else may wait for them)
  const finallyRefs = new Set<string>();
  for (const it of items)
    if ({ ...defaults, ...it.raw }.finally === true) {
      if (typeof it.raw.id === 'string') finallyRefs.add(it.raw.id);
      if (typeof it.raw.name === 'string') {
        finallyRefs.add(it.raw.name);
        finallyRefs.add(slugify(it.raw.name));
        if (opts.file) finallyRefs.add(`${slugify(opts.file.replace(/\\/g, '/').split('/').pop()!.replace(/\.[^.]+$/, ''))}:${slugify(it.raw.name)}`);
      }
    }
  const typeOf = (raw: Record<string, unknown>): string | undefined => {
    const t = raw.type ?? defaults.type;
    if (typeof t === 'string')
      return t === 'rest' || t === 'wait' ? 'http' : t === 'prompt' ? 'llm' : t === 'kafka' && isKafkaStep({ ...defaults, ...raw }) ? 'kafka' : ['ws', 'socketio', 'mqtt', 'kafka'].includes(t) ? 'websocket' : (samplerTypeOf(t) ?? t);
    return raw.request || raw.url ? 'http' : raw.query ? 'graphql' : raw.protos || raw.proto ? 'grpc' : raw.tool ? 'mcp' : raw.prompt ? 'llm' : undefined;
  };
  const types = new Set(COMMON.find((k) => k.key === 'type')!.values!);
  const checks = new Set(checkTypes());
  items.forEach((it, index) => {
    const node = it.node as unknown as { items: Pair[] };
    const pairs = isMap(it.node) ? node.items : [];
    const pairOf = (k: string) => pairs.find((p) => keyOf(p) === k);
    const typePair = pairOf('type');
    const typeKnown = !typePair || types.has(typeOf(it.raw) ?? '');
    // an unknown type is one problem, not one per key: the keys are then checked against every type
    const type = typeKnown ? typeOf({ ...defaults, ...it.raw }) : undefined;
    if (!typeKnown) add('error', `Unknown test type "${String(it.raw.type)}": ${[...types].join(', ')}`, typePair);
    else if (!type) add('warning', 'Which kind of test is this? Add type: http | graphql | grpc | websocket | mcp | llm | rag | agent | delay | condition | script | flow | log | set | assert | sql | tcp | command | redis | nats | amqp | stomp | kafka | ftp | ldap | mail | webhook | browser | a2a (or a url, query, proto, tool or prompt)', it.node);
    const ok = known([...COMMON, ...(type ? (BY_TYPE[type] ?? []) : Object.values(BY_TYPE).flat())], [...ALIASES['*']!, ...(type ? (ALIASES[type] ?? []) : Object.values(ALIASES).flat())]);
    for (const p of pairs) {
      const k = keyOf(p);
      if (!ok.has(k)) {
        const near = nearest(k, [...ok]);
        add('warning', near ? `"${k}" is not read: did you mean "${near}"?` : `"${k}" is not a key of a${type ? ` ${type}` : ''} test, so it is ignored`, p);
      }
    }
    const method = pairOf('method');
    if (type === 'http' && method && isScalar(method.value) && !HTTP_METHODS.includes(String(method.value.value).toUpperCase()))
      add('warning', `"${String(method.value.value)}" is not an HTTP method`, method);
    const deps = pairOf('dependsOn');
    if (deps) {
      const list = isSeq(deps.value) ? deps.value.items : [deps.value];
      for (const d of list)
        if (isScalar(d) && d.value !== undefined && !ids.has(String(d.value))) add('info', `No test with id "${String(d.value)}" in this file (fine when it is in another file of the run)`, d as Node);
      if ({ ...defaults, ...it.raw }.finally !== true)
        for (const d of list)
          if (isScalar(d) && finallyRefs.has(String(d.value))) add('error', `"${String(d.value)}" is a finally step: it runs after every other step, so no other step can wait for it`, d as Node);
    }
    const assertions = pairOf('assertions') ?? pairOf('checks');
    if (pairOf('assertions') && pairOf('checks')) add('warning', 'Both assertions: and checks: — only assertions: is read; put every check in one list', pairOf('checks'));
    if (assertions) {
      if (!isSeq(assertions.value)) add('error', `${keyOf(assertions)}: must be a list of { type, … }`, assertions);
      else
        for (const a of assertions.value.items) {
          if (!isMap(a)) {
            add('error', 'Each check is a map: { type: status, expected: 200 }', a as Node);
            continue;
          }
          const tp = (a as unknown as { items: Pair[] }).items.find((p) => keyOf(p) === 'type');
          if (!tp) add('error', 'A check needs a type', a);
          else if (isScalar(tp.value) && !checks.has(String(tp.value.value))) add('error', `Unknown check type "${String(tp.value.value)}": ${[...checks].join(', ')}`, tp);
          // before RAG R2 `hallucination` was an alias of faithfulness (higher is better); it is now DeepEval's lower-is-better metric
          else if (isScalar(tp.value) && String(tp.value.value) === 'hallucination')
            add('info', 'hallucination now scores the share of unsupported claims: lower is better, so the pass mark is a maximum. For "higher is better" grounding use faithfulness', tp);
        }
    }
    // the flow blocks' keys: what is wrong is said at the key (and not again for the whole step)
    const merged = { ...defaults, ...it.raw };
    let keyProblem = false;
    const loop = loopOf(merged);
    if (typeof loop === 'string') {
      add('error', loop, pairOf('repeat') ?? pairOf('forEach') ?? pairOf('for_each') ?? it.node);
      keyProblem = true;
    }
    const when = whenOf(merged);
    const whenPair = pairOf('when');
    if (typeof when === 'string') {
      add('error', when, whenPair ?? it.node);
      keyProblem = true;
    } else if (when !== undefined && whenPair) {
      const deps = merged.dependsOn === undefined || merged.dependsOn === null ? [] : (Array.isArray(merged.dependsOn) ? merged.dependsOn : [merged.dependsOn]).map(String);
      if (!deps.some((d) => conditionRefs.has(d))) add('warning', 'when: picks a branch of a condition step: add the condition to dependsOn (or remove when:)', whenPair);
    }
    for (const c of controlProblems(merged, type ?? '')) {
      add('error', c.message, pairOf(c.key) ?? it.node);
      keyProblem = true;
    }
    if (String(merged.type ?? '') === 'wait' && (merged.until === undefined || merged.until === null)) {
      add('error', "A wait step needs until: the expression to wait for (e.g. until: { if: \"$.status == 'done'\", every: 2s, timeout: 60s })", typePair ?? it.node);
      keyProblem = true;
    }
    const ifPair = pairOf('if');
    if (ifPair && (merged.if === null || String(merged.if ?? '').trim() === '')) {
      add('error', type === 'condition' ? 'A condition needs if: the expression to test (e.g. if: status == 200)' : 'if: is an expression (e.g. if: status == 200); leave it out to always run the step', ifPair);
      keyProblem = true;
    }
    // a delay waits a number of milliseconds from 0 to ten minutes: said at the ms (or duration) key
    const delayPair = type === 'delay' ? (pairOf('ms') ?? pairOf('duration')) : undefined;
    const delay = type === 'delay' ? delayMsOf({ ...defaults, ...it.raw }) : undefined;
    if (keyProblem) return;
    if (typeof delay === 'string') add('error', delay, delayPair ?? typePair ?? it.node);
    // what the loader itself refuses (a missing URL, a bad body …); an unknown type was reported already
    else if (typeKnown && type)
      try {
        normalizeTest({ ...defaults, ...it.raw }, opts.file, index);
      } catch (e) {
        add('error', (e as Error).message, it.node);
      }
  });

  // every name dependsOn and a frame may use for a step (its id, its name, the runner's id) → the step's id
  const prefix = opts.file ? `${slugify(opts.file.replace(/\\/g, '/').split('/').pop()!.replace(/\.[^.]+$/, ''))}:` : '';
  const stepIds = items.map((it, i) => (typeof it.raw.id === 'string' && it.raw.id ? it.raw.id : `${prefix}${slugify(String(it.raw.name ?? `#${i + 1}`))}`));
  const alias = new Map<string, string>();
  items.forEach((it, i) => {
    for (const a of [stepIds[i]!, typeof it.raw.name === 'string' ? it.raw.name : '', typeof it.raw.name === 'string' ? slugify(it.raw.name) : '']) if (a && !alias.has(a)) alias.set(a, stepIds[i]!);
  });
  // the designer's checks: cycles, steps that can never run (a dependsOn nobody in the file defines may be in another file of the run: not counted)
  if (items.length > 1) {
    const flowSteps: FlowStep[] = items.map((it, i) => {
      const m = { ...defaults, ...it.raw };
      const deps = (m.dependsOn === undefined || m.dependsOn === null ? [] : Array.isArray(m.dependsOn) ? m.dependsOn : [m.dependsOn]).map((d) => alias.get(String(d))).filter((d): d is string => !!d);
      return {
        id: stepIds[i]!,
        name: String(m.name ?? stepIds[i]),
        type: typeOf(m) ?? String(m.type ?? ''),
        ...(deps.length ? { dependsOn: deps } : {}),
        ...(typeof m.when === 'boolean' ? { when: m.when } : {}),
        ...(typeof m.if === 'string' || typeof m.if === 'boolean' ? { if: String(m.if) } : {}),
        ...(m.finally === true ? { finally: true } : {}),
      };
    });
    const seen = new Set<string>();
    for (const c of flowChecks(flowSteps)) {
      if (c.kind !== 'cycle' && c.kind !== 'unreachable') continue;
      if (seen.has(`${c.kind}:${c.step}`)) continue;
      seen.add(`${c.kind}:${c.step}`);
      const it = items[stepIds.indexOf(c.step)];
      if (!it) continue;
      const pairs = isMap(it.node) ? (it.node as unknown as { items: Pair[] }).items : [];
      add(c.kind === 'cycle' ? 'error' : 'warning', c.message, pairs.find((p) => keyOf(p) === 'dependsOn') ?? it.node);
    }
  }

  // layout: the designer's places ({ step: [x, y] }), sticky notes and frames
  const layoutPair = root.items.find((p) => keyOf(p) === 'layout');
  if (layoutPair && layoutPair.value !== null && layoutPair.value !== undefined) {
    if (!isMap(layoutPair.value)) add('error', 'layout: is a map: { step id: [x, y], notes: [ … ], frames: [ … ] }', layoutPair);
    else
      for (const p of (layoutPair.value as unknown as { items: Pair[] }).items) {
        const k = keyOf(p);
        const v = p.value as Node | null;
        if (k === 'notes' || k === 'frames') {
          const what = k === 'notes' ? 'note' : 'frame';
          const keys = k === 'notes' ? ['id', 'x', 'y', 'w', 'h', 'color', 'text'] : ['id', 'title', 'color', 'steps'];
          if (!isSeq(v)) {
            add('error', `layout.${k} is a list of ${what}s: [{ ${keys.join(', ')} }]`, p);
            continue;
          }
          const ids = new Set<string>();
          for (const n of v.items) {
            if (!isMap(n)) {
              add('error', `Each ${what} is a map: { ${keys.join(', ')} }`, n as Node);
              continue;
            }
            const raw = n.toJSON() as Record<string, unknown>;
            const pairs = (n as unknown as { items: Pair[] }).items;
            const at = (key: string) => pairs.find((x) => keyOf(x) === key) ?? n;
            if (raw.id === undefined || raw.id === null || raw.id === '') add('error', `A ${what} needs an id`, n);
            else if (ids.has(String(raw.id))) add('warning', `Two ${what}s have the id "${String(raw.id)}"`, at('id'));
            else ids.add(String(raw.id));
            for (const x of pairs) if (!keys.includes(keyOf(x))) add('warning', `"${keyOf(x)}" is not a key of a ${what} (${keys.join(', ')})`, x);
            if (raw.color !== undefined && !(FLOW_COLORS as readonly string[]).includes(String(raw.color)))
              add('warning', `"${String(raw.color)}" is not a colour of the canvas: ${FLOW_COLORS.join(', ')}`, at('color'));
            if (k === 'notes') {
              for (const key of ['x', 'y', 'w', 'h']) if (raw[key] !== undefined && (typeof raw[key] !== 'number' || !Number.isFinite(raw[key]))) add('error', `A note's ${key} is a number`, at(key));
            } else {
              if (!Array.isArray(raw.steps) || !raw.steps.length) add('error', 'A frame needs steps: [the ids of the steps it goes around]', at('steps'));
              else for (const s of raw.steps) if (!alias.has(String(s))) add('warning', `The frame "${String(raw.title ?? raw.id)}" names "${String(s)}", which is not a step of this file`, at('steps'));
            }
          }
          continue;
        }
        const ok = isSeq(v) && v.items.length === 2 && v.items.every((x) => isScalar(x) && typeof x.value === 'number' && Number.isFinite(x.value));
        if (!ok) add('warning', `layout: "${k}" is a step's place on the canvas: [x, y] in numbers`, p);
        else if (!alias.has(k)) add('info', `layout: no step "${k}" in this file (its place is kept but not used)`, p);
      }
  }
  return out.sort((a, b) => a.line - b.line || a.column - b.column);
}
