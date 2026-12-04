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
| Non-GUI mode for CI, exit code from assertions | `testpion load … --threshold "p95<500" "errors<1%"`: [pass or fail](/performance/load-testing#pass-or-fail-thresholds) |

## What is different

- **One model.** A request you debugged in the REST view is the request the load test sends. Nothing is rebuilt in a test plan.
- **Prepared before, fast during.** Variables and data rows are resolved before the test starts, so the generator sends prepared requests. How fast that is on your machine: [benchmarks](/performance/benchmarks).
- **Plain files.** Load tests, flows and datasets are small YAML and CSV files in your workspace, made to be reviewed in git.
- **No plugins to install.** Rate schedules, realtime protocols, live metrics out and server metrics are part of the app.
- **For AI agents too.** Everything here has a command with `--json` and an MCP tool.

## Not there yet

So you know before you move a plan:

- JMS, FTP, LDAP and mail samplers.
- Replaying an access log as load.
- Writing a `.jmx` back out.
- XML schema (XSD) validation.
- Load agents are started and used from the command line; they send HTTP requests (flows, scripts and gRPC run on the machine that starts the test).

A plan that uses one of these still imports: the import report names each element that had no place, with where it sat in the plan.
