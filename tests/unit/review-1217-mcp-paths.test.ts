/**
 * Review of 2026-12-17, the MCP server: the file actions of debugger_session and debugger_rules, and flow_timeline's
 * `html`, name files of the workspace only. A write is a new file under exports/ (export-target.ts), a read stays
 * inside the workspace; before, an agent could write and read any path of the computer with them.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { debuggerTools } from '../../packages/core/src/mcp-server/tools/debugger-tools';
import { scaleTools } from '../../packages/core/src/mcp-server/tools/scale-tools';
import { WorkspaceStore } from '../../packages/core/src/storage/workspace';
import { MemorySecretStore } from '../../packages/core/src/storage/secrets';
import { Redactor } from '../../packages/core/src/util/redact';
import type { DebuggerExchange } from '../../packages/core/src/debugger/proxy';
import { tempDir } from '../helpers.js';

const tmp = tempDir('tp-review-mcp-');
afterAll(() => tmp.cleanup());
const store = WorkspaceStore.create(join(tmp.dir, 'ws'), 'Review');
const outside = join(tmp.dir, 'outside');
mkdirSync(outside, { recursive: true });

const exchange = {
  id: 'e1',
  kind: 'http',
  method: 'GET',
  url: 'http://127.0.0.1:4010/items',
  host: '127.0.0.1:4010',
  status: 200,
  requestHeaders: {},
  responseHeaders: {},
  requestBodyBytes: 0,
  responseBodyBytes: 0,
  startedAt: '2026-12-17T10:00:00.000Z',
  clientPort: 1,
} as unknown as DebuggerExchange;

const tools = (withStore = true) => {
  const list = debuggerTools({ redactor: new Redactor(), session: [exchange], ...(withStore ? { store } : {}) });
  return (name: string, args: Record<string, unknown>) => Promise.resolve().then(() => list.find((t) => t.name === name)!.run(args)) as Promise<Record<string, unknown>>;
};

describe('debugger_session: files of the workspace only', () => {
  const run = tools();

  it.each(['save', 'export_saz', 'bundle'])('%s writes a new file under exports/, nowhere else', async (action) => {
    const ext = action === 'save' ? 'har' : action === 'export_saz' ? 'saz' : 'tpbundle';
    // outside the workspace (an absolute path, a path that climbs out), and over a file of the workspace
    const absolute = join(outside, `stolen-${action}.${ext}`);
    await expect(run('debugger_session', { action, path: absolute })).rejects.toThrow(/escapes the workspace|not allowed/);
    await expect(run('debugger_session', { action, path: `../outside/climb-${action}.${ext}` })).rejects.toThrow(/escapes the workspace|not allowed/);
    await expect(run('debugger_session', { action, path: `collections/x.${ext}` })).rejects.toThrow(/not allowed/);
    await expect(run('debugger_session', { action, path: 'workspace.json' })).rejects.toThrow(/not allowed/);
    expect(existsSync(absolute)).toBe(false);
    expect(existsSync(join(outside, `climb-${action}.${ext}`))).toBe(false);
    expect(JSON.parse(readFileSync(join(store.root, 'workspace.json'), 'utf8')).name).toBe('Review');

    const kept = await run('debugger_session', { action, path: `exports/session-${action}.${ext}` });
    expect(kept.saved).toBe(join(store.root, 'exports', `session-${action}.${ext}`));
    expect(existsSync(kept.saved as string)).toBe(true);
    // never over a file that is there
    await expect(run('debugger_session', { action, path: `exports/session-${action}.${ext}` })).rejects.toThrow(/already exists/);
  });

  it('open and diff read inside the workspace only', async () => {
    const har = JSON.stringify({ log: { version: '1.2', creator: { name: 't', version: '1' }, entries: [] } });
    writeFileSync(join(outside, 'secret.har'), har);
    await expect(run('debugger_session', { action: 'open', path: join(outside, 'secret.har') })).rejects.toThrow(/escapes the workspace/);
    await expect(run('debugger_session', { action: 'open', path: '../outside/secret.har' })).rejects.toThrow(/escapes the workspace/);
    await expect(run('debugger_session', { action: 'diff', path: join(outside, 'secret.har') })).rejects.toThrow(/escapes the workspace/);
    writeFileSync(join(store.root, 'inside.har'), har);
    await expect(run('debugger_session', { action: 'diff', path: 'inside.har', other: join(outside, 'secret.har') })).rejects.toThrow(/escapes the workspace/);
    // a file of the workspace is read as before
    const d = await run('debugger_session', { action: 'diff', path: 'inside.har' });
    expect(d).toBeTruthy();
  });

  it('debugger_rules import_farx reads inside the workspace only', async () => {
    writeFileSync(join(outside, 'rules.farx'), '<AutoResponder></AutoResponder>');
    await expect(run('debugger_rules', { action: 'import_farx', path: join(outside, 'rules.farx') })).rejects.toThrow(/escapes the workspace/);
    await expect(run('debugger_rules', { action: 'import_farx', path: '../outside/rules.farx' })).rejects.toThrow(/escapes the workspace/);
  });

  it('without a workspace no file is read or written', async () => {
    const bare = tools(false);
    const target = join(outside, 'bare.har');
    await expect(bare('debugger_session', { action: 'save', path: target })).rejects.toThrow(/needs a workspace/);
    await expect(bare('debugger_session', { action: 'open', path: join(outside, 'secret.har') })).rejects.toThrow(/needs a workspace/);
    expect(existsSync(target)).toBe(false);
  });
});

describe('flow_timeline html', () => {
  const deps = { store, secrets: new MemorySecretStore(), settings: {} as never, redactor: new Redactor(), checkEnvironment: () => undefined };
  const timeline = (readOnly = false) => scaleTools({ ...deps, readOnly }).find((t) => t.name === 'flow_timeline')!;
  const run = (args: Record<string, unknown>, readOnly = false) => Promise.resolve().then(() => timeline(readOnly).run(args));

  it('is a new file under exports/: never a file of the workspace', async () => {
    const before = readFileSync(join(store.root, 'workspace.json'), 'utf8');
    await expect(run({ run_id: 'run-none', html: 'workspace.json' })).rejects.toThrow(/not allowed/);
    await expect(run({ run_id: 'run-none', html: 'tests/flow.yaml' })).rejects.toThrow(/not allowed/);
    await expect(run({ run_id: 'run-none', html: '.husky/pre-commit' })).rejects.toThrow(/not allowed/);
    await expect(run({ run_id: 'run-none', html: join(outside, 't.html') })).rejects.toThrow(/escapes the workspace|not allowed/);
    expect(readFileSync(join(store.root, 'workspace.json'), 'utf8')).toBe(before);
    // an allowed name gets as far as looking for the run
    await expect(run({ run_id: 'run-none', html: 'exports/timeline.html' })).rejects.not.toThrow(/not allowed/);
    expect(existsSync(join(store.root, 'exports', 'timeline.html'))).toBe(false);
  });

  it('writes nothing on a read-only server', async () => {
    await expect(run({ run_id: 'run-none', html: 'exports/timeline.html' }, true)).rejects.toThrow(/read-only/);
  });
});
