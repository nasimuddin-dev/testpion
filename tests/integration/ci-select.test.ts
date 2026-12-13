// CI: a share of the test files (--shard), only what a change touches (--changed), and the CTRF report.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { changedTestFiles, parseShard, shardFiles } from '../../packages/core/src/index.js';
import { gitIdentity, runCli, tempDir } from '../helpers.js';

const t = tempDir('tp-ci-select-');
const dir = t.real;
const homeDir = tempDir('tp-ci-select-home-');
const home = homeDir.real;
const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
const step = (name: string, more = '') => `tests:\n  - name: ${name}\n    type: delay\n    ms: 1\n${more}`;
const ran = (out: string) => (JSON.parse(readFileSync(join(dir, out, 'ctrf-report.json'), 'utf8')) as { results: { tests: Array<{ name: string }> } }).results.tests.map((x) => x.name).sort();

beforeAll(async () => {
  mkdirSync(join(dir, 'tests'), { recursive: true });
  mkdirSync(join(dir, 'datasets'), { recursive: true });
  mkdirSync(join(dir, 'environments'), { recursive: true });
  for (const n of ['a', 'b', 'd']) writeFileSync(join(dir, 'tests', `${n}.yaml`), step(n));
  // c reads a dataset
  writeFileSync(join(dir, 'tests', 'c.yaml'), step('c', '    # rows: datasets/users.csv\n'));
  writeFileSync(join(dir, 'datasets', 'users.csv'), 'name\nRex\n');
  writeFileSync(join(dir, 'environments', 'dev.json'), '{"id":"env-dev","name":"Dev","variables":[]}\n');
  git('init', '-q', '-b', 'main');
  await gitIdentity(dir);
  git('add', '.');
  git('commit', '-q', '-m', 'first');
  git('checkout', '-q', '-b', 'work');
}, 60_000);
afterAll(() => (t.cleanup(), homeDir.cleanup()));

describe('a share of the test files', () => {
  it('reads index/count and refuses anything else', () => {
    expect(parseShard(' 2/4 ')).toEqual({ index: 2, count: 4 });
    for (const bad of ['0/4', '5/4', '2', 'a/b', '1/0']) expect(() => parseShard(bad)).toThrow(/--shard is index\/count/);
  });

  it('the shares never overlap and leave nothing out', () => {
    const files = ['a', 'b', 'c', 'd', 'e'];
    const shares = [1, 2, 3].map((index) => shardFiles(files, { index, count: 3 }));
    expect(shares).toEqual([['a', 'd'], ['b', 'e'], ['c']]);
    expect(shares.flat().sort()).toEqual(files);
  });

  it('testpion test --shard runs its share, and the CTRF report names what ran', async () => {
    const one = await runCli(['test', 'tests', '--shard', '1/2', '-r', 'ctrf', '-o', 'out1'], { cwd: dir, home });
    expect(one.status, one.out + one.err).toBe(0);
    expect(one.out).toMatch(/--shard 1\/2: 2 of 4 test files/);
    const two = await runCli(['test', 'tests', '--shard', '2/2', '-r', 'ctrf', '-o', 'out2'], { cwd: dir, home });
    expect(ran('out1')).toEqual(['a', 'c']);
    expect(ran('out2')).toEqual(['b', 'd']);
    const report = JSON.parse(readFileSync(join(dir, 'out1', 'ctrf-report.json'), 'utf8'));
    expect(report).toMatchObject({ reportFormat: 'CTRF', results: { tool: { name: 'testpion' }, summary: { tests: 2, passed: 2, failed: 0, skipped: 0, pending: 0, other: 0 } } });
    expect(report.results.summary.stop).toBeGreaterThanOrEqual(report.results.summary.start);
    expect(report.results.tests[0]).toMatchObject({ status: 'passed', type: 'delay' });
    expect(typeof report.results.tests[0].duration).toBe('number');
    expect((await runCli(['test', 'tests', '--shard', '9/2'], { cwd: dir, home })).status).not.toBe(0);
    void two;
  }, 120_000);
});

describe('only what a change touches', () => {
  it('nothing changed: nothing runs, and that is not a failure', async () => {
    const r = await runCli(['test', 'tests', '--changed', 'main', '-r', 'ctrf', '-o', 'out3'], { cwd: dir, home });
    expect(r.status, r.out + r.err).toBe(0);
    expect(r.out).toMatch(/No test file is touched by the change/);
  }, 60_000);

  it('a changed test file runs, and so does the file that names a changed dataset', async () => {
    writeFileSync(join(dir, 'tests', 'b.yaml'), step('b') + '# edited\n');
    writeFileSync(join(dir, 'datasets', 'users.csv'), 'name\nRex\nMia\n');
    git('add', '.');
    git('commit', '-q', '-m', 'second');
    // not committed yet: counts too
    writeFileSync(join(dir, 'tests', 'e.yaml'), step('e'));
    const r = await runCli(['test', 'tests', '--changed', 'main', '-r', 'ctrf', '-o', 'out4'], { cwd: dir, home });
    expect(r.status, r.out + r.err).toBe(0);
    expect(r.out).toMatch(/--changed: 3 of 5 test files/);
    expect(r.out).toMatch(/c\.yaml: it names datasets\/users\.csv, which changed/);
    expect(ran('out4')).toEqual(['b', 'c', 'e']);
    // with a share of them
    const s = await runCli(['test', 'tests', '--changed', 'main', '--shard', '2/2', '-r', 'ctrf', '-o', 'out5'], { cwd: dir, home });
    expect(s.status, s.out + s.err).toBe(0);
    expect(ran('out5')).toEqual(['c']);
  }, 120_000);

  it('a changed environment runs everything; a ref git does not know is an error', async () => {
    const files = ['a', 'b', 'c', 'd', 'e'].map((n) => join(dir, 'tests', `${n}.yaml`));
    writeFileSync(join(dir, 'environments', 'dev.json'), '{"id":"env-dev","name":"Dev","variables":[{"key":"x","value":"1"}]}\n');
    const sel = await changedTestFiles(dir, files, 'main');
    expect(sel.all).toMatch(/environments\/dev\.json changed, which every test may use/);
    expect(sel.files).toHaveLength(5);
    await expect(changedTestFiles(dir, files, 'no-such-branch')).rejects.toThrow(/git knows no such branch/);
    await expect(changedTestFiles(dir, files, '--upload-pack=x')).rejects.toThrow(/git knows no such branch/);
  });

  it('outside a git repository every file runs, with the reason', async () => {
    const sel = await changedTestFiles(dir, ['x.yaml'], undefined, { git: async () => Promise.reject(new Error('not a repository')) });
    expect(sel.all).toMatch(/not in a git repository/);
    expect(sel.files).toEqual([{ file: 'x.yaml', why: sel.all }]);
  });

  it('in CI the base of the pull request is what is compared with', async () => {
    const asked: string[] = [];
    const sel = await changedTestFiles(dir, [], undefined, {
      env: { GITHUB_BASE_REF: 'release' },
      git: async (_cwd, args) => {
        if (args[0] === 'rev-parse') return dir;
        if (args[0] === 'merge-base') return asked.push(args[2]!), args[2] === 'origin/release' ? 'abc123' : '';
        return '';
      },
    });
    expect(asked).toEqual(['origin/release']);
    expect(sel).toMatchObject({ base: 'abc123', ref: 'origin/release', files: [] });
  });
  it('a change git cannot list runs everything, and so does a changed collection or script no test names', async () => {
    const files = ['tests/a.yaml', 'tests/b.yaml'].map((f) => join(dir, f));
    const fake = (diff: string | Error) => async (_cwd: string, args: string[]) => {
      if (args[0] === 'rev-parse') return dir;
      if (args[0] === 'merge-base') return 'abc123';
      if (args[0] === 'diff') {
        if (diff instanceof Error) throw diff;
        return diff;
      }
      return '';
    };
    const read = (p: string) => (p.endsWith('a.yaml') ? 'collection: collections/shop.json' : 'tests: []');
    const failed = await changedTestFiles(dir, files, 'main', { git: fake(new Error('timed out')), read });
    expect(failed.all).toMatch(/git could not list what changed/);
    expect(failed.files).toHaveLength(2);
    // a script that only a collection uses: no test names it
    const script = await changedTestFiles(dir, files, 'main', { git: fake('scripts/auth.js\0'), read });
    expect(script.all).toMatch(/scripts\/auth\.js changed and no test file names it/);
    expect(script.files).toHaveLength(2);
    // a named collection picks the file that names it; a README beside the tests picks nothing
    const named = await changedTestFiles(dir, files, 'main', { git: fake('collections/shop.json\0README.md\0'), read });
    expect(named.all).toBeUndefined();
    expect(named.files.map((f) => f.file)).toEqual([files[0]]);
  });
});
