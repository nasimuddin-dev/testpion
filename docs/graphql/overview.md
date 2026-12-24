---
title: "GraphQL"
description: "Execute GraphQL queries and mutations with variables, headers and auth, and assert on data and errors."
---

::: v-pre

# GraphQL

Open the GraphQL editor from the Collections explorer: a saved GraphQL request (under a collection's **GraphQL** category), or **+** ▸ **GraphQL request**. It shares the tab bar with the other request editors.

Enter the endpoint (variables allowed), then write the operation in the Monaco editor. **Variables**, **Headers**, **Auth**, **Scripts** and **Tests** (the assertions) have their own tabs. If a document contains several operations, choose which one to run.

- **Ctrl/Cmd+Enter** runs the operation, **Prettify** formats it, and **Generate** asks the AI assistant to draft a query from the schema.
- **Save** (<kbd>Ctrl</kbd>/<kbd>⌘</kbd>+<kbd>S</kbd>) keeps the request in a [collection](/api-testing/collections), in the same dialog as an HTTP request. **Test** (or **Save as test…** in the **⋯** at the end of the breadcrumb line) writes it as a test file under `tests/graphql`.
- On an environment marked as **production**, a mutation asks before it is sent; queries run without asking ([Production](/api-testing/environments#production)).
- Responses appear as a JSON tree. GraphQL `errors` are counted and can be asserted on.
- **Save the response:** the down arrow at the right end of the response's tab bar saves it as pretty or minified JSON, the raw bytes as received or (when it holds a list) the table as CSV; **Copy** sits before it. See [Save and export results](/getting-started/save-and-export-results).
- **Code** shows the call as code (cURL, fetch, Python, Go and more): the JSON `POST` with the query, variables and operation name, with `{{variables}}` resolved.
- **APQ** (next to the endpoint) sends the operation as an [automatic persisted query](https://www.apollographql.com/docs/apollo-server/performance/apq) (Apollo's APQ): the query's SHA-256 hash first, and the query with it only when the server does not know the hash yet. The response says **APQ hit** (only the hash was sent), **APQ registered** (the server kept it now) or **APQ unsupported** (the server does not do it; the query was sent as usual). In a test file: `persistedQueries: true`.
- **`@defer` and `@stream`:** a query that uses them is answered in parts, when the server supports it. **Response** shows the parts put together and **Parts** shows each one with the time it came. Checks and scripts read the whole answer. If the connection ends before the last part, that is reported as an error. It works the same way in test files and collection runs.
- Subscriptions run over WebSocket (`graphql-transport-ws` and `graphql-ws`) or server-sent events (graphql-sse): see [subscriptions](./subscriptions.md).
- The schema explorer's **Build** writes a whole operation for a root field (see [schema explorer](./schema-explorer.md#build-an-operation)).
- **Import** a schema file (SDL, `.graphql`; paste it in the Import dialog, or `testpion import schema.graphql -w <workspace>`): it becomes a GraphQL request for `{{graphqlUrl}}` (a collection variable to set) with a ready operation for the first Query field, and the schema is kept in `specs/graphql/` for [mocking](./mocking.md) (see [Import fidelity](/getting-started/import-fidelity)).

See [schema explorer](./schema-explorer.md), [testing](./testing.md) and the [GraphQL mock server](./mocking.md).

:::
