import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { WorkspaceStore } from '../../packages/core/src/index.js';
import { runCli, tempDir } from '../helpers.js';

// `testpion flow from-history`: requests that were sent become a flow file, by id or the last n of them.
const tmp = tempDir('tp-from-history-');
const dir = join(tmp.dir, 'ws');
const home = join(tmp.dir, 'home');
const run = (...args: string[]) => runCli(['flow', 'from-history', ...args, '-w', '.'], { cwd: dir, home });
beforeAll(() => {
  const s = WorkspaceStore.create(dir, 'Sent');
  const add = (id: string, second: number, path: string, more: Record<string, unknown> = {}) =>
    s.meta.addHistory({ id, timestamp: `2026-12-30T10:00:0${second}Z`, kind: 'http', name: path, method: 'GET', url: `https://api.test${path}`, status: 200, request: { method: 'GET', url: `https://api.test${path}`, headers: [], ...more } });
  add('h1', 1, '/orders');
  add('h2', 2, '/orders/7', { auth: { type: 'bearer', token: '[REDACTED]' } });
  add('h3', 3, '/customers');
  s.meta.addHistory({ id: 'm1', timestamp: '2026-12-30T10:00:04Z', kind: 'mcp', name: 'a tool', status: 'ok' });
  s.close();
});
afterAll(() => tmp.cleanup());

describe('testpion flow from-history', () => {
  it('the last requests that match, in the order they were sent', async () => {
    const r = await run('--last', '2', '--query', 'orders', '--name', 'Orders', '--json');
    expect(r.status, r.err).toBe(0);
    const out = (JSON.parse(r.out) as { data: { file: string; written: boolean; secrets: string[]; steps: Array<{ url: string }> } }).data;
    expect(out).toMatchObject({ file: 'tests/recorded/orders.yaml', written: true, secrets: ['token'] });
    expect(out.steps.map((s) => s.url)).toEqual(['{{baseUrl}}/orders', '{{baseUrl}}/orders/7']);
    expect(readFileSync(join(dir, out.file), 'utf8')).toMatch(/^# Recorded from the History/);
  });

  it('by id, only printed; what is not a request is said', async () => {
    const r = await run('h3', 'm1', '--dry-run', '--name', 'Nothing written');
    expect(r.status, r.err).toBe(0);
    expect(r.out).toContain('{{baseUrl}}/customers');
    expect(existsSync(join(dir, 'tests', 'recorded', 'nothing-written.yaml'))).toBe(false);
    const json = await run('h3', 'm1', '--dry-run', '--json');
    expect((JSON.parse(json.out) as { data: { notes: string[] } }).data.notes[0]).toMatch(/^1 of the 2 entries is not in the flow/);
  });

  it('says what is missing or too much', async () => {
    const [none, both, bad, alone, found] = await Promise.all([run(), run('h1', '--last', '2'), run('--last', 'all'), run('h1', '--query', 'x'), run('--last', '3', '--query', 'nowhere')]);
    expect(none.err).toMatch(/Say which entries/);
    expect(both.err).toMatch(/not both/);
    expect(bad.err).toMatch(/whole number from 1 to 500/);
    expect(alone.err).toMatch(/goes with --last/);
    expect(found.err).toMatch(/matches "nowhere"/);
    for (const r of [none, both, bad, alone, found]) expect(r.status).not.toBe(0);
  });
});
