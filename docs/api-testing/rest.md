---
title: "REST and HTTP testing"
description: "Build and test HTTP requests: methods, bodies, cookies, streaming, large responses, mTLS and proxies."
---

# REST and HTTP

::: tip In short
How to send HTTP requests: pick a method, add parameters, headers and a body, and read the answer. New to this? Start with Your first request.
:::

::: v-pre

Open the HTTP editor from the Collections explorer: click a saved request (a single click opens a preview tab, in italics, that the next click replaces; double-click it, or change something, to keep it), or the explorer's **+** ▸ **HTTP request** (<kbd>Ctrl</kbd>/<kbd>⌘</kbd>+<kbd>T</kbd>). The left rail has no entry per protocol: every request editor (HTTP, GraphQL, gRPC, WebSocket, MCP) is reached through **Collections**, **Quick Open** (<kbd>Ctrl</kbd>+<kbd>P</kbd>) or the **+** at the end of the tab bar. See [Finding your way around](/getting-started/finding-your-way).

## Body: completion from the API definition

When the workspace holds an API definition (**Import** an OpenAPI / Swagger document, or save one under `specs/`), a JSON body is completed and checked against the operation the request maps to (its method and URL, `{{variables}}` resolved from the active environment): the editor offers the fields, says which are required, and marks a wrong type or an unknown field. A line above the body says which definition and operation the schema comes from. The same schemas drive the gRPC message editor (from the service's .proto) and the MCP tool arguments (from the tool's input schema).

## Requests

- Any method, including custom ones.
- A request whose host is a `{{variable}}` without a value (`{{baseurl}}/users`) is not sent: the error names the variable and the one it most likely meant, with a button to add it to the environment ([Typing variables](/api-testing/environments#typing-variables)).
- On an environment marked as **production**, a request that can change data (POST, PUT, PATCH, DELETE …) asks before it is sent ([Production](/api-testing/environments#production)).
- **Params, headers and cookies** use key/value tables, each row with its own toggle.
- **Cookie jar:** cookies set by responses are kept per workspace and sent with later matching requests. Open the **Cookies** dialog with the cookie button next to Send (or the status bar's **Tools ▸ Cookies…**). See [Cookies](/api-testing/cookies).
- **Body types:** JSON, XML, text, HTML, form URL-encoded, multipart (text and file fields), and binary file. Files are streamed from disk. The folder button picks the file; one inside the workspace is written as `{{workspaceDir}}/…`, so the request works on every computer.
- **Comments in a JSON body:** write notes with `// …` or `/* … */`, or comment out a field you do not need now. They are saved with the request and left out when it is sent, in the app, in collection runs, load tests, monitors, the terminal and generated code, together with the comma a field commented out at the end leaves behind. **Beautify** keeps them. A body that is not JSON without its comments goes out as it is written, and so does a **Text** body.
- **Settings:** timeout, **retries**, redirects, proxy, disabling TLS verification (development only), and client certificates (mTLS). Retries (up to 5) repeat a request after a network error, a timeout, `429` or a `5xx`, waiting 500 ms, then twice as long each time (at most 10 s, or what `Retry-After` says). POST and PATCH are repeated only when the connection failed, because the server may already have acted on them. They apply everywhere the request runs: sends, collection runs, monitors and the CLI; the response shows **N attempts** when it took more than one.
- **Postman-style request settings** (the request's **Settings** tab), saved with the request so collection runs, monitors and the CLI use them too:

  | Setting | What it does |
  |---|---|
  | HTTP version | **Auto** (HTTP/2 over https when the server supports it) or **HTTP/1.1** |
  | Enable SSL certificate verification | Off accepts any certificate (development servers only) |
  | TLS versions | Oldest and newest TLS version allowed in the handshake; the others are disabled |
  | Cipher suites | OpenSSL cipher names in order of preference |
  | Automatically follow redirects, Maximum number of redirects | Follow 3xx responses, up to a limit (default 20) |
  | Follow original HTTP method | Keep POST (and its body) on a 301/302 instead of switching to GET; a 303 is always GET |
  | Follow Authorization header | Keep the request's credentials when a redirect goes to another origin (another scheme, host or port). By default they stay behind: the `Authorization` and `Proxy-Authorization` headers, the request's own `Cookie` header and Cookies tab, an API key header, the headers of *Custom headers* auth and the AWS session token. Cookies the jar holds for the new address are still sent. |
  | Maximum response size (MB) | A longer body stops the download and fails the request. Empty: no limit (`settings.maxResponseBytes` in a test file, in bytes) |
  | Remove referer header on redirect | Drop the Referer header from redirected requests |
  | Encode URL automatically | Off sends query values and path variables as typed (spaces and non-ASCII are still escaped) |
  | Disable cookie jar | Neither send jar cookies nor store the response's cookies (the Cookies tab still applies) |

  Responses are always parsed strictly (invalid HTTP headers are rejected). Postman's "use server cipher suite order" is a server-side TLS option with no client equivalent.
- **HTTP/2:** over `https://`, HTTP/2 is offered (ALPN) and used when the server supports it; the response shows an **HTTP/2** badge (and `httpVersion: "2"` in the `.data` of `--json` output). Set **HTTP version** to **HTTP/1.1** in the request's Settings for servers or proxies that misbehave with HTTP/2. Plain `http://` uses HTTP/1.1.

## Automatic headers {#automatic-headers}

Below your own headers, the **Headers** tab lists the ones TestPion adds by itself, with their values: `User-Agent`, `Accept`, `Accept-Encoding`, `Accept-Language`, `Sec-Fetch-Mode` and, with a body, `Content-Type`. Clear the tick beside one to leave it out, for example to see how a server answers a client that does not name itself. A header of the same name that you write yourself is sent instead. `Host`, `Connection` and `Content-Length` are part of HTTP and always sent.

A folder and a collection have the same list on their **Headers** tab, for every request inside. A request that changes the list has its own from then on.

The choice is saved with the request (`settings: { omitHeaders: [User-Agent, Accept] }` in a test file) and holds in collection runs, load tests and monitors. It comes along when you paste a cURL command with `-H 'User-Agent:'` or import a Postman collection. In the terminal: `testpion send https://api.example.com/pets -H "User-Agent:"`. The `send_request` MCP tool takes `null` as the value of such a header.

## Proxy

**Settings ▸ Proxy** chooses how TestPion reaches the network:

- **Use the environment variables** (the default): `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` and `NO_PROXY`, like curl.
- **Use this proxy**: a proxy URL, an optional user name and password, and a list of hosts that bypass it. The bypass list uses `NO_PROXY` rules: host names (subdomains included), `.domain` suffixes, `host:port`, IP addresses, or `*`. The password is kept in the OS secret store, never in the settings file.
- **Use a PAC file**: the address or the path of a proxy auto-configuration file, which names the proxy of each address. Many companies have one.
- **Don't use a proxy.**

**Which proxy does an address use?**, at the bottom of the page, answers for one address with the settings above it. Nothing is sent to the address.

The proxy applies to requests, `tp.sendRequest`, OAuth token calls, AI providers, MCP over HTTP, remote datasets, and WebSocket and Socket.IO connections (tunnelled with CONNECT). A request's own proxy (its **Settings** tab) wins. gRPC reads the environment variables itself.

The CLI uses the environment variables, or the PAC file that `TESTPION_PAC` names (an address or a path). Set `TESTPION_NO_PROXY=1` to connect directly instead. To see which proxy an address goes through:

```bash
testpion doctor --proxy-for https://api.example.com
```

### SOCKS proxies

A proxy address can be `http://`, `https://` or a SOCKS proxy, in the settings, in a request's own **Proxy** and in the environment variables. The schemes are curl's:

| Address | Protocol | Who resolves the host name |
|---|---|---|
| `socks5h://host:1080` | SOCKS 5 | the proxy |
| `socks5://host:1080` | SOCKS 5 | this computer |
| `socks4a://host:1080` | SOCKS 4 | the proxy |
| `socks4://host:1080` | SOCKS 4 (IPv4 only) | this computer |

Use `socks5h://` for names that only the other network knows, for example behind `ssh -D 1080 bastion`. A user name and password work with SOCKS 5. A pasted cURL command keeps its `--socks5`, `--socks5-hostname`, `--socks4` and `--socks4a`.

### PAC files

A PAC file is a script with a function `FindProxyForURL(url, host)`. It runs in an engine of its own: it cannot read files, start programs or send requests, and it sees only the scheme, host and port of an address, never the path or the query. The usual functions are there (`isInNet`, `dnsDomainIs`, `shExpMatch`, `weekdayRange` …), but not the IPv6 ones (`FindProxyForURLEx`).

When the file names several ways (`PROXY a:8080; DIRECT`), the first one that can be reached is used. The file is read again every 10 minutes. A file that cannot be read, or that fails, is an error with the reason: the request is not sent another way.

If the proxies need a user name and password, enter them under the PAC file. They are sent to the proxies the file names, so use them only with a file you trust.

The [HTTP debugger](./http-debugger) has its own upstream proxy setting, which knows http proxies only.

## Host addresses and unix sockets

**Host addresses** (Settings ▸ Proxy) send requests for a name to another address, like `curl --resolve` or a hosts file that only TestPion reads. Write `name=address`, comma separated:

```text
api.example.com=10.0.0.5, *.shop.example=staging.internal
```

The request keeps its URL, its `Host` header and its TLS server name, so the certificate is still checked for the name; only the address that is connected to changes. Use it for a deployment that is not in DNS yet, one node behind a load balancer, or staging under production's name. The address can be IPv4, IPv6 or another host name; `*.shop.example` covers every name under it. It applies to HTTP, GraphQL, WebSocket and load tests on direct connections: a request that goes through a proxy is resolved by the proxy.

In a terminal: `--resolve name=address` on the commands that send (`test`, `run`, `load`, `send` …), repeatable, or `TESTPION_RESOLVE` for everything. curl's `name:port:address` is read too (the port is not used: the address is for every port).

**Unix socket** (the request's **Settings** tab, under Connection) connects to a socket on this computer instead of the URL's host: `/var/run/docker.sock`, or on Windows a named pipe such as `\\.\pipe\docker_engine`. The URL still gives the path and the `Host` header, so `http://localhost/v1.44/info` with the Docker socket asks the Docker API. In a test file: `settings: { socketPath: /var/run/docker.sock }`. Such a request never goes through a proxy, and it does not run on a load agent.

## Certificates

If your company inspects TLS traffic, or an API uses a private certificate authority, HTTPS requests fail with a certificate error until TestPion trusts that CA. **Settings ▸ Certificates** has two options:

- **Trust the certificates installed in the operating system**: the Windows certificate store, the macOS keychain or the Linux CA bundle. A corporate root certificate is usually already there.
- **Extra CA certificates**: paste PEM blocks or add `.pem` / `.crt` files. TestPion shows each certificate's name, issuer and expiry before you save.

These apply wherever the proxy does. A request that turns off TLS verification ignores them. From the terminal, use `TESTPION_USE_SYSTEM_CA=1`, `TESTPION_CA_FILE=ca.pem`, or Node's `NODE_EXTRA_CA_CERTS`.

## Paste a request from the browser

In the browser's devtools, right-click a request on the **Network** tab, choose **Copy**, and pick any of:

- **Copy as cURL (bash)** or **Copy as cURL (cmd)**
- **Copy as fetch** or **Copy as fetch (Node.js)**
- **Copy as PowerShell** (`Invoke-WebRequest`, also `Invoke-RestMethod`)

An [HTTPie](https://httpie.io) or xh command works too, e.g. `http POST api.test/pets name=Rex age:=3 Authorization:'Bearer tok'`: `name=value` is a JSON field (a form field with `--form`), `name:=json` raw JSON, `name==value` a query parameter, `Name:value` a header, `field@file` a file; `-a` / `-A bearer`, `--verify=no` and `--timeout` are read, and `:3000/path` means localhost.

Then paste it into TestPion:

- **Into the URL bar:** the current tab is replaced with the pasted request.
- **Anywhere else in the HTTP editor** (with no text field focused), for example right after opening a new tab with **Ctrl/Cmd+V**: an unchanged new tab is filled, otherwise the request opens in a new tab named after its method and path, such as `POST /v1/pets`.

The method, URL, query parameters, headers, cookies, body (JSON, form, multipart, XML or text), basic and bearer auth, and curl options such as `-k`, `-L`, `--proxy` and `--max-time` are all imported. HTTP/2 pseudo headers (`authority`, `method`, `path`, `scheme`) that PowerShell snippets include are dropped. Pasted secrets, such as an `Authorization` header or session cookie, are only in the unsaved tab: move them into a [secret variable](/api-testing/environments#secrets) before you save the request.

## Sidebar

The request editors share one sidebar, the **Collections explorer** (<kbd>Ctrl</kbd>/<kbd>⌘</kbd>+<kbd>B</kbd> hides or shows it). It lists the workspace's collections, each holding its requests by kind (**REST**, **SOAP**, **GraphQL**, **gRPC**, **WebSocket & MQTT**, **MCP servers**), and below them **API definitions** and **Datasets**; **Favorites** come first when you have some. Its header has **New** (a collection or any kind of request), **Import**, **Export** and a filter. Every row has a **⋯** menu, and a right-click opens the same menu: **Open**, **Open in new tab**, **Save as test…**, the copy commands, **Rename**, **Duplicate**, **Move to…**, **Delete…** (see [Request menu](/api-testing/collections#request-menu)). The sidebar follows the tab you switch to: the request's collection and folders open and its row scrolls into view.

Environments have their own view (**Environments** on the rail) and the picker in the top bar; History has its own view too.

## Tabs and history

Each request opens in a tab. A single click in the explorer opens a **preview** tab (its name in italics) that the next single click replaces; a double-click on the item or the tab, <kbd>Enter</kbd>, or an edit keeps it. A dot on a tab means it has unsaved changes. The tab bar is shared by every request editor (HTTP, GraphQL, gRPC, WebSocket, MCP), and the **+** after the tabs opens a new request of any kind.

When more tabs are open than fit, the tab bar scrolls sideways (the mouse wheel, or the **‹** / **›** buttons at its ends), and the count button at its right end lists every open tab to jump to. Right-click a tab (or middle-click to close it) for:

- **Pin tab:** pinned tabs move to the front, show a pin, have no close button, and are kept by the bulk close actions. Unpin from the same menu.
- **Duplicate tab:** an unsaved copy of the request, opened next to it.
- **Reveal in sidebar:** shows the request's row in the Collections explorer.
- **Save as test…:** the request as a test file in **Tests**.
- **Rename** (<kbd>F2</kbd>, or double-click the tab): renames the tab; a saved request is renamed in its collection too.
- **Close tab**, **Close other tabs**, **Close tabs to the right**, **Close all tabs:** you are asked once if any of the closed tabs has unsaved changes.
- **Reopen closed tab** (<kbd>Ctrl</kbd>/<kbd>⌘</kbd>+<kbd>Shift</kbd>+<kbd>T</kbd>): the tab you closed last.

The same commands are in the **File** menu: **New Request Tab** (<kbd>Ctrl</kbd>/<kbd>⌘</kbd>+<kbd>T</kbd>), **Close Tab** (<kbd>Ctrl</kbd>/<kbd>⌘</kbd>+<kbd>W</kbd>), **Close Other Tabs**, **Close All Tabs** (<kbd>Ctrl</kbd>/<kbd>⌘</kbd>+<kbd>Shift</kbd>+<kbd>W</kbd>) and **Reopen Closed Tab**, and in the command palette (<kbd>Ctrl</kbd>/<kbd>⌘</kbd>+<kbd>K</kbd>). Pinned tabs are kept by the bulk close commands. On macOS, **Close Window** in the File menu is <kbd>⌘</kbd>+<kbd>⌥</kbd>+<kbd>W</kbd>.

The first line of the editor says where the request is saved (*Collection › Folder › Request*); a folder shows it in the sidebar, and the **⋯** at its end has **Save as test…**.

Open tabs, including pins, are restored when the app starts. You can close every tab: the editor then shows **New request** and **Describe with AI**, and stays empty after a restart until you open something.

**History** lists every request you sent, newest first, grouped by day (*Today*, *Yesterday*, weekday, then date). Search by name, URL, method or status, filter by kind or to *Failed* responses, and double-click an entry (or choose **Open**) to open it in the editor of its kind. Its right-click menu also has **Open request** (the saved request it was sent from), **Open trace** and **Save as test…** ([History: send it again](/getting-started/finding-your-way#history-send-it-again)). Select an entry and Ctrl/⌘+click another to compare the two responses (status, time, header changes and a field-by-field body diff). Pick more (Ctrl/⌘+click, Shift+click for a range) to make [a flow or a monitor of them](#a-flow-or-a-monitor-from-the-history). Each row has a small bar of its duration next to the others. History stores the request with its secrets masked; the answers are files in the workspace's `payloads` folder, which git ignores. **HAR** exports the HTTP and GraphQL entries shown (after your search and filter) as a HAR file that browser devtools, Charles, Fiddler and other API tools open; secret headers, parameters and known secret values are masked. From the terminal: `testpion history export-har -w my-workspace -o history.har`.

## Responses

**Response layout.** The response goes beside the request when there is room, or below it on a narrower window (*Auto*). The layout button at the right of the tabs (also Settings ▸ Appearance and the command palette) sets *Side by side* or *Response below* for every editor: HTTP, GraphQL, gRPC and MCP tools. Each layout remembers its own size. When the request's tabs (Params, Headers, Body …) don't fit, **»** lists them all.

The status, duration, size, headers, cookies and a timeline are always shown. The timeline is a waterfall of prepare, DNS lookup, TCP connect and TLS handshake (on a new connection), waiting for the first byte (TTFB) and download, with the server's address, the TLS version and cipher, the certificate (subject, issuer, valid until, days left), or *Reused connection* when the request went over an open one. The Trace tab (and OpenTelemetry export) shows the phases as spans of the request. `testpion send <url> -i` prints the same phases, `--json` (under `.data`) and the `send_request` MCP tool return them as `timing` (`dnsMs`, `tcpMs`, `tlsMs`, `ttfbMs`, `downloadMs`, `reusedConnection`). When the server sends a `Server-Timing` header, **Inside the server** below the waterfall shows how long it says its own steps took (`db 53 ms`, `cache: HIT`); `send -i` prints them, `--json` and `send_request` return them as `serverTiming`, and a `server-timing` check sets a limit for one. When the server says how many calls are left (`RateLimit`, `X-RateLimit-Remaining` and the like, or `Retry-After`), the **Headers** tab says it in words above the headers, and a mark beside the status warns when a tenth or less is left; `send -i` prints it, `--json` and `send_request` return it as `rateLimit`, and a `rate-limit` check fails when fewer than `min` are left. **Save as example** keeps the response with the request (see [Examples](/api-testing/collections#examples)). For the body:

**An endpoint that is going away.** A response with a `Deprecation` header (RFC 9745), a `Sunset` date (RFC 8594), a `Link rel="deprecation"` or a `Warning: 299` shows a **going away** badge next to the status (hover it for the date and the link), and the endpoint is listed under **Needs attention** (*List users calls an endpoint that is going away: sunset 2027-01-01 (in 61 days)*) for every saved request that calls it, in red within 30 days of the sunset, until the server stops saying so. Traffic the HTTP Debugger captures counts too. An API definition in the workspace that marks an operation `deprecated: true` does the same for every saved request that calls it, before any response (*Old way calls GET /old, which the API definition specs/api.yaml marks deprecated*). A test run prints *endpoint going away* under the step; `testpion problems --json` carries it as `kind: "deprecation"`.

<figure class="aps-screenshot">
  <img src="/images/rest-timeline.jpg" alt="The Timeline of a response: a new connection, TCP connect, waiting for the first byte and download as a waterfall, with Explain with AI" width="1440" height="900" loading="lazy">
</figure>

- **Pretty** is a virtualised JSON tree. Click a key to copy its JSONPath; pointing at a field shows its path in the lower right corner. HTML and XML bodies are laid out with indentation.
- **Table** appears when the JSON is an array of objects, or holds one up to three levels deep (such as `items`, `data.users`; the largest is used; GraphQL responses have it too): a column per key, click a header to sort (again to reverse), and filter rows by any cell. The first 500 rows are shown; **Copy CSV** copies every matching row. **Chart** (when a column holds numbers) draws one bar per row: choose the number and the label column; sorting and filtering apply. **Save as dataset** writes the rows to `datasets/<name>.csv` in the workspace (never overwriting), where the Collection Runner lists them next to *Select file* (agents use the same file with `run_collection`'s `data`).
- **Raw** is a virtualised text view with search.
- **Preview** renders HTML in a sandboxed frame. An image is drawn with its format, size in pixels and bytes; a PDF opens in the built-in viewer; a sound or a video has its controls; an SVG is drawn as an image, so nothing in it runs. Bodies up to 25 MB are shown.
- **Hex** shows the bytes of any body, 16 KB at a time.
- **JWT** appears when the body or a header holds a JSON Web Token (an `access_token`, `id_token` or `Authorization` value): its header and claims, when it was issued and when it expires (*expires in 58 min*, or *expired 2 h ago*). **Verify signature** checks who signed it, with a key you give: a shared secret (`{{jwtSecret}}`), a public key (PEM or JWK), the address of a key set (JWKS), or the issuer. **Use its issuer** fills in the one the token names; check that it is the one you expect, since a forged token can name any. The keys and addresses a token's own header names are never used. A `jwt` check with `key` (see [Assertions](/test-runner/assertions)) tests the same in a test; `testpion jwt <token> --key <address>` and the `decode_jwt` MCP tool do it outside the app.

The full body is streamed to `payloads/` on disk. The viewer only holds a preview, 2 MB by default and configurable in Settings. Larger bodies show a *truncated* badge; the **down arrow** at the right end of the response's tab bar saves the complete body from disk ([Save the response](#save-the-response)).

<figure class="aps-screenshot">
  <img src="/images/rest-jwt.jpg" alt="The JWT tab of a token response: the token's algorithm, when it expires, its header and claims, and when it was issued and expires" width="1440" height="900" loading="lazy">
</figure>

### Save the response {#save-the-response}

Every tab of the response has the same **down arrow** at the right end of the response's tab bar, with **Copy** before it and **▾** after it. A click saves the tab you are on: the body as pretty JSON (or the raw bytes as received, the table as CSV or TSV, HAR), the headers, the cookies (also as `cookies.txt` for `curl -b`), the decoded JWTs, the timeline as HAR with timings, the checks as JUnit XML, the stream, the trace, the events, the history or the cURL command. The **Save as** dialog suggests a name such as `GET-patients-2026-10-17-1405-200.json` (or the server's `Content-Disposition` name for the raw body). <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>S</kbd> does the same from the keyboard. The decoded JWTs are saved with the tokens masked unless you choose **▾ ▸ Include secrets…**; the body is saved as it is. While **Diff vs previous** is open, the Body tab shows the comparison and has no arrow: close the diff to save the body. Every format: [Save and export results](/getting-started/save-and-export-results).

<figure class="aps-screenshot">
  <img src="/images/output-timeline-menu.jpg" alt="A response's Timeline tab with the down arrow's ▾ menu open: JSON, HAR (with timings) and Markdown" width="1440" height="900" loading="lazy">
</figure>

## Compare across environments

The **Compare across environments** button (next to **Send**) sends the open request with two environments, one after the other, and shows the differences:

- status and time;
- every changed JSON field (added, removed, changed, or a different type), or a line diff for text;
- header changes.

Use it to check that Staging and Production answer the same way. Both are real requests: scripts, auth and checks run as usual, and a request that changes data asks first when either environment is marked as production ([Production](/api-testing/environments#production)).

From the terminal: `testpion env diff Staging Production --request "List patients" -w my-workspace [--json]` (exit 1 when the responses differ). AI agents: `compare_request_across_environments`.

## Checks from the response

To find something in a big response, type a JSONPath in **Filter with JSONPath** above the tree (for example `$.items[*].name` or `$..id`): the tree then shows only the matches, with their count.

- As you type, the field **suggests the response's own paths** (arrays as `[*]`, the keys of their items merged): `$.it` offers `$.items`, `$.items[*]`, `$.items[*].id` …, the next level first; a plain word (`name`) finds that key anywhere. <kbd>↑</kbd> / <kbd>↓</kbd> move, <kbd>Enter</kbd> or <kbd>Tab</kbd> takes one, <kbd>Esc</kbd> closes the list (again: clears the filter).
- A path that can't be right says why (`Not a valid JSONPath: “]” is missing`) instead of matching something by accident.
- The same filter (and its suggestions) is on every JSON tree in the app: History, Traces, the Debugger, JWTs.
- **jq works too.** A filter that begins with a dot, or has a pipe, is read as [jq](https://jqlang.org): `.items[] | select(.price > 20) | .name`, `.items | length`, `[.items[] | {id, name}]`. TestPion has its own reader of the usual part of the language; what it does not have (`def`, modules, `input`, `env`) it names. Regular expressions (`test`, `match`, `sub`) run in checks, in `extract:` and in the terminal, not in this field. In the terminal: `testpion send "List items" --jq ".items[] | .name"`.

<figure class="aps-screenshot">
  <img src="/images/response-filter.jpg" alt="The JSONPath filter of a response with $.it typed: the suggestions $.items, $.items[*], $.items[*].id, name, ownerId and species, from the response itself" width="1440" height="900" loading="lazy">
</figure>

In the **Pretty** view of a JSON response, click a key to open its menu:

- **Copy JSONPath** copies the key's path (like `$.items[0].id`).
- **Save to variable…** keeps the field in a variable for later requests (a token from a login, an id from a create). It adds a line such as `tp.environment.set('accessToken', tp.response.json().access_token);` to the request's test script, so the value is updated after every send, and sets it right away in the active environment (the globals when no environment is selected). Use it as `{{accessToken}}`. An id too long for a JavaScript number (17 digits and more) keeps all its digits, in the tree and in the variable.
- **Equals** checks the field has its current value.
- **Exists** checks the field is there.
- **Is a …** checks the field's type (string, number, array …).
- For arrays, **Has N items** and **Is not empty**.

Each choice adds a check to the request's **Tests** tab. Save the request to keep it; collection runs, monitors and CI then check it every time.

### Save any selected text to a variable {#save-selected-text}

Select a piece of an answer, right-click it and choose **Save to variable…**. It works in the body (JSON, HTML, plain text), in a header and in a cookie: an order number in a sentence, the token of a form, the id at the end of a `Location` header. TestPion writes the line that finds the same place in the next answer into the request's test script, after trying it on this one. Where nothing beside the text says how to find it again, only the value is saved, and the dialog says so.

## Would the checks notice? {#would-the-checks-notice}

A request with one check on the status passes even when the body comes back empty. **Tests ▸ Would these checks notice?** takes the good answer on screen (or a saved example), breaks it in the ways APIs break, and lets the request's checks and test scripts judge each broken answer: a field missing, null or of another type, an empty list, an empty body, an HTML error page with status 200, a 500, an answer that takes a minute. It lists the ones that **would pass**, and **Add checks** adds the few that notice most of them (the shape of the answer, the status, a time limit). Nothing is sent and no AI model is used.

- A check that already fails on the good answer, or that needs a model, takes no part and is named.
- A field that may be null is your call: the shape check accepts null, so those stay in the list.
- Up to 60 fields are broken one by one, fewer in a large answer; a list is judged by its first item.

For a whole collection: `testpion lint checks Shop` tries each request on its saved example, or on its last good answer in the history. `--min 80` makes a pipeline fail when less than 80 % would be noticed, `--json` has the checks to add. AI agents: `lint_tests { collection }`, then `set_request_checks`.

## Server-Sent Events

A `text/event-stream` response (live feeds, notifications, streaming LLM APIs) is shown **event by event while it arrives**: time, event type, id and data, newest at the bottom. Click an event to see its data in full (JSON as a tree), and filter by type, id or data.

- The stream stays open for as long as the server sends it: the request timeout applies only until the response starts.
- **Stop** ends the stream and keeps the events received so far, marked *stopped*.
- When the response ends, it opens on the **Events** tab. The raw text is on **Body**.
- Up to 10,000 events are kept per response.
- The down arrow on the **Events** tab's bar saves every event kept (not only the filtered ones) as JSON Lines, CSV or `text/event-stream` text.
- AI agents using [`testpion mcp-server`](/cli/reference#mcp-server) get the parsed events from `send_request`.

## Diff vs previous {#diff-vs-previous}

**Diff vs previous** (in the response's actions, or its ⋯ menu when the panel is narrow) compares the response with the **previous response of the same request**: the one you sent before it in this session, else, for a saved request, the one before it in its [History](#response-history-and-compare). It shows the same comparison as History ▸ Compare: the status and time change, the body field by field (**added**, **removed**, **changed**, **type**, each with its JSON path; text bodies: a line diff) and the header changes. **Hide the diff** or × goes back to the body.

<figure class="aps-screenshot">
  <img src="/images/response-diff.jpg" alt="Diff vs previous on List patients after a patient was created: status 200 to 200, the time, $.items[2] added and $.total changed from 2 to 3, no header changes" width="1440" height="900" loading="lazy">
</figure>

- The app keeps the last two responses of the 20 requests sent most recently, in memory only (bodies over 512 KB compared by their start); History keeps the rest.
- **For AI agents and scripts:** the same comparison of two sends by history id: `testpion history diff <before> <after> --json` and the MCP tool `compare_responses` (both mask sensitive values); `testpion history list --request "…" --json` / `request_history` give the ids.

## A flow or a monitor from the History

You sent a few requests by hand and they work. To run them again tomorrow, or every 15 minutes:

1. Open **History** and pick the requests: <kbd>Ctrl</kbd>/<kbd>⌘</kbd>+click each, or <kbd>Shift</kbd>+click for a range (<kbd>Ctrl</kbd>+<kbd>Space</kbd> and <kbd>Shift</kbd>+<kbd>Space</kbd> from the keyboard). They stay picked when you search for the next one.
2. In the bar above the list, choose **Create flow…** or **Monitor on a schedule…**.
3. The dialog lists the steps in the order the requests were sent, and the values passed between them: a token or an id that one answer gives and a later request uses. Untick what does not belong.
4. **Create** writes the flow to `tests/recorded/`. For a monitor, the schedule and the alerts come next.

- The authorization of each request goes along, also when its folder or collection gives it.
- Secrets are not written to the file. A sign-in that is one of the steps gives the later steps its fresh token. Other secrets become variables: the dialog names them, and you set them in the environment.
- Only HTTP and GraphQL requests can be steps. The dialog says when it leaves an entry out.

From the terminal: `testpion flow from-history --last 3 -w my-workspace`, then `testpion monitor add "Orders" --test-file recorded/<name>.yaml --every 15m -w my-workspace`. AI agents: `flow_from_exchanges` with `history` (ids of `history_list`), then `save_monitor`.

## Response history and compare

For a saved request, the response panel has a **History** tab: every response you sent from the app, newest first, with its status, time, size and when it was sent.

- Above the list, a **Response time** chart shows the recent responses oldest to newest, with the median, p95 and slowest time; failed responses are red dots. Hover a point for details, click it to open that response.
- Click a response to view its body.
- The down arrow on the History tab's bar saves the list as JSON or CSV.
- To see what changed, tick two responses and click **Compare selected**, or use the compare button on a row to compare it with the response before it.
- The comparison shows the status and time change, then the **body** field by field: each change is listed with its JSON path (`$.items[2]`, `$.total` …) as **added**, **removed**, **changed** or a **type** change. Text bodies get a line-by-line diff.
- It also shows **header** changes. Headers that change on every response (`date`, request ids and similar) are hidden behind a link, so they don't hide real differences.

Response bodies come from the payload files in the workspace (up to 2 MB each are compared). Responses sent before version 0.6.4 have no link to their saved request, so they don't appear here.

**For AI agents and scripts:** `testpion history list --request "List patients" --json`, `testpion history stats --request "List patients" --json` (the numbers of the Response time chart) and `testpion history diff <before> <after> --json` in the CLI, and `request_history`, `response_time_stats` and `compare_responses` on the [MCP server](/ai-testing/mcp-server). In these, the values of sensitive fields such as tokens and passwords are masked.

## Scripts

Pre-request and post-response scripts use TestPion's script API, **`tp`**: `tp.test(...)`, `tp.expect(...)`, `tp.environment.set(...)` and the rest below. Scripts written for Postman (`pm.*`) also run unchanged. Scripts run in a [sandbox](../security/privacy.md#script-sandbox) without file or network access. The **Snippets** list next to the editor inserts common scripts, and the editor autocompletes `tp.`.

- **Room to write on a small screen:** the **Snippets** panel can be unpinned with the pin in its header. It then folds into a slim **Snippets** tab on the right edge and the editor takes the width; hover the tab (or click it) and the list slides over the editor, and it slides away when the pointer leaves it, on <kbd>Esc</kbd>, on a click elsewhere or once you insert a snippet. Pin it again to keep it docked. The choice is remembered; until you choose, it starts unpinned when the Scripts tab is narrower than 700 pixels. **Pre-request** and **Post-response** are tabs above the editor (← and → move between them, as in every tab strip), with **Script with AI**, **Packages…** and the editor's help (the **ⓘ** icon) at the strip's right end.
- **Insert a snippet from the keyboard:** in the script editor press <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>I</kbd> (<kbd>⌘</kbd>+<kbd>⇧</kbd>+<kbd>I</kbd> on macOS), or choose **Insert snippet…** in the command palette or the editor's right-click menu. Type to filter (for example `status`), <kbd>Enter</kbd> inserts the snippet at the cursor, <kbd>Esc</kbd> goes back to the editor. (The developer tools moved to <kbd>F12</kbd> on Windows and Linux.)

- **Import from Postman:** scripts are converted to `tp.*` on import, unless you tick **Keep pm.\* in scripts** in the Import dialog (`testpion import --keep-pm`; see [Import](/api-testing/collections#import)). To switch a whole collection later, right-click it (or use its **⋯**) and choose **Convert scripts to tp.\***; **Convert scripts to pm.\*** goes back. You see how many scripts change before anything is saved. The CLI equivalent is `testpion scripts convert --to tp -w <workspace> [--collection <name>] [--dry-run] --json`.
- **Export to Postman** (and `testpion export`): `tp.*` is converted to Postman's name for the API, the only one Postman knows. Only code changes; text in strings and comments, regular expressions and properties such as `obj.tp` are left alone. A script that declares its own `tp` variable is exported unchanged.

Pre-request:

```js
tp.variables.set('nonce', tp.uuid());
const sig = CryptoJS.HmacSHA256(tp.request.body.toString(), tp.environment.get('secret')).toString(CryptoJS.enc.Base64);
tp.request.headers.upsert({ key: 'X-Signature', value: sig });
```

Post-response:

```js
tp.test('Status code is 200', () => tp.response.to.have.status(200));
tp.test('Returns patients', () => {
  const body = tp.response.json();
  tp.expect(body.items).to.be.an('array').that.is.not.empty;
  tp.expect(body.items[0]).to.have.property('species');
});
tp.environment.set('patientId', tp.response.json().items[0].id);
```

JavaScript rounds whole numbers above 9007199254740991, so an id of 17 digits or more changes in `tp.response.json()`, as in Postman. `tp.response.json({ exact: true })` gives those numbers as texts with all their digits and leaves everything else as it is.

### Supported API

| Area | API |
|---|---|
| Tests | `tp.test`, chai-style `tp.expect(…).to.…` (`equal`, `eql`, `deep`, `a`/`an`, `include`, `property`, `lengthOf`, `above`/`below`, `oneOf`, `keys`, `match`, `jsonSchema`, `not`, `true`/`false`/`null`/`ok`/`empty` …), JSON Schema checks with `tp.response.to.have.jsonSchema(schema)` or `tv4.validate(data, schema)` (validated with Ajv: draft-07 keywords and formats), legacy `tests["name"] = bool` |
| Response | `tp.response.code`, `.status`, `.responseTime`, `.headers.get()`, `.json()`, `.text()`, `tp.response.to.have.status/header/body/jsonBody`, `tp.response.to.be.ok/success/error/json`, legacy `responseCode`, `responseBody` |
| Request | `tp.request.method`, `tp.request.url` (`toString()`, `update()`, `getHost()`, `getPath()`, `getQueryString()`, `query.get/has/add/upsert/remove`, … or assign a string), `.headers.add/upsert/remove/get`, `.body.toString()/update()` |
| Variables | `tp.variables`, `tp.environment`, `tp.collectionVariables`, `tp.globals` (`get/set/unset/has/clear/toObject/replaceIn`; `replaceIn` also fills dynamic variables such as `{{$randomFirstName}}`), `tp.iterationData` |
| Other | `tp.info`, `tp.cookies`, `tp.cookies.jar()` (`get`, `getAll`, `set`, `unset`, `clear`), `tp.execution.setNextRequest`, `tp.execution.location` (collection, folders and request; `.current` is the request), `tp.sendRequest`, `tp.visualizer.set/clear`, `postman.setNextRequest`, `postman.setEnvironmentVariable` / `clearEnvironmentVariable` / `getResponseHeader` / `getResponseCookie` (and the globals versions), `xml2Json` (XML and SOAP responses, as in Postman), `setTimeout` / `setInterval` (a timer the script waits for, as in `await new Promise((r) => setTimeout(r, 500))`, is really waited for, up to 10 seconds a script in all and not counted in the script's time limit; the other callbacks run after the script, in delay order, without waiting; `setInterval` runs once; an error thrown in a callback is the script's error), `tp.response.size()`, `tp.expect.fail()`, `CryptoJS` (hashes, HMAC, Base64/Hex/Utf8), `btoa`/`atob`, `require('crypto-js')`, `require('tv4')`, `require('ajv')` (`new Ajv().compile(schema)`), `require('chai')`, `require('xml2js')`, `require('csv-parse/lib/sync')`, lodash as `_` or `require('lodash')`, `cheerio` (HTML with CSS selectors: `const $ = cheerio.load(tp.response.text()); $('title').text()`, `.find`, `.attr`, `.each`, `.map` …), `moment` (formatting, `add`/`subtract`, `startOf`/`endOf`, `diff`, comparisons; times are UTC), `console.log` |
| Bruno | A [Bruno](/api-testing/collections#bruno) import writes its scripts with `tp.*` (`bru.setVar` → `tp.collectionVariables.set` …); Bruno's API still runs, for scripts imported by earlier versions or pasted in: `bru.getEnvVar` / `setEnvVar` / `getVar` / `setVar` / `interpolate` / `setNextRequest` / `runner.skipRequest`, `req.getUrl` / `setHeader` / `getBody` / `setBody` …, `res.status` / `res.body` / `res.getBody()` / `res.getHeader()` / `res('path')`, `test()` and `expect()` |

**TypeScript.** A script may be written in TypeScript, in the app and in files: interfaces, type annotations, `as`, generics. There is nothing to switch on. The types are left out when the script runs and are not checked, and errors name the lines you see. `enum` and `namespace` need more than that and are refused: use an object. The same holds for script packages and script metrics.

**Script packages** (`tp.require`) are shared modules for scripts, like Postman's package library: code you'd otherwise copy into many requests (signing, token handling, common checks). Open **Scripts ▸ Packages…** to create and edit them; each is a CommonJS module in the workspace's `packages/` folder (`packages/@clinic/auth.js` for `@clinic/auth`), so they're versioned with the workspace and run the same in the app, the CLI and monitors.

```js
// packages/@clinic/auth.js
module.exports = {
  bearer(token) {
    return 'Bearer ' + token;
  },
};

// in a pre-request script
const auth = tp.require('@clinic/auth');
tp.request.headers.upsert({ key: 'Authorization', value: auth.bearer(tp.environment.get('token')) });
```

A package can `tp.require` other packages and `require()` the built-in modules; each is loaded once per script run. Postman collections that use packages work once the packages are added with the same names.

**`tp.sendRequest`** sends another HTTP request from a pre-request or test script, for example to fetch a token first:

```js
tp.sendRequest({
  url: tp.variables.replaceIn("{{baseUrl}}/auth/token"),
  method: "POST",
  header: { "Content-Type": "application/json" },
  body: { mode: "raw", raw: JSON.stringify({ client_id: tp.environment.get("clientId") }) }
}, (err, res) => {
  if (err) return console.error(err.message);
  tp.environment.set("accessToken", res.json().access_token);
  tp.request.headers.upsert({ key: "Authorization", value: "Bearer " + res.json().access_token });
});
```

- The request is a URL string or a Postman request object (`url`, `method`, `header` as a list or map, `body` with `mode: "raw"` or `"urlencoded"`). As in Postman, `{{variables}}` are not resolved automatically: use `tp.variables.replaceIn()`.
- The response has `code`, `status`, `responseTime`, `headers`, `json()` and `text()`. On a network error, the callback gets `err` and `null`.
- Without a callback, `tp.sendRequest` returns a promise, and scripts may use `await` at the top level, as in newer Postman scripts:

  ```js
  const res = await tp.sendRequest(tp.variables.replaceIn("{{baseUrl}}/auth/token"));
  tp.environment.set("accessToken", res.json().access_token);
  ```

  A failed request rejects the promise (use `try` / `catch`).
- `tp.test` takes async functions (`tp.test('name', async () => { … await … })`) and Postman's `function (done) { … done(); }` style (a `done` that is never called fails the test); `tp.test.skip(name, fn)` lists a test as skipped without running it.
- Requests share the run's cookie jar, time out like other requests, and appear in the [Console](#console) under the script's request, whether the request was sent from a tab or by a run (they are also recorded as `sentRequests` in the run's results).
- **How it works:** the sandbox is synchronous, so the script runs, its requests are sent, then the script runs again from the start with the responses, and callbacks run immediately (an `await` on a request that hasn't been sent yet waits for the next run). Only the last run's variables, tests and logs count. So a request made inside a callback also has its callback run inside, before later callbacks. The clock (`Date.now()`, `new Date()`), `Math.random()`, `tp.uuid()` and dynamic values such as `{{$guid}}` answer on every one of these runs what they answered on the first, so a request built with a nonce, a timestamp or a random id is sent once per call. A script may send at most 20 requests. A script that awaits something that never happens (a promise nothing resolves) ends with the error *The script did not finish*, and an async `tp.test` in that state fails, instead of ending without a word.

**`tp.vault`** (Postman Vault) works with TestPion's secret variables: `await tp.vault.get("apiKey")` reads the variable `apiKey` (keep it a [secret variable](./environments.md#secrets)), `tp.vault.set` / `unset` change the environment, and `{{vault:apiKey}}` in a request resolves like `{{apiKey}}`.

### Visualize responses (`tp.visualizer`)

As in Postman, a test (post-response) script can turn a response into an HTML view with a [Handlebars](https://handlebarsjs.com/guide/) template:

```js
const template = `
<table>
  <tr><th>Name</th><th>Species</th></tr>
  {{#each items}}
    <tr><td>{{name}}</td><td>{{species}}</td></tr>
  {{/each}}
</table>`;
tp.visualizer.set(template, tp.response.json());
```

After you send, the response body opens on **Visualize** (next to Pretty and Raw). The example workspace's **List patients** request has one; the **Snippets** list has *Visualize the response as a table*.

- `tp.visualizer.set(template, data)` renders `template` with `data` (anything JSON-serialisable). If several scripts (collection, folder, request) call it, the last call wins. `tp.visualizer.clear()` removes it.
- Handlebars' built-in helpers work (`#each`, `#if`, `#with`, `lookup`, …), plus `{{json value}}` to print a value as JSON. `{{…}}` output is HTML-escaped. Use `{{{…}}}` only for HTML you trust.
- **Scripts and charts work**, like in Postman: a template can load a chart library from a CDN (`https://cdn.jsdelivr.net`, `https://cdnjs.cloudflare.com` or `https://unpkg.com`) and read its data with `tp.getData((err, data) => …)`. For example:

  ```js
  const template = `
    <canvas id="c" height="120"></canvas>
    <script src="https://cdn.jsdelivr.net/npm/chart.js"></script>
    <script>
      tp.getData((err, data) => {
        new Chart(document.getElementById('c'), {
          type: 'bar',
          data: { labels: data.items.map((p) => p.name), datasets: [{ label: 'Age', data: data.items.map((p) => p.age) }] },
        });
      });
    </script>`;
  tp.visualizer.set(template, tp.response.json());
  ```
- **Security:** the visualization runs on its own isolated origin (`tpviz://` in the desktop app), in a sandboxed frame that can't reach the app, its storage or your data. It can't make network requests, so nothing leaves your machine; only scripts from those CDNs (and inline scripts) load, and images and fonts must be inline. Hosts that can't serve the isolated page fall back to a sanitised, script-free view.

**Current values:** values set with `tp.environment.set`, `tp.collectionVariables.set` or `tp.globals.set` are kept on this machine as *current values* and override the stored values. They're never written to workspace files. Sensitive ones (tokens, passwords, secret variables) are encrypted. You can see and reset them under **Environments**.

## AI help

With an assistant model set in **Settings ▸ AI Assistant** (a local model works offline), the request builder can draft work for you. Everything the AI produces is labelled, checked by TestPion and shown to you in a review first; nothing is added until you accept it, and nothing is sent or run on its own.

- **Suggest assertions** (a response's actions): the review opens at once with TestPion checks for the response — status, headers, fields, types. Each check has already run against the response on screen and, for a saved request, the one before it in History: a check that passes now but failed before is unticked (*the value changes*), and one that pins a generated value (an id, a time, a token) is flagged with **Safer:** forms (`type`, `exists`, a format `regex`) — click one to use it. **Add to the checks** adds the ticked ones to the Tests tab.
- **Generate tests** (a response's actions): one `tp.test(...)` per item, each run once in the sandbox against the response (and the previous one); a failing test is unticked with its message, and a test written with `pm.*` is sent back to the model to be written with `tp.*`. **Add to the Post-response script** adds the ticked tests after your own script, never replacing it.
- **Describe a request** (sparkles button next to Send): write what you want in plain words, for example *create a patient named Biscuit, a dog, owned by customer 123*. The proposed request is reviewed, then **Open as a new request** opens it in a new, unsaved tab with the method, URL, headers and body filled in. The assistant only sees the **names** of your variables, so it writes `{{baseUrl}}` and `{{accessToken}}` instead of real values.
- **Explain** (a 4xx or 5xx response's actions): opens the assistant with what the error means, the likely cause and how to fix the request.

In the review, **Run now** sends the request again (the usual way, under the production guard) and checks every item against the new response; **Regenerate** asks again with a hint; **Discard** drops the proposal. What you add is in the editor: save the request to keep it.

<figure class="aps-screenshot">
  <img src="/images/ai-suggest-assertions.jpg" alt="Review of the assertions suggested for Get patient: each check passes on the current response; the ones pinning the id and the owner id are flagged as values that change, with Safer forms; Run now and Add to the checks" width="1440" height="900" loading="lazy">
</figure>

What is sent to the model is redacted first (secret values, sensitive headers and fields, credentials and personal data found by their shape), and a large body is sampled and summarised to its shape rather than cut. **What will be sent…** (the eye beside an AI button) shows the exact messages and the estimate first. See [AI features: privacy, cost and review](/ai-testing/ai-features).

## Editor help

The code editors (bodies, scripts, GraphQL, messages, prompts) complete `{{variables}}` and highlight unknown ones in red (see [Typing variables](./environments.md#typing-variables)). In scripts, type `tp.` for the API with its documentation, and pick a ready-made snippet (`tp.test` status, JSON field, header, body text, JSON Schema, response time; `tp.environment.set`; `tp.sendRequest` …). JSON editors that have a schema, such as MCP tool arguments in raw JSON and gRPC messages, complete field names and values and flag mistakes as you type.

## Console

The **Console** is Postman's console: a log of every request with its script output. Open it with **Console** in the status bar or <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>C</kbd> (<kbd>⌘</kbd>+<kbd>⌥</kbd>+<kbd>C</kbd> on macOS). It shares the bottom panel with the application **Logs**, the [Terminal](/getting-started/terminal) and [Problems](/getting-started/finding-your-way#problems).

- Each line shows the time, method, URL, status, duration and size. GraphQL operations sent from the GraphQL view are marked **GraphQL** (their request shows the query and variables). Requests from runs (the test runner and the Collection Runner) are marked **run**, and failed checks, including GraphQL `errors`, are counted.
- **MCP** lines: connecting to a server (`CONNECT`, with its URL or command line), tool calls (`CALL`, with the arguments and the result), resource reads (`READ`) and prompts (`PROMPT`).
- **WebSocket** lines: `CONNECT` (with the handshake headers and subprotocols), each message you send (`SEND`), and `CLOSE` with how long the connection was open and how many messages were sent and received. Received messages stay in the WebSocket view's message log, so a busy stream doesn't flood the console.
- `console.log`, `console.info`, `console.warn` and `console.error` output from pre-request and test scripts appears under its request, marked `pre ›` or `test ›`.
- Click a request sent from a tab to expand it and see the request and response headers and bodies (up to 16,000 characters each).
- An expanded line links to what it belongs to: the saved request it was sent from, its **History entry**, its **Trace**, and for a run's request the **Run** (at that result). **Open as request** opens what was sent in its editor.
- **All / Errors / With logs** and the filter box narrow the list. The trash button clears it. The console keeps the last 500 requests until the app closes and is never written to disk, unless you save it: the down arrow at the right end of its bar saves the lines as text or JSON Lines, always with secrets masked ([Save and export results](/getting-started/save-and-export-results)).
- Everything is redacted before it reaches the console: sensitive headers, sensitive JSON fields, known secret values, and values you typed into sensitive headers or body fields, even when a server echoes them back.

See also [authentication](./authentication.md), [environments](./environments.md) and [collections](./collections.md).

:::
