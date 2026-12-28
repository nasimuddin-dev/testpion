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

Next to review: `runner/flow-edit*.ts`, `import/jmx-import.ts`, `ai/tasks`, AsyncAPI, `openapi/spec-patch.ts` and `design.ts`.

**End-to-end plans**, in the order of the file names (`ls apps/desktop/e2e/plans`, without `_`): 1–46 (`a11y-names` … `datasets`) on 2026-12-27; 47–96 (`debugger-ai` … `git-identity`) on 2026-12-28. Next: from 97, `git-item-ops`; the new plan `response-hints` moves the later numbers by one.

**Candidates** (source, why):

- `jq` filters for a response, beside JSONPath and JMESPath: 33 votes in Insomnia's issue list, 20 in Bruno's. Needs a package (owner) or an own subset.
- Prompt for a variable from a list when a request is sent: Bruno, 17 votes ("prompt variable dropdown").
- GraphQL schema imported as a collection of requests: Insomnia, 25 votes. Check what `import/graphql-sdl.ts` leaves out first.
- HTTP Message Signatures (RFC 9421) as an auth type, with `Content-Digest`: nothing in the code; payment and open-banking APIs ask for it.
- Rate limits in load runs: a warning when the server says few calls are left (the reader is `shared/rate-limit.ts` since 2026-12-28).
- An Arazzo parameter that is a list is sent as JSON text; the usual form is one `name=value` per entry.
- An Arazzo export does not say that a step waits for nothing, so steps that were independent come back one after another.
- The check reference sent to AI models is at its token budget (1,700): `jwt` and `server-timing` are named there without fields or an example.
- The verbose MCP tool list is at its limit (330 KB, 228 tools): the next tool or parameter has to shorten older descriptions first.
- A secret typed straight into the `key` of a `jwt` check: the commit check for typed secrets should know the field.
- Socket.IO, MQTT, gRPC-Web, HAR import, `.env` and MCP are wanted elsewhere too; TestPion has them.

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
