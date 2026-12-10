# JMeter gap backlog (Load view and flows vs Apache JMeter)

Date: 2026-12-03. Owner request: analyse what Apache JMeter does and how TestPion can offer all of it. Nothing here is built; this is the analysis and a backlog (ids `JM-…`). Sizes and the definition of done are the ones of [README.md](README.md): every item has its CLI command with `--json`, its MCP tool and its `llms.txt` lines.

## 1. Method, sources, limits

- Read on 2026-12-03: the front page of https://jmeter.apache.org/ (protocol list, recorder, CLI mode, HTML report, extractors, scriptable samplers, functions, distributed testing, "JMeter is not a browser").
- The component lists below (thread groups, controllers, timers, config elements, processors, assertions, listeners, functions) are from my knowledge of JMeter 5.6; the component reference and the function reference were **not re-read** today. Check a component's exact options on its page before building its item.
- The popular plugin set (jmeter-plugins.org: Ultimate / Stepping / Concurrency / Arrivals thread groups, Throughput Shaping Timer, PerfMon, Parallel Controller, WebSocket samplers) is named where people expect it; it is not part of Apache JMeter.
- TestPion's side was read in the code and docs on `main` after v0.58.1: `packages/core/src/load/*`, `docs/performance/load-testing.md`, `docs/test-runner/overview.md`, `docs/test-runner/integration-testing.md`, `packages/core/src/protocols`, `packages/core/src/import`, `packages/core/src/runner/db-datasets.ts`.

## 2. What JMeter is

A test plan is a tree: **thread groups** (the users and their schedule) hold **samplers** (one request of some protocol) inside **logic controllers** (loops, conditions, transactions). Around them: **timers** (pauses and pacing), **config elements** (defaults, cookies, data files), **pre- and post-processors** (prepare a request, extract from a response), **assertions** and **listeners** (results). A recorder builds plans from browser traffic, the plan runs headless from a terminal, several machines can generate load together, and an HTML report is made from the results file.

It works at protocol level: no JavaScript, no rendering. So does TestPion; this is the same class of tool.

## 3. What TestPion has today (verified)

| Area | What exists | Where |
|---|---|---|
| Targets | one HTTP request, an LLM provider, a collection or folder in order, a gRPC method, a flow file as the scenario | `load/load.ts` (`LoadTarget`) |
| Load shape | virtual users, duration, ramp up, ramp down, one global requests-per-second cap, one fixed think time | `LoadTestConfig` |
| Results | throughput, p50/p90/p95/p99, error rate, status codes, connection failures, time to first byte, new and reused connections, four live charts, per request / per step tables | Load view, `LoadSnapshot` |
| Pass or fail | thresholds (`p95<300`, `errors<1%`, `p95[Step]<400`), exit code 1 in CI | `load/thresholds.ts` |
| History | every run kept, trends, compare with an earlier run | `load/history.ts` |
| Saved tests | saved load tests with folders, tabs, Run again | Load view |
| Scenario logic (flows) | condition, repeat, for each (list or dataset), parallel groups, sub-flow, script, set variable, delay, wait until (polling), assert, log, finally lane | `runner/flow-*.ts` |
| Extraction and checks | JSONPath extraction, checks on status, body, headers, time and more | test files |
| Data | datasets (CSV, JSON, JSONL, Markdown), rows from PostgreSQL and MySQL (read-only query) | `runner/datasets.ts`, `db-datasets.ts` |
| Per-user state | each virtual user has its own cookies and variables (collection and flow targets) | `collection-load.ts`, `flow-load.ts` |
| Recording | the Debugger captures browser and app traffic; a flow or a collection is made from the exchanges | `debugger/*`, `flow-from-exchanges.ts` |
| Protocols outside load | HTTP, GraphQL, SOAP (WSDL import), gRPC, WebSocket, Socket.IO, MQTT, Kafka, MCP, SSE | `protocols/*` |
| Headless | `testpion load …`, `load_test` and `load_history` MCP tools, CI | CLI, MCP |
| Export | results as JSON, CSV, HTML, Markdown | shared output module |
| Safeguards | local hosts only unless allowed, production asks first, a cap on users | `checkLoadSafeguards` |
| Imports | Postman, Insomnia, Bruno, HAR, OpenAPI, curl and others; **no JMeter (.jmx)** | `import/*` |

## 4. JMeter feature by feature

Status: **has** = equal or better, **part** = some of it, **no** = missing.

### 4.1 Users and schedule (thread groups)

| JMeter | TestPion | Gap |
|---|---|---|
| Thread group: threads, ramp-up, loop count or duration, start delay | **part** | no "N iterations per user" stop rule, no start delay |
| Several thread groups in one plan, run together or one after another | **no** | one target per load test; no mix such as 70% browse, 30% buy |
| setUp and tearDown thread groups | **part** | collection warm-up runs once with scripts; no tear-down, none for other targets |
| Action on a sampler error: continue, start next loop, stop user, stop test | **no** | always continues |
| Open model thread group, Arrivals (plugin): a rate of new users, not a fixed number | **no** | only a closed model with a rate cap |
| Stepping / Ultimate / Concurrency thread groups (plugins): stages and spikes | **no** | one ramp up, one plateau, one ramp down |
| Same user on each iteration (keep or clear cookies and cache per loop) | **part** | cookies are kept per user; no choice |

### 4.2 Pauses and pacing (timers)

| JMeter | TestPion | Gap |
|---|---|---|
| Constant timer | **has** | think time |
| Uniform, Gaussian, Poisson random timers | **no** | think time is fixed |
| Constant Throughput and Precise Throughput timers, Throughput Shaping (plugin) | **part** | one global cap; no target per scenario or per request, no schedule of rates |
| Synchronizing timer (hold N users, release together) | **no** | |
| Pacing (a fixed time per iteration) | **no** | |

### 4.3 Scenario logic (logic controllers)

| JMeter | TestPion flows | Gap |
|---|---|---|
| Loop, ForEach | **has** | `repeat`, `forEach` |
| If | **has** | condition with true / false branches |
| While | **part** | wait until polls one request; no loop over several steps |
| Transaction controller (several requests timed as one) | **no** | per-step and whole-run timings only |
| Once Only | **no** | (log in once per user, then loop the rest) |
| Random, Random Order, Interleave, Switch | **no** | |
| Throughput controller (run this branch for N% of iterations) | **no** | |
| Runtime controller (run a branch for N seconds) | **no** | |
| Module, Include, Test Fragment | **has** | sub-flow |
| Critical Section (one user at a time) | **no** | |
| Parallel controller (plugin) | **has** | parallel groups |
| Simple controller (grouping) | **has** | frames and groups on the canvas |

### 4.4 Config elements

| JMeter | TestPion | Gap |
|---|---|---|
| CSV Data Set Config: each user or each iteration takes the next row; sharing modes; stop or recycle at the end | **part** | datasets drive a flow per row in a functional run; under load there is no feed of rows to users |
| HTTP Request Defaults, Header Manager | **has** | environments, collection and folder defaults |
| Cookie Manager | **has** | per user |
| Cache Manager (browser-like cache, conditional requests) | **no** | |
| Authorization Manager (Basic, Digest, Kerberos) | **part** | the app's auth types; Kerberos to check |
| DNS Cache Manager (own resolver, static hosts) | **no** | |
| Keystore Config (a client certificate per user) | **part** | client certificates per host, not per user |
| User Defined Variables, Counter, Random Variable | **has** | variables, dynamic variables, script |
| JDBC connection configuration | **part** | read-only dataset queries only |
| Login Config, LDAP / FTP / TCP / Java defaults | **no** | those protocols are missing (4.7) |

### 4.5 Extraction and preparation (post- and pre-processors)

| JMeter | TestPion | Gap |
|---|---|---|
| JSON Extractor, JSON JMESPath Extractor | **part** | JSONPath yes; JMESPath no |
| Regular Expression Extractor, Boundary Extractor | **no** as a declared extractor | possible in a script step today |
| XPath and XPath2 Extractor, CSS Selector Extractor | **no** as a declared extractor | needed for SOAP and HTML pages |
| Extract from headers, cookies, status, URL; match number N or all; default value | **part** | to check per source |
| JSR223 / BeanShell pre- and post-processors | **part** | `tp.*` scripts run in flows; collection scripts are skipped under load |
| HTML Link Parser, URL rewriting modifier | **no** | |
| Result Status Action Handler | **no** | same gap as "action on error" |
| Automatic correlation (third-party recorders) | **no** | a flow from captured exchanges already links some values; to measure |

### 4.6 Assertions

| JMeter | TestPion | Gap |
|---|---|---|
| Response (text, code, headers; contains, matches, equals, not), Duration, Size | **has** | checks |
| JSON, JSONPath | **has** | |
| JMESPath | **no** | |
| XPath, XML well-formed, XML Schema | **part** | to check; needed for SOAP |
| HTML (Tidy), MD5Hex, Compare, SMIME | **no** | rarely used |
| JSR223 assertion | **has** | script checks |

### 4.7 Protocols (samplers)

| JMeter | TestPion | Gap |
|---|---|---|
| HTTP(S), REST, SOAP | **has** | plus HTTP/2, which JMeter's own sampler lacks |
| HTTP sampler: fetch embedded resources with a parallel pool, like a browser | **no** | |
| HTTP sampler: file upload, multipart, proxy, timeouts, redirects | **has** | |
| HTTP sampler: source address per user (IP spoofing) | **no** | |
| GraphQL | **has** | |
| JDBC request (any SQL under load) | **no** | datasets read only |
| JMS (publish, subscribe, point to point) | **no** | Kafka and MQTT exist, outside load |
| TCP sampler | **no** | |
| FTP | **no** | |
| LDAP | **no** | |
| SMTP, POP3, IMAP | **no** | |
| OS Process sampler (a command) | **no** | |
| Java request, JUnit request, BeanShell / JSR223 sampler | **part** | script step in JavaScript; Java code cannot run here |
| Access Log sampler (replay a server log) | **no** | HAR import is the nearest |
| Debug sampler, Flow Control Action (pause, stop) | **has** | log step, delay; flow debugger |
| WebSocket (plugin) | **part** | exists as a protocol; not a load target |
| gRPC, MQTT, Kafka (plugins) | **part** | gRPC is a load target; MQTT and Kafka are not |
| LLM providers, MCP tools | **has** | JMeter has neither |

### 4.8 Results (listeners and reports)

| JMeter | TestPion | Gap |
|---|---|---|
| Summary and Aggregate report, graphs | **has** | |
| View Results Tree (each sample's request and response) | **no** | a load run keeps numbers only; no sampled failures to open |
| Results file (JTL: one line per sample) for later analysis | **no** | totals and per-second series only |
| HTML dashboard: APDEX, percentiles over time, response time distribution, active threads over time, top errors, per-transaction tables | **part** | one HTML page of tables; no APDEX, no distribution, no error breakdown by cause |
| Backend Listener (InfluxDB, Graphite) for live dashboards | **no** | |
| Save responses to files, Simple Data Writer | **no** | |
| Assertion results per sample | **part** | flow steps count checks; failures are not listed by assertion |
| PerfMon (plugin): server CPU and memory beside the load | **no** | |
| Compare runs, trends over time, thresholds | **has** | JMeter needs plugins or CI for this |

### 4.9 Recording

| JMeter | TestPion | Gap |
|---|---|---|
| HTTP(S) Test Script Recorder (proxy, own certificate, include and exclude patterns) | **has** | the Debugger, with more ways to capture |
| Recording into transactions per page, think times from the recording | **no** | |
| Recording templates | **part** | flow examples |

### 4.10 Functions and properties

| JMeter | TestPion | Gap |
|---|---|---|
| `__Random`, `__RandomString`, `__UUID`, `__time`, `__timeShift`, `__counter` | **has** | dynamic variables (list to compare one by one) |
| `__threadNum`, `__iterationNum`, `__machineName`, `__samplerName` | **no** | no user number or iteration number as variables under load |
| `__CSVRead`, `__StringFromFile`, `__FileToString` | **part** | datasets; file bodies |
| `__P`, `__property`, `-J` on the command line | **part** | `--var` and environments; to check for `testpion load` |
| `__groovy`, `__jexl3`, `__javaScript` | **has** | scripts |
| Function Helper dialog | **has** | variable popover and completion |

### 4.11 Running at scale

| JMeter | TestPion | Gap |
|---|---|---|
| CLI mode | **has** | |
| Distributed testing: one controller, several load generators | **no** | one process on one machine |
| Tens of thousands of threads on a tuned JVM | **part** | one Node process, one thread for the engine; the real ceiling is not measured for load generation |
| Maven, Gradle, Jenkins plugins | **part** | CI configs and exit codes; no plugin needed |

### 4.12 The IDE and the ecosystem

| JMeter | TestPion | Gap |
|---|---|---|
| Tree editor, enable / disable an element, search, undo, templates | **has** | flow canvas, YAML editor, Problems strip |
| Plugin manager and third-party plugins | **no** | by design so far; script packages are the nearest |
| Opens `.jmx` files | **no** | the migration path people need first |

## 5. What "all features" should mean here

Three groups; only the first is worth building as it is in JMeter.

1. **Build:** everything about load shape, pacing, scenario logic, data feeds, extraction, results and scale. This is where JMeter is ahead, and it is what makes a load tool trusted.
2. **Build differently:**
   - Java, JUnit, BeanShell and Groovy elements cannot run in TestPion. Their place is the `tp.*` script step; the importer converts what it can and lists the rest for a person (or the AI assistant) to rewrite.
   - Distributed testing: JMeter uses machines you own. TestPion should do the same (your machines, your CI runners), never a hosted runner: the cloud direction of 2026-11-13 rules out cloud runners.
   - Plugins: a documented sampler interface inside the repository first; a public plugin system is a separate decision.
3. **Build only on demand:** FTP, LDAP, mail (SMTP, POP3, IMAP), SMIME, MD5 and HTML Tidy assertions, the Access Log sampler. Each adds a dependency and a security surface for few users. They are listed in phase 6 so the list is complete.

One thing JMeter does not have and TestPion should keep: one model. A flow already is the scenario for functional tests, monitors and load. The work below extends flows and the load settings; it does not add a second, JMeter-shaped tree.

## 6. Design in short

- **Load plan:** a saved load test grows from one target into a plan: several **scenarios** (each a flow, collection, request or call) with a weight or its own users, and a **schedule** of stages. The file stays YAML in the workspace, in git.
- **Executors:** closed model (users) and open model (arrivals per second), each driven by the stage list. The current settings become a plan with one scenario and three stages, so nothing saved breaks.
- **Workers:** the engine runs users in worker threads (one per core by default) and merges their numbers with mergeable histograms, so percentiles stay exact enough across workers. The same merge is what distributed agents use.
- **Sample log:** optional, bounded: every failure (up to a cap) with request and response, and one sample in N; written as JSONL and JTL-compatible CSV.
- **Measure first** (project rule): JM-001 fixes how many requests per second one machine generates today and where the time goes, before any engine change.

## 7. Backlog

### Phase 0: measure and migrate

- [x] **JM-001 Generator benchmark** (S, done 2026-12-03: `npm run bench:load`; the fast send path it led to tripled the rate, 7,500 → 22,500 requests/s at 100 users on one thread). Requests per second and latency overhead of the load engine against a local server, for 1, 100, 1,000 and 5,000 users; where the time goes. *Accept:* numbers in `docs/performance/benchmarks.md` and a budget test.
- [x] **JM-002 Import a JMeter plan (.jmx)** (L). Thread groups to a load plan, HTTP samplers to requests or flow steps, controllers to flow blocks, CSV Data Set to a dataset feed, extractors and assertions to `extract` and checks, timers to think time, User Defined Variables to an environment, `${var}` and `${__fn()}` to `{{var}}` and dynamic variables. What cannot be converted (JSR223, Java, JMS …) is listed in the import receipt with the element's name and place. *Accept:* the plans shipped with JMeter's templates import with a receipt; a test per element kind.
- [x] **JM-003 Import results (.jtl)** (S). Open a JMeter results file as a run in the Load history, so old baselines compare with new runs.

### Phase 1: load shape and pacing

- [x] **JM-101 Stages** (M). A list of stages (target users or rate, for how long, ramp or step) with presets: ramp, steps, spike, soak. A preview chart of the plan before it runs.
- [x] **JM-102 Open model** (M). Arrivals per second with a cap on concurrent users; says when the cap was hit (the server is slower than the arrival rate).
- [x] **JM-103 Stop rules** (S). Iterations per user, total iterations, start delay, and stop early when a threshold is already lost (abort on fail).
- [x] **JM-104 Random think time and pacing** (S). Fixed, uniform, Gaussian and Poisson pauses; pacing as a fixed time per iteration; per scenario and per step.
- [x] **JM-105 Rate targets** (M). A requests-per-second target per scenario and per step, and a schedule of rates.
- [x] **JM-106 On error** (S). Per scenario and per step: continue, start the next iteration, stop this user, stop the test.
- [x] **JM-107 Rendezvous** (S). Hold N users at a step and release them together, with a timeout.

### Phase 2: scenarios and data

- [x] **JM-201 Several scenarios in one load test** (L). Weights or users per scenario, run together or in sequence; results per scenario. Depends on JM-101.
- [x] **JM-202 Set-up and tear-down** (S). A flow that runs once before the load and one after, for every target kind; values it sets reach the users.
- [x] **JM-203 Data feed** (M). A dataset as a feed under load: next row per user or per iteration, shared or per user, recycle or stop at the end, random order. Database rows too.
- [x] **JM-204 Flow blocks for load** (M). Once per user, while (several steps), random one of, random order, in turn (interleave), switch, run for N% of iterations, run for N seconds, one user at a time.
- [x] **JM-205 Transactions** (S). A group of steps timed and reported as one row, with or without its pauses; thresholds can name it.
- [x] **JM-206 Extractors** (M). Declared extractors beside JSONPath: regular expression, between two boundaries, XPath, CSS selector, JMESPath; from body, headers, cookies, status or URL; match number or all; default value.
- [x] **JM-207 Checks to match** (S). JMESPath, XPath, XML Schema and size checks where missing. *(Built: jmespath, xpath, css, size, is-xml, and `xml-schema` (XSD 1.0 validation written in the engine, no native library; XSD 1.0 only).)*
- [x] **JM-208 User and iteration variables** (S). The user's number, the iteration's number, the scenario's name and the generator's name as variables.
- [x] **JM-209 Scripts under load for collections** (M). Run a collection's scripts for each user with a measured cost shown in the results, instead of skipping them.
- [x] **JM-210 Browser-like HTTP** (M). Fetch a page's embedded resources with a pool per user, a cache per user (conditional requests), a choice to clear cookies and cache each iteration.

### Phase 3: results

- [x] **JM-301 Sample log** (M). Failures and one sample in N kept with request and response (bounded, secrets masked); open one from the results like a history entry; export as JSONL and JTL-compatible CSV.
- [x] **JM-302 Errors by cause** (S). A table of errors grouped by status, check and message, per step.
- [x] **JM-303 Report** (M). The HTML report gains APDEX (with its two limits as settings), percentiles over time, the response time distribution, users over time and the error table; `testpion load report <run|file.jtl>` builds it later from a saved run.
- [x] **JM-304 Live metrics out** (M). Send the per-second numbers while the test runs to InfluxDB, Prometheus remote write or OpenTelemetry; a small local collector config in the docs.
- [x] **JM-305 Server numbers beside the load** (M). Read CPU, memory and custom metrics from a Prometheus endpoint or an agent on the server and draw them on the same time axis.

### Phase 4: scale

- [x] **JM-401 Worker threads** (L). Users spread over worker threads; mergeable histograms; one live view. *Accept:* JM-001's numbers scale with cores within a stated factor.
- [x] **JM-402 Load agents on your machines** (L). *Built: load/agents.ts, `testpion load agent`, `--agent`. HTTP and collection targets without scripts (the shards a worker thread gets); flows, scripts and gRPC stay on the controller. The controller itself sends nothing. In the app: Load ▸ Load agents; MCP: `load_test` `plan.agents` (2026-12-04).* `testpion load agent` on other computers or CI runners; the controller sends the plan and the data, splits the users, merges the results, and stops everything on one command. Paired with a token, TLS on, safeguards checked on every agent. No hosted runner.
- [x] **JM-403 A run from CI with several runners** (S). *Built: `--identity`, `--once`, `--agent-wait`, and the workflow in docs/performance/load-testing.md (self-hosted runners that reach each other).* A workflow example that starts agents as jobs and one controller.

### Phase 5: more load targets

- [x] **JM-501 WebSocket, Socket.IO, SSE** (M). *Built: steps under load already; now connection time and first-message latency per step and in the load results, `events: N` to wait for messages. SSE is an HTTP step.* Connect, send, wait for a message, as steps under load; connection time and message latency.
- [x] **JM-502 MQTT and Kafka** (M). *Built with JM-501: the same numbers; publish and consume in one step gives end-to-end latency. Not built: a separate consume rate per topic.* Publish and consume rates, end-to-end latency.
- [x] **JM-503 SQL request** (M). *Built: `type: sql` (packages/core/src/samplers/sql.ts).* A query or statement as a step and as a load target (PostgreSQL, MySQL first), with writes allowed only by an explicit setting and never against production without the usual question.
- [x] **JM-504 TCP request** (M). *Built: `type: tcp` (samplers/tcp.ts).* Send bytes or text, read until a mark or a length; TLS optional.
- [x] **JM-505 Command step** (S). *Built: `type: command` (samplers/command.ts); allowed per program and arguments with `testpion trust command`, no prompt in the app yet.* Run a local command as a step, off by default, allowed per workspace like other code execution.
- [x] **JM-506 JMS** (L). Publish and subscribe for the brokers people name; only on demand, since each broker needs its own client. *Built: a `stomp` step (alias `jms`) for brokers that speak STOMP (ActiveMQ, Artemis, RabbitMQ with the plugin), plus `amqp`, `nats`, `redis` and `kafka` steps. Left out: the brokers' native wire protocols (OpenWire, IBM MQ).*
- [x] **JM-507 Source address per user** (S). *Built: net/source-address.ts, `--source-address`, **Send from**; HTTP and TCP steps (not WebSocket, gRPC or SQL connections).* Bind users to a list of local addresses.
- [x] **JM-508 Sampler interface** (M). *Built: packages/core/src/runner/samplers.ts; sql, tcp and command are written on it. The older step types were NOT moved onto it (they are dispatched by name in execute.ts): a refactor with no user-visible gain, left for when one of them is next changed.* The contract a new protocol implements to be a step and a load target; the built-in ones move onto it.

### Phase 6: on demand

- [x] **JM-601 FTP**, **JM-602 LDAP**, **JM-603 Mail (SMTP, POP3, IMAP)** (M each). *Built: the `ftp`, `ldap` and `mail` steps (docs: test-runner/protocol-steps.md), hand-written clients with no dependency. Their TLS paths have no tests yet.*
- [x] **JM-604 Replay a server access log** (M). *Built: `testpion load --access-log <file> --base-url <url>` (Apache / nginx, JSON lines, ALB, W3C; `.gz`; `--speed`, `--include`, `--exclude`, `--replay-method`, `--allow-writes`, `--dry-run`) on the arrivals model with the recorded rate per second and the requests as a feed; GET and HEAD by default, no bodies, cookies or credentials replayed. The same in the app (the **Access log (replay)** target of the Load view, with a preview of what would be sent: `load.accessLogPreview`, `load.start` with `accessLog`) and for agents (`load_test` with `plan.accessLog`, `dryRun` included; local hosts, 50 users and 60 s as always); one implementation in core (`load/access-log-replay.ts`). Left out: exact per-request offsets (requests start within their stage), `--duration-unit`, a saved access-log load test run with `testpion load --saved`.*
- [x] **JM-605 Recording into transactions with think times** (M): group captured exchanges by page and keep the pauses. *Built: **Keep think times** in the Create flow dialog, `testpion flow from-har --think-times` (`--gap`, `--max-think`), `think_times` on the MCP tool `flow_from_exchanges`: steps get `load: { transaction }`, each pause a delay step. The gap and the longest pause are settings everywhere: two fields in the dialog while the toggle is on (`debug.createFlow` `thinkGap`, `thinkMax`: durations as on the command), `think_gap_ms` and `think_max_ms` on the MCP tool. Left out: canvas frames per transaction, page titles as names, the shortest pause kept (250 ms) and the rounding (100 ms) as settings.*
- [x] **JM-606 Rare assertions** (S): MD5, compare two responses, HTML validity. *Built: the checks `hash`, `same-as`, `is-html` (structure, not the whole HTML standard).*
- [x] **JM-607 Export a load plan as .jmx** (L): only if people need to go back. *Built: `testpion load … --export-jmx <file.jmx>` for a URL, a collection, flows and saved load tests (thread groups, samplers, timers, CSV data set, extractors, assertions, transaction and once-only controllers; secrets as variables; a note for everything not carried). The same in the app (**Export as JMeter plan…** in the Load view, with the notes after the export: `load.exportJmx`) and for agents (`load_test` with `plan.exportJmx: "file.jmx"`, written inside the workspace, nothing sent). Left out: scripts and non-HTTP steps, an export of a replayed access log, an exact open model (stages and arrivals are approximated), a check against a JMeter install (read back with our own importer only).*

## 8. Order and first step

1. JM-001 (measure), then JM-002 (import): together they show where TestPion stands and let a JMeter user try it with their own plan.
2. Phase 1 and phase 2: the plan model. JM-101 and JM-201 change the saved file, so they come before the rest.
3. Phase 3, then phase 4. Phase 5 by demand.

Each phase ends with the full regression, as usual.

## 9. Open decisions (owner)

1. **Scope of "all":** is the three-group split of section 5 right, or must FTP, LDAP, mail and JMS be in the first release of this work?
2. **Distributed load:** agents on the owner's or the user's machines only (assumed), in line with the cloud decision.
3. **Plugins:** an internal sampler interface now and a public plugin system later (assumed), or public from the start.
4. **Limits:** the cap on virtual users and the remote-host safeguard stay as they are (assumed); a real load tool will be pointed at remote systems far more often, so the confirmation wording matters.
