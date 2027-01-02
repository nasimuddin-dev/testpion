# Market comparison, 2026-12-27

Owner request: which similar products exist, which of their features TestPion has, which it lacks, and how to add them.

## 1. How this was made, and its limits

- **Competitors:** read from their own release notes and pages (listed in section 7), most of them from the last six months. Vendor pages describe their own product; nothing was installed or measured.
- **TestPion:** checked in the source of `main` at abc96df8 and in `docs/`. "No" means a search of the source found nothing; a feature under another name can be missed, so search again before building.
- **Weaker evidence:** Apidog, Charles, HTTP Toolkit and ReadyAPI come from search summaries, not from release notes. Fiddler Everywhere 8.5 (2026-11-30) could not be read. Prices change: check them before quoting.
- Sizes are those of `planning/README.md` (S, M, L, XL).

## 2. The market

| Product | What it is | What it added lately | What it asks for |
|---|---|---|---|
| **Postman** 12.41 | The largest API platform | Native Git, Kafka, Simulator (groups of mocks with delays and errors), Shared Vault with cloud secret managers, monitor from history, terminal, CLI in the installer, AI agents | Free is for one user; Team $19 per user per month (yearly) |
| **Insomnia** 13.5 | API client of Kong | Kong Konnect integration, OpenAPI 3.2, encrypted local database, confidential values hidden on screen, Git changes per endpoint | Free tier, paid enterprise |
| **Bruno** 4.4 | Git-native, open source | Mock server, OpenAPI sync that keeps edited values, "set as variable" from a selection, default headers shown and omitted per request, gRPC scripts, 1Password, folder tags, PR creation | Open source; paid tiers for teams |
| **Yaak** 2026.9 | Small, fast client | Import from Bruno, re-import with merge, breadcrumbs in JSON responses, Digest | Free personally, licence for work |
| **Hoppscotch** 2026.11 | Web and desktop, open source | Data-driven runs, MCP server, system certificate store, AI assistant | Free; paid enterprise |
| **Kreya** 1.22 | gRPC-first client | Prompts while sending, proto edition 2024, more vaults, breadcrumbs in responses | Free tier, paid |
| **Apidog** | Design, test, mock in one cloud product | AI test cases, branches | Free tier, paid |
| **Fiddler Everywhere** 8.x | Debugging proxy | Agent Inspector, Agent Cache (replays AI answers), scripting, host remapping, capture of one terminal session, CLI | Subscription |
| **HTTP Debugger** 10.11 | Windows sniffer without a proxy | Capture of chosen programs only, finds programs whose HTTPS it cannot read, MCP server | Paid licence, 7-day trial |
| **Proxyman** 26.7 | Debugging proxy, macOS first | Capture of programs that ignore the proxy, headless mode for AI agents, AND/OR filters | Free tier, paid |
| **JMeter** 5.6.3 | Load testing | No release since January 2024; 6.0 is being prepared | Free |
| **k6** 2.4, **k6 Studio** 2.0 | Load testing as code | MCP server, browser recording into a test, automatic correlation, tracing of the load test itself | Free; paid cloud |
| **Schemathesis** 4.36 | Finds faults from an OpenAPI document | Many small checks, e.g. an unsupported `Accept` | Free; paid service |

What they have in common in 2026: **collections in Git, an MCP server for AI agents, secret managers, and local mocks**. TestPion has all four.

## 3. What TestPion already has

| Area | TestPion | Compared with |
|---|---|---|
| Protocols | REST, GraphQL (with `@defer`), gRPC, Connect, WebSocket, Socket.IO, MQTT, Kafka with Schema Registry, SSE, SOAP, MCP; and AMQP, NATS, Redis, STOMP, LDAP, FTP, mail, TCP, SQL steps | More than any one of them |
| Import and export | Postman, Insomnia, Bruno, Hoppscotch, Yaak, HTTPie, Thunder Client, Apidog, HAR, WSDL, SoapUI, JMeter, WireMock, Mockoon, OpenAPI, AsyncAPI, Arazzo | More than any one of them |
| Auth | OAuth 1 and 2 (device code, token exchange, DPoP), AWS v4, Digest, SAML 2.0 assertion, mTLS, inherited | Equal to Postman |
| Secret managers | 1Password, HashiCorp Vault, AWS, Azure, Google | Postman sells this to Enterprise |
| Git | Changes by meaning, merge by request, pull-request text, code owners | Ahead of Insomnia and Bruno in merging |
| Mocks | HTTP, GraphQL, gRPC, WebSocket, AsyncAPI, MCP; stateful; faults and delays | Equal to Postman but for grouping (gap 1) |
| Debugger | Rules, breakpoints, scripts, HTTP/2, gRPC, AI call tab, host remapping, Protobuf and MessagePack, SAZ and HAR | Equal to Fiddler but for gaps 2 and 3 |
| Load | Users or arrivals, flows, scenarios, distributed agents, JTL, JMX both ways, live metrics, server metrics | Ahead of JMeter in use; gap 6 against k6 |
| Tests | Contracts (Pact), fuzzing with state, OWASP API probes, OpenAPI diff and drift, browser steps | Close to ReadyAPI |
| AI quality | Evaluations, 134 RAG metrics, agents, red teaming, prompt versions | None of the API clients has this |
| Where it runs | Everything local, no account | Postman's team features need its cloud |

**Where TestPion stands out:** testing AI applications (models, RAG, agents, MCP) beside the APIs they call, in one local tool that a command line and an AI agent can drive too. That is the sentence to lead with; "another Postman" is not.

## 4. What is missing, and how to build it

Ordered by value for the effort. None needs the cloud.

| # | Feature | Who has it | TestPion today | Size | Value |
|---|---|---|---|---|---|
| 1 | **Simulation: several mocks started together** | Postman Simulator | **Built 2026-12-30** | M | High |
| 2 | **AI answers from a cache** (**Built 2026-12-29**) | Fiddler (Agent Cache) | **Reply with this response from now on** answers by address; an AI call always has the same address, so every question would get the same answer | M | High |
| 3 | **Capture programs that ignore the proxy** | HTTP Debugger, Proxyman, Fiddler | Program launcher only | L–XL | High on Windows, risky |
| 4 | **OpenAPI 3.2** (built 2026-12-30) | Insomnia, Bruno in part | 3.0 and 3.1 | M | High |
| 5 | **Hide secrets on screen** | Insomnia, Kreya | **Built 2026-12-28** | S | High |
| 6 | **Record a browser flow into a test** | k6 Studio, Katalon | Browser steps are written by hand; HTTP traffic can be recorded | L | High |
| 7 | **SOCKS proxies and PAC files** (built 2026-12-30) | Proxyman, curl; companies need PAC | HTTP proxies only; `--socks5` of a pasted cURL is not used | M | Medium |
| 8 | **One list of the programs whose HTTPS cannot be read** | HTTP Debugger | **Built 2026-12-28** | S | Medium |
| 9 | **Automatic headers: shown, and left out per request** | Bruno, Postman | **Built 2026-12-29** | S | Medium |
| 10 | **Ask for a value when sending** | Bruno, Kreya, Insomnia | **Built 2026-12-29** | S–M | Medium |
| 11 | **"Save to variable" from any selected text** | Bruno | **Built 2026-12-29** | S | Medium |
| 12 | **HTTP Message Signatures (RFC 9421) and `Content-Digest`** | Few | **Built 2026-12-29** | M | Medium |
| 13 | **`RateLimit` headers explained** | Few | **Built 2026-12-28** | S | Medium |
| 14 | **Path of the field under the cursor in an answer** | Yaak, Kreya | **Built 2026-12-28** | S | Medium |
| 15 | **`jq` filters** (built 2026-12-30, an own subset) | Much voted for in Insomnia and Bruno | JSONPath and JMESPath | M | Medium |
| 16 | **Alerts by mail** (built 2026-12-30) | Postman | Slack, Teams, Discord and any webhook | S | Low–medium |
| 17 | **Monitor from several entries of the history** (built 2026-12-30) | Postman | "Monitor on a schedule…" on one item | S | Low–medium |
| 18 | **Smithy and TypeSpec import** | Postman (Smithy) | Not found | M each | Low |
| 19 | **HTTP/3** | curl | Not found | XL | Low: wait for Node.js |

### How each of the first six fits in

1. **Simulation.** A file `simulations/<name>.yaml` names mocks that exist, their ports, faults and delays, and which services stay real. One engine module starts and stops them as a group over `mock/mock-server.ts`, `mock-faults.ts` and `mock-state.ts`. App: one item with **Start all**. Terminal: `testpion mock up <name>`. MCP: a start and a stop tool. CI starts it before the tests. *Risk:* the MCP tool list is at its size limit, so an existing tool should get the parameter.
2. **AI answers from a cache.** The reply rule gets a match on the request's content: for an AI call the model, the messages and the tools, read by the code of the **AI call** tab. **Cache the AI answers** on a session makes one rule for all its calls, so a developer runs an agent again and again without paying; a new question still goes to the real model. *Risk:* a stale answer must be visible: mark the row **from cache**. Secrets in stored bodies stay masked.
3. **Programs that ignore the proxy.** Start small: list the programs with connections that did not come through the proxy (`process-list.ts` already reads them) and offer to restart them through the launcher. True capture needs a signed network driver on Windows and an extension approved by Apple on macOS; both need certificates that cost money. *Recommendation:* the list now, the driver only if users ask.
4. **OpenAPI 3.2.** The `query` method, `additionalOperations`, streamed answers (`itemSchema`) and tags with parents, in import, contract check, diff, lint and the Design tab. An unknown 3.2 field must be named in the import report meanwhile, not dropped.
5. **Hide secrets on screen.** One switch in the top bar and in Settings: values of secret variables, `Authorization` and cookies become dots everywhere until a click shows one. Uses the redactor the logs use. Good for shared screens.
6. **Browser recording.** *(Built 2027-01-02: app, terminal; without frames.)* Open the browser the browser step already drives, listen to clicks and typing, and write `do:` steps with a name or label as the target rather than a CSS path. Passwords become secret variables. Then propose checks. *Risk:* pages with frames and shadow DOM; start without them.

## 5. What not to build

- **Kong Konnect, Postman's API network and catalog:** they sell the vendor's own platform.
- **A second scripting language or C# inspectors:** scripts and rules cover it.
- **Credits or metered AI:** users bring their own model or key.
- **A cloud copy of the work:** content stays in Git (see `cloud-teams.md`).

## 6. Suggested order

1. **Small ones first, in the daily loops:** 5, 8, 9, 11, 13, 14.
2. **The next release's headline:** 1 and 2 together: "run your app against simulated services and cached AI answers".
3. **Then:** 4, 10, 7, 12.
4. **Bigger, after a decision of the owner:** 6 and 3.

Not a feature, but it costs more users than any gap above: installers are unsigned, the command line is not on npm and the VS Code extension is not in the Marketplace. Each needs an account or a certificate of the owner.

## 7. Sources

Read on 2026-12-27:

- Postman: https://releasebot.io/updates/postman/postman-app (copies of the release notes), https://www.postman.com/pricing/, https://blog.postman.com/new-capabilities-march-2026/
- Insomnia: https://konghq.com/blog/product-releases/kong-insomnia-13-5, https://konghq.com/blog/product-releases/insomnia-13-4, https://konghq.com/blog/product-releases/insomnia-12-6, https://github.com/Kong/insomnia/releases
- Bruno: https://github.com/usebruno/bruno/releases, https://usebruno.com/pricing
- Yaak: https://github.com/mountain-loop/yaak/releases
- Hoppscotch: https://github.com/hoppscotch/hoppscotch/releases
- Kreya: https://kreya.app/docs/release-notes/
- Fiddler Everywhere: https://www.telerik.com/support/whats-new/fiddler-everywhere/release-history (8.0.1, 8.1, 8.2, 8.4, 7.7)
- HTTP Debugger: https://www.httpdebugger.com/
- Proxyman: https://github.com/ProxymanApp/Proxyman/releases
- JMeter: https://github.com/apache/jmeter/releases
- k6: https://grafana.com/blog/k6-2-0-release/, https://github.com/grafana/k6/releases, https://grafana.com/whats-new/2026-08-19-k6-studio-20--browser-test-authoring-and-autocorrelation-are-generally-available/
- Schemathesis: https://github.com/schemathesis/schemathesis/releases

Earlier, deeper comparisons: `fiddler-gap-backlog.md` (2026-10-28), `jmeter-gap-backlog.md`, `import-compat.md`.
