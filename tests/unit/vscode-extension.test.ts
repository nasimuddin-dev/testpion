/** The VS Code extension's own logic (apps/vscode/lib/cli.js) and the list of tests it reads (`testpion test --list`). The editor part: apps/vscode/test/run.mjs. */
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { compileUserRegex, outlineTestFile } from '../../packages/core/src/index.js';
import { runCli, tempDir } from '../helpers.js';

const ext = createRequire(import.meta.url)('../../apps/vscode/lib/cli.js') as {
  findCli(p: string, env?: object, platform?: string): { command: string; args: string[] } | undefined;
  runArgs(file: object, tests: object[] | undefined, env?: string): string[];
  testOfResult(files: object[], r: object): { id: string } | undefined;
  failuresOf(r: object): Array<{ message: string; expected?: unknown; actual?: unknown }>;
};
const tmp = tempDir('tp-vscode-');
afterAll(() => tmp.cleanup());

describe('the VS Code extension', () => {
  it('has the version of the product', () => {
    const of = (p: string) => (JSON.parse(readFileSync(resolve(p), 'utf8')) as { version: string }).version;
    expect(of('apps/vscode/package.json')).toBe(of('package.json'));
  });

  it('finds the command line without a shell: an npm shim starts its script; nothing relative is started', () => {
    const bin = join(tmp.dir, 'bin');
    const js = join(bin, 'node_modules', 'testpion', 'bin', 'testpion.js');
    mkdirSync(join(js, '..'), { recursive: true });
    writeFileSync(js, '');
    writeFileSync(join(bin, 'testpion.cmd'), '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\testpion\\bin\\testpion.js" %*\r\n');
    writeFileSync(join(bin, 'testpion'), '#!/bin/sh\n');
    expect(ext.findCli('', { PATH: ['.', bin].join(delimiter) }, 'win32')).toEqual({ command: 'node', args: [js] });
    expect(ext.findCli('', { PATH: bin }, 'linux')).toEqual({ command: join(bin, 'testpion'), args: [] });
    expect(ext.findCli(js)).toEqual({ command: 'node', args: [js] });
    expect(ext.findCli('./testpion.js')).toBeUndefined();
    expect(ext.findCli('', { PATH: '.' })).toBeUndefined();
  });

  it('runs some tests by exact name, a flow as a whole, and gives each result to its test', () => {
    const file = {
      file: resolve('a.yaml'),
      tests: [
        { id: 'a:x+y', name: 'x+y' },
        { id: 'a:rows', name: 'rows (all)', dataset: true },
        { id: 'a:x', name: 'x' },
      ],
    };
    const args = ext.runArgs(file, file.tests.slice(0, 2), 'Dev');
    expect(args.slice(0, 5)).toEqual(['test', file.file, '--jsonl', '-e', 'Dev']);
    const grep = compileUserRegex(args.at(-1)!, 'i');
    expect(['a:x+y', 'rows (all) [3]', 'a:x', 'a:xxy'].map((s) => grep.test(s))).toEqual([true, true, false, false]);
    expect(ext.runArgs({ ...file, flow: true }, [file.tests[0]!])).not.toContain('--grep');
    expect(ext.testOfResult([file], { file: file.file, id: 'rows-all:3', name: 'rows (all) [3]' })?.id).toBe('a:rows');
    expect(ext.testOfResult([file], { file: file.file, id: 'a:x', name: 'x' })?.id).toBe('a:x');
    expect(ext.testOfResult([file], { file: resolve('b.yaml'), id: 'a:x', name: 'x' })).toBeUndefined();
    expect(ext.failuresOf({ status: 'failed', checks: [{ passed: true }, { name: 'status', passed: false, message: 'expected 200, got 404', expected: 200, actual: 404 }] })).toEqual([
      { message: 'status: expected 200, got 404', expected: 200, actual: 404 },
    ]);
  });
});

describe('testpion test --list', () => {
  it('names each test with its lines; a dataset is one test; a broken file says why', async () => {
    const y = await outlineTestFile(
      't.yaml',
      'name: Shop\ntests:\n  - name: one\n    type: http\n    request: { url: http://x.test }\n  - name: two\n    type: http\n    dependsOn: [one]\n    dataset: { path: none.csv }\n    request: { url: http://x.test }\n',
    );
    expect(y.flow).toBe(true);
    expect(y.tests.map((t) => [t.name, t.line, t.endLine, t.dataset])).toEqual([
      ['one', 3, 5, undefined],
      ['two', 6, 10, true],
    ]);
    const md = await outlineTestFile('g.md', '# A\n\n```http\n@base = http://x.test\n```\n\n```http\n# @name find\nGET {{base}}/a\n```\n');
    expect(md.tests.map((t) => [t.name, t.line, t.endLine])).toEqual([['find', 8, 9]]);
    expect((await outlineTestFile('t.yaml', 'tests: [')).error).toBeTruthy();
  });

  it('on the command line, and a typed text is checked from standard input', async () => {
    const f = join(tmp.dir, 'one.yaml');
    writeFileSync(f, 'name: only\ntype: http\nrequest: { url: http://x.test }\n');
    const r = await runCli(['test', '--list', '--json', f], { home: join(tmp.dir, 'home') });
    expect(r.status, r.err).toBe(0);
    expect((JSON.parse(r.out) as { data: { files: Array<{ tests: unknown[] }> } }).data.files[0]!.tests).toEqual([{ id: 'one:only', name: 'only', type: 'http', line: 1, endLine: 3 }]);
    expect((await runCli(['lint', 'tests', '--stdin'], { home: join(tmp.dir, 'home') })).status).toBe(2);
  }, 60_000);
});
