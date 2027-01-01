---
title: "Monitors"
description: "Run a collection, some of its folders, or a test file / flow on a schedule and get told when it starts failing. In the app, on a server or from cron."
---

# Monitors

::: tip In short
A monitor runs your tests on a schedule and alerts you when something fails. Use it to watch an API all day.
:::

A monitor runs a collection (or chosen folders and requests), or a test file or flow under `tests/`, on a schedule, every 1 minute to 7 days, like a Postman monitor. Each run is a normal collection run (or test run), with scripts, assertions and reports. The monitor keeps a history of results, so you can see when a check started failing.

## In the app

<figure class="aps-screenshot">
  <img src="/images/monitors.jpg" alt="The Monitors view: a monitor with its last result, success rate, run time, next run, a bar per recent run and the list of runs" width="1440" height="900" loading="lazy">
</figure>

Open **Monitors** (the rail's **More…**, or <kbd>Ctrl</kbd>+<kbd>K</kbd> ▸ *Go to Monitors*) and click **New monitor**. You can also right-click a collection or folder and choose **Monitor on a schedule…**, pick requests you sent in the **History** ([a monitor from the History](/api-testing/rest#a-flow-or-a-monitor-from-the-history)), or use **File ▸ New ▸ Monitor…**. Then choose:

- **Runs**: **A collection** or **A test file or flow**, then the **Collection** (or the **Test file**, from `tests/`) and the **Environment** (the same picker as the top bar; production is marked in red). A flow's **Deploy ▸ Schedule** opens this editor with its file already picked.
- **Run every**: minutes, hours or days; or **at set times (cron)**: a cron schedule in your computer's time, such as `0 9 * * 1-5` (09:00 on weekdays) or `*/30 * * * *` (every half hour). The field says the schedule in words and its next three runs as you type it, or what is wrong with it. A time missed while the app was closed runs once when it opens. From the terminal, `--every` takes either: `--every 15m` or `--every "0 9 * * 1-5"` (also `@hourly`, `@daily`, `@weekly`).
- **Time zone** (with a cron schedule, optional): the zone its times are in (`Europe/Berlin`, `UTC`; the field suggests names as you type). Without one, the times are those of the computer that runs the monitor; with one, a server in UTC (`testpion monitor start`) runs *09:00 on weekdays* at the team's 09:00, clock changes included. The maintenance window uses the same zone. `--timezone Europe/Berlin` on `monitor add`, `timezone` on `save_monitor`.
- **Maintenance window** (optional): a time that comes back, a deploy or a backup, when no scheduled run starts, so a planned outage pages nobody: when it starts (cron, such as `0 2 * * 0` for Sundays at 02:00), how long it lasts and why. While it lasts the monitor says *in its maintenance window until 04:00 (deploy)*; **Run now** still works. From the terminal: `--maintenance "0 2 * * 0" --maintenance-for 2h --maintenance-reason deploy` (`--no-maintenance` removes it); agents: `save_monitor` with `quiet: { cron, minutes, reason }` (`null` removes it).
- **What to run** (a collection): tick folders or requests. Tick nothing to run the whole collection. A test file always runs as a whole, its steps in order like `testpion test` (a suite runs its files).
- **Stop at the first failure**, if later requests depend on earlier ones.

**Every environment of a group.** When environments have a [group](/api-testing/environments#groups-tenants-customers-deployments) (a tenant: *Acme ▸ Staging*, *Acme ▸ Production*), a monitor can run in every environment of the group instead of one: pick **Every environment of Acme** under Environment (`--env-group Acme` from the terminal). The list, the status page and the alerts then show one monitor per environment (*Checkout · Acme ▸ Staging*), each with its own schedule, results and uptime, from this one definition: change it once for every tenant. Editing, pausing or deleting any of them changes the definition, so all of them. More on tenants and teams: [Work as a team](/getting-started/team).

A monitor on an environment marked as [production](/api-testing/environments#production) asks when you save it whether it may change data there: with your yes its data-changing requests run on the schedule; without it its reads run and its writes fail. The first run starts as soon as the monitor is saved; after that it runs whenever it is due. For each monitor the page shows:

- the last result, the success rate and the median run time;
- when it runs next;
- a bar per recent run (height is the run time, red for a failure);
- a list of runs. **Open run** shows the requests and checks in the Tests view; a failed run's ⋯ there (and the failing monitor in the **Problems** panel) has **Explain and fix failures with AI…**, which groups its failures by cause and proposes verified fixes ([triage](/ai-testing/ai-features#explain-and-fix-failures-triage)).

**Run now** runs it immediately and sends no alert: you see the result. The next scheduled run alerts as if it had not been there. **Pause** stops the schedule until you resume it; **Pause ▸ For 1 hour / For 4 hours / Until tomorrow 09:00** pauses it for a while, with why (*deploy*), and the schedule goes on by itself when the time comes: the monitor says *paused until 14:30 (deploy)* meanwhile. From a pipeline: `testpion monitor pause <name> --for 2h --why "deploy"` (or `--until <time>`) and `testpion monitor resume <name>`; `monitor list --json` carries `paused`, `pausedUntil` and `pauseReason`.

**A monitor that came from a teammate.** Monitors are saved in the workspace and shared through git. One that arrives with a pull or a clone, or that was changed outside the app, shows **waits for you** in the list and does not run on its schedule on your computer until you open it and choose **Allow on this computer**: look at what it runs, in which environment, how often and where its alert goes. The answer is kept on this computer (never in the workspace) and is for the monitor as it is: a pulled change to its target, environment, schedule, webhook, mail alert or production consent asks again. A monitor you create or save in the app is allowed already, and **Run now** always works. `testpion monitor start` in a terminal runs every enabled monitor of the workspace it is pointed at.

**A tenant's deploy.** `testpion monitor pause --group Acme --for 30m --why deploy` pauses every monitor that runs in an environment of Acme (a monitor of every tenant pauses for Acme only); `testpion monitor resume --group Acme` ends those pauses.

**One tenant of a group.** A monitor that runs in every environment of a group has one row in the list, with the worst dot of its tenants and how many pass (*2 of 3 passing*); open it to see each tenant's row, named by its environment. **Run** on that row runs every tenant, and **Pause** or **Resume** acts on all of them. **Pause** on a row pauses that tenant only (the others keep their schedule); **Edit**, **Rename**, **Duplicate** and **Delete** act on the monitor itself, for every tenant. Consent to change data in production is kept for each production environment of the group: a new production environment in the group asks again.

When a monitor starts failing, or passes again, TestPion shows a notification.

::: v-pre

### Alerts to Slack, Teams, Discord or any URL

Give a monitor an **Alert webhook** (or `testpion monitor add … --webhook <url>`; **Send test alert** checks it) and TestPion posts to it when the monitor starts failing and when it passes again, not on every run. When the repository has a `CODEOWNERS`, the alert starts with the owners of what the monitor runs (*@org/payments 🔴 Monitor "Checkout" failed…*), so a shared channel pages the right team. **Alert after** (or `--alert-after 3`) waits for that many failures in a row before the first alert, so a single blip stays quiet; the recovery is posted only when an alert went out. The JSON has a `text` field (Slack and Microsoft Teams incoming webhooks show it), `content` (Discord), and the details for any other receiver: `monitor`, `status`, `total`, `passed`, `failed`, `errors`, `p50Ms`, `p95Ms`, `startedAt`, `runId`, `error` and `reason`.

A **Response time limit** (or `--max-p95 <ms>`) makes a run fail when the p95 response time of its requests is over it, even when every check passes: the run shows *Too slow* with the reason (for example "p95 830 ms is over the 500 ms limit") and alerts like any other failure. The *Response p95* chart shows each run's p95 with the limit as a dashed line.

To be warned before a certificate expires, set the monitor's **Certificate warning** (or `--min-cert-days 21`): a run fails, and alerts, when the certificate of any host it calls expires within that many days, and the monitor shows the days left on the first to expire. For one request only, use the **Certificate valid for (days)** check (`type: certificate`, `min: 21`). Every HTTPS response also records its host's certificate: when the app starts it reminds you (once a day) of those that expire within 7 days, Home lists the ones that expire first, `testpion certificates --warn 21` prints them all (and exits 1 when one expires within 21 days, for cron or CI; `--check host …` connects and checks hosts directly, including whether they are trusted), and agents use the `list_certificates` MCP tool.

**Requests** lists each request of the monitor over its latest runs, slowest first: the median time as a bar, the p95, and how often it failed (red), so you see which request makes a monitor slow or fail. `testpion monitor requests "API health"` and the `monitor_requests` MCP tool give the same.

**Uptime by day** shows the last 30 days like a status page: one block per day, green when every run passed, amber at 90% or more, red below that and grey when nothing ran; hover a day for its runs and its slowest p95. `testpion monitor uptime "API health" -w my-workspace [--days 90] [--json]` prints the same, and the `monitor_uptime` MCP tool returns it to agents.

**A status page to host.** `testpion monitor status -o status.html` writes every monitor's state, uptime and a block per day as one self-contained page (no script, nothing loaded from the internet): put it on GitHub Pages, an intranet or a shared drive, or let a pipeline refresh it after `monitor run --due`. `-o status.md` writes the same as a table for a wiki, `--json` prints the data; with several tenants the page has a heading per group; `--group Acme` writes one tenant's page (the monitors that run in an environment of that group, titled *Shop API · Acme*), so every customer gets a status page of their own; `--owner @org/payments` writes one team's (the monitors whose collection or test file that `CODEOWNERS` owner owns); `testpion output monitors.status --format html` is the same surface, and the Monitors view offers it under **Status page**.

```json
{ "text": "🔴 Monitor \"Checkout\" failed: 3 of 4 requests", "status": "failed", "total": 4, "passed": 1, "failed": 3 }
```

**Watch an AI prompt or agent.** Right-click a saved evaluation and choose **Monitor on a schedule…**, or choose **An evaluation** here and pick one. It runs on the schedule, and a failing case fails the monitor. Tick **Fail on a drop in pass rate** to also fail when the pass rate falls by more than a number of points against the run before (default 10). A hosted model can change without a word, and this is how you find out. Nobody is there to be asked, so a run with a paid model stops at the evaluation's spend cap (its own, else $1 per run) and the monitor fails with *Stopped at $1.00 after 14 of 20 cases*. From the terminal: `testpion monitor add "Intents nightly" --evaluation "Support intents" --baseline previous --every 1d`. A bot with sources has its own, richer monitor: [RAG monitoring](/ai-testing/rag-monitoring).

### Alerts by mail

Under **Alert by mail** enter who gets it (**To**, commas between addresses) and your **Mail server**: `smtps://user:{{mailPassword}}@smtp.example.com`, or `smtp://…`, which switches to TLS as soon as the server offers it. **Send test mail** checks it. The mail goes out at the same moments as the webhook, and a monitor can have both. The subject says what happened (*Monitor "Checkout" failed: 2 of 5 requests*); the text has the reason, the environment, the response times and the run.

- The password must be a `{{variable}}`: monitors are saved in the workspace, so a typed password is refused. Keep its value in a secret variable of the monitor's environment. A user name that is an address is written with `%40` or `@`, both work.
- Without **From**, the sender is the user of the server, or the first address of **To**.
- A password is not sent without TLS, except to a mail server on your own computer or network.
- Many providers want an *app password* for this instead of the one you sign in with.
- An address the server refuses is named, in the test and in the log; the others still get the mail.

In the terminal: `testpion monitor add … --mail-to team@example.com --mail-server "smtps://…"`, and `testpion monitor test-alert "API health"` sends a sample to the webhook and by mail.

**What failed.** Both alerts name the first five requests (or steps) that failed, each with its reason (*Get order: expected status 200, got 503*), and how many more there are; the webhook's JSON has them as `failures: [{ name, why }]`. Secret values are masked. A reason can quote what your API answered, so send alerts only where that may be read.

### Keep the webhook URL out of the file

A webhook URL is a credential: write it as a `{{variable}}` (for example `{{alertWebhook}}`) and keep the value in a secret variable of the monitor's environment. Alerts are sent by whichever host runs the monitor: the app while it's open, `testpion monitor start`, or `testpion monitor run --due` from cron.

:::

::: tip While the app is open
The app runs monitors only while it is open. To run them all the time, use the CLI on a server, or schedule them in CI (see below).
:::

## Where monitors are stored

- **Definitions** are saved items of the workspace (`library/monitors.json`), so they are shared, and they are included when you export the workspace.
- **Results** stay on the machine that ran them (`runs/monitors/<id>.jsonl`, the newest 500 to 1000). Every run is also in `runs/` with its reports.
- Secret variables come from the machine that runs the monitor. In the app that is the OS keychain; for the CLI it is `TESTPION_SECRET_*` environment variables.

## From the terminal

```bash
testpion monitor add "API health" --collection "Veterinary API" --folder Diagnostics --every 5m -e Development -w my-workspace
testpion monitor add "Checkout flow" --test-file flows/checkout.yaml --every 15m -e Staging -w my-workspace   # a flow on a schedule
testpion monitor add "Checkout" --collection "Shop API" --every 15m --env-group Acme -w my-workspace   # one monitor per environment of the group Acme (a tenant each)
testpion monitor add "Prod orders" --test-file orders/new-order.yaml --every 1h -e Production --allow-production -w my-workspace   # may change data in production
testpion monitor list -w my-workspace --json | jq '.data'   # schedule, last result, next run
testpion monitor run "API health" -w my-workspace       # run one now
testpion monitor run --due -w my-workspace              # run the ones that are due (for cron)
testpion monitor results "API health" -w my-workspace   # recent results, newest first
testpion monitor uptime "API health" -w my-workspace    # uptime per day, last 30 days
testpion monitor start -w my-workspace                  # keep running them until Ctrl+C
testpion monitor remove "API health" -w my-workspace
```

`monitor run` exits with 1 if a run failed and 3 if one could not run, so a CI job fails too. For example, to check every 15 minutes with cron:

```bash
*/15 * * * * cd /srv/api-tests && testpion monitor run --due -w . >> monitors.log 2>&1
```

`--every` takes minutes (`30`) or a number with `m`, `h` or `d` (`15m`, `2h`, `1d`). A monitor runs either `--collection` (with `--folder`s) or `--test-file` (a path under `tests/`; `tests/` in front is fine), never both; `monitor list` shows which.

## For AI agents

The [MCP server](/ai-testing/mcp-server) has `pause_monitor` (pause for `minutes` or `until` a time with a `reason`, or `resume: true`), `save_monitor` (add or change one: `collection` and `selection`, or `testFile`; `every`, `environment` or `environmentGroup` for one monitor per tenant, `webhook`), `list_monitors` (definitions with their last result and next run), `monitor_results`, `monitor_uptime` (uptime per day) and `run_monitor` (which returns the details of failed requests). `run_monitor` refuses production environments unless the server was started with `--allow-production`. A monitor on a production environment changes data on its schedule only when it was saved with consent: the app asks when you save it, `testpion monitor add … --allow-production` gives it from the terminal ([Production](/api-testing/environments#production)); `save_monitor` never gives it, and replacing a monitor with `save_monitor` keeps the consent it has while its environment stays the same.
