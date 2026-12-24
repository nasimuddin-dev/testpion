---
title: "Connecting to MCP servers"
description: "Configure stdio, Streamable HTTP and SSE MCP server connections."
---

::: v-pre

# Connecting

A server is edited like any request. **New ▸ MCP server** in the Collections explorer (or **New request ▸ New MCP server** on a collection or a folder, or the **+** at the end of the tab bar) opens a *New MCP server* tab:

- The bar at the top holds the **transport** (stdio, Streamable HTTP, SSE or a mock) and the **command line** (`npx -y @modelcontextprotocol/server-everything`; quotes keep spaces in an argument), the **URL** or the **mock file**, then **Connect** and **Save**.
- The **Settings** tab, next to Tools, Resources, Prompts, Protocol trace and Server info, has every field: name, command, arguments, working directory and environment variables (stdio) or URL and headers, and **Edit JSON**.
- **Save** (Ctrl+S) keeps it. A new server asks for its name, its collection (or a new one) and a folder, in the same dialog as every request; **Connect** saves first, and puts a server that has no collection yet into the collection **MCP servers**. The tab shows a dot while there are unsaved changes, and its right-click menu is the same as every other tab's (**Rename**, **Pin tab**, **Duplicate tab**, **Reveal in sidebar**, **Save as test…**, **Close tab**, **Close other tabs** …). The first line of the view says where the server is (*collection › folder › name*).

Servers are saved in `mcp-servers.json` in the workspace:

```json
{
  "servers": [
    { "id": "customer-mcp", "name": "customer-mcp", "transport": "stdio", "command": "node", "args": ["{{workspaceDir}}/../servers/mcp-server.mjs"] },
    { "id": "remote", "name": "Remote", "transport": "streamable-http", "url": "https://mcp.example.com/mcp", "headers": [{ "key": "Authorization", "value": "Bearer {{mcpToken}}" }] }
  ]
}
```

- Every field accepts variables, so tokens can come from secret environment variables.
- **Its place:** `collectionId`, `folderId` and `after` in its entry say which collection and folder it is in and which item it follows. Drag its row to another folder or collection, or use **Move to collection ▸** in its `⋯` / right-click menu.
- **Servers without a collection** (saved by an older version, by hand or by another tool) go into the collection **MCP servers** when the app opens the workspace, each in a folder named after its old `folder`. The command line reads such a file as it is and changes nothing.
- **The collection goes, its servers go:** deleting a folder or a collection takes the MCP servers in it along and disconnects them; **Undo** and **Recently deleted** bring them back with it. Duplicating one does not copy its servers (tests name a server, so each exists once).
- **Delete** in the server's `⋯` / right-click menu of the Collections sidebar removes it at once, without a question, and disconnects it. **Undo** in the message (8 seconds, or <kbd>Ctrl</kbd>+<kbd>Z</kbd>) puts it back in its place in the list with its settings, and reconnects it if it was connected. After that, **Recently deleted** (the icon beside the sidebar's Filter box) keeps it for 30 days (`testpion trash list` / `trash restore`). **Delete** in the server tab's ⋯ menu is the same Delete: at once, with **Undo** (it reconnects a connected server), and the server is in **Recently deleted** too.
- **Servers that ask you to sign in** (OAuth, as the MCP specification describes it): **Connect** offers **Sign in**, the server's sign-in page opens in your browser, and TestPion connects when you are back. The token is kept in the secret store of this computer, for this server at this address, and is renewed by itself; it is never written into the workspace. The **Sign-in** part of the server's Settings says whether you are signed in, and has **Sign out**.
  - An authorization server that does not register programs by itself gives you a client id: enter it there (with its address, the issuer, when it also gave you a secret: the secret is sent nowhere else).
  - For a pipeline choose **With a client id and secret** (`"oauth": { "grant": "client-credentials", "clientId": "ci", "clientSecret": "{{mcpSecret}}", "issuer": "https://login.example.com" }`): no browser is needed.
  - On the command line: `testpion mcp --server "My server" --sign-in` prints the address to open and keeps the sign-in (in the vault) for later commands; `--sign-out` forgets it. Runs and AI agents use the saved sign-in and never open a browser: without one the call fails and says how to sign in.
- **Exports** never carry a server's header or `env` values: each becomes a `{{variable}}` such as `{{PETSTORE_MCP_AUTHORIZATION}}` (names that never hold a secret, like `Content-Type` or `NODE_ENV`, are kept), and the export lists them. See [Privacy: exports](/security/privacy#exports).
- On Windows, use `npx.cmd` or the full path to `node.exe` for stdio servers.
- Anything the server writes to stderr is captured in the trace, which helps diagnose startup failures.
- From the terminal, `testpion mcp -- node server.js` lists a server's tools, resources and prompts; `testpion mcp --server "My server" -w . --call get_forecast --args '{"city":"Paris"}'` calls a tool of a server saved in the workspace (`--json` for scripts and CI: the result is in the envelope's `.data`). AI agents do the same through the `mcp_server_tools` and `mcp_call_tool` tools of the workspace's MCP server.

## Find a server in the MCP Registry {#registry}

The [MCP Registry](https://registry.modelcontextprotocol.io) lists public MCP servers. **Find in the MCP Registry…** (in the settings of a new server, or in the commands, <kbd>Ctrl</kbd>+<kbd>K</kbd>) searches it by a part of the name. Each hit shows how the server is reached or started: a URL, an npm or Python package, a container image, a NuGet package. **Use this** fills in a new server; nothing is saved or started until you do it.

- A key or a value the server needs becomes a `{{variable}}`: set it in your environment, as a secret when it is one.
- Anyone can publish in the registry. Read what a server is before you connect; a program shows its command line first and asks, as always.
- Only the text you type is sent. `TESTPION_MCP_REGISTRY` names another registry with the same API, such as your company's.

In a terminal: `testpion mcp --search github` (`--json` for scripts and agents).

## Which MCP revision is spoken {#revision}

MCP has revisions, named by date. The 2025 revisions start a connection with a handshake (`initialize`); **2026-07-28** has no handshake and no session: the client asks the server what it speaks (`server/discover`) and every request stands alone.

- Over **Streamable HTTP** TestPion asks first. A server that offers 2026-07-28 is spoken to in that revision; any other server answers that it does not know the question, and gets the 2025 handshake. The **Protocol trace** shows which happened, and **Server info** says *The server speaks MCP 2026-07-28* (or the 2025 revision).
- A **local program** (stdio) and an **SSE** endpoint are not asked first: a server that exits on a request it does not know would never start. For one that speaks 2026-07-28, open the server's **Settings** tab and set **MCP revision** to **Ask the server first**.
- **2025 only** in the same field skips the question for a server that fails on it. In `mcp-servers.json` the field is `"protocol": "auto"` or `"legacy"`; on the command line, `testpion mcp --url … --protocol legacy`.
- The 2026-07-28 revision has no ping: **Ping** asks for the tool list there, and the check of a server does not expect one.

TestPion's own server for agents (`testpion mcp-server`) and its [mock servers](/mcp/mocking) speak both: a client that asks first is answered in 2026-07-28, and one that starts with the handshake gets the 2025 revision it asks for. So a mock is also a way to try your own client against a server of either revision.

<figure class="aps-screenshot">
  <img src="/images/mcp-delete-undo.jpg" alt="The Petstore MCP server deleted from the Collections sidebar: the message Deleted the MCP server Petstore MCP, Recently deleted keeps it for 30 days, with Undo" width="1440" height="900" loading="lazy">
</figure>

:::
