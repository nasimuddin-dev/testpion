// `testpion mock up` and `--simulation`: the group of mocks from the command line; and `mcp-server` ends with its client.
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WorkspaceManager, type Collection } from '../../packages/core/src/index.js';
import { windowsCommand } from '../../packages/cli/src/child-command.js';
import { addressEnvironment } from '../../packages/cli/src/commands/mock-up.js';
import { JSON_MEANS_JSONL } from '../../packages/cli/src/contract.js';
import { cliPath, runCli, tempDir } from '../helpers.js';

const tmp = tempDir('tp-simulation-cli-');
const home = join(tmp.dir, 'home');
const ws = join(tmp.dir, 'ws');
const run = (...args: string[]) => runCli(args, { home, cwd: ws });

beforeAll(() => {
  const store = new WorkspaceManager(home).create('Shop', ws);
  store.saveCollection({ schemaVersion: '1.0', id: 'pay', name: 'Payments', version: 1, variables: [], updatedAt: '', items: [{ kind: 'http', id: 'r', name: 'Read payment', request: { method: 'GET', url: '{{paymentsUrl}}/payments/1' }, checks: [{ type: 'status', equals: 200 }], examples: [{ id: 'e', name: 'Paid', status: 200, headers: [], body: '{"paid":true}' }] }] } as unknown as Collection);
  store.close();
  mkdirSync(join(ws, 'mocks'), { recursive: true });
  mkdirSync(join(ws, 'tests'), { recursive: true });
  writeFileSync(join(ws, 'mocks', 'shop.simulation.yaml'), 'name: The shop\nservices:\n  - { name: payments, collection: Payments }\n  - { name: ship, real: "https://ship.example.com" }\n');
  writeFileSync(join(ws, 'mocks', 'bad.simulation.yaml'), 'services: [{ name: a, collection: Nope }]\n');
  writeFileSync(join(ws, 'tests', 'pay.yaml'), 'name: Pay\ntests:\n  - name: paid\n    type: http\n    request: { method: GET, url: "{{paymentsUrl}}/payments/1" }\n    checks:\n      - { type: status, equals: 200 }\n      - { type: json-path, path: $.paid, expected: true }\n');
});
afterAll(() => tmp.cleanup());

/** Start the CLI and read lines until `until` accepts one; the process is ended after `use`. */
async function started<T>(args: string[], use: (line: string, p: ReturnType<typeof spawn>) => Promise<T>): Promise<T> {
  const p = spawn(process.execPath, [cliPath, ...args], { cwd: ws, env: { ...process.env, NO_COLOR: '1', TESTPION_HOME: home } });
  try {
    const line = await new Promise<string>((ok, fail) => {
      let out = '';
      p.stdout.on('data', (d) => ((out += d), out.includes('\n') && ok(out.slice(0, out.indexOf('\n')))));
      p.on('close', (code) => fail(new Error(`ended with ${code}: ${out}`)));
    });
    return await use(line, p);
  } finally {
    p.kill();
  }
}

describe('simulations on the command line', () => {
  it('a run, a collection run and one request get the addresses of the mocks, which stop afterwards', async () => {
    const [test, collection, send, without] = await Promise.all([run('test', 'tests/pay.yaml', '--simulation', 'shop'), run('run-collection', 'Payments', '--simulation', 'The shop'), run('send', 'Payments/Read payment', '--simulation', 'shop', '--json'), run('test', 'tests/pay.yaml')]);
    expect([test.status, test.err], test.out).toEqual([0, expect.stringContaining('Simulation: The shop')]);
    expect(collection.status, collection.out + collection.err).toBe(0);
    expect(send.status, send.out + send.err).toBe(0);
    expect(send.out).toContain('paid');
    expect(send.err).not.toContain('Simulation:');
    expect(without.status).not.toBe(0); // the variable is the simulation's
  }, 60_000);

  it('a --var of the person counts before the address of the simulation', async () => {
    const r = await run('send', 'Payments/Read payment', '--simulation', 'shop', '--var', 'paymentsUrl=http://127.0.0.1:9');
    expect(r.status).not.toBe(0);
  }, 60_000);

  it('mock up lists them, starts one with its variables on the first line, and says what is wrong with exit 2', async () => {
    const [list, unknown, bad] = await Promise.all([run('mock', 'up'), run('mock', 'up', 'nope'), run('test', '--simulation', 'bad')]);
    expect(list.out).toMatch(/The shop mocks\/shop\.simulation\.yaml/);
    expect(list.out).toContain('{{paymentsUrl}}');
    expect([unknown.status, unknown.err]).toEqual([2, expect.stringMatching(/No simulation "nope"[\s\S]*The shop/)]);
    expect([bad.status, bad.err]).toEqual([2, expect.stringContaining('"a" can\'t start: There is no collection "Nope"')]);
    expect(JSON_MEANS_JSONL.has('mock up')).toBe(true);
    await started(['mock', 'up', 'shop', '--json'], async (line) => {
      const { type, data } = JSON.parse(line) as { type: string; data: { variables: Record<string, string> } };
      expect([type, Object.keys(data.variables)]).toEqual(['listening', ['paymentsUrl', 'shipUrl']]);
      expect(await (await fetch(`${data.variables.paymentsUrl}/payments/1`)).json()).toEqual({ paid: true });
    });
  }, 60_000);
});

describe('mock up <name> -- <command>', () => {
  // prints what it was given, asks the service, and ends with a code of its own
  const script = `const [, , a, b] = process.argv; fetch(process.env.PAYMENTS_URL + '/payments/1').then((r) => r.json()).then((j) => { console.log(JSON.stringify({ a, b, paid: j.paid, same: process.env.paymentsUrl === process.env.PAYMENTS_URL, ship: process.env.SHIP_URL })); process.exitCode = 7; });`;
  beforeAll(() => {
    writeFileSync(join(ws, 'client.cjs'), script);
    writeFileSync(join(ws, 'tool.cmd'), `@"${process.execPath}" "%~dp0client.cjs" %*\r\n`);
  });

  it('runs it with the addresses, leaves stdout to it, stops the services and ends with its exit code', async () => {
    const r = await run('mock', 'up', 'shop', '--', process.execPath, 'client.cjs', '--json', 'at {{paymentsUrl}} {{other}}');
    expect(r.status, r.err).toBe(7);
    const said = JSON.parse(r.out) as Record<string, unknown>;
    expect(said).toMatchObject({ a: '--json', paid: true, same: true, ship: 'https://ship.example.com' });
    const url = /^at (http:\/\/127\.0\.0\.1:\d+) \{\{other\}\}$/.exec(String(said.b))?.[1];
    expect(url).toBeTruthy();
    expect(r.err).toMatch(/Simulation: The shop[\s\S]*PAYMENTS_URL, SHIP_URL[\s\S]*payments answered 1/);
    await expect(fetch(`${url}/payments/1`)).rejects.toThrow();
  }, 60_000);

  it('a program that is not there, and --json beside a command, are configuration errors', async () => {
    const [none, json, quiet] = await Promise.all([run('mock', 'up', 'shop', '--', 'no-such-program-here'), run('mock', 'up', 'shop', '--json', '--', 'node', '-v'), run('mock', 'up', 'shop', '-q', '--', process.execPath, '-v')]);
    expect([none.status, none.err]).toEqual([2, expect.stringContaining('The program "no-such-program-here" was not found')]);
    expect([json.status, json.err + json.out]).toEqual([2, expect.stringContaining('--json and a command')]);
    expect([quiet.status, quiet.out.trim(), quiet.err.trim()]).toEqual([0, process.version, '']);
  }, 60_000);

  it.runIf(process.platform === 'win32')('a batch file (npm, npx) gets its arguments as they were typed', async () => {
    for (const [a, b] of [
      ['a b', '100%PATH%'],
      ['x & echo no', 'q "in" q'],
      ['^caret|pipe', 'end\\'],
    ]) {
      const r = await run('mock', 'up', 'shop', '-q', '--', '.\\tool', a!, b!);
      expect([r.status, r.err], r.out).toEqual([7, '']);
      expect(JSON.parse(r.out)).toMatchObject({ a, b, paid: true });
    }
  }, 60_000);

  it('only a name that says it is an address becomes an environment variable', () => {
    expect(addressEnvironment({ paymentsUrl: 'http://a', 'ship.host': 'b:1', OPENAI_BASE_URL: 'http://c', NODE_OPTIONS: '--require=./x.js', HTTPS_PROXY: 'http://d', PATH: 'e', curl: 'f' })).toEqual({
      env: { paymentsUrl: 'http://a', PAYMENTS_URL: 'http://a', SHIP_HOST: 'b:1', OPENAI_BASE_URL: 'http://c' },
      left: ['NODE_OPTIONS', 'HTTPS_PROXY', 'PATH', 'curl'],
    });
  });

  it.runIf(process.platform === 'win32')('Windows: a program directly, a batch file through cmd.exe, nothing for what is not there', () => {
    expect(windowsCommand('node', ['-v'])).toEqual({ file: expect.stringMatching(/node\.exe$/i), args: ['-v'] });
    expect(windowsCommand('npm', ['test'])).toMatchObject({ file: expect.stringMatching(/cmd\.exe$/i), verbatim: true });
    expect(windowsCommand('no-such-program-here', [])).toBeUndefined();
    expect(() => windowsCommand('npm', ['a\nb'])).toThrow(/line break/);
  });
});

describe('mcp-server', () => {
  it('ends when its client is gone, also with a simulation and a capture running', async () => {
    const p = spawn(process.execPath, [cliPath, 'mcp-server', '-w', ws], { cwd: ws, env: { ...process.env, TESTPION_HOME: home } });
    const ended = new Promise<string>((ok) => p.on('exit', () => ok('ended')));
    try {
      const answers = new Map<number, (v: string) => void>();
      let out = '';
      p.stdout.on('data', (d) => {
        out += d;
        for (let i; (i = out.indexOf('\n')) >= 0; out = out.slice(i + 1)) answers.get((JSON.parse(out.slice(0, i)) as { id: number }).id)?.(out.slice(0, i));
      });
      let id = 0;
      const ask = (method: string, params: unknown) => new Promise<string>((ok) => (answers.set(++id, ok), p.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)));
      await ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
      p.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      expect(await ask('tools/call', { name: 'simulation', arguments: { action: 'start', name: 'shop' } })).toContain('paymentsUrl');
      expect(await ask('tools/call', { name: 'debugger_capture', arguments: { action: 'start' } })).toContain('127.0.0.1');
      p.stdin.end();
      expect(await Promise.race([ended, new Promise((ok) => setTimeout(() => ok('still running'), 10_000))])).toBe('ended');
    } finally {
      p.kill();
    }
  }, 60_000);
});

describe('mock up --fail-on-early-retry', () => {
  // sends one more request than the limit allows, then the refused one again: at once, or after the wait it was told
  const client = `const get = () => fetch(process.env.PAYMENTS_URL + '/payments/1'); (async () => { await get(); const no = await get(); if (process.argv[2] === 'wait') await new Promise((ok) => setTimeout(ok, Number(no.headers.get('retry-after')) * 1000)); console.log((await get()).status); })();`;
  beforeAll(() => {
    writeFileSync(join(ws, 'retry.cjs'), client);
    writeFileSync(join(ws, 'mocks', 'limited.simulation.yaml'), 'services: [{ name: payments, collection: Payments, faults: { rateLimit: 1/2s } }]\n');
  });
  const up = (name: string, flags: string[], ...command: string[]) => run('mock', 'up', name, ...flags, ...(command.length ? ['--', process.execPath, ...command] : []));

  it('fails a command whose client did not wait, and only then', async () => {
    const [hasty, patient, told, noLimit, noCommand] = await Promise.all([
      up('limited', ['--fail-on-early-retry'], 'retry.cjs'),
      up('limited', ['--fail-on-early-retry'], 'retry.cjs', 'wait'),
      up('limited', [], 'retry.cjs'),
      up('shop', ['--fail-on-early-retry'], 'retry.cjs'),
      up('limited', ['--fail-on-early-retry']),
    ]);
    expect([hasty.status, hasty.out.trim(), hasty.err]).toEqual([1, '429', expect.stringContaining('payments: 1 request came again before Retry-After was over')]);
    expect([patient.status, patient.out.trim()], patient.err).toEqual([0, '200']);
    expect(patient.err).not.toContain('came again');
    expect([told.status, told.err]).toEqual([0, expect.stringContaining('came again before Retry-After was over')]);
    expect([noLimit.status, noLimit.err]).toEqual([2, expect.stringContaining('has a rate limit')]);
    expect([noCommand.status, noCommand.err]).toEqual([2, expect.stringContaining('needs a command')]);
  }, 60_000);
});

it('an .http file brings its WebSocket and gRPC requests into the workspace, and the export writes them again', async () => {
  const file = join(ws, 'calls.http');
  writeFileSync(file, '### Orders\nGRAPHQL https://x.test/graphql\n\n{ orders { id } }\n\n### Chat\nWEBSOCKET ws://localhost:1/chat\n\nhello\n===\nbye\n\n### Greet\nGRPC localhost:1/a.B/C\n\n{"n":1}\n');
  const made = await run('import', file, '-w', ws, '--apply');
  expect(made.status, made.err).toBe(0);
  const out = await run('export', 'calls', '-f', 'http', '-w', ws);
  expect(out.status, out.err).toBe(0);
  expect(out.out).toContain('X-REQUEST-TYPE: GraphQL\n\n{ orders { id } }');
  expect(out.out).toMatch(/### Chat\nWEBSOCKET ws:\/\/localhost:1\/chat\n\nhello\n===\nbye\n/);
  expect(out.out).toMatch(/### Greet\nGRPC localhost:1\/a\.B\/C\n\n\{"n":1\}\n/);
}, 60_000);
