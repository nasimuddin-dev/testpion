---
title: "Assertions reference"
description: "All assertion and evaluator types with options."
---

# Assertions

::: tip In short
An assertion is a rule an answer must follow. This page lists every kind of check and its options. It is a reference: look up the one you need.
:::

::: v-pre

In a test file the checks go in an `assertions:` list; `checks:` works too.

All checks share `type`, an optional `name`, and usually `path` (JSONPath such as `$.data.items[0].id`) and `expected`.

| Type | Options |
|---|---|
| `status` / `http-status` | `expected`: `200`, `"2xx"`, `[200, 201]`, `success`, `error` |
| `exists`, `not-exists` | `path` |
| `equals`, `not-equals`, `exact-match` | `path`, `expected`, `ignoreCase`, `trim` |
| `contains`, `not-contains` | `path`, `expected` (a string or a list; `any: true`) |
| `regex`, `not-regex` | `path`, `expected` / `pattern`, `flags` |
| `json-schema` | `path`, `schema` (inferred from `expected` if omitted) |
| `xml-schema` | `schema` (the XSD text) or `schemaFile` (a file of the workspace; `xs:include` and `xs:import` are read from beside it), `path`, `maxErrors` (20) |
| `snapshot` | `expected` (the stored JSON), `path` (optional), `mode`: `shape` (default: the same fields and types, values may change) or `values`, `ignore` (paths such as `$.id`, `$..updatedAt`, `$.items[*].price`), `strict` (also fail on new fields) |
| `pact` | `body` (an example of what must be there), `rules` (by JSON path, `{ "$.id": { match: integer } }`), `headers`, `headerRules`. What a step of a [Pact file](/test-runner/contracts) is checked with. |
| `openapi` | `spec` (an OpenAPI 3 / Swagger 2 file in the workspace, or the document inline), `operationId` (optional). See [contract testing](#openapi-contract-testing). |
| `asyncapi` | Realtime tests: `spec` (an AsyncAPI 2 / 3 file, or the document inline), `channel` (WebSocket), `allowUnknownChannels`. See [AsyncAPI checks](/api-testing/websocket#check-messages-against-an-asyncapi-document). |
| `type`, `length`, `threshold`, `greater-than`, `less-than` | `path`, `expected` / `min` / `max` |
| `server-timing` | A step the server reports in its `Server-Timing` header takes at most `max` ms: `{ type: server-timing, metric: db, max: 100 }`. Several entries of that name are added up. Fails when the header or the entry is missing. |
| `rate-limit` | The response says at least `min` (default 1) calls are left before the server starts refusing: `{ type: rate-limit, min: 100 }`. With several limits every one must have that many; `metric: tokens` looks at the one of that name. Fails when the response has no rate limit headers. |
| `latency`, `tokens`, `cost` | `max` (`tokens` also takes `field: input\|output\|total`) |
| `first-token` (alias `ttft`) | LLM: `max` milliseconds until the first token of a streamed answer (without streaming, the whole latency) |
| `header` | `header`, `expected` |
| `jwt` | A JSON Web Token in the response: from `header` (e.g. `Authorization`), from `path` (a JSONPath such as `$.access_token`), or the first one found. Fails when there is none, it has expired, or it expires within `min` seconds; `claims` must match (a list claim such as `aud` must contain the value). With `key` the signature is checked too: a shared secret (`{{jwtSecret}}`, or `base64:…`), a public key (PEM, certificate, JWK), the address of a key set (JWKS), or the issuer (its discovery document names the keys, and the token must name the issuer). Without `key` the signature is not verified. Example: `{ type: jwt, path: $.id_token, min: 300, claims: { aud: my-app }, key: https://auth.example.com }`. |
| `certificate` | HTTPS: `min` days the server's TLS certificate must still be valid (default 14). Fails when it expires sooner or has expired; the message names the subject, issuer and date. Useful in [monitors](./monitors.md). |
| `spans` | What the request caused inside the system, from its OpenTelemetry spans: `expect` (rules), `noErrors`, `maxSpans`, `wait`, `port`. See [checks on traces](#checks-on-traces-spans). |
| `repeat-safe` | The request can be sent twice: it is sent again and must get the same answer. `expected` (another status the second answer may have), `ignore` (paths not compared). See [safe to send twice](#safe-to-send-twice-repeat-safe). |
| `not-modified` | GET and HEAD: asked again with the `ETag` (or `Last-Modified`) of the answer, the server must say `304` and send no body, so clients and proxies can keep what they have. Fails when the answer has neither header, or an `ETag` that changes every time. |
| `graphql-no-errors`, `graphql-errors` | `expected` (count or message) |
| `grpc-status` | `expected`: a gRPC status name (`OK`, `NOT_FOUND` …), a code, or a list. Default `OK`. |
| AI, RAG, agent and safety checks | see [evaluations](../ai-testing/evaluations.md) |

**Long IDs:** JavaScript rounds a whole number of 16 digits or more (`9007199254740993` becomes `…992`). Write the expected value as text, `expected: "9007199254740993"`, and the response's own digits are compared.

Check options can use variables, e.g. `expected: "{{expected}}"`. Script tests (`tp.test`) also appear as checks.

## Checks on traces (`spans`) {#checks-on-traces-spans}

A response can be right while the work behind it is wrong: the database is asked once per row, a cache is never used, a call to another service fails and is swallowed. When the system is traced with OpenTelemetry, the `spans` check reads what a request caused inside it.

```yaml
tests:
  - name: list orders
    type: http
    request: { method: GET, url: "{{baseUrl}}/orders" }
    assertions:
      - { type: status, expected: 200 }
      - type: spans
        expect:
          - { name: "SELECT *", count: { max: 2 } }       # not one query per order
          - { service: payment, count: 0 }               # listing does not call payment
          - { kind: client, maxDurationMs: 200 }         # no hop slower than 200 ms
        noErrors: true                                   # nothing inside failed
        maxSpans: 40
```

How it works: while a run has a step with a `spans` check, TestPion listens for traces on this computer (OTLP over HTTP, `http://127.0.0.1:4318`, where exporters send by default) and adds a W3C `traceparent` header to the step's request. The system reports its spans as it always does; the check waits for the ones of that request and reads them. Start the system with its exporter pointed at TestPion for the test run:

```sh
OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318 OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf node server.js
```

| Option | Meaning |
|---|---|
| `expect` | A list of rules. A rule selects spans by `name`, `service` (the resource's `service.name`), `kind` (`server`, `client`, `internal`, `producer`, `consumer`), `status` (`ok`, `error`, `unset`) and `attributes` (name: value; `true` means the attribute is set). Text takes `*` for any run of characters, or `/a regular expression/`. |
| `count` (in a rule) | How many such spans: a number, or `{ min, max }`. Without it: at least one. `count: 0` says there is none. |
| `maxDurationMs` (in a rule) | None of the selected spans took longer. |
| `noErrors` | No span of the request ended with an error status. |
| `maxSpans` | The request caused at most this many spans: a ceiling on work that grows with the data. |
| `wait` | Milliseconds to wait for the spans (default 10000). Exporters send in batches, by default every five seconds; the wait ends as soon as the request's own span arrived and nothing more came for `settle` ms (default 500). For faster tests set `OTEL_BSP_SCHEDULE_DELAY=200` on the system. |
| `port` | Where TestPion listens (default 4318). The first `spans` check of a run decides it. |

It works on `http` and `graphql` steps. A `traceparent` header of your own is kept and its trace read. Only the spans of the run's own requests are kept; gRPC export (`4317`) is not read. When no span arrives, the check fails and says where the system should export to. This is for a system you start for the test (locally or in CI): the receiver listens on this computer only.

## Safe to send twice (`repeat-safe`) {#safe-to-send-twice-repeat-safe}

When an answer gets lost, a client sends the request again. An API that is not ready for that charges a card twice or creates two orders. The `repeat-safe` check finds it: after the answer, the same request goes out a second time, and the second answer must be the first one again.

```yaml
name: Create an order
type: http
method: POST
url: "{{baseUrl}}/orders"
headers:
  Idempotency-Key: "{{$uuid}}"     # made once: both requests carry the same key
assertions:
  - type: repeat-safe
```

A failure names what changed: *sent twice, the second answer is another one: $.id is 2, was 1. The server may not look at the Idempotency-Key header*.

- A `200` after a `201` is fine when the body is the same, and so is a `404` or `410` after a `DELETE`.
- An API that refuses the repeat instead: `expected: 409` (or a list, or `4xx`) allows that answer.
- `ignore: ["$.requestId", "$..servedAt"]` leaves out what changes with every answer.
- The request really goes out twice, with its authorization. Against an API that is not ready, the second one leaves its record behind: use a test environment. In a load test, a request with this check counts once but is sent twice.

In the app, add **Safe to send twice** in the request's **Tests** tab. It works on HTTP requests, in collections, flows and [monitors](./monitors.md).

## Snapshots

A **snapshot** check keeps a copy of a response and compares later responses with it. By default it compares the *shape*: every field of the snapshot must still be there with the same type, while values may change, so it suits live data. `mode: values` compares the values too (array lengths included); `ignore` skips volatile fields.

```yaml
assertions:
  - type: snapshot
    mode: values
    ignore: ["$.id", "$..updatedAt"]
    expected: { "id": 1, "name": "Rex", "tags": ["dog"], "updatedAt": "2026-10-01" }
```

In the app, **Snapshot** above a JSON response adds one for the whole body, and the menu of an object or array in the response tree adds one for that part (*Keeps this shape*). A failure lists the differences, for example `$.price is string, was number` or `$.owner.email is missing`. When the API changed on purpose, **Update snapshot** next to the failed check (the response's Tests tab) keeps the new response as the snapshot.

## OpenAPI contract testing

The `openapi` check verifies that a response keeps the API's contract, as documented in its OpenAPI (3.0, 3.1, 3.2) or Swagger 2.0 document:

1. The request is matched to an operation by method and path. Server base paths (`servers`, `basePath`) and templates such as `/pets/{id}` are understood, and literal paths win over templated ones. Give `operationId` to name the operation yourself.
2. The response status must be documented for that operation (exactly, as `2XX`, or through `default`).
3. Its content type must be documented.
4. The body must match the documented schema, including `$ref`s, `nullable`, enums, formats and `additionalProperties`. Every violation is listed, e.g. `/species must be equal to one of the allowed values: cat, dog`. A response, path or request body that is itself a `$ref` is followed. Only references inside the document are read: one that points at another file or a link fails the check and says which reference it is (bundle the document into one file first).

In an OpenAPI 3.2 document, a stream (JSON Lines, server-sent events) with an `itemSchema` is checked item by item. See [OpenAPI 3.2](/api-testing/collections#openapi-3-2).

```yaml
name: Get a pet
type: http
url: "{{baseUrl}}/v1/pets/1"
assertions:
  - type: openapi
    spec: openapi.yaml        # relative to the workspace (or to the current folder when there is no workspace)
```

In the app, add **Matches OpenAPI contract** under a request's assertions. The document is read from the workspace only; paths can't point outside it.

:::
