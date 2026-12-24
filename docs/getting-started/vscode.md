---
title: "VS Code"
description: "Run and check TestPion tests in VS Code: Test Explorer, problems while you type, environments."
---

# TestPion in VS Code

::: tip In short
The extension shows your test files in the Test Explorer, runs them, and marks mistakes while you type. It uses the `testpion` command line, so a run in the editor, in the app and in CI gives the same result.
:::

## Install

1. Install the command line: `npm install -g testpion` ([other ways](/installation/cli)).
2. Download `TestPion-<version>-vscode.vsix` from the [releases page](https://github.com/nasimuddin-dev/testpion/releases).
3. In VS Code open **Extensions ▸ ⋯ ▸ Install from VSIX…** and choose the file, or run `code --install-extension TestPion-<version>-vscode.vsix`.

Open a folder that holds a TestPion workspace (a `workspace.json`). A repository may hold several.

## Run tests

- The **Testing** view lists each workspace, its test files and their tests. Run one, a file, or everything. The same run buttons are in the margin of the file.
- A failed check shows the expected and the received value at the test.
- A **flow** (tests with `dependsOn`) runs as a whole, also when you start one of its steps: the steps need each other's values.
- A test with a `dataset` is one line; its rows that fail are listed in it.
- **TestPion: Open the report of the last run** opens the HTML report. Results are in `.local/vscode` of the workspace, which git ignores.

## Choose the environment

The status bar shows the environment tests run in. Click it to choose another; each workspace remembers its own. Production environments are protected as on the command line.

Secret values come from the [vault, the team's secrets](/security/secrets) or `TESTPION_SECRET_*` variables. The extension stores none.

## Problems while you type

A test file is checked as you type, as `testpion lint tests` does it: a type that does not exist, a misspelled key, a `dependsOn` nobody defines.

## Settings

| Setting | What it does |
|---|---|
| `testpion.path` | The command line: a program, or its `testpion.js`. Empty: the one on the PATH. A workspace cannot set it |
| `testpion.docs` | Markdown pages whose `http` blocks are tests too, for example `docs/**/*.md` ([runnable documentation](/test-runner/runnable-docs)) |
| `testpion.lintOnType` | Off: a file is checked only when it is opened or saved |

Tests send requests and can start programs, so the extension works in [trusted folders](https://code.visualstudio.com/docs/editor/workspace-trust) only.

## Other editors

`testpion test --list --json` lists every test with its file and line, `testpion test … --jsonl` prints each result as it comes, and `testpion lint tests <file> --stdin --json` checks text that is not saved. The extension uses nothing else.
