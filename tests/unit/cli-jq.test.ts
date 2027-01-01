import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildProgram } from '../../packages/cli/src/index.js';
import { commandPath, JSON_MEANS_JSONL, leafCommands, NO_ENVELOPE } from '../../packages/cli/src/contract.js';
import { WorkspaceStore } from '../../packages/core/src/index.js';
import { runCli, tempDir } from '../helpers.js';

/** `--jq <filter>` on every command that answers with --json: only what the filter finds in its data is printed. */
const temp = tempDir('tp-cli-jq-');
let ws = '';
const cli = (...args: string[]) => runCli(args, { env: { TESTPION_HOME: join(temp.dir, 'home') } });
beforeAll(() => {
  ws = join(temp.dir, 'ws');
  const store = WorkspaceStore.create(ws, 'Shop');
  store.saveEnvironment({ id: 'e1', name: 'staging', variables: [{ key: 'a', value: '1', enabled: true }] } as never);
  store.close();
  mkdirSync(join(ws, 'tests'), { recursive: true });
  writeFileSync(join(ws, 'tests', 'bad.test.yaml'), 'version: "1"\nname: Bad\ntests:\n  - id: a\n    name: Fails\n    type: http\n    request: { method: GET, url: "http://127.0.0.1:1/" }\n');
});
afterAll(() => temp.cleanup());

describe('--jq', () => {
  it('is on every command whose output is ours and ends', () => {
    const program = buildProgram();
    const without = leafCommands(program)
      .filter((c) => !c.options.some((o) => o.long === '--jq'))
      .map((c) => commandPath(program, c));
    expect(without.sort()).toEqual([...JSON_MEANS_JSONL, ...NO_ENVELOPE].sort());
  });
  it('prints texts raw, one per line, and other values as JSON, on stdout alone', async () => {
    const names = await cli('env', 'list', '-w', ws, '--jq', '.[].name');
    expect(names).toMatchObject({ status: 0, out: 'Development\nstaging\n' });
    const whole = await cli('env', 'list', '-w', ws, '--jq', '.[0] | {name}');
    expect(JSON.parse(whole.out)).toEqual({ name: 'Development' });
  });
  it('a wrong filter is a usage error before the command runs; one that does not fit the data is an execution error', async () => {
    const wrong = await cli('env', 'list', '-w', ws, '--jq', '.[');
    expect(wrong).toMatchObject({ status: 2, out: '' });
    expect(wrong.err).toMatch(/--jq:/);
    const misfit = await cli('env', 'list', '-w', ws, '--jq', '.name');
    expect(misfit).toMatchObject({ status: 3, out: '' });
    expect(misfit.err).toMatch(/--jq:/);
  });
  it('keeps the exit code of a failed run, and an error stays on stderr', async () => {
    const failed = await cli('test', join(ws, 'tests', 'bad.test.yaml'), '-w', ws, '--jq', '.summary // .');
    expect(failed.status).toBeGreaterThan(0);
    expect(() => JSON.parse(failed.out)).not.toThrow();
    const missing = await cli('env', 'list', '-w', join(temp.dir, 'nowhere'), '--jq', '.');
    expect(missing.status).toBe(2);
    expect(missing.out).toBe('');
    expect(missing.err).not.toBe('');
  });
  it('does not go with --jsonl', async () => {
    const r = await cli('test', join(ws, 'tests', 'bad.test.yaml'), '-w', ws, '--jsonl', '--jq', '.');
    expect(r).toMatchObject({ status: 2 });
    expect(r.err).toMatch(/one of them/);
  });
});
