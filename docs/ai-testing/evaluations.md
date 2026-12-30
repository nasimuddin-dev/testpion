---
title: "AI evaluation"
description: "Check LLM output with deterministic, semantic and AI-reviewer checks over streamed test cases, with regression baselines."
---

# Evaluations

::: tip In short
An evaluation sends many questions to an AI or a chatbot and scores each answer with checks you choose. Save it to run again and compare runs.
:::

::: v-pre

## Saved evaluations

An evaluation of type **Bot with sources** (RAG) sends the questions of its test cases to a bot you connect (HTTP, SSE, WebSocket, gRPC or an MCP tool) and scores the answers and the documents it retrieved; its **AI reviewer** (under **Options**) grades the checks that need one. See [RAG testing](/ai-testing/rag).

Save an evaluation (its test cases, prompt, model, options and checks) with **Save** next to **Run**, and it appears under **Saved** in the sidebar. Group evaluations in folders (**New folder**, drag and drop, or **Move to folder**); every list keeps its items in folders, and items that have none are in **General**. Right-click one to right-click one to **Run** it again, rename, duplicate or delete it (a delete happens at once, with **Undo** in the message). **Save** updates the evaluation you opened (it shows `Save*` when there are changes). **Save current evaluation** in a folder's menu saves a copy there. The **Runs** pane lists the runs of your evaluations, each with the environment it ran against (**PRODUCTION** in red); pick one to see its results.

Evaluations open in tabs, like requests: each tab keeps its own unsaved changes, a single click in the **Saved** list opens a preview tab (its name in italics) that the next click replaces, and a double-click keeps it. The first line of the view says where the evaluation is (*Evaluations › folder › name*), and its ⋯ has **Copy link**. See [Finding your way around](/getting-started/finding-your-way#open-an-item).

Saved evaluations are kept in the workspace file `library/evaluations.json`, so they're versioned and shared with the workspace (use `{{variables}}` rather than typed-in keys).

Run them without the app, e.g. in CI or from an AI agent:

```bash
testpion eval list                       # name, folder, model, cases, evaluators (--json)
testpion eval run "Intent classification" -e Staging --limit 50 -r console junit
```

`eval run` exits `1` when a case fails, writes the usual reports, and works with `--baseline` / `--save-baseline` for regression checks. Against an environment marked as [production](/api-testing/environments#production), data-changing requests need `--allow-production` (the app asks once per run). AI agents use the `list_evaluations` and `run_evaluation` tools of `testpion mcp-server`.

## In the editor

The first row has the evaluation's name, its type (**Prompt or chatbot** or **Bot with sources**), **Save** and **Run**. Under it, **Provider** and **Model** say what is tested. When no model is connected yet, a note says **Choose a model first** and offers **Use the offline demo model**: one click adds the demo model (no key, no network; its answers come from rules, so it is for trying things out) and **Run** works. When there are no test cases, **Add example cases** fills in a small set.

The expert settings are under **Options**, closed until you open them: **Randomness** (0 gives the same answer every time), **Run at once** (how many cases are sent together), **Try again on errors** and **Only the first … cases**; for a bot with sources also the **AI reviewer provider** and **AI reviewer model**. The tabs are **Test cases** (the data, with the **Expected answer column**), **Prompt** and **Checks**. Beside every check one sentence says what it decides.

## Try the sample

**AI Quality** opens on **Start**: "What do you want to check?" with a card for each job (answers are correct, which is better, answers come from my documents, nothing got worse, an agent uses tools), your latest runs with how many passed, and **Try the sample (offline)**. The sample adds the offline demo model, makes the evaluation *Sample: support intents* (ten support messages to sort into cancellation, refill, booking or other, checked with "the reply contains the expected answer"), runs it, and shows **10 of 10 passed**. Nothing leaves your computer and no key is needed. The demo model answers by rules, so the result shows how a run looks and says nothing about a real model; the result says **Offline demo** to keep that clear. The sample is put back as written each time you try it, so make your own with **Duplicate**.

```bash
testpion eval sample                 # make it and run it (--no-run only makes it, --json for scripts)
```

AI agents use the `eval_sample` tool of `testpion mcp-server`.

## Test cases as a table

The **Test cases** tab shows the cases as a table: one row per case, one column per field, cells you type in. Columns named in the prompt as `{{name}}` and the expected answer column are marked. **Enter** in the last row adds a case; **Add column** adds a field. **Paste cases…** takes cells copied from a spreadsheet, a CSV file, JSONL lines or a JSON list: it finds the columns, guesses which one is the input and which is the expected answer (you can change both), and adds the cases to the table or replaces it. **Edit as text** shows the same cases as the text of a file (JSONL, JSON, CSV or Markdown); **Load file…** reads one. The table stays quick with thousands of cases, and holds up to 20,000 (edit larger sets as text). A bot with sources keeps the text editor, with its import and column mapping.

## Are the test cases any good? {#health}

Under the toolbar of **Test cases**, TestPion says in words what is off about your cases. It shows nothing when they look healthy.

- **A repeated input.** The same input twice counts double.
- **No expected answer.** A check compares the answer with it, and some cases have none.
- **A prompt variable a case does not fill.** The model would be sent the braces.
- **One answer most cases expect.** A model that always says it already passes 80% or more.
- **A very long input.** It costs more, and a model may cut it.

From a terminal, `testpion eval lint <evaluation>` prints the same and exits with 1 when there is something to look at. `list_evaluations` carries it as `notes`.

## What is a good answer?

On the **Checks** tab of a prompt evaluation, tick what applies: *Matches the expected answer exactly*, *Contains a word or phrase*, *Matches a pattern*, *Is valid JSON*, *Similar meaning to the expected answer*, *Graded by an AI reviewer*. One sentence under each says what it decides. For each tick, **Try on case N** sends that case to the model and shows the reply, whether the check passed and why (an AI reviewer's reason when it grades), before you save anything. A check of fixed rules on the offline demo model is free and runs at once. A call to a paid model, and any check an AI reviewer grades, show what it costs first and send only when you press **Send**. The other checks, and the ones this evaluation already has, are under **More checks**.

```bash
testpion eval check "Intent classification" --type contains --expected "{{expected}}" --case 3
testpion eval check "Intent classification" --type llm-judge --criteria "Polite" --case 1 --dry-run
```

`--dry-run` says what would be sent and what it costs; a paid model needs `--yes`. AI agents use `eval_try_check` (`dry_run`, and `confirm: true` for a paid model).

## The wizard

On **Start**, **Answers are correct** opens a wizard with three steps: **What are you testing?** (the prompt with its `{{variables}}`, the model), **Your cases** (the table above, with **Generate with AI…**) and **What is a good answer?** (the picker above). The cost of the run is under every step and **Run** is on from step 2, because a first check is already ticked. **Run N cases** saves the evaluation and runs it. The wizard makes the same saved evaluation as the editor (no other file format), and **Open the full editor** hands the draft to the editor at any step. The walk-through is [Check an AI answer in 5 minutes](/getting-started/check-an-ai-answer).

## Generate test cases with AI

**Generate with AI…** on the **Test cases** tab writes cases from the prompt, an API definition, the saved requests of a collection or folder, your documents (the same engine as [a test set from documents](/ai-testing/rag-testset)) or real calls in History. The estimate and **What will be sent…** come first. Each case is then verified: it fills every variable of the prompt, it is not a repeat of a case already there or of another proposed one, it names an operation or request the source has, and a case based on History looks like a real call. They open in the review, a row per case with its checks; a case that failed a check is unticked. **Add to test cases** adds the ticked ones to the table (**Undo** takes them back); nothing is added before that. With no model set up, **Use the offline demo model** writes a few cases.

```bash
testpion eval generate-cases "Intent classification" --from prompt --count 10 --dry-run   # what would be sent; nothing is sent
testpion eval generate-cases "Intent classification" --spec specs/shop.yaml --apply       # --apply adds the ticked cases
testpion eval generate-cases "Intent classification" --documents docs/ --count 12
testpion eval generate-cases "Intent classification" --from history --history-limit 30
```

Without `--apply` the cases are a proposal: `testpion ai apply <id>` adds them (`ai undo` takes them back). AI agents use `eval_generate_cases` (`dry_run`), then `ai_apply_proposal` after the person agrees. A model that answers badly is told what failed and tries again, up to twice.

## Trust the AI reviewer

A check that is **graded by an AI reviewer** is only as good as the reviewer. The **Checks** tab of an evaluation that has one shows **Trust the AI reviewer**: after a run, it lists ten answers of that run (a mix of the ones the reviewer passed and failed, in a fixed order). Grade each one **Good** or **Bad** yourself; the reviewer's verdict stays hidden so it cannot lean on you. After the tenth, the card says how often it agreed (*The AI reviewer agreed with you on 8 of 10 answers (80 %). It failed 2 that you passed (too strict).*), shows Cohen's kappa, the counts of too lenient and too strict, and the answers where you differ. It is the same card as the calibration of a [bot with sources](/ai-testing/rag-calibration). Your verdicts are kept in `labels/` and can be taken back.

```bash
testpion eval trust last                                   # the ten answers to grade
testpion eval trust last --grade <resultId> --as pass      # your verdict on one (pass, fail or clear)
```

AI agents use `eval_trust_reviewer`. An agent must never grade for the person: the agreement is only worth something when the verdicts are theirs.

## Prompt versions: which wording is better? {#versions}

Open **Prompt versions** above the prompt (or the instructions of an agent). **Save as version…** keeps the wording you have under a name, such as *Shorter prompt* or *Ask for JSON*. Change the prompt, run again, and the list shows the result of the run made with **exactly** that wording beside each version: *14 of 20 passed (70%)*, or *not run yet*. A run is tied to its version by the prompt it sent, not by a label you could forget to set, and the report card says which version a run used.

**Make current** puts a version back as the prompt. It asks first, and says the numbers, when the version:

- is **under the pass line** ("passed 14 of 20 (70%); the pass line is 80%"),
- did **worse than the prompt in use** ("passed 70%; the prompt in use (*Original*) passed 85%"), or
- was **never run** ("has not been run: nothing says how it does").

**See what changed.** Each version says what it changed since the one saved before it (*Added 3 words, removed 1*). **Changes** on a version shows the words word by word against the prompt in use: added words in green, removed words struck through in red. On the command line, `testpion eval version-diff <evaluation> <version> [other]` prints the same.

**Try a wording first.** In **Try a prompt**, after an answer, click **Save as a prompt version…**, pick the evaluation and name it. The wording is kept beside the other versions and the evaluation keeps the prompt it has. Run it from the evaluation, compare, and make it current only if it did better. On the command line, `eval version-save <evaluation> <name> --prompt @new.txt` does the same.

Confirm to go ahead anyway. If the prompt in use was not saved as a version, it is kept as *Before …* first, so nothing is lost. The same rule is there for CI and scripts: `testpion eval versions <evaluation>`, `eval version-save <evaluation> <name>`, and `eval version-use <evaluation> <version> [--confirm]`; for an agent, the MCP tool `eval_variants` with `versions: true`. A bot with sources has no prompt of its own to version.

### Could it be chance? {#chance}

A model answers a little differently each time, so two runs of the *same* prompt differ too. The comparison of versions, `eval variants` and `eval compare` therefore say how likely the difference is to be chance. Only the cases that moved count: when neither run is better, each of them is as likely to have got better as worse (the exact sign test; for pass and fail, McNemar's test). *Unlikely to be chance* means less than 5%. Fewer than six moved cases can never show that: add cases before you decide.

### Improve the prompt from its failing cases {#improve}

**Improve with AI…** beside *Save as version…* does the loop for you: it runs the evaluation, gives the failing cases to the AI model, runs the rewritten prompt on the same cases, and repeats up to three times. The best one is saved as the version *Improved by AI*, with its result; **your prompt stays as it is** until you press *Make current*. Read *Changes* first.

- **A third of the cases are held back** when there are 9 or more: the model never sees them. A rewrite that does better on the cases it saw but worse on the ones it did not has learned the cases, not the task, and is not saved. With fewer cases that check is missing, and the result says so.
- **One case more can be chance.** Models vary from run to run: run the version again before you rely on a small gain.
- **Cost:** it says the most it can take before it starts (every round runs all the cases again), asks when that is over $0.50 or 100 calls, and one cap covers all runs and rewrites together.

```bash
testpion eval optimize "Support intents" --dry-run        # what it takes
testpion eval optimize "Support intents" --rounds 5 --max-cost 2
testpion eval version-use "Support intents" "Improved by AI"
```

It exits 1 when nothing better was found. MCP: `run_evaluation` with `optimize_rounds`.

## Review answers: read them yourself {#review}

Checks tell you what they decided; they cannot tell you if the answers are *good*. **Review answers** on the report card puts ten of the run's answers in front of you, one at a time: the failed ones first, then others spread across the run. Press <kbd>G</kbd> for good or <kbd>B</kbd> for bad, <kbd>J</kbd> for the next answer and <kbd>K</kbd> to go back, and write a note if you like. What the checks decided stays **hidden until you have graded that answer**, so your reading is your own; then it shows whether the checks agreed. At the end: *The checks agreed with you on 8 of 10.*

Your grades are the run's reviews, the same as the good and bad buttons on a result. **Add the good answers to the test cases** writes each answer you graded good as the expected answer of its test case (a case that already has an expected answer keeps it), so the next run checks against answers you have read. It works for prompt and agent evaluations whose test cases are JSONL or JSON. In a terminal: `testpion eval review <run>` (`--export` prints the graded answers as JSON lines) and `testpion eval review-add <run>`; grade with `testpion history review <run> <result> --good|--bad`.

## What a run costs, and the spend cap

Beside **Run** a line says what the run will cost before anything is sent: *20 cases · about $0.03 · ~40 s*. It comes from the cases, the prompt and your [price table](/ai-testing/model-pricing); a check an AI reviewer grades doubles the calls. The offline demo model and models on this computer are *free*; a model with no price says *cost unknown* with **Set a price…**.

A run on a paid model stops at a hard cap of **$1.00** (change it under **Options** as **Spend cap (USD)**; `0` means no cap). When it stops it says *Stopped at $1.00 after 14 of 20 cases. Raise the cap to continue.* A run that is estimated over **$0.50** (or 100 calls) asks once before it sends anything. The offline demo model has no cap.

```bash
testpion eval estimate "Intent classification" --json    # cases, calls, tokens, dollars, seconds, the cap and whether a run asks first
testpion eval run "Intent classification" --max-cost 2 --yes
```

`--yes` goes ahead past the question; `--max-cost` sets the cap (`0` for none). A run stopped at its cap exits with an error, so a pipeline never passes on part of the cases. AI agents use `eval_estimate`, and `run_evaluation` takes `max_cost_usd` and `confirm: true`.

### Half the price: run it as a batch {#batch}

OpenAI (also its Responses API) and Anthropic answer calls that can wait at half the price. A big evaluation that runs at night does not need its answers in seconds:

```bash
testpion eval run "Support intents" --batch
```

- All cases go out as one batch; the calls of its AI reviewers follow as a second one. Most batches are answered within an hour, at the latest within 24. The command waits.
- **Interrupted?** Run the same command again within 24 hours: it picks up the answers of the batch that was sent, and nothing is paid twice. What it keeps for that is in `.local/batches` of the workspace, without any text of the calls.
- The estimate and the cost in the report are the batch prices. The spend cap cannot stop a batch that was sent, so look at the estimate first.
- Checks of response times say nothing in a batch.
- Not for evaluations of a bot with sources, and not for other providers: the command says so and sends nothing. An AI reviewer whose provider has no batch API answers live, at its normal price.

## The result, and Run in CI

Above a run, one chip says how many passed (*17 of 20 passed*) with the cost and the time. **Run in CI…** opens the pipeline dialog with this evaluation chosen: the pipeline runs `testpion eval run "name" --baseline last-good --fail-on-regression --yes` and fails when a case got worse than the **last good run** (the last run of this evaluation that passed; the first run has none and becomes it). The model's key is a CI secret the dialog lists. The same file comes from `testpion ci github --evaluation "name"` or the `ci_config` tool with `evaluation`.

## The report card

Above the cases of a run, one report says how it went. First the sentence (*17 of 20 passed*) with the cost, the average and slowest time, and how it compares with the last run of the same evaluation (*Against the last run: +2 passed, 3 got better, 1 got worse*), with a small line of the pass rate of the last runs. A **pass line** (set under **Options** as **Pass line (%)**, for example 80) adds *Pass line 80%: met* with a bar. **By check** says how many cases passed each check, and marks the checks an AI reviewer grades. **Failed first** lists the failed cases, each with the prompt, the answer you expected and the reply, and two buttons: **Why did this fail?** and **Since last run**. A run on the offline demo model says **Offline demo**.

The cost line also says what the run before cost and what this evaluation has cost this month over its runs. Under the sentence, **Changed since the last run** lists the cases whose verdict flipped, the ones that got worse first; **What changed** on one of them shows its two replies side by side. The same numbers and words come back from `testpion eval summary` and the `eval_summary` tool (`cost`, `flipped`).

When an **LLM judge** scored the cases, the report card also watches the judge itself. A judge can be fooled by length: it scores a long, confident, wrong answer above a short right one. When a judge's scores rise (or fall) with the length of the answers over at least eight cases, the report says so in amber: *The judge "helpful" favours longer answers (its scores follow the length of the answer over 12 cases: the longest third scored 0.91, the shortest 0.4)*. Read a long and a short answer side by side; if length is what the judge rewards, add a short right answer and a long wrong one to the cases, or say in the judge's criteria that length does not count. No model is called: it is computed from the run. `judgeBias` in `testpion eval summary --json` and `eval_summary` carries the check, the cases, the correlation (`rho`, -1 to 1) and the two means.

```bash
testpion eval summary last              # the same words in a terminal (a run id, "last" or an evaluation name)
testpion eval summary last --json       # headline, byCheck, failures, passLine, vsLast, trend, text
```

AI agents use `eval_summary`; it returns the numbers and `text`, the report as a few sentences. The sentence a person reads in the window is the one a pipeline or an agent reads.

## Why did this fail?

**Why did this fail?** on a failed case answers in plain words. When an AI reviewer graded the case, its own reason is shown (kept with the run, so no model is called). Otherwise the AI assistant explains it from the prompt, the reply, the expected answer and what each check said: what went wrong, whether the prompt, the case or the check is at fault, and the first thing to change. As for every AI action, **What will be sent…** shows exactly what goes and the estimated cost before anything is sent, secrets are hidden, and the answer is a suggestion you read.

```bash
testpion eval why last case-7                 # the reviewer's reason, else the AI task (the model you set up)
testpion eval why last case-7 --dry-run       # what would be sent and the estimate
testpion eval why last case-7 --no-ai --json  # only a stored reason: never calls a model
```

AI agents use `eval_explain_failure` (`dry_run`, `stored_only`).

## What changed since the last run

**Since last run** on a failed case shows its reply next to the reply in the run before: whether the case got better or worse, and the difference (the changed fields of a JSON answer, or the lines of a text answer). The last run is the one before it with the same evaluation name; `testpion eval diff last case-7 --against <run>` and the `eval_case_diff` tool compare with another run. To see which cases changed across the whole run, use the **Matrix** with the last run as the baseline.

## Compare versions {#compare}

**Compare** (beside **Run**, and on the results) runs the same test cases on other versions of the evaluation. The evaluation as it is stays the first version, **Current**; **Add variant** adds another model, another prompt version, or both. **Run 2 variants** shows the total cost first and runs them all. The result is a table: **Passed**, the **Cost** of the cases and the **Average time** per variant, the winner of each row, and one sentence under it, for example *B costs 4x less and runs 2.3x faster, but passes 2 cases fewer. 2 cases got worse and 0 got better: look at them.* There is no single best: each row names its own winner. Below it, the matrix lists every case with its result in each version; **Failed** shows the cases where they differ.

**Model comparison** in AI quality has **Compare on many cases**: it opens Compare with the prompt, the input as the first test case and one version for each model; add more cases and run.

```bash
testpion eval run "Intent classification" --variants   # every version, one run each ("Intent classification · Shorter")
testpion eval variants "Intent classification" --json  # the comparison of the latest runs
```

A comparison is not a gate: failed cases do not change the exit code. AI agents use `run_evaluation` with `variants: true` (the estimate is the total of all versions) and `eval_variants`.

## Check types {#evaluator-types}

| Source | Checks |
|---|---|
| Deterministic | `exact-match`, `equals`, `contains`, `not-contains`, `regex`, `json-schema`, `json-path`, `type`, `length`, `threshold`, `latency`, `tokens`, `cost`, `is-json`, `is-html`, `hash`, `same-as`, `jmespath`, `jq`, `xpath`, `css`, `size`, `is-xml` |
| Heuristic | lexical `similarity` (cosine or token F1; words of any script: accents are folded, and Chinese, Japanese and Thai, written without spaces, are compared by pairs of characters), RAG metrics, `refusal`, `no-leak` |
| Semantic | `similarity` with `method: embedding` using a provider's embeddings: `provider` and `model` on the check, else the provider of the evaluation's judge. Without either the check fails and says what to set |
| AI reviewer | `llm-judge` (**Graded by an AI reviewer**) with a configurable `judge` model, `criteria` (the grading rule) and `threshold` |

`llm-judge` asks the model you name as `judge: { provider, name }`. Without one it asks the model for large tasks of **Settings ▸ AI Assistant** (CLI and CI: `TESTPION_AI_PROVIDER`, `TESTPION_AI_MODEL`); with neither, the check fails and says what to set. The offline mock judges only when you name it (`judge: { provider: mock }`), never as a stand-in. The judge is asked for a score from 0 to 1; an answer on a clear other scale is converted (`8/10`, `85%`, a bare `85` is 0.85), and anything else fails the check instead of being counted as a perfect score.

Every check result carries its **source**, and the UI and reports label AI-judge results clearly. Judge runs record the provider, model, temperature, prompt version and a config hash so they can be reproduced. They are **not** treated as deterministic.

## Datasets

JSON, JSONL, CSV and Markdown tables, from a file or a URL (API response), or the rows of a SQLite query ([Datasets](/test-runner/datasets#sqlite-databases)). JSONL and CSV are streamed line by line, so datasets of any size never need to fit in memory; quoted CSV fields may contain commas and line breaks. In the app, the dataset editor loads a file with **Load file…**, or one of the workspace's `datasets/` files from the list next to it (a response's **Table ▸ Save as dataset** puts one there).

```yaml
name: Intent dataset
type: llm
model: { provider: openai, name: my-model, temperature: 0 }
prompt: "Classify as JSON {\"intent\": ...}: {{message}}"
dataset:
  path: ../../datasets/intents.jsonl
evaluators:
  - { type: exact-match, path: $.intent, expected: "{{expected}}" }
```

Each record's fields are available as variables in both the prompt and the evaluators.

**Grow a dataset from the Playground:** when an answer is right, **Add to dataset** (next to the result) adds the
prompt's inputs and the answer, as `expected`, to a JSONL file in `datasets/` (`playground-cases.jsonl` unless you
name another; it is made when missing). The file then appears in the Evaluations dataset list. From the terminal:
`testpion datasets --add intent-cases --row '{"message": "Cancel my booking", "expected": "cancellation"}'`; agents
use the `add_dataset_row` MCP tool.

## Reviewing results

A finished run (an evaluation or a test run) opens its first failure, or its only result, by itself. The filter
above the results counts what each choice holds: **Failed**, **Passed**, **Skipped** and **To review**. Each row
shows its lowest check score, so weak answers stand out even when they pass. **↑ ↓** (or **J K**) move through the
results.

Checks measure; a person decides. On a result, **👍** or **👎** records your verdict (press it again to clear it)
and **Note** says why. A 👎 on a passing result means the checks missed something, so add or tighten one; a 👍 on a
failing one means a check is too strict. Rated results leave **To review**, so a run can be reviewed to the end.
Reviews are kept beside the run (`runs/<id>/reviews.json`) and never change its results.

- Terminal: `testpion history review <runId>` lists the reviews; `testpion history review <runId> <resultId> --bad --note "rude tone"` rates one.
- Agents: `run_reviews` reads them (a good starting point for improving evaluators) and `review_result` adds one, marked as an agent's.

## Compare runs as a matrix

Run the same dataset through several variants (a saved evaluation per prompt or model, or one run with several models) and pick **Matrix** above the results: rows are the cases (the dataset records), columns the variants, and each cell the case's score (or ✓ / ✗ without scored evaluators) in that variant. The newest run of each evaluation is shown until you pick: **+ Add a run…** adds a column (up to 20 runs; a run with several models becomes a column per model) and **×** removes one. Cases line up by their record id, so runs of differently named evaluations compare case by case.

<figure class="aps-screenshot">
  <img src="/images/eval-matrix.jpg" alt="The evaluation matrix: ten cases as rows, three variants of an intent classifier as columns, a baseline picked, and the cases the desk-hint prompt got wrong in red with their score change" width="1440" height="900" loading="lazy">
</figure>

- **Baseline**: pick a run, and every cell is coloured against the baseline's cell of the same case: red when it **regressed** (it stopped passing, or its score dropped by more than the threshold, ±0.05 by default; a drop of exactly the threshold is not a regression), green when it **improved**, with the score change (`−0.12`). A case only in the baseline is **missing**, one only in the variant **new**. A cell's score is the mean of its scored checks as "how good": a metric where lower is better (hallucination, noise sensitivity) counts as 1 − its score, so a hallucination rate that rose is a regression, not an improvement. Each column head shows its pass count, mean score, regressions ▼, improvements ▲ and mean score change.
- **Filter chips** count what they show: **All**, **Failed** (a variant failed it), **Regressed**, **Improved** and **Missing** (with a baseline). **Every tag** narrows to the cases with a tag (a dataset record's `tags`: a list or `"billing, edge"`), **Find a case** to an id or name.
- **Sort** by case, lowest or highest score, biggest drop or gain, or most failures; clicking a column head sorts by that variant's score (again: the other way).
- **A cell opens the case**: its input, output, expected value and every check with the judge's reasoning (the same detail as a run's result), and **Baseline** shows the baseline's result for the same case beside it.

The backend keeps the matrix and the window asks for the rows on screen, so 5,000 cases × 10 variants scroll as fast as 50.

**Save the matrix.** The down arrow at the right end of the matrix's bar saves every case as it is filtered and sorted now (each variant's status, score and change) as CSV, JSON, Markdown or a self-contained HTML table; the backend writes the rows page by page, so a big matrix never passes through the window. A run's own results have the same arrow (HTML report, JSON, JUnit, Markdown, CSV, ZIP). See [Save and export results](/getting-started/save-and-export-results).

From the terminal and CI, `eval compare` exits `1` when more cases regressed than allowed:

```bash
testpion eval compare "Intent classification" --baseline run-mv7c0rww1bdf50ac3b --json   # the newest run of that name
testpion eval compare last --baseline main-nightly --threshold 0.1 --max-regressions 3 --fail-on-missing
testpion eval matrix "Intent v1" "Intent v2" "Intent v3" --baseline "Intent v1" --filter regressed --tag billing --json
```

Runs are named by id, `last` (the newest finished evaluation run: a saved evaluation's or one with scored checks; a run still going, a stopped run, a collection run or a monitor's is passed by) or name (the newest finished run of that name). The report lists the regressions (a lost pass first, then the biggest drop), improvements, missing and new cases, and per variant the pass rate and mean score change; `passed` is what the exit code says. AI agents use the `eval_compare` and `eval_matrix` MCP tools (`eval_matrix` with `run` and `result` returns one cell's full result).

## Regression

With no run open (or after **Overview of all runs** in the Runs list), the Evaluations view shows the earlier runs: pass rate and duration by run, and **Scores by run**, one small chart per evaluator with its mean score in each run (green from 0.7), to see whether a model, prompt or pipeline is getting better or worse. `testpion history scores` prints the same and agents use the `score_trend` MCP tool.

Save a run as a **baseline**, then compare later runs against it using thresholds for latency (+%), tokens (+%) and score drop. New failures, score drops and metric regressions are highlighted. In the app (**Baselines** on a finished run), *Compare with* also lists earlier runs, to see what changed since then without saving a baseline; AI agents do the same with the `compare_runs` MCP tool. In CI:

```bash
testpion test tests/ai --baseline main --fail-on-regression
```

:::
