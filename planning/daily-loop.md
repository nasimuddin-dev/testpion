# Daily development loop

A log of the two-hour loops that run by themselves (13:00 and 01:00). Newest first. Each one: research, one or two small
features, review, regression, documents, push to main. No releases.

## Where things stand

**Areas reviewed by the loop** (the reviews before it: `review-2026-12-17.md`, last section, says what that one skipped):

| Area | Date | Found |
|---|---|---|
| `runner/sql-exec.ts` (read-only SQL guard, SQLite worker) | 2026-12-27 | names in Unicode escapes got past the function list (PostgreSQL) |
| `import/arazzo-export.ts`, `import/arazzo.ts` (first half: expressions, criteria, finding operations) | 2026-12-27 | wrong operation for an exact path, crashes on a stray `%`, long-form `extract` written as `[object Object]` |
| `import/arazzo.ts` (second half) | 2026-12-28 | `__proto__` in a replacement changed every object, two workflows in one file name, a header name could add lines to a script, path values not encoded, `x-testpion` keys ignored |
| `openapi/fuzz.ts`, `fuzz-stateful.ts` | 2026-12-28 | false findings for fields of several types, a huge `maxItems` used up the memory, a body with `type: text` misread in generated tests; nothing in `fuzz-stateful` |
| `openapi/overlay.ts`, `util/json-ref.ts` | 2026-12-28 | YAML anchors: a change reached every place that shares one; a `%` in a schema name stopped the reader |

| `runner/flow-edit*.ts` | 2026-12-28 | removing or copying several steps without a name took the wrong ones, their followers waited for another step afterwards, a `when:` left without its condition, two pasted steps with one id |
| `openapi/spec-patch.ts` | 2026-12-28 | a second `200` response for an enum value, null lost when a type changed, Swagger 2 responses in the form of OpenAPI 3, `components/responses` not found |
| `import/jmx-import.ts` | 2026-12-29 | assertions and extractors on headers read `{}`; "not" with several texts passed when one was there; `(?i)` stopped the script; `${x}` in a text was never filled in; encoded values encoded twice; an imported rate reported as missing; *expect null* lost; `${PROTO}` in lower case |
| `ai/tasks` (runner, registry, the three RAG tasks), `ai/structured.ts` | 2026-12-29 | a suggested *equals null* lost its null and always failed; a test that starts with a comment was put inside a second test that always passes; a good JSON answer lost when its repair was cut off or broke the schema; JSON after a bracket in prose not found; notes of a discarded answer shown |
| `openapi/design.ts` | 2026-12-29 | a `%` in a schema name stopped the Design tab; a reference that spells the name another way was missed on rename and delete; moving an operation lost shared path parameters |
| `asyncapi/outline.ts`, `asyncapi/contract.ts`, `import/asyncapi.ts` (reading) | 2026-12-29 | messages without a name shown as one; a channel with a `/` in its id lost its direction and, on import, its messages |
| `import/save-request.ts` (secrets of a request that is saved) | 2026-12-29 | a Hawk key, private keys, custom auth headers and secrets in the address were written to the file; the token URL and `Bearer {{token}}` were replaced; a JSON body was laid out anew and lost digits of long numbers |
| `import/asyncapi-export.ts` | 2026-12-29 | names that look alike mixed up; the second server of a topic, a second message of one name lost; the password in a broker's address exported |
| `load/access-log.ts`, `load/access-log-replay.ts` (reading) | 2026-12-29 | `author=` taken for a credential |
| `ai/context.ts` | 2026-12-29 | the query values of a path were sent at the level *metadata* |
| `protocols/http/oauth-callback.ts`, and how each local server reads an address | 2026-12-29 | a request for `//` ended the process while a sign-in waited |
| `import/curl.ts`, `import/graphql-sdl.ts` | 2026-12-30 | long numbers of a JSON body changed; `-G --data-urlencode` split at `&`; `;type=` taken into a form value; line breaks inside quotes lost; nothing in `graphql-sdl` |
| `import/bru-export.ts` | 2026-12-30 | headers of the collection and folders, folder texts and file bodies left out; two files with one name; an unknown auth dropped without a note |
| JSON laid out for reading (all `JSON.stringify(JSON.parse(…))`) | 2026-12-30 | long numbers changed in the Pretty view, Beautify, documentation; Beautify refused `"{{x}}"` |
| `debugger/har.ts`, `har-file.ts`, `protocols/http/fast-send.ts` | 2026-12-30 | opening a HAR: the last of several `Set-Cookie` won, base64 text and form fields lost; nothing in the other two |
| `mcp-server` when its client goes | 2026-12-30 | a running capture kept the process alive with the system proxy on |
| `import/insomnia-export.ts`, `opencollection-export.ts`, `http-file.ts` | 2026-12-30 | templates in GraphQL variables wrong or lost; environments of one name and files of one name overwritten; headers of the collection, cookies and path values left out of `.http`; commented headers sent, `Basic user:password` sent as written |
| `mock/graphql-mock.ts`, `debugger/saz.ts` | 2026-12-30 | no check of the Host header, 500 for a wrong request; compressed and chunked bodies of Fiddler unreadable, one cookie of several |
| `scripts/convert/ast.ts` (`applyEdits`), `samplers/mail.ts` (reading) | 2026-12-30 | both copied everything for each piece: quadratic (found by a test that failed on CI) |
| `debugger/shaping.ts`, `runner/monitor-prompt.ts` | 2026-12-30 | a rewrite cut paths over 16 KB; a hosts file read in quadratic time; a replacement damaged text that is not UTF-8; port 80 or 443 lost with a change of scheme; 80% to 70% counted as more than 10 points |
| `import/insomnia-import.ts`, `opencollection-import.ts`, environments in `workspace-import.ts` | 2026-12-30 | environments of the second workspace and requests of a missing folder dropped silently; templates in gRPC and WebSocket messages; an unreadable YAML file skipped without a word or stopping everything; two environments of one name written to one file |
| `scripts/convert/index.ts` | 2026-12-30 | a TODO comment put into a text of several lines; `tests[…]` converted although the script has a `tp` of its own |
| `import/bruno-import.ts`, `hoppscotch-import.ts`, `insomnia-tags.ts` | 2026-12-31 | form fields of Hoppscotch lost, its empty current values, secrets of two environments mixed; GraphQL variables of Bruno lost, only the first WebSocket message taken; a variable without quotes in an Insomnia tag read as text |
| `mock/ws-mock.ts`, `mock/asyncapi-mock.ts` | 2026-12-31 | a JSON reply broken by quotes in the message it repeats; nothing in `asyncapi-mock` |
| `runner/monitor-rag.ts`, `debugger/ai-cache.ts` | 2026-12-31 | the previous run of a monitor was looked for among the last 100 runs of everything; nothing in `ai-cache` |
| `import/yaak-import.ts`, `thunder-import.ts`, `httpie-import.ts`, `apidog-import.ts` | 2026-12-31 | several Yaak workspaces shared the headers, auth and environments of the first, folder variables became an environment, items of a missing folder dropped; Thunder tests on a list or a dashed name broke the script, *is JSON* always failed; a query in the address only was lost (HTTPie); `{{x}}` in a path damaged (Apidog) |
| `import/postman-import.ts`, `runner/monitor-quiet.ts` (reading), `storage/env-edit.ts` | 2026-12-31 | nothing in the first two; a secret was written before a shared environment refused the change |
| `runner/monitors.ts`, secrets in `workspace-import.ts` | 2026-12-31 | a failure seen with Run now held back the alert of the schedule; a prompt evaluation's environment and webhook were not checked; an import that updates an environment added secrets without their values |
| `import/har-import.ts`, `soapui-import.ts`, `mock-tools-import.ts`, `wsdl.ts`, `reimport.ts`, `foreign-auth*.ts`, `runner/monitor-alerts.ts` | 2027-01-01 | see *Fixed* in the changelog of that day's commit; nothing in `foreign-auth` |
| `.env`, CSV and the other data readers (`runner/*datasets*`), `load/jtl`, thresholds, AI cost limits | 2027-01-01 | a quote inside a CSV cell lost the rows after it; tabs, `\|` and `--` in tables; `C:\new` in a `.env`; repairs did not count in the cost limit |
| `load/` (all), `samplers/` (all), `runner/flow-history.ts`, `flow-data-run.ts` | 2027-01-01 | a database password with `@` shown in a name; the address of an A2A agent in a trace; `read.until` of a tcp step without its variables |
| The Debugger's views: list, grid, rules, breakpoints, dialogs, body and AI views, `DebuggerView`, `DebuggerTools` (first half) | 2027-01-01 | an import replaced the capture when the filter hid every row; the list stood still under steady traffic; an untouched body lost at a breakpoint; Delete on a row taken out of the selection; a refused rule or speed closed its dialog |

Next to review: `DebuggerTools` from `FramesView` on, `DockRules`' script and shaping fields, the MCP and RAG views. (`scripts/convert` still parses each Bruno script at least twice.) (YAML aliases are not looked at in `spec-patch.ts` and `design.ts`.)

**End-to-end plans**, in the order of the file names (`ls apps/desktop/e2e/plans`, without `_`): 1–46 (`a11y-names` … `datasets`) on 2026-12-27; 47–96 (`debugger-ai` … `git-identity`) and `git-item-ops` … `pact-contract` on 2026-12-28. `perf-console` … `test-file-intel` and `tests-tabs` … `workspace-note` on 2026-12-29: every plan was run once in three days. Second round: 1–46 (`a11y-names` … ) on 2026-12-29, in the evening; 47–98 (`core` … `friendlier`) on 2026-12-30; 99–159 (`git-auto-pull` … `perf-output-download`) on 2026-12-30, in the afternoon; 160–225 (`pinnable-panel` … `tree-mcp-server`) in the evening. 226–257 (`tree-multi-select` … `workspace-note`) on 2026-12-31: the second round is done. Round three: 1–45 (`a11y-names` … `comments`) on 2026-12-31, in the evening; 47 to 83 (`connection-controls` … `feedback`) on 2027-01-01, in the evening. Next: from 84 (`flow-blocks-2` …).

**Candidates** (source, why):

- Simulations, what is left: a form beside the text, `--watch` that follows edited examples (the mocks keep the ones of the start).
- Rate limits of mocks, what is left: a sliding window.
- Long whole numbers, what is left: checks compare the rounded numbers (`9007199254740992` equals `…993`), the answers of MCP tools and gRPC in the tree, a typed body field that takes a long id as a number, `send` of the MCP server.
- AI answers from a cache, what is left: a match that leaves out changing parts of a question (a date, an id), stored answers that grow old, the cache for a test step or an evaluation without the proxy (record and replay: https://pypi.org/project/pytest-agentcontract, https://www.docker.com/blog/deterministic-ai-testing-with-session-recording-in-cagent/).
- Votes in other clients' issue lists, looked up on 2026-12-29: Hoppscotch gRPC-Web 103; Insomnia temporary tabs 72, shared fragments 44, several items selected in the tree 28; Bruno plugins 49, reset an OAuth token 29, a `.env` file per environment 24; Hoppscotch own redirect address for OAuth 26, saved WebSocket messages 18. TestPion has the OAuth token reset, the own redirect address, saved messages and comments (checked 2027-01-01).
- Hide secrets: a value broken over two lines of the terminal, a visualizer page and pictures are not covered; a list of what was covered would help before a recording.
- The Debugger often does not find the name of a program that hangs up at once (its connection is gone before the process list is read): a faster owner lookup on Windows (`GetExtendedTcpTable` instead of `netstat`) would name them. Seen in the plan `debugger-unreadable`.
- jq, what is left: `def`, taking values apart (`as [$a, $b]`), `label` and `break`, regular expressions in the app's filter field, suggestions while typing a jq path.
- `.http` files, what is left: `import` and `run` lines, `# @connection-timeout`, response handlers in a `.js` file, `Security` blocks of the environment files as OAuth 2, environments written as `http-client.env.json`, the `rest-client.environmentVariables` of VS Code's settings (https://www.jetbrains.com/help/idea/exploring-http-syntax.html).
- A repeated request after 429, what is left: gRPC mocks (they have no `Retry-After`), a check that the wait grows (exponential backoff), the same for `503` with `Retry-After`.
- A gRPC call of Bruno or OpenCollection with several messages keeps the first one (it is reported).
- `{{?Label}}` in WebSocket, Socket.IO, MQTT and Kafka messages, in MCP tool arguments and at the start of a collection run in the window (now the default, or an error that says how).
- `{{?` in the list that opens after `{{` in a field, so that people find it (`VarInput.tsx`; only in requests that ask: the same field is used for WebSocket and MCP addresses, which do not).
- *Safe to send twice* (`repeat-safe`), what is left: several copies at the same moment (a race), GraphQL mutations.
- **Start of the command line**, what is left after 2027-01-01 (a listing: 373 to 299 ms, best of eight, bare node 50): reading and compiling the bundle of 8 MB with the compile cache is about 110 ms, the start code of 396 modules 63 ms (the largest 3 ms). A minified bundle is no faster (tried again). What would help: the bundle in several files (esbuild `splitting`), so that a listing reads only what it uses.
- Message signatures, what is left: checking the signature of an answer, header parameters (`;sf`, `;bs`), the key in a header (https://datatracker.ietf.org/doc/draft-hardt-httpbis-signature-key/), cURL's new experimental signature options (https://daniel.haxx.se/blog/2026/07/27/) in import and code snippets.
- MCP: the next revision of the protocol is planned for 2027-03-30 (https://microsoft.github.io/mcp-azure-security-guide/whats-new/); nothing newer than 2026-07-28 was found.
- An Arazzo export does not say that a step waits for nothing, so steps that were independent come back one after another.
- The check reference sent to AI models is at its token budget (1,700): `jwt` and `server-timing` are named there without fields or an example.
- The main bundle of the desktop app is about 70 KB under its limit (8.2 MB); more groups can load at first use (`scripts/lazy-engine.mjs`).
- The verbose MCP tool list is at its limit (330 KB, 228 tools): the next tool or parameter has to shorten older descriptions first.
- A secret typed straight into the `key` of a `jwt` check: the commit check for typed secrets should know the field.
- Socket.IO, MQTT, gRPC-Web, HAR import, `.env` and MCP are wanted elsewhere too; TestPion has them.

## 2027-01-01, 20:04 (the 20:00 run)

**PUSHED LATER, 2027-01-01 at 23:15: the owner approved the two updates (`js-yaml` 4.3.3, `ws` 8.23.4; by hand in the lock file, because `npm audit fix` changes 69 packages).** At the time: **not pushed: eleven local commits on main since 67fb31b1.** The dependency audit was still red (`js-yaml`, `ws`; what to do after a yes: the entry of 2026-12-30, 20:34). **The owner decides.**

**Research:** two searches, no December release of another client and no MCP news that is missing here (the next revision of MCP stays 2027-03-30). The four small gaps of the market table are built; of the rest 3 and 6 wait for the owner, 18 and 19 are low. So: the start of the command line (its test failed since midday) and the candidate about long numbers.

**Built:**
- A run builds only the command it names (`MODULES` in `cli/src/index.ts`; `cli-one-command` compares each with the whole tree), and the owners of collections no longer start git for the repository's root (`git/owners.ts`). A listing takes 299 ms instead of 373 (best of eight); `cli-fast-path` passes again.
- Long whole numbers keep their digits: `shared/exact-integers.ts`. `extract`, *Save to variable*, `send --jq` and `--json`, recorded flows (a rounded id never matched the next address), tree, table, downloads, `tp.response.json({ exact: true })`. Demo route `/long-ids`, step `long-ids` in the plan `response-tools`.

**Fixed:** the faults of the Debugger in the table above (tests: `debugger-steady-traffic`, `debugger-breakpoint-edits`; steps in the plans `debugger-filters` and `debugger-grid`).

**Regression** on the final code: unit and AI 7,681 passed, 6 skipped; time-based 164 passed; integration 466 passed, 1 skipped; typecheck and docs build clean; dependency audit **failed** (above). End to end: 39 plans (47 `connection-controls` to 83 `feedback`, and three that touch the change): 38 passed, `datasets` failed at the clipboard (Windows was locked), `eval-matrix` on its second try. The Debugger plans and two more again on the build with the last fixes: all passed but `perf-debugger`. Its worst frame while sorting during a capture is uneven on the locked machine: 27 to 177 ms with the change, 20 to 426 ms with the four Debugger files as they were before, limit 50. Not caused by the change, but the limit cannot be judged like this: **run it once with the screen unlocked.** Next: from 84 (`flow-blocks-2`).

**Mistake to avoid:** a command line check with `workspace create` ran without `TESTPION_HOME` and added its folder to the owner's list of workspaces (`~/.testpion/settings.json`); the line was taken out again at once. Always set `TESTPION_HOME` for a check by hand.

## 2027-01-01, 11:20 to 15:20 (an owner's session, "continue the development loop next 4 hours")

**PUSHED LATER, 2027-01-01 at 23:15: the owner approved the two updates (`js-yaml` 4.3.3, `ws` 8.23.4; by hand in the lock file, because `npm audit fix` changes 69 packages).** At the time: **not pushed: all local commits on main since 67fb31b1.** The dependency audit was still red (`js-yaml`, `ws`; what to do after a yes: the entry of 2026-12-30, 20:34). **The owner decides.**

**Research:** lists of common gaps in API testing name retries and idempotency first (https://tech-insider.org/api-testing-tools-postman-vs-bruno-vs-insomnia-vs-hoppscotch-2026/); WireMock answers a request differently the second time with its scenarios (https://wiremock.org/2.x/docs/stubbing). No other client has a check for either.

**Built:**
- Checks `repeat-safe` (the same request sent again, the same answer) and `not-modified` (asked again with the ETag, 304): `eval/repeat-check.ts`; `repeatOf` gives the check its second send, in a run (`runner/execute.ts`) and in the editor's Send (`backend/send.ts`: the e2e plan found that it was missing there).
- A mock that fails each request the first times, then works: `failFirst`, with `gaveUp` (`MockFailFirst`).
- Rate limits per client, path or header, and quotas; load tests and monitor alerts that say what failed (ae1b2376).
- `retryAfter` of a failing mock (`Retry-After` on its errors); GraphQL mocks with the same faults, `--fail-status 200` for errors in a normal answer. One `MockGate` (`mock/mock-gate.ts`) stands before all of them.
- **Mock options** of a GraphQL tab (`GraphqlMockDialog`, handlers in `backend/handlers/graphql-mock.ts`); the fault fields are one component with the Mock tab (`MockFaultFields`).
- An example simulation (`examples/public-workspace/mocks/pet-shop.simulation.yaml`).

**Fixed** (all found by reading):
- What is saved in a collection did not always get what the collection and its folders give: GraphQL from the editor had no inherited authorization, introspection nothing at all, subscriptions no headers, gRPC and live connections no collection variables (`backend/place.ts` is the one place now); load tests of a collection and the JMeter export had no inherited headers, settings or folder variables; code and `runRequest` no folder variables (`withFolderValues`).
- `connectionParams` of a GraphQL subscription was not saved. **Save as test** lost the scripts of a GraphQL request and a parameter that comes twice.
- Late answers: History, Traces, Git, Environments, API definitions, datasets, script packages, run charts, prompt versions (`useLatest` in `hooks.ts`, `latestOnly`, `lib/paged.ts`). API definitions and datasets follow changes on disk now.
- Load view: the *Pass if* rules and the report's name were those of the tab open at the end, not of the test that ran. Monitors: *Pause* in the menu of a monitor paused for a while resumed it; the monthly cost at set times counted a run a minute.
- Arazzo parameters that are a list; collection docs without a GraphQL request's variables and headers, and without inherited headers.

**Reviewed:** the views History, Traces, gRPC, WebSocket, GraphQL, API definition, Dataset, Environments, Monitors, Load (start, results), the Collection Runner and the Git list; the readers of `folder-defaults.ts`. **Next to review:** the Debugger views.

**Regression** (before the last changes: Monitors, Load, Collection Runner): unit and AI 6,961 passed, 6 skipped, 1 failed (the new dialog did not start on Enter: fixed); time-based 862 passed, 1 failed (`cli-fast-path`, also alone: 378 ms against 369; the candidate about the start of the command line); integration 466 passed, 1 skipped. Typecheck and docs build clean; dependency audit **failed** (above). Run again on the final code: unit and AI 6,963 passed, 6 skipped; time-based 862 passed, the same one failed (also alone, 435 ms against 363; it passed alone at midday, so **look first whether a change of today made the start slower**); integration 466 passed, 1 skipped. End to end: 10 plans on monitors, load tests and GraphQL mocks pass but `datasets`, which failed at the clipboard (Windows was locked).

**Found, not ours:** `TimeoutNegativeWarning: -17988…` in the test logs comes from kafkajs 2.2.4 (`network/requestQueue`: -1 minus the current time); Node makes it 1 ms, nothing is wrong.

## 2026-12-31, 20:04 (the 20:00 run)

**NOT PUSHED: three local commits on main** (67fb31b1, 74238b5e and this run's). The dependency audit is still red (`js-yaml` 4.3.2, `ws` 8.23.1; what to do after a yes: the entry below). **The owner decides.**

**Research:** JetBrains' environment files (https://www.jetbrains.com/help/idea/http-client-variables.html): a public and a private file, the private one wins. The comments (`# @no-redirect`, `@timeout`, `@prompt`) were not in what the search returned; they are built from knowledge of the two tools, so compare them with the documentation once. No release of another client that is missing from the table.

**Built:** what surrounds an `.http` file, `import/http-env.ts`:
- `http-client.env.json` with `http-client.private.env.json` (or `.env.json.user`) as environments (format `http-env`). A file is told by its name: by content alone, much JSON looks like it (a list in Postman's data export did).
- The comments as request settings and `{{?Label}}`, both ways; built-in variables with arguments (`{{$randomInt 1 10}}`). They count in runnable documentation too.

**Fixed:** the faults in the table above (tests: `import-review-1231b`, `http-env`, `monitor-silent-runs`).

**Regression:** unit and AI 7,709 passed, 6 skipped, 1 failed (`migrate-docs`: the pages had been generated from the build before; generated again, it passes). Integration 465 passed, 1 skipped. Typecheck and docs build clean; dependency audit **failed** (above). End to end: 56 plans (1–45 and eleven on imports, environments and monitors), all passed.

**Not done:** `npm run screenshots` was not run.

## 2026-12-31, 13:06 (the 13:00 run)

**NOT PUSHED: two local commits on main** (67fb31b1 and this run's). The dependency audit is still red (`js-yaml` 4.3.2, `ws` 8.23.1; see the entry below): the update is a download, **the owner decides**. After a yes: `npm audit fix`, raise the floors in `package.json` and `packages/core/package.json`, build, unit, AI and integration tests, the audit, push.

**Research:** no release of another client that is missing from the table (Bruno 4.1 has mock servers, Yaak 2026.9 imports several files at once; the dates found are not reliable). The form of GraphQL, WebSocket, gRPC and multipart requests in `.http` files was read in the help of JetBrains (link in the candidates) and the README of the REST Client; the text of Hoppscotch's form bodies in its source (`hoppscotch-data/src/rawKeyValue.ts`).

**Built:**
- `.http` files with GraphQL, WebSocket, gRPC and multipart, both ways: `import/http-file-kinds.ts`; calls and connections are `savedItems` of the import. Runnable documentation takes `GRAPHQL` blocks (`doc-blocks.ts`), with the check that there are no errors.
- Clients that do not wait: `MockRateLimiter.take(key, arrivedAt)` tells a refused request that comes again; Mock tab, simulations, terminal, `x-mock-early-retry`, `earlyRetries` in the status (RPC, MCP `simulation`), `mock up --fail-on-early-retry -- <command>`. Idea: Microsoft's Dev Proxy (https://learn.microsoft.com/en-us/microsoft-cloud/dev/dev-proxy/technical-reference/retryafterplugin).

**Fixed:** the faults in the table above (tests: `import-review-1231`, `http-file-kinds`).

**Regression** on the final code: unit and AI 7,691 passed, 6 skipped; integration 465 passed, 1 skipped; typecheck and docs build clean; dependency audit **failed** (above). End to end: 37 plans (226–257 and five that touch the change), 35 passed at once. `wf-run-ci` failed at the clipboard, Windows was locked. `tree-real-drag` failed twice beside the unit tests and passed alone 3 of 3: the plan read the old collection between the two saves of a move (the app saves the new place first, on purpose). The plan waits for both now.

**Not done:** `npm run screenshots` was not run. No e2e plan imports an `.http` file through the window; the command line test does (`simulation-cli`).

## 2026-12-30, 20:34 (the 20:00 run)

**NOT PUSHED: one local commit on main.** The dependency audit fails since today, without a change of ours: `js-yaml` 4.3.2 (GHSA-2xrw-5p2q-h55j, fixed in 4.3.3) and `ws` 8.23.1 (GHSA-rx28-c24h-x234, GHSA-w7p6-25gg-jppr, GHSA-8862-65x6-997w, GHSA-25qv-j4h4-x525, a way to stop a WebSocket program by what it receives; the first two fixed in 8.23.2). Both updates are downloads, which the loop may not do: **the owner decides**, as on 2026-12-29 for `node-forge`. After a yes: `npm audit fix`, raise the floors in `package.json` and `packages/core/package.json`, build, unit, AI and integration tests, the audit again, push.

**CI of 9da3bb26:** green on Windows and Ubuntu; macOS got no machine, so no test failed there.

**Research:** no new release that is missing from the table. Mocks that answer 429 are common elsewhere (Postman's Simulator; https://beeceptor.com/docs/rate-limits-for-apis/; Microsoft's Dev Proxy, link in the candidates).

**Built** (what was left of the simulations; in the market table only 3, 6, 18 and 19 are open):
- Rate limit of a mock: `rateLimit` in `mock/mock-faults.ts` (`MockRateLimiter`), for collections and gRPC, in the Mock tab, `mock --rate-limit`, `mock grpc --rate-limit`, simulations, RPC and the description of the MCP tool `simulation`.
- `testpion mock up <name> -- <command>`: `cli/src/child-command.ts` starts it (batch files on Windows through cmd.exe, arguments escaped), `addressEnvironment` in `mock-up.ts` says which variables it gets. The names are limited on purpose: the file comes with the workspace.

**Fixed:** the faults in the table above, and a stateful mock whose only example is one item (tests: `import-review-1230c`, `mock-rate-limit`).

**Regression** on the final code: unit and AI 7,669 passed, 6 skipped; integration 465 passed, 1 skipped; typecheck and docs build clean; dependency audit **failed** (above). In the first full run, beside the UI plans, five time tests failed (`sampler-browser`, `concurrency-perf`, `core-scale`, `ui-perf-hot-paths`, `watcher-scale`): they passed alone, and in the final run. End to end: 74 plans, 73 passed on the build before the last corrections; the other was the new step of `mock-faults`, which passes now. On the final build 7 plans that touch the change. `perf-debugger` failed twice with a worst frame of 50 ms at its limit of 50 and passed the third time; the only change to the window is one field in the Mock tab.

**Not done:** `npm run screenshots` was not run: the docs have no picture of the new field.

## 2026-12-30, 15:56 (the run of 13:00, started late)

**CI first:** the last three runs on main had failed, each on another test. *A long script converts quickly* was a real fault (`applyEdits` cut the whole text for every edit). *The wait grows by the backoff* had 20 and 60 ms as its two steps, too near for a busy macOS runner: 100 and 300 ms now, with the lower limits checked too. *IMAP: answers without end* depended on which of two limits comes first; the step takes either, and a new test of the connection alone checks the first one.

**Research:** Insomnia 13.5, Bruno's nightly builds and Yaak 2026.9 (https://tech-insider.org, https://github.com/usebruno/bruno/releases): nothing that is not in the table of the market comparison. Uptime Kuma (https://betterstack.com/community/guides/monitoring/uptime-kuma-guide/) and Checkly send mail through an SMTP server with a test button, and tell the recovery to the same places: built that way.

**Built** (gaps 16 and 15 of the market comparison; left there: 3 and 6 for the owner, 18, 19):
- Alerts by mail: `runner/monitor-alerts.ts` (the webhook moved there too; `sendMonitorAlerts` sends to both), the editor, `monitor add --mail-*`, `monitor test-alert`, `save_monitor { alertMail }`, RPC `monitor.testMail`. The approval of a pulled monitor covers it. Plan `monitor-mail`.
- jq filters: an own reader, `packages/shared/src/jq.ts`, an entry of its own (`@testpion/shared/jq`) so that the desktop bundle loads it at first use. In the filter of a JSON answer, `extract:`, the check `jq`, `send --jq`. Step `jq-filter` in the plan `response-tools`.

**Fixed:** the faults in the table above (tests: `import-export-review-1230b`, `sampler-mail-robust`).

**Regression:** unit and AI 7,618 passed, 6 skipped; integration 464 passed, 1 skipped; typecheck, dependency audit and docs build clean. Two tests failed beside the others and passed alone (`cli-fast-path`, the flood of `terminal-pty`). One failed rightly: the check reference was over its token budget after `jq` was added, so older lines were shortened (it is at 1,250 of 1,250 now). End to end: 60 different plans (99 to 159, and `response-tools`, `trace-filter`, `monitor-*`); all passed. `perf-debugger` was flaky once: a worst frame of 50 ms at its limit of 50. After the last change (words of the check reference) 7 plans and 557 unit tests were run again, not the whole suite.

**CI of that commit (ae1d5bdd):** green on Windows and Ubuntu; on macOS one test failed, `debugger-stats-perf` (*deep search*): it counted the ticks of a 5 ms timer, which macOS fires late. It counts the turns of the event loop now (and still fails when the search never yields). Look at the CI run of that second commit first.

## 2026-12-30, 09:03 (started by hand)

**Research:** Postman's Simulator (https://learning.postman.com/docs/design-apis/simulate-conditions) keeps a simulation in a file in Git, starts it from the terminal and runs a collection against it; faults are a delay, an error status and a limit of requests a minute. Mockoon's CLI (https://mockoon.com/cli) starts several mocks from several files. TestPion's file also takes GraphQL, gRPC, WebSocket, MCP and real services.

**Built** (gap 1 of the market comparison; 1, 2, 5 and 8 to 14 are built now): simulations.
- `mock/simulation.ts` reads `mocks/<name>.simulation.yaml` (in `mocks/`, so git, bundles and exports know the file already) and starts all or none; fixed ports first. `SimulationDialog.tsx`, `backend/handlers/simulations.ts` (methods `mock.simulation.*`: the group `mock` is refused on a shared server, a group of its own would not have been), `commands/mock-up.ts` (`mock up`, and `withSimulation` for `--simulation`), MCP `simulation`.
- The mock servers that are started by hand are a lazy group of the desktop bundle now (`engine-mocks.cjs`): the bundle was over its limit.

**Fixed:** the faults in the table above (tests: `import-export-review-1230`, `simulation-cli` for the MCP server that never ended).

**Regression:** on the final code: unit and AI 7,329 passed, 6 skipped, none failed; integration 462 passed, 1 skipped; typecheck, dependency audit and docs build clean. End to end: 60 plans (47–98 and eight that touch the change) passed on the build before two late changes (the methods renamed to `mock.simulation.*`, the HAR reader); on the final build 9 plans that touch the change and the four speed plans, alone. All passed. The first unit run found five breaches of the project's own rules in the new code (capabilities, confirmation, production guard, icon size, names of protocols): run `capabilities`, `mcp-tool-contract`, `production-guard`, `ui-consistency` and `architecture` right after writing new code; they take seconds.

**Not done:** `npm run screenshots` was not run: the docs have no picture of the dialog.

## 2026-12-29, evening (asked for by the owner: research the market and build what is recommended)

**Research:** Fiddler's Agent Cache (https://www.telerik.com/fiddler/fiddler-everywhere/documentation/agent-cache) and the record and replay tools for AI agents answer the same need: develop and test an agent without paying for every run, with the same answers in CI. Votes of other clients: in the candidates above.

**Built**
- Import from the address of a documentation page: Scalar, Swagger UI, Redoc, RapiDoc, Stoplight. The page is read as text, never run.
- AI answers from a cache (gap 2): engine `debugger/ai-cache.ts`, the rule kind `cache`, the row's menu, the list of stored answers in the rule, `debugger capture --cache-ai / --cached-only`, `debugger answers`, MCP `debugger_rules`. Plan `debugger-ai-cache`.
- `debugger capture` ends at the line `stop` on standard input.

**Fixed:** a click on **Undo** in a message closed an open dialog instead of undoing (every dialog; found by the new plan).

**Fixed, reported by the owner:** the error of an MCP tool ran past its pane without a scrollbar. Every view and editor was then checked for the same (new plans `cut-off-content` and `cut-off-editors`, 960 x 600; the views once also at a UI scale of 125%). `ErrorPane` (Results.tsx) is the error that takes a pane's place; `BAR_WRAPS` and `flex-wrap` for a header row with buttons; `Empty` and `PageHeader` handle a small pane themselves. A form above a tab area is `min-h-0 overflow-auto` and the area keeps `min-h-40`. Also fixed: raw JSON as the error of an MCP call (`mcpHttpFailure` in errors.ts), and a double click that opened an item in two tabs (`routeDoc`).

**Size of the app's main file:** the Debugger's session files (Fiddler, bundles, comparing) load on first use now; the limit was not raised.

**Review** (asked for by the owner): 14 faults of the import from a page and of the AI cache, all fixed (tests: `debugger-ai-cache`, `debugger-ai-cache-app`, `import-page-limits`, `scalar-page-private`, `cli-import-docs-page`). A stored answer now goes through the response rules like a real one (`cached-response.ts`), each answers file is approved by itself (`debugger-rules-trust.ts`), and inputs of one import never update each other. The pattern that skips comments did not end in the WSDL, JMeter and SOAP checks either.

**Regression:** unit and AI 7,289 passed, 6 skipped, 2 failed beside other work (`cli-fast-path`, the browser profile's removal: time limits). Integration 462 passed, 1 skipped. Before the review's fixes 39 of 40 affected UI plans passed (`datasets` reads the clipboard, and Windows was locked); after them the 6 plans they touch passed.

## 2026-12-29, 18:43 (started by hand)

**Built** (gap 12 of the market comparison): requests signed with HTTP Message Signatures (RFC 9421) and `Content-Digest` (RFC 9530).
- `protocols/http/message-signature.ts` signs in `prepareHttpRequest` and again for each redirect; auth type `httpsig`; `components/MessageSignatureFields.tsx`. The examples of the RFC (HMAC, Ed25519, digest, the parts of an address) are the tests.
- `response.signatureBase` is the text that was signed, with secrets masked: the Headers tab, `send -i` / `--json`, `send_request`, a run result's metadata.
- A form with files is written out before it is signed, so it is in memory as a whole.
- Not in files of other tools (they have no form for it), and no MCP parameter: an auth is part of a saved request or a test file.

**Fixed:** the faults in the table above (tests: `save-request-review`, `oauth-callback`), a Postman export that let an unknown auth inherit the folder's, and typed-in secrets that the check for auth secrets missed (OAuth private key, AWS session token).

**Regression** on the final code: unit 6,851 passed, 6 skipped, 1 failed (`sqlite-hygiene-leftovers`, 1,000 appends: 11.1 s against 10 s beside the other suites; alone it passed twice). Integration 459 passed, 1 skipped, 1 failed (the 20 MB flood of `terminal-pty`; passed alone). AI 398 passed, before the last two small changes (the sign-in listener, a label in small letters). Typecheck, dependency audit and docs build clean, before the label changed. End to end: 51 plans (1-46 and what touches the change) on the build before those two changes, `ai-agents` only at its second try; on the final build `message-signature`, `oauth-device-code`, `response-tools` and `automatic-headers`. All passed.

`vocabulary.test.ts` wants labels in sentence case and takes seconds: run it after adding a label, with `import-graph`.

**Not done:** `npm run screenshots` was not run: the docs have no picture of the new fields. `{{?` in the completion list was looked at and left for a next run.

## 2026-12-29, 13:51 (the 13:00 run)

**Built** (gap 10 of the market comparison): a request asks for a value when it is sent, `{{?One-time code}}`, `{{?Page|1}}`, `{{?Country|NL|DE}}`.
- `shared/ask-value.ts` reads the question; the answer is a variable named `?Label` in any scope (`VariableScope.answer`), so `--var`, an environment and MCP `variables` need nothing of their own. `vars/questions.ts` finds open questions, `vars/unanswered.ts` refuses to send one (HTTP, GraphQL, gRPC, load tests).
- The window sends with `canAsk`; the backend answers `{ asks }` before a script runs, and the window sends again with `answers` (`lib/ask-values.ts`, `AskValuesDialog.tsx`). No extra call for a request without a question.
- Written like Bruno's prompt variables (https://docs.usebruno.com/variables/prompt-variables). Insomnia's `{% prompt %}` goes both ways.

**Fixed:** the faults in the table above (tests: `ai-tasks-review`, `openapi-design-review`, `asyncapi-outline-review`).

**CI of 8f8d0084** passed on Windows and Ubuntu; macOS got no machine, for the third push in a row.

**Regression** before one last change (a function moved to a file of its own, since the full run found an import cycle): unit and AI 7,215 passed, 6 skipped, 3 failed: that cycle, and `cli-fast-path` "starts fast" and `housekeeping-async`, which measure time and passed alone afterwards. After it, on the final build: 814 unit tests around imports, API definitions and bundles, integration 460 passed (1 skipped), typecheck, and 3 end-to-end plans. Dependency audit and docs build clean. End to end: 61 plans (`tests-tabs` … `workspace-note` and what touches the change) on the build before the late fixes, 10 with them; the speed plans alone; all passed. `import-graph` takes seconds: run it before the full suite.

**Not done:** `npm run screenshots` was not run: the docs have no picture of the dialog. `testpion send` asking on a terminal was tried through a pseudo terminal (a list, a wrong choice, a hidden password); there is no test for it.

## 2026-12-29, 12:09 (the 01:00 run, started late)

**Pushed later the same day.** The dependency audit had failed since that day: `node-forge` 1.4.5 had seven new advisories, two of them high (GHSA-9qhm-wq3j-j774, the host name check of `forge.http`; GHSA-q5xr-2c22-5qfr, certificates changed through misplaced base64 padding). The owner approved the update to 1.5.0. After it: audit, typecheck and docs build clean; unit and AI 7,186 passed and 1 failed (`supply-chain` still asked for 1.4.x; it now asks for at least 1.5.0 and passes); integration 460 passed; the 21 plans of the Debugger, the agents and this change, and `perf-debugger` alone, passed.

**Built** (gaps 9 and 11 of the market comparison: with these, 5, 8, 9 and 11 are all built)
- Automatic headers: `shared/automatic-headers.ts` is the one list (a test compares it with what goes over the wire). `settings.omitHeaders` on a request, folder or collection; `components/AutomaticHeaders.tsx` on the Headers tabs; cURL and Postman both ways; `send -H "User-Agent:"`; `null` in the `headers` of `send_request` and `save_request`. fetch cannot be told to leave its own headers out, so `withoutHeaders` in `client.ts` drops them on the way to the connection.
- Save to variable from selected text: `shared/selection-value.ts` finds the rule and tries it on the answer first; `components/SelectionMenu.tsx`. There is no command for it: it is a gesture of the window, and an agent writes the script line itself.

**Fixed:** the faults in the table above (test: `jmx-import-review`, which runs the generated scripts); code snippets dropped a `User-Agent` the person wrote; `-H 'X-Name;'` and `-H 'X-Name:'` of cURL.

**CI of 7523bd16** passed on Windows and Ubuntu; macOS got no machine.

**Regression** on the final code: unit and AI 7,186 passed, 6 skipped, 1 failed (`cli-fast-path` "starts fast", see below); integration 460 passed, 1 skipped; typecheck and docs build clean; dependency audit **failed** (above). End to end: 63 plans (`perf-console` … `test-file-intel` without the speed plans, and what touches the change) passed on the build before two last small changes (the text of generated JMeter scripts, shorter tool descriptions); on the final build the four speed plans, `automatic-headers` and `response-tools`. `perf-debugger` failed once (a frame of 405 ms) and passed three times alone with 17 ms.

`cli-fast-path`: the bundle of before this change and of after it, 25 runs each in turn, take 316 and 313 ms (median). The test is at its limit on this computer, as before.

**Not done:** `npm run screenshots` was not run: the docs have no picture of the two features. The conversion of `omitHeaders` to Insomnia, Bruno and JMeter files is not written.

## 2026-12-28, 13:55 (the 13:00 run)

**Built** (gaps 5 and 8 of the market comparison)
- Hide secrets on the screen: `shared/secret-cover.ts` finds them (secret values, shapes, names), `apps/desktop/src/lib/hide-secrets.ts` covers them in one place for every view with a CSS highlight, `hide-secrets-editor.ts` in the code editors. The window gets fingerprints of the values, never the values (`backend/secret-cover.ts`). Setting `screenPrivacy` (not `hideSecrets`: a test keeps "secret" out of the names of settings). The secret detector moved from core to shared.
- Programs whose HTTPS could not be read: `core/debugger/unreadable.ts`, the HTTPS menu and its number, `debugger unreadable <har>`, `debugger_no_decrypt` answers `unreadable`.
- A new cell that shows a value beside its name says so with `data-secret-of={name}`.

**Fixed:** the faults in the table above (tests: `flow-edit-numbered`, `spec-patch-review`). Importing a collection again is about 20% faster.

**CI of 28477505** failed on Windows in one test: `import-perf`, applying a re-import took 5,103 ms against 3,000. The same run planned that import in 388 ms, and the new imports beside it took under 1,000 ms, so the disk most likely stood still for a moment. The work itself is less now; the test was not changed. It is the only one in its file that takes one sample against an unscaled limit, so it can fail again: **the owner decides** whether it may use `expectWithin` like the others.

**Regression** on the final code: unit, AI and integration 7,600 passed, 7 skipped, 1 failed: `cli-fast-path` "starts fast". Alone it failed three times out of four (382 ms against 293 ms, for example). It is not this change: the command line of before it and of after it, 25 runs each in turn, took 535 and 557 ms (median), 485 and 470 ms (fastest). The test is at its limit on this computer; in CI it has another limit. Typecheck, dependency audit and docs build clean. End to end: 60 plans (`git-item-ops` … `pact-contract` and eleven that touch the change) passed before five small corrections (a renamed setting, shorter texts, `backend/call-events.ts`), and 11 plans on the final build, the speed plans among them, alone. With hiding on, `perf-debugger` was as fast as without.

**Not done:** gaps 9 and 11 (next). `npm run screenshots` was not run: the docs have no picture of the two features.

## 2026-12-28, 12:00 (the 01:00 run, started late)

**Built**
- Rate limits: `shared/rate-limit.ts` reads the IETF draft (version 12, 2026-11) and its older forms, `X-RateLimit-*`, one limit per kind (OpenAI, Kong, Anthropic, RapidAPI) and `Retry-After`. Shown above the headers and as a mark beside the status when little is left; `send -i` / `--json`, MCP `send_request`, the `rate-limit` check. Gap 13 of the market comparison. Source: https://datatracker.ietf.org/doc/draft-ietf-httpapi-ratelimit-headers/
- The path of the JSON field under the pointer, in every JSON tree. Gap 14.
- A flow exported as Arazzo and imported again keeps what is under `x-testpion*`; steps that start a program come back skipped.

**Fixed:** the faults in the table above (tests: `openapi-review-fixes`, `arazzo-round-trip`), and rate limit headers no longer count as a difference between two responses.

**Regression:** on the final code, unit and AI 7,112 passed and 2 failed, integration 459 passed and 1 failed (`cli-fast-path` "starts fast", `import-perf`, the 20 MB flood of `terminal-pty`): all three measure time, ran beside the other suites, and passed alone afterwards. Typecheck, dependency audit and docs build clean. End to end: 58 plans (47–96 and eight that touch the change) on a build of 12:35, 56 passed; `eval-matrix` and `flow-qa` were too slow beside the unit tests and passed alone on the final build of 13:18 (a run of `flow-qa` in between failed eight steps of dragging and undo while Windows was being unlocked; the next one passed all 98). Lesson: run speed plans and time tests alone.

**Also in this push:** the seven commits that were waiting (the calmer interface, its pictures, the market comparison, the temporary file of a refused download).

**Not done:** `npm run screenshots` was not run: the docs have no picture of the rate limit section yet.

## 2026-12-27, 13:00

**Built**
- Signatures of JSON Web Tokens: engine `security/jwt-verify.ts`; the JWT tab's **Verify signature**, `key` in the `jwt` check, `testpion jwt --key / --key-env`, MCP `decode_jwt { key }`, RPC `http.verifyJwt`. No new package.
- `Server-Timing`: under the Timeline, in `send -i` / `--json`, in MCP `send_request`, and a `server-timing` check.

**Fixed**
- The faults in the table above, and in this run's own code before it was committed: the MCP tool filled variables into the token it answers with, so a secret could be read back (test: `jwt-verify-mcp.test.ts`). And one more: a `jwt` check whose `key` is a secret without a value passed without looking at the signature.

**Regression**
- On the final code: unit and AI 7,092 passed (6 skipped), integration 460 passed (1 skipped); typecheck, dependency audit and docs build clean. `cli-fast-path` "starts fast" passed in the last run and failed narrowly in the three before it (359 ms against 331 ms alone): it is at its limit on this computer.
- End to end: plans 1–46 and seven that touch the change, 53 in all, on a build of 13:15, 52 passed; `output-download` failed on the size of the window (0x0, the window was minimised or the screen off) and passed when run again. Flaky while the unit tests ran beside them, passed the second time: `ai-agents`, `ai-bot-wizard` ("Model is disposed!" from the editor: look at it if it comes back), `ai-case-table`. The plans that touch the change were run again on later builds: `response-tools` failed once because the demo server on port 4010 had stopped, and passed alone.
- `npm run screenshots` was not run: the picture of the JWT tab in the docs is still the old one.

**After the push:** CI passed on Windows, was cancelled on macOS (no free Mac after 15 minutes) and failed on Ubuntu in one test, `git-reference-fetch` (code of d968f5e9): a refused download could leave its temporary file, because it was removed before it was fully created. Fixed in a local commit with its own test; the full regression was not run on it, so it was NOT pushed. **The next run starts with it.**

**Also in this push:** the two commits that were waiting (d968f5e9 review fixes, 977cd87b clean-up).

## 2026-12-30, owner's session (OpenAPI 3.2)

**Built:** gap 4. One helper, `packages/core/src/openapi/operations.ts`, lists the operations of a path and reads media types; no reader keeps its own list of methods any more. Left out: `multipart/mixed` as a sequence, the `contentSchema` of an event's `data` (3.2 calls it an annotation), new security fields (`deviceAuthorization`, `oauth2MetadataUrl`), XML `nodeType`, comparing `in: querystring` parameters field by field.

**Regression:** unit and AI 7,356 passed (`cli-fast-path` failed beside other work, passes alone 3 of 3), integration 462, 10 of 10 affected UI plans (`datasets` too, with Windows unlocked). `import-perf` uses `expectWithin` for the re-import (owner, 2026-12-30).

**Next:** gap 7 (SOCKS and PAC): undici 8.12 has `Socks5ProxyAgent`; a PAC file is a script from the network and needs the sandbox. Then 17 and 16.

## 2026-12-30, owner's session (SOCKS proxies and PAC files)

**Built:** gap 7. `net/socks.ts` (SOCKS 4, 4a, 5, 5h; own client, undici's prints an "experimental" warning and has no SOCKS 4), `net/pac.ts` (the file runs in the script engine; names it asks for are looked up outside and handed in), `NetConfig.route()` names the proxy of an address. Left out: `FindProxyForURLEx` and the other IPv6 functions, WPAD (finding the file by itself is not safe), the operating system's own PAC setting, the Debugger's upstream proxy (http only), Kafka, MQTT and gRPC.

**Fixed on the way:** load test threads got the masked proxy password; a WebSocket that failed behind a proxy was tried again around the proxy.

**Regression:** unit and AI 7,376 passed, 3 failed: two pinned texts, corrected and passing; `cli-fast-path`, which sits at its limit of 6x bare node (start time unchanged: 311 ms against 306 ms) and passes alone 2 of 3. Integration 462, UI plans 9 of 9.

**CI:** the Windows run of 8ae5acf7 failed on `script-convert-v2` "a long script converts quickly" by 10 ms (2,010 of 2,000 ms; 0.2 s here). Its budget is fixed and does not follow the machine: the owner decides whether it may use `expectWithin`.

**Next:** gap 17 (a monitor from several entries of the history; History has no selection of several rows yet; `flow-from-exchanges.ts` makes the test), then 16.

## 2026-12-30, owner's session (a flow or a monitor from the History)

**Built:** gap 17. Several entries of the History picked together (the trees' pick and bar), **Create flow…** and **Monitor on a schedule…**; `runner/history-exchanges.ts` reads an entry with its authorization (its own or its folder's), query and form; `testpion flow from-history`; `flow_from_exchanges` with `history`. A masked token is taken from the sign-in before it, else it becomes a variable.

**Fixed on the way:** since 0.55.0 (`cc61f6c2`) the History kept no ordinary answer, so "view" said it was gone and "compare" found no body change. The answer is now written for the History entry (`keepResponseBody`), not by the HTTP client, so load tests and runs still write nothing.

**Regression:** unit and AI 7,384 passed, 1 failed (`script-workers-queue` "50 queued jobs while workers are killed": one job ended with a `ScriptError`, a kind the test does not list; alone 3 of 3; to look at when it repeats). Integration 465, UI plans 11 of 11, docs build.

**Next:** gap 16 (alerts by mail), then 15 (`jq`), 18. Gaps 3 and 6 wait for the owner.

## 2027-01-02, owner's session (afternoon: more development, clean-up, review)

**Built:** upload files in a browser step (`upload:`) and record it; browser steps and the recorder reach into frames of the same site; checks tell two long IDs apart when the expected value is text; the secret check knows the `key` of a jwt check.

**Fixed from reviews:** MCP and AI testing screens, flow designer, Settings, bundle import, cookies, mock tab, gRPC, connections left open by a closed tab, monitor editor, load/evaluation/prompt tabs, long numbers in MCP arguments and results. New plan `unsaved-and-outside-edits`.

**Clean-up:** 14 finished review reports and three unused exports removed; no stray branches or worktrees.

**Learned:** an effect must not return the value of an assignment (`useEffect(() => f(x))` where `f` returns: React calls it as a cleanup; typecheck does not see it). Build the CLI with `-w @testpion/cli`. Import `yaml` only through `util/lazy-yaml.ts`.

**Not reviewed yet:** several RAG components (calibration, labels, ablation, trend, embedding map, monitor fields), load charts and samples, `simulations.ts`, `graphql-mock.ts`, the certificate screens. Environment tabs that are not on screen are still closed without a question.
