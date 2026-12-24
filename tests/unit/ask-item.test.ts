/** "Ask AI about this…": what the AI gets to read of an item of any kind (ai/item-content.ts). */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { contextOfItem, parseItemRef, Redactor, redactForAi, WorkspaceStore } from '../../packages/core/src/index.js';
import { tempDir } from '../helpers.js';

const t = tempDir('tp-ask-item-');
let store: WorkspaceStore;
beforeAll(() => {
  store = WorkspaceStore.create(join(t.dir, 'ws'), 'Shop');
  store.workspace.variables = [
    { key: 'region', value: 'eu' },
    { key: 'adminPassword', value: 'hunter2-ws', secret: true },
  ] as never;
  store.saveWorkspace?.();
  store.saveEnvironment({
    schemaVersion: '1.0',
    id: 'dev',
    name: 'Dev',
    variables: [
      { key: 'host', value: 'dev.shop.test', enabled: true },
      { key: 'token', value: 'hunter2-env', enabled: true, secret: true },
    ],
  } as never);
});
afterAll(() => (store.close(), t.cleanup()));
const of = async (ref: object) => JSON.stringify((await contextOfItem(store, ref)).context);

describe('the content of an item for a question', () => {
  it('an environment and the workspace: names and plain values, never a secret value', async () => {
    const env = await of({ kind: 'environment', environmentId: 'dev' });
    expect(env).toContain('dev.shop.test');
    expect(env).toContain('token');
    // the same item however it is named: the text form of a terminal, its file
    expect(await of(parseItemRef('environment:dev')!)).toBe(env);
    expect(await of({ kind: 'git-file', path: 'environments/dev.json' })).toBe(env);
    expect(parseItemRef('environment:')).toBeUndefined();
    const ws = await of({ kind: 'environment', scope: 'workspace' });
    expect(ws).toMatch(/"region".*"eu"|"eu".*"region"/);
    expect(env + ws).not.toContain('hunter2');
  });

  it('a value typed into a debugger rule is masked before anything goes to a model', async () => {
    mkdirSync(store.path('debugger'), { recursive: true });
    const rule = {
      id: 'r',
      name: 'Sign in',
      enabled: true,
      kind: 'modify',
      match: { url: 'https://a.test/*' },
      requestHeaders: [{ op: 'set', name: 'Authorization', value: 'Bearer hunter2-rule-token' }],
    };
    writeFileSync(store.path('debugger', 'rules.json'), JSON.stringify({ active: 'Default', profiles: { Default: [rule] } }));
    const c = await contextOfItem(store, { kind: 'git-file', path: 'debugger/rules.json' });
    const sent = JSON.stringify(redactForAi(c.context, new Redactor()));
    expect(sent).toContain('https://a.test/*');
    expect(sent).not.toContain('hunter2');
  });

  it('a capture is a list of calls, without headers and bodies; a long file is cut and says so', async () => {
    mkdirSync(store.path('debugger'), { recursive: true });
    writeFileSync(
      store.path('debugger', 'cap.har'),
      JSON.stringify({
        log: {
          entries: [
            { time: 12.4, request: { method: 'GET', url: 'https://a.test/x', headers: [{ name: 'cookie', value: 'private-cookie' }] }, response: { status: 503, content: { text: 'private-body' } } },
          ],
        },
      }),
    );
    const c = await of({ kind: 'capture', name: 'cap' });
    expect(c).toContain('"status":503');
    expect(c).not.toMatch(/private-/);
    mkdirSync(store.path('datasets'), { recursive: true });
    writeFileSync(store.path('datasets', 'big.csv'), `a,b\n${'1,2\n'.repeat(100_000)}`);
    expect(await of({ kind: 'dataset', name: 'big.csv' })).toMatch(/the first 256 KB of 391 KB/);
  });

  it('what is not there, not text or outside the workspace is refused in words', async () => {
    await expect(of({ kind: 'provider', providerId: 'nope' })).rejects.toThrow(/not in this workspace/);
    await expect(of({ kind: 'trace', traceId: 'nope' })).rejects.toThrow(/not in this workspace/);
    await expect(of({ kind: 'capture', name: '../../x' })).rejects.toThrow();
    await expect(of({ kind: 'git-file', path: 'datasets/../../x.csv' })).rejects.toThrow();
    await expect(of({ kind: 'certificate', host: 'a.test' })).rejects.toThrow(/cannot read a certificate/);
  });
});
