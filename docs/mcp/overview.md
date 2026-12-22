---
title: "MCP (Model Context Protocol) testing"
description: "Inspect, debug and test MCP servers: tools, resources, prompts and protocol traces."
---

# MCP

::: tip In short
MCP is a standard way to give an AI assistant tools. TestPion connects to an MCP server, shows its tools, lets you try them from a form, and records every message.
:::

::: v-pre

TestPion is a full MCP client built on the official TypeScript SDK. An MCP server belongs to a [collection](/api-testing/collections), like any other saved request: it sits in the Collections explorer beside the REST, GraphQL and gRPC requests it goes with, and opens in its own tab.

- [Connect](./connecting.md) over **stdio**, **Streamable HTTP** or legacy **SSE**, or serve a [mock](./mocking.md) from a YAML file.
- Discover [tools](./tools.md), [resources, resource templates](./resources.md) and prompts.
- Run tools from forms generated from their JSON Schema, and save calls as regression tests (**Save as test…**).
- Answer a server's [elicitation, sampling and roots](./client-features.md) requests.
- [Debug](./debugging.md) with a timeline of every JSON-RPC message.
- [Check a server](./tools.md#check) as a whole: the protocol, how easy its tools are for an agent, and what changed since you approved it.

Transport handling is isolated from the domain model: a tracing decorator wraps whichever transport is used.

:::
