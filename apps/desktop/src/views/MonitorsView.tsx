import { useUnsaved } from '../lib/unsaved-work';
import { RecentRuns } from '../components/charts';
import { AiAction } from '../components/ai/AiAction';
import { AlarmClock, ChevronDown, Folder, KeyRound, Pause, Pencil, Play, Plus } from 'lucide-react';
import { DocTabStrip } from '../components/DocTabStrip';
import { noteClosedTabs } from '../lib/closed-tabs';
import { LABEL } from '../lib/vocabulary';
import { ItemBreadcrumb } from '../components/ItemBreadcrumb';
import { openItemMenu } from '../lib/item-menu';
import { SidebarShell } from '../components/SidebarShell';
import { MonitorCharts } from '../components/MonitorCharts';
import { MonitorRequests } from '../components/MonitorRequests';
import { FolderList, type FolderListOps } from '../components/FolderList';
import { EnvironmentsPane } from '../components/SidebarPanes';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useDoc } from '../lib/docs';
import { touchesFiles, type DataChangedEvent } from '../lib/data-changed';
import { asError, call, on } from '../api';
import type { MonitorResult } from '../lib/monitor-alerts';
import { useIntent } from '../hooks';
import { promptText, toastError, useApp, attempt, selectEnvironments, confirmAction } from '../store';
import { deleteWithUndo, removeToTrash } from '../lib/undo-delete';
import { restoreFolder } from '../components/FolderList';
import { openRef } from '../lib/open-ref';
import type { Collection, CollectionNode, Library } from '../types';
import { formatCost, formatMs, timeAgo, plural } from '../lib/format';
import { RagMonitorFields } from '../components/rag/RagMonitorFields';
import { EvalCostLine } from '../components/ai/EvalCostLine';
import { useEvalEstimate, type CostDraft } from '../lib/eval-estimate';
import { ApprovalNotice, Badge, Button, Checkbox, cx, Empty, Field, Input, Menu, Metric, MetricGrid, ModalOrPanel, NamedOptions, PageHeader, SectionTitle, Select, Split, StatusDot, Toggle, Tooltip, type MenuItem } from '../components/ui';
import { NoOpenItems } from '../components/LibraryTabStrip';
import { useCollectionTree } from '../lib/collections-store';
import { useLibrary } from '../lib/library';
import { VarInput } from '../components/VarInput';
import { useExternalChange } from '../lib/external-change';
import { EnvBadge, EnvSelect } from '../components/EnvSelect';
import { OutputActions } from '../components/output/OutputFrame';
import type { OutputSpec } from '../components/output/output-core';
import { outputFileName, COLLECTION_CALL_LIBRARIES, cronProblem, cronRunsPerMonth, describeCron, nextCronTimes, timeZoneProblem } from '@testpion/shared';
import { SuggestInput } from '../components/SuggestInput';

/** The tab of a monitor being created (not saved yet, so no id). */
const NEW_TAB = 'new';

interface MonitorDraft {
  id?: string;
  name: string;
  /** The time zone of its cron times (IANA); unset: the local time of the computer that runs it. */
  timezone?: string;
  /** The collection it runs ('' when it runs a test file). */
  collectionId: string;
  selection?: string[];
  /** Or a test file / flow under tests/ (the collection is then ''). */
  testFile?: string;
  /** Or a saved RAG evaluation (its id or name): scored, and failed by its gates. */
  evaluation?: string;
  limit?: number;
  gates?: Record<string, number>;
  judgeSample?: number;
  judgeBudgetUsdPerDay?: number;
  rotate?: boolean;
  maxCostUsd?: number;
  baseline?: string;
  maxDrop?: number;
  environment?: string;
  /** Every environment of this group instead (one monitor per environment in the list, from this definition). */
  environmentGroup?: string;
  everyMinutes: number;
  /** At set times instead: a cron schedule in this computer's local time ("0 9 * * 1-5"). */
  cron?: string;
  /** A maintenance window that comes back: no scheduled run starts inside it. */
  quiet?: { cron: string; minutes: number; reason?: string };
  enabled: boolean;
  iterations?: number;
  bail?: boolean;
  webhook?: string;
  /** The alert by mail: the server (its password is a {{variable}}), who gets it, from whom. */
  alertMail?: { server: string; to: string; from?: string };
  alertAfter?: number;
  /** Fail runs whose p95 response time is over this (ms). */
  maxP95Ms?: number;
  minCertDays?: number;
  folder?: string;
}

const NEEDS_APPROVAL = 'This monitor came with a pull or a clone, or was changed outside this app: its schedule does not run on this computer until you allow it';
/** The monitor's own name: a tenant's row is "<monitor> · <environment>". */
const definitionName = (m: { name: string; tenant?: unknown }) => (m.tenant ? m.name.replace(/ · [^·]*$/, '') : m.name);

interface MonitorRow extends MonitorDraft {
  id: string;
  /** A row of a grouped definition (one per environment of the group): which definition and which environment. */
  tenant?: { of: string; environment: string };
  /** It came with a pull or a clone (or changed outside this app): its schedule waits for "Allow on this computer". */
  needsApproval?: boolean;
  schedule: string;
  /** Off, or paused for a while (`pausedUntil` in the future, with `pauseReason`). */
  paused?: boolean;
  pausedUntil?: string;
  pauseReason?: string;
  lastResult?: MonitorResult;
  /** Statuses of the latest runs, oldest first. */
  recent?: string[];
  /** Share of the last 7 days' runs that passed. */
  uptime7d?: number;
  nextRunAt?: string;
  due: boolean;
  running: boolean;
}

const UNITS = [
  { id: 'm', label: 'minutes', f: 1 },
  { id: 'h', label: 'hours', f: 60 },
  { id: 'd', label: 'days', f: 1440 },
] as const;

const tone = (s?: MonitorResult['status']) => (s === 'passed' ? 'ok' : s ? 'bad' : 'default');
const statusLabel = (r?: MonitorResult) => (!r ? 'Never ran' : r.status === 'passed' ? 'Passed' : r.status === 'failed' ? (r.reason && !(r.failed + r.errors) ? (r.reason.startsWith('p95') ? 'Too slow' : 'Attention') : 'Failed') : 'Could not run');

export function MonitorsView() {
  const [rows, setRows] = useState<MonitorRow[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [sel, setSel] = useState<string>();
  const [resultsById, setResultsById] = useState<Record<string, MonitorResult[]>>({});
  const collections = useCollectionTree();
  const [editing, setEditing] = useState<MonitorDraft>();
  // another monitor or a new form: unsaved edits are asked about first, and the new form starts from its own values
  const editorDirty = useRef(false);
  const [editKey, setEditKey] = useState(0);
  const edit = async (next: MonitorDraft | undefined) => {
    if (editorDirty.current && !(await confirmAction({ title: 'Unsaved changes', message: 'The monitor has unsaved changes.', confirmLabel: 'Discard changes', danger: true }))) return false;
    editorDirty.current = false;
    setEditKey((k) => k + 1);
    setEditing(next);
    return true;
  };
  const [busy, setBusy] = useState<string[]>([]);
  // monitors open in tabs, like requests (several can be open and running at once); remembered
  const [openIds, setOpenIds] = useState<string[]>(() => {
    try {
      const v = JSON.parse(localStorage.getItem('aps.monitorTabs') ?? '[]');
      return Array.isArray(v) ? v : [];
    } catch {
      return [];
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem('aps.monitorTabs', JSON.stringify(openIds));
    } catch {
      /* storage unavailable */
    }
  }, [openIds]);
  /** Open a monitor in its tab (or bring its tab forward). */
  const openTab = async (id: string) => {
    if (editing && !(await edit(undefined))) return;
    setOpenIds((ids) => (ids.includes(id) ? ids : [...ids, id]));
    setSel(id);
  };
  const closeTabs = (ids: string[]) => {
    const rest = openIds.filter((x) => !ids.includes(x));
    setOpenIds(rest);
    if (sel && ids.includes(sel)) {
      const i = openIds.indexOf(sel);
      setSel(rest[Math.min(i, rest.length - 1)]);
    }
  };
  const toast = useApp((s) => s.toast);

  // folders of the list (empty ones included) live in the workspace library "monitors"
  const [folders, setFolders] = useState<string[]>([]);
  const load = useCallback(async () => {
    const [list, lib] = await Promise.all([call<MonitorRow[]>('monitor.list'), call<Library<unknown>>('lib.get', { kind: 'monitors' }).catch(() => ({ folders: [], items: [] }))]);
    setRows(list);
    setFolders(lib.folders);
    setLoaded(true);
    // deleted monitors leave their tabs
    setOpenIds((ids) => ids.filter((id) => list.some((m) => m.id === id)));
    setSel((s) => (s && list.some((m) => m.id === s) ? s : list[0]?.id));
  }, []);
  const loadResults = useCallback(async (id?: string) => {
    if (!id) return;
    const list = await call<MonitorResult[]>('monitor.results', { id, limit: 100 });
    setResultsById((r) => ({ ...r, [id]: list }));
  }, []);

  useEffect(() => void load(), [load]);
  // monitors saved elsewhere (the sidebar, the CLI, an AI agent through MCP) show up here: a change of the library
  // (the monitors live there), once a burst of saves settled; a run's results or a request sent change nothing here
  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | undefined;
    const off = on<DataChangedEvent>('data.changed', (e) => {
      if (!touchesFiles(e, ['library'])) return;
      clearTimeout(t);
      t = setTimeout(() => void load(), 300);
    });
    return () => (clearTimeout(t), off());
  }, [load]);
  useEffect(() => void loadResults(sel), [sel, loadResults]);
  // scheduled runs finish in the background: refresh the list and the open monitor
  useEffect(() => {
    const offResult = on<{ result: MonitorResult }>('monitor.result', ({ result }) => {
      void load();
      // every open tab keeps its runs up to date, not only the one on screen
      if (openIds.includes(result.monitorId) || result.monitorId === sel) void loadResults(result.monitorId);
    });
    const offStart = on('monitor.started', () => void load());
    return () => (offResult(), offStart());
  }, [load, loadResults, sel, openIds]);
  // the monitor on screen always has a tab
  useEffect(() => {
    if (sel && !openIds.includes(sel)) setOpenIds((ids) => (ids.includes(sel) ? ids : [...ids, sel]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sel]);
  // "next run in …" stays current while the view is on screen
  const { active } = useDoc();
  const [, tick] = useState(0);
  useEffect(() => {
    if (!active) return;
    tick((n) => n + 1);
    const t = setInterval(() => tick((n) => n + 1), 30_000);
    return () => clearInterval(t);
  }, [active]);

  useIntent(
    'monitors',
    // create: { collectionId } (a collection's ▸ Monitor…) or { testFile } (a flow's Deploy ▸ Schedule): the editor opens prefilled
    (p?: { create?: { collectionId?: string; selection?: string[]; testFile?: string; environment?: string; evaluation?: string; evaluationName?: string }; monitorId?: string }) => {
      if (p?.monitorId) openTab(p.monitorId);
      if (p?.create?.evaluation) {
        // an evaluation's ▸ Monitor on a schedule…: nightly, with the pass-rate check on (a bot with sources keeps its own gates)
        void edit({ name: `${p.create.evaluationName ?? 'Evaluation'} nightly`, collectionId: '', evaluation: p.create.evaluation, everyMinutes: 1440, enabled: true, environment: useApp.getState().environment });
      } else if (p?.create) {
        const testFile = p.create.testFile || undefined;
        const name = testFile ? testFile.replace(/^.*\//, '').replace(/\.(ya?ml|json)$/i, '') : '';
        void edit({ name, collectionId: testFile ? '' : (p.create.collectionId ?? ''), selection: testFile ? undefined : p.create.selection, testFile, everyMinutes: 15, enabled: true, environment: p.create.environment ?? useApp.getState().environment });
      }
    },
    'monitors',
  );

  const current = rows.find((m) => m.id === sel);
  const colName = (id: string) => collections.find((c) => c.id === id)?.name ?? 'missing collection';
  /** What a monitor runs, as lists show it: its collection, or tests/<file>. */
  // what a monitor runs, by name: a test file, a saved evaluation (prompt, agent or bot with sources), else its collection
  const savedEvaluations = useLibrary<{ type?: string }>('evaluations');
  const targetName = (m: MonitorDraft) =>
    m.testFile ? `tests/${m.testFile}` : m.evaluation ? `evaluation ${savedEvaluations.lib.items.find((i) => i.id === m.evaluation || i.name === m.evaluation)?.name ?? m.evaluation}` : colName(m.collectionId);

  const run = async (m: MonitorRow) => {
    setBusy((b) => [...b, m.id]);
    try {
      const r = await call<MonitorResult>('monitor.run', { id: m.id });
      // a result that is not a plain pass says why in the same message ("attention: the certificate ends in 9 days")
      toast(`${m.name}: ${statusLabel(r).toLowerCase()} (${r.passed}/${r.total})${r.status !== 'passed' && (r.error || r.reason) ? `: ${r.error ?? r.reason}` : ''}`, r.status === 'passed' ? 'success' : 'error');
    } catch (e) {
      toastError(e);
    } finally {
      setBusy((b) => b.filter((x) => x !== m.id));
      await load();
      await loadResults(m.id);
    }
  };
  const save = async (d: MonitorDraft) => {
    const saved = await call<MonitorRow>('monitor.save', { monitor: d });
    editorDirty.current = false;
    setEditing(undefined);
    await load();
    setSel(saved.id);
  };
  /** Pause until resumed, or resume (a pause of either kind ends). */
  const toggle = async (m: MonitorRow) => {
    await attempt(async () => {
      await call(m.paused ? 'monitor.resume' : 'monitor.pause', { id: m.id });
    });
    await load();
  };
  /** Pause for a while, with why: the schedule goes on by itself when the time comes. */
  const pauseFor = async (m: MonitorRow, minutes: number | 'tomorrow') => {
    const reason = await promptText('Why is it paused?', { message: 'Shown with the monitor while it waits, for your team (optional)', value: '', okLabel: 'Pause' });
    if (reason == null) return;
    const until = minutes === 'tomorrow' ? (() => { const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(9, 0, 0, 0); return d.toISOString(); })() : undefined;
    await attempt(async () => {
      await call('monitor.pause', { id: m.id, ...(until ? { until } : { minutes }), reason: reason.trim() || undefined });
    });
    await load();
  };
  /** At once, with Undo in the message (the same as the list's Delete). */
  // a tenant row deletes the definition it comes from, so every tenant's row goes with it: the message says so
  const remove = (m: MonitorRow) => deleteWithUndo({ kind: 'monitor', name: definitionName(m), trash: true, run: () => monitorOps.deleteItem(m.id), note: m.tenant ? 'Every tenant of it went with it (one definition); its past runs stay in the Tests view' : 'Its past runs stay in the Tests view' });
  /** Pause, or Resume while it waits: also a monitor that is paused for a while (it is enabled then). */
  const pauseAction = (m: MonitorRow) => (m.paused ? { resume: () => void toggle(m) } : { pause: () => void toggle(m) });
  /** A tenant's row is named "<monitor> · <environment>": the monitor's own name is what is renamed, for every tenant. */
  const renameMonitor = async (m: MonitorRow) => {
    const own = definitionName(m);
    const name = (await promptText('Rename monitor', { message: m.tenant ? 'Monitor name (the same monitor runs for every environment of its group)' : 'Monitor name', value: own, okLabel: 'Rename' }))?.trim();
    if (name && name !== own) await update(m.id, { name: m.tenant ? `${name}${m.name.slice(own.length)}` : name });
  };
  /** The open monitor's ⋯ (its breadcrumb): its menu as its row in the list has it (lib/node-menu.ts): edit, run, pause, rename, duplicate, Delete… with Undo. */
  const monitorMenu = (m: MonitorRow): MenuItem[] =>
    openItemMenu('monitor', {
      ref: { kind: 'monitor', monitorId: m.id },
      name: m.name,
      on: {
        edit: () => void edit(m),
        run: () => void run(m),
        ...pauseAction(m),
        rename: () => void renameMonitor(m),
        duplicate: () => void monitorOps.duplicateItem?.(m.id),
        delete: () => void remove(m),
      },
      disabled: busy.includes(m.id) || m.running ? { run: 'It is running now' } : {},
    });

  /** The status page of every monitor (the output surface monitors.status): HTML to host, a Markdown table, or the data. */
  const statusSpec = useMemo<OutputSpec>(() => {
    const source = { kind: 'monitors-status' as const, days: 30, tzOffsetMin: new Date().getTimezoneOffset() };
    return {
      id: 'monitors.status',
      what: 'status page',
      name: outputFileName({ name: 'status', ext: '' }),
      formats: [
        { format: 'html', label: 'Status page (HTML, to host)', source, default: true },
        { format: 'md', label: 'Status table (Markdown)', source },
        { format: 'json', label: 'Status data (JSON)', source },
      ],
      empty: rows.length ? undefined : 'No monitors yet',
    };
  }, [rows.length]);
  const newDraft = (): MonitorDraft => ({ name: '', collectionId: collections[0]?.id ?? '', everyMinutes: 15, enabled: true, environment: useApp.getState().environment });
  /** Change the monitors library directly (folders): monitors keep their data, only folders change. */
  const editLibrary = async (fn: (lib: Library<unknown>) => Library<unknown>) => {
    const lib = await call<Library<unknown>>('lib.get', { kind: 'monitors' });
    await call('lib.save', { kind: 'monitors', library: fn(lib) });
    await load();
  };
  const update = async (id: string, change: Partial<MonitorDraft>) => {
    const m = rows.find((x) => x.id === id);
    if (!m) return;
    await attempt(async () => {
      await call('monitor.save', { monitor: { ...m, ...change } });
      await load();
    });
  };
  /**
   * The row of a monitor that runs in every environment of a group: its tenants' rows sit under it. Its dot is the worst
   * of theirs (running, failing, passing, never run) and it says how many pass.
   */
  const tenantsRow = (of: string) => {
    const parts = rows.filter((x) => x.tenant?.of === of);
    const failing = parts.filter((x) => x.lastResult && x.lastResult.status !== 'passed').length;
    const passing = parts.filter((x) => x.lastResult?.status === 'passed').length;
    const tone = parts.some((x) => x.running) ? 'accent' : failing ? 'bad' : passing ? 'ok' : 'muted';
    const first = parts[0]!;
    // the schedule of a tenant that is not paused on its own (else the first one's)
    const shown = parts.find((x) => !x.paused) ?? first;
    return {
      id: of,
      name: definitionName(first),
      icon: <StatusDot className="block" tone={tone} pulse={parts.some((x) => x.running)} />,
      badge: parts.some((x) => x.needsApproval) ? <Badge tone="warn" title={NEEDS_APPROVAL}>waits for you</Badge> : undefined,
      subtitle: `${targetName(first)}${shown.enabled ? ` · ${shown.schedule}` : ''} · ${failing ? `${failing} of ${parts.length} failing` : `${passing} of ${parts.length} passing`}`,
    };
  };
  const monitorOps: FolderListOps = {
    renameItem: (id, name) => update(id, { name }),
    moveItem: (id, folder) => update(id, { folder }),
    deleteItem: async (id) => {
      // to Recently deleted, with its place (a tenant's row deletes the definition it comes from); its past runs never go
      const back = await removeToTrash({ kind: 'monitor', monitorId: id });
      await load();
      return async () => {
        await back();
        await load();
      };
    },
    duplicateItem: async (id) => {
      const m = rows.find((x) => x.id === id);
      if (!m) return;
      // a tenant's row: the copy is of the monitor it comes from (every environment of the group), under the monitor's own name
      const { id: _id, lastResult: _r, running: _x, schedule: _s, nextRunAt: _n, due: _d, tenant, ...data } = m;
      const copy = await call<MonitorRow>('monitor.save', { monitor: { ...data, ...(tenant ? { environment: undefined } : {}), name: `${definitionName(m)} copy` } });
      await load();
      setSel(copy.id);
    },
    setFolders: (next) => editLibrary((lib) => ({ ...lib, folders: next })),
    renameFolder: (from, to) => editLibrary((lib) => ({ ...lib, folders: lib.folders.map((f) => (f === from ? to : f)), items: lib.items.map((i) => (i.folder === from ? { ...i, folder: to } : i)) })),
    deleteFolder: async (name) => {
      const was = new Set<string>();
      let at = -1;
      await editLibrary((lib) => ((at = lib.folders.indexOf(name)), { ...lib, folders: lib.folders.filter((f) => f !== name), items: lib.items.map((i) => (i.folder === name ? (was.add(i.id), { ...i, folder: undefined }) : i)) }));
      return () => editLibrary((lib) => ({ ...lib, folders: restoreFolder(lib.folders, name, at), items: lib.items.map((i) => (was.has(i.id) && !i.folder ? { ...i, folder: name } : i)) }));
    },
  };
  return (
    <Split id="monitors" sidebar initial={20} min={12}>
      <SidebarShell
        id="monitors"
        panes={[
          {
            id: 'monitors',
            label: 'Monitors',
            icon: <AlarmClock size={13} />,
            render: () => (
              <FolderList
                id="monitors"
                kind="monitor"
                title="Monitors"
                itemNoun="monitor"
                addLabel="New monitor"
                addDisabled={collections.length ? undefined : 'Create a collection first'}
                folders={folders}
                selected={editing ? undefined : sel}
                onSelect={openTab}
                onAdd={(folder) => void edit({ ...newDraft(), ...(folder ? { folder } : {}) })}
                items={rows.map((m) => ({
                  id: m.id,
                  // a tenant's row sits under its monitor's row: it is named by its environment there
                  name: m.tenant ? m.name.slice(definitionName(m).length).replace(/^ · /, '') || m.name : m.name,
                  folder: m.folder,
                  ...(m.tenant ? { parent: tenantsRow(m.tenant.of) } : {}),
                  icon: <StatusDot className="block" tone={m.running ? 'accent' : !m.lastResult ? 'muted' : m.lastResult.status === 'passed' ? 'ok' : 'bad'} pulse={m.running} />,
                  badge: m.needsApproval ? <Badge tone="warn" title={NEEDS_APPROVAL}>waits for you</Badge> : !m.paused ? <RecentRuns statuses={m.recent ?? []} /> : <Badge title={m.pausedUntil ? m.schedule : undefined}>paused</Badge>,
                  subtitle: `${targetName(m)}${m.enabled ? ` · ${m.schedule}` : ''}${m.uptime7d !== undefined ? ` · ${m.uptime7d}% (7 days)` : ''}${m.lastResult ? ` · ${timeAgo(m.lastResult.startedAt)}` : ''}`,
                }))}
                itemActions={(id) => {
                  const m = rows.find((x) => x.id === id)!;
                  return {
                    on: { edit: () => void openTab(id).then(() => edit(m)), run: () => void run(m), ...pauseAction(m), ...(m.tenant ? { rename: () => void renameMonitor(m) } : {}) },
                    disabled: busy.includes(id) || m.running ? { run: 'It is running now' } : {},
                  };
                }}
                // a grouped monitor's row: Run runs every tenant, Pause and Resume act on the monitor (so on every tenant)
                parentActions={(of) => {
                  // every tenant, also those a filter hides
                  const parts = rows.filter((x) => x.tenant?.of === of);
                  const paused = parts.every((x) => x.paused);
                  return {
                    on: {
                      run: () => void (async () => {
                        for (const m of parts) await run(m);
                      })(),
                      // the monitor's own pause or resume, never the first tenant's (undefined leaves it out of the menu)
                      pause: paused ? undefined : () => void attempt(() => call('monitor.pause', { id: of })).then(load),
                      resume: paused ? () => void attempt(() => call('monitor.resume', { id: of })).then(load) : undefined,
                    },
                    disabled: parts.some((x) => busy.includes(x.id) || x.running) ? { run: 'A tenant is running now' } : {},
                  };
                }}
                ops={monitorOps}
                empty={
                  <Empty
                    icon={<AlarmClock size={24} />}
                    title="No monitors yet"
                    actions={
                      collections.length
                        ? [{ label: 'New monitor', icon: <Plus size={12} />, onClick: () => void edit(newDraft()) }]
                        : [{ label: 'Create a collection first', onClick: () => useApp.getState().setView('collections'), primary: false }]
                    }
                  >
                    A monitor runs a collection (or some of its folders) on a schedule, in an environment you choose, and tells you when it starts failing: here, in the status bar, and by webhook or e-mail.
                  </Empty>
                }
              />
            ),
          },
          { id: 'environments', label: 'Environments', icon: <KeyRound size={13} />, render: () => <EnvironmentsPane /> },
        ]}
      />
      <div className="h-full min-h-0 flex flex-col">
        {(openIds.length > 0 || (editing && !editing.id)) && (
          <DocTabStrip<MonitorRow>
            label="Open monitors"
            view="monitors"
            activeId={editing && !editing.id ? NEW_TAB : sel}
            tabs={[
              ...openIds
                .map((id) => rows.find((m) => m.id === id))
                .filter((m): m is MonitorRow => !!m)
                .map((m) => {
                  const running = busy.includes(m.id) || m.running;
                  return {
                    id: m.id,
                    title: m.name,
                    badge: <StatusDot tone={running ? 'accent' : !m.lastResult ? 'muted' : m.lastResult.status === 'passed' ? 'ok' : 'bad'} pulse={running} />,
                    rename: 'inline' as const,
                    data: m,
                  };
                }),
              // the monitor being created: its tab closes by cancelling
              ...(editing && !editing.id ? [{ id: NEW_TAB, title: 'New monitor', badge: <StatusDot tone="muted" /> }] : []),
            ]}
            onSelect={({ id }) => {
              if (id === NEW_TAB) return;
              void edit(undefined).then((left) => left && setSel(id));
            }}
            onClose={(ids, closing) => {
              if (ids.includes(NEW_TAB)) void edit(undefined);
              // a closed monitor's tab can be reopened (Ctrl+Shift+T)
              noteClosedTabs(closing.map((t) => (t.data ? { ref: { kind: 'monitor', monitorId: t.data.id }, label: t.data.name } : undefined)));
              closeTabs(ids.filter((id) => id !== NEW_TAB));
            }}
            onRename={(t, name) => name && name !== t.title && void update(t.id, { name })}
            extraItems={({ id, data: m }) => [{ label: LABEL.runNow, icon: <Play size={13} />, disabled: !m || busy.includes(id) || m.running, reason: 'It is running now', onSelect: () => m && void run(m) }]}
          />
        )}
        <div className="flex-1 min-h-0 overflow-auto">
        {/* a monitor is created and edited here, like any item in its editor, not in a dialog */}
        {editing ? (
          <MonitorEditor key={editKey} draft={editing} collections={collections} onCancel={() => ((editorDirty.current = false), setEditing(undefined))} onSave={save} onDirty={(d) => (editorDirty.current = d)} />
        ) : current ? (
          <MonitorDetail
            m={current}
            results={resultsById[current.id] ?? []}
            collectionName={targetName(current)}
            folderNames={names(collections.find((c) => c.id === current.collectionId), current.selection)}
            busy={busy.includes(current.id) || current.running}
            onRun={() => void run(current)}
            onEdit={() => void edit(current)}
            onToggle={() => void toggle(current)}
            onPause={(minutes) => void pauseFor(current, minutes)}
            onApprove={() => attempt(async () => void (await call('monitor.approve', { id: current.id }))).then(load)}
            menu={monitorMenu(current)}
          />
        ) : (
          loaded &&
          (rows.length > 0 ? (
            // every tab closed: the shared empty state of a tab view (Tests, Load tests, Evaluations, Playground, Environments)
            <NoOpenItems icon={AlarmClock} title="No open monitors" newLabel="New monitor" onNew={() => void edit(newDraft())}>
              Open a monitor from the list: its uptime, response times and runs show here.
              <div className="mt-3 flex items-center justify-center gap-2 text-xs text-muted" data-output="monitors.status">
                <span>Every monitor as a page to host:</span>
                <OutputActions spec={statusSpec} />
              </div>
            </NoOpenItems>
          ) : (
            <Empty
              icon={<AlarmClock size={24} />}
              title="Run collections and flows on a schedule"
              actions={[{ label: 'New monitor', icon: <Plus size={13} />, onClick: () => void edit({ name: '', collectionId: collections[0]?.id ?? '', everyMinutes: 15, enabled: true, environment: useApp.getState().environment }) }]}
            >
              A monitor runs a collection (or some of its folders) or a test file / flow every few minutes while TestPion is open, and tells you when it starts failing. From the terminal: testpion monitor.
            </Empty>
          ))
        )}
        </div>
      </div>
    </Split>
  );
}

/** Names of selected folders / requests (for the header). */
function names(c: Collection | undefined, ids?: string[]): string[] {
  if (!c || !ids?.length) return [];
  const all: CollectionNode[] = [];
  const walk = (nodes: CollectionNode[]) => nodes.forEach((n) => (all.push(n), n.kind === 'folder' && walk(n.items)));
  walk(c.items);
  return ids.map((id) => all.find((n) => n.id === id)?.name ?? id);
}

function MonitorDetail(p: {
  m: MonitorRow;
  results: MonitorResult[];
  collectionName: string;
  folderNames: string[];
  busy: boolean;
  onRun(): void;
  onEdit(): void;
  onToggle(): void;
  /** Pause for a while (minutes, or until tomorrow 09:00), with why. */
  onPause(minutes: number | 'tomorrow'): void;
  /** "Allow on this computer": its schedule runs here from now on. */
  onApprove(): Promise<unknown> | void;
  /** The monitor's ⋯ (lib/node-menu.ts builds it): rename, duplicate, Delete… with Undo, as its row in the list. */
  menu: MenuItem[];
}) {
  const { m, results } = p;
  // the monitor's runs as the backend keeps them (the newest 100), not only the page on screen
  const runsSpec = useMemo<OutputSpec>(() => {
    const source = { kind: 'monitor-runs' as const, monitor: m.id, limit: 100 };
    return {
      id: 'monitor.runs',
      what: 'monitor runs',
      name: outputFileName({ name: `monitor-${m.name}`, ext: '' }),
      formats: [
        { format: 'csv', label: 'Runs (CSV)', source, default: true },
        { format: 'json', label: 'Runs (JSON)', source },
      ],
      empty: results.length ? undefined : 'No runs yet',
    };
  }, [m.id, m.name, results.length]);
  const last = results[0];
  const stats = useMemo(() => {
    const done = results.filter((r) => r.status !== 'error' || r.total === 0);
    const passed = results.filter((r) => r.status === 'passed').length;
    const ms = results.map((r) => r.durationMs).sort((a, b) => a - b);
    return { uptime: results.length ? Math.round((passed / results.length) * 1000) / 10 : undefined, median: ms[Math.max(0, Math.ceil(ms.length / 2) - 1)], count: done.length };
  }, [results]);
  const next = m.enabled && !m.paused && m.nextRunAt ? Date.parse(m.nextRunAt) - Date.now() : undefined;
  return (
    <div className="p-4 pt-1 flex flex-col gap-4 max-w-6xl">
      {/* WF-11: the same line as every item view; the large header keeps its actions */}
      <div className="-mx-3">
        <ItemBreadcrumb label="Where this monitor is" crumbs={[{ label: 'Monitors', view: 'monitors' }, ...(m.folder ? [{ label: m.folder }] : [])]} name={m.name} actions={p.menu} />
      </div>
      <PageHeader
        help="test-runner/monitors"
        icon={<AlarmClock size={18} />}
        title={m.name}
        subtitle={
          <>
            {p.collectionName}
            {p.folderNames.length > 0 && ` › ${p.folderNames.join(', ')}`}
            {' · '}
            <EnvBadge name={m.environment} /> · <span data-monitor-schedule>{m.schedule}</span>
          </>
        }
        actions={
          <>
            <Button size="sm" variant="primary" icon={<Play size={14} />} loading={p.busy} onClick={p.onRun}>
              Run now
            </Button>
            {last && last.status !== 'passed' && (
              <AiAction hint="Ask the AI assistant what is wrong and what to do (the monitor's results, reasons and per-request numbers are sent; no bodies or secrets)" label="Explain with AI" request={async () => ({
                task: 'explain-monitor',
                title: `Why "${m.name}" is failing`,
                context: {
                  monitor: { name: m.name, schedule: m.schedule, environment: m.environment, maxP95Ms: m.maxP95Ms, minCertDays: m.minCertDays },
                  latestResults: results.slice(0, 15).map((r) => ({ when: r.startedAt, status: r.status, passed: r.passed, total: r.total, p95Ms: r.p95Ms, certDaysLeft: r.certDaysLeft, reason: r.reason, error: r.error })),
                  requests: await call('monitor.requests', { id: m.id, runs: 20 }).catch(() => undefined),
                },
              })} />
            )}
            {m.paused ? (
              <Tooltip content={m.enabled ? 'The schedule goes on now' : 'Resume the schedule'}>
                <Button size="sm" icon={<AlarmClock size={14} />} onClick={p.onToggle} data-monitor-resume>
                  Resume
                </Button>
              </Tooltip>
            ) : (
              <Menu
                width={240}
                items={[
                  { label: 'Until I resume it', onSelect: p.onToggle },
                  { label: 'For 1 hour', separator: true, onSelect: () => p.onPause(60) },
                  { label: 'For 4 hours', onSelect: () => p.onPause(240) },
                  { label: 'Until tomorrow 09:00', onSelect: () => p.onPause('tomorrow') },
                ]}
                trigger={
                  <Button size="sm" icon={<Pause size={14} />} title="Pause the schedule: until you resume it, or for a while (it goes on by itself when the time comes)" data-monitor-pause>
                    Pause <ChevronDown size={13} />
                  </Button>
                }
              />
            )}
            <Button size="sm" icon={<Pencil size={14} />} onClick={p.onEdit}>
              Edit
            </Button>
          </>
        }
      />
      {m.needsApproval && (
        <ApprovalNotice data-monitor-needs-approval="" onAllow={p.onApprove}>
          {NEEDS_APPROVAL}. Check what it runs, where and how often first. Run now works without it.
        </ApprovalNotice>
      )}

      <MetricGrid compact>
        <Metric label="Last result" value={statusLabel(last)} tone={last ? (last.status === 'passed' ? 'ok' : 'bad') : undefined} sub={last ? (last.reason ?? timeAgo(last.startedAt)) : undefined} />
        <Metric label="Success rate" value={stats.uptime === undefined ? '—' : `${stats.uptime}%`} tone={stats.uptime === undefined ? undefined : stats.uptime === 100 ? 'ok' : stats.uptime >= 90 ? 'warn' : 'bad'} sub={results.length === 1 ? 'the last run' : `last ${plural(results.length, 'run')}`} />
        <Metric label="Median run time" value={stats.median === undefined ? '—' : formatMs(stats.median)} />
        <Metric label="Median response" value={!last?.p50Ms || !last.passed ? '—' : formatMs(last.p50Ms)} sub="last run's requests" />
        {last?.certDaysLeft !== undefined && <Metric label="Certificate" value={last.certDaysLeft < 0 ? 'Expired' : `${last.certDaysLeft} days`} tone={last.certDaysLeft < (m.minCertDays ?? 14) ? 'bad' : last.certDaysLeft < 30 ? 'warn' : 'ok'} sub="left on the first to expire" />}
        <Metric label="Next run" value={!m.enabled ? 'Paused' : next === undefined ? '—' : next <= 0 ? 'Due now' : `in ${formatWait(next)}`} sub={m.enabled ? 'while TestPion is open' : undefined} />
      </MetricGrid>

      {/* charts: availability, run time, requests per run (hover any of them for the run) */}
      <MonitorCharts runs={results} p95Limit={m.maxP95Ms} monitorId={m.id} />
      <MonitorRequests monitorId={m.id} refresh={results[0]?.runId} />

      <div data-output="monitor.runs">
        <div className="flex items-center gap-2 mb-1">
          <SectionTitle size="sm" as="span">Runs</SectionTitle>
          <OutputActions spec={runsSpec} />
        </div>
        {results.length ? (
          <table className="w-full text-sm">
            <thead>
              <tr className="text-xs text-muted text-left">
                <th className="font-normal py-1">When</th>
                <th className="font-normal">Result</th>
                <th className="font-normal text-right">Requests</th>
                <th className="font-normal text-right">Time</th>
                <th className="font-normal pl-4">Started by</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {results.map((r) => (
                <tr key={r.runId} className="border-t border-line/60">
                  <td className="py-1.5 whitespace-nowrap" title={new Date(r.startedAt).toLocaleString()}>
                    {timeAgo(r.startedAt)}
                  </td>
                  <td>
                    <Badge tone={tone(r.status)} title={r.error ?? r.reason}>
                      {statusLabel(r)}
                    </Badge>
                    {(r.error || r.reason) && <span className="text-xs text-bad ml-2">{r.error ?? r.reason}</span>}
                  </td>
                  <td className="text-right tabular-nums">{r.total ? `${r.passed}/${r.total}` : '—'}</td>
                  <td className="text-right tabular-nums">{formatMs(r.durationMs)}</td>
                  <td className="pl-4 text-muted">{r.trigger === 'schedule' ? 'schedule' : 'you'}</td>
                  <td className="text-right">
                    {r.total > 0 && (
                      <Button size="sm" variant="ghost" onClick={() => void openRef({ kind: 'run', runId: r.runId })}>
                        Open run
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <Empty title="No runs yet" actions={[{ label: LABEL.runNow, icon: <Play size={13} />, onClick: p.onRun, disabled: p.busy, title: 'It is running' }, ...(m.enabled ? [] : [{ label: LABEL.resume, icon: <AlarmClock size={13} />, onClick: p.onToggle, primary: false }])]}>
            {m.enabled ? 'It runs when it is due while TestPion is open.' : 'It is paused: resume it to run on its schedule.'}
          </Empty>
        )}
      </div>
      <p className="text-xs text-muted">
        Monitors run while the app is open. To run them on a server or in CI, use <code>testpion monitor start</code> or <code>testpion monitor run --due</code> from cron.
      </p>
    </div>
  );
}

function formatWait(ms: number): string {
  const min = Math.ceil(ms / 60_000);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  return h < 24 ? `${h} h ${min % 60 ? `${min % 60} min` : ''}`.trim() : `${Math.round(h / 24)} d`;
}


/** The test files and suites of the workspace (paths inside tests/), for a monitor that runs one. */
function useTestFiles(): string[] {
  const [files, setFiles] = useState<string[]>([]);
  useEffect(() => {
    type Node = { path: string; kind: 'dir' | 'file'; children?: Node[] };
    const flat = (nodes: Node[]): string[] => nodes.flatMap((n) => (n.kind === 'dir' ? flat(n.children ?? []) : /\.(ya?ml|json)$/i.test(n.path) ? [n.path] : []));
    void call<Node[]>('tests.tree').then((t) => setFiles(flat(t)), () => setFiles([]));
  }, []);
  return files;
}

/** What a monitor's definition is, to tell unsaved edits from a change on disk (its results and status left out). */
/** A cron schedule in words and its next three runs, or what is wrong with it: read as it is typed. */
/** The time zones this computer knows (for the time zone field's suggestions). */
const TIME_ZONES: string[] = (() => {
  try {
    return (Intl as unknown as { supportedValuesOf?(k: string): string[] }).supportedValuesOf?.('timeZone') ?? ['UTC'];
  } catch {
    return ['UTC'];
  }
})();

function CronPreview({ text, timeZone }: { text: string; timeZone?: string }) {
  const problem = cronProblem(text) ?? (timeZone ? timeZoneProblem(timeZone) : undefined);
  if (problem) return <div className="text-xs text-bad mt-1" data-monitor-cron-preview="">{problem}</div>;
  // the next times in this computer's clock (with the zone's own when it is another)
  const next = nextCronTimes(text, Date.now(), 3, timeZone).map((t) => t.toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }));
  return (
    <div className="text-xs text-muted mt-1" data-monitor-cron-preview="">
      Runs {describeCron(text)}
      {timeZone ? ` in ${timeZone}` : ''}
      {next.length ? ` · next${timeZone ? ' (your time)' : ''}: ${next.join(', ')}` : ' · never (no such date)'}
    </div>
  );
}

function monitorSnapshot(m: Partial<MonitorDraft>): string {
  const x = m as Record<string, unknown>;
  return JSON.stringify(['name', 'folder', 'collectionId', 'selection', 'testFile', 'evaluation', 'limit', 'gates', 'judgeSample', 'judgeBudgetUsdPerDay', 'rotate', 'maxCostUsd', 'baseline', 'maxDrop', 'environment', 'environmentGroup', 'everyMinutes', 'cron', 'enabled', 'iterations', 'bail', 'webhook', 'alertMail', 'alertAfter', 'maxP95Ms', 'minCertDays', 'quiet', 'timezone'].map((k) => x[k] ?? null));
}

function MonitorEditor({ draft, collections, onCancel, onSave, onDirty }: { draft: MonitorDraft; collections: Collection[]; onCancel(): void; onSave(d: MonitorDraft): Promise<void>; onDirty(dirty: boolean): void }) {
  const unit0 = draft.everyMinutes % 1440 === 0 ? UNITS[2] : draft.everyMinutes % 60 === 0 ? UNITS[1] : UNITS[0];
  const [d, setD] = useState<MonitorDraft>(draft);
  const setMail = (part: Partial<NonNullable<MonitorDraft['alertMail']>>) => {
    const next = { server: '', to: '', ...d.alertMail, ...part };
    setD({ ...d, alertMail: next.server.trim() || next.to.trim() || next.from?.trim() ? next : undefined });
  };
  const [every, setEvery] = useState(String(draft.everyMinutes / unit0.f));
  // 'cron': at set times (the schedule in `cronText`) instead of every N minutes, hours or days
  const [unit, setUnit] = useState<string>(draft.cron ? 'cron' : unit0.id);
  const [cronText, setCronText] = useState(draft.cron ?? '0 9 * * 1-5');
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState(false);
  // what it runs: a collection (and some of its folders) or a test file / flow under tests/
  const [target, setTarget] = useState<'collection' | 'file' | 'evaluation'>(draft.evaluation ? 'evaluation' : draft.testFile ? 'file' : 'collection');
  const testFiles = useTestFiles();
  const evaluations = useLibrary<{ type?: string }>('evaluations');
  const ragEvaluations = evaluations.lib.items.filter((i) => i.data.type === 'rag');
  // a prompt or agent evaluation is run as cases (a failing case fails the monitor); a bot with sources is scored by metrics and gates
  const pickedEvaluation = evaluations.lib.items.find((i) => i.id === d.evaluation || i.name === d.evaluation);
  const promptEvaluation = !!pickedEvaluation && pickedEvaluation.data.type !== 'rag';
  // what one run costs, and the cap that stops it: nobody is there to be asked when a monitor runs (a free or local model costs nothing)
  const evalEstimate = useEvalEstimate(
    promptEvaluation ? ({ ...(pickedEvaluation!.data as unknown as CostDraft), limit: d.limit ?? (pickedEvaluation!.data as unknown as CostDraft).limit } as CostDraft) : { type: 'rag', provider: '', model: '', prompt: '', format: 'text', datasetFormat: 'jsonl', dataset: '', evaluators: [], concurrency: 1 },
    d.environment,
  );
  // the tenant groups of the environments (an environment's `group`): a monitor may run in every environment of one
  const envs = useApp(selectEnvironments);
  // a test alert of a monitor of every tenant: the values of one of them
  const tenantOf = (group?: string) => (group ? envs.find((e) => (e as { group?: string }).group?.trim() === group)?.id : undefined);
  const groups = useMemo(() => [...new Set(envs.map((e) => (e as { group?: string }).group?.trim()).filter((g): g is string => !!g))].sort(), [envs]);
  // the gates as the person writes them: metric=minimum, comma separated (the same names as `testpion rag run --min`)
  const [gatesText, setGatesText] = useState(Object.entries(draft.gates ?? {}).map(([k, v]) => `${k}=${v}`).join(', '));
  // the monitor changed on disk (a pull, the CLI, an agent): follow it, or ask when the form has edits (WF-15)
  const unitF = (UNITS.find((u) => u.id === unit) ?? UNITS[0]).f;
  const base = useRef(monitorSnapshot(draft));
  const shownNow = () => monitorSnapshot(unit === 'cron' ? { ...d, cron: cronText } : { ...d, everyMinutes: Number(every) * unitF, cron: undefined });
  const gatesAtStart = useRef(gatesText);
  const dirty = shownNow() !== base.current || gatesText !== gatesAtStart.current;
  useEffect(() => {
    onDirty(dirty);
  }, [dirty]); // eslint-disable-line react-hooks/exhaustive-deps
  useUnsaved('monitor-editor', dirty, 'the monitor being edited', { view: 'monitors', volatile: true });
  useExternalChange<MonitorDraft>({
    kinds: ['library'],
    items: () => (d.id ? [{ key: d.id, label: d.name || draft.name, base: base.current, dirty: shownNow() !== base.current }] : []),
    read: async (keys) => {
      const m = (await call<MonitorDraft[]>('monitor.list')).find((x) => x.id === keys[0]);
      return new Map(m ? [[keys[0]!, { snapshot: monitorSnapshot(m), value: m }]] : []);
    },
    take: (_id, m, snapshot) => {
      base.current = snapshot;
      const u = m.everyMinutes % 1440 === 0 ? UNITS[2] : m.everyMinutes % 60 === 0 ? UNITS[1] : UNITS[0];
      setD(m);
      setUnit(m.cron ? 'cron' : u.id);
      if (m.cron) setCronText(m.cron);
      setEvery(String(m.everyMinutes / u.f));
      setTarget(m.evaluation ? 'evaluation' : m.testFile ? 'file' : 'collection');
      setGatesText(Object.entries(m.gates ?? {}).map(([k, v]) => `${k}=${v}`).join(', '));
    },
    keep: (_id, snapshot) => void (base.current = snapshot),
  });
  // File ▸ New ▸ Monitor opens the editor before the collections have loaded
  useEffect(() => {
    if (target !== 'collection' || d.collectionId || !collections[0]) return;
    // chosen by the form, not by the person: not an unsaved change
    if (!dirty) base.current = monitorSnapshot({ ...JSON.parse(JSON.stringify(d)), everyMinutes: Number(every) * unitF, collectionId: collections[0].id, ...(unit === 'cron' ? { cron: cronText } : { cron: undefined }) });
    setD((x) => ({ ...x, collectionId: collections[0]!.id }));
  }, [collections, d.collectionId, target]);
  const col = collections.find((c) => c.id === d.collectionId);
  // what the monitor's recent runs measured, to help choose a response time limit
  const [recentP95, setRecentP95] = useState<number[]>([]);
  const monitorId = (draft as { id?: string }).id;
  useEffect(() => {
    if (!monitorId) return;
    void call<MonitorResult[]>('monitor.results', { id: monitorId, limit: 20 }).then(
      (r) => setRecentP95(r.map((x) => x.p95Ms).filter((v): v is number => typeof v === 'number').sort((a, b) => a - b)),
      () => setRecentP95([]),
    );
  }, [monitorId]);
  const [realtime, setRealtime] = useState<Array<{ id: string; label: string; depth: number; folder: boolean }>>([]);
  useEffect(() => {
    let live = true;
    void Promise.all(
      COLLECTION_CALL_LIBRARIES.map((kind) =>
        call<Library<unknown>>('lib.get', { kind }).then(
          (lib) => lib.items.filter((i) => i.collectionId === d.collectionId).map((i) => ({ id: i.id, label: `${kind === 'grpc' ? 'gRPC' : 'WebSocket'} · ${i.name}`, depth: 0, folder: false })),
          () => [],
        ),
      ),
    ).then((lists) => live && setRealtime(lists.flat()));
    return () => {
      live = false;
    };
  }, [d.collectionId]);
  const folders = useMemo(() => {
    const out: Array<{ id: string; label: string; depth: number; folder: boolean }> = [];
    const walk = (nodes: CollectionNode[], depth: number) =>
      nodes.forEach((n) => {
        out.push({ id: n.id, label: n.name, depth, folder: n.kind === 'folder' });
        if (n.kind === 'folder') walk(n.items, depth + 1);
      });
    if (col) walk(col.items, 0);
    // then its gRPC calls and connections, which a monitor runs too
    for (const r of realtime) out.push(r);
    return out;
  }, [col, realtime]);
  const cronMonth = useMemo(() => (unit === 'cron' && !cronProblem(cronText) && !(d.timezone && timeZoneProblem(d.timezone)) ? cronRunsPerMonth(cronText, Date.now(), d.timezone) : undefined), [unit, cronText, d.timezone]);
  const minutes = Math.round(Number(every) * (UNITS.find((u) => u.id === unit)?.f ?? 1));
  const submit = async () => {
    setError(undefined);
    if (!d.name.trim()) return setError('Give the monitor a name.');
    if (unit === 'cron' && cronProblem(cronText)) return setError(`The schedule: ${cronProblem(cronText)}`);
    if (d.quiet && cronProblem(d.quiet.cron)) return setError(`The maintenance window: ${cronProblem(d.quiet.cron)}`);
    if (d.quiet && !(d.quiet.minutes >= 1)) return setError('Say how long the maintenance window lasts (1 to 1440 minutes).');
    if (unit !== 'cron' && !(minutes >= 1 && minutes <= 10080)) return setError('A monitor runs every 1 minute to 7 days.');
    if (target === 'file' && !d.testFile) return setError('Pick the test file to run.');
    if (target === 'collection' && !d.collectionId) return setError('Pick the collection to run.');
    if (target === 'evaluation' && !d.evaluation) return setError('Pick the evaluation to run.');
    if (target === 'evaluation' && d.rotate && !d.limit) return setError('A rotating sample needs the number of questions to score each night.');
    if (target === 'evaluation' && d.baseline === '') return setError('Name the run to compare with, or choose the previous run.');
    const gates: Record<string, number> = {};
    for (const part of gatesText.split(/[,\n]/).map((x) => x.trim()).filter(Boolean)) {
      const m = /^([\w.@:-]+)\s*[=:]\s*(\d*\.?\d+)$/.exec(part);
      if (!m) return setError(`A gate reads metric=minimum, e.g. faithfulness=0.8 (got "${part}")`);
      gates[m[1]!] = Number(m[2]);
    }
    // one target: the others are cleared
    const none = { evaluation: undefined, limit: undefined, gates: undefined, judgeSample: undefined, judgeBudgetUsdPerDay: undefined, rotate: undefined, maxCostUsd: undefined, baseline: undefined, maxDrop: undefined };
    const what =
      target === 'evaluation' && promptEvaluation
        ? { collectionId: '', selection: undefined, testFile: undefined, gates: undefined, judgeSample: undefined, judgeBudgetUsdPerDay: undefined, rotate: undefined, maxCostUsd: undefined, ...(d.baseline ? { baseline: 'previous' } : {}) }
        : target === 'evaluation'
        ? { collectionId: '', selection: undefined, testFile: undefined, ...(Object.keys(gates).length ? { gates } : { gates: undefined }) }
        : target === 'file'
          ? { ...none, collectionId: '', selection: undefined, testFile: d.testFile }
          : { ...none, testFile: undefined, selection: d.selection?.length ? d.selection : undefined };
    setSaving(true);
    try {
      const schedule = unit === 'cron' ? { cron: cronText.trim(), everyMinutes: d.everyMinutes || 60 } : { cron: undefined, everyMinutes: minutes };
      await onSave({ ...d, ...what, ...schedule, name: d.name.trim(), environment: d.environment || undefined });
    } catch (e) {
      setError(asError(e).message);
    } finally {
      setSaving(false);
    }
  };
  const sel = new Set(d.selection ?? []);
  return (
    <ModalOrPanel
      inline
      title={draft.id ? `Edit monitor · ${draft.name}` : 'New monitor'}
      onClose={onCancel}
      width={560}
      footer={
        <>
          {error && <span className="text-sm text-bad mr-auto">{error}</span>}
          <Button onClick={onCancel}>Cancel</Button>
          <Button variant="primary" loading={saving} onClick={() => void submit()}>
            {draft.id ? 'Save' : 'Create monitor'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <Field label="Name">
          <Input autoFocus value={d.name} placeholder="e.g. API health" onChange={(e) => setD({ ...d, name: e.target.value })} onKeyDown={(e) => e.key === 'Enter' && void submit()} />
        </Field>
        <Field label="Runs">
          <Select value={target} onChange={(e) => setTarget(e.target.value as 'collection' | 'file')} aria-label="What the monitor runs">
            <option value="collection">A collection</option>
            <option value="file">A test file or flow</option>
            <option value="evaluation">An evaluation (a prompt, an agent or a bot with sources)</option>
          </Select>
        </Field>
        <div className="grid grid-cols-2 gap-3">
          {target === 'collection' ? (
            <Field label="Collection">
              <Select value={d.collectionId} onChange={(e) => setD({ ...d, collectionId: e.target.value, selection: undefined })}>
                <NamedOptions items={collections} />
              </Select>
            </Field>
          ) : target === 'evaluation' ? (
            <Field label="Evaluation">
              <Select value={d.evaluation ?? ''} onChange={(e) => setD({ ...d, evaluation: e.target.value || undefined })} aria-label="Evaluation">
                <option value="">Pick a saved evaluation…</option>
                <NamedOptions items={evaluations.lib.items} />
              </Select>
            </Field>
          ) : (
            <Field label="Test file">
              <Select value={d.testFile ?? ''} onChange={(e) => setD({ ...d, testFile: e.target.value || undefined })} aria-label="Test file">
                <option value="">Pick a file of tests/…</option>
                {[...new Set([...(d.testFile ? [d.testFile] : []), ...testFiles])].map((f) => (
                  <option key={f} value={f}>
                    {f}
                  </option>
                ))}
              </Select>
            </Field>
          )}
          <Field label="Environment" hint={groups.length ? 'One environment, or every environment of a group (a tenant each): the list, the status page and the alerts then show one monitor per environment, from this one definition.' : undefined}>
            <div className="flex flex-wrap items-center gap-2">
              {!d.environmentGroup && <EnvSelect value={d.environment} onChange={(environment) => setD({ ...d, environment })} />}
              {groups.length > 0 && (
                <Select value={d.environmentGroup ?? ''} onChange={(e) => setD({ ...d, environmentGroup: e.target.value || undefined, environment: e.target.value ? undefined : d.environment })} aria-label="Every environment of a group" data-monitor-env-group>
                  <option value="">{d.environmentGroup ? 'One environment…' : 'Or every environment of a group…'}</option>
                  {groups.map((g) => (
                    <option key={g} value={g}>
                      Every environment of {g}
                    </option>
                  ))}
                </Select>
              )}
            </div>
          </Field>
        </div>
        <Field
          label={unit === 'cron' ? 'Run at' : 'Run every'}
          hint={
            unit === 'cron'
              ? 'A cron schedule (minute hour day month weekday) in this computer’s time: 0 9 * * 1-5 is 09:00 on weekdays, */30 * * * * every half hour. A time missed while the app was closed runs once when it opens.'
              : "From 1 minute to 7 days. The first run starts as soon as it's saved."
          }
        >
          <div className="flex gap-2">
            {unit === 'cron' ? (
              <Input className="mono w-48" value={cronText} onChange={(e) => setCronText(e.target.value)} aria-label="Cron schedule" placeholder="0 9 * * 1-5" data-monitor-cron />
            ) : (
              <Input type="number" min={1} className="w-24" value={every} onChange={(e) => setEvery(e.target.value)} aria-label="Interval" />
            )}
            <Select value={unit} onChange={(e) => setUnit(e.target.value)} aria-label="Unit">
              {UNITS.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.label}
                </option>
              ))}
              <option value="cron">at set times (cron)</option>
            </Select>
          </div>
          {unit === 'cron' && (
            <div className="flex items-center gap-2 mt-1">
              <SuggestInput
                className="w-56"
                value={d.timezone ?? ''}
                onChange={(v) => setD({ ...d, timezone: v.trim() || undefined })}
                suggest={(v) => (v.trim() ? TIME_ZONES.filter((z) => z.toLowerCase().includes(v.trim().toLowerCase())).slice(0, 8) : [])}
                placeholder="Time zone: this computer's"
                aria-label="Time zone"
                title="The time zone of the schedule and the maintenance window (Europe/Berlin, UTC): a server in another zone runs it at the team's times. Empty: the time of the computer that runs it."
                data-monitor-timezone
              />
            </div>
          )}
          {unit === 'cron' && <CronPreview text={cronText} timeZone={d.timezone} />}
        </Field>
        {target === 'evaluation' && promptEvaluation && (
          <div className="grid grid-cols-2 gap-3" data-monitor-prompt-fields>
            <Field label="Cases" hint="Only the first n cases. A failing case fails the monitor.">
              <Input type="number" min={1} placeholder="all" value={d.limit ?? ''} onChange={(e) => setD({ ...d, limit: e.target.value ? Math.max(1, Math.round(Number(e.target.value))) : undefined })} aria-label="Number of cases" />
            </Field>
            {evalEstimate && (
              <div className="col-span-2 text-xs grid gap-0.5">
                <EvalCostLine estimate={evalEstimate} model={(pickedEvaluation!.data as { model?: string }).model ?? ''} />
                {!evalEstimate.free && evalEstimate.costUsd !== undefined && (unit === 'cron' ? cronMonth !== undefined : minutes >= 1) && (
                  <span className="text-muted" data-monitor-month>
                    At this schedule: about {formatCost(evalEstimate.costUsd * (unit === 'cron' ? cronMonth! : 43200 / minutes))} a month.
                  </span>
                )}
              </div>
            )}
            <Field label="Pass rate" hint="The pass rate is compared with the run before. Off: only failing cases fail the monitor.">
              <div className="flex items-center gap-2">
                <Toggle checked={d.baseline === 'previous'} onChange={(v) => setD({ ...d, baseline: v ? 'previous' : undefined })} label="Also fail when it drops by" data-monitor-drop="1" />
                <Input type="number" min={1} max={100} className="w-20" disabled={d.baseline !== 'previous'} value={Math.round((d.maxDrop ?? 0.1) * 100)} onChange={(e) => setD({ ...d, maxDrop: Math.min(1, Math.max(0.01, Number(e.target.value) / 100)) })} aria-label="Points of drop" />
                <span className="text-xs text-muted">points</span>
              </div>
            </Field>
          </div>
        )}
        {target === 'evaluation' && !promptEvaluation && (
          <>
            <Field label="Gates (optional)" hint="The run fails when the mean of a metric is under its minimum: faithfulness=0.8, context-recall=0.7. Without gates a run fails when a sample fails. The reason names the metric.">
              <Input value={gatesText} placeholder="faithfulness=0.8, context-recall=0.7" onChange={(e) => setGatesText(e.target.value)} aria-label="Gates" />
            </Field>
            <div className="grid grid-cols-3 gap-3">
              <Field label="Questions" hint="Only the first n records.">
                <Input type="number" min={1} placeholder="all" value={d.limit ?? ''} onChange={(e) => setD({ ...d, limit: e.target.value ? Math.max(1, Math.round(Number(e.target.value))) : undefined })} aria-label="Number of questions" />
              </Field>
              <Field label="Judged share" hint="0 to 1: the share of samples that get the judged metrics. The free ones always run.">
                <Input type="number" min={0.01} max={1} step={0.05} placeholder="1" value={d.judgeSample ?? ''} onChange={(e) => setD({ ...d, judgeSample: e.target.value ? Math.min(1, Math.max(0.01, Number(e.target.value))) : undefined })} aria-label="Share of samples judged" />
              </Field>
              <Field label="Judge budget / day" hint="USD: judging stops for the day at this much; the rest is n/a.">
                <Input type="number" min={0} step={0.5} placeholder="no cap" value={d.judgeBudgetUsdPerDay ?? ''} onChange={(e) => setD({ ...d, judgeBudgetUsdPerDay: e.target.value ? Math.max(0, Number(e.target.value)) : undefined })} aria-label="Daily judge budget in USD" />
              </Field>
            </div>
            <RagMonitorFields value={d} onChange={(v) => setD({ ...d, ...v })} evaluation={ragEvaluations.find((i) => i.id === d.evaluation || i.name === d.evaluation)?.data} />
          </>
        )}
        {target === 'collection' && (
          <Field as="group" label="What to run" hint={sel.size ? `${sel.size} selected` : 'Nothing selected runs the whole collection.'}>
            <div className="max-h-44 overflow-auto rounded-md border border-line p-1">
              {folders.map((f) => (
                <div key={f.id} className="hover:bg-hover rounded" style={{ paddingLeft: 8 + f.depth * 18 }}>
                  <Checkbox
                    className={cx('flex pr-2 py-0.5 text-sm', f.folder && 'font-medium')}
                    checked={sel.has(f.id)}
                    onChange={(on) => {
                      const next = new Set(sel);
                      if (on) next.add(f.id);
                      else next.delete(f.id);
                      setD({ ...d, selection: [...next] });
                    }}
                    label={
                      <>
                        {f.folder && <Folder size={14} className="text-muted shrink-0" />}
                        <span className="truncate">{f.label}</span>
                      </>
                    }
                  />
                </div>
              ))}
              {!folders.length && <div className="text-sm text-muted p-2">This collection is empty.</div>}
            </div>
          </Field>
        )}
        <div className="flex items-center gap-6">
          <Toggle checked={d.enabled} onChange={(v) => setD({ ...d, enabled: v })} label="Enabled" disabled={!!(d as Partial<MonitorRow>).tenant} reason="This is the row of one environment: pause or resume it with its button, or every environment at the monitor's own row" />
          <Toggle checked={!!d.bail} onChange={(v) => setD({ ...d, bail: v || undefined })} label="Stop at the first failure" />
        </div>
        <Field label="Response time limit (optional)" hint="A run fails when the p95 response time of its requests is over this, even when every check passes (and alerts like any failure).">
          <div className="flex items-center gap-2 max-w-xs">
            <Input type="number" min={1} placeholder="e.g. 800" value={d.maxP95Ms ?? ''} onChange={(e) => setD({ ...d, maxP95Ms: e.target.value ? Math.max(1, Number(e.target.value)) : undefined })} aria-label="p95 response time limit in milliseconds" />
            <span className="text-sm text-muted shrink-0">ms (p95)</span>
          </div>
          {recentP95.length > 0 && (
            <p className="text-xs text-muted mt-1">
              The last {recentP95.length === 1 ? 'run' : `${plural(recentP95.length, 'run')}`} measured p95 {recentP95.length === 1 ? formatMs(recentP95[0]!) : `${formatMs(recentP95[Math.floor((recentP95.length - 1) / 2)]!)} (median), ${formatMs(recentP95[recentP95.length - 1]!)} at worst`}.
            </p>
          )}
        </Field>
        <Field label="Certificate warning (optional)" hint="A run fails when the TLS certificate of a host it calls expires within this many days, so you hear about it before clients do.">
          <div className="flex items-center gap-2 max-w-xs">
            <Input type="number" min={1} max={365} placeholder="e.g. 14" value={d.minCertDays ?? ''} onChange={(e) => setD({ ...d, minCertDays: e.target.value ? Math.min(365, Math.max(1, Math.round(Number(e.target.value)))) : undefined })} aria-label="Certificate warning in days" />
            <span className="text-sm text-muted shrink-0">days</span>
          </div>
        </Field>
        <Field label="Alert webhook (optional)" hint="Posted when the monitor starts failing or passes again: a Slack, Teams or Discord incoming webhook, or any URL. {{variables}} of the environment work, so the URL can be a secret.">
          <div className="flex gap-2">
            <VarInput className="flex-1" placeholder="https://hooks.slack.com/services/…  or  {{alertWebhook}}" value={d.webhook ?? ''} onChange={(webhook) => setD({ ...d, webhook: webhook || undefined })} ariaLabel="Alert webhook" />
            <Button
              disabled={!d.webhook?.trim()} reason="Enter a webhook URL first"
              onClick={() =>
                void call('monitor.testWebhook', { webhook: d.webhook, environment: d.environment, name: (d as { name?: string }).name }).then(
                  () => useApp.getState().toast('Test alert sent', 'success'),
                  (e) => toastError(e),
                )
              }
            >
              Send test alert
            </Button>
          </div>
        </Field>
        <Field as="group" label="Alert by mail (optional)" hint="Sent through your own mail server when the monitor starts failing or passes again. The password must be a {{variable}}: monitors are saved in the workspace, its value belongs in a secret variable of the environment.">
          <div className="grid grid-cols-2 gap-2" data-monitor-mail>
            <Field label="To">
              <VarInput placeholder="team@example.com, ada@example.com" value={d.alertMail?.to ?? ''} onChange={(to) => setMail({ to })} ariaLabel="Mail alert to" />
            </Field>
            <Field label="From (optional)">
              <VarInput placeholder="the user of the server" value={d.alertMail?.from ?? ''} onChange={(from) => setMail({ from })} ariaLabel="Mail alert from" />
            </Field>
          </div>
          <Field label="Mail server">
            <div className="flex gap-2">
              <VarInput className="flex-1" placeholder="smtps://user:{{mailPassword}}@smtp.example.com" value={d.alertMail?.server ?? ''} onChange={(server) => setMail({ server })} ariaLabel="Mail server" />
              <Button
                disabled={!d.alertMail?.to.trim() || !d.alertMail.server.trim()} reason="Enter the mail server and an address first"
                onClick={() =>
                  void call<{ rejected: string[] }>('monitor.testMail', { alertMail: d.alertMail, environment: d.environment ?? tenantOf(d.environmentGroup), name: (d as { name?: string }).name }).then(
                    (r) => useApp.getState().toast(r.rejected.length ? `Test mail sent, but not to ${r.rejected.join('; ')}` : 'Test mail sent', r.rejected.length ? 'warning' : 'success'),
                    (e) => toastError(e),
                  )
                }
              >
                Send test mail
              </Button>
            </div>
          </Field>
        </Field>
        <Field label="Alert after" hint="Failures in a row before the alert is sent (1: at the first failure). A single blip stays quiet; the recovery is sent only after an alert.">
          <Input type="number" min={1} max={10} className="w-24" aria-label="Alert after this many failures in a row" value={d.alertAfter ?? 1} onChange={(e) => setD({ ...d, alertAfter: Math.min(10, Math.max(1, Number(e.target.value) || 1)) })} data-monitor-alert-after />
        </Field>
        <Field
          label="Maintenance window"
          hint="A time that comes back (a deploy, a backup) when no scheduled run starts, so nothing pages anyone: when it starts (cron, this computer's time) and how long it lasts. Run now still works."
        >
          <div className="flex flex-wrap items-center gap-2" data-monitor-quiet>
            <Toggle checked={!!d.quiet} onChange={(on) => setD({ ...d, quiet: on ? { cron: '0 2 * * 0', minutes: 120 } : undefined })} title="A maintenance window" />
            {d.quiet && (
              <>
                <Input className="mono w-36" value={d.quiet.cron} onChange={(e) => setD({ ...d, quiet: { ...d.quiet!, cron: e.target.value } })} aria-label="When the window starts (cron)" />
                <span className="text-muted text-xs">for</span>
                <Input type="number" min={1} max={1440} className="w-20" value={d.quiet.minutes || ''} onChange={(e) => setD({ ...d, quiet: { ...d.quiet!, minutes: Math.min(1440, Math.max(0, Math.round(Number(e.target.value) || 0))) } })} aria-label="Minutes the window lasts" />
                <span className="text-muted text-xs">minutes</span>
                <Input className="w-32" placeholder="why (optional)" value={d.quiet.reason ?? ''} onChange={(e) => setD({ ...d, quiet: { ...d.quiet!, reason: e.target.value || undefined } })} aria-label="Why the window is there" />
              </>
            )}
          </div>
          {d.quiet && <CronPreview text={d.quiet.cron} timeZone={d.timezone} />}
        </Field>
      </div>
    </ModalOrPanel>
  );
}
