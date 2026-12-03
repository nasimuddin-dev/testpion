---
title: "Benchmarks"
description: "How to run the performance benchmark suite and interpret its results."
---

::: v-pre

# Benchmarks

```bash
npm run build -w @testpion/shared -w @testpion/core
npm run bench                               # 10,000 HTTP tests, 100 workers
npm run bench -- --tests 100000 --workers 200 --records 1000000
```

The benchmark reports total duration, tests per second, p50/p95/p99, failures, peak memory, peak CPU, dataset streaming rate and large-JSON parse time.

Reference run (8-core laptop, Node 26):

| Metric | Value |
|---|---|
| 10,000 HTTP tests, 100 workers | 3.3 s (≈3,000 tests/s), 0 failures |
| p50 / p95 / p99 | 18 / 37 / 75 ms |
| Peak memory | ≈290 MB |
| Dataset streaming | ≈570,000 JSONL records/s |

These figures are measurements from one machine, not guarantees; run the benchmark on your own hardware.

## The load generator

How much load one machine can produce is set by what the generator itself spends per request. `npm run bench:load` measures it against a local server that runs in other processes (half the cores), next to a bare `node:http` keep-alive loop with the same number of connections:

```bash
npm run build -w @testpion/shared -w @testpion/core
npm run bench:load                                  # 1, 100 and 1,000 users, 5 s each
npm run bench:load -- --users 1,50,500 --seconds 10 --json out.json
```

Reference run (4 cores / 8 threads laptop, Node 26, one generator thread):

| Users | Requests per second | Bare node:http | p50 / p95 | Generator CPU per request |
|---:|---:|---:|---|---:|
| 1 | 11,250 | 9,400 | 0.08 / 0.15 ms | 62 µs |
| 100 | 22,500 | 14,000 | 3.9 / 6.8 ms | 48 µs |
| 1,000 | 16,600 | 12,800 | 56 / 70 ms | 62 µs |

Before 0.59 the same run gave 4,100, 7,500 and 5,400 requests per second (164 to 259 µs per request): a request whose bytes are the same on every send is now prepared once and handed straight to the connection pool, and its answer is counted without being decoded. A request that signs each send (Digest, NTLM, OAuth 1, AWS, Hawk, EdgeGrid), uploads files, retries or has redirect options goes the full way as before.

**Several generator threads.** One thread sends about as much as one CPU core can, so a test of 50 users or more is spread over worker threads (one per 50 users, up to half the cores, because the server under test is often on the same machine; `--workers <n>` chooses, `--workers 1` keeps one thread). Each thread has its own users and connections and posts its counts once a second; latencies are added up as histograms, so the percentiles are those of the whole test. The same run with `npm run bench:load -- --users 200,1000 --workers <n>` (the server has the other half of this laptop's cores, so it is the limit at four threads):

| Users | 1 thread | 2 threads | 4 threads | p95 at 1 / 4 threads |
|---:|---:|---:|---:|---|
| 200 | 18,000 | 25,100 | 34,000 | 15.8 / 10.8 ms |
| 1,000 | 13,400 | 22,100 | 32,400 | 82.7 / 43.2 ms |

A generator that is itself out of CPU reports latencies that are its own queueing, not the server's: with four threads the same server shows half the p95.

:::
