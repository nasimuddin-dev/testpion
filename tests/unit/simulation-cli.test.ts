// `testpion mock up` and `--simulation`: the group of mocks from the command line; and `mcp-server` ends with its client.
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WorkspaceManager, type Collection } from '../../packages/core/src/index.js';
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
