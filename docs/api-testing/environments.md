---
title: "Environments and variables"
description: "Variable scopes and precedence, secret variables, dynamic variables and production safeguards."
---

# Environments and variables

::: tip In short
An environment is a named set of values, for example test and live. Use variables in your requests, switch the environment, and the same request goes to a different server.
:::

::: v-pre

## Precedence

`Global → Workspace → Environment → Collection → Request → Runtime`. Later scopes win. Runtime variables are set by scripts, `extract:` rules and CLI `--var key=value`.

## Switch environment

The environment picker is one control, the same everywhere: the pill in the top bar, the environment in the status bar (a click opens the same menu), and the environment field of the Collection runner, a monitor and Load. <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>E</kbd> opens Quick Open on environments and variables. Production environments are marked in red, and every run shows the environment it ran against as a badge. See [The environment, the same way everywhere](/getting-started/finding-your-way#the-environment-the-same-way-everywhere).

## Undefined variables {#undefined-variables}

When the request open in the editor (HTTP; also its headers, body, auth and scripts) uses a `{{variable}}` that the active environment, its collection, the workspace and the globals don't define, the environment switcher shows a red count, in the top bar and in the status bar. It follows what you type (a moment after you stop), switching environment and adding variables; it is the same answer as the red variables in the fields and the unset marks of the **Info** panel.

- Click the count: each undefined variable is listed as **Add {{name}} to** *(the active environment)*…, which opens the variable's popover to give it a value — with **Also add to** the other environments.
- Not counted: dynamic variables (`{{$guid}}`, `{{$env.NAME}}` …) and names the request's own scripts set (`tp.environment.set('token', …)`).
- **For AI agents:** `send_request` answers `unresolvedVariables` (the names that were not defined when it was sent), `item_info` lists the variables a saved request uses, and `set_environment_variable` with `alsoIn` adds them (to several environments at once).

## Order

In the **Environments** view, drag an environment up or down the list (or focus it and press **Alt+↑** / **Alt+↓**) to change its position. The order is saved in the workspace (an `order` field in each environment file) and used everywhere environments are listed: the environment picker (the top bar, the status bar, the Collection runner, monitors and Load) and the Home view. Environments without a position, such as newly created ones, come last.

## Typing variables

Everywhere you can write a value, `{{variables}}` help you:

- **Autocomplete:** type `{{` in the URL bar, a header, param or form value, a body, a script, a message or a prompt to pick a variable. The list shows each one's value and where it comes from (environment, collection, workspace, global); secret values stay hidden.
- **Colour:** a variable that resolves is **blue**; one that isn't defined anywhere is **red** (with a wavy underline in code editors), so a typo shows before you send.
- **Hover** a variable to see its value and scope, or that it isn't defined.
- In scripts, `tp.environment.get('`, `tp.variables.set('`, `tp.globals.has('` and the like suggest the names of that scope's variables.
- Header values also suggest common values (e.g. `Content-Type: application/json`, `Authorization: Bearer {{accessToken}}`).

Dynamic values (`{{$uuid}}`, `{{$timestamp}}` …) and `{{$env.NAME}}` count as defined.

A request whose host is a variable without a value (`{{baseurl}}/users` when no scope defines `baseurl`) is not sent: it could only fail with "ENOTFOUND {{baseurl}}". The error names the variable and the defined one it most likely meant (`{{baseUrl}}`: names are case-sensitive), and **Add baseurl to …** opens the current environment with a new row for it, ready for its value. The CLI and the MCP server report the same error, with the same suggestions.

## Ask for a value when sending {#ask}

Some values are different every time: a one-time code, an order number, the country to test. Write a question instead of a variable, and TestPion asks for it as you send:

| You write | You get |
|---|---|
| `{{?One-time code}}` | a field to fill in |
| `{{?Page\|1}}` | a field that starts with `1` |
| `{{?Country\|NL\|DE\|US}}` | a list to choose from, the first one chosen |

It works in the address, parameters, headers, body and authorization of HTTP, GraphQL and gRPC requests, and in the value of a variable (`token` = `{{?One-time code}}`). The same question in several places is asked once. **Cancel** sends nothing.

- **Secrets:** when the question names one (password, token, PIN, one-time code, API key …), the field hides what you type, and the value stays out of the history and the logs.
- **The next send** starts from your last answers until you close the app. A secret has to be typed again. Answers are never saved in a file.
- **What you type is text.** `{{name}}` in an answer is sent as it is, not filled in.
- **Where nobody can be asked** (a collection run, a test, a load test, CI, an AI agent), the default or the first choice is used. Without one the request is not sent, and the error says what it asks for. Give the answer as a variable whose name starts with `?`: `--var "?Page=2"` with `testpion send`, `run-collection` and `test`, `variables: { "?Page": "2" }` of the `send_request` MCP tool, or a variable `?Page` in the environment.
- `testpion send` asks on the terminal when you use it by hand.

`{{?Prompt}}` of a Bruno collection works as it is, and Insomnia's `{% prompt %}` becomes a question on import. A `{{? condition }}` with a space after the question mark belongs to another template language and is sent as written.

## A variable inside a variable {#nesting}

A variable you define can use other variables: `baseUrl` = `https://{{host}}/v1` in an environment, a collection, the workspace, the globals or a test file's `vars:` resolves `{{host}}` when it is used.

A value that a **run** produces is text, and is sent as it is: what a script sets (`tp.variables.set`, `tp.environment.set` …), what a step extracts from a response, a dataset row's fields, the items of `forEach`, a flow's inputs and a webhook's fields. A `{{name}}` inside such a value is not resolved again, so a response or a data file cannot make a request read your secrets or `{{$env.NAME}}`. A script that wants the references resolved does it when it sets the value: `tp.variables.set('url', tp.variables.replaceIn('{{baseUrl}}/users'))`.

## Variable types {#types}

A variable is text unless you say otherwise. In the **Type** column of an environment, of the workspace variables and of a collection's variables you can make it a **Number**, a **Boolean** or **JSON**.

- **A value that does not fit is shown at once**: the cell turns red and says why (`not a number: "abc"`). The same problem appears in Problems and in `testpion attention`, so a wrong value is found before a run, not in the middle of one.
- **Scripts get the real value.** `tp.environment.get('port')` is the number `8080`, `tp.environment.get('debug')` is `true`, and a JSON variable is the parsed object: no `Number(…)` or `JSON.parse(…)` in every script.
- **`{{name}}` writes the value as JSON does**, so `{"port": {{port}}, "tags": {{tags}}}` is valid JSON for a number and a JSON variable.
- The file still keeps the value as text (with `"valueType": "number"` beside it), so git diffs stay readable and an older TestPion reads the variable as before.
- An empty value and a value with a `{{reference}}` in it are never a problem: they get their type when they are resolved.

On the command line: `testpion env set Staging port=8080 --type port=number`. A value that does not fit is refused. An agent that passes a number, a boolean or an object to `set_environment_variable` makes the variable that type.

## Find usages and rename

**Usages** in an environment's toolbar (or **Find variable usages** in the command palette, Ctrl+K) shows where a variable is used and defined: `{{name}}` in URLs, parameters, headers, bodies, auth and assertions, `tp.environment.get('name')` and the like in scripts, environments, collection, folder and workspace variables, and test files. Click a request to open it.

**Rename everywhere** changes all of them at once and refuses a name that's already defined. A secret variable keeps its value: it moves to the new name in the OS secret store. Open request tabs with unsaved edits keep the old name until you reload them.

```bash
testpion vars usages accessToken -w my-workspace
testpion vars rename token accessToken -w my-workspace
testpion vars unused -w my-workspace          # variables nothing reads
```

Under an environment's variables, *Not used anywhere in the workspace* lists the ones nothing reads (no `{{name}}` in requests, saved items, MCP servers, test files or other variables, and no script `get`); check one with **Usages** before deleting it. AI agents use the MCP tools `variable_usages`, `rename_variable` and `unused_variables`.

## Built-in variables

`{{$env.NAME}}` (an OS environment variable; in the app only the names listed in **Settings ▸ Privacy & Security ▸ OS environment variables requests may read**, so a shared or imported collection can't read your keys; the CLI reads all of them), `{{$secret.NAME}}` (secret store), `{{workspaceDir}}`, `{{$environment}}` (the name of the environment in use) and `{{$group}}` (its group, a tenant: *Acme*; empty without one, so `datasets/{{$group}}/users.csv` or a `X-Tenant: {{$group}}` header serves every tenant from one request), plus **dynamic variables** that give a new value every time they're used. Their names are Postman's, so imported Postman collections send the same kind of values. Type `{{$` to pick one; the list says what each gives.

| Kind | Variables |
| --- | --- |
| IDs and time | `$guid` / `$uuid` / `$randomUUID`, `$timestamp` (seconds), `$timestampMs`, `$isoTimestamp`, `$randomDateFuture`, `$randomDatePast`, `$randomDateRecent`, `$randomWeekday`, `$randomMonth` |
| Numbers | `$randomInt` (0–1000), `$randomInt(min,max)`, `$randomBoolean`, `$randomPrice`, `$randomBankAccount`, `$randomSemver`, `$randomLatitude`, `$randomLongitude` |
| People | `$randomFirstName`, `$randomLastName`, `$randomFullName`, `$randomNamePrefix`, `$randomNameSuffix`, `$randomJobTitle`, `$randomJobArea`, `$randomUserName`, `$randomPassword`, `$randomPhoneNumber`, `$randomPhoneNumberExt` |
| Places | `$randomCity`, `$randomCountry`, `$randomCountryCode`, `$randomStreetName`, `$randomStreetAddress`, `$randomLocale` |
| Internet | `$randomEmail`, `$randomExampleEmail`, `$randomUrl`, `$randomDomainName`, `$randomDomainWord`, `$randomDomainSuffix`, `$randomIP`, `$randomIPV6`, `$randomMACAddress`, `$randomProtocol`, `$randomUserAgent`, `$randomImageUrl`, `$randomAvatarImage` |
| Business | `$randomCompanyName`, `$randomCompanySuffix`, `$randomDepartment`, `$randomProduct`, `$randomProductName`, `$randomProductAdjective`, `$randomProductMaterial`, `$randomCatchPhrase`, `$randomCurrencyCode`, `$randomCurrencyName`, `$randomCurrencySymbol` |
| Text | `$randomWord`, `$randomWords`, `$randomLoremWord`, `$randomLoremWords`, `$randomLoremSentence`, `$randomLoremSentences`, `$randomLoremParagraph`, `$randomLoremSlug`, `$randomAbbreviation`, `$randomAlphaNumeric`, `$randomColor`, `$randomHexColor` |
| Files | `$randomFileName`, `$randomFileExt`, `$randomFileType`, `$randomMimeType` |
| Finance and crypto | `$randomBankAccountIban`, `$randomBankAccountBic`, `$randomBankAccountName`, `$randomCreditCardMask`, `$randomTransactionType`, `$randomBitcoin` |
| Images | `$randomImageDataUri`, `$randomAbstractImage`, `$randomAnimalsImage`, `$randomBusinessImage`, `$randomCatsImage`, `$randomCityImage`, `$randomFashionImage`, `$randomFoodImage`, `$randomNatureImage`, `$randomNightlifeImage`, `$randomPeopleImage`, `$randomSportsImage`, `$randomTransportImage` |
| Database | `$randomDatabaseColumn`, `$randomDatabaseType`, `$randomDatabaseCollation`, `$randomDatabaseEngine` |
| Words and grammar | `$randomAdjective`, `$randomNoun`, `$randomVerb`, `$randomIngverb`, `$randomPhrase`, `$randomBs`, `$randomBsAdjective`, `$randomBsBuzz`, `$randomBsNoun`, `$randomCatchPhraseAdjective`, `$randomCatchPhraseDescriptor`, `$randomCatchPhraseNoun`, `$randomLoremLines`, `$randomLoremText` |
| Files and paths | `$randomCommonFileName`, `$randomCommonFileExt`, `$randomCommonFileType`, `$randomFilePath`, `$randomDirectoryPath` |
| Jobs, directions, addresses | `$randomJobDescriptor`, `$randomJobType`, `$randomCardinalDirection`, `$randomOrdinalDirection`, `$randomDirectionAbbreviation`, `$randomStreetSuffix`, `$randomZipCode`, `$randomPort` |

The values are made up: emails use `example.test` / `example.com`, phone numbers the fictional 555 range, domains `*.example.*`.

## Secrets

Mark a variable as **secret** (lock icon) and its value is encrypted in the OS credential store: Windows DPAPI, macOS Keychain or Linux Secret Service. The workspace file only records that the variable exists. In CI, supply the value as the environment variable `TESTPION_SECRET_ENV_<ENVID>_<KEY>`, for example `TESTPION_SECRET_ENV_STAGING_ACCESSTOKEN`.

## Move collection variables to environments

A collection variable wins over every environment. A base URL kept in the collection (common in imported Postman collections) is therefore the same in Development and Production, whatever the environments say. To set it per environment, move it:

1. Open the collection's **Variables** tab and click **Move to environments…** (also in **Tools**; or, from a variable's **Where it's set**, click **Move to environments…** when the collection's value is the one used).
2. Tick the variables to move and the environments to move them to. The preview says, per environment, how many are added and which ones it already has (those keep their own value).
3. **Move**. The environments get the collection's values, and the collection loses the variables. Now change the values in each environment.

A secret variable stays secret: its value goes to each environment's secret in the OS secret store, never into a file. The CLI has no secret store to write to, so it leaves secret variables in the collection and says so; move those in the app. From the terminal, `testpion vars move "Master Collections" --to Development,Production --keys bannerManagementBaseUrl` (`--dry-run` to preview); agents use `move_variables_to_environments`.

## Secrets from a secret manager

A variable can point at a secret kept in a secret manager instead of holding it. Set its value to a reference:

| Manager | Reference | Read with |
|---|---|---|
| 1Password | `op://Clinic/API/credential` | `op read` |
| HashiCorp Vault | `vault://secret/clinic#apiKey` (path, then the field) | `vault kv get` |
| AWS Secrets Manager | `aws-sm://prod/clinic#apiKey` (`#key` for a JSON secret; `?region=eu-west-1`) | `aws secretsmanager get-secret-value` |
| Azure Key Vault | `azure-kv://clinic-kv/api-key` | `az keyvault secret show` |
| Google Secret Manager | `gcp-sm://my-project/api-key` (`#3` for a version) | `gcloud secrets versions access` |

`{{apiKey}}` then sends the value the manager's own command-line tool reads, signed in as you. The reference holds no secret, so the environment file can be committed and shared; each person, and each CI job, reads the secret with their own access. The value stays in memory for ten minutes and is never written to a file, a log or a report; it is redacted like any secret.

Reading a reference runs a program on your computer, so a workspace from git or a teammate doesn't do it unasked. The first time, TestPion shows the exact commands and asks; **Allow on this computer** is remembered for that workspace (in TestPion's data folder, never in the workspace: [Trust and permissions](/security/trust)). Under the variables, the environment shows which ones come from a manager and whether they were read; **Read again** fetches them anew after a secret is rotated.

The CLI reads every reference of the environment it runs with, as it reads `{{$env.NAME}}`. `testpion secrets <environment>` checks them without sending anything (exit 1 when one can't be read, `--json` for scripts). For agents, `testpion mcp-server` reads only the references already allowed in the app.

## All variable scopes in one place

Environments open in tabs like requests: a single click in the list opens a preview tab, a double-click keeps it, and each tab keeps its unsaved edits (secret values you typed are kept only until you switch tabs, never on disk before **Save**). The **Environments** view has a tab for each scope: **Environments**, **Collection variables**, **Workspace variables** and **Global variables**. Collection variables (an imported Postman collection keeps its variables there) are listed per collection: pick one on the left, edit its variables, **Save**; they are the same as in the collection's own settings. A scope with no variables yet says what it is for and, when your collections have variables, links to them.

## See or change one variable

Wherever a `{{variable}}` appears (the URL bar, params, headers, auth fields, the body and other code editors, test files), **double-click** it to see its value and where it comes from (environment, collection, workspace, dynamic). In the URL bar, params and headers a single click is enough. A variable of the active environment can be edited right there, and one that isn't defined yet can be added to it; **Copy** copies the value (secret values are never shown).

**Hover** any text field that uses variables (auth, settings, an MCP server's URL, a monitor's webhook, a tool's arguments …) to see each variable's value and where it comes from, as the URL bar shows them.

## Also add to the other environments

Adding a variable to one environment offers the others, so a request resolves whichever environment is active:

- In a variable's popover, a variable that isn't defined yet shows **Also add to** with the other environments (production ones marked): tick them, and **Copy the value** if they should get the same one (else they get it empty, to fill in there).
- In **Environments**, saving an environment with new variables that other environments lack asks **New in Dev: …**, with the same choice.

A variable an environment already has is never changed. A secret variable stays secret in the others; its value is copied through the OS secret store. From the terminal: `testpion env set Dev apiKey=… --also-in Staging,Production [--copy]`; AI agents: `set_environment_variable` with `alsoIn` (and `copyValues`).

## Quick look: every variable at once

Click the **eye** button next to the environment selector to see every variable the request on screen can use, in the order they win: its **collection's** variables, the active **environment's**, the **workspace's** and the **globals**. Each shows its value (what is saved), and a **Current value** column appears when a script changed one on this machine. A variable that a scope above also sets is shown faded as *(overridden)*. Type in the filter to find a variable by name or value in large collections; **Edit** opens that scope's variables. Secret and sensitive values are never shown.

From a variable's popover, the button next to **Copy** goes to where that variable is set (**Collection variables**, **Workspace variables**, **Globals** or **Environments**).

**Where it's set** answers "which value will this request send, and why?". It opens the quick look on that one variable:

- **This request uses** shows the value and the scope it comes from (and when a script's current value is used instead).
- Below it, every scope in the order they win: the collection, the environment, the workspace and the globals. Each is marked **used**, **overridden** (a scope above sets it too), **turned off** or **not set**, with **Edit** to change it there.
- A variable set nowhere says so, with **Add to** the active environment.

**Show all variables** goes back to the full list.

## Groups: tenants, customers, deployments

Give an environment a **Group** (*Acme*, *Globex*) when one workspace tests the same API for several tenants or deployments: the Environments list and the picker show *Acme ▸ Staging* and keep a group's environments together; the status bar and run headers say which tenant a run was for. The group is a name in the environment file (`"group": "Acme"`), nothing more, so git carries it and the cloud version keeps it. `testpion env list --json` carries `group`. A new tenant starts as a copy of an existing one: **New tenant from Acme…** under the Group field (or `testpion env duplicate-group Acme Globex`) copies every environment of the group with its names, flags and variables into the new group; secret values are not copied, since they belong to the tenant. Two tenants may both have a *Staging*: wherever an environment is named (`-e`, a monitor, a test suite, the picker), write the label *Acme ▸ Staging* (in a terminal `Acme/Staging` or `"Acme > Staging"` is read the same); the bare name alone names the environment without a group, or nothing when every *Staging* is in a group (never one of them by chance). To run a flow for every tenant at once, tick **Acme ▸ every environment** in **Run in several environments**, or write `--env-matrix group:Acme` (`testpion test flows/checkout.yaml --env-matrix group:Acme`, also in a CI pipeline).

## Shared from another workspace {#shared}

A team with a repository of its own can use the environments another workspace keeps (a platform team's *Staging* and *Production*) without copying them. In the Environments list, open the section menu (right-click **Environments**) and choose **Shared from another workspace…**: browse to the folder or type it, relative to yours. From the terminal, or in `workspace.json`:

```bash
testpion workspace share --add ../platform-shared            # a sibling checkout or a git submodule
testpion workspace share                                      # what is shared, and the environments and API definitions it gives
testpion workspace share --remove ../platform-shared
```

```json
"shared": [{ "path": "../platform-shared", "kinds": ["environments", "specs"] }]
```

Its environments are listed after yours, with a **shared** badge, and work everywhere an environment is chosen. They are read here and changed there: Save, Rename and Delete say so, and **Duplicate** makes a copy of your own to change. One with the id of one of yours is not used (yours is), and the list says why. Secret values stay on each computer, as for your own environments: type them in the shared environment's editor and **Save** keeps them here (nothing else of it changes). `testpion env list` prints *(shared from platform-shared)*, and `list_environments` (MCP) carries `shared`.

**API definitions** come the same way (`--kinds specs`; without `--kinds`, everything the folder has: its `environments/` and `specs/`). They are listed under **API definitions** after yours, as *shared from platform-shared*; **Shared from another workspace…** in that section's menu opens the same dialog. Every command and agent names one by its path from your workspace, `../platform-shared/specs/platform.yaml`: it opens read-only, and lint, coverage, compare, contract checks (`openapi` checks, the body editor's schema), deprecated calls, tests and flows from a spec all read it. Rename, Move, Delete and Save say it is changed in that workspace; **Duplicate** copies it into your `specs/` to change. Only the plain files of its `specs/` (and `specs/asyncapi/`) are read (a link there is skipped): no other path outside your workspace is. The folder must be outside your workspace (a sibling checkout, or a submodule next to it): one inside it is yours already. Tests and flows generated from a shared definition are named with its folder (`tests/platform-shared-orders/`), so they never replace your own.

**Datasets** come the same way (`--kinds datasets`, or by default when the folder has a `datasets/`): listed under **Datasets** with the *shared* badge as `../platform-shared/datasets/users.csv`, previewed and opened read-only; a collection run reads it, and a test file names it by its path from the test file (`dataset: path: ../../platform-shared/datasets/users.csv` from `tests/smoke.yaml`). Save, Rename, Move and Delete say it is changed in that workspace, and **Duplicate** copies it into your `datasets/` to change; only plain files of its `datasets/` are read.

**Saved AI prompts** come the same way (`--kinds prompts`, or by default when the folder has a `library/ai-prompts.json`): they are listed after yours under **AI Quality ▸ Try a Prompt ▸ Saved**, with the *shared* badge. Open one to run it or to save it as a test; **Save** and **Duplicate** make a prompt of your own, and Rename, Move and Delete say it is changed in that workspace. gRPC calls, connections, monitors, load tests and evaluations are not shared: they belong to a workspace's own collections and data.

**A folder that gives nothing is said.** When a shared folder is not on your computer (the sibling checkout is not cloned yet), is not a workspace, or lacks a kind it should give, **Needs attention** lists it under *Workspace files* (*workspace.json reads environments from ../platform-shared, which is not on this computer*), as `testpion problems` and `what_needs_attention` do.

**An entry that came with a pull waits.** `workspace.json` is shared through git, so a teammate can add a `shared` entry; the app does not read that folder on your computer until you allow it: the Environments list and API definitions show *workspace.json reads … from ../platform-shared* with **Allow on this computer** (as a monitor's schedule and the Debugger's rules that came with a pull). One you add in the app is allowed at once; a pulled change to an entry (another folder, more kinds) waits again. The CLI reads every entry, so a pipeline runs what the repository says.

## Compare

**Compare** (at the top of an environment) shows two environments side by side. Differences come first:

- variables missing on one side;
- different values;
- variables that are disabled on one side;
- secrets that are set on one side only.

Use it when a request works on Staging but fails on Production. Secret and sensitive-looking values (tokens, passwords, keys) are masked; secrets are compared by their stored values without being shown.

A value that should be the same on both sides: the row's **→** copies the left value to the right environment (**←** the other way), replacing what is there or adding the variable; it asks first, since the old value is gone. A secret is copied secret store to secret store, never shown. `testpion env copy baseUrl --from Staging --to Production` does the same.

From the terminal, `testpion env diff Staging Production -w my-workspace` lists the differences and exits with 1 when there are any. Add `--values` to see non-secret values, `--all` to include the variables that are the same, and `--json` for scripts. AI agents get the `compare_environments` tool, which returns statuses, never values.

**Matrix** shows every variable across all environments at once: *set*, *empty*, *missing* or *off* in each, with a lock on secrets, the incomplete ones first. It catches the variable you added to Development and forgot in Staging. `testpion env matrix` prints it (exit 1 when a variable is incomplete somewhere) and agents use `environment_matrix`; neither shows values.

## Import a .env file

**Import** (File menu, or Collections) also takes `.env` files: every `KEY=value` line becomes a variable of a new environment named after the file (`.env.staging` and `staging.env` become *staging*). Quotes, `export`, `#` comments and `\n` in double quotes work. Keys that look like secrets (`API_KEY`, `DB_PASSWORD`, `TOKEN` …) become secret variables: the app keeps their values in the OS secret store, never in the environment file, and the CLI (`testpion import .env.staging -w <workspace>`) lists them for you to set.

## Export

**Export** in an environment's toolbar writes it as a `.env` file or in Postman's environment format. In a `.env` file, secret variables are listed with an empty value. The Postman format, which Postman and Newman read, and so does `testpion run-collection -e`. Secret variables are included by name only: the value is empty and the type is `secret`. The CLI equivalent is `testpion export-environment <name> -o file.json`.

## Production

Mark an environment as **production** and the app guards it everywhere, the same way:

- While it is the active environment, a thin frame in its colour runs around the window, and the status bar says **PRODUCTION**.
- **Sending** something that can change data asks first: a REST request other than GET, HEAD, OPTIONS and TRACE, a GraphQL mutation, a gRPC call that is not a read (`Get…`, `List…`, `Watch…`, health checks), a message over an open WebSocket, Socket.IO, MQTT or Kafka connection (to the server it was opened with, whichever environment is active by then), and an MCP tool call the server does not mark read-only. Reads are sent without asking.
- **Running** anything asks once for the whole run: test files and suites, flows (also per data row and in several environments), a collection run ("Run Shop (14 requests, 5 change data)"), an evaluation, a load test, a monitor's **Run now**, **Attempt to fix** on a flaky test (it runs the test 5 times), and the flows served behind their webhooks.
- A **monitor** on a production environment asks when you save it; its scheduled runs then may change data there. A monitor saved without that consent (or moved to another environment) still runs its reads on its schedule, and its data-changing requests fail with *needs confirmation*.
- **Send and don't ask again** (or **Run and don't ask again**) stops asking for that environment until you restart the app.

The question comes from the app's backend, not from each view: nothing reaches a production environment without it, and the engine itself refuses a data-changing step in a run that was not confirmed (the step fails, the run goes on). A pre-request script that turns a GET into a POST is stopped too. A request a script sends with `tp.sendRequest` is a send like any other: a send whose scripts call it asks first, and in a run without consent a data-changing `tp.sendRequest` to the production environment is refused (the script's callback gets the error).

From the terminal, `testpion send`, `test`, `run`, `run-collection`, `load`, `eval run`, `serve flows`, `monitor add / run / start` and `ai attempt-fix` take `--allow-production`; without it, data-changing requests to a production environment fail with *needs confirmation* and reads still run, so a smoke run against production works as before. For AI agents, the MCP server must be started with `--allow-production` **and** each sending tool call must pass `allowProduction: true`; `ai_attempt_fix` refuses an environment marked as production unless the server was started with `--allow-production`.

:::
