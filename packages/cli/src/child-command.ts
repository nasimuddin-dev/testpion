/**
 * Run a command the person typed after `--` as if it stood alone in the terminal: its output, input and exit code are its
 * own. `npm`, `npx` and most tools are batch files on Windows, which cannot be started directly: they go through cmd.exe
 * with every argument escaped, so an argument arrives as it was typed.
 */
import { statSync } from 'node:fs';
import { constants } from 'node:os';
import { extname, resolve } from 'node:path';
import { findOnPath, killProcessTree, spawnChecked } from '@testpion/core';
import { CliError, EXIT } from './shared.js';

type ChildProcess = ReturnType<typeof spawnChecked>;
type SpawnOptions = NonNullable<Parameters<typeof spawnChecked>[3]>;

const isFile = (f: string) => !!statSync(f, { throwIfNoEntry: false })?.isFile();

/** One argument for a batch file: quoted for the program, then every character cmd.exe reads itself is escaped (twice for the shims of node_modules/.bin, which hand it to cmd.exe once more). */
function batchArgument(arg: string, twice: boolean): string {
  const quoted = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`;
  const escape = (s: string) => s.replace(/[()\][%!^"`<>&|;, *?]/g, '^$&');
  return twice ? escape(escape(quoted)) : escape(quoted);
}

/** How Windows starts it: the file with its ending, through cmd.exe when that is a batch file. Undefined: there is no such program. */
export function windowsCommand(name: string, args: string[], env: NodeJS.ProcessEnv = process.env): { file: string; args: string[]; verbatim?: boolean } | undefined {
  const extensions = (env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').map((x) => x.trim().toLowerCase()).filter((x) => /^\.(com|exe|bat|cmd)$/.test(x));
  const found = /[\\/]/.test(name) ? [...(extname(name) ? [name] : []), ...extensions.map((x) => name + x)].map((f) => resolve(f)).find(isFile) : findOnPath(name, env.PATH ?? env.Path ?? '', [], extensions);
  if (!found) return undefined;
  if (!/\.(bat|cmd)$/i.test(found)) return { file: found, args };
  if (args.some((a) => /[\r\n\0]/.test(a))) throw new CliError(`${name} is a batch file: an argument with a line break cannot be given to it`, EXIT.CONFIG_ERROR);
  const twice = /node_modules[\\/]\.bin[\\/][^\\/]+\.cmd$/i.test(found);
  const line = [found.replace(/[()\][%!^"`<>&|;, *?]/g, '^$&'), ...args.map((a) => batchArgument(a, twice))].join(' ');
  return { file: env.ComSpec || env.COMSPEC || 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], verbatim: true };
}

/** How long a command has to end by itself after Ctrl+C or a stop signal. */
const GRACE_MS = 5000;

/** Run it to its end; the exit code, 128 + the signal's number when a signal ended it (as a shell says it). */
export async function runChildCommand(what: string, words: string[], extraEnv: Record<string, string>): Promise<number> {
  const [name = '', ...args] = words;
  const missing = () => new CliError(`The program "${name}" was not found`, EXIT.CONFIG_ERROR);
  const start = process.platform === 'win32' ? windowsCommand(name, args) : { file: name, args };
  if (!start) throw missing();
  const options: SpawnOptions = { stdio: 'inherit', env: { ...process.env, ...extraEnv }, ...('verbatim' in start && start.verbatim ? { windowsVerbatimArguments: true } : {}) };
  let child: ChildProcess | undefined;
  let timer: NodeJS.Timeout | undefined;
  let stops = 0;
  // Ctrl+C reaches the command by itself (it is in the same terminal): it may clean up, and the services stay until it has ended
  const stop = (signal: NodeJS.Signals) => {
    if (!child) return;
    if (++stops > 1) return killProcessTree(child.pid);
    if (signal === 'SIGTERM' && process.platform !== 'win32') child.kill(signal);
    timer = setTimeout(() => killProcessTree(child!.pid), GRACE_MS);
  };
  const signals = ['SIGINT', 'SIGTERM', 'SIGBREAK'] as const;
  for (const s of signals) process.on(s, stop);
  try {
    return await new Promise<number>((ok, fail) => {
      child = spawnChecked(what, start.file, start.args, options);
      child.on('error', (e: NodeJS.ErrnoException) => fail(e.code === 'ENOENT' ? missing() : new CliError(`"${name}" could not be started: ${e.message}`, EXIT.CONFIG_ERROR)));
      child.on('exit', (code, signal) => ok(code ?? 128 + (signal ? (constants.signals[signal] ?? 0) : 0)));
    });
  } finally {
    clearTimeout(timer);
    for (const s of signals) process.off(s, stop);
  }
}
