---
title: "Load testing"
description: "Load test HTTP endpoints, whole collections and LLM providers with virtual users, ramp-up, rate limits and safeguards."
---

# Load testing

::: tip In short
A load test sends many requests at once to see how fast and stable an API stays. Choose how many virtual users and how long, then read latency, errors and throughput.
:::

::: v-pre

Configure virtual users, duration, ramp-up and ramp-down, a global requests-per-second cap, and think time. The results include throughput, p50/p90/p95/p99 latency, error rate, status code distribution and connection failures, the server time (time to first byte, p50 and p95) and connections (how many requests opened a new one and its average set-up time, or reused one; mostly new connections means the server does not keep them alive), with live charts: requests per second, p95 latency, errors per second and virtual users over time (one crosshair across all four; hover for the values at that second) and a status-code bar with counts and shares.

Every finished load test is kept in the workspace (`runs/load/history.jsonl`, the newest 500): under the results, *Earlier load tests* shows the p95 latency and throughput of the last runs as trends and lists them with virtual users, requests per second, p95, error rate and whether the pass rules held; click a run to compare the others with it (change in requests per second and p95, green when better). With a saved load test open, only its runs are shown. AI agents read the same history with the `load_history` MCP tool; `load_test` runs, and `testpion load` runs in a workspace (`-w`, `--saved` or `--collection`), are recorded too.

LLM targets also report tokens per second, input and output tokens, estimated cost, time to first token, time between tokens and total generation time.

**Save the results.** The down arrow at the right end of the results' bar saves them as JSON (the configuration, the pass rules and every number); its **▾** has CSV tables (per request, or per step for a flow, status codes, per second), the [report](#the-report) (one self-contained HTML page), and Markdown. See [Save and export results](/getting-started/save-and-export-results).

**Environment:** the **Environment** field picks what a load test runs against ([the same picker everywhere](/getting-started/finding-your-way#the-environment-the-same-way-everywhere), **PRODUCTION** in red); it starts on the active environment. The result's header shows the environment the run used as a badge, and `testpion load --json` / `load_test` name the `environment`.

**Safeguards:** by default, only localhost and private-network hosts can be targeted. Remote hosts require an explicit opt-in (**Allow remote hosts**, `--allow-remote`) and a confirmation; without it, a redirect to a remote host is not followed and counts as an error (for a request, the steps of a flow, a collection run with its scripts and a script's `tp.sendRequest` alike). A load test against an environment marked as production asks first, with the same question as every send and run ([Production](/api-testing/environments#production)): the Load view no longer has a production switch of its own. From the terminal it needs `--allow-production` for data-changing requests. The number of virtual users is capped in Settings. Only load test systems you own or are authorised to test.

```bash
testpion load http://127.0.0.1:4010/health --vus 50 --duration 30 --ramp-up 5
```

## The plan: shape, model and stop rules

A load test follows a **plan**: how the load changes over the test, what the number means, how users pause, and when the test ends. The plan is drawn under the fields before the test runs, and a mistake in it is said in place.

**Shape.** *Ramp up, hold, ramp down* is the classic three numbers. The other shapes are built from the number and the duration you give:

| Shape | What it does | The question it answers |
|---|---|---|
| Ramp | climbs for a fifth of the time, holds, ends | how does it behave at the expected load? |
| Steps | five equal steps up | where does it start to slow? |
| Spike | a tenth of the load, a sudden peak, back | does it recover? |
| Soak | the peak for nearly all the time | leaks and slow decay |
| Stress | climbs to three times the number | where does it give way? |
| Stages | any shape, written out | |

**Stages** are `duration:target`, comma separated: `30s:50, 2m:50, 10s:0` ramps to 50 in 30 seconds, holds two minutes and ends in 10 seconds. `!` after a target jumps to it at once instead of ramping (`1m:100!`). Durations take `ms`, `s`, `m` and `h`.

**The number is** virtual users, or iterations started per second:

- *Virtual users* (a closed model): each user sends again when its answer is back. A slow server slows the load down, so the numbers flatter it.
- *Iterations started per second* (an open model, "arrivals"): iterations start at the asked rate whatever the server does, as real traffic does. **Most users at once** caps how many run at the same time (ten times the rate unless you say); an iteration that finds every user busy is **dropped** and counted, and the results show *Dropped arrivals*: more than none means the server could not keep up with the rate.

**Pauses.** *Think time* is a pause after each request: `500` (fixed), `500±200` or `uniform:300-700` (evenly spread), `gaussian:500/100` (mean / deviation) or `poisson:500` (users that act independently). *Pacing* makes each user start an iteration at most that often, however fast the server answers.

**When it ends, other than by time.** *Iterations per user* stops a user after that many (the test ends when all have); *On an error* goes on, starts the next iteration, stops that user or stops the test; **Stop the test as soon as a rule is lost** ends a test whose pass rule can no longer hold, so a broken build does not load a server for the whole duration. The results say why a test ended before its time.

```bash
testpion load http://127.0.0.1:4010/health --stages "30s:50, 2m:50, 10s:0"
testpion load http://127.0.0.1:4010/health --shape spike --vus 200 --duration 120
testpion load http://127.0.0.1:4010/health --arrivals --stages "1m:100, 5m:100" --max-users 500 --threshold "p95<300" --abort-on-fail
testpion load http://127.0.0.1:4010/health --vus 10 --iterations 100 --think "500±200" --pacing 1000 --on-error stopUser
```

`--max-iterations <n>` ends the test after that many in all and `--start-delay <seconds>` waits before the first. AI agents pass the same as `plan` to the `load_test` tool; the app reads a plan with the RPC `load.plan` (the stages, their text and the target over time).

**Several threads.** A test of an HTTP endpoint or a collection with 50 virtual users or more is sent from several generator threads (one per 50 users, up to half the CPU cores), so one machine produces several times the load and the latencies are the server's rather than the generator's own queueing; the results' header says how many threads sent it. The plan holds across the threads: users, arrival rate, request rate and iterations are shared out exactly, and the rules of the whole test (stop on a lost rule, stop the test on an error) are kept in one place. `testpion load --workers <n>` chooses the number (`1`: one thread). Flows, gRPC and LLM targets run in one thread. Numbers: [Benchmarks](/performance/benchmarks#the-load-generator).

### A request rate, and a schedule of rates

**Max req/sec** (`--rps`) holds the whole test to so many requests a second, however many users there are (for a flow, or a collection with its scripts, it is so many runs started a second: hold one step of a flow with `load: { rate: 5 }`). Give a schedule instead of a number and the limit moves over time, in the same words as the stages:

```bash
testpion load https://staging.example.com/api/pets -u 50 --duration 210 --rps "30s:10, 2m:100, 1m:100"
```

That ramps the limit to 10 requests a second over 30 seconds, to 100 over two minutes, and holds it (`1m:100!` jumps instead of ramping; the last rate stays to the end of the test). The users must be able to reach the rate: with too few, the test sends what they can. For a rate of *iterations started* whatever the server does, use the arrivals model above.

In a flow, one step can have its own rate and users can be held to go together (see [What a step does under load](#what-a-step-does-under-load)).

## Data: a row for each iteration or user

A load test that sends the same request again and again measures a cache. Give it a **data feed**: a dataset of the workspace (a CSV, JSON or JSONL file in `datasets/`, a spreadsheet, or a query of a database), and every iteration runs with a row of it. The row's fields are variables: with a column `email`, write `{{email}}` in the URL, a header or the body.

- **Load ▸ Data**: choose the dataset, then *a row for each iteration* (the default) or *a row for each user* (a user keeps its row for the whole test: its own account).
- The rows go **in order, again from the first** after the last (the default), **in order, each once** (the test ends when the data does, and says so), or **in random order**.
- From a terminal: `testpion load --collection Shop --feed users.csv --feed-end stop`, with `--feed-per user`, `--feed-order random`, and `--feed-query` for a database or a sheet. `--feed` also takes a file path outside the workspace.
- It works for a URL, a collection and a flow (in a flow the row's fields are the run's variables, like a data-driven run).

The rows cost nothing while the test runs: a request or a collection is resolved **before** the test, once per row, so the generator sends prepared requests at full speed (JMeter reads and substitutes while it sends). For that reason a request or a collection takes the first 10,000 rows of a dataset; a flow takes 100,000. With several generator threads the rows are shared out, so *each once* still means once in the whole test. A row that names another host passes the same safeguards as the target.

## Before and after the test (set-up and tear-down)

A load test can have a flow that runs **once before** the load and one that runs **once after** it: create the data the test needs, log in once for everybody, and remove what was created.

- **Load ▸ Before the test / After the test**: choose a flow of the workspace (a file under Tests). From a terminal: `testpion load ... --setup seed.yaml --teardown clean.yaml`.
- What the set-up leaves in the variables (what its steps `extract`, such as a token or the id of what it created) reaches the test: a request or a collection is resolved with it, every run of a flow starts from it, and the tear-down has it too.
- The test starts only when the set-up **passes**: a set-up that fails says which step and why, and no request of the test is sent.
- The tear-down runs whatever happened to the test (finished, stopped, a lost rule); its own result is shown with the results and never changes them.

It works for every kind of target. (For a login *per user*, use a flow as the scenario with a step marked `load: { once: true }`.)

## Coming from JMeter

Where each JMeter element is here, on one page: [TestPion for JMeter users](/performance/jmeter).

Import a JMeter test plan (`.jmx`) like any other file: drop it on the window, **Import** ▸ choose, or `testpion import plan.jmx -w <workspace>`. The plan becomes things you already know here, and the import report says what had no place:

| In the plan | Here |
|---|---|
| Test plan | a collection (its comment as the description) |
| setUp / tearDown Thread Group | a folder and a load test like any thread group; to run it once around another test, make it a flow and choose it as that test's [Before / After the test](#before-and-after-the-test-set-up-and-tear-down) |
| Thread group | a folder, and a **saved load test** of that folder (users, ramp-up, duration or loops, what to do on an error) |
| Controller | a folder; the logic of an If, Loop, While or other logic controller is not carried (the report names it): use a [flow](#a-flow-as-the-scenario) for branches and loops. In a flow, Once Only is `load: { once: true }`, Throughput (per cent) `share`, Random `oneOf`, Interleave `inTurn`, Critical Section `lock`, Transaction `transaction` ([what a step does under load](#what-a-step-does-under-load)) |
| HTTP Request | a request: method, URL (HTTP Request Defaults applied), parameters or body (raw, form, multipart), timeout |
| HTTP Header Manager | headers of the collection, the folder or the request it sits in |
| User Defined Variables, `${__P(name,default)}` | an environment (*plan name* variables) |
| `${name}`, `${__UUID()}`, `${__time()}`, `${__Random(a,b)}` | `{{name}}`, `{{$guid}}`, `{{$timestampMs}}`, `{{$randomInt(a,b)}}`; a function with no equal stays as text and is named |
| Response Assertion, JSON Assertion, Duration Assertion | a check (status, a JSON value) or a generated test |
| Regular Expression, JSON and Boundary extractors | a test script that sets the variable (`tp.variables.set`); in a flow, the same as declared [extractors](/test-runner/integration-testing#take-a-value-from-any-response) (regex, between, css, xpath, jmespath; from headers, cookies, status, URL; match number, default) |
| Assertions and extractors under a thread group or controller | the test script of that folder: it runs after every request inside |
| Constant, Uniform, Gaussian and Poisson timers | the load test's think time (`500`, `uniform:300-700`, `gaussian:500/100`, `poisson:500`) |
| Constant Throughput Timer, Throughput Shaping Timer | the load test's request rate, or its [schedule of rates](#a-request-rate-and-a-schedule-of-rates); for one step, `load: { rate: 5 }` |
| Synchronizing Timer | `load: { together: 10, within: 5s }` on the step |
| Aggregate Report, Summary Report, the HTML dashboard (APDEX, response times over time, the distribution) | [the report](#the-report): `--report load.html`, also from a `.jtl` |
| View Results Tree, Save Responses to a file | [the sample log](#the-sample-log): failures and one request in N, with request and response |
| Cookie Manager, listeners | nothing to do: every virtual user keeps its own cookies, and results are always collected |
| CSV Data Set | the load test's [data feed](#data-a-row-for-each-iteration-or-user): the dataset of that file name, a row for each iteration (recycle, or stop at the end of the file); put the file in `datasets/` (the report says so, and which header line it needs) |
| Pre- and post-processors, assertions on every sample | a collection [with its scripts](#with-its-scripts-for-every-user): the results say what they cost |
| Several thread groups | [several scenarios](#several-scenarios-in-one-test): together by weight, or one after the other |
| Retrieve all embedded resources, HTTP Cache Manager, clear cookies / cache each iteration | a step's [`resources:`](#a-page-like-a-browser-loads-it) with a cache per user; `--fresh-users` |
| Backend Listener (InfluxDB, Graphite) | [live numbers out](#live-numbers-in-your-own-dashboards): InfluxDB, Prometheus remote write, OpenTelemetry |
| PerfMon Metrics Collector (plugin, with its server agent) | [the server beside the load](#the-server-beside-the-load): any Prometheus endpoint |
| JSR223 / BeanShell elements, JDBC, JMS and other samplers, plugin thread groups' shapes | not imported: each is named in the report with its place in the plan |

Run a thread group's load test from **Load ▸ Saved**, or `testpion load --saved "<plan> · <thread group>" -w <workspace> -e "<plan> variables"`. Undo takes the whole import back, load tests included.

### Old results (.jtl)

A JMeter results file is read as a finished load test, so an old baseline sits in the load history beside new runs: **Load ▸ Import JMeter results (.jtl)** (on a load test with no results yet), or

```bash
testpion load --jtl results.jtl -w . --threshold "p95<500" "errors<1%"
```

It prints the same numbers as a test run here (throughput, percentiles, a row per label, errors by cause, server time from the Latency column), checks the same pass/fail rules (exit 1 when one fails), writes `--json`, and with a workspace keeps the run in the history. The CSV form needs its header line; the XML form is read too. The file is read line by line, so its size does not matter.

## Replay a server access log

Send the requests of a server's access log again, at the pace they arrived. In the **Load** view choose **Access log (replay)** as the target; from a terminal:

```bash
testpion load --access-log access.log --base-url http://localhost:8080 --dry-run   # what would be sent; nothing is
testpion load --access-log access.log --base-url http://localhost:8080 --speed 2 --threshold "p95<500" "errors<1%"
```

The format is found from the lines: Apache and nginx common and combined logs (also with a virtual host first and a request time after the user agent), JSON lines (nginx `escape=json`, Caddy, any logger with `time`, `method`, `path`, `status` keys), AWS load balancer logs, and W3C logs with a `#Fields:` line (CloudFront, IIS). A `.gz` file is read as it is. The file is read line by line, so its size does not matter. Lines that cannot be read are counted, and the first ones are listed with the reason.

The replay uses the [arrivals model](#the-plan-shape-model-and-stop-rules): each second starts as many requests as the log has for it (`--speed 2` plays it twice as fast), in the recorded order, and the test ends after the last one. A log longer than 200 seconds is replayed in wider steps (a plan has at most 200 stages). The log is the target and the shape of the test, so a URL, `--collection`, `--stages`, `--arrivals`, `--rps` and `--feed` are refused beside it; thresholds, reports, `--header`, `-e` and the safeguards (`--allow-remote`) work as in any load test.

- **Only GET and HEAD are replayed.** `--replay-method GET POST --allow-writes` replays others; a log has no request bodies, so they are sent without one. Do this against a test system only.
- **Only the method and the path are replayed.** A log has no cookies or authorization; query values that look like a credential (`token=`, `api_key=`, `signature=` …) are left out and counted. Give the authorization with `--header "Authorization: Bearer {{token}}"`.
- Images, styles, scripts and fonts are left out (`--keep-static` keeps them). `--include "/api/**"` and `--exclude` choose paths: `*` is anything but a slash, `**` anything, a pattern without `*` is that path and all below it.
- At most 10,000 requests (`--max-requests`): the first ones in time.
- `--base-url` is where they go: a URL, or a `{{variable}}` of the environment.

**In the app.** With the **Access log (replay)** target the view asks for the log and where its requests go, and leaves out the shape, the users and the duration: the log decides them.

- **Access log** is a file of the workspace (`logs/access.log`) or a path on this computer; **Choose…** picks one.
- **Send to** is the address of the test system, or a variable such as `{{baseUrl}}` of the environment you pick.
- **Speed**, **Most requests**, **Only these paths**, **Leave out** and **Methods** are the options above. Two toggles replay the writes (POST, PUT, PATCH and DELETE, without a body) and the static files. **Headers** are sent with every request, for example an authorization.
- **Preview what would be sent** reads the log and sends nothing. It shows the number of requests, the time they take, the highest and the average rate, the format, the lines that were not read, what was left out and why, and the paths with their counts.
- **Start load test** replays it. The results, the pass/fail rules, the history and the safeguards are those of every load test: a host that is not local needs **Allow remote hosts**, and an environment marked as production asks first.

**For an AI agent.** The MCP tool `load_test` takes the log in its plan: `{ "plan": { "accessLog": { "file": "logs/access.log", "baseUrl": "http://localhost:8080", "speed": 2, "maxRequests": 500, "methods": ["GET"], "allowWrites": false, "include": ["/api/**"], "exclude": ["/api/admin"], "dryRun": true } } }`. Only `file` and `baseUrl` are needed. The file is inside the workspace. With `dryRun: true` the answer is the JSON below and nothing is sent. Without it the log is replayed and the answer is that of any load test, with `accessLog: { file, format, read, requests, durationSec, notes }`. The limits of the tool stay: local hosts only, at most 50 requests in flight, at most 60 seconds. A longer log is refused with the `speed` that makes it fit.

`--dry-run` prints the requests, the time they take, the highest and the average rate, the paths with their counts and what was left out. With `--json <file>` (or `--json -` for the terminal) it is JSON: `{ file, format, lines, read, skipped, skippedCount, baseUrl, durationSec, stages, summary: { requests, durationMs, peakRps, meanRps, byMethod, byPath, dropped }, notes, sent: false }`.

## Saved load tests

**Save** (next to the title, or <kbd>Ctrl</kbd>+<kbd>S</kbd>) keeps the whole configuration: the target, headers and body, users, duration, the plan (shape or stages, model, pauses, stop rules), rate limit and pass/fail rules. It appears under **Saved** in the sidebar, where you can group load tests in folders and right-click one to **Run** it again. Load tests open in tabs like requests, each with its own unsaved changes: a single click in **Saved** opens a preview tab (its name in italics) that the next click replaces, a double-click keeps it, and the first line of the view says where it is (*Load tests › folder › name*). Saved load tests are kept in the workspace file `library/load-tests.json`. Run one from a terminal or CI by name; options you type there win over the saved ones, and `{{variables}}` resolve from the `-e` environment:

```bash
testpion load --saved "Health smoke" -e Staging --duration 30
```

## A whole collection

Choose **Collection** as the target in the **Load** view (or `testpion load --collection`) to load-test a user journey instead of one endpoint: every virtual user sends the collection's HTTP and GraphQL requests in order, again and again, like Postman's performance tests. Pick the whole collection or one folder.

- **Auth, headers and variables:** each request has what the collection and its folders give it, as in a normal run: authorization, headers, settings and variables. The other variables come from the environment picked in the **Environment** field. They are resolved once, before the load starts.
- **Warm-up:** unless you ask (see below), scripts don't run under load (they would measure the script sandbox rather than the API). Turn on **Run it once first with scripts** (`--warm-up`) to run the selection once like the Collection Runner: values its scripts set, such as a login token, are then used by the load test. Variables that are still undefined are listed.
- **Cookies:** each virtual user keeps its own cookies, so a *log in → use the session → log out* sequence works for every user.
- **Results:** besides the totals, a **Per request** table shows each request's count, errors and p50/p95/p99, and how many passes through the collection were made.

```bash
testpion load --collection "Veterinary API" -w . -e Staging --folder Patients --warm-up --vus 20 --duration 60
```

### With its scripts, for every user

When one login for everybody is not the test (each user needs its own token, a script signs every request, the checks in the test scripts decide what failed), turn on **Run the scripts and checks for every user** (`--scripts`, MCP `scripts: true`). Every virtual user then runs the selection like the Collection Runner does: pre-request and test scripts, `tp.test` checks, `setNextRequest`, with its own variables and cookies. What a script sets stays for that user's later passes, so a login request can skip itself once the user has a token.

- **A failed check is an error**, counted under its request with its message as the cause.
- **What the scripts cost is in the results:** the time the scripts and checks took for a request (p50, p95) and their share of the users' time. A share of 20% means a fifth of every pass went to scripts, not to the API: the request rate you see is that much lower than the machine could send. The response times stay the requests' own.
- **A data file** gives each pass its row, as variables and as `tp.iterationData`.
- The run uses one process: scripts are not split over the load workers.

```bash
testpion load --collection "Veterinary API" -w . -e Staging --scripts --vus 20 --duration 60
```

## A gRPC method

Choose **gRPC method** as the target (or `testpion load <server> --grpc <method>`) to load-test a unary or server-streaming method: give the server (`localhost:50051`, `grpcs://host:443` for TLS), the method (`package.Service/Method`), the message as JSON and optional metadata. The methods come from the server through reflection (or `--proto` files in the CLI). Each virtual user calls the method again and again over one HTTP/2 connection; results count gRPC status codes (`OK`, `NOT_FOUND` …), and anything other than `OK` is an error.

```bash
testpion load localhost:50051 --grpc vet.v1.PetService/GetPet -d '{"id":"1"}' --vus 20 --duration 30 --threshold "p95<50"
```

## A flow as the scenario

Choose **Test file (a flow)** as the target (or `testpion load --test-file <file>`) to put a whole flow under load: every virtual user runs the flow file again and again, steps in their order with their dependencies, extracted values, checks and blocks, each user with its own variables and cookies (a login step logs each user in). Users, duration, ramp up / down, the request rate (one run of the flow at a time per token) and think time (`--think <ms>`, between runs) work as for other targets, and every host a step sends to goes through the safeguards first.

The results count every step that sends something as a request; delays, `set`, `log`, `condition`, `assert` and `script` steps keep their own row but stay out of the request count and the response times unless they fail. **Per step** lists each step's requests, errors and p50 / p95 / p99, and the header says how many runs of the flow there were, how many failed and how long a run took (p50 / p95). Rules can name a step: `p95[Create order]<400`.

```bash
testpion load --test-file rest/checkout.yaml -w . -e Staging --vus 20 --duration 60 --ramp-up 10 --think 500 --threshold "errors<1%" "p95[Pay]<800"
```

Every run of the flow knows who runs it: `{{$user}}` is the number of the virtual user (1, 2, …) and `{{$iteration}}` which of that user's runs this is, so a step can send `user-{{$user}}@example.test` or an order number no other user has. With a [data feed](#data-a-row-for-each-iteration-or-user) the row's fields are variables too, with `{{$row}}` (the whole row) and `{{$index}}`. (A request or a collection is resolved before the test, so it has no user number: give it a data feed with *a row for each user*.)

### A page like a browser loads it

An HTML page is not one request: the browser fetches its style sheets, scripts, images and frames too, six at a time, and keeps what the server lets it keep. A step says so with `resources:`.

```yaml
tests:
  - name: Home page
    url: "{{baseUrl}}/"
    resources: true                       # or a map: { parallel: 6, cache: true, only: "\\.(css|js|png)$", max: 100 }
```

- **What is fetched:** images, scripts, style sheets and icons (`<link>`), frames, media and their posters; each address once, `<base href>` honoured, with the cookies of the run. Links (`<a>`) are not followed, and an answer that is not HTML is left alone.
- **The step's time is the page's:** the HTML and everything it embeds. A resource that fails fails the step and is named.
- **The cache is the user's own.** A copy that is still fresh (`Cache-Control: max-age`, `Expires`) is not asked for again; a stale one is asked for with `If-None-Match` / `If-Modified-Since`, and a `304` costs no body. Under load a virtual user keeps its cache and its cookies between its runs, like a returning visitor.
- **A new visitor each run:** turn on **Every run starts as a new visitor** (`--fresh-users`): no cookies, nothing cached, for every run of every user.
- **Results:** how many resources were fetched, how many were answered "not changed", how many came from the users' caches, how many failed.

The same key works in an ordinary run of the flow (the cache then lasts that run).

### Not only HTTP

A flow's steps can be WebSocket, Socket.IO, MQTT, Kafka, gRPC, GraphQL, [SQL queries, TCP exchanges and local programs](/test-runner/integration-testing#databases-sockets-and-programs-as-steps), and all of them run for every virtual user. Realtime steps add a **Realtime** line to the results: connecting and the first message after sending (p50, p95) and the messages each way. The hosts of databases and TCP addresses pass the same safeguards as URLs before the test starts.

### Several scenarios in one test

Real traffic is a mix: most users browse, a few buy. Each scenario is a flow of its own; **Add a scenario** under the test file (or `--scenario`, twice or more) runs them in one load test, with one plan, one set of stop rules and one set of results.

```bash
testpion load -w . -e Staging --scenario "Browse=rest/browse.yaml:70" "Buy=rest/checkout.yaml:30" --vus 50 --duration 120 --threshold "errors<1%" "p95[Buy / Pay]<800"
```

- **Together** (the default): every virtual user belongs to one scenario for the whole test, the users shared out by weight: with 70 and 30, seven users in ten browse and three buy. The share holds from the first user on, so it holds while the plan ramps too.
- **One after the other** (`--scenario-order sequence`): all the users run the first scenario, then the next, each for its weight's share of the test's time.
- **Results:** a **Per scenario** table (its share, runs, failed runs, requests, and how long a run took), and the steps named after their scenario (`Buy / Pay`), which is the name a rule or a transaction uses.
- A flow knows which scenario it runs in: `{{$scenario}}`.

A weight is any positive number; only the proportions count. A scenario's name is its file's name unless you give one (`name=file:weight`).

### What a step does under load

A step of the flow can say what it does when the flow is under load, with one key, `load:`. An ordinary run of the flow still runs every step as written.

```yaml
tests:
  - name: Log in
    url: "{{baseUrl}}/login"
    extract: { token: $.token }
    load: { once: true }                 # the user's first run only; the token stays for its later runs
  - name: Search
    url: "{{baseUrl}}/search?q=shoes"
    load: { share: 30% }                 # in 30 % of the runs
  - name: Open a product
    url: "{{baseUrl}}/products/1"
    load: { oneOf: browse, weight: 3 }   # one step of the group a run, at random: this one three times as often
  - name: Open the offers
    url: "{{baseUrl}}/offers"
    load: { oneOf: browse }
  - name: Cart
    url: "{{baseUrl}}/cart"
    load: { transaction: Checkout }      # Cart and Pay are timed and reported as one row, Checkout
  - name: Pay
    url: "{{baseUrl}}/pay"
    dependsOn: [cart]
    load: { transaction: Checkout, lock: payment }   # one user at a time through the steps of this lock
```

| Key | Under load |
|---|---|
| `once: true` | The step runs in the user's first run only (until it has passed). What that run left in the variables, such as a token, is where the user's later runs start. Steps that wait for it run without waiting. |
| `share: 30%` | The step is in that part of the runs, chosen at random each run. |
| `oneOf: <group>` | Of the steps naming the group, one runs each run, at random; `weight:` makes one more likely than the others. |
| `inTurn: <group>` | Of the steps naming the group, one runs each run, in turn: the first, the second, … for each user. |
| `lock: <name>` | One user at a time goes through the steps naming the lock. The wait is not part of the step's time. |
| `rate: 5` | At most 5 of this step a second, across all the users (`5/s`, `300/m`): a user that comes too soon waits its turn. The wait is not part of the step's time. |
| `together: 10` | Users wait at the step until 10 are waiting, then all go at once: a spike on one request (a sale opening, everybody paying at once). `within: 5s` is the longest a user waits for the others (10 s unless set); then whoever waits goes. |
| `transaction: <name>` | The steps naming the transaction are timed together: a row of its own in **Per step** (its count is the runs it was in, its time the sum of its steps), and rules can name it: `p95[Checkout]<800`. Give a pause step the same transaction to count the pause in. |

A step that waits (`dependsOn`) for a step a run leaves out by `share`, `oneOf` or `inTurn` is left out with it, so a branch stays whole. Loops, conditions and branches are the flow's own blocks (`repeat`, `forEach`, `if`, a condition step, `until`).

AI agents use `load_test` with `test_file`. See also [Run a flow at scale](/test-runner/integration-testing#run-a-flow-at-scale).

## Load from several machines

One machine sends as much as its cores and its network allow. For more, or to send from several places, start **load agents** on your other computers or CI runners and let one machine (the controller) run the test through them. Nothing is hosted and nothing goes through a service: the machines are yours and they talk to each other directly.

On each machine that sends:

```bash
testpion load agent
# Load agent on port 7411 (TLS). It sends HTTP requests only, for whoever has this pairing code:
# pV3…Qk.6f1c…e2
```

On the controller, the same `testpion load` as always, with the agents:

```bash
testpion load --collection Shop -w . --vus 400 --duration 120 --allow-remote \
  --agent 10.0.0.21:7411=pV3…Qk.6f1c…e2 10.0.0.22:7411=Zr8…1b.90aa…7c
```

The controller checks the test once (safeguards, production question), asks each agent what it has, shares the users out (a generator thread for each 50 users, as many as the agents' cores allow), reads their counts every second and adds them up, latencies included, into one result: the same live numbers, thresholds, report and history as a test from one machine. `Ctrl+C` on the controller, or a lost threshold with **Stop the test as soon as a rule is lost**, stops every agent; an agent whose controller goes away stops by itself.

What can run on agents is a URL or a collection without its scripts, with data rows. A flow, scripts, gRPC and requests that send a file run on the machine that has the workspace. The server under test needs an address the agents can reach (`localhost` would be each agent's own machine, and is refused).

In the app the same is the **Load agents** field of a load test: `host:port=code` for each agent, separated by spaces. Keep the code in a secret variable and write `10.0.0.21:7411={{AGENT_CODE}}`, so the code is not saved with the load test. AI agents pass `plan: { agents: ["10.0.0.21:7411={{AGENT_CODE}}"] }` to the `load_test` tool (agents on this computer or its network).

### What keeps an agent yours

- **TLS, and a pairing code.** An agent answers only over TLS, with a certificate it makes itself. The pairing code is a token and the certificate's fingerprint: the controller checks the fingerprint before it sends anything, the agent checks the token before it does anything. Give the code to the controller in `--agent`, or in the environment variable `TESTPION_LOAD_AGENTS` (several separated by commas) so it is not in the command line.
- **HTTP requests only.** No scripts, no programs, no flows, and no request that reads a file of the agent's machine.
- **Its own limits.** `--allow-host api.staging.example.com *.test.example.com` names the only hosts it will send to (redirects are then not followed, and an OAuth 2.0 token address must be one of them); a request with a proxy of its own is never run; `--max-vus` (1000) and `--max-duration` (3600 s) cap what it accepts; the test's safeguards and the machine's network policy are checked again on the agent. One test at a time.
- A new start makes a new code. `--identity agent.pem --token <secret>` keeps certificate and token, so the code stays the same across starts (for CI); the identity file holds the private key and stays on the agent's machine.

### From CI, with several runners

Agents are jobs like any other, on runners that can reach each other and the server under test (self-hosted runners in one network; hosted runners of separate jobs cannot reach each other). Make the identity once (`testpion load agent --identity agent.pem --token <secret> --once`, note the code it prints, stop it) and keep three secrets: the identity file's text, the token, and the pairing code.

```yaml
# .github/workflows/load.yml
name: Load test
on: workflow_dispatch
jobs:
  agent:
    strategy:
      matrix:
        runner: [load-a, load-b, load-c]          # labels of your self-hosted runners
    runs-on: [self-hosted, "${{ matrix.runner }}"]
    steps:
      - run: npm install -g testpion
      - run: printf '%s' "$IDENTITY" > agent.pem
        env: { IDENTITY: "${{ secrets.LOAD_AGENT_IDENTITY }}" }
      # one test, then the job ends; only the staging API may be sent to
      - run: testpion load agent --once --identity agent.pem --allow-host api.staging.example.com
        env: { TESTPION_LOAD_AGENT_TOKEN: "${{ secrets.LOAD_AGENT_TOKEN }}" }
        timeout-minutes: 30
  controller:
    runs-on: [self-hosted, load-controller]
    steps:
      - uses: actions/checkout@v4
      - run: npm install -g testpion
      - run: >
          testpion load --collection Shop -w . --vus 600 --duration 300 --allow-remote
          --agent-wait 120 --threshold "p95<800" "errors<1%" --report load.html
        env:
          # load-a:7411=<code>,load-b:7411=<code>,load-c:7411=<code> (one identity: the same code on each)
          TESTPION_LOAD_AGENTS: "${{ secrets.LOAD_AGENTS }}"
      - uses: actions/upload-artifact@v4
        if: always()
        with: { name: load-report, path: load.html }
```

`--agent-wait 120` lets the controller start with the agents: it asks again until they answer. The job fails when a threshold is lost, like any load test in CI.

## Users with addresses of their own

A server, a load balancer or a rate limit that looks at the client address sees one client when every user sends from the same address. Give the test a list of this computer's addresses (IP aliases on a network card, or several cards) and the users send from them in turn: user 1 from the first, user 2 from the second, and round again.

```bash
testpion load --collection Shop -w . --vus 100 --source-address 10.0.0.21 10.0.0.22 10.0.0.23 10.0.0.24
```

In the app it is **Send from** on the Load view; from an agent, `plan.sourceAddresses`. An address this computer does not have is refused before anything is sent, with the addresses it has. It applies to HTTP requests (GraphQL included) and TCP steps, in every kind of load test, and each address has connection pools of its own, so the fast sending path is kept. At most 32 addresses.

## The report

**Report (HTML)** under the results' down arrow, or `--report` in the CLI, writes one page you can mail or attach to a build: no scripts, nothing loaded from the network, light and dark.

```bash
testpion load https://staging.example.com/api/pets -u 50 --duration 120 --threshold "p95<500" "apdex>=0.85" --report load.html --json load.json
testpion load --from load.json --report load.html          # later, from the saved numbers
testpion load --jtl results.jtl --report jmeter.html       # from a JMeter results file
```

The charts cover the whole test (a long one in wider steps, at most 600 points), and the percentiles include requests that got no answer, with the time they waited. The report holds the verdict with every rule and what was measured, the headline numbers, four charts over time (throughput, p95 response time, errors, users; hover a point for its value), the response time distribution, percentiles for every request and the server's first byte, a row per request or step, the errors by cause and the status codes, and the set-up of the test.

**APDEX** is one number between 0 and 1 for "were users satisfied": a request answered within the target time counts 1, within four times the target a half, and a slower or failed one nothing. The target is 500 ms unless you set **Satisfied within (ms)** on the load test (`--apdex 300` in the CLI). 0.94 and up reads as excellent, 0.85 good, 0.7 fair, 0.5 poor. A rule can ask for it: `apdex>=0.85`.

## The server beside the load

A response time says the server is slow, not why. Give the load test a Prometheus endpoint of the system under test (**Server metrics from**, `--server-metrics`) and it is read every two seconds while the test runs: its numbers are drawn under the load's charts, on the same time axis, and they are in the report and in `--json` (`server`).

```bash
testpion load --saved "Checkout" -w . --server-metrics http://server:9100/metrics
testpion load "http://localhost:8080/api/orders" --server-metrics http://localhost:8080/metrics --server-metric "rate(http_server_requests_seconds_count)" "Pool = hikaricp_connections_active"
```

- **Nothing to install from TestPion:** the endpoint is [node_exporter](https://github.com/prometheus/node_exporter) or [windows_exporter](https://github.com/prometheus-community/windows_exporter) on the server (the machine's CPU and memory), or the application's own `/metrics` (then the process's CPU and memory). It runs on your machine; TestPion only reads it.
- **Metrics to follow** (`--server-metric`): a gauge by name (`http_requests_in_flight`, the sum of its series), a counter as its increase per second (`rate(http_requests_total)`), only some series (`db_pool{state="idle"}`), with a title (`Pool = db_pool`). Without names: CPU and memory.
- A reading that fails is counted and the next one tried: the test never waits for the server's metrics.

## Live numbers in your own dashboards

**Send live numbers to** (`--metrics-out`) sends the numbers of each second while the test runs to the time-series store you already watch, so the load is on the same dashboard as everything else:

| Store | Address |
| --- | --- |
| InfluxDB (line protocol, v2 or v1) | `influxdb:http://localhost:8086/api/v2/write?org=me&bucket=load` |
| Prometheus (remote write; also Mimir, VictoriaMetrics, Grafana Cloud) | `prometheus:http://localhost:9090/api/v1/write` |
| OpenTelemetry (OTLP over HTTP, to a collector) | `otlp:http://localhost:4318` |

```bash
testpion load --saved "Checkout" -w . --metrics-out "influxdb:http://localhost:8086/api/v2/write?org=me&bucket=load" --metrics-header "Authorization: Token $INFLUX_TOKEN"
```

What is sent, each second, with the test's name and environment as labels: `testpion_load_requests_per_second`, `testpion_load_errors_per_second`, `testpion_load_p95_milliseconds`, `testpion_load_active_users`, `testpion_load_requests_total` and `testpion_load_errors_total` (InfluxDB: one measurement, `testpion_load`, with these as fields; OpenTelemetry: `testpion.load.…`).

- **It never slows the test.** One write is in flight at a time; a write that fails or takes more than three seconds is dropped, and the results say how many seconds were sent and how many were not, with the reason.
- **A token** goes in **Authorization for the store** (`Token {{influxToken}}`, kept in a variable), `--metrics-header`, or the `TESTPION_METRICS_AUTH` environment variable in CI.
- Prometheus must accept remote write (`--web.enable-remote-write-receiver`).

A collector on your own computer that takes the numbers and shows them to Prometheus (`otelcol --config collector.yaml`):

```yaml
receivers:
  otlp:
    protocols:
      http: { endpoint: 127.0.0.1:4318 }
exporters:
  prometheus: { endpoint: 127.0.0.1:9464 }
service:
  pipelines:
    metrics: { receivers: [otlp], exporters: [prometheus] }
```

## Errors by cause

When requests fail, the results say **why**, not only how many: a table of the errors grouped by cause, most frequent first. A cause is the status (`HTTP 503`), the network error (`NetworkError: connect ECONNREFUSED …`), a gRPC code, or in a flow the failing check of the step (`expected $.total to be 5, got 3`); for a collection or a flow each cause names the request or step it came from. The table is in the results, in the HTML, CSV and JSON exports (`errorCauses`) and in `testpion load` output. At most 100 causes are kept apart (the rest are counted together), so a message with an id in it cannot grow the list without end.

### When a rate limit answers

A test that runs into a rate limit measures the limiter and not your API: a refused request is answered at once. When requests were refused (`429`, or `RESOURCE_EXHAUSTED` of gRPC), the results say what share, in the Load view, the terminal and the report, and as `rateLimited` in the JSON. Send fewer requests a second, or lift the limit for the test.

## The sample log

A load test counts requests; it does not keep them. The **sample log** is the part it keeps, so a failure can be read instead of guessed from its status: the first 100 failed requests, with the user, the time, the cause, and what was sent and what came back (headers and the start of each body, secrets masked like everywhere else). It is under the results (**Sample log**: choose a row), in `--json`, and in the report's numbers.

```bash
testpion load https://staging.example.com/api/pay -u 50 --duration 60 --samples failures.jsonl
testpion load https://staging.example.com/api/pay -u 50 --duration 60 --sample-every 1000 --samples samples.jtl
```

- It costs nothing while nothing fails: requests still go the generator's fast way. After a request fails, its next sends are read whole until the log is full, so the first failure of a request shows only what was counted and the ones after it show the response.
- **Keep one request in** (`--sample-every 1000`) also keeps one request in that many whether it failed or not, the latest 100: a look at what a normal answer was.
- `--samples <file>` writes JSON Lines, or the columns of a JMeter results file when the name ends in `.jtl` or `.csv` (JMeter's listeners read it). The results' down arrow has both as **Samples**.
- For a flow, a failed step is kept with its cause and time; to read its request, run the flow by itself.

## Slower than the last build? (a baseline)

A threshold is a fixed line. A baseline asks the other question: did this build get worse than the one before? Keep the results of a run, and give them to the next:

```bash
testpion load http://127.0.0.1:4010/health --vus 20 --duration 30 --json baseline.json
# later, on the new build
testpion load http://127.0.0.1:4010/health --vus 20 --duration 30 --baseline baseline.json --fail-on-regression
```

The run prints p50, p95, p99, throughput and the error rate beside the baseline's with their change, and `--fail-on-regression` ends with exit code 1 when one of them is worse than the tolerance allows. `--tolerance 10` is the default: latency may be 10% slower and throughput 10% lower, and the error rate may rise one point (a load test is never the same twice; a difference under a millisecond never counts). In a workspace, `--baseline last` takes the latest run of the same test from the load history, `--baseline last:5` the median of its last five (so one odd run does not decide, and a build that gets a little slower every time is seen; runs with the same users and duration are used when there are any, and a run that was stopped never is), and a run id from `testpion load history` takes that one. In CI, keep `baseline.json` of the main branch as an artifact or in a cache and compare each pull request with it. A baseline that ran other users or another duration is said in a note. AI agents pass `plan: { baseline: "last" }` to `load_test`.

## Pass or fail (thresholds)


Give rules that decide whether the test passed, like k6 thresholds. They're checked on the final numbers: in the **Load** view under **Pass if** (a green or red summary with each rule's actual value), and with `--threshold` in the CLI, which exits with 1 when a rule fails (so a CI job fails on a slow build):

```bash
testpion load http://127.0.0.1:4010/health --vus 20 --duration 30   --threshold "p95<300" "errors<1%" "rps>=100"
testpion load --collection "Veterinary API" -w . --threshold "p99[Get patient]<800" --json load.json
```

`--junit load.xml` writes the verdict for a CI server: a test case per rule. For a pipeline that runs a saved load test, right-click it and choose **Run in CI…** ([CI/CD](/test-runner/ci-cd#generate-a-pipeline)).

| Rule | Meaning |
|---|---|
| `p50`, `p90`, `p95`, `p99`, `avg`, `min`, `max` `< 500` | Latency in ms (`1s` works too). |
| `errors<1%` / `error_rate<1%` | Share of failed requests; `errors<5` is a count. |
| `rps>=50`, `requests>=1000` | Throughput and total requests. |
| `ttft_p95<800`, `tokens_per_sec>=20` | LLM targets. |
| `p95[Get patient]<400` | One request of a collection. |

Operators: `<`, `<=`, `>`, `>=`. A rule for a number the test didn't produce fails. Without thresholds, the CLI fails when more than 5% of requests failed. The `--json` file and the `load_test` MCP tool (`thresholds: [...]`) include each rule's result.

:::
