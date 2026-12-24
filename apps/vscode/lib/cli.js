// The testpion command line, started without a shell: nothing of a file name or a test name is ever read as a command.
'use strict';
const { spawn } = require('node:child_process');
const { existsSync, readFileSync, statSync } = require('node:fs');
const { delimiter, dirname, isAbsolute, join, resolve } = require('node:path');

const isFile = (p) => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

/** npm puts a .cmd beside the PATH on Windows, which only a shell can start: the script it names is started instead. */
function scriptOfShim(cmd) {
  const m = /"%(?:~dp0|dp0%)\\([^"]+\.(?:js|mjs|cjs))"/i.exec(readFileSync(cmd, 'utf8'));
  const js = m && join(dirname(cmd), ...m[1].split('\\'));
  return js && existsSync(js) ? js : undefined;
}

/**
 * How to start the command line: `{ command, args }`, or undefined when there is none. `configured`: the setting, an absolute path;
 * empty: the one on the PATH. A folder of the PATH that is not absolute is left out (it would be a folder of the project).
 */
function findCli(configured, env = process.env, platform = process.platform) {
  const start = (file) => {
    if (/\.(js|mjs|cjs)$/i.test(file)) return { command: 'node', args: [file] };
    if (/\.(cmd|bat)$/i.test(file)) {
      const js = scriptOfShim(file);
      return js && { command: 'node', args: [js] };
    }
    return { command: file, args: [] };
  };
  if (configured) return isAbsolute(configured) && isFile(configured) ? start(configured) : undefined;
  const names = platform === 'win32' ? ['testpion.exe', 'testpion.cmd'] : ['testpion'];
  for (const dir of (env.PATH ?? env.Path ?? '').split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    for (const n of names) if (isFile(join(dir, n))) return start(join(dir, n));
  }
  return undefined;
}

/**
 * Run it. `onEvent`: each line of --jsonl as it comes. Resolves with `{ code, envelope, stderr }` (the envelope: the last JSON the
 * command printed); rejects only when the program cannot be started. `signal` stops it: once politely (finally steps run), then hard.
 */
function runCli(cli, args, { cwd, onEvent, signal, input, log } = {}) {
  return new Promise((ok, fail) => {
    log?.(`testpion ${args.join(' ')}`);
    const child = spawn(cli.command, [...cli.args, ...args], { cwd, windowsHide: true, env: { ...process.env, NO_COLOR: '1', TESTPION_NON_INTERACTIVE: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
    let rest = '';
    let whole = '';
    let stderr = '';
    let envelope;
    const line = (l) => {
      if (!l.trim().startsWith('{')) return;
      let e;
      try {
        e = JSON.parse(l);
      } catch {
        return;
      }
      if ('status' in e && 'errors' in e) envelope = e;
      else onEvent?.(e);
    };
    child.stdout.setEncoding('utf8').on('data', (d) => {
      if (!onEvent) return void (whole += d);
      const lines = (rest + d).split('\n');
      rest = lines.pop();
      lines.forEach(line);
    });
    child.stderr.setEncoding('utf8').on('data', (d) => (stderr = (stderr + d).slice(-20_000)));
    child.stdin.on('error', () => undefined);
    child.stdin.end(input ?? '');
    let hard;
    const stop = () => {
      child.kill('SIGTERM');
      hard = setTimeout(() => child.kill('SIGKILL'), 5000);
    };
    if (signal?.aborted) stop();
    signal?.addEventListener('abort', stop, { once: true });
    const end = () => (clearTimeout(hard), signal?.removeEventListener('abort', stop));
    child.on('error', (e) => (end(), fail(e)));
    child.on('close', (code) => {
      end();
      if (onEvent) line(rest);
      else {
        try {
          envelope = JSON.parse(whole);
        } catch {
          /* no envelope: the caller shows stderr */
        }
      }
      if (stderr.trim()) log?.(stderr.trim());
      ok({ code, envelope, stderr });
    });
  });
}

/** Why a command failed, in one line. */
const reasonOf = (r) => r.envelope?.errors?.[0]?.message || r.stderr.trim().split('\n')[0] || `testpion ended with exit code ${r.code}`;

const samePath = (a, b) => {
  const n = (p) => resolve(p).replace(/\\/g, '/');
  return process.platform === 'win32' ? n(a).toLowerCase() === n(b).toLowerCase() : n(a) === n(b);
};

/** The listed test a result belongs to: by its file and id, a dataset's rows by their template. */
function testOfResult(files, result) {
  const f = files.find((x) => samePath(x.file, result.file ?? ''));
  if (!f) return undefined;
  return (
    f.tests.find((t) => t.id === result.id) ??
    f.tests
      .filter((t) => t.dataset)
      .sort((a, b) => b.name.length - a.name.length)
      .find((t) => String(result.name).startsWith(`${t.name} [`)) ??
    (f.tests.length === 1 && f.tests[0].dataset ? f.tests[0] : undefined)
  );
}

/** What went wrong in a result, for the editor: the error with its advice, then each check that failed. */
function failuresOf(result) {
  const out = [];
  if (result.error)
    out.push({
      message: [result.error.message, result.error.why !== result.error.message && result.error.why, ...(result.error.suggestions ?? []).slice(0, 3).map((s) => `- ${s}`)].filter(Boolean).join('\n'),
    });
  for (const c of result.checks ?? [])
    if (!c.passed && !(result.error && c.actual === undefined)) out.push({ message: `${c.name}: ${c.message}${c.explanation ? `\n${c.explanation}` : ''}`, expected: c.expected, actual: c.actual });
  return out.length ? out : [{ message: `The test ended as "${result.status}"` }];
}

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The arguments of a run: whole files, or some tests of one file. A flow runs as a whole (its steps need each other). */
function runArgs(file, tests, environment) {
  const some = tests && !file.flow && tests.length < file.tests.length;
  // ids start with the file's name; a dataset row's id has the template's name and `:<row>`
  const grep = some ? `^(${tests.map((t) => (t.dataset ? `${escapeRegex(t.name)} \\[.*` : escapeRegex(t.id))).join('|')})$` : undefined;
  return ['test', file.file, '--jsonl', ...(environment ? ['-e', environment] : []), ...(grep ? ['--grep', grep] : [])];
}

module.exports = { escapeRegex, failuresOf, findCli, reasonOf, runArgs, runCli, samePath, testOfResult };
