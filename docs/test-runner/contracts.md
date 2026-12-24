# Consumer contracts (Pact)

A contract says what one program (the **consumer**, such as a web shop) reads from another (the **provider**, such as an orders API). The consumer writes it; the provider runs it before a release and finds out whom a change would break. TestPion reads and writes the format of [Pact](https://docs.pact.io), as files in git. There is no broker and no server.

## Check a provider

A Pact file is a test file like any other. Each interaction in it is one step.

```bash
testpion test pacts/web-orders.json --var baseUrl=http://localhost:8080
```

In the app, put the file anywhere under `tests/` and set `baseUrl` in the environment: its interactions are listed beside it, and **Run** runs them. The file belongs to the consumer, so its steps are not edited in the flow designer.

The answer must hold what the consumer expects. More fields are fine. Without a matching rule a value must be equal; the rules of the file (by type, a pattern, a whole number, a date format, a least number of entries …) are used as they are written, in Pact specifications 2, 3 and 4. Every difference is said with its place:

```
$.lines[0].qty: expected a whole number, got "2"
$.customer.email: is missing
```

| Variable | What it does |
| --- | --- |
| `baseUrl` | The provider's address. The path of each interaction follows it. |
| `pactStateUrl` | The address that puts the provider in a state (*order 10 exists*). Before an interaction with states it receives `POST { "consumer", "state", "params", "action": "setup" }` for each. An answer of 300 or more fails the interaction. Without it the interaction runs all the same and the console says which state was not set. |
| `pactAuthorization` | Sent as `Authorization` in place of the example's, which is not a real one. |

### What is not checked

- **Messages** (asynchronous interactions), interactions marked `pending`, and request bodies that are files are listed as **skipped**, with the reason in their name.
- A matching rule TestPion does not know **fails** the interaction: a value that was not checked never counts as right.
- States are set up, not torn down. Values a provider state gives back (`ProviderState` generators) are not put in the request; the example's are sent.

## Write a contract from a collection

Send the requests your program makes and save the answers it relies on as [examples](/api-testing/collections). Then choose **Export ▸ Pact contract (.json)** and name the consumer and the provider, or:

```bash
testpion export "Orders API" --format pact --consumer web --provider orders -o pacts/web-orders.json
```

Every saved example is one interaction. The status and the media type must be the same; the body is matched **by type**, so another id or name is fine and a number that becomes text is not. Delete from the example what your program does not read: a contract that asks for everything breaks for nothing.

Secret headers and fields never go along, nor do the headers a client adds by itself. A request whose address or body still has a variable without a value in the collection is left out, and the message after the export says so.

MCP: `export_collection` with `format: "pact"`, `consumer` and `provider`; run a contract with `run_tests`.
