---
title: "Collections"
description: "Organise requests in collections and folders with variables, inherited auth, scripts, import/export and versioning."
---

::: v-pre

# Collections

Collections hold folders and requests of every kind (REST, SOAP, GraphQL, gRPC, WebSocket / Socket.IO / MQTT / Kafka), plus collection-level variables, auth (inherited by requests set to *Inherit*), and pre-request and test scripts.

Every saved request belongs to a collection, whatever its kind. A collection's gRPC calls and WebSocket / Socket.IO / MQTT / Kafka connections are kept in the workspace library (`library/grpc.json`, `library/websocket.json`, each item with the `collectionId` of its collection) and placed in the collection like its other requests: `folderId` is the collection folder it sits in (none: the top level) and `after` the request, folder or call it follows there. **Any kind of request goes in any folder**: a folder can hold a REST request, a GraphQL query, a gRPC call and a WebSocket connection side by side, and a folder's **New request ▸** offers every kind into it. Drag a gRPC call or connection onto a folder to move it there, or onto a request to put it just before that request; its menu's **Move to collection ▸** lists every collection with its top level and its folders, for the keyboard. **A folder's gRPC calls and connections follow the folder**: deleting it deletes them with it (Undo brings the folder and them back), moving it to another collection moves them, and **Duplicate** copies them into the copy. An exported collection file keeps each call's folder, and importing it into another workspace puts each call back into that folder. A collection run, a monitor and CI run its gRPC calls and connections after its REST and GraphQL requests, in the order the tree shows them, and running a folder runs the calls inside it too. Saving a new one asks for its collection and folder, in the same **Save** dialog as a REST request (with **New** for a new collection); the app's `lib.save` refuses one without a collection. Deleting a collection moves its gRPC calls and connections to **Recently deleted** with it (hidden until it is restored); emptying the trash, or 30 days later, deletes them for good. Unsaved tabs still send and connect without saving.

An **MCP server** belongs to a collection in the same way: **New request ▸ New MCP server** on a collection or a folder adds one there, and its row can be dragged to another folder or moved with **Move to collection ▸**. Servers are kept in `mcp-servers.json`; the place is `collectionId`, `folderId` and `after` in the entry. One that names no collection (from an older version, or added by hand) goes into the collection **MCP servers** when the app opens the workspace. Deleting a folder or a collection takes its servers with it, and Undo or **Recently deleted** brings them back. A collection run does not call MCP servers; a collection file exported on its own does not hold them (**Export with everything it uses…** does).

Older versions kept the folder of a gRPC call or connection as a name of its own, apart from the collection's folders. Opening such a workspace puts each one into the collection folder of that name (made when the collection has none; a path such as `Payments/Refunds` makes both), once, and keeps the old name for an older app. A folder it makes gets its id from the collection and the path, so two people who open the same workspace make the same folder and git has nothing to merge. The command line and agents need no such step: a run finds a call's folder by its name until the app has placed it; scripts call `placeCollectionCalls(store)` from `@testpion/core`.

Workspaces from older versions could hold gRPC calls and connections outside a collection. Opening such a workspace moves them in once: grouped by their folder, into a collection named after the folder (an existing collection with exactly that name, or a new one), and those without a folder into **gRPC calls** or **Connections**. Settings ▸ About lists it under the migrations applied on open; scripts call `adoptLooseRequests(store)` from `@testpion/core`.

Each collection is a versioned JSON file under `collections/` in the workspace, and its `version` increments on every save. Commit it to git for review and history.

## Overview

A collection's **Overview** tab shows it at a glance: how many requests and folders it has, how many have checks (assertions or a test script), how many REST requests are documented, and how many are failing now (their latest response failed its checks, or, without checks, had an error status). *By method* counts the requests per HTTP method. *Request health* lists the requests sent from the app with their latest status, median response time (of the latest 50), how many of their responses failed and when they were last sent: failing requests first, then the slowest, each with its latest results as a strip. The chips above it switch to the requests **Not sent yet** or **Without checks**, with their counts (long lists show 100 at a time, **Show all** the rest). When nothing has been sent yet, it says so once and offers **Run the collection**. Click a request to open it. *Where the time went* adds up the DNS lookup, TCP connect, TLS handshake, server wait and download of the responses sent from the app (also the `collection_timing` MCP tool).

*Recent runs* shows the pass / fail of the collection's latest runs (Collection Runner and `run-collection`) with a link to the last one. *Variable flow* shows how requests chain: each variable a script sets (`tp.environment.set`, `tp.collectionVariables.set` …), which request or collection / folder script sets it and how many requests use it (`{{name}}` or a script `get`), in run order. It flags variables *used before they are set* (a request uses one before any earlier script sets it and no environment defines it), *never set* and *set, never used*. The `variable_flow` MCP tool returns the same.

For scripts and agents: `testpion requests "My API" --health --json` in the CLI and the `collection_health` MCP tool return the same numbers.

## Favorites

To keep frequently used endpoints close at hand, choose **Add to favorites** from a REST or GraphQL request's **⋯** menu (or right-click). The request gets a star in the tree and appears in the **Favorites** section at the top of the explorer, with its collection's name; click it to open it, or use its menu to remove it. Favorites are stored with the request in the collection JSON.

To open or fold a whole collection, folder or section at once, use **Expand all** / **Collapse all** in its **⋯** menu (or <kbd>*</kbd> on the focused row): every container has them, from a collection and its protocol groups to the folders of MCP servers, API definitions and datasets, and the explorer's **Collapse all** button folds everything. Which ones are open is kept per workspace.

## Request menu

Right-click a request in the tree, or click its **⋯** button:

| Item | What it does |
|---|---|
| **Open** / **Open in new tab** | Open the request (in its tab, or a tab of its own). |
| **Copy link** | Its `testpion://open` link (paste it in a chat or a ticket: it opens the request in the app). |
| **Copy as ▸** | **Copy URL** (with `{{variables}}` resolved from the active environment), **cURL (bash)**, **cURL (cmd)**, **PowerShell**, **fetch**: a runnable command or code, like the browser's *Copy as …*, with variables resolved and inherited auth applied (`fetch` code also runs in Node.js 18+); **More code snippets…** opens the code generator (Python requests and httpx, Go, Java, Kotlin, C#, Dart, HTTPie and more). |
| **Monitor on a schedule…** | A monitor that runs this request on a schedule. |
| **Save as test…** | The request as a test file in **Tests**, to run with the test runner and in CI (also `testpion test from-request "Collection/Folder/Request"`). |
| **Git ▸ History in git…** | The request's versions in git, who changed what, and Restore this version (when the workspace is in git); **Stage changes** and **Discard changes…** act on this request only. |
| **Rename**, **Duplicate**, **Add to favorites** | Manage the request. |
| **Move to…** | Move it to another folder, or to a folder of another collection. Open tabs follow it. You can also drag it: onto a request to place it before that one, onto a folder to put it inside, or onto a collection's name for its top level. |
| **Delete…** | Delete the request at once (also <kbd>Delete</kbd> on a focused row). The message that follows has **Undo** for 8 seconds, and <kbd>Ctrl</kbd>+<kbd>Z</kbd> outside a text field does the same: the request comes back with its id, in its place ([Deleting and Undo](/getting-started/finding-your-way#deleting-and-undo)). |

Copied commands include the request's real header and token values, so they run as they are, like Postman's *Copy as cURL*. When they do, the confirmation message says so.

Folders and collections have their own **Headers** and **Settings** tabs (timeout, retries, redirects, TLS, URL encoding, cookies): the requests inside inherit them, and a folder has a description too. Request, folder and collection settings are the same form.

Folders have their own menu (**New HTTP request**, **New folder**, **Expand all** / **Collapse all**, **Run folder**, **Copy link**, **Monitor on a schedule…**, **Run in CI…**, **Create test file from folder…**, **Generate integration flow with AI…**, **Edit folder (scripts, variables, auth)**, **Rename**, **Duplicate**, **Move to…**, **Delete…**), and so do collections: **New HTTP request** and **New request ▸** (GraphQL, SOAP, gRPC, WebSocket & MQTT), **New folder**, **Expand all** / **Collapse all**, **Run collection**, **Copy link**, **Export ▸** (the export dialog, or **For Postman (pm.\*)…**: the scripts rewritten with Postman's `pm.*`), **Monitor on a schedule…**, **Run in CI…**, **Create test file from collection…**, **Generate integration flow with AI…**, **Settings, runner & docs**, **Convert scripts to tp.\***, **History in git…**, **Rename**, **Duplicate** and **Delete…** (also <kbd>Delete</kbd> on the focused row). Every menu of every tree and list lists its items in the same order: create · open · tree · run · share · tools · git · edit · danger ([Menus](/getting-started/finding-your-way#menus)).

A saved gRPC call or connection has the same groups: **Open**, **Open in new tab**, **Copy link**, **Copy as grpcurl** (or **Copy URL**), **Save as test…**, **Rename**, **Duplicate**, **Move to collection ▸** and **Delete…**; drag it onto another collection to move it there. Its folder has **Expand all** / **Collapse all**, **Rename folder** and **Delete folder…** (its calls move to the top level, with **Undo**).

## Pick several requests

**Ctrl+click** (**⌘+click** on a Mac) requests in the tree to pick them; **Shift+click** picks every request between the last one and this one. From the keyboard: **Ctrl+Space** (**⌘+Space**) on a focused request picks or drops it, **Shift+Space** picks the range. A bar above the tree then says how many are picked and offers **Run** (one run of just those, in the order the tree shows them, in the active environment), **Move to…** (a folder of the same collection, or its top level), **Export…** (one bundle file with just those requests, and what they use if you choose), **Delete** (one **Undo** brings them all back) and **×** (or **Esc**) to let go. Picking in another collection starts over there; a plain click still opens a request.

## Tidy up

**Tools ▸ Tidy up…** in a collection's header finds what piles up in big or imported collections:

- **Duplicate requests**: the same method, URL and body (query parameter order and spacing don't matter).
- **Hosts typed into URLs**: `http://localhost:5002/…` instead of `{{bannerManagementBaseUrl}}/…`. **Use a variable…** opens **Replace** with the host filled in.
- **Empty folders**, and **unused variables** (collection variables no request or script reads).
- **The same Authorization header on many requests** (common in Postman imports): **Set it as the collection auth** makes it the collection's auth once (a bearer token, or the header as it is) and those requests inherit it.

Tick the fixes to make (remove the copies of duplicates, keeping the first; remove empty folders; remove unused variables) and **Remove what is ticked**; **Undo** in the message puts the collection back. From the terminal, `testpion tidy "Master Collections"` lists them and `--remove-duplicates`, `--remove-empty-folders`, `--remove-unused-variables` and `--use-collection-auth` fix them; agents use `collection_tidy`.

## Find and replace

**Tools ▸ Find and replace…** in a collection's header changes text across its requests at once: a host that moved, a header that was renamed, a value that should become a `{{variable}}`.

1. Type what to **Find** and what to **Replace with**. Every change appears below as you type: the request, where (the URL, a header, a parameter, the body, an auth field, a script or the name), and the text before and after.
2. Narrow it with **Match case**, **Regular expression** (`$1` … for groups) and the **Look in** chips.
3. **Replace** saves the changes; **Undo** in the message puts the collection back.

From the terminal, `testpion replace "Master Collections" "http://localhost:5002" "{{bannerManagementBaseUrl}}" --in url` shows the changes and `--apply` saves them; agents use `replace_in_collection`.

## Import

**Import** accepts:

- OpenAPI 3.0, 3.1 and 3.2 / Swagger 2 (JSON or YAML). Tags become folders (one with a `parent`, in its parent's folder), parameters and example bodies are generated (Swagger 2 `formData` parameters become a form body), security schemes map to auth, and each documented response becomes a saved [example](#examples) (so the collection can be [mocked](/api-testing/mock-servers) right away). The document is kept in the workspace's `specs/` folder and every request gets a [**Matches OpenAPI contract**](../test-runner/assertions.md#openapi-contract-testing) check, so running the collection tests the API against its own contract (`testpion import --no-contract-checks` leaves the checks out). A document whose name `specs/` already holds with different content is **kept beside it** (`specs/petstore-2.openapi.yaml`), never written over: the message says *Saved as …* with **Replace instead**, which puts the new document in the old one's place (the old one goes to [Recently deleted](/getting-started/workspaces#recently-deleted)); `testpion import --replace-spec` replaces at once. The same document imported again is not copied. AsyncAPI documents are kept the same way. A `$ref` to another file or a link is not fetched: what it stood for is left out and listed under *Check after import* (bundle the document into one file to import it whole). See [OpenAPI 3.2](#openapi-3-2) for what is new there.
- Postman v2.1 collections (including scripts, request descriptions and saved responses, which become [examples](#examples)), environments and globals (the workspace's globals), the older v1 format, and the v3 / Native Git folders; a ZIP of an account's data export. See [Migrate to TestPion](/migrate/) for one guide per tool.
- Insomnia exports (the v4 JSON export and v5 YAML files). Environments come over too: the base environment is merged into each sub-environment. From a v4 export, gRPC requests (with their `.proto` files) and WebSocket requests come over as the collection's gRPC calls and connections.
- Bruno collections: the collection folder itself (**Choose folder…**, the folder with `bruno.json` and the `.bru` files you keep in git), a single `.bru` request file, or a JSON export (*Export collection*). See [Bruno](#bruno) below.
- Hoppscotch collections and environments (JSON), Thunder Client, Yaak, HTTPie and Apidog exports. A link to a public GitHub or GitLab repository or folder imports its files. Importing the same source again updates the collection it made (replace / new / skip per item).
- SoapUI projects, WireMock stubs and Mockoon mocks. See [SoapUI, WireMock and Mockoon](#soapui-wiremock-mockoon) below.
- An OpenAPI description over several files (`$ref: './schemas/order.yaml'`): import its folder, or in the command line the main file. It is kept as one file in `specs/`. Links are not fetched, and nothing above the folder is read.
- WSDL 1.1 and 2.0 documents of SOAP services (a file, or a `?wsdl` link). See [SOAP](#soap-wsdl) below.
- AsyncAPI 2 and 3 documents of event-driven APIs (Kafka, MQTT, WebSocket, Socket.IO). See [AsyncAPI](#asyncapi) below.
- `.http` / `.rest` files of VS Code's REST Client and the JetBrains HTTP Client. See [.http files](#http-files) below.
- HAR files: a request per entry, with its status as a check and its response as an example. Tokens, API keys and cookies in the recording are replaced by `{{variables}}` and listed as values to enter (they are not written into the collection); an entry that is not an http(s) request is left out and counted.
- GraphQL schema files (SDL, `.graphql` / `.gql`, or an introspection result as JSON; **Choose file…** offers them): a folder per operation type with a GraphQL request for `{{graphqlUrl}}` for every root field, built from the schema; the schema is kept in `specs/graphql/`.
- TestPion collections and workspace exports.
- A single request copied as cURL (bash or cmd), fetch or PowerShell. It is saved to the **Imported** collection, named after its method and path. Secrets in it (tokens, API keys, cookies, passwords) are replaced by `{{variables}}`, and a message lists the ones to add as secret environment variables. To just try the request without saving it, paste it into the HTTP editor instead (see [paste a request](/api-testing/rest#paste-a-request-from-the-browser)).

From Insomnia, Bruno and Hoppscotch, TestPion takes folders, requests, bodies, headers, parameters, auth and variables. `{{ _.name }}`, `{{ _['a-b'] }}` and `<<name>>` become `{{name}}`. Insomnia's pre-request and after-response scripts run (v4 and v5 files, request and folder scripts): its `insomnia.*` script API follows Postman's, so `insomnia.test`, `insomnia.expect`, `insomnia.environment` and `insomnia.response` become their `tp.*` twins, and a plain JavaScript script stays as it is. Insomnia template tags become dynamic variables, pre-request lines or chained variables (`{% response %}`). Bruno scripts and tests run, written with `tp.*` (`req`, `res` and `test` as in Bruno). An auth scheme TestPion doesn't have becomes **No auth** with a disabled `X-Imported-Auth-…` header, never the folder's auth. What each importer maps and what becomes a note: [Import fidelity](/getting-started/import-fidelity). Hoppscotch's `pw.*` / `hopp.*`, Thunder Client's `tc.*` and Bruno's `req` / `res` scripts are converted to `tp.*` too. An imported environment never replaces one you already have: a name that's taken gets *(imported)* added.

**Check after import.** Whatever did not map one to one is listed after every import, naming the request or folder: an auth scheme TestPion doesn't have, a template tag left as text, a script call TestPion lacks, a secret value to enter again. The message says *Check after import (N notes)* with the first ones (*and N more*); `testpion import` prints up to 20 and `--json` lists them all in `notes`, as does the MCP tool `import_definition`. What each importer maps: [Import fidelity](/getting-started/import-fidelity).

If a Postman collection's scripts use something TestPion's script sandbox doesn't have (a `tp.require` package the workspace doesn't have yet, or a `require()` of a module the sandbox doesn't have: it has ajv, atob, btoa, chai, cheerio, crypto-js, csv-parse, lodash, moment, tv4, uuid and xml2js), the import says which requests and what to use instead (`scriptWarnings` in `testpion import --json` and the MCP tool).

A Postman import keeps collection-level and request scripts, path variables, OAuth 2.0 settings, GraphQL bodies (as GraphQL requests), descriptions and saved responses.

**Scripts come over as `tp.*`.** Postman's `pm.*` (and Insomnia's `insomnia.*`) in collection, folder and request scripts is rewritten to TestPion's `tp.*`; text in strings and comments is left alone. The import says how many scripts were converted, and lists any it left as they were (a script that declares its own `pm` variable, for example): those still run, because `pm.*` works as an alias of `tp.*`. For a collection you also keep using in Postman, tick **Keep pm.\* in scripts (for collections you also use in Postman)** in the Import dialog (`testpion import --keep-pm`, `keep_pm: true` for the MCP tool `import_definition`). Exporting to Postman turns `tp.*` back into `pm.*`, so a round trip gives the original scripts.

### SoapUI, WireMock and Mockoon {#soapui-wiremock-mockoon}

**SoapUI and ReadyAPI** (the project's `.xml` file; a composite project is not read): a folder for each interface with its SOAP and REST requests, and a folder for each test suite and test case with its request steps in order. Properties become variables (`${#Project#user}` is `{{user}}`; when two have the same name, the second is called after its owner), the address of each interface is one variable, and request headers and basic sign-in come along. Assertions become checks: status codes, contains, response time, SOAP response, SOAP fault, XPath, JSONPath. Groovy scripts, property transfers, delays, data sources, schema compliance and mock services do not; the report names each.

**WireMock** (the folder with `mappings/` and `__files/`, one stub, or an export of them) and **Mockoon** (the environment's `.json` file): each method and path is a request and each answer a saved example of it, so a [mock server](/api-testing/mock-servers) started from the collection answers as they did, choosing by path, query and body. Mockoon's CRUD routes need **Stateful** (`--stateful`). Templates in an answer stay as text; delays, faults, scenarios, and rules on headers are listed in the report.

### SOAP (WSDL)

A WSDL 1.1 or 2.0 document becomes a collection of SOAP requests, one folder per SOAP port or endpoint (SOAP 1.1 and SOAP 1.2 are both kept; WSDL 2.0 endpoints are SOAP 1.2 unless the binding says `wsoap:version="1.1"`, operations inherited through `extends` are included, and HTTP bindings are skipped; with a single port there is no folder level). Each operation is a `POST` to `{{baseUrl}}` (the service address, set as a collection variable) with:

- the right headers: `Content-Type: text/xml` and `SOAPAction` for SOAP 1.1, `Content-Type: application/soap+xml; action=…` for SOAP 1.2;
- a sample envelope built from the XML Schema in the WSDL's `<types>`: every element of the input message with a placeholder value (`?` for text, `0` for numbers, `false`, the first value of an enumeration, dates), including the fields of base types (`extension`), with document/literal and RPC styles;
- a status 200 check (a SOAP Fault comes back as 500 in SOAP 1.1);
- two examples, the answer the WSDL describes and a fault, so the collection can be [mocked](/api-testing/mock-servers#soap-services) straight away.

Replace the placeholders and send. The response is XML: `xml2Json(tp.response.text())` turns it into an object for tests. Schemas and WSDLs it imports (`xsd:import`, `xsd:include`, `wsdl:import`, like the `?xsd=xsd0` and `?wsdl=wsdl0` documents of JAX-WS and WCF services) are fetched from the same site for a link, or read from next to the file for a file.

To try it, run the [demo servers](/getting-started/installation#try-it-with-the-demo-servers) and import the link `http://127.0.0.1:4010/soap/patients?wsdl` (`GetPatient` with id `1` or `2`, `RegisterPatient`).

### Tests for other tools {#test-code}

**Export ▸ k6 load test**, **Playwright API tests** and **pytest tests** write every HTTP and GraphQL request of a collection as a test file of that tool (`testpion export "Web shop" --format k6 --out shop.k6.js`, or `playwright`, `pytest`). The **Code** panel of a request writes one request the same way.

- **Variables** stay variables. The file holds the collection's values, and an environment variable with `TP_` before the name changes one: `TP_baseUrl=https://staging.example.com`.
- **Secrets are never written.** A secret variable, a password or a key typed into a request has to be given as an environment variable (the export names them), and a test that misses one says which.
- **Checks** go along when the other tool can say the same: status, response time, a value is there or equals a text, a number or true/false, the answer contains a text, a header. A request without checks gets one: it succeeds.
- **Not in the file:** scripts (`tp.*`), other checks, and sign-ins other than bearer, basic and API key. Each is a comment at its request and is listed after the export. A value that a script takes from one answer for the next request is therefore missing: give it, or write that step.

### .http files

A `.http` or `.rest` file becomes a collection named after the file, one request per `###` block:

- `@name = value` lines become collection variables, and `{{name}}` works as everywhere in TestPion.
- `### Title` or `# @name login` names a request; query lines that continue the URL on the next lines are joined.
- `Authorization: Basic user password` becomes basic auth and `Authorization: Bearer …` bearer auth; other headers stay as they are.
- GraphQL requests become GraphQL requests with their variables: `GRAPHQL <url>` of the JetBrains client, and `X-REQUEST-TYPE: GraphQL` of the REST Client.
- `WEBSOCKET <url>` becomes a WebSocket connection, and the messages between `===` lines its saved messages. `GRPC <host>/<service>/<method>` becomes a gRPC call (`grpcs://` turns on TLS): choose its `.proto` file, or read the methods from the server.
- A `multipart/form-data` body becomes form fields, with `< ./photo.png` as a file. Check the path after importing.
- Form bodies become form fields, JSON and XML bodies stay as written, and `< ./file.json` is a body from a file (check the path after importing).
- REST Client chaining works: a named request that another one reads (`{{login.response.body.$.access_token}}`, `{{login.response.headers.X-Token}}`) keeps its response for it, so the token flows to the next request when the collection runs.
- Comments above a request keep their meaning: `# @no-redirect`, `# @no-cookie-jar`, `# @no-auto-encoding` and `# @timeout 5` (also `500 ms`, `2 m`) become the request's settings, and `# @prompt code One-time code` asks for the value when you send ([a request that asks](/api-testing/environments)). A comment that changes the request in another way is listed.
- Built-in variables get TestPion's names: `{{$random.uuid}}` is `{{$guid}}`, `{{$randomInt 1 10}}` is `{{$randomInt(1,9)}}` (those tools leave out the last number), `{{$datetime iso8601}}` is `{{$isoTimestamp}}`. One TestPion does not have stays as text and is listed.
- JetBrains response handlers (`> {% … %}`) become the request's test script and pre-request scripts (`< {% … %}`) its pre-request script. They run as written: `client.test`, `client.assert`, `client.global.set`, `response.body`, `response.status` and `request.variables.set` map to `tp.*`. A handler kept in a separate `.js` file isn't imported, and the import says so.

The environments of these files come over too. Import the folder, or `http-client.env.json` and `http-client.private.env.json` together: each environment in them becomes one of TestPion, with the values under `$shared` in each. A value of the private file (or of Visual Studio's `http-client.env.json.user`) wins over the same name in the public one and becomes a secret variable, as does a key that looks like a secret, so it never ends up in a workspace file. Values that the file only points to (a key vault, user secrets) are listed for you to enter; `Security` blocks are not imported.

**Export ▸ .http file** writes a collection back as one file for those tools: folders become the request titles, collection variables `@name = value` lines, and bearer, basic and header API key auth (inherited from a folder or the collection too) an `Authorization` or key header. GraphQL requests, multipart bodies, WebSocket connections and gRPC calls are written too. The two tools differ there, and the message after the export says what to know: GraphQL is written as the REST Client reads it (write `GRAPHQL` in place of `POST` for JetBrains), and only JetBrains runs WebSocket and gRPC. Scripts and Socket.IO, MQTT and Kafka connections are left out, and a message lists them. Redirect, cookie, encoding and timeout settings are written as the comments above, and `{{?Label}}` as `# @prompt`.

### AsyncAPI

An AsyncAPI document becomes a collection of [realtime connections](/api-testing/websocket), one per channel, in folders by the operations' first tag:

- **Servers** become an environment named after the API, such as *Clinic events servers*, with a variable per server (`{{productionUrl}}` = `kafkas://broker.example.com:9093`). The connections use the channel's server, or the first one.
- **Kafka:** the channel's address is the topic to produce to, with the first message's example payload, its key (from the Kafka binding) and its headers. When the application sends on the channel, the topic is also read on connect.
- **MQTT:** the topic to publish to, with the channel's QoS; when the application sends on it, the topic filter is subscribed on connect (`{parameters}` become `+`).
- **WebSocket:** the channel's address is a path on the server; **Socket.IO:** it is the event.
- Every message a channel carries is kept as a saved message to send again, built from its first example or its schema. `{parameters}` in addresses become `{{variables}}`.

Who sends what follows the document: in AsyncAPI 2, `publish` is what the application receives (TestPion sends it) and `subscribe` what it sends (TestPion reads it); in AsyncAPI 3, `action: send` and `receive` say the same. Channels on other protocols (AMQP, NATS …) are listed in the collection's description as not imported.

The document is kept in `specs/asyncapi/` and listed under **API definitions** (marked ASYNC): its **Preview** shows the servers and each channel, whether the API publishes or consumes there, and its messages with payloads and examples, with **Generate tests**. It is also used by the [`asyncapi` check](/api-testing/websocket#check-messages-against-an-asyncapi-document) and for `testpion tests-from-spec`, which writes a realtime test per channel.

**Export ▸ AsyncAPI 3.0** goes the other way: a collection's connections become an AsyncAPI document, with a server per broker or server URL (a URL kept in a `{{variable}}` becomes a server variable), a channel per topic, event or path, the saved messages as examples with a schema inferred from them, and what each connection sends or reads as operations. From the terminal: `testpion export "Clinic events" -f asyncapi -o events.asyncapi.yaml`.

### Bruno

A Bruno collection comes over with its folders (in Bruno's order), requests, query and path parameters, bodies, auth, headers (disabled ones stay disabled; collection and folder headers are added to their requests), collection variables, docs and the environments in `environments/`. Secret variables arrive empty: set them again as secrets (the import lists them as *values needed*). The collection's `.env` is read too: `{{process.env.X}}` becomes `{{X}}`, a secret variable of a *Bruno .env* environment and of each imported one, with its value in the secret store.

Bruno scripts **run**: their `bru.*` calls are written with TestPion's `tp.*` (`bru.setVar()` → `tp.collectionVariables.set()`, `bru.getEnvVar()` → `tp.environment.get()` …), and `req.setHeader()`, `res.getBody()`, `res('path')`, `test()` and `expect()` work as in Bruno. A `bru.*` call TestPion doesn't have gets a `// TODO(import)` line and a note. Collection and folder scripts become collection and folder scripts. The no-code parts are converted too:

- **Assertions** (`res.status: eq 200`, `res.body.id: isNumber`, `res.headers['content-type']: contains json` …) become tests with the same names; a plain status check becomes a status check.
- **vars:post-response** (`token: res.body.token`) sets the variable from the response for the requests after it, and **vars:pre-request** sets request variables.

From the terminal, give the folder: `testpion import ./my-bruno-collection -w my-workspace`.

The other way works too: **Export ▸ Bruno collection folder…** (or `testpion export "My API" --format bruno --out ./bruno/my-api`) writes the collection as a Bruno folder, with the workspace's environments (secret variables by name only). Status and JSONPath `equals` / `exists` checks become Bruno assertions; scripts that came from Bruno go back with Bruno's `bru.*`, and TestPion (`tp.*`) scripts are marked, since Bruno runs its own script API.

**Import…** in the workspace menu (top bar) accepts the same files. A TestPion workspace export opens as a new workspace, and anything else (a Postman, Insomnia, Bruno or Hoppscotch file, OpenAPI, HAR) is added to the open workspace.

**From a link:** paste a URL in the Import dialog's link box and press **Preview link**: an OpenAPI URL (`https://petstore3.swagger.io/api/v3/openapi.json`), an [API documentation page](#docs-page), a file on GitHub, GitLab or Bitbucket (the file page is fine, TestPion downloads the raw file), or a Postman collection's API link. Links must be public http(s) URLs of at most 20 MB; for a private file, download it and import the file.

The CLI can import too, from a file or a link: `testpion import openapi.yaml -w my-workspace`, `testpion import https://petstore3.swagger.io/api/v3/openapi.json -w my-workspace`.

### From an API documentation page {#docs-page}

Many frameworks (ASP.NET Core, FastAPI, Express, Hono, NestJS, Spring …) show their API on a page made with **Swagger UI**, **[Scalar](https://scalar.com)**, **Redoc**, **RapiDoc** or **Stoplight Elements**. Paste the address of that page, such as `https://api.example.com/scalar` or `https://api.example.com/swagger-ui/index.html`: TestPion finds the OpenAPI definition behind it and makes the collection from it, with folders, example bodies, auth and contract checks, as for an OpenAPI URL. You do not need to look for the definition's own address.

- **A page with several APIs** brings each of them as a collection of its own. The preview lists them before anything is written. To take only one, give the address that names it: `?api=…` for Scalar (choose the API in the page and copy its address), `?urls.primaryName=…` for Swagger UI.
- **It works in** the Import dialog, a link dropped on the window, `testpion import https://api.example.com/scalar -w my-workspace`, and the MCP tools `import_preview` and `import_definition`. Commands that read one definition, such as `testpion openapi-diff` and `testpion openapi-lint`, take the page's address too.
- **Importing the page again** updates the collection it made.
- The page is read as text: its scripts are not run, and tokens it is set up with are not taken over. A page on the internet cannot make TestPion read an address on your own network.
- If the page builds the address in its own program, TestPion says that it cannot tell where the definition is: in Scalar, choose **Download OpenAPI Document** and import that file; in Swagger UI, use the link under the title.

To try it, run the [demo servers](/getting-started/installation#try-it-with-the-demo-servers) and import the link `http://127.0.0.1:4010/scalar`.

## Export

**Export** in a collection's toolbar offers these formats (and **.http file**, described [above](#http-files)):

- **TestPion collection (.json)**: the collection file as it is stored in the workspace.
- **OpenAPI 3.1 (.yaml)** (3.2 when a request uses `QUERY` or a method of its own, which 3.1 cannot describe): a description of the collection's HTTP requests for API documentation tools, code generators or a spec review: paths and methods (`{{id}}` and `:id` segments become path parameters), query and header parameters, request bodies with an example and an inferred schema, saved examples as documented responses, folders as tags and the auth in use as security schemes. Parameter values that hold `{{variables}}` are left out. GraphQL requests are not included. From the terminal: `testpion export "My API" --format openapi -o openapi.yaml`.
- **Postman collection v2.1**: for Postman, Newman or any tool that reads Postman collections. It includes folders, requests, params and path variables, headers, bodies (raw, form, multipart, file, GraphQL), auth (bearer, basic, API key, OAuth 1.0, OAuth 2.0, AWS Signature, Digest), collection and request scripts, collection variables, descriptions, saved examples and the *follow redirects* / *TLS verification* settings.

Postman has no place for some TestPion features. When they are left out, a message lists them:

- Assertions: a `status` check becomes a `tp.test(...)` in the request's test script, and other assertion types are skipped.
- JWT auth and the per-request Cookies table (its cookies are sent as a `Cookie` header instead).

Importing an exported file back into TestPion gives the same collection, and the round trip is tested. A collection exported in **TestPion's format** also carries its gRPC calls and WebSocket / Socket.IO / MQTT connections (`savedItems`); importing the file puts them back in the imported collection (an id the workspace already uses gets a new one, so nothing is replaced). Postman's format has no place for them, so a Postman export says how many it left out. **Environments → Export** writes an environment in Postman's environment format. Secret variables are exported with an empty value and type `secret`, because their values stay in your OS credential store.

From the CLI:

```bash
testpion export "Veterinary API" -o vet.postman_collection.json          # Postman v2.1 (default)
testpion export "Veterinary API" -f testpion -o vet.collection.json
testpion export-environment Staging -o staging.postman_environment.json
```

### Export with everything it uses

The collection's **Export ▸ Export with everything it uses…** writes a TestPion **bundle**: the collection plus the environments, API definitions, datasets, MCP servers and mocks, protos, script packages, saved calls, monitors and test and flow files it needs, with a preview before the file is saved and a preview, conflict choices and Undo when it is imported. See [Export and import](/getting-started/export-import).

### Export the whole workspace

**Export** ▸ *The whole workspace* (also in the workspace switcher and the app menu) writes one [bundle](/getting-started/export-import), `<workspace name>.testpion.zip` (a small workspace of text only is `<workspace name>.testpion.json`), that **Import** opens as a new workspace on another computer, or merges into an open one with a preview, conflict choices and Undo:

- **What it holds:** every collection, environment, test file, saved item (gRPC calls, connections, prompts …), MCP server, provider and script package, and the files of `specs/`, `datasets/`, `mocks/` and `protos/`; they come back byte for byte. The workspace's own variables (the Globals) are not part of a bundle: the export says so when there are any.
- **What it leaves out:** run results, history, traces and Recently deleted; and a dataset over 10 MB, which travels by reference (the file is not in the bundle). A dataset left out is named in the message (and in `notes` with `--json`), never dropped silently: copy it by hand.
- **Secrets:** an export never holds a secret value. Secret variables are exported empty, and so is a variable that has a secret name or value but isn't marked secret (it is marked secret in the export). A typed-in secret becomes a `{{variable}}`: an auth token or password, a header with a secret name or a secret-shaped value, an MCP server's header or `env` value (every one, except names that never hold a secret such as `Content-Type` or `NODE_ENV`), a password in a connection string (`postgres://app:{{dbPassword}}@db/clinic`), a provider key. Request bodies are not changed. The message after export lists each replacement; on import, the message lists the **values needed**. Set them as secret variables of an environment. See [Privacy: exports](/security/privacy#exports).

```bash
testpion workspace export "Veterinary API"                 # writes "Veterinary API.testpion.zip"
testpion workspace export "Veterinary API" -o vet.testpion.zip --json   # { path, format, size, counts, collections, environments, tests, files, replaced: [{ kind, item, field, variable }], notes, lines }
```

It is the same file `testpion export --all` writes. Exports of earlier versions (`.testpion.json` of 0.53 and before, `.apsworkspace.json`) still import, as a bundle or as a new workspace; `testpion workspace export --legacy` still writes the older file for a TestPion that cannot read bundles (it is removed in a later release).

<figure class="aps-screenshot">
  <img src="/images/export-workspace-toast.jpg" alt="The message after exporting the Veterinary API workspace: where the file went, what it includes, and the two secrets replaced by variables, an environment client secret and the Petstore MCP server Authorization header" width="1440" height="900" loading="lazy">
</figure>

## OpenAPI 3.2

A definition that says `openapi: 3.2.0` is read everywhere a 3.1 one is: import, the docs and the **Design** tab, contract checks, [`openapi-lint`](/cli/reference#openapi-lint), `openapi-diff`, coverage, fuzzing and generated tests. What is new in it:

- **`query`**: an operation with the `QUERY` method, a search that sends its question as a body. It becomes a `QUERY` request; the method is in the list of the request editor too.
- **`additionalOperations`**: methods of the API's own, such as `COPY` or `PURGE`. Fuzzing tries them only where it may try `DELETE`, because nobody but the API knows what they do.
- **`itemSchema`**: a body that is a sequence, not one value: JSON Lines (`application/jsonl`, `application/x-ndjson`), `application/json-seq` and server-sent events (`text/event-stream`). The contract check looks at each line or event and says which one is wrong: `item 2: must have required property 'name'`. An event is checked as `{ data, event, id, retry }`, with `data` as text. `multipart/mixed` is not read.
- **`in: querystring`**: one parameter for the whole query string. A form becomes its fields; any other content is named under *Check after import*.
- **Tags with a `parent`**, shared media types (`components.mediaTypes`), examples as `dataValue` / `serializedValue`, a response with only a `summary`, references that use the document's own address (`$self`).

A 3.1 document becomes a 3.2 one by changing its version line. In the **Design** tab, `QUERY` is in the method list once it says 3.2. The linter warns when a document uses a field of 3.2 but says an older version (`openapi-version`).

## Examples

An example is a saved response of a request, like Postman's examples. Examples show what an endpoint returns without sending the request, for instance a success and an error case. A [mock server](/api-testing/mock-servers) serves them over HTTP.

- **Save a response:** send a saved request, then click **Save as example** above the response and give it a name. The request must be in a collection. A new request opens the Save dialog first.
- **Browse:** in the request tree, the chevron before a request lists its examples. The request's **Examples** tab lists them with their status. Select one to see its headers and body. Rename or delete it with the buttons at the top.
- **Safe to commit:** examples are stored in the collection file, so sensitive data is masked when you save one. `Set-Cookie`, `Authorization` and token headers become `REDACTED`, and so do sensitive JSON fields (`access_token`, `password` …) and known secret values. Headers that only describe one transfer (`Date`, `Content-Length` …) are dropped. Bodies over 512 KB and truncated previews can't be saved as examples.
- Examples are saved to the collection straight away and don't mark the request as changed. Saving the request keeps its examples.

In the collection file an example looks like this:

```json
{
  "id": "ex-patient-missing",
  "name": "Patient not found",
  "status": 404,
  "statusText": "Not Found",
  "headers": [{ "key": "content-type", "value": "application/json" }],
  "body": "{ \"error\": \"not_found\" }",
  "request": { "method": "GET", "url": "{{baseUrl}}/patients/999" }
}
```

`request` is optional. It records the request that produced the response when that differs from the saved request.

## Documentation

Collections document themselves, like Postman's API documentation:

- **Request docs:** each request has a **Docs** tab. Write Markdown on the left and see the preview on the right. The text is saved with the request.
- **Collection docs:** the collection's **Docs** tab renders the whole collection as one page. It starts with the collection description, then a table of contents, then every folder and request: method and URL, description, auth, path variables, query parameters, headers, body and saved examples. Click **Edit description** to write the collection description, with a live preview. Click **Save** to keep it.
- **Secrets stay out:** values of sensitive headers, parameters, variables and body fields are shown as `••••••` or `REDACTED`. References like `{{accessToken}}` are shown as written, since they are not secrets.
- **Export Markdown** downloads the page as a `.md` file, ready for a wiki, a README or a static site. The CLI does the same: `testpion docs "Veterinary API" -o API.md`.
- **Run the examples.** An `http` block in a description has a **Run** button and shows its answer below it. See [Runnable documentation](/test-runner/runnable-docs).
- **Export HTML** saves one self-contained web page, like Postman's published documentation. It has a sidebar of requests with search, copy buttons on code, and light and dark themes. It loads nothing from the internet, so you can host it anywhere (GitHub Pages, an intranet, a shared drive) or email it. HTML in descriptions is shown as text and never runs, and secrets are masked. From the terminal: `testpion docs "Veterinary API" --html -o api.html`.

Markdown is rendered with GitHub-flavoured syntax (tables, fenced code, task lists) and sanitised: scripts and event handlers are removed, and links open in your browser.

## API catalog {#catalog}

The **API catalog** (the book button in the Collections header, or *API catalog* in the command palette) lists every API of the workspace on one page. An API is a collection; for each one the catalog says:

- how many requests it has, by method, and where they go (a host, or the variable the URLs start with);
- the API definition it implements, and how many of that definition's operations have a request;
- the environments that define its variables, its monitors with their latest result, and the test files and flows that run it;
- its saved gRPC calls, connections and load tests, and its owners (from CODEOWNERS).

Every name is a link to the item. API definitions that no collection calls yet are listed at the end. **Save as a page…** writes the catalog as one HTML file.

To publish it, build the site on the command line: `testpion docs --site ./api-catalog -w .` writes `index.html`, `catalog.json` and one documentation page per API (the same page as *Export HTML* above). The catalog holds names, counts and statuses only: no values of variables, headers or bodies.

## Folders

Choose **Edit folder** in a folder's **⋯** menu to set up everything its requests share:

- **Scripts:** a pre-request and a post-response script that run for every request in the folder, including requests in sub-folders. The order is: collection script, outer folders' scripts, this folder's script, then the request's own script. It is the same for sending from a tab, the Collection Runner and `testpion run-collection`.
- **Variables:** visible to the requests inside. An inner folder's value wins over an outer folder's. Request variables and iteration data rows win over folder variables, and folder variables win over collection and environment variables.
- **Authorization:** requests set to *Inherit* use the nearest folder's auth, or the collection's.

Folders with scripts or variables show a dot in the tree. Folder scripts and variables are exported to and imported from Postman v2.1 (`event` and `variable` on folders).

## Collection Runner

The Collection Runner works like Postman's. It runs a whole collection or one folder, one request at a time and in order. Open it from the **Run** tab or button of a collection, or choose **Run collection** or **Run folder** in the **⋯** menu of the request tree.

| Setting | What it does |
|---|---|
| Run | The whole collection or a single folder |
| Requests | Tick the requests to include (all by default). In a long list, the filter narrows it by name, folder or method, and **Select all** / **Deselect all** act on what it shows. **Only GET** ticks just the requests that read (GET, HEAD): a smoke run that changes nothing. From the terminal: `testpion run-collection "My API" --method GET` |
| Environment | Variables used for the run: the same picker as the top bar's. The run's results show it as a badge (**PRODUCTION** in red) |
| Iterations | How many times to run the requests (defaults to the number of data rows, or 1) |
| Delay | Pause between requests, in milliseconds |
| Data | A CSV or JSON file, a SQLite database with a query, or a PostgreSQL / MySQL database (**Database…**: its URL, `{{variables}}` allowed, and a query); files in the workspace's `datasets/` folder are listed next to *Select file* (its tables are listed; click one to use it). Each row becomes one iteration. Use `{{column}}` in requests, or `tp.iterationData.get('column')` in scripts. Click the file name to preview its rows |
| Keep variable values | Values set with `tp.environment.set()` and similar are saved as [current values](./rest.md#scripts) after the run. Turn this off to throw them away |
| Stop on first failure | End the run when a request fails or errors |

**gRPC calls and WebSocket / Socket.IO / MQTT connections** saved in the collection run too, after its requests in every iteration, and they're listed (and can be unticked) with the requests. A gRPC call passes when the server answers OK (code 0), with the call's saved `.proto` files or its server-reflection descriptor; a connection passes when the server accepts it, and its saved message (event, or publish) is sent. A folder run includes only the folder's requests. The same applies to `testpion run-collection`, monitors and the `run_collection` MCP tool.

Variables set by a script carry over to the requests that follow. A token saved by **Get access token** is used by later requests that inherit bearer auth `{{accessToken}}`. Collection-level and [folder-level](#folders) scripts run before each request's own scripts.

To control the order from scripts:

```js
// jump to a request by name or id
tp.execution.setNextRequest('List patients');
// end the current iteration
tp.execution.setNextRequest(null);
// in a pre-request script: skip this request (reported as skipped)
tp.execution.skipRequest();
```

`postman.setNextRequest()` works too. An iteration stops after 1,000 requests, so a `setNextRequest` loop can't run forever.

To run a collection from a terminal or CI, use [`testpion run-collection`](../cli/reference.md#run-collection). It runs the same way and also accepts Postman collection and environment files, like Newman.

On an environment marked as production, the run asks once before it starts, saying how many of its requests change data ("Run Shop (14 requests, 5 change data)"); `testpion run-collection` needs `--allow-production` for those requests ([Production](/api-testing/environments#production)).

Results stream into the panel on the right, with checks, errors and a trace for each request. A request's result opens the saved request. A run's **⋯** has **Run in CI…** and **Copy CLI command** (and, when it failed, **Explain and fix failures with AI…**: [triage](/ai-testing/ai-features#explain-and-fix-failures-triage)), and <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>R</kbd> runs the latest run again ([From a result to its source](/getting-started/finding-your-way#from-a-result-to-its-source-and-again)). Earlier runs are listed under **Previous runs**, and every run is saved with its HTML, Markdown, JUnit and JSON reports: the down arrow at the right end of the results bar saves the HTML report, and its **▾** the JSON, JUnit, Markdown, CSV or a ZIP of them all ([Save and export results](/getting-started/save-and-export-results)). With more than one iteration, each result is prefixed with its iteration number, for example `#2 Patients / List patients`.

:::
