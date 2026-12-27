import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { copyExample, runCli, runCliSync, tempDir, cliData } from '../helpers.js';

// Every CLI command answers --help (exit 0, a usage line), and the commands that read a workspace answer --json with
// the shape a script or an agent relies on, against a copy of the examples workspace and no network.
let tmp: ReturnType<typeof tempDir>;
let dir: string;
let ws: string;
const run = (args: string[]) => runCliSync(args, { cwd: dir, home: join(dir, 'home'), timeout: 60_000 });
const json = (args: string[]) => {
  const r = run(args);
  expect(r.status, `${args.join(' ')}: ${r.err}`).toBe(0);
  expect(() => cliData(r.out), `${args.join(' ')} printed no JSON: ${r.out.slice(0, 200)}`).not.toThrow();
  return cliData(r.out) as Record<string, unknown>;
};

beforeAll(() => {
  tmp = tempDir('tp-cli-smoke-');
  dir = tmp.dir;
  ws = copyExample('veterinary-workspace', join(dir, 'vet'));
});
afterAll(() => tmp.cleanup());

describe('CLI smoke', () => {
  it('every command answers --help', async () => {
    const top = run(['--help']);
    expect(top.status).toBe(0);
    const commands = [...top.out.matchAll(/^  ([a-z][\w-]*)/gm)].map((m) => m[1]!).filter((c) => c !== 'help');
    expect(commands.length).toBeGreaterThan(40);
    // all at once: sixty processes, a second each
    const results = await Promise.all(commands.map((c) => runCli([c, '--help'], { cwd: dir, home: join(dir, 'home') }).then((r) => ({ c, r }))));
    const broken = results.filter(({ r }) => r.status !== 0 || !/Usage:/.test(r.out));
    expect(broken.map(({ c, r }) => `${c}: ${r.err.slice(0, 120)}`)).toEqual([]);
  }, 120_000);

  it('the workspace readers answer --json', () => {
    expect(json(['doctor', '--json'])).toHaveProperty('checks');
    const info = JSON.parse(run(['agent-info', '-w', ws]).out) as Record<string, unknown>;
    expect(info).toMatchObject({ schemaVersion: 1, workspace: { name: 'Veterinary API (example)' } });
    expect(info).toHaveProperty('commands.mcpServer');
    expect(json(['collections', '-w', ws, '--json'])).toBeInstanceOf(Array);
    expect(json(['requests', 'Veterinary API', '-w', ws, '--json'])).toBeInstanceOf(Array);
    expect(json(['datasets', '-w', ws, '--json'])).toBeInstanceOf(Array);
    expect(json(['lint-tests', '-w', ws, '--json'])).toHaveProperty('files');
    expect(json(['lint', 'Veterinary API', '-w', ws, '--json'])).toBeDefined();
    expect(json(['vars', 'usages', 'baseUrl', '-w', ws, '--json'])).toBeDefined();
    expect(json(['item', 'comment', 'open', '-w', ws, '--json'])).toEqual({ open: [] });
    expect(json(['openapi-lint', 'specs/veterinary-api.yaml', '-w', ws, '--json'])).toBeDefined();
    expect(json(['openapi-ops', 'specs/veterinary-api.yaml', '-w', ws, '--json'])).toBeDefined();
    expect(json(['storage', '-w', ws, '--json'])).toBeDefined();
    expect(json(['attention', '-w', ws, '--json'])).toBeDefined();
    expect(json(['monitor', 'list', '-w', ws, '--json'])).toBeDefined();
    expect(json(['history', 'list', '-w', ws, '--json'])).toBeDefined();
  }, 120_000);

  it('an unknown History kind is a validation error listing the kinds, not an empty list', () => {
    expect(json(['history', 'list', '-w', ws, '--kind', 'capture', '--json'])).toBeDefined();
    const r = run(['history', 'list', '-w', ws, '--kind', 'bogus', '--json']);
    expect(r.status).toBe(2);
    const env = JSON.parse(r.out) as { status: string; errors: Array<{ code: string; message: string; hint?: string }> };
    expect(env.status).toBe('error');
    expect(env.errors[0]).toMatchObject({ code: 'ValidationError', message: expect.stringContaining('bogus') });
    expect(env.errors[0]!.hint).toMatch(/http, graphql, grpc, mcp, llm, websocket, capture/);
  }, 60_000);

  it('generators write where they say, and a dry request is linted, not sent', () => {
    const flows = json(['integration-suite', 'specs/veterinary-api.yaml', '-w', ws, '--json']);
    expect(flows).toMatchObject({ resources: ['patient'] });
    expect((flows.written as Array<{ path: string }>).map((f) => f.path)).toContain('tests/veterinary-api-integration.suite.yaml');
    const tests = json(['tests-from-spec', 'specs/veterinary-api.yaml', '-w', ws, '--json']);
    expect((tests.written as unknown[]).length).toBeGreaterThan(0);
    const jwt = json(['jwt', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ2ZXQiLCJleHAiOjQxMDI0NDQ4MDB9.c2ln', '--json']);
    expect(jwt).toHaveProperty('payload.sub', 'vet');
    expect(jwt).not.toHaveProperty('signature');
    // with a key: the verdict, and exit 1 when the signature is not valid; a secret is not taken as an argument
    const head = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ2ZXQiLCJleHAiOjQxMDI0NDQ4MDB9';
    const signed = `${head}.${createHmac('sha256', 'vet-secret').update(head).digest('base64url')}`;
    const keyFile = join(dir, 'jwt-secret.txt');
    writeFileSync(keyFile, 'vet-secret\n');
    expect(json(['jwt', signed, '--key', `@${keyFile}`, '--json'])).toMatchObject({ payload: { sub: 'vet' }, signature: { valid: true, algorithm: 'HS256' } });
    writeFileSync(keyFile, 'another');
    const forged = run(['jwt', signed, '--key', `@${keyFile}`]);
    expect(forged.status).toBe(1);
    expect(forged.out).toContain('does not match the shared secret');
    const typed = run(['jwt', signed, '--key', 'vet-secret']);
    expect(typed.status).toBe(2);
    expect(typed.err).toContain('--key-env');
    expect(typed.err).not.toContain('vet-secret');
    expect(run(['jwt', signed, '--key-env', 'TP_NO_SUCH_VARIABLE']).status).toBe(2);
  }, 120_000);

  it('a wrong argument is a configuration error (exit 2) with a message, never a stack trace', () => {
    const r = run(['run', '-w', ws, '--suite', 'no-such-suite', '-o', join(dir, 'out')]);
    expect(r.status).toBe(2);
    expect(r.err).toMatch(/no-such-suite|suite/i);
    expect(r.err).not.toMatch(/at .*\.js:\d+/);
  });
});
