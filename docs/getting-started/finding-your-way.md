---
title: Finding your way around
description: "How TestPion opens things: every request, test, run, monitor, environment, history entry and change opens in its own view the same way, from the app, from a link, from the terminal or from an AI agent."
---

# Finding your way around

::: tip In short
A tour of where things are: the left bar, Home, the explorer, tabs and the command search (Ctrl/⌘+K). Read it once, then use search to jump anywhere.
:::

Everything in a workspace has a place it opens: a request in its editor (REST, SOAP, GraphQL, gRPC, WebSocket), a test file or flow in **Tests**, a run in its results, a monitor in **Monitors**, an environment in **Environments**, a history entry in **History** or, with **Open**, back in the editor it was sent from. Wherever the app names one of them (the **Git** view's changes, search results, **Needs attention** on Home, a toast, a run result), it opens the same way.

## Get started

- A new workspace's Home starts with **Get started**: the first loop, from a request to CI — **Send a request**, **Save it in a collection**, **Save it as a test**, **Run the tests**, **Run them in CI**.
- Each step is ticked from what the workspace holds (History, a saved request, a test file, a run, a pipeline file that runs `testpion`), not from clicks, and its button opens what the step builds on: the request you sent, the request you saved, the test file.
- Below it, walk-throughs for the other loops: **Debug a failing test** and **Capture traffic into requests** (in the Examples workspace) and **Collaborate through git**, each with its guide.

**A guided tour** of the same loop opens by itself the first time Home shows Get started in a workspace (never again there), and **Get started ▸ Take the tour** starts it at any time, at the first step not done yet. Each step points at the control that does it — **Send**, **Save (Ctrl+S)**, the request's **⋯ ▸ Save as test…**, **Run all tests**, **Run in CI…** — going to its view; **Show me** does what the Get started button does. **Next** / **Back** (or <kbd>→</kbd> / <kbd>←</kbd>) move through it; <kbd>Esc</kbd> or **Skip tour** ends it. Going to another view pauses it; it shows again on its step's view.

<figure class="aps-screenshot">
  <img src="/images/guided-tour.jpg" alt="The guided tour's second step, Send a request: a card beside the Send button of a new request, which is ringed, with Show me, Back, Next and Skip tour" width="1440" height="900" loading="lazy">
</figure>

## Open an item

- **Quick Open** (<kbd>Ctrl</kbd>+<kbd>P</kbd>) lists the items you opened lately (nothing typed) and finds any item by name as you type: requests, collections, test files and flows, environments and variables, API definitions, datasets, saved gRPC calls and connections, monitors, history, traces and runs; <kbd>Enter</kbd> opens it. The first character changes what it lists: **>** commands, **@** what is on screen (the focused editor's own commands), **#** environments (switch) and variables, **?** help. <kbd>Ctrl</kbd>+<kbd>K</kbd> opens it on commands, <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>E</kbd> on environments. From a terminal: `testpion search <words> [--json]`; agents: `search_workspace`.
- **Search** (the box in the top bar, <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>F</kbd>) finds requests, collections, test files, environments and their variables, API definitions, datasets, MCP servers, AI providers, saved gRPC calls and connections, monitors, history, traces and runs. A hit opens in the view of its kind: a gRPC call in gRPC, a connection in WebSocket, a SOAP call in the HTTP editor.
- **Back** and **Forward** (<kbd>Alt</kbd>+<kbd>←</kbd> / <kbd>Alt</kbd>+<kbd>→</kbd>, or the mouse's back and forward buttons) return to the places you opened; the arrow beside them, **Recent places**, names each one ("GET List patients · Veterinary API").
- **Pick up where you left off** on Home, Quick Open with nothing typed and **File ▸ Open Recent…** list the items you opened lately in this workspace, of every kind, newest first.
- **Tabs** work the same in every view that opens items: requests, test files, monitors, load tests, evaluations, saved AI prompts, environments and the Debugger's sessions. A single click in a list (the Collections explorer included) opens a **preview** tab (its name in italics) that the next click replaces; double-click the tab or the item, press <kbd>Enter</kbd>, or change something in it to keep it. Each tab keeps its own unsaved changes, and the open tabs are kept per workspace. The Debugger's **Live capture** tab is always there: a saved session (**Session ▸ Open …**, or a capture session in History) opens in a tab beside it and leaves the live capture as it is (**Add to the live capture** copies its exchanges in). The AI quality's **Model comparison** keeps a prompt of its own, apart from the Playground's tabs.
- **Reopen closed tab** (<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>T</kbd>, any tab's right-click menu, **File ▸ Reopen Closed Tab**) opens the tab you closed last, whichever tab bar it was in, when it showed a saved item (a request, a gRPC call, a connection, an MCP server, an API definition, a dataset, a monitor).
- **Where an item lives** is the first line of every item view: *Collection › Folder › Request*, *Monitors › Nightly*, *API definitions › folder › file*, *Datasets*, *Load tests*, *Evaluations*. A folder segment shows that folder in the sidebar; the ⋯ at its end is the item's menu. Switching request tabs makes the sidebar follow (the item's collection and folders open, its row scrolls into view), and every tab's right-click menu has **Reveal in sidebar**.
- A **named item** (an underlined name with its icon) opens on click. Right-click it for **Open**, **Open in new tab**, **Reveal in sidebar** (requests) and **Copy link**.
- A **toast** about an item has the button to open it: **Open run** on a failing monitor, **Open monitor** when it passes again, **Open test file** after a test is saved, **Open collection** after a duplicate, **Open request** after a move, **Open dataset**, **Open variable**, **Open certificate** for a certificate about to expire. A system notification (the app in the background) opens the same item when you click it.

<figure class="aps-screenshot">
  <img src="/images/quick-open.jpg" alt="Quick Open (Ctrl+P) over a request: patient typed, the matching requests, test files and the collection, each with its kind" width="1440" height="900" loading="lazy">
</figure>

## Ask: search in your own words {#ask}

Type a question instead of a name and TestPion searches **History, runs, test results and traces** for it: *failed payment calls last week over 2 s*, *flaky tests in staging*, *traces where a tool timed out*, *the slowest call yesterday*. It opens from the same dialog in every place:

- **Quick Open** (<kbd>Ctrl</kbd>+<kbd>P</kbd>): start with `~` (*~failed payment calls last week*), or type anything and take the last row, **Ask: “…”**.
- **Search** (the box in the top bar): the same **Ask: “…”** row after the hits.
- The sparkle button beside the filters of **History**, **Runs** (the Tests view's Runs tab) and **Traces**: the question stays inside that view's data.

- The model only **translates** the question into a search query; it sees your words, the current time and the field names, never your requests, runs or traces.
- TestPion checks the query (known fields and operators, bounded values) and runs it itself, so the same query always gives the same answer.
- The dialog shows how it was understood before you trust it: the query in plain words (*Looking in History where failed is yes and url contains "payment" and time within the last 7 days and duration over 2 s; newest first, at most 25.*), what the model had to guess (*"last week" taken as the last 7 days*), and the query as **editable filters**: change a field, an operator or a value, remove a filter, add one, pick the sources, the order and the limit, and **Search** runs the edited query again with no model.
- A hit opens like any other item.

- Without a model (or when it fails, a cap refuses the call, or its query is not valid) the box still answers: it searches the words as typed, says why (*No AI model is set up … Searched for the words as typed instead*) and offers **Set up AI**.
- **Search the words only** skips the model on purpose.
- Every call is counted in the [AI usage](/ai-testing/ai-features#cost-estimates-caps-and-usage).

| Field | Means | Operators |
|---|---|---|
| `text` | free text anywhere in the entry | contains, does not contain |
| `time` | when it happened | since / until (an ISO date; a date alone covers the day), within the last `90m`, `24h`, `7d`, `2w` |
| `name` | the request, run, test or trace name | contains, does not contain, is |
| `kind`, `method` | protocol or trace kind; HTTP method (History) | is, is not, is one of |
| `url`, `status`, `size` | URL text; HTTP status; response bytes (History) | contains, does not contain; =, ≠, <, ≤, >, ≥, one of; <, ≤, >, ≥ |
| `failed` | it failed (4xx/5xx or an error; a run or test with failures; a trace with an error) | is yes / no |
| `duration` | milliseconds | over, at least, under, at most |
| `environment`, `file` | the run's environment; the test file (test results) | is, is not, contains |
| `collection` | the collection a request was sent from (History) | is, contains |
| `error`, `assertion` | error text (test results, trace spans); a failed check's name or message (test results) | contains |
| `span`, `spans` | a span's name; the span count (traces) | contains; =, <, ≤, >, ≥ |
| `flaky`, `attempts` | a flaky test; the attempts a result took (test results) | is yes / no; =, <, ≤, >, ≥ |
| `failures` | how many tests of a run failed (runs) | =, <, ≤, >, ≥ |

- All conditions must hold.
- A field that only some sources have limits the search to them.
- The newest 5,000 History entries, 1,000 runs, the results of the newest 100 runs and 2,000 traces are searched (the files of 300 traces for *error* and *span*); a search that stopped at one of these says so.
- It only reads: nothing is written.
- From a terminal and from agents: [`testpion search --ask`](/cli/reference#search) and the MCP tool `search_ask`.

## The Info panel

- The right edge of the window holds **Info** and the **Assistant** in one panel: a tab on the edge that slides over the content on hover or click, or, pinned, docked beside it (the pin and its width are kept).
- **Info** is about the item on screen — a request, a test file, a monitor — and is the same for each: the variables it uses with their values and where each comes from in the active environment (a variable that is set nowhere is marked), the file that holds it and its git state (a click shows the change), the latest runs that included it, and for a request **Copy as cURL**.
- Asking the assistant (<kbd>Ctrl</kbd>+<kbd>J</kbd>, or an AI button such as **Ask AI** or **Explain with AI**) shows it in the same panel; the eye beside every AI button, **What will be sent…**, shows what would be sent first, and generated checks, tests and flows open in a review before anything is added ([AI features](/ai-testing/ai-features)).
- Agents get the same with `item_info`.

<figure class="aps-screenshot">
  <img src="/images/info-panel.jpg" alt="The Info panel beside the Get access token request: the variables it uses with their values from the Development environment, the collection file that holds it, the runs that included it and Copy as cURL" width="1440" height="900" loading="lazy">
</figure>

## When something is gone

An item can be gone by the time you open it: deleted, renamed, moved to another collection, cleared from History, or in another workspace. TestPion says so instead of opening an empty editor, and offers the nearest thing that is still there: the collection a deleted request was in, the **Tests** view for a renamed test file, **History** for a cleared entry.

## History: send it again

- In **History**, select an entry and choose **Open** (or double-click it): it opens in the editor of its kind with what was sent.
- Its right-click menu (and the ⋯ above its details) also has **Open request** (the saved request it was sent from), **Open trace**, **Save as test…** and **Delete…**.
- A GraphQL query comes back with its variables, an MCP tool call with its server, tool and arguments (the **Tools** tab picks the tool once the server is connected), a prompt in the AI Playground with its model and system prompt, an HTTP or gRPC request as it was.

**Capture sessions** are in History too (the **Kind** filter ▸ **Capture sessions**): each **Save to collection…**, **Create flow…** and **Save session…** in the HTTP Debugger adds one, saying what was captured (how many exchanges, through the proxy or the reverse proxy, the hosts, from when to when) and what it became. **Open** opens that: the collection, the flow in the designer, or the saved session in the Debugger. From a terminal: `testpion history list --kind capture --json` (each row has `capture.ref`); agents: `history_list` with `kind: capture`.


## Console, Traces and History

- They name each other.
- A Console line (expand it) links to the saved request it was sent from, its History entry, its trace and, for a run's request, the run at that result; **Open as request** opens what was sent in its editor.
- A trace's header names its request and History entry (or its run).
- History's menu opens the request and the trace.
- The Console's down arrow saves its lines (as text or JSON Lines), always with secrets masked.

## The Git view

Each change in **Git** is listed by what it means (*Payments ▸ Create invoice: URL and 2 headers*), and the name opens it: a request in its own editor, a folder or collection's settings, an environment, a saved gRPC call or connection, a test file or the flow step that changed.

## Links to an item

**Copy link** gives a `testpion://open?…` link. Opening it (from a chat, a ticket, a report) brings TestPion forward on that item; the installer registers the link type. A link only opens an item: it never starts the command line, the MCP server or any other mode of the program, whatever else arrives with it. From a terminal:

```bash
testpion open run:run-8f2c1a            # the run's results
testpion open "request:payments:create-invoice" -w .
testpion open 'testpion://open?kind=test&path=smoke/login.yaml'
testpion open run:run-8f2c1a --json     # {ref, url, resolution}: checked, not opened
```

The short form is `kind:id` with the kind's ids in order. `testpion open` looks the item up in the workspace first and says when it is gone (exit code 2).

## For AI agents: `ref`

Results that name an item carry a `ref`, the same object everywhere: MCP tool results (`run_tests`, `recent_failures`, `what_needs_attention`, `git_status`, `debugger_exchanges`), search hits, `git diff` changes and CLI `--json` output (`testpion history list --json`). It is `{ "kind": …, …ids }`:

| kind | ids | opens |
|---|---|---|
| `request` | `collectionId`, `requestId`, `protocol?` (http, soap, graphql) | the request's editor |
| `collection`, `folder`, `mock` | `collectionId` (+ `folderId`) | the collection's page (its mock server) |
| `saved` | `library` (grpc, websocket, ai-prompts, load-tests, evaluations), `itemId` | a saved gRPC call, connection, prompt, load test or evaluation |
| `monitor` | `monitorId` | the monitor |
| `environment`, `variable` | `environmentId`, `key` | the environment |
| `test`, `flow` | `path` (inside tests/), `step?` | the test file, the flow designer |
| `run`, `test-case` | `runId` / `testId` | the run's results, Tests |
| `history`, `trace`, `exchange` | `historyId` / `traceId` / `exchangeId` | History, Traces, the HTTP Debugger |
| `mcp-server`, `provider` | `serverId` / `providerId` | MCP, AI Quality ▸ Models and Keys |
| `spec`, `dataset` | `path` (specs/…) / `name` (inside datasets/) | the API definition, the dataset |
| `certificate`, `git-file`, `doc` | `host` / `path` / `url` | Settings ▸ Certificates, Git, a documentation page |
| `capture` | `name` | a Debugger capture session saved as `debugger/<name>.har`, opened in the Debugger |

The `resolve_ref` MCP tool says whether a ref still exists, its name, and the `testpion://` link that opens it in the app; when it is gone, why and what to open instead (`next`).

## Save what you see {#save-what-you-see}

- Every response and result keeps its **down arrow** in the same place: the right end of its bar, after the view's own tools, with **Copy** before it and **▾** (the other formats) after it.
- That holds for a response's tabs, gRPC, GraphQL, message logs, MCP tool results, run results, timelines, grids, load results, the evaluation matrix, and the bottom panel's Console, Logs, Terminal and Problems. <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>S</kbd> saves the one nearest to where you last clicked; the palette's **Download Output…** and **File ▸ Download Output…** open its formats.
- A **Redacted** mark beside it means secrets are masked in the file.
- See [Save and export results](/getting-started/save-and-export-results).

## Menus and shortcuts {#menus}

- Every row of every tree and list — a collection, a folder, a request, a gRPC call, an MCP server, an API definition, a dataset, a saved prompt, a load test, an evaluation, a monitor, a test file, a run, a History entry, a trace, an environment — has one menu, built the same way everywhere.
- Its right-click menu is its ⋯ menu, and the keyboard opens it too: <kbd>Shift</kbd>+<kbd>F10</kbd> or the menu key on the focused row.
- Section headers (API definitions, Datasets, Tests, the lists of the other views) and folders have one as well, and a right-click on the blank part of a list opens the menu of the section it belongs to.

Every list keeps its items in folders: items that have none are in **General** (a folder every list has; it cannot be renamed or deleted, and an item in it has no folder in its file).

The items come in groups, always in this order, with a line between groups:

1. **create** — New … (what the container holds), New folder, Import…
2. **open** — Open, Open in new tab, Reveal in sidebar, Reveal file, Preview …
3. **tree** — Expand all, Collapse all: everything inside that collection, folder or section (on every container, before Run)
4. **run** — Run, Run collection, Run folder, Connect, Lint …
5. **share** — Copy link, Copy as ▸ (cURL, PowerShell, fetch …), Copy path, Export ▸
6. **tools** — Monitor on a schedule…, Run in CI…, Create test file…, Generate integration flow with AI…, Settings…
7. **git** — Git ▸ History in git…, Stage changes, Discard changes… (when the workspace is in git)
8. **edit** — Rename, Duplicate, Move to…, Add to / Remove from favorites
9. **danger** — Delete… (always last; where what is deleted can be brought back it goes at once, with **Undo**, and a folder of more than 200 test files still asks first)

- An item a kind doesn't have is not shown; one that applies but can't run right now is shown greyed out, and its tooltip says why.
- The keys run the same items: <kbd>F2</kbd> Rename, <kbd>Delete</kbd> Delete…, <kbd>*</kbd> Expand all, <kbd>Enter</kbd> Open; typing a name's first letters jumps to the next row that starts with them.
- Which folders and sections are open is kept per workspace, across restarts.

The menus of every kind, as the app builds them ("New …" stands for the kind's own new items; an item shows only where the row can do it):

<!-- node-menus:start (generated by tests/unit/menus-doc.test.ts) -->

| Node | create | open | tree | run | share | tools | git | edit | danger |
|---|---|---|---|---|---|---|---|---|---|
| Collection | New …, New folder…, Import here… |  | Expand all <kbd>*</kbd>, Collapse all | Run collection | Copy link, Export ▸ | Monitor on a schedule…, Run in CI…, Create test file from collection…, AI ▸, Settings, runner & docs, Convert scripts to tp.* | Git | Rename <kbd>F2</kbd>, Duplicate | Delete… <kbd>Del</kbd> |
| Folder of a collection | New …, New folder…, Import here… |  | Expand all <kbd>*</kbd>, Collapse all | Run folder | Copy link, Export… | Monitor on a schedule…, Run in CI…, Create test file from folder…, AI ▸, Edit folder (scripts, variables, auth) | Git | Rename <kbd>F2</kbd>, Duplicate, Move to… | Delete… <kbd>Del</kbd> |
| Request (HTTP, SOAP, GraphQL) |  | Open <kbd>Enter</kbd>, Open in new tab |  |  | Copy link, Copy as ▸, Export… | Monitor on a schedule…, Save as test…, Uses and used by…, AI ▸ | Git | Rename <kbd>F2</kbd>, Duplicate, Move to…, Add to favorites | Delete… <kbd>Del</kbd> |
| Folder of gRPC calls or connections |  |  | Expand all <kbd>*</kbd>, Collapse all |  | Export… |  |  | Rename folder <kbd>F2</kbd> | Delete folder… <kbd>Del</kbd> |
| Saved gRPC call |  | Open <kbd>Enter</kbd>, Open in new tab |  |  | Copy link, Copy as grpcurl, Export… | Save as test…, Uses and used by…, Ask AI about this… | Git | Rename <kbd>F2</kbd>, Duplicate, Move to collection ▸ | Delete… <kbd>Del</kbd> |
| Saved WebSocket / MQTT / Kafka connection |  | Open <kbd>Enter</kbd>, Open in new tab |  |  | Copy link, Copy URL, Export… | Save as test…, Uses and used by…, Ask AI about this… | Git | Rename <kbd>F2</kbd>, Duplicate, Move to collection ▸ | Delete… <kbd>Del</kbd> |
| Favorites section |  |  | Expand all <kbd>*</kbd>, Collapse all |  |  |  |  |  |  |
| MCP server |  | Open <kbd>Enter</kbd>, Open in new tab |  | Connect, Disconnect | Copy link, Copy MCP config, Export… | Uses and used by…, Ask AI about this…, Settings… | Git | Rename <kbd>F2</kbd>, Duplicate, Move to collection ▸ | Delete… <kbd>Del</kbd> |
| API definitions section | New …, New folder…, Import… | Open API definitions, Recently deleted… | Expand all <kbd>*</kbd>, Collapse all |  | Export… |  |  |  |  |
| Folder of API definitions | New … |  | Expand all <kbd>*</kbd>, Collapse all |  | Export… |  |  | Rename folder <kbd>F2</kbd> | Delete folder… <kbd>Del</kbd> |
| API definition |  | Open <kbd>Enter</kbd>, Reveal file |  | Lint, API coverage, Compare versions | Copy link, Copy path, Export… | Uses and used by…, AI ▸, Generate tests…, Generate integration flows… | Git | Rename <kbd>F2</kbd>, Duplicate, Move to folder ▸ | Delete… <kbd>Del</kbd> |
| Datasets section | New …, New folder…, Import…, Generate test data… | Recently deleted… | Expand all <kbd>*</kbd>, Collapse all |  | Export… |  |  |  |  |
| Folder of datasets | New … |  | Expand all <kbd>*</kbd>, Collapse all |  | Export… |  |  | Rename folder <kbd>F2</kbd> | Delete folder… <kbd>Del</kbd> |
| Dataset |  | Open <kbd>Enter</kbd>, Reveal file, Preview |  | Run a collection with it | Copy link, Copy path, Export… | Uses and used by…, Ask AI about this…, Use in a test | Git | Rename <kbd>F2</kbd>, Duplicate, Move to folder ▸ | Delete… <kbd>Del</kbd> |
| The sidebar’s blank area | New …, Import… | Recently deleted… | Expand all <kbd>*</kbd>, Collapse all |  | Export… | Run in CI… |  |  |  |
| Saved prompt (AI Lab) |  | Open <kbd>Enter</kbd>, Open in new tab |  |  | Copy link, Export… | Save as test…, Uses and used by…, Ask AI about this… | Git | Rename <kbd>F2</kbd>, Duplicate, Move to folder ▸ | Delete… <kbd>Del</kbd> |
| Saved load test |  | Open <kbd>Enter</kbd>, Open in new tab |  | Run | Copy link, Export… | Run in CI…, Uses and used by…, Ask AI about this… | Git | Rename <kbd>F2</kbd>, Duplicate, Move to folder ▸ | Delete… <kbd>Del</kbd> |
| Saved evaluation |  | Open <kbd>Enter</kbd>, Open in new tab |  | Run | Copy link, Export… | Monitor on a schedule…, Run in CI…, Uses and used by…, Ask AI about this… | Git | Rename <kbd>F2</kbd>, Duplicate, Move to folder ▸ | Delete… <kbd>Del</kbd> |
| Monitor |  | Open <kbd>Enter</kbd>, Open in new tab, Edit |  | Run now, Pause, Resume | Copy link, Export… | Uses and used by…, Ask AI about this… | Git | Rename <kbd>F2</kbd>, Duplicate, Move to folder ▸ | Delete… <kbd>Del</kbd> |
| Folder of a list (monitors, prompts, load tests, evaluations) | New … |  | Expand all <kbd>*</kbd>, Collapse all |  | Export… |  |  | Rename folder <kbd>F2</kbd> | Delete folder… <kbd>Del</kbd> |
| Tests section (and its blank area) | New …, Import… | Recently deleted… | Expand all <kbd>*</kbd>, Collapse all |  | Export… | Run in CI… |  |  |  |
| Folder of test files | New … |  | Expand all <kbd>*</kbd>, Collapse all | Run folder | Export… | Run in CI… |  | Rename folder <kbd>F2</kbd> | Delete folder… <kbd>Del</kbd> |
| Test file |  | Open <kbd>Enter</kbd>, Reveal file |  | Run, Run with data…, Run in several environments… | Copy link, Copy path, Copy CLI command, Export as Arazzo…, Export… | Monitor on a schedule…, Run in CI…, Ask AI about this…, Expose as MCP tool… | Git | Rename <kbd>F2</kbd>, Duplicate, Move to… | Delete… <kbd>Del</kbd> |
| Run |  | Open <kbd>Enter</kbd> |  | Rerun failed | Copy link, Copy CLI command, Copy run id, Export report…, Repro bundle… | Run in CI…, AI ▸, Create issue… |  |  | Delete… <kbd>Del</kbd> |
| History entry |  | Open <kbd>Enter</kbd>, Open request, Open trace |  |  | Copy link | Save as test…, Ask AI about this… |  |  | Delete… <kbd>Del</kbd> |
| Trace |  | Open <kbd>Enter</kbd>, Open run |  |  | Copy link | Ask AI about this… |  |  |  |
| Environment |  | Open <kbd>Enter</kbd> |  | Make active | Copy link, Export… | Uses and used by…, Ask AI about this… | Git | Rename <kbd>F2</kbd>, Duplicate, Move up <kbd>Alt+↑</kbd>, Move down <kbd>Alt+↓</kbd> | Delete… <kbd>Del</kbd> |
| AI provider |  | Open <kbd>Enter</kbd> |  |  | Copy link, Export… | Uses and used by…, Ask AI about this…, Settings… | Git | Duplicate | Delete… <kbd>Del</kbd> |

<!-- node-menus:end -->

For AI agents and scripts, `testpion kinds --json` and the MCP tool `list_kinds` say what every kind of item offers, and why an action never applies to one.

<kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>1</kbd>…<kbd>9</kbd> follow the views shown on the rail, in its order: by default 1 Home, 2 Collections, 3 Tests, 4 Environments, 5 History (the rail's tooltips show each; rearrange the rail and the numbers follow). **?** lists every shortcut in the app; [Keyboard shortcuts](/getting-started/keyboard-shortcuts) has them all on one page.

## Deleting and Undo {#deleting-and-undo}

- Deleting something you can get back happens at once, without a question: the message at the bottom right says what went, with **Undo** for 8 seconds (<kbd>Ctrl</kbd>+<kbd>Z</kbd> outside a text field does the same).
- This covers requests and folders in a collection, collections, environments (with their secret values), datasets, gRPC calls and connections, saved prompts, load tests and evaluations, monitors, MCP servers, examples and the folders of every list (their items move to the top level).
- The item comes back with its id, in its place.
- Collections, environments, datasets and MCP servers also stay in the workspace's trash for 30 days, with API definitions an import replaced: **Recently deleted** (the icon beside the Collections sidebar's Filter box, and the Environments list's ⋯ menu), `testpion trash list` / `trash restore` for all of them ([Recently deleted](/getting-started/workspaces#recently-deleted)).

<figure class="aps-screenshot">
  <img src="/images/undo-toast.jpg" alt="A request deleted from the Collections explorer: the message Deleted the request Log out (expires the cookie) with its Undo button, at the bottom right" width="1440" height="900" loading="lazy">
</figure>

Deletes that can't be taken back still ask first: **Delete for good** in Recently deleted, git branches, cookies, clearing the history and deleting old runs. Test files, script packages and the HTTP Debugger's rules also still ask.

## The window

- **The rail** on the left: by default Home, Collections (the request editors — REST, GraphQL, gRPC, WebSocket, MCP — open from its explorer and its **New** menu), Tests, AI quality, Environments and History; **More…** lists the other views (Debugger, Monitors, Load, Traces, Git). See [Choose what the rail shows](#choose-what-the-rail-shows).
- **Hide secrets** in the status bar covers secret values, tokens and cookies in the whole window, for a shared screen; a click on one shows it for ten seconds ([what is covered](/security/privacy#hide-secrets)).
- **Density**: **Settings ▸ Appearance ▸ Density** ▸ **Compact** fits more on screen (smaller spacing, fields, row heights and small text everywhere, light and dark); **Comfortable** is the default. It is this computer's (`settings.json` `density`) and applies from the first paint; <kbd>Ctrl</kbd>+<kbd>K</kbd> ▸ **Density: Switch Compact / Comfortable** toggles it (see the picture below).
- **The bottom panel**: **Console**, **Logs**, **Terminal** (a shell in the workspace folder, see [Terminal](/getting-started/terminal)) and **Problems**.
- **The status bar**: the environment and what runs now on the left; how secrets are kept (its tooltip names the store), the Problems count, **Terminal**, **Tools**, **Console** and **Logs** on the right.
- **Settings**: its sections are listed at the side, in groups (General, Requests, AI, Team and security); **Search settings** finds one by name.
- **The right edge**: **Info** and the **Assistant** (see [The Info panel](#the-info-panel)).
- **Help**: the **?** at the right end of the top bar opens the docs page of the view on screen; a page header (a monitor, a load test, the Git view, the HTTP Debugger) and a dialog with a page of their own have the same **?** beside their actions or their Close.
- **Dialogs** open with the cursor in their first field (never on Close). <kbd>Enter</kbd> in a single-line field is the dialog's main button (<kbd>Ctrl</kbd>+<kbd>Enter</kbd> in a multi-line one); it does nothing while that button is disabled, and a disabled button's tooltip says why (so does a greyed menu item).
- **A production frame**: while an environment marked as production is active, a thin frame in its colour runs around the window, and every send or run that changes data asks first (see [Production](/api-testing/environments#production)).

The rail, the density and your [keys](/getting-started/keyboard-shortcuts#change-the-keys) are this computer's preferences, kept in the app's `settings.json` (`rail`, `density`, `keybindings`). A value there of the wrong shape (a hand edit, a file from another version) never stops the app: it starts with the default for that one.

<figure class="aps-screenshot">
  <img src="/images/density-compact.jpg" alt="The request editor in compact density: List patients with its response as a JSON tree, smaller spacing, fields and rows than the comfortable default" width="1440" height="900" loading="lazy">
</figure>

## Settings {#settings}

**Settings** (<kbd>Ctrl</kbd>+<kbd>,</kbd>, the gear in the top bar) has a tab per subject: Appearance, Keyboard, Requests, Git, Proxy, Certificates, Privacy & security, Model pricing, Load testing, Storage, AI assistant, AI agents (MCP) and About. **Save settings** (<kbd>Ctrl</kbd>+<kbd>S</kbd>) writes what you changed on any tab and is enabled only once something changed; leaving the view with unsaved changes asks first, like closing an edited request tab. Keyboard, Storage and AI agents save on their own. Every number field says its default and what it does: the default timeout (30000 ms unless changed; 0 waits forever) and the maximum virtual users of a load test (200 unless changed; a guard against a typo overloading this computer or the API).

- Under each tab's name one line says what it applies to (**all workspaces on this computer**, or this workspace).
- The **Search settings** box at the top finds a setting by its name or a word people use for it (*timeout*, *dark*, *corporate*, *key*): a click goes to its tab.
- **About** has **Export settings** (a JSON file of the settings of your choice, the same one `testpion settings get --json` prints, with no secret, no variables and no price table), **Import settings…** (every value is checked as `testpion settings set` checks it, and a setting this version does not know is skipped and named) and **Reset settings…** (every setting back to its default; workspaces and secrets are not touched).
- A request that changes data (POST, PUT, PATCH, DELETE) and still has a variable with no value (a name in double braces) asks once before it is sent, with the names; **Settings ▸ Requests** turns that question off.

## Choose what the rail shows {#choose-what-the-rail-shows}

The rail shows seven views; **More…** under them lists the rest. Every view stays one step away: **More…**, <kbd>Ctrl</kbd>+<kbd>K</kbd> (**Go to …**), <kbd>Ctrl</kbd>+<kbd>P</kbd>, links and the status bar.

- **Right-click a rail item** for **Hide from the rail**, **Move up** / **Move down**, **Show on the rail ▸** (a view from More…), **Show every view** and **Reset the rail**.
- A view opened from **More…** shows on the rail while it is open, under a line; right-click it and pick **Keep on the rail** to keep it there.
- A count (the Git view's commits to pull) shows on **More…** while its view is hidden there.
- <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>1</kbd>…<kbd>9</kbd>, the tooltips, the [shortcuts list](/getting-started/keyboard-shortcuts) and the command palette's hints count the shown views, in the rail's order.
- The choice is this computer's: it is saved in the app's `settings.json` as `rail: { order, shown }` (view ids such as `home`, `collections`, `tests`, `debugger`), not in the workspace. <kbd>Ctrl</kbd>+<kbd>K</kbd> ▸ **Rail: Show every view** / **Rail: Reset to the default views** do the same as the menu.

<figure class="aps-screenshot">
  <img src="/images/rail-more.jpg" alt="The rail with Home, Collections, Tests, AI quality, Environments and History, and its More… menu open: Debugger, Monitors, Load, Traces and Git, then Show on the rail, Show every view and Reset the rail" width="1440" height="900" loading="lazy">
</figure>

## From a result to its source, and again

- A run's results name where they came from: the test file at the step, or (a collection run, a monitor) the saved request.
- A monitor's **Requests** chart and the Collection runner's request list open the request on a click.
- **Rerun last run** (<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>R</kbd>, or the command palette) runs the latest run again as it ran — the same files or collection, the same environment — and opens it.
- For AI agents, every `run_tests` result has a `ref` (`{ kind: "test", path, step }`), and `run_tests` with `paths: [ref.path]` and `step: ref.step` runs that one result again.

- A run's ⋯ also has **Run in CI…** (the pipeline dialog preselected with the run's files or collection and environment) and **Copy CLI command**; the palette has both for the last run.
- See [CI/CD](/test-runner/ci-cd).
- A failed run's ⋯ (and its right-click in **Runs**) has **Explain and fix failures with AI…**: the failures grouped by cause, each explained with evidence and a verified fix, then **Rerun the affected tests** ([Explain and fix failures](/ai-testing/ai-features#explain-and-fix-failures-triage)).
- A collection run from the terminal (`testpion run-collection` on a collection of the workspace) is recorded with what it ran, so these work on it too.

## Problems

- Everything that is failing in the workspace is one list, **Problems**: environment and collection files that can't be read (first), failing monitors, the latest run (failures and errors told apart: an error is a network, TLS, timeout or script problem; a failure a check that did not hold), requests whose latest response failed, certificates about to expire, tokens in variables about to expire, endpoints going away (a `Deprecation` or `Sunset` header, or an operation the API definition marks deprecated), secrets with no value on this computer, and flaky tests.
- The status bar counts them (red when something fails); a click opens the **Problems** tab of the bottom panel, grouped, each row with its time and a button to open it; its ⋯ (or right-click) also has **Run again** for a failed run, **Explain and fix failures with AI…** for a failed run or a failing monitor's run, **Why is this flaky?** for a flaky test, and **Ask AI** ([AI features](/ai-testing/ai-features#explain-and-fix-failures-triage)). <kbd>F8</kbd> opens the next problem and <kbd>Shift</kbd>+<kbd>F8</kbd> the previous one.
- Home's **Needs attention** is the same list.
- A problem you have read and cannot fix now: its ⋯ has **Snooze for 1 hour**, **Snooze until tomorrow 09:00** and **Snooze until it changes**. It leaves the list, the count and Home; it comes back by itself when the time passes or when its words change (a worse failure, a new count), and **Bring it back** returns it at once. Snoozes are yours and stay on this computer (`.local`): a teammate still sees the problem. The panel says *2 snoozed problems · Show*; `testpion problems --all` includes them.
- The status bar is the tool hub: the Problems count, **Terminal** beside Console and Logs, the environment (a click switches it) and **Tools** — Cookies…, Find & replace in a collection…, Capture traffic for one API… (the HTTP Debugger's capture mode) and Certificates.
- From a terminal: `testpion problems [--json]` (also `testpion attention`); agents: `what_needs_attention`.

<figure class="aps-screenshot">
  <img src="/images/problems.jpg" alt="The Problems tab of the bottom panel: one failure, the latest run of an evaluation with 3 failed cases, and the status bar count" width="1440" height="900" loading="lazy">
</figure>

## The environment, the same way everywhere

- The environment picker is one control: the top bar's pill, the status bar's segment (a click opens the same menu) and the environment field of the Collection runner, a monitor and Load (each starts on the active environment).
- Production is marked in red everywhere, and an environment whose file can't be read is listed, disabled, with why. <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>E</kbd> opens Quick Open on environments and variables.
- Every run shows the environment it ran against as a badge (its colour dot and name, **PRODUCTION** in red): the Collection runner's results, a monitor, Load and Evaluations.
- For AI agents and scripts, `run_tests`, `run_collection`, `run_monitor`, `load_test` and `run_evaluation` report `environment` (`null` when none was used), as do `testpion monitor run --json` and `testpion load --json`.