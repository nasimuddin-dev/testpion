import type { Command } from 'commander';
import { forgetHost, forgetSecretReads, forgetTrustedCommands, trustCommand, trustSummary, reviewTrust, allowReviewed } from '@testpion/core';
import { dim, bold, green, yellow, printJson, withWorkspace, WORKSPACE_OPTION, JSON_RESULT_OPTION } from '../shared.js';

/** `testpion trust list|forget`: what the user allowed this workspace on this computer (programs, script hosts, secret reads). */
export function registerTrustCommands(program: Command): void {
  const trust = program.command('trust').description("what you allowed a workspace on this computer: the programs it may start, the hosts its scripts may reach, reading secrets (kept outside the workspace)");
  trust
    .command('list')
    .description('list the decisions for the workspace')
    .option(...WORKSPACE_OPTION)
    .option(...JSON_RESULT_OPTION)
    .action((o: { workspace?: string; json?: boolean }) =>
      withWorkspace(o.workspace, (store) => {
        const s = trustSummary(store);
        if (o.json) return printJson(s);
        if (!s.commands.length && !s.hosts.length && !s.secretReads) return console.log(dim('Nothing is allowed for this workspace.'));
        for (const c of s.commands)
          console.log(`${bold('program')}  ${[c.command, ...c.args].join(' ')}${c.cwd ? `  in ${c.cwd}` : ''}${c.env && Object.keys(c.env).length ? `  with ${Object.entries(c.env).map(([k, v]) => `${k}=${v}`).join(' ')}` : ''}  ${dim(c.at)}`);
        for (const h of s.hosts) console.log(`${bold('host')}     ${h.host === '*' ? 'any host' : h.host}  ${dim(h.at)}`);
        if (s.secretReads) console.log(`${bold('secrets')}  scripts may read secret variables  ${dim(s.secretReads.at)}`);
      }),
    );
  trust
    .command('review')
    .description('list what the files of the workspace ask for before any of it runs: the programs they start, the hosts their scripts send to, reading secrets; --allow allows all of it on this computer')
    .option('--allow', 'allow everything listed (read the list first)')
    .option(...WORKSPACE_OPTION)
    .option(...JSON_RESULT_OPTION)
    .action((o: { workspace?: string; json?: boolean; allow?: boolean }) =>
      withWorkspace(o.workspace, async (store) => {
        let r = await reviewTrust(store);
        if (o.allow) r = await allowReviewed(store, { programs: r.programs.map((p) => p.id), hosts: r.hosts.map((h) => h.host), secrets: true });
        if (o.json) return printJson(r);
        const line = (kind: string, what: string, x: { from: string[]; allowed: boolean }) => console.log(`${x.allowed ? green('allowed') : yellow('asks   ')}  ${bold(kind)}  ${what}  ${dim(x.from.join(', '))}`);
        for (const p of r.programs) line('program', `${p.line}${p.cwd ? `  in ${p.cwd}` : ''}${p.env ? `  with ${Object.entries(p.env).map(([k, v]) => `${k}=${v}`).join(' ')}` : ''}`, p);
        for (const h of r.hosts) line('host   ', h.host, h);
        if (r.secretReads) line('secrets', 'scripts read secret variables', r.secretReads);
        if (!r.programs.length && !r.hosts.length && !r.secretReads) console.log(dim('The workspace asks for nothing beyond sending its own requests.'));
        else if (r.waiting) console.log(dim(`${r.waiting} not allowed on this computer yet. Allow all of it with: testpion trust review --allow`));
      }),
    );
  trust
    .command('command <program> [args...]')
    .description(
      'allow a command step (type: command) of the workspace to run exactly this program with these arguments, as the step writes them ({{variables}} unfilled); a step that sets cwd: or env: is allowed with them (--cwd, --env); put -- before a program with options: trust command -- node seed.js --count 3',
    )
    .option('--cwd <folder>', "the step's cwd:, as the step writes it")
    .option('--env <NAME=value>', "an environment variable of the step's env:, as the step writes it (repeat for each)", (v: string, all: string[]) => [...all, v], [] as string[])
    .option(...WORKSPACE_OPTION)
    .option(...JSON_RESULT_OPTION)
    .action((command: string, args: string[], o: { workspace?: string; json?: boolean; cwd?: string; env?: string[] }) =>
      withWorkspace(o.workspace, (store) => {
        const env: Record<string, string> = {};
        for (const pair of o.env ?? []) {
          const at = pair.indexOf('=');
          if (at < 1) throw new Error(`--env takes NAME=value, not ${pair}`);
          env[pair.slice(0, at)] = pair.slice(at + 1);
        }
        const setting = { ...(o.cwd ? { cwd: o.cwd } : {}), ...(Object.keys(env).length ? { env } : {}) };
        trustCommand(store, command, args, setting);
        if (o.json) return printJson(trustSummary(store));
        console.log(`Allowed for this workspace on this computer: ${bold([command, ...args].join(' '))}${setting.cwd ? ` in ${setting.cwd}` : ''}${setting.env ? ` with ${Object.keys(setting.env).join(', ')}` : ''}`);
      }),
    );
  trust
    .command('forget')
    .description('forget decisions: one host (--host), the secret reads (--secrets), or everything (--all)')
    .option('--host <host>', 'forget this host')
    .option('--secrets', 'forget that scripts may read secrets')
    .option('--all', 'forget every decision, programs included')
    .option(...WORKSPACE_OPTION)
    .option(...JSON_RESULT_OPTION)
    .action((o: { workspace?: string; json?: boolean; host?: string; secrets?: boolean; all?: boolean }) =>
      withWorkspace(o.workspace, (store) => {
        if (o.all || (!o.host && !o.secrets)) forgetTrustedCommands(store);
        if (o.host) forgetHost(store, o.host);
        if (o.secrets) forgetSecretReads(store);
        const s = trustSummary(store);
        if (o.json) return printJson(s);
        console.log(dim('Forgotten.'));
      }),
    );
}
