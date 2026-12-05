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
 * (`testpion trust command …`), or the run says TESTPION_TRUST_COMMANDS=1 (CI). A step that sets `cwd:` or `env:` is
 * allowed together with them (`testpion trust command --cwd scripts --env API_URL={{baseUrl}} -- node …`): an approval
 * of the line alone does not cover it. No shell is involved: the program gets its arguments as they are. On Windows a
 * program named without a folder is looked for on PATH only, never in the step's folder. The body the checks see: `{ exitCode, stdout, stderr }`; a non-zero
 * exit fails the step unless a check of its own looks at `$.exitCode`.
 */
import { statSync } from 'node:fs';
import { delimiter, extname, isAbsolute, join, resolve as resolvePath } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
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

/** How to allow a command step, for the refusal. `setting`: the folder and the environment variables the step sets, as written. */
export function commandRefusal(command: string, args: string[], setting: { cwd?: string; env?: Record<string, string> } = {}): string {
  const quoted = (a: string) => (/[\s"']/.test(a) ? JSON.stringify(a) : a);
  const line = [command, ...args].map(quoted).join(' ');
  const names = Object.keys(setting.env ?? {}).sort();
  if (!setting.cwd && !names.length) return `The command step is not allowed to run "${line}" for this workspace on this computer. Allow exactly this program and arguments with: testpion trust command -- ${line}   (in CI, where the flows are your own: ${TRUST_COMMANDS_ENV}=1)`;
  // a folder or environment variables change what the same line runs (NODE_OPTIONS, PATH, another folder's files): they are part of the decision
  const sets = [names.length ? `sets the environment variable${names.length === 1 ? '' : 's'} ${names.join(', ')}` : '', setting.cwd ? `runs in the folder ${setting.cwd}` : ''].filter(Boolean).join(' and ');
  const options = [...(setting.cwd ? [`--cwd ${quoted(setting.cwd)}`] : []), ...names.map((k) => `--env ${quoted(`${k}=${setting.env![k]}`)}`)].join(' ');
  return `The command step is not allowed to run "${line}" for this workspace on this computer: the step ${sets}, which an approval of the program and arguments alone does not cover. Allow exactly this program, arguments, ${[setting.cwd ? 'folder' : '', names.length ? 'environment variables' : ''].filter(Boolean).join(' and ')} with: testpion trust command ${options} -- ${line}   (in CI, where the flows are your own: ${TRUST_COMMANDS_ENV}=1)`;
}

/**
 * Where a program named without a folder is, looked for in the folders of PATH only (Windows would look in the folder the
 * program is started in first, so a `node.exe` that came with the workspace would run instead of the one that was allowed).
 * `skip`: folders never looked in (the step's folder, the workspace). Undefined when it is in none of them.
 */
export function findOnPath(name: string, pathEnv: string, skip: string[] = [], extensions: string[] = ['.com', '.exe']): string | undefined {
  const same = (a: string, b: string) => resolvePath(a).toLowerCase() === resolvePath(b).toLowerCase();
  // the name as written when it has an extension, then with each extension added (what Windows itself tries)
  const names = [...(extname(name) ? [name] : []), ...extensions.map((x) => name + x)];
  for (const raw of pathEnv.split(delimiter)) {
    const dir = raw.trim().replace(/^"(.*)"$/, '$1');
    // (an empty or relative entry means "the current folder")
    if (!dir || !isAbsolute(dir) || skip.some((s) => same(s, dir))) continue;
    for (const n of names) {
      const file = join(dir, n);
      try {
        if (statSync(file).isFile()) return file;
      } catch {
        // not here
      }
    }
  }
  return undefined;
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
    // the decision is about what the file says: the same step with other variable values needs no new one. The folder and the
    // environment variables are part of it: with NODE_OPTIONS, PATH or another folder the same line runs other code.
    const setting = { ...(test.cwd ? { cwd: test.cwd } : {}), ...(test.env && Object.keys(test.env).length ? { env: test.env } : {}) };
    if (!svc.commandAllowed?.(test.command, written, setting)) {
      svc.onCommandBlocked?.(test.command, written, setting);
      throw new ApsError('ConfigurationError', commandRefusal(test.command, written, setting), { why: 'A flow can come from git, an import or a teammate: a program it names runs only after you allowed it, with its folder and environment variables, on this computer.' });
    }
    const root = svc.workspaceRoot ?? process.cwd();
    const cwd = test.cwd ? (isAbsolute(test.cwd) ? test.cwd : resolvePath(root, scope.resolve(test.cwd))) : root;
    if (svc.workspaceRoot && !isInside(svc.workspaceRoot, cwd, { orSame: true })) throw new ApsError('ValidationError', `cwd: of the command step "${test.name}" must be a folder inside the workspace`);
    let command = scope.resolve(test.command);
    const args = written.map((a) => scope.resolve(a));
    const env = test.env ? Object.fromEntries(Object.entries(test.env).map(([k, v]) => [k, scope.resolve(v)])) : undefined;
    // Windows looks for a program named without a folder in the folder it is started in before PATH: a node.exe that came
    // with the workspace would run in place of the program that was allowed. So the name is looked up here, on this computer's
    // own PATH (not the step's), never in the step's folder or the workspace, and the program is started by its full path.
    if (process.platform === 'win32' && !/[\\/]/.test(command)) {
      const found = findOnPath(command, process.env.PATH ?? process.env.Path ?? '', [cwd, root, process.cwd()]);
      if (!found) throw new ApsError('ConfigurationError', `The program "${command}" was not found on PATH (the command step "${test.name}"). A program in the workspace is not started by its bare name: write its path (for example .\\${command})`);
      command = found;
    }
    const timeoutMs = test.timeoutMs ?? svc.defaultTimeoutMs;
    const max = Math.min(test.maxOutput ?? 100_000, MAX_OUTPUT);
    const s = span.child(`command ${test.command}`, 'internal', { attributes: { args: written.length } });
    const t0 = performance.now();
    try {
      const r = await new Promise<{ exitCode: number | null; signal: string | null; stdout: string; stderr: string; cut: boolean }>((ok, fail) => {
        let child;
        try {
          child = spawnChecked('command step', command, args, { cwd, env: env ? { ...process.env, ...env } : process.env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], ...(process.platform === 'win32' ? {} : { detached: true }) });
        } catch (e) {
          return fail(e);
        }
        let stdout = '';
        let stderr = '';
        let cut = false;
        // one decoder for each output: a character whose bytes come in two pieces is put together, not turned into two marks
        const decoders = { out: new StringDecoder('utf8'), err: new StringDecoder('utf8') };
        const add = (into: 'out' | 'err', text: string) => {
          if (!text) return;
          const have = into === 'out' ? stdout : stderr;
          if (have.length >= max) return void (cut = true);
          const next = have + text;
          if (next.length > max) cut = true;
          if (into === 'out') stdout = next.slice(0, max);
          else stderr = next.slice(0, max);
        };
        const keep = (into: 'out' | 'err') => (d: Buffer) => add(into, decoders[into].write(d));
        child.stdout?.on('data', keep('out'));
        child.stderr?.on('data', keep('err'));
        let done = false;
        const stop = (err: Error) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          signal.removeEventListener('abort', onAbort);
          // the whole tree: elsewhere the program leads its own group (detached above), which is ended at once; on Windows taskkill
          // walks the tree from the program, so the program itself is ended a moment later (ended first, its children would be left running)
          killProcessTree(child.pid);
          if (process.platform === 'win32') setTimeout(() => child.exitCode === null && child.signalCode === null && child.kill(), 1500).unref();
          else child.kill('SIGKILL');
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
          // (what is left of a character the output ended in the middle of)
          add('out', decoders.out.end());
          add('err', decoders.err.end());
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
