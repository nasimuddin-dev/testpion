/**
 * Review of 2026-12-17, the built command line (needs `npm run build` of the CLI): `load` answers as JSON like every
 * command while `--json <file>` keeps writing the file; a stopped load test says so and exits 3; wrong numbers,
 * reporters and headers are exit code 2 before anything is sent.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { cliData, cliPath, runCli, tempDir } from '../helpers.js';

const t = tempDir('tp-review-cli-load-');
const home = join(t.real, 'home');
let server: Server;
let base = '';
let hits = 0;

beforeAll(async () => {
  server = createServer((_req, res) => {
    hits++;
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise((r) => server.close(r));
  t.cleanup();
});

const load = (...more: string[]) => runCli(['load', ...more, '--vus', '1', '--duration', '1'], { cwd: t.real, home });

describe('testpion load as JSON', () => {
  it('--json alone prints one envelope whose data is the final metrics', async () => {
    const r = await load(`${base}/x`, '--json');
    expect(r.status).toBe(0);
    const data = cliData<{ requests: number; latency: { p95: number }; series: unknown[]; source: string }>(r.out);
    expect(data.requests).toBeGreaterThan(0);
    expect(data.latency.p95).toBeGreaterThanOrEqual(0);
    expect(data.source).toBe(`GET ${base}/x`);
  });

  it('--json just before the URL is the envelope too, not a file named like the URL', async () => {
    const r = await load('--json', `${base}/x`);
    expect(r.status).toBe(0);
    expect(cliData<{ requests: number }>(r.out).requests).toBeGreaterThan(0);
  });

  it('--json <file> writes the file as before, and prints for people', async () => {
    const r = await load(`${base}/x`, '--json', 'results.json');
    expect(r.status).toBe(0);
    const saved = JSON.parse(readFileSync(join(t.real, 'results.json'), 'utf8')) as { requests: number; virtualUsers: number };
    expect(saved.requests).toBeGreaterThan(0);
    expect(saved.virtualUsers).toBe(1);
    expect(() => JSON.parse(r.out)).toThrow();
    expect(r.out).toMatch(/requests|Requests/);
  });

  it('--jsonl prints a snapshot line while it runs, then the envelope with the metrics', async () => {
    const r = await runCli(['load', `${base}/x`, '--vus', '1', '--duration', '2', '--jsonl'], { cwd: t.real, home });
    expect(r.status).toBe(0);
    const lines = r.out
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { type: string; command: string; data: { requests: number; elapsedSec?: number } });
    expect(lines.filter((l) => l.type === 'snapshot').length).toBeGreaterThan(0);
    expect(lines.find((l) => l.type === 'snapshot')!.data.elapsedSec).toBeGreaterThan(0);
    const last = lines[lines.length - 1]!;
    expect(last.type).toBe('result');
    expect(last.data.requests).toBeGreaterThan(0);
  });

  it('--from answers the same way', async () => {
    expect(existsSync(join(t.real, 'results.json'))).toBe(true);
    const r = await runCli(['load', '--from', 'results.json', '--json'], { cwd: t.real, home });
    expect(r.status).toBe(0);
    expect(cliData<{ requests: number }>(r.out).requests).toBeGreaterThan(0);
  });

  it('load agent --json prints its pairing code at once', async () => {
    const p = spawn(process.execPath, [cliPath, 'load', 'agent', '--port', '0', '--json'], { cwd: t.real, env: { ...process.env, NO_COLOR: '1', TESTPION_HOME: home } });
    try {
      const line = await new Promise<string>((resolve, reject) => {
        let out = '';
        const timer = setTimeout(() => reject(new Error(`no line on stdout: ${out}`)), 20_000);
        p.stdout.on('data', (d) => {
          out += d;
          if (out.includes('\n')) (clearTimeout(timer), resolve(out.split('\n')[0]!));
        });
        p.on('close', () => (clearTimeout(timer), reject(new Error('the agent ended'))));
      });
      const e = JSON.parse(line) as { type: string; data: { port: number; code: string; fingerprint: string } };
      expect(e.type).toBe('listening');
      expect(e.data.port).toBeGreaterThan(0);
      expect(e.data.code).toContain('.');
    } finally {
      p.kill();
    }
  });
});

describe('a load test that is stopped', () => {
  // (Windows has no signals to send to another process: kill() ends it at once, with no handler)
  it.skipIf(process.platform === 'win32')('on SIGTERM: prints the part that ran as cancelled, exit code 3', async () => {
    const p = spawn(process.execPath, [cliPath, 'load', `${base}/x`, '--vus', '1', '--duration', '30', '--json'], { cwd: t.real, env: { ...process.env, NO_COLOR: '1', TESTPION_HOME: home } });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    const before = hits;
    while (hits === before) await new Promise((r) => setTimeout(r, 100));
    p.kill('SIGTERM');
    const status = await new Promise<number | null>((r) => p.on('close', r));
    expect(status).toBe(3);
    const e = JSON.parse(out) as { status: string; data: { stopped?: { reason: string }; requests: number }; errors: Array<{ message: string }> };
    expect(e.data.stopped).toEqual({ reason: 'cancelled' });
    expect(e.data.requests).toBeGreaterThan(0);
    expect(e.errors[0]!.message).toMatch(/stopped before its end/);
  });
});

describe('what is typed is checked before anything is sent', () => {
  const exit2 = async (args: string[], message: RegExp) => {
    const before = hits;
    const r = await runCli([...args, '--json'], { cwd: t.real, home });
    expect(r.status, args.join(' ')).toBe(2);
    const e = JSON.parse(r.out) as { status: string; errors: Array<{ message: string }> };
    expect(e.errors[0]!.message).toMatch(message);
    expect(hits).toBe(before);
  };

  it('numbers, reporters and headers', async () => {
    await exit2(['test', '-c', 'abc'], /--concurrency is a whole number/);
    await exit2(['test', '--timeout', '30s'], /--timeout is a whole number/);
    await exit2(['test', '-r', 'xunit'], /Unknown reporter: xunit/);
    await exit2(['send', `${base}/x`, '-H', 'Authorization Bearer abc'], /--header is "Name: value"/);
  });
});
