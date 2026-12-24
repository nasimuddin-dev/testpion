import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
// @ts-expect-error a plain JavaScript helper
import { startOAuthMcp } from '../helpers-oauth-mcp.mjs';

let dir: string;
let srv: Awaited<ReturnType<typeof startOAuthMcp>>;
beforeAll(async () => {
  srv = await startOAuthMcp();
  dir = mkdtempSync(join(tmpdir(), 'tp-signin-'));
  mkdirSync(join(dir, 'ws', 'environments'), { recursive: true });
  writeFileSync(join(dir, 'ws', 'workspace.json'), JSON.stringify({ schemaVersion: '1.0', id: 'signin-ws', name: 'Sign in', variables: [{ key: 'mcpUrl', value: srv.url, enabled: true }] }));
  writeFileSync(join(dir, 'ws', 'mcp-servers.json'), JSON.stringify({ schemaVersion: '1.0', servers: [{ id: 'protected', name: 'Protected', transport: 'streamable-http', url: '{{mcpUrl}}' }] }));
});
afterAll(async () => {
  await srv?.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

/** Runs the CLI; the address it prints is opened as a browser would. */
const run = (...args: string[]) =>
  new Promise<{ code: number | null; out: string; err: string }>((done) => {
    const p = spawn(process.execPath, [resolve('packages/cli/bin/testpion.js'), 'mcp', '--server', 'Protected', '-w', join(dir, 'ws'), '--json', ...args], { env: { ...process.env, TESTPION_HOME: join(dir, 'home'), TESTPION_VAULT_PASSPHRASE: 'a test passphrase' } });
    let out = '';
    let err = '';
    let opened = false;
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => {
      err += d;
      const url = /^http:\S+\/authorize\S+/m.exec(err)?.[0];
      if (url && err.endsWith('\n') && !opened) void ((opened = true), fetch(url));
    });
    p.on('close', (code) => done({ code, out, err }));
  });

it('signs in once, keeps it encrypted in the vault, renews it for the next command, signs out', async () => {
  const first = await run();
  expect(first.code).not.toBe(0);
  expect(first.out + first.err).toMatch(/--sign-in/);

  const signed = await run('--sign-in');
  expect(signed.err).toMatch(/Signed in/);
  expect(JSON.parse(signed.out).data.tools.map((t: { name: string }) => t.name)).toEqual(['whoami']);
  expect(readFileSync(join(dir, 'home', 'secrets.vault.json'), 'utf8')).not.toMatch(/at-|rt-/);

  // the access token ended: this command renews it, and what it got is kept for the one after
  srv.expire();
  expect((await run('--call', 'whoami')).code).toBe(0);
  srv.expire();
  expect(JSON.parse((await run('--call', 'whoami')).out).data.content[0].text).toBe('signed in');
  expect(srv.seen.authorize).toHaveLength(1);

  expect(JSON.parse((await run('--sign-out')).out).data).toMatchObject({ signedOut: true });
  expect((await run()).code).not.toBe(0);
}, 90_000);
