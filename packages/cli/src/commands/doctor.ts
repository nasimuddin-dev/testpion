/** `testpion doctor`: is this machine (and the workspace) ready to run TestPion? */
import { accessSync, constants, existsSync } from 'node:fs';
import { Command } from 'commander';
import { currentNet, gitIdentity, isInGitRepository, missingSecrets, WorkspaceManager, workspaceStorage, ENGINE_VERSION, collectDiagnostics, diagnosticsSummary, repairIntegrity, type IntegrityRepair } from '@testpion/core';
import { cliSecrets, EXIT, green, red, yellow, dim, bold, printJson, findWorkspaceUp, withWorkspace, WORKSPACE_OPTION } from '../shared.js';

interface Check {
  name: string;
  status: 'ok' | 'warn' | 'error';
  detail: string;
}

export function registerDoctorCommand(program: Command): void {
  program
    .command('doctor')
    .description('check that this machine and the workspace are ready: Node.js, SQLite, the app folder, secrets, proxy and certificates, and the workspace files (exit 1 on an error)')
    .option(...WORKSPACE_OPTION)
    .option('--fix', 'repair the workspace files where there is one right answer (ids used twice, folders that are gone, a file that no longer reads and has an earlier save); testpion git undo takes it back')
    .option('--dry-run', 'with --fix: change nothing, say what would be repaired')
    .option('--proxy-for <url>', 'also say which proxy this address goes through (environment variables, TESTPION_PAC)')
    .option('--json', 'print the checks as JSON')
    .action(async (o: { workspace?: string; fix?: boolean; dryRun?: boolean; proxyFor?: string; json?: boolean }) => {
      const checks: Check[] = [];
      let integrity: IntegrityRepair | undefined;
      const add = (name: string, status: Check['status'], detail: string) => checks.push({ name, status, detail });

      const [major, minor] = process.versions.node.split('.').map(Number) as [number, number];
      add(
        'Node.js',
        major > 22 || (major === 22 && minor >= 5) ? 'ok' : major >= 20 ? 'warn' : 'error',
        `${process.versions.node}${major < 22 ? ' (22.5 or newer is needed for SQLite datasets and the fast history index)' : ''}`,
      );
      let sqlite = false;
      try {
        const gbm = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
        const emit = process.emitWarning;
        process.emitWarning = (() => undefined) as typeof process.emitWarning;
        try {
          sqlite = !!(gbm?.('node:sqlite') as { DatabaseSync?: unknown } | undefined)?.DatabaseSync;
        } finally {
          process.emitWarning = emit;
        }
      } catch {
        sqlite = false;
      }
      add('SQLite', sqlite ? 'ok' : 'warn', sqlite ? 'node:sqlite is available' : 'not available: history uses a slower JSON-lines file and SQLite datasets do not work');

      const mgr = new WorkspaceManager();
      try {
        accessSync(mgr.appDir, constants.W_OK);
        add('App folder', 'ok', `${mgr.appDir} is writable`);
      } catch {
        add('App folder', existsSync(mgr.appDir) ? 'error' : 'warn', existsSync(mgr.appDir) ? `${mgr.appDir} is not writable` : `${mgr.appDir} does not exist yet (created on first use)`);
      }
      const settings = mgr.loadSettings();
      const secretVars = Object.keys(process.env).filter((k) => k.startsWith('TESTPION_SECRET_'));
      add(
        'Secrets',
        'ok',
        secretVars.length
          ? `${secretVars.length} TESTPION_SECRET_* environment variable${secretVars.length === 1 ? '' : 's'}`
          : 'none in the environment (the CLI reads secrets from TESTPION_SECRET_* variables or {{$env.NAME}})',
      );

      const proxyEnv = ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy', 'ALL_PROXY', 'all_proxy'].find((k) => process.env[k]);
      const proxyMode = settings.proxy?.mode ?? 'env';
      add('Proxy', 'ok', process.env.TESTPION_NO_PROXY ? 'off (TESTPION_NO_PROXY)' : process.env.TESTPION_PAC ? `PAC file: ${process.env.TESTPION_PAC}` : proxyMode === 'off' ? 'off' : proxyMode === 'pac' ? `PAC file: ${settings.proxy?.pacUrl ?? '(no address)'}` : proxyMode === 'custom' ? `custom: ${settings.proxy?.url ?? '(no URL)'}` : proxyEnv ? `from ${proxyEnv}` : 'none (direct connections)');
      if (o.proxyFor) {
        try {
          const to = await currentNet().route(o.proxyFor);
          add('Proxy for', 'ok', `${o.proxyFor}: ${to ? to.replace(/\/\/[^/@]*@/, '//') : 'direct'}`);
        } catch (e) {
          add('Proxy for', 'error', URL.canParse(o.proxyFor) ? (e as Error).message : `"${o.proxyFor}" is not an address (for example https://api.example.com)`);
        }
      }
      if (process.env.NODE_EXTRA_CA_CERTS)
        add(
          'Certificates',
          existsSync(process.env.NODE_EXTRA_CA_CERTS) ? 'ok' : 'error',
          `NODE_EXTRA_CA_CERTS=${process.env.NODE_EXTRA_CA_CERTS}${existsSync(process.env.NODE_EXTRA_CA_CERTS) ? '' : ' (file not found)'}`,
        );
      if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') add('TLS', 'warn', 'NODE_TLS_REJECT_UNAUTHORIZED=0 turns certificate checks off for every request');

      const where = o.workspace ? undefined : findWorkspaceUp(process.cwd());
      if (o.workspace || where) {
        try {
          await withWorkspace(o.workspace, async (store) => {
            const files = (integrity = repairIntegrity(store, { dryRun: !o.fix || !!o.dryRun }));
            const cols = store.listCollections();
            const broken = cols.filter((c) => (c as { problem?: string }).problem);
            add('Workspace', 'ok', `${store.workspace.name} (${store.root})`);
            add(
              'Collections',
              broken.length ? 'error' : 'ok',
              broken.length
                ? `${broken.length} of ${cols.length} cannot be read: ${broken.map((c) => `${c.name}: ${(c as { problem?: string }).problem}`).join('; ')}`
                : `${cols.length} collection${cols.length === 1 ? '' : 's'}`,
            );
            const bad = files.findings.some((f) => f.severity === 'error');
            add('Files', bad ? 'error' : files.findings.length ? 'warn' : 'ok', files.findings.length ? `${files.findings.length} problem${files.findings.length === 1 ? '' : 's'} in ${files.files} files` : `${files.files} files are whole`);
            const envs = store.listEnvironments();
            add('Environments', 'ok', envs.length ? envs.map((e) => e.name + (e.isProduction ? ' (production)' : '')).join(', ') : 'none');
            add('History index', store.meta.backend === 'sqlite' ? 'ok' : 'warn', store.meta.backend === 'sqlite' ? 'SQLite' : 'JSON lines (slower; needs Node.js 22.5+ for SQLite)');
            const miss = missingSecrets(store, cliSecrets());
            add('Secret values', miss.count ? 'warn' : 'ok', miss.count ? `${miss.text} Give them to the CLI as environment variables: ${miss.items.slice(0, 6).map((i) => i.envVar).join(', ')}${miss.count > 6 ? ' …' : ''}` : 'every secret variable has a value here');
            // a workspace in git: git needs a name and an e-mail to sign a commit
            if (isInGitRepository(store.root)) {
              const who = await gitIdentity(store.root);
              add('Git identity', who.ok ? 'ok' : 'warn', who.ok ? `${who.name} <${who.email}>` : 'git does not know who you are, so a commit fails: testpion git identity --name "Your Name" --email you@example.com');
            }
            const u = workspaceStorage(store);
            add(
              'Kept data',
              u.totalBytes > 2 * 1024 ** 3 ? 'warn' : 'ok',
              `${(u.totalBytes / 1048576).toFixed(1)} MB in ${u.runs} runs, ${u.history} history entries, ${u.traces} traces${u.totalBytes > 2 * 1024 ** 3 ? ' (clean up with testpion storage --delete-runs-older-than 30)' : ''}`,
            );
          });
        } catch (e) {
          add('Workspace', 'error', (e as Error).message);
        }
      } else add('Workspace', 'warn', 'none here: pass -w <name or folder>, or run in a workspace folder');

      const failed = checks.some((c) => c.status === 'error');
      if (o.json) printJson({ version: ENGINE_VERSION, ok: !failed, checks, ...(integrity ? { files: integrity } : {}) });
      else {
        console.log(bold(`TestPion ${ENGINE_VERSION} doctor`));
        for (const c of checks) console.log(`${c.status === 'ok' ? green('✓') : c.status === 'warn' ? yellow('!') : red('✗')} ${c.name.padEnd(14)} ${c.status === 'ok' ? dim(c.detail) : c.detail}`);
        for (const f of integrity?.findings ?? []) console.log(`  ${f.severity === 'error' ? red('✗') : yellow('!')} ${f.message}\n    ${dim(f.fix ? `--fix can ${f.fix}` : (f.todo ?? ''))}`);
        if (integrity && !integrity.dryRun && integrity.repaired.length) {
          console.log(green(`Repaired ${integrity.repaired.length}:`));
          for (const f of integrity.repaired) console.log(`  ${f.message}: ${f.fix}`);
          console.log(dim(`Take it back with: testpion git undo ${integrity.undoId}`));
        }
      }
      process.exitCode = failed ? EXIT.CONFIG_ERROR : EXIT.SUCCESS;
    });
}

/** `testpion diagnostics`: what a bug report needs (versions, settings without secrets, the end of the app log, the workspace's size), masked. */
export function registerDiagnosticsCommand(program: Command): void {
  program
    .command('diagnostics')
    .description('print what a bug report needs: versions, settings without secrets, the last 500 log records, the workspace size (home folders, tokens and passwords are masked)')
    .option(...WORKSPACE_OPTION)
    .option('--json', 'print the diagnostics as JSON')
    .action(async (o: { workspace?: string; json?: boolean }) => {
      const mgr = new WorkspaceManager();
      let workspace: Record<string, unknown> | undefined;
      let metaBackend: string | undefined;
      const problems: string[] = [];
      if (o.workspace || findWorkspaceUp(process.cwd())) {
        try {
          await withWorkspace(o.workspace, (store) => {
            const u = workspaceStorage(store);
            metaBackend = store.meta.backend;
            if (store.meta.problem) problems.push(store.meta.problem.message);
            workspace = { collections: store.listCollections().length, environments: store.listEnvironments().length, runs: u.runs, historyEntries: u.history, traces: u.traces, megabytes: Math.round(u.totalBytes / 1048576) };
          });
        } catch (e) {
          problems.push((e as Error).message);
        }
      }
      const d = collectDiagnostics({ settings: mgr.loadSettings(), appDir: mgr.appDir, workspace, problems, metaBackend });
      if (o.json) printJson(d);
      else console.log(diagnosticsSummary(d));
    });
}
