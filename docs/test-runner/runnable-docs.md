---
title: "Runnable documentation"
description: "Markdown pages whose request blocks run: in the app, on the command line and in CI."
---

# Runnable documentation

::: tip In short
A guide with example requests goes out of date without anyone noticing. In TestPion the requests of a Markdown page run: with a **Run** button in the app, and with `testpion test guide.md` in CI, so a wrong example fails the build.
:::

::: v-pre

## A block that runs

Write a request in an `http` block. It is the `.http` format of VS Code's REST Client and the JetBrains HTTP Client, so those editors run it too:

````markdown
Create an order:

```http
@base = https://api.example.com

# @name create
# @expect 201
# @extract orderId = $.id
POST {{base}}/orders
Content-Type: application/json

{ "pet": "Rex" }
```

Then read it:

```http
# @expect $.status = open
GET {{base}}/orders/{{orderId}}
```
````

The comments above the request say what must hold and what later blocks may use:

| Comment | Meaning |
|---|---|
| `# @name create` | The name of the step. `{{create.response.body.id}}` in a later block reads its answer |
| `# @expect 201` | The status: a code, a class (`2xx`) or a list (`200, 204`). Without one, any success status |
| `# @expect $.status = open` | The value at a JSONPath |
| `# @expect $.id` | Something is at that path |
| `# @expect { type: latency, max: 500 }` | Any other [check](/test-runner/assertions) |
| `# @extract orderId = $.id` | `{{orderId}}` in the blocks after it |
| `# @after create` | Wait for that block although no value of it is used |

`@base = …` is a variable of the page. Environment, collection and secret variables work as everywhere; keep tokens there, never in the page.

A block that uses a value of an earlier one waits for it, and is skipped when that one fails. Blocks that do not need each other are independent: one broken example does not hide the others.

- **Text only:** mark a block `http no-run`. A block that shows an answer (`HTTP/1.1 200 OK` …) is text by itself.
- **GraphQL:** a block that starts with `GRAPHQL {{base}}/graphql` holds the operation, and after an empty line its variables as JSON. An answer with `errors` fails the step.
- **Other steps:** a `yaml test` block holds one step as in a [test file](/test-runner/overview): GraphQL, gRPC, a database, a wait …

## In the app

The description of a collection and the documentation of a request show a **Run** button under each block (open the collection's **Docs** tab). A block runs the ones it needs first, once. The answer is shown below it, and **Run all** runs the page. These runs are not added to the run history. Sending to a production environment asks first, like every send.

## On the command line and in CI

```bash
testpion test docs/guide.md -e Staging
testpion test "docs/**/*.md" -r junit
```

Reports, `--grep`, `--retries` and the exit code are those of any [test run](/test-runner/overview). A folder (`testpion test docs`) runs its YAML and JSON files only: name the pages with a pattern. AI agents pass the page to the `run_tests` MCP tool: `{ "paths": ["docs/guide.md"] }`.

:::
