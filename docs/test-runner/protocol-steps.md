---
title: Message brokers, mail and directory steps
description: "Flow steps for Kafka (with Schema Registry), RabbitMQ, JMS brokers over STOMP, NATS, Redis, mail (SMTP, POP3, IMAP), FTP, LDAP, webhooks and browser pages: what each sends, what the checks see, and the limits."
---

# Message brokers, mail and directory steps

::: v-pre

A flow is rarely only HTTP: an order is accepted by the API, a message goes to a queue, a mail goes out, a row lands in a cache. These step types let one flow follow the whole path. Each is a step like any other: `{{variables}}`, `if`, `repeat`, retries, `extract` and checks work the same, the step's answer is a small JSON body the checks read with JSONPath, and under a [load test](../performance/load-testing.md) every virtual user runs them too.

All of them are written in TestPion itself: nothing to install, no Java, no client library. Passwords and tokens belong in [secret variables](../api-testing/environments.md#secrets); they are redacted from results, logs and traces. A step that changes data (a publish, a write, a delete) asks before it runs against a production environment.

| Step | Speaks | Use it to |
|---|---|---|
| [`kafka`](#kafka-steps) | Kafka, Confluent Schema Registry | produce a message, read a topic until the message you expect is there |
| [`amqp`](#amqp-steps-rabbitmq) | AMQP 0-9-1 (RabbitMQ) | publish with confirms, read a queue, declare and purge |
| [`stomp`](#stomp-steps-jms-brokers) | STOMP 1.2 (ActiveMQ, Artemis, RabbitMQ) | reach a JMS broker's queues and topics |
| [`nats`](#nats-steps) | NATS, JetStream | publish, request and reply, subscribe, read a stream |
| [`redis`](#redis-steps) | Redis (RESP) | run commands, a pipeline, publish and subscribe |
| [`mail`](#mail-steps) | SMTP, POP3, IMAP | wait for the confirmation mail and take its link; send a mail |
| [`ftp`](#ftp-steps) | FTP, FTPS | list a folder, read, write, rename, delete |
| [`ldap`](#ldap-steps) | LDAP v3 | sign in, search, compare; add, modify, delete |
| [`webhook`](#webhook-steps) | HTTP, as the one that is called | open a callback address, wait for the call, check its signature |
| [`browser`](#browser-steps) | a page in the installed Chrome or Edge | fill in, click, and read what the page shows |
| [`a2a`](#a2a-steps) | A2A (Agent2Agent) 1.0 and 0.3 | send a message to an agent, go on in its task, check its card |

For a SQL query, a raw TCP exchange or a program on this computer, see [Databases, sockets and programs as steps](./integration-testing.md#databases-sockets-and-programs-as-steps).

## Certificates {#certificates}

Over TLS, every one of these steps (and `tcp`) checks the server's certificate against the public authorities and those of Settings ▸ Certificates. Two keys change that for one step:

```yaml
  - name: The key is in the cache
    type: redis
    url: "rediss://{{cacheHost}}:6380"
    clientCert:                          # mutual TLS: the certificate this step shows the server
      certPath: "{{certDir}}/tester.crt"
      keyPath: "{{certDir}}/tester.key"
      passphrase: "{{KEY_PASSPHRASE}}"   # when the key has one
      caPath: certs/company-ca.crt       # the authority to trust, instead of the public ones
    command: [GET, "order:1"]
```

- `clientCert` has the certificate and its key, both PEM files. `caPath` can stand alone, for a server whose certificate comes from an authority of your own. A relative path is in the workspace. Keep keys out of git: name their folder with a variable.
- `insecure: true` skips the check of the server's certificate. Use it for development only.

## Webhook steps

Payments, exports and approvals often finish later, with a call to an address you gave. Two `webhook` steps test that: one opens the address before the request that needs it, one waits for the call.

```yaml
tests:
  - id: open
    name: Open the callback address
    type: webhook
    listen: true
    extract: { callbackUrl: $.url }
  - id: pay
    name: Pay
    dependsOn: [open]
    type: http
    method: POST
    url: "{{baseUrl}}/payments"
    body: { amount: 10, callback: "{{callbackUrl}}" }
  - id: confirmed
    name: The payment is confirmed
    dependsOn: [pay]
    type: webhook
    url: "{{callbackUrl}}"
    where: { method: POST, json: { type: payment.succeeded } }
    verify: { scheme: stripe, secret: "{{webhookSecret}}" }
    timeoutMs: 20000
    extract: { paymentId: $.call.json.data.id }
```

**Opening.** `listen` is `true`, or a map:

| Key | Meaning |
|---|---|
| `port` | a fixed port (default: a free one) |
| `path` | a fixed path (default: a random one nobody can guess) |
| `host` | `127.0.0.1` by default, so only this computer reaches it; `0.0.0.0` opens it to your network |
| `publicUrl` | the address of your tunnel or proxy, when the other system is elsewhere; `$.url` is then built from it |
| `respond` | the answer to every call: `{ status, headers, body }` (default: 200, empty) |

The checks see `{ url, path, port }`. The address stays open to the end of the run. TestPion does not make a tunnel for you.

**Waiting.** The checks see `{ call, calls }`; a call is `{ method, path, query, headers, body, json, receivedAt }`, with header names in lower case. Calls that came before the step ran count too, and a call one step took is not given to the next.

| Key | Meaning |
|---|---|
| `url` | the address the first step opened |
| `where` | only a call that matches: `method`, `headers`, `query`, `json` (the fields it must hold; others are ignored), `contains` |
| `calls` | how many to wait for (default 1); `0` with `forMs` passes when none comes |
| `forMs` | listen this long and take what came |
| `verify` | check the signature: a wrong one fails the step |

Without `forMs` the step fails at its time limit (`timeoutMs`), and says how many calls came that did not match.

`verify` takes a `scheme` and a `secret`:

| `scheme` | Reads |
|---|---|
| `github` | `X-Hub-Signature-256` |
| `stripe` | `Stripe-Signature` |
| `slack` | `X-Slack-Signature` |
| `standard` | `webhook-signature` ([Standard Webhooks](https://www.standardwebhooks.com)) |
| `hmac` | the header named by `header` (default `x-signature`), with `algorithm` (`sha256`, `sha1`, `sha512`), `encoding` (`hex`, `base64`, `base64url`) and `prefix` |

Stripe, Slack and Standard Webhooks sign the time as well: a call older than 300 seconds is refused (`toleranceSec`, 0 for any age).

To start a whole flow when something calls it, see `testpion serve flows` in [Integration testing](./integration-testing.md) instead.

## A2A steps

An `a2a` step talks to an agent that speaks [A2A](https://a2a-protocol.org) (Agent2Agent), the protocol agents use to call each other. TestPion reads the agent's card and calls the agent the way the card says: version 1.0 or 0.3, over JSON-RPC or HTTP+JSON.

```yaml
- id: ask
  name: Ask for a slot
  type: a2a
  url: "{{agentUrl}}"
  message: I need a visit for Rex
  state: input-required
  extract: { contextId: $.contextId, taskId: $.taskId }
- name: Say which day
  type: a2a
  url: "{{agentUrl}}"
  message: Friday
  contextId: "{{contextId}}"
  taskId: "{{taskId}}"
  dependsOn: [ask]
  assertions:
    - { type: contains, expected: Friday }
```

| Key | Meaning |
|---|---|
| `url` | where the agent runs (its card is read from `/.well-known/agent-card.json` below it), or the address of the card |
| `message` | what to say; or `parts`: a list of `{ text }`, `{ data }`, `{ url, mediaType }`, `{ raw, mediaType }`. Without either only the card is read |
| `contextId`, `taskId` | the conversation and the task to go on with |
| `state` | how the task must end: `completed`, `input-required`, `auth-required`, `failed`, `rejected` or `canceled`. Without it, `failed`, `rejected`, `canceled` and `auth-required` fail the step |
| `stream` | `true` asks for the answer as a stream when the agent offers it |
| `headers` | sent with the card request and every call |
| `trustInterface` | the headers are not sent when the card names an address on another server, unless this is `true` |

The checks see `{ state, text, contextId, taskId, artifacts, message, agent }`; the text is what `contains` and the AI checks read. A step without a message sees `{ agent, card, problems }`: `problems` lists what the card lacks, so `{ type: equals, path: $.problems, expected: [] }` checks the card. A task the agent is still working on is asked for every second until it ends or `timeoutMs` is over.

To evaluate an agent (datasets, metrics, simulated users, security tests) or talk to it in **Try a Prompt**, add it as a [provider](/ai-testing/overview#providers) of the kind **A2A agent**. From the terminal: [`testpion a2a`](/cli/reference#a2a).

Agents that offer only gRPC, push notifications and signed cards are not supported.

## Browser steps

Some parts of a flow have only a page: a sign-in form, a checkout, an admin screen that shows what the API did. A `browser` step does it in the Chrome, Edge or Chromium that is installed on the computer, without a window, and reads what the page then shows.

```yaml
tests:
  - name: Create the order
    id: order
    type: http
    method: POST
    url: "{{baseUrl}}/orders"
    body: { pet: Rex, items: 3 }
    extract: { orderId: $.id }
  - name: The office sees it
    type: browser
    dependsOn: [order]
    url: "{{baseUrl}}/admin/login"
    do:
      - fill: { Email: "{{user}}", Password: "{{password}}" }
      - click: Sign in
      - waitFor: Orders
      - click: "Order {{orderId}}"
    read:
      status: "#order-status"
      rows: { from: ".order-line", what: count }
    assertions:
      - { type: equals, path: $.read.status, expected: Open }
      - { type: equals, path: $.read.rows, expected: 3 }
```

**Naming an element.** A field is named by its label (or its placeholder or name), a button or a link by its text. `#id`, `.class`, `[attribute]` and `css=h1` are CSS selectors, `testid=save` is a `data-testid`, and `text=Total` is any text of the page. Web components with an open shadow root are searched too; frames of other pages are not.

**No waiting to write.** Every action waits until its element is there, shown, enabled, uncovered and has stopped moving, up to the step's `timeoutMs`. When it never is, the error says what was in the way and which fields or buttons the page has, and a picture of the page is kept in `reports/browser/`.

| In `do:` | |
|---|---|
| `goto: /path` | open another page (relative to the one that is open) |
| `click: Save`, `hover: Menu` | the browser's own mouse |
| `fill: { Label: value }` | one or more fields; an empty text clears the field |
| `select: { Label: choice }` | a list of choices, by the text of the choice or its value |
| `check: Label`, `uncheck: Label` | a tick box or a switch |
| `upload: { Attachment: files/report.pdf }` | give a file field its file, a file of the workspace (a list for several). The field is named by its label, also when the page hides it behind a button of its own |
| `press: Enter` | a key, also `Escape`, `ArrowDown`, `Control+A` |
| `waitFor: text`, `waitForGone: text`, `waitForUrl: /done` | until something is there, is gone, or the address holds a text |
| `back`, `reload` | |

Fields and buttons inside **frames** of the same site are found and used like the rest of the page, also a frame inside a frame. A frame of another site, such as an embedded payment form, is closed to the step.

### Record a browser step {#record-a-browser-step}

Instead of writing the step, do it once: **Record in a browser** (an empty flow's designer, the Tests view's **New** menu or the command palette). Give the page's address and press **Start recording**: a Chrome or Edge window opens with a profile of its own, without your sign-ins.

- Each click, typed value, choice, tick box and <kbd>Enter</kbd> becomes an action, listed in the dialog as you go. Elements are named as you would write them, by label or text, and by a selector only when they have neither.
- **To check that a text is there**, select it on the page: it becomes a `waitFor`. The flow also checks the title of the page you ended on, and its address.
- **Passwords are never recorded.** What you type into a password, card or token field never leaves the page; the step has `{{password}}` in its place, to set in an environment.
- Finish with **Stop and create flow**, or close the browser window. The flow is written to `tests/recorded/` and opens in the designer.

In the terminal:

```bash
testpion flow record-browser https://shop.example.com/login --name Sign-in -w my-workspace
```

- **A file you choose** becomes an `upload` action that takes `files/<name>` from the workspace: a page never learns where a file came from, so put a copy there.

Not recorded: what happens inside a frame of another site, a tab you open yourself (a tab the page opens is followed), and reloading. Other values you type, such as an email address, are written as they are: replace them with `{{variables}}` before you share the file.

| Key | |
|---|---|
| `read` | `{ name: element }`, or `{ name: { from, what, attribute } }` with `what: text` (default; a field gives its value), `all` (a list) or `count` |
| `session` | steps with the same name go on in one window, signed in as before (put them in order with `dependsOn`); without it each step has a new private window |
| `dialogs` | how `alert`, `confirm` and `prompt` are answered: `accept` (default) or `dismiss` |
| `viewport` | the size of the window, `1280x800` unless changed; `390x844` for a phone |
| `screenshot: true` | keep a picture at the end as well |
| `insecure: true` | take a self-signed certificate |

The checks see `{ url, title, text, read, errors, dialogs }`: `errors` are the page's own script errors and `console.error` lines, `dialogs` the texts of its windows. `status` is that of the last page loaded, and `contains` searches the text of the page.

- The browser starts with an empty profile that is deleted after the run: none of your sign-ins, cookies or extensions. Downloads are refused. Another browser: its path in the environment variable `TESTPION_BROWSER`.
- A CI computer needs a browser too: GitHub's and Azure's hosted runners have one; in a container, install `chromium` and run as a user that is not root.
- What is typed is not in the results, but a picture shows the page as it is. `reports/` is for this computer; look at a picture before you share it.
- On a production environment a step that clicks or types asks first, like any request that changes data. Browser steps do not run on a shared server.
- Under load each round opens a window of its own: use a few users beside an API load test, not hundreds.

## Kafka steps

A `kafka` step produces one message to a topic, or reads a topic until the messages you wait for have come. With a
Schema Registry (Confluent, Redpanda, Karapace, Apicurio's ccompat endpoint) values are written and read with their
Avro, JSON Schema or Protobuf schema.

```yaml
tests:
  - name: Order event
    type: kafka
    brokers: "{{kafkaHost}}:9092"            # or a list; or url: kafka://a:9092,b:9092 (kafkas:// for TLS)
    sasl: { mechanism: scram-sha-256, username: "{{kafkaUser}}", password: "{{kafkaPassword}}" }
    registry: { url: "http://{{registryHost}}:8081" }       # with username + password, or token
    produce:
      topic: orders
      key: "{{orderId}}"
      value: { id: "{{orderId}}", customer: ada, total: 12.5 }   # text, or an object
      headers: { source: testpion }
      schema: true                           # the latest schema of orders-value; or subject: …, schemaId: …
    assertions: [{ type: equals, path: $.produced.topic, expected: orders }]

  - name: The order was shipped
    type: kafka
    brokers: "{{kafkaHost}}:9092"
    registry: { url: "http://{{registryHost}}:8081" }
    consume:
      topic: shipments
      fromBeginning: true
      messages: 1
      match: { jsonPath: $.orderId, equals: "{{orderId}}" }      # also key: and contains:
    extract: { tracking: "$.messages[0].json.trackingNumber" }
    assertions: [{ type: equals, path: "$.messages[0].json.status", expected: SHIPPED }]
```

The body the checks and `extract` see:

- produce: `{ produced: { topic, partition, offset, schemaId? } }`
- consume: `{ messages: [{ topic, partition, offset, key, value, json?, headers, schemaId?, subject?, decodeError? }], count }`

`value` is the message as text. `json` is there when the value is JSON, or when it was written with a schema and a
`registry:` is given: then `json` is the decoded value, `value` is that JSON as text, and `schemaId` (and `subject`)
say which schema wrote it. Offsets are text, as Kafka gives them.

How long a reading step waits:

- Without `forMs`, until its messages came or the step's time limit (`timeoutMs`) is over; then the step fails and says
  how many came.
- With `forMs`, for that long: the step gives what came, with a failed check when it was fewer than `messages`.
  `messages: 0` with `forMs` collects everything (to check that nothing came, assert `$.count` equals 0).

Without `fromBeginning: true` a reading step sees only messages produced after it began to read. To find a message
an earlier step caused, read from the beginning and say which message you mean with `match:`.

A reading step uses a consumer group of its own, which it leaves and removes, so it never takes messages from a real
consumer. `groupId:` reads in a group you name and keeps its offsets.

Values as JSON with a schema:

- Avro: a `long` too large for a number is its digits as text; `bytes`, `fixed` and `decimal` are base64 text; dates and
  timestamps are the number the schema stores. A union takes the plain value (the type is chosen for you) or the
  Avro-JSON form `{ "string": "x" }`. A missing field takes the default of the schema. A value that does not fit is an
  error that names the field: `$.lines[1].qty: the schema wants int, the value is 1.5`.
- JSON Schema: the value is checked against the schema before it is sent.
- Protobuf: field names as written in the schema, 64-bit integers as text, enums by name, bytes as base64. The first
  message of the schema is used unless `message:` (a name) or `messageIndex:` says otherwise.

Limits:

- Producing changes data: a production environment asks first. Reading does not.
- One message per produce step; at most 1000 messages per reading step; a value longer than 256 KB is cut in `value`.
- Schema references (an Avro type, a JSON Schema `$ref` or a Protobuf import kept in another subject) are not followed:
  such a schema is refused with a message that says so. Protobuf imports of `google/protobuf/*` (Timestamp, Duration,
  wrappers, Struct, Any …) work.
- Keys are text: a key written with a schema is not decoded.
- SASL: `plain`, `scram-sha-256`, `scram-sha-512` (no Kerberos, OAuth bearer or AWS IAM).
- Reading a topic that does not exist is an error (the topic is not created).
- The password of `sasl:` and the password or token of `registry:` never appear in results, reports or traces.

## AMQP steps (RabbitMQ)

An `amqp` step publishes a message to RabbitMQ, reads messages from a queue, declares queues and exchanges, or empties
a queue. It speaks AMQP 0-9-1 itself: nothing has to be installed. Each step opens a connection, does its one thing and
closes the connection cleanly.

```yaml
tests:
  - name: Order placed
    type: amqp
    url: "amqp://{{mqUser}}:{{mqPassword}}@localhost:5672/shop"   # amqps:// for TLS; the path is the virtual host
    declare:                                   # optional: made before the message is sent
      exchange: { name: shop, type: topic, durable: true }
      queue: { name: orders, durable: true }
      bind: { queue: orders, exchange: shop, routingKey: "order.*" }
    publish:
      exchange: shop                           # default "": the default exchange (the routing key is the queue)
      routingKey: order.placed
      body: { id: 7 }                          # a map or list is sent as JSON; text as it is
      properties: { correlationId: "{{$uuid}}", persistent: true, headers: { source: test } }
      confirm: true                            # wait until the broker says it has the message
      mandatory: true                          # fail when no queue takes the message

  - name: The order arrives
    type: amqp
    url: "{{AMQP_URL}}"
    get: { queue: orders, messages: 1, forMs: 2000 }
    assertions:
      - { type: equals, path: "$.messages[0].json.id", expected: 7 }
      - { type: equals, path: "$.messages[0].properties.headers.source", expected: test }

  - name: Empty the queue
    type: amqp
    url: "{{AMQP_URL}}"
    purge: orders
```

The body the checks and `extract` see:

```json
{
  "published": true,
  "confirmed": true,
  "returned": { "code": 312, "text": "NO_ROUTE" },
  "messages": [
    { "body": "{\"id\":7}", "json": { "id": 7 }, "bytes": 8, "exchange": "shop", "routingKey": "order.placed",
      "redelivered": false, "properties": { "contentType": "application/json", "persistent": true, "headers": { "source": "test" } } }
  ],
  "purged": 5,
  "queue": { "name": "orders", "messageCount": 0, "consumerCount": 0 }
}
```

Only the keys of the step's operation are there: `published` / `confirmed` / `returned` for `publish`, `messages` for
`get`, `purged` for `purge`, `queue` when a queue was declared (`passive: true` asks for the counts without making it).

- **`get`** reads with a consumer. Without `forMs` it waits for its messages until the step's time limit, and fails
  when they do not come. With `forMs` it stops after that time and gives what came (assert on `$.messages.length`).
  The messages are taken off the queue; with `ack: false` they stay in it (they are marked as redelivered for the
  next reader).
- **`confirm: true`** waits for the broker's acknowledgement; a refused message fails the step. **`mandatory: true`**
  fails the step when the message was given back because no queue is bound for its routing key.
- **When the broker says no** (404 no such queue, 403 access refused, 406 the queue exists with other settings, a
  wrong password on a current RabbitMQ) the step fails with the broker's code and text; the status is that code and the
  body is `{ "error": { "code": 404, "text": "NOT_FOUND - …" } }`.
- On a **production** environment `publish`, `purge` and a `get` that takes its messages are asked about first; a `get`
  with `ack: false` and a `declare` alone are not.
- The password is never shown in results, reports or traces. Use `password:` beside the URL for one with `@` or `/` in it.

Limits: AMQP 0-9-1 only (RabbitMQ and brokers that speak it; an AMQP 1.0 broker such as Azure Service Bus or Artemis'
AMQP port is refused with a clear message). Login with user and password (PLAIN). Bodies are text (UTF-8); a body
that came is kept as text up to 1 MiB. At most 1000 messages a step. No transactions, no exchange-to-exchange
bindings, no delete of queues or exchanges, no streams.

## STOMP steps (JMS brokers)

A `stomp` step sends a message to a message broker, reads messages from a queue or topic, or sends a request and waits
for the answer. STOMP is the text protocol that JMS brokers offer beside their Java clients, so this is how a JMS queue
is tested without Java: **`type: jms` is another name for the same step.** It speaks STOMP 1.2 itself (1.1 with a broker
that only has that); nothing has to be installed.

The broker's STOMP listener must be on:

- **RabbitMQ**: the `rabbitmq_stomp` plug-in must be enabled (`rabbitmq-plugins enable rabbitmq_stomp`); its default port is 61613.
- **ActiveMQ and Artemis**: the broker's STOMP listener (a STOMP connector / acceptor in the broker's configuration; 61613 is the usual port).
- Any other broker: the broker's STOMP listener.

```yaml
tests:
  - name: Order placed
    type: stomp                                  # or: jms
    url: "stomp://{{mqUser}}:{{mqPassword}}@localhost:61613"     # stomps:// for TLS
    send:
      destination: /queue/orders                 # or /topic/…
      body: { id: 7 }                            # a map or list is sent as JSON; text as it is
      headers: { persistent: "true", priority: "4", type: order }

  - name: The order arrives
    type: stomp
    url: "{{STOMP_URL}}"
    subscribe: { destination: /queue/orders, messages: 1, forMs: 2000, ack: client, selector: "type = 'order'" }
    assertions:
      - { type: equals, path: "$.messages[0].json.id", expected: 7 }

  - name: Price of an article
    type: stomp
    url: "{{STOMP_URL}}"
    request: { destination: /queue/prices, body: { article: 12 } }
    assertions:
      - { type: equals, path: $.reply.json.price, expected: 9.5 }
```

The body the checks and `extract` see:

```json
{
  "sent": true,
  "receipt": true,
  "messages": [
    { "destination": "/queue/orders", "body": "{\"id\":7}", "json": { "id": 7 },
      "headers": { "message-id": "…", "subscription": "sub-0", "content-type": "application/json" } }
  ],
  "reply": { "destination": "/temp-queue/…", "body": "{\"price\":9.5}", "json": { "price": 9.5 }, "headers": { } }
}
```

Only the keys of the step's operation are there: `sent` and `receipt` for `send`, `messages` for `subscribe`, `sent`,
`receipt` and `reply` for `request`.

- **`send`** waits for the broker's RECEIPT, so a passed step means the broker has the message (`receipt: false`
  does not wait). `headers` are sent as they are: the broker reads the ones it knows (`persistent`, `priority`,
  `expires`, `correlation-id`, `type` … on ActiveMQ) and passes the rest on as properties of the message.
- **`subscribe`** without `forMs` waits for its messages until the step's time limit, and fails when they do not come.
  With `forMs` it stops after that time and gives what came (assert on `$.messages.length`). `ack: auto` (default):
  the broker counts a message as taken when it has sent it. `ack: client`: the step acknowledges each message it read.
  `selector` is a JMS selector, for the brokers that have them. The broker is asked to hand out no more messages than
  the step takes (`prefetch-count` for RabbitMQ, `activemq.prefetchSize` for ActiveMQ); set the header yourself for
  another number.
- **`request`** subscribes to `replyTo`, sends the message with a `reply-to` header and waits for one message there.
  Without `replyTo` it uses a temporary queue of its own (`/temp-queue/testpion-<id>`). On RabbitMQ the step does not
  subscribe to a `/temp-queue/…` name: RabbitMQ delivers the answers of such a `reply-to` to the connection by itself.
- **`host`** is the virtual host header. Without it the host name of the URL is sent. RabbitMQ reads it as the name of
  the virtual host: say `host: /` for the default one.
- **Text or bytes for JMS**: a frame with a `content-length` header (the default) arrives at ActiveMQ and Artemis as a
  JMS BytesMessage, one without it as a TextMessage. Say `contentLength: false` in `send` or `request` when the
  consumer expects a TextMessage.
- **When the broker answers with an ERROR frame** (a wrong login, a destination the user may not use) the step fails
  with the broker's message; the status is 500 and the body is `{ "error": { "message": "…", "body": "…" } }`.
- On a **production** environment a `send`, a `request` and a `subscribe` are asked about first; a `subscribe` to a
  `/topic/…` destination (which only listens) is not.
- The password is never shown in results, reports or traces. Use `password:` beside the URL for one with `@` or `/` in it.

Limits: no heart-beats (the step asks for `0,0`; a step is short, and line ends the broker sends anyway are ignored).
No transactions (BEGIN / COMMIT), no NACK, no durable topic subscriptions beyond what `headers` can ask of the broker.
Bodies are text (UTF-8); a body that came is kept as text up to 1 MiB. At most 1000 messages a step. JMS object and
map messages are whatever the broker makes of them as text.

## NATS steps

A `nats` step publishes a message, asks a service and waits for its reply, or listens on a subject of a NATS server. Nothing needs installing.

```yaml
tests:
  - name: Ask for the price
    type: nats
    url: "nats://{{NATS_USER}}:{{NATS_PASSWORD}}@{{natsHost}}:4222"   # tls:// for TLS; nats://token@host for a token
    request:
      subject: prices.get
      data: { sku: "{{sku}}" }              # a map is sent as JSON; a text as it is
      headers: { Trace-Id: "{{traceId}}" }
    assertions: [{ type: equals, path: $.reply.json.currency, expected: EUR }]

  - name: Say it shipped
    type: nats
    url: "{{NATS_URL}}"
    publish: { subject: orders.shipped, data: "{{orderId}}" }

  - name: Hear two events
    type: nats
    url: "{{NATS_URL}}"
    subscribe: { subject: "orders.>", queue: testers, messages: 2, forMs: 5000 }
```

The body the checks and `extract` see:

| Operation | Body |
| --- | --- |
| `publish` | `{ published: true }` (the server has read the message) |
| `request` | `{ reply: { subject, data, json?, headers?, status?, description? } }` |
| `subscribe` | `{ messages: [{ subject, data, json?, headers?, replyTo? }] }` |
| `publish` with `jetstream: true` | `{ published: true, stream, seq, duplicate? }` |
| `consume` | `{ stream, consumer?, messages: [{ subject, data, json?, headers?, seq, time, delivered, pending }] }` |

`data` is the text of the message; bytes that are not text are base64 with `binary: true`. `json` is the data read as JSON, when it is JSON. `headers` are the message's headers (a name sent twice has its values joined with `, `).

A request nobody answers is status 503, the body `{ status: 503, error: "no responders" }` and a failed check that says so. A reply that does not come within the step's time limit is a timeout.

A subscription ends when its `messages` came (default 1). With `forMs` it ends after that time with what came by then: when `messages` is given too and fewer came, the step fails. Without `forMs` it waits for the step's time limit.

### JetStream

```yaml
tests:
  - name: Store an order
    type: nats
    url: "{{NATS_URL}}"
    publish: { subject: orders.new, data: { id: "{{orderId}}" }, jetstream: true, headers: { Nats-Msg-Id: "{{orderId}}" } }
    extract: { seq: $.seq }

  - name: It is in the stream
    type: nats
    url: "{{NATS_URL}}"
    dependsOn: Store an order
    consume: { stream: ORDERS, from: "{{seq}}", messages: 1, forMs: 3000 }
    assertions: [{ type: equals, path: "$.messages[0].json.id", expected: "{{orderId}}" }]
```

- `jetstream: true` waits until a stream says it stored the message. When no stream takes the subject, the step fails and says so.
- `consume` reads a stream. Without `stream:` the stream that stores `subject:` is looked up; with both, `subject:` filters. `from` is `all` (the default), `new`, `last`, a sequence number or a time. It ends like a subscription: after `messages` (default 1), or after `forMs`.
- The step reads with a consumer of its own, made for the step and removed after it, so no other reader misses a message. `consumer: billing` pulls as an existing consumer of yours instead: its messages are acknowledged, so they are not handed out again (`ack: false` leaves them), and on a production environment that is a data-changing step.
- `domain:` for a JetStream domain. Streams and consumers are not created by the step, and push consumers are not read.

Limits: no key-value or object store of their own, one server per step (no cluster list, no reconnect), sign-in with user and password or a token (no NKey, JWT or credentials file). Every step opens a connection of its own, so a `subscribe` step hears only what is published while it runs: to test a publish and its event together, run the two steps side by side. An error the server sends (`-ERR`, e.g. a permissions violation or a refused sign-in) fails the step with the server's text. Headers need a server that has them on (NATS 2.2 or later). A publish or a request is a data-changing step on a production environment; a subscription is not.

## Redis steps

A `redis` step sends one command, a pipeline of commands, a publish or a subscription to a Redis server (or one that speaks its protocol: Valkey, KeyDB, Dragonfly). Nothing needs installing.

```yaml
tests:
  - name: Remember the order
    type: redis
    url: "redis://default:{{REDIS_PASSWORD}}@{{cacheHost}}:6379/0"   # rediss:// for TLS
    command: [SET, "order:{{orderId}}", "{{payload}}"]
    assertions: [{ type: equals, path: $.reply, expected: OK }]

  - name: Read it back with its time to live
    type: redis
    address: "{{cacheHost}}:6379"          # or host:port with username, password, db
    password: "{{REDIS_PASSWORD}}"
    commands: ["GET order:{{orderId}}", "TTL order:{{orderId}}"]
    extract: { saved: "$.replies[0]" }

  - name: Tell the workers
    type: redis
    url: "{{REDIS_URL}}"
    publish: { channel: jobs, message: { id: "{{orderId}}" } }

  - name: Hear the answer
    type: redis
    url: "{{REDIS_URL}}"
    subscribe: { channels: [done], patterns: ["news.*"], messages: 2, forMs: 5000 }
```

The body the checks and `extract` see:

| Operation | Body |
| --- | --- |
| `command` | `{ reply }` |
| `commands` | `{ reply, replies: [...] }` (`reply` is the last one) |
| `publish` | `{ reply }`: how many subscribers got the message |
| `subscribe` | `{ reply, messages: [{ channel, message, pattern? }] }` (`reply` is how many came) |

A text reply is text, a number a number, a list a list, nothing is `null`. Bytes that are not text are `{ base64, binary: true }`. An error the server answers (`-ERR …`, `-WRONGTYPE …`) is `{ error: "…" }` in its place, with status 500 and a failed check of the step; in a pipeline the other replies are still there.

A command written as one text is split at spaces; quotes keep a value together (`SET greeting "hello world"`) and a `{{variable}}` is always one word, whatever it holds.

A subscription ends when its `messages` came (default 1). With `forMs` it ends after that time with what came by then: when `messages` is given too and fewer came, the step fails. Without `forMs` it waits for the step's time limit.

Limits: every step opens a connection of its own and closes it (no pooling, no cluster redirects, no Sentinel). `SUBSCRIBE`, `PSUBSCRIBE` and `MONITOR` are refused as commands: use `subscribe:`. A reply over 32 MiB is refused. A wrong password is an authentication error, a database the server does not have a validation error; nothing else is sent after either. On a production environment a step asks first unless every command only reads (`GET`, `MGET`, `EXISTS`, `TTL`, `KEYS`, `SCAN`, `HGETALL`, `LRANGE`, `SMEMBERS`, `ZRANGE`, `PING`, `INFO` …) or it is a subscription.

## Mail steps

A `mail` step sends a message with SMTP or reads a mailbox with POP3 or IMAP. The scheme of `url:` says which. The typical use: the app sent a confirmation mail, the flow waits for it and reads the code or the link from it.

```yaml
- name: Send the invitation
  type: mail
  url: "smtp://{{smtpUser}}:{{smtpPassword}}@mail.example.com:587"   # smtps:// for TLS from the start (465)
  requireTls: true
  send:
    from: Ada <ada@example.com>
    to: [bob@example.com]
    subject: Your invitation
    text: "Open https://app.example.com/invite/{{code}}"
    html: "<a href='https://app.example.com/invite/{{code}}'>Open</a>"
    attachments: [{ name: terms.txt, content: "…", contentType: text/plain }]
  assertions: [{ type: equals, path: $.rejected.length, expected: 0 }]

- name: Wait for the confirmation mail
  type: mail
  url: "imap://{{imapUser}}:{{imapPassword}}@mail.example.com:143"   # imaps:// for TLS from the start (993)
  startTls: true
  waitFor: { subject: Confirm your address, timeoutMs: 20000 }
  timeoutMs: 30000                 # the step's own limit must be longer than the wait
  extract: { confirmLink: "$.links[0]" }

- name: Unread reports
  type: mail
  url: "imaps://{{imapUser}}:{{imapPassword}}@mail.example.com"
  search: { subject: report, unseen: true, since: 2026-12-01 }
  limit: 5

- name: Newest mail over POP3
  type: mail
  url: "pop3s://{{user}}:{{password}}@mail.example.com"
  fetch: last
```

What the checks and `extract` see (the body):

| Step | Body |
| --- | --- |
| `send` | `{ accepted: [..], rejected: [{ address, code, message }], response, messageId }` |
| POP3 `list: true` | `{ count, messages: [{ number, size }] }` |
| POP3 `fetch: 3 \| last` | the message, with `number` |
| POP3 `delete: 3` | `{ deleted: 3 }` |
| IMAP `search` | `{ count, messages: [{ uid, size, seen, flags, from, to, cc, subject, date, messageId, headers }] }`, newest first; `count` is how many matched |
| IMAP `fetch: uid \| last`, `waitFor` | the message, with `uid`, `seen`, `flags` |
| IMAP `delete: uid` / `markSeen: uid` | `{ deleted: uid }` / `{ seen: uid }` |

A message is `{ from, to: [..], cc: [..], subject, date, messageId, text, html, headers: { … }, attachments: [{ name, contentType, size }], links: [..] }`. `links` are the http(s) addresses found in the text and the HTML, each once: `$.links[0]` is usually the confirmation link. `date` is ISO 8601. Header names in `headers` are lower case.

- `status` is 200 when it worked. When the server says no (a 5xx of SMTP, `-ERR`, `NO`, `BAD`) the step fails with the server's words; `status` is the SMTP code or 500 and the body is `{ error, code }`.
- SMTP switches to TLS when the server offers STARTTLS; `requireTls: true` fails the step when it does not. It signs in with AUTH PLAIN or AUTH LOGIN when the URL has a user, and not at all without one. A recipient the server refuses is listed in `rejected` and the others still get the message; the step fails only when every recipient is refused.
- **The password needs TLS.** POP3 and IMAP switch to it by themselves when the server offers it, as SMTP does. A server outside this computer and its private network that offers none does not get the password: the step fails and says so. `allowClearPassword: true` sends it all the same (a test server only).
- A header value (subject, an address, a custom header, an attachment name) with a line break in it is refused after the variables are filled in, before anything is sent.
- `waitFor` looks once a second (NOOP + SEARCH) and gives the newest message that matches; a message that is already there is found at once, so make the subject or `since` / `unseen` specific. The wait ends before the step's own `timeoutMs`: raise that above `waitFor.timeoutMs`.
- Reading never marks a message as seen. `delete` and `markSeen` need `write: true`, and with `send` they count as changing data: a production environment asks first.
- IMAP `delete` removes only that message on servers with UIDPLUS; on older servers EXPUNGE also removes other messages already marked as deleted in the mailbox.
- Limits: a message of at most 8 MiB is read; 256 KiB of text and of HTML are kept (`truncated: true` when cut); at most 200 links; `limit` at most 50. Not supported: OAuth sign-in (XOAUTH2), CRAM-MD5, POP3 APOP, mailbox names outside ASCII (modified UTF-7), IMAP IDLE.
- The password is never in the results; use `{{variables}}` for it.

## FTP steps

An `ftp` step signs in to an FTP server and does one thing there: list a folder, get or put a file, delete a file, make a folder, rename, or ask a file's size.

```yaml
tests:
  - name: The export is there
    type: ftp
    url: "ftp://{{ftpHost}}:21/exports"   # ftps:// for TLS; the path is the folder to start in
    user: "{{ftpUser}}"                    # without a user: anonymous
    password: "{{ftpPassword}}"
    get: report.csv
    assertions:
      - { type: contains, expected: "id,total" }

  - name: Upload today's orders
    type: ftp
    url: "ftps://{{ftpHost}}"
    user: "{{ftpUser}}"
    password: "{{ftpPassword}}"
    put: { path: "in/orders-{{$index}}.csv", content: "id,total\n7,30\n" }

  - name: The folder has files
    type: ftp
    url: "ftp://{{ftpHost}}"
    list: /exports
    extract: { first: "$.entries[0].name" }
```

| Operation | Body |
| --- | --- |
| `list: path` | `{ entries: [{ name, type, size?, modified? }], raw }`; `type` is `file`, `dir`, `link` or `other` |
| `get: path` | `{ text, bytes }` when the file is UTF-8 text, else `{ base64, bytes }` |
| `put: { path, content }` (or `contentBase64`) | `{ path, bytes }` |
| `delete: path` | `{ path }` |
| `mkdir: path` | `{ path }` (the path as the server reports it) |
| `rename: { from, to }` | `{ from, to }` |
| `size: path` | `{ path, size }` |

- The status is 200 when the operation worked. When the server refuses (a 4xx or 5xx reply; 530 for a wrong password) the step fails, the status is the FTP code and the body is `{ code, message }`.
- Passive mode only (EPSV, then PASV). The data connection always goes to the host of the control connection, never to an address the server names.
- Transfers are binary. `ftps://` (or `tls: true`) is explicit TLS: `AUTH TLS`, then `PROT P`, so the data connection is TLS too. For a server that speaks TLS from the first byte (implicit TLS) add `implicit: true`; without a port in the URL it goes to 990, and `ftps://host:990` is implicit by itself. `insecure: true` skips the certificate check.
- `list` uses MLSD when the server offers it (times as ISO text, UTC), else LIST (`modified` is the date as the server wrote it).
- `get` keeps at most `maxBytes` (default 1 MiB, at most 16 MiB); a longer file fails the step with the first bytes in the body. A file is not saved to disk (`saveTo` is not supported).
- `put`, `delete`, `mkdir` and `rename` change data: a production environment asks first.
- The password never appears in results, traces or messages.

## LDAP steps

An `ldap` step binds to a directory (LDAP v3) and searches it, compares a value, or — with `write: true` — adds, modifies or deletes an entry.

```yaml
tests:
  - name: People named Jo
    type: ldap
    url: "ldap://{{ldapHost}}:389"        # or ldaps://host:636; startTls: true upgrades ldap://
    bind: { dn: "cn=reader,dc=example,dc=org", password: "{{ldapPassword}}" }   # without it: anonymous
    search:
      base: "ou=people,dc=example,dc=org"
      scope: sub                          # base | one | sub (the default)
      filter: "(&(objectClass=person)(uid=jo*))"   # a variable in a value is taken as text: ( ) * \ in it are not filter syntax
      attributes: [cn, mail]
      sizeLimit: 100                      # the default; at most 1000
    extract: { dn: "$.entries[0].dn" }
    assertions:
      - { type: equals, path: "$.count", expected: 1 }

  - name: Jo is in the admins group
    type: ldap
    url: "ldaps://{{ldapHost}}"
    bind: { dn: "{{ldapUser}}", password: "{{ldapPassword}}" }
    compare: { dn: "cn=admins,ou=groups,dc=example,dc=org", attribute: member, value: "{{dn}}" }
    assertions:
      - { type: equals, path: "$.matched", expected: true }

  - name: Change Jo's mail
    type: ldap
    url: "ldaps://{{ldapHost}}"
    write: true
    bind: { dn: "{{ldapAdmin}}", password: "{{ldapAdminPassword}}" }
    modify:
      dn: "{{dn}}"
      changes:
        - { operation: replace, attribute: mail, values: [jo@example.org] }
```

Other writing operations: `add: { dn, attributes: { cn: [Jo], objectClass: [person] } }` and `delete: "uid=jo,ou=people,dc=example,dc=org"`. A step with only `bind:` tests a sign-in.

The body:

```json
{
  "entries": [{ "dn": "uid=jo,ou=people,dc=example,dc=org", "attributes": { "cn": ["Jo"], "mail": ["jo@example.org"] } }],
  "count": 1,
  "resultCode": 0,
  "resultName": "success"
}
```

- Every attribute is a list of values. A value that is not UTF-8 text (a photo, a GUID) is `{ "base64": "…" }`.
- `matched` (true or false) is the answer of a compare. `message` and `matchedDn` are there when the server sends them. `truncated: true` when the entries were cut.
- The status is 200 when the operation worked. Any result code but 0 (and 5 / 6 for a compare) fails the step with the code's name and the server's message — `invalidCredentials` (49), `noSuchObject` (32), `sizeLimitExceeded` (4, with the entries that came in the body) — and the status is then that code.
- Filters are RFC 4515: `&`, `|`, `!`, `=`, `>=`, `<=`, `~=`, presence (`attr=*`), substrings (`jo*`, `*son`, `a*b*c`) and `\XX` escapes (`\2a` is `*`, `\28` `(`, `\29` `)`, `\5c` `\`). Extensible match (`cn:caseExactMatch:=x`) is refused.
- Limits: `sizeLimit` at most 1000 entries (default 100) and 8 MiB of entries; one message at most 4 MiB. References to other servers are skipped (not followed); aliases are not dereferenced. Simple bind only (no SASL); no paging.
- `add`, `modify` and `delete` need `write: true` on the step and are data-changing steps: a production environment asks first.
- The bind password never appears in results, traces or messages. A bind with an empty password is refused before anything is sent (a server would take it as anonymous).

:::
