/** Secret values a team keeps in git, encrypted: storage/team-secrets.ts, storage/team-share.ts, `testpion secrets team`. */
import { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createEngineContext,
  defaultSettings,
  MemorySecretStore,
  missingSecrets,
  replaceTeamKey,
  secretKeys,
  shareSecrets,
  startTeamSecrets,
  TEAM_SECRETS_FILE,
  teamKeyHere,
  teamStatus,
  unlockTeamSecrets,
  unshareSecrets,
  workspaceSecrets,
  WorkspaceStore,
} from '../../packages/core/src/index.js';
import { runCli, tempDir } from '../helpers.js';

const clean: Array<() => void> = [];
afterEach(() => {
  delete process.env.TESTPION_TEAM_KEY;
  for (const c of clean.splice(0)) c();
});

function workspace() {
  const t = tempDir('tp-team-');
  const root = join(t.dir, 'ws');
  const store = WorkspaceStore.create(root, 'Shop');
  store.saveEnvironment({
    id: 'staging',
    name: 'Staging',
    variables: [
      { key: 'url', value: 'x' },
      { key: 'token', value: '', secret: true },
      { key: 'pin', value: '', secret: true },
    ],
  } as never);
  store.updateWorkspace({ variables: [{ key: 'signing', value: '', secret: true }] } as never);
  clean.push(() => (store.close(), t.cleanup()));
  return { dir: t.dir, root, store, file: join(root, TEAM_SECRETS_FILE) };
}
/** The clone a teammate has: the same files, nothing in their own secret store. */
function clone(from: { dir: string; root: string }, name = 'clone') {
  const root = join(from.dir, name);
  cpSync(from.root, root, { recursive: true });
  const store = WorkspaceStore.open(root);
  clean.unshift(() => store.close());
  return { root, store, secrets: new MemorySecretStore() };
}
const tokenIn = async (store: WorkspaceStore, secrets: MemorySecretStore, template = '{{token}}') => {
  const ctx = createEngineContext({ store, secrets, settings: defaultSettings(), environment: 'staging' });
  try {
    return ctx.vars.resolve(template);
  } finally {
    await ctx.dispose();
  }
};

describe('team secrets', () => {
  it('a value shared by one person is read by another who enters the key once', async () => {
    const w = workspace();
    const ann = new MemorySecretStore();
    await workspaceSecrets(ann, w.store).set(secretKeys.envVar('staging', 'token'), 'S3cret-token');
    await workspaceSecrets(ann, w.store).set(secretKeys.workspaceVar(w.store.id, 'signing'), 'sign-me');
    const key = await startTeamSecrets(w.store, ann);
    expect(await shareSecrets(w.store, ann, { environment: 'Staging' })).toEqual({ shared: ['token'], skipped: ['pin'] });
    await shareSecrets(w.store, ann, {});
    const text = readFileSync(w.file, 'utf8');
    expect(text).not.toMatch(/S3cret-token|sign-me|tpteam_/);
    expect(Object.keys(JSON.parse(text).secrets)).toEqual(['env.staging.token', 'globals.signing']);
    // sharing the same value again leaves the file as it is
    await shareSecrets(w.store, ann, { environment: 'staging', keys: ['token'] });
    expect(readFileSync(w.file, 'utf8')).toBe(text);

    const c = clone(w);
    expect(teamStatus(c.store, c.secrets)).toMatchObject({ exists: true, key: 'none' });
    expect(missingSecrets(c.store, c.secrets)).toMatchObject({ count: 3, teamKey: expect.stringContaining('The team shares 2 of them') });
    await expect(unlockTeamSecrets(c.store, c.secrets, 'tpteam_' + 'A'.repeat(43))).rejects.toThrow(/does not open/);
    await expect(unlockTeamSecrets(c.store, c.secrets, 'letmein')).rejects.toThrow(/not a team key/);
    expect(c.secrets.list()).toEqual([]);
    expect((await unlockTeamSecrets(c.store, c.secrets, ` ${key}\n`)).key).toBe('ok');
    expect(await tokenIn(c.store, c.secrets, '{{token}}/{{signing}}')).toBe('S3cret-token/sign-me');
    expect(missingSecrets(c.store, c.secrets)).toMatchObject({ count: 1, items: [{ key: 'pin' }] });
    expect(missingSecrets(c.store, c.secrets).teamKey).toBeUndefined();
    // the team key itself is no variable of the workspace, and a value of one's own wins
    expect(teamKeyHere(c.store, c.secrets)).toBe(key);
    await workspaceSecrets(c.secrets, c.store).set(secretKeys.envVar('staging', 'token'), 'mine');
    expect(await tokenIn(c.store, c.secrets)).toBe('mine');
  });

  it('a value moved under another name, a changed one and a broken file give nothing, and status says why', async () => {
    const w = workspace();
    const ann = new MemorySecretStore();
    await workspaceSecrets(ann, w.store).set(secretKeys.envVar('staging', 'token'), 'S3cret-token');
    const key = await startTeamSecrets(w.store, ann);
    await shareSecrets(w.store, ann, { environment: 'staging', keys: ['token'] });
    const c = clone(w);
    process.env.TESTPION_TEAM_KEY = key; // a pipeline: nothing is stored
    const file = join(c.root, TEAM_SECRETS_FILE);
    const d = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({ ...d, secrets: { ...d.secrets, 'env.staging.pin': d.secrets['env.staging.token'] } }));
    const s = workspaceSecrets(c.secrets, c.store);
    expect(s.get('env.staging.token')).toBe('S3cret-token');
    expect(s.get('env.staging.pin')).toBeUndefined();
    expect(s.get('env.staging.constructor')).toBeUndefined();
    writeFileSync(file, `<<<<<<< HEAD\n${JSON.stringify(d)}\n=======\n{}\n>>>>>>> x\n`);
    expect(s.get('env.staging.token')).toBeUndefined();
    expect(teamStatus(c.store, c.secrets)).toMatchObject({ key: 'damaged', why: expect.stringContaining('merge conflict') });
    await expect(shareSecrets(c.store, c.secrets, { environment: 'staging' })).resolves.toEqual({ shared: [], skipped: ['token', 'pin'] });
  });

  it('a new key closes the file to the old one; removing a value keeps it on this computer', async () => {
    const w = workspace();
    const ann = new MemorySecretStore();
    await workspaceSecrets(ann, w.store).set(secretKeys.envVar('staging', 'token'), 'S3cret-token');
    const old = await startTeamSecrets(w.store, ann);
    await shareSecrets(w.store, ann, { environment: 'staging', keys: ['token'] });
    const c = clone(w);
    await unlockTeamSecrets(c.store, c.secrets, old);
    const { key, secrets } = await replaceTeamKey(w.store, ann);
    expect([key === old, secrets]).toEqual([false, 1]);
    cpSync(w.file, join(c.root, TEAM_SECRETS_FILE)); // the pull
    expect(teamStatus(c.store, c.secrets).key).toBe('wrong');
    expect(await tokenIn(c.store, c.secrets).catch(() => 'unset')).not.toBe('S3cret-token');
    await unlockTeamSecrets(c.store, c.secrets, key);
    expect(await unshareSecrets(c.store, c.secrets, { environment: 'staging', keys: ['token'] })).toEqual({ removed: ['token'] });
    expect(await tokenIn(c.store, c.secrets)).toBe('S3cret-token');
    // a variable that is gone leaves its value behind until it is removed
    const env = w.store.getEnvironment('staging')!;
    w.store.saveEnvironment({ ...env, variables: env.variables.filter((v) => v.key !== 'token') });
    expect(teamStatus(w.store, ann).leftOver).toEqual(['env.staging.token']);
    expect(await unshareSecrets(w.store, ann, { leftOver: true })).toEqual({ removed: ['env.staging.token'] });
  });

  it('on the command line: init, share, a pipeline with the key in a variable; no value is ever printed', async () => {
    const w = workspace();
    const home = join(w.dir, 'home');
    const env = { TESTPION_VAULT_PASSPHRASE: 'for the test' };
    const cli = (args: string[], more: Record<string, string> = {}, at = home) => runCli([...args, '-w', w.root], { home: at, env: { ...env, ...more } });
    const init = await cli(['secrets', 'team', 'init', '--json']);
    expect(init.status, init.err).toBe(0);
    const key = JSON.parse(init.out).data.key as string;
    const shared = await cli(['secrets', 'team', 'share', '-e', 'staging', '--json'], { TESTPION_SECRET_ENV_STAGING_TOKEN: 'S3cret-token' });
    expect(JSON.parse(shared.out).data, shared.err).toEqual({ shared: ['token'], skipped: ['pin'] });
    expect(existsSync(w.file)).toBe(true);
    const other = join(w.dir, 'ci');
    const closed = await cli(['secrets', 'team', 'status'], {}, other);
    expect([closed.status, closed.out]).toEqual([1, expect.stringContaining('not on this computer')]);
    const open = await cli(['secrets', 'team', 'status'], { TESTPION_TEAM_KEY: key }, other);
    expect([open.status, open.out]).toEqual([0, expect.stringMatching(/opens here \(TESTPION_TEAM_KEY\)[\s\S]*shared {2}Staging: token/)]);
    const missing = await cli(['secrets', '--missing', '--json'], { TESTPION_TEAM_KEY: key }, other);
    expect(missing.out).not.toContain('"token"');
    const unlock = await cli(['secrets', 'team', 'unlock', '--from-env', 'K'], { K: key }, other);
    expect(unlock.status, unlock.err).toBe(0);
    expect((await cli(['secrets', 'team', 'key'], {}, other)).out.trim()).toBe(key);
    for (const r of [init, shared, closed, open, missing, unlock]) expect(r.out + r.err).not.toContain('S3cret-token');
  }, 120_000);
});
