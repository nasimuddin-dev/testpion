# Daily development loop

A log of the two-hour loops that run by themselves (13:00 and 01:00). Newest first. Each one: research, one or two small
features, review, regression, documents, push to main. No releases.

## Where things stand

**Areas reviewed by the loop** (the reviews before it: `review-2026-12-17.md`, last section, says what that one skipped):

| Area | Date | Found |
|---|---|---|
| `runner/sql-exec.ts` (read-only SQL guard, SQLite worker) | 2026-12-27 | names in Unicode escapes got past the function list (PostgreSQL) |
| `import/arazzo-export.ts`, `import/arazzo.ts` (first half: expressions, criteria, finding operations) | 2026-12-27 | wrong operation for an exact path, crashes on a stray `%`, long-form `extract` written as `[object Object]` |

Next to review: the second half of `import/arazzo.ts`, `runner/flow-edit*.ts`, `import/jmx-import.ts`, `ai/tasks`, `openapi/fuzz.ts` and `overlay.ts`, AsyncAPI.

**End-to-end plans**, in the order of the file names (`ls apps/desktop/e2e/plans`, without `_`): 1–46 (`a11y-names` … `datasets`) on 2026-12-27. Next: from 47, `debugger-ai`.

**Candidates** (source, why):

- `jq` filters for a response, beside JSONPath and JMESPath: 33 votes in Insomnia's issue list, 20 in Bruno's. Needs a package (owner) or an own subset.
- Prompt for a variable from a list when a request is sent: Bruno, 17 votes ("prompt variable dropdown").
- GraphQL schema imported as a collection of requests: Insomnia, 25 votes. Check what `import/graphql-sdl.ts` leaves out first.
- HTTP Message Signatures (RFC 9421) as an auth type, with `Content-Digest`: nothing in the code; payment and open-banking APIs ask for it.
- `RateLimit` / `X-RateLimit-*` headers read out like `Server-Timing` (what is left, when it resets), with a warning in load runs.
- The Arazzo import does not read the `x-testpion` keys the export writes, so a flow exported and imported again loses its loops, waits and long-form extracts.
- The check reference sent to AI models is at its token budget (1,700): `jwt` and `server-timing` are named there without fields or an example.
- The verbose MCP tool list is at its limit (330 KB, 228 tools): the next tool or parameter has to shorten older descriptions first.
- A secret typed straight into the `key` of a `jwt` check: the commit check for typed secrets should know the field.
- Socket.IO, MQTT, gRPC-Web, HAR import, `.env` and MCP are wanted elsewhere too; TestPion has them.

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
