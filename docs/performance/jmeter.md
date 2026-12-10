---
title: "TestPion for JMeter users"
description: "What JMeter does, done in TestPion: thread groups, samplers, timers, assertions, extractors, CSV data, distributed load, the HTML report and .jmx / .jtl import. With what is different and what is not there yet."
---

# TestPion for JMeter users

If you know JMeter, you already know what TestPion's load testing does. The difference is the shape: there is **no second tree** of thread groups, controllers and config elements to learn. The requests, collections and flows you test with every day are the scenario, and a load test adds users, time and pass/fail rules to them.

Your existing plans come along: [import a `.jmx`](/performance/load-testing#coming-from-jmeter) and every thread group becomes a saved load test; [read a `.jtl`](/performance/load-testing#old-results-jtl) and an old baseline sits beside new runs.

## Where each JMeter thing is

| In JMeter | In TestPion |
|---|---|
| Thread Group (users, ramp-up, loops, duration) | A load test in the **Load** view, or `testpion load`: [the plan](/performance/load-testing#the-plan-shape-model-and-stop-rules) |
| Several thread groups | [Several scenarios in one test](/performance/load-testing#several-scenarios-in-one-test), together by weight or one after the other |
| setUp / tearDown Thread Group | [Before and after the test](/performance/load-testing#before-and-after-the-test-set-up-and-tear-down) |
| Logic controllers (If, Loop, While, Once Only, Throughput, Random, Interleave, Critical Section, Transaction) | A [flow as the scenario](/performance/load-testing#a-flow-as-the-scenario), and [what a step does under load](/performance/load-testing#what-a-step-does-under-load) |
| HTTP Request, Header Manager, Cookie Manager, Cache Manager, embedded resources | Requests and collections; every user keeps its own cookies; [a page like a browser loads it](/performance/load-testing#a-page-like-a-browser-loads-it) |
| JDBC Request, TCP Sampler, OS Process Sampler | [SQL query, TCP and Command steps](/test-runner/integration-testing#databases-sockets-and-programs-as-steps) |
| WebSocket, MQTT, Kafka, gRPC samplers (plugins) | Built in: [not only HTTP](/performance/load-testing#not-only-http), [a gRPC method](/performance/load-testing#a-grpc-method) |
| Timers (Constant, Uniform, Gaussian, Poisson) | The load test's think time |
| Constant Throughput and Throughput Shaping Timer | [A request rate, and a schedule of rates](/performance/load-testing#a-request-rate-and-a-schedule-of-rates) |
| Synchronizing Timer | `load: { together: 10 }` on a step |
| CSV Data Set Config | [A row for each iteration or user](/performance/load-testing#data-a-row-for-each-iteration-or-user) |
| Regular Expression, JSON, XPath, CSS and Boundary extractors | [Take a value from any response](/test-runner/integration-testing#take-a-value-from-any-response) |
| Response, JSON, XPath, Size, Duration, MD5, Compare and HTML assertions | Checks: status, `jmespath`, `xpath`, `css`, `size`, `is-xml`, `is-html`, `hash`, `same-as` ([assertions](/test-runner/assertions)) |
| JSR223 pre- and post-processors | Scripts (`tp.*`), [for every user](/performance/load-testing#with-its-scripts-for-every-user) |
| Distributed testing (controller and servers over RMI) | [Load from several machines](/performance/load-testing#load-from-several-machines): agents on your own computers and CI runners, over TLS with a pairing code |
| IP spoofing | [Users with addresses of their own](/performance/load-testing#users-with-addresses-of-their-own) |
| Aggregate and Summary Report, HTML dashboard | [The report](/performance/load-testing#the-report) |
| View Results Tree, Save Responses to a file | [The sample log](/performance/load-testing#the-sample-log) |
| Backend Listener (InfluxDB, Graphite) | [Live numbers in your own dashboards](/performance/load-testing#live-numbers-in-your-own-dashboards): InfluxDB, Prometheus, OpenTelemetry |
| PerfMon Metrics Collector | [The server beside the load](/performance/load-testing#the-server-beside-the-load) |
| Access Log Sampler | [Replay a server access log](/performance/load-testing#replay-a-server-access-log): `testpion load --access-log access.log --base-url <url>` |
| HTTP(S) Test Script Recorder with transactions and think times | [Record a flow](/test-runner/integration-testing#record-a-flow) with [think times and transactions](/test-runner/integration-testing#think-times-and-transactions) |
| Saving a plan as `.jmx` | [Export a load test as a JMeter plan](#going-back-export-a-load-test-as-a-jmeter-plan) |
| Non-GUI mode for CI, exit code from assertions | `testpion load … --threshold "p95<500" "errors<1%"`: [pass or fail](/performance/load-testing#pass-or-fail-thresholds) |

## What is different

- **One model.** A request you debugged in the REST view is the request the load test sends. Nothing is rebuilt in a test plan.
- **Prepared before, fast during.** Variables and data rows are resolved before the test starts, so the generator sends prepared requests. How fast that is on your machine: [benchmarks](/performance/benchmarks).
- **Plain files.** Load tests, flows and datasets are small YAML and CSV files in your workspace, made to be reviewed in git.
- **No plugins to install.** Rate schedules, realtime protocols, live metrics out and server metrics are part of the app.
- **For AI agents too.** Everything here has a command with `--json` and an MCP tool.

## Going back: export a load test as a JMeter plan

::: v-pre

```bash
testpion load --saved "Checkout" -e staging --export-jmx checkout.jmx -w my-workspace
testpion load --collection "Shop API" --vus 50 --duration 5m --think uniform:300-700 --export-jmx shop.jmx -w my-workspace
testpion load --test-file checkout.yaml --stages "30s:50, 2m:50" --export-jmx checkout.jmx --json - -w my-workspace
```

`--export-jmx <file.jmx>` on `testpion load` builds the load test from the same options as a run (a URL, `--collection`, `--test-file` with `--scenario`, or `--saved`; users, times, rate, think time, data feed) and writes a JMeter 5.x test plan instead of sending anything. `--force` writes over an existing file; `--json <file>` (or `--json -`) gives `{ file, summary, notes }`.

**In the app.** In the **Load** view, **Export…** (beside **Save**) opens **Export as JMeter plan**, which writes the load test on screen: a URL, a collection, a flow with its scenarios, saved or not. The dialog has one choice, whether credentials are written as they are. **Export…** asks where to save the file, then lists what JMeter does differently and what to set before you run the plan. Nothing is sent. A gRPC target, a model and a replayed access log have no JMeter plan, and the button says so.

**For an AI agent.** The MCP tool `load_test` writes the plan instead of running the test when its plan names a file: `{ "collection": "Shop API", "virtualUsers": 50, "durationSec": 60, "plan": { "think": "uniform:300-700", "exportJmx": "load/shop.jmx" } }`. The file goes inside the workspace and never over an existing one. The answer is `{ file, summary, notes, sent: false }`. `plan.includeSecrets: true` writes literal credentials as they are.

| Here | In the JMeter plan |
|---|---|
| a scenario (a collection, a flow) | a Thread Group: users, ramp-up, duration, iterations per user, what to do on an error |
| an HTTP request | an HTTP Request with a Header Manager; a query as its parameters; a raw, form or multipart body |
| `load: { transaction }` | a Transaction Controller |
| `load: { once: true }` | a Once Only Controller |
| a delay step | a Constant Timer under the next request |
| the think time | a timer (constant, uniform, gaussian, poisson) |
| a request rate, the arrivals model | a Constant Throughput Timer |
| a data feed from a CSV file | a CSV Data Set Config |
| `extract:` JSONPath, regex, between, header, css | JSON, Regular Expression, Boundary and CSS Selector extractors |
| checks: status, contains, regex, equals / exists at a JSONPath, latency, header | Response, JSON and Duration assertions |
| `{{name}}`, `{{$guid}}`, `{{$timestamp}}`, `{{$randomInt(1,9)}}` | `${name}`, `${__UUID()}`, `${__time(/1000,)}`, `${__Random(1,9)}` |

The command lists everything that could not be carried, and the plan's Thread Groups say what was approximated:

- **Stages** become one ramp to the highest number of users, held to the end. The **arrivals model** becomes threads held to the peak rate by a Constant Throughput Timer: JMeter's threads wait for each answer (a closed model). Use JMeter's Open Model Thread Group for an open one.
- **Scripts**, conditions, loops over data, polling, parallel steps, sub-flows and steps that are not HTTP are not carried (JMeter scripts are Groovy). Each is named.
- Ramp-down, pacing, a limit of iterations in all and the rules that stop a test have no place in a Thread Group. A gRPC load test is not exported.
- **Variables** the requests use and no step sets become User Defined Variables. The values of the environment (`-e`) that are not secrets are written; a variable without one reads a JMeter property: run `jmeter -Jpage=2 -n -t checkout.jmx`.
- **Secrets are not written.** A literal token, password, API key or cookie, and every secret of the environment, becomes a variable to set (`-Jtoken=…`); `--include-secrets` writes literal credentials as they are.
- A base URL variable whose value is known becomes the server of each request.
- A data feed is named by its file: copy the CSV beside the `.jmx`.

Importing the exported plan again gives the same requests, checks and load settings (the think time of a scenario with several requests is a Flow Control Action in JMeter, which the import does not read back). The plan is checked by reading it back, not against every JMeter version: open it in JMeter once before you rely on it.

:::

## Not there yet

So you know before you move a plan:

- JMS, FTP, LDAP and mail samplers.
- XML schema (XSD) validation.
- Load agents are started and used from the command line; they send HTTP requests (flows, scripts and gRPC run on the machine that starts the test).

A plan that uses one of these still imports: the import report names each element that had no place, with where it sat in the plan.
