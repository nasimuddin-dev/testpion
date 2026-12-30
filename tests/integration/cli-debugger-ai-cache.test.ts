import { spawn } from 'node:child_process';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { cliPath, runCliSync, tempDir } from '../helpers.js';

// `testpion debugger capture --cache-ai <name> [--cached-only]` and `testpion debugger answers`: a question goes to the model once,
// a CI run never asks it; the line `stop` on standard input ends the capture as Ctrl+C does. The model is a server of this test.
let tmp: ReturnType<typeof tempDir>;
let model: Server;
let url = '';
let asked = 0;
const env = () => ({ ...process.env, CI: '1', TESTPION_HOME: join(tmp.dir, 'home') });
const run = (args: string[]) => runCliSync(args, { cwd: tmp.dir, home: join(tmp.dir, 'home'), env: { CI: '1' }, timeout: 60_000 });
const answers = (...more: string[]) => JSON.parse(run(['debugger', 'answers', 'agent', '-w', 'cache', '--json', ...more]).out).data as { answers: Array<{ key: string; question: string }>; forgotten: number };

beforeAll(async () => {
  tmp = tempDir('tp-cli-ai-cache-');
  model = createServer((q, r) => void q.resume().on('end', () => r.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ model: 'gpt-4o', choices: [{ message: { content: `answer ${++asked}` } }] }))));
  await new Promise<void>((r) => model.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1/chat/completions`;
  const made = run(['workspace', 'create', 'cache']);
  expect(made.status, made.err + made.out).toBe(0);
});
afterAll(async () => {
  await new Promise((r) => model.close(r));
  tmp.cleanup();
});

/** A capture with these flags, the questions asked through it, then `stop`. */
async function capture(flags: string[], questions: string[]) {
  const p = spawn(process.execPath, [cliPath, 'debugger', 'capture', '-p', '0', '-w', 'cache', '--jsonl', ...flags], { env: env(), windowsHide: true });
  let out = '';
  let err = '';
  p.stderr.on('data', (d) => (err += String(d)));
  const port = await new Promise<number>((resolve, reject) => {
    p.on('exit', () => reject(new Error(err || out)));
    p.stdout.on('data', (d) => {
      out += String(d);
      const m = /"url":\s*"http:\/\/127\.0\.0\.1:(\d+)"/.exec(out);
      if (m) resolve(Number(m[1]));
    });
  });
  const got: string[] = [];
  for (const content of questions)
    got.push(
      await new Promise<string>((resolve, reject) => {
        const data = JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content }] });
        const q = request({ host: '127.0.0.1', port, method: 'POST', path: url, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } }, (r) => {
          let t = '';
          r.on('data', (d) => (t += String(d)));
          r.on('end', () => resolve(`${r.statusCode} ${r.headers['x-testpion-cache'] ?? 'model'} ${/answer \d/.exec(t)?.[0] ?? ''}`.trim()));
        });
        q.on('error', reject);
        q.end(data);
      }),
    );
  const code = new Promise((r) => p.on('exit', r));
  p.stdin.write('stop\n');
  return { got, code: await code, out };
}

it('asks the model once, answers the next run from the file, and refuses a new question with --cached-only', async () => {
  const first = await capture(['--cache-ai', 'agent'], ['hello', 'hello']);
  expect(first).toMatchObject({ got: ['200 model answer 1', '200 hit answer 1'], code: 0 });
  expect(first.out).toMatch(/"ai-cache"/);
  const file = join(tmp.dir, 'home', 'workspaces', 'cache', 'debugger', 'ai-cache', 'agent.json');
  expect(existsSync(file)).toBe(true);

  const ci = await capture(['--cache-ai', 'agent', '--cached-only'], ['hello', 'new']);
  expect(ci).toMatchObject({ got: ['200 hit answer 1', '424 miss'], code: 0 });
  expect(asked).toBe(1);

  const before = readFileSync(file, 'utf8');
  expect(answers('--forget-all', '--dry-run')).toMatchObject({ forgotten: 1, answers: [{ question: 'hello' }] });
  expect(readFileSync(file, 'utf8')).toBe(before);
  expect(answers('--forget', answers().answers[0]!.key.slice(0, 8))).toMatchObject({ forgotten: 1, answers: [] });
  expect(run(['debugger', 'capture', '--cached-only', '--dry-run']).status).toBe(2);
}, 90_000);
