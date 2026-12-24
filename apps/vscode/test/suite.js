// What test/run.mjs runs inside VS Code.
'use strict';
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');
const vscode = require('vscode');

const until = async (fn, what) => {
  for (let i = 0; i < 150; i++) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`waited for ${what}`);
};

exports.run = async () => {
  const server = createServer((q, r) => r.writeHead(q.url === '/ok' ? 200 : 404).end('{}'));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const root = vscode.workspace.workspaceFolders[0].uri.fsPath;
    const file = join(root, 'tests', 'shop.yaml');
    writeFileSync(
      file,
      `tests:\n  - name: finds it\n    type: http\n    request: { url: ${base}/ok }\n    assertions: [{ type: status, expected: 200 }]\n  - name: misses it\n    type: http\n    request: { url: ${base}/no }\n    assertions: [{ type: status, expected: 200 }]\n`,
    );
    const api = await vscode.extensions.getExtension('testpion.testpion').activate();
    await api.ready;
    const items = () => {
      const f = [...api.tests.items].map(([, i]) => i)[0];
      const t = f && [...f.children].map(([, i]) => i)[0];
      return t && [...t.children].map(([, i]) => i);
    };
    const two = await until(() => items()?.length === 2 && items(), 'the two tests');
    assert.deepEqual(two.map((i) => [i.label, i.range.start.line]).sort(), [
      ['finds it', 1],
      ['misses it', 5],
    ]);
    // a run, seen through the controller
    const said = [];
    const real = api.tests.createTestRun;
    api.tests.createTestRun = (q) => {
      const run = real.call(api.tests, q);
      return new Proxy(run, {
        get: (o, k) =>
          ['passed', 'failed', 'errored', 'skipped'].includes(k)
            ? (i, m) => (said.push([k, i.label, ...(Array.isArray(m) ? m.map((x) => [x.message, x.expectedOutput, x.actualOutput]) : [])]), o[k](i, m))
            : typeof o[k] === 'function'
              ? o[k].bind(o)
              : o[k],
      });
    };
    await api.run(new vscode.TestRunRequest(undefined), new vscode.CancellationTokenSource().token);
    said.sort((a, b) => a[1].localeCompare(b[1]));
    assert.deepEqual(
      said.map((s) => s.slice(0, 2)),
      [
        ['passed', 'finds it'],
        ['failed', 'misses it'],
      ],
      JSON.stringify(said),
    );
    assert.deepEqual(said[1][2].slice(1), ['200', '404']);
    said.length = 0;
    await api.run(new vscode.TestRunRequest([two.find((i) => i.label === 'finds it')]), new vscode.CancellationTokenSource().token);
    assert.deepEqual(said, [['passed', 'finds it']]);
    // problems of text that is not saved
    const doc = await vscode.workspace.openTextDocument(file);
    const editor = await vscode.window.showTextDocument(doc);
    await editor.edit((e) => e.insert(new vscode.Position(5, 0), '    asertions: []\n'));
    const found = await until(() => vscode.languages.getDiagnostics(doc.uri).length && vscode.languages.getDiagnostics(doc.uri), 'a problem');
    assert.equal(found[0].source, 'testpion');
    assert.equal(found[0].range.start.line, 5);
    // a new file is found by itself
    writeFileSync(join(root, 'tests', 'more.yaml'), `name: one more\ntype: http\nrequest: { url: ${base}/ok }\n`);
    await until(() => [...[...api.tests.items][0][1].children].length === 2, 'the new file');
    console.log('SUITE all passed');
  } catch (e) {
    console.error(`SUITE Error ${e.stack}`);
    throw e;
  } finally {
    server.close();
  }
};
