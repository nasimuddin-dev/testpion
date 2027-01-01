/**
 * What every command of the CLI takes and does the same way (one place, not one per command):
 *
 * - `--json`: one envelope (output.ts); `--jsonl` on the commands that stream (runs, servers, data runs): a line per
 *   event, then the envelope.
 * - `--jq <filter>`: only what the filter finds in the envelope's data (not on servers, whose output never ends).
 * - `--dry-run` on the commands that write files or change state: run against copies, nothing changed, the result
 *   lists what would be (dry-run.ts). Commands with a dry run of their own keep it; the commands that run git print
 *   their plan instead (plan.ts), because a copy cannot show what git would do.
 * - `--yes` on the commands that delete or overwrite, as the MCP tools confirm (confirm.ts): without it a terminal asks,
 *   and a non-interactive run refuses with `{ confirmationRequired, wouldDo }`.
 * - `--non-interactive`: never wait for input (also with CI or TESTPION_NON_INTERACTIVE=1); what would ask fails with
 *   a hint instead.
 */
import type { Command } from 'commander';
import { jqProblem, setAiCostCap } from '@testpion/core';
import { beginCommand, cli } from './output.js';
import { CliError, EXIT } from './shared.js';
import { refuseWhenOpenElsewhere } from './workspace-guard.js';
import { startDryRun } from './dry-run.js';
import { CLI_CONFIRM, confirmBeforeRun } from './confirm.js';
import { PLAN_ONLY, PlanOnly, planFor } from './plan.js';

/** The commands that stream what happens (a line per result, call or row): they take --jsonl. */
export const STREAMING_COMMANDS = new Set(['test', 'run', 'run-collection', 'eval run', 'load', 'serve flows', 'debug capture', 'monitor start', 'record']);

/** Commands whose --json printed a line per event before the envelope existed: --json is --jsonl for them. */
export const JSON_MEANS_JSONL = new Set(['serve flows', 'debug capture', 'mock collection', 'mock graphql', 'mock grpc', 'mock ws', 'mock up', 'load agent']);

/**
 * Commands whose stdout is not ours (the MCP protocol of a server, what git reads from its drivers): they accept --json
 * so no caller has to know the list, and ignore it.
 */
export const NO_ENVELOPE = new Set(['mcp-server', 'merge-driver', 'git textconv']);

/** The commands that write files or change state: --dry-run (unless they have their own). */
export const WRITE_COMMANDS = new Set([
  'debug answers',
  'import',
  'export',
  'export-environment',
  'docs',
  'ci',
  'report',
  'workspace-report',
  'openapi edit',
  'env set',
  'env unset',
  'env order',
  'env duplicate-group',
  'env copy',
  'vars rename',
  'replace',
  'tidy',
  'workspace create',
  'workspace rename',
  'workspace delete',
  'workspace export',
  'workspace note',
  'workspace conventions',
  'trash restore',
  'trash empty',
  'monitor add',
  'monitor remove',
  'monitor pause',
  'monitor resume',
  'datasets',
  'generate-data',
  'tests-from-spec',
  'integration-suite',
  'test from-request',
  'flow export',
  'history export-har',
  'history recover',
  'git setup',
  'ai apply',
  'ai undo',
  'ai discard',
  'item delete',
  'item restore',
  'item comment add',
  'item comment resolve',
  'item comment delete',
  'item comment edit',
  'import-undo',
  'rag connect',
  'rag cache clear',
  'rag label set',
  'rag label clear',
  'rag probes add',
  'rag import',
  'rag export',
  'rag metric import',
  'rag metric export',
  'output',
  'git unshare-session',
  'git allow-secret',
  'git disallow-secret',
  'git fix-secrets',
  'secrets vault set',
  'secrets vault delete',
  'secrets team init',
  'secrets team unlock',
  'secrets team share',
  'secrets team remove',
  'secrets team rotate',
  'git undo',
  'settings set',
  'settings reset',
  // the writers the review of 2026-11 found outside the contract: evaluations, reviews, trust, storage, agent files
  'eval trust',
  'eval baseline',
  'eval review-add',
  'eval version-save',
  'eval version-use',
  'storage',
  'workspace trust forget', 'workspace trust command', 'workspace trust review',
  'agents-md',
  'history review',
  'rag metric example',
  'rag trust-db',
  'rag label document',
  'rag calibrate',
  'workspace share',
]);

/**
 * The writers that name a workspace of the list by an argument (or make one), not the workspace they run in: the lock of
 * an open workspace (workspace-guard.ts) and --force are not theirs.
 */
const NO_LOCK_CHECK = new Set(['workspace create', 'workspace rename', 'workspace delete', 'workspace export']);

/**
 * Writers that only read unless an option says otherwise (`storage` shows sizes; with --delete-runs-older-than it
 * deletes): the lock of an open workspace is checked only when they write, so reading works while the app is open.
 */
const WRITES_ONLY_WHEN: Record<string, (o: Record<string, unknown>) => boolean> = {
  storage: (o) => o.deleteRunsOlderThan !== undefined,
  'history review': (o) => !!(o.good || o.bad || o.clear) || o.note !== undefined,
  'rag trust-db': (o) => !o.list,
  'rag calibrate': (o) => o.apply === true,
  'agents-md': (o) => !o.stdout,
  'workspace trust review': (o) => o.allow === true,
  'workspace share': (o) => !!(o.add || o.remove),
  'openapi edit': (o) => !!(o.edits || o.new),
  'debug answers': (o) => !!(o.forget || o.forgetAll),
};

/** The commands that call the user's AI model: each takes `--max-cost <usd>`, refused before anything is sent when one call could cost more. */
export const AI_COMMANDS = new Set(['ai run', 'ai triage', 'ai script', 'ai attempt-fix', 'generate tests', 'tidy', 'flow generate', 'security generate', 'openapi drift', 'search', 'rag generate-dataset', 'rag draft-references', 'rag author']);

const all = (c: Command): Command[] => [c, ...c.commands.flatMap(all)];

/** A command's path from the program: "eval compare", "env set". */
export const commandPath = (program: Command, c: Command): string => (c.parent && c.parent !== program ? `${commandPath(program, c.parent)} ${c.name()}` : c.name());

const hasOption = (c: Command, flag: string) => c.options.some((o) => o.long === flag);

/** The commands that run something: those with an action (`test` runs tests and also groups `test from-request`). */
export const leafCommands = (program: Command): Command[] => all(program).filter((c) => c !== program && (c.commands.length === 0 || !!(c as unknown as { _actionHandler?: unknown })._actionHandler));

/** Add the shared options to every command, and start each command's output (and its dry run) before it runs. */
export function applyCliContract(program: Command): void {
  const genericDryRun = new Set<string>();
  const genericJq = new Set<string>();
  // a wrong argument anywhere is thrown to main (which answers the envelope with --json), not an exit from commander
  for (const c of all(program)) {
    c.exitOverride();
    // a command that also groups others (`secrets` and `secrets vault set`): what is typed after the subcommand is the subcommand's,
    // also when both have the option (-w, -e, --json); without this the group takes it and the subcommand runs without it
    if (c !== program && c.commands.length) c.enablePositionalOptions();
  }
  for (const c of leafCommands(program)) {
    const path = commandPath(program, c);
    if (STREAMING_COMMANDS.has(path) && !hasOption(c, '--jsonl')) c.option('--jsonl', 'print a JSON line per event as it happens, then the result envelope (for scripts and AI agents)');
    if (WRITE_COMMANDS.has(path) && !hasOption(c, '--dry-run') && genericDryRun.add(path))
      c.option('--dry-run', 'change nothing: run against copies and list the files that would be added, changed or deleted');
    // every command takes --json, so an agent never has to know which ones do (a command that prints JSON already keeps its own)
    if (!hasOption(c, '--json') && !hasOption(c, '--jsonl')) c.option('--json', NO_ENVELOPE.has(path) ? 'accepted and ignored: the output of this command is not ours' : 'print the result as one JSON envelope (for scripts and AI agents)');
    if (!hasOption(c, '--jq') && !NO_ENVELOPE.has(path) && !JSON_MEANS_JSONL.has(path) && genericJq.add(path)) c.option('--jq <filter>', 'print only what a jq filter finds in the data of --json, texts without quotes: --jq ".[].name"');
    if (WRITE_COMMANDS.has(path) && !NO_LOCK_CHECK.has(path) && !hasOption(c, '--force') && !hasOption(c, '--yes')) c.option('--force', 'write even when another TestPion has this workspace open');
    if (AI_COMMANDS.has(path) && !hasOption(c, '--max-cost')) c.option('--max-cost <usd>', 'refuse before anything is sent when one AI call could cost more than this many US dollars (the price table; a local model is free)');
    if (PLAN_ONLY[path] && !hasOption(c, '--dry-run')) c.option('--dry-run', 'change nothing: print what it would do (git is not run)');
    if (CLI_CONFIRM.some((e) => e.command === path) && !hasOption(c, '--yes')) c.option('--yes', 'confirm: required when it cannot ask (--non-interactive, CI); --dry-run shows what it would do first');
    if (!hasOption(c, '--non-interactive')) c.option('--non-interactive', 'never wait for input: fail with a hint instead (the default with CI or TESTPION_NON_INTERACTIVE=1)');
  }
  program.hook('preAction', (_cmd, action) => {
    const path = commandPath(program, action);
    // an option typed before the subcommand (`secrets -w shop vault set token`) counts for the subcommand that has it too
    for (let p = action.parent; p && p !== program; p = p.parent)
      for (const opt of action.options) {
        const name = opt.attributeName();
        const given = p.options.some((x) => x.long === opt.long) && p.getOptionValueSource(name) === 'cli';
        if (given && action.getOptionValueSource(name) !== 'cli') action.setOptionValueWithSource(name, p.getOptionValue(name), 'cli');
      }
    // with the parent's options: `flow report --json` may hand --json to `flow`
    // --jq is --json with a filter: a command that looks at its own --json finds it set
    const jq = genericJq.has(path) ? (action.opts() as { jq?: string }).jq : undefined;
    if (jq !== undefined) {
      const problem = jqProblem(jq);
      if (problem) throw new CliError(`--jq: ${problem}`, EXIT.CONFIG_ERROR);
      if ((action.opts() as { jsonl?: unknown }).jsonl === true) throw new CliError('--jq reads the result of --json; --jsonl prints events as they happen: give one of them', EXIT.CONFIG_ERROR);
      const owner = hasOption(action, '--json') || !action.parent ? action : action.parent;
      if (hasOption(owner, '--json')) owner.setOptionValueWithSource('json', true, 'cli');
    }
    const o = action.optsWithGlobals() as { json?: unknown; jsonl?: unknown; dryRun?: unknown; nonInteractive?: unknown; workspace?: unknown };
    beginCommand(
      path,
      { ...o, jq, json: NO_ENVELOPE.has(path) ? false : o.json, jsonl: o.jsonl === true || (JSON_MEANS_JSONL.has(path) && o.json === true) },
      [action, action.parent].some((c) => !!c && (hasOption(c, '--json') || hasOption(c, '--jsonl'))),
    );
    // another TestPion has this workspace open (workspace-guard.ts)
    if (WRITE_COMMANDS.has(path) && !NO_LOCK_CHECK.has(path) && (WRITES_ONLY_WHEN[path]?.(o as Record<string, unknown>) ?? true)) refuseWhenOpenElsewhere(o as Record<string, unknown>);
    // one AI call may not cost more than --max-cost
    if (AI_COMMANDS.has(path) && typeof (o as { maxCost?: unknown }).maxCost === 'string') {
      const cap = Number((o as { maxCost: string }).maxCost);
      if (!(cap >= 0)) throw Object.assign(new CliError('--max-cost is an amount in US dollars, 0 or more', EXIT.CONFIG_ERROR), { hint: 'For example --max-cost 0.05.' });
      setAiCostCap(cap);
    }
    // a command that runs git prints its plan and does not run
    const run = async () => {
      if (o.dryRun === true && PLAN_ONLY[path]) {
        const plan = await planFor(path, o.workspace, o as Record<string, unknown>, action.processedArgs.map((x) => (x === undefined || x === null ? '' : String(x))));
        if (plan) throw new PlanOnly(plan);
      }
      // the generic dry run (a command with its own handles --dry-run itself)
      if (o.dryRun === true && genericDryRun.has(path)) startDryRun();
      // a command that deletes or overwrites asks, or refuses without --yes (confirm.ts)
      await confirmBeforeRun(path, action, o as Record<string, unknown>, action.processedArgs.map((x) => (x === undefined || x === null ? '' : String(x))));
    };
    return run();
  });
}

/** The command `argv` names (its words that are subcommands), for an error before the command started. */
export function commandFromArgv(program: Command, argv: string[]): string {
  const words: string[] = [];
  let at: Command = program;
  for (const w of argv.slice(2)) {
    if (w.startsWith('-')) continue;
    const next = at.commands.find((c) => c.name() === w || c.aliases().includes(w));
    if (!next) break;
    words.push(next.name());
    at = next;
  }
  return words.join(' ');
}

/** Where a command would wait for a person's input: in a non-interactive run it fails at once, saying what to do instead. */
export function requireInteractive(what: string, hint: string): void {
  if (cli.nonInteractive) throw Object.assign(new CliError(`${what} waits for input, and this run is non-interactive.`, EXIT.CONFIG_ERROR), { hint });
}
