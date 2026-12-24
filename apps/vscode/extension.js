// TestPion in VS Code: the tests of a workspace in the Test Explorer, their problems in the editor, an environment in the status bar.
// Everything is done by the testpion command line (lib/cli.js); this file only shows it.
'use strict';
const vscode = require('vscode');
const { existsSync, mkdirSync } = require('node:fs');
const { dirname, join, relative, sep } = require('node:path');
const { failuresOf, findCli, reasonOf, runArgs, runCli, samePath, testOfResult } = require('./lib/cli.js');

const TEST_FILE = /[\\/]tests[\\/].+\.(ya?ml|json)$/i;
const SUITE = /\.suite\.(ya?ml|json)$/i;
const config = (scope) => vscode.workspace.getConfiguration('testpion', scope);

function activate(context) {
  const log = vscode.window.createOutputChannel('TestPion', { log: true });
  const problems = vscode.languages.createDiagnosticCollection('testpion');
  const tests = vscode.tests.createTestController('testpion', 'TestPion');
  const status = vscode.window.createStatusBarItem('testpion.environment', vscode.StatusBarAlignment.Left, 10);
  status.name = 'TestPion environment';
  status.command = 'testpion.selectEnvironment';
  context.subscriptions.push(log, problems, tests, status);

  /** The TestPion workspaces of this window: root folder → { files: as `test --list` gives them, controller item }. */
  const roots = new Map();
  /** Items of the Test Explorer → what they stand for. */
  const about = new WeakMap();
  let lastReport;
  let told = false;

  const cli = () => {
    const found = findCli(config().get('path')?.trim());
    if (!found && !told) {
      told = true;
      void vscode.window
        .showWarningMessage('TestPion: the testpion command line was not found. Install it with "npm install -g testpion", or set its path.', 'Open settings')
        .then((a) => a && vscode.commands.executeCommand('workbench.action.openSettings', 'testpion.path'));
    }
    if (found) told = false;
    return found;
  };
  const ask = async (args, cwd, more = {}) => {
    const c = cli();
    if (!c) return undefined;
    try {
      return await runCli(c, args, { cwd, log: (m) => log.info(m), ...more });
    } catch (e) {
      log.error(`testpion could not be started: ${e.message}`);
      return undefined;
    }
  };

  const rootOf = (file) => [...roots.keys()].filter((r) => !relative(r, file).startsWith('..')).sort((a, b) => b.length - a.length)[0];
  const environmentOf = (root) => context.workspaceState.get(`environment:${root}`);

  // ---- the tests -------------------------------------------------------------------------------------------------

  function show(root) {
    const r = roots.get(root);
    r.item.children.replace(
      r.files.map((f) => {
        const uri = vscode.Uri.file(f.file);
        const base = f.file.startsWith(join(root, 'tests') + sep) ? join(root, 'tests') : root;
        const item = tests.createTestItem(f.file, relative(base, f.file).split(sep).join('/'), uri);
        about.set(item, { root, file: f });
        item.error = f.error;
        item.children.replace(
          f.tests.map((t) => {
            const child = tests.createTestItem(`${f.file}::${t.id}`, t.name, uri);
            child.range = new vscode.Range(t.line - 1, 0, t.endLine - 1, 0);
            child.description = t.type;
            child.tags = (t.tags ?? []).map((x) => new vscode.TestTag(x));
            about.set(child, { root, file: f, test: t });
            return child;
          }),
        );
        return item;
      }),
    );
    void vscode.commands.executeCommand(
      'setContext',
      'testpion.testFiles',
      [...roots.values()].flatMap((x) => x.files.map((f) => vscode.Uri.file(f.file).fsPath)),
    );
  }

  /** Read the tests of a workspace. */
  async function read(root) {
    const r = roots.get(root);
    if (!r) return;
    const docs = config(vscode.Uri.file(root)).get('docs')?.trim();
    const paths = [...(existsSync(join(root, 'tests')) ? ['tests'] : []), ...(docs ? [docs] : [])];
    const turn = (r.turn = (r.turn ?? 0) + 1);
    const answer = paths.length ? await ask(['test', '--list', '--json', ...paths], root) : { envelope: { data: { files: [] } } };
    if (!answer || roots.get(root) !== r || r.turn !== turn) return; // a later reading answers
    const files = answer.envelope?.data?.files;
    if (!files) return void log.warn(`The tests of ${root} could not be read: ${reasonOf(answer)}`);
    r.files = files;
    show(root);
  }

  async function findRoots() {
    const found = await vscode.workspace.findFiles('**/workspace.json', '**/{node_modules,.git,.local}/**', 50);
    const now = new Set(found.map((u) => dirname(u.fsPath)).filter((d) => ['tests', 'collections', 'environments'].some((x) => existsSync(join(d, x)))));
    for (const r of [...roots.keys()])
      if (!now.has(r)) {
        roots.delete(r);
        tests.items.delete(r);
      }
    for (const r of now)
      if (!roots.has(r)) {
        const item = tests.createTestItem(r, vscode.workspace.asRelativePath(r) === r ? r.split(sep).pop() : vscode.workspace.asRelativePath(r), vscode.Uri.file(r));
        about.set(item, { root: r });
        roots.set(r, { files: [], item });
        tests.items.add(item);
      }
    await Promise.all([...roots.keys()].map((r) => read(r)));
    showEnvironment();
  }

  // ---- a run ------------------------------------------------------------------------------------------------------

  /** What to run: per file, the tests asked for (undefined: all). */
  function chosen(request) {
    const plan = new Map(); // file → { root, file, item, tests: Set | undefined }
    const skip = new Set(request.exclude ?? []);
    const add = (item, fileItem) => {
      const a = about.get(item);
      if (!a || skip.has(item)) return;
      if (!a.file) return item.children.forEach((c) => add(c, c));
      const at = fileItem ?? item;
      const p = plan.get(a.file.file) ?? { ...a, item: at, tests: new Set() };
      plan.set(a.file.file, p);
      if (a.test) p.tests.add(a.test);
      else item.children.forEach((c) => !skip.has(c) && p.tests.add(about.get(c).test));
    };
    if (request.include) for (const i of request.include) add(i, about.get(i)?.test ? i.parent : undefined);
    else tests.items.forEach((i) => add(i));
    return [...plan.values()].filter((p) => p.tests.size);
  }

  async function run(request, token) {
    const plan = chosen(request);
    const job = tests.createTestRun(request);
    const stop = new AbortController();
    token.onCancellationRequested(() => stop.abort());
    const itemOf = (p, t) => p.item.children.get(`${p.file.file}::${t.id}`);
    try {
      for (const p of plan) {
        const asked = p.file.flow ? p.file.tests : p.file.tests.filter((t) => p.tests.has(t));
        const rows = new Map(); // a dataset's test: how its rows ended
        for (const t of asked) itemOf(p, t) && (stop.signal.aborted ? job.skipped(itemOf(p, t)) : job.started(itemOf(p, t)));
        if (stop.signal.aborted) continue;
        const reached = new Set();
        const out = join(p.root, '.local', 'vscode');
        mkdirSync(out, { recursive: true });
        const answer = await ask([...runArgs(p.file, asked, environmentOf(p.root)), '-w', p.root, '-o', out, '-r', 'json', 'html'], p.root, {
          signal: stop.signal,
          onEvent: (e) => {
            if (e.type !== 'result') return;
            const t = testOfResult([p.file], e.data);
            const item = t && itemOf(p, t);
            if (!item) return;
            reached.add(t);
            const mark = { passed: 'v', skipped: '-' }[e.data.status] ?? 'x';
            job.appendOutput(`${mark} ${e.data.name} (${Math.round(e.data.latencyMs ?? e.data.durationMs ?? 0)} ms)\r\n`, undefined, item);
            const messages = ['passed', 'skipped'].includes(e.data.status)
              ? []
              : failuresOf(e.data).map((f) => {
                  const text = `${t.dataset ? `${e.data.name}\n` : ''}${f.message}`;
                  const m =
                    f.expected !== undefined && f.actual !== undefined
                      ? vscode.TestMessage.diff(
                          text,
                          String(typeof f.expected === 'string' ? f.expected : JSON.stringify(f.expected, null, 2)),
                          String(typeof f.actual === 'string' ? f.actual : JSON.stringify(f.actual, null, 2)),
                        )
                      : new vscode.TestMessage(text);
                  m.location = new vscode.Location(item.uri, item.range);
                  return m;
                });
            for (const m of messages) job.appendOutput(`  ${m.message.replace(/\n/g, '\r\n  ')}\r\n`, m.location, item);
            const row = rows.get(t) ?? { messages: [], ms: 0, ran: false };
            row.messages.push(...messages);
            row.ms += e.data.durationMs ?? 0;
            row.ran ||= e.data.status !== 'skipped';
            row.reason ??= e.data.metadata?.reason;
            rows.set(t, row);
            if (!t.dataset) finish(t);
          },
        });
        function finish(t) {
          const item = itemOf(p, t);
          const row = rows.get(t);
          if (!item || !row) return;
          if (row.messages.length) job.failed(item, row.messages, row.ms);
          else if (row.ran) job.passed(item, row.ms);
          else {
            job.skipped(item);
            if (row.reason) job.appendOutput(`  skipped: ${row.reason}\r\n`, undefined, item);
          }
        }
        for (const t of asked) {
          const item = itemOf(p, t);
          if (!item) continue;
          if (t.dataset && rows.has(t)) finish(t);
          else if (!reached.has(t))
            stop.signal.aborted ? job.skipped(item) : job.errored(item, new vscode.TestMessage(answer ? reasonOf(answer) : 'testpion could not be started: see "TestPion: Show the log"'));
        }
        const html = answer?.envelope?.data?.reports?.html;
        if (html) lastReport = html;
      }
    } finally {
      job.end();
    }
  }
  tests.createRunProfile('Run', vscode.TestRunProfileKind.Run, run, true);
  tests.refreshHandler = findRoots;

  // ---- problems ---------------------------------------------------------------------------------------------------

  const checking = new Map(); // file → its timer or running check
  const SEVERITY = { error: vscode.DiagnosticSeverity.Error, warning: vscode.DiagnosticSeverity.Warning };
  function check(doc, wait = 0) {
    const file = doc.uri.fsPath;
    const root = doc.uri.scheme === 'file' && rootOf(file);
    if (!root || !TEST_FILE.test(file)) return;
    clearTimeout(checking.get(file));
    checking.set(
      file,
      setTimeout(async () => {
        const version = doc.version;
        const answer = await ask(['lint', 'tests', file, '--stdin', '--json', '-w', root], root, { input: doc.getText() });
        if (doc.isClosed || doc.version !== version || !answer?.envelope?.data) return;
        problems.set(
          doc.uri,
          (answer.envelope.data.results ?? []).flatMap((r) =>
            r.problems.map((p) => {
              const d = new vscode.Diagnostic(
                new vscode.Range(p.line - 1, p.column - 1, (p.endLine ?? p.line) - 1, (p.endColumn ?? p.column + 1) - 1),
                p.message,
                SEVERITY[p.severity] ?? vscode.DiagnosticSeverity.Information,
              );
              d.source = 'testpion';
              return d;
            }),
          ),
        );
      }, wait),
    );
  }

  // ---- the environment ----------------------------------------------------------------------------------------------

  function showEnvironment() {
    const file = vscode.window.activeTextEditor?.document.uri.fsPath;
    const root = (file && rootOf(file)) ?? (roots.size === 1 ? [...roots.keys()][0] : undefined);
    if (!root) return status.hide();
    status.text = `$(server-environment) ${environmentOf(root) ?? 'Default environment'}`;
    status.tooltip = 'TestPion: the environment tests run in. Click to change it.';
    status.show();
  }
  async function selectEnvironment() {
    const file = vscode.window.activeTextEditor?.document.uri.fsPath;
    let root = file && rootOf(file);
    if (!root) root = roots.size > 1 ? await vscode.window.showQuickPick([...roots.keys()], { title: 'TestPion workspace' }) : [...roots.keys()][0];
    if (!root) return void vscode.window.showInformationMessage('There is no TestPion workspace in this folder.');
    const answer = await ask(['env', 'list', '--json', '-w', root], root);
    const data = answer?.envelope?.data;
    const list = Array.isArray(data) ? data : data?.environments;
    if (!list) return;
    const none = { label: 'Default environment', name: undefined };
    const pick = await vscode.window.showQuickPick([none, ...list.map((e) => ({ label: e.name, description: e.isProduction ? 'production' : e.group, name: e.name }))], {
      title: 'Run tests in this environment',
    });
    if (!pick) return;
    await context.workspaceState.update(`environment:${root}`, pick.name);
    showEnvironment();
  }

  // ---- wiring -------------------------------------------------------------------------------------------------------

  const later = new Map();
  const changed = (uri) => {
    const root = rootOf(uri.fsPath);
    if (!root || SUITE.test(uri.fsPath) || uri.fsPath.startsWith(join(root, '.local'))) return;
    clearTimeout(later.get(root));
    // (a checkout changes many files at once: one reading)
    later.set(
      root,
      setTimeout(() => (later.delete(root), void read(root)), 400),
    );
  };
  const watch = vscode.workspace.createFileSystemWatcher('**/{tests,docs}/**/*.{yaml,yml,json,md}');
  const ws = vscode.workspace.createFileSystemWatcher('**/workspace.json');
  context.subscriptions.push(
    watch,
    ws,
    watch.onDidCreate(changed),
    watch.onDidChange(changed),
    watch.onDidDelete((u) => (problems.delete(u), changed(u))),
    ws.onDidCreate(() => void findRoots()),
    ws.onDidDelete(() => void findRoots()),
    vscode.workspace.onDidOpenTextDocument((d) => check(d)),
    vscode.workspace.onDidSaveTextDocument((d) => check(d)),
    vscode.workspace.onDidChangeTextDocument((e) => e.contentChanges.length && config().get('lintOnType') && check(e.document, 600)),
    vscode.workspace.onDidCloseTextDocument((d) => problems.delete(d.uri)),
    vscode.window.onDidChangeActiveTextEditor(showEnvironment),
    vscode.workspace.onDidChangeConfiguration((e) => (e.affectsConfiguration('testpion.path') || e.affectsConfiguration('testpion.docs') ? void findRoots() : undefined)),
    vscode.workspace.onDidChangeWorkspaceFolders(() => void findRoots()),
    vscode.commands.registerCommand('testpion.selectEnvironment', selectEnvironment),
    vscode.commands.registerCommand('testpion.refresh', findRoots),
    vscode.commands.registerCommand('testpion.showOutput', () => log.show()),
    vscode.commands.registerCommand('testpion.openReport', () =>
      lastReport && existsSync(lastReport) ? vscode.env.openExternal(vscode.Uri.file(lastReport)) : vscode.window.showInformationMessage('No tests were run here yet.'),
    ),
    vscode.commands.registerCommand('testpion.runFile', async (uri) => {
      const file = (uri ?? vscode.window.activeTextEditor?.document.uri)?.fsPath;
      const root = file && rootOf(file);
      const item = root && [...collect(roots.get(root).item.children)].find((i) => samePath(about.get(i).file.file, file));
      if (!item) return void vscode.window.showInformationMessage('This file has no TestPion tests.');
      await vscode.workspace.save(item.uri);
      const source = new vscode.CancellationTokenSource();
      await run(new vscode.TestRunRequest([item]), source.token);
    }),
    { dispose: () => [...checking.values(), ...later.values()].forEach(clearTimeout) },
  );
  const ready = findRoots().then(() => vscode.workspace.textDocuments.forEach((d) => check(d)));
  // for the test of the extension (test/): what it shows, and a run without a click
  return { ready, tests, roots, run, problems };
}

function collect(items) {
  const out = [];
  items.forEach((i) => out.push(i));
  return out;
}

module.exports = { activate, deactivate() {} };
