---
title: "Mock servers"
description: "Serve a collection's saved examples on localhost to build and test clients before the real API exists."
---

::: v-pre

# Mock servers

A mock server answers HTTP requests with the [saved examples](/api-testing/collections#examples) of a collection, like a Postman mock server. Use it to build a front end or client before the API exists, to test error handling, or to work offline.

Mock servers run on your computer only. They listen on `127.0.0.1` and are never reachable from other machines.

## Start one

**In the app:** open the collection's page (its **⋯ ▸ Settings, runner & docs** in the Collections explorer, or the collection's name at the start of a request's breadcrumb line) and open the **Mock** tab. The tab lists the routes the collection's examples provide. Pick a port (or leave it empty for any free port), optionally a delay, and click **Start mock server**. Press **Use as {{baseUrl}}** next to the address: a *Mock* environment is made (or updated) with `baseUrl` set to it, and becomes the active environment; or copy the URL yourself. Requests to the server appear below the routes as they arrive, and in the [HTTP Debugger](/api-testing/http-debugger)'s **Incoming requests** with the example that answered. Click a route to open its request.

The server follows the collection: examples you save, rename or delete are served straight away. It stops when you click **Stop**, switch workspace or close the app.

**From the CLI:**

```bash
testpion mock "Veterinary API" -p 4545
# Mock server for Veterinary API: http://127.0.0.1:4545
#   GET     /patients/1 → 200 Patient found
#   GET     /patients/999 → 404 Patient not found
```

A Postman collection file with saved responses works too: `testpion mock api.postman_collection.json`.

### SOAP services

An imported WSDL can be mocked straight away: each operation has two examples, the answer the WSDL describes (its elements with placeholder values) and a **Fault** with status 500. Edit them like any example. The CLI takes the file or the link itself:

```bash
testpion mock service.wsdl -p 4545
testpion mock "http://127.0.0.1:4010/soap/patients?wsdl"
```

The operations of a SOAP service share one address, so the mock tells them apart by the first element in the envelope's body and by the action (`SOAPAction`, or `action` in the content type in SOAP 1.2). SOAP 1.1 and 1.2 callers each get the answer in their version, at any path. Ask for the fault with `x-mock-response-code: 500`. An operation without an example is answered with a SOAP fault that lists the ones there are.

### From an OpenAPI document

Importing an OpenAPI or Swagger document gives every request an example for each documented response (up to five, success first), taken from the document's `example`, its first named example, or a sample built from the schema. So an imported API can be mocked straight away, and the CLI can mock a document from a file or a link without importing it:

```bash
testpion mock https://petstore3.swagger.io/api/v3/openapi.json -p 4545
curl http://127.0.0.1:4545/pet/5                                     # 200, the documented pet example
curl -H "x-mock-response-code: 404" http://127.0.0.1:4545/pet/5      # the documented 404
```

## How a request finds its example

Every example is a route: the method and path of the example's request (or of the saved request when the example has none). The host part is ignored, so `{{baseUrl}}/patients/1` and `https://api.example.com/patients/1` both become `/patients/1`.

1. **Method and path must match.** Path segments written as `:id` or `{{id}}` match any value. Literal segments must be equal and score higher, so `/patients/999` wins over `/patients/:id` for that exact path.
2. **Pick an example explicitly** with a request header:
   - `x-mock-response-name: Patient not found` selects the example with that name.
   - `x-mock-response-code: 404` selects an example with that status.
3. **Otherwise the best match wins.** Query parameters and the **request body** equal to the example's score higher, and a 2xx example wins a tie.
   - Bodies are compared as JSON when they are JSON (key order doesn't matter). A request body that contains every field of the example's body (and maybe more) is a good match too. Form bodies match with their fields in any order.
   - So a `POST /login` can answer with the *Success* example or the *Wrong password* example depending on the password sent, when you saved one example of each.
   - `x-mock-match-request-body: true` accepts only examples whose saved body matches; otherwise the mock answers `404`.
   - `x-mock-match-request-headers: X-Tenant, X-Version` accepts only examples whose saved request has the same values for those headers.
4. **Ids are flexible.** If nothing matches exactly, id-like segments in saved URLs (`/patients/1`, UUIDs, long hex ids) match any value. `/patients/42` is then answered by the `/patients/1` example.

The response has the example's status, headers and body, plus `x-mock-example: <name>` and permissive CORS headers so a browser app on another port can call it. A request that matches no example gets `404` with a JSON list of the available routes.

**Stateful: create, read, change, delete.** Turn on **Stateful** in the Mock tab (or `testpion mock "My API" --stateful`) and the mock remembers what a client does while it runs: `POST /pets {"name": "Fluffy"}` answers `201` with the record and its new id (`Location: /pets/3`), `GET /pets` then lists it, `GET /pets/3` returns it, `PUT` and `PATCH` change it, `DELETE /pets/3` removes it (`204`, then `404`). A resource is a path whose `GET` example answers with a JSON array (`GET /pets` → `[…]`: the array seeds the state) or whose item path has an example (`GET /pets/:id`; without a list example these items seed the state); the id field is the one the examples use (`id`, `_id`, `uuid`). Everything else (`POST /login`, a path with no such example) is answered by the examples as before. The response carries `x-mock-state: /pets`. **Reset state** forgets what was created; stopping the mock does too, and so does a request that carries the header `x-mock-state-reset: true` (a test suite's first request starts clean). Nothing is written to disk.

**Partial mocking:** set **Forward the rest to** in the Mock tab (or `testpion mock "My API" --fallback https://api.example.com`) and requests that match no example are sent to the real API instead of getting a `404`. Mock just the endpoints that aren't built yet, or the error cases that are hard to trigger, and use the real API for everything else. Forwarded responses carry `x-mock-forwarded: true`.

## Faults

A real API has bad days: it answers `503`, it closes the connection, it is slow for one request in ten. A mock that always answers at once and correctly never shows what your client does then. Give the mock faults and it does:

```bash
testpion mock "My API" --fail 10 --fail-status 503 --drop 2 --jitter 300
```

| Fault | In the Mock tab | CLI | What happens |
|---|---|---|---|
| Errors | **Errors (%)**, **Error status** | `--fail <percent>`, `--fail-status <code>` | That share of the requests is answered with the status (default `503`) and `{"error": "mock_fault"}`, with the header `x-mock-fault: error`. |
| Asks to wait | **Retry after (s)** | `--retry-after <seconds>` | The error answers carry `Retry-After`; a client that comes back earlier is counted. |
| Fails first | **Fail first (times)** | `--fail-first <times>` | Each request gets the error status this many times, then works. |
| Dropped connections | **Dropped (%)** | `--drop <percent>` | The connection is closed without an answer: the client sees a network error, not a status. |
| Jitter | **Jitter (ms)** | `--jitter <ms>` | Every answer is late by a random time up to this (on top of **Delay**). |
| Rate limit | **Rate limit** | `--rate-limit <n/time>` | So many requests in a time (`5/10s`, `60/min`, `1000/h`; `60` alone is a minute) or in all (`100 total`), for everybody together or for each client, path or header value (`60/min per client`). The rest get `429`. |

A fault comes before anything else: the request is not matched, not forwarded, and a stateful mock keeps nothing of it, as when a request never reached the API. The Mock tab's request list shows these requests as *fault (on purpose)*, apart from the ones answered by an example.

**Does your client try again?** With `--fail-first 2` each request fails twice and works the third time, without chance: a client that tries three times gets through, one that gives up earlier does not. The same request means the same method, address and body; after it worked, its count starts again. When the mock stops, the terminal says how many requests *failed and did not come again until it worked*, and a simulation shows it while it runs (*not tried again*).

**Rate limits.** Most APIs allow a number of requests in a time, and a client that ignores it fails in production first. With `--rate-limit 5/10s` the mock lets five requests through, counted from the first one, and answers the others `429` with `{"error": "rate_limited"}` and a `Retry-After` header: a client that waits that long is let through again. Every answer says how much is left, in the new spelling (`RateLimit`, `RateLimit-Policy`) and in the older one (`X-RateLimit-Limit`, `-Remaining`, `-Reset`, the last one as a time in seconds since 1970). The limit is for all clients of the mock together, unless you say for whom it counts:

| Limit | Counts |
|---|---|
| `60/min` | every request together |
| `60/min per client` | each client by itself: the one that sends the same authorization, API key or cookie. Requests without any of them count together |
| `60/min per path` | each address by itself, without its query |
| `60/min per header X-Tenant` | each value of that header by itself |
| `100 total` | a quota: no time gives the requests back, so the answer has no `Retry-After`. Also `100 total per client` |

Use `per client` to check that one busy customer does not stop the others, and `total` to see what your program does when its quota for the month is used up. A request with a fault of its own (`x-mock-fault: none`, for example) is not counted, and a request with the header `x-mock-state-reset: true` starts the count again.

**Does your client wait?** When a refused request comes again before the time in `Retry-After` is over, the mock says so: *did not wait* in the request list of the Mock tab and in a simulation, *came again before Retry-After was over* in the terminal, and the header `x-mock-early-retry: true` in the answer. The same request means the same method, address and body. Equal requests that are sent side by side are not counted as a retry. To fail a CI job for it, run your tests with `testpion mock up shop --fail-on-early-retry -- npm test`.

**One request, one fault.** Chance is no good in a test that must see the failure every time. A request can ask for its own fault with the header `x-mock-fault`, with or without faults on the server:

| Header | The mock |
|---|---|
| `x-mock-fault: error` | answers `503` (or the server's error status) |
| `x-mock-fault: error=429` | answers that status |
| `x-mock-fault: drop` | closes the connection |
| `x-mock-fault: delay=800` | answers from the examples, 800 ms late |
| `x-mock-fault: none` | answers from the examples whatever the server's faults are (for the setup calls of a test) |

For example, a test of a retry: the first request sends `x-mock-fault: error=503`, the client's retry does not, and the test checks that the second answer arrived. For a whole run under faults, start the mock with `--fail 20` and run the collection or a [load test](/performance/load-testing) against it: the error rate the run reports should be what the client could not recover from.

**Fresh data on every call:** [dynamic variables](/api-testing/environments#built-in-variables) in an example's body or headers are filled in each time, as in Postman's mocks. An example body like `{"id": "{{$guid}}", "name": "{{$randomFullName}}", "createdAt": "{{$isoTimestamp}}"}` returns a new id, name and time for every request. Other `{{variables}}` are sent as written.

## Simulations

An application rarely needs one service. A **simulation** starts all the mocks it needs together, on this computer, and stops them together: collections, a GraphQL schema, a gRPC service, a WebSocket conversation, an MCP mock. A service can also stay real. Each service has a variable with its address, so requests and tests that use `{{paymentsUrl}}` go to the simulation without a change.

A simulation is a file in the workspace, `mocks/<name>.simulation.yaml`, so your team and CI start the same one:

```yaml
name: Shop on a bad day
services:
  - name: payments
    collection: Payments API          # its saved examples
    port: 4101                        # optional: any free port without it
    stateful: true
    faults: { errorRate: 20, errorStatus: 503, jitterMs: 300, rateLimit: 60/min }
  - name: catalog
    graphql: specs/graphql/catalog.graphql
    delayMs: 150
  - name: shipping
    real: https://shipping.example.com   # not simulated
    variable: shippingUrl
```

**In the app:** press **Start several mocks together** in the **Mock** tab of a collection, or choose **Simulations** in the command palette. A new simulation begins with every collection that has examples; change the text, and what is wrong with it is said as you type. **Start all** saves it and lists each service with its address, its variable and the requests so far. **Use in an environment** puts the addresses in the environment *Simulation* and switches to it. **Stop all** ends them, and so does leaving the workspace. The requests are in the [HTTP Debugger](/api-testing/http-debugger)'s **Incoming requests** too.

**In a terminal or CI:**

```bash
testpion mock up                      # list the simulations of the workspace
testpion mock up shop                 # start one, until Ctrl+C
testpion mock up shop -- npm test     # start it for your own command only
testpion mock up shop --fail-on-early-retry -- npm test   # and fail when a client ignores Retry-After
testpion test tests/checkout.yaml --simulation shop      # start it for this run only
testpion run-collection "Checkout" --simulation shop
```

`--simulation` works with `test`, `run`, `run-collection` and `send`. The mocks start first, the run gets their addresses as variables, and they stop when it ends. A `--var` you give yourself counts before the simulation's. When one service cannot start (a port in use, a file that is missing), none is left running and the message names it.

| Field | For | Meaning |
|---|---|---|
| `name` | all | What the service is called. Without it: the name of the collection, file or host. |
| `collection`, `graphql`, `grpc`, `websocket`, `mcp`, `real` | one of them | What answers: a collection (name or id), a schema file, a `.proto` file or a list of them, a `*.ws-mock.yaml` or AsyncAPI file, a `*.mcp-mock.yaml` file, or the address of a real service. |
| `variable` | all | The variable that holds the address. Default: the name with `Url` (`payments` gives `paymentsUrl`). |
| `port` | mocks | A fixed port. |
| `delayMs` | `collection`, `graphql`, `grpc` | Every answer is late by this time. |
| `faults` | `collection`, `graphql`, `grpc` | [Faults](#faults): `errorRate`, `errorStatus`, `dropRate`, `jitterMs`, `rateLimit`, `failFirst` and `retryAfter` (gRPC: `errorRate`, `jitterMs` and `rateLimit`; GraphQL: `errorStatus` can be 200, [errors in a normal answer](/graphql/mocking#a-bad-day-faults)). |
| `stateful`, `fallback` | `collection` | As in the Mock tab. |

**With your own tests.** Write a command after `--` and it runs while the services are up: your unit tests, a browser test, the application itself. It gets each address as an environment variable, under the variable's name and in capitals: `paymentsUrl` is also `PAYMENTS_URL`. An application that reads `PAYMENTS_URL` therefore needs no change, and a service with `variable: OPENAI_BASE_URL` stands in for the real one. `{{paymentsUrl}}` in the command itself becomes the address too (write it in quotes). The services stop when the command ends, and `testpion` ends with its exit code, so a CI job fails when the tests do. Its output stays its own: what TestPion says goes to stderr, and nothing with `-q`. Because the file comes with the workspace, only names that end in `Url`, `Uri`, `Host`, `Address` or `Endpoint` become environment variables.

An AI agent starts and stops one with the `simulation` tool of the [MCP server](/ai-testing/mcp-server).

## gRPC mock server

A gRPC client needs a server that speaks its `.proto` files. `testpion mock grpc` is one: it implements **every method** of the files with fake, correctly typed data, so a client or a test can work before the real service exists.

In the app: open a gRPC request, add the service's files under **Proto files** and press **Mock**. The button shows the address while the mock runs (press it again to stop), and an empty address field is filled in with it. The mock is also in the status bar's Running list.

```bash
testpion mock grpc --proto protos/vet/v1/pets.proto protos/vet/v1/common.proto -p 50051
# gRPC mock: 127.0.0.1:50051 (plaintext)
#   vet.v1.PetService/GetPet  GetPetRequest → Pet
#   vet.v1.PetService/ListPets  ListPetsRequest → stream Pet

testpion grpc 127.0.0.1:50051 vet.v1.PetService/GetPet --proto protos/vet/v1/pets.proto protos/vet/v1/common.proto -d '{"id": "7"}'
```

- **The data is typed and stable.** Every field of the response message is filled by its type and its name (an `email` looks like an email, an `id` like an id, an enum takes a real value and not the `UNSPECIFIED` zero, a `Timestamp` is a time). The same method gives the same message every time, so a test can assert on it.
- **The request's own values come back.** A response field with the name and type of a request field takes the request's value: `GetPet {id: 7}` answers a pet with id 7.
- **Streams.** A server stream sends `--list-length` messages (default 2), a client stream is answered once when the client ends it, a bidirectional stream gets one answer per message.
- **What you fix.** `--overrides file.json` sets fields per message type (`{"vet.v1.Pet": {"species": "DOG"}}`, by full or short name). `--responses file.json` sets what a method answers, by `Service/Method` or `Method`: a message, a list of messages for a stream, or an error:

  ```json
  {
    "GetPet": { "id": "7", "name": "Rex" },
    "ListPets": [{ "id": "1", "name": "Rex" }, { "id": "2", "name": "Tom" }],
    "vet.v1.PetService/CreatePets": { "error": { "code": "PERMISSION_DENIED", "message": "read only" } }
  }
  ```

- **Faults.** `--fail 10 --fail-code UNAVAILABLE` fails that share of the calls, `--jitter 300` makes every answer late by a random time, `--delay 50` by a fixed one, and `--rate-limit 5/10s` ends the calls above the limit with `RESOURCE_EXHAUSTED` (also `per client`, `per path`, which is the method, `per header x-tenant`, which is the metadata, and `100 total`). One call asks for its own with the metadata `x-mock-fault: error=NOT_FOUND` (a status name or number), `delay=800` or `none`.

The mock listens on this computer only and speaks plaintext gRPC (no TLS). `--list` prints the methods without serving; `--json` prints the address first and then one line per call.

## WebSocket mock server

`testpion mock ws` plays the other side of a WebSocket conversation from a short definition (`*.ws-mock.yaml`, YAML or JSON). In the app: **Mock** in a WebSocket request opens the definition with a sample to start from; **Start** saves it as `mocks/websocket.ws-mock.yaml` and serves it, the dialog lists what clients send and what the mock answers, **Push** sends a message to every client, and **Use this address** puts the mock's URL in the request.

```yaml
name: Chat
onConnect:                        # sent to every client when it connects
  - '{"type":"welcome","id":"{{$guid}}"}'
rules:                            # the first rule whose `when` matches a message answers it
  - when: { json: { type: subscribe } }
    reply: '{"type":"subscribed","channel":"{{json.channel}}"}'
  - when: { matches: '^ping (\d+)$' }
    reply: [pong, 'you said: {{message}}']
    delayMs: 100
  - when: { contains: bye }
    reply: goodbye
    close: { code: 1000, reason: done }
every: { ms: 1000, send: '{"type":"tick","at":{{$timestamp}}}' }   # pushed to every client
echo: true                        # a message no rule matches comes back as it was sent
paths:                            # other conversations by the path a client connects to
  '/rooms/{id}':
    onConnect: ['{"type":"joined"}']
origins: [https://app.example]    # web pages allowed to connect (pages of this computer always are; ["*"] = any)
```

```bash
testpion mock ws mocks/chat.ws-mock.yaml -p 8090
# WebSocket mock "Chat": ws://127.0.0.1:8090
testpion mock ws --echo            # no file: every message comes back
```

| Field | What it does |
|---|---|
| `onConnect` | Messages sent to a client as soon as it connects. |
| `rules[].when` | What a message must be: `equals`, `contains`, `matches` (a regular expression) or `json` (fields the JSON message has, nested ones too). Several conditions must all hold; without `when` the rule answers every message. |
| `rules[].reply` | One message or a list, sent in order. A message written as a YAML object is sent as JSON. |
| `rules[].delayMs` | Wait before answering. |
| `rules[].close` | Close the connection after the reply (`true`, or `{ code, reason }`): for testing a client's reconnect. |
| `every` | `{ ms, send }`: a message pushed to every client on a timer (a ticker, a heartbeat). |
| `echo` | Send back what no rule answers. |
| `paths` | A conversation for each path, with its own `onConnect`, `rules`, `every` and `echo`; `{name}` stands for any one segment. A client on another path has the conversation outside `paths`, or is refused (404) when there is none. |

In a reply, `{{message}}` is the message received, `{{json.field}}` a field of it when it is JSON (`{{json.user.id}}`), and [dynamic variables](/api-testing/environments#built-in-variables) such as `{{$guid}}` and `{{$timestamp}}` get a fresh value each time. Without `paths` the mock accepts any path. It grants the subprotocol the client asks for, answers pings, and listens on this computer only.

### From an AsyncAPI document

The WebSocket channels of an [AsyncAPI](https://www.asyncapi.com) 2.x or 3.0 document become a mock, each at its path:

```bash
testpion mock ws specs/chat.asyncapi.yaml -p 8090
testpion mock ws specs/chat.asyncapi.yaml --print > mocks/chat.ws-mock.yaml   # keep the definition and change it
```

In the app, **Mock** in a WebSocket request has **Start from an AsyncAPI document…** when the workspace has one.

- What the application sends is sent to a client when it connects, and its first message again every 5 seconds.
- What a client sends is answered with the `reply` the document names (3.0), otherwise with the first message the application sends on that channel. Messages are told apart by the fields with a fixed value (`const`). When both messages have a `correlationId` in the payload, the answer carries the id of the question.
- The values come from the document's examples, or are made from its schemas.

Channels of other protocols (Kafka, MQTT) are left out: start a broker on your computer for those.

:::
