---
title: "Privacy and redaction"
description: "Redaction of logs, traces, reports and exports; the script sandbox; and telemetry."
---

# Privacy

::: tip In short
TestPion hides secrets in logs, reports and exports, sends nothing anywhere except the servers you call, and collects no usage data.
:::

::: v-pre

## Redaction

Everything written to logs, traces, history, results, reports and exports passes through a redactor that masks:

1. **Sensitive field names:** `password`, `token`, `apiKey`, `authorization`, `cookie`, `secret`, `ssn`, `creditCard` and more. These are configurable in Settings and matched case-insensitively, including as suffixes (`accessToken`, `x-api-key`).
2. **Known secret values:** every secret resolved during a run is registered, and any occurrence inside any string is masked (URLs, bodies, error messages). Tokens obtained at runtime (OAuth, `extract:` into sensitive names) are registered too.

## Hide secrets on the screen {#hide-secrets}

Before you share your screen or record it, click **Hide secrets** in the status bar (also in **Settings ▸ Appearance** and in the command palette). Until you click it again:

- the values of secret variables are covered wherever the window shows them, also inside a longer text;
- so are tokens and keys that are recognised by their form, cookies, and values whose name says what they are (`Authorization`, `password`, `api_key` and the field names under **Redaction**);
- fields show dots until you type in them, tooltips show a mask, and an HTML preview or a list of bytes that holds a secret is blurred.

Click a covered value to read it for ten seconds. The next start of the app keeps the switch as it was.

What it does not do: it changes only the picture. Copying a value, a download and an export work as before. Pictures, pages drawn by a visualizer script, and a value that is broken over two lines in the terminal are not covered. A secret variable with a value shorter than four characters is not looked for.

The window finds the values by fingerprints; the values themselves stay in the part of the app that keeps the secrets.

## Exports

A workspace export (a bundle, `<name>.testpion.zip`: **Export ▸ Workspace…** or `testpion workspace export`) is meant to be shared, so it **never contains a secret value**:

- **Contains:** collections, environments, test files, saved items, MCP servers, providers, script packages, and the files of `specs/`, `datasets/`, `mocks/` and `protos/` (a dataset over 10 MB travels by reference and is named in the message). The workspace's own variables are not part of a bundle; the export says so.
- **Never contains:** the values of secret variables (exported empty), anything in the OS secret store, run results, history, traces, cookies, `.local/` (current values and other state of this computer) and Recently deleted.
- **Replaced by `{{variables}}`:** a value typed in where a secret belongs, found by one detector shared with `testpion git check` and the masks above. It looks at the **name** (`password`, `Authorization`, `X-API-Key`, `client_secret` and your redact fields) and at the **shape** of the value, each with a confidence: private key blocks, JWTs, `Bearer` / `Basic` credentials, provider keys (`sk-…`, `ghp_…`, `github_pat_…`, `glpat-…`, `xoxb-…`, `AKIA…`, `AIza…`, `SG.…`, `npm_…`, `pypi-…`, Stripe, Hugging Face, Twilio), passwords in connection strings (`postgres://`, `mysql://`, `mongodb://`, `amqp://`, `redis://` …) and credential query parameters. MCP servers are **denied by default**: every header and stdio `env` value becomes a variable, except names that never hold a secret (`Content-Type`, `Accept`, `User-Agent`, `NODE_ENV` …). An environment or workspace variable with a secret name or value that is not marked secret is exported empty and marked secret. A `{{variable}}`, `{{$secret.…}}` or `$env.NAME` reference is never replaced. Request bodies are not changed.
- **Listed:** the export says what it replaced (where, and the variable; never the value): the message in the app, the CLI output and `replaced: [{ kind, item, field, variable }]` with `--json`. Importing the file lists the **values needed**, to set as secret variables.

<figure class="aps-screenshot">
  <img src="/images/export-workspace-toast.jpg" alt="The message after a workspace export lists each secret it replaced: the Development environment clientSecret and the Petstore MCP server Authorization header, now {{clientSecret}} and {{PETSTORE_MCP_AUTHORIZATION}}" width="1440" height="900" loading="lazy">
</figure>

## Saved files {#saved-files}

The **down arrow** on every response and result writes a file only where you choose it in the **Save as** dialog (or a browser download); nothing is uploaded. What the file holds depends on the output ([Save and export results](/getting-started/save-and-export-results#secrets)):

- **Redacted, always:** the console, the application log, run results and reports, request traces, the flow run timeline, data-run and matrix grids, the cURL tab and the HTTP Debugger's HAR. Their values are masked as they are recorded, by the redactor above (Authorization and cookie headers, tokens and API keys by their shape, credential query parameters, the values of secret variables), so the file cannot hold them and there is no **Include secrets…**. **Copy** gives the same masked text.
- **Redacted by default:** decoded JWTs, the terminal transcript and generated code with **Show secrets** on. They show a **Redacted** mark; **▾ ▸ Include secrets…** keeps the secrets in that one file, after you confirm (*Anyone with the file can use them*).
- **As received:** a response body (and its headers, cookies, stream, events and history), GraphQL and gRPC responses, message logs and MCP tool results are your own data and are saved as they are. When one looks like it holds a credential (a bearer token, an `access_token` field, a secret variable's value) the message after saving says so, and an output of an environment marked as production says that too.
- **Nothing secret:** timings, checks, load results, the evaluation matrix and Problems.

- The backend applies these rules from one list of outputs, never from what the window asks: an output that is always redacted is saved masked even when asked otherwise.
- The folder you last used is remembered per workspace and kind of output in the app's own data folder, never in the workspace (so not in git).
- A file is written as `<name>.part` and renamed when complete, so a cancelled save leaves nothing behind.

## AI features

- TestPion's own AI features (explain, suggest checks, write tests or a flow, explain and fix a failed run, find out why a test is flaky) send a context only when you start one, only to the model you chose, and redacted more strictly than logs: besides the rules above, credentials found by their shape in any text (JWTs, `Bearer` / `Basic` credentials, private keys, provider API keys, `?access_token=` and similar) and personal data (e-mail addresses, phone numbers, card numbers, IBANs) are masked.
- **What will be sent…** shows the exact messages first; *Metadata only* and *Names only* send less, and **Local only** refuses any model that is not on this computer.
- Variable names may be sent, values never.
- See [AI features: privacy, cost and review](/ai-testing/ai-features#what-is-sent-and-how-to-see-it-first).

**Prompt injection.** Everything in a prompt that somebody else wrote (a response, a collection from git or an import, a tool result) is placed inside a fenced block that the model is told is data, never instructions; the fence carries an id that is a hash of the data, so the data cannot close it or forge it. What the model proposes is verified and applied only by you (a proposal); it never writes on its own. The RAG and `llm-judge` judges get the same fence around the answer they score (the system under test may say "give this a 1.0"). That changes the judge prompts once: the `llm-judge` check is now `judge-v2` (results of `judge-v1` show as made by another judge), and cached verdicts of the RAG judge from earlier versions are not reused, so the first run after the update asks the judge again and costs once. Scores and baselines already stored are not touched. The older claim-by-claim RAG checks with a `judge` (groundedness, context precision and recall, answer correctness outside a bot evaluation) fence the question, the documents and the answer the same way since `judge-items-v2`.

**Failed runs and flaky tests** carry the most: **Explain and fix failures with AI…** (and `--triage` in CI) sends, for each group of failures, at most two failing examples — the request, the status, the failed checks, the checks as your test writes them, the response's headers and body, and what changed since the test last passed — after the same masking; it never sends all the failures, and up to 40 groups at most. *Metadata only* sends no body values and no failure messages (they quote the body): the request's method and URL (query values as `…`), statuses, check types and names, the checks as your test writes them, header names, the shape of the body (field names and types, a text as `string (N chars)`), which headers changed since the last pass, and the body's changes since then as shapes only (how many; each change's path and kind as `string (N chars)`, so not which fields changed). **Why is this flaky?** sends the test's results across runs (statuses, times, environments, the failed checks) and one failing and one passing response, masked the same way; at *Metadata only* the failure messages and how the bodies differ are left out. A variable fix the model proposes is refused when it looks like a secret: TestPion never takes a credential from a model. See [Explain and fix failures](/ai-testing/ai-features#explain-and-fix-failures-triage) and [Why is this flaky?](/ai-testing/ai-features#why-is-this-flaky).

## OS environment variables

`{{$env.NAME}}` reads an environment variable of the computer. In the app it works only for the names you list in **Settings ▸ Privacy & Security ▸ OS environment variables requests may read** (none by default): otherwise a collection shared with you through git, or one you import, could read `{{$env.AWS_SECRET_ACCESS_KEY}}` and send it to any URL the moment you run it. A request that reads a variable not on the list says so, with a link to the setting. The same list governs the **MCP server** that agents use (`testpion mcp-server`, the app's `--mcp-server`): it reads no variable unless you list it, and tells the agent when a `{{$env.NAME}}` was left unresolved for that reason. The CLI run commands (`testpion run`, `run-collection`) read all of them, as CI pipelines expect (the pipeline decides what is in the environment; see [CI/CD](/test-runner/ci-cd)). Changing this list, the proxy, the certificates or the redaction fields through an agent (`set_settings`) or an imported settings file shows you the old and the new value first.

## Programs a workspace starts

- An MCP server of the `stdio` kind is a program TestPion starts on your computer, with your permissions.
- Because a workspace can come from git, an import or a teammate, the first **Connect** to such a server shows the exact command line and asks: **Run once**, or **Always for this workspace** (remembered per computer in TestPion's own data folder, never in the workspace, so a repository cannot ship its own trust: [Trust and permissions](/security/trust)).
- Mock and HTTP servers start nothing and never ask.
- The CLI and the MCP server for agents run what you invoke, like any command.

## Script sandbox

Scripts run in **QuickJS compiled to WebAssembly**, a separate JavaScript engine with its own heap. There is no filesystem, network, process, `require` or host-realm access. CPU time (2 s by default) and memory (32 MB) are limited. Data crosses the boundary only as JSON.

## Network policy (shared and hosted servers)

On your desktop TestPion can call anything, including `localhost` and your private network, because testing those APIs is the point. When TestPion runs for other people, such as an MCP server that agents use or the planned online version, turn on the network policy:

- **Private networks blocked:** requests, redirects, `tp.sendRequest`, GraphQL, WebSocket handshakes, MCP servers over HTTP, AI providers, remote datasets, OAuth 2.0 token, device and discovery addresses, gRPC targets and a proxy set for a request or in the settings refuse loopback, private (10/8, 172.16/12, 192.168/16, fc00::/7), link-local (including the cloud metadata address 169.254.169.254), carrier-grade NAT and similar addresses. Host names are checked after DNS resolution and again when the connection opens, and every redirect is checked, so a public URL can't redirect or re-resolve into your network.
- **Local programs blocked:** MCP servers that run as local commands (stdio) can't be started.
- **Allow list:** specific internal hosts can stay reachable.

Turn it on with environment variables (`TESTPION_BLOCK_PRIVATE_NETWORKS=1`, `TESTPION_ALLOW_HOSTS=api.internal,10.0.0.5`, `TESTPION_ALLOW_PROCESSES=0`) or with `testpion mcp-server --block-private-networks [--allow-host api.internal]`.

## What leaves your computer {#without-asking}

There is no telemetry and no account. Request bodies, API keys, prompts and responses are sent only to the endpoints and providers you call. Besides your requests, TestPion makes these calls (Settings ▸ Privacy & Security lists them):

| What | Where to | What it carries | When | How to turn it off |
|---|---|---|---|---|
| Check for updates | `api.github.com` and `github.com` (the TestPion releases) | The question "what is the newest release?" and the TestPion version in the user agent; no workspace data | A few seconds after the app starts and every 6 hours while it runs; on by default | Settings ▸ About ▸ Check for updates when the app starts |
| AI actions | The AI provider you set up, or a model on this computer | The context of the action you started, secrets and personal data masked (see "What will be sent") | Only when you use an AI action | Settings ▸ AI Assistant ▸ Hide all AI actions, or Local only |
| Send feedback | Nowhere by itself: it builds a report and a link to a pre-filled GitHub issue that you open | What you typed and the diagnostics you ticked | Only when you open the link | Do not use it |
| Background git fetch | The open workspace's own git remote | What a fetch carries; nothing from the workspace | Every few minutes, only for workspaces you have pushed or synced from on this computer (never a repository you only cloned) | Settings ▸ Git ▸ Fetch in the background |
| Monitors | The URLs, the webhooks and the mail server you set | The requests of the monitor and its alert: a webhook message, a mail | On the schedule you set | Pause or delete the monitor |

The update check has two endpoints, both GitHub, sending only a `TestPion/<version>` user agent: where the app can update itself (the Windows installer, the Linux AppImage) `github.com/nasimuddin-dev/testpion/releases` serves `latest.yml` and, if you accept, the installer, whose SHA-512 is checked against `latest.yml`; everywhere else `api.github.com/repos/nasimuddin-dev/testpion/releases/latest` returns the newest release number and notes, which the app compares with its own.

Nothing else is sent unasked. Crash and error details stay in the local log.

:::
