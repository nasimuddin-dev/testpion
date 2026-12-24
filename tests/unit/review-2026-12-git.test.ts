import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beginJournal, gitBranches, gitPull, gitResolve, gitStatus, gitSwitch, listJournal, mergeCollectionTexts, mergeWorkspaceTexts, runGit, undoJournal } from '../../packages/core/src/index.js';
import { tempDir } from '../helpers';
import { makeRepo, type TestRepo } from '../helpers-git';

/** Regression tests for the git findings of the 2026-12-17 review (planning/review-2026-12-17.md). Scratch repositories only, no network. */
const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});
async function repo(): Promise<TestRepo> {
  const r = await makeRepo();
  cleanups.push(r.cleanup);
  return r;
}
/** A bare repository the workspace pushes to, and a second clone to make incoming commits with. */
async function withRemote(r: TestRepo): Promise<{ other: string; git(...args: string[]): Promise<string> }> {
  const t = tempDir('tp-review-remote-');
  cleanups.push(t.cleanup);
  const bare = join(t.dir, 'remote.git');
  mkdirSync(bare);
  await runGit(bare, ['init', '--bare', '-b', 'main']);
  await r.git('remote', 'add', 'origin', bare);
  await r.git('push', '-u', 'origin', 'main');
  const other = join(t.dir, 'other');
  await runGit(t.dir, ['clone', bare, other]);
  const git = (...args: string[]) => runGit(other, ['-c', 'user.name=Other', '-c', 'user.email=other@example.com', '-c', 'commit.gpgsign=false', ...args]);
  return { other, git };
}

describe('gitSwitch', () => {
  it('switches to a local branch with a slash in its name (it used to make a new branch "login" tracking it)', async () => {
    const r = await repo();
    await r.git('branch', 'feature/login');
    await gitSwitch(r.ws, 'feature/login');
    const b = await gitBranches(r.ws);
    expect(b.current).toBe('feature/login');
    expect(b.local.sort()).toEqual(['feature/login', 'main']);
  });

  it('checks a remote branch out as a local one that tracks it, and switches to that one the next time', async () => {
    const r = await repo();
    const remote = await withRemote(r);
    await remote.git('switch', '-c', 'topic');
    writeFileSync(join(remote.other, 'topic.txt'), 'topic\n');
    await remote.git('add', '-A', '.');
    await remote.git('commit', '-m', 'topic');
    await remote.git('push', '-u', 'origin', 'topic');
    await r.git('fetch', 'origin');
    await gitSwitch(r.ws, 'origin/topic');
    expect((await gitStatus(r.ws)).branch).toBe('topic');
    expect((await gitStatus(r.ws)).upstream).toBe('origin/topic');
    await gitSwitch(r.ws, 'main');
    await gitSwitch(r.ws, 'origin/topic'); // `git switch --track origin/topic` fails here: the branch exists
    expect((await gitStatus(r.ws)).branch).toBe('topic');
  });
});

describe('merge by meaning', () => {
  const env = (variables: unknown[]) => JSON.stringify({ schemaVersion: '1.0', id: 'dev', name: 'Dev', variables }, null, 2);
  const v = (key: string, value: string, enabled = true) => ({ key, value, enabled });

  it('keeps every row of a variable that is there twice (an alternative value switched off)', () => {
    const base = [v('host', 'prod.example.com'), v('host', 'staging.example.com', false)];
    const merged = mergeWorkspaceTexts(env(base), env([...base, v('a', '1')]), env([...base, v('b', '2')]), {}, 'environments/dev.json')!;
    expect(merged.conflicts).toEqual([]);
    const rows = JSON.parse(merged.text).variables as Array<{ key: string; value: string; enabled?: boolean }>;
    expect(rows.filter((x) => x.key === 'host').map((x) => x.value)).toEqual(['prod.example.com', 'staging.example.com']);
    expect(rows.map((x) => x.key).sort()).toEqual(['a', 'b', 'host', 'host']);
    // an edit of the second row on one side lands on the second row
    const edited = mergeWorkspaceTexts(env(base), env([base[0], v('host', 'stage2.example.com', false)]), env([...base, v('b', '2')]), {}, 'environments/dev.json')!;
    expect((JSON.parse(edited.text).variables as Array<{ value: string }>).map((x) => x.value)).toEqual(['prod.example.com', 'stage2.example.com', '2']);
  });

  const req = (id: string, name = id) => ({ kind: 'http', id, name, request: { method: 'GET', url: `https://example.com/${id}` } });
  const folder = (id: string, items: unknown[]) => ({ kind: 'folder', id, name: id, items });
  const col = (items: unknown[]) => JSON.stringify({ schemaVersion: '1.0', id: 'c', name: 'C', version: 0, updatedAt: '', variables: [], items }, null, 2);
  const places = (text: string) => {
    const out: string[] = [];
    const walk = (items: Array<{ id: string; name: string; items?: unknown[] }>, path: string) => {
      for (const n of items) {
        if (n.items) walk(n.items as never, `${path}${n.id}/`);
        else out.push(`${path}${n.id}=${n.name}`);
      }
    };
    walk(JSON.parse(text).items, '');
    return out.sort();
  };

  it('a request moved on one side and edited on the other is there once, moved and edited', () => {
    const base = col([folder('A', [req('r1'), req('r2')]), folder('B', [])]);
    const ours = col([folder('A', [req('r2')]), folder('B', [req('r1')])]);
    const theirs = col([folder('A', [req('r1', 'renamed'), req('r2')]), folder('B', [])]);
    const m = mergeCollectionTexts(base, ours, theirs)!;
    expect(m.conflicts).toEqual([]);
    expect(places(m.text)).toEqual(['A/r2=r2', 'B/r1=renamed']);
    // and the other way round
    const n = mergeCollectionTexts(base, theirs, ours)!;
    expect(n.conflicts).toEqual([]);
    expect(places(n.text)).toEqual(['A/r2=r2', 'B/r1=renamed']);
  });

  it('a request both sides moved is there once (where ours put it), and the two places are a conflict', () => {
    const base = col([folder('A', [req('r1')]), folder('B', []), folder('C', [])]);
    const ours = col([folder('A', []), folder('B', [req('r1')]), folder('C', [])]);
    const theirs = col([folder('A', []), folder('B', []), folder('C', [req('r1')])]);
    const m = mergeCollectionTexts(base, ours, theirs)!;
    expect(m.conflicts).toEqual([expect.stringMatching(/moved to B here and to C on the other side/)]);
    expect(places(m.text)).toEqual(['B/r1=r1']);
  });

  it('a request moved into a new folder keeps the other side’s edit, and a moved folder takes its requests along', () => {
    const base = col([folder('A', [req('r1'), req('r2')])]);
    const ours = col([folder('A', [req('r2')]), folder('N', [folder('N2', [req('r1'), req('new')])])]);
    const theirs = col([folder('A', [req('r1', 'renamed'), req('r2')])]);
    const m = mergeCollectionTexts(base, ours, theirs)!;
    expect(m.conflicts).toEqual([]);
    expect(places(m.text)).toEqual(['A/r2=r2', 'N/N2/new=new', 'N/N2/r1=renamed']);

    const base2 = col([folder('A', [folder('X', [req('r1')])]), folder('B', [])]);
    const ours2 = col([folder('A', []), folder('B', [folder('X', [req('r1')])])]);
    const theirs2 = col([folder('A', [folder('X', [req('r1', 'renamed'), req('added')])]), folder('B', [])]);
    const m2 = mergeCollectionTexts(base2, ours2, theirs2)!;
    expect(m2.conflicts).toEqual([]);
    expect(places(m2.text)).toEqual(['B/X/added=added', 'B/X/r1=renamed']);
  });

  it('two folders nested in opposite ways do not lose anything', () => {
    const base = col([folder('X', [req('x1')]), folder('Y', [req('y1')])]);
    const ours = col([folder('Y', [req('y1'), folder('X', [req('x1')])])]);
    const theirs = col([folder('X', [req('x1'), folder('Y', [req('y1')])])]);
    const m = mergeCollectionTexts(base, ours, theirs)!;
    const got = places(m.text).map((p) => p.split('/').pop());
    expect(got.sort()).toEqual(['x1=x1', 'y1=y1']);
  });
});

describe('a conflict where one side deleted the file', () => {
  async function conflict(r: TestRepo, oursDeletes: boolean): Promise<void> {
    r.write('notes.txt', 'one\n');
    await r.commit('add notes');
    await r.git('switch', '-c', 'other');
    if (oursDeletes) r.write('notes.txt', 'one\nchanged on other\n');
    else await r.git('rm', '-q', 'notes.txt');
    await r.commit('other side');
    await r.git('switch', 'main');
    if (oursDeletes) await r.git('rm', '-q', 'notes.txt');
    else r.write('notes.txt', 'one\nchanged on main\n');
    await r.commit('main side');
    await r.git('merge', 'other').catch(() => undefined);
    expect((await gitStatus(r.ws)).conflicted).toBeTruthy();
  }

  it('taking the side that deleted it deletes it (git checkout --ours has no version to take)', async () => {
    const r = await repo();
    await conflict(r, true); // ours deleted, theirs changed
    await gitResolve(r.ws, 'notes.txt', 'ours');
    expect(existsSync(join(r.ws, 'notes.txt'))).toBe(false);
    expect((await gitStatus(r.ws)).conflicted).toBeFalsy();
  });

  it('taking the side that changed it keeps it, and taking theirs when theirs deleted it deletes it', async () => {
    const a = await repo();
    await conflict(a, true);
    await gitResolve(a.ws, 'notes.txt', 'theirs');
    expect(a.read('notes.txt')).toBe('one\nchanged on other\n');
    expect((await gitStatus(a.ws)).conflicted).toBeFalsy();

    const b = await repo();
    await conflict(b, false); // ours changed, theirs deleted
    await gitResolve(b.ws, 'notes.txt', 'theirs');
    expect(existsSync(join(b.ws, 'notes.txt'))).toBe(false);
    expect((await gitStatus(b.ws)).conflicted).toBeFalsy();

    const c = await repo();
    await conflict(c, false);
    await gitResolve(c.ws, 'notes.txt', 'ours');
    expect(c.read('notes.txt')).toBe('one\nchanged on main\n');
    expect((await gitStatus(c.ws)).conflicted).toBeFalsy();
  });
});

describe('undo of a git operation', () => {
  it('keeps what it replaces: an edit made after the operation comes back with a second undo', async () => {
    const r = await repo();
    r.write('notes.txt', 'before the discard\n');
    const entry = beginJournal(r.ws, 'discard', 'Discard changes to notes.txt', ['notes.txt']);
    r.write('notes.txt', 'as committed\n'); // the operation
    r.write('notes.txt', 'an hour of work after the discard\n'); // the person went on
    const undone = undoJournal(r.ws, entry.id);
    expect(r.read('notes.txt')).toBe('before the discard\n');
    expect(undone.replacedId).toBeTruthy();
    // not offered as the next thing to undo, but there
    expect(listJournal(r.ws).map((e) => e.id)).not.toContain(undone.replacedId);
    expect(listJournal(r.ws, { all: true }).find((e) => e.id === undone.replacedId)?.undoOf).toBe(entry.id);
    undoJournal(r.ws, undone.replacedId);
    expect(r.read('notes.txt')).toBe('an hour of work after the discard\n');
    // nothing is kept when the file is still as it was before the operation
    const again = beginJournal(r.ws, 'discard', 'Discard', ['notes.txt']);
    expect(undoJournal(r.ws, again.id).replacedId).toBeUndefined();
  });
});

describe('gitPull with uncommitted changes', () => {
  it('never pops a stash it did not make', async () => {
    const r = await repo();
    const remote = await withRemote(r);
    r.write('notes.txt', 'one\n');
    await r.commit('notes');
    await r.git('push');
    // someone's earlier work, in the stash
    r.write('earlier.txt', 'work set aside last week\n');
    await r.git('stash', 'push', '--include-untracked', '-m', 'last week');
    // an incoming change to a file that is changed here but hidden from git (assume-unchanged): git refuses the pull
    // for "local changes", and `git stash push` finds nothing to set aside
    await remote.git('pull');
    writeFileSync(join(remote.other, 'notes.txt'), 'one\nfrom the remote\n');
    await remote.git('commit', '-am', 'remote change');
    await remote.git('push');
    await r.git('update-index', '--assume-unchanged', 'notes.txt');
    r.write('notes.txt', 'one\nlocal\n');
    await expect(gitPull(r.ws)).rejects.toThrow(/local changes to the following files would be overwritten/i);
    expect((await r.git('stash', 'list')).trim().split('\n')).toHaveLength(1);
    expect(await r.git('stash', 'list')).toContain('last week');
    expect(existsSync(join(r.ws, 'earlier.txt'))).toBe(false);
    expect(r.read('notes.txt')).toBe('one\nlocal\n');
  });

  it('still sets real changes aside and puts them back', async () => {
    const r = await repo();
    const remote = await withRemote(r);
    r.write('notes.txt', 'one\n');
    await r.commit('notes');
    await r.git('push');
    r.write('earlier.txt', 'work set aside last week\n');
    await r.git('stash', 'push', '--include-untracked', '-m', 'last week');
    await remote.git('pull');
    writeFileSync(join(remote.other, 'notes.txt'), 'zero\none\n');
    await remote.git('commit', '-am', 'remote change');
    await remote.git('push');
    r.write('notes.txt', 'one\ntwo\nthree\nlocal at the end\n');
    const res = await gitPull(r.ws);
    expect(res.setAside).toBe(true);
    expect(res.conflicted).toBe(false);
    expect(r.read('notes.txt')).toContain('zero');
    expect(r.read('notes.txt')).toContain('local at the end');
    expect((await r.git('stash', 'list')).trim().split('\n')).toHaveLength(1);
    expect(await r.git('stash', 'list')).toContain('last week');
  });
});
