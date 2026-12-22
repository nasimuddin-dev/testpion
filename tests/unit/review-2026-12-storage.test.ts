import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ChainSecretStore,
  EncryptedFileSecretStore,
  EnvSecretStore,
  MemorySecretStore,
  SECRET_SCOPES_FILE,
  WorkspaceManager,
  WorkspaceStore,
  createEngineContext,
  ensureSecretScopes,
  findCommittableSecrets,
  fixCommittableSecrets,
  isSafeFileId,
  missingSecrets,
  readOnlySecrets,
  safeFileName,
  secretKeys,
  setEnvironmentVariables,
  sweepWorkspace,
  sweepWorkspaceAsync,
  workspaceSecrets,
  type Collection,
  type SecretCipher,
} from '../../packages/core/src/index.js';
import { tempDir } from '../helpers';

/** Regression tests for the storage findings of the 2026-12-17 review (planning/review-2026-12-17.md). */
let tmp: ReturnType<typeof tempDir>;
beforeAll(() => {
  tmp = tempDir('tp-review-storage-');
});
afterAll(() => tmp.cleanup());

const collection = (id: string, extra: Partial<Collection> = {}): Collection => ({ schemaVersion: '1.0', id, name: id, version: 0, updatedAt: '', variables: [], items: [], ...extra }) as Collection;

describe('moving test files never loses them', () => {
  it('a folder is not moved into itself (it used to be copied there, then deleted with the copy)', () => {
    const store = WorkspaceStore.create(join(tmp.dir, 'move-self'), 'Move');
    store.writeTestFile('a/x.yaml', 'name: x\n');
    store.writeTestFile('a/deep/y.yaml', 'name: y\n');
    expect(() => store.moveTestPath('a', 'a/b')).toThrow(/into itself/);
    expect(() => store.moveTestPath('a', 'a/deep/inner')).toThrow(/into itself/);
    expect(store.readTestFile('a/x.yaml')).toBe('name: x\n');
    expect(store.readTestFile('a/deep/y.yaml')).toBe('name: y\n');
    expect(existsSync(store.path('tests', 'a', 'b'))).toBe(false);
    store.close();
  });

  it('a file is not moved onto another file, and tests/ itself is not moved', () => {
    const store = WorkspaceStore.create(join(tmp.dir, 'move-onto'), 'Move');
    store.writeTestFile('p.yaml', 'name: p\n');
    store.writeTestFile('q.yaml', 'name: q\n');
    expect(() => store.moveTestPath('p.yaml', 'q.yaml')).toThrow(/exists already/);
    expect(store.readTestFile('q.yaml')).toBe('name: q\n');
    expect(store.readTestFile('p.yaml')).toBe('name: p\n');
    expect(() => store.moveTestPath('.', 'elsewhere')).toThrow(/not tests\/ itself/);
    expect(store.readTestFile('p.yaml')).toBe('name: p\n');
    store.close();
  });

  it('a name that only changes case is renamed, and a folder that got a new file during the move stays', () => {
    const store = WorkspaceStore.create(join(tmp.dir, 'move-case'), 'Move');
    store.writeTestFile('Login.yaml', 'name: login\n');
    expect(store.moveTestPath('Login.yaml', 'login.yaml')).toEqual([{ from: 'Login.yaml', to: 'login.yaml' }]);
    expect(readdirSync(store.path('tests')).filter((f) => /login/i.test(f))).toEqual(['login.yaml']);
    expect(store.readTestFile('login.yaml')).toBe('name: login\n');
    // an ordinary move still removes the old folders
    store.writeTestFile('old/sub/t.yaml', 'name: t\n');
    expect(store.moveTestPath('old', 'new')).toEqual([{ from: 'old/sub/t.yaml', to: 'new/sub/t.yaml' }]);
    expect(existsSync(store.path('tests', 'old'))).toBe(false);
    expect(store.readTestFile('new/sub/t.yaml')).toBe('name: t\n');
    store.close();
  });
});

describe('the one-click secret fix of a collection variable', () => {
  it('leaves no variable that refers to itself: {{apiKey}} resolves to the secret', async () => {
    const store = WorkspaceStore.create(join(tmp.dir, 'guard'), 'Guard');
    const secrets = new MemorySecretStore();
    store.saveEnvironment({ id: 'dev', name: 'Dev', variables: [] });
    store.saveCollection(collection('api', { variables: [{ key: 'apiKey', value: 'sk-live-1234567890', enabled: true }] }));
    const found = findCommittableSecrets(store).filter((f) => f.kind === 'collection-variable');
    expect(found).toHaveLength(1);
    const r = await fixCommittableSecrets(store, secrets, found, { environmentId: 'dev' });
    expect(r.fixed.map((f) => f.variable)).toEqual(['apiKey']);
    expect(JSON.stringify(store.getCollection('api').variables)).not.toContain('{{apiKey}}');
    const ctx = createEngineContext({ store, secrets, environment: 'dev', collectionId: 'api' });
    try {
      expect(ctx.vars.resolve('Bearer {{apiKey}}')).toBe('Bearer sk-live-1234567890');
    } finally {
      await ctx.dispose();
    }
    expect(findCommittableSecrets(store)).toEqual([]);
    store.close();
  });

  it('keeps the value the environment has under that name: the secret gets a name of its own', async () => {
    const store = WorkspaceStore.create(join(tmp.dir, 'guard-taken'), 'Guard');
    const secrets = new MemorySecretStore();
    store.saveEnvironment({ id: 'dev', name: 'Dev', variables: [{ key: 'apiKey', value: 'the-environments-own', enabled: true, secret: false }] });
    store.saveCollection(collection('api', { variables: [{ key: 'apiKey', value: 'sk-live-1234567890', enabled: true }] }));
    const found = findCommittableSecrets(store).filter((f) => f.kind === 'collection-variable');
    await fixCommittableSecrets(store, secrets, found, { environmentId: 'dev' });
    expect(store.getCollection('api').variables).toEqual([{ key: 'apiKey', value: '{{apiKey2}}', enabled: true }]);
    expect(store.getEnvironment('dev')!.variables.find((v) => v.key === 'apiKey')!.value).toBe('the-environments-own');
    const ctx = createEngineContext({ store, secrets, environment: 'dev', collectionId: 'api' });
    try {
      expect(ctx.vars.resolve('{{apiKey}}')).toBe('sk-live-1234567890');
    } finally {
      await ctx.dispose();
    }
    store.close();
  });
});

describe('housekeeping without the history database', () => {
  const old = (file: string) => {
    const t = new Date(Date.now() - 3 * 86_400_000);
    utimesSync(file, t, t);
  };
  for (const [name, sweep] of [
    ['sweepWorkspace', async (s: WorkspaceStore) => sweepWorkspace(s)],
    ['sweepWorkspaceAsync', (s: WorkspaceStore) => sweepWorkspaceAsync(s)],
  ] as const) {
    it(`${name} removes no response body and no run when the database could not be opened`, async () => {
      const store = WorkspaceStore.create(join(tmp.dir, `sweep-${name}`), 'Sweep');
      const body = store.path('payloads', 'body-1.bin');
      const run = store.path('runs', 'run-cut-short');
      writeFileSync(body, 'a response body the real database points at');
      mkdirSync(run, { recursive: true });
      writeFileSync(join(run, 'results.jsonl'), '{}\n');
      old(body);
      old(join(run, 'results.jsonl'));
      old(run);
      // as openMetaStore leaves it when database.sqlite is locked by another program or written by a newer version
      (store.meta as { problem?: unknown }).problem = { code: 'locked', message: 'The history database is locked by another program.' };
      const kept = await sweep(store);
      expect(existsSync(body)).toBe(true);
      expect(existsSync(run)).toBe(true);
      expect(kept.payloads + kept.runs).toBe(0);
      expect(kept.warnings?.join(' ')).toMatch(/not cleaned up/);
      // with the database, the same files are orphans (so the check above is about the database, not the files)
      delete (store.meta as { problem?: unknown }).problem;
      const swept = await sweep(store);
      expect(swept.payloads).toBe(1);
      expect(swept.runs).toBe(1);
      expect(existsSync(body)).toBe(false);
      store.close();
    });
  }
});

describe('an environment whose file is not named after its id', () => {
  it('is saved, reordered and deleted in the file that holds it', () => {
    const store = WorkspaceStore.create(join(tmp.dir, 'env-file'), 'Env');
    const file = store.path('environments', 'Staging.json');
    writeFileSync(file, JSON.stringify({ schemaVersion: '1.0', id: 'stg', name: 'Staging', variables: [{ key: 'host', value: 'old', enabled: true }] }, null, 2));
    const env = store.listEnvironments().find((e) => e.id === 'stg')!;
    store.saveEnvironment({ ...env, variables: [{ key: 'host', value: 'new', enabled: true }] });
    expect(existsSync(store.path('environments', 'stg.json'))).toBe(false);
    expect(store.listEnvironments().filter((e) => e.id === 'stg')).toHaveLength(1);
    expect(store.getEnvironment('stg')!.variables[0]!.value).toBe('new');
    store.reorderEnvironments(['stg', 'development']);
    expect(existsSync(store.path('environments', 'stg.json'))).toBe(false);
    expect(store.listEnvironments().map((e) => e.id)).toEqual(['stg', 'development']);
    store.deleteEnvironment('stg');
    expect(existsSync(file)).toBe(false);
    expect(store.listEnvironments().map((e) => e.id)).toEqual(['development']);
    store.close();
  });

  it('two ids with the same file name do not overwrite each other', () => {
    const store = WorkspaceStore.create(join(tmp.dir, 'env-slug'), 'Env');
    store.saveEnvironment({ id: 'a b', name: 'First', variables: [] });
    store.saveEnvironment({ id: 'a-b', name: 'Second', variables: [] });
    expect(
      store
        .listEnvironments()
        .map((e) => `${e.id}:${e.name}`)
        .sort(),
    ).toEqual(['a b:First', 'a-b:Second', 'development:Development']);
    store.close();
  });
});

describe('secrets.json shared by two processes', () => {
  const cipher: SecretCipher = { isAvailable: () => true, encrypt: (p) => Buffer.from(`enc:${p}`), decrypt: (d) => d.toString().slice(4) };

  it('a save in one does not remove what the other saved since', async () => {
    const file = join(tmp.dir, 'shared-secrets', 'secrets.json');
    mkdirSync(join(tmp.dir, 'shared-secrets'), { recursive: true });
    const app = new EncryptedFileSecretStore(file, cipher);
    const mcp = new EncryptedFileSecretStore(file, cipher); // a second process: the app's MCP server
    await app.set('provider.openai.apiKey', 'from-the-app');
    await mcp.set('env.dev.token', 'from-the-agent');
    await app.set('provider.other.apiKey', 'later');
    const fresh = new EncryptedFileSecretStore(file, cipher);
    expect(fresh.get('provider.openai.apiKey')).toBe('from-the-app');
    expect(fresh.get('env.dev.token')).toBe('from-the-agent');
    expect(fresh.get('provider.other.apiKey')).toBe('later');
    // a delete elsewhere is not undone by the next save here, and is seen here after a moment
    await mcp.delete('provider.openai.apiKey');
    await app.set('x', 'y');
    expect(new EncryptedFileSecretStore(file, cipher).get('provider.openai.apiKey')).toBeUndefined();
    await mcp.set('env.dev.token', 'changed');
    await new Promise((r) => setTimeout(r, 300));
    expect(app.get('env.dev.token')).toBe('changed');
  });
});

describe('a copied collection file', () => {
  it('gets an id of its own whatever the file names sort like, and saves to its own file', () => {
    const store = WorkspaceStore.create(join(tmp.dir, 'copies'), 'Copies');
    store.saveCollection(collection('users', { name: 'Users' }));
    cpSync(store.path('collections', 'users.json'), store.path('collections', 'users - Copy.json'));
    const ids = store.listCollections().map((c) => c.id);
    expect(ids.sort()).toEqual(['users', 'users - Copy']);
    const copy = store.getCollection('users - Copy');
    store.saveCollection({ ...copy, name: 'The copy' });
    expect(readdirSync(store.path('collections')).sort()).toEqual(['users - Copy.json', 'users.json']);
    expect(store.getCollection('users').name).toBe('Users');
    expect(store.getCollection('users - Copy').name).toBe('The copy');
    store.close();
  });
});

describe('secrets are kept per workspace', () => {
  const app = (name: string) => {
    const dir = join(tmp.dir, name);
    mkdirSync(join(dir, 'workspaces'), { recursive: true });
    return dir;
  };
  const key = secretKeys.envVar('development', 'apiKey');

  it('another workspace with the same environment id does not read the secret', async () => {
    const appDir = app('app-1');
    const base = new MemorySecretStore({ scoped: true }); // kept on this computer, like secrets.json
    const mine = WorkspaceStore.create(join(tmp.dir, 'ws-mine'), 'Mine');
    const cloned = WorkspaceStore.create(join(tmp.dir, 'ws-cloned'), 'Cloned');
    await workspaceSecrets(base, mine, { appDir }).set(key, 'sk-mine');
    expect(workspaceSecrets(base, mine, { appDir }).get(key)).toBe('sk-mine');
    expect(workspaceSecrets(base, cloned, { appDir }).get(key)).toBeUndefined();
    // nothing is stored under the plain name any workspace could ask for
    expect(base.get(key)).toBeUndefined();
    expect(workspaceSecrets(base, mine, { appDir }).list()).toEqual([key]);
    expect(workspaceSecrets(base, cloned, { appDir }).list()).toEqual([]);
    // wrapping twice is wrapping once; a wrapper of another workspace is not reused
    const w = workspaceSecrets(base, mine, { appDir });
    expect(workspaceSecrets(w, mine, { appDir })).toBe(w);
    expect(workspaceSecrets(w, cloned, { appDir }).get(key)).toBeUndefined();
    mine.close();
    cloned.close();
  });

  it('a secret saved by an earlier version stays with the workspaces this computer knew, and no other', async () => {
    const appDir = app('app-2');
    const known = WorkspaceStore.create(join(tmp.dir, 'ws-known'), 'Known');
    writeFileSync(join(appDir, 'settings.json'), JSON.stringify({ workspacePaths: [known.root] }));
    const base = new MemorySecretStore({ scoped: true });
    await base.set(key, 'saved-by-0.60'); // as versions up to 0.60.1 stored it
    new WorkspaceManager(appDir); // the first start of this version writes down what it knows
    expect(existsSync(join(appDir, SECRET_SCOPES_FILE))).toBe(true);
    // opened afterwards (a clone someone sent): not known, however it is added to the list later
    const stranger = WorkspaceStore.create(join(tmp.dir, 'ws-stranger'), 'Stranger');
    new WorkspaceManager(appDir).rememberWorkspacePath(stranger.root);
    expect(workspaceSecrets(base, stranger, { appDir }).get(key)).toBeUndefined();
    expect(
      missingSecrets(
        {
          ...stranger,
          id: stranger.id,
          root: stranger.root,
          workspace: stranger.workspace,
          listEnvironments: () => [{ id: 'development', name: 'Development', variables: [{ key: 'apiKey', value: '', enabled: true, secret: true }] }],
        },
        base,
      ).items,
    ).toHaveLength(1);
    // the known workspace reads it, and has its own copy from then on; the old name is not deleted
    const view = workspaceSecrets(base, known, { appDir });
    expect(view.get(key)).toBe('saved-by-0.60');
    await Promise.resolve();
    expect(base.get(key)).toBe('saved-by-0.60');
    expect(base.list().filter((n) => n.startsWith('scope.'))).toHaveLength(1);
    await base.set(key, 'changed-under-the-old-name-later');
    expect(view.get(key)).toBe('saved-by-0.60');
    // deleted here stays deleted here, though the old name still has a value
    await view.delete(key);
    expect(view.get(key)).toBeUndefined();
    expect(workspaceSecrets(base, known, { appDir }).list()).toEqual([]);
    expect(base.get(key)).toBe('changed-under-the-old-name-later');
    await view.set(key, 'new');
    expect(view.get(key)).toBe('new');
    known.close();
    stranger.close();
  });

  it('TESTPION_SECRET_ENV_* names keep working, for any workspace', () => {
    const appDir = app('app-3');
    const ws = WorkspaceStore.create(join(tmp.dir, 'ws-ci'), 'CI');
    const vault = new MemorySecretStore({ scoped: true });
    const cli = new ChainSecretStore([new EnvSecretStore({ TESTPION_SECRET_ENV_DEVELOPMENT_APIKEY: 'from-the-pipeline' }), readOnlySecrets(vault)]);
    expect(workspaceSecrets(cli, ws, { appDir }).get(key)).toBe('from-the-pipeline');
    // a pipeline that passes every secret never writes the list of workspaces
    expect(existsSync(join(appDir, SECRET_SCOPES_FILE))).toBe(false);
    expect(workspaceSecrets(cli, ws, { appDir }).get(secretKeys.envVar('development', 'other'))).toBeUndefined();
    ws.close();
  });

  it('a moved folder keeps its secrets; a copy of the folder starts without them', async () => {
    const appDir = app('app-4');
    const base = new MemorySecretStore({ scoped: true });
    const first = join(tmp.dir, 'ws-before-move');
    const a = WorkspaceStore.create(first, 'Moves');
    const id = a.id;
    await workspaceSecrets(base, a, { appDir }).set(key, 'sk-moves');
    a.close();
    const second = join(tmp.dir, 'ws-after-move');
    renameSync(first, second);
    const moved = WorkspaceStore.open(second);
    expect(moved.id).toBe(id);
    expect(workspaceSecrets(base, moved, { appDir }).get(key)).toBe('sk-moves');
    // a copy beside it (the same workspace id): another workspace
    const third = join(tmp.dir, 'ws-a-copy');
    cpSync(second, third, { recursive: true, filter: (p) => !/database\.sqlite/.test(p) });
    const copy = WorkspaceStore.open(third);
    expect(copy.id).toBe(id);
    expect(workspaceSecrets(base, copy, { appDir }).get(key)).toBeUndefined();
    expect(workspaceSecrets(base, moved, { appDir }).get(key)).toBe('sk-moves');
    moved.close();
    copy.close();
  });

  it('the engine, the environment editor and the checks read the same scoped secret', async () => {
    // (the app folder of the test run: TESTPION_HOME of vitest.config.ts)
    ensureSecretScopes();
    const base = new MemorySecretStore({ scoped: true });
    await base.set(key, 'another-workspaces-key'); // under the plain name, as an earlier version left it for some other workspace
    const ws = WorkspaceStore.create(join(tmp.dir, 'ws-engine'), 'Engine');
    ws.saveEnvironment({ id: 'development', name: 'Development', variables: [{ key: 'apiKey', value: '', enabled: true, secret: true }] });
    const before = createEngineContext({ store: ws, secrets: base, environment: 'development' });
    expect(before.vars.resolve('{{apiKey}}')).not.toContain('another-workspaces-key');
    await before.dispose();
    expect(missingSecrets(ws, base).items.map((i) => i.key)).toEqual(['apiKey']);
    await setEnvironmentVariables(ws, 'development', { apiKey: 'sk-this-workspace' }, { secrets: base });
    expect(base.get(key)).toBe('another-workspaces-key');
    const after = createEngineContext({ store: ws, secrets: base, environment: 'development' });
    expect(after.vars.resolve('{{apiKey}}')).toBe('sk-this-workspace');
    await after.dispose();
    expect(missingSecrets(ws, base).items).toEqual([]);
    ws.close();
  });
});

describe('a workspace id that cannot name a file', () => {
  it('is replaced by a safe name, the same on every open; ordinary ids stay', () => {
    for (const id of ['ws-veterinary-example', 'ws-mb0abc12345', 'My Workspace 1', 'équipe-été', 'a.b_c']) {
      expect(isSafeFileId(id), id).toBe(true);
      expect(safeFileName(id)).toBe(id);
    }
    for (const id of ['../secrets', 'a/b', 'a\\b', '..', '.', 'con', 'nul.txt', 'x:y', ' lead', 'trail.', '', 'a\u0000b', 'x'.repeat(101)]) {
      expect(isSafeFileId(id), JSON.stringify(id)).toBe(false);
      expect(isSafeFileId(safeFileName(id)), JSON.stringify(id)).toBe(true);
    }
    expect(safeFileName('../secrets')).toBe(safeFileName('../secrets'));
    expect(safeFileName('../secrets')).not.toBe(safeFileName('..\\secrets'));

    const dir = join(tmp.dir, 'unsafe-id');
    WorkspaceStore.create(dir, 'Unsafe').close();
    const file = join(dir, 'workspace.json');
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({ ...raw, id: '../secrets' }, null, 2));
    const a = WorkspaceStore.open(dir);
    expect(a.id).toBe(safeFileName('../secrets'));
    expect(isSafeFileId(a.id)).toBe(true);
    expect(a.warnings.join(' ')).toMatch(/cannot name files/);
    a.close();
    const b = WorkspaceStore.open(dir);
    expect(b.id).toBe(a.id);
    b.close();
    // an ordinary id is left exactly as it is
    writeFileSync(file, JSON.stringify({ ...raw, id: 'ws-kinds' }, null, 2));
    const c = WorkspaceStore.open(dir);
    expect(c.id).toBe('ws-kinds');
    expect(c.warnings).toEqual([]);
    c.close();
  });
});

describe('Semaphore with a limit that is not a number', () => {
  it('works as a limit of 1 instead of never starting anything', async () => {
    const { Semaphore } = await import('../../packages/core/src/util/concurrency.js');
    for (const make of [() => new Semaphore(Number.NaN), () => Object.assign(new Semaphore(4), {}).setLimit(Number.NaN), () => new Semaphore(undefined as unknown as number)]) {
      const made = make();
      const s = made instanceof Semaphore ? made : new Semaphore(Number('x'));
      const release = await Promise.race([s.acquire(), new Promise<undefined>((r) => setTimeout(() => r(undefined), 500))]);
      expect(release, 'acquire never resolved').toBeTypeOf('function');
      expect(s.inUse).toBe(1);
      release!();
    }
    const kept = new Semaphore(4);
    kept.setLimit(Number.NaN);
    const first = await kept.acquire();
    let second = false;
    void kept.acquire().then(() => (second = true));
    await new Promise((r) => setTimeout(r, 20));
    expect(second).toBe(false);
    first();
    await new Promise((r) => setTimeout(r, 20));
    expect(second).toBe(true);
    expect(new Semaphore(Infinity).inUse).toBe(0);
  });
});
