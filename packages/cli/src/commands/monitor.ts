/** Monitors: collections run on a schedule (list, add, remove, run now or when due, results, a long-running scheduler). */
import { Command } from 'commander';
import {
  MonitorScheduler,
  ALERT_LOOKBACK,
  monitorAlert,
  monitorOwners,
  alertSentText,
  monitorAlerts,
  sampleAlertResult,
  sendMonitorAlerts,
  deleteMonitor,
  executeMonitor,
  findMonitor,
  formatDuration,
  monitorScheduleText,
  isDue,
  lastMonitorResult,
  listMonitors,
  matchEnvironment,
  monitorDaily,
  monitorRequestStats,
  monitorResults,
  monitorStatus,
  monitorsStatus,
  monitorsStatusMarkdown,
  parseSchedule,
  parsePauseFor,
  pauseMonitor,
  resumeMonitor,
  saveMonitor,
  monitorConsent,
  shortId,
  type Monitor,
  type MonitorResult,
  type WorkspaceStore,
  monitorTenants,
  listMonitorDefinitions,
  monitorsStatusByOwner,
} from '@testpion/core';
import { EXIT, onStopSignals, green, red, yellow, dim, bold, CliError, printJson, respond, withWorkspace, warnUnknownGroup, cliContext, requireCollection, JSON_OPTION } from '../shared.js';
import { addOutputOptions, saveSurface, savedLine } from '../output-save.js';
import { resolveSelection } from '../run.js';
import { parseGates } from '@testpion/core';

const collect = (v: string, prev: string[] = []) => [...prev, v];

const statusText = (r?: MonitorResult) =>
  !r ? dim('never ran') : r.status === 'passed' ? green(`passed ${r.passed}/${r.total}`) : r.status === 'failed' ? red(r.reason && !(r.failed + r.errors) ? (r.reason.startsWith('p95') ? `too slow: ${r.reason}` : r.reason) : `failed ${r.failed + r.errors}/${r.total}`) : red(`error: ${r.error}`);

function runner(store: WorkspaceStore) {
  return (m: Monitor, trigger: MonitorResult['trigger']) => executeMonitor({ store, monitor: m, trigger, secretReads: { trustAll: true }, context: (o) => cliContext(store, o.environment, { collectionId: o.collectionId }) });
}

/** What a monitor runs, for lists: the collection's name or tests/<file>. */
function target(store: WorkspaceStore, m: Monitor): string {
  if (m.evaluation) return `evaluation ${m.evaluation}`;
  if (m.testFile) return `tests/${m.testFile}`;
  try {
    return store.getCollection(m.collectionId ?? '').name;
  } catch {
    return m.collectionId ?? '?';
  }
}

/** Where a monitor's alert goes, with the {{variables}} of its environment resolved. */
function alertText(store: WorkspaceStore, m: Monitor, text: string): string {
  const ctx = cliContext(store, m.environment);
  try {
    return ctx.vars.resolve(text);
  } finally {
    void ctx.dispose();
  }
}

/** Paused with no end (until `monitor resume`): itself, or the monitor of every tenant it is a tenant of. */
function pausedUntilResumed(store: WorkspaceStore, m: Monitor): boolean {
  const def = m.tenant ? listMonitorDefinitions(store).find((d) => d.id === m.tenant!.of) : m;
  return !!def && !def.enabled;
}

/** The monitor named, or (`group`) every monitor running in an environment of that group: a tenant's, for its deploy. */
function monitorsOf(store: WorkspaceStore, ref: string | undefined, group: string | undefined): Monitor[] {
  if (ref && group) throw new CliError('Name a monitor or give --group, not both', EXIT.CONFIG_ERROR);
  if (!group) {
    if (!ref) throw new CliError('Name the monitor (or give --group <group> for every monitor of a tenant)', EXIT.CONFIG_ERROR);
    return [findMonitor(store, ref)];
  }
  warnUnknownGroup(store, group);
  const want = group.trim().toLowerCase();
  const envs = store.listEnvironments();
  const of = listMonitors(store).filter((m) => !!m.environment && (matchEnvironment(envs, m.environment)?.group?.trim().toLowerCase() ?? '') === want);
  if (!of.length) throw new CliError(`No monitor runs in an environment of the group "${group}"`, EXIT.CONFIG_ERROR);
  return of;
}

export function registerMonitorCommands(program: Command): void {
  const mon = program.command('monitor').description('collections or test files (flows) that run on a schedule (monitors): list, add, remove, run, results, start the scheduler');

  mon
    .command('list')
    .description('monitors with their schedule, last result and next run (a grouped monitor: one row per tenant)')
    .requiredOption('-w, --workspace <nameOrPath>')
    .option('--group <group>', 'one tenant only: the monitors that run in an environment of this group')
    .option('--owner <team>', 'one team only: the monitors whose collection or test file this CODEOWNERS owner owns')
    .option(...JSON_OPTION)
    .action((o: { workspace: string; group?: string; owner?: string; json?: boolean }) =>
      withWorkspace(o.workspace, async (store) => {
        warnUnknownGroup(store, o.group);
        const want = o.group?.trim().toLowerCase();
        let monitors = listMonitors(store).filter((m) => !want || (m.environment ? store.getEnvironment(m.environment)?.group?.trim().toLowerCase() : '') === want);
        if (o.owner) {
          const team = o.owner.trim().replace(/^@/, '').toLowerCase();
          const owned: Monitor[] = [];
          for (const m of monitors) if ((await monitorOwners(store, m)).some((x) => x.replace(/^@/, '').toLowerCase() === team)) owned.push(m);
          monitors = owned;
        }
        const rows = monitors.map((m) => monitorStatus(store, m));
        if (o.json) return printJson(rows);
        if (!rows.length && (o.group || o.owner)) return console.log(dim(`No monitor of ${o.group ?? o.owner}.`));
        if (!rows.length) return console.log(dim('No monitors. Add one with: testpion monitor add <name> --collection <name> (or --test-file <path>) --every 15m -w <workspace>'));
        for (const r of rows) console.log(`${bold(r.name)}  ${dim(target(store, r))}  ${dim(r.enabled ? r.schedule : 'paused')}  ${statusText(r.lastResult)}${r.nextRunAt ? dim(`  next ${r.nextRunAt}`) : ''}`);
      }),
    );

  mon
    .command('add')
    .description('add a monitor (or replace one with the same name)')
    .argument('<name>')
    .requiredOption('-w, --workspace <nameOrPath>')
    .option('--collection <nameOrId>', 'collection to run')
    .option('--test-file <path>', 'or a test file / flow under tests/ to run (e.g. orders/new-order.yaml), with the test runner')
    .option('--rag-evaluation <name>', 'or a saved RAG evaluation: its questions go to the RAG system and are scored (see --gate, --judge-sample, --judge-budget)')
    .option('--evaluation <name>', 'or a saved prompt or agent evaluation, run on the schedule: a failing case fails the monitor, and --baseline previous also fails it when the pass rate falls more than --max-drop (default 0.1)')
    .option('--limit <n>', 'with --rag-evaluation: only the first n dataset records')
    .option('--gate <metric=value>', 'with --rag-evaluation: the lowest mean a metric may have (repeatable; the same names as `rag run --min`)', collect)
    .option('--judge-sample <share>', 'with --rag-evaluation: the share of samples (0 to 1) that get the judged metrics; the free metrics always run')
    .option('--judge-budget <usd>', 'with --rag-evaluation: stop judging for the day at this much (from the AI usage ledger); the rest is n/a')
    .option('--rotate', 'with --rag-evaluation and --limit: score a different --limit records each night (chosen by the UTC date), so a month covers the dataset')
    .option('--max-cost <usd>', 'with --rag-evaluation: stop judging in one run at this much; the rest is n/a, not a failed gate')
    .option('--baseline <run>', 'with --rag-evaluation: fail when a metric dropped against previous (the last run of this monitor), best (of the last 30) or a run id')
    .option('--max-drop <n>', 'with --baseline: the smallest drop that fails (default 0.05)')
    .requiredOption('--every <interval>', 'how often: minutes, or e.g. 15m, 1h, 1d (1 minute to 7 days); or at set times, a cron schedule in local time: "0 9 * * 1-5" (09:00 on weekdays), @daily')
    .option('--folder <nameOrId>', 'run only this folder or request (repeatable)', collect)
    .option('-e, --environment <name>', 'environment to run with')
    .option('--env-group <group>', 'run in every environment of this group (a tenant each: one monitor per environment in lists, the status page and alerts, from this one definition)')
    .option('-n, --iteration-count <n>', 'iterations per run')
    .option('--bail', 'stop a run at the first failure')
    .option('--webhook <url>', 'POST an alert here when the monitor starts failing or recovers (Slack / Teams / Discord webhook or any URL; {{variables}} work)')
    .option('--mail-to <addresses>', 'send the alert by mail to these addresses (commas between them); with --mail-server')
    .option('--mail-server <url>', 'the mail server: "smtps://user:{{mailPassword}}@smtp.example.com" or smtp:// (TLS when the server offers it); the password is a {{variable}} of the environment')
    .option('--mail-from <address>', 'the sender (default: the user of the server, or the first address of --mail-to)')
    .option('--no-mail', 'remove the mail alert')
    .option('--maintenance <cron>', 'a maintenance window that comes back, when no scheduled run starts (cron in local time: "0 2 * * 0" is Sundays at 02:00); with --maintenance-for')
    .option('--maintenance-for <duration>', 'how long the window lasts: 30m, 2h (at most 24h)')
    .option('--maintenance-reason <text>', 'why (shown while it lasts)')
    .option('--no-maintenance', 'remove the maintenance window')
    .option('--timezone <zone>', 'the time zone of a cron schedule and the maintenance window (an IANA name: Europe/Berlin, UTC; default: the local time of the computer that runs it); "" removes it')
    .option('--alert-after <n>', 'post the alert only at this many failures in a row (default 1: at the first); a blip stays quiet')
    .option('--max-p95 <ms>', 'fail a run whose p95 response time is over this many milliseconds (even when its checks pass)')
    .option('--min-cert-days <days>', 'fail a run when the TLS certificate of a host it calls expires within this many days')
    .option('--paused', 'save it paused')
    .option('--json', 'print the monitor as JSON')
    .action((name: string, o) =>
      withWorkspace(o.workspace, (store) => {
        o.ragEvaluation ??= o.evaluation;
        if ([o.collection, o.testFile, o.ragEvaluation].filter(Boolean).length !== 1) throw new CliError('Give --collection <name>, --test-file <path>, --rag-evaluation <name> or --evaluation <name> (one of them)', EXIT.CONFIG_ERROR);
        if (o.testFile && o.folder?.length) throw new CliError('--folder picks folders of a collection; a --test-file runs as a whole', EXIT.CONFIG_ERROR);
        const collection = o.collection ? requireCollection(store, String(o.collection), { loadable: true }) : undefined;
        const existing = listMonitorDefinitions(store).find((m) => m.name.toLowerCase() === name.toLowerCase());
        const m = saveMonitor(store, {
          id: existing?.id ?? shortId('mon-'),
          name,
          ...(collection ? { collectionId: collection.id, selection: resolveSelection(collection, o.folder) } : o.ragEvaluation ? { evaluation: String(o.ragEvaluation), ...(o.limit ? { limit: Number(o.limit) } : {}), ...(o.gate?.length ? { gates: parseGates(o.gate) } : {}), ...(o.judgeSample ? { judgeSample: Number(o.judgeSample) } : {}), ...(o.judgeBudget ? { judgeBudgetUsdPerDay: Number(o.judgeBudget) } : {}), ...(o.rotate ? { rotate: true } : {}), ...(o.maxCost ? { maxCostUsd: Number(o.maxCost) } : {}), ...(o.baseline ? { baseline: String(o.baseline) } : {}), ...(o.maxDrop ? { maxDrop: Number(o.maxDrop) } : {}) } : { testFile: String(o.testFile) }),
          environment: o.environment,
          // an environment named for an existing grouped monitor: it runs there from now on, no longer once per tenant
          environmentGroup: o.envGroup ? String(o.envGroup) : o.environment ? undefined : existing?.environmentGroup,
          ...parseSchedule(o.every),
          enabled: !o.paused,
          iterations: o.iterationCount ? Number(o.iterationCount) : undefined,
          bail: o.bail || undefined,
          webhook: o.webhook || existing?.webhook,
          // the mail alert: given (a part of it changes that part), removed (--no-mail), or kept as it was
          alertMail:
            o.mail === false
              ? undefined
              : o.mailTo !== undefined || o.mailServer !== undefined || o.mailFrom !== undefined
                ? { server: String(o.mailServer ?? existing?.alertMail?.server ?? ''), to: String(o.mailTo ?? existing?.alertMail?.to ?? ''), from: o.mailFrom !== undefined ? String(o.mailFrom) : existing?.alertMail?.from }
                : existing?.alertMail,
          alertAfter: o.alertAfter !== undefined ? Number(o.alertAfter) : existing?.alertAfter,
          maxP95Ms: o.maxP95 !== undefined ? Number(o.maxP95) : existing?.maxP95Ms,
          minCertDays: o.minCertDays !== undefined ? Number(o.minCertDays) : existing?.minCertDays,
          // a maintenance window: given, removed (--no-maintenance), or kept as it was
          quiet: typeof o.maintenance === 'string' ? { cron: o.maintenance, minutes: parsePauseFor(o.maintenanceFor ?? '60m'), ...(o.maintenanceReason ? { reason: String(o.maintenanceReason) } : {}) } : o.maintenance === false ? undefined : existing?.quiet,
          // the zone of the cron times: given (an empty one removes it), or kept as it was
          timezone: typeof o.timezone === 'string' ? o.timezone.trim() || undefined : existing?.timezone,
          // a production environment: data changes on its schedule only with --allow-production (kept while the environment is)
          // (for --env-group: each production environment of the group, by id)
          ...monitorConsent(store, { environment: o.environment, environmentGroup: o.envGroup ? String(o.envGroup) : o.environment ? undefined : existing?.environmentGroup }, existing, o.allowProduction === true),
        });
        if (o.json) printJson(m);
        else console.log(green(`${existing ? 'Updated' : 'Added'} monitor "${m.name}": ${target(store, m)}, ${m.enabled ? monitorScheduleText(m) : 'paused'}`));
      }),
    );

  mon
    .command('remove')
    .description('remove a monitor (its past results stay in runs/)')
    .argument('<nameOrId>')
    .requiredOption('-w, --workspace <nameOrPath>')
    .action((ref: string, o) =>
      withWorkspace(o.workspace, (store) => {
        const m = findMonitor(store, ref);
        deleteMonitor(store, m.id);
        respond({ removed: m.name, id: m.id }, () => console.log(green(`Removed monitor "${m.name}"`)));
      }),
    );

  mon
    .command('status')
    .description('every monitor as a status page: state now, uptime over the period and a block per day. --format html is one page to host (no script, works offline), md a table for a wiki, json the data')
    .option('--days <n>', 'days of uptime (1 to 90)', '30')
    .option('--group <group>', 'one tenant only: the monitors that run in an environment of this group (a page per customer)')
    .option('--owner <team>', 'one team only: the monitors whose collection or test file this CODEOWNERS owner owns (a page per team)')
    .option('-o, --out <file>', 'write the page (or table, or JSON) here; without it the table is printed')
    .option('--format <format>', 'html, md or json (default: from the file name, else html)')
    .requiredOption('-w, --workspace <nameOrPath>')
    .option(...JSON_OPTION)
    .action((o: { days: string; group?: string; owner?: string; out?: string; format?: string; workspace: string; json?: boolean }) =>
      withWorkspace(o.workspace, async (store) => {
        warnUnknownGroup(store, o.group);
        if (o.out) {
          const saved = await saveSurface({ store, surface: 'monitors.status', format: o.format ?? (/\.(md|json)$/i.test(o.out) ? o.out.replace(/^.*\./, '').toLowerCase() : 'html'), out: o.out, params: { days: Number(o.days) || 30, ...(o.group ? { group: o.group } : {}), ...(o.owner ? { owner: o.owner } : {}) } });
          return o.json ? printJson(saved) : console.log(savedLine(saved));
        }
        const status = o.owner ? await monitorsStatusByOwner(store, o.owner, { days: Number(o.days) || 30, group: o.group }) : monitorsStatus(store, { days: Number(o.days) || 30, group: o.group });
        if (o.json) return printJson(status);
        console.log(monitorsStatusMarkdown(status));
      }),
    );

  mon
    .command('pause')
    .description('pause a monitor: for a while (--for 2h, --until <time>: it runs again by itself when the time comes), else until `monitor resume`; --why is shown with it while it waits. --group pauses every monitor that runs in an environment of a tenant (its deploy)')
    .argument('[nameOrId]')
    .option('--group <group>', 'instead of one monitor: every monitor running in an environment of this group (a tenant each; a monitor of every tenant pauses for this tenant only)')
    .option('--for <duration>', 'how long: 30m, 2h, 1d')
    .option('--until <time>', 'an ISO time, e.g. 2026-11-02T09:00')
    .option('--why <reason>', 'why it waits (a deploy, a maintenance window)')
    .requiredOption('-w, --workspace <nameOrPath>')
    .action((ref: string | undefined, o: { group?: string; for?: string; until?: string; why?: string; workspace: string }) =>
      withWorkspace(o.workspace, (store) => {
        // with --group: a monitor already paused until resumed stays so (a timed pause would wake it when the time ends)
        const targets = monitorsOf(store, ref, o.group).filter((m) => !o.group || !pausedUntilResumed(store, m));
        const paused: Array<{ paused: string; id: string; pausedUntil?: string; pauseReason?: string; schedule: string }> = [];
        for (const m of targets) {
          let saved;
          try {
            saved = pauseMonitor(store, m.id, { minutes: o.for !== undefined ? parsePauseFor(o.for) : undefined, until: o.until, reason: o.why });
          } catch (e) {
            throw new CliError((e as Error).message, EXIT.CONFIG_ERROR);
          }
          const st = monitorStatus(store, findMonitor(store, m.id));
          paused.push({ paused: m.name, id: m.id, pausedUntil: saved.pausedUntil, pauseReason: saved.pauseReason, schedule: st.schedule });
        }
        respond(o.group ? { group: o.group, monitors: paused } : paused[0], () => {
          for (const p of paused) console.log(yellow(`"${p.paused}" ${p.schedule}`));
        });
      }),
    );

  mon
    .command('resume')
    .description('the schedule goes on now (ends a pause of either kind); --group resumes every monitor running in an environment of a tenant')
    .argument('[nameOrId]')
    .option('--group <group>', 'instead of one monitor: every monitor running in an environment of this group')
    .requiredOption('-w, --workspace <nameOrPath>')
    .action((ref: string | undefined, o: { group?: string; workspace: string }) =>
      withWorkspace(o.workspace, (store) => {
        // with --group: a tenant resumes its own pause only (a monitor of every tenant paused as a whole stays paused for the others)
        const resumed = monitorsOf(store, ref, o.group)
          .filter((m) => !o.group || !m.tenant || !!listMonitorDefinitions(store).find((d) => d.id === m.tenant!.of)?.pausedTenants?.[m.tenant.environmentId ?? ''])
          .map((m) => {
          const saved = resumeMonitor(store, m.id);
          return { resumed: m.name, id: m.id, schedule: monitorScheduleText(saved) };
        });
        respond(o.group ? { group: o.group, monitors: resumed } : resumed[0], () => {
          for (const r of resumed) console.log(green(`"${r.resumed}" runs ${r.schedule} again`));
        });
      }),
    );

  mon
    .command('run')
    .description('run monitors now: one by name, --all, or --due (the ones whose time has come; for cron). Exit code 1 if any failed')
    .argument('[nameOrId]')
    .requiredOption('-w, --workspace <nameOrPath>')
    .option('--all', 'every enabled monitor')
    .option('--due', 'only enabled monitors that are due')
    .option('--json', 'print the results as JSON')
    .action(async (ref: string | undefined, o) => {
      return withWorkspace(o.workspace, async (store) => {
        const all = listMonitors(store);
        const chosen = ref ? monitorTenants(store, findMonitor(store, ref)) : o.all ? all.filter((m) => m.enabled) : o.due ? all.filter((m) => isDue(m, lastMonitorResult(store, m.id))) : undefined;
        if (!chosen) throw new CliError('Name a monitor, or pass --all or --due', EXIT.CONFIG_ERROR);
        const run = runner(store);
        const results: Array<MonitorResult & { name: string; environment: string | null }> = [];
        for (const m of chosen) {
          if (!o.json) process.stdout.write(`${m.name} … `);
          const recent = monitorResults(store, m.id, ALERT_LOOKBACK);
          const r = await run(m, ref || o.all ? 'manual' : 'schedule');
          // cron (`--due`) and manual runs alert too: at the failure that makes the streak, and at the recovery after one
          if (monitorAlerts(m) && monitorAlert(m, r, recent)) {
            const sent = await sendMonitorAlerts(m, r, { resolve: (text) => alertText(store, m, text), owners: await monitorOwners(store, m) });
            if (!o.json) for (const s of sent) if (!s.ok || s.rejected) console.error(yellow(`alert of ${m.name}: ${alertSentText(s)}`));
          }
          results.push({ ...r, name: m.name, environment: m.environment ?? null });
          if (!o.json) console.log(`${statusText(r)} ${dim(`${formatDuration(r.durationMs)} · run ${r.runId}`)}`);
        }
        if (o.json) printJson(results);
        else if (!chosen.length) console.log(dim(o.due ? 'No monitors are due.' : 'No enabled monitors.'));
        process.exitCode = results.some((r) => r.status === 'error') ? EXIT.EXECUTION_ERROR : results.some((r) => r.status === 'failed') ? EXIT.TEST_FAILURE : EXIT.SUCCESS;
      });
    });

  mon
    .command('test-alert')
    .description('send a sample alert of a monitor to its webhook and by mail now, to check both before relying on them. Exit code 3 when one could not be sent')
    .argument('<nameOrId>')
    .requiredOption('-w, --workspace <nameOrPath>')
    .option(...JSON_OPTION)
    .action((ref: string, o) =>
      withWorkspace(o.workspace, async (store) => {
        const found = findMonitor(store, ref);
        // (a monitor of every tenant: one of them, for the values of its environment)
        const m = monitorTenants(store, found)[0] ?? found;
        if (!monitorAlerts(m)) throw new CliError(`"${m.name}" alerts nowhere: give it --webhook, or --mail-to and --mail-server (testpion monitor add)`, EXIT.CONFIG_ERROR);
        const sent = await sendMonitorAlerts({ ...m, name: `${m.name} (test alert)` }, sampleAlertResult(), { resolve: (text) => alertText(store, m, text), owners: await monitorOwners(store, m) });
        if (o.json) printJson({ monitor: m.name, alerts: sent });
        else for (const s of sent) console.log((s.ok && !s.rejected ? green : yellow)(alertSentText(s)));
        if (sent.some((s) => !s.ok)) process.exitCode = EXIT.EXECUTION_ERROR;
      }),
    );

  addOutputOptions(
    mon
      .command('results')
      .description("a monitor's recent results, newest first (--out saves them as CSV or JSON)")
      .argument('<nameOrId>')
      .requiredOption('-w, --workspace <nameOrPath>')
      .option('-n, --limit <n>', 'how many', '20')
      .option(...JSON_OPTION),
    'monitor.runs',
  ).action((ref: string, o) =>
      withWorkspace(o.workspace, async (store) => {
        const m = findMonitor(store, ref);
        if (o.out) {
          const saved = await saveSurface({ store, surface: 'monitor.runs', format: o.format, out: o.out, params: { monitor: m.id, limit: Number(o.limit) || 20 } });
          return o.json ? printJson(saved) : console.log(savedLine(saved));
        }
        const rows = monitorResults(store, m.id, Math.min(Number(o.limit) || 20, 500));
        if (o.json) return printJson(rows);
        if (!rows.length) return console.log(dim('No results yet.'));
        const ok = rows.filter((r) => r.status === 'passed').length;
        console.log(`${bold(m.name)}  ${dim(`${ok}/${rows.length} passed`)}`);
        for (const r of rows) console.log(`  ${r.startedAt}  ${statusText(r)}  ${dim(`${formatDuration(r.durationMs)} · ${r.trigger} · ${r.runId}`)}`);
      }),
    );

  mon
    .command('requests')
    .description("each request of a monitor over its latest runs, slowest first: median / p95 time and failures")
    .argument('<nameOrId>')
    .requiredOption('-w, --workspace <nameOrPath>')
    .option('-n, --runs <n>', 'how many of the latest runs', '20')
    .option(...JSON_OPTION)
    .action(async (ref: string, o) => {
      // not withStore: the results are read asynchronously, so the store closes after them
      return withWorkspace(o.workspace, async (store) => {
        const m = findMonitor(store, ref);
        const rows = await monitorRequestStats(store, m.id, { runs: Number(o.runs) || 20 });
        if (o.json) return printJson(rows);
        if (!rows.length) return console.log(dim('No results yet.'));
        const w = Math.min(56, Math.max(...rows.map((r) => r.name.length)));
        for (const r of rows)
          console.log(`${r.name.slice(0, w).padEnd(w)}  ${dim(`median ${r.medianMs ?? '-'} ms · p95 ${r.p95Ms ?? '-'} ms · ${r.runs} runs`)}${r.failed ? red(`  ${r.failed} failed: ${r.lastFailure ?? ''}`) : ''}`);
      });
    });

  mon
    .command('uptime')
    .description("a monitor's uptime per day, oldest first (like a status page)")
    .argument('<nameOrId>')
    .requiredOption('-w, --workspace <nameOrPath>')
    .option('-d, --days <n>', 'how many days', '30')
    .option(...JSON_OPTION)
    .action((ref: string, o) =>
      withWorkspace(o.workspace, (store) => {
        const m = findMonitor(store, ref);
        const days = monitorDaily(store, m.id, Number(o.days) || 30);
        const runs = days.reduce((n, d) => n + d.runs, 0);
        const passed = days.reduce((n, d) => n + d.passed, 0);
        const uptime = runs ? Math.round((passed / runs) * 1000) / 10 : undefined;
        if (o.json) return printJson({ monitor: m.name, uptime, runs, passed, days });
        console.log(`${bold(m.name)}  ${uptime === undefined ? dim('no runs in this period') : `${uptime === 100 ? green(`${uptime}%`) : uptime >= 90 ? yellow(`${uptime}%`) : red(`${uptime}%`)} ${dim(`of ${runs} runs over ${days.length} days`)}`}`);
        // one block per day: █ all passed, ▓ some failed, ░ mostly failed, · no runs
        console.log('  ' + days.map((d) => (!d.runs ? dim('·') : d.uptime === 100 ? green('█') : (d.uptime ?? 0) >= 90 ? yellow('▓') : red('░'))).join(''));
        for (const d of days.filter((x) => x.runs && x.uptime !== 100)) console.log(`  ${d.date}  ${red(`${d.uptime}%`)}  ${dim(`${d.passed}/${d.runs} passed`)}`);
      }),
    );

  mon
    .command('start')
    .description('run the scheduler until stopped (Ctrl+C): every monitor runs when it is due. For a server or a machine without the app open')
    .requiredOption('-w, --workspace <nameOrPath>')
    .option('--json', 'print each result as a JSON line')
    .action((o) =>
      withWorkspace(o.workspace, async (store) => {
        const run = runner(store);
        const scheduler = new MonitorScheduler({
          list: () => listMonitors(store),
          last: (id) => lastMonitorResult(store, id),
          recent: (id, n) => monitorResults(store, id, n),
          owners: (m) => monitorOwners(store, m),
          run: (m) => run(m, 'schedule'),
          onResult: (m, r, prev) => {
            if (o.json) return printJson({ ...r, name: m.name });
            const changed = prev && prev.status !== r.status ? yellow(` (was ${prev.status})`) : '';
            console.log(`${dim(new Date().toISOString())}  ${m.name}  ${statusText(r)}${changed}`);
          },
          onError: (m, e) => console.error(red(`${m.name}: ${(e as Error).message}`)),
          resolve: (m, text) => alertText(store, m, text),
          onAlert: (m, r) => {
            if (!r.ok || r.rejected) console.error(yellow(`alert of ${m.name}: ${alertSentText(r)}`));
          },
        });
        const count = listMonitors(store).filter((m) => m.enabled).length;
        if (!o.json) console.log(dim(`Scheduler started: ${count} enabled monitor${count === 1 ? '' : 's'} in ${store.root}. Press Ctrl+C to stop.`));
        scheduler.start();
        await new Promise<void>((resolve) => {
          const keep = setInterval(() => undefined, 60_000);
          const off = onStopSignals(() => {
            off();
            clearInterval(keep);
            scheduler.stop();
            resolve();
          });
        });
      }),
    );
}
