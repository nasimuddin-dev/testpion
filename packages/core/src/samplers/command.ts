/**
 * The command step: run a program on this computer as a step of a flow (seed a database, call a client only a vendor
 * ships, read a number a script prints).
 *
 *   - name: Seed the orders
 *     type: command
 *     command: node
 *     args: [scripts/seed.js, "--count", "{{orders}}"]
 *     cwd: scripts                       # inside the workspace (default: the workspace folder)
 *     env: { API_URL: "{{baseUrl}}" }
 *     stdin: "{{payload}}"
 *     assertions: [{ type: equals, path: $.exitCode, expected: 0 }]
 *
 * It is off until you allow it. A flow comes from git, an import or a teammate, so a program it names runs only when
 * this exact program and arguments (as written, before variables) were allowed for the workspace on this computer
 * (`testpion trust command …`), or the run says TESTPION_TRUST_COMMANDS=1 (CI). No shell is involved:
 * the program gets its arguments as they are. The body the checks see: `{ exitCode, stdout, stderr }`; a non-zero
 * exit fails the step unless a check of its own looks at `$.exitCode`.
 */
import { isAbsolute, resolve as resolvePath } from 'node:path';
import { ApsError } from '../errors.js';
import { killProcessTree, spawnChecked } from '../net/process.js';
import { isInside } from '../storage/fsutil.js';
import type { TestBase } from '../model/types.js';
import type { Sampler } from '../runner/samplers.js';

export interface CommandTest extends TestBase {
  type: 'command';
  command: string;
  args?: string[];
  /** A folder inside the workspace. */
  cwd?: string;
  env?: Record<string, string>;
  stdin?: string;
  /** The most characters kept of each output (default 100000). */
  maxOutput?: number;
}

const MAX_OUTPUT = 1_000_000;
/** What a headless run (CI) sets instead of allowing each program: every command step of the run may start its program. */
export const TRUST_COMMANDS_ENV = 'TESTPION_TRUST_COMMANDS';

/** How to allow a command step, for the refusal. */
export function commandRefusal(command: string, args: string[]): string {
  const line = [command, ...args].map((a) => (/[\s"']/.test(a) ? JSON.stringify(a) : a)).join(' ');
  return `The command step is not allowed to run "${line}" for this workspace on this computer. Allow exactly this program and arguments with: testpion trust command -- ${line}   (in CI, where the flows are your own: ${TRUST_COMMANDS_ENV}=1)`;
}

export const commandSampler: Sampler<CommandTest> = {
  type: 'command',
  aliases: ['exec'],
  summary: 'command (run a program on this computer; must be allowed first)',
  read(raw, where) {
    if (typeof raw.command !== 'string' || !raw.command.trim()) throw new ApsError('ConfigurationError', `A command step needs command: the program to run (its arguments go in args:) ${where}`);
    if (raw.args !== undefined && !Array.isArray(raw.args)) throw new ApsError('ConfigurationError', `args: is a list, one argument each (no shell splits them) ${where}`);
    if (raw.env !== undefined && (typeof raw.env !== 'object' || raw.env === null || Array.isArray(raw.env))) throw new ApsError('ConfigurationError', `env: is a map of environment variables ${where}`);
    if (raw.shell !== undefined) throw new ApsError('ConfigurationError', `A command step runs a program with its arguments, never through a shell: name the shell as the command if you need one (command: bash, args: [-c, "…"]) ${where}`);
    return {
      command: raw.command.trim(),
      ...(raw.args ? { args: (raw.args as unknown[]).map(String) } : {}),
      ...(raw.cwd ? { cwd: String(raw.cwd) } : {}),
      ...(raw.env ? { env: Object.fromEntries(Object.entries(raw.env as Record<string, unknown>).map(([k, v]) => [k, String(v ?? '')])) } : {}),
      ...(raw.stdin !== undefined && raw.stdin !== null ? { stdin: String(raw.stdin) } : {}),
    };
  },
  async run(test, scope, svc, span, signal) {
    const written = test.args ?? [];
    // the decision is about what the file says: the same step with other variable values needs no new one
    if (!svc.commandAllowed?.(test.command, written)) {
      svc.onCommandBlocked?.(test.command, written);
      throw new ApsError('ConfigurationError', commandRefusal(test.command, written), { why: 'A flow can come from git, an import or a teammate: a program it names runs only after you allowed it on this computer.' });
    }
    const root = svc.workspaceRoot ?? process.cwd();
    const cwd = test.cwd ? (isAbsolute(test.cwd) ? test.cwd : resolvePath(root, scope.resolve(test.cwd))) : root;
    if (svc.workspaceRoot && !isInside(svc.workspaceRoot, cwd, { orSame: true })) throw new ApsError('ValidationError', `cwd: of the command step "${test.name}" must be a folder inside the workspace`);
    const command = scope.resolve(test.command);
    const args = written.map((a) => scope.resolve(a));
    const env = test.env ? Object.fromEntries(Object.entries(test.env).map(([k, v]) => [k, scope.resolve(v)])) : undefined;
    const timeoutMs = test.timeoutMs ?? svc.defaultTimeoutMs;
    const max = Math.min(test.maxOutput ?? 100_000, MAX_OUTPUT);
    const s = span.child(`command ${test.command}`, 'internal', { attributes: { args: written.length } });
    const t0 = performance.now();
    try {
      const r = await new Promise<{ exitCode: number | null; signal: string | null; stdout: string; stderr: string; cut: boolean }>((ok, fail) => {
        let child;
        try {
          child = spawnChecked('command step', command, args, { cwd, env: env ? { ...process.env, ...env } : process.env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
        } catch (e) {
          return fail(e);
        }
        let stdout = '';
        let stderr = '';
        let cut = false;
        const keep = (into: 'out' | 'err') => (d: Buffer) => {
          const have = into === 'out' ? stdout : stderr;
          if (have.length >= max) return void (cut = true);
          const next = have + d.toString('utf8');
          if (next.length > max) cut = true;
          if (into === 'out') stdout = next.slice(0, max);
          else stderr = next.slice(0, max);
        };
        child.stdout?.on('data', keep('out'));
        child.stderr?.on('data', keep('err'));
        let done = false;
        const stop = (err: Error) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          killProcessTree(child.pid);
          child.kill();
          fail(err);
        };
        const timer = setTimeout(() => stop(new ApsError('TimeoutError', `The command "${test.command}" did not end within ${timeoutMs} ms and was stopped`)), timeoutMs);
        const onAbort = () => stop(new ApsError('CancelledError', 'Cancelled'));
        signal.addEventListener('abort', onAbort, { once: true });
        child.once('error', (e: NodeJS.ErrnoException) => stop(new ApsError('ConfigurationError', e.code === 'ENOENT' ? `The program "${command}" was not found (the command step "${test.name}")` : `The command "${command}" could not be started: ${e.message}`)));
        child.once('close', (code, sig) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          signal.removeEventListener('abort', onAbort);
          ok({ exitCode: code, signal: sig, stdout, stderr, cut });
        });
        child.stdin?.on('error', () => undefined);
        child.stdin?.end(test.stdin !== undefined ? scope.resolve(test.stdin) : undefined);
      });
      const ms = Math.round((performance.now() - t0) * 100) / 100;
      const stdout = svc.redactor.redactString(r.stdout);
      const stderr = svc.redactor.redactString(r.stderr);
      let json: unknown;
      try {
        json = /^\s*[[{]/.test(stdout) ? JSON.parse(stdout) : undefined;
      } catch {
        json = undefined;
      }
      const body = { exitCode: r.exitCode, stdout, stderr, ...(json !== undefined ? { json } : {}), ...(r.cut ? { truncated: true } : {}) };
      const failed = r.exitCode !== 0;
      // a step that looks at the exit code itself decides; otherwise a non-zero exit is a failure
      const looksAtExit = (test.assertions ?? []).some((c) => typeof (c as { path?: unknown }).path === 'string' && /exitCode/.test((c as { path: string }).path));
      s.setAttributes({ exitCode: r.exitCode ?? -1, durationMs: ms });
      s.end({ status: failed ? 'error' : 'ok', output: (stdout || stderr).slice(0, 16_000) });
      return {
        ctx: { status: r.exitCode ?? -1, body, text: stdout, latencyMs: ms },
        input: [test.command, ...written].join(' '),
        output: (stdout + (stderr ? `\n${stderr}` : '')).slice(0, 20_000),
        metadata: { command: test.command, exitCode: r.exitCode, ...(r.signal ? { signal: r.signal } : {}) },
        ...(failed && !looksAtExit ? { checks: [{ type: 'exit', name: 'exit code', passed: false, source: 'deterministic' as const, message: `The command ended with exit code ${r.exitCode ?? `signal ${r.signal}`}${stderr.trim() ? `: ${stderr.trim().split('\n').slice(-1)[0]!.slice(0, 300)}` : ''}`, expected: 0, actual: r.exitCode }] } : {}),
      };
    } catch (e) {
      s.fail(e);
      throw e;
    }
  },
  // a program can do anything: a production environment always asks
  production: (test) => ({ action: `the program "${test.command}" run by "${test.name}"`, changesData: true }),
};
