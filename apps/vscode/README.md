# TestPion for VS Code

Run and check [TestPion](https://nasimuddin-dev.github.io/testpion/) tests where you write them.

- **Test Explorer.** The test files of every TestPion workspace in the folder, with a run button beside each test. A failed check shows what was expected and what came, at the test.
- **Problems while you type.** A check type that does not exist, a misspelled key, a `dependsOn` nobody defines.
- **Environment.** The status bar shows the environment tests run in; click it to choose another.
- **Runnable documentation.** Set `testpion.docs` to a pattern such as `docs/**/*.md`, and the `http` blocks of those pages are tests too.

## You need

The `testpion` command line (Node.js 22.13 or newer):

```bash
npm install -g testpion
```

When it is not on the PATH, set `testpion.path`.

## Good to know

- Tests send requests and can start programs, so the extension works in trusted folders only.
- A flow (tests that wait for each other) runs as a whole, also when you start one step of it.
- Secret values come from `testpion secrets`, as for every run on the command line. The extension stores none.
- Results are kept in `.local/vscode` of the workspace, which git ignores. *TestPion: Open the report of the last run* shows them as a page.
