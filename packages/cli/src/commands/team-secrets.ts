import type { Command } from 'commander';
import {
  ChainSecretStore,
  EnvSecretStore,
  replaceTeamKey,
  shareSecrets,
  startTeamSecrets,
  TEAM_KEY_ENV,
  teamKeyHere,
  teamStatus,
  unlockTeamSecrets,
  unshareSecrets,
  type WorkspaceStore,
} from '@testpion/core';
import { bold, CliError, cliVault, dim, EXIT, green, JSON_RESULT_OPTION, printJson, red, secretFromInput, withWorkspace, WORKSPACE_OPTION, yellow } from '../shared.js';

/** What this computer has: the variables of the process first, then the vault, which keeps the team key. */
const mine = () => new ChainSecretStore([new EnvSecretStore(), cliVault()]);
const HAND_OVER = 'Give it to your team outside git (a password manager). Whoever has it can read every value in the file.';

/**
 * `testpion secrets team …`: secret values kept in git with the workspace, encrypted (packages/core/src/storage/team-secrets.ts).
 * A value is never printed; the key is, by `init`, `key` and `rotate` only, since a teammate needs it.
 */
export function registerTeamSecretsCommands(program: Command): void {
  const secrets = program.commands.find((c) => c.name() === 'secrets') ?? program.command('secrets');
  const team = secrets
    .command('team')
    .description('secret values shared with the team: encrypted in team-secrets.json, which is committed with the workspace. One key opens it; it is given to each teammate once, outside git');
  const cmd = (name: string, description: string) =>
    team
      .command(name)
      .description(description)
      .option(...WORKSPACE_OPTION)
      .option(...JSON_RESULT_OPTION);
  type O = { workspace?: string; json?: boolean; environment?: string; global?: boolean };
  const run = <T>(o: O, work: (store: WorkspaceStore) => Promise<T> | T) => withWorkspace(o.workspace, async (store) => work(store));

  cmd('status', 'which secrets are shared, and whether they open here; exit 1 when the file is there and does not open').action((o: O) =>
    run(o, (store) => {
      const s = teamStatus(store, mine());
      if (s.exists && s.key !== 'ok') process.exitCode = EXIT.TEST_FAILURE;
      if (o.json) return printJson(s);
      if (!s.exists) return console.log(dim('No team secrets yet: `testpion secrets team init` makes them.'));
      console.log(`${bold('Team secrets')}  ${s.file}`);
      console.log(`  ${s.key === 'ok' ? green(`opens here${s.keyFromEnv ? ` (${TEAM_KEY_ENV})` : ''}`) : red(s.why ?? 'does not open here')}`);
      for (const r of s.secrets)
        console.log(`  ${r.shared ? green('shared') : dim('not shared')}  ${r.environment ?? 'globals'}: ${r.key}${r.local ? dim('  (this computer has its own value, used here)') : ''}`);
      if (s.leftOver.length) console.log(yellow(`  no variable has these any more: ${s.leftOver.join(', ')} (secrets team remove --left-over)`));
    }),
  );

  cmd('init', 'make the file and its key. The key is printed once here, and kept in the vault of this computer').action((o: O) =>
    run(o, async (store) => {
      const key = await startTeamSecrets(store, mine());
      if (o.json) return printJson({ key });
      console.log(key);
      console.error(`${green('Made team-secrets.json.')} The line above is the team key. ${HAND_OVER}\nNext: testpion secrets team share${o.workspace ? ` -w ${o.workspace}` : ''} -e <environment>, then commit the file.`);
    }),
  );

  cmd('key', 'print the team key of this computer, for a teammate').action((o: O) =>
    run(o, (store) => {
      const key = teamKeyHere(store, mine());
      if (o.json) return printJson({ key });
      console.log(key);
      console.error(dim(HAND_OVER));
    }),
  );

  cmd('unlock', `keep the team key a teammate gave you in the vault of this computer. It is read from standard input, or from a variable with --from-env; a pipeline sets ${TEAM_KEY_ENV} instead`)
    .option('--from-env <VARIABLE>', 'take the key from this environment variable instead of standard input')
    .action((o: O & { fromEnv?: string }) =>
      run(o, async (store) => {
        const s = await unlockTeamSecrets(store, mine(), await secretFromInput(o.fromEnv, 'testpion secrets team unlock …'));
        if (o.json) printJson(s);
        else console.log(green(`The team secrets open here: ${s.names.length} shared`));
      }),
    );

  const scope = (o: O, keys: string[]) => {
    if (!o.environment === !o.global) throw new CliError('Say which secrets: -e <environment>, or --global for workspace variables', EXIT.CONFIG_ERROR);
    return { environment: o.global ? undefined : o.environment, keys: keys.length ? keys : undefined };
  };

  cmd('share', 'encrypt values of this computer (the vault, or TESTPION_SECRET_* variables) into the file: every secret variable of the environment, or the ones named')
    .argument('[names...]', 'secret variables (default: all)')
    .option('-e, --environment <name>', 'of this environment')
    .option('--global', 'of the workspace variables')
    .action((names: string[], o: O) =>
      run(o, async (store) => {
        const r = await shareSecrets(store, mine(), scope(o, names));
        if (!r.shared.length) process.exitCode = EXIT.TEST_FAILURE;
        if (o.json) return printJson(r);
        if (r.shared.length) console.log(green(`Shared ${r.shared.join(', ')}. Commit team-secrets.json.`));
        if (r.skipped.length) console.log(yellow(`No value on this computer: ${r.skipped.join(', ')}`));
        if (!r.shared.length && !r.skipped.length) console.log(dim('There is no secret variable there.'));
      }),
    );

  cmd('remove', 'take values out of the file; this computer keeps them for itself. Earlier commits still hold them, encrypted')
    .argument('[names...]', 'secret variables (default: all)')
    .option('-e, --environment <name>', 'of this environment')
    .option('--global', 'of the workspace variables')
    .option('--left-over', 'the names no variable has any more')
    .action((names: string[], o: O & { leftOver?: boolean }) =>
      run(o, async (store) => {
        const r = await unshareSecrets(store, mine(), o.leftOver ? { leftOver: true } : scope(o, names));
        if (o.json) printJson(r);
        else console.log(r.removed.length ? green(`No longer shared: ${r.removed.join(', ')}`) : dim('None of these is shared.'));
      }),
    );

  cmd('rotate', 'a new key, with every value encrypted again under it: for when someone leaves. Values they have seen must be changed too, where they are used').action((o: O) =>
    run(o, async (store) => {
      const r = await replaceTeamKey(store, mine());
      if (o.json) return printJson(r);
      console.log(r.key);
      console.error(`${green(`${r.secrets} encrypted under the new key`)} (the line above). ${HAND_OVER} Commit team-secrets.json; everyone enters the new key once.`);
    }),
  );
}
