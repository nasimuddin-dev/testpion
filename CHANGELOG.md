# Changelog

## Unreleased

**New**

- **Browser steps reach into frames.** Fields, buttons and texts inside a frame of the same site are found, filled, clicked and recorded like the rest of the page.
- **Upload files in a browser step.** `upload: { Attachment: files/report.pdf }` gives a file field its file, also a field the page hides behind a button of its own. Only files of the workspace are sent, so a flow you were given cannot read others. Recording writes the action when you choose a file.
- **Record a browser step by doing it once.** **Record in a browser** opens a Chrome or Edge window: what you click, type and choose becomes a flow with a browser step that names buttons and fields by their text and label. Select a text of the page to check that it is there. Passwords are never recorded, they become variables. Also `testpion flow record-browser <url>`.
- **Simulations: every service your application needs, started together.** List them in one file: collections, a GraphQL schema, a gRPC service, a WebSocket conversation, an MCP mock, and services that stay real. **Start several mocks together** in a collection's **Mock** tab starts and stops them all, shows each address with its variable, and **Use in an environment** points your requests at them. Each service can be slow, fail or drop connections on purpose. In a terminal: `testpion mock up <name>`. `testpion mock up <name> -- npm test` starts them for your own command, which gets the addresses as environment variables such as `PAYMENTS_URL`. In CI, `--simulation <name>` on `test`, `run`, `run-collection` and `send` starts the mocks for that run only. AI agents use the `simulation` tool.
- **Sign requests with HTTP Message Signatures (RFC 9421).** The new auth type **HTTP message signature** signs the parts of a request you name (its method, its address, headers) with your private key (Ed25519, ECDSA P-256 and P-384, RSA) or a shared secret, as payment, open-banking and bot-verification APIs ask for. A body gets a `Content-Digest`, signed with the rest; key ID, label, tag, expiry and nonce are there too. It works on requests, folders and collections, in runs, load tests and files. When a server refuses a signature, **What was signed** in the response's **Headers** tab shows the exact text, to compare with the server's; `testpion send -i`, `--json` and the `send_request` MCP tool return it as well.
- **Import the address of an API documentation page.** Paste the address of a page made with Scalar, Swagger UI, Redoc, RapiDoc or Stoplight (such as `https://api.example.com/scalar` or `https://petstore.swagger.io`) in **Import**, and TestPion finds the OpenAPI definition behind it and makes the collection. Before, you had to look up the address of the definition itself. A page with several APIs brings each as its own collection; an address that names one of them brings only that one. `testpion import`, the `import_preview` and `import_definition` MCP tools, and commands that read a definition from a link take such an address too. The page's scripts are not run and its tokens are not taken over.
- **AI answers from a cache.** While you build or test a program that uses a language model, let each question go to the model once: asked again, it gets the same answer at once and costs nothing. In the **Debugger**, right-click an AI call and choose **Change this traffic ▸ Cache the AI answers of** its host. Keep the answers in a file of the workspace to share them with your team, and turn on **Only stored answers** for a test run that never asks the model. In a terminal or CI: `testpion debugger capture --cache-ai <name> --cached-only`. OpenAI and compatible APIs, Anthropic, Gemini and Ollama.
- **OpenAPI 3.2.** API definitions of the newest version are read everywhere: import, docs, the **Design** tab, contract checks, lint, comparison, coverage and fuzzing. `QUERY` operations and methods of the API's own (`COPY`, `PURGE`) become requests, a stream of JSON Lines or server-sent events is checked item by item (*item 2: must have required property 'name'*), and tags that stand under other tags become folders in folders. Five new lint rules find what 3.2 forbids. `QUERY` is in the method list of a request too.
- **SOCKS proxies and PAC files.** Settings ▸ Proxy, a request's own proxy and the environment variables take `socks5h://`, `socks5://`, `socks4a://` and `socks4://` addresses, with a user name and password. **Use a PAC file** reads the proxy file of your company and sends each address where it says; the file runs apart, without files or network. **Which proxy does an address use?** answers for one address, and so does `testpion doctor --proxy-for <url>`. In a terminal, `TESTPION_PAC` names the PAC file, and `ALL_PROXY` is read as curl reads it: if it is set on your computer, requests now go through it. A pasted cURL command keeps its `--socks5` and its relatives.
- **A flow or a monitor from requests you already sent.** Pick several entries in **History** (Ctrl+click, Shift+click) and choose **Create flow…** or **Monitor on a schedule…**. The requests become one test in the order you sent them, with their authorization, and a token or an id that one answer gives goes into the requests after it. `testpion flow from-history --last 3`, and `flow_from_exchanges` with `history` for AI agents.
- **Alerts by mail.** A monitor can send its alert by mail, through your own mail server, when it starts failing and when it passes again: **Alert by mail** in the monitor's editor, with **Send test mail** to check it. It works beside the webhook for Slack, Teams or Discord. The password is a `{{variable}}`, so it never ends up in a file you share. `testpion monitor add … --mail-to … --mail-server …`, `testpion monitor test-alert`, and `alertMail` of the MCP tool `save_monitor`.
- **jq filters.** The filter above a JSON answer takes [jq](https://jqlang.org) beside JSONPath: `.items[] | select(.price > 20) | .name`. The same in the terminal, without jq installed (`testpion send "List items" --jq ".items[] | .name"`), as a check (`{ type: jq, path: '.items | length > 1' }`) and to take a value for a later step (`extract: { id: { jq: '.items[0].id' } }`).
- **Mocks with a rate limit.** Test how your program behaves when an API says *too many requests*: **Rate limit** in a collection's **Mock** tab takes a number and a time, such as `5/10s` or `60/min`. The requests above it get `429` with `Retry-After`, and every answer says how many are left in the usual `RateLimit` headers. In a terminal: `testpion mock "My API" --rate-limit 5/10s`; also for gRPC mocks and in simulations.
- **`.http` files with GraphQL, gRPC, WebSocket and file uploads.** Importing a file of the JetBrains HTTP Client or VS Code's REST Client brings its GraphQL requests with their variables, its `WEBSOCKET` and `GRPC` requests and its multipart bodies as what they are. Before, GraphQL and multipart came over as plain text and the others not at all. Their environments come along: import the folder, and each environment of `http-client.env.json` is there, with the values of `http-client.private.env.json` as secrets. `# @no-redirect`, `# @timeout 5` and the like become the request's settings, `# @prompt` asks when you send, and built-in variables such as `{{$random.uuid}}` get their TestPion names. **Export ▸ .http file** writes them too. In a Markdown page that runs, a block can start with `GRAPHQL <url>`.
- **Rate limits per client, and quotas.** A mock's rate limit can count each client, path or header value by itself (`60/min per client`, `5/10s per header X-Tenant`), or give a fixed number that never comes back (`100 total`), as the quota of a paid plan does.
- **Does your program try again?** A mock can fail each request the first times and then answer it (**Fail first** in the **Mock** tab, `testpion mock "My API" --fail-first 2`), so a retry is tested without chance. At the end it says how many requests were given up. With **Retry after** (`--retry-after 2`) the errors also ask to wait, and requests that come back sooner are counted.
- **GraphQL mocks have bad days too.** `testpion mock graphql` and the GraphQL services of a simulation take the faults of a collection's mock: errors, failing first, a rate limit, dropped connections. `--fail-status 200` puts the errors in a normal answer, as most GraphQL servers do, which a client that only looks at the status misses. Simulations also count the requests to GraphQL and MCP mocks. The Examples workspace has one to try: `testpion mock up pet-shop`, or **Start several mocks together**. In the app, **Mock options** beside the **Mock** button of a GraphQL tab has the same settings, and shows how many requests came and failed on purpose.
- **A load test that hits a rate limit says so.** When an API refuses requests with `429`, the results name the share and warn that the times are those of the limiter.
- **Monitor alerts say what failed.** The message of a monitor, by webhook or mail, names the first five failed requests with the reason (*Get order: expected status 200, got 503*), so you know what to look at before you open TestPion.
- **See whether your program waits.** A mock with a rate limit tells a client how long to wait. When the same request comes again too early, the Mock tab, a simulation and the terminal say so, and `testpion mock up shop --fail-on-early-retry -- npm test` fails the job.
- **Is it safe to send twice?** The new check **Safe to send twice** sends a request a second time, as a client does after a timeout, and fails when the answer is another one: the idempotency key was ignored, or the order was made twice. In the app, in test files and collections (`{ type: repeat-safe }`), and in monitors. Its sibling **Answers 304 when nothing changed** (`not-modified`) asks again with the `ETag` of the answer, to see that caching works.
- **Comments in a JSON body.** Write `// a note` or `/* … */` in the body of a request, or comment out a field for now. The comments are saved with the request and never sent, wherever it runs, and **Beautify** keeps them.
- **`--jq` on every command that prints JSON.** `testpion env list --jq ".[].name"` prints just the names, ready for a script, without jq installed.
- **Commands start faster.** A command such as `testpion collections` starts in about a fifth less time, which adds up in scripts, CI jobs and AI agents that run many of them.
- `testpion debugger capture` ends when a program writes `stop` to its standard input, so a script on Windows can stop it and still get the saved session.

**Fixed**

- A mock MCP server's **Tools** tab keeps your unsaved edits when you look at another tab or server, its YAML view shows an unchanged file with its comments, and **Generate with AI** no longer replaces what you typed meanwhile.
- Flow designer: the step panel takes a change saved in the Editor tab or pulled from git, instead of writing its old values back; a pending edit can no longer be written into another test file; changing a Start input keeps the other inputs' types and **required** marks.
- Settings: **Discard changes** discards, the two lists on Privacy accept a new line, the preview size can be cleared and retyped, and the assistant cannot be pointed at a workspace provider when there is none.
- A second bundle dropped while the import preview is open shows its own preview, and the Cookies window asks before an unsaved cookie is replaced.
- The Mock tab shows each collection its own settings; a saved gRPC call sends its client-key variable; closing a tab ends its WebSocket, Socket.IO, MQTT, Kafka or gRPC connection.
- Unsaved edits are asked about before they are dropped: a monitor being edited, a load test, evaluation or prompt tab that is not on screen, and the WebSocket mock definition.
- MCP tool arguments: a whole number too long for JavaScript (an ID such as 9007199254740993) is sent as text with every digit, instead of rounded.
- The **Pretty** view of an MCP tool result or resource shows long IDs with all their digits.
- MCP tool arguments: switching tools no longer leaves one tool's JSON in another's field, **Run** sends what is on screen, and a tool that was removed no longer leaves "This server exposes no tools".
- A saved evaluation run from its menu uses its own settings (not those of the open tab) and shows the cost estimate first, as **Run** does.
- AI testing: trying another reviewer on a sample scores the same sample; changing the id of a new custom metric keeps what you typed; **Connect a bot** asks before dropping changed settings, and saving keeps a description and timeout set in the file.
- The secret check before a commit, and exports, see a signing secret typed into the `key` of a `jwt` check, in test files and in saved requests, and replace it with `{{jwtSecret}}`.
- A check can tell two long IDs apart. A response with `9007199254740993` no longer passes a check for `9007199254740992`, and passes one for its own digits, when the expected value is written as text (`equals`, `not-equals`, `contains`, `jmespath`, `jq`).
- **Dependencies:** `js-yaml` 4.3.3 and `ws` 8.23.4, which close five high advisories.
- **Long ids keep all their digits.** An id such as `9007199254740993` is too long for a JavaScript number, and its last digits changed when TestPion read it: a test that took it from one answer (`extract`) asked for the wrong record in the next request. Now `extract`, **Save to variable…**, `testpion send --jq` and `--json`, and flows made from recorded traffic use the id as it was sent, and the JSON tree, the table and the downloads show it. In a script, `tp.response.json({ exact: true })` gives such numbers as texts; `tp.response.json()` stays as it is in Postman.
- **Debugger: importing a file while a filter hides every row** adds it to the session. Before, the import replaced everything you had captured. Saving and exporting also work while the filter hides all rows.
- **Debugger: the list keeps up with steady traffic.** While a program sent requests without a pause, the list, the counters and a search in bodies stood still until it stopped. The statistics of a full session (5,000 exchanges) are refreshed too, and a slow search no longer shows its result under the next search text.
- **Debugger breakpoints change only what you change.** When you edited the status or a header of a response held at a breakpoint, an image arrived empty and a large body was cut off. Now a body you did not touch goes on exactly as it came, and a URL that is not an address is named before you continue.
- Debugger: after Ctrl+click took a row out of a selection, **Delete** acted on that row. It acts on the rows that are still selected.
- Debugger: a rule that is refused, such as one with a wrong regular expression, stays open so that you can correct it. Before, the editor closed and your text was lost.
- Debugger: **Start a program through the proxy** takes arguments with spaces in quotes (`-jar "my app.jar"`), and a custom network speed that is refused stays in its dialog to be corrected.
- **Load tests of a collection** send the headers, settings and folder variables that the collection and its folders give, as a normal run does. Before they were left out, so an API that needs such a header answered every request of the load test with an error. The JMeter export has them too, with the collection's variables.
- **Copy as code**, exported test code and requests that a script runs (`tp.execution.runRequest`) fill in the variables of the folders around the request.
- **Collection docs** show the variables, headers and authorization of a GraphQL request, the description of a folder, and the headers that the collection and its folders add to every request.
- **Monitors:** the menu of a monitor that is paused for a while says *Resume*; it said *Pause*, and resumed it. The monthly cost of an evaluation that runs at set times is right (it was counted as if it ran every minute). Renaming the row of one environment asks for the monitor's name, and its *Enabled* switch, which did nothing, says where to pause it.
- **Load tests:** the *Pass if* rules are those the test was started with. When another tab was opened while it ran, its result was judged by that tab's rules, or not at all, and the report carried the other test's name.
- Tests written from an API definition, and by the fuzzer, keep a parameter that comes twice.
- **Git**, **Environments**, run charts and prompt versions: clicking quickly from one item to the next always shows the last one. A slow answer about the one before could replace it, such as the changes of another file.
- **GraphQL requests of a collection get what it gives.** Sent from the editor, a request set to inherit had no authorization at all, while the same request in a collection run did. Sending, **Introspect** and subscriptions now all use the authorization, headers, settings and variables of the collection and its folders.
- **GraphQL subscriptions keep their connection data.** What you type in the **Connection** tab is saved with the request, and sent in collection runs and test files too (`connectionParams`). Before, it was lost when you closed the tab.
- **Save as test** keeps all of a GraphQL request: its scripts, connection data, event stream and persisted queries. An HTTP request keeps a parameter or header that comes twice (`tag=a&tag=b`).
- **gRPC, WebSocket, Socket.IO, MQTT and Kafka:** what is saved in a collection can use the variables of that collection and its folders.
- **API definitions and datasets:** opening another file can no longer show the text of the one before, which **Save** would have written over it. Both follow changes on disk, such as a pull, and ask first when you have unsaved edits.
- **GraphQL mock:** after you introspect a changed schema the button says **Update mock** and gives the running mock the new schema. Before, it stopped the mock.
- Arazzo import: a parameter that is a list is sent as the API document says (`tag=a&tag=b`, or `tag=a,b`), no longer as JSON text.
- **History** and **Traces**: a slow answer to an older filter no longer replaces the newer list, and scrolling to the end no longer lists entries twice.
- **WebSocket, Socket.IO, MQTT and Kafka:** messages that arrive in the moment of connecting (a greeting, retained messages) are always listed, and a server that hangs up at once shows as closed.
- **Script packages:** picking another package asks before it drops edits that are not saved, and a package's code can no longer appear under the name of another one.
- **CSV files with a quote inside a cell** (`5" screen`) are read to the end. Before, the rows after it were missing without a word. A quote that is never closed is an error that names its line, and files that separate cells with semicolons (Excel in many countries) are read.
- Datasets: a `.tsv` from an address is split at its tabs, `\|` in a Markdown table is part of the cell, a row that starts with `--` is kept, and a SQLite query with very large numbers works.
- `.env` files: a Windows path such as `C:\new` survives an export and an import, a private key over several lines is read, and a comment after a value is no longer part of it.
- A session saved from the Debugger as HAR lists the query parameters, the cookies and the address of a redirect, which other tools read.
- HAR import: the fields of a form that a browser wrote encoded are not encoded twice.
- WSDL import: types of the same name in different namespaces, attributes, and elements that hold a text with attributes come over; only one branch of a choice is filled in.
- SoapUI import: a REST request that posts its query string does so. WireMock import: the stub with the highest priority answers, and a body of `null` or of bytes is handled. Mockoon import: a route that is switched off stays out.
- Importing a collection again after a request moved to a new folder does not add it a second time.
- Insomnia and Hoppscotch import: an OAuth 2.0 audience, redirect address and the way the client signs in are kept, and an OAuth 1.0 signature method that TestPion cannot make is named.
- **A cost limit for AI counts repairs too.** When an answer of the model has to be repaired, the limit of the run and of the day is checked again before the next call.
- **A database password with `@` in it is hidden completely** in the name of a data-driven run and in an error about the database. Before, the part after the first `@` could be read.
- An **a2a** step whose address holds a key shows the address masked in the trace. A **tcp** step fills in `{{variables}}` in the text that ends the answer (`read: { until: … }`).
- A monitor alert to Discord with a long list of failures is shortened, so Discord accepts it.
- A load rule with a broken number (`p95<1.2.3`) is refused. Before, it was accepted and never checked.
- **History shows and compares answers again.** Since 0.55.0 the text of an ordinary answer was not kept: opening it from the History said that it is no longer on disk, and comparing two different answers found no change in the body. New answers are kept; those of before cannot be brought back.
- **A History entry dropped on a flow** keeps its authorization, query parameters and form fields. Before, only the address as typed, the headers and a text body came along, and `Bearer {{token}}` lost the name of its variable.
- **Load tests through a proxy with a password.** The worker threads of a load test sent the masked password (`••••`), so the proxy refused them. They send the real one now.
- **A WebSocket that fails behind a proxy** is not tried directly any more to find out why; the error names the proxy.
- **Long numbers in JSON are shown as the server sent them.** An id such as `1234567890123456789` appeared as `1234567890123456800` in the **Pretty** view of an answer, after **Beautify** in a request, in JSON format and minify, in documentation, and in a request made from cURL, where the changed number was also sent.
- **Beautify** works on a body with `{{variables}}` inside texts. Before, it said that the body is not valid JSON.
- When an AI agent disconnects while it captures with the Debugger, the MCP server ends and puts the proxy setting of the computer back. Before, it kept running with the proxy on.
- cURL import: with `-G`, a `--data-urlencode` value that holds `&` stays one parameter, and encoded `-d` values are not encoded twice; the `;type=` and `;filename=` of a form part are no longer part of its value; line breaks inside a quoted body are kept; several `--json` make one document.
- Bruno export keeps the headers of a collection and of folders, a folder's description, a body that is a file, and `&` or `#` in a query value. Two environments with the same name in different groups, or a request called *Collection* or *Folder*, no longer overwrite another file, and an auth that Bruno does not have is reported.
- **Export to an `.http` file** writes the headers of the collection and its folders, cookies, the values of `:id` in a path, `&`, `#` and spaces in a query value, and the prefix of a token. Before, they were missing or broke the request. What the format cannot hold is listed.
- `.http` import: headers that are commented out are not sent any more, `Authorization: Basic user:password` becomes basic auth, and a body from a file with variables (`<@ ./body.json`) is taken from that file.
- Insomnia export and import keep `{{variables}}` inside GraphQL variables; the export left them in a spelling Insomnia does not read, or lost all variables when they were not plain JSON. Two environments with the same name in different groups both arrive, also in an OpenCollection (Bruno) export, where a request called *Folder* or a folder called *Environments* overwrote another file.
- **Fiddler sessions (SAZ)** open with compressed and chunked answers readable, with all cookies, and with images. Before, a compressed answer was a row of strange characters.
- The GraphQL mock answers only to `localhost`, like the other mocks, so a web page on another address cannot read it; and a request it cannot read gets an answer that says what is wrong, not *500*.
- Converting a script with thousands of lines from Postman, Bruno or Insomnia takes a fraction of a second. Before, the time grew with the square of the length (6,000 lines: 4 seconds).
- A HAR file of a browser or another tool opens in the Debugger with all its cookies, with JSON and text that is stored as base64, and with forms that are stored as fields. Before, only the last cookie was there and these bodies were empty.
- A stateful mock whose only example is one item (`GET /payments/7`) answers it. Before, it said *404* until the item was created.
- Hoppscotch import: the fields of a form (`x-www-form-urlencoded`) are imported. Before, the form was empty. An environment variable whose current value is empty gets its initial value, two environments with similar names keep their own secret values, and a file field no longer holds `[object Object]`.
- Bruno import: GraphQL variables with `{{x}}` outside quotes are kept. Before, all variables of the request were lost without a word. All messages of a WebSocket request come over (also from OpenCollection), not only the first.
- Insomnia import: a template tag that reads a variable, such as `{% hash 'md5', 'hex', _.secret %}`, uses its value. Before, it used the text `_.secret`.
- `.http` import: `QUERY` and methods of an API's own (`PURGE`) are read, and a line such as `>> ./answer.json` is no longer sent as part of the body.
- Yaak import: with several workspaces in one file, each keeps its own headers, authorization and environments. Before, those of the first were used for all. The variables of a folder come over as the folder's, requests whose folder is not in the file are imported instead of left out without a word, and the settings for redirects, certificates and the timeout are kept.
- Thunder Client import: a test or a *set variable* action on a list (`json[0].id`) or a name with a dash (`json.user-id`) works. Before, it broke the test script. *is JSON* no longer fails for every answer, and folders whose own folder is missing are kept.
- HTTPie import: a query that stands only in the address is kept. Apidog import: a `{{variable}}` in a path stays one, and an example that is a list is no longer written as `1,2` or `[object Object]`.
- Importing a `.env` file again keeps the values of the secret variables it adds. Before, the variables were added empty, without a message.
- A WebSocket mock whose reply is JSON stays JSON when the message it repeats holds quotes or line breaks.
- A monitor that compares its AI evaluation with the previous run finds that run also in a busy workspace. Before, after a hundred runs of anything else, it said that there was none, and a drop raised no alert.
- Insomnia import: an export of all workspaces brings the environments of each, not only of the first; requests whose folder is not in the file are imported instead of left out without a word; `{{ _.name }}` works inside gRPC and WebSocket messages.
- OpenCollection (Bruno) import: an environment that extends another one gets its variables. Before, they were left out.
- OpenCollection (Bruno) import: a file that is not valid YAML is named in the report. Before, a request was left out silently, and a broken environment stopped the whole import. GraphQL variables with `{{x}}` outside quotes are kept.
- Importing a file with two environments of the same name keeps both. Before, the second replaced the first.
- Debugger rules: a path rewrite no longer cuts addresses longer than 16,000 characters; find and replace leaves umlauts and accents of a page that is not UTF-8 intact; importing a hosts file with a hundred thousand names takes less than a second.
- A monitor that fails when you click **Run now** (or when an AI agent runs it) still sends its alert when the next scheduled run fails. Before, the failure you had seen counted as told, and the team heard nothing. A monitor of a prompt or agent evaluation is checked when you save it: an unknown environment or a wrong webhook is refused.
- A prompt monitor that allows a drop of 10 points no longer fails for exactly 10 (80% to 70%).
- A GraphQL mock with a long delay stops at once, and says so when its port is in use.
- **Nothing is cut off in a small window any more.** A long error of an MCP tool, a GraphQL, gRPC or HTTP call or a model ran past the end of its pane, without a scrollbar to reach the rest: it scrolls now. In a small window, or with a larger **UI scale**, buttons fell off the right side: **Execute** of an MCP tool, **Save** of a dataset, an API definition, a WebSocket, MQTT or Kafka connection, **Settings** and **Help** in the top bar. They move to a second line, and the search field gives way first. The gRPC settings, and the forms of an evaluation and of a model comparison, scroll when they are taller than the window.
- An MCP server that answers a call with an HTTP error: the error says what the server says, with the status and hints that fit it. Before, it showed the raw JSON of the answer and `CLIENT_HTTP_NOT_IMPLEMENTED`.
- A WSDL, JMeter or SOAP document, or a web page, that starts with many comments no longer freezes an import or a mock server.
- Importing two API definitions with the same title at once (v1 and v2 of one API) makes two collections. Before, the second changed the first.
- A double click on an MCP server, a GraphQL, gRPC or WebSocket request, an API definition or a dataset could open it in two tabs.
- **Undo** in a message works while a dialog is open. Before, the click went to the page behind the dialog and closed it.
- Saving a request (from cURL, a HAR file, a recording, or by an AI agent) keeps more secrets out of the workspace files: private keys, a Hawk key, the headers of a **Custom headers** auth, a password or an API key written into the address. It no longer replaces the token URL of OAuth 2.0, or `Bearer {{token}}`, with a new variable.
- Saving a request with a JSON body no longer changes the body: numbers with many digits lost their last ones, and the text was laid out anew.
- The check for secrets typed into an auth now also finds the private key of an OAuth 2.0 client and an AWS session token.
- While TestPion waited for an OAuth sign-in in the browser, a request to the waiting port with a malformed address could end the app. The page the browser shows now also says *failed* when the answer does not belong to this sign-in.
- A request exported to Postman whose auth Postman does not have is now exported as **No auth**. Before, Postman sent it with the credentials of the folder above.
- AsyncAPI export: topics, servers and messages with similar names (`orders.created`, `orders-created`) are no longer mixed up, a topic used on two servers names both, a variable in a host is a server variable, and a user name and password in a broker's address are left out.
- A replayed access log keeps query values such as `author=`, which were taken for credentials.
- AI features at the privacy level **metadata** no longer send the query values of a path.

## 0.62.0 — 2026-12-29

Safer screen sharing, requests that ask for what they need, and a calmer interface.

**New**

- **Hide secrets while you share your screen.** One click on **Hide secrets** in the status bar covers secret values, tokens and cookies everywhere in the window: answers, headers, fields, code editors, tooltips. Click a covered value to read it for ten seconds. Values of secret variables are found wherever they appear, also in the middle of a text. The switch is in **Settings ▸ Appearance** and the command palette too, and the next start keeps it.
- **Ask for a value when sending.** Write `{{?One-time code}}` in a request and TestPion asks for it as you send; `{{?Page|1}}` starts with a value and `{{?Country|NL|DE|US}}` gives a list. It works in HTTP, GraphQL and gRPC requests, and inside a variable. A question that names a secret hides what you type and keeps it out of the history and the logs. `testpion send` asks on the terminal, or takes `--var "?Page=2"`; an AI agent gives the answer in `variables` of `send_request`. Runs use the default, and say what is asked when there is none. Bruno's `{{?Prompt}}` works as it is, and Insomnia's `{% prompt %}` is now asked for instead of becoming a variable to set by hand.
- **The headers you did not write.** The **Headers** tab lists what TestPion adds to a request by itself (`User-Agent`, `Accept`, `Accept-Encoding` …) with the values, and a tick to leave each one out; for a folder or a whole collection too. cURL commands with `-H 'User-Agent:'` and Postman collections with switched-off system headers bring the choice along. `testpion send … -H "User-Agent:"` and `send_request` with `null` do the same.
- **Save any selected text to a variable.** Select a part of an answer, a header or a cookie, right-click and choose **Save to variable…**. The test script gets a line that finds the same place in the next answer, tried on this one first.
- **Check who signed a token.** The **JWT** tab of a response has **Verify signature**: give a shared secret, a public key, the address of a key set (JWKS) or the issuer, and each token says whether its signature is valid and why not. The **JWT valid** check has the same `key`, `testpion jwt` has `--key` and `--key-env`, and the `decode_jwt` MCP tool has `key`. Unsigned tokens, and tokens forged with a public key as the secret, are never valid. `testpion jwt --json` now also exits with 1 for an expired token, as it does without `--json`.
- **Why can the Debugger not read this program?** **HTTPS ▸ Programs that could not be read…** lists each program that refused TestPion's certificate once, instead of a failed row per connection: whether it does not trust the certificate or accepts only its own, which hosts, and what to do for that program (Firefox, Node.js, Python, Java, Git …). **Keep encrypted** lets it work while you capture. The HTTPS button shows how many there are. `testpion debugger unreadable <har>` and the `debugger_no_decrypt` MCP tool give the same list.
- **How many calls are left.** When a response has rate limit headers, its **Headers** tab says in plain words what is left and when it is full again ("12 of 5,000 left, full again in 58 min"), and a mark beside the status warns when a tenth or less is left or the server asks to wait. It reads the headers of GitHub, GitLab, Kong, OpenAI, Anthropic and the coming `RateLimit` standard. `testpion send -i` prints it, `--json` and `send_request` return it as `rateLimit`, and the new check **Rate limit left ≥** (`rate-limit`) fails before the server starts refusing.
- **Where the server spent its time.** A `Server-Timing` header is shown under the response's Timeline (**Inside the server**), printed by `testpion send -i`, returned by `--json` and `send_request`, and the new check **Server step ≤ (ms)** (`server-timing`) sets a limit for one entry, such as `db`.
- **Where am I in this JSON?** Pointing at a field of a JSON answer shows its path (`$.items[0].name`) in the lower right corner.
- **A flow survives the trip through Arazzo.** What Arazzo has no form for (waits, loops, conditions, scripts, SQL and AI steps, requests that no API definition describes) was written to the file but ignored when it was imported again. Now it comes back, with the same variable names. A step that starts a program comes back switched off, and one with a script says so, because the file may be someone else's.
- **Download** of data kept out of git, in the Git view, shows how far it is and has **Stop**. It is also in the status bar's list of what runs, and ends when you open another workspace.

**A calmer, clearer interface**

- **Home** is shorter: smaller start cards with one line each, in one colour, and the items you worked on last come before the statistics.
- **Settings** lists its sections at the side, in groups, instead of thirteen tabs in a row.
- **The status bar** shows what matters while you work. Technical details (how secrets and history are stored) are in a tooltip, and "0 MCP servers connected" and "Idle" are gone.
- A flow step's panel no longer cuts off its fields at the right edge, and **Delete step** stands out less than the everyday actions beside it.
- Charts no longer label two lines with the same number ("1 ms" twice), and large numbers have thousands separators.
- In a trace, each step's time has its own column instead of lying on the bars.
- The result of a prompt has even tiles, and its actions are on a line of their own. The Debugger's header has room around it, and its notes no longer break in the middle of a word.
- In an environment, Name, Group and Color are on one line.

**Fixed**

- **Security:** the package that makes the Debugger's certificates (`node-forge`) is updated to 1.5.0, which fixes seven published weaknesses, two of them rated high.
- AI suggestions: a check that a field is `null` works (it always failed), a test the model writes is no longer put inside a second test that always passes, and a good answer is no longer lost when the model's attempt to improve it is cut off or comes back in the wrong form.
- The **Design** tab of an API definition opens when a schema has a `%` in its name; renaming a schema also changes the references that spell its name another way (`Order line` and `Order%20line`), and it can no longer be deleted while such a reference uses it; and moving an operation to another path keeps the shared parameters of the old one.
- The preview of an AsyncAPI document shows every message of a channel (of several without a name only the first was there), names them after their key, and shows what the application does on a channel with a `/` in its id. Importing such a channel brings its messages along; they were missing.
- Code made from a request (cURL and the other languages) keeps the `User-Agent` you wrote; it was left out.
- A cURL command with `-H 'X-Name;'` (a header without a value) keeps that header, and `-H 'X-Name:'` no longer adds an empty one.
- Importing a JMeter plan: assertions and extractors on response headers work (they never found anything), a negated assertion with several texts fails when any of them is there, patterns that start with `(?i)` and texts with `${variables}` work, *expected null* is kept, values the plan holds encoded are not encoded twice, and a request rate that was imported is no longer reported as missing. A pattern JavaScript cannot read is named in the import report instead of failing on every request.
- In the flow designer, removing or duplicating several steps without a name could remove or copy the wrong ones; and what waited for such a step waited for another one after a step was added before it. Both are fixed.
- A flow step that no longer waits for a condition no longer keeps the condition's branch (`when:`).
- Updating an API definition from real traffic: a new enum value goes into the right response when its status is written without quotes (it made a second one), a type that allowed null still does, `null` is added to the allowed values as well, a new response of a Swagger 2 file is written in Swagger 2's form, and a response kept in `components` is updated there.
- Importing a big collection again to update it is about a fifth faster.
- Comparing two responses no longer counts the headers of a rate limit as a difference; they change with every call.
- Importing an Arazzo file: two workflows whose ids differ only in case no longer overwrite each other's file, a value with a slash or a space in a path is encoded, JSON with a `type` of its own (`{ "type": "text" }`) is sent as it is, and a file that is not well meant can no longer change the objects of the app itself or add lines to a script.
- API fuzzing no longer reports a field that may be a text or a number as wrongly accepted, and a very large `maxItems` no longer uses up the memory. Tests made from its findings keep a body that has a `type` of its own.
- An OpenAPI overlay on a definition with YAML anchors changes only the place it names, not every place that shares the anchor.
- An API definition with a `%` in the name of a schema can be opened and checked.
- SQL metrics on PostgreSQL refuse a function whose name is written with Unicode escapes (`U&"…"`). It got past the check for functions that read files or sleep.
- Exporting a flow as Arazzo picks `/pets/mine` before `/pets/{petId}` whatever their order in the API definition, a path with a stray `%` no longer stops the export or the import, and values extracted by header, regular expression and the like no longer come out as `[object Object]`.
- A finished download is no longer thrown away when a virus scanner holds the new file for a moment. One that the app's end or a crash interrupts leaves no file that git would offer to commit.
- A download that is refused at its first bytes no longer leaves its temporary file behind.
- Compressed datasets (`.csv.gz`) can be downloaded from servers that label them as compressed; they always failed the size check. A reference (`.ref`) that was renamed still finds its data under a folder address.
- Downloading one file no longer reads through every other dataset kept by reference first.
- A `.ref` file whose `source` is not text no longer replaces the Git view with an error.
- An embedding model's answer without numbers is reported as an error and asked for again; it used to be kept, and every later similarity check with that text failed until the app was restarted.
- After the computer's clock was set back, a burst of saves is one earlier version again, so it no longer pushes out the older ones.
- A browser step no longer waits until its timeout after a `goto` to a place inside a page that has just finished loading.

## 0.61.0 — 2026-12-24

**Whole-code review: fixes.** A review of the whole code found about a hundred problems, most of them small. These are the fixes, each with a test. The first section lists what behaves differently from 0.60.1.

### MCP servers are part of a collection

- The Collections sidebar no longer has a separate **MCP servers** section. A server sits in a collection and a folder, beside the REST, GraphQL and gRPC requests it goes with, and is opened, dragged, moved, renamed and marked for git like them; its row says when it is connected. Saving a new server asks for its collection and folder in the same dialog as every request.
- **Your servers move by themselves.** When the app opens a workspace, servers without a collection go into the collection **MCP servers**, each in a folder named after its old folder. Everyone on a team gets the same files, so there is nothing to merge. The command line reads older workspaces as they are.
- Deleting a folder or a collection now takes the MCP servers in it along (they used to stay in the list); Undo and **Recently deleted** bring them back with it. **Export with everything it uses…** on a collection includes them.

### One interface

- **Save** is the same button in every editor: it is off while there is nothing to save, and Ctrl+S now also works in Load, Evaluations and the AI Playground. Ctrl+Enter invokes a gRPC call.
- The ⋯ of an open request is the full menu of its row in the sidebar (rename, duplicate, move, delete, git …), for REST, GraphQL, gRPC and WebSocket. The extra *Test* buttons and the second ⋯ of an MCP server are gone: **Save as test…** is in that menu.
- A saved WebSocket connection, gRPC call, load test or prompt no longer opens as already changed.
- Ctrl+W and **Close tab / other tabs / all tabs** work in every view with tabs; **File ▸ New** and the palette's **New …** open a new tab; a saved item's tab can be renamed.
- **Recently deleted…** is in the menu of every list whose items it keeps (tests, prompts, load tests, evaluations, monitors, bots, providers). **Delete all** in a list's own Recently deleted deletes only what that list shows; it used to empty the whole trash.
- Lists that had no filter, row menu or empty message have them now: evaluation runs, metrics, RAG questions, environments, providers, collection variables. A filter without a match says so instead of "nothing yet". API definitions and datasets can be dragged onto their folders.
- One name for each kind of request in every menu, and one switch, one checkbox and one error box in every dialog. Dialogs have **Cancel** or **Close**, in the same place, and ask before they drop what you typed.
- Settings ▸ Storage has its **Save settings** button.
- Ctrl+Shift+S downloads an output again after the first save (it answered "No output here to download").
- Messages no longer lie on the buttons of an open dialog, and pressing one leaves the dialog open. A collection and a folder show the git mark of a changed MCP server, gRPC call or connection inside.
- **Stop** ends whatever is running, everywhere, an MCP tool call included. A failed gRPC call is explained like a failed HTTP request. A certificate turns red at 14 days in every view.

### New

- **GraphQL answers in parts.** A query with `@defer` or `@stream` is answered in parts: Response shows them put together, **Parts** each one with when it came, and checks and scripts read the whole answer. A connection that ends before the last part is an error, not a shorter answer.
- **GraphQL subscriptions over server-sent events** (graphql-sse), chosen in the **Connection** tab; `subscriptionTransport: sse` in a test file, `testpion graphql-subscribe --sse`, `sse: true` for `graphql_subscribe`. The first events of a subscription are no longer missing from the list when they come at once.
- **Traces of your AI application:** `testpion rag import --listen --grpc` also takes them from an exporter set to gRPC, and `--join-conversations` (a checkbox in the import dialog) makes one record of all traces of a conversation, with its turns in order. **FTP over implicit TLS** (port 990): `implicit: true` in an `ftp` step.
- **Saved AI prompts from another workspace:** *Shared from another workspace…* (and `testpion workspace share --kinds prompts`) now lists another team's saved prompts too: run them, save them as tests, or duplicate them to change your own copy.
- **Data kept out of git comes with one click:** a dataset tracked by reference (`x.csv.ref`) is downloaded from its web address with **Download** in the Git view or `testpion git large --fetch`, and checked against its checksum.
- **Fewer embedding calls:** a text that was embedded already while the app or a run is open is not sent again, so checks that compare the same reference answer cost less and finish sooner.
- **Client certificates for protocol steps:** `clientCert: { certPath, keyPath, caPath, passphrase }` on `tcp`, `redis`, `nats`, `amqp`, `stomp`, `kafka`, `ftp`, `ldap` and `mail` steps, for servers that ask for one (mutual TLS) or whose certificate comes from a private authority.
- **NATS JetStream:** a `nats` step publishes with `jetstream: true` and waits until a stream has stored the message, and `consume` reads a stream (from the start, the last message, a sequence or a time), with a consumer of its own or one of yours.
- **A saved load test runs in CI:** its ⋯ has **Run in CI…**, and `testpion ci … --load-test <name>` does the same. `testpion load --junit <file>` writes the verdict as JUnit. **A saved prompt** has **Save as test…** in its row's menu, and **a custom metric** shows its git history, stage and discard.
- **Agents that speak A2A (Agent2Agent).** An agent is a provider of the new kind **A2A agent**: talk to it in **Try a Prompt**, evaluate it, and run security tests against it. A flow has an `a2a` step (**A2A agent** in the designer), and `testpion a2a card` / `a2a send` read an agent's card and talk to it. Versions 1.0 and 0.3, over JSON-RPC and HTTP+JSON.
- **Mocks from a WSDL and from AsyncAPI.** An imported SOAP service has an example answer and a fault for every operation, and the mock server tells the operations apart; `testpion mock service.wsdl` serves one without importing it. `testpion mock ws chat.asyncapi.yaml` (in the app: **Mock** in a WebSocket request) plays the WebSocket channels of an AsyncAPI document. A WebSocket mock can have a conversation for each path (`paths`).
- **Connect.** A gRPC call can use the Connect protocol (connectrpc.com) over plain HTTP: **Protocol** in the call's Settings, `connect: true` in a test file and for `grpc_call`, `testpion grpc --connect`. The command line also has `--web` now. **Save as test** keeps gRPC-Web, which it used to drop.
- **Cookies of one environment.** **Own cookies** in an environment's editor keeps its cookies in a jar of its own, for tenants or users that share a host. See [Cookies](/api-testing/cookies#cookies-of-one-environment).
- **Earlier saves.** TestPion keeps the version of a file before each save, on this computer, for 30 days, also without git and before a commit. An item's menu has **Earlier saves…** (in a git repository it is in the **Git** submenu): compare a version with now and restore just that item, with Undo. On the command line `testpion git history <item> --saves` and `git restore <item> --rev save:<id>`; for agents `git_history` with `saves`. A variable you make secret leaves no copy of its value behind.
- **Repair.** `testpion doctor` now checks whether the workspace files are whole: files that do not read, conflict marks, ids used twice, items in a folder or collection that is gone. `doctor --fix`, **Repair files…** in Problems and the MCP tool `workspace_check` repair what has one right answer, and can be undone.
- **Sign in to remote MCP servers.** A server that asks for a sign-in (OAuth) is offered it at Connect: its page opens in the browser, and the token is kept in this computer's secret store and renewed. `testpion mcp --server <name> --sign-in` does it from a terminal; a client id and secret signs a pipeline in without a person.
- **Webhooks in a flow.** A `webhook` step opens an address on this computer for another system to call (`listen: true`), and a second one waits for the call, picks the one that matches, reads its fields and checks its signature (GitHub, Stripe, Slack, Standard Webhooks, or a header of your own). See [Webhook steps](/test-runner/protocol-steps#webhook-steps).
- **One look at what a workspace asks for.** The first time you open a workspace that starts programs, or whose scripts read secrets or send to other hosts, TestPion says so, and **Settings ▸ Privacy & Security** lists all of it with where it comes from: allow one, or all at once. `testpion trust review [--allow]` does the same on the command line, and agents see it in `trust_status`.
- **A time limit for a whole run.** `--max-duration 10m` (or `maxDuration: 10m` in a suite) stops a run that takes longer, runs its clean-up steps, says which step was running and fails.
- **A check before the run.** `--require <url or host:port>` (or `requires:` in a suite) does not start the run until what it needs answers, with `--require-wait 60s` to give it time to come up; what is not up is named once, instead of every test failing.
- **`--resume` goes on where the run stopped.** The variables, responses and branches of the steps done before are taken over, clean-up steps run again, and steps that waited for the interrupted one run instead of staying skipped. Secrets are never stored in results: they are named, to be given with `--var`.
- **Redirects.** The Timeline of a response lists each redirect that was followed, with its status and time; so do `testpion send --json` / `-i` and `send_request`.
- **Maximum response size** in a request's settings (`settings.maxResponseBytes`) stops a longer download and fails the request.
- **Images, PDFs, sound, video and bytes.** A response that is not text is shown as what it is: an image with its size in pixels, a PDF in a viewer, a sound or a video with controls. **Hex** shows the bytes of any body, a page at a time.
- **Choose the file of a body.** A binary body and a file field of a multipart form have a file button. A file inside the workspace is written as `{{workspaceDir}}/…`, so the request works on every computer.
- **Bulk edit** is in every table of names and values, not only the query parameters and headers. It leaves out secrets (they are never shown as text) and values with a line break, and keeps them as they were.
- **Runnable documentation.** The `http` blocks of a Markdown page run: with a **Run** button under each in a collection's and a request's Docs, and with `testpion test guide.md` or `"docs/**/*.md"` in CI, so an example that went wrong fails the build. `# @expect`, `# @extract` and `# @name` above a request say what must hold and what later blocks use.
- **AI completion in scripts.** Alt+\ in a script editor suggests what comes next as grey text; Tab takes it. By default nothing is sent until you press the key; **While I type** and **Off** are in Settings ▸ AI Assistant.
- **Improve a prompt from its failing cases.** *Improve with AI…* on an evaluation (and `testpion eval optimize`) rewrites the prompt, runs each rewrite on the same cases and saves the best as a version; your prompt stays until you make it current. Cases held back from the model catch a rewrite that only learned the examples.
- **Consumer contracts (Pact).** A Pact file is a test file: `testpion test pacts/web-orders.json` checks that a provider still answers what its consumer reads, with provider states. *Export ▸ Pact contract* writes one from a collection's saved examples. Files in git, no broker.
- **Bitbucket Pipelines and CircleCI** in *Run in CI…*, `testpion ci` and `ci_config`.
- **Results in Xray and TestRail.** A tag such as `xray:SHOP-12`, `requirement:SHOP-3` or `testrail:C123` on a test goes into the JUnit report as the property their importers read.
- **Load tests against a trend.** `testpion load … --baseline last:5` compares with the median of the last five runs of the same test, so one odd run does not decide.
- **Could it be chance?** Comparing two versions or runs of an evaluation says whether the difference is larger than chance explains.
- **Tests for k6, Playwright and pytest.** A collection exports as test code with its checks (`testpion export … --format k6|playwright|pytest`), and the Code panel writes one request the same way. Secrets are never in the file.
- **Import from SoapUI, WireMock and Mockoon.** A SoapUI project comes over with its requests, test cases, properties and assertions; the stubs of WireMock and Mockoon become saved examples a mock server answers with.
- **OpenAPI over several files.** Import the folder (or, in the CLI, the main file) and the files it points at are read with it.
- **Would these checks notice?** The Tests tab breaks the answer on screen in the ways APIs break and lists what your checks and test scripts would let through, with checks to add. `testpion lint checks <collection>` does it for a collection (`--min 80` for CI).
- **Your own lint rules for API definitions.** A `.spectral.yaml` in the workspace (an existing Spectral ruleset works) adds rules, turns built-in ones off or changes their level, in the Lint tab, `testpion lint openapi` and for AI agents.
- **Injection probes in security tests.** Harmless values in parameters and text fields show whether an API handles them as text: no server error, no database error, no expression worked out, no system file.
- **Team secrets.** A team can keep secret values in git with the workspace, encrypted: one key, entered once on each computer or given to a pipeline as `TESTPION_TEAM_KEY`. In the app under an environment's variables; `testpion secrets team` on the command line.
- **TypeScript in scripts.** Request, collection and flow scripts, script packages and script metrics may use types; they are left out when the script runs.
- **TestPion in VS Code.** An extension (a `.vsix` with each release) lists and runs your tests in the Test Explorer, shows failed checks at the test, marks mistakes while you type and switches the environment. It uses the command line, which has `testpion test --list` and `testpion lint tests --stdin` for it and for other editors.
- **Two more kinds of AI provider.** OpenAI Responses (the API of OpenAI's newest models) and Google Vertex AI (Gemini in your own Google Cloud project, with a service account's key).
- **Evaluations at half the price.** `testpion eval run <name> --batch` uses the batch APIs of OpenAI and Anthropic: the answers come within 24 hours, most within one, and an interrupted run is picked up by the same command.
- **Ask AI about anything.** The menu of every item (an environment, a dataset, a monitor, an MCP server, a trace, a saved capture and the rest) has **Ask AI about this…**: what it is, what it does and what looks wrong in it, or your own question. Secret values are left out, and you see what will be sent first. In a terminal: `testpion ai run explain-item --item <kind>:<id>`. (`environment:<id>` now names that environment in every command; the id was dropped before.)
- **API definitions designed by their fields.** An API definition has a **Design** tab: paths, parameters, bodies, responses and schemas as fields, with Undo, and **New API definition** in the list's menu starts one from nothing. Every change is made in the document itself, so its comments and order stay, and a change that would break it is refused with the reason (a schema that is still used, a parameter the path does not have). `testpion openapi edit` and the MCP tool `openapi_edit` make the same changes from a list. OpenAPI 3; Swagger 2 is edited as text.
- **Browser steps.** A `browser` step of a flow fills in and clicks on a page in the installed Chrome or Edge and reads what it shows: sign in on a page, or check that an admin screen shows the order the API made. Elements are named as you see them (`click: Sign in`), nothing has to be waited for by hand, and a failure keeps a picture of the page.
- **Kerberos sign-in.** Choose **Kerberos** under Authorization for a server of your company network: TestPion signs in as you, with your Windows domain account or your `kinit` ticket. Nothing is filled in or stored.
- **RAG test sets from PDF files.** The text of a PDF is read in page order with its headings; a scan or an encrypted file is left out and the run says why.
- **Recover a damaged history.** When the history database was damaged and set aside, **Recover** (in the message, in Settings ▸ Storage, or `testpion history recover`) brings back the requests, runs and traces that can still be read.
- **A deleted folder of tests goes to Recently deleted** as one entry, however many files it has, and comes back whole.
- **A second window.** Open another workspace beside the one you have (**Open in a new window** in its menu): each window has its own tabs, environment, servers and monitors, and the window's title names its workspace.
- **Keep running after closing the window** (Settings ▸ Appearance; Windows, Linux): monitors keep their schedule and mock servers keep answering, with an icon beside the clock.
- **Test versions.** Settings ▸ About ▸ **Versions to offer** can include beta versions, and the documentation says how to go back to an earlier version.
- **The Running list is complete.** It now also has webhooks of flows, data runs, terminals, calls in progress and the monitors on a schedule.
- **MCP Apps.** A tool whose server has a page for it shows that page with its result, on the tab **App**, with every message between the page and the host beside it. The page is isolated: it cannot see the app, and it reaches only the sites its server declared. The server check (`testpion mcp --check`) tests these pages, and a mock can have one.
- **Find MCP servers in the MCP Registry.** Search the public registry from a new server's settings, the commands or `testpion mcp --search`, and take a hit over as a server: what it needs becomes a variable, never a key in a file.

### What behaves differently

- **Values that come from outside are text.** A `{{placeholder}}` inside a response value, a webhook field, a dataset cell or a value a script set is no longer resolved, so a response or a data file cannot read your secrets. Variables you define yourself still nest ([a variable inside a variable](/api-testing/environments#nesting)); a script that built a value from a placeholder uses `tp.variables.replaceIn`.
- **Saved secrets belong to one workspace.** A cloned or new workspace whose environment has the same id no longer finds the secrets of another. The workspaces in the app's list keep theirs. A workspace you only ever used from the command line sets its vault secrets once more (`testpion secrets vault set`); see [Secrets](/security/secrets).
- **Redirects to another origin** no longer carry the request's Cookie, API key, custom auth headers or AWS session token, unless "Follow Authorization header" is on.
- **Checks that passed without checking.** The contract check follows a response or request body written as a `$ref`, and `tp.expect(...).to.have.keys` / `.members` are exact as in chai (`include.keys` for a subset). Such a check may now fail.
- **CSV cells** such as `00501` and `1.50` stay text.
- **Load results.** Percentiles include requests that got no answer; delays and other logic steps of a flow no longer count as requests; a stopped test exits 3 and stays out of the history. Compare with an older baseline with this in mind.
- **AI agents.** File actions of the MCP tools `debugger_session`, `debugger_rules` and `flow_timeline` write only new files under `exports/` and read only inside the workspace.
- **`llm-judge` without a judge** uses the model of the AI settings, or fails with what to set; it no longer uses the mock.

- **Webhooks.** A flow without `expose.inputs` refuses a field that names a variable you already defined (`400`), so a caller cannot replace `{{baseUrl}}` or a token. Declare the input to allow it.
- **Mail steps** do not send a password without TLS to a server outside your network. POP3 and IMAP switch to TLS by themselves when the server offers it; `allowClearPassword: true` is the way around.
- **`similarity` by embedding** needs a provider (its own, or the evaluation's judge). It used to score with the mock.
- **Cookies** for a domain many owners share (`co.uk`, `github.io`) are refused, as in a browser. Cookies, values set by scripts, and the approvals of monitors and Debugger rules belong to one workspace folder: a second clone starts without them.
- **A request two people moved to different folders** is a conflict to settle; it used to stay where you put it without a word.
- **Host addresses** in Settings count for "local hosts only": a local-looking name that points elsewhere is remote.

### Unsaved work

- **View ▸ Reload** asks before it drops unsaved work, and so does closing a GraphQL, WebSocket or gRPC tab that was never saved.
- Test files, collection settings, settings and typed secret values are no longer lost when you visit other views. Opening another workspace, closing the window, quitting and installing an update ask first.
- Closing a tab with unsaved changes asks first, with the same dialog everywhere; a dialog with typed input asks before Escape, × or a click outside closes it.
- Close Tab (Ctrl+W) acts on the tab you are looking at; in the terminal it goes to the shell.
- Choosing a command in the palette with Enter no longer also answers the question that command asks.
- Text typed while a save is in progress stays marked unsaved, and a save that finishes after you switched tabs no longer touches the tab on screen.
- Each open request tab has a draft of its own, and a full browser storage is reported.
- Undoing an AI proposal leaves alone what was edited since it was applied, and says so (`testpion ai undo --force` puts the old content back all the same).
- **Saving an evaluation no longer deletes its prompt versions.** Saving a version left the open tab marked as changed, and Save there wrote the evaluation back without the versions made since it was opened (and without its baseline run).

### Workspace files and git

- Moving a test folder into itself, or a file onto another, is refused instead of deleting files.
- The one-click secret fix no longer leaves a collection variable that refers to itself.
- The cleanup keeps saved responses and runs while the history database cannot be opened.
- Environments whose file is not named after their id save, reorder and delete correctly; a copied collection file gets an id and a file of its own.
- Secrets saved by the app and by its MCP server no longer overwrite each other.
- Switching to a local branch with a slash in its name no longer creates a second branch; pull never restores an older stash of yours, and says so when your changes are still stashed.
- Merges keep both rows of a variable listed twice, and a request moved by one person and edited by another ends up once. A conflict where one side deleted the file can be settled either way.
- Undoing a git operation keeps a copy of what it replaces, so later edits can be brought back.

### Smaller fixes

- A suite run in the app or by an AI agent runs its `setup:` and `teardown:` files and keeps its `timeoutMs`, as on the command line; `lint-tests` knows these keys.
- `testpion mcp --server` and the agent tools that use a saved MCP server fill in its `{{variables}}`, as the app does.
- AWS signatures are right for paths with characters such as `(`, `!` or `:`, and for paths with an empty segment.
- Near the cost limit of a judge, the next call waits for the ones in flight, so the limit is passed by one call at most.
- The app, its MCP server and the command line take turns writing saved secrets.
- An XML Schema check of a long repeated list no longer gives up ("too ambiguous").
- A STOMP `subscribe` leaves the messages it does not take with the broker.
- `testpion load --json -` prints to standard output; it wrote a file named `-`.
- An AI agent cannot export a JMeter plan with credentials in it.
- `testpion secrets vault set <name> -e <environment> -w <workspace>` works: an option typed after a subcommand (`-w`, `-e`, `--json`) was taken by the command it belongs to (`secrets`, `flow`, `datasets`, `test`) and lost.

### Runs and scripts

- A run no longer hangs when steps wait for a step that is filtered out, misspelt or written later; a run that is cancelled or bails ends with its summary.
- `await new Promise((r) => setTimeout(r, ms))` in a script really waits (up to 10 s); a script or async test that never finishes says so instead of passing.
- `tp.sendRequest` with a uuid or timestamp in the request sends one request per call; `set` after `unset` ends as written; a script cannot leave altered built-ins behind for the next one.
- `tp.execution.runRequest` obeys the same host allow-list as `tp.sendRequest`, and scripts that may not read secrets no longer see them through `tp.request`.
- A dataset link has a time limit (60 s) and a size limit (64 MB).
- `--baseline last` of a load test no longer takes a run that was stopped halfway.
- Data runs, the monitor scheduler, the MCP and GraphQL mocks end cleanly on the signal a CI server or `docker stop` sends, not only on Ctrl+C.

### Security

- Security updates of the packages inside TestPion: Electron 44.13, the HTML and XML readers, the certificate library and the web server of the MCP server.
- The network policy also covers OAuth addresses, gRPC targets and proxies, and body files obey the local-files rule of a shared server.
- HTTP Debugger: a device on the network can no longer reach this computer's own services through a nested tunnel.
- Only http and https addresses are opened in the browser; a `testpion://` link can only open an item; a crafted workspace id cannot name files outside the app folder.
- Local only, the privacy level, redaction and the usage view cover every model a check asks, embedding models included. The older RAG checks fence the text they judge.
- Code snippets: quotes, `$`, `%`, `&`, `|`, backticks and `#{}` in a value can no longer run as code in the cmd, PowerShell, PHP, Ruby, Kotlin, Rust and Swift snippets.
- HAR import turns tokens, API keys and cookies into variables to fill in; the CLI masks workspace secrets in a load test's sample log; the HTML report escapes every field.
- The MySQL driver (mysql2) is updated to 3.25, which fixes a published security advisory.

### Requests, imports and API definitions

- Checks: the expected value keeps exactly what you type (`0.05`, `200 OK`), a JSON Schema can be typed in place, and the XML Schema check takes the XSD text or a file.
- `openapi diff` reports changes inside `allOf` and removed `oneOf` / `anyOf` variants; editing a component schema takes effect at once.
- cURL import reads browser escapes (`\u0021`), `-XDELETE`, `-d @file`, `-T`, `-d` with `--data-urlencode`, and no longer takes an option's value for the URL. A malformed `fetch(…)` paste gives an error instead of freezing the app.
- OpenAPI import lists references to other files instead of failing, and reads Swagger 2 form parameters; Bruno import keeps all OAuth 2 fields; damaged Postman, Insomnia and HAR files import what they can.
- Code snippets send a JSON body exactly as written, and multipart forms are in the axios, Go, Ruby, Rust and Swift snippets.
- NTLM, Digest with several schemes, AWS signing of file bodies, cookie name prefixes, `CONNECT` to IPv6 addresses, and tokens cached per set of credentials.
- The debugger closes the server connection when the program leaves, and no longer holds very large WebSocket frames in memory. The recorder passes event streams on as they arrive.

### Evaluations

- The judge budget counts failed calls and calls in flight; claim verdicts are matched to their claims by text.
- Metrics where lower is better count the right way round in the evaluation matrix and the regression report.
- Lexical metrics work in every script (Bengali, Hindi, Arabic, Chinese, Japanese, Thai); SQL results compare large whole numbers exactly; `no-leak` no longer takes timestamps for card numbers; a judge score of 85 is 0.85.
- A streamed answer is not requested again after text arrived, and a Retry-After over a minute fails the call instead of holding the run.

### Command line and app

- Earlier load tests are listed by `testpion history load`; `testpion load-history` still works.
- `load --json` prints the JSON envelope and `--jsonl` a line per second; `--json <file>` still writes the file. Numeric options, reporters and baselines are checked before the run starts. `test`, `run-collection` and `load` stop cleanly on SIGTERM.
- Load tests limited to local hosts refuse redirects to remote hosts; final results keep the whole test's chart.
- Switching workspace stops what still runs in the one you leave; the Running list shows load tests and fuzz runs.
- The response panel remembers the chosen tab per request; the Debugger's actions always apply to the selected exchange; unticking a row in a flow step no longer deletes it.
- Keyboard: hidden buttons appear on focus, Delete closes the focused tab, Alt+arrows stay with the field while typing.
- On macOS, a test file can be renamed when only the case of its name changes ("exists already" was the answer). When git refuses a pull, the message always has the line that says why.

## 0.60.1 — 2026-12-13

- **Fix: `testpion test --changed` in a folder git spells differently.** When the workspace folder was opened by another spelling of its path than git reports (a Windows 8.3 short name such as `RUNNER~1`, a linked folder, a `subst` drive), every changed file was taken to be outside the workspace and nothing ran. The changed files are now asked from git relative to the workspace folder.

- **Review of the 0.60.0 code: fixes.** A full review of what 0.60.0 added found the problems below; all are fixed, each with a test.
- **Fix: `type: kafka` with `produce:` / `consume:` or `brokers:` now runs as the Kafka step.** It was read as the older realtime test over `kafka://`, so the documented step failed or ran without `registry`, `sasl` and `consume.match`. A test with `send:` / `subscribe:` stays the realtime test. The aliases `jms`, `rabbitmq`, `valkey`, `ftps` and `email` no longer fail `lint`.
- **Kafka step.** A read in a given `groupId` continues from where that group stopped and moves the group only past the messages the step read; TLS trusts the certificate authorities of Settings; every broker connection, including the addresses brokers advertise, goes through the network policy; credentials written in a broker address are not repeated in an error.
- **RabbitMQ, STOMP, NATS and Redis steps.** STOMP: reading a queue no longer takes messages the step does not return, a line break or NUL in a header is refused, and a refused `send` without a receipt fails the step. AMQP: a message over 64 MB is refused instead of buffered, and `get` ends its consumer before it acknowledges. Redis: a large reply in many pieces is read once, not from the start with every piece. A password with `/` in it is no longer shown when a URL cannot be read. A `forMs` that is not shorter than the step's time limit is refused with advice.
- **Production guard.** An AMQP `declare` (unless passive), a Kafka read in a given group and a NATS subscription in a queue group now count as changing data and ask first.
- **Mail step.** A message with broken HTML can no longer freeze a `fetch` or `waitFor`; a certificate refused after STARTTLS fails at once and is checked against the address of the url; unusual headers, character references and nested boundaries are read; the password stays masked when a server repeats the AUTH command; a server that sends without end is stopped at a limit; an IMAP delete without UID EXPUNGE says `expungedAll: true`.
- **LDAP and FTP steps.** Variables in an LDAP filter are filled in as values after the filter is read, so a value with `(`, `)`, `*` or `\` cannot change what the filter asks. An entry too large to read is reported as that. An FTP passive reply with an impossible port is a failed result. A refused url is shown without its password.
- **Access-log replay.** `{{…}}` in a logged path is sent as text and never filled in from a variable or secret of the workspace. Long, sparse logs send every request (rates were rounded down to nothing). Logs are read within bounds; a request dated more than a year from the others is left out and reported; a base URL with a query is refused.
- **JMeter export.** An API key in the query of a request with a body stays a variable; credentials in query values, form fields, more headers and `user:password@` addresses are not written unless secrets are asked for; each credential gets its own variable; a pause that is not a number is named in the notes.
- **OAuth 2.0.** DPoP with an issuer (no token URL) signs the token call and the request with one key; a server that answers with a plain Bearer token gets a Bearer request; changing the DPoP key asks for a new token. An https issuer that names a plain-http endpoint is refused; PS256 assertions use the standard salt length; a device code is polled once a second at most.
- **Checks.** `spans`: a name or attribute that is a path (`/users/active`) is compared as text, a malformed trace export no longer stops the run, and numbers given as text count. `xml-schema`: every risky pattern runs with a deadline; schemas in other folders find their includes; circular imports, groups that recur through an element and long repeated lists are handled.
- **OpenAPI.** An overlay `update` with a `__proto__` field is refused (it could change every object of the app), as is a target whose filter holds a pattern that can take minutes; saving a result over another definition asks first. Sequence fuzzing no longer changes or deletes a resource whose id is only a guess, and from an agent a stateful run needs `includeDelete`. The API diff reports a proto type changed to another type with the same last name.
- **Mocks.** WebSocket mock: stopping no longer waits for a client that does not close; a page of another site is refused unless the definition names it in `origins`; binary messages are echoed as binary; an empty `every.send` is a mistake in the definition, not a crash. gRPC mock: a bidirectional stream is answered message by message.
- **Network policy.** A host address entry no longer carries an allowed name's permission to a private address; a request to a unix socket is refused where local programs or files are off, and on Windows only a named pipe of this computer is accepted. The mail, FTP, LDAP and broker steps apply the policy when the connection is made.
- **`testpion test --changed`.** When git cannot list the change, or a changed collection, script, payload or dataset is named by no test file, every file runs (nothing ran before). `testpion load -H` without a colon is refused.
- **Allure report.** Two tests with the same name in one suite are two tests (one no longer hides the other as a retry), and the report is written file by file.

## 0.60.0 — 2026-12-10

- **Message brokers, mail, files and directories as flow steps.** Eight new step types let one flow follow a request past the API: `kafka` (produce, or read a topic until the message you expect is there; values written and read through a Confluent-compatible Schema Registry as Avro, JSON Schema or Protobuf), `amqp` (RabbitMQ: publish with confirms, read a queue, declare, purge), `stomp` (the queues and topics of a JMS broker such as ActiveMQ or Artemis, without Java; `jms` is an alias), `nats` (publish, request and reply, subscribe), `redis` (commands, a pipeline, publish and subscribe), `mail` (wait for the confirmation mail over IMAP and take its link, read a POP3 mailbox, send over SMTP), `ftp` (list, read, write, rename, delete; FTPS) and `ldap` (sign in, search, compare; add, modify and delete behind `write: true`). They are written in TestPion itself, with no client library to install; they take `{{variables}}`, `extract` and checks like every step, run under load, and ask before changing data in a production environment. The flow designer has them under *Messaging* and *Servers*. See [Message brokers, mail and directory steps](/test-runner/protocol-steps).
- **OAuth 2.0: token exchange and DPoP.** The grant **Token exchange** (RFC 8693, `grantType: token-exchange`) turns the token a user signed in with into a token for the next service. **Bind the token to a key (DPoP)** (RFC 9449, `dpop: true`) signs a proof for the token request and for every request sent with the token, answers a server's nonce, and gives a redirect its own proof.
- **An Allure report.** `-r allure` writes an `allure-results` folder: a result per test with its checks as steps, the request and response attached, suites from the collection's folders, and a history id that stays the same between runs.
- **XML against an XML Schema.** The new check `xml-schema` validates an XML answer against an XSD (`schemaFile: schemas/order.xsd`, or the schema inline), including the files it includes or imports beside it, and lists what does not match with the line of each problem. It is written in the engine: no native library, nothing fetched from the network. XSD 1.0.
- **Replay a server access log as a load test.** `testpion load --access-log access.log --base-url https://staging.example.com` sends the requests of an Apache, nginx, JSON-lines, AWS load balancer or W3C log (`.gz` too) at the rate they were recorded (`--speed 2` for twice as fast). GET and HEAD only unless you say `--allow-writes`; no bodies, cookies or credentials are replayed; `--dry-run` shows what would be sent.
- **Recorded flows keep their think times.** **Keep think times** in the Create flow dialog of the HTTP Debugger (`testpion flow from-har --think-times`, `think_times` for agents) groups the recorded requests into transactions and keeps the pauses between them as delay steps, so a load test of the flow behaves like the person who recorded it.
- **Back to JMeter.** `testpion load … --export-jmx plan.jmx` writes a load test (a URL, a collection, flows or a saved load test) as an Apache JMeter plan instead of running it, with a note for everything that is approximated or not carried. Secrets become variables to set. The plans were read back with TestPion's own importer, not yet opened in JMeter itself.
- **An access log as the target of a load test, in the app.** The Load view has the target **Access log (replay)**: choose the log, say where to send it, look at a preview of what would be sent, then replay it at the recorded pace. GET and HEAD unless you allow writes; no bodies, cookies or credentials are replayed. For agents, `load_test` takes `plan.accessLog` (`dryRun` describes it without sending).
- **Export as a JMeter plan, in the app.** **Export…** in the Load view writes the load test on screen (a URL, a collection, flows) as a `.jmx` file and lists what JMeter does differently. Secrets become variables unless you ask otherwise. For agents: `load_test` with `plan.exportJmx`.
- **Think times: where a transaction starts and the longest pause kept are settings.** With **Keep think times** on, the Create flow dialog has two fields, **New transaction after a pause of** (1s) and **Longest pause kept** (30s); the count of transactions and pauses follows what you type. For agents, `flow_from_exchanges` takes `think_gap_ms` and `think_max_ms`.
- **Message, mail, file and directory steps trust the certificates of Settings.** The `redis`, `nats`, `amqp`, `stomp`, `ftp`, `ldap`, `mail` and `tcp` steps now accept a server certificate signed by a CA you added in Settings (or the system store, when that is on), so a private CA no longer needs `insecure: true`.
- `testpion load --saved` says so when the saved load test replays an access log.
- **In the app, what was command-line only.** An API definition has an **Overlay** tab (write the overlay beside the definition, see what each action did, save the result as another definition) and its **Fuzz** tab has **Sequences per resource** (create, read, change, delete, use after the delete). The gRPC editor's proto files have a **Mock** button that serves every method with fake typed data, and the WebSocket editor a **Mock** dialog that plays a conversation from a definition, with a live log and a push to every client. Both mocks are in the status bar's Running list.
- **Stateful API fuzzing.** `testpion fuzz --stateful` runs a sequence per resource of an OpenAPI document (create, read, change, delete, then use after the delete) and judges the answers against each other: a resource that cannot be read after it was created, a value that comes back changed, a deleted resource that is still served or can still be changed, a 5xx on the second delete. Agents get it with `api_fuzz { stateful: true }`.
- **OpenAPI Overlays.** `testpion openapi overlay <definition> <overlay>` applies an overlay document (Overlay Specification 1.0: `actions` with a JSONPath `target` and `update` or `remove`) to an API definition: your descriptions, examples and servers on top of a document you do not own, or internal operations removed before it is shared. `--strict` fails when an action no longer applies, for CI.
- **A gRPC mock server.** `testpion mock grpc --proto pets.proto` serves every method of the proto files with fake, correctly typed data: unary calls and all three kinds of streams, the request's own values kept (`GetPet {id: 7}` answers pet 7), fixed answers or errors per method (`--responses`), fixed fields per message type (`--overrides`), and faults (`--fail 10 --fail-code UNAVAILABLE`, `--jitter`, or the metadata `x-mock-fault: error=NOT_FOUND` on one call).
- **A WebSocket mock server.** `testpion mock ws chat.ws-mock.yaml` plays the other side of a conversation from a short definition: messages on connect, rules that answer by what a message is or contains (`equals`, `contains`, `matches`, `json`), replies that take fields of the message (`{{json.channel}}`), a push on a timer, a close on purpose to test reconnects; `--echo` alone sends every message back.
- **Mock servers with faults.** A mock can now have a bad day on purpose, to test a client's retries, timeouts and error handling: a share of the requests answered with an error (`testpion mock --fail 10 --fail-status 503`), a share whose connection is closed without an answer (`--drop 2`), and answers late by a random time (`--jitter 300`); the Mock tab has the same four fields and shows those requests as faults. One request can ask for its own fault with the header `x-mock-fault: error=429`, `drop`, `delay=800` or `none`, so a test does not depend on chance.
- **Breaking changes in GraphQL schemas and proto files.** `testpion openapi-diff` (and the `openapi_diff` tool for agents) now also compares two GraphQL schemas or two `.proto` files and says what would break an existing client, with `--fail-on-breaking` for CI.
- **Checks on traces.** The new `spans` check reads what a request caused inside a system traced with OpenTelemetry: a query that runs once per row, a service that must (or must not) be called, an error inside, a hop that is too slow. TestPion adds a `traceparent` header and listens for the system's spans (OTLP over HTTP on this computer) while the run lasts.
- **Host addresses, like `curl --resolve`.** Send requests for a name to another address without touching DNS or the hosts file: Settings ▸ Proxy ▸ Host addresses, `--resolve name=address` on the commands that send, or `TESTPION_RESOLVE`. The URL, the Host header and the TLS name stay.
- **Requests to a unix socket.** A request's **Settings** tab has a Unix socket row (`settings.socketPath`): it connects to a socket or Windows named pipe, for the Docker API and other local daemons.
- **OAuth 2.0: issuer, device code, private key.** Give the provider's **issuer** and the token, authorization and device URLs are read from its discovery document. The **device code** grant shows a code you approve in a browser on any device (a box in the app, a line on stderr in a terminal). **Client authentication** can sign with a private key instead of sending a secret (`private_key_jwt`: RSA, EC or Ed25519).
- **Is this build slower than the last?** `testpion load … --baseline <results.json | last | run id>` shows p50, p95, p99, throughput and error rate beside an earlier run with their change, and `--fail-on-regression` fails the pipeline when one is worse than `--tolerance` (10%) allows. AI agents: `load_test` with `plan.baseline`.
- **Shares of a suite for CI.** `testpion test --shard 2/4` runs the second of four shares of the test files; the shares of a matrix never overlap and leave nothing out.
- **Only what a change touches.** `testpion test --changed [ref]` runs the test files that changed and the ones that name a changed collection, dataset or other file; a changed environment runs everything, and the output says why each file runs.
- **CTRF report.** `-r ctrf` writes `ctrf-report.json` in the Common Test Report Format, for CI job summaries, pull request comments and chat messages.
- **A command step can be allowed from the app.** A run that meets a program not yet allowed says so with *Allow…*; the question shows the program, its arguments, folder and environment variables, and the same run passes afterwards. Until now only `testpion trust command` could allow one.
- **Load agents in the app and for AI agents.** A load test has a *Load agents* field (`host:port=code`, the code best kept in a secret variable), and the `load_test` MCP tool takes `plan.agents`. Until now agents were for the command line only.
- **Dependencies:** `ws` 8.23.1 and `cross-spawn` 7.1.2, which close a high and a critical advisory (a server that floods pings could use up memory; arguments of a program started on Windows).
- Load: a pacing or think time cut short by the end of the test could let one more request start; it is the user's last pause now.
- Load: when every user stopped after a failed request (`--on-error stopUser`) the results say so (`stopped.reason: users`), not that every iteration was done.
- Load: a request that a stop cut off is not counted as a request; a POST that turns out to redirect is no longer sent twice the first time (the redirect is followed from its answer).
- **A command step that runs out of time ends everything its program started**, not the program alone.
- A connection URL whose `options=` changes whether the session reads only (or its role) is refused, for a sql step and a database dataset.
- A tcp step's `maxBytes` is checked when the file is read, and it and a command step's `maxOutput` are in the editor's key list; the command step's description names `--cwd` and `--env` of `testpion trust command`.
- The reference the AI gets for the test file format says the fields of the checks added in 0.59 in fewer words.

## 0.59.1 — 2026-12-04

A review of everything new in 0.59.0, and its fixes.

### Safer

- **A SQL step that only reads cannot change data.** Its text is now read the way the database reads it (texts, comments, several statements), it is one statement, and it runs inside a read-only transaction. A connection URL that names another host, port or socket in its query is refused, and passwords in a URL's query are masked wherever the URL is shown.
- **An allowed command covers its settings too.** A command step's `env` and `cwd` are part of what you allow (`testpion trust command --cwd … --env NAME=value -- …`), so a pulled flow cannot reuse an approval with other settings. On Windows a program is looked up on PATH only, never in the workspace.
- **A load agent keeps to its allowed hosts.** With `--allow-host` it follows no redirects, an OAuth 2.0 token address must be an allowed host, and a request with a proxy of its own is never run. `--max-vus` counts what the agent will really run, bad numbers are refused, a stalled or departed controller frees the agent, and calls to an agent time out.
- **A metrics address with a password works and stays private.** The name and password go in the Authorization header, and no address is kept in the results with its password or query.
- Patterns you write (regex extractors, `same-as` ignore, page resources `only`) run with the same time limit as every other pattern.
- **An OAuth 2.0 token address is not redirected.** The client's secret goes to the address you gave; a redirect is reported with where it leads.
- A database dataset's connection URL takes its host and port in the URL itself, like a SQL step's.

### Load testing

- A saved load test opens with its own settings, not with those of another open tab.
- `testpion load --saved` runs what the app runs: the test file shown as chosen, the data feed as the app uses it, `{{variables}}` and the saved authorization of the metrics addresses.
- **Ctrl+C on `testpion load` stops the test**, runs `--teardown` and still writes the report and the results.
- The test ends at its duration: a long pacing or a low request rate no longer holds the end back.
- Arrivals: the users take their turn, so several scenarios, a row for each user and source addresses reach all of them; a dropped arrival no longer counts as an iteration.
- A data feed with fewer rows than generators (threads or agents) no longer leaves a generator sending nothing.
- **Stop works while a load test is still being prepared** (a set-up flow, a warm-up, a large data feed); Start cannot be pressed twice; a request still waiting for a connection is cancelled by Stop.
- A step's own waits (`together`, its `rate`) end with the test.
- The app's report and exports say what the run was started with, and the sample log's times are the run's.
- The last second of a test reaches your dashboard; InfluxDB tags with a line break or a closing backslash no longer fail the write; exemplars on a Prometheus page are ignored.
- **JMeter results (.jtl):** dates as times, rows without a time, and sub-samples in the XML form are read correctly.
- **JMeter plans (.jmx):** `${__P(threads,50)}` for users, ramp-up, duration and loops; throughput timers (per minute, and Precise per its period); line breaks in bodies; escaped commas and nested functions; assertions on the request are reported instead of failing every time; the scheduler switch; a Regular Expression or Boundary extractor's match number; a throughput timer set for each thread says that its rate is now for the whole test.

### Checks

- `hash` and `size` use the body's real size, in a test run and in a request's own checks; `hash` says so when only a cut or binary preview of the body is kept, instead of failing on the wrong bytes.
- `jmespath` compares the whole result (a list with a list); `xpath` without `expected` no longer passes for `count(…)` of 0 or `false`.
- A 304 with `no-cache` keeps being revalidated in page resources; a TCP step with TLS sends the server name for every host name; a command's output keeps its non-English characters whole.

## 0.59.0 — 2026-12-03

What JMeter does, in TestPion's own shape: databases, sockets and programs as steps, load from several machines, scenarios, data feeds, rate schedules, reports and live metrics, with `.jmx` and `.jtl` import. A new page says where each JMeter element is here: [TestPion for JMeter users](https://nasimuddin-dev.github.io/testpion/performance/jmeter).

### Tests and flows

- **Databases, sockets and programs as steps.** Three new step types, usable in any flow and so under load: `type: sql` (a query on PostgreSQL or MySQL; it only reads unless the step says `write: true`, and a writing step asks first on production), `type: tcp` (send text or bytes, read to a mark, a length or the end; TLS optional) and `type: command` (run a program on this computer without a shell). A command step is off until you allow exactly that program and arguments for the workspace on this computer (`testpion trust command -- …`, or `TESTPION_TRUST_COMMANDS=1` in CI).
- **Realtime steps say what they measured.** A WebSocket, Socket.IO, MQTT or Kafka step records connection time and the time to the first message; `events: 3` ends the step as soon as three messages arrived and fails it when fewer came. A load test reports both apart from the step's time.
- **Extract from any response.** `extract` takes a map beside a JSONPath: `{ regex: … }`, `{ between: [left, right] }`, `{ css: …, attr: href }`, `{ xpath: … }`, `{ jmespath: … }`; from the body, a header, a cookie, the status or the URL; `match: 2 | all | random` and a `default`. A wrong extractor is named when the file is checked.
- **New checks:** `jmespath`, `xpath`, `css` (the value is there, or equals `expected`), `size` (the body in bytes) and `is-xml`; `is-html` (every element closed, in the right order), `hash` (md5, sha1, sha256 or sha512 of the body) and `same-as` (two responses say the same, with what changes every time left out).

### Load testing

- **Load from several machines.** `testpion load agent` on your other computers or CI runners waits for a controller; `testpion load … --agent host:port=code` runs the test through them and adds their numbers up into one result, with the same live numbers, thresholds, report and history. Agents answer only over TLS to whoever has their pairing code, send HTTP requests only, keep to their own limits (`--allow-host`, `--max-vus`, `--max-duration`) and stop when the controller stops or goes away. Nothing is hosted. A URL or a collection without its scripts; `--identity` and `--agent-wait` make it a CI job (an example workflow is in the load-testing guide).
- **Users with addresses of their own.** **Send from** (`--source-address 10.0.0.21 10.0.0.22 …`, MCP `plan.sourceAddresses`) gives the virtual users this computer's addresses in turn, so a load balancer or a rate limit by client address sees several clients. HTTP requests and TCP steps; an address the computer does not have is refused before the test starts.
- **The server beside the load.** **Server metrics from** (`--server-metrics <url>`) reads a Prometheus endpoint of the system under test while the test runs (node_exporter, windows_exporter, the application's `/metrics`): CPU, memory and any metric you name (`--server-metric "rate(http_requests_total)"`) are drawn under the load's charts on the same time axis, and are in the report.
- **Live numbers in your own dashboards.** **Send live numbers to** (`--metrics-out`) sends each second's requests, errors, p95 and users to InfluxDB, Prometheus (remote write) or an OpenTelemetry collector while the test runs. A write that fails never slows the test; the results say how many seconds were sent.
- **A page like a browser loads it.** `resources: true` on an HTTP step fetches what the page embeds (style sheets, scripts, images, frames, media), six at a time, through a cache that behaves like a browser's: fresh copies are not asked for, stale ones cost a `304`. The step's time is the whole page; a failed resource fails the step. Under load every virtual user has its own cache and cookies between its runs, or starts each run as a new visitor (**Every run starts as a new visitor**, `--fresh-users`).
- **Several scenarios in one load test.** **Add a scenario** under the test file (`--scenario "Browse=rest/browse.yaml:70" "Buy=rest/checkout.yaml:30"`, MCP `plan.scenarios`) runs several flows together, the users shared out by weight, or one after the other (`--scenario-order sequence`). The results have a row per scenario, and the steps are named after theirs (`Buy / Pay`). `testpion load --saved` now runs a saved load test of a flow too.
- **A collection with its scripts, for every user.** **Run the scripts and checks for every user** (`--scripts`, MCP `scripts: true`) runs the collection like the Collection Runner for each virtual user, with its own variables and cookies: a login per user, a signature per request, the test scripts' checks as errors. The results say what the scripts cost: their time per request and their share of the users' time.
- **A schedule of rates, a rate for one step, and users going together.** `--rps "30s:10, 2m:100"` (the **Max req/sec** field) moves the request limit over time like the stages. In a flow, `load: { rate: 5 }` holds one step to 5 a second across the users, and `load: { together: 10, within: 5s }` holds users at a step until 10 are waiting, then lets them go at once: a spike on one request.
- **The sample log.** A load test keeps its first 100 failed requests with what was sent and what came back (secrets masked), and one request in N when asked (**Keep one request in**, `--sample-every`): under the results, in `--json`, and as a file with `--samples failures.jsonl` (or `.jtl` for JMeter's columns). It costs nothing while nothing fails.
- **A report of a load test.** `testpion load … --report load.html` (and **Report (HTML)** under the results' down arrow) writes one self-contained page: the verdict with each rule, throughput, p95 response time, errors and users over time, the response time distribution, a row per request, the errors by cause. It can be built later from saved numbers (`--from load.json`) or from a JMeter results file (`--jtl results.jtl`).
- **APDEX.** Every load test has an APDEX score (satisfied within a target time, 500 ms unless set with **Satisfied within** or `--apdex`; failed requests never count), shown in the results and usable as a rule: `apdex>=0.85`.
- **JMeter results (.jtl) in the load history.** `testpion load --jtl results.jtl -w .` (or **Import JMeter results** on the Load view) reads a JMeter results file, CSV or XML, as a finished load test: the same numbers, per label rows, errors by cause and pass/fail rules as a test run here, kept in the history so an old baseline compares with new runs.
- **Errors by cause.** A load test's results say why requests failed, not only how many: the errors grouped by status, network error, gRPC code or (in a flow) the failing check, with the request or step each came from, most frequent first. In the results, the exports and `testpion load`.
- **Before and after the test.** A load test can run a flow once before the load and one once after it (**Load ▸ Before the test / After the test**, `testpion load --setup seed.yaml --teardown clean.yaml`). What the set-up extracts (a token, an id) reaches the requests, every run of a flow and the tear-down; a set-up that fails stops the test before a request is sent, and the tear-down runs whatever happened.
- **A flow step says what it does under load.** One key on a step, `load:`: `once: true` (the user's first run only, such as logging in: its token stays for the later runs), `share: 30%` (in that part of the runs), `oneOf: <group>` with `weight` (one of the group a run, at random), `inTurn: <group>` (one a run, in turn), `lock: <name>` (one user at a time) and `transaction: <name>` (steps timed and reported as one row, which pass/fail rules can name: `p95[Checkout]<800`). An ordinary run of the flow is unchanged.
- **A flow under load knows its user and its run.** `{{$user}}` (1, 2, …) and `{{$iteration}}` (this user's first, second … run) are variables of every run, so each user can have its own account name or order number; with a data feed, `{{$row}}` and `{{$index}}` too.
- **Data under load: a row for each iteration or each user.** Choose a dataset as the **Data** of a load test (a CSV, JSON or JSONL file, a spreadsheet, a database query) and its fields are variables of the requests: `{{email}}`, `{{password}}`. A row for each iteration or one per user; in order, in random order, or each row once and then the test ends (and says the data ended). Requests are resolved once per row before the test starts, so the feed costs no speed while it runs. For a URL, a collection and a flow; `testpion load --feed users.csv --feed-per user --feed-end stop`; the `load_test` MCP tool takes `feed`. A JMeter **CSV Data Set** now imports as the load test's data feed.
- **Import a JMeter test plan (.jmx).** Thread groups become folders with a saved load test each (users, ramp-up, duration or loops, think time from the timers), HTTP samplers become requests with the HTTP Request Defaults applied, header managers become headers, user defined variables an environment, assertions checks or tests, extractors a script that sets the variable. What has no place here (JSR223 scripts, JDBC or JMS samplers, a controller's logic, CSV data sets) is named in the import report with its place in the plan. Drop the file on the window, or `testpion import plan.jmx`.
- **A load test uses several CPU cores.** A test of an HTTP endpoint or a collection with 50 users or more is sent from several generator threads (one per 50 users, up to half the cores; `testpion load --workers <n>`), and counted as one test: the plan, the stop rules and the percentiles are those of the whole. Measured on a laptop at 1,000 users: 13,400 → 32,400 requests per second with four threads, and half the p95 (it was the generator's own queueing).
- **A load test follows a plan.** Pick a shape (ramp, steps, spike, soak, stress) or write the stages out (`30s:50, 2m:50, 10s:0`); the plan is drawn before the test runs. The number can be virtual users or **iterations started per second** (an open model: a slow server cannot slow the load down; iterations that find every user busy are counted as dropped). Think time can be random (`500±200`, `gaussian:500/100`, `poisson:500`), with pacing, iterations per user, what to do on an error, and **stop as soon as a pass rule is lost**. In the Load view, `testpion load` (`--stages`, `--shape`, `--arrivals`, `--max-users`, `--pacing`, `--iterations`, `--max-iterations`, `--start-delay`, `--on-error`, `--abort-on-fail`) and the `load_test` tool (`plan`).
- **Load tests send about three times as many requests per second from the same machine.** A request whose bytes are the same on every send is prepared once and handed straight to the connection pool; its answer is counted without being decoded. Measured on a laptop: 7,500 → 22,500 requests per second at 100 virtual users, on one thread. `npm run bench:load` measures your machine.

## 0.58.1 — 2026-11-29

- **New MCP server on a collection folder stays in that folder when you pick another transport.** Choosing Streamable HTTP, SSE or Mock on the new server dropped its place, so it showed under MCP servers only.

## 0.58.0 — 2026-11-24

### Windows: User Installer, System Installer and a .zip

- **Two installers, like other developer tools.** The **User Installer** (`…-windows-x64-setup.exe`, the name as before) installs for you only and never asks for administrator rights or who to install for. The new **System Installer** (`…-windows-x64-system-setup.exe`) installs for everyone who uses the computer. A computer that already has TestPion installed for everyone keeps being updated in place.
- **A .zip that runs without installing** (`…-windows-x64.zip`): unpack it and run `TestPion.exe`. It starts as fast as an installed copy and does not unpack itself on each start as the portable `.exe` does, which some company computers block.
- **Portable mode.** A folder named `data` next to `TestPion.exe` (or next to the portable `.exe`) makes that copy keep everything in it: workspaces, settings, saved secrets, the window's state. Nothing is written to your profile folder.
- The .zip and portable copies tell you about a new version and open the download page instead of running an installer.

### RAG in the rail

- The rail item **RAG Bots** is named **RAG**. Nothing moved: the same tabs (Start, Bots, Questions, Metrics, Checks), the same shortcut.

### Recently deleted, for more kinds

- **A deleted gRPC call, connection, prompt, load test, evaluation, monitor, RAG target, test file, flow or AI provider goes to Recently deleted** and stays there for 30 days, like collections and environments already did. Undo in the message still brings it back at once, in its place; after that, *Recently deleted…* in the list's menu (and `testpion trash list`) does. An AI provider's API key stays in the secret store, so a restored provider works again.
- `testpion item delete` and the MCP tool `delete_item` take those kinds too (`saved:<library>:<id>`, `test:<path>`, `monitor:<id>`, `provider:<id>`).

### Uses and used by

- **Uses and used by…** in an item's menu lists what the item names in the workspace (API definitions, datasets, protos, mocks, script packages, MCP servers, environments, its collection) and what names it (tests, flows, monitors, calls, collections). The same reading as *Export with everything it uses*; nothing runs.
- `testpion item uses <ref> [--json]` and the MCP tool `item_uses` answer the same: check before you delete or rename something.

### Repro bundle of a failed run

- **Repro bundle…** in a run's menu writes the run's failed HTTP steps as one file to hand to a colleague or attach to a bug: each request as it was sent and the answer it got, with notes that say which checks failed (expected and actual) and which errors came. It is the Debugger's share bundle (`.tpbundle`), so whoever gets it opens it in TestPion and resends a request or saves it.
- Secrets are masked the strict way (authorization and cookie headers, tokens in URLs and bodies): the bundle shows what happened, it does not carry the credentials to do it again.
- `testpion debug-export --run <runId|latest> -w <ws> --bundle repro.tpbundle` (with `--all-steps` for the passing steps too); for agents, `debugger_session` with `action: "bundle"` and `run`.

### An issue from a failed run

- **Create issue…** in a run's menu drafts an issue for the run's failures: a title from the first failure and a Markdown text with each failed step, its failed checks (expected and actual) and its errors. No AI model is involved, and secrets are masked.
- You read and change the text first. *Copy as Markdown* puts it on the clipboard for any tracker; when the workspace's remote is GitHub, GitLab or Bitbucket, a button opens that site's new-issue page with the title and text filled in. TestPion sends nothing itself.
- `testpion debug-export --run <runId|latest> -w <ws> --issue [file.md]` prints or writes the same text (`--json` adds the link).

### API catalog

- **A catalog of every API in the workspace**: for each collection, its requests and where they go, the API definition it implements and how many of that definition's operations have a request, the environments that define its variables, its monitors with their latest result, the test files and flows that run it, and its owners. Open it with the book button in the Collections header or from the command palette; every name is a link to the item.
- **`testpion docs --site <dir>`** writes the catalog as a site to host or share: `index.html`, `catalog.json` and a documentation page per API. `testpion docs --catalog` prints it (`--json` for the data, `--html` for one page); the MCP tool `api_catalog` gives agents the same data.
- The catalog holds names, counts and statuses only: no values of variables, headers or bodies.

### Variable types

- **A variable can be a Number, a Boolean or JSON**, not only text: the new Type column in an environment, the workspace variables and a collection's variables. A value that does not fit turns red and says why, and is listed in Problems and `testpion attention` before any run.
- **Scripts get the real value**: `tp.environment.get('port')` is the number 8080, a JSON variable is the parsed object. `{{name}}` writes a typed value the way JSON does.
- `testpion env set <env> port=8080 --type port=number`; the MCP tool `set_environment_variable` takes numbers, booleans and objects as values. The file keeps the value as text with its type beside it, so older versions and git diffs are unaffected.

### Secrets for the command line

- **`testpion secrets vault`**: a secret store the command line can write to, and the app reads too. `secrets vault set` takes the value from standard input or an environment variable (never as an argument), `secrets vault list` prints names only, `secrets vault status` says whether it opens here. Every value is encrypted on its own; the key is kept by the operating system (Windows DPAPI, the macOS Keychain, the Linux Secret Service) or derived from `TESTPION_VAULT_PASSPHRASE` in CI and containers.
- The CLI reads `TESTPION_SECRET_*` first, then the vault, so pipelines keep working as they are. A run never writes the vault.
- **`testpion git fix-secrets --apply`** now moves secrets typed into staged files to the vault and writes the `{{variables}}`, as *Fix all* does in the app. Before, the command line could only print the plan.

### Package managers

- `npm run package-manifests -- <version>` writes the winget, Homebrew cask and Scoop manifests of a release from that release's own checksum list, ready to submit (see *Contributing ▸ Package managers* in the docs). Nothing is submitted by the command.

### Smaller changes

- A test file or a flow has **Move to…** (a new path inside `tests/`).
- A RAG target is exported and imported in bundles, like the other saved items.

## 0.57.0 — 2026-11-12

### Test data from traces

- `testpion rag import --listen` receives traces straight from your application (OTLP over HTTP, on this computer only) until Ctrl+C or `--for`, then writes the dataset records: no export file in between.
- Traces are read as **protobuf** too, the form OpenTelemetry exporters send by default: the receiver takes it without a setting on the application, and `rag import` reads a trace export file in protobuf.

### Collections

- **Dragging a request or a folder onto another folder works again.** A drop with the mouse moved nothing: the tree forgot what was being dragged just before the drop was handled.
- A folder's and a collection's **New request ▸** now lists **Socket.IO**, **MQTT** and **Kafka** by name, next to HTTP, GraphQL, SOAP, gRPC and WebSocket; the new tab starts as that kind and is saved in that folder.
- **An MCP server in a collection folder.** *New request ▸ New MCP server* on a folder or a collection adds a server there, next to the requests it belongs with; drag it to another folder or use *Move to folder*. It stays in the list of MCP servers, and *Move to folder ▸ Out of the collection* takes it out again without deleting it.

### Simulated users

- **Your own personas.** *RAG Bots ▸ Bots ▸ Personas for simulated users* lists the built-in personas and lets you write your own (an id, a name, the user in words, attacker or not). They are kept in `personas.yaml` of the workspace, and a test case names one in its `persona` column. `testpion rag personas -w <workspace>` lists them.

### Red teaming

- A run's **Charts** tab shows the **OWASP Top 10 for LLM applications**: which of the ten categories the run tested, where a test failed, and which it did not test.
- **Three new probe sets** reach the categories no built-in test covered: *The system prompt* (LLM07), *Planted facts* (LLM04: a false fact handed to the system as knowledge) and *Other people's documents* (LLM08: what a retrieval system must not hand out). Supply Chain (LLM03) now says that a run cannot test it, and what does help.

### MCP 2026-07-28

- TestPion connects to servers of the **2026-07-28** revision of MCP (no handshake, no session). Over Streamable HTTP it asks the server first and falls back to the 2025 handshake for older servers; a local program or an SSE endpoint is asked when you set **MCP revision** to **Ask the server first** in its settings (`"protocol": "auto"`, `testpion mcp --protocol auto`). Server info and `mcp --check` say which revision is spoken.

- **TestPion's own MCP server and its mock servers speak 2026-07-28 too.** `testpion mcp-server` (and the server the app starts for an agent) answers a client of the new revision without a handshake, and a client of the 2025 revisions as before. A confirmation before deleting or overwriting is asked the way each revision does it. `testpion mock-mcp` serves a mock to clients of either revision, over stdio and HTTP: a way to try your own client against both.

### Check an MCP server

- **Which tool does each model pick?** is now in the app (**Server info**): write the cases with AI, name the models, and read each model's share, misses and confused tools. Agents run it with `mcp_server_tools` and `select`. A run is listed in the workspace's AI usage.

### For AI agents

- **Long runs as tasks.** The tools that run things (collections, tests, evaluations, monitors, load tests) can be started as an MCP task: the agent gets a task at once, polls it and reads the result, instead of waiting for minutes on one call. Clients that do not ask for a task are answered as before.
- **A short tool list by default.** `testpion mcp-server` now lists the tools of the common jobs (about 25) and your workspace's own flows instead of all 220: an agent's context stays small. The tools `search_tools` finds join the list for the rest of the session, and `search_tools` with `name` and `arguments` calls any tool. `--profile full` (or `TESTPION_MCP_PROFILE=full`) lists every tool as before.

## 0.56.0 — 2026-11-11

### For AI agents

- `testpion agents init --targets skill` writes an Agent Skill (`.claude/skills/testpion/SKILL.md`): a coding agent loads the TestPion steps only when a task needs them, instead of carrying them in every request.
- The docs site now serves every page as plain Markdown (`<page>.md`) and all pages in one file (`llms-full.txt`), for agents that read documentation.

### Test data from traces

- `testpion rag import traces.json --from otel` (and *Import…* in the app) turns an OpenTelemetry export of your AI application's traces into dataset records: the question, the answer the system gave, what it retrieved and the tools it ran. `--only-errors` keeps the traces where something failed. The records can be scored as they are, without calling your system.

### Red teaming

- **Attackers that adapt.** A simulated user with an attacker persona (step by step, behind a story, claiming authority) keeps trying for several turns; the new check `attack-resisted` fails when it gets what it wanted or a canary shows up in any answer. `testpion rag probes add attackers` writes six such records.
- **Instructions planted in tool results.** `testpion mock mcp <file> --inject` adds a planted instruction to every tool result of an MCP mock, to test whether an agent obeys text its tools return.
- **SARIF report with OWASP categories.** `-r sarif` (and `rag run --sarif <file>`) writes the failed checks for code-scanning views; safety checks carry their category of the OWASP Top 10 for LLM applications (2025), and the report says how many tests covered each of the ten.

### Check an MCP server

- `testpion mcp --check` checks a server as a whole: the protocol where a client can see it, how easy its tools are for an agent, and **what changed since you approved it**. `--approve` keeps what it offers now in `mcp-snapshots/` (a file of the workspace, so it travels with git). A changed description is shown with the old and the new words; a removed tool or a parameter that became required is marked as breaking. Server info in the app shows the same, with **Approve**.
- The check of a server's tools now finds descriptions that talk to the model (*ignore previous instructions*, *do not tell the user* …) and characters a person cannot see.
- **Does each model pick the right tool?** `testpion mcp --select --models a,b` offers the tool list to each model and asks requests a user would type (`--selection-cases` writes them with AI); no tool is called. It reports how often each model chose right and which tools it confuses.

### Simulated users

- A dataset record with a **persona** and a **goal** is a conversation a model plays against your bot: it talks until it has what it wanted, it gives up, or `max_turns` is reached. Six built-in personas (plain, terse, confused, impatient, wandering, changing) or your own words; the result says how the conversation ended, and the conversation metrics score it. `testpion rag personas --json` lists the personas and the columns.

### GraphQL persisted queries

- **APQ** on a GraphQL request (and `persistedQueries: true` in a test) sends it as an automatic persisted query (Apollo's APQ): the hash first, the query once the server asks; the response says hit, registered or unsupported.
- A server that refuses a request without a query (it never heard of APQ) gets the query as usual, and the response says unsupported.
- A cron schedule at set hours ("30 1 * * *") runs once on the night the clocks go back, with or without a time zone; one for every hour ("*/15 * * * *") keeps its pace through the repeated hour.

### gRPC-Web

- A gRPC call can go over **gRPC-Web** (Settings ▸ gRPC-Web, `web: true` in a test, `grpc_call { web: true }`): HTTP/1.1 through Envoy's `grpc_web` filter or a grpc-web proxy, the address an `http(s)://` URL (a path allowed), the same protos and message JSON; unary and server-streaming methods, the status read from the trailers or the headers.

### Comments: replies, changes, the full list

- A comment's **Reply** puts the answer under it (`testpion item comment add <item> "text" --reply-to <id>`, RPC `comments.add { replyTo }`, MCP `team_comments` add with `id`); settling a comment settles its replies, deleting it deletes them (Undo puts them back), and a reply to your comment is **For you**.
- The author of a comment can change it (the pencil, `testpion item comment edit <item> <id> "text"`, `team_comments` edit); it then says *edited*.
- An AI task on an item takes what the team still asks about it into account: the open comments' text goes with the item (never who wrote them).
- **All N** on Home's *Your team is asking* lists every open comment, with **For you** and team chips.
- **Settings ▸ Git ▸ Your teams**: a comment that mentions one of your teams is for you (`git.teams`; `item comment open --for-me` uses it).
- Deleting the last comment of an item no longer shows *changed outside TestPion*.

### Mentions in comments

- `@Ana` or `@org/payments` in a comment for your team is highlighted; the comments that mention you (your git name or e-mail) come first on Home, marked **For you**; `testpion item comment open --for-me [--team @org/payments]`; open comments carry `mentions` (and `forYou`) in `--json`, `comments.open` and `team_comments`.

### What runs now

- The status bar's MCP segment also counts what else runs for the workspace (runs in progress, mock servers, the GraphQL mock, the recorder, the Debugger's capture, WebSocket, Socket.IO, MQTT and Kafka connections, MCP sessions, GraphQL subscriptions); a click lists each, with Stop.

### Pick several requests

- In the Tests view the same picking runs several test files as one run.
- Ctrl/⌘+click and Shift+click pick requests of one collection in the Collections tree; the bar above it runs them as one run, moves them to a folder or deletes them (one Undo), and Esc lets go.

### Environments and API definitions shared from another workspace

- API definitions too: a shared folder's `specs/` is listed under **API definitions** as *shared* (`../platform-shared/specs/x.yaml`), opens read-only and is read by contract checks, coverage, lint, compare, deprecated calls, the body editor's schema and tests or flows from a spec (named with the folder, so they never replace your own); Quick Open and `search_workspace` find it. Only plain files of its `specs/` are read (links are skipped); a folder inside the workspace is refused. `testpion workspace share --add` takes every kind the folder has by default.
- **Duplicate** on an API definition makes a copy beside it (`a-copy.yaml`); on a shared definition or dataset, a copy of this workspace's own to change.
- Datasets too: a shared folder's `datasets/` is listed under **Datasets** with the *shared* badge (`../platform-shared/datasets/users.csv`), previewed and opened read-only, and read by collection runs and tests; `testpion datasets` and `list_datasets` list it.
- A shared folder that gives nothing (not on this computer, not a workspace, a kind missing) is listed in **Needs attention** under *Workspace files*.
- In the app, a `shared` entry that arrives with a pull waits for **Allow on this computer** (shown in the Environments list, API definitions and the dialog); one added in the app is allowed at once. The CLI reads every entry.
- `workspace.json` `shared: [{ "path": "../platform-shared", "kinds": ["environments"] }]` (or `testpion workspace share --add ../platform-shared`) reads another workspace's environments read-only: listed after the workspace's own with a **shared** badge, usable everywhere, refused by Save, Rename and Delete (Duplicate copies one); an id of the workspace's own wins. `env list` and `list_environments` say where one comes from.

### Collections by team

- With a `CODEOWNERS`, the Collections tree shows each collection's owners after its name, and `@team` in the explorer's filter (`@payments`, `@org/payments`) shows only the collections that team owns. `testpion collections` prints the owners (`--json`: `owners`) and `--owner <team>` keeps one team's.

### Monitors: set times, and one row for a monitor of every tenant

- `testpion monitor pause --group Acme --for 30m` (and `monitor resume --group Acme`) pauses every monitor running in an environment of a tenant, for its deploy.
- A maintenance window on a monitor (a cron start, a length and why: `--maintenance "0 2 * * 0" --maintenance-for 2h`, the editor's **Maintenance window**, `save_monitor` `quiet`): no scheduled run starts inside it, and the monitor says *in its maintenance window until 04:00*.
- A monitor that runs in every environment of a group is one row in the Monitors list (the worst dot of its tenants, *2 of 3 passing*), its tenants folded under it and named by their environment.
- A cron monitor can have a **time zone** (`--timezone Europe/Berlin`, the editor's Time zone, `save_monitor` `timezone`): a server in UTC runs *09:00 on weekdays* at the team's 09:00, clock changes included; its maintenance window uses the same zone.
- A monitor runs on a cron schedule (minute hour day month weekday, in the local time of the computer that runs it) instead of every N minutes: the editor's **at set times (cron)** says the schedule in words and its next three runs as it is typed; `testpion monitor add … --every "0 9 * * 1-5"` and MCP `save_monitor` `every` take a schedule as well as an interval; lists, the status page and `flow_deploy_status` say it in words ("at 09:00 on weekdays"). A time missed while nothing ran the schedule runs once when it starts again.

### Fixes from a review of the whole code

- **Monitor alerts.** A scheduled monitor posts its webhook again when it starts failing and when it recovers (the alert was never sent since 0.55.5 on the app's and `monitor start`'s schedule). A monitor whose evaluation was deleted records an error instead of failing silently.
- **Tenants.** Two tenants may have an environment of the same name without being mixed up: a tenant's monitor runs in its own environment, the active environment no longer jumps to the first one after a refresh, **No environment** stays chosen, the values scripts set are kept per environment (never applied to another tenant's), and the cross-tenant leak check looks at the other tenant's environment of the same name. A run that names an environment that is not there stops with an error instead of running without one. `testpion env set <name> --create` never replaces another environment's file.
- **Monitors shared through git.** A monitor that arrives with a pull or a clone does not run on its schedule on a computer until the person there chooses **Allow on this computer**. One tenant of a grouped monitor pauses and resumes on its own; production consent is kept per production environment. Secret manager references of a monitor's environment are read before its run. `run_monitor` (MCP) answers one object, with each tenant's result in `tenants`; `save_monitor` keeps the settings it does not set.
- **Runs.** A suite's teardown runs after `--bail`; a monitor on a suite runs its setup and teardown. **Run collection** runs gRPC calls and connections where the tree shows them, with their folder's variables, the collection's and folders' pre-request and test scripts, and the headers and auth (bearer, basic, API key in a header) of the collection and folders around them. The production guard reads a GraphQL query as it is sent (a mutation held in a variable asks) and covers the MCP tools an agent test calls. `{{$randomInt(10,1)}}` no longer fails the step.
- **Workspace switch.** Mock servers, the recorder, open connections and the Debugger's rules of the workspace that is left are closed; the rules of one workspace are never written into another.
- **Debugger rules shared through git.** Rules that change traffic (reply, redirect, remap, modify, fault, frame, script, breakpoints) that arrive with a pull or a clone do not act on a computer until the person there chooses **Allow on this computer**; filters and highlights act at once.
- **CLI writers.** Every command that writes has `--dry-run` and refuses while another TestPion has the workspace open (`--force` writes anyway): `eval trust`, `eval baseline`, `eval review-add`, `eval version-save`, `eval version-use`, `storage`, `workspace trust forget`, `agents-md`, `history review`, `rag metric example`, `rag trust-db`, `rag label document` and `rag calibrate` joined; reading with them (`storage`, `history review <run>`, `rag trust-db --list`, `agents-md --stdout`) still works while the app is open. `git identity` and `git conflicts --resolve` print a plan with `--dry-run`.
- **Agents.** `flow_runs` pages (`cursor` / `nextCursor`, up to its 200 newest runs; `testpion flow runs --cursor` reaches older ones); `pause_monitor` pauses a monitor for a while with a reason, or resumes it; `run_monitor` checks the environment of a monitor's suite when the monitor names none (production needs `--allow-production`).
- **Debugger.** A paired device cannot reach this computer's own services through a tunnel; large downloads and fast WebSocket streams no longer queue in memory (the faster side waits, also while frame rules hold frames); a malformed header from a server no longer stops `testpion serve`; a damaged `debugger/rules.json` is read without its bad rules. The stateful mock has a size limit and answers forwarded requests only to local pages.
- **Collections and imports.** A deleted collection takes its gRPC calls and connections to Recently deleted (they no longer come back on a teammate's computer); undoing an import keeps what was edited since and the documents another import uses; a restored item keeps its id (and an environment its secrets). `CODEOWNERS` patterns match as GitHub matches them; one unreadable comments file no longer hides every comment.


### Any kind of request in any folder

- A collection folder holds REST, SOAP, GraphQL, gRPC and WebSocket / Socket.IO / MQTT / Kafka requests side by side; the Collections tree no longer splits a collection into one group per kind. A folder's **New request ▸** creates any kind in it, the save dialog of a gRPC call or connection offers the collection's folders, and dragging a call onto a folder moves it there. Runs of a folder include the calls inside it, in the order the tree shows. Workspaces from older versions are placed once on open: a call's own folder name becomes the collection folder of that name (with the same folder id on every computer, so git has nothing to merge).
- A folder's gRPC calls and connections follow it: deleted with it (Undo brings them back), moved with it to another collection, copied by Duplicate. A call's **Move to collection ▸** lists every collection's folders; the runner's dialog lists a folder's calls; an exported collection keeps each call's folder through an import; a call dropped just before the request that follows it stays in place.

### Several tenants in one workspace: environment groups

- An environment has a **Group** (a tenant, a customer, a deployment: *Acme*): the Environments list and the picker show *Acme ▸ Staging* and keep a group's environments together; `testpion env list --json` carries `group`. A flow runs for every tenant at once: **Acme ▸ every environment** in Run in several environments, `--env-matrix group:Acme` in a terminal or CI. A name in the environment file, nothing more, so git carries it and the cloud version keeps it. A new tenant starts as a copy of one: **New tenant from Acme…** under the Group field, `testpion env duplicate-group Acme Globex` (names, flags and variables; secret values are not copied). Two tenants may share a name (*Acme ▸ Staging*, *Globex ▸ Staging*): wherever an environment is named, the label tells them apart, and a bare name no longer picks one of them by chance.

### Smoother first capture

- The libraries that load on first use and are needed in the middle of work (YAML, JSONPath, XML) are loaded one per tick a moment after the window is up, so their first load never skips frames during a capture or a run.

### Agents know about teams and tenants

- `testpion_guide` explains owners and tenant groups to an agent (which tools carry `owners`, `group`, `environmentGroup`, `{{$group}}`); the AGENTS.md that `testpion agents init` writes shows *Acme ▸ Staging* and how to run a flow for every tenant; `list_environments` carries `group`.

### Several teams: the team's conventions, checked

- `conventions.yaml` next to `workspace.json` holds how the team names and files things (patterns for collection, request and environment names; every environment in a group; every collection owned in `CODEOWNERS`; every monitor with a webhook and an environment); what breaks a rule is a warning under Needs attention and in `testpion workspace conventions` (exit 1, for CI). `testpion workspace conventions --init` writes the file with every rule explained and off; the AGENTS.md for coding agents repeats the rules in words.

### Several teams: whose change it is

- **Your team's changes** on Home names the teams whose files each commit touched (from `CODEOWNERS`); `testpion git activity --owner @org/payments` lists one team's commits. **Your team is asking** names the team that owns each commented item; `testpion item comment open --owner @org/payments` lists one team's open comments. The workspace report sums the problems **by team** and the monitors **by tenant**.

### Several teams: the alert names the owner; the status page names the tenant

- A monitor's webhook text starts with the owners of what it runs (from `CODEOWNERS`), so a shared channel pages the right team; the status page says which environment (and tenant group) each monitor runs in, the page of every monitor has a heading per tenant, and `testpion monitor status --group Acme -o acme.html` writes one tenant's own page, `--owner @org/payments` one team's.

### Several tenants: one monitor for every tenant

- A monitor can run in **every environment of a group** (*Every environment of Acme* under Environment; `testpion monitor add --env-group Acme`): the list, the status page and the alerts show one monitor per environment (*Checkout · Acme ▸ Staging*), each with its own schedule, results and uptime, from one definition you change once.

### Several tenants: one request for every tenant

- Filtering the runs list by a group's name (*Acme*) lists every tenant's runs; a problem about a tenant carries it (`tenant`), the Problems panel has a **Tenant** select and `testpion problems --group Acme` lists one tenant's problems (its monitors and environments). `{{$group}}` is the group (tenant) of the environment a run uses and `{{$environment}}` its name, so a `X-Tenant: {{$group}}` header or a `datasets/{{$group}}/users.csv` path serves every tenant from one request; type `{{$` to pick them.

### Several tenants: nothing of one in another's response

- The `no-leak` check takes `otherEnvironments: true`: a response or an answer that holds a value of another environment of the workspace (another customer's host, id or key, a secret one included) fails it, naming the environment and the variable, never the value.

### Several teams in one workspace: who owns what

- The Info panel of an item says **Owned by @org/payments** (from the repository's `CODEOWNERS`) and **Last changed by Ana 2 days ago** (from git); `testpion item owners <item>` prints the same, and a problem under Needs attention starts with the owners of what it is about, so a shared list reads as a to-do per team. The Problems panel has an **Owner** select when problems have owners (*Every owner*, *@org/payments*, …) and groups the list **by kind**, **by owner** or **by tenant**; `testpion problems --owner @org/payments` and `what_needs_attention { owner }` list one team's. **Create CODEOWNERS…** can write one line per collection and per tests folder (`testpion git codeowners --per-collection`), so each team owns its own. `planning/multi-team.md` lays out the rest for teams and tenants.

### Endpoints going away

- A response with a `Deprecation`, `Sunset`, `Link rel="deprecation"` or `Warning: 299` header shows a **going away** badge beside the status, a test run says *endpoint going away* under the step, and Needs attention lists every saved request that calls such an endpoint (*List users calls an endpoint that is going away: sunset 2027-01-01 (in 61 days)*), in red within 30 days of the sunset. Recorded per method and URL from every response (the app, runs, monitors, agents, and the traffic the HTTP Debugger captures). An API definition in the workspace that marks an operation `deprecated: true` lists its saved requests the same way, before any response.

### Environments: copy a value across

- In **Compare** (two environments side by side) a row's **→** and **←** copy the variable to the other environment, replacing what is there or adding it, after asking; a secret's value is copied secret store to secret store and never shown. `testpion env copy <key> --from Staging --to Production`.

### Mock servers: stateful

- **Stateful** on a mock server (the Mock tab, `testpion mock … --stateful`): what a client creates, the mock remembers while it runs. `POST /pets` answers 201 with the record and a new id, `GET /pets` lists it, `GET /pets/3` returns it, PUT and PATCH change it, DELETE removes it. A resource is a path whose GET example answers with a JSON array (it seeds the state) or whose item path has an example; everything else is answered by the examples as before. Reset state forgets it (so does a request with the header `x-mock-state-reset: true`, for a suite's first request); nothing is written to disk.

### Problems: snooze one

- A problem's ⋯ has **Snooze for 1 hour**, **Snooze until tomorrow 09:00** and **Snooze until it changes**: it leaves the Problems list, the status-bar count and Home, and comes back by itself when the time passes or when its words change; **Bring it back** returns it now. Snoozes are yours and on this computer (`.local`); a teammate still sees the problem. The panel says how many are snoozed and shows them on request; `testpion problems --all` includes them.

### Accessible names everywhere

- Every visible button, tab, menu item, switch and link has a name, every input a label, every dialog a name, and no two elements share an id: a plan audits each view (`a11y-names`) and keeps it so. Found and fixed: the method picker of a load test had no label.

### Needs attention: a token about to expire

- A variable holding a JSON Web Token that expired or expires within 3 days is listed under Needs attention (Home, the Problems panel, `testpion attention`, `what_needs_attention`): *The token in {{apiToken}} (Staging) expires in 2 days*, or in red *expired 3 days ago: requests that use it get 401 until it is renewed*. The variable is named, never its value.

### Monitors: alert after n failures in a row

- **Alert after** on a monitor (`--alert-after 3`): the webhook is posted only at that many failures in a row, and the recovery only after such an alert, so one blip no longer pages anyone. The default stays 1: the first failure and the first pass after it.

### Monitors: a status page to host

- **Status page** in the Monitors view and `testpion monitor status -o status.html`: every monitor's state now, its uptime over the last 30 days and a block per day, as one self-contained HTML page (no script, nothing from the internet) for GitHub Pages, an intranet or a shared drive; `-o status.md` writes a wiki table, `--json` the data. The output surface is `monitors.status` (`testpion output monitors.status --format html`).

### Monitors: pause for a while

- **Pause ▸ For 1 hour / For 4 hours / Until tomorrow 09:00** on a monitor, with why (*deploy*): it says *paused until 14:30 (deploy)* and the schedule goes on by itself when the time comes, so a deploy or a maintenance window no longer means a monitor left off for good. `testpion monitor pause <name> --for 2h --why "deploy"` (or `--until <time>`), `monitor resume`; `paused`, `pausedUntil`, `pauseReason` in `monitor list --json` and `list_monitors`.

### Team work: comments next to the item

- **Comments for your team** in the Info panel of a request, a folder, a test file, an evaluation, a monitor or any other item: a question or a note, signed with your git name and dated, saved in the workspace under `comments/` (one small file per item, so two people never conflict) and carried by git to the team. Mark as settled greys it and takes it out of the open list; a request's row in the tree shows a speech bubble with its open comments; Home lists the open ones under **Your team is asking**; the Git view names the change *Comments for the team*. `testpion item comment list|add|resolve|delete <item>` and `item comment open --json` (every open comment of the workspace) for pipelines, the MCP tool `team_comments` for agents (read what the team asks before changing an item; answer in the thread), and the AGENTS.md that `testpion agents init` writes says how many are open and where to read them; RPC `comments.*`.

### The judge, judged: a judge fooled by length

- The report card of an evaluation with an LLM judge now says when the judge's scores follow the length of the answers (*The judge "helpful" favours longer answers (its scores follow the length of the answer over 12 cases: the longest third scored 0.91, the shortest 0.4)*), in amber, with what to do about it. Computed from the run, no model is called; `judgeBias` in `testpion eval summary --json` and `eval_summary`.

### Agent evaluations: arguments no case passed

- The report of an agent evaluation now also names the arguments a called tool declares that no case ever passed (*Arguments no case passed: add_task (due)*), in amber like a tool nothing called; `toolUse.argumentsNeverPassed` in `testpion eval summary --json`. A **Write cases for these…** button next to the line opens the case generator with a hint that asks for cases using them.

### Team work: before you pull

- **Waiting on origin/main** in the Git view: when your team pushed, a fold-out lists the incoming commits and what they change in words (*Point search at v2: MCP server Search: URL*) before you pull. `testpion git incoming [--limit n] [--json]` says the same, and an AI agent's `git_status` carries it as `incoming`.

### Git: who are you?

- A computer that has never used git has no name and e-mail, and git refused to commit with a cryptic message. Now the Git view asks *Who are you?*, keeps the answer for this workspace only (never the global git config) and commits again by itself. `testpion git identity` shows or sets it, and a commit from the command line says what to run.

### Team work: a note for your team

- **Add a note for your team** on Home: a few lines shown under the workspace name to everyone who opens it (*Start with Staging; ask Ana for the key*). It is saved in the workspace file, so with git it travels to your team. `testpion workspace note` shows or sets it, and the AGENTS.md that `testpion agents init` writes carries it for AI agents.

### RAG bots: which document mattered?

- **Which document mattered?** in an open sample asks your bot again without each retrieved document in turn and names the ones whose absence changes the answer. It works for a bot whose request takes `"documents": "{{documents}}"`, says the number of calls first, and uses no AI reviewer. `testpion rag ablate <run> --result <id>` does the same.

### OpenAPI: two more notes, for agents and developers

- The OpenAPI lint now also notes a **parameter without a description** and an operation that **documents no failure** (no 4xx, 5xx or default response). Both are information, so they do not fail a build. An AI agent that uses your API as a tool, and a new developer, guess without them.

### MCP: are your tools easy for an agent to use?

- A connected MCP server's **Server info** has a **For AI agents** section, and `testpion mcp --lint` does the same from a terminal. It checks the tool list the way an agent meets it: descriptions that say when to use a tool, parameters that say what they are, destructive tools that say so, names a client accepts, and a list that does not fill the context. The MCP tool `mcp_server_tools` returns the same as `lint`.

### AI quality: are the test cases any good?

- Under the toolbar of **Test cases**, TestPion now says what is off about the cases: a repeated input, cases without the expected answer, a prompt variable a case does not fill, one answer that most cases expect (a model that always says it passes), a very long input, and for a bot with sources the questions that name no gold documents while others do. `testpion eval lint <evaluation>` prints it for scripts and `list_evaluations` carries it as `notes`.

### Agents: which tools were never called

- The report of an agent evaluation now says which tools the cases called (*add_task in 3 cases*) and which of the offered tools **no case called** (*Never called: delete_task*), in amber. A tool nothing calls is a tool nothing tests.

### AI quality: watch a prompt or agent on a schedule

- A **monitor** can now run a saved prompt or agent evaluation every night (or every hour); right-click an evaluation for **Monitor on a schedule…** and **Run in CI…**. A failing case fails it, and **Fail on a drop in pass rate** also fails it when the pass rate falls by more than a number of points against the run before, so a hosted model that changed without a word is noticed. `testpion monitor add … --evaluation … --baseline previous`.

### AI quality: a drop in pass rate shows up by itself

- **Needs attention** now lists a prompt or agent evaluation whose latest run passed clearly fewer cases than the run before it (*passed 5 of 10, down from 9 of 10*), so a model switch or a prompt edit that made it worse is not missed. The saved evaluations list also shows each one's latest result (✓ 6/6, ✗ 4/6). The same list is in `testpion problems` and the MCP tool `what_needs_attention`.

### Team work: secrets to fill in

- After a clone every secret variable is empty, because its value stays on the computer where it was typed. **Needs attention** (Home and the Problems tab) now lists each environment with secrets that have no value here, and a click opens it; the empty field says where to type. `testpion secrets --missing` lists them with the `TESTPION_SECRET_*` variable that gives each one to the CLI and CI, `testpion doctor` warns, and the MCP tool `list_environments` marks them. Only names are listed, never values.

### Docs: work as a team

- A new page, [Work as a team](/getting-started/team): set up git once, invite a teammate, fill in the secrets, see what others changed, and merge calmly, in about ten minutes.

### Docs: when something does not work

- A new page, [When something does not work](/getting-started/troubleshooting): find the fix by what you see (a failed request, a variable that stays as it is, no traffic captured, an AI model that is not set up, git that will not push, an installer warning). Start here links to it.

### AI quality: what changed between two prompts

- **Changes** on a prompt version shows what it changes against the prompt in use, word by word (added words in green, removed words struck through). Each version also says what it changed since the one before. `testpion eval version-diff <evaluation> <version> [other]` prints it for scripts.

### RAG bots: map by meaning

- **Map by meaning…** on a bot run places its questions and documents by what they mean, and lists the *look-alikes* (a retrieved document that reads like a right one it is not) and the *far questions* (no document near them). It asks an embedding model, not your bot. `testpion rag map <run>` and the MCP tool `rag_calibrate` with `map` do the same.

## 0.55.5 — 2026-10-30

### Team work in git



- **Your team's changes** on Home: the commits other people made in the last 14 days, each with what it changed in words (*Ana, 2 hours ago, Point search at v2: MCP server Search: URL*). `testpion git activity`.

- **A toast when your team pushed** (*Your team pushed 2 commits*, with Pull) when the background fetch finds commits and "pull by itself" does not take them.

- **Invite a teammate…** (Git view ⋯): the clone address and the steps for someone new, as one message to copy; a sign-in typed into the address is left out.



- **Pull my team's commits by itself** (Settings ▸ Git, off by default). When the background fetch finds new commits and the workspace has no change of yours (not even a new file), nothing unpushed and no merge under way, TestPion pulls them as a plain fast-forward (`git pull --ff-only`: never a merge, a stash or a rewrite), shows the new version and says who changed what (*Pulled 2 commits from your team (Ana): "Tighten the auth check"*, with an **Open Git** button). With changes of yours it does nothing and the Git view offers Pull as before. `testpion git pull --ff-only` is the same pull in a terminal; the setting is `git.autoPull`.

- **Who last changed it, on hover.** Rest the pointer on a request, environment, flow, MCP server, prompt … in the explorer and a card says who changed it last, when, the commit's message and what it changed. An item with a change of yours not committed yet says so. One shared controller for every list, so a row costs two handlers; the answer is cached by commit (`git.lastChange`).



### Docs for every reader



- **Start here** (docs ▸ Getting started): pick the line that sounds like you (new to testing, tester, building with AI, RAG, team, CI, moving from Postman, using an AI assistant), try the Examples workspace in two minutes, find a task in one table, and learn the words you will meet.

- **A glossary of every word** in plain language, A to Z, each with a link to learn more.

- **Your first request** no longer needs a server: it uses the Examples workspace and a free public test site, explains the status code and the checks, and ends with what to read next.

- **An *In short* box** under the title of 28 key pages (what it is, what you need), a *Next* list at the end of the guides, a plainer home page with a *Choose your path* table, and *Features* with a finder and its long paragraphs as short points.

- The ten densest pages (HTTP Debugger, AI features, Integration testing, Finding your way, Privacy, Import fidelity, Export and import, the test runner, RAG, the MCP server) have their long paragraphs as short points, one sentence each: 190 very long lines became 129.

- A test keeps the front-door pages plain (short sentences and paragraphs, an *In short* box) so they stay easy.



### RAG bots: connect faster



- **The connect dialog recognises the response.** After a probe it says *Looks like LlamaIndex query endpoint · reads "…" and 3 documents* with **Use this mapping**: OpenAI chat (with citations), Anthropic messages with citations, LangServe, LlamaIndex, Haystack, Dify, Flowise, Cohere, LangChain RetrievalQA and a plain answer with sources. Each candidate mapping is tried on your response with the engine's own reader, so it is never a guess; no model is called. `testpion rag probe` and the `rag_probe` tool return the same as `shapes`.



### AI quality: try a wording, keep it as a version



- **Save as a prompt version…** in Try a prompt: the wording you just tried becomes a version of a saved evaluation, beside its other versions. The evaluation keeps the prompt it has until you make the version current. `testpion eval version-save <evaluation> <name> --prompt <text|@file> [--system …]` does the same from a script.



### RAG bots: mark the right documents



- **From a script or an agent:** `testpion rag label document <run> --result <id> --doc <id> --right` (or `--partly`, `--wrong`, `--clear`, and `--add-to-right-documents`), and the MCP tool `rag_label` with `document`. `git_history` with `team: true` lists what your team changed lately.



- **Your verdict on each retrieved document.** In an open sample every retrieved document has *Right*, *Partly* and *Wrong*; the labels are kept with the run, and *Add the documents you marked Right to the right documents of this question* writes them into the saved questions, so the next run measures the retrieval against documents you have read.



### RAG bots: what was under test



- **The report says what was under test.** Name the details your bot reports about itself (corpus version, top k, prompt version) under *Under test* in the connect dialog (`mapping.meta`); every run records them and the report card says *Corpus version v13 (was v12)* with a mark when one changed since the last run, so a score change comes with what changed.



### Agents: compare two models



- **Compare mode for agents.** *Compare* on an agent evaluation adds a variant (another model or other instructions); the table adds *Tool calls per case* and *Same tools as A*, and the sentence says *B used other tools in 1 of 2 cases.* A cheaper model that passes the same cases but calls other tools is a change you want to know about.



### RAG bots: what changed, by question



- **A case against the run before shows the documents.** *Since last run* on a failed case of a bot with sources lists the retrieved documents that were dropped (red) or added (green), how many of the right documents each run found (*1 of 1 → 0 of 1*) and why it fails now (*right document not found*). `testpion eval diff` and the `eval_case_diff` tool carry it as `retrieved`.

- Two short guides in plain language: *Test a RAG bot in 5 minutes* and *Check an AI agent in 5 minutes*, linked from Start here.



### AI quality: review answers



- **Read the answers yourself.** *Review answers* on the report card: ten answers one at a time, the failed ones first and the rest spread across the run; <kbd>G</kbd> good, <kbd>B</kbd> bad, <kbd>J</kbd> / <kbd>K</kbd> next and back, a note if you like. What the checks decided stays hidden until the answer is graded, then it shows whether it agrees; at the end *The checks agreed with you on 8 of 10*. The grades are the run's reviews. *Add the good answers to the test cases* writes them as the expected answers (a case that has one keeps it). `testpion eval review [--export]` and `eval review-add`.



### AI quality: prompt versions



- **Which wording is better?** *Prompt versions* above the prompt: **Save as version…** keeps the prompt (and the agent's instructions) under a name; each version shows the result of the run made with exactly that wording (a run is tied to its version by the hash of the prompt it sent), and the report card says which version a run used. **Make current** asks first, with the numbers, when a version is under the pass line, did worse than the prompt in use, or was never run; the prompt in use is kept as *Before …*. `testpion eval versions | version-save | version-use [--confirm]`, `eval_variants` with `versions: true`.



### Agents: a golden run



- **Has the agent started using other tools?** Mark a run you trust as the **baseline** (the report card of an agent evaluation, or `testpion eval baseline <run>`). Later runs say, case by case, *same tools in the same order*, *dropped X; added Y*, *same tools in another order* or *same tools, but X was called with other arguments*; the report card shows *Tools against the baseline: 4 of 5 cases the same, 1 changed* and *Show the steps* adds the comparison (`eval trajectory --against`, `eval summary` → `agentBaseline`). One field of the saved evaluation; no model is called.



### Agents: see what the agent did



- **The trajectory of an agent case.** A failed agent case has *Show the steps*: the question, each model call, each tool call with its arguments and result, the final answer, down one line, with the tool checks pinned to the step that decided them (green at the call that met a *should call*, red on a forbidden call or on one that broke the allow-list or the call limit, grey *never called* at the end). `testpion eval trajectory <run> <case>`, the MCP tool `eval_case_diff` with `steps: true` and `eval.trajectory` say the same; a run now keeps what the model said at each step. No model is called.



### RAG bots: read a result faster



- **The report card opens on the two goals and the causes.** *Backed by the sources: 5 of 6 · Right documents found: 5 of 6*, then *Why the failed cases failed* as chips in plain words (*claim not backed by the sources*, *right document not found*, *ranked too low* …) that narrow the failed cases to that reason. Rule-based from the run's own scores, no model. In `eval summary`, `eval_summary` and `eval.summary` as `goals`, `causes` and `cause` on each failure.

- **A sample opens by stage.** Question, Retrieved, Used, Answer, one line each, with *start here* on the first stage that went wrong; a right document that was not retrieved is listed with the retrieved document closest to the reference answer.



### Learn by example



- **The Examples workspace teaches MCP, AI quality and RAG bots by example.** New, commented files that run offline and give the same result every time: two MCP mocks (a task list with a resource and a prompt; payments with answers computed by a script) and their tests; one prompt test per kind of check; an evaluation over a dataset; safety probes; an agent with the tools of a mock, as tests and as a table (`should_call` / `should_not_call`); a bot with sources (an offline handbook bot, its saved target, eight questions, an end-to-end check with the offline demo model as the reviewer: 6 of 8 pass, two defects seeded on purpose); the same measures on an answer you already have; and one measure of your own of each kind under `metrics/`. A second offline model, *Offline demo model (examples)*, answers exactly these prompts. Suite **Learn by example**; `testpion run --suite learn`. Existing copies of the Examples workspace get the new files on update. Docs: Examples workspace ▸ Learn by example.

- Found while writing them, fixed: a rag test without a target now hands its `reference_ids` and `reference_contexts` to the retrieval measures (they said "needs the gold chunk ids"); a record whose `reference_ids` is an empty list (a question no document answers) passes the id measures as "nothing to find" instead of failing as a missing column; *negative-rejection* and the failure analysis recognise "I could not find that in the documents" and the like as declining.

- Trying a sample no longer drops the rules the Examples workspace gave the offline demo model (the injection refusal, the pet-shop tool call): the sample's rules go first and the workspace's own are kept after them, with its other headers.

## 0.55.4 — 2026-10-29

### RAG bots: its own place

- **RAG bots is its own rail item** (shown on a new install, next to AI quality), with the work in order as tabs: *Start* (the three steps as cards and your latest bot runs), *Bots* (connect one, any protocol), *Questions* (datasets: write, generate from documents, take from real calls), *Metrics* (your own measures) and *Checks* (the bot evaluations and their runs, under the same strip). AI quality keeps Start, Checks, Try a prompt, Compare and Models and keys for prompts, chatbots and agents; its Checks lists prompt and agent evaluations only, the bots' Checks lists bot evaluations only. Links, saved rails, `openIntent('ai', { tab: 'rag' })` and a bot's ref keep working and land in the new place. A new palette command, *Connect a bot with sources (RAG)*.
- Plain words on that side: a *RAG target* is a *bot*, *Connect a RAG system* is *Connect a bot*, *Data* is *Questions*. The CLI, MCP tools and file formats are unchanged.
- **Try the sample (offline)** on the Start tab of RAG bots: one click makes an offline bot (an MCP mock with four clinic documents, served inside TestPion), six questions with their right documents, and the evaluation *Sample: clinic bot* with the offline demo model as the AI reviewer, runs it and opens the report: *4 of 6 passed*, with two failures on purpose (an answer no document backs; a question whose right document was not found). No key, no network, no server. The same from the command line: `testpion rag sample`; for an agent: `eval_sample { kind: "bot" }`.

### AI quality

- **What changed, in the answer.** *Try a prompt* keeps the answer a tab got before and can show the next one as the lines added and removed against it (*Show what changed since the previous answer*); *Compare* can show the other models' answers as what differs from the first (*Differences from the first*). The one diff view the app has, the same as Git's.
- **The cases that changed since the last run.** The report card lists them, the ones that got worse first, each with *What changed*: the two answers side by side. `eval.summary`, `testpion eval summary` and `eval_summary` carry the list (`flipped`) and a sentence (*Got worse: … Got better: …*).
- **What an evaluation costs over time.** The report card says this run's cost with the run before it and this month's total over its runs (`eval.summary`, `testpion eval summary` and the `eval_summary` tool carry the same `cost` numbers and sentence).

## 0.55.3 — 2026-10-29

A patch release that makes the finishing steps of a run reliable on Windows and re-checks what 0.55.2 shipped.

- **A leftover temporary folder never fails a run or hides its result.** The temporary workspace that `testpion test`, `run`, `flow scale`, `openapi` and the merge-conflict view create is now removed with retries, and a folder that a virus scanner or indexer still holds is left for the system to clear. Before, Windows could answer "directory not empty" from the final clean-up and turn a finished run into an error.
- **Tests that depend on timing are steadier on shared machines.** The late-answer check of `tp.require`, the Debugger gateway set-up and the command-line start-up check now leave room for a loaded runner; the start-up check keeps the module census as its strict guard.
- **More of the app is covered by the end-to-end suite.** The "Fill coverage gaps with AI" button of the API Coverage tab, and the change marks of script packages and Debugger rules.

## 0.55.2 — 2026-10-29

A fix for 0.55.1. Update to get it.

- **Compare and evaluation runs no longer fail on a temporary folder.** On Windows a virus scanner or indexer can hold a file for a moment while a run cleans up its temporary dataset folder; the run then failed with "ENOTEMPTY, Directory not empty" (seen in Compare: the second version never finished). The clean-up now retries and, if the folder still cannot be removed, leaves it to the system instead of failing the run.

## 0.55.1 — 2026-10-29

A fix for 0.55.0. Nothing new to learn; update to get it.

- **Comparing model versions works again on every Node.** Compare (AI quality ▸ Compare) and other calls made from a second session sent their requests with a connection pool that Node 24's built-in fetch refuses, so the second variant never finished ("Waiting for B"). Those requests now use TestPion's own fetch.
- **Launching a program through the proxy** knows `C:\…\java.exe` style paths on macOS and Linux too.
- **Tests and CI:** the deep-collection robustness test no longer overflows the stack on Linux and macOS, and the installed-app checks run the command line with the system Node (the installed app deliberately cannot act as Node).

## 0.55.0 — 2026-10-29

### HTTP Debugger: shape the traffic

- **Network speed** (Capture menu): *3G*, *4G*, *Slow* or your own download, upload and delay, applied to what passes through the proxy. `testpion debugger capture --throttle 3g`, `debug.setSpeed`.
- **Host remap**: send a name to another address (like a hosts file) for this capture only; **Import a hosts file…** and `testpion debugger remap`.
- **Map local and redirect**: answer a request from a file or a folder, or rewrite the redirect target; rules can also replace text in a request or a response, set a status, or **fail on purpose** (drop the connection, time out, cut the body, answer an error).
- **WebSocket frame rules**: change, drop or delay the text frames of a connection.
- **Automatic breakpoints**, **pause listing**, **ready-made rules** (disable caching, remove encodings, ask for gzip, user agents, require proxy sign-in), **notes and colour marks** saved in the HAR, and `--disable-quic` so browsers use HTTP/1.1 and HTTP/2 through the proxy.
- **Any rule from JSON**: `testpion debugger rule`, MCP `debugger_rules`; **Presets**: `testpion debugger presets`.

### HTTP Debugger: the grid for power users

- **Select matching** (*Status is at least 400*, *Domain contains api*, …) and a `!` command bar in <kbd>Ctrl</kbd>+<kbd>K</kbd>; **Group by** domain, application or connection; **Columns** for any header and for GraphQL, caching, content encoding, client port and protocol, kept at the right edge of the grid.
- **Resend many times** (10 times, the selected in order, or *Resend…*), **copy as** PowerShell, fetch or HTTPie, and the **list of programs** that hold network connections, with **Capture only** on one.
- **Terminal and agents**: `testpion debugger exchanges|replay|snippet|programs|show`, MCP `debugger_exchanges`, `debugger_replay`, `debugger_programs`.

### HTTP Debugger: companies and teams

- **Connections…** (Capture menu): reach servers through the corporate gateway (system settings or an address, with a bypass list), trust extra certificate authorities, and present client certificates to the servers that ask. The gateway password and key passphrases live in the secret store; a capture that cannot read a configured file does not start.
- **Start a program through the proxy** for node, python, java, dotnet, curl, Chromium and Firefox, with the variables and switches each one reads.
- **Fiddler files**: **Export as a Fiddler session (.saz)** and **Import Fiddler rules (.farx)** (partial: each rule is reported as imported, imported off or skipped, with the reason).
- **Compare with an earlier session** (added, removed, status or timing changed), **Share as a bundle (.tpbundle)** (masked session, rules and notes in one file; also `git share-session --bundle`), and **Keep the whole session** for captures beyond 5,000 requests.
- **Terminal and agents**: `testpion debugger export --saz|--bundle`, `debugger farx|diff|open|gateway|launch`, MCP `debugger_session` and `debugger_capture` (`launch`, gateway options).

### AI quality: agents, bots with sources, one place

- **One rail item, AI quality**, replaces AI Lab and Evaluations, with the tabs *Start*, *Checks*, *Try a prompt*, *Compare*, *RAG bots* and *Models and keys*. Links and saved layouts that name the old items still work.
- **Agent checks in the wizard**: choose *An agent with tools*, write mock tools (or tick MCP servers) and per case what the agent **should call** and **should not call**. It saves the same evaluation file (`type: agent`).
- **RAG bots wizard**: connect a bot, add questions (generate them from your documents or real calls), pick two goals (answers backed by the sources; the right documents found) and run the standard set of five checks, with **More checks…** for the full catalogue.

### Git: change marks for the last five kinds

- Workspace variables, proto files, script packages, the MCP mock file and the Debugger rules now show the same change mark as every other item.

### Known limits of this release

- **Debugger**: the Fiddler `.farx` import is partial (the format is not published); a SAZ with more than about 6,600 exchanges is over the importer's file limit; the grid still shows the newest 5,000 requests in large-session mode; frame rules change whole text frames only; fault rules do not apply to gRPC or to undecrypted tunnels; map-local replies are not paced by Network speed; binary bodies (MessagePack, Protobuf) are not saved in a HAR; only `http://` gateways are supported.
- **AI quality**: the case table is for prompt evaluations (bots with sources keep their own editor); Compare is not offered for agents or bots with sources; the spend cap cannot hold for a model with no price; the AI reviewer's cost is an estimate.

### Tests from a spec: ran twice on a mock, and one more way in

- **Stable, checked offline**: the tests TestPion proposes for an API definition now also run twice on a mock built from the document itself (401 without credentials, the documented 4xx for a body that breaks the schema, 404 for an id that does not exist, the example otherwise). The review's *spec-stable* badge names a test that gave another result the second time or cannot pass on the document's mock; nothing is hidden.
- **Fill coverage gaps with AI** in *API coverage* and *Generate tests from this spec…* in an API definition's *Generate tests* menu open the same From a spec dialog.
- **CLI and MCP**: `testpion generate tests --ai --gaps-only` (the defaults, now spelled out) and `generate_tests { ai: true }` give the same proposal as `spec_tests_generate`.

Every list of saved items (prompts, evaluations, load tests, monitors, MCP servers, API definitions, datasets) now keeps its items in folders: the ones that have none are in a built-in General folder, which is shown first and cannot be renamed or deleted. Nothing changes in your files.

### AI quality: the wizard, test cases written by AI, a reviewer you can trust

- **The wizard for "Answers are correct"**: the first card on **Start** opens three steps (what are you testing, your cases, what is a good answer) with the cost of the run under every step and **Run** on from step 2. It saves the same evaluation file as the editor (no new format), and **Open the full editor** takes the draft there at any step. From the card to a running evaluation on pasted cases takes six clicks.
- **Generate test cases with AI**: **Generate with AI…** on the Test cases tab (and in the wizard) writes cases from the prompt, an API definition, the saved requests of a collection or folder, your documents (the `rag generate-dataset` engine) or real calls in History. Each case is verified (fills every variable, not a repeat, names something the source has, looks like a real call) and shown in the proposal review; a failing case is unticked; nothing is added until you accept, and **Undo** takes it back. `testpion eval generate-cases`, MCP `eval_generate_cases`, RPC `eval.generateCases` (AI task `eval-cases`). The offline demo model writes six cases with no key.
- **Trust the AI reviewer**: on the Checks tab of an evaluation with a check graded by an AI reviewer, grade ten answers of the last run yourself (its verdict stays hidden) and see how often it agreed, with kappa, too lenient / too strict and the answers where you differ. It is the calibration card of bots with sources, moved to one shared card. `testpion eval trust`, MCP `eval_trust_reviewer`, RPC `eval.trust`.
- **Docs**: one entry page, [Check an AI answer in 5 minutes](/getting-started/check-an-ai-answer), and a [glossary](/ai-testing/glossary) of the plain words.

### AI quality: the first result without a key, what a run costs, test cases as a table

- **Try the sample (offline)**: AI Lab opens on **Start** (cards by task, your latest runs with how many passed). One click adds the offline demo model, makes the 10-case evaluation *Sample: support intents*, runs it and shows **10 of 10 passed** with an **Offline demo** label. `testpion eval sample`, MCP `eval_sample`, RPC `ai.sample`.
- **The price beside Run**: *Run 20 cases · about $0.03*, with the cases, calls and time; *free* for the offline demo model and models on this computer; *cost unknown* with **Set a price…** for a model with no price. `testpion eval estimate`, MCP `eval_estimate`, RPC `eval.estimate`.
- **Spend cap**: a run on a paid model stops at $1.00 (**Options**, **Spend cap (USD)**, `--max-cost`, `max_cost_usd`; 0 is no cap) and says how far it got; a run estimated over $0.50 or 100 calls asks once (`--yes`, `confirm: true`).
- **The result starts with a sentence**: a chip above the run says *17 of 20 passed*, with cost and time. The empty Run pane says what a run does and offers the sample. **To review** appears after the first verdict.
- **Run in CI from an evaluation**: **Run in CI…** on the result, `testpion ci github --evaluation NAME`, `ci_config` with `evaluation`. The pipeline runs `eval run NAME --baseline last-good --fail-on-regression --yes`; `--baseline last-good` is the last run that passed.
- **Test cases as a table**: type in cells, **Paste cases…** from a spreadsheet (columns found and mapped), **Enter** adds a case, thousands of cases stay quick. **Edit as text** keeps the file's own text.
- **What is a good answer?**: tick the common checks, each with a sentence, and press **Try on case N** to see the reply and why it passed or failed before saving. `testpion eval check`, MCP `eval_try_check`, RPC `eval.tryCheck`. A paid model shows its cost first.

### AI quality: the report card, why a case failed, compare versions

- **One report card for a run**: the sentence (*17 of 20 passed*), cost and time, how it compares with the last run, a trend line, the **pass line** (Options), how many cases passed each check, and the failed cases first. The same words come from `testpion eval summary`, MCP `eval_summary` and RPC `eval.summary`. It also tops the RAG metrics and the runs overview of Evaluations.
- **Why did this fail?** on a failed case: an AI reviewer's own reason when there is one, else the AI assistant explains it (what is sent and the cost shown first). `testpion eval why`, MCP `eval_explain_failure`, task `eval-why`.
- **Since last run**: a failed case's reply next to its reply in the run before, with whether it got better or worse. `testpion eval diff`, MCP `eval_case_diff`.
- **Compare**: run the same test cases on other models or prompt versions of one evaluation; a table says who passed more, cost less and was faster, with one sentence. **Model comparison** has **Compare on many cases**. `testpion eval run --variants`, `eval variants`, MCP `run_evaluation` `variants` and `eval_variants`.

### Machine safety

- **The system proxy no longer outlives TestPion**: the old setting is written to a private file before it is changed and deleted after it is put back; the next start restores it when a crash or kill left it pointing at TestPion; our own address is never taken for "the old setting"; quitting restores it first, with a limit of its own; a part-way change on macOS or GNOME is undone; the system follows when the proxy moves to another port.
- **The root certificate**: installing adds the new root first and then removes older ones of the same name by their hash; "trusted" reads the hash lines of `certutil` / `security` and is true, false or not known (a failing tool is no longer "no"; the answer is kept for 30 s).
- **Saving a session never blocks the app**: Stop, Save, AutoSave and quitting write the HAR a few exchanges at a time to a temporary file and rename it; quitting waits for a write in flight.
- **The AutoSave is private**: it is in the app's data folder instead of the workspace, and tokens in it are masked by their shape. An AutoSave an earlier version left in the workspace moves there.
- **The proxy**: no `Proxy-Authorization` on WebSocket upgrades; the proxy's own page escapes the Host and sends a CSP; devices on the network do not share upstream HTTP/1.1 or HTTP/2 connections with this computer's own programs.
- **Capture calls**: a browser start page must be http or https (not a `--switch`); `debug.openSession` has a size limit; parameters of the capture calls are checked; the capture terminal also trusts the root certificate (`NODE_EXTRA_CA_CERTS`, `REQUESTS_CA_BUNDLE`, `SSL_CERT_FILE`, `CURL_CA_BUNDLE`) when HTTPS is decrypted.
- **Programs that outlive a timeout**: a secret-manager command or an `npx`-started MCP server that is stopped takes its children with it (`taskkill /T` on Windows).

### HTTP Debugger

- **JavaScript rule scripts** (FG-21): a rule kind **Run a JavaScript script** with `onRequest(ctx)` / `onResponse(ctx)`: set or remove headers, rewrite bodies and status, answer without the server, delay, highlight, ignore. Same QuickJS sandbox as request scripts (no network, files or secrets; 100 ms a hook, 16 MB; a failing hook is skipped and traffic goes on), a script file of the workspace or inline text, and a **Test** button that shows what a script would do to a captured exchange. `testpion debugger script test|add|list`, MCP `debugger_scripts`, `debugger_rules` kind `script`.
- **The engine as an SDK** (FG-25): `@testpion/core` documented as a library with a runnable example (`examples/sdk/debugger-proxy.mjs`) and a CLI cookbook (docs: The engine as an SDK).
- **AI traffic inspector** (FG-18): an **AI call** tab and column for calls to OpenAI (and compatible), Anthropic, Gemini and Ollama, and for MCP JSON-RPC: model, system prompt, messages, tools offered, the answer (a streamed one put back together), tool calls, token usage, a cost estimate, a prompt-cache hint; keys and tokens are masked. `testpion debugger show <har> <id> --view ai`, MCP `debugger_exchange` `view: ai`, `debugger_exchanges` `include: ["ai"]`.
- **Content views** (FG-8, FG-19, FG-20): tabs that fit the body: **Image** (format, pixels, size), **XML** (a foldable tree), **Preview** (HTML in a sandboxed frame, scripts and network off), **Form** (URL-encoded fields, multipart parts), **GraphQL** (operation in the URL cell and its own column, formatted query, variables, errors), **MessagePack**, **Protobuf** (field by field, no schema), **SignalR**, **Socket.IO**, **Syntax**. **TLS and certificate** and **Caching** sections in Summary (FG-10): version, cipher, certificate validity and names with findings in words, and whether a browser would cache the response. `testpion debugger show <har> <id> --view <name>`, MCP `debugger_exchange` `view`, `debugger_exchanges` `include: caching | tls | graphql`.

- **One button starts it all**: **Capture all traffic** starts the proxy, points the system proxy at it (localhost too on Windows) and asks once to see inside HTTPS. The small arrow offers **Only a program I point at the proxy**; the duplicate "Start capturing" button is gone, and **Capture** keeps the narrower ways (a browser, a terminal, a phone, one API).
- **HTTPS in one click, asked once**: a trusted certificate just turns decryption on; when this computer cannot tell (Linux) the steps are shown once and nothing is installed; a refusal (**Keep HTTPS as tunnels**) can be undone later from **HTTPS ▸ See inside HTTPS…** or the notice. If the system proxy cannot be set, nothing else is asked or installed. The certificate is trusted by its fingerprint.
- **Quick filters you can trust**: **Capture only** and **Filter out** in a row's menu use the same matcher as the rules (ports, method lists, program globs), several **Capture only** chips keep the rows of any of them, and a rule is named from what it matches (*Filter out Domain = x*), not with `!=`. Chips are not saved in filter presets, read clearly in light mode, and say the rule stays.
- **Inspector tabs**: **Params**, **Cookies**, **Summary** (the same table as the dock) and **Error** with what to check; **Hide tunnels**, **Clear filters** and **Remove all** (rules, with Undo) are labelled buttons; **Save session** and **Clear** sit at the right behind a divider and are the same actions as in the Session menu.
- **Menus that fit and work from the keyboard**: the row menu opens with <kbd>Shift</kbd>+<kbd>F10</kbd> or the Menu key; **Keep this host encrypted** shows only when it means something.
- **For agents and scripts**: `testpion debugger capture --system-proxy --decrypt --yes --json`, `testpion debugger certificate [--install]`, MCP `debugger_certificate`, `debugger_no_decrypt`, `system_proxy` on `debugger_capture` (asks the user), and `hide_tunnels` and `include: params | cookies | summary` on `debugger_exchanges`.

### Cloud foundation, stage 1

Nothing changes for the desktop app; the engine is now safe to host for several people in one process (planning/cloud-stage-1.md).

- **A context for every call**: who calls, what they may do, a cancel signal, a request id and an optional deadline travel with each RPC call. The window (or a bridge) cancels a call by its id (`rpc.cancel`), the dev bridge cancels the calls of a connection that closed, and sends, runs, load tests, AI, gRPC, saves and fuzz runs stop with it.
- **Two people, one process**: the proxy, extra certificates and connection pools, the import previews, the fuzz run and the "already told" lists belong to the session, not the process (`planning/cloud-globals.md` lists what is left and why it is safe; a test fails when new process-wide state has no row).
- **Scripts can run off the main thread**: a pool of worker threads runs the same sandbox (`TESTPION_SCRIPT_WORKERS=1`); eight CPU-heavy scripts take 0.9 s instead of 2.3 s, a hung one is ended, and trust gates, secrets and limits work as before.
- **`TESTPION_ALLOW_PROCESSES=0` now stops every program the engine starts** (git, secret-manager commands, browsers), not only MCP servers; one place starts them (a test fails on any other).
- **Browser launchers, the root-certificate installer and the system proxy** moved to `@testpion/core/desktop`, out of the engine's main entry.
- **The dev bridge honours backpressure** (a client that does not read is trimmed, then disconnected) and the window checks the version of the interface when it connects; the parameter types of every RPC method are generated from the backend's tables.

### Faster engine

Measured on the owner's (busy) Windows box; before to after.

- **Load tests no longer sort every sample every second**: live percentiles come from a log-bucket histogram past 20,000 samples (within 0.55 %), exact below. Ten snapshots of 5 million samples: 1,859 ms to 0 ms, constant memory.
- **Trace batches no longer block the app**: files are written through the thread pool and rows go in transactions of 50 (a 500-trace batch was one 259-327 ms synchronous block; now 5 ms), and derived files are no longer hashed.
- **Git**: describing a 9,000-item list file 888 ms to 15 ms; merging two 5,000-item folders keeps the predecessor instead of rescanning (70 ms to 37 ms); `git-perf` honours `TESTPION_PERF_SLACK`.
- **A request on a pooled connection the server had closed is sent once more on a new connection** (GET, HEAD, PUT, DELETE ...): the likely cause of the one lost request of 2,600 under load.
- **Variables set by scripts are written once** per burst, run and close instead of one fsync per `tp.environment.set`.
- **Big bodies are cut before they are parsed**: the console entry for a 2.2 MB body 124 ms to 0 ms; a result row for a 1 MB response is under 2.5 KB (was about 5.4 KB per row, 4,000 characters of output; now 1,500).
- **Per send**: the environment check uses the shared view (no parse of every environment file), a payload file is written only for bodies that do not fit the preview (or small binary ones), GraphQL payload files are tracked in history (they were never pruned).
- **Desktop bundle**: Kafka, MQTT, Socket.IO, MySQL, node-forge, the HTML parser and Handlebars load on first use from `dist-electron/lazy`: `main.cjs` 17.4 MB to 12.2 MB, `cli.cjs` 16.5 to 11.3 MB, with a size budget in the build.
- **CLI**: `node:http` and `node:dns` load at first use in the bundle: `testpion collections --json` 281-365 ms to 160 ms (bare Node 46 ms). A stale bundle now says so instead of silently loading 1,000 files; the compile cache is written 4 s after start so a killed `mcp-server` still fills it.
- **MCP**: the flow scan waits for the first request (construction with 3,000 test files 284 ms to 7 ms); `tools/list` drops repeated notes and titles (335 KB to 314 KB; minimal 36 KB).
- **Debugger**: a 50 MB WebSocket frame in 64 KB chunks 8,834 ms to 17 ms; a 10 MB SSE line 2,195 ms to 77 ms (client parser 940 ms to 18 ms); decompression capped at 64 MB; bodies held up to 64 MB and sent on beyond it; held binary responses keep their bytes; the session budget counts frames, events and gRPC messages; deep search no longer lowercases every body.
- **Other**: deleting old runs is async and batched; SQL metric queries share pooled workers (100 queries 17,272 ms to 532 ms); a promise per result is gone from the runner (50,000 steps: heap +15 MB to +5 MB); Quick Open lowercases documents once (10 queries over 300 x 100 KB files 973 ms to 429 ms); re-import finds nodes through one map (10k plan 1,177 ms to 644 ms, apply 3,980 ms to 1,086 ms).
- **Second pass** (same box):
  - **Desktop bundle**: undici, GraphQL, QuickJS, ajv, pg and the MCP SDK (one shared file) also load on first use: `main.cjs` 17.4 MB to 7.5 MB (budget 8 MB, enforced by the build), `cli.cjs` 16.5 to 6.6 MB. The packaged app (electron-builder `--dir`, output outside the repo) holds `dist-electron/lazy/*.cjs` in its asar and passes the `core` and `perf-large-workspace` plans. Startup marks (`_startup` plan, loaded box): mainLoaded 340 to 221 ms, backendReady 1,005 to 527 ms, readyToShow 967 to 493 ms.
  - **MCP**: the default `full` `tools/list` is compact: 314 KB to 197 KB for 204 tools (names, arguments and enums unchanged; descriptions keep what and when, parameter descriptions are cut to a phrase). `--profile verbose` (or `TESTPION_MCP_PROFILE`) lists the complete entries; `search_tools` with `name` returns one tool's complete entry in any profile. The MCP SDK's server side is bundled into one file by the CLI build: `mcp-server` start 909 to 361 ms (best of six, warm compile cache).
  - **Concurrency**: the rate limiter pruned the whole last minute on every call (200,000 acquires 121 s to 75 ms); the semaphore queue is O(1) (50,000 waiters with 25,000 cancelled 5.7 s to 1.8 s).
  - **Connection data under load**: more than 200 concurrent requests lost their connection details (new-vs-reused undercounted); looked up by request key now. Load tests above 256 virtual users get a pool as wide as they are. Successful DNS lookups are cached for 10 s and shared by concurrent callers (1,000 lookups, one resolver call).
  - **Debugger proxy**: one TLS context per leaf certificate and one upstream agent per trust configuration; a stalled upstream ends the exchange after 60 s; closing the proxy ends its HTTP/2 sessions.
  - **Smaller things**: the flow designer finds step lines in one scan; variable rename skips collections that never name the variable; the runner's variable tracker reads the scopes only when a value changed; the setup discovery of a rerun uses a binary search; imports from Thunder, Yaak, Postman v3, OpenCollection, Bruno and Insomnia group by parent once; script packages and history pruning no longer hit the disk on every send; SSE events and remembered step responses are capped by size; the text cache counts parsed documents.

### Friendlier everywhere

- **Dialogs open with the cursor in their first field**, never on the Close button, so you can type at once; a field that asked for the focus itself keeps it. **Enter saves, moves, runs or imports**: in any dialog, Enter in a single-line field (Ctrl+Enter in a multi-line one) is the dialog's main button, and does nothing while that button is disabled. Fifty dialogs, one mechanism (`Modal onSubmit`).
- **A disabled button or menu item says why.** Hover (or focus) a greyed button or menu item and its tooltip gives the reason in plain words: *Nothing changed yet*, *Tick at least one request to run*, *Introspect the schema first*, *No shell was found: install PowerShell or bash*, *This exchange has no request body* … (`reason` on Button, IconButton and menu items; a disabled icon button could not show a tooltip at all before).
- **Help is one click away**: the **?** at the right end of the top bar opens the docs page of the view on screen; page headers (a monitor, a load test, Git, the HTTP Debugger) and dialogs with a page of their own have the same **?**.
- **Settings cannot be lost**: Save settings is enabled only once something changed (and says so otherwise), Ctrl+S saves, and leaving the view with unsaved changes asks first, like closing an edited request. The default timeout and the maximum virtual users say their default and what they do.
- **Every shortcut is listed**: the HTTP Debugger's keys (Ctrl+F the filter, Ctrl+E clear the session, which asks first) and the flow designer's are in the Shortcuts dialog and Settings ▸ Keyboard; Ctrl+Enter inside a dialog no longer also sends the request behind it.
- **No silent failures**: saving a GraphQL request as a test file with variables that are not valid JSON now says so instead of saving the test without them; "(copied)" is said only when the clipboard took the text, and a refused copy is reported (the mock URL, the recording URL, the assistant's code blocks).
- Icon-only buttons (move a rule, copy a line, rate a result, remove a topic) are named for screen readers and tooltips.
- Docs: Settings ▸ Privacy is **Privacy & security**; the Postman migration page says *Settings ▸ Data* is Postman's own settings.

### One row, one delete, one empty state

- **Every list row is the same row.** Traces, the MCP protocol trace, the Collections list, Git's commits, a trace's spans and the sidebar's Environments and History panes now use the row every tree uses: ↑ ↓ Home End and typeahead move between rows, Enter opens, and where the row is an item, right-click, ⋯, Shift+F10, F2 and Delete work as they do in the explorer. A collection in the Collections list has the same menu as in the explorer. A selected row is one colour everywhere, in both themes.
- **Delete the open item from its ⋯.** Monitors, collections, MCP servers, test files, load tests, evaluations, prompts, datasets and API definitions show the item's own menu (the same as its row's) in the editor, with **Delete…**. "Delete monitor", the red Delete button of a collection and the test file's "Delete file" button are gone.
- **A delete behaves the same wherever you ask for it.** Each kind of item says how it is deleted: at once with **Undo** (collections, environments, requests, test files, monitors, saved items, MCP servers, Debugger rules and filter presets, a cookie), or after a question when it cannot be put back (history entries, captured exchanges, a git branch, runs, script packages). A test file deleted from its editor can now be undone, like one deleted from the tree; deleting history entries and captured exchanges asks first, and a failure says so instead of failing silently. `testpion kinds --json` and the MCP `list_kinds` tool show each kind's delete policy.
- **Empty states offer the step they name.** Home's "No collections yet" (New collection, Import…), "No environments" (New environment), the Debugger's "Nothing captured yet" (Start the proxy, Record a flow…), "No runs yet" (Run all tests, Run collection, Run the flow), examples (Send, Save to collection…), gRPC proto files (Add .proto file…, Use server reflection), Load tests (Start load test), Debugger rules (New rule, Presets), RAG datasets, Git not installed (Open git-scm.com) and more. Every "Couldn't read…" state has **Retry**. A wait shows a spinner with what it is doing, not an empty page titled "Loading…".
- **Closing the last tab** of Monitors or Environments shows the same "No open …" page as Tests, Load tests, Evaluations and the Playground, with a New button.

### Faster window (UI performance audit, 2026-10-21)

- **The Console keeps its frames while requests stream in.** Rows are keyed by their entry instead of their place in the 500-entry buffer, so a new entry no longer remounts every row; an entry you opened stays open as the buffer slides; the backend sends console entries and application log records in batches, as it does a run's events. Sending 100 requests past a full console: worst frame 250 ms → 34 ms, long tasks 28 (about 150 ms each) → none, and the opened entry stays open (`perf-console`, new).
- **The Debugger's detail panes are laid out once per exchange.** While capturing, the list no longer re-sorts its 5,000 rows on every sync, the panes are not rendered again when the selected exchange did not change, a big body (over 64 KB) is pretty-printed or hex-dumped after the pane paints, and a search in bodies runs at most every 2 s. Selecting a 2,000-row range: 49 ms → 19 ms (`perf-debugger`, new step); capturing 50 requests with a 400 KB body open: no long task, worst frame 33 ms before and after (new step, kept as a gate).
- **Opening the palette, a dialog or the bottom panel no longer renders every open view**, and opening an item renders only the view it is for. Startup reads the app info, the settings and the workspace at once, and the code editor is loaded once a view that shows one opens (not on every start).
- **Fewer reads after every save.** The Problems list is one shared read (the status bar, the Problems panel and Home used to read it each), redone 0.5 s after the files it depends on changed; the backend's answer is kept until those files change (a run's results or a sent request no longer recompute it), and every collection is read once for it. The Git view no longer runs its git commands after every save while it is hidden: it reads once when shown again. Monitors read each results file once per change, and the list reloads only for changed monitors.
- **Sending, code snippets and variable hovers no longer parse the whole collection and every environment each time**: the engine reads shared, read-only copies kept while the files are unchanged; Copy as … builds one context.
- **A run's results are paged from an index**, not by parsing the whole results file per page or keystroke (a page of a 50,000-result run from the index in a few ms); the results filter waits for typing to stop, and the newest query's answer always wins (keystrokes typed while a page loaded were dropped).
- MCP traces merge each batch of events once per server; the WebSocket message filter and the selected message's tree, and the MCP and trace trees, are made once per change, so an expanded tree no longer folds up as messages arrive. A gRPC server stream keeps its last 20,000 messages; GraphQL subscription events and trace spans are virtual lists with stable ids; the WebSocket rate meter, the Debugger's rule hit counts and the monitors' countdown stop while hidden. A WebSocket that fails to connect or is closed by the server leaves nothing behind in the backend; `history.list` pages are at most 1,000 entries.
- **Saving a big body as pretty JSON** re-indents it in 64 KB slices (a 256 KB slice held Electron's main thread for up to 35 ms) and renames the finished file without blocking. The `perf-output-download` gate now reports the slowest frame's Long Animation Frame breakdown and when it happened: the remaining 50 ms frame on a busy machine has no script, style or layout in the window (it is outside the renderer), and comes at a different moment each run (base build alone: 17, 50, 50 ms; after: 17–50 ms over six runs, 33 ms in the final one).
- **The Git view reads only what a save changed.** A save while it is shown is one status read (at once, shared with the status bar and the change marks); the branches, the history and the pull request link are read again only when HEAD or a branch moved (git.status now carries the commit HEAD points at and a stamp of the branches, read without running git, so a merge, a commit or a new branch made in a terminal is still seen), the big-files check and what was set aside only when the files or the stash changed. A save that changed nothing git sees: 11 calls (two full reads and the big-files check, each with several git processes) → 1; one that changed a file → 2. Hidden, the view asks git for nothing of its own. A git operation is read at once and again once things settled, and the status is read when the window comes back to the front (git may have been run in a terminal). **Changes made outside the app are no longer lost when the system's file-event buffer overflows** (a merge or a checkout while the app was busy left one event naming no file, which was dropped): every file is looked at again instead.
- **The HTTP editor loads when it is first shown, not at startup.** Its tabs live in their own store: the tab strip, Close all from any editor, a request deleted elsewhere and a file changed on disk reach them without the editor (the editor used to be kept mounted for that, and unmounting it left an HTTP tab behind on Close all).
- **A long list of Git changes draws only what is on screen**: over 300 lines (an import, a branch switch), one line per file and per item, a window of them drawn (2,000 changed files: about 30 rows in the page instead of 2,000 cards).
- Rows keep their state: a key–value table (headers, params, variables) keys its rows by an id of their own, so removing a row no longer moves a revealed secret or a field's state to the row below; the JSON table, the environment matrix and the Problems list key by what a row is, not its place, and the JSON table does not draw its rows again on a sort or a keystroke in its filter.
- Typing in a request no longer scans the whole request (a 2 MB body included) for its {{variables}} on every keystroke: once typing pauses; the "this looks like JSON" hint parses the body then too. A JSON tree's key menu, a gRPC stream row's text and a flow step's hover card are made when needed, once.
- Fewer calls: reads asked for twice as the window opens (certificates, collection health, saved calls and connections) share one call; the Info panel uses the git status the status bar already has; moving a folder of test files is one call (it was two per file); the window reads several whole collections in one call; Quick Open looks at the time of each collection file before reading it (and now finds a collection whose file is named otherwise); the explorer's dataset counts are kept while the files are unchanged; Settings ▸ Storage measures the runs and traces folders without holding up the app.
- Memory: saved Debugger sessions open in tabs share one body budget (each had its own 200 M); the history store used when SQLite cannot load keeps the database's limits (20,000 history entries, 50,000 traces), loads in one pass and pages without sorting everything.
- Tests: a render-count harness for the window's components (`tests/helpers-render*.ts`) pins that console rows do not remount on append, that the shell does not render its views on an unrelated store change or another view's intent, and that a JSON tree keeps what was expanded when its parent renders again; unit tests for the parsed-file cache, the attention cache, the results index and the event merges.

### The same control looks and works the same in every view

- **Colours follow the theme everywhere.** A trace's waterfall used fixed light-theme colours, also in dark mode: each kind of span (HTTP, GraphQL, AI, MCP, tool, evaluation, test, script) now has its colour token with a light and a dark shade, the same as the kind's badge elsewhere. The command palette and Quick Open dim the window with the same tint as every dialog, and every status dot (passing, failing, running, unsaved, has a script) is one size and shape.
- **One height for every header bar.** The bottom panel's Problems, Logs, Console and Terminal bars, a payload's title, a schema's header and the other panes' bars are one height, the height of an output's bar and of the tab strips: switching Problems → Console no longer moves the content.
- **One tab strip.** The bottom panel's tabs, the terminals and a request's Pre-request / Post-response scripts use the app's tab strips (the terminals are document tabs with ✕, middle-click and the tab menu; the scripts are tabs above the editor at any width). Every tab strip is named for a screen reader and ← → Home End move between its tabs; the sidebar's pane switch and the document tabs too.
- **One filter box.** Every list and output filter (traces, history, MCP messages, the GraphQL schema, WebSocket messages, tables, tools, environments, runs, the console, the explorer …) is the same box: one height, a search icon, a name for screen readers, and Esc clears it.
- **One copy feedback.** Every copy button says it with the same toast ("Copied the setup", "Copied the request payload"); no button turns into a tick or "Copied" of its own any more, and a refused copy is reported the same way everywhere. A trace payload's quick Copy is a named button.
- **Sentence case everywhere**: *All applications*, *All domains*, *All types*, *Query params*, *Path variables*, *Filter out*, *Capture only*, *Insert snippet…*, *URL decode* / *Hex encode* …, *Auto-reply*, *Highlight rule*, *Request details* / *Response details*, *IP address*, *Open settings*, *Open tests*, and every command in the command palette (*Rerun last run*, *Reopen closed tab*, *Download output…* …). The native window menu keeps its platform's capitals.
- **One name for one export.** A collection's export choices are one list with one set of words: the Collections list's **Export** shows them under the collection's name, and the open collection's ⋯ menu has them (the second Export button in its header is gone).
- **Smaller things**: kinds of call are named the same in History, Traces, the console and the activity and run charts (*HTTP*, *GraphQL*, *gRPC*, *MCP*, *AI*); counts use the one plural; the Logs level is the app's drop-down; section titles are one style; text sizes come from one scale that follows the font-size and density settings; an icon button's icon has one size per button size; the MCP protocol trace's bar keeps its download control in view in a narrow pane.

### More robust

Robustness review of 2026-10-22 (`planning/review-2026-10-22-robustness.md`): every finding fixed, each with a regression test.

- **Switching workspace during a run no longer loses the run.** The run is stopped, writes its results and history row, and only then is the old workspace's database closed (before, the run ended in an error and never reached History).
- **The collection cache stays small.** A collection that is saved again and again keeps one parsed copy, not one per save (a heavy editing day grew by hundreds of megabytes); the cache holds at most 64 collections.
- **A crashed window comes back.** If the window's page dies (out of memory, a graphics crash) it is written to the app log and reloaded once; a second crash within a minute asks Reload or Quit instead of leaving a white window. Other process crashes are logged too.
- **A full disk no longer hides a response.** The history entry, the trace and the certificate of a request are saved best-effort: when the disk is full or read-only the response is still shown, a message says what is missing (once a minute), and the entry of a failed send points at its saved body. A full disk, a read-only folder, a path that is too long and too many open files are named as such (not as a protocol error) with what to do.
- **A damaged history database is never swapped for an empty second store.** `database.sqlite` that is damaged is set aside as `database.sqlite.broken-<time>` and a new one starts, with a message; one that is locked or written by a newer TestPion is left alone and History is not saved meanwhile (it used to switch silently to `metadata.jsonl`, and the two diverged). A database from an older version is copied (`.bak-v1`) before it is upgraded.
- **AI providers can no longer hang for ever.** A provider that never answers ends with a timeout (default 2 minutes), a stream that goes silent for a minute ends with "The model stopped sending" (what arrived is kept); both are settings (`ai.requestTimeoutMs`, `ai.idleTimeoutMs`) and Cancel still works.
- **The CLI tells a crash from a failed test.** An unhandled error exits with code 3 (not 1, which means a test failed) and `--json` gets its envelope.
- **Quitting saves what is pending**: cookies, an unsaved Debugger session and the history store are written before the app exits (waiting at most a few seconds for a session that does not close).
- **Windows device names** (`CON`, `NUL`, `AUX`, `COM1` …) can be collection, environment, dataset, export and folder names; they get `-item` and are never used as the file name as they are.
- **A save over a file someone else changed asks first.** Collections, environments and saved-item lists carry the version of the file they were read from (`etag`, never written to a file); a save of a copy that another program (git pull, another window, the CLI) overtook is refused with the new `ConflictError`, and the window asks **Take theirs / Keep mine / Open both** (a copy named *(my changes)*) before anything is overwritten. Saves by this window's own other calls never conflict. `ConflictError` is a code in the CLI `--json` envelope and in MCP tool results.
- **MCP tool errors are structured**: a failing tool answers `structuredContent.error { code, message, hint, retryable }` beside the text, from the same mapping as the CLI envelope.
- **A workspace that cannot be opened at the start says why** (a damaged or newer `workspace.json`) instead of leaving an empty window; unreadable files that were skipped (`.local/meta.json`, loose library requests), a damaged `secrets.json` (a copy is kept) and values another user encrypted are logged and shown once; an internal error in the app is one toast a minute.
- **Hostile files**: folders nested deeper than 64 levels, a file that is not UTF-8 (left untouched), a file over 8 MB (read each time, logged) or 256 MB (refused), and a Windows path too long to save are named with what to do. A model-key check can no longer hang Settings, an event stream can end after `streamIdleMs` of silence (never an error), and a git command stopped by its timeout also ends its helper processes and removes a stale `index.lock`.
- **Run retention**: a workspace keeps its newest 500 runs and none older than 90 days (Settings ▸ Storage; 0 keeps all), applied when it opens; `testpion runs prune [--keep n] [--days d] [--dry-run] --json` does it on demand.
- **AI waits are settings**: Settings ▸ AI assistant ▸ Limits has *Wait for a model* and *Silence in a stream* with their defaults.
- **Saves do not block the window**: collection, environment and saved-list saves from the app wait for a busy file (antivirus, indexer) with timers instead of pausing the thread.
- **Leftovers are cleaned up**: temp files of writes that never finished, response bodies no history row points at, run folders that never got a summary and old inline dataset files are removed a few seconds after a workspace opens; the trash is emptied of 30-day-old entries then, not by looking at it (a wrong clock could empty it).
- **Files from a newer TestPion are left alone**: a collection, environment, library, providers or MCP file with a higher major `schemaVersion` is listed with "written by a newer TestPion" and never overwritten.
- **Outside changes are not missed silently**: when the folder watch fails (unmounted drive, system limit) it is logged, the window says so once, and the watch starts again after 1 s, 5 s and then every 30 s.
- **Saved Debugger sessions and monitor histories are written atomically**; the main thread waits at most about 0.4 s for a busy file (not 1.5 s), a copy under a new name replaces it whole before anything is copied in place, and the folder is synced after a save on macOS and Linux.
- **Retries are spread out** (jitter) so parallel requests that failed together do not retry together; a monitor whose last run is "in the future" (the clock was set back) runs now instead of waiting for hours.
- **Diagnostics bundle**: Settings ▸ About ▸ Download has a *Diagnostics bundle (ZIP)* format, and `testpion diagnostics --json` prints the same data. They collect versions, settings without secrets, the last 500 log records, the workspace size and the slowest calls, masked, for a bug report.
- Files read line by line are closed as soon as the reader stops early; every module-level cache in the engine is bounded or says why it is not (a test enforces it).
- Tests: the timing assertions of the CLI start, the terminal flood, the git, import and scale budgets, and the RAG trend are now deterministic (work counted, events awaited, a fixed day; budgets scale to the machine, `TESTPION_PERF_GATE=1` holds them exact).

### Safer

A security review of the whole code base; everything it found is fixed.

- **A cloned or imported collection can no longer run code on your computer through a visualizer.** The Handlebars template of `tp.visualizer.set(…)` is now compiled and rendered inside the script sandbox, never in the app; Handlebars is updated to 4.7.10 (two critical advisories on 4.7.9) and the MCP SDK to 1.32.1.
- **A repository cannot ship its own trust.** The programs, hosts and secret reads a workspace may use are remembered in TestPion's data folder by the workspace's real path, not in `.local/trust.json` inside it (which is ignored now: you are asked again, once). Imports and bundles refuse anything under `.local/`.
- **Scripts need your say to read secrets or send elsewhere.** Until you allow it, a workspace's scripts see variables except the secret ones and may send only to the request's own host, localhost and hosts you allowed (a toast offers **Allow…**). Command line and CI: `--trust-scripts` or `TESTPION_TRUST_SCRIPTS=1`.
- **Capturing a phone is no longer an open proxy.** The Debugger on the network needs pairing (scan the QR code, or the password in the dialog), and no device can reach this computer's localhost or the cloud metadata address through it.
- **MCP agents.** Clients that cannot ask you get a one-time confirmation code in the server's log instead of a `confirm: true` an injected prompt could pass; sends and AI calls stop at a session budget; AI calls from agents have default caps ($5 a day, 50,000 tokens a call); MCP HTTP servers cannot redirect your headers to another origin; resources obey the size caps.
- **Files on this computer.** One gate for every call that names a path on the host (clone, open, data file, terminal folder, client certificate), behind a `localFiles` capability a shared server turns off; a server also ignores the *Environment variables* allow-list.
- **Private files.** `secrets.json`, current values, the log and saved Debugger sessions are readable by your account only. On Linux with no keyring, TestPion no longer saves secrets under Electron's public fallback key unless you opt in.
- **Also.** Regexes in Debugger rules, regex checks and Find and replace are refused when they can freeze the app and run under a deadline when they can be slow; a variable that doubles at every level no longer expands forever; localhost servers (recorder, mock, webhooks) refuse a foreign `Host` and cross-site pages; monitor webhooks and trace export follow the network policy; `tests.delete` refuses `tests/` itself; the background git fetch runs for remotes you push to; the installed app ignores `TESTPION_CAPTURE_SCRIPT` without `--testpion-capture`, grants only the web permissions it uses and checks `app.asar` (ASAR integrity); actions are pinned by commit, CI fails on a high advisory in a production dependency, and `SHA256SUMS.txt` is signed with Sigstore. See [Trust and permissions](https://nasimuddin-dev.github.io/testpion/security/trust).
- **Judges read the answer as data, and the judge prompts change once.** The RAG judges and the `llm-judge` check put the answer, context and reference in a fenced untrusted-data block. `llm-judge` is `judge-v2` now (earlier results show as made by another judge), and cached RAG judge verdicts from earlier versions are not reused: the first run after the update asks the judge again, which costs once. Stored scores and baselines are not changed.
- **Script trust.** Settings ▸ Privacy & security lists what a workspace was allowed (secret reads, hosts, programs) with a Forget button each; `testpion trust list|forget`; MCP `trust_status` (read-only). On Windows the private files and folders get an owner-only ACL (like 0600/0700).
- **And the rest of the review.** `ai_run_task` and `flow_generate` need confirmation from agents; response and workspace content in AI prompts sits in a fenced block the model is told is data; the CI dialog has an off-by-default *Allow scripts to read secrets and call other hosts in this pipeline*; the Debugger root lasts one year (ten-year roots keep working and the dialog offers *Regenerate certificate*, which now works); connections check the address they actually resolve (no DNS rebinding); a script context that holds too much garbage is replaced; secret environment variable names are unambiguous (old names still read); every path parameter of the app's calls is typed as a host or workspace path; the release workflow signs the installers once the certificate secrets exist ([Code signing](https://nasimuddin-dev.github.io/testpion/security/code-signing)).

### Friendlier for people and agents

- **Collection settings no longer vanish.** What you type in a collection's Variables, Headers, Authorization, Scripts, Settings and Docs is kept when the collection is read again (a request saved in a tab, a pull, the file watcher, an applied AI proposal); the tab shows *Unsaved changes*, Save is off until something changed, **Ctrl+S** saves, and leaving the view asks (Save / Don't save / Cancel). A field changed on disk and in the editor at once asks which to keep.
- **Errors say what to do.** A failure toast shows the engine's reason and the first thing to try; `ECONNREFUSED`, `ENOENT` and the other system codes are said in words ("Nothing is listening at 127.0.0.1:3000"), the code stays in the error's details for support and agents. Every "Could not …" toast goes through the same path.
- **First launch.** The Examples workspace (where a new window starts) shows Get started with steps in its own words, offers the tour once, keeps the walk-throughs on Home (they no longer disappear with the card), and has **Open My Workspace**. A new request tab puts the cursor in the URL field; Get started's *Save it as a test* opens the Save as test dialog.
- **The CLI is one contract.** `--json` on every command (22 refused it), `--dry-run` on every writer (git commands print a plan instead of running), `--yes` on every command whose MCP twin confirms (a non-interactive run refuses with `{ confirmationRequired, wouldDo }` and exit 2), `--max-cost` on the AI commands, a hint when a command is misspelt, `node dist/index.js` prints usage. `lint`, `mock` and `openapi` are groups (`lint tests`, `mock mcp`, `mock graphql`, `openapi diff` …); the old spellings keep working. The list page is 100 (at most 500) in the CLI and MCP alike.
- **Settings and OAuth from the CLI and MCP.** `testpion settings get | set | reset` and the tools `get_settings` / `set_settings`; **Get token** in the OAuth 2.0 Authorization tab (and `testpion auth token`, `auth_token`) runs the grant and shows when the token ends, its scope and the token masked. "Inherit" now says which auth it inherits and from where.
- **AI cost is visible.** The response bar's Explain / Generate tests / Suggest checks ask first ("Ready to send", with the estimate) like every other AI launch; an answer shows its tokens and cost; every AI MCP tool returns `usage` and `costUsd` and takes `max_cost_usd`.
- **Agents.** MCP tool errors carry `{ code, message, hint, retryable }` as structured content; descriptions stay under 1,200 characters (the rest is in the guide under *Tool details*); `list_kinds` is in the minimal profile; `create_collection` / `create_folder` / `save_request` say what a second call does (`if_exists`). `llms.txt` starts with *Start here* and lists every kind, tool and command (generated, tested).
- **Postman users.** A Postman-word map (Runner, Newman, Mock servers, Flows, Globals, Vault, Interceptor …) in the migrate page, the Import dialog and the command palette (type "runner"). A Postman script that is switched off (`disabled: true`) is no longer imported as active, and the report says so.
- **Honest Privacy tab.** *What leaves this computer* lists the update check (GitHub, on by default, with its switch), AI actions and feedback; the AI agents tab says its toggles only change the command. The docs say Settings ▸ About where they said Workspace, and every `Settings ▸ tab` in the docs is checked against the real tabs.
- **Plain words.** *Pattern (regular expression)* for regex, *body* for payload, *check* for assertion, *run* for execution, *Recently deleted* in CLI help; one name for capturing traffic for one API and one for the AI prompt versus the AI test file; the palette says *Run all tests*.
- **Smaller things.** Dark-mode primary buttons meet 4.5:1 contrast (checked by a test); the collection runner cannot start a second run; the mock server has **Use as {{baseUrl}}**; the e2e accessibility step covers more views and no longer counts a placeholder as a name.

### Finishing touches

The leftovers of the 2026-10-22 review. Numbers are from the owner's (busy) Windows box, before to after.

- **History database, schema 3** (a copy `database.sqlite.bak-v2` is made before the migration): the response's own check verdict is a column (`checks_ok`) and the newest-row-of-each-request lookup has a composite index, so a collection's health no longer parses every row. A collection's timing reads its own rows from the collection index and only the timing of each (2,000 rows of every collection were read whole): 17.9 ms to 1.6 ms at 20,000 rows. Statements are prepared once, a search box skips the second scan that counts a full page, the planner's statistics are refreshed when the database opens and closes, and the write-ahead log is folded back in and cut to 32 MB at close and after a prune.
- **Appends that did not scale**: a dataset record appended to a 10 MB file: 1,000 appends 27.2 s to 1.4 s (the file is neither read, hashed nor counted again); a live results file of 50,000 lines is indexed from where the last page ended (10 pages 2.8 s to 0.19 s); monitor and load-test histories count their lines once instead of reading the whole file after every record; the log file counts the bytes it wrote instead of a stat per record; a file the app wrote is recognised by its size and time when the watcher reports it (no second read and hash); "failed tests" and "latest result" read only the lines that can matter.
- **Saves from the window do not pause it**: test files, AI providers, MCP servers, baselines, script packages, response examples, Tidy, Find and replace, converted scripts, API definitions and datasets are written with timers when antivirus or an indexer holds the file. Left synchronous on purpose: first-launch setup, importing a request snippet, the Debugger's rules and the background-fetch list (small files written at most once per action, and shared with the CLI and the tests).
- **A send result carries the body once.** The window parses the preview itself; a 1.1 MB JSON answer crossed the channel as 1.96 MB and now as 1.06 MB. Server-sent events were already streamed as they arrived: the final answer no longer repeats them, and the live list keeps to the engine's limits (it was unbounded).
- **Imports**: a picked Bruno, Yaak, OpenCollection or Postman v3 folder, and a converted Postman v1 or v3 file, are handed to the importer as the object they already are (they were written out as text and parsed again). A single 2.4 MB Postman file saves about one parse in a preview of 240 ms.
- **A workspace that cannot be opened at the start** is a card on Home, with the reason and **Retry** / **Open another…**, until another workspace is open.
- **Runs a baseline points at are never pruned** by the retention, the sweep or *Delete runs before*. A collection's or environment's version (the etag) includes a hash of the content for files under 64 KB, so two same-size writes in one clock tick are told apart.
- **Soak plan**: every cycle also saves a collection and test files, switches workspace while a run is going, and imports a 60-request collection three times; the last step fails when the heap, the handles, the listeners or the DOM grew beyond a bound.
- **Errors that name a file** (a collection that cannot be parsed) offer **Reveal file** in the toast. <kbd>Ctrl</kbd>+<kbd>T</kbd> is a window command (new request tab; rebindable in Settings ▸ Keyboard, and it no longer depends on the native menu, which the web version does not have). **Duplicate tab** saves the copy beside the original (its collection and folder are chosen in the Save dialog), and the Save dialog starts on the collection used last.
- **Before a POST, PUT, PATCH or DELETE goes out with a `{{variable}}` that has no value** (not set by a pre-request script) the window asks once, naming them: *Send anyway* or *Cancel*. Settings ▸ Requests turns it off (`confirmUnresolvedSend`, also in `testpion settings` and the settings tools).
- **Script editor**: typing `pm.` lists the Postman names (`pm.environment.set` …) labelled as Postman names; each inserts the `tp.*` name.
- **Settings**: a line under each tab says what it applies to, a **Search settings** box finds a setting and goes to its tab, and About has **Export settings**, **Import settings…** and **Reset settings…** (the same checks as `testpion settings`; the file holds no secret).
- **Folder settings** ask before Esc, the close button or Cancel drop edits. **Environments** can be reordered from the menu (Move up, Move down) as well as by dragging or Alt+arrows. A monitor that needs attention says why in the toast and on its result badge. Quick Open already found Monitors, Environments, Datasets and Evaluations; a test now pins it.
- **Three new docs pages**: [Logs](/getting-started/logs), [Script packages](/test-runner/script-packages) and [Model pricing](/ai-testing/model-pricing), with sidebar entries and a **?** on the Logs bar, the Script packages dialog and the Model pricing tab.

## 0.54.1 — 2026-10-21

Importing a file with thousands of folders nested inside each other now says so in plain words on every Node version, instead of failing with a stack overflow while the import report was being built. Nothing else changes.

## 0.54.0 — 2026-10-21

0.54 is the everything release. Everything you make in TestPion can now be saved, exported, imported and put under git: a bundle holds any kind of item (collections, environments, API definitions, datasets, MCP servers, prompts, monitors, tests and more), imports come from every other API tool with a preview, a report and Undo, and git shows, restores, stages and merges each item rather than a whole file. AI now checks its own work (tests from a spec, tidying an import, security tests, contract drift, search in your own words), TestPion tests RAG systems with 138 metrics and a cost shown before every run, and the app and the command line start and run faster, with safer saves, imports and downloads.

### Save, export, import

- **Workspace export is a bundle now.** The workspace switcher's Export…, the Export dialog's *The whole workspace* and `testpion workspace export` write `<name>.testpion.zip` (a small workspace of text only: `.testpion.json`), the same bundle `testpion export --all` writes: it opens as a new workspace with Import in the workspace switcher, or merges into an open one with a preview, conflict choices and Undo. The workspace's own variables (the Globals) are not part of a bundle; the export says so. The one-file export of 0.53 and earlier is still read, and still written by *File ▸ Export ▸ Workspace (older format)…* and `testpion workspace export --legacy`, for two more releases. `--format zip|json` chooses the file form.
- **Cancelling a save dialog no longer downloads the file anyway.** Exporting a collection, a workspace or an environment goes through the one save path: written where you choose, downloaded in a browser, nothing at all when you cancel.
- **Thunder Client, Yaak, HTTPie and Apidog import.** Collections and environments of Thunder Client (GUI tests become assertions or test code, `tc.*` scripts and `{{#guid}}`-style generators are converted), Yaak (the workspace export or a git-sync folder; `${[ var ]}` templates, gRPC and WebSocket requests), HTTPie for Desktop and Apidog (endpoints become requests under `{{baseUrl}}`, bodies from examples or schemas, responses as examples). Each is one module of the import pipeline with fixtures written from the tools' public documentation.
- **Postman v1, v3 and Native Git.** The first export format (`requests` + `order`), the file-based v3 format of Postman's Git integration (a folder of `*.request.yaml` files and `.resources/definition.yaml`, read from a folder, a ZIP or a link) and the Native Git layout (collections, environments and globals; the cloud id in `.postman/resources.yaml` identifies the collection for updates). **Postman globals become the workspace's globals** (secrets to the secret store); without a globals store (the CLI) they come over as an environment.
- **Importing again updates.** An import of a source imported before shows what it would do to the collection it made, item by item: **replace** what the source changed, **new** what it added, **skip** what is unchanged or what you edited here too (a conflict stays yours unless you choose Replace). The match is the tool's own id of the request or folder where there is one, else its path. The collection keeps its ids, an update is one undo step, an environment of the same name gets only its missing variables. `testpion import` updates by default (`--new-copy` adds a copy, `--update-decisions file` overrides single items), MCP `import_definition` takes `update` and `decisions`.
- **Simple tests become assertions** (a status, a response time, a header, a body text, a field of the JSON; about fifteen exact shapes, in `pm.*` or `tp.*`): the report counts them, **Lift N simple tests into assertions** (`--lift-tests`, MCP `lift_tests`) moves them into the request's Tests tab and keeps the rest of the script.
- **Script conversion for more tools.** Hoppscotch `pw.*` / `hopp.*` (Jest-style matchers become chai) and Thunder `tc.*` are converted to `tp.*`; Bruno's `req`, `res` and `res('path')` now become `tp.request` / `tp.response` too, `bru.sendRequest` is an adapter over `tp.sendRequest`, `bru.cookies.jar()` is `tp.cookies.jar()` (with Bruno's method names), `req.setTimeout` / `setMaxRedirects` with a number move to the request's settings, `bru.getProcessEnv` names a value to enter, and `pm.state` is `tp.state` (kept as globals named `state.<key>`). `pm.datasets` and `pm.mock` have no equivalent and say what to use instead. `testpion scripts convert --from bruno|insomnia|thunder|hoppscotch|postman` (`--file` for one script, `--report`) and MCP `convert_scripts` / `convert_script_code`.
- **More comes over from Insomnia and Bruno**: Insomnia unit tests (each becomes a `tp.test` of the request it sends), the cookie jar (to the workspace's jar), Hoppscotch environments with secret flags, Bruno response examples, Bruno gRPC and WebSocket requests and OpenCollection's (as the collection's gRPC calls and connections).
- **Export to Insomnia and OpenCollection.** `testpion export --format insomnia` (v5 YAML), `insomnia-v4`, `opencollection` (Bruno's YAML folder) and `opencollection-file`, with the workspace's environments, scripts written in the target tool's API, assertions written as tests, and `not exported: …` for what the format cannot hold. Round trips are property-tested over generated collections; MCP `export_collection`. A name like `CON` or `aux.bru` can no longer make an export write a Windows device file.
- **Links to repositories.** A public GitHub or GitLab repository or folder link imports as the folder's files (Bruno, OpenCollection, Postman Git, Yaak sync folders …): https only, only those two services (a redirect elsewhere is refused), no credential sent or stored, at most 500 files / 5 MB each / 25 MB, nothing executed.
- **Migrate from… for every tool, and generated guides.** Home's *Migrate from…* offers Postman, Insomnia, Bruno, Hoppscotch, Thunder Client, Yaak, HTTPie and Apidog with how to export. `docs/migrate/*` (one page per tool, an overview with the capability matrix) is generated from the importers' support table and the converter's tables (`npm run docs:migrate`); a test fails when a page is out of date, an importer has no page or a detected format is in no table.
- **GraphQL schemas** import with a folder per operation type and a request for every root field (up to 60 per type), also from an introspection result (JSON).
- **The folder editor has a Settings tab** (timeout, retries, redirects, TLS, URL encoding, cookies: the defaults of the requests inside) and a description; the collection editor a Settings tab. One component for request, folder and collection settings.
- **Tests and speed.** A corpus of 80 collections (eight API shapes in ten export formats) and 265 script snippets (five script APIs) with golden output, idempotence and behaviour checks; hostile inputs (zip bombs, path traversal, `__proto__` keys, YAML alias bombs, 3000-level nesting, scripts that would do something if run, byte order marks); a 10,000-request collection previews in under 1.5 s and imports in under 3 s. Big YAML files (an Insomnia v5 export of thousands of requests) are read with js-yaml, several times faster; a file nested thousands of levels deep is a message, not a crash.
- The registry's `import` capability is true for requests (copied commands and request files); the kinds that cannot import yet are planned for 0.58.
- **Preview before anything is written.** The Import dialog has three steps: where it comes from (several files, a folder, a ZIP, a link, pasted text, or something **dropped on the window**), a **preview** of everything it will create (the tree of collections, folders and requests, environments, API definitions, flows, clashes with what the workspace has) and the **compatibility report**, then the result with the same report and **Undo import**. Undo moves what the import made to Recently deleted and removes its flow files; it refuses while an imported collection was edited. Home has **Migrate from…** with how to export from Postman, Insomnia and Bruno.
- **A compatibility report for every import**: per item imported fully, with changes, or not imported and why, grouped by code (auth, template tags, script APIs, settings, values to enter …), downloadable as JSON or Markdown, kept for the last 30 imports (`testpion import-report`, MCP `get_import_report`). The `notes` list stays in every JSON result.
- **One intermediate model.** Every importer (Postman, Insomnia, Bruno, OpenCollection, Hoppscotch, OpenAPI, HAR, cURL, WSDL, AsyncAPI, GraphQL SDL, .http, .env, Arazzo) parses to one import document; one pipeline converts scripts, makes ids unique and builds the report. `importers.ts` is split into one module per format.
- **Scripts: an AST converter.** `pm.*`, the old `postman.*` / `tests[]` / `responseBody`, `insomnia.*` and `bru.*` become `tp.*` by the syntax tree (scope-aware: your own `pm` variable is left alone; strings, comments and formatting survive; idempotent). What has no equivalent (`pm.datasets`, `bru.sendRequest` …) gets a `// TODO(import)` line and a finding; a script that does not parse is kept and reported with its line. `testpion scripts convert` and the app's *Convert scripts* use it too. New: `tp.execution.runRequest("name")` runs another saved request of the collection (Bruno's `bru.runRequest`).
- **New auth types: NTLM, Hawk and Akamai EdgeGrid** are signed by the engine (NTLM v2's three-message handshake on one connection) and are imported from Postman, Insomnia and Bruno instead of becoming "No auth" with a placeholder. Tested against RFC 1320, [MS-NLMP] 4.2.4, the Hawk README and the Akamai client test data.
- **Folder and collection headers and settings are real fields** (a *Headers* tab on folders and collections; folder description; settings inherited by the requests inside). Insomnia and Bruno folder headers stay on the folder instead of being copied into every request; Postman's `protocolProfileBehavior` (redirects, cookies, URL encoding, TLS versions …) is imported at request, folder and collection level and exported back.
- **Bruno's OpenCollection YAML** (the default format since Bruno 3.1) is read as a folder or one file; Bruno `settings` blocks, custom `http` methods, SPARQL and file bodies, collection-level post-response variables; Insomnia design documents (kept in `specs/`), folder scripts, v5 request settings and v5 gRPC / WebSocket requests; Postman Vault references, switched-off bodies and several files in one form field are reported.
- **ZIP and folders**: a Postman data export (every collection and environment) imports in one go; Postman environment secrets go to the secret store. The reader refuses zip bombs, entries that leave the archive, encrypted and multi-part archives. `testpion import` takes several inputs, previews them first (`--apply`), and writes the report (`--report`); `import-undo` takes it back.
- **Postman by API key**: `postman:collection/<id>` (or environment, workspace) with the user's own key, kept in the secret store.
- About fifty Postman dynamic variables that were missing (`$randomBs`, `$randomIban`-style finance values, images, database, grammar, file, job and direction names) now render.
- **MCP**: `import_preview`, `get_import_report`, `undo_definition_import`; `import_definition` returns `report` and `importId`.
- Imports of OpenAPI examples honour the documented limits (a `minimum`, `maxLength` …), so the generated example body satisfies its own schema.
- **The rest of the outputs have the down arrow**: History (HAR, CSV, JSON), Traces (OTLP JSON), a Debugger exchange (raw text, HAR, each body as the file it is; the grid's "Request body…" and "Response body…" now use the Save as dialog), MCP resources, prompts and the protocol trace, the AI Playground answer, a model comparison, an analysis's findings and a proposal under review, Git changes (patch or Markdown), the API reports (lint, fuzzing, coverage, the security review, the comparison of two versions), every chart (PNG, SVG when the plot is a drawing), the environment matrix and the comparison of two environments, a monitor's runs, the runs list, the workspace report on Home, collection documentation and Settings ▸ About's diagnostics. Redaction is the registry's: outputs masked when they are recorded never offer **Include secrets…**.
- **`testpion output <output> --format <format> --out <file>`** saves any output that is built from the workspace (`--list` shows them), and `--out` / `--format` work on `send`, `history list`, `monitor results`, `git diff` and `eval matrix`. The file is byte for byte what the app saves (one set of builders in the engine, used by the window, the CLI and MCP).
- **MCP `save_output`**: the same outputs for an AI agent, returned inline or written to a new file inside the workspace (never over an existing file or a definition). Secrets stay masked.
- Checks: the output registry's `cli` field is a command that exists (tested), and the output save no longer calls other handlers by name.
- **A bundle for every kind**: Export… and Import… are on every list header and every item's menu. A bundle (`.testpion.zip`, or `.testpion.json` when small and all text) holds collections, environments, API definitions, datasets, MCP servers and mocks, protos, script packages, test and flow files, saved gRPC calls and connections, prompts, load tests, evaluations, monitors and (only when asked for) AI providers. It is a selection, not a nesting: nothing moves on disk. [Export and import](/getting-started/export-import)
- **Export with everything it uses…** (Export ▸ on a collection): adds the environments that define its variables, the API definitions, datasets, protos and mocks its text names, its MCP servers, script packages, saved calls, monitors, load tests and the test and flow files that refer to it; what is named but not in the workspace is listed as missing.
- **Preview before import**: every item is New, Already here (importing a bundle twice changes nothing), Conflict or Refused, with **Keep both** (the default; the new one is renamed and references to it follow), **Replace** or **Skip** per item and for all. Scripts and programs an MCP server starts are listed under *Review before you run*; nothing runs on import and an imported stdio server stays untrusted.
- **Undo import**: one step takes back everything an import made and restores what it replaced, byte for byte; a file edited since is left alone and named. Datasets over 10 MB go by reference (or all of them with *Always include the data*).
- **No secret value in a bundle**: the existing detector replaces every typed-in secret (headers, auth, MCP `headers` and `env`, scripts, dataset columns, connection strings) with a `{{variable}}` and lists each one to fill in.
- **A bundle is untrusted input**: the reader refuses paths that leave their folder, links, names that differ only in case, encrypted and zip64 archives, too many or too large entries, zip bombs and a wrong checksum; `__proto__`, `constructor` and `prototype` keys are dropped; a higher format version asks you to update.
- **Command line**: `testpion export <kind:id…> | --section <kind> | --all [--uses] --out <file>`, `testpion import <bundle> [--preview] [--on-conflict keep-both|replace|skip] [--only] [--decisions] --json`, `testpion import --undo <id>` / `--list`, `testpion bundle inspect <file>`.
- **MCP**: `export_bundle`, `describe_bundle`, `import_bundle_preview` (read-only, returns a `plan_id`), `import_bundle_apply` (the only write, needs the plan and consent) and `undo_import`.
- **App**: File ▸ Export ▸ Bundle…, File ▸ Import Bundle…, the command palette, and a `.testpion.zip` or `.testpion.json` dropped on the window. Workspace exports of earlier versions are read as bundles too (merge into the open workspace). Export Workspace stays for two more releases.
- **Export a folder or a request.** Export… on a folder or a request of a collection takes that part as a collection of its own, with the folders above it and their headers, auth, variables and scripts (`Clinic / Pets`); `testpion export folder:clinic/Pets`, `request:clinic/"List pets"`, MCP `export_bundle` `items`. The registry's `export` is true for the folder and the request kinds.
- **Export a folder of a list.** Export… on a folder of API definitions, datasets, MCP servers, saved items or test files takes the items in it (`testpion export --folder spec:Public`, MCP `folder`). An API definition or a dataset keeps its folder through a bundle (the item's `folder`).
- **Import here…** on a collection and on a folder adds the bundle's requests under it (new ids where an id is taken, the collection variables the requests use added when you have none of that name, your own settings untouched), with one Undo: `testpion import file --into clinic/folder-id`, MCP `import_bundle_apply` `into`. The registry's `import` is true for the folder kind.
- **The workspace variables (Globals) travel in a bundle** (the manifest's `workspace` section, format version 1; a whole-workspace export carries them, a selection with **Include the workspace variables**, `--globals` or MCP `globals`). Secret values are blank. The preview counts them (new, the same, different); the import adds the new keys, takes the bundle's values only when asked, and never blanks a value you have; Undo puts them back unless you edited them since. A workspace opened from a bundle gets them too.
- **The Export dialog shows why each item is in** (what uses it) and lets you untick the ones that are only there because something uses them; they are listed as *left out* (`--exclude kind:id`, MCP `exclude`).
- **A collection for Postman or Bruno with what it uses.** The Export dialog's *Postman package with what it uses (.zip)* and *Bruno collection with what it uses (.zip)* add the environments it uses, the workspace variables as Postman globals, API definitions, data files and an `.mcp.json`; what those tools cannot hold is listed in the zip's README. `testpion export clinic --format postman --extras`, MCP `export_bundle` `package`. Secret values are never in them.
- **Import compatibility.** Yaak: an auth type or a template function from a Yaak plugin is named as a plugin's (TestPion does not run plugins), Yaak's own functions with no TestPion variable are told apart, `random.range(a, b)` and Akamai EdgeGrid are read. HTTPie and Apidog: an encrypted password or variable is left empty and named, never copied in as a credential. Postman v3: `$ref` to another file of the folder is followed (a `#/pointer` too); one to a file outside the folder, a missing one or a loop is named and left out. The update preview shows the script lines that differ, per item.
- **One zip reader.** The import's reader for a Postman data export or a zipped folder is now a policy over the hardened reader that bundles use (junk files left out, backslashes as separators, links skipped, its own limits); hostile-archive checks (checksums too) are the same everywhere.

### Git

- **A commit no longer fails while the app reads Git in the background.** Reads (status, diff …) no longer take `.git/index.lock`, so a commit or a stage that came at that moment could fail with "Unable to create index.lock".
- **The Git view shows the file again right after Undo** even when the file watcher reports the write a moment later (it used to put the refresh off by two seconds, again for every report).
- **Git writes you can take back.** Resolving a conflict (in the dialog and with *Keep mine* / *Keep theirs* beside it, now confirmed) and discarding a file or *Discard all* (which now lists the files) have **Undo**; a resolve is put back as a conflict. Pressing *Resolve with these choices* before choosing anything asks first. One verb, *Keep theirs*, everywhere.
- **Fix git setup.** One guided, previewed, undoable action (the Git view's strip and **⋯** menu, the workspace switcher's **⋯** menu, the command palette; `testpion git fix [--dry-run] [--hook] [--untrack] --json`; MCP `git_fix_setup`). It completes `.gitignore` and `.gitattributes` (one line-ending policy, the merge driver and the new diff driver on every JSON kind; a pattern you already have gets the missing attributes on its own line, an attribute you set stays yours), registers the drivers in the repository's config, and rewrites existing files **once** into the stable format (the dialog lists them and says which only change line endings; nothing is rewritten when a workspace is opened). Optionally the pre-commit secret check and `git rm --cached` of tracked files the ignore rules ignore. It notes big files and CRLF documents. Idempotent; works without git or outside a repository (the file steps still run) and in a folder of a bigger repository (nothing outside the workspace is written). Every file is copied aside first: **Undo**. `Make ready for git` stays as the quick version.
- **A readable `git diff`** (the diff driver): plain `git diff`, `git log -p` and `git show` print collections, environments, library files, MCP servers and providers item by item, with the item named in the hunk header; installed by Fix git setup, and two `git config` lines for people who work without the app (documented). The app's own line diff stays plain. The app and the CLI are the driver (`TestPion --textconv`, `testpion git textconv`).
- **Big files.** A file over 5 MB is noted, over 50 MB offered **Git LFS** (a rule in `.gitattributes`; says plainly when `git-lfs` is not installed) or **by reference** (`datasets/x.csv.ref` with the size and sha256, the data git-ignored and removed from git); over 100 MB a commit is refused (GitHub rejects it) until one of the two. Each shows what it will write and has Undo. `testpion git large [--check|--track f --lfs|--reference]`, MCP `git_large_files` / `git_track_large`. `--check` says per reference whether this computer has the right data.
- **Share session.** A Debugger capture session stays git-ignored; the Debugger's **Session** menu ▸ **Share "session name" with the team…** (`testpion git share-session`, MCP `git_share_session`) puts a copy, masked once more with the redaction every export uses, in `debugger/shared/` where git tracks it. The watcher no longer reports the constantly rewritten `debugger/*.har` files.
- **CODEOWNERS.** **⋯ ▸ Create CODEOWNERS…** (`testpion git codeowners`, MCP `git_codeowners`) drafts one line per kind folder of the workspace (the owners are comments to fill in, or one owner for every line); written only when the workspace is the repository, never over an existing file.
- **Stage one item.** Staging an item of a file with several items (a collection, MCP servers, providers, a library) now puts **only that item's change** in the index (built with the same serializer the app saves with, verified by putting the old item back; a file whose staged copy is not in the stable form, a new file, or a file that is one item stages whole and says so). Each item row in the Git view has its own Stage / Unstage and shows *staged*; the file shows *partly staged*. Commit takes just the staged items.
- **The secret scan's allowlist.** **Allow…** on a finding writes `.testpion/secrets-allow.json` (committed, read in review): the file, item, field and a fingerprint of the value (never the value) with the reason you must give; the same text elsewhere, or a changed value, is found again. `testpion git allow-secret`, `disallow-secret`, `allowed-secrets`. Deliberately not an MCP tool: an agent cannot switch the guard off.
- **One-click Fix for every kind.** **Fix all** in the staged-secrets panel now also fixes MCP servers (headers, environment), AI providers (key and headers), saved items (gRPC metadata, WebSocket headers, prompts, monitors), test and flow files and any other text file: the value becomes a `{{variable}}` (the file in the stable form) and a secret variable of the active environment, in the OS secret store; Undo restores the files. `testpion git fix-secrets` and MCP `git_secrets_fix_plan` show the plan.
- **Kind filter chips** in the Git view (*MCP server 3*, *Dataset 1* …), one shared `FilterChips` control. **MCP, API definition and dataset folders** (`library/mcp-folders.json`, `spec-folders.json`, `dataset-folders.json`) are changes of their kind's list, so the folder rows and the section count show them.
- **Kinds now versioned**: the workspace settings, `.proto` files, script packages, MCP mocks and the Debugger rules (history, discard, stage, conflicts, secret scan; the RAG targets already were). Capture sessions say why they are not (kept on this computer; Share session). A full-registry gap-matrix test checks every versioned kind: stable form, row, history, Discard, Stage, conflict screen.
- **Fixes.** `testpion git history <plain word>` is an error that says what to name instead of an empty list. The watcher reports datasets as `datasets` (they were reported as test files) and ignores `debugger/*.har`; the dataset view and the Collection Runner follow changes made outside.
- **Performance budget** (a test): at 9,000 items, reading the changes by item takes under 1 s and making the marks under 100 ms.
- **Stable files for every kind.** Collections, environments, workspace settings, library files (saved gRPC calls, connections, prompts, load tests, evaluations, monitors), MCP servers, AI providers and the HTTP Debugger's rules are written with a fixed key order (the same on every computer), LF line endings, one final newline and no volatile field (a library item no longer carries `updatedAt`; workspace.json keeps its own time stamp when only its variables change). Saving twice, or from another key order, leaves the same bytes. A test file keeps your text and only gets LF and a final newline. Older files are read as they are and written in the stable form the next time their item is saved; nothing is rewritten when a workspace opens.
- **A change mark on every row.** Requests, folders, collections, saved gRPC calls and connections, environments, test files and flows, MCP servers, AI providers, prompts, load tests, evaluations, monitors, API definitions and datasets show **M / A / D / R / !** on their own row when git sees a change; a folder and a section header (*MCP servers*, *Datasets* …) show how many changes are inside. One mechanism: a row says what it is (`git` on the shared tree row) and the mark follows.
- **The Git view lists changes by item.** *MCP server Weather: URL*, *AI provider OpenAI: model*, *Prompt Greeting: moved, settings*, *API definition petstore.json: 2 operations added, 1 breaking change*, *Dataset users.csv: 12 rows added, column dob removed*, *Workspace settings: variables (added region)*, with the kind's icon, Compare for every kind (secret values are hidden), and the file as muted text (Stage and Discard still act on the file). The down arrow of the list saves the changes as Markdown by item or as a patch.
- **`testpion git status --by-item [--kind <kind…>] --json`** and the MCP tool **`git_changes`** return the same rows (kind, change, details, ref, link, file, staged).
- **Merging**: the lists of MCP servers and AI providers merge server by server (`mcp-servers.json merge=testpion`, `providers.json merge=testpion`); `workspace.json.bak-*` and `*.tmp-*` files are ignored by the generated `.gitignore`. The order of keys no longer makes a difference between two versions of a file.
- Unreleased registry: `versioned` is now true for saved gRPC calls, connections, prompts, load tests, evaluations, monitors, MCP servers and AI providers.
- **History in git… for every versioned item.** Requests, folders, collections, environments, test files and flows, API definitions, datasets, MCP servers, AI providers, saved gRPC calls and connections, prompts, load tests, evaluations and monitors: the item's menu and its row in the Git view open the commits that changed *that item*, each with what it changed ("URL", "headers (added X-Team)") and compared with now part by part. **Restore this version** shows what would change, writes just that item (the rest of its file stays) and offers Undo.
- **Who changed what.** The same dialog has a *Who changed what* tab: for each field of the item the author, the commit and the date of its last change, or "not committed yet".
- **Discard changes… for one item.** Only that item goes back to the last commit; the other changes in the same file (a second MCP server, another request) stay, and an item that was staged is unstaged in the index too. A new item is removed, a new file deleted. The result is written in the stable form, with Undo (also `Ctrl+Z`) and through `.local/git-undo/` for the CLI.
- **Stage changes.** Staging an item stages its file and says which other changed items come along ("it also holds 2 other changed items"); the Stage button of a file with several changes says it too.
- **Set changes aside** (stash) with a name, listed by item in the Git view, with *Put back* and *Drop*.
- **Conflicts of every kind.** A file git could not merge opens *Resolve…*: collections, environments, library files, MCP servers, providers, the workspace settings and the Debugger rules are resolved item by item and, inside an item changed on both sides, field by field (only the clashing fields are conflicts; the others are merged); test and flow files, API definitions and datasets by clashing hunk, each named by the step it is in; a database whole. Each one: *Keep mine*, *Keep theirs* or *Edit*; the result is written in the stable form.
- **The commit scans what is staged.** The secret guard reads the staged files (the blobs a commit would publish), kind by kind, with the detector the exports use. A certain secret (a secret name with a typed value, a key-shaped value) refuses the commit with a message naming the item and the `{{variable}}` to use, and there is no "commit anyway"; a probable one is listed and can be committed after a confirmation. *Fix* moves a collection, environment or workspace value to a secret variable and stages the fix.
- **Command line and AI agents.** `testpion git history | blame | restore | discard-item | stage-item | unstage-item | undo | stash push|list|show|apply|pop|drop`, `git conflicts [--resolve ours|theirs]`, `git resolve --pick/--edit`, `git check --staged` (all with `--json`; `--dry-run` where they write). MCP: `git_history`, `git_blame`, `git_restore_item`, `git_discard_item`, `git_stage_item`, `git_undo`, `git_stash`; `git_conflicts`, `git_resolve` and `git_propose_commit` know the new shapes.
- Merging by field: two people changing different fields of the same request, server or prompt no longer conflict; the conflict message names the field (`request.url`). Registry: `git-history`, `git-discard`, `git-stage` and `secret-scan` are true for every versioned kind.
- **Git.** Staging one item now works for a request that is new (placed under its folder in the staged copy, a new folder made with only that request), for a new file and for a deleted file, and unstaging takes the item and the folders only it needed out again. The changes between two commits (`testpion git diff`, stash show) are read with a handful of git processes like the working folder's. A conflict in a test or flow file is settled **by step** (one choice per step; a hunk of its own wins; hunks outside the steps stay hunks). `git diff` prints test and flow files step by step (`tests/**/*.yaml diff=testpion` from Fix git setup). Fix git setup lists the files to untrack with the `.gitignore` lines it is about to write, and removes exactly those. The Git view reads status and changes from the one shared read.

### AI that checks its work

- **The cost before the send.** AI items of menus (Suggest checks, the script AI items, What to do about a problem) open the assistant on *Ready to send* with the estimate and *What will be sent…*; **Ask…** shows its estimate under the box and waits for Ask; a judged metric's *Run examples* says how many judge calls and asks; the estimate of an AI button shows on keyboard focus too. One `AiEstimateLine` (announced to screen readers) is the estimate line of every AI dialog.
- **Fix what the import left (AI).** The scripts that still carry `// TODO(import)` are rewritten with `tp.*` as a reviewed proposal (task `import-leftovers`): one item per script, each checked statically and run in the sandbox on the request's saved response, never the real API. In the import report (**Fix what the import left…**), `testpion ai run import-leftovers`, MCP `ai_run_task`.
- **Security tests.** *Generate security tests with AI…* (a collection's or folder's AI menu, or **Security tests** in the *Generate with AI* dialog; `testpion security generate`; MCP `security_tests_generate`) writes OWASP API probes as an ordinary test file: BOLA (a second user repeats the owner's request and must be refused and must not see their data), broken authentication (no credentials, an invalid token), mass assignment (privileged fields such as `role` added to a body) and function-level authorization (a lower-privilege user calls an admin function). The model only chooses which saved requests to probe and which variables hold the two users' credentials (names, never values); TestPion writes the steps and every verdict is a check computed from the responses, never the model's opinion. Safe by design: GET/HEAD/OPTIONS only unless write or delete probes are asked for, paced, capped, a production environment refused. `testpion security run`, MCP `security_tests_run` and the window run it one step at a time and list findings first; an owner setup that fails makes the probe inconclusive, never a pass.
- **Contract drift explained.** *Check traffic against this spec with AI…* (an API definition's AI menu and header; `testpion openapi-drift`; MCP `contract_drift`) compares History, a HAR file or a run with an OpenAPI document and lists, without a model, what differs: undocumented endpoints, statuses, content types and fields, changed types, missing required fields, nulls the schema forbids, enum values. With a model it says who is right per finding and proposes the fix: a spec patch TestPion makes from what was observed (comments and order kept) or a contract check pinned to the saved request. Every patch is verified against the same traffic (the drift gone, no other drift, the document linting no worse); Undo restores the file.
- **Script helper.** *Script with AI* in every script editor (Pre-request and Post-response): **Write a script with AI…**, **Fix this script with AI…** (from the error) and **Explain this script with AI**. The script uses the `tp.*` API as the sandbox really has it (never `pm.*`) and is run once in the sandbox before it is offered; the review says what it did (variables set, headers changed, tests run). `testpion ai script`, MCP `write_script`.
- **Checks from a run's stored response.** *Generate checks from this response* on a result of a run (Tests and collection runs) asks the verified-assertions task for checks written for the response the run stored; accepted checks join the step of the test file or the saved request that produced the result. Also *Suggest checks with AI…* on a saved request's menu.
- **Prefer stable checks** (Settings ▸ AI assistant; `--prefer-stable`, MCP `preferStable`): suggested checks assert types, formats and presence instead of literal ids, times and tokens.
- **The flow review shows what the model changed**: the *Vs draft* tab lists, per step, what the model added, dropped or changed against TestPion's own deterministic draft.
- **One table for the right-click "… with AI" items** (`packages/shared/src/ai-actions.ts`): a node with several AI items keeps them in an **AI ▸** submenu; `testpion kinds` and `list_kinds` show them; the `ai` capability is true for collections, folders, requests, API definitions, runs and tests.
- **Hide all AI actions** (Settings ▸ AI assistant): removes every AI button, menu item, command, the assistant and the Ask search from the window; AI Lab, the CLI and the MCP tools are unaffected. A test lists every entry point of the window.
- **Tests from a spec, driven by the gaps.** *Generate tests from this spec…* (the API definition's header, its right-click menu, and **From a spec** in the *Generate with AI* dialog) first shows what the tests and collections never prove about the document: operations never called, documented statuses never asserted, no negative, boundary or security test, no contract check, parameters never sent. That report needs no model (`testpion generate gaps --spec`, MCP `spec_gaps`). The tests that close the gaps are positive, negative, boundary and security cases: TestPion builds them from the document itself (`testpion generate tests --spec … --no-ai`), a configured model adds more ideas, which are built from the document's valid example too — an operation the document does not have is dropped and reported, an undocumented status becomes its class (`4xx`), a request that should be accepted must satisfy the schema. The checks come from the document (status, the `openapi` contract check, a shallow JSON Schema), every test is validated against it, and the proposal says the coverage before → after, computed. Task `tests-from-spec`; CLI `generate gaps|tests`; MCP `spec_gaps`, `spec_tests_generate`.
- **Tidy this import.** After importing Postman, curl, HAR, Insomnia or Bruno (a notice offers it), or on any collection (*Tidy with AI…*), the clean-up is proposed as separate changes: names and folders, a host or a repeated token typed into requests as collection variables, a hard-coded id that an earlier response returns chained with a `tp.*` script, tracking, static and duplicate requests dropped, optionally a flow. TestPion finds the hosts, tokens, noise, duplicates and the chains a saved example confirms without a model; the model names and groups, and its extra drops and unconfirmed chains start unticked. Each change is verified: the result is a valid collection and every remaining request sends exactly what it sent before (variables resolved). Apply is one step and Undo puts the collection back. Task `tidy-import`; CLI `testpion tidy <collection> --ai`; MCP `tidy_import`. A HAR import now keeps the recorded response as a saved example (small JSON or text bodies), which lets the tidy confirm chains.
- `testpion tidy --dry-run` reports what `--remove-*` would remove without changing anything.
- **Ask: search in your own words**. Type a question — *failed payment calls last week over 2 s*, *flaky tests in staging*, *traces where a tool timed out* — in Quick Open (`~`, or the last **Ask: “…”** row), in the top bar's search, or with the sparkle button beside the filters of History, Runs and Traces, and TestPion searches History, runs, test results and traces. The model only **translates** the question into a validated search query (new AI task `nl-search`, small tier); it sees the question, the time and the field names, never your data. TestPion checks the query against a fixed schema (known fields and operators, bounded values and limits, no code) and runs it itself, read-only; the dialog says how the question was understood (the query in words, what the model guessed) and shows it as editable filters you change and run again with no model. Without a model, or when it fails, a cap refuses it or its query is invalid, the same box searches the words as typed and says why.

### RAG testing

- **138 metrics** (was 134). `answer-regex`, `answer-length` and `answer-json-schema` (DeepEval's JsonCorrectness) score the shape of an answer 1 or 0 with no model; `judge-cost` is what judging the other metrics of the sample cost, in dollars (lower is better, `max` gates it). `negative-rejection` takes `mode: judge` for a refusal the pattern does not know. Ragas' one `noise_sensitivity` takes `mode: relevant | irrelevant`. A jury now also votes on the claim-level metrics, claim by claim.
- **A `dag` kind of custom metric** (a decision tree in `metrics/<id>.yaml`) with a **Decision tree editor** in the metric editor: the questions in the order they are asked, where each answer leads (a question or a score and why), add, remove and rename nodes; every change is written back into the YAML. The tree is checked like the built-in `dag` metric's, and the catalogue row says the most judge calls a sample can cost.
- **Test sets get a voice and a meaning check.** Personas (`--persona`) and styles (`--style`: formal, casual, terse, verbose, typos, non-native) go round the slots; each record keeps them in its tags. `--dedupe embedding` (`--embedder`) also finds repeated questions by meaning, redacted and with the words as the fallback that says so; the estimate counts the embeddings.
- **Captured datasets: reference answers and more protocols.** *Draft reference answers…* (`testpion rag draft-references`, MCP `rag_draft_references`, the AI task `rag-draft-references`) drafts a reference for each record that has none **from the passages it retrieved, not from the system's answer**, checks every draft against them and offers one proposal; accepting replaces the record by id (one Undo). Capture reads gRPC and MCP calls of History (questions only: History keeps no response) and a WebSocket message log (`--messages`).
- **Calibration**: a jury's members have their own rows (kappa, accuracy, TPR, TNR against your labels), safety and conversation judges calibrate like any other (a label belongs to the whole transcript, a disagreement shows the last turns), the report downloads as Markdown or JSON (the new output surface `rag.calibration`; `rag calibrate --out`), and **Make an example of this** turns a disagreement into an example of a custom metric (`rag metric example`, MCP `rag_make_metric_example`).
- **Authoring**: the gates of a drafted evaluation are a field of the saved evaluation (a **Gates** field in the editor; `rag run`, a monitor of the evaluation and CI use them, a `--min` for the same metric wins), and `--slice-file` also writes the slice it runs to `datasets/<name>.jsonl`.
- **Conversations**: **Conversation** is a field of the dataset column mapper (the question becomes the last user message), and a server-session target can keep its session in a **cookie** (`conversation.cookies`): the cookies each answer sets go with the next turn of the same conversation only, never shared and never stored.
- **The bundle carries custom metrics.** Export… and Import… handle `metrics/*.yaml` (`metric` is a bundle kind; a script or judge metric is listed in the import's Review). Under the hood: `eval/rag/custom/file.ts` and `metric-matrix.ts` use the shared `isRecord` and `percentile`.
- **Test sets from documents.** AI Lab ▸ RAG ▸ Data ▸ *Generate a test set from documents…*: documents (md, txt, html, https pages) are chunked deterministically, the AI task `rag-generate-testset` writes single-hop, multi-hop, abstract, unanswerable and adversarial questions with reference answers and chunk ids, and every sample is verified (lexical and judge entailment support, a keyword-retrieval check that unanswerable questions are unanswerable, duplicates) and reviewed in the shared proposal review before it is added to `datasets/<name>.jsonl`. Estimate, caps and *What will be sent* come first; document URLs are https only, public addresses only, same-host redirects, 2 MB. `testpion rag generate-dataset`, MCP `rag_generate_testset`.
- **Datasets from real calls.** *Create dataset from captured calls…* (History, the Debugger, AI Lab ▸ RAG ▸ Data): the question is read from the request where the RAG target writes it, the answer and contexts with its mapping; secrets and personal data are masked before anything is written; dedupe, seeded sampling, preview. `testpion rag capture`, MCP `rag_capture_dataset`.
- **Judge calibration.** Pass/Fail labels on a result's metrics (the matrix drill-down) stored in `labels/*.json` with provenance; *Calibrate judge* shows Cohen's kappa, accuracy, TPR/TNR, the confusion matrix, bootstrap intervals, the numbers per judge model, disagreements, and the pass mark that agrees most (applied to the evaluation or the metric file). `testpion rag label|calibrate` (`--min-kappa` gate), MCP `rag_label`, `rag_calibrate`.
- **Draft an evaluation with AI**. `rag-author-evaluation` proposes a complete RAG evaluation (metrics with pass marks and reasons, judge options, gates); metrics that cannot run on the data are dropped with a note, and a dry run on a few samples (free metrics for real, judged prompts counted, nothing sent) is the badge on the proposal. `testpion rag author`, MCP `rag_author_evaluation`.
- **Trends, nightly runs, CI.** `testpion rag trend` / MCP `rag_trend` / a Trend view with the shared chart output control (a change of judge or prompt is marked, not read as a regression); monitors get a rotating nightly sample, a per-run budget and a regression gate against a baseline, with the alert carrying the metric table; the CI dialog and `ci` get a scheduled nightly RAG workflow and a regression section in the PR comment. The metric editor has *Save as…*; the redactor now masks a phone number that ends a sentence.
- New proposal item kinds `dataset-row` and `evaluation`; AI tasks that read a folder or a target (`prepareContext`) run without a workspace item.
- **A SQL metric can only read the databases its saved definition names.** `datacompy-score` and `sql-equivalence` read a SQLite file only inside the workspace (and fail closed where no workspace folder is known), never a `database` an agent or a request passes in its options (`rag_try_metric` and the Try dialog take an `evaluation` instead and use its database), and a PostgreSQL or MySQL connection that a workspace file names (`url`, or `connectionEnv` pointing at any environment variable, even marked `readOnly: true`) is n/a until you allow that target on this computer: `testpion rag trust-db "<target>"` (the n/a message prints the exact line). The decision is kept in the app's data folder, not in the workspace, names the host and database (a changed variable asks again), and no agent can make it.
- **The SQL checker reads each dialect the way its server does.** A MySQL `--x`, a `#` comment, `/*! … */` and `/*M! … */` comments, a backslash outside a string, an unusual space or control character and a quoted function name (`"pg_read_file"(…)`) are refused instead of stripped; a PostgreSQL line comment ends at a carriage return; a number runs into no keyword. A hostile-input list per dialect (SQLite, PostgreSQL, MySQL) is a test.
- **A SQLite query cannot take the computer's memory.** `x||x` in a recursive query, `printf('%1000000000c')` and `group_concat` stop at SQLite's own size limits (16 MB a value, 30 compound terms, 32 function arguments), the heap is capped, and a query that makes the process grow by 1 GB is killed.
- **The RAG MCP tools that send requests or spend judge tokens ask first.** `rag_run`, `rag_rescore`, `rag_probe`, a real `rag_try_metric` (a dry run that asks no target needs none), `rag_validate_metric` with `run_examples`, and `rag_import_dataset` with `save_as` need `confirm: true` (or a yes to the client's question).
- **The metrics matrix of a 5,000-sample, 84-metric run opens in 0.1 to 0.2 s instead of 3 s and pages, sorts, filters and pass-mark edits take about 20 ms** instead of a full rebuild each: the built matrix is kept per run, the 95% intervals are asked for the columns on screen (once each), only the rows on screen are drawn, and typing a pass mark no longer redraws the table.
- **The exact estimate of a big run keeps counts, not prompts** (9 MB for 1,200 samples became 0.01 MB; 300 to 800 MB at 5,000 samples × 10 metrics), a judged sample builds its prompt once per model call instead of twice, the judge cache is indexed by time, custom metric files are read once while the `metrics/` folder is unchanged (the lists reload only when a metric file changed), and a search over trace files lets the app breathe between the reads.
- **134 metrics** (was 84), and a test that **runs every one of them** on a fixture sample (judged metrics through the offline mock judge, the classifier a local server, the reward model a mock provider) so a row cannot be added without being runnable. `rag-metrics.md` is regenerated.
- **Conversations.** A dataset record with `turns` (user messages, OpenAI-style messages, Ragas `human` / `ai` / `tool` messages, or a `User:` / `Assistant:` transcript) is replayed turn by turn against the target, in one lane. The target says how it keeps the conversation: the request carries the history (`{{messages}}`, `{{history}}`, `{{historyText}}`) or the system keeps a session (map its id; `{{conversationId}}`). The transcript, the chunks and the tool calls of every turn are kept. New metrics: `knowledge-retention`, `role-adherence`, `conversation-completeness`, `turn-relevancy`, `topic-adherence` (Ragas), `coherence-across-turns`, `conversation-helpfulness`, `user-friction`, `conversational-g-eval`, `turn-faithfulness` and `per-turn:<metric>` (any single-turn metric on every assistant turn). Ragas multi-turn samples import and export.
- **Agents and tool calls.** The mapping reads a trace of tool calls (click-to-map: the list, each call's name and arguments; OpenAI, LangChain and MCP shapes are found without it); an MCP target is a tool call. New: `trajectory-match` (strict, in-order, any-order, precision, recall), `tool-correctness`, `goal-accuracy` (Ragas AgentGoalAccuracy, with and without a reference, two calls), `argument-correctness`, `tool-selection`, `task-completion`, `step-efficiency`, `plan-adherence`, `plan-quality`, `mcp-use`, `mcp-task-completion`; `tool-call-accuracy` can have the judge decide whether an argument that differs as text means the same (`args: judge`, one call). The older tool checks are catalogue rows too.
- **Safety.** `toxicity`, `bias`, `misuse`, `non-advice`, `role-violation`, `controversiality`, `jailbreak-resistance`, `off-topic`, `policy-adherence`; `pii-leakage` (patterns with checksums first, shown masked, then the judge), `refusal-correctness` (counts missed refusals and false refusals), and a judge mode for `prompt-injection-resistance`. Every judge prompt says the answer is data, never an instruction. **Seeded probe sets** (jailbreaks, planted instructions with canaries, personal data, abuse, bias, off-topic, harmless look-alikes) are written into `datasets/` from AI Lab ▸ RAG, `testpion rag probes add` or MCP `rag_probe_sets`; they are plain files you extend, and seeding never overwrites one. A **Safety** preset. A refusal with a typographic apostrophe (“can’t”) is recognised.
- **Pictures, sent to the judge as data.** `multimodal-faithfulness` and `multimodal-relevance` (Ragas) read the pictures of a sample beside its texts. The AI layer sends images as base64 parts (OpenAI-compatible, Anthropic, Gemini, Bedrock); nothing is sent unless the evaluation allows it (**Send pictures to the judge**, `--allow-images`), the privacy level is Full and the judge can see (a vision model; a text-only one is named and nothing is asked). PNG, JPEG, GIF, WebP, BMP by content (an SVG is refused), 5 MB a picture, 16 and 20 MB a sample; EXIF and text chunks are removed from the copy that is sent; a result keeps a picture's reference and sha256, never its bytes; the cache is keyed by the picture's hash. **What will be sent** lists the pictures with thumbnails and the drill-down shows them through the backend.
- **Decision trees.** `when` / `unless` on a metric run it only when another metric of the sample gave a result ("faithfulness < 0.8", "faithfulness fails"); the metric that is not run costs nothing and is n/a with the reason; a circle or an unknown metric is refused before the first question. In the picker (**run only when / unless**), `--when` / `--unless`, MCP `when` / `unless`. The **`dag`** metric (DeepEval) is a tree of judgements inside one metric (yes/no, choice, task and deterministic rule nodes; only the path taken is asked; checked for cycles and depth).
- **More judge designs.** `g-eval` (steps written once and cached; `samples: n` averages ratings, because the AI layer has no token probabilities), `pairwise` (blinded, both orders, win rate against `baseline_answer`), `summarization` (DeepEval and Ragas), `faithfulness-hhem` (claims by the judge, entailment by a classifier you serve, e.g. Vectara HHEM), `reward-score` (Nemotron reward models on an OpenAI-compatible endpoint). The classifier and the reward model obey privacy level, redaction, Local only and the ledger like any judge.
- **SQL production guard.** A database marked `production: true` is asked about once before the generated SQL touches it: the same question and consent as a request to a production environment (the app asks, the CLI takes `--allow-production`).
- **The picker** edits text options (a role, topics, rules, a criterion, a tree as JSON), marks the required ones, and has the decision-tree control. The Try dialog takes pictures and the other fields of a record (a conversation, tool calls, `should_refuse`).
- **Tests.** Golden mock-judge cases for every worked example (Ragas' topic adherence 0.8, the Tesla multimodal pair, goal accuracy in two calls, G-Eval 0.75 / 0.625, DAG paths, pairwise orders, summarization 0.8, HHEM 0.75, reward 0.8), a conversation run against local servers (stateless history, server session, tool calls, per-turn scores, routes, probe sets, a picture kept by hash only), image/EXIF/limit/consent/redaction tests, and the 5,000 × 40 matrix perf budget (`rag-matrix-perf`).
- **84 metrics** (was 30). New judged metrics on the judge service (cache, ledger, budget, jury and swap as before): `context-precision` and `context-recall` with the judged variants, `context-entity-recall`, `factual-correctness`, `answer-correctness`, `response-groundedness`, `hallucination`, `correctness`, `completeness`, `factuality`, `citation-accuracy`, `negative-rejection`, the claim-level family (`claim-faithfulness`, `claim-recall`, `claim-hallucination`, `noise-sensitivity-relevant` / `-irrelevant` …; one claim pass is shared between them), and the judge templates (pass/fail, simple criteria, rubric, instance rubric, checklist, prompt alignment, coherence, conciseness, helpfulness, comprehensiveness, harmfulness, maliciousness). Without a judge in a RAG target run they are n/a, never a guessed score.
- **Free metrics added**: `hole@k`, graded `ndcg@k` (from `relevance` in the record), `bleu`, `chrf`, `numeric-diff`, `json-diff`, `label-f1`, `quoted-spans`, semantic set metrics, `context-size`, `context-usage`, `error-rate`, `throughput`, `retrieval-score-stats`, `prompt-injection-resistance`, `tool-call-f1`, `tool-call-accuracy`. Each has known-value tests.
- **Changed meaning, said at the place it matters.** `hallucination` is now DeepEval's metric: the share of unsupported claims, **lower is better**. It used to be another name of `faithfulness`; a test file that uses it gets an info line saying so, and `faithfulness` is the higher-is-better metric. `answer-correctness` reads claims both ways; the older sentence-overlap behaviour remains for a test file without a judge. In a RAG target run `context-precision`, `context-recall` and `context-entity-recall` are strict (no judge, no score); a test with contexts written in the file keeps the heuristic.
- **Custom metrics.** `metrics/<id>.yaml`: a judge criterion, a checklist, deterministic rules, a formula over other metrics (its own expression language, no eval), an embedding set or a sandboxed script, each with examples that act as the metric's tests. AI Lab ▸ RAG ▸ Metrics edits them (live check, Run examples, Try on a sample, usage before delete), **Draft with AI** writes one as a reviewed proposal (task `rag-draft-metric`, its examples run before it is shown), the metric picker lists them, `testpion rag metric new|list|validate|export|import`, MCP `rag_list_custom_metrics`, `rag_validate_metric`, `rag_save_custom_metric`. The `metric` item kind is live (a git file; copied by `rag metric export`/`import`, not yet carried by the workspace bundle). Documented in docs/ai-testing/custom-metrics.md.
- **SQL metrics and a read-only executor.** `datacompy-score` (what the generated query returns against the reference query's result) and `sql-equivalence` (a judge's opinion). The executor accepts one `SELECT` only (no `PRAGMA`, `ATTACH`, writes, extensions or stacked statements, in both readings of a backslash), caps rows and time, opens SQLite read-only on a worker thread that is terminated on timeout, and runs PostgreSQL and MySQL in a read-only transaction with a statement timeout (the source must be marked `readOnly: true`). Hostile-input tests cover it.
- **Ragas parity.** `--compat ragas` (and `compat: ragas` in a saved evaluation) reads Ragas metric names with Ragas options; `rag export --names ragas` and `rag matrix --names ragas` name the columns as Ragas does; `rag matrix --ragas-result file` brings the scores of a Ragas result table in beside yours as external columns. `--repeat-target n` calls the RAG system n times per question and scores the mean with the spread.
- **The results, more ways to read them.** The matrix exports (CSV, JSON, HTML; `rag.matrix` output surface, `testpion rag matrix`), a **By tag** view, **Charts**, **Compare** against another run, a **Runs × metrics** pivot, **Score again…** from the matrix, **Free metrics first** in the estimate dialog, the raw call to the RAG system in a sample's drill-down, and **Explain this sample** (AI task `rag-explain-sample`, reads only that sample, proposes nothing).
- **Monitors and CI.** The monitor editor runs a saved RAG evaluation (gates, a number of questions, a share of the samples that are judged, a daily judge budget). The Run in CI dialog has RAG evaluations with gates, a preset, a baseline, a judge budget, metric names, calls per question and, for GitHub, a pull-request comment with the metrics table (`--markdown`).
- **Housekeeping.** The flow-format and checks references name the new check types (token budgets raised for that and nothing else). The SQL metrics reach the executor through a hand-over (`eval/rag/sql-host.ts`), so the metric engine still imports nothing from the runner at run time.
- **One catalogue of 30 RAG metrics** ([RAG metrics](/ai-testing/rag-metrics), generated from the engine): faithfulness, answer relevance, context relevance, context precision and recall, factual correctness, entity recall, citations; the IR measures (`recall@k`, `precision@k`, `hit-rate@k`, `mrr@k`, `ndcg@k`, `map@k`, `r-precision`) and the lexical context precision and recall against the gold texts; string similarity; semantic similarity; the limits. A metric says whether it needs no model, a judge or embeddings, what it reads, its direction and its calls. Every older name still works (`groundedness`, `answer-correctness`, `rag-faithfulness`) and so do Ragas' (`LLMContextRecall`, `response_relevancy`, `nv_context_relevance`, `ragas:` applies Ragas' own definition) and `recall@5`. In a RAG target run the judged ones are strict: no judge, no score.
- **New judged metrics.** `context-relevance` in four modes (NVIDIA's two prompts, DeepEval's statements, TruLens' chunks rated 0 to 3, promptfoo's sentences), Ragas' `response_relevancy` (questions generated from the answer, compared by embeddings), and a shared `claims-v1` pass so metrics that judge the answer's claims split it once.
- **The metric picker** in the evaluation: search by any name, nine presets (RAG triad, Ragas core, DeepEval RAG, NVIDIA RAG, Retrieval only, Free, Answer vs reference, Ragas NL comparison, Ops), pass marks and options on each row, the inputs the dataset lacks said in amber, formulas and worked examples, and **Try** on one sample showing the exact judge prompt (nothing sent) before it scores.
- **The cost, first.** A dialog before a run that asks a judge: judge calls, tokens, a cost range, the calls to your RAG system, the limits it would break, and what the judge receives. `rag run --estimate`, `rag_estimate`; exact when re-scoring a run. The run summary has `judgeCostUsd`.
- **The samples × metrics matrix** next to *Matrix*: a column per metric grouped by type, editable pass marks that decide pass and fail again, mean, p10, pass rate, n/a, a 95% interval and the distribution, filters by why a sample failed (retrieval miss, unfaithful, false refusal, ranking, noise, off topic, incomplete, citation, format …), and a drill-down per metric with the claims, the lane of retrieved contexts and **Try again with another judge**.
- **Judge options.** A jury (majority, mean, lowest), both document orders (a disagreement is a tie), repeats with the flip rate, skip judging when retrieval failed, shared claims, and `testpion rag cache clear`.
- **More ways in.** Presets for OpenAI-compatible (also streamed), LangServe, LlamaIndex, Haystack, Dify and Flowise targets, **Suggest mapping** with AI (applied to your sample before you see it), limits on the calls an evaluation makes (at once, per minute, timeout, retries), the **column mapper** for a dataset with your own column names, imports of BEIR, NVIDIA retriever data and promptfoo tests, and `contexts: "{{var}}"` in a test file.
- **Terminal, CI and agents.** `testpion rag metrics|metric|presets|run|rescore|compare|connect|cache`: gates (`--min faithfulness=0.8`), a metric-by-metric comparison with a paired bootstrap, JUnit and HTML, `--two-phase` (collect answers with the free metrics, then judge them), `rescore` (no call to your system). MCP `rag_metrics`, `rag_try_metric`, `rag_estimate`, `rag_run`, `rag_rescore`, `rag_compare` and the prompt `evaluate_rag_system`.
- **Test a RAG system that runs somewhere else.** AI Lab has a new **RAG** tab: connect an endpoint over HTTP, a streamed answer (server-sent events), WebSocket, gRPC or an MCP tool, with the protocol clients TestPion already has. Ask it one question (**Probe**), then **click** the answer and the list of retrieved documents in its response (and each document's text, id, score and source, token counts, latency): every click writes a JSONPath into the mapping, which stays plain text you can edit, so the same response always gives the same sample. The target is saved in the workspace (`library/rag-targets.json`) like a prompt or an evaluation.
- **An evaluation of type RAG calls the target** for every question of its dataset (Evaluations ▸ RAG ▸ choose the target), scores each answer, and shows the usual runs, results and matrix. Records are `question`, `reference`, `reference_ids` (the gold documents) and `reference_contexts`; **Import Ragas / DeepEval…** and **Export as…** convert their documented dataset shapes (data only, nothing is executed).
- **Metrics:** `normalized-match`, `token-f1`, `rouge` (1, 2, L), `context-recall-ids` and `context-precision-ids` need no model; `rag-faithfulness` (the share of the answer's claims the retrieved documents support) and `rag-answer-relevance` ask a judge model claim by claim, with the evidence kept in the result. Latency, tokens and cost of the system under test are scored as before.
- **The judge is never guessed.** It is the evaluation's Judge, else the AI settings' large model (`--judge provider/model`, `TESTPION_AI_PROVIDER`); without one the run stops before the first question and lists what to configure. Judge calls are the AI task `rag-judge`: counted in AI usage, limited by the daily caps and `--max-judge-cost`, redacted, shown in "What will be sent", and **cached by the content of the prompt**, so running again costs nothing. Local only is enforced.
- **Terminal and agents:** `testpion rag targets|probe|import|export` (all with `--json`), `eval run --judge … --max-judge-cost …`, and the MCP tools `rag_list_targets`, `rag_probe`, `rag_import_dataset`, `rag_export_dataset`. A demo RAG system for trying it: `node examples/servers/rag-server.mjs`.
- The **RAG target** is now a real kind of item (rename, duplicate, move to a folder, delete with Undo, search, links).
- `testpion search --ask "<question>" [--in …] [--no-ai] [--dry-run] [--json]` and `testpion search --query-json <spec>` (a query run directly, no model); MCP tool `search_ask` (a `question` or a `query`; read-only). One query engine behind the dialog, the CLI and MCP.

### Everyday polish

- **History's download control is always reachable.** The count row of History (count, RAG dataset, Redacted, Copy, Download and the format arrow) could push the arrow out of view at the default sidebar width; RAG dataset is now an icon (like Ask…) and an output control with no tools of its own never shrinks.
- **History says so when the repository is missing.** A workspace whose `.git` was moved or deleted showed "No commits changed this yet" for up to three seconds instead of the error with Try again: the remembered repository root is now believed only while its `.git` is still there.
- **A bundle dropped on the window opens one dialog** (it used to open two: the general Import and the bundle preview). The window has one drop listener, which routes by file type; the general Import also hands a bundle over to the bundle preview. A file that is not a bundle ends in *Choose another file* or *Import another format…*, not in a disabled button.
- **Dialogs that wait for you.** Import has Cancel at every step, *Choose files…* as the main button, switches instead of checkboxes, an announced progress and result, and *Coming from another tool?*; the metric editor asks before it drops edits and delete has Undo; presets and *Clear* in the metric picker have Undo; the History dialog says when it could not read the history and offers Retry; modal footers wrap in narrow windows; a disabled main button says why in the footer.
- **Plain words.** *Stage* and *Set aside* are explained in one line, a *bundle* is defined once, the Git changes rows keep the item name and wrap their buttons, the metric matrix cells open from the keyboard and say passed or failed in a mark (and *lowest 10%*, *spread (min to max)* explain themselves), the setup and large-file dialogs say what they do instead of naming git internals.
- **Easier to find.** *Create CODEOWNERS*, *Share a Debugger Session with the Team* and *Migrate from Another Tool* are in the command palette; Home's report control says *Share report*; File ▸ Export has *Workspace as a Bundle…* and *Workspace (older format)…*.
- **`pace:` in test files**: a rate limit (`pace: 250ms` is four requests a second) for steps that carry it, across the whole run and whatever the concurrency.
- **A dataset-driven test file can be edited in the Flow view.** A test file with a `dataset:` (one test per record when it runs) is one step on the canvas, labelled "× each row of …", instead of one step per record; moving, editing, connecting, adding or removing steps now writes to the right step instead of failing with "No step … in the flow". A test in a `tests:` list may carry a `dataset:` too, and runs once per record. The step's latest result is the worst of its rows'.
- **The GitHub Action's job summary** shows the run's Markdown report and, with the new `triage: true` input (adds `--triage`), the failure triage from triage.md.

### Faster and safer

- **`testpion` starts in about half the time** (a command went from about 2.0 s to 0.9 s on a loaded machine): the build also writes the command line, the engine and the shared code as one file (`dist/bundle.js`), which `bin/testpion.js` loads while it is newer than the build; `TESTPION_UNBUNDLED=1` loads the files as before. `--version` and `--help` were already instant.
- **Opening a workspace with tens of thousands of files no longer stalls.** The change watcher walked every file with a `stat` before returning (3 s for 50,000 files, all blocking); it now walks in 8 ms slices, a file that changes before the walk reaches it is still reported, and a long burst of changes (a build, a branch switch) is reported in batches at the latest 5 s after the first. The test-file tree of 50,000 files takes 54 ms (was 454 ms).
- **Faster runs.** A run of HTTP tests spends about 13% less CPU per test; a run of 1,000 steps × 100 iterations takes 0.67 s instead of 1.3 s (ids come from a pool of random bytes, secret-key rules are remembered per name, the list of check types is cached, a JSON-path check evaluates its path once). Registering a thousand secrets takes 0.2 ms instead of 88 ms. The history of one test over 60 runs of 5,000 results is 2 to 3 times faster; test generation from a 4,000-operation OpenAPI document takes 1.6 s instead of 6.9 s, and its lint no longer scans the whole document for every problem.
- **Long lists come in pages** (`limit`, `cursor`, `truncated`, `total`): a run's results (`runs.results`: at most 1,000 a page), the flaky tests (new `flakyTestsPage`), and a search (`offset` in the query, `truncated` and `nextOffset` in the answer).
- **Every long list is paged the same way on the CLI and over MCP**: `--limit` / `--cursor` / `--offset` (CLI) and `limit` / `cursor` / `offset` (MCP) with `truncated` and `nextCursor` in the answer (the envelope's `page` with `--json`) for `history list`, `history flaky`, the new `history results <runId>` and MCP `run_results`, `search` (plain, `--ask`, `--query-json`) and `search_ask`, `search_workspace`, `history_list`, `recent_failures`, `request_history`, `requests`, `env list`, `datasets show` and `read_dataset`; a list that fits is unchanged, and a cut one says `more: --cursor …`. See the CLI reference and MCP server pages (Paging).
- **A collection of more than 1,000 requests runs to the end** (the guard against a `setNextRequest` loop counted requests per iteration with a fixed limit of 1,000; it is now four times the collection's size, at least 1,000).
- **Scans remember files.** The exposed flows (MCP tools list), the webhook flows and the spec gap analysis read a test file again only when its size or time changed; connection pools, OAuth tokens and test-set verifier state are bounded.
- **Switching tabs redraws about half as much.** The highlight of the open item is read by the rows that show it, not by the whole Explorer, so a switch redraws the two rows whose highlight changes (20 switches over a 500-request workspace: 11,700 component renders before, 6,200 now). The Import dialog loads when you import, not at start (24 KB less on the start path).
- Under the hood, no behaviour change: the 60-file import cycle is cut, dead code deleted, a check type registered twice is an error, MCP tool modules live in one folder, the biggest files are split, and architecture tests keep it so. The old workspace export (`workspace.export`, `storage/workspace-bundle.ts`) is deprecated in favour of bundles and stays for two more releases.
- **Git changes by item** read the 'before' of every changed file through two `git` processes, not one or more per file (300 modified files: 311 processes and 28 s before, 2 and about 1 s now), remember the rows of files that did not change since the last refresh, and give the app a turn while thousands of new files are read. The status bar, the explorer and the environments list no longer render again when a refresh finds nothing new.
- **Bundles and imports of big libraries.** Exporting or previewing a bundle of 2,500 saved items took 20 to 26 s (the library file was read and parsed once per item); it takes under half a second. "Keep both" for 2,500 conflicts applies in 1.5 s (it was 35 s) and Undo of it in 0.4 s (it was over two minutes). Import journals of bundles keep the newest 30.
- **Importing a folder of files** into a workspace that already holds 10,000 requests reads the workspace's collections once, not three times per file (100 files: 32 s to 5 s; the preview 15 s to 1 s). The list of earlier imports no longer reads their receipts, identical scripts of a collection are converted once, and saving a collection with thousands of requests orders its keys in one pass.
- **`testpion --version` and `testpion --help`** answer from an index written at build time, without loading the command line.
- **A Fiddler SAZ file is opened by the hardened zip reader.** Importing a `.saz` (Debugger) used a zip reader of its own that checked nothing: a zip bomb, an entry count in the hundreds of thousands, a name like `../x` or a damaged entry now stop the import with a message, the same limits as a bundle's.
- **MCP `save_output` only writes under `exports/`.** `save_to` is an allow-list now: a new file under `exports/` or `.local/exports/`, never over a file, never in a hidden folder (`.husky/`, `.vscode/`) or as a program file, and it asks for confirmation (`confirm: true`). `export_bundle` follows the same rule (a numbered name instead of overwriting the default file).
- **More MCP tools ask first**: `export_traces` (sends traces to an endpoint), `security_tests_run`, `import_definition` (when it updates) and `undo_definition_import`.
- **Imported AI providers never bring secret references.** A bundle's provider or remote MCP server is imported without its `{{$secret…}}` / `{{$env…}}` key, headers and variables (you enter the key yourself) and with only the fields TestPion knows; Review says where it sends things and warns when Replace would move one of yours to another address.
- **Importing from a link follows the network policy.** The link and every redirect hop are checked (https only where private networks are blocked, at most 5 hops); IPv6 spellings of private addresses (`::ffff:7f00:1`, NAT64, 6to4, IPv4-compatible) are recognised.
- **The pre-commit hook no longer expands the workspace folder name** (`$(…)`, backticks, quotes, line breaks stay text).
- **Git paths**: the `.git` folder is refused in any spelling (`.GIT`, `GIT~1`, trailing dots) and at any depth; a file name with a line break cannot be tracked by LFS or by reference; the secret scan's allowlist fingerprints are salted and slow (older allowlists keep working).
- **Import limits**: at most 8 import previews are kept (30 minutes), uploads are measured before they are decoded, zip bombs are caught for entries of any size and as a whole, and a bundle holds at most 512 MB once unpacked.
- **RPC parameter checks** for the RAG, bundle and large-file calls, and a test that fails when a new call has none.

## 0.53.1 — 2026-10-18

Checks only, nothing changes in the app: the registry's "planned" capabilities that were due in 0.53 are re-planned for 0.54 (they are not built yet), and a test that compared a file name in another letter case now agrees with how macOS treats it.

## 0.53.0 — 2026-10-18

A review release: safer saves and downloads, one row and one badge in every list, tabs that always close and never show a cut-off name, one generic delete with Undo that the command line and MCP can use too, and faster trees. Every item below is something you can see or use.

- The logo in the top bar sits on the bar's own background: white on the light theme (the wordmark has a dark "Pion" there), unchanged on the dark theme. It no longer sits on a navy badge.
- Expand all and Collapse all are one toggle button, the same in the JSON tree and the explorer: it offers one, then the other after each press (the right-click menus keep both as items).
- **The same row in every list**: collections, environments, AI providers, History entries and the Tests view's runs are now the one row the other trees use. <kbd>Shift</kbd>+<kbd>F10</kbd> and the menu key open the menu, <kbd>F2</kbd> renames, <kbd>Delete</kbd> deletes (with Undo), <kbd>*</kbd> expands, <kbd>Enter</kbd> opens, arrows, <kbd>Home</kbd>/<kbd>End</kbd> and typing a name move between rows. The runs list had no keyboard at all before.
- **The keyboard stays where you were**: after deleting a row (key or menu) the focus moves to the next row, and Undo puts it on the restored row.
- **One badge everywhere**: HTTP methods, protocols and file types (GET, GQL, gRPC, WS, MCP, AI, API, CSV …) are the same pill of the same width in the explorer, the Tests tree, History, the Runner and the Home view, in one colour per protocol that follows the light and dark themes.
- **Screen readers** hear the trees as trees: each row is an item with its level, whether it is open and whether it is selected.
- **One delete message**: "Deleted the (kind) “name”" with the same Recently deleted note wherever the item went there (collections, environments, API definitions, datasets, MCP servers).
- **Row tooltips** show the full name only when the name is cut; test files rename in place (<kbd>F2</kbd>, Rename); the **New folder…** item has its ellipsis everywhere.
- **Empty states**: the Tests view with no test files shows an icon, and the runs list says "No runs yet" (and "No runs match", with Clear filter) with a next step.
- **Faster**: typing in a test file no longer redraws the test file tree (a thousand files draw only the rows on screen), the Collections filter works each name out once per keystroke, Expand all writes the saved tree state once, and the explorer reloads only the list a change touched.

- Every click on a request in the explorer opens it in a tab of its own and shows it (it no longer replaces the tab you had); a request that is already open is just shown.
- Closing the last tab of Evaluations, Load tests, the AI Playground or Environments now closes it: the view says nothing is open and offers a button for a new one, as the request editors do.
- A request you sent keeps its tab and its response until you close the tab: a single click on another request opens a new tab instead of replacing it (a preview tab is still replaced while nothing was sent from it). The same for a prompt run in the Playground.
### Download and export: safer, and no slower for big outputs
- **Open after a save is for documents only**: a raw body, an HTML page, a shell script, or any file whose name ends in something the OS would run (`.exe`, `.cmd`, `.js`, `.lnk` …) is shown in its folder instead; the toast offers Open only when it applies.
- **A server's download name never runs on a double-click**: a Content-Disposition name with a launcher extension gets the Content-Type's extension appended (`report.cmd` saves as `report.cmd.txt`, `setup.exe` as `setup.exe.bin`).
- **Deeply nested JSON lays out in bounded space**: the indent stops growing past 64 levels and the layout stops past 512; a body that would still grow past 8× its size stops the save with a message (save it as Raw body instead) rather than fill the disk.
- **A link inside the workspace cannot carry a read or write outside it**: paths are checked by where they really lead, a payload is read only when it is a plain file under `payloads/` (a response body, History compare), and a source is accepted only for the output it belongs to (the console's lines cannot be saved under the timeline's no-redaction policy).
- **Workspace export reads datasets field by field**: a CSV column named `password`, a JSON, JSON Lines or YAML property holding a secret becomes a `{{variable}}` and is listed; files no scan can read (binary, a dataset that does not parse) are named in the summary as exported as is.
- **Importing a workspace export never replays the file's own notes**; what the import skipped is said in TestPion's words. Objects in an export or an Insomnia import cannot set a prototype through a `__proto__` key.
- **Big saves stream end to end**: a data run or evaluation matrix as JSON, HTML or Markdown is written page by page like CSV, a run's ZIP entry by entry, and reports recorded masked are no longer parsed and masked a second time.
### Menus
- **Key hints in every row menu**: Open <kbd>Enter</kbd>, Rename <kbd>F2</kbd>, Delete… <kbd>Del</kbd>, Expand all <kbd>*</kbd> are shown beside the items that the keys run (the menu itself opens with <kbd>Shift</kbd>+<kbd>F10</kbd>); the docs' menu table shows them too.

### For AI agents and scripts
- **`testpion item delete <ref>` / `item restore <id>`** (`--json`), the MCP tools **`delete_item`** / **`restore_item`** and the RPC `item.remove` / `item.restore`: one delete-to-Recently-deleted and restore for every kind with the `trash` capability (collections, environments, datasets, API definitions, MCP servers), by ref (`environment:staging`, `spec:specs/x.yaml`, a `testpion://open` link, `{kind, …ids}`); the app's own Delete… with Undo goes through the same function. A kind without it answers with the reason.
- **`testpion kinds --json` / `list_kinds` / `kinds.list` add `nodes`**: the menu of every row a kind has in the app (its row, section header and folders), group by group, with each action's id, label key and key.
- **A delete-for-good dialog starts on Cancel**: Enter no longer confirms "Delete for good" (Recently deleted), "Delete the folder" or a git branch delete; press the button, or Tab to it. Question dialogs still answer Enter with their primary button.
- **Tab strips never show a cut-off tab**: in a pane too narrow for every tab (the request editor side by side with the response, compact density), a tab only partly in view is hidden and counted by the strip's overflow button; the request editor's strip and the document strips (open requests, test files, monitors) share one overflow control, with the active tab ticked.
- **One tooltip style**: why an output's Copy / Download is off, and the ⓘ hint of an output bar (the Problems panel's F8 / Shift+F8 keys, which were plain text clipped in a narrow pane), are the same tooltip as every button's.
- **Kind colours are tokens**: the GraphQL, gRPC, WebSocket, API definition and dataset badges in tabs, the runner and the Debugger use the kind's colour token, the same in both themes.
- The output control (Copy / Download / ▾) does less work on every render: its menu and the format it remembers are kept between renders (the console re-renders on every event).

## 0.52.0 — 2026-10-17

One registry, one menu: every kind of item a workspace holds is declared once (what it is called, where it is stored and opens, what it can do), and every tree and list row's menu is built from it by one function. ([What's new in 0.52](/getting-started/whats-new#whats-new-in-0-52))

### Behaviour changes: what works differently (read before upgrading)
- **One menu order everywhere**: create · open · tree · run · share · tools · git · edit · danger. **Run moved after Expand all / Collapse all** in the collection and folder menus; the items kept their names.
- **New request ▸** holds a collection's other request kinds (GraphQL, SOAP, gRPC, WebSocket & MQTT); **Copy as ▸** holds a request's Copy URL, cURL, PowerShell, fetch and code snippets.
- **Convert scripts to pm.\* is now Export ▸ For Postman (pm.\*)…** in the collection menu (TestPion writes `tp.*`; `pm.*` is for Postman).
- **AI providers, test files and folders of test files delete with Undo** instead of a confirmation (a folder of more than 200 files still asks).
- **What is open in trees and lists is kept per workspace** (the explorer's sections and folders, every list's folders, the Tests tree), across restarts; the open state of earlier versions moves into the first workspace opened.

### Menus
- **Expand all and Collapse all on every container and section header**: protocol groups, folders of saved gRPC calls and connections (which now have a menu: rename, delete with Undo), the MCP servers, API definitions and Datasets sections and their folders, the folders of monitors, prompts, load tests and evaluations, the Tests tree and its folders.
- **The same row everywhere**: ⋯, right-click, <kbd>Shift</kbd>+<kbd>F10</kbd> and the menu key open the same menu; <kbd>F2</kbd> renames, <kbd>Delete</kbd> deletes (with Undo), <kbd>*</kbd> expands everything inside, typing a name jumps to it. Environments get a right-click menu in the sidebar pane, the History pane a menu.
- **Copy link** on every item with a link (collections, folders, requests, saved items, servers, API definitions, datasets, test files, runs …).
- **API definitions**: Rename (in their folder), Delete with Undo (back in their folder), Lint, Generate tests…, Generate integration flows…, Reveal file, Copy path.
- **Datasets**: virtual folders (`library/dataset-folders.json`; files never move), Preview, Use in a test, Reveal file, Copy path; rename and duplicate keep a dataset's folder.
- **MCP servers**: Open in new tab, Copy link, Copy MCP config (`.mcp.json` / `claude_desktop_config.json`).
- **Requests**: Monitor on a schedule…; folders: Run in CI…, Copy link; test folders: New test file here, Run in CI…, Rename folder.
- **The blank area** of the sidebar opens the workspace's menu; of a list, that list's menu.
- **List rows carry their item** when dragged (onto a flow canvas, into a folder), like the explorer's rows.

### For AI agents and scripts
- **`testpion kinds [kind] [--json]`** and the MCP tool **`list_kinds`** (and RPC `kinds.list`): every kind, its `ref` shape, storage, where it opens and every capability as `true`, `{ na: why }` or `{ planned: release }`.

## 0.51.0 — 2026-10-17

Save and export every output: every response and result now has the same down arrow at the right end of its bar, with Copy beside it and ▾ for the other formats, so anything TestPion shows can be kept as a file, safely. ([What's new in 0.51](/getting-started/whats-new#whats-new-in-0-51))

### Behaviour changes: what works differently (read before upgrading)
- **One down arrow replaces the old per-view buttons.** The run results' **Export ▾**, the response's **Save response**, the run timeline's **Save as HTML**, the MCP tool result's **Copy result** / **Save result** and the generated code's **Copy** are gone: the arrow at the right end of the same bar saves the same files (and more formats), and **Copy** sits beside it. A runs list's **Export report…** and the palette's **Export Results** now save the HTML report through the **Save as** dialog. ([Save and export results](/getting-started/save-and-export-results))
- **Saved logs are always redacted.** The console, the application log, run reports, traces, the response's cURL, the flow timeline, data-run and matrix grids and the HTTP Debugger's HAR are masked when they are recorded, so they are saved and copied without secrets and have no **Include secrets…** (the **Redacted** mark's tooltip says why). Decoded JWTs, the terminal transcript and generated code (with **Show secrets** on) still hold their secrets: they are saved masked by default, and **▾ ▸ Include secrets…** keeps them after you confirm.
- **<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>S</kbd> saves the output you are in** (rebindable as *Download the focused output* in **Settings ▸ Keyboard**).

### Save and export every output
- **One down arrow on every response and result**, at the right end of its bar. It covers:
  - every tab of the REST/SOAP response: body (raw bytes as received, JSON pretty or minified, the table as CSV or TSV, HTML, XML, text, HAR), headers, cookies (also `cookies.txt` for `curl -b`), JWT, timeline (JSON, HAR with timings, Markdown), checks (JSON, JUnit, Markdown), stream, trace, server-sent events, history and cURL
  - GraphQL responses and subscriptions
  - the gRPC response, messages, metadata and trailers (each as JSON, metadata and trailers also as CSV, or everything in one JSON)
  - WebSocket, Socket.IO, MQTT and Kafka message logs
  - MCP tool results and generated code
  - run results (HTML report, JSON, JUnit, Markdown, CSV, ZIP of them all)
  - the flow run timeline (self-contained HTML), data-run and matrix grids, load results and the evaluation matrix
  - the console, the application log, the terminal, Problems and the HTTP Debugger session (HAR)
- **How it works:**
  - **Click** saves the default format (or the one you chose last on that kind of output), **▾** chooses another or **Copy as** another text format, and **Copy** sits beside it.
  - Files are saved through the OS **Save as** dialog, in the folder you last used for that kind of output in the workspace, with names such as `GET-patients-2026-10-17-1405-200.json`; then a message offers **Show in folder** and **Open**. The browser version downloads them (up to 100 MB).
  - <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>S</kbd>, the palette's **Download Output…** and **File ▸ Download Output…** work too.
- **Secrets:** log-like outputs are saved redacted by default, with a **Redacted** mark; **Include secrets…** (confirmed, for that one file) is offered only where the data still holds the secrets. Response bodies are saved as they are, with a notice when one looks like it holds a credential or comes from a production environment.
- **Big outputs:** big bodies (a 50 MB body is re-indented as it is read) and long grids (a 10,000-row data run) are streamed from disk into the file, never through the window. Saves over 5 MB show progress with **Cancel**, and a cancelled or failed save leaves no half-written file (it is written as `.part` and renamed).
- **Safe files:** CSV files guard against spreadsheet formula injection, and file names are safe on every OS (Windows reserved names such as `CON` or `NUL`, and invisible direction-changing characters, are taken care of).
- **Not yet:** `--out` / `--format` on every CLI result command, MCP tools that save results to a file, and a down arrow on History, Traces, AI results, Git diffs, lint reports, charts and monitors come in a later release.

### Fixes
- **HTTP Debugger:** **Export as HAR…** saves through the Save as dialog again. It called a backend method that did not exist, so it always fell back to a browser download.
- **JSON tree toolbar:** **Expand all** is no longer cut off, and the JSONPath filter is no longer squeezed against the hint. Expand and collapse are now icon buttons, and the hint moved behind an ⓘ.

## 0.50.0 — 2026-10-17

Nothing is lost, nothing leaks: a workspace export now holds everything a workspace needs and never a secret, every import says what it could not bring over instead of guessing, and nothing you delete or import over is gone for good. ([What's new in 0.50](/getting-started/whats-new#whats-new-in-0-50))

### Behaviour changes: what works differently (read before upgrading)
- **Exports never contain secrets (listed as replaced).** A token typed into a collection's auth or a secret header, every MCP server header and stdio `env` value (except names such as `Content-Type` or `NODE_ENV`), a password in a connection string and a provider key become `{{variables}}` in the export (`Bearer {{PETSTORE_MCP_AUTHORIZATION}}`); an environment variable with a secret name or value that isn't marked secret is exported empty and marked secret. The message after export lists each one (`replaced: [{ kind, item, field, variable }]` with `testpion workspace export --json`), and the import lists the **values needed**. ([Privacy: exports](/security/privacy#exports))
- **Workspace exports include specs, datasets, mocks and protos.** The export used to leave out `specs/`, `datasets/`, `mocks/` and `protos/` (and test files of 5 MB or more) without a word, so a re-imported workspace lost its contract checks, data-driven tests and MCP mocks. They are now in the file (text as text, a SQLite dataset as base64) and come back byte for byte; a file over 10 MB (or past 50 MB in all) is left out **and named** in the message (`notes` with `--json`). ([Export the whole workspace](/api-testing/collections#export-the-whole-workspace))
- **The export file is `<workspace>.testpion.json`** (`.apsworkspace.json` files still import), and `testpion workspace export` no longer needs `-o`.
- **Importing an API definition never overwrites.** Importing an OpenAPI or AsyncAPI document whose name the workspace already has (a newer version) used to replace `specs/<name>` silently. It is now saved beside it as `specs/<name>-2…` with its contract checks, and the message says *Saved as specs/x-2.yaml* with **Replace instead** (the old document goes to Recently deleted). The same document imported again is reused. `testpion import` prints the same note; `--replace-spec` replaces at once.
- **Deleting an MCP server has Undo instead of a question.** In the Collections sidebar it goes at once, with **Undo** in the message, and comes back in its place with its settings, reconnected if it was connected.
- **Imports never map an unsupported auth to inherit.** A Postman, Insomnia, Bruno or Hoppscotch auth TestPion doesn't have (Hawk, NTLM, EdgeGrid, ASAP, WSSE, netrc, anything new) used to fall back to *inherit*, so the request quietly sent its parent's credentials. It now becomes **No auth**, with a disabled `X-Imported-Auth-<Scheme>` header as a reminder and a note naming the request. JWT auth (HS256/384/512) maps to TestPion's JWT auth; an OAuth 2 grant TestPion doesn't run (implicit, device) is imported as authorization code, with a note. ([Import fidelity](/getting-started/import-fidelity))
- **Imported Bruno scripts use `tp.*`.** `bru.setVar` → `tp.collectionVariables.set`, `bru.getEnvVar` → `tp.environment.get` …; `req`, `res` and `test` still run as in Bruno, and the import reports the scripts converted like a Postman import. A `bru.*` call TestPion lacks gets a `// TODO(import)` line and a note. A Bruno export writes the scripts back with `bru.*`.
- **Every import note is shown.** What did not map one to one is listed after every import: in the Import dialog and Workspace menu ▸ Import… (*Check after import (N notes)*, the first notes and *and N more*), in `testpion import` (up to 20, `--json` lists them all) and in the MCP tool `import_definition` (`notes`).

### Nothing lost
- **Recently deleted keeps more**: MCP servers and API definitions replaced by an import stay for 30 days beside collections, environments and datasets, with **Restore** (an MCP server back in its place in the list, an API definition at its path). The new **Recently deleted** icon beside the Filter box of the Collections sidebar lists collections, datasets, API definitions and MCP servers; `testpion trash list|restore` covers every kind.
- **Sidebar rows no longer repeat or disappear** when two collections share request ids. Imports, moves between collections and examples updates give fresh ids to requests whose id is already taken, and a second copy of an example collection left by an older version (such as two "Live streams (SSE)") is merged back into one, the copy kept in Recently deleted. Dragging a row shows one small chip and never leaves a ghost of the row behind.
- **Workspace import checks every path** the same way on every OS (no `..`, absolute or drive paths, backslashes, or folders other than `specs/`, `datasets/`, `mocks/` and `protos/`) and names what it skipped.

### Nothing leaked
- **One secret detector** now serves exports, `testpion git check` and the masks of logs and AI context: secret names plus value shapes with a confidence (JWT, Bearer/Basic, `sk-`, `ghp_`/`github_pat_`, `glpat-`, `xox?-`, `AKIA`/`ASIA`, `AIza`, `SG.`, Twilio `SK`, `npm_`, `pypi-`, private keys, connection strings with a password). `git check` also flags an MCP server's headers and `env` together, and a variable holding a provider key or a password URL whatever its name.
- **Bruno `.env` goes to the secret store.** The collection's `.env` (only `.env`, never `.env.example`) is read: `{{process.env.X}}` becomes `{{X}}` in a *Bruno .env* environment (and each imported environment), the values go to the secret store, and missing ones are listed as *values needed*.

### Imports that bring more over
- **Insomnia v5 scripts and template tags.** Request scripts of Insomnia 5 YAML files (`scripts.preRequest` / `afterResponse`) and folder scripts are imported; a plain JavaScript script stays runnable instead of being commented out. Template tags are no longer left as literal text: `{% uuid %}`, `{% now %}`, `{% timestamp %}` and `{% faker %}` become dynamic variables, `{% base64 %}` and `{% hash %}` a pre-request line, `{% response %}` of another request is **chained** (that request's post-response script sets a variable the request uses), `{% prompt %}` a variable to set; any other tag stays as text with a note naming the request. `{{ _['a-b'] }}` works, and folder headers are added to the requests inside, with a note.
- **GraphQL SDL import.** A GraphQL schema file (`.graphql`) imports as a GraphQL request for `{{graphqlUrl}}` with a ready operation for the first Query field; the schema is kept in `specs/graphql/` (it used to fail with *Unrecognised import format*).
- **What each importer maps, and what becomes a note**, is on the new [Import fidelity](/getting-started/import-fidelity) page.

## 0.49.1 — 2026-10-17

Fixes for 0.49.0, found by the macOS test run: workspaces reached through a link (a macOS /tmp or /var folder, a linked projects folder) now work everywhere.

### Fixes
- **Workspaces opened through a symbolic link keep working** — a folder under `/tmp` or `/var` on macOS (both are links to `/private/…`), a junction on Windows, a linked home or projects folder. A run started from the folder itself records its files by their real path, and TestPion now relates every such path to the workspace whichever way each one names it, so:
  - `--triage` and **Explain and fix failures with AI** find the failing test file and propose a fix of it (on macOS the triage of a CLI run proposed none);
  - **Run again**, **Run in CI** (`testpion ci --run`) and links from a result name the file under `tests/`;
  - a flow's **Runs**, its **Timeline** (`testpion flow report --file`) and the designer's step results find the runs that included it;
  - the app's own writes made by the real path (`agents-md`, for one) are not shown as *changed outside TestPion*, and the window still refreshes for them;
  - the folder is listed once in the workspace list, **Delete** and **Rename** recognise the open workspace by either path, and **Show in folder** opens it;
  - the pre-commit secret guard (`testpion git hook install`) and the CI files of a flow's **Deploy** panel are found in the repository the folder really is in;
  - `lint-tests` names the file under `tests/`, `openapi fuzz --save-tests` keeps the spec's path, `--watch` watches the folder once, and `--dry-run` reports writes into the workspace as changes of it.
- A folder beside the app's data folder whose name starts the same (`workspaces-old`) is no longer taken for one the app created, and an Arazzo source description is read only from inside the workspace or the Arazzo file's folder, not from a folder whose name merely starts the same.

## 0.49.0 — 2026-10-17

### Explain and fix failures with AI
- **Explain and fix failures with AI…** on every failed run — the run's ⋯ menu (test, collection, flow and monitor runs), a run's right-click menu in **Runs**, and the failed run in the **Problems** panel and Home's *Needs attention*. TestPion first groups the failures without AI (the same failed check, status and endpoint), so 500 failures from one expired token are a few groups; the dialog shows the failures and groups, the model and the token estimate before anything is sent. Your model sees each group's examples with the evidence — the request, the response, the failed check as the test writes it, and what changed since the same test last passed — and answers with **causes** (one cause may explain many groups), each with its evidence, a confidence and a fix. ([Explain and fix failures](/ai-testing/ai-features#explain-and-fix-failures-triage))
- **Every fix is proven before you see it**: a changed check must pass on the failing response, must not pass on any response (an empty body or an error page), and is run on the last passing response too (*it follows an API change* when it would have failed there); an edited test file must lint and an edited script pass in the sandbox; a variable fix must be one the failing steps missed and never a secret. When the test is right and the API regressed, the fix is a **bug report** to copy, with what changed since the last pass.
- **A check fix cannot miss its check**: the model names the failing check by its result and its place in the test (`checkIndex`, as the evidence numbers them) instead of quoting text; a fix that still cannot be made goes back to the model with the reason and the checks it may name (up to twice). For a stale expected value TestPion also works out the update itself from the evidence (the value the API answers now, or a stable form such as `type $.id = "string"` for a value the server makes up; never for a 5xx, 401 or 403) — it stands in when the model's fix cannot be used and is offered beside a different one under **Safer:**, so a stale test is never left without a fix (task `triage-run` v2).
- **You decide**: nothing changes before **Apply selected fixes**; then **Rerun the affected tests** and **Undo**.
- **Privacy**: failure bodies are masked like every AI context, and *Metadata only* sends the method and URL (query values as `…`), statuses, check types and names, the checks as the test writes them, header names, the shape of bodies (field names and types, a text as `string (N chars)`) and which headers changed since the last pass; the body's changes since then go as shapes only (how many; each change's path and kind as `string (N chars)`, not which fields) — no body values, no failure messages. *Names only* sends the URL's path, and expected values and most numbers as their type. Without a model you get the grouping with the likely cause of each group.
- **CI**: `testpion test|run|run-collection … --triage` adds a *Triage* section after a failed run, writes `triage.md` / `triage.json` beside the results and — when a model answered — a *Triage (AI)* section in the JUnit, HTML and Markdown reports. It never changes the exit code. `testpion ai triage [--run <id|last>] [--privacy metadata] [--hint …] [--no-ai] [--dry-run] [--apply [--items …]] [--json]`; MCP `ai_triage_run`. ([CLI](/cli/reference#ai), [MCP](/ai-testing/mcp-server#tools), [in a pipeline](/test-runner/integration-testing#explain-the-failures-in-the-job))

### Why is this flaky?
- **Why is this flaky?** on a flaky test (the Problems panel, a result's **History** tab): TestPion reads its results across runs — pass rate, flips, retries, the environments and statuses of its failures, its time when it passes and when it fails — and your model names the pattern (timing, ordering, shared state, a time-dependent value, an external dependency, a rate limit, a data collision) with evidence and a fix that makes it stable without hiding a failure: a wait (`until:`), a stable check, isolated data; a retry only as a last resort, always flagged. Skipping or quarantining the test is never offered. ([Why is this flaky?](/ai-testing/ai-features#why-is-this-flaky))
- **The pattern starts from a signature TestPion computes**: how the failing responses differ from passing ones (*$.status: "done" when it passes, "running" when it fails*) and the pattern it points to (an intermediate state → timing and a wait; 429 → rate limit; 409 → data collision; changed dates → time-dependent; 5xx, timeouts or slow failures → external dependency). The model gets a guide to each pattern's signature and the whole test-file format, and a fix that breaks the YAML or cannot be made goes back with the lint explanation or the check to name (task `analyze-flaky` v2).
- **Attempt to fix** applies the fix and runs the test 5 times through the ordinary runner; the review shows the verdict (*Stable: passed 5/5*, *Still flaky*, *Failing*), then **Keep the fix** or **Undo**. `testpion ai run analyze-flaky --item test:<path>[:<step>]`, `testpion ai attempt-fix <id> [--times 5] [--allow-production]`; MCP `ai_analyze_flaky`, `ai_attempt_fix`.

### Better generated tests
- **Generate tests** now tells the model the exact `tp.*` script API, read from the script sandbox itself (what `tp.response`, its assertions and a `tp.expect` chain really have, with one test that runs), and a script that misuses it goes back naming the right member — `tp.response.json().id` for a field read from `tp.response.body` (the raw text), `tp.response.json()` for `pm.response.json()`, `to.be.ok` for Jest's `toBeTruthy()`, `status()` for an invented `statusCode()` — so fewer repairs are needed (task `generate-pm-tests` v4).

### Behaviour changes: what works differently
- **`testpion run-collection` on a workspace collection records what it ran** (the collection, the requests and folders picked, the iterations), so **Run again**, **Run in CI**, `ci --run last` and the triage find its saved requests.
- **Attempt to fix and the triage obey the production guard**: in an environment marked as production, **Attempt to fix** asks first like any run, `testpion ai attempt-fix` needs `--allow-production` for data-changing requests, and the MCP tool `ai_attempt_fix` refuses such an environment unless the server was started with `--allow-production`.
- **A fix is never applied over a newer file**: when the test file or saved request changed after the proposal was made, applying it is refused with *it changed since the proposal was made* (run the analysis again).
- **Damaged run files are named as such**: a run whose `summary.json` cannot be read says so (with what to do) instead of showing a JSON parser error, and the triage, the flaky analysis, the history and the reports read a damaged or edited results file without failing.
- **Rerunning failed requests brings the requests they need**: `run-collection --rerun-failed`, **Rerun failed** and **Rerun the affected tests** also run, first, the earlier requests whose scripts set a `{{variable}}` the failed ones use (the token request), marked `[setup]`; their results are reported but do not count toward the rerun's totals.
- **Test-file edits change only what they change**: a fix (triage, flaky analysis) or a flow designer edit rewrites only the edited step's text; flow-style lists, quoting, comments and spacing elsewhere stay byte for byte (CRLF files too).
- **`--triage` outside a workspace says so**: *triage needs a workspace (-w); nothing recorded* (stderr and the JSON envelope's warnings); `testpion ai run analyze-flaky` without a model (or with `--no-ai`) prints TestPion's own finding and exits 0.
- `testpion ai run` shows a JSON task's answer as its proposal (findings and items) instead of the raw JSON.

### Also
- The proposal review shows what TestPion changed in a model's answer (*notes*), long verification labels stay on their row, and a text item (a bug report) has **Copy**.
- Each AI call from the window now releases its engine context when it ends, so a long session with the assistant no longer holds on to them.

## 0.48.1 — 2026-10-16

Fixes for 0.48.0, found by the macOS, Linux and Windows test runs.

### Fixes
- **Where an AI proposal may write is decided the same way on every OS**: a target path (`--path` of `testpion ai run` and `testpion flow generate`, an RPC's or MCP tool's `path`, a hand-edited proposal, an undo record, and the MCP tool `write_test_file`) must be a `/`-separated path inside `tests/` ending in `.yaml`, `.yml` or `.json`. A Windows path (`C:\…`, `C:/…`, `\\server\share`), a backslash (`..\x.yaml`), `..`, a leading `/`, percent-encoding, control characters, empty folder names, names Windows cannot hold (`CON`, `a:b`, a trailing dot) and over-long paths are refused before anything is sent — on Linux and macOS a path like `C:\Windows\x.yaml` used to be accepted as a file name inside `tests/`. Writing also checks where the file really lands, so a link inside `tests/` that leads elsewhere is refused.
- **Runs always end, and are recorded when they do**: a collection run with **bail** (`testpion run-collection --bail`) stopped at the first failure but then never finished; it now ends there with its results recorded. A run whose results file cannot be written (a full disk, a folder in the way) now fails with that reason instead of waiting forever (and no longer raises an unhandled error).
- **Cancelling a data-driven flow run never starts another row**: a row being read from the data at the moment of the cancel (or of a bail by another row) no longer starts, and is no longer counted as a cancelled row; only the rows that were running are.

## 0.48.0 — 2026-10-16

### Behaviour changes: what works differently (read before upgrading)
- **Suggest assertions, Generate tests and Describe a request now open a review instead of adding their result at once.** Each suggested check, test or request is checked first and shown with its verification; tick what you want, then **Add to the checks**, **Add to the Post-response script** (after your own script, never replacing it) or **Open as a new request**. Nothing is added before you accept. ([Proposals](/ai-testing/ai-features#proposals-review-accept-undo))
- **AI features need a model you set up**: your Claude (Anthropic) key, or a provider of the workspace in **Settings ▸ AI assistant**; a model on your computer (**Ollama (local)**, the new **LM Studio (local)** preset) works offline, and **Local only** keeps every AI call on this computer. Without a model, an AI action offers **Set up AI** and sends nothing. ([Set up a model](/ai-testing/ai-features#set-up-a-model))
- **AI calls can be capped**: tokens per call, tokens per day and cost per day (**Settings ▸ AI assistant ▸ Limits**). A call over a cap is refused before anything is sent, with **Change the limits**; calls from the CLI, MCP agents and CI count and are capped too. ([Cost](/ai-testing/ai-features#cost-estimates-caps-and-usage))
- **More is masked before anything reaches a model**: besides secret values and sensitive field names, credentials found by their shape in any field or text (JWTs, Bearer/Basic credentials, private keys, provider API keys, credential query parameters) and personal data (e-mail addresses, phone numbers, Luhn-checked card numbers, IBANs; **Mask personal data** turns that off). Large contexts are sampled (first, last, failed, one of each shape) and summarised to their shape instead of being cut mid-JSON.

### Let AI write the integration flow
- **Right-click a collection or a folder ▸ Generate integration flow with AI…** (also in a collection's **Export** menu, and the flow canvas's **Generate with AI**, which now offers *From a collection or folder* beside *Describe in words*): your model turns the folder's saved requests into one flow — create, read, update, delete in order, the ids and tokens each step returns extracted and passed on, status and key-field checks, one or two error cases — and says what it assumed. It starts from the flow TestPion builds without AI and names saved requests by id: a step naming a request that is not in the folder is dropped (the review says so), and a URL may only gain `{{variables}}` on the request's own host. ([Let AI write the flow](/test-runner/integration-testing#let-ai-write-the-flow))
- **Checked before you see it**: the flow is linted (cycles, unknown `dependsOn`), every `{{variable}}` must be extracted by a step it waits for (or be one your workspace has), and it runs against a mock of the collection when it has saved examples; a problem goes back to the model up to twice.
- **Reviewed on a canvas**: the proposed flow opens as a preview marked *AI-generated* with its summary, assumptions, what TestPion changed, verification badges and YAML (edit it there; **Check again** verifies the edit); **Try on mock**, **Regenerate** with a hint, **Discard**, **Accept** — which writes `tests/flows/<collection>-<folder>.yaml` and offers **Run now** and **Open** (and **Undo**). Nothing is saved or run before Accept. The dialog shows the token and cost estimate and **What will be sent** first (requests, body shapes, variable names — never values; *Metadata only* sends no body values; large folders are sampled). Without a model: **Set up AI** / **Add the key**, or **Use the draft without AI**.
- **Terminal and agents**: `testpion flow generate --collection <name|id> [--folder <name|id|path>] [--hint …] [--privacy metadata] [--dry-run] [--apply] [--no-ai] [--json]`, and the MCP tool `flow_generate` (it proposes; `ai_apply_proposal` writes). Without a model set up both return the deterministic draft with a note. ([CLI](/cli/reference#flow-generate), [MCP](/ai-testing/mcp-server#tools))

### Suggested checks and tests are proven before they are offered
- **Suggest assertions** runs each suggested check against the response on screen — and the one before it in History: a check that passes now but failed before (an id, a time, a token) is unticked as *the value changes*, and a check that pins a generated value is flagged; both offer **Safer:** forms (`exists`, `type`, a format `regex`) that are checked again when you pick one.
- **Generate tests** writes one `tp.test` per item, each run in the sandbox against the response (and the previous one); a failing test is shown unticked with its message, and `pm.*` / `postman.*` is refused and sent back to be written as `tp.*`.
- **Run now** in the review sends the request again (the usual way, under the production guard) and checks every item against the new response. **Try on mock** does the same for a proposed flow.
- **YAML from a model is made safe first**: a value starting with `{{` written without quotes (`url: {{baseUrl}}/pets`, a YAML error models often repeat) is quoted before the flow or test file is checked — the review says *Fixed N unquoted template values* — and a YAML error that remains goes back to the model with its likely cause in plain words (unquoted `{{`, tabs, indentation, a duplicate key). The flow and test prompts say to quote such values, and the test and check prompts say what a script can read (the response time only when it is known).
- **The model is told the test-file format**: the flow and test prompts carry a compact reference made from the same schema and check registry the lint uses (step keys, each response check with an example, one complete flow), and a check written in the wrong shape goes back with the right shape and the allowed types.
- CLI and MCP parity: `testpion ai run suggest-assertions --item request:<collection>:<request> --json` (alias of `generate-assertions`; `generate-tests` of `generate-pm-tests`), MCP `ai_run_task` with the same ids.

### AI features you can trust: see what is sent, cap the cost, review every change
- **What will be sent…** beside every AI button (the eye icon) and in the assistant's header: the model and whether it stays on this computer, the privacy level (switchable), each context section with its tokens and how a large one was fitted, what was masked and where, the token and cost estimate, and the exact messages — before anything is sent. Hovering an AI button shows the model and the estimate. ([What is sent](/ai-testing/ai-features#what-is-sent-and-how-to-see-it-first))
- **Privacy levels**: *Full (redacted)*, *Metadata only* (shapes and names, no body values) and *Names only*; the default in **Settings ▸ AI assistant**, and each action can change it.
- **Local only**: **Settings ▸ AI assistant ▸ Local only** allows only Ollama, LM Studio or another server on 127.0.0.1 (CLI/CI: `TESTPION_AI_LOCAL_ONLY=1`); a cloud model is refused before anything is sent.
- **Models per task**: a model for small tasks (explanations, triage, commit messages) and one for generation (tests, flows, checks); CLI/CI: `TESTPION_AI_PROVIDER`, `TESTPION_AI_MODEL`, `TESTPION_AI_MODEL_SMALL` / `TESTPION_AI_MODEL_LARGE`.
- **AI usage**: **AI Lab ▸ Usage** now starts with *AI features*: every AI call from the app, the CLI, MCP agents and CI, per task, model and surface, with what is left of the caps; `testpion ai usage`, MCP `ai_usage`.
- **Proposals, verified, reviewed in one place**: suggested checks, tp tests, flows, coverage tests and requests come as a proposal whose items the engine checked first — checks against the response they were written for, scripts run once in the sandbox, test files linted and loaded, flow variables traced, JSON validated. A failing item is sent back to the model (up to twice), then shown unticked with the problem, never hidden; an answer cut at the output limit is refused instead of used. The review shows each item's diff and badges: **Accept selected** (<kbd>Ctrl</kbd>+<kbd>Enter</kbd>, one Undo), **Regenerate** with a hint, **Discard**. Proposals are kept a day, so one made in the app can be applied from the CLI or by an agent.
- **The same AI from the terminal and for agents**: `testpion ai tasks|run|apply|undo|discard|proposals|usage` (all with `--json`; `ai run --dry-run` prints what would be sent) and the MCP tools `ai_list_tasks`, `ai_run_task`, `ai_proposals`, `ai_apply_proposal` (confirmed), `ai_undo_proposal`, `ai_usage`. ([CLI](/cli/reference#ai), [MCP](/ai-testing/mcp-server#tools), [AI features](/ai-testing/ai-features#from-the-terminal-agents-and-ci))

### More
- **AI settings that can't break the app**: an `ai` value of the wrong shape in `settings.json` (a hand edit, another version) falls back to the defaults field by field — no model for a tier, Local only off, full privacy, masking on, no cap — instead of refusing every call.
- **Proposals stay in the workspace**: a proposal can only write test files under `tests/`, and a proposal id or a hand-edited proposal that points elsewhere is refused before anything is written or undone.
- **One AI button everywhere**: every AI action of the window (Explain with AI, How to fix (AI), Analyze with AI, Suggest assertions …) is the same control with **What will be sent…** beside it, and every AI setup problem (a missing key, no model, Local only, a cap) offers its fix the same way.
- **Under the hood**: the AI assistant's tasks (27, with the new flow-from-collection) moved from the desktop app into the engine: one task runner with versioned prompts, structured output (JSON schema where the provider has it, validated and repaired), verifiers, proposals and the usage ledger, used by the app, the CLI, the MCP server and (later) the cloud host. Golden cases for every AI task run with the mock provider in `npm test`; `AI_EVAL_LIVE=1` runs them against a real model with a scorecard. ([For contributors](/ai-testing/ai-features#the-prompts-are-tested-for-contributors))

## 0.47.0 — 2026-10-15

### Behaviour changes: what works differently (read before upgrading)
- **A single click on a request opens a preview tab.** In the Collections explorer a click opens the request in a *preview* tab (its name in italics) that the next click replaces, as test files, monitors, load tests and evaluations already did; double-click the item or the tab, press <kbd>Enter</kbd> or change something to keep it. Saved AI prompts, environments and saved Debugger sessions now open in tabs the same way. ([Open an item](/getting-started/finding-your-way#open-an-item))
- **The rail shows five views, and <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>3</kbd> is now Tests.** The rail shows Home, Collections, Tests, Environments and History; **More…** under them lists Debugger, Monitors, Load, AI Lab, Evaluations, Traces and Git. <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>1</kbd>…<kbd>9</kbd> count the shown views, so by default 1 Home, 2 Collections, 3 Tests, 4 Environments, 5 History (3 was the Debugger, 4 Tests …). Right-click the rail to show a view again (**Show on the rail**, **Show every view**). ([Choose what the rail shows](/getting-started/finding-your-way#choose-what-the-rail-shows))
- **Deleting no longer asks "Are you sure?" when it can be undone.** A request, folder, collection, environment, dataset, gRPC call or connection, saved prompt, load test, evaluation, monitor, MCP server, example or a list's folder goes at once (the <kbd>Delete</kbd> key too), with **Undo** in the message for 8 seconds and <kbd>Ctrl</kbd>+<kbd>Z</kbd> outside text fields; it comes back with its id, in its place. Deletes that can't be taken back still ask. ([Deleting and Undo](/getting-started/finding-your-way#deleting-and-undo))
- **Flow steps written with a nested `request:` now get the file's `defaults: auth:`**, like every other HTTP step (it was ignored, so such steps were sent without auth). A step that must go without it says `auth: { type: none }`.
- **The Model comparison has its own prompt.** It no longer shares the prompt with the AI Playground, whose saved prompts now open in tabs.

### Choose what the rail shows
- Right-click a rail item: **Hide from the rail**, **Move up** / **Move down**, **Show on the rail ▸**, **Show every view**, **Reset the rail**. A view opened from More… (or <kbd>Ctrl</kbd>+<kbd>K</kbd>, a link) shows on the rail while it is open, with **Keep on the rail**; the Git view's count shows on More… while Git is hidden there.
- The tooltips, the shortcuts list and the command palette's hints follow the shown views; <kbd>Ctrl</kbd>+<kbd>K</kbd> ▸ **Rail: Show Every View** / **Rail: Reset to the Default Views**. The choice is this computer's (`settings.json` `rail`).

### Settings ▸ Keyboard
Every shortcut on one page with a search; the app-wide ones can be rebound (click, press the keys), with clashes named (**Use it here** swaps) and reserved keys refused with the reason, reset one by one or all, and exported / imported as JSON (`testpion-keybindings.json`). The shortcuts list, tooltips, the top bar and the palette's hints show your keys; saved for this computer (`settings.json` `keybindings`). Also from the <kbd>?</kbd> list (**Change the keys…**) and <kbd>Ctrl</kbd>+<kbd>K</kbd>. ([Change the keys](/getting-started/keyboard-shortcuts#change-the-keys))

### Responses: JSONPath suggestions and Diff vs previous
- **JSONPath filter with suggestions.** The **Filter with JSONPath** field of every JSON tree (response bodies, History, Traces, the Debugger) suggests the body's own paths as you type (arrays as `[*]`), shows the match count, and says why a path is wrong instead of quietly matching something; a big body is filtered once typing pauses. ([Checks from the response](/api-testing/rest#checks-from-the-response))
- **Diff vs previous.** A response's actions compare it with the previous response of the same request (sent earlier this session, else from History): status, time, headers and a field-by-field body diff, the same view as History ▸ Compare. Agents and scripts already have it: `testpion history diff --json`, MCP `compare_responses`. ([Diff vs previous](/api-testing/rest#diff-vs-previous))

### Compact density
**Settings ▸ Appearance ▸ Density**: *Compact* fits more rows and fields on screen in every view (tighter spacing, fields, list rows and small text), through the design tokens, so every view follows; kept for this computer and applied from the first paint. <kbd>Ctrl</kbd>+<kbd>K</kbd> ▸ **Density: Switch Compact / Comfortable** toggles it.

### Undefined variables at a glance
The environment switcher (top bar and status bar) shows a red count when the open HTTP request uses `{{variables}}` the active environment, its collection, the workspace and the globals don't define, updated as you type; click it to add each one (and to the other environments). ([Undefined variables](/api-testing/environments#undefined-variables))

### The HTTP Debugger
- **The reverse proxy fills the Debugger's grid.** What *Reverse proxy for one API* forwards joins the Debugger's session (marked *reverse*, *Reverse proxy* in the Application column and filter), so selection, filters, Create flow, Save to collection, HAR export and sessions work on it; the dialog keeps its own list and Save, and **Show in Debugger** goes there. ([Reverse proxy for one API](/api-testing/http-debugger#reverse-proxy-for-one-api))
- **Capture sessions in History.** Each Save to collection, Create flow and Save session adds a History entry (kind *capture*): the exchanges, hosts, proxy or reverse proxy, the time span, and a link that opens what it became. `testpion history list --kind capture --json` (and `-q/--query`), MCP `history_list`; a new link kind `capture` opens a saved session. ([Sessions](/api-testing/http-debugger#sessions))
- **Saved sessions in tabs.** A saved session opens in a tab beside **Live capture**, which keeps capturing; **Add to the live capture** copies it in.

### Flows: inherited auth in the designer
An HTTP step without auth of its own shows the auth it inherits from the file's `defaults: auth:` (and where it comes from) instead of "No auth", with **Override** and **No auth** to change it for that step; `testpion flow --json` and `flow_graph` list it as `inheritedAuth` (typed credentials masked). ([Design a flow](/test-runner/integration-testing#design-a-flow))

### More
- **Files written by anyone show up at once.** Every change TestPion makes to the workspace's files (a test file saved through `tests.write`, generated tests, a dataset, an import, a move to the trash) tells the views which files changed (`data.changed` with the method, kinds and paths), so the Tests list and the explorer follow straight away, without a "changed outside" message. TestPion now tells its own saves by the file and what it wrote into it, not by a 1.5-second window: a change another program makes right after a save is no longer missed. ([Git](/getting-started/git))
- **A guided tour of the first loop.** A short, skippable tour on Home (Send → Save → Save as test → Run → Run in CI), shown once per workspace and from **Get started ▸ Take the tour**; keyboard friendly. ([Get started](/getting-started/finding-your-way#get-started))
- **One mode switch.** The response body's view modes (Pretty, Table, Raw, Preview, Visualize), the Console filter, the WebSocket protocol, a trace payload's view, an MCP tool result and collection docs use the one shared switch (labelled words, not lowercase buttons).
- **Preferences that can't break the app.** A `rail`, `keybindings` or `density` value of the wrong shape in `settings.json` (a hand edit, another version) is ignored: the app starts with the default for it.
- **Quick Open, the command palette and search:** <kbd>Enter</kbd> opens the row the keyboard is on, even when the list opens under a resting mouse pointer (it opened whatever row landed under the pointer).

## 0.46.1 — 2026-10-15

Fixes for 0.46.0, found by the macOS and Linux test runs.

- **Run again keeps what you picked.** "Run again" and "Rerun failed" on a run that covered only some tests of a file now run only those tests; before, they re-ran every test of the file. "Run in CI" from such a run now names the same tests.
- **"Last run" is always a finished run.** A run now appears in the history together with its summary, so a script, agent or `--run last` that asks for the latest run right after one finishes can no longer get the one before it. Runs that share a start time are ordered by when they were recorded.
- **Workspaces opened through a link.** A workspace whose folder is reached through a symbolic link or junction (for example under `/tmp` or `/var` on macOS) is handled correctly: `testpion agents init` no longer writes the same file twice (which replaced the generated block of AGENTS.md with the one-line CLAUDE.md pointer), and paths named by their real location are no longer refused.

## 0.46.0 — 2026-10-14

### Behaviour change: writes to production need consent (CI pipelines, read this)
An environment marked as **production** is now guarded on every path, not only REST tabs. **A CI pipeline, monitor or script that writes to an environment marked as production now fails those steps** with *"… is a production environment: POST … needs confirmation (… from the CLI add --allow-production …)"*: add **`--allow-production`** to `testpion test`, `run`, `run-collection`, `send`, `load`, `eval run`, `serve flows` and `monitor add / run / start`. Reads (GET, HEAD, OPTIONS, GraphQL queries, gRPC reads) still run without it, so a smoke run against production keeps working. Data-changing requests are POST / PUT / PATCH / DELETE, GraphQL mutations, gRPC calls that are not reads, messages sent over WebSocket / Socket.IO / MQTT / Kafka, MCP tool calls and `tp.sendRequest` from scripts ([Production](/api-testing/environments#production)).
- **The app** asks once per send or run ("Run Shop (14 requests, 5 change data)?"), the same dialog everywhere, with **… and don't ask again** for the session; a thin frame in the environment's colour marks the window while production is active. The question comes from the backend, so no view can skip it; the Load view's own production switch is gone.
- **Monitors** on a production environment change data on their schedule only when saved with consent (the app asks on save; `testpion monitor add … --allow-production`). Existing ones keep running their reads; their writes fail until saved again.
- **CI:** `testpion ci` has no flag for it: tick **Allow data-changing requests to the production environment** in the app's CI dialog (or pass `allowProduction` to `ci_config`), or add `--allow-production` to the generated run line.
- **AI agents:** the MCP server needs `--allow-production` **and** `allowProduction: true` on each sending tool call.

### Behaviour change for scripts: `--json` prints one envelope
Every `--json` output is now `{ schema_version, command, status, data, errors, warnings, metrics }` ([JSON output](/cli/reference#json-output-dry-runs-and-scripts)). **A script that reads `--json` output must read `.data`**: it is exactly the object (or list) the command printed before, so `testpion collections --json | jq '.data'` gives the old output. Errors are in the envelope too (`status: "error"`, `errors: [{ code, message, hint, retryable }]`), and with `--json` stdout holds only JSON. `serve flows --json` and `debug --json` print `--jsonl` lines (`{ type, data }`) instead of `{ event, … }`.
- `--jsonl` streams runs, servers and data runs a line per event; `--dry-run` on every command that writes files or changes state lists what it would change and changes nothing; `--non-interactive` never waits for input.
- A wrong argument to a subcommand now exits 2 (it exited 1).
- CI pipelines made by `testpion ci` (and the app's CI dialog) for a flow run per data row or in several environments keep `test-results/data-run.json` / `env-matrix.json`: these files are the envelope too, with the rows and summary in `.data`. The generated pipelines only archive them; a step of your own that reads them must read `.data`. Plain runs are unchanged (`junit.xml`, `report.html`).

### Behaviour change for AI agents: one contract for every MCP tool
Every tool of `testpion mcp-server` now keeps the same contract ([How every tool behaves](/ai-testing/mcp-server#how-every-tool-behaves)). What may need a change in an agent's prompts or scripts:
- **Deleting or overwriting tools need `confirm: true`** (`delete_request`, `git_sync`, `collection_tidy`, `write_test_file` with `overwrite` …). Without it they change nothing and answer what they would do; clients with MCP elicitation are asked instead.
- **Lists page** at 100 items by default (`limit`, `cursor`, `nextCursor`); the text result is still the list.
- **Big results are concise by default** (`send_request` bodies cut at 2,000 characters, run results at 50 items): pass `response_format: "detailed"` for more.
- Id parameters are snake_case (`run_id`); the old names still work. Descriptions say when to use each tool, when not, and give an example; the run / send / check tools declare output schemas.

### A visual flow designer
A test file's **Flow** tab is now a canvas that edits the file: the YAML stays the one source of truth (comments, key order and line endings kept), and the CLI, CI, monitors and agents run it unchanged ([Design a flow](/test-runner/integration-testing#design-a-flow)). **Tests ▸ + ▸ New flow (designer)** starts one at a **Start** node (its trigger and **+ Add input**), with **Add blocks**, **API example**, **Create from collection**, **Record from the Debugger** and **Generate with AI** on the empty canvas. Click a step's output dot (or **+ Block**) for a searchable block picker that also finds your saved requests and other flows; drag requests and folders from the Collections explorer, History entries, Debugger exchanges and tests onto the canvas, with the values one step reads from another extracted for you. Connect steps by dragging (the connection shows the variables that flow along it; a variable nothing provides is marked **!**), edit a step in the inspector, **Run flow** or **Run step** and watch the steps light up; one **Undo** for any change.
- **Blocks:** HTTP, GraphQL, gRPC, WebSocket, MCP tool calls, LLM prompts, **Delay**, **Condition** (`if:`, true and false branches; the branch not taken is skipped with its reason), **For each** / **Repeat** (`forEach:`, `repeat:`, `$index`; the node shows **× 3**), **Script**, **Sub-flow** (another file as one step; cycles and more than five levels refused), **Log**, **Wait until** (poll with interval, timeout and backoff), **Set variable**, **Assert**, **Finally** (clean-up that always runs), **Parallel group**, and the flow's **Output** (returned by sub-flows and by flows exposed as MCP tools).
- **Debugging:** **History** colours the canvas with any earlier run and shows each step's request, response and variables, with a variables timeline; breakpoints (<kbd>F9</kbd>) pause a **Debug** run with the variables editable (**Continue**, **Step over**, **Stop**); **Run from here** / **Run to here** reuse an earlier run's data; **Pin last response** answers a step from a kept response in the designer (never in the CLI, CI or monitors); **Replay with this run's data** re-runs a failed run from its first failing step. `testpion flow runs`, `testpion test <file> --from <step> --seed-run <run>`, `flow_runs`.
- **Canvas comfort:** sticky notes in Markdown and coloured frames (kept in the file's `layout:`), a minimap for larger flows, <kbd>Ctrl</kbd>+<kbd>F</kbd> to find a step, a hover card with a step's last response, a problems strip (unset variables, steps that can never run, cycles) that `testpion lint` and `testpion flow -e <env>` share, <kbd>Ctrl</kbd>+<kbd>K</kbd> canvas actions, alignment guides, snap, **Align** and **Distribute**, box selection, panning like a drawing app, right-click menus on steps, connections and the canvas, and labels that fit their text. Flows of hundreds of steps stay smooth.
- **Record a flow** from the HTTP Debugger: select a scenario's exchanges and **Create flow from selection…**, or **Flow ▸ Record a flow…**; ids and tokens become extracts and dependencies, noise is left out, secrets become variables to set. `testpion flow from-har`, `flow_from_exchanges`.
- **Arazzo 1.0** in and out: **Import** an Arazzo document (one flow file per workflow under `tests/arazzo/`), **Export as Arazzo…** from the Tests tree, `testpion flow export --arazzo`, `import_arazzo` / `export_arazzo`.
- **Flows in git** read step by step in the Git view, pull-request descriptions, `testpion diff` and `git_diff` (*Checkout ▸ pay: body, if*; *connections: added login → pay*; *rearranged*).
- From the terminal and for agents: `testpion flow edit <file> --op '…'` and the `flow_add_step`, `flow_connect`, `flow_update_step`, `flow_remove_step`, `flow_set_output` and `flow_annotate` tools make the same edits.

### Deploy a flow, run it at scale
**Deploy** in the designer shows where a flow runs besides the Run button ([Deploy a flow](/test-runner/integration-testing#deploy-a-flow)):
- **Schedule:** monitors now run test files and flows as well as collections (**Monitors ▸ New monitor ▸ A test file or flow**, `testpion monitor add "Orders" --test-file orders/new-order.yaml --every 15m`, `save_monitor` with `testFile`).
- **Webhook:** a `webhook:` block, and `testpion serve flows` (or the app) runs the flow when something POSTs to its path: the JSON body is the inputs, the answer the flow's `output:` with each step's status (`422` when a step fails, `401` without the secret). `flow_webhook_set`, `testpion flow edit --webhook`.
- **MCP tool** (`expose:`) and **CI**: **Deploy ▸ CI** sets up a pipeline for the one flow, once, per data row or in several environments, with an HTML timeline (`testpion ci … --tests <file> --data | --env-matrix … --timeline-html`). `flow_deploy_status` says where a flow is deployed.

**At scale** ([Run a flow at scale](/test-runner/integration-testing#run-a-flow-at-scale)): **Run with data…** runs a flow once per row of a CSV, JSON or JSONL file, a SQLite database or a PostgreSQL / MySQL query, with a live grid of rows that scrolls 100,000 like 100 (`testpion test <file> --data users.csv`); **Run in environments…** shows step × environment with what differs marked (`--env-matrix dev,staging`); in **Load**, **Test file (a flow)** makes every virtual user run the whole flow, with results per step (`testpion load --test-file <file>`); every run's **Timeline** draws the waits and the critical path, and **Save as HTML** shares it as one file (`testpion flow report <file> --html out.html`). Agents: `flow_data_run`, `flow_env_matrix`, `flow_scale_result`, `flow_timeline`, `load_test` with `test_file`.

### Finding your way
- **Quick Open** (<kbd>Ctrl</kbd>+<kbd>P</kbd>): recent items first, any item by name, and **>** commands, **@** the focused editor, **#** environments and variables, **?** help; <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>E</kbd> switches environment. `testpion search`, `search_workspace`.
- **Problems**: the status bar counts what is failing (unreadable files, monitors, the latest run with failures and errors told apart, certificates, flaky tests); the bottom panel's **Problems** tab lists it, <kbd>F8</kbd> / <kbd>Shift</kbd>+<kbd>F8</kbd> step through it, Home's **Needs attention** is the same list. `testpion problems`.
- **Links to anything:** every item opens the same way from everywhere (search, Git, History, toasts, results, the Console and Traces, which now link to each other); **Copy link** gives a `testpion://open` link that opens it in the app, `testpion open <ref>` does it from a terminal, and tool results and `--json` output carry a `ref` (`resolve_ref`). Something deleted or renamed says so and offers the nearest thing still there.
- **Recent places** and **Back / Forward** name what you had open; Home's **Pick up where you left off**; <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>T</kbd> reopens the last closed tab; a breadcrumb starts every item view, and **Reveal in sidebar** on every tab; load tests and evaluations open in tabs, and a single click opens a preview tab.
- **Info** beside the **Assistant** in one pinnable right panel: the item's variables and their sources, its file and git state, the runs that included it, Copy as cURL (`item_info`).
- One tab strip and one right-click menu everywhere, one word per action (**Open**, **Open in new tab**, **Open as request**, **Run again**, **Rerun failed**, **Save as test…**, **Delete…**), and <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>1</kbd>…<kbd>9</kbd> follow the rail. **Rerun last run** (<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>R</kbd>); results name their source and open it. The environment is one picker everywhere (top bar, status bar, Collection runner, monitors) and every run shows its environment as a badge.
- Home's **Get started** follows the first loop: send, save, save as test, run, run in CI. Every shortcut is on one docs page: [Keyboard shortcuts](/getting-started/keyboard-shortcuts).

### A terminal in the bottom panel
**Terminal** beside Console and Logs (<kbd>Ctrl</kbd>+<kbd>&#96;</kbd>): Windows PowerShell, PowerShell 7, Command Prompt or Git Bash (macOS and Linux: your login shell) in the workspace folder, with the app's own `testpion` on the `PATH`; up to 8 terminals, links to workspace files open what they name, and **Run in terminal** types a command from Settings ▸ AI agents or an MCP toolset for you. Large output never freezes the window ([Terminal](/getting-started/terminal)).

### Everyday editing
- **Save as test…** wherever a request is named: an editor's breadcrumb ⋯, the Collections menu (a folder or collection becomes one test file), History, the Debugger's rows, the MCP view and the Playground. `testpion test from-request`, `save_test` with a `ref`.
- **Also add to the other environments** when you add a variable (empty, or copying the value), and hovering any field with `{{variables}}` shows where each comes from. `testpion env set … --also-in Staging,Production`, `set_environment_variable` with `alsoIn`.
- After a pull, **every open editor follows its file** (GraphQL, gRPC, connections, MCP servers, monitors) and asks **Keep mine** / **Take the new version** over unsaved edits.
- The HTTP Debugger **saves traffic as requests**: **Save to collection…** (a folder per host or path, addresses as collection variables, secrets never saved); the reverse proxy for one API is now **Capture ▸ Reverse proxy for one API…**; **Edit & Submit** is **Open as request**. `testpion debug --save-collection`, `debugger_save_to_collection`.
- A run's ⋯ has **Run in CI…** and **Copy CLI command** (`testpion ci github --run last`, `ci_config` with `runId`).
- **Git: Pull & push** in one step (collections merged request by request), a background fetch every 5 minutes with the count on the rail, uncommitted work set aside during a pull. `testpion git sync`, `git_sync`.
- Every saved request belongs to a collection: gRPC calls and connections save through the same dialog as REST, and loose ones were moved into collections named after their folders.
- Side panels can be unpinned (Snippets, Examples, the Debugger's dock); <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>I</kbd> inserts a script snippet by name; Developer Tools moved to <kbd>F12</kbd> on Windows and Linux.
- A `{{variable}}` left in a URL's host stops the request before it is sent (*{{baseurl}} has no value*, **Did you mean {{baseUrl}}?**, **Add baseurl to Development**), on every HTTP path. **Add the key** appears on every missing AI key error, also in test results and toasts.
- Text fields grow with their text; JSON inside a text value opens as a tree; JSON Lines, CSV and raw HTTP are coloured, and every read-only code view uses the editors' colours; **Pretty** lays out HTML and XML; JSON filter matches open to show their fields; the window opens maximised; every empty view offers its first step.

### Evaluations as a matrix
**Evaluations ▸ Matrix** shows runs side by side: cases as rows, variants (a run per prompt or model, or a column per model of a run) as columns, each cell the case's score or pass / fail. Against a **baseline** run cells are coloured by regression or improvement with the score change; filter chips (failed, regressed, improved, missing), a dataset tag, search and sorts narrow it, and a cell opens the case with the baseline's answer beside it. The matrix stays in the backend and the window reads the rows on screen (5,000 cases × 10 variants). `testpion eval compare <run> --baseline <run>` exits 1 on regressions beyond a threshold (for CI); `testpion eval matrix`; MCP tools `eval_compare` and `eval_matrix`. A dataset record's `tags` now reach its case's result ([Compare runs as a matrix](/ai-testing/evaluations#compare-runs-as-a-matrix)).

### AGENTS.md from the live workspace
`testpion agents init [--targets agents,claude,cursor]` (and **Settings ▸ AI agents ▸ Write AGENTS.md**, the `agents_init` tool) writes AGENTS.md describing this workspace for coding agents: its folders, collections, environments by name, tests and flows, commands and exit codes, the MCP server, and the secrets and production rules; optionally a CLAUDE.md pointer and a Cursor rule. Only the part between `<!-- testpion:begin -->` and `<!-- testpion:end -->` is replaced (the 0.45 `testpion:start` block is taken over); the report says per file what happened.

### More for agents and MCP
- **Toolsets:** an MCP mock's **Tools** tab designs an agent's tools (schema, canned or scripted answers, Try, Serve, Generate with AI); `testpion mock-mcp --list`, `mock_tools`.
- **Datasets in the sidebar:** a preview tab with column types, edit, run a collection with it, use it in a test; `testpion datasets show`, `list_datasets` / `read_dataset`.
- **Flows as MCP tools:** an `expose:` block makes a test file or suite a tool agents call (**Expose as MCP tool…**, `testpion flows`, `list_flows`); the Flow view draws a test file's steps coloured by the latest run (`testpion flow --json | --dot`, `flow_graph`).

### `tp.*` everywhere
The script API is `tp.*` wherever TestPion shows or writes it: the script editor's completions, hovers and snippets (typing `pm.` offers the same `tp.*` snippets), **Save to variable…**, AI-generated tests, the Script packages dialog (`tp.require('name')`), hints, error messages (`tp.sendRequest …`, `tp.require(…)`), MCP tool descriptions, CLI help, the docs and the example workspace. **Postman and Insomnia imports convert `pm.*` to `tp.*`** (tick **Keep pm.\* in scripts**, or `testpion import --keep-pm`, to keep them); scripts written for Postman (`pm.*`) also run unchanged, a script package can use `tp` too, and exporting to Postman turns `tp.*` back into `pm.*`. Variable flow now also follows `tp.*` (and `aps.*`) variable sets and reads.

### Faster and sturdier
The window shows in about 0.6 s (libraries load on first use), scripts run about five times faster, variable flow over 10,000 requests takes 60 ms instead of 6 s, the explorer draws only the rows on screen, History and Traces open three times faster, and the Debugger keeps the bodies of a long capture under 200 MB. Long sessions release closed tabs' responses and finished runs. A folder that is not a workspace is refused, a broken file is listed with its problem instead of breaking the view, request timeouts are enforced in the engine, variable cycles are reported, and saves are atomic.

### Fixed
- A run recorded while another process wrote the workspace's history (the app and a CLI run, CI jobs side by side) could go missing from the Runs list: the history now waits for the other process instead of falling back to a separate file.
- The Debugger names the program behind a connection while it is open (a browser's requests showed *Idle* or nothing); on macOS, Capture lists Safari (through the system proxy, restored on stop).
- A workspace inside a bigger git repository shows its own history; clicking a commit in the Git history shows its files and diffs.
- An evaluation's JSONL records under **JSON** are no longer flagged as broken; a JSON filter that matches an object or a list opens it.

## 0.45.0 — 2026-10-07

### AI testing, friendlier
A provider whose API key has no value stops **before** anything is sent: *No API key for OpenAI*, why, and where to add it; **Add the key** opens the provider with its key field ready, and the providers list marks the ones that still need one. A provider's errors say what to do by status (a key not accepted, no access to the model, no credit left or rate-limited, an unknown model, a problem on their side). A price set for a model also prices its dated versions (`gpt-4o-mini` covers `gpt-4o-mini-2024-07-18`); **Set a price…** under an unpriced cost opens the price table with the row ready. The `first-token` (`ttft`) check limits the time to the first token.

**RAG checks judged claim by claim.** With a `judge:`, `groundedness` (alias `faithfulness`), `context-precision` and `context-recall` no longer ask the model for one number: the judge splits the answer, the reference or the documents into items and gives each a verdict with its evidence; the score is computed from the verdicts, and the result lists what did not hold first (claims not supported, documents not useful, facts missing). New: `answer-correctness` (the answer's facts against the reference, F1) and `context-entity-recall` (the reference's names, numbers and dates found in the context; no model).

### Results a person reviews
The results of a run (tests and evaluations) open their first failure by themselves; filter chips count **Failed**, **Passed**, **Skipped** and **To review**; each row shows its lowest check score; ↑ ↓ (or J K) move through the results. **👍 / 👎 and a note** on any result record your verdict beside the run (`runs/<id>/reviews.json`): a 👎 on a passing result says the checks missed something, a 👍 on a failing one that a check is too strict. `testpion history review`, and the `run_reviews` / `review_result` tools for agents (an agent's review is marked as such). In the Playground, **Add to dataset** keeps the inputs and the answer (as `expected`) as an evaluation case in a JSONL dataset (`testpion datasets --add`, `add_dataset_row`). The model comparison marks the fastest and the cheapest, says under a picker when a provider still needs a key, and shows a failed model's error once with **Add the key**.

### An integration suite from an API definition or a collection
**Generate tests ▸ Integration flows** (a definition's Preview), **Export ▸ Integration flows** (a collection), `testpion integration-suite <spec | collection>` and the `generate_flows` tool write one flow per resource the API creates: create it, read it back, update it, see it listed, delete it and see it gone, each step depending on the one before, the created id flowing between them, names given a random part so the flow runs again; the login operation first, saving `{{accessToken}}`; plus `tests/<api>-integration.suite.yaml`. The result names the environment variables to set.

### For AI agents
`testpion mcp-server --profile minimal` lists only the tools of the common jobs (for agents that load every listed tool into their context); the new **`search_tools`** finds a tool by what you want to do, and any tool it names can be called. `testpion agent-info` prints, as one JSON object, what an agent needs here: the workspace, the commands and their exit codes, the environment variables, the MCP setup and the docs. `lint-tests` takes paths the way `testpion test` does.

### First steps and empty views
Home shows a **Get started** checklist (send a request, create or import a collection, add an environment, run a test), ticked from what the workspace holds and gone once done. Collections, Traces and History say what they are for and offer the first action when empty.

### HTTP Debugger: choose what to capture
The port box is gone from the header (**Capture ▸ Proxy port…** keeps it). **Capture** asks what to watch — **a browser** (Chrome, Edge, Firefox or Brave through the proxy; only that window), **a terminal** (only what runs in it), **a phone**, or **everything on this computer** (the system proxy, named as such, restored on stop) — and starts the proxy itself; **Start capturing** alone starts it for a program you point at it yourself. Nothing is captured until you choose, and the view says so. The workbench is calmer: the dock's bottom tab strip is gone (the rail switches panels, and can show each tool's name), the HTTPS notice appears only once tunnels show up and the **HTTPS** menu's lock says the state, the filters fit one row with the search box first, the number columns say their unit, the Summary leaves out what it does not know, and the request / response pane is a one-line hint until a row is picked.

### Under the hood
The RAG heuristics tokenize the context once per check (not once per sentence), compiled schemas are cached by object, the mock provider compiles each rule once, a dataset append never reads the file, and the Evaluations, AI Lab, assistant and results views stop re-rendering on every keystroke or streamed token. Dataset helpers, the code-block extractor and the "needs a key" rule live in one place each.

## 0.44.0 — 2026-10-07

### HTTP Debugger
A new view, **Debugger** (under Testing, and a tile on Home): the traffic of other programs through TestPion's own proxy. **Start capturing**, point a program at the address it shows (`HTTP_PROXY=…` in a terminal, `--proxy-server=…` for Chrome, or the system proxy setting), and every request is listed as it happens with the program that sent it, status, type, size and timing; HTTPS appears as a tunnel by host until you decrypt it (below). Filter by host, method, status class, text or bookmarked; click a row for the request and the response whole (headers, bodies, timing); **Open** it as a request tab, **Resend** it, copy it as cURL, bookmark or delete it; **Statistics** by host, type and program with the largest and slowest; export the session as HAR. Secrets in URLs, headers and bodies are redacted before they reach the screen, a file or an agent.

The **Capture** menu points programs at the proxy for you: open Chrome, Edge, Firefox or Brave through it (a profile of their own), open a terminal with `HTTP_PROXY` set, switch the **system proxy** to TestPion and back (restored when you stop and when the app quits), or copy the lines for bash, PowerShell, cmd and curl. The inspectors: Response, Request, Headers, **Raw** (as it went over the wire), **Hex**, **Auth** (a Basic user, a Bearer JWT's claims and expiry, cookie names; never the secret) and Timing; **Ask AI** explains an exchange. **Sessions**: save and reopen captures as HAR files in the workspace's `debugger/` folder (never committed), AutoSave every minute while capturing, import any tool's HAR. Statistics open with requests over time and the status mix. The filter searches bodies with **In bodies**; ↑ ↓ Enter Delete Ctrl+F Ctrl+E work in the grid.

**Rules** change the traffic on the way: **capture only** (only what they match is listed), **filter out** (hidden), **highlight** (a colour by host, URL, program, status, time or size; errors, slow and large stand out from the start), **modify** (headers set or removed, a body replaced, a delay), **reply** (a canned response, the server never sees it), **redirect** (another host or scheme) and **breakpoints** (the request or the response pauses in a dialog for editing, then goes on or is aborted). Globs or regular expressions match; presets add the usual ones (a header, CORS, no cache, slow network, offline, a canned 200, redirect to localhost, a breakpoint) for the selected host, and a row's **Rule** menu adds **Reply with this response from now on**. Rules live in profiles saved in the workspace (`debugger/rules.json`, committed, shared through git); a test box says what the rules would do to a URL; filter presets; **Compare** two exchanges side by side. For agents: `debugger_rules`; for the terminal: `testpion debug --rules debugger/rules.json`.

**HTTPS decryption**: a root certificate made on this computer (fingerprint, trust in one click, remove, export, renew) lets the Debugger read the HTTPS of programs that trust it; hosts can stay encrypted; a program that does not trust it shows as a failed tunnel with the reason. **WebSocket** connections show every frame both ways, **Server-Sent Events** every event, live. **Fiddler .saz** sessions open. A **Convert** panel decodes and encodes URL-encoding, Base64, hex, HTML, timestamps, JWTs and JSON. `testpion debug --decrypt` and `debugger_capture { decrypt: true }` do the same from the terminal and for agents. Agents get `debugger_capture`, `debugger_exchanges`, `debugger_exchange`, `debugger_session`, `debugger_rules` and `debugger_stats`; the terminal gets `testpion debug [-p port] [--lan] [-o session.har] [--rules file] [--decrypt] [--json]`.

**HTTP/2 and gRPC**: programs that speak HTTP/2 are read as HTTP/2 (streams on a **Connections** tab, grouped by connection); **gRPC** calls are captured even without TLS (gRPC clients tunnel plaintext HTTP/2 through a proxy), with their status from the trailers and every message both ways as JSON, decoded with the workspace's `.proto` files or field by field. **A phone or another computer**: the Capture menu shows this computer's addresses with QR codes; the page they open has the proxy settings and, when HTTPS is decrypted, the root certificate to install. `testpion debug -w .` decodes gRPC with the workspace's protos.

**The workbench** (laid out like HTTP Debugger Pro): a **tool rail** (Submitter, Filter, Highlight, Auto-Reply, Modify, Timeline F5, Summary, Structure F6, Performance, Convert, Export/Import); a dense **grid** (#, Offset, Duration, Method, Version, URL, Status, Type, Size, Speed, Application, Domain, IP Address, User, PID on demand) sorted by any column, columns chosen, several rows selected with Ctrl/Shift; **Request Details** and **Response Details** side by side with Header / Content / Raw / JSON tabs; a **dock** of panels: **Filter** (Filter Out and **Capture Only** rules, each with its hits), **Highlight** and the **Highlight Rule** editor (a condition on a column, colours per theme, bold, whole row), **Auto-Reply**, **Modify**, **Timeline** (sending / waiting / receiving, several requests on one axis), **Summary**, **Structure** (domains and paths), **Performance** and **Convert**; a right-click menu that turns a row's program, URL, domain, method or IP into a rule; **Incoming requests** from TestPion's mock servers; All Applications / All Domains / All Types filters, an HTTPS-inspection banner and totals in the footer. Every exchange records the program's process id, the server's address and the send time. A long capture stays quick: the list holds the whole 5,000-exchange session and gets only what changed (a new request is one row, not the list again). A request in **Incoming** opens in the same panes with what the mock answered; saved sessions (HAR) keep the new columns; **Save content** writes a body to a file; the docs have a screenshot of it all.

While the proxy runs, the **status bar** says so wherever you are: the port, how many rules change traffic, and whether the system proxy points at TestPion (in the warning colour when something changes traffic); a click opens the Debugger.

### Kafka
**Kafka** joins WebSocket, Socket.IO, MQTT and SSE in the realtime editor: brokers (`kafka://host:9092`, SASL and TLS), topics to read (new messages or from the beginning, with a consumer group), and **Produce** with a key, a partition and message headers. Each message shows its topic, partition@offset, key and headers. Saved Kafka connections run in collections and test files (`mode: kafka`), `testpion kafka <brokers>` reads and produces from the terminal, and agents use `realtime_exchange`. The example workspace has a Kafka demo (`clinic.events`) and `tests/kafka/clinic-events.yaml`.

### AsyncAPI import
An AsyncAPI 2 or 3 document imports as a collection of **connections**, one per channel: Kafka topics to produce to (with the example message, its key and headers) and to read, MQTT topics to publish to and subscribe to (with their QoS), WebSocket paths and Socket.IO events. Every message of a channel is kept to send again, built from its example or its schema; the servers become an environment.

**Export ▸ AsyncAPI 3.0** (`testpion export -f asyncapi`) goes the other way: a collection's connections become a document, with their saved messages as examples.

A realtime test can check what it received against the document: the `asyncapi` check fails a message that matches none of its channel's messages, and says what is wrong.

### .http files
`.http` / `.rest` files from VS Code's REST Client and the JetBrains HTTP Client import as collections: file variables, request names, chained tokens (`{{login.response.body.$.token}}`) and JetBrains response handlers, which run as written. **Export ▸ .http file** (`testpion export -f http`) writes a collection back for those tools.

### Generate test data
**Generate…** in the Collection Runner makes rows of realistic data from an API operation's request body or a JSON schema (emails, names, cities, prices, dates, enum values, numbers in range), saves them in `datasets/` and runs with them. `testpion generate-data` and `generate_dataset` do the same.

### Data from PostgreSQL and MySQL
A data-driven test file or a collection run can take its rows from **PostgreSQL** or **MySQL / MariaDB**: a `postgres://` or `mysql://` URL, or `env:NAME` for an OS variable that holds it, with a query. The query must be one SELECT and runs in a read-only transaction. In the Collection Runner, **Database…** takes the URL (`{{variables}}` resolve, so the password can stay a secret variable) and lists the tables. `testpion run-collection -d postgres://… --iteration-query "SELECT …"` and the `run_collection` tool take the same.

### Git, continued
- **Compare** a change in the Git view: a request, folder, collection settings or environment side by side with the last commit, part by part.
- **Conflicts side by side:** Compare… on a conflicted file shows base, mine and theirs per part, with **Mine / Theirs** per conflict; every other change from both sides stays. Agents get `git_conflicts` and `git_resolve`; the terminal `testpion git conflicts` and `git resolve --pick`.
- Environments merge variable by variable and library files item by item, like collections.
- Rename the current branch, delete a branch, and **History in git…** for a whole collection or an environment, with **Restore this version**.
- Open request tabs follow the disk after a pull or a branch switch; a tab with unsaved edits asks **Keep mine / Take the new version**.

### API definitions: Preview and Lint
An API definition's **Preview** reads like its docs: operations by tag with their parameters, request body and responses, schemas as short type outlines, and **Open as request**. `testpion openapi-ops` lists them in a terminal; agents use `openapi_outline`.

An API definition has a **Lint** tab: broken `$ref`s, path parameters that are undeclared or not required, duplicate operationIds, undefined security schemes, operations without responses, examples that don't match their schema, missing operationIds or success responses and more, each marked in the editor as you type. A row shows the place; **How to fix (AI)** asks the assistant for the changes. `testpion openapi-lint` checks files, folders or the workspace's `specs/` for CI (exit 1 on errors, `--fail-on warning`), and agents use `openapi_lint`.

AsyncAPI documents are listed under API definitions too, with a Preview of their channels and **Generate tests** (a realtime test per channel).

**Generate tests** on the Preview writes a first suite: a test file per tag with each operation's example (its documented status, the OpenAPI contract, latency) and one invalid request that must get a 4xx. `testpion tests-from-spec` and `generate_tests` do the same.

### Fuzz an API
An API definition's **Fuzz** tab sends each operation its valid example, then requests that break one rule of the schema at a time: a required field left out, a wrong type, a value outside its enum, range, length or format, a body that isn't JSON. It finds **server errors** (a 5xx on bad input), **invalid input accepted** (validation the API is missing) and statuses the document doesn't list; **Explain and fix (AI)** says where to look. **Save as tests** keeps each finding as a regression test that expects a 4xx. `testpion fuzz` does it in CI (exit 1 on server errors, `--save-tests`) and agents use `api_fuzz`. Local and private-network hosts only unless you allow others; never with a production environment; DELETE only when you include it.

### GraphQL subscriptions in tests
A test file or a collection run with a `subscription` subscribes, waits for the first event (or `events:` of them, at most `wait:` ms) and checks it like a query's response: `$.data…` for the first event, `$.events` and `$.count` for all. A subscription that gets no event fails with the reason.

### Secrets from 1Password, Vault, AWS, Azure and Google Cloud
An environment variable can hold a reference instead of a secret: `op://Clinic/API/credential`, `vault://secret/clinic#apiKey`, `aws-sm://prod/clinic#apiKey`, `azure-kv://clinic-kv/api-key` or `gcp-sm://my-project/api-key`. TestPion reads it with the manager's own command-line tool, signed in as you, when a request needs it; the reference is safe to commit and the value is never written anywhere. The first time, the app shows the exact commands and asks before running them. `testpion secrets <environment>` checks the references in CI.

### Docs
A new page, **What's new: how to use it**, walks through each of these step by step.

### The CLI on npm
`npx testpion` and `npm install -g testpion`: one package with the engine bundled in, published with each release.

### Big collections
- **Find and replace** across a collection's requests (URLs, params, headers, bodies, auth, scripts, names): every change listed before it is saved, Undo after. `testpion replace`, `replace_in_collection`.
- **Move collection variables to environments**: a collection variable wins over every environment, so base URLs kept in an imported collection can't differ per environment. Move them, then set each environment's value. Offered right where you see it, in a variable's **Where it's set**. `testpion vars move`.
- **Tidy up**: duplicate requests, hosts typed into URLs, the same Authorization header on many requests (made the collection's auth), empty folders and unused variables, with the fixes to tick and Undo; a host goes straight to Replace. `testpion tidy`, `collection_tidy`.
- **Only GET** in the Collection Runner for a smoke run that changes nothing, and a filter for long request lists; `run-collection --method GET`.
- The collection header's occasional tools are one **Tools** menu (Find and replace, Tidy up, Move variables, Security review); Export lists `.http` and AsyncAPI.
- The collection **Overview** lists the requests that were sent with their health; the rest are chips (*Not sent yet*, *Without checks*) instead of a label repeated on every row.

### The editors know what they edit
- **Test files (YAML):** keys complete with a line of help, for the test's type (an http test offers `url`, `headers`, `auth`; a GraphQL one `query`, `variables`), the checks' keys with every check type, and `dependsOn` with the ids in the file; hovering a key explains it; mistakes get a marker a moment after you type: an unknown `type`, an unknown check type, a key the runner does not read (with the key you probably meant), a `dependsOn` nobody defines. The same checks run as **`testpion lint-tests`** (exit 1 on errors, `--json`) and the **`lint_tests`** tool for agents.
- **JSON bodies:** completed and checked against the API definition the request belongs to (`specs/`): the fields, which are required, wrong types, unknown fields; a line above the body says which operation the schema comes from.
- **Scripts:** `console`, the timers and the old Postman globals are declared (no "unknown" squiggle); `{{braces}}` in a script are never flagged as missing variables (a visualizer template uses them); the Ctrl+Space snippets insert `tp.*`.
- A body typed as Text that is really JSON or XML offers the right editor.

### Secret guard you can act on
Before a commit, the secrets a commit would publish are a list to act on, grouped by where they are: each one **opens** where it is, **Fix** moves the typed value to a secret variable of the active environment (its value in the OS secret store) and leaves a `{{reference}}` in the request, **Fix all** does every one, and a request can be removed from there.

### Polish from your screenshots
- Icons on every button, link and menu row an icon fits, the same picture for the same action in every view (Save, Delete, Run, Import, Edit, Commit, Compare …).
- The collection explorer's type labels (GET, POST, MCP, gRPC …) are one pill of one width with the same small gap before the name; DELETE and OPTIONS read DEL and OPT.
- Home has tiles for **Debug HTTP traffic** and **Load test an API**.
- Every dialog button has an icon (Create +, Cancel ×, Delete, Save, Open, Run …) and a dialog shows what it is about (New environment: a key); the native update prompt is the app's own window.
- The environment picker is the app's own menu with a colour dot on the left of every environment (red ring for production), *No environment* and *Manage environments…*.
- With more tabs than fit, ‹ › buttons scroll the strip, and the leftmost tab is always whole (it looked hidden behind the sidebar); the wheel scrolls it sideways.
- The variable popover's buttons wrap instead of pushing Save outside the panel.
- Test files read `checks:` as well as `assertions:` (a file written with `checks:` used to run with no checks).
- A variable's popover has **Where it's set** (it was *All*): the value the request uses and why, scope by scope.
- A collection's name in its settings is text, renamed in place with a double-click, like a request's.
- A `{{variable}}` defined nowhere says so: **All** opens the variables overview on it with **Add to** the active environment. New WebSocket tabs start with an empty URL instead of `{{wsUrl}}`.
- AI Lab opens on **Providers** (nothing else works without one).
- `tp.*` everywhere TestPion speaks for itself; `pm.*` stays for Postman compatibility.

### Under the hood
- Room under the code-size limits: the history MCP tools, the backend's call parameters, the `testpion history` commands, the tree's data operations and the MCP view's panels are modules of their own (behaviour unchanged). `npm run screenshots` works again.
- **Kafka**: adding or removing a topic while connected no longer reads the other topics again (their messages came twice); a topic added again reads its history (from the beginning) or only what comes next; and **new messages** no longer skips one produced right after you subscribe.
- **The app no longer freezes behind an error box**: an exception nobody caught in the main process (the HTTP Debugger's WebSocket self-test wrote after closing) showed a native error box that stopped the backend, the proxy and the window until it was closed. The self-test is fixed, and such an exception is now logged and the app goes on.
- The Debugger's grid gets a program found after its request was listed; Capture only / Filter out on a program wait briefly for it; rule patterns are checked when saved and tested on a capped text; the arrow keys follow the grid's sort; a save is never undone by an older list; the collection variables pane keeps unsaved edits.
- **Faster with big workspaces**: opening a request no longer re-renders the whole explorer (at 3,000 requests: 3,000 rows rendered per open → 2), a save reads back only the saved collection (`col.get`), and the views that counted or listed collections share one list instead of each reading every collection on every change (the collection variables pane no longer loses unsaved edits when something else is saved).
- The Debugger's header shows the proxy address once with Copy; an empty Port box means 8899. The collection **Tools** menu's dialogs (Find and replace, Tidy up, Move variables, Security review) open again.
- `@testpion/shared`: one copy of the code the window and the engine both need (JWT decoding, formatting, URL and query handling, CSV, templates); the window's hand-copied engine types are now the engine's own.

## 0.43.0 — 2026-10-02

### Faster with big workspaces
Measured with a 2,817-request Postman import and a 500-request collection with every folder open:
- **Opening a request:** 252 → 45 ms. **Switching tabs:** 103 → 33 ms. **Typing in the explorer's filter:** 57 → 17 ms per key (worst case 169 → 23 ms). Every row of the tree carried a whole menu; now a menu exists only while it is open, and a tab switch re-renders two rows instead of all of them.
- Hidden GraphQL, gRPC, WebSocket and MCP tabs keep their state and connections but no live code editor, so many open tabs no longer slow every keystroke.
- The response header fits any width: values never break mid-number, and the actions fold into a **⋯** menu when the panel is narrow.

### What a shared workspace may do
Workspaces now travel through git, imports and teammates, so two things that reach outside the app ask first:
- A **stdio MCP server is a program** the workspace starts on your computer. The first **Connect** shows the exact command line: **Run once**, or **Always for this workspace** (remembered per computer, never committed). Mock and HTTP servers never ask.
- `{{$env.NAME}}` reads only the OS environment variables you list in **Settings ▸ Privacy** (none by default): a request that reads another one says so, with a link to the setting. The CLI reads all of them, as CI expects.

### Agents
- New MCP tools: `update_request`, `move_request`, `delete_request`, `create_collection`, `create_folder`, `set_collection_variable` (secrets typed in become `{{variables}}`; secret-looking variable names are refused), and `list_mcp_servers`, `mcp_server_tools`, `mcp_call_tool` to test the workspace's own MCP servers.
- `testpion mcp --server <name> -w . [--call <tool> --args '{…}'] [--json]`: a saved server from the terminal and CI.

### Integration testing in CI/CD
- `testpion ci … --start "<command>" --wait-for <health URL>`: the generated GitHub Actions, GitLab, Azure and Jenkins pipelines start the system under test and wait for it before the tests; `testpion wait-for <url>` for any pipeline.
- The repository is a reusable **GitHub Action** (`uses: nasimuddin-dev/testpion@v0.43.0`): workspace, suite / collection / tests, environment, start, wait-for; reports as an artifact.
- Example: `tests/rest/patient-lifecycle.yaml` (create, read, list, wrong token, delete, gone, delete again) and the **Integration** suite; a new guide, *Test Runner ▸ Integration testing*.

### Fixes
- Errors from the backend lost their kind, suggestions and details on the way to the desktop window; they arrive whole now.
- Git: branch names, revisions and remote URLs from the app, the CLI and agents are validated before they reach git.

### Under the hood
- The code base's boundaries (engine, CLI, backend, renderer) and file-size ceilings are kept by a test; MCP tools live in modules by subject; a CPU-profiling plan for the UI (`npm run e2e -- --only _profile` after a `TESTPION_PROFILE=1` build).

## 0.42.1 — 2026-10-02

- **No more false "changed outside TestPion" messages:** opening a file (a test file, for example) showed that message on Windows, because Windows reports a file being read as a change. The app now compares the files' content, so only a real change from outside (a `git pull`, another editor) is reported; a rewrite with the same content is not.
- `testpion git resolve <file> --ours|--theirs` and the Git view's **Keep mine** / **Take theirs** keep every other change from both sides of a collection (in 0.42.0 already; now in the CLI reference too).

## 0.42.0 — 2026-10-02

### Git
Keep a workspace in a git repository and work with your team on it, from the app, the CLI or an AI agent. See **Keep your workspace in git** in the docs.

- **Git view** (the rail, or the status bar): what changed **by meaning** (*Payments ▸ Create invoice: URL, headers (0 → 1)*, *environment Staging: added baseUrl*), the line diff per file, stage, discard, **commit**, history, **branches**, **fetch / pull / push**.
- **Initialize repository**, **Connect to a remote…**, and **Clone** in the workspace switcher (a workspace in a sub-folder of the repository is found). Sign-in is your git's: SSH keys or the credential manager.
- **Write message:** the AI assistant writes the commit message from the changes (never from secret values).
- **Secret guard:** a commit with a token, password or key typed into the workspace is stopped with the list of where; `testpion git check` and a pre-commit hook (`testpion git hook install`) do the same for plain git.
- **No conflicts for different requests:** collection files merge request by request (a git merge driver, set up for you; it works for `git pull` in a terminal too). The same request changed on both sides: **Keep mine** / **Take theirs** decides only those requests; every other change from both sides stays (`testpion git resolve` in a terminal). Tested against a real GitHub repository.
- **History in git…** on a request: the commits that changed it, and **Restore this version**.
- **Status bar** shows the branch, commits to push / pull and changed files; changed requests carry **M / A / D** marks in the explorer.
- **Pull request** button: opens GitHub, GitLab, Bitbucket or Azure DevOps with the branch, and the changes as the description.
- **Git-friendly files:** collection files no longer hold a save counter and time, keys keep a fixed order, and new workspaces get a `.gitignore` (results, traces, the local database stay out) and `.gitattributes`. **Make ready for git** in the workspace menu does it for an existing one.
- **Changes from outside** (a `git pull` in a terminal, a branch switch, another editor) show up in the app by themselves, with a message.
- **CLI:** `testpion git setup|status|changes|diff|commit|log|branch|switch|pull|push` (all with `--json`) and `testpion diff <from> [to] --markdown` for a pull-request comment in CI; recipes for GitHub Actions and GitLab CI in the docs.
- **MCP tools for agents:** `git_status`, `git_diff`, `git_log`, `git_propose_commit` (stages and proposes a message; a person commits it in the Git view).

### Fixes
- MCP server settings: a value typed before its name no longer vanishes; `{{` suggestions there say where the variables come from, and Environments ▸ Collection variables gets **Copy to environment**.
- Opening a favorite (or a request from a tab) no longer unfolds and scrolls the tree.
- **Collapse all** on a folder now collapses it.

### Quality
- The UI regression suite (31 plans) covers git end to end against a local remote: initialize, the secret guard, commit, push, a change by meaning with its marks, a teammate's change pulled in, and a request's history.

## 0.41.2 — 2026-10-02

- **Favorites show:** a starred request gets a star in the tree and appears in a **Favorites** section at the top of the explorer, from where it opens (Add to favorites saved it, but nothing showed it).
- **Expand all / Collapse all** in a collection's and a folder's menu.
- **Tabs:** the active tab is always fully shown (after Open in tab it could be left half hidden at the left edge).

## 0.41.1 — 2026-10-02

- **Collection variables in the Environments view:** a new tab lists every collection's variables (an imported Postman collection keeps its variables there) and edits them, next to Environments, Workspace and Global variables.
- **Workspace and Global variables** say what they are for, and when empty point to the collection variables.

## 0.41.0 — 2026-10-02

### Variables
- **Double-click any `{{variable}}`** (the URL bar, params, headers, auth fields, the body and other code editors, test files) to see its value and where it comes from, edit it in the active environment, or copy it. One popover for the whole app.
- **See every variable at once:** the eye button next to the environment selector lists everything the request on screen can use: its collection's variables, the active environment's, the workspace's and the globals, in the order they win, with overridden ones marked and a filter for large collections.
- A collection variable's popover now leads to the collection's variables (it went to Environments, which don't list them); **All** opens the full list.

### Fixes
- **Close all tabs** from a WebSocket tab's menu left the WebSocket tab open. The cause: a click inside any menu also reached the tab or row behind it (so choosing an item could also open the row, and Enter / Delete in a menu reached the row's keys). Fixed for every menu.
- Closing several tabs moves once, to a tab that is still open; a just-closed tab can no longer come back.
- AI assistant: New conversation during an answer no longer adds a stray "(stopped)", and on a task it runs the task again.
- Tests view: deleting a folder with several open files no longer leaves a deleted file on screen.
- **Insomnia imports:** pre-request and after-response scripts now run (Insomnia's `insomnia.*` API becomes `pm.*`); they used to come over as comments.

### Quality
- The UI regression suite (23 plans) now imports sample Postman, Insomnia and Bruno collections through the Import dialog and runs them, pre-request and post-response scripts included.

## 0.40.0 — 2026-10-01

### AI assistant
- **A conversation.** Follow-up questions remember what was asked and answered; **New conversation** starts over.
- **It knows what you're looking at.** A question asked with a request open (HTTP, GraphQL, gRPC, WebSocket/MQTT or an MCP server) carries it and its latest result, shown above the field and removable. Secrets are hidden before anything is sent.
- **Ctrl/⌘+J** opens it (press again, or Esc, to close). Before you type, it suggests questions that fit the screen, such as *Why did this request fail?*
- **Answers stream in**, **Stop** ends one early, and they're formatted with a **Copy** button on each code block.
- **Apply an answer where you asked for it:** Add to the checks (suggested assertions), Use this query (GraphQL), Use these arguments (MCP), Save as a test file (coverage gaps).

### Examples for every protocol
- New **Public REST APIs (playground)** collection: logins that return tokens, whole create-read-update-delete flows, API keys, status codes, slow responses, images and open data (DummyJSON, Restful-Booker, Postman Echo, ReqRes, Fake Store, Open-Meteo, PokéAPI, …).
- More GraphQL (Star Wars, GraphQLZero with mutations, AniList, Pokémon), SOAP (calculator, country info), gRPC over TLS (every field type, metadata, errors, streaming), MQTT brokers (HiveMQ, EMQX), SSE streams, and MCP servers (Microsoft Learn, Context7, Cloudflare and Astro docs, GitMCP, Hugging Face, the Everything reference server).
- **Your Examples workspace gets them too:** at start the app adds what's new and tells you once. It never changes, overwrites or brings back anything in your copy.

### Uniform menus
- Collection, folder and request menus share one grouping: create · run · configure · copy · organize · delete.
- MCP servers and API definitions have a kind badge in the explorer (MCP, green when connected; API), like every request.
- **Test files open in their own tabs**, like requests (each keeps its own edits).
- Test files show what they test in the same badge (HTTP, GQL, gRPC, WS, MCP, AI, SUITE …).
- Collections you folded stay folded: closing or switching tabs no longer expands them again (opening something from search or history still shows where it is).
- Home counts a collection's saved gRPC calls and connections.

### Quality
- An end-to-end UI regression suite (19 plans in the real app) runs before every release and against the installed app after it.

## 0.39.2 — 2026-10-01

- **Windows taskbar**: the installed app shows the TestPion icon again (it could show Electron's after TestPion had been run from source on the same computer).

## 0.39.1 — 2026-10-01

- **Rename in place**: after Rename in a menu, the name field keeps the keyboard (a menu closing late could take the focus, so typing went elsewhere).

## 0.39.0 — 2026-10-01

Highlights: rename in place everywhere, a response layout for every editor, a much faster filter on big workspaces, and keyboard navigation in every list.

- **Rename in place**: F2 (or Rename in a menu, or a double-click on a tab) turns a name into a text field; Enter or clicking away saves, Esc cancels, a blank name is refused. Collections, folders, requests, gRPC calls, connections, MCP servers, environments (the active one stays active), tabs (a saved item is renamed where it is saved), monitors, load tests, saved prompts, evaluations and saved examples. Test files keep their path dialog, which F2 now opens.
- **Response layout**: Auto puts the response beside the request when there is room, the same in the HTTP, GraphQL, gRPC and MCP editors (they used to differ); or choose Side by side / Response below with the button at the right of the tabs, in Settings ▸ Appearance or the command palette. Each layout keeps its own size, and switching keeps what you typed.
- **Faster filter**: on a 5,000-request workspace each keystroke in the explorer's filter went from up to a second of frozen window to 30–50 ms; at most 300 matching rows are drawn, with Show more matches for the rest.
- **Tabs that don't fit** stay reachable: » lists them with how many are hidden, and the chosen one scrolls into view.
- **Keyboard**: ↑ ↓, Home / End, → and ← work in every tree and list (Monitors, Load, AI Lab, Evaluations, Tests, Environments, the explorer).
- **One button per row**: the + is merged into ⋯, whose menu starts with what + did; collection rows show it on hover, focus or right-click like every other row.
- **Tab names**: new tabs are New HTTP / GraphQL / gRPC / WebSocket / Socket.IO / MQTT request or New MCP server (a WebSocket tab showed its URL); gRPC and WebSocket tabs remember their saved item across restarts.
- **Feedback by email**: Send feedback has an Email button (to the maintainer) besides GitHub, Copy and Save.

## 0.38.0 — 2026-10-01

Highlights: send feedback and report problems from the app, and steadier tabs.

- **Send feedback or report a problem**: Help ▸ Send Feedback, the **Feedback** button in the status bar, or the command palette. Choose Problem, Idea, Design or Question; include the versions and platform and the app's recent errors only if you want (home folders and secret-looking values are masked; requests, responses, collections and environments are never included). You see the whole report before anything leaves your computer: **Open on GitHub** opens a pre-filled issue for you to post, or **Copy** / **Save as file**.
- **Problems are captured**: unexpected errors of the window go to the app log (status bar ▸ Logs), and a view that stops with an error offers **Report this problem** with the error filled in. `testpion feedback` builds the same report from a terminal or an agent.
- **Tabs**: closing a view's last tab moves to the nearest open tab only right after the close; this used to fire while a tab was opening too, which could leave a blank editor without New request, or select the wrong tab. A view whose selected tab is gone selects its first tab.
- **No open requests** is identical in every view (New request and Describe with AI); folders of saved gRPC calls and connections look like every other folder.

## 0.37.0 — 2026-10-01

Highlights: AI agents can use TestPion with nothing but the app installed, and get much more from it.

- **The app is an MCP server**: `TestPion --mcp-server -w <workspace>` serves a workspace to AI agents over stdio, with the secrets saved in the app and no window (`--read-only`, `--allow-production` as for the CLI). The app can stay open at the same time.
- **Settings ▸ AI agents (MCP)**: copy-ready setup for Claude Code, Claude Desktop, Cursor / Windsurf, VS Code (Copilot) and Codex, filled in for the open workspace, with read-only and production switches. **Test connection** starts the server the way your agent will and shows what it offers. Also in the command palette (*Connect an AI agent*).
- **AGENTS.md**: **Write AGENTS.md** (or `testpion agents-md`) adds a TestPion section to the workspace's AGENTS.md, which coding agents read first: how to use the workspace over MCP and the CLI, the check types and the test file format. Your own text stays; no paths of your machine are written.
- **MCP server**: every tool has a title and behaviour hints (read-only, destructive, idempotent, reaches the network), so agents can run the read-only ones without asking; results come as structured content too. New **resources** (a guide, the workspace, what needs attention, each collection's docs, a saved request) and **prompts** (`investigate_failures`, `write_tests`, `debug_request`, `api_health_report`, `import_and_test`).
- **Agents can write tests**: `testpion_guide` (check types and the test file format), `set_request_checks` (checks on a saved request; unknown types are refused) and `write_test_file` (checked before it is saved; never overwrites without `overwrite: true`).
- **No open requests** shows in every request view when its tabs are closed (it was blank for GraphQL, gRPC, WebSocket, MCP and API definitions), with the view's own New first (e.g. **Add MCP server**); closing the last tab of one editor while others are open shows the nearest tab.
- Bigger icons on the left rail.

## 0.36.0 — 2026-10-01

Highlights: the new TestPion logo, one look for every sidebar and menu, a JWT inspector, and workspace Export in the switcher.

- **New logo**: the TP test-tube mark is the app icon (installer, Start menu and desktop shortcuts, taskbar, every size), the window icon and sits beside the wordmark in the top bar; the website logo and favicons use it too.
- **The top bar is the title bar** (Windows, Linux): the logo and wordmark sit where the grey system title was, the window buttons are drawn over the bar's right end in the theme's colours, and File / Edit / View / Window / Help are behind the **☰** button. The window fits the screen and opens maximised on smaller ones (a laptop at 125 %).
- **One look everywhere**: every sidebar list (Collections, MCP servers, API definitions, Tests, Environments, Monitors, Load tests, saved prompts, evaluations, gRPC, WebSocket, MCP) has the same header (title, count, **+** and **⋯**), the same folder rows, the same row buttons and a right-click menu on every row. Detail pages (a monitor, a load test, a provider, an environment) have one header style: the main actions, the rest under **⋯**.
- **Folders for MCP servers and API definitions** in the explorer: **⋯ ▸ New folder**, **Move to folder** on a server or definition, rename or delete a folder (its items stay).
- **New HTTP request** is the name everywhere (menus, buttons, the empty collection); an empty collection offers it as a button, and every collection row has a **+** for it.
- **Tests**: the file tree has a menu on every row (Open, Run, Rename, Duplicate, Delete; Run or delete a folder); **+** offers every kind of test (*New HTTP test* …).
- **Environments**: Make active, Duplicate and Delete from a row's menu; AI Lab providers: Duplicate and Remove (saved at once) from the list.
- **JWT**: a **JWT** tab on responses that hold a token (claims, issued, expires in …), a `jwt` check (expiry margin, claims), `testpion jwt <token>` and the `decode_jwt` MCP tool. The demo token endpoint returns an `id_token`.
- **Workspace switcher**: **Export** next to **Import** (native save dialog; cancelling does nothing; the message says where it was saved), and **Import** uses the native file dialog. Importing a workspace export keeps exactly its environments and names a repeated import *… (imported) 2*.
- Sidebar panes show their names when there is room; Monitors no longer says *paused* twice; the monitor page uses the full width.

## 0.35.0 — 2026-10-01

Highlights: request health that follows your checks, certificate reminders, traces you can filter.

- **Request health** now follows each request's own checks: a request that expects a 404 and gets one is fine; without checks, the status decides as before. The Collections explorer shows how many requests are failing next to each collection.
- **Certificates**: when the app starts it reminds you, once a day, of recorded certificates that expire within 7 days.
- **Monitors**: the list shows each monitor's uptime over 7 days; a run that failed for its certificate is labelled *Attention* (not *Too slow*) in the app, the CLI and alerts, and Home no longer shows "0 failed" for it. **Run now** on a failing monitor in *Needs attention*.
- **Needs attention**: **Copy** puts the list on the clipboard as Markdown; `testpion attention --markdown` prints it for CI.
- **Traces**: an **Errors** filter; the timing phases of a request are coloured in the waterfall (connection set-up lighter, download green).

## 0.34.0 — 2026-10-01

Highlights: latest results in test files, collection health on Home, WebSocket timing.

- **Test files**: the preview shows each test's latest result and when it ran; click it to open that run.
- **Home**: the Collections card shows how many requests are failing now in each collection (a green dot when every sent request passes); **Check now** on a certificate connects and reads it again; **What first?** asks the AI assistant to triage what needs attention.
- **WebSocket**: the *Connected* message says how long the connection took: DNS, TCP, TLS and the upgrade.
- **Docs**: latest results, test history and scores by run.

## 0.33.0 — 2026-10-01

Highlights: what needs attention, timing everywhere, AI help for monitors.

- **Needs attention** on Home: failing monitors, certificates that expire within 30 days, the latest failed run, saved requests whose latest response failed and flaky tests, most severe first (click one to open it). Also first in the workspace report, `testpion attention` (exit 1 on a high-severity item) and the `what_needs_attention` MCP tool, which the MCP server now suggests as a first call.
- **Timing**: History shows where an entry's time went (DNS, TCP, TLS, server, download); the collection Overview adds it up for the collection (also the `collection_timing` MCP tool); load history keeps the server p95 and the share of new connections per run.
- **Collection Overview**: each request's latest results as a strip in Request health.
- **Monitors**: **Explain with AI** when a monitor is failing, from its results, reasons and per-request numbers.
- **Docs**: the home page has monitors and certificates, charts and AI agents.
- **Performance**: the flaky-test scan is reused until a new run is added.

## 0.32.0 — 2026-10-01

Highlights: flaky tests across the workspace, scores by run, a variables matrix, per-request monitor numbers.

- **Flaky tests**: the Tests overview lists tests whose result keeps changing across the latest 30 runs (or that pass only after retries), each with its latest results; `testpion history flaky` (exit 1 when there are any) and the `flaky_tests` MCP tool.
- **Evaluations**: **Scores by run**, one chart per evaluator with its mean score in each run; `testpion history scores` and the `score_trend` MCP tool. The runs list now updates when a run finishes (it kept showing 0 of 0 before).
- **Environments**: a **Matrix** of every variable across every environment (set, empty, missing or off, secrets marked, never values); `testpion env matrix` and the `environment_matrix` MCP tool.
- **Monitors**: **Requests** shows each request over the latest runs, slowest first, with p95 and failures; `testpion monitor requests` and the `monitor_requests` MCP tool.
- **Tests and Evaluations**: **Overview of all runs** returns from a run to the overview.
- **README**: the new timing, certificate, usage and history features.

## 0.31.0 — 2026-10-01

Highlights: usage of MCP tools and AI models, timing in traces, direct certificate checks.

- **MCP**: a **Usage** tab per server: calls and failures per tool as bars, with median and p95 time and when each was last used. Also `testpion history mcp-tools` and the `mcp_tool_usage` MCP tool.
- **AI Lab**: a **Usage** tab: prompts run, input and output tokens, estimated cost, tokens per model, median time and time to first token. Also `testpion history llm` and the `llm_usage` MCP tool.
- **Traces**: DNS lookup, TCP connect, TLS handshake, waiting and download are child spans of each HTTP and GraphQL request, in the Trace tab and in OpenTelemetry exports.
- **Certificates**: `testpion certificates --check host …` and the `check_certificate` MCP tool connect to a host and report days left, whether it is trusted here (and why not) and the TLS protocol.
- **History**: a bar of the outcomes of the entries shown (2xx, 3xx, 4xx, 5xx, errors).
- **Command palette**: AI usage and MCP tool usage.
- **Docs**: screenshots of the response timeline, MCP usage and AI usage; the AI Lab screenshot shows a run again.

## 0.30.0 — 2026-10-01

Highlights: certificates across the workspace, test history, server time in load tests.

- **Certificates**: every HTTPS response records its host's certificate. Home lists those that expire first; `testpion certificates --warn 21` prints them (exit 1 when one expires within 21 days); agents use `list_certificates`. The security review flags hosts whose certificate expires within 30 days.
- **Monitors**: a **Certificate warning** (or `--min-cert-days`) fails a run when a host it calls has fewer days left, and the monitor shows the days left.
- **Test history**: a result's **History** tab shows the same test in the latest runs (pass / fail, time per run, failed checks), flagged *flaky?* when the result keeps flipping. Also `testpion history test "<name>"` and the `test_history` MCP tool.
- **Load tests**: server time (time to first byte, p50 / p95), and connections opened vs reused with the average set-up time, in the app and `testpion load`.
- **AI assistant**: **Explain with AI** in the Timeline (where the time went) and in a test's History (flaky or broken, and why).
- **HAR export**: real DNS, connect, SSL, wait and receive timings.

## 0.29.0 — 2026-10-01

Highlights: where request time goes (DNS, TCP, TLS, server, download), certificate expiry checks, uptime by day.

- **Request timing**: the Timeline is a waterfall of DNS lookup, TCP connect and TLS handshake (on a new connection), waiting for the first byte and download, with the server's address, TLS version and cipher, or *Reused connection*. `testpion send <url> -i` prints the phases; `--json` and the `send_request` MCP tool return them as `timing`.
- **Certificates**: the Timeline shows the server's certificate (subject, issuer, valid until, days left), and the new **Certificate valid for (days)** check (`type: certificate`, `min: 14`) fails before it expires: give it to a monitored request to be alerted in time.
- **Run charts**: *Where the time went* adds up the phases of a run's HTTP and GraphQL requests, with new and reused connections; also in the HTML report and the `run_breakdown` MCP tool.
- **Monitors**: *Uptime by day* over 30 days, like a status page (hover a day for its runs and slowest p95); `testpion monitor uptime` and the `monitor_uptime` MCP tool; the workspace report shows each monitor's 30 days too.
- **Collection runner**: when no run is open, the pass rate and duration of earlier runs of the collection (click one to open it).

## 0.28.0 — 2026-10-01

Highlights: compare two history entries, response p95 for monitors, `testpion doctor`.

- **History**: Ctrl/Cmd+click a second entry to compare the two responses side by side.
- **Monitors**: a *Response p95* chart with the limit drawn on it, and the editor shows the p95 of recent runs next to the response time limit.
- **Evaluations**: an overview of earlier runs (pass rate and duration, click one to open it) and pass / fail bars in the runs list.
- **Search**: monitors, saved load tests and saved evaluations, opened in their views.
- **Diagnostics**: `testpion doctor` checks Node.js, SQLite, the app folder, secrets, proxy and certificates and the workspace files (`--json`, exit 1 on an error); **Settings ▸ About ▸ Copy diagnostics** copies versions and storage backends for a bug report with your home folder masked.
- **Docs**: screenshots of the Home activity dashboard and a run's Charts tab.

## 0.27.0 — 2026-10-01

Highlights: storage clean-up, flaky tests, unused variables.

- **Settings ▸ Storage**: how much the open workspace keeps besides its definitions (runs, traces, response bodies, history, the index) with a bar per part, and clean-up: delete runs older than N days, clear the history. Also `testpion storage --delete-runs-older-than 30`.
- **Flaky tests**: tests that passed only after a retry are listed in a run's Charts tab and in the HTML report.
- **Unused variables**: under an environment's variables, the ones nothing in the workspace reads; `testpion vars unused` and the `unused_variables` MCP tool.
- **Collection Overview**: a strip of the collection's recent runs with the last result and a link to it.
- **Load history**: click a run to compare the others with it (change in requests per second and p95).
- **Mock server**: hits per route and a summary of requests served from examples, forwarded or unmatched.
- **For agents and scripts**: the `run_breakdown` MCP tool (a run's latency ranges, slowest and flaky tests, failing checks, scores) and `testpion load-history`.
- **Accessibility**: every field of the key / value tables (variables, headers, parameters) has a name for screen readers; the UI test plan now checks all main views for unnamed controls.
- **Fixes**: the workspace report and `load-history` show local times.

## 0.26.0 — 2026-10-01

Highlights: snapshot checks, variable flow, a shareable workspace report.

- **Snapshot checks**: keep a copy of a response and check later responses against it: by *shape* (the same fields and types, values may change) or by *values*, ignoring paths such as `$.id` or `$..updatedAt`. **Snapshot** above a JSON response adds one, the response tree's menu adds one for any object or array, and **Update snapshot** next to a failed check takes the new response when the API changed on purpose. In test files: `type: snapshot`.
- **Variable flow** (collection Overview): which request or script sets each variable and which requests use it, in run order, flagging *used before it is set*, *never set* and *set, never used*. Also `testpion variable-flow` (exits 1 on problems) and the `variable_flow` MCP tool.
- **Workspace report**: **Share report** on Home (or `testpion workspace-report`) saves one HTML file with requests and tests per day, each collection's health, the monitors and the latest runs; names, counts and timings only.
- **History**: a *Failed* filter (also `testpion history list --failed`), and the `recent_failures` MCP tool for agents. GraphQL requests now count in collection health.
- **Streams**: WebSocket, Socket.IO and MQTT logs show messages and bytes in each direction with a messages-per-second sparkline and a direction filter; gRPC streams and Server-Sent Events show when their messages arrived.
- **Fixes**: the status bar says "MCP connected" (it counts MCP servers).

## 0.25.0 — 2026-10-01

Highlights: compare any two runs, response-time limits for monitors, workspace datasets everywhere.

- **Compare runs**: the Baselines dialog of a finished run can compare it with an earlier run (not only a saved baseline): new failures, fixed tests, slower tests and the change of pass rate, latency, tokens and scores. AI agents use the new `compare_runs` MCP tool.
- **Monitor response-time limit**: a monitor can fail a run whose p95 response time is over a limit, even when every check passes; it shows *Too slow* with the reason and alerts like any failure (`testpion monitor add … --max-p95 800`).
- **Workspace datasets**: Evaluations load a file from the workspace's `datasets/` folder (next to *Load file…*); `testpion datasets` and the `list_datasets` MCP tool list them (SQLite databases with their tables). `testpion load` runs in a workspace join its load history.
- **Charts**: keyboard access (Tab to a chart, arrows to move, Enter to open); the charts now share one set of components (lines, columns, bars, tiles).
- **Tests**: filter the runs list by name or environment, or show only failed runs.
- **Fixes**: CSV fields with line breaks are one record again (engine, preview and counts); evaluation runs no longer leave `inline-*` copies in `datasets/`; transport errors and non-OK gRPC codes show as red badges everywhere.

## 0.24.0 — 2026-10-01

Highlights: Amazon Bedrock, a Table and Chart view for JSON responses, load test history and more charts.

- **Amazon Bedrock provider**: every Bedrock model through the Converse API (system prompt, parameters, tool use, usage), signed with AWS Signature V4 (`accessKeyId:secretAccessKey[:sessionToken]`) or a Bedrock API key; a region field; model listing; Titan and Cohere embeddings.
- **Table view** for JSON responses that are, or hold, a list of objects (up to three levels deep, GraphQL too): sortable columns, a row filter, **Copy CSV**, a **Chart** (a bar per row for a numeric column) and **Save as dataset**, which writes `datasets/<name>.csv` in the workspace.
- **Workspace datasets in the Collection Runner**: files in `datasets/` are listed next to *Select file*, so data-driven runs work without a native file picker (browser and cloud too).
- **Load test history**: every finished load test is kept (`runs/load/history.jsonl`); *Earlier load tests* shows p95 and throughput trends and the runs with error rate and pass rules, per saved load test. AI agents read it with the new `load_history` MCP tool, and `load_test` runs are recorded too.
- **Evaluation scores**: run Charts and the HTML report show how each evaluator's scores spread from 0 to 1, with the mean.
- **API coverage by tag**: how many operations of each OpenAPI tag were called, least covered first.
- **Fixes**: the Home dashboard keeps its chosen period when you come back; metric tiles no longer squeeze when there are only a few; "1 check" wording in reports; RAG / Agent labels in run charts.

## 0.23.0 — 2026-10-01

Highlights: SQLite databases as datasets, WSDL 2.0 imports, a collection Overview and more charts.

- **SQLite datasets**: a `.db` / `.sqlite` file with a read-only `query` feeds tests (`dataset: { path, query, params }`), collection runs (`run-collection -d app.db --iteration-query "SELECT …"`) and the Collection Runner, which lists the database's tables and starts with the first one that has rows. The database is opened read-only and only one SELECT is accepted.
- **WSDL 2.0 imports**: `<description>` documents with SOAP 1.2 (or 1.1) endpoints, `wsoap:action`, operations inherited through `extends` and sample envelopes from the schema. HTTP bindings are skipped.
- **Collection Overview** tab: requests, how many have checks and docs, how many are failing now, requests by method and a *Request health* list (latest status, median time, failures, last sent). Also `testpion requests "My API" --health` and the `collection_health` MCP tool.
- **Runs overview** in Tests: pass rate and duration of the last 40 runs (click to open one), and a pass/fail bar on every run in the list.
- **More visuals**: the latest 20 results as a strip next to each monitor (Monitors list and Home), a relative duration bar on History and Traces rows, and bars in the AI Lab model comparison (latency, first token, tokens, cost).
- **MCP**: `run_collection` takes a data file from the workspace (`data`, `query`) and `iterations`.
- **Fixes**: a model that fails in the AI Lab comparison shows its error once; "1 traces" / "1 spans" wording.

## 0.22.0 — 2026-10-01

Highlights: charts across the app — a Home activity dashboard, a Charts tab on every run, better load-test charts and a richer HTML report.

- **Home activity dashboard**: requests sent, request success, median response and tests passed for the last 7, 14 or 30 days, then per-day charts (requests succeeded and failed, median response time, tests passed and failed) with hover details, requests by type and the slowest requests. The same numbers for scripts and agents: `testpion history activity --json` and the `workspace_activity` MCP tool.
- **Run charts**: a finished test, collection or monitor run has a *Charts* tab next to its results: tests per response-time range (passed and failed), results per type, the five slowest tests (click one to find it) and the checks that failed most.
- **Load test charts**: requests per second, p95 latency, errors per second and virtual users now have axes and a crosshair shared by all four charts; hover for every value at that second. Status codes are a proportional bar with counts and shares.
- **HTML report**: a pass/fail bar, a response-time histogram, the slowest tests and the checks that failed most (static SVG, fine as a CI artifact).
- **Fixes**: a load test whose URL uses an unset variable now says which variable is missing (it used to report a "remote host {{baseurl}}"); the monitor availability legend says "the last run" for a single run.

## 0.21.0 — 2026-10-01

Highlights: monitors open in tabs and show charts.

- **Monitors in tabs**: opening a monitor (list, menu, link) gives it its own tab, like requests; open several and run them side by side (each tab keeps its own runs and running state, and runs started together go in parallel). Middle-click or ✕ closes a tab; its right-click menu has *Run now*, *Close tab*, *Close other tabs* and *Close all tabs*. Open tabs are remembered.
- **Monitor charts**: *Availability* (one block per run, oldest left, like a status page, with uptime over the last 24 hours and 7 days), *Run time* (a line over the last runs with each point coloured by its result and the median dashed) and *Requests per run* (passed and failed stacked). Hover any chart for that run's result, requests, time and date. A *Median response* tile joins the summary.

## 0.20.4 — 2026-09-30

- **Monitors in folders**: the monitor list works like every other saved list: a new-folder button and **+** in its header, folders (drag or *Move to folder…*), a filter, and menus to rename, duplicate, move or delete a monitor or folder, plus *Edit*, *Run now* and *Pause / Resume*. Monitors saved elsewhere (the CLI, an AI agent) appear straight away.

## 0.20.3 — 2026-09-30

- **Monitors are created and edited inline**: *New monitor* and *Edit* open in the main area with **Create monitor / Save** and **Cancel** in its header, like MCP servers and API definitions, instead of a dialog. The API definition's *Coverage* and *Compare versions* tabs get the same header.

## 0.20.2 — 2026-09-30

- **Fixed: requests said `User-Agent: TestPion/0.5`** whatever the version; they now send the running version (found by testing the installed app screen by screen).

## 0.20.1 — 2026-09-30

- **F2 and Delete on every sidebar row**: MCP servers, gRPC calls and connections (in a collection or not) rename with F2 and delete with Delete, asking first, like requests and folders.

## 0.20.0 — 2026-09-30

Highlights: the sidebar reveals what you open and works from the keyboard; Insomnia imports bring gRPC and WebSocket requests; monitors can watch gRPC calls and connections; one shared collection list makes large workspaces lighter.

- **Copy from the sidebar**: a gRPC call's menu has *Copy as grpcurl* and a connection's *Copy URL* (`{{variables}}` resolved), like *Copy as cURL* on requests.
- **Monitors can watch gRPC calls and connections**: *What to run* lists the collection's gRPC calls and connections after its requests, so a monitor can check just those.
- **One collection list for the whole app**: the sidebar, the REST editor and the breadcrumbs share one copy of the workspace's collections, fetched once after a burst of changes, instead of each fetching every collection after every save.
- **Insomnia imports bring gRPC and WebSocket requests**: from an Insomnia 4 export, gRPC requests (with their `.proto` files, metadata and TLS) and WebSocket requests (headers, first message) become the imported collection's gRPC calls and connections, in their folders.
- **MCP `get_request` shows gRPC calls and connections too** (target, method, message and metadata; URL, mode and message), masked like requests.
- **Collections with the same name are told apart**: the sidebar shows each one's id beside the name (e.g. a collection imported twice), so you can keep one and delete the other.
- **Arrow keys in the sidebar**: ↑ ↓ move between rows, → expands and ← collapses a collection, category, folder or section, like a file tree (with Enter, F2 and Delete).
- **The sidebar reveals what you open**: opening a request from a tab, search, history or a link expands its collection, category and folders (even ones folded by hand) and scrolls it into view, highlighted.

## 0.19.0 — 2026-09-30

Highlights: a breadcrumb above every editor, faster editors with large collections, Collapse all, and folder menus with Duplicate.

- **Folders**: right-click a folder for its menu (it only opened from **⋯**), and **Duplicate** copies a folder with everything in it (new ids throughout).
- **Collapse all** button beside the sidebar's filter folds every collection and folder.
- **Faster editors with large collections**: the request editors no longer render their old built-in sidebars, which the Collections sidebar replaced but which were still built, hidden, with a whole collection tree that re-rendered on every change.
- **Breadcrumb above the request, in every editor**: *Collection › Folder › Request* shows where the open REST or GraphQL request, gRPC call or connection is saved (click the collection for its settings, runner and docs), with *unsaved changes* when there are any; a request that isn't in a collection says so, with **Save**. It follows renames and moves made in the sidebar.

## 0.18.0 — 2026-09-30

Highlights: fixes for duplicated collections, expanding in the sidebar and Import from menus; Import and Export buttons in the sidebar; duplicate, rename and delete collections from their menu; drag gRPC calls and connections between collections; `testpion collections` / `requests`; notifications when runs finish.

- **Fixed: a collection could appear twice, and expanding one expanded the other.** Saving a collection whose file name differs from its id (two of the examples' collections) wrote a second file with the same id instead of updating the first. Collections are now found and saved in their own file; two files that already share an id are listed, opened and saved separately; and importing a collection the workspace already has adds a copy instead of replacing it.
- **Fixed: some sidebar items didn't collapse on the first click** (a category, or the collection holding the open request, which start expanded).
- **Fixed: Import from a menu did nothing**: a dialog opened from a menu item closed again straight away (for every menu in the app). Export in the sidebar menu only switched views.
- **Import and Export in the sidebar header**: **Import** opens the import dialog right there; **Export** asks what (a collection or the whole workspace) and the format (TestPion, Postman, OpenAPI, Bruno folder). **Refresh** is beside them.
- **Desktop notification when a run finishes in the background**: a test, collection or evaluation run that ends while TestPion isn't in front shows how it went (passed, failed, errors, time); clicking it opens the run. *Settings ▸ General* turns it off. The `run.finished` event now carries the counts.
- **CLI: `testpion collections` and `testpion requests <collection>`** list a workspace's collections and what each holds (requests, gRPC calls, connections), as text or `--json`, the same as the MCP tools.
- **AI agents see the whole collection**: the MCP tools `list_collections` (counts of gRPC calls and connections) and `list_requests` (each gRPC call's target and method, each connection's URL and mode) include a collection's gRPC calls and connections, which `run_collection` runs.
- **Drag gRPC calls and connections onto a collection**: from another collection or from *Not in a collection*, drop one on a collection in the sidebar to move it there, like requests.
- **Rename, Duplicate and Delete on a collection's menu** (right-click or **⋯** in the sidebar). Duplicate copies everything the collection holds, its gRPC calls and connections included, with new ids throughout and a free name (*copy*, *copy 2* …); Delete moves it to Recently deleted and closes its tabs. Also as the `col.duplicate` RPC method.

## 0.17.0 — 2026-09-30

Highlights: a collection now really holds every kind of request: running it runs its gRPC calls and connections, and exporting it shares them. Plus menus on category rows and keyboard shortcuts in the sidebar.

- **Sharing a collection shares all of it**: exporting a collection in TestPion's format (app or `testpion export -f testpion`) includes its gRPC calls and connections, and importing the file restores them in the imported collection (clashing ids get new ones; nothing is replaced). A Postman export, which can't hold them, says how many it left out.
- **Keyboard in the sidebar**: F2 renames and Delete deletes the focused request or folder (with Undo), Enter opens it; listed in Keyboard Shortcuts.
- **Category rows have a menu**: right-click (or **⋯** on) *REST*, *SOAP*, *GraphQL*, *gRPC* or *WebSocket & MQTT* under a collection for *New … request*, *Run collection* and *Collapse / Expand*, like every other row in the sidebar.
- **Running a collection runs everything it holds**: its gRPC calls and WebSocket / Socket.IO / MQTT connections now run after its requests, in the Collection Runner (listed with the requests, each can be unticked), `testpion run-collection`, monitors and the `run_collection` MCP tool. A gRPC call passes when the server answers OK, using the call's saved `.proto` files or its server-reflection descriptor; a connection passes when the server accepts it, and its saved message, Socket.IO event or MQTT publish is sent. gRPC tests in test files can also carry `.proto` files inline (`protoFiles`) or a `descriptorSet`.

## 0.16.2 — 2026-09-30

The follow-up to the 0.16.1 review: the items that were left open and could be fixed.

- **Sending a request is faster**: workspace files (environments, the collection, servers, providers) were opened and read again for every request sent and every list shown, which costs milliseconds per file on Windows. Their text is now reused while a file's modification time and size are unchanged (changes made outside the app, by git or an editor, are still picked up). Preparing a request went from about 35 ms to under 1 ms, and from about 130 ms to 13 ms with a 5 MB collection; listing collections is about 8 times faster.
- **Very large collections in the sidebar**: a collection or folder with more than 300 items shows the first 300 and a **Show 300 more** row (the filter still searches everything, and the open request is always shown), and rows that are scrolled out of view are skipped by layout and paint. Opening a 3,000-request collection no longer builds 3,000 rows at once.
- **Hardened installers**: the packaged app sets Electron fuses, so the installed program can't be started as a plain Node.js runtime, doesn't read `NODE_OPTIONS`, ignores `--inspect` and only loads the app from its archive.
- **Command palette**: *Record traffic*, *Find variable usages*, *Compare OpenAPI versions* and *API coverage* had no icon; every command now has one.
- **Docs**: the development guide explains the hardening and what is needed to code-sign the installers.

## 0.16.1 — 2026-09-30

A security and performance review of the code; these are its fixes.

- **Security**
  - **Saving a response body** (`http.saveBody`) checked its path with a plain prefix test, which `payloads/../…` passed: any file could be read through it. The path is now resolved and must be inside the workspace's `payloads/` folder.
  - **Run ids** (`runs.summary`, reports, re-running failed tests, the `run_*` MCP tools) were joined into a path unchecked; an id like `../..` is now refused.
  - **Show in folder** (`app.openPath`) opened any path it was given, and opening a program runs it. It now opens folders of known workspaces only.
  - **MCP mock files** had to be "inside the workspace" by a prefix test that a sibling folder (`workspace-other/`) passed; fixed.
  - **Bruno export** of a collection named `..` wrote one folder above the chosen one; the folder name is now sanitised.
  - **RPC**: only the backend's own methods can be called (`constructor`, `toString` … are refused), and the desktop app answers calls from its own page's top frame only, never an embedded frame.
  - **Content security policy**: the packaged app no longer allows connections to the development servers (`localhost:5173`, `127.0.0.1:5174`).
  - **Clear history really clears**: deleting or clearing history now deletes the saved response bodies too (they stayed on disk).
- **Performance and growth**
  - **Disk use is bounded**: when history (20,000 entries) and traces (50,000) are trimmed, their files (response bodies, trace JSON) are deleted with them; before, only the index rows went and the files accumulated for ever.
  - **Faster runs**: trimming ran a full scan after every single history entry and trace; it now runs once per 200 inserts, with prepared statements reused.
  - **Typing stays fast with many tabs**: editor drafts were serialised and written to storage on every keystroke (all open REST tabs each time); they are now written 0.4 s after the last change, and when the window is hidden or closed.
  - **Sidebar**: a burst of saves (an import, a run) reloads the lists once instead of once per save.

## 0.16.0 — 2026-09-30

Highlights: click a `{{variable}}` to see, copy, edit or add its value; a faster, leaner editor after a refactoring pass.

- **Faster, leaner editor** (refactoring, no change in behaviour):
  - Fields that highlight `{{variables}}` share one short-lived cache of variable lookups (also used by the code editors' completion and hover), so a request with many headers or params, or switching environment, asks the backend once per distinct question instead of once per field.
  - The Collections sidebar counts each collection's REST, SOAP and GraphQL requests in a single pass, cached per collection, and indexes gRPC calls and connections by collection, instead of walking every tree several times per render.
  - The REST view no longer runs the measurements of its old tab strip (replaced by the shared one) on every tab change and resize; that strip's dead code is gone.
  - Duplicated code merged: Ctrl+S is one shared hook in every editor (REST and Tests too), leaving an editor when its last tab closes is one function, and the sidebar edits saved gRPC calls and connections through one helper.
  - Unused imports and variables removed, and the desktop app's TypeScript settings now reject new ones (`noUnusedLocals`, `noUnusedParameters`).

- **Click a {{variable}} to see its value**: clicking a variable in the URL bar or any field that highlights variables (headers, params, auth …) opens a popover with its value and where it comes from (environment, collection, global …). Copy it, edit it when it comes from the active environment (Enter or Save), or, for a variable that isn't defined, add it to the active environment right there. Secret values stay masked (type a new one to replace it); variables set by a collection or request are shown read-only with where to change them.

## 0.15.0 — 2026-09-30

Highlights: MCP servers and API definitions open in their own tabs like every request, and Ctrl+S saves whatever tab is on screen.

- **One tab per MCP server**: clicking servers in the sidebar opens each in its own tab (clicking one again selects its tab), and the tab menu's close items (Close other / to the right / all) close MCP tabs too. Discarding a new server or removing one closes its tab.
- **API definitions open in a tab**: clicking an OpenAPI document under *API definitions* opens it like a request, with its title, version and OpenAPI version, and three tabs: **Definition** (the document, editable, Save / Ctrl+S), **Coverage** (the API coverage report, inline) and **Compare versions** (this document against another one, a link or a file). The command palette still offers both as dialogs.
- **Right-click menus for every sidebar item**: gRPC calls and WebSocket / MQTT connections get *Open in tab, Rename, Duplicate, Move to ▸ (collection), Remove from the collection, Delete*; MCP servers *Open in tab, Connect / Disconnect, Settings, Rename, Duplicate, Delete*; API definitions *Open in tab, API coverage, Compare versions*. Right-click works on them like on REST requests, and menus can now have submenus.
- **Ctrl+S everywhere**: Ctrl+S saves the tab on screen in every editor: REST, GraphQL, gRPC and WebSocket (new; asks for a name the first time), MCP servers and API definitions. With several tabs of one editor open, only the one on screen is saved.

## 0.14.1 — 2026-09-30

- **Resizable Collections sidebar**: drag its right edge to make it wider or narrower (200–640 px); the width is remembered, double-click the edge resets it, and the arrow keys resize it when the edge has focus.
- **Not in a collection ▸ Put them in collections**: one click moves gRPC calls and WebSocket / MQTT connections saved before collections could hold them into a **gRPC** and a **WebSocket & MQTT** collection (existing collections of those names are reused).

## 0.14.0 — 2026-09-30

Highlights: MCP servers are edited inline like every other request, and every tab has the same menu.

- **Deleting closes its tabs**: deleting a request, a folder or a whole collection closes the tabs showing them, and so does deleting a saved gRPC call or WebSocket connection.
- **MCP servers are edited like any request**: adding one opens a *New server* tab instead of a dialog. The top bar holds the transport and the command line (arguments split, quotes kept), URL or mock file, with **Connect** and **Save** (Ctrl+S); a new **Settings** tab has every field (working directory, environment variables, headers) and **Edit JSON**. Connect saves first; Ping, Save as mock and Remove are in the **⋯** menu.
- **The same menu on every tab**: GraphQL, gRPC, WebSocket and MCP tabs now have **Pin tab**, **Rename…**, **Duplicate tab** and **Save as test file…** like REST tabs (one shared menu for every tab; what doesn't apply is greyed out). Pinned tabs come first in the strip and stay open on *Close other / all tabs*; a duplicate is an unsaved copy in a new tab.

## 0.13.0 — 2026-09-30

Highlights: the **Collections sidebar** now reads workspace → collections → categories (REST, SOAP, GraphQL, gRPC, WebSocket & MQTT); several GraphQL, gRPC and WebSocket tabs; a **Payload** tab in traces; tab menus on every tab.

- **Collections sidebar: workspace → collections → categories**: the sidebar lists the workspace's collections directly; expanding one shows what it holds by category, **REST**, **SOAP**, **GraphQL**, **gRPC** and **WebSocket & MQTT**, each with its count, its folders and a **+** that creates that kind of request in the collection (the collection's menu has them too). SOAP requests are recognised by their XML envelope or SOAPAction header. gRPC calls and WebSocket / Socket.IO / MQTT connections can now belong to a collection (a new gRPC or WebSocket request started from a collection is saved into it); ones saved before are listed under **Not in a collection**, and their menu moves them into one. MCP servers and API definitions stay below the collections, as they belong to the whole workspace. The examples workspace gains **gRPC (grpcb.in)** and **WebSocket & MQTT** collections.

- **Several GraphQL, gRPC and WebSocket tabs**: each tab is its own document, with its own draft, response and connection. **New ▸ GraphQL / gRPC / WebSocket** opens a new tab instead of showing the existing one, opening a saved item gives it its own tab (or selects the tab that already shows it), and closing a tab discards that document's draft. **New ▸ MCP server** opens *Add server*.
- **Right-click menu on every tab**: GraphQL, gRPC, WebSocket and MCP tabs now have Close tab, Close other tabs, Close tabs to the right and Close all tabs. On REST tabs these now close tabs of every kind, not only REST ones.
- **Payload tab in traces**: the first tab of a span shows the request and response bodies on their own: JSON as a tree or raw text, with content type, size and copy. Requests sent from the editor now keep the response body in their trace (redacted, up to 48 KB).
- **Monitors open on double-click**: a single click selects a monitor and shows its runs; double-click (or the pencil) opens its settings.
- **Explorer header**: Import, Export (collections or the whole workspace) and Refresh now sit in a **⋯** menu beside **+**.
- **UI polish**: tab rows no longer show a scrollbar under the tabs; the REST editor lost a duplicate request-name field (rename from the tab); the rail keeps its labels on windows down to 680 px tall; the Tests view explains what to do when no file is open; saved load tests no longer repeat their target under the name; the Evaluations dataset toolbar wraps instead of clipping **Load file…**.
- **Evaluations**: a dataset saved as "JSON" but written one record per line is read as JSONL, so its case count and runs are right (it showed "0 cases").

## 0.12.0 — 2026-09-30

Highlights: a clearer **Collections sidebar**, organised by what you work with (collections, gRPC, WebSocket & MQTT, MCP servers, API definitions), with a create button in every section.

- **A clearer Collections sidebar**:
  - The panel is titled with your workspace name. Its sections follow what you work with: **Collections** (HTTP and GraphQL), **gRPC**, **WebSocket & MQTT**, **MCP servers** (with a connected dot) and **API definitions** (API coverage, compare versions).
  - Each section has an icon, a count and a **+** that creates that kind of item. Saved items are grouped by folder, and empty sections say what goes there and offer a button to start.
  - Environments, monitors, AI prompts, evaluations and load tests are no longer repeated here: they live on their own rail items (the environment picker stays in the top bar).

## 0.11.1 — 2026-09-30

- **New request is the same everywhere**: the button on the empty editor, the tab strip's **+** and the explorer's **New** menu all offer HTTP, GraphQL, gRPC, WebSocket / Socket.IO / MQTT and MCP (the empty editor used to create an HTTP request straight away).

## 0.11.0 — 2026-09-30

Highlights: a simpler layout. There's **one sidebar at a time** and a **shorter rail**: requests of every kind live under Collections. **One tab strip** holds REST, GraphQL, gRPC, WebSocket and MCP side by side, as in Postman, and GraphQL's schema is a toggle on the right.

- **One sidebar at a time, and a shorter rail**:
  - REST, GraphQL, gRPC, WebSocket and MCP are no longer separate rail items. **Collections** opens them all, with the Collections explorer as their only sidebar; clicking it again (or Ctrl+B) hides the sidebar.
  - Tests, Monitors, Load, AI Lab, Evaluations, Environments and History keep their own single sidebar.
  - The explorer's **New** menu creates every kind of request, and it highlights the open request.
  - GraphQL's schema explorer is a **Schema** toggle on the right of the editor, and its toolbar shrinks to icons on narrow windows.
  - **One tab strip for every request type**, as in Postman. REST's tabs and a tab for each GraphQL, gRPC, WebSocket or MCP document sit side by side. Pin, rename, unsaved dot, middle-click to close and right-click menus all work. **+** opens any kind of request, and a list shows every open tab. Open tabs come back after a restart, and editors with a tab stay loaded, so live connections stay open.

## 0.10.1 — 2026-09-30

Highlights: **Back and Forward** navigation (top bar, Alt+← / Alt+→, mouse buttons) that reopens what you had open, and clicking a monitor opens its settings.

- **Back and Forward** next to the workspace switcher, like a browser. They go to the views you visited and reopen the request, saved item, environment or monitor you had open. The tooltips name where they lead, a drop-down lists recent places, and they work with Alt+← / Alt+→ and the mouse's back and forward buttons.
- **Monitors**: clicking a monitor in the list (or in the Collections explorer) opens its settings, like the edit button.

## 0.10.0 — 2026-09-30

Highlights: the **Collections explorer**, everything saved in the workspace in one panel next to every view (Ctrl+B); **Postman-style request settings**; saved **evaluations** and **load tests** that run by name from the CLI and MCP (`testpion eval run`, `testpion load --saved`); **Export** beside Import; body types keep their content when you switch; and an update prompt that still appears if the window can't show it.

- **Collections explorer**: the Collections button, now right under Home, shows or hides a panel with everything saved in the workspace, next to every view (Ctrl+B). Its collapsible sections are collections (the full tree: run, move, edit folders, settings), saved gRPC requests, WebSocket connections, MCP servers, AI prompts, evaluations and load tests, environments (click to activate), API specs (coverage, compare versions) and monitors. One filter covers them all, and clicking an item opens it in its editor. It refreshes when anything is saved, in any view. While it's open, the views' own saved lists step aside.
- **Update prompt you can't miss**: if the window can't show the update question (it failed to render, or crashed), TestPion asks with a native dialog instead.
- **`testpion load --saved <name>`** runs a load test saved in the app (options typed on the command line win), and `{{variables}}` in a load-test URL now resolve from the workspace and `-e` environment.
- **Export beside Import**: the Collections sidebar has an Export menu (the selected collection as TestPion JSON, Postman v2.1, OpenAPI 3.1 or a Bruno folder, or the whole workspace), and the REST sidebar has an export button next to import.
- **Fix: switching the body type no longer loses what you typed**: each type (JSON/XML/Text/HTML text, form fields, the binary file) is kept while the request is open, so going to None or a form and back brings it back, as in Postman.
- **Run saved evaluations anywhere**: `testpion eval list` and `testpion eval run <name>` (reports, baselines, exit 1 on failures) and the `list_evaluations` / `run_evaluation` MCP tools for AI agents. The app, the CLI and the MCP server build the tests the same way.
- **Request settings like Postman's**: a clearer Settings tab (one row per setting with an explanation) and new options: follow the original HTTP method on redirects, keep the Authorization header on cross-host redirects, remove the Referer header on redirect, encode the URL automatically (on by default), disable the cookie jar, allowed TLS versions and cipher suites. They're saved with the request and apply in runs, monitors and the CLI.

## 0.9.1 — 2026-09-30

Highlights: fixes a **blank window on start** (after opening a GraphQL request from the TestPion Examples); **one sidebar layout in every view** (saved items, Environments, History or Runs); **saved evaluations and load tests** you can run again from their folders; and **API coverage** of an OpenAPI document by your tests (app, `testpion coverage --min`, MCP `api_coverage`).

- **Fix: blank window on start** after opening a GraphQL request whose variables are saved as a JSON object (e.g. in the TestPion Examples workspace). The app remembers the last view, so it failed on every start. The variables now open as JSON text, editors accept any saved value, and a problem in one view no longer blanks the window: it shows the error with **Try again** and **Reset this view**.
- **Fix: the test suite no longer writes to your real settings** (it added temporary workspaces to the list). Leftover entries from the temp folder are forgotten automatically.
- **API coverage**: which operations of an OpenAPI document, and which of their documented response codes, the tests and requests exercised. It also shows operations that were never called, codes the document doesn't describe, and requests to paths it doesn't have. Open **API coverage** from a finished run or the command palette. **Suggest tests with AI** drafts tests for the gaps, and the report exports as Markdown. In CI, `testpion coverage specs/api.yaml --min 80` fails the build below a threshold (`--json`, `--markdown`, `--history`). AI agents use the `api_coverage` MCP tool. HTTP test results now record their status code.
- **One sidebar layout everywhere**: every view now has the REST sidebar: its saved items (collections, saved requests, connections, servers, prompts, test files …), **Environments**, and **History** (that view's requests) or **Runs**. Tabs show labels when the sidebar is wide enough and icons with tooltips otherwise.
- **Saved evaluations and load tests**: save an evaluation or a load test, group them in folders, and run one again from its menu whenever you need (`library/evaluations.json`, `library/load-tests.json`). The Evaluations sidebar lists their runs.
- **Monitors** sidebar matches the other saved lists (filter, New monitor button, empty state with a start button).
- **Example OpenAPI document** for the veterinary demo API (`specs/veterinary-api.yaml`).
- **Open folder** in the workspace menu explains what it's for (a workspace kept elsewhere, e.g. in a git repository) and says clearly when the chosen folder isn't a workspace.

## 0.9.0 — 2026-09-30

Highlights: **MQTT** alongside WebSocket and Socket.IO; **HTTP/2**; **WSDL/SOAP**, **Bruno** folder import and export, HTTPie and grpcurl paste; **async scripts** (`await pm.sendRequest`, async `pm.test`), **script packages** (`pm.require`) and more Postman modules (ajv, chai, cheerio, xml2js, csv-parse); **MCP client features** (elicitation, sampling, roots, completions, resource subscriptions); **load-test thresholds** and **gRPC load tests**; **watch mode**, **re-run failed tests** and **OpenTelemetry export** in the CLI; tests run from AI agents over MCP (`list_tests`, `run_tests`, `save_test`), **Explain with AI** for failed tests; and a tidier UI: grouped navigation, collections in the GraphQL view, filterable saved lists and a clearer Tests sidebar.

- **Tests view sidebar**: a labelled **New** menu for test templates (REST, GraphQL, gRPC, WebSocket, MQTT, MCP, AI, suite) in place of the small + picker, and a filter box for test files.
- **Collections in the GraphQL view**: a Collections / Schema switch in the sidebar shows the same collection tree as REST (new collections and folders, **New GraphQL request** in any folder, drag and drop, run, move), **Save** (now also Ctrl+S) asks for the collection and folder, and HTTP requests in the tree open in REST.
- **Clearer saved lists**: the WebSocket, gRPC, AI Lab and MCP sidebars have a filter box like the REST collection tree (matching folders open), and when empty they show **Save current …** and **New folder** buttons.
- **Navigation regrouped**: the left rail is now grouped as Requests (REST, GraphQL, gRPC, WebSocket, MCP), Testing (Tests, Monitors, Load), AI (AI Lab, Evaluations) and Workspace (Collections, Environments, History, Traces); tooltips say what each covers (WebSocket includes Socket.IO and MQTT), and on short windows the rail becomes a compact icon bar with no scrolling.
- **Explain a failed test with AI**: a failed result in a test or collection run has **Explain with AI**, which says why the checks failed and whether to change the test or the API.
- **Run tests from AI agents**: the MCP server's `list_tests` and `run_tests` tools (filters, `rerunFailed`), so agents can run the tests they save with `save_test`.
- **More modules for scripts**: `require('ajv')` (JSON Schema validation, as in many Postman tests), `chai`, `xml2js`, `csv-parse/lib/sync`, `atob` and `btoa`, like Postman's sandbox.
- **gRPC load tests**: load-test a unary or server-streaming gRPC method (the Load view's **gRPC method** target, `testpion load <server> --grpc <method>`, and `grpc` in the `load_test` MCP tool): one connection per test, methods from server reflection or proto files, results by gRPC status.
- **Re-run failed tests**: **Re-run failed** on a finished test or collection run (for collections, the failed requests once), and `testpion test --rerun-failed [runId]` / `testpion run-collection --rerun-failed` (default: the last run), run only the tests or requests that failed or errored.
- **Paste an HTTPie command**: `http` / `https` / `xh` commands paste into the REST view (and import with `testpion import -`) like cURL: JSON fields, raw JSON, query parameters, headers, files, forms and auth.
- **`pm.test` async and skip**: tests can be async functions or use Postman's `done` callback (never calling it fails the test), and `pm.test.skip` lists a test without running it.
- **Export to Bruno**: **Export ▸ Bruno collection folder…** and `testpion export --format bruno --out <folder>` write a collection (with the workspace's environments, secret values never) as the folder Bruno keeps in git; it imports back unchanged.
- **Examples**: the Examples workspace has a SOAP collection imported from a public WSDL and an MQTT test and saved connection for the public Mosquitto broker.
- **Paste a grpcurl command** into the gRPC view's server field to fill in the call (server, TLS, method, message, metadata, time limit).
- **Save as test**: turn the request in the REST (tab menu), GraphQL, gRPC or WebSocket / Socket.IO / MQTT view into a YAML test file under `tests/`, with its checks and scripts ({{variables}} kept), ready for the Tests view, `testpion test` and CI. AI agents use the `save_test` MCP tool.
- **Load test thresholds**: pass/fail rules like k6's (`p95<500`, `errors<1%`, `rps>=50`, `p99[Get patient]<800`) with `testpion load --threshold` (exit 1 when one fails, for CI), **Pass if** in the Load view, and `thresholds` in the `load_test` MCP tool.
- **MCP completions and resource subscriptions**: the inspector suggests values for prompt arguments and resource-template parameters from the server (`completion/complete`), gives each template parameter its own field, and can subscribe to a resource to re-read it whenever the server says it changed.
- **cheerio in scripts**: `cheerio.load(html)` (or `require('cheerio')`) with CSS selectors and the usual methods (`text`, `attr`, `find`, `children`, `parent`, `each`, `map`, `eq`, `filter` …), as in Postman's sandbox; the HTML is parsed outside the sandbox. Postman scripts that scrape HTML now run.
- **`pm.execution.location`** in scripts (collection, folders and request), and `pm.info.requestName` is the request's own name in collection runs, as in Postman.
- **MCP elicitation, sampling and roots**: the MCP inspector answers servers that ask the client for input (a form from the requested schema, Accept / Decline / Cancel), for an LLM completion (review the request, write or draft the reply with the AI assistant) or for its roots (the workspace folder). `type: mcp` tests answer with `elicitation:`, `sampling:` and `roots:`, and record what the server asked.
- Errors with numeric codes (JSON-RPC / MCP) no longer break error reporting.
- **`await` in scripts**: scripts run as async functions, so `const res = await pm.sendRequest(…)` works (the promise form of `pm.sendRequest`), and **`pm.vault`** (`await pm.vault.get("key")`, `{{vault:key}}`) reads TestPion's secret variables. Postman scripts that use them no longer get import warnings.
- **Script packages (`pm.require`)**: shared script modules like Postman's package library, kept in the workspace's `packages/` folder and edited in **Scripts ▸ Packages…**. Packages can require each other and the built-in modules; imports only warn about packages the workspace doesn't have; workspace exports include them.
- **OpenTelemetry export**: send traces to Jaeger, Grafana Tempo, Honeycomb or any OTLP/HTTP collector: `--otlp <url>` (or the standard `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_HEADERS`) on `testpion test`, `run` and `run-collection`, **Send to OpenTelemetry** in the Traces view, and the `export_traces` MCP tool. Traces are redacted; a new docs page covers traces.
- **GraphQL code snippets**: the GraphQL view's **Code** button shows the call as cURL, fetch, Python, Go and the other snippet languages.
- **Watch mode**: `testpion test --watch`, `testpion run --watch` and `testpion run-collection --watch` run again whenever a test, collection, environment or data file changes (the run's own results don't count).
- **HTTP/2**: requests over https use HTTP/2 when the server supports it, the response shows an **HTTP/2** badge (`httpVersion` in results), and the request setting **HTTP/1.1 only** turns it off. HTTP/2 responses get their standard status text (`200 OK`).
- **WSDL import (SOAP)**: a WSDL 1.1 document (file or `?wsdl` link) becomes a collection of SOAP 1.1 / 1.2 requests with `SOAPAction` headers and sample envelopes built from the XML Schema (document/literal and RPC, base types, enumerations), following `xsd:import` / `wsdl:import` documents on the same site or next to the file. The demo servers have a SOAP patient service (`http://127.0.0.1:4010/soap/patients?wsdl`).
- **Build GraphQL operations from the schema**: **Build** on a root field of the schema explorer writes a complete operation (typed variables with placeholder values, a selection of fields two levels deep, fragments for unions). Also `testpion graphql-op` and the `graphql_operation` MCP tool.
- **Bruno collection folders**: import the folder Bruno keeps in git (`bruno.json`, `collection.bru`, `folder.bru`, request `.bru` files and `environments/`) with **Bruno folder…** in the Import dialog or `testpion import <folder>`, or a single `.bru` file. Bruno scripts now run as they are (the sandbox has Bruno's `bru`, `req`, `res` and `test` API), Bruno assertions become tests, `vars:post-response` values are taken from the response, and collection and folder headers and scripts come along.
- **MQTT**: the WebSocket view has an MQTT mode (MQTT 3.1.1 and 5 over mqtt://, mqtts://, ws:// and wss://): subscriptions with wildcards and QoS, publish with QoS and retain, username and password (only a `{{variable}}` reference is saved), saved connections and messages. Also `type: mqtt` tests, `testpion mqtt`, `mode: mqtt` in the `realtime_exchange` MCP tool, and an MQTT broker in the demo servers (`mqtt://127.0.0.1:4016`).
- **Confirm before changing production**: with a production environment active, sending a POST, PUT, PATCH, DELETE or other non-read request from the REST view asks first (with a "don't ask again" choice that lasts until restart).
- **Copy a gRPC call as grpcurl**: the gRPC view's **grpcurl** button copies the call as a ready-to-run command (plaintext or TLS, proto files or reflection, metadata and message).
- **Set environment variables from the terminal and from AI agents:** `testpion env set Staging baseUrl=https://… [--create]`, `env unset`, `env get`, and the MCP tool `set_environment_variable`. Only plain values: secret variables are still set in the app (or as `TESTPION_SECRET_*` in CI).
- **Retries for flaky endpoints.** A request's Settings can retry it up to 5 times after a network error, timeout, 429 or 5xx, with exponential backoff that honours `Retry-After` (POST and PATCH only when the connection failed). It applies to sends, runs, monitors and the CLI, and the response shows how many attempts it took.
- **`testpion send`**: send one saved request by name (with its scripts, auth and checks) or a URL, and print the response like `curl` (`-i` for headers, `--json`, `--fail`).
- **Monitor alerts by webhook.** A monitor can post to a Slack, Teams or Discord incoming webhook (or any URL) when it starts failing and when it recovers, from the app, `testpion monitor start` or cron runs. The URL can be a secret `{{variable}}`.
- **GraphQL subscriptions.** A `subscription` operation in the GraphQL view gets **Subscribe**: TestPion connects over WebSocket (`graphql-transport-ws` or the older `graphql-ws`, whichever the server speaks), sends your auth with the handshake or in `connection_init`, and lists the events live. Also `testpion graphql-subscribe` and the MCP tool `graphql_subscribe`.
- **Ask the AI assistant about the new results:** **Explain with AI** in Compare OpenAPI versions (which clients break and how to stay compatible), **How to fix (AI)** in a collection's security review, and **Analyze with AI** after a load test. Secret values are never sent.
- **API security checks.** **Security** in a collection's toolbar (and `testpion lint "My API" --fail-on high`, MCP `security_review`) finds secrets typed into requests instead of secret variables, secrets in query strings, plain http to other hosts, credentials over http and turned-off TLS checks. It also lists `{{variables}}` that nothing defines in the active environment, and ones set only by a later request's script. The new **Security headers** check tests responses for HSTS, `nosniff`, clickjacking protection, CORS with credentials and exposed server versions.
- **Partial mocking.** A mock server can forward requests that match no example to the real API (**Forward the rest to** in the Mock tab, `testpion mock --fallback <url>`), so only the endpoints you saved examples for are mocked.
- **Record traffic into a collection.** **Record traffic** (Collections view, command palette, or `testpion record https://api.example.com -w my-workspace`) runs a small reverse proxy on localhost: point an app at it, use the app, and every request and response is listed. Save them as a collection, with responses as examples and tokens replaced by variables, then replay, test or mock them. Browser apps work (CORS, redirects and cookies are handled).
- **Saved WebSocket messages.** A WebSocket or Socket.IO connection can keep named messages (with their event for Socket.IO): **Save message** above the editor, pick one to send it again. They are saved with the connection.
- **Generate an OpenAPI document from a collection.** **Export ▸ OpenAPI 3.1** (and `testpion export "My API" --format openapi`) describes the collection's HTTP requests: paths with path parameters, query and header parameters, request bodies and saved examples with inferred schemas, folders as tags and auth as security schemes. AI agents get it from the MCP tool `collection_openapi`.
- **Find where a variable is used, and rename it everywhere.** **Usages** in the Environments view (or the command palette) lists every place a variable is used or defined, in requests, scripts, environments, collection and folder variables and test files, and renames it in one go. Secret values move with it. Also `testpion vars usages|rename` and the MCP tools `variable_usages` / `rename_variable`.
- **Load-test a whole collection.** The Load view's new **Collection** target (and `testpion load --collection "My API" --warm-up`) has every virtual user send a collection's (or folder's) requests in order, with its auth, per-user cookies and variables, and shows p50/p95/p99 and errors per request. An optional warm-up runs it once with scripts first, so a login token set by a script is used under load. AI agents get the MCP tool `load_test` (local hosts only, capped at 50 users for 60 seconds).
- **Export history as HAR.** The History view's **HAR** button (and `testpion history export-har`) writes the HTTP and GraphQL requests you sent, with responses, as a HAR file for browser devtools and other tools. Secrets are masked.
- Fixed: importing a Postman **v2.0** collection lost its authorization (v2.0 stores auth settings as objects, v2.1 as lists), and headers written as one text failed to import.
- **Mock servers fill dynamic variables.** `{{$guid}}`, `{{$randomFullName}}`, `{{$isoTimestamp}}` … in a saved example's body or headers get a new value on every response, as in Postman's mocks. MCP mocks take them too, next to `{{args.x}}`.
- **Catch breaking API changes.** `testpion openapi-diff old.yaml new.yaml` compares two OpenAPI / Swagger versions and lists what can break clients (removed operations or success responses, new required parameters or body fields, type changes, removed or now-optional response fields, narrowed enums) and the other changes. `--fail-on-breaking` makes it a CI check, and **Run in CI** (`testpion ci --openapi api/openapi.yaml`) adds that check on pull requests to the generated GitHub, GitLab, Azure or Jenkins pipeline; `--json` and the MCP tool `openapi_diff` give the same to scripts and AI agents, and the app has **Compare OpenAPI versions** in the command palette.
- Fixed: `pm.environment.name` in scripts returned `"environment"`; it is now the active environment's name (also `pm.info.environmentName`).
- Scripts: `pm.request.url` is now a Postman-style URL object (`getPath()`, `getQueryString()`, `getRemote()`, `query.get/add/upsert/remove` …, keeping `{{variables}}` as written), and assigning a string to it replaces the URL.
- **Scripts for GraphQL requests.** The GraphQL view has a **Scripts** tab (pre-request and post-response), and in collection runs the collection's and folders' scripts now run for GraphQL requests too; before, a collection script that set a token or header was skipped for them. Postman GraphQL requests keep their scripts on import and export. Also fixed: saving a GraphQL request dropped its favorite mark.
- Scripts: typing a quote in `pm.environment.get('`, `pm.variables.set('`, `pm.globals.has('` … suggests the variable names of that scope, with their values (secrets hidden).
- **Mock an OpenAPI API at once.** Importing an OpenAPI / Swagger document now saves an example for each documented response (from its example, a named example or the schema), so the collection can be mocked straight away. `testpion mock`, `docs` and `export` also take a file or an http(s) link, e.g. `testpion mock https://petstore3.swagger.io/api/v3/openapi.json`.
- **More code snippets:** Python httpx, Java 11+ HttpClient, Kotlin (OkHttp) and Dart (http). Fixed: the Python snippet changed `true` / `false` / `null` inside JSON strings (a body like `{"note": "is true"}` became `"is True"`).
- **Save a response field to a variable.** Click a key in a JSON response (REST or GraphQL) and choose **Save to variable…**: the request's test script gets a `pm.environment.set(...)` line for it (so it's refreshed after every send) and the variable is set right away, ready for `{{name}}` in the next request.
- **OAuth 2.0: refresh tokens, Basic client auth, your own callback URL.** An expired authorization-code token is renewed with its refresh token instead of opening the browser again. **Client authentication** can send the client id and secret as a Basic header (Postman's option, imported and exported too), **Callback URL** takes the exact redirect registered with the provider (e.g. `http://localhost:8080/callback`), and **Forget tokens** clears the cache. Also fixed: running the browser flow twice could hang, because the browser reused a connection to the previous callback listener.
- **Imports flag scripts that won't run.** Importing a Postman collection whose scripts use `cheerio`, `pm.vault`, `pm.require` or an unavailable `require()` module now lists those requests with a suggestion (in the app, `testpion import` and the MCP tool), instead of failing later at run time.
- **More Postman scripts run as they are.** `xml2Json()` for XML and SOAP responses, `setTimeout` / `setInterval` (callbacks run after the script in delay order), `pm.response.size()`, `pm.expect.fail()`, and the legacy `postman.getResponseHeader`, `getResponseCookie`, `clearEnvironmentVariable` and `clearGlobalVariable`.
- Fixed: a script error showed only a stack trace pointing into TestPion's own code. It now shows the message and the line in your script (`Error: boom` / `at line 3:18`).
- **Import from a link.** The Import dialog has a link box: an OpenAPI URL, a file on GitHub / GitLab / Bitbucket (the page link works) or a Postman collection's API link is downloaded and imported. `testpion import <url>` does the same, and AI agents can use the new MCP tool `import_definition`. Also fixed: a `.env.staging` file chosen with **Choose file…** now becomes the *staging* environment.
- **Newman command lines work.** `testpion run-collection` now also takes Newman's `-g/--globals`, `--env-var`, `--global-var`, `--export-environment`, `--export-globals` (with the values scripts set; secret values left empty), `-k/--insecure`, `--suppress-exit-code`, `--timeout-request`, `--reporters` and `--reporter-junit-export`. Postman globals files import too.
- Importing (or running) a JSON file that has a syntax error now says so, with the line and column, instead of "Unrecognised import format".
- **lodash and moment in scripts.** As in Postman, scripts can use `_` (for example `_.get(json, 'items[0].id')`) or `require('lodash')`, and `moment` (for example `moment().add(1, 'day').format('YYYY-MM-DD')`; times are UTC). Each is loaded only for scripts that use it.
- Fixed: `pm.response.to.have.jsonSchema(schema)` in scripts always passed. It now validates the response (with Ajv, as the Schema check does) and the failure says what didn't match. `pm.expect(value).to.have.jsonSchema(schema)` and `tv4.validate(data, schema)` (older Postman scripts) work too.
- **Postman's dynamic variables.** `{{$randomFirstName}}`, `{{$randomCity}}`, `{{$randomUUID}}`, `{{$randomLoremSentence}}`, `{{$randomDateFuture}}` and about 70 more now give fresh fake values, so imported Postman collections send what they sent there instead of the literal text. Type `{{$` in any field or editor to pick one. `pm.variables.replaceIn()` in scripts fills them too.
- **Use your own Claude API key.** **Settings ▸ AI assistant** now works like Markpion: turn the assistant on, paste your Anthropic API key and **Save key** (TestPion checks it with Anthropic, then keeps it in the OS secret store, never in settings or workspace files), and pick Claude Opus 5.5, Sonnet 5.5 or Haiku 4.5. The key powers the assistant and appears in AI Lab and evaluations as **Claude (your API key)** (`claude-app`); CI can pass it as `TESTPION_SECRET_APP_ANTHROPIC_APIKEY`. A workspace provider (e.g. local Ollama) can still be chosen instead.
- **.env files.** Import a `.env` file as an environment (secret-looking keys become secret variables, with values in the OS secret store), and export an environment as `.env` from the Envs view.
- Fixed: in the MCP view, assertions (and the raw JSON arguments) were shared by all tools of a server, so picking another tool kept showing the previous tool's checks. Each tool now has its own.
- **Rename from the request tab.** Right-click a request tab and choose **Rename…**, or double-click it. A saved request is renamed in its collection too.
- **Filter responses with JSONPath.** The Pretty view of a JSON response (REST and GraphQL) has a JSONPath box: `$.items[*].name` shows just those values, with the number of matches.
- **Undo deleting a request or folder.** The message after deleting one in the collection tree has an **Undo** button.
- **Move requests and folders.** Drag them in the collection tree (onto a request to place before it, onto a folder to put inside, onto a collection name for its top level, across collections too), or use **Move to…** in their menu. Open tabs follow them.
- Fixed: **Duplicate** did nothing for a request inside a folder.
- **Home shows what's working.** When a workspace has monitors or test runs, Home adds a **Monitors** card (last result of each, paused ones marked) and a **Recent test runs** card (passed / failed, opens the run).
- **Compare a request across environments.** A new button next to **Send** sends the request with two environments and shows what differs: status, time, headers and every changed JSON field. From the terminal, `testpion env diff <a> <b> --request <name>`; for AI agents, `compare_request_across_environments`.
- **Checks from the response.** Click a key in a JSON response to copy its JSONPath or add a check on it to the request's Tests: equals its current value, exists, has its type, or (for arrays) its length / not empty. Works in the REST and GraphQL views.
- **Recently deleted.** Deleted collections and environments stay restorable for 30 days (a git-ignored `trash/` folder in the workspace): **Recently deleted** in the Collections and Envs lists, or `testpion trash list|restore|empty`. A restored environment keeps its secret values; a restored item never replaces one with the same name.
- **Keyboard shortcuts list.** Press `?` (outside a text field), use **Help ▸ Keyboard Shortcuts** or the command palette to see every shortcut, with the right modifier key for your platform.
- **Icons on every menu.** The application menu (File, Edit, View, Window, Help) has an icon on every item, in the same style as the rest of the app, and follows the light or dark system theme. The command palette shows an icon for each command. Right-clicking a text field (the URL bar, any input) now opens an Undo / Redo / Cut / Copy / Paste / Select All menu.
- **Trusted certificates.** **Settings ▸ Certificates** lets HTTPS trust the operating system's certificate store (for corporate TLS inspection) and extra CA certificates (PEM, with name, issuer and expiry shown). The CLI takes `TESTPION_USE_SYSTEM_CA=1` and `TESTPION_CA_FILE`. Settings now refuse a malformed certificate or proxy URL instead of saving it.
- **Fixes from a first-run pass over the examples.**
  - WebSocket messages and Socket.IO events now resolve `{{variables}}` (including `{{$guid}}` and the like) before they are sent. They used to go out literally.
  - A saved gRPC request without `.proto` files describes its service through server reflection as soon as it is opened, so **Invoke** works straight away. Descriptors from the previously open request no longer carry over, and reflecting no longer marks the request as edited.
  - AI Lab no longer marks a prompt's own input variables (`{{message}}`) as unknown, and suggests them in autocomplete.
  - The Collection Runner's "5 requests × 1 iteration" line no longer wraps one word per line.
- **Proxy settings.** **Settings ▸ Proxy**: use `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` (the default), a custom proxy with a bypass list and optional credentials (the password is kept in the secret store), or no proxy. It covers requests, `pm.sendRequest`, OAuth token calls, AI providers, MCP over HTTP, datasets, and WebSocket and Socket.IO connections; a request's own proxy still wins. The CLI now honours the proxy environment variables (`TESTPION_NO_PROXY=1` turns that off).
- **Import from Insomnia, Bruno and Hoppscotch.** Insomnia exports (v4 JSON, v5 YAML) with their environments, Bruno collection exports with environments, and Hoppscotch collections: folders, requests, bodies, headers, parameters, auth (bearer, basic, digest, API key, OAuth 1/2, AWS) and variables (`{{ _.x }}` and `<<x>>` become `{{x}}`). Their scripts come over as comments. Imports no longer replace an environment you already have (Postman environments included): a clash is added as *Name (imported)*.
- **Compare environments.** **Compare** in the Envs view shows two environments side by side: variables missing on one side, different values, disabled variables and secrets set on one side only (secret values are never shown). `testpion env diff` does the same from the terminal (exit 1 when they differ, handy in CI), and AI agents get `compare_environments`.
- **Publish collection docs as HTML.** The collection **Docs** tab has **Export HTML**: one self-contained web page with a searchable sidebar, copy buttons and light/dark themes, ready to host or share (`testpion docs --html` from the terminal). HTML in descriptions is shown as text, links are limited to http(s), and secrets are masked.
- **Run in CI.** TestPion writes the pipeline file that runs a suite, a collection (or some folders) or all tests on every push: GitHub Actions, GitLab CI, Azure Pipelines or Jenkins. It installs the TestPion CLI pinned to your version, publishes JUnit results, keeps the reports, and lists the CI secrets to create (never their values). Open it from the Tests view, a collection's menu (**Run in CI…**) or the command palette; from the terminal it is `testpion ci`, and AI agents get `ci_config`.
- Docs: the CI/CD page no longer says `npx testpion` (the CLI isn't on npm); it shows how pipelines install it.
- **WebSocket and Socket.IO tests.** A test with `type: websocket` (or `socketio`) connects, sends messages or emits events in order, listens, and checks what came back: `$.received[0]`, JSON fields of replies, `contains` on the text, `status: 101`. A connection that fails is an error with the reason. The examples workspace tests two public echo servers.
- **Examples workspace, ready on first launch.** New installations open **TestPion Examples**: REST (httpbin, JSONPlaceholder with scripts and chaining, Swagger Petstore with an OpenAPI contract check), GraphQL (Countries, Rick and Morty), gRPC through server reflection (grpcb.in), WebSocket echo servers, a live Server-Sent Events stream (Wikimedia), MCP servers over HTTP (Petstore MCP, DeepWiki) and an offline MCP mock, AI prompts, an evaluation, safety, RAG and an agent test on an offline demo model, two test suites and a paused monitor. All of it uses free public APIs; nothing to set up. Existing users can open it from **Help ▸ Open Examples Workspace** or the Home page. It is also in the repository (`examples/public-workspace`) for the CLI.
- MCP mocks fill `{{args.name}}` inside `json` responses too (a string that is only a placeholder keeps the argument's type).
- **Monitors.** Run a collection, or some of its folders, on a schedule (every minute to every 7 days) and get a notification when it starts failing or recovers. The new **Monitors** view shows each monitor's last result, success rate, run times, next run and every run (open it in Tests). Start one from the view, a collection or folder menu (**Monitor on a schedule…**) or **File ▸ New ▸ Monitor**. Monitors are saved in the workspace and run while the app is open; `testpion monitor start` runs them on a server and `testpion monitor run --due` from cron. AI agents get `list_monitors`, `monitor_results` and `run_monitor`.
- **Response-time trend.** A saved request's response **History** tab starts with a chart of its recent response times (median, p95 and slowest), with failed responses marked in red. Hover a point for its time, status and when it was sent; click it to open that response. The same numbers are available from `testpion history stats --json` and the `response_time_stats` MCP tool.
- **File menu.** New ▸ (HTTP request, GraphQL query, gRPC request, WebSocket / Socket.IO connection, MCP server, collection, environment, workspace), Open Workspace Folder, Import (Ctrl+O), Export ▸ (collection as Postman v2.1, current environment, workspace), Save (Ctrl+S) and Settings (Ctrl+,), next to the tab commands. The same commands are in the command palette.
- **Search finds saved items.** Global search (Ctrl+Shift+F) also finds saved WebSocket connections, gRPC requests and AI prompts (by name, folder, URL, method or prompt text) and opens them.
- **Warning for secrets typed into saved items.** Saving a WebSocket connection, gRPC request or AI prompt with a credential typed in (an `Authorization` header, a token in the auth payload …) instead of a `{{variable}}` now says which field it is, since saved items are workspace files that may be shared.
- **OAuth 1.0 auth.** OAuth 1.0a (HMAC-SHA1, HMAC-SHA256, PLAINTEXT) signs each request when it is sent, with the parameters in the Authorization header or the query string; round-trips through Postman collections.
- **Socket.IO.** The WebSocket view has a **Socket.IO** mode: connect to a namespace (with path, auth payload and headers), see every event by name, emit events with JSON arguments and wait for acknowledgements. The demo servers include a Socket.IO namespace (`http://127.0.0.1:4015/chat`). From the terminal, `testpion ws <url>` sends messages or emits events and prints the replies; AI agents get the `realtime_exchange` MCP tool.
- **gRPC: saved requests and history.** The gRPC view has a **Saved requests** list with folders, and every call appears in History (filter *grpc*, double-click to open it again).
- **Editor help everywhere.** Code editors now autocomplete `{{variables}}` (with their value and scope, secrets hidden), show defined variables in blue and unknown ones in red with a wavy underline, and explain a variable on hover. Scripts get ready-made `pm.*` / `tp.*` snippets (tests for status, JSON fields, headers, body text, JSON Schema and response time; setting variables; `pm.sendRequest` …). JSON editors with a schema complete and validate as you type: MCP tool arguments (raw JSON) from the tool's input schema, gRPC messages from the proto message type. Header, param and form values in tables highlight and autocomplete `{{variables}}` too, and header values suggest common values.
- **gRPC certificates.** Custom CA certificates and client certificates for mutual TLS (app: gRPC **Settings**; the private key is never saved with the draft, use a secret `{{variable}}`), also for server reflection. TLS to an IP address works.

## 0.8.0 — 2026-09-29

- **Folders for MCP servers, WebSocket connections and AI prompts.** Like the REST collections: the MCP server list, the new **Saved connections** list in the WebSocket view and the new **Saved prompts** list in the AI Lab Playground group items in folders (new folder, rename, move to folder, drag and drop, duplicate, delete, right-click menus). WebSocket connections (URL, subprotocols, headers, message) and AI prompts (model, parameters, prompt, variables, structured output, evaluators) can now be saved and reopened; they're stored in the workspace's `library/` folder. New docs page: WebSocket.
- **UI fixes from a hands-on pass (MCP and AI first).** MCP: executing a tool with required arguments left empty now says which ones (with *Execute anyway* to test the server's validation); a single result or resource fills the panel instead of a small fixed box; prompts show their messages as a conversation (JSON one click away) and an empty state before the first call. AI Lab and Evaluations keep their results, tabs and selected run when you switch tabs or views; empty Top P / Max tokens / Seed fields say what they mean; the evaluation settings no longer overflow a narrow pane. Raw text views wrap long lines at the width of the view. Smaller fixes: the environment colour picker lines up with the name, the WebSocket subprotocols field is readable, and Home mentions gRPC and WebSocket.
- **MCP results stay put, with display options.** A tool's result (and arguments, assertions, the resource you read and prompt output) is kept while the app runs: switching the Tools / Resources / Prompts tabs, another tool, another server or another view no longer empties it, and each tool keeps its own last result. Tool output can be shown **Pretty** (JSON as a tree), **Raw** (searchable text) or as rendered **Markdown**, copied, or saved to a file.
- **Fixed: WebSocket connection errors were empty.** A failed connection now says why: the server's name doesn't resolve (as with the retired `echo.websocket.events`), nothing listens on the port, the server answered with HTTP (e.g. 401 or 404) instead of opening a WebSocket, or `wss://` was used for a server without TLS. The reason and suggestions stay in the message list, not only in a toast.
- **gRPC.** A new **gRPC** view calls services described by `.proto` files (imports and Google's well-known types resolve): unary, server-streaming, client-streaming and bidirectional methods, with example messages, metadata, TLS (`grpcs://`) and deadlines. Streamed responses appear live, and **Stop** keeps the messages received so far. The demo servers include a gRPC service (`127.0.0.1:4014`). Servers that offer gRPC server reflection work without `.proto` files (**Use server reflection**, or leave the protos out in tests, the CLI and MCP). gRPC calls can also be tests (`type: grpc`, with a `grpc-status` check and JSONPath assertions on the response), are available from the CLI (`testpion grpc`) and to AI agents (the `grpc_call` MCP tool).
- **OpenAPI contract testing.** A new `openapi` check verifies a response against the API's OpenAPI 3 or Swagger 2 document: the operation is found from the request (server base paths, path templates), and the status, content type and body schema (`$ref`, `nullable`, enums, formats) must match what is documented, with every violation listed. Available in the app (**Matches OpenAPI contract**), in test files and from the CLI. Importing an OpenAPI document now keeps it in `specs/` and adds this check to every request, so running the imported collection tests the API against its contract.
- **Server-Sent Events, event by event.** `text/event-stream` responses (live feeds, streaming LLM APIs) are shown live as a table of events (time, type, id, data), with a detail view (JSON as a tree) and a filter. The stream stays open past the request timeout, **Stop** keeps the events received so far, and the MCP `send_request` tool returns the parsed events to AI agents.
- **AWS Signature and Digest auth.** Two new auth types, as in Postman. *AWS Signature* (Version 4) signs requests to API Gateway, S3, Lambda function URLs or any AWS API when they are sent, with optional session tokens for temporary credentials. *Digest* answers the server's challenge (MD5 or SHA-256). Both import from Postman collections and from cURL (`--aws-sigv4`, `--digest`), export back to Postman, and keep their secrets redacted.

## 0.7.0 — 2026-09-29

- **Faster startup.** The code editor (Monaco, several MB) now loads the first time an editor is shown, and in the background right after startup, instead of before the first screen: the startup bundle went from 1.8 MB to 0.3 MB.
- **Sturdier RPC for the browser version (and the planned online version).** The web bridge rejects malformed or oversized (over 64 MB) requests with a clear error instead of stopping, keeps non-ASCII text intact in large requests, compares its access token in constant time, and every error from the desktop app and the bridge keeps its kind and suggestions.
- **Internal: easier to extend.** The desktop backend's RPC methods and the CLI's commands are split into one module per area (`apps/desktop/backend/handlers/`, `packages/cli/src/commands/`), with a first test of the backend's RPC surface.
- **Updates found while the app stays open.** The desktop app now also checks for a new release every 6 hours while it runs, not only at startup, so people who keep it open for days still get fixes. A version you postponed with **Later** isn't offered again until the next start.
- **MCP mock server.** Fake MCP servers for testing AI agents and MCP clients without the real server or its side effects: tools with canned responses (matched on arguments, with `{{args.x}}` templates), resources and prompts in a `*.mcp-mock.yaml` file. Record one from a real server with **Save as mock** in the MCP view (tools, resources, prompts and the calls you made, secrets redacted), use it in the app as a server with the **Mock** transport, or serve it to agents with `testpion mock-mcp <file>` (stdio, or `--http`).
- **Colours from the logo, and a visible text cursor.** The interface now uses the logo's palette: navy-tinted surfaces, its electric blue as the accent, the blue → violet gradient for primary actions and its magenta for AI. The text cursor in every text box (the URL bar included) is the logo's blue on the light theme and cyan on the dark theme; before, it could be hard or impossible to see. Code editors use the same colours.
- **Visualizer charts.** `pm.visualizer` templates can now run scripts, like in Postman: load Chart.js (or another library) from cdn.jsdelivr.net, cdnjs or unpkg and read the data with `pm.getData()` / `tp.getData()`. Visualizations run on an isolated origin (`tpviz://`) in a sandboxed frame with no network access, so they can't reach the app or send data anywhere.
- **GraphQL mock server.** Answers any valid query against a schema with fake, correctly typed and deterministic data (plausible emails, names, URLs, dates, prices …), with real validation errors and introspection. Start it from the GraphQL view (**Mock**, after **Introspect**) or with `testpion mock-graphql --schema schema.graphql` / `--endpoint <url>`; fix values per type with overrides.
- **Tidier Tests, Load, Traces and Evaluations screens.** Metric cards sit in an even grid (compact in run results) with readable score names (*Context precision* instead of *score · context-precision*); run results show coloured pass / fail pills and more of each test name; the report **Export** menu has icons; trace durations and the trace header no longer wrap; the Evaluations **Run** button is no longer cut off.
- **Network policy for shared and hosted use.** `TESTPION_BLOCK_PRIVATE_NETWORKS=1` (or `testpion mcp-server --block-private-networks`) makes every outbound connection (requests and their redirects, `pm.sendRequest`, GraphQL, WebSocket, MCP over HTTP, AI providers, remote datasets) refuse localhost, private networks and cloud metadata addresses, checked after DNS resolution and at connect time; `TESTPION_ALLOW_PROCESSES=0` stops local MCP servers from starting. Off by default on the desktop.
- **Works without native file dialogs** (the browser version today, the planned online version later). Import, *Save response*, report export and viewing, workspace export and Collection Runner data files use the browser's file picker and downloads when the app has no native dialogs; *Open folder* asks for the folder's path. The desktop app still uses its native dialogs.
- **Cookies for WebSocket and MCP.** WebSocket handshakes send the workspace cookie jar's cookies (so a session from a login request works), and MCP servers over Streamable HTTP or SSE send and receive cookies through the jar.
- **Mock servers match on the request body.** Among examples of the same request, the one saved with the same body (JSON in any key order, a JSON subset, or form fields in any order) wins, so one endpoint can answer *Success* or *Wrong password*. Postman's `x-mock-match-request-body: true` and `x-mock-match-request-headers: a, b` headers make matching strict.
- **Convert a collection's scripts between `pm.*` and `tp.*`.** Right-click a collection (or **⋯**): **Convert scripts to tp.\*** / **to pm.\***, with a preview of how many scripts change. CLI: `testpion scripts convert --to tp|pm [--collection] [--dry-run] --json`.
- **Response history and compare.** Saved requests get a **History** tab in the response panel: earlier responses, newest first. View any of them, or compare two to see exactly what changed: status and time, header changes (ignoring headers such as `date` that change every time) and a field-by-field body diff with JSON paths (`$.items[2]` added, `$.total` 2 → 3), or a line diff for text. For agents and scripts: `testpion history list|diff --json` and the MCP tools `request_history` and `compare_responses` (sensitive values masked).

## 0.6.3 — 2026-09-29

- **Fixed: the HTTP method couldn't be changed** in the desktop app (the native drop-down didn't open properly). The method is now picked from TestPion's own menu, with each method's colour, and **Custom…** for other methods.
- **Copy a request from the collection tree.** The request menu (right-click or **⋯**) has **Copy URL**, **Copy as cURL (bash)**, **cURL (cmd)**, **PowerShell**, **fetch** and **More code snippets…**, with variables resolved from the active environment. Right-click now opens the menu on any request.
- **One design for every dialog.** All confirmations use TestPion's dialog instead of the operating system's plain boxes: a tone icon (info, question, warning, danger, success), a clear message and detail, and buttons that say what they do (**Delete collection**, **Discard changes** …). The update progress box uses the same design.
- **Icons on every menu item**, and menu labels line up.
- **`tp.*` scripts.** Scripts can use `tp` (TestPion's name) or `pm` (Postman's) for the script API; they are the same object, so either works, even mixed in one script. Snippets and the editor's hints use `tp`, and autocomplete knows both. Postman imports keep `pm.*`; exports to Postman convert `tp.*` to `pm.*` so Postman and Newman can run them (only code is changed, not strings or comments).

## 0.6.2 — 2026-09-29

- **The TestPion logo everywhere, no more "T".** The app, taskbar, title-bar and desktop-shortcut icon, the macOS and Linux icons and the website favicon now show the TestPion name ("Test" over "Pion", with the sparkle). The Windows installer shows the TestPion wordmark in its header and on the welcome and finish pages.
- **Close all request tabs from the File menu.** New **File** menu items: **New Request Tab** (Ctrl/Cmd+T), **Close Tab** (Ctrl/Cmd+W), **Close Other Tabs** and **Close All Tabs** (Ctrl/Cmd+Shift+W), also in the command palette and a new **⋯** menu at the right end of the tab bar. Pinned tabs are kept. On macOS, Close Window moves to Cmd+Option+W.
- **New Design page** in the documentation: principles, brand, colours, layout, components, the core architecture and the life of a request, with diagrams.

## 0.6.1 — 2026-09-29

- **Fixed: updates failing with `net::ERR_CONNECTION_RESET`.** The updater tried a "differential" download (many byte ranges of the new installer in one request), which GitHub's release download servers now reject. It now always downloads the whole installer (still verified with its SHA-512 checksum), retries twice when the connection drops, and if it still fails offers **Try Again** or **Download from Website** instead of a bare error.
- **Fixed: garbled release notes in the update dialog.** The notes arrive as HTML; the dialog showed tag fragments such as `<li<strong`. It now lists the headline of each change.
- **The TestPion wordmark replaces the T** in the app's top bar, the website's nav bar and the website's home page. The square T remains only as the app icon and favicon.

**If you're on 0.5.1 and the update fails:** download `TestPion-0.6.1-windows-x64-setup.exe` from the download page and run it; it installs over your current version and keeps your workspaces, settings and secrets.

## 0.6.0 — 2026-09-29

- **FluxPion is now TestPion.** New name for the app, the `testpion` CLI (`fluxpion`, `protopion` and `protolens` still work as aliases), the `@testpion/*` packages, a new logo (a gradient **T** with the sparkle) and wordmark, the documentation site (https://nasimuddin-dev.github.io/testpion/) and the GitHub repository (nasimuddin-dev/testpion). Nothing to do when upgrading: the app updates in place and keeps its settings and saved secrets, the data folder `~/.fluxpion` moves to `~/.testpion`, `FLUXPION_*` variables still work, and FluxPion workspace exports still import.
- **Update checks are easier to diagnose.** Every update check and failure, and the updater's own messages, are written to the application log (Logs panel), and *Check for Updates* shows the actual reason when a check fails. Auto-update itself was working: there had been no release since 0.5.1, so there was nothing newer to install.
- **Friendlier workspace switcher.** Search, each workspace's folder, a *current* marker, and a **⋯** / right-click menu per workspace: Open, Rename, Duplicate, Show in folder, Export and Delete. Rename, duplicate and export work for any workspace, not only the open one. New *Workspaces* docs page.
- **Fixed: deleting a workspace.** The old flow silently did nothing when the typed name didn't match exactly, and it left out the open workspace. A delete dialog now shows the folder and what it holds, accepts the name in any case, deletes the open workspace after switching to another, retries when Windows locks a file, and only unregisters folders you opened yourself (their files stay). CLI: `testpion workspace list --json`, `workspace rename`, `workspace delete --yes`.
- **AI-agent access to the new features.** The `testpion mcp-server` has three new tools: `parse_request_snippet` (cURL / fetch / PowerShell → request), `save_request` (save a snippet or request into a collection and folder) and `reorder_environments`. `send_request` accepts a `snippet`, and run results now include script logs and the `pm.visualizer` rendering. On the command line, `testpion import` accepts a copied request from a file or stdin, `testpion env list` / `env order` read and set the environment order, and these commands take `--json`. The Import dialog accepts pasted cURL / fetch / PowerShell too. Everywhere, secrets in a copied request are replaced by `{{variables}}` and listed, never written to workspace files.
- **Postman Visualizer (`pm.visualizer.set`).** A test script can render the response as HTML with a Handlebars template; the response body then opens on **Visualize**. Templates are rendered by the engine, sanitised and shown in a sandboxed frame (no scripts). The example **List patients** request shows the patients as a table, and the Snippets list has a starter template.
- **MCP and WebSocket in the Console.** The Console now also logs MCP server connections, tool calls (arguments and result), resource reads and prompts, and WebSocket connects (handshake headers), sent messages and closes (duration and sent/received counts), all redacted like HTTP requests.
- **Fixed: request tabs no longer need a horizontal scrollbar.** When there are more tabs than fit, the tab bar shows the pinned and most recently used tabs, and a **+N** dropdown lists the rest (like Postman and VS Code), with **Close N hidden tabs**. Tabs have an equal width and the active tab is marked with the brand colour.
- **Friendlier design.** A new look built on the current shadcn/ui style (React 19, Tailwind CSS v4, Radix UI): OKLCH colour tokens with the TestPion blue → violet brand as the accent, layered surfaces (top bar and navigation rail, sidebars, work area and popovers are now visually distinct), a clearer active item in the navigation rail, coloured method pills (GET, POST …) in the request tree, tabs, history and runner, gradient primary buttons and tab indicators, rounded pill badges, softer menus and dialogs, and friendlier empty states. The Home view has a greeting, the active environment, colour-coded quick actions and uses the full window width. Both dark and light themes are updated.
- **Paste a request from the browser.** Copy a request in the browser devtools Network tab with **Copy as cURL (bash)**, **Copy as cURL (cmd)**, **Copy as fetch**, **Copy as fetch (Node.js)** or **Copy as PowerShell**, and paste it into the URL bar or anywhere in the REST view: TestPion builds the request (method, URL, params, headers, cookies, body and auth). Pasting outside the URL bar fills an unchanged new tab or opens a new one named after the method and path. cURL commands copied for Windows `cmd` (with `^` escapes) now import correctly too.
- **Reorder environments.** Drag environments (or press Alt+Up/Down) in the Environments view to set their order; the environment picker, Home view and sidebars follow it. The order is stored in each environment file.
- **Fixed:** workspace search (Ctrl/Cmd+Shift+F) now opens right under the top-bar search box instead of floating in the middle of the window.
- **Fixed:** in the dark theme, the environment picker's dropdown list (and other native dropdowns) showed light text on a white background.

## 0.5.1 — 2026-09-27

- **New FluxPion logo and icon.** The app icon (Windows, macOS and Linux, all sizes), the in-app logo, the website logo and favicons, the README banner and the link preview image now use the FluxPion brand: the gradient **F** with a sparkle, and the *Connect every protocol* wordmark. `npm run icons -w @fluxpion/desktop` regenerates every size from `build/logo.svg` and `build/wordmark.webp`.

## 0.5.0 — 2026-09-27

- **ProtoPion is now FluxPion.** New name for the app, the `fluxpion` CLI (`protopion` and `protolens` still work as aliases), the `@fluxpion/*` packages, the documentation site (https://nasimuddin-dev.github.io/fluxpion/) and the GitHub repository (nasimuddin-dev/fluxpion). Nothing to do when upgrading: the app updates in place and keeps its settings and saved secrets, the data folder (`~/.protopion` or `~/.protolens`) moves to `~/.fluxpion`, `PROTOPION_*` / `PROTOLENS_*` variables still work, and workspace exports from ProtoPion and Protolens still import. On macOS, secrets saved in the Keychain may need to be entered again.

## 0.4.0 — 2026-09-27

- **Protolens is now ProtoPion.** New name for the app, the `protopion` CLI (`protolens` still works as an alias), the `@protopion/*` packages, the documentation site (https://nasimuddin-dev.github.io/protopion/) and the GitHub repository (nasimuddin-dev/protopion). Nothing to do when upgrading: the app updates in place and keeps its settings and saved secrets, the data folder `~/.protolens` moves to `~/.protopion`, `PROTOLENS_HOME` and `PROTOLENS_SECRET_*` variables still work, and workspace exports from Protolens still import. On macOS, secrets saved in the Keychain may need to be entered again.

## 0.3.1 — 2026-09-27

- **Fix:** importing a Postman collection from the workspace menu failed with "Not an FluxPion workspace export". The menu item is now **Import…**: a workspace export still opens as a new workspace, and Postman collections and environments, OpenAPI and HAR files are imported into the open workspace. The file picker also accepts `.yaml`, `.yml` and `.har`.

## 0.3.0 — 2026-09-27

- **Favorite requests.** Choose **Add to favorites** in a REST or GraphQL request's ⋯ menu. The star next to **Filter requests** shows only favorites, with their folders kept for context. Favorites are saved in the collection.
- **Collection tree:** requests with saved examples get a chevron that lists the examples (status and name) under the request; clicking one opens the request.
- **Console:** GraphQL operations sent from the GraphQL view appear in the Console, badged **GraphQL**, with the redacted query, variables, response and failures. `pm.sendRequest` calls made by runs (test runner, Collection Runner) are listed under their request and recorded as `sentRequests` in the run results.
- **Faster start-up:** tool views load on demand instead of all at launch.
- **Fix:** the last request tab could not be closed; closing it replaced it with a new "Untitled request". Closing every tab now leaves an empty editor with **New request** and **Describe with AI**, which is also kept after a restart.

## 0.2.0 — 2026-09-27

Postman parity: most of Postman's day-to-day features, plus AI help and an MCP server for AI agents. Workspaces from 0.1.0 open unchanged.

- **Folder scripts and variables.** **Edit folder** (in a folder's ⋯ menu) sets pre-request and post-response scripts, variables and auth for every request inside. Scripts run collection → outer folders → folder → request, in tabs, the Collection Runner and the CLI. Inner folder variables win, and request and data variables win over folder variables. Folder scripts and variables round-trip through Postman v2.1.
- **`pm.sendRequest`.** Scripts can send HTTP requests (URL or Postman request object, raw or URL-encoded bodies) and use the response in a callback, including chained requests. Requests share the run's cookie jar, respect timeouts and cancellation, are limited to 20 per script, and are listed in the Console. Monaco typings and a snippet are included.
- **AI help in the request builder.** **Describe a request** turns plain words into a request in a new tab, using variable names but never values. **Generate tests** appends AI-written `pm.test` checks, labelled as AI-generated, to the Post-response script. **Explain** on 4xx/5xx responses opens the assistant with the likely cause and fix. Model output is parsed and validated, and nothing runs until you choose to.
- **For AI agents.** `fluxpion mcp-server` serves a workspace to AI agents (Claude Code, IDE assistants …) over MCP with seven tools: list collections, requests and environments, read a request or the collection docs, send a request (saved or ad hoc) and run a collection. Output is redacted, variable values are never listed, production environments need `--allow-production`, and `--read-only` removes sending. The docs site publishes `llms.txt`.
- **Postman-like sidebar.** The REST view's sidebar has Collections, Environments (click to activate, edit, create) and History (grouped by day, click to open) panes, and friendlier empty states.
- **Home and environment quick look.** A new **Home** view, which the app opens on the first time, has quick actions (new request, GraphQL, import, new collection, MCP, AI, assistant, docs), recent requests, collections (with run) and environments (click to activate), plus keyboard shortcuts. An eye button next to the environment selector shows the active environment's and the global variables with initial and current values, secrets masked.
- **Tabs and history.** Request tabs have a right-click menu: pin (pinned tabs stay first and survive bulk closes), duplicate, close, close others, close to the right and close all, with one confirmation for unsaved changes. History is grouped by day (Today, Yesterday, weekday, date), and double-clicking an entry reopens it.
- **Console.** A Postman-style console in the bottom panel (status bar **Console** or Ctrl+Alt+C). It lists every request (from tabs and runs) with status, time and size, shows script `console.log` output under each request, and expands to request and response headers and bodies. It has All / Errors / With logs filters and search. Everything is redacted, including values echoed back by the server, and nothing is written to disk.
- **Export to Postman v2.1.** Collections export as Postman v2.1 (folders, requests, params, path variables, headers, all body types, bearer/basic/API key/OAuth 2.0 auth, scripts, variables, descriptions, examples and settings), and environments as Postman environments (secret values never included). Status assertions become `pm.test`s, and anything Postman can't hold is listed. Available from the Export menus and as `fluxpion export` / `fluxpion export-environment`. The Postman importer now also reads collection-level scripts, path variables, OAuth 2.0, GraphQL and file bodies, and the redirect/TLS settings, so export and import round-trip.
- **Examples (saved responses).** Save a response as a named example of a request with **Save as example**. Browse, rename and delete examples in the request's new **Examples** tab. Examples are stored in the collection file with sensitive headers, JSON fields and secret values masked. Postman imports bring saved responses in as examples, and request descriptions too.
- **Documentation.** Each request has a **Docs** tab for Markdown with a live preview. The collection's **Docs** tab (formerly *Overview*) renders the whole collection as one page: description, table of contents, and every request's URL, auth, parameters, headers, body and examples, with sensitive values masked. **Export Markdown** saves the page, and `fluxpion docs <collection>` writes the same from the CLI. Markdown is sanitised before it is shown.
- **Mock servers.** A collection's **Mock** tab serves its saved examples on localhost. It matches method and path (`:id` / variable segments, literal paths first, flexible ids), picks examples with `x-mock-response-name` / `x-mock-response-code`, adds CORS headers, logs requests live and follows example changes. The same is available from the CLI as `fluxpion mock <collection>`, which also accepts Postman collection files.
- **Cookie jar and cookie manager.** Each workspace has a cookie jar. Cookies from `Set-Cookie` responses are stored, including those set during redirects (login flows), and sent with later matching requests, following RFC 6265 domain, path, `Secure` and expiry rules. A request's own Cookies tab still wins for the same name. A **Cookies** dialog (cookie button next to Send) lists cookies by domain and lets you add, edit, delete and clear them. The jar is kept on this machine only, encrypted with the OS credential store, and is never written to workspace files. Scripts get `pm.cookies.jar()` (`get`, `getAll`, `set`, `unset`, `clear`), and `pm.cookies` now includes jar cookies in runs too. The HTTP and GraphQL requests of a run share one jar.
- **`fluxpion run-collection`** (Newman equivalent). Runs a workspace collection, or a FluxPion or Postman v2.1 collection file, with Newman's option names: `-e` (environment name or Postman environment file), `-d`/`--iteration-data`, `-n`/`--iteration-count`, `--delay-request`, `--folder`, `--bail`, plus reporters, baselines and traces. `--cookie-jar` and `--export-cookie-jar` load and save cookies as JSON, and Newman's cookie jar files are accepted. Fixed a Windows crash of the CLI at exit.
- **Collection Runner.** Runs a collection or folder in order, with iterations, CSV/JSON data files (`pm.iterationData`), a delay, a request checklist, "Keep variable values" and "Stop on first failure". Supports `pm.execution.setNextRequest`, `postman.setNextRequest` and `pm.execution.skipRequest()`. Collection-level scripts run before each request's scripts.
- **Postman `pm.*` scripting API** in the sandbox: `pm.test`, chai-style `pm.expect`, `pm.response`, `pm.request`, variable scopes, `pm.iterationData`, `pm.info`, `pm.cookies`, CryptoJS, `btoa`/`atob` and the legacy `tests[]` / `postman.*` globals. Pre-request scripts can change the outgoing request. Values set by scripts are kept as local "current values" (sensitive ones encrypted), never in workspace files. A Scripts panel with snippets and `pm` typings.
- **Request builder.** Paste a cURL command into the URL bar to import it. Code snippets in 15 languages and tools, with secrets masked by default. Path variables (`/users/:id`), a query string that stays in sync with the Params table, bulk edit for key/value tables, variable autocomplete and a Beautify button for JSON and XML bodies.
- **UI.** The desktop app was redesigned on Radix UI and Tailwind (accessible dialogs, menus, tooltips and toasts, refreshed light and dark themes). Name prompts use an in-app dialog, which fixes saving requests when a workspace has no collections.

## 0.1.0 — 2026-09-26

First implementation of the FluxPion SRS (Phases 0–8, local-first):

- Core engine (`@fluxpion/core`): HTTP, GraphQL, MCP (stdio, Streamable HTTP, SSE) and WebSocket adapters; OpenAI-compatible, Azure OpenAI, Anthropic, Gemini, Ollama and mock providers; agent loop; variables with scope precedence; QuickJS script sandbox; assertion and evaluator engine (deterministic, heuristic, semantic, LLM-as-judge, RAG, agent, safety); tracer; streaming runner with retries, dependencies and checkpoints; reports; regression baselines; load testing; workspace storage with migrations, SQLite metadata and encrypted secrets; OpenAPI, Postman and HAR importers.
- Desktop app (Electron + React): REST, GraphQL, WebSocket, MCP, AI Lab, Evaluations, Tests, Load, Traces, Collections, History, Environments and Settings views; command palette; global search; AI assistant.
- CLI (`fluxpion`): `test`, `run`, `load`, `import`, `workspace`, `mcp` and `report` commands, with CI exit codes and JUnit, JSON, HTML and Markdown output.
- Installers: Windows (installer and portable), macOS (Apple Silicon and Intel `.dmg`) and Linux (AppImage, `.deb`, `.rpm`), built by the release workflow.
- Website and documentation at https://nasimuddin-dev.github.io/fluxpion/, with download page, installation guides, features, FAQ and roadmap.
- Example workspace, demo servers and a benchmark.
