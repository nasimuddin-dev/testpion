import type { Command } from 'commander';
import { collectionCheckStrength, strengthLine } from '@testpion/core';
import { bold, cliContext, dim, EXIT, green, numberOption, printJson, requireCollection, withWorkspace, WORKSPACE_OPTION, yellow } from '../shared.js';
import { resolveSelection } from '../run.js';

/** `testpion lint checks <collection>`: which broken answers the checks and test scripts of its requests would let through. */
export function registerLintChecks(program: Command): void {
  program
    .command('lint-checks')
    .description(
      'would the checks of a collection notice a broken API? Each request’s checks and test scripts judge an answer it really gave (a saved example, or the last good one in the history), broken in the ways APIs break: a field missing, null or of another type, an empty body, an error page, a 500. Lists what they would let through and checks that would notice. Nothing is sent',
    )
    .argument('<collection>', 'collection name or id')
    .option('--folder <nameOrId...>', 'only these folders or requests (repeatable)')
    .option('-e, --environment <name>', 'environment whose variables the checks use')
    .option('--min <percent>', 'exit 1 when less than this part of the broken answers would be noticed')
    .option(...WORKSPACE_OPTION)
    .option('--json', 'print as JSON')
    .action((ref: string, o: { folder?: string[]; environment?: string; min?: string; workspace?: string; json?: boolean }) =>
      withWorkspace(o.workspace, async (store) => {
        const min = numberOption(o.min, '--min');
        const c = store.getCollection(requireCollection(store, ref).id);
        const ctx = cliContext(store, o.environment);
        try {
          const r = await collectionCheckStrength(c, { store, vars: ctx.vars, selection: resolveSelection(c, o.folder), readFile: ctx.services.readFile });
          const share = r.tried ? (r.noticed / r.tried) * 100 : 0;
          if (o.json) printJson({ collection: c.name, percent: Math.round(share), ...r });
          else {
            for (const q of r.requests) {
              console.log(`${bold(q.name)}  ${(q.missed.length ? yellow : green)(strengthLine(q))} ${dim(`(${q.from})`)}`);
              for (const m of q.missed.slice(0, 6)) console.log(`  would pass: ${m.what}`);
              if (q.missed.length > 6) console.log(dim(`  … ${q.missed.length - 6} more (--json lists them all)`));
              for (const u of q.unused) console.log(dim(`  not used: ${u.name}: ${u.message.slice(0, 160)}`));
              if (q.suggested)
                console.log(
                  `  ${green('add')} ${q.suggested.checks.map((x) => x.type).join(', ')}: ${strengthLine({ tried: q.tried, noticed: q.suggested.noticed })} ${dim('(--json has the checks)')}`,
                );
            }
            if (r.noAnswer.length) console.log(dim(`\nNo answer to try the checks on (send the request, or save an example): ${r.noAnswer.map((x) => x.name).join(', ')}`));
            if (r.tried) console.log(bold(`\n${strengthLine(r)} (${Math.round(share)} %)`));
          }
          if (min !== undefined && share < min) process.exitCode = EXIT.TEST_FAILURE;
        } finally {
          await ctx.dispose();
        }
      }),
    );
}
