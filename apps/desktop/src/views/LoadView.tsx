import { useLibraryTabs } from '../lib/library-tabs';
import { closeLibraryTabs } from '../lib/unsaved-work';
import { AiAction } from '../components/ai/AiAction';
import { LibraryTabStrip, NoOpenItems } from '../components/LibraryTabStrip';
import { ItemBreadcrumb } from '../components/ItemBreadcrumb';
import { openItemMenu } from '../lib/item-menu';
import { deleteWithUndo } from '../lib/undo-delete';
import { AlertTriangle, Bookmark, Gauge, KeyRound, Play, Save, Square } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { asError, call, on } from '../api';
import { confirmAction, persisted, promptText, toastError, useApp } from '../store';
import type { Collection, CollectionNode, KeyValue, LatencyStats, ProviderConfig } from '../types';
import { formatBytes, formatCost, formatMs, plural } from '../lib/format';
import { KeyValueEditor } from '../components/KeyValueEditor';
import { VarInput } from '../components/VarInput';
import { FolderList } from '../components/FolderList';
import { SidebarShell } from '../components/SidebarShell';
import { EnvironmentsPane } from '../components/SidebarPanes';
import { useLibrary } from '../lib/library';
import { useIntent, useSaveShortcut } from '../hooks';
import { Badge, Button, Callout, cx, Empty, Field, Input, Metric, MetricGrid, PageHeader, Select, Split, Tabs, Toggle, Textarea, NamedOptions } from '../components/ui';
import { ErrorPanel } from '../components/Results';
import { LoadShape, LoadTimeline, StatusCodes } from '../components/LoadCharts';
import { LoadHistory } from '../components/LoadHistory';
import type { NormalizedError } from '../api';
import { useCollectionTree } from '../lib/collections-store';
import { useDatasets } from '../lib/use-datasets';
import { EnvBadge, EnvSelect } from '../components/EnvSelect';
import { apdexRating, jsonPretty, loadReportHtml, markdownTable, outputFileName, samplesJsonl, samplesJtl, toCsv, type LoadSample } from '@testpion/shared';
import { LoadSamples } from '../components/LoadSamples';
import { LoadObserved, LoadObserveFields, observeOf, type MetricsOutView, type ServerMetricsView } from '../components/LoadObserve';
import { OutputActions } from '../components/output/OutputFrame';
import { ACCESS_LOG_DEFAULTS, AccessLogFields, JmxExportButton, accessLogOf } from '../components/LoadExtras';
import type { OutputSpec } from '../components/output/output-core';
import { sameData } from '../lib/same-data';
import { SaveButton } from '../components/SaveButton';

interface Snapshot {
  elapsedSec: number;
  done: boolean;
  activeVUs: number;
  requests: number;
  errors: number;
  connectionFailures: number;
  errorRate: number;
  throughput: number;
  currentRps: number;
  bytes: number;
  latency: LatencyStats;
  statusCodes: Record<string, number>;
  errorKinds: Record<string, number>;
  ai?: { inputTokens: number; outputTokens: number; totalTokens: number; tokensPerSec: number; costUsd?: number; ttft: LatencyStats; interTokenMsAvg?: number; generation: LatencyStats };
  series: Array<{ t: number; rps: number; p95: number; errors: number; vus: number }>;
  /** `arrivals`: iterations that found every user busy. */
  model?: 'users' | 'arrivals';
  dropped?: number;
  /** Why it ended before its time. */
  stopped?: { reason: 'threshold' | 'error' | 'iterations' | 'data' | 'users' | 'cancelled'; rule?: string };
  /** How many threads sent it, when more than one. */
  generators?: number;
  perRequest?: Array<{ name: string; requests: number; errors: number; latency: LatencyStats; transaction?: true }>;
  scenarios?: Array<{ name: string; share: number; iterations: number; failed: number; requests: number; errors: number; latency: LatencyStats }>;
  scenarioOrder?: 'together' | 'sequence';
  pageResources?: { fetched: number; notModified: number; fromCache: number; failed: number; bytes: number };
  agents?: number;
  realtime?: { connect: { p50: number; p95: number }; message: { p50: number; p95: number }; sent: number; received: number };
  server?: ServerMetricsView;
  metricsOut?: MetricsOutView;
  errorCauses?: Array<{ step?: string; cause: string; count: number }>;
  rateLimited?: string;
  apdex?: { t: number; score: number; satisfied: number; tolerating: number; frustrated: number };
  distribution?: Array<{ upTo: number; count: number }>;
  samples?: LoadSample[];
  /** A collection run with its scripts: their time per request, and their share of the users' time. */
  scripts?: { ms: LatencyStats; share: number };
  iterations?: number;
  /** A flow target: its runs (how many, failed, how long a run took). */
  iteration?: { count: number; failed: number; latency: LatencyStats };
  http?: { ttfb: LatencyStats; newConnections: number; reused: number; setupMs?: number };
}

/** The tables of a load test's results (what the results view shows): the summary, per request, status codes, per second. */
function loadTables(s: Snapshot, checked?: Array<{ expr: string; actual?: number; passed: boolean; percent?: boolean }>) {
  const lat = (l: LatencyStats) => [l.count, l.min, l.mean, l.p50, l.p90, l.p95, l.p99, l.max];
  const latCols = ['count', 'minMs', 'meanMs', 'p50Ms', 'p90Ms', 'p95Ms', 'p99Ms', 'maxMs'];
  const summary: Array<[string, unknown]> = [
    ['elapsedSec', s.elapsedSec],
    ['requests', s.requests],
    ['errors', s.errors],
    ['errorRate', s.errorRate],
    ['connectionFailures', s.connectionFailures],
    ['throughputPerSec', s.throughput],
    ['bytes', s.bytes],
    ['p50Ms', s.latency.p50],
    ['p90Ms', s.latency.p90],
    ['p95Ms', s.latency.p95],
    ['p99Ms', s.latency.p99],
    ...(s.ai
      ? ([
          ['tokensPerSec', s.ai.tokensPerSec],
          ['inputTokens', s.ai.inputTokens],
          ['outputTokens', s.ai.outputTokens],
          ['ttftP50Ms', s.ai.ttft.p50],
          ['ttftP95Ms', s.ai.ttft.p95],
          ['costUsd', s.ai.costUsd ?? ''],
        ] as Array<[string, unknown]>)
      : []),
  ];
  return {
    summary: { columns: ['metric', 'value'], rows: summary },
    checks: checked?.length ? { columns: ['rule', 'actual', 'passed'], rows: checked.map((c) => [c.expr, c.actual === undefined ? '' : `${c.actual}${c.percent ? '%' : ''}`, c.passed]) } : undefined,
    perRequest: s.perRequest?.length ? { columns: ['request', 'requests', 'errors', ...latCols], rows: s.perRequest.map((p) => [p.transaction ? `${p.name} (transaction)` : p.name, p.requests, p.errors, ...lat(p.latency)]) } : undefined,
    codes: { columns: ['status', 'count'], rows: Object.entries(s.statusCodes) },
    errors: s.errorCauses?.length ? { columns: ['step', 'cause', 'count'], rows: s.errorCauses.map((e) => [e.step ?? '', e.cause, e.count]) } : undefined,
    series: { columns: ['second', 'rps', 'p95Ms', 'errors', 'vus'], rows: s.series.map((x) => [x.t, x.rps, x.p95, x.errors, x.vus]) },
  };
}

/** Folders of a collection (with their path), for picking part of it. */
function foldersOf(c: Collection | undefined): Array<{ id: string; name: string }> {
  const out: Array<{ id: string; name: string }> = [];
  const walk = (nodes: CollectionNode[], path: string[]) => {
    for (const n of nodes) if (n.kind === 'folder') (out.push({ id: n.id, name: [...path, n.name].join(' / ') }), walk(n.items, [...path, n.name]));
  };
  walk(c?.items ?? [], []);
  return out;
}

const drafts = persisted('load', {
  kind: 'http' as 'http' | 'llm' | 'collection' | 'grpc' | 'flow' | 'accessLog',
  /** A server access log replayed at the pace its requests arrived (components/LoadExtras.tsx). */
  ...ACCESS_LOG_DEFAULTS,
  /** A flow (test file inside tests/): every virtual user runs it whole. */
  testFile: '',
  /** Several scenarios: more flows beside the test file, the weight of the test file itself, and how they run. */
  scenarios: [] as Array<{ file: string; weight: string }>,
  scenarioWeight: '',
  scenarioOrder: 'together' as 'together' | 'sequence',
  /** A flow: every run starts as a new visitor (no cookies, nothing cached). */
  freshUsers: false,
  /** Addresses of this computer the users send from, in turn (commas or spaces between them). */
  sourceAddresses: '',
  /** Load agents on the user's other machines: `host:port=code` each (the code usually a {{secret variable}}). */
  agents: '',
  grpcTarget: 'localhost:50051',
  grpcMethod: '',
  collectionId: '',
  folderId: '',
  warmUp: true,
  /** A collection: run its scripts and checks for every user (the results say what they cost). */
  scripts: false,
  thresholds: '',
  /** APDEX: the response time (ms) a user is satisfied with; empty = 500. */
  apdex: '',
  /** The sample log: besides the failures, keep one request in this many (empty = none). */
  sampleEvery: '',
  /** Around the test: where its live numbers go, and where the server's numbers are read. */
  metricsOut: '',
  metricsAuth: '',
  serverMetrics: '',
  serverMetricNames: '',
  method: 'GET',
  url: '{{baseUrl}}/health',
  headers: [] as KeyValue[],
  body: '',
  provider: '',
  model: '',
  prompt: 'Say hello in one short sentence.',
  vus: 10,
  duration: 15,
  rampUp: 3,
  rampDown: 2,
  rps: '' as string | number,
  think: 0 as string | number,
  /** The plan (the same names as a saved load test read by `testpion load --saved`): classic, a preset, or stages written out. */
  shape: 'classic',
  stages: '',
  loadModel: 'users' as 'users' | 'arrivals',
  maxUsers: '' as string | number,
  pacing: '' as string | number,
  iterations: '' as string | number,
  onError: 'continue',
  abortOnFail: false,
  /** The data feed: a dataset by its name, a row for each iteration or user, and what happens after the last row. */
  feed: '',
  feedPer: 'iteration',
  feedOrder: 'sequential',
  feedEnd: 'recycle',
  /** Flows (files of tests/) that run once before and once after the load. */
  setup: '',
  teardown: '',
  allowRemote: false,
});

/** A set-up or tear-down flow's outcome (load.start answers the first, the load.teardown event the second). */
interface HookResult {
  file: string;
  passed: boolean;
  durationMs: number;
  steps: number;
  failedStep?: string;
  error?: string;
}
const hookText = (r: HookResult) => `${r.file}: ${r.passed ? 'passed' : 'failed'} (${plural(r.steps, 'step')}, ${formatMs(r.durationMs)})${r.passed ? '' : `${r.failedStep ? ` at "${r.failedStep}"` : ''}${r.error ? `: ${r.error}` : ''}`}`;

const SHAPES: Array<{ id: string; label: string; hint: string }> = [
  { id: 'classic', label: 'Ramp up, hold, ramp down', hint: 'The ramps you give below.' },
  { id: 'ramp', label: 'Ramp', hint: 'Climbs for a fifth of the time, holds, then ends.' },
  { id: 'steps', label: 'Steps', hint: 'Five equal steps up: where does it start to slow?' },
  { id: 'spike', label: 'Spike', hint: 'A tenth of the load, a sudden peak, then back: does it recover?' },
  { id: 'soak', label: 'Soak', hint: 'The peak held for nearly all the time: leaks and slow decay.' },
  { id: 'stress', label: 'Stress', hint: 'Climbs to three times the number: where does it give way?' },
  { id: 'stages', label: 'Stages (written out)', hint: 'Any shape, stage by stage.' },
];
const ON_ERROR: Array<[string, string]> = [['continue', 'Go on'], ['nextIteration', 'Start the next iteration'], ['stopUser', 'Stop that user'], ['stopTest', 'Stop the test']];
/** Targets with no JMeter plan, and why (the Export as JMeter plan… button says it). */
const NO_JMX: Record<string, string | undefined> = { grpc: 'A gRPC load test has no JMeter form: a URL, a collection and flows are exported', llm: 'A load test of a model has no JMeter form: a URL, a collection and flows are exported', accessLog: 'A replayed access log is not exported: a URL, a collection and flows are' };
interface PlanPreview { series: Array<{ t: number; target: number }>; totalSec: number; peak: number; text: string }

export function LoadView() {
  // WF-19: open load tests are tabs (each its own draft; a single click in the list opens a preview tab)
  const tabs = useLibraryTabs('load', drafts, { canBeEmpty: true });
  const d = tabs.d;
  const setD = tabs.setD;
  const [providers, setProviders] = useState<ProviderConfig[]>([]);
  const [id, setId] = useState<string>();
  const [snap, setSnap] = useState<Snapshot>();
  const [error, setError] = useState<NormalizedError>();
  const [tab, setTab] = useState<'headers' | 'body'>('headers');
  // the target picker needs names and folders: the outline (the backend reads the collection itself)
  const allCollections = useCollectionTree();
  const collections = useMemo(() => allCollections.filter((c) => !(c as { problem?: string }).problem), [allCollections]);
  // flow files (tests/, not suites) for the Test file target
  const [testFiles, setTestFiles] = useState<string[]>([]);
  useEffect(() => {
    type TreeNode = { kind: string; path: string; children?: TreeNode[] };
    const flat = (nodes: TreeNode[]): string[] => nodes.flatMap((n) => (n.kind === 'dir' ? flat(n.children ?? []) : /\.(ya?ml|json)$/i.test(n.path) && !/\.suite\.(ya?ml|json)$/i.test(n.path) ? [n.path] : []));
    void call<TreeNode[]>('tests.tree').then((t) => setTestFiles(flat(t)), () => setTestFiles([]));
  }, [d.kind]);
  const [preparing, setPreparing] = useState(false);
  const [prep, setPrep] = useState<{ requests?: string[]; unresolved: string[]; warmUp?: { passed: number; failed: number }; feed?: { rows: number; truncated: boolean; text: string }; setup?: HookResult }>();
  const [tornDown, setTornDown] = useState<HookResult>();
  /** The run on screen (its id is given before it starts, so an answer that overtakes load.start's is its own), and the last one that ended. */
  const lastId = useRef<string | undefined>(undefined);
  const endedId = useRef<string | undefined>(undefined);
  const starting = useRef(false);
  const [preparingId, setPreparingId] = useState<string>();
  /** What the shown results were run with, and when: the exports say this, not what the form holds now. */
  const ran = useRef<{ tab: string; name?: string; kind: string; rules: string[]; at: number; vus: unknown; duration: unknown; rampUp: unknown; rampDown: unknown; plan?: string; model?: string; staged: boolean } | undefined>(undefined);
  const datasets = useDatasets();
  /** Targets that take a data feed (a row's fields as variables). */
  const feedable = d.kind === 'http' || d.kind === 'collection' || d.kind === 'flow';
  // pass/fail rules, checked when the test finishes
  const [checked, setChecked] = useState<Array<{ expr: string; actual?: number; passed: boolean; percent?: boolean }>>();
  const rules = (d.thresholds ?? '').split(/[,\n]/).map((r: string) => r.trim()).filter(Boolean);
  // the plan: what the backend reads (stages, model, pauses, stop rules), checked and drawn as it is edited
  const custom = d.shape === 'stages';
  const arrivals = d.loadModel === 'arrivals';
  const rulesKey = rules.join(',');
  const plan = useMemo(
    () => ({
      stages: custom ? d.stages : undefined,
      shape: custom ? undefined : d.shape,
      model: d.loadModel,
      maxUsers: arrivals ? d.maxUsers || undefined : undefined,
      rate: d.rps || undefined,
      think: d.think || undefined,
      pacingMs: d.pacing || undefined,
      iterationsPerUser: d.iterations || undefined,
      onError: d.onError,
      abortOn: d.abortOnFail && rulesKey ? rulesKey.split(',') : undefined,
    }),
    [custom, arrivals, d.stages, d.shape, d.loadModel, d.maxUsers, d.rps, d.think, d.pacing, d.iterations, d.onError, d.abortOnFail, rulesKey],
  );
  const [preview, setPreview] = useState<PlanPreview>();
  const [planError, setPlanError] = useState<string>();
  useEffect(() => {
    let live = true;
    const t = setTimeout(() => {
      call<PlanPreview>('load.plan', { plan, users: d.vus, durationSec: d.duration, rampUpSec: d.rampUp, rampDownSec: d.rampDown }).then(
        (p) => live && (setPreview(p), setPlanError(undefined)),
        (e) => live && setPlanError(asError(e).message),
      );
    }, 150);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [plan, d.vus, d.duration, d.rampUp, d.rampDown]);
  // the environment it runs against: the shared picker (WF-05), the active one until another is picked
  const activeEnv = useApp((s) => s.environment);
  const [environment, setEnvironment] = useState(activeEnv ?? '');
  useEffect(() => setEnvironment((e) => e || activeEnv || ''), [activeEnv]);
  const env = environment || undefined;
  // the environment the run on screen ran against (its header's badge, whatever is picked since)
  const [ranIn, setRanIn] = useState<{ name?: string }>();
  const idRef = useRef<string | undefined>(undefined);
  idRef.current = id;
  const set = (p: Partial<typeof d>) => setD((x) => ({ ...x, ...p }));
  // saved load tests (library/load-tests.json): run them again whenever needed
  type Draft = typeof d;
  const saved = useLibrary<Draft>('load-tests');
  const savedId = tabs.active.savedId;
  const current = saved.lib.items.find((i) => i.id === savedId);
  /** Run in CI: the dialog opens with this load test picked. */
  const openCi = (itemId: string) => {
    const it = saved.lib.items.find((i) => i.id === itemId);
    if (it) useApp.getState().set({ ci: { loadTest: it.name } });
  };
  /** The open load test's ⋯ (its breadcrumb): its menu as its row in the list has it (lib/node-menu.ts): rename, duplicate, Delete… with Undo (its tab closes). */
  const currentMenu = (c: NonNullable<typeof current>) =>
    openItemMenu('load-test', {
      ref: { kind: 'saved', library: 'load-tests', itemId: c.id },
      name: c.name,
      on: {
        rename: async () => {
          const name = (await promptText('Rename load test', { message: 'Load test name', value: c.name, okLabel: 'Rename' }))?.trim();
          if (name && name !== c.name) await saved.ops.renameItem(c.id, name);
        },
        duplicate: () => void saved.ops.duplicateItem?.(c.id),
        ci: () => openCi(c.id),
        delete: () =>
          void deleteWithUndo({
            kind: 'load-test',
            name: c.name,
            run: async () => {
              const undo = await saved.ops.deleteItem(c.id);
              tabs.close(tabs.tabs.filter((t) => t.savedId === c.id).map((t) => t.id), drafts.defaults);
              return undo;
            },
          }),
      },
    });
  const dirty = !!current && !sameData({ ...drafts.defaults, ...current.data }, d);
  const [startWhenReady, setStartWhenReady] = useState(false);
  const openSaved = async (savedItem: string, thenRun = false, preview = false) => {
    const it = await saved.find(savedItem);
    if (!it) return;
    tabs.open(savedItem, { ...drafts.defaults, ...it.data }, { preview: preview && !thenRun });
    if (thenRun) setStartWhenReady(true);
  };
  // the Collections explorer / search open a saved load test
  useIntent('load', (p) => (p?.savedId ? void openSaved(p.savedId) : p?.new && tabs.newTab(drafts.defaults)));
  const saveLoad = async (asNew = false, folder?: string) => {
    // what is saved is what this view would run: the test file or collection shown as chosen is written down (testpion load --saved reads it as it is)
    const chosen = { ...(d.kind === 'flow' && !d.testFile && testFiles[0] ? { testFile: testFiles[0] } : {}), ...(d.kind === 'collection' && !d.collectionId && collections[0] ? { collectionId: collections[0].id } : {}) };
    const data = { ...d, ...chosen };
    if (Object.keys(chosen).length) set(chosen);
    if (current && !asNew) {
      await saved.put({ ...current, data });
      useApp.getState().toast(`Saved "${current.name}"`, 'success');
      return;
    }
    const target = d.kind === 'http' ? `${d.method} ${d.url}` : d.kind === 'grpc' ? d.grpcMethod : d.kind === 'llm' ? d.model || 'LLM' : d.kind === 'flow' ? d.testFile || 'Test file' : d.kind === 'accessLog' ? `Replay ${d.logFile || 'an access log'}` : 'Collection';
    const name = await promptText('Save load test', { message: 'Name', value: (d.kind === 'accessLog' ? target : `${target} · ${d.vus} users`).slice(0, 60), okLabel: 'Save' });
    if (!name) return;
    tabs.setSaved(await saved.put({ name, folder, data }));
  };
  // Ctrl+S, as in every editor
  useSaveShortcut('load', () => !tabs.empty && (!current || dirty) && void saveLoad());
  useEffect(() => {
    void call<ProviderConfig[]>('ai.providers').then(setProviders);
    const a = on<{ id: string; snapshot: Snapshot }>('load.snapshot', (p) => {
      if (p.id !== lastId.current || p.id === endedId.current) return;
      setSnap(p.snapshot);
      if (p.snapshot.done) {
        endedId.current = p.id;
        useApp.getState().setActivity(p.id);
        setId(undefined);
        // (the rules it was started with: another tab may be open by now)
        const rules = ran.current?.rules ?? [];
        if (rules.length)
          void call<Array<{ expr: string; actual?: number; passed: boolean; percent?: boolean }>>('load.thresholds', { rules, snapshot: p.snapshot }).then((c) => p.id === lastId.current && setChecked(c), (e) => toastError(e));
      }
    });
    // (the tear-down ends after the last snapshot, when the run's id is already let go)
    const t = on<{ id: string; result: HookResult }>('load.teardown', (p) => p.id === lastId.current && setTornDown(p.result));
    const b = on<{ id: string; error: NormalizedError }>('load.error', (p) => {
      if (p.id !== lastId.current || p.id === endedId.current) return;
      endedId.current = p.id;
      setError(p.error);
      useApp.getState().setActivity(p.id);
      setId(undefined);
    });
    return () => {
      a();
      b();
      t();
    };
  }, []);
  /** A JMeter results file as a finished run: shown like a test's results, and kept in the history. */
  const importJtl = async () => {
    try {
      const r = await call<{ snapshot: Snapshot } | null>('load.importJtl', {});
      if (!r) return;
      setError(undefined);
      setChecked(undefined);
      setPrep(undefined);
      setRanIn(undefined);
      ran.current = undefined;
      setSnap(r.snapshot);
    } catch (e) {
      toastError(e, 'Could not read the results file');
    }
  };
  /** What load.start and load.exportJmx get of the form: the target, the shape and the data. */
  const loadParams = () => {
    const collectionId = d.collectionId || collections[0]?.id;
    const testFile = d.testFile || testFiles[0];
    const moreScenarios = (d.scenarios ?? []).filter((x) => x.file);
    const target =
      d.kind === 'accessLog'
        ? { kind: 'http', request: { method: 'GET', url: '' } }
        : d.kind === 'grpc'
          ? { kind: 'grpc', request: { target: d.grpcTarget, method: d.grpcMethod, message: d.body || '{}', metadata: d.headers } }
          : d.kind === 'http'
          ? { kind: 'http', request: { method: d.method, url: d.url, headers: d.headers, body: d.body ? { type: /^\s*[{[]/.test(d.body) ? 'json' : 'text', content: d.body } : undefined } }
          : d.kind === 'llm'
            ? { kind: 'llm', model: { provider: d.provider || providers[0]?.id, name: d.model || undefined }, prompt: d.prompt, stream: true }
            : d.kind === 'flow'
              ? { kind: 'flow', file: testFile, ...(moreScenarios.length ? { scenarios: [{ file: testFile, weight: Number(d.scenarioWeight) > 0 ? Number(d.scenarioWeight) : 1 }, ...moreScenarios.map((x) => ({ file: x.file, weight: Number(x.weight) > 0 ? Number(x.weight) : 1 }))], order: d.scenarioOrder ?? 'together' } : {}) }
              : { kind: 'sequence', requests: [] };
    return {
      collection: d.kind === 'collection' ? { collectionId, selection: d.folderId ? [d.folderId] : undefined, warmUp: d.warmUp && !d.scripts, scripts: !!d.scripts } : undefined,
      config: {
        target,
        virtualUsers: d.vus,
        ...(Number(d.apdex) > 0 ? { apdexMs: Number(d.apdex) } : {}),
        ...(d.kind === 'flow' && d.freshUsers ? { freshUsers: true } : {}),
        ...(d.sourceAddresses?.trim() ? { sourceAddresses: d.sourceAddresses.split(/[\s,;]+/).filter(Boolean) } : {}),
        ...(Number(d.sampleEvery) > 0 ? { sampleLog: { every: Number(d.sampleEvery) } } : {}),
        durationSec: d.duration,
        rampUpSec: d.rampUp,
        rampDownSec: d.rampDown,
        allowRemoteHosts: d.allowRemote,
      },
      plan,
      feed: feedable && d.feed ? { dataset: d.feed, per: d.feedPer, order: d.feedOrder, atEnd: d.feedPer === 'user' ? 'recycle' : d.feedEnd } : undefined,
    };
  };
  const start = async () => {
    if (starting.current || idRef.current) return; // a second click while the first is still preparing
    starting.current = true;
    try {
      await startOnce();
    } finally {
      starting.current = false;
    }
  };
  const startOnce = async () => {
    setError(undefined);
    setSnap(undefined);
    setChecked(undefined);
    for (const rule of rules) {
      try {
        await call('load.parseThreshold', { rule });
      } catch (e) {
        toastError(e);
        return;
      }
    }
    if (d.allowRemote && !(await confirmAction({ title: 'Load test a remote host', message: 'You are about to generate load against a host that is not on this computer.', detail: 'Only continue if you own this system or are explicitly authorised to load test it.', confirmLabel: 'Start load test', tone: 'warning' }))) return;
    setPrep(undefined);
    setTornDown(undefined);
    const collectionId = d.collectionId || collections[0]?.id;
    if (d.kind === 'collection' && !collectionId) return setError({ kind: 'ValidationError', message: 'There is no collection to load-test' } as NormalizedError);
    const testFile = d.testFile || testFiles[0];
    if (d.kind === 'flow' && !testFile) return setError({ kind: 'ValidationError', message: 'There is no test file to load-test: add a flow under Tests first' } as NormalizedError);
    // the run is named here, so Stop can end it while it is still being prepared
    const startId = `load-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    setPreparingId(startId);
    setPreparing(true);
    lastId.current = startId;
    ran.current = { tab: tabs.active.id, name: current?.name, kind: d.kind, rules, at: Date.now(), vus: d.vus, duration: d.duration, rampUp: d.rampUp, rampDown: d.rampDown, plan: preview?.text, model: d.loadModel, staged: d.shape !== 'classic' };
    try {
      const r = await call<{ id: string; requests?: string[]; unresolved?: string[]; warmUp?: { passed: number; failed: number }; feed?: { rows: number; truncated: boolean; text: string }; setup?: HookResult }>('load.start', {
        environment: env,
        startId,
        // for the history: which saved load test, and its pass/fail rules
        savedId: current ? savedId : undefined,
        name: current?.name,
        thresholds: rules.length ? rules : undefined,
        observe: observeOf(d),
        ...(d.agents?.trim() ? { agents: d.agents.trim() } : {}),
        ...loadParams(),
        ...(d.kind === 'accessLog' ? { accessLog: { ...accessLogOf(d), headers: d.headers } } : {}),
        setup: d.setup || undefined,
        teardown: d.teardown || undefined,
      });
      lastId.current = r.id;
      if (ran.current) ran.current.at = Date.now();
      const running = endedId.current !== r.id; // (a very short one may have ended before this answer)
      if (running) setId(r.id);
      setRanIn({ name: env });
      if (r.requests || r.feed || r.setup || r.unresolved?.length) setPrep({ requests: r.requests, unresolved: r.unresolved ?? [], warmUp: r.warmUp, feed: r.feed, setup: r.setup });
      if (running) useApp.getState().setActivity(r.id, d.kind === 'accessLog' ? 'Load test: access log' : `Load test: ${d.vus} VUs`);
    } catch (e) {
      setError(asError(e));
    } finally {
      setPreparing(false);
      setPreparingId(undefined);
    }
  };
  useEffect(() => {
    if (!startWhenReady) return;
    setStartWhenReady(false);
    if (!id) void start();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [startWhenReady, d]);
  const collection = collections.find((c) => c.id === (d.collectionId || collections[0]?.id));
  const s = snap;
  // the down arrow of the results: the summary the view holds (small), as data, tables, a page or Markdown
  const spec = useMemo<OutputSpec>(() => {
    // what was run, whatever tab is open by now (one saved since has its name)
    const title = (!ran.current || ran.current.tab === tabs.active.id ? current?.name : ran.current.name) ?? 'Load test';
    const kind = ran.current?.kind ?? d.kind;
    const tables = () => loadTables(s!, checked);
    const verdict = s?.done ? (checked?.length ? (checked.every((c) => c.passed) ? 'passed' : 'failed') : 'finished') : undefined;
    return {
      id: 'load.results',
      what: 'load test results',
      name: outputFileName({ name: `load-${title}`, status: verdict, ext: '' }),
      environment: ranIn?.name,
      formats: [
        { format: 'json', build: () => jsonPretty({ name: title, environment: ranIn?.name, target: kind, config: ran.current ? { ...(ran.current.staged ? {} : { virtualUsers: ran.current.vus, durationSec: ran.current.duration, rampUpSec: ran.current.rampUp, rampDownSec: ran.current.rampDown }), plan: ran.current.plan, model: ran.current.model } : {}, thresholds: checked, results: s }) },
        ...(s?.perRequest?.length ? [{ key: 'csv', format: 'csv' as const, label: s.iteration ? 'Per step (CSV)' : 'Per request (CSV)', build: () => { const t = tables().perRequest!; return toCsv([t.columns, ...t.rows]); } }] : []),
        ...(s?.errorCauses?.length ? [{ key: 'csv-errors', format: 'csv' as const, label: 'Errors by cause (CSV)', build: () => { const t = tables().errors!; return toCsv([t.columns, ...t.rows]); } }] : []),
        ...(s?.samples?.length ? [{ key: 'samples', format: 'jsonl' as const, label: 'Samples (JSON Lines)', build: () => samplesJsonl(s.samples!) }, { key: 'samples-jtl', format: 'csv' as const, label: 'Samples (JMeter .jtl columns)', build: () => samplesJtl(s.samples!, ran.current?.at ?? Date.now() - s.elapsedSec * 1000) }] : []),
        { key: 'csv-codes', format: 'csv', label: 'Status codes (CSV)', build: () => { const t = tables().codes; return toCsv([t.columns, ...t.rows]); } },
        { key: 'csv-series', format: 'csv', label: 'Per second (CSV)', build: () => { const t = tables().series; return toCsv([t.columns, ...t.rows]); } },
        // the report: the verdict, charts over time, the distribution, APDEX, the tables (the same page as testpion load --report)
        { format: 'html', label: 'Report (HTML)', build: () => loadReportHtml({ title, snapshot: s!, environment: ranIn?.name, thresholds: checked, config: ran.current ? [...(ran.current.staged ? [] : ([['Users', String(ran.current.vus)], ['Duration', `${ran.current.duration} s`], ['Ramp up', ran.current.rampUp ? `${ran.current.rampUp} s` : ''], ['Ramp down', ran.current.rampDown ? `${ran.current.rampDown} s` : '']] as Array<[string, string]>)), ['Plan', ran.current.plan ?? '']] : [], generatedAt: new Date().toISOString() }) },
        { format: 'md', build: () => {
          const t = tables();
          const part = (h: string, x: { columns: string[]; rows: unknown[][] }) => `## ${h}\n\n${markdownTable(x.columns, x.rows)}`;
          return [`# ${title}\n`, part('Summary', t.summary), t.checks && part('Pass if', t.checks), t.perRequest && part(s?.iteration ? 'Per step' : 'Per request', t.perRequest), part('Status codes', t.codes)].filter(Boolean).join('\n');
        } },
      ],
      empty: s ? (s.done ? undefined : 'The load test is still running') : 'Start a load test first',
    };
  }, [s, checked, current?.name, tabs.active.id, ranIn?.name, d.kind, d.vus, d.duration, d.rampUp, d.rampDown, d.loadModel, preview?.text]);
  return (
    <Split id="load-sidebar" sidebar initial={18} min={12}>
      <SidebarShell
        id="load"
        panes={[
          {
            id: 'saved',
            label: 'Saved',
            icon: <Bookmark size={13} />,
            render: () => (
              <FolderList
                id="load-saved"
                kind="load-test"
                title="Saved load tests"
                itemNoun="load test"
                addLabel="Save current load test"
                folders={saved.lib.folders}
                selected={savedId}
                onSelect={(savedItem) => void openSaved(savedItem, false, true)}
                onOpen={(savedItem) => void openSaved(savedItem)}
                onAdd={(folder) => void saveLoad(true, folder)}
                ops={saved.ops}
                itemActions={(savedItem) => ({ on: { run: () => void openSaved(savedItem, true), ci: () => openCi(savedItem) }, disabled: id ? { run: 'A load test is running: stop it first' } : {} })}
                items={saved.lib.items.map((i) => {
                  const target = i.data.kind === 'http' ? `${i.data.method} ${i.data.url}` : i.data.kind;
                  return {
                    id: i.id,
                    name: i.name,
                    folder: i.folder,
                    // the default name is the target itself; don't repeat it underneath
                    subtitle: `${i.name.startsWith(target) ? '' : `${target} · `}${i.data.vus} users · ${i.data.duration}s`,
                    icon: <Gauge size={12} className="text-muted" />,
                  };
                })}
                empty={
                  <Empty title="No saved load tests" actions={[{ label: 'Save this load test', icon: <Save size={13} />, onClick: () => void saveLoad(true) }]}>
                    Save a load test (target, users, duration, thresholds) to run it again whenever you need, and group them in folders.
                  </Empty>
                }
              />
            ),
          },
          { id: 'environments', label: 'Environments', icon: <KeyRound size={13} />, render: () => <EnvironmentsPane /> },
        ]}
      />
    <div className="h-full flex flex-col min-w-0">
    <LibraryTabStrip
      label="Open load tests"
      view="load"
      library="load-tests"
      tabs={tabs.tabs}
      active={tabs.active.id}
      titleOf={(t) => saved.lib.items.find((i) => i.id === t.savedId)?.name ?? 'New load test'}
      dirty={dirty}
      onSelect={tabs.select}
      onClose={(ids) => void closeLibraryTabs(tabs, ids, drafts.defaults, { dirty, title: current?.name ?? 'New load test', others: tabs.unsavedAway(ids, saved.lib.items, (i, draft) => !sameData({ ...drafts.defaults, ...i.data }, draft)) })}
      onKeep={tabs.keep}
      onRename={saved.ops.renameItem}
      onNew={() => tabs.newTab(drafts.defaults)}
      newLabel="New load test"
    />
    <div className="flex-1 min-h-0">
    {tabs.empty ? (
      <NoOpenItems icon={Gauge} title="No open load tests" newLabel="New load test" onNew={() => tabs.newTab(drafts.defaults)}>
        Open a saved load test from the list, or start a new one.
      </NoOpenItems>
    ) : (
    <Split id="load-main" initial={34}>
      <div className="h-full overflow-auto p-3 pt-1 flex flex-col gap-3">
        {/* WF-11: Load tests › folder › load test, like every item view; the header keeps Save */}
        <div className="-mx-3">
          <ItemBreadcrumb
            label="Where this load test is"
            crumbs={[{ label: 'Load tests', view: 'load' }, ...(current?.folder ? [{ label: current.folder }] : [])]}
            name={current ? current.name : 'Not saved yet'}
            dirty={dirty}
            actions={current ? currentMenu(current) : undefined}
          />
        </div>
        <PageHeader
          help="performance/load-testing"
          icon={<Gauge size={18} />}
          title={current ? current.name : 'New load test'}
          subtitle={current ? 'Saved load test' : 'Not saved yet'}
          actions={
            <>
            <JmxExportButton request={() => ({ ...loadParams(), environment: env, name: current?.name })} reason={NO_JMX[d.kind]} />
            <SaveButton size="sm" saved={!!current} dirty={dirty} onSave={() => saveLoad()} />
            </>
          }
        />
        <Field label="Target">
          <Select value={d.kind} onChange={(e) => set({ kind: e.target.value as typeof d.kind })} aria-label="Target">
            <option value="http">HTTP endpoint</option>
            <option value="collection">Collection</option>
            <option value="flow">Test file (a flow)</option>
            <option value="grpc">gRPC method</option>
            <option value="llm">LLM provider</option>
            <option value="accessLog">Access log (replay)</option>
          </Select>
        </Field>
        {d.kind === 'accessLog' ? (
          <AccessLogFields value={d} onChange={set} />
        ) : d.kind === 'flow' ? (
          <>
            <Field label="Test file">
              <Select aria-label="Test file" value={d.testFile || testFiles[0] || ''} onChange={(e) => set({ testFile: e.target.value })}>
                {testFiles.map((f) => (
                  <option key={f} value={f}>
                    {f}
                  </option>
                ))}
              </Select>
            </Field>
            <p className="text-xs text-muted">Every virtual user runs the whole flow again and again: its steps with their dependencies, extracts, checks and blocks, its own variables and cookies. The numbers are per step, and per run of the flow.</p>
            {(d.scenarios ?? []).map((sc, i) => (
              <div key={i} className="grid grid-cols-[1fr_5rem_auto] gap-2 items-end" data-testid="load-scenario">
                <Field label={`Scenario ${i + 2}`}>
                  <Select aria-label={`Scenario ${i + 2}`} value={sc.file} onChange={(e) => set({ scenarios: d.scenarios.map((x, j) => (j === i ? { ...x, file: e.target.value } : x)) })}>
                    {sc.file && !testFiles.includes(sc.file) && <option value={sc.file}>{sc.file} (not found)</option>}
                    {testFiles.map((f) => (
                      <option key={f} value={f}>
                        {f}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label="Weight" hint="Its share of the users (or, one after the other, of the time) against the other weights. Empty: 1.">
                  <Input className="mono" aria-label={`Weight of scenario ${i + 2}`} value={sc.weight} placeholder="1" onChange={(e) => set({ scenarios: d.scenarios.map((x, j) => (j === i ? { ...x, weight: e.target.value.replace(/[^0-9.]/g, '') } : x)) })} />
                </Field>
                <Button size="sm" title="Take this scenario out of the load test" onClick={() => set({ scenarios: d.scenarios.filter((_, j) => j !== i) })}>
                  Remove
                </Button>
              </div>
            ))}
            {!!d.scenarios?.length && (
              <div className="grid grid-cols-2 gap-2">
                <Field label="Weight of the test file" hint="The share of the first scenario (the test file above). Empty: 1.">
                  <Input className="mono" data-testid="load-scenario-weight" value={d.scenarioWeight ?? ''} placeholder="1" onChange={(e) => set({ scenarioWeight: e.target.value.replace(/[^0-9.]/g, '') })} />
                </Field>
                <Field label="The scenarios run" hint="Together: every user belongs to one scenario, the users shared out by weight. One after the other: all the users run the first, then the next, each for its weight's share of the time.">
                  <Select aria-label="The scenarios run" data-testid="load-scenario-order" value={d.scenarioOrder ?? 'together'} onChange={(e) => set({ scenarioOrder: e.target.value as 'together' | 'sequence' })}>
                    <option value="together">Together, users by weight</option>
                    <option value="sequence">One after the other, time by weight</option>
                  </Select>
                </Field>
              </div>
            )}
            <Toggle checked={!!d.freshUsers} onChange={(freshUsers) => set({ freshUsers })} data-testid="load-fresh-users" label="Every run starts as a new visitor: no cookies, nothing cached (otherwise a user keeps its cookies and its cache of page resources between runs)" />
            <div>
              <Button
                size="sm"
                data-testid="load-scenario-add"
                disabled={testFiles.length < 2 || (d.scenarios?.length ?? 0) >= 19}
                title={testFiles.length < 2 ? 'A second scenario needs a second test file under Tests' : 'Run another flow in the same load test: some users browse while others buy; the results have a row per scenario'}
                onClick={() => set({ scenarios: [...(d.scenarios ?? []), { file: testFiles.find((f) => f !== (d.testFile || testFiles[0]) && !(d.scenarios ?? []).some((x) => x.file === f)) ?? testFiles[0] ?? '', weight: '' }] })}
              >
                Add a scenario
              </Button>
            </div>
          </>
        ) : d.kind === 'collection' ? (
          <>
            <div className="grid grid-cols-2 gap-2">
              <Field label="Collection">
                <Select value={collection?.id ?? ''} onChange={(e) => set({ collectionId: e.target.value, folderId: '' })}>
                  <NamedOptions items={collections} />
                </Select>
              </Field>
              <Field label="Requests">
                <Select value={d.folderId} onChange={(e) => set({ folderId: e.target.value })}>
                  <option value="">The whole collection</option>
                  {foldersOf(collection).map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.name}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
            {!d.scripts && <Toggle checked={d.warmUp} onChange={(warmUp) => set({ warmUp })} label="Run it once first with scripts (for example to log in), then use the variables they set" />}
            <Toggle checked={!!d.scripts} onChange={(scripts) => set({ scripts })} data-testid="load-scripts" label="Run the scripts and checks for every user, like the Collection Runner (slower: the results say what they cost)" />
            <p className="text-xs text-muted">Every virtual user sends the HTTP and GraphQL requests in order, again and again. Scripts don't run under load; variables are resolved once, before it starts.</p>
          </>
        ) : d.kind === 'http' || d.kind === 'grpc' ? (
          <>
            {d.kind === 'grpc' ? (
              <div className="flex flex-col gap-2">
                <VarInput className="h-8" value={d.grpcTarget} onChange={(grpcTarget) => set({ grpcTarget })} ariaLabel="gRPC server" placeholder="localhost:50051 or grpcs://host:443" />
                <Input className="mono" value={d.grpcMethod} onChange={(e) => set({ grpcMethod: e.target.value })} aria-label="gRPC method" placeholder="package.Service/Method (unary or server streaming)" />
                <p className="text-xs text-muted">The methods come from the server (reflection). Every virtual user calls the method again and again over one connection.</p>
              </div>
            ) : (
              <div className="flex gap-2">
                <Select className="w-24 mono" aria-label="Method" value={d.method} onChange={(e) => set({ method: e.target.value })}>
                  {['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((m) => (
                    <option key={m}>{m}</option>
                  ))}
                </Select>
                <VarInput className="flex-1 h-8" value={d.url} onChange={(url) => set({ url })} ariaLabel="Target URL" />
              </div>
            )}
            <div className="border border-line rounded-md">
              <Tabs label="Load test request"
                value={tab}
                onChange={setTab}
                tabs={[
                  { id: 'headers', label: d.kind === 'grpc' ? 'Metadata' : 'Headers', badge: d.headers.length },
                  { id: 'body', label: d.kind === 'grpc' ? 'Message' : 'Body' },
                ]}
              />
              {tab === 'headers' ? (
                <div className="p-1">
                  <KeyValueEditor rows={d.headers} onChange={(headers) => set({ headers })} />
                </div>
              ) : (
                <textarea className="w-full min-h-24 mono text-xs p-2 bg-transparent outline-none" value={d.body} onChange={(e) => set({ body: e.target.value })} placeholder='{"example": true}' />
              )}
            </div>
          </>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-2">
              <Field label="Provider">
                <Select value={d.provider} onChange={(e) => set({ provider: e.target.value })}>
                  <NamedOptions items={providers} />
                </Select>
              </Field>
              <Field label="Model">
                <Input className="mono" value={d.model} onChange={(e) => set({ model: e.target.value })} />
              </Field>
            </div>
            <Field label="Prompt">
              <Textarea className="field min-h-20" value={d.prompt} onChange={(e) => set({ prompt: e.target.value })} />
            </Field>
            <p className="text-xs text-warn">LLM load tests consume real tokens and may incur provider costs.</p>
          </>
        )}
        {d.kind !== 'accessLog' && (
        <>
        <div className="grid grid-cols-2 gap-2" data-testid="load-plan">
          <Field label="Shape" hint={SHAPES.find((x) => x.id === d.shape)?.hint}>
            <Select aria-label="Shape" value={d.shape} onChange={(e) => set({ shape: e.target.value })}>
              {SHAPES.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.label}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="The number is" hint={arrivals ? 'Open model: a slow server cannot slow the load down.' : 'Closed model: a user sends again when its answer is back.'}>
            <Select aria-label="The number is" value={d.loadModel} onChange={(e) => set({ loadModel: e.target.value as 'users' | 'arrivals' })}>
              <option value="users">Virtual users</option>
              <option value="arrivals">Iterations started per second</option>
            </Select>
          </Field>
        </div>
        {custom && (
          <Field label="Stages" hint="duration:target, … 30s:50, 2m:50, 10s:0 ramps to 50 in 30 s, holds two minutes, ends in 10 s. 1m:100! jumps to 100.">
            <Input className="mono" aria-label="Stages" value={d.stages} placeholder="30s:50, 2m:50, 10s:0" onChange={(e) => set({ stages: e.target.value })} />
          </Field>
        )}
        {planError ? (
          <Callout tone="bad" block className="rounded-md p-2 text-xs" data-testid="load-plan-error">
            {planError}
          </Callout>
        ) : (
          preview && (
            <div className="rounded-md border border-line p-2">
              <div className="flex items-center justify-between text-xs text-muted">
                <span>
                  The plan: up to <b className="text-fg tabular-nums">{preview.peak}</b> {arrivals ? 'iterations a second' : plural(preview.peak, 'user').replace(/^\d+ /, '')} over <b className="text-fg tabular-nums">{preview.totalSec}s</b>
                </span>
                <span className="mono truncate ml-2" title={preview.text}>
                  {preview.text}
                </span>
              </div>
              <LoadShape series={preview.series} totalSec={preview.totalSec} peak={preview.peak} unit={arrivals ? 'iterations a second' : 'users'} />
            </div>
          )
        )}
        <div className="grid grid-cols-3 gap-2">
          {!custom && (
            <>
              <Field label={arrivals ? 'Iterations per second' : 'Virtual users'}>
                <Input type="number" min={1} value={d.vus} onChange={(e) => set({ vus: Math.max(1, Number(e.target.value)) })} />
              </Field>
              <Field label="Duration (s)">
                <Input type="number" min={1} value={d.duration} onChange={(e) => set({ duration: Math.max(1, Number(e.target.value)) })} />
              </Field>
            </>
          )}
          {d.shape === 'classic' && (
            <>
              <Field label="Ramp-up (s)">
                <Input type="number" min={0} value={d.rampUp} onChange={(e) => set({ rampUp: Number(e.target.value) })} />
              </Field>
              <Field label="Ramp-down (s)">
                <Input type="number" min={0} value={d.rampDown} onChange={(e) => set({ rampDown: Number(e.target.value) })} />
              </Field>
            </>
          )}
          {arrivals && (
            <Field label="Most users at once">
              <Input title="An iteration that finds every user busy is counted as dropped" type="number" min={1} value={d.maxUsers} placeholder="10 × the rate" onChange={(e) => set({ maxUsers: e.target.value })} />
            </Field>
          )}
          <Field label="Max req/sec">
            <Input className="mono" aria-label="Max req/sec" title="The most requests a second: a number (50), or a schedule over time like the stages: 30s:10, 2m:100, 1m:100" value={d.rps} placeholder="unlimited, 50, 30s:10, 2m:100" onChange={(e) => set({ rps: e.target.value })} />
          </Field>
          <Field label="Think time (ms)">
            <Input className="mono" aria-label="Think time (ms)" title="A pause after each request: 500 (fixed), 500±200, uniform:300-700, gaussian:500/100 or poisson:500" value={d.think || ''} placeholder="none, 500±200" onChange={(e) => set({ think: e.target.value })} />
          </Field>
          <Field label="Pacing (ms)">
            <Input title="Each user starts an iteration at most this often" type="number" min={0} value={d.pacing} placeholder="none" onChange={(e) => set({ pacing: e.target.value })} />
          </Field>
          <Field label="Iterations per user">
            <Input title="A user stops after this many; the test ends when all have" type="number" min={1} value={d.iterations} placeholder="no limit" onChange={(e) => set({ iterations: e.target.value })} />
          </Field>
          <Field label="On an error">
            <Select aria-label="On an error" value={d.onError} onChange={(e) => set({ onError: e.target.value })}>
              {ON_ERROR.map(([v, label]) => (
                <option key={v} value={v}>
                  {label}
                </option>
              ))}
            </Select>
          </Field>
        </div>
        </>
        )}
        {feedable && (
          <Field label="Data" hint="A row of a dataset for each iteration: its fields are variables of the requests, like {{email}} (the same as testpion load --feed)">
            <div className="flex flex-wrap gap-2">
              <Select aria-label="Data" className="min-w-[12rem]" value={d.feed} disabled={!datasets.length && !d.feed} title={datasets.length ? undefined : 'No datasets in this workspace yet: add a CSV, JSON or JSONL file to its datasets/ folder'} onChange={(e) => set({ feed: e.target.value })}>
                <option value="">{datasets.length ? 'None' : 'None (no datasets yet)'}</option>
                {d.feed && !datasets.some((x) => x.name === d.feed) && <option value={d.feed}>{d.feed} (not found)</option>}
                {datasets.map((x) => (
                  <option key={x.path} value={x.name}>
                    {x.name}
                  </option>
                ))}
              </Select>
              {d.feed && (
                <Select aria-label="A row for each" value={d.feedPer} onChange={(e) => set({ feedPer: e.target.value })}>
                  <option value="iteration">A row for each iteration</option>
                  <option value="user">A row for each user</option>
                </Select>
              )}
              {d.feed && d.feedPer !== 'user' && (
                <Select
                  aria-label="The rows"
                  value={`${d.feedOrder}:${d.feedEnd}`}
                  onChange={(e) => {
                    const [feedOrder, feedEnd] = e.target.value.split(':');
                    set({ feedOrder, feedEnd });
                  }}
                >
                  <option value="sequential:recycle">In order, again from the first</option>
                  <option value="sequential:stop">In order, each once: then the test ends</option>
                  <option value="random:recycle">In random order</option>
                  <option value="random:stop">In random order, each once: then the test ends</option>
                </Select>
              )}
            </div>
          </Field>
        )}
        <div className="grid grid-cols-2 gap-2">
          {(
            [
              ['setup', 'Before the test', 'A flow that runs once before the load: what it leaves in the variables (a token, an id) reaches the test. The test starts only when it passes.'],
              ['teardown', 'After the test', 'A flow that runs once after the load, whatever happened to it, with the variables of the one before.'],
            ] as const
          ).map(([key, label, hint]) => (
            <Field key={key} label={label} hint={hint}>
              <Select aria-label={label} value={d[key]} disabled={!testFiles.length && !d[key]} title={testFiles.length ? undefined : 'No flows in this workspace yet: add a test file under Tests'} onChange={(e) => set({ [key]: e.target.value })}>
                <option value="">Nothing</option>
                {d[key] && !testFiles.includes(d[key]) && <option value={d[key]}>{d[key]} (not found)</option>}
                {testFiles.map((f) => (
                  <option key={f} value={f}>
                    {f}
                  </option>
                ))}
              </Select>
            </Field>
          ))}
        </div>
        <Field label="Environment">
          <EnvSelect value={env} onChange={(name) => setEnvironment(name ?? '')} />
        </Field>
        <Field label="Pass if" hint="Rules checked at the end, comma separated: p95<500, errors<1%, rps>=50, p99[Get pet]<800 (the same as testpion load --threshold)">
          <Input className="mono" value={d.thresholds ?? ''} placeholder="p95<500, errors<1%" onChange={(e) => set({ thresholds: e.target.value })} />
        </Field>
        <Field label="Satisfied within (ms)" hint="APDEX: a request answered within this time satisfies its user, within four times it is tolerated, a slower or failed one is not. Empty: 500 ms. A rule can ask for a score: apdex>=0.85">
          <Input className="mono" data-testid="load-apdex" value={d.apdex ?? ''} placeholder="500" onChange={(e) => set({ apdex: e.target.value.replace(/[^0-9]/g, '') })} />
        </Field>
        <Field label="Keep one request in" hint="The sample log: the first 100 failures are always kept with what was sent and what came back (secrets masked). Give a number to keep one request in that many too, the latest 100. Empty: failures only.">
          <Input className="mono" data-testid="load-sample-every" value={d.sampleEvery ?? ''} placeholder="failures only" onChange={(e) => set({ sampleEvery: e.target.value.replace(/[^0-9]/g, '') })} />
        </Field>
        <Field label="Send from" hint="Addresses of this computer the users send from, in turn: user 1 from the first, user 2 from the second, and round again, so the server, a load balancer or a rate limit sees several clients. They must be addresses this computer has (IP aliases on a network card, or several cards). HTTP requests and TCP steps. Empty: the usual address.">
          <Input className="mono" data-testid="load-source-addresses" value={d.sourceAddresses ?? ''} placeholder="the usual address" onChange={(e) => set({ sourceAddresses: e.target.value })} />
        </Field>
        <Field
          label="Load agents"
          hint="Send the load from your other machines instead of this one. Start an agent on each with: testpion load agent. It prints a pairing code; write host:port=code here, several separated by spaces. Keep the code in a secret variable (host:7411={{AGENT_CODE}}) so it is not saved with the load test. Agents send HTTP requests only: a URL, or a collection without its scripts. Empty: this computer."
        >
          <Input className="mono" data-testid="load-agents" value={d.agents ?? ''} placeholder="this computer" onChange={(e) => set({ agents: e.target.value })} />
        </Field>
        <LoadObserveFields value={d} onChange={set} />
        {rules.length > 0 && <Toggle checked={!!d.abortOnFail} onChange={(abortOnFail) => set({ abortOnFail })} label="Stop the test as soon as a rule is lost" />}
        <Callout tone="warn" block className="rounded-md p-3 text-sm flex flex-col gap-2">
          <div className="flex items-center gap-2 font-medium text-warn">
            <AlertTriangle size={14} /> Safeguards
          </div>
          <p className="text-xs text-muted">By default only localhost and private-network hosts can be targeted; a load test against an environment marked as production asks first, like every send and run.</p>
          <Toggle checked={d.allowRemote} onChange={(allowRemote) => set({ allowRemote })} label="Allow remote hosts (I am authorised to test the target)" />
        </Callout>
        {id ? (
          <Button variant="danger" icon={<Square size={12} />} onClick={() => void call('load.stop', { id }).catch(toastError)}>
            Stop
          </Button>
        ) : preparing && preparingId ? (
          <Button variant="danger" icon={<Square size={12} />} data-testid="load-stop-preparing" onClick={() => void call('load.stop', { id: preparingId }).catch(toastError)}>
            {d.setup ? 'Stop (setting up…)' : d.warmUp ? 'Stop (warming up…)' : 'Stop (preparing…)'}
          </Button>
        ) : (
          <Button variant="primary" icon={<Play size={13} />} loading={preparing} onClick={start}>
            {preparing ? (d.setup ? 'Setting up…' : d.warmUp ? 'Warming up…' : 'Preparing…') : 'Start load test'}
          </Button>
        )}
      </div>
      <div className="h-full overflow-auto">
        {error && <ErrorPanel error={error} />}
        {s ? (
          <div className="p-3 flex flex-col gap-3" data-output="load.results">
            <div className="flex items-center gap-2">
              <Badge tone={s.done ? 'ok' : 'accent'}>{s.done ? 'finished' : 'running'}</Badge>
              {ranIn && <EnvBadge name={ranIn.name} className="text-sm" />}
              {s.stopped && (
                <Badge tone={s.stopped.reason === 'iterations' || s.stopped.reason === 'data' || s.stopped.reason === 'cancelled' ? 'default' : 'bad'} title="Why it ended before its time">
                  {s.stopped.reason === 'threshold' ? `stopped: ${s.stopped.rule ?? 'a rule'} was lost` : s.stopped.reason === 'error' ? 'stopped on an error' : s.stopped.reason === 'data' ? 'every row of the data was used' : s.stopped.reason === 'users' ? 'every user stopped after an error' : s.stopped.reason === 'cancelled' ? 'stopped by you' : 'every iteration was done'}
                </Badge>
              )}
              <span className="text-sm text-muted">
                {s.elapsedSec}s elapsed · {s.activeVUs} active VUs{s.generators ? ` · ${s.generators} generator threads` : ''}
              </span>
              <OutputActions spec={spec}>
                {s.done && (
                  <AiAction variant="ghost" label="Analyze with AI" request={() => {
                      const { series, ...summary } = s;
                      return { task: 'analyze-load', title: 'Load test analysis', context: { config: ran.current ? { virtualUsers: ran.current.vus, durationSec: ran.current.duration, plan: ran.current.plan, model: ran.current.model, target: ran.current.kind } : {}, results: summary, lastSeconds: series.slice(-30) } };
                    }}
                  />
                )}
              </OutputActions>
            </div>
            {s.done && checked && (
              <Callout tone={checked.every((c) => c.passed) ? 'ok' : 'bad'} block className="rounded-md p-2 text-sm flex flex-wrap items-center gap-2">
                <span className="font-medium">{checked.every((c) => c.passed) ? 'Passed' : 'Failed'}</span>
                {checked.map((c) => (
                  <Badge key={c.expr} tone={c.passed ? 'ok' : 'bad'} title={`actual ${c.actual ?? 'n/a'}${c.percent ? '%' : ''}`}>
                    {c.passed ? '✓' : '✗'} {c.expr} ({c.actual ?? 'n/a'}
                    {c.percent ? '%' : ''})
                  </Badge>
                ))}
              </Callout>
            )}
            {s.rateLimited && (
              <Callout tone="warn" block className="rounded-md p-2 text-sm" data-testid="load-rate-limited">
                {s.rateLimited}
              </Callout>
            )}
            <MetricGrid>
              <Metric label="Requests" value={s.requests.toLocaleString()} />
              <Metric label="Throughput" value={`${Number(s.throughput) >= 100 ? Math.round(Number(s.throughput)).toLocaleString() : s.throughput}/s`} />
              {s.model === 'arrivals' && <Metric label="Dropped arrivals" value={(s.dropped ?? 0).toLocaleString()} tone={s.dropped ? 'bad' : 'ok'} sub="every user was busy" />}
              <Metric label="Error rate" value={`${(s.errorRate * 100).toFixed(2)}%`} tone={s.errorRate > 0.01 ? 'bad' : 'ok'} sub={`${s.connectionFailures} connection failures`} />
              {s.apdex && <Metric label="APDEX" value={s.apdex.score.toFixed(2)} tone={s.apdex.score >= 0.85 ? 'ok' : s.apdex.score < 0.7 ? 'bad' : undefined} sub={`${apdexRating(s.apdex.score)}, satisfied within ${formatMs(s.apdex.t)}`} />}
              <Metric label="p50" value={formatMs(s.latency.p50)} />
              <Metric label="p90" value={formatMs(s.latency.p90)} />
              <Metric label="p95" value={formatMs(s.latency.p95)} />
              <Metric label="p99" value={formatMs(s.latency.p99)} />
              <Metric label="Transferred" value={formatBytes(s.bytes)} />
              {s.http && <Metric label="Server time p50 / p95" value={`${formatMs(s.http.ttfb.p50)} / ${formatMs(s.http.ttfb.p95)}`} sub="time to first byte" />}
              {s.http && (
                <Metric
                  label="Connections"
                  value={`${s.http.newConnections.toLocaleString()} new`}
                  sub={`${s.http.reused.toLocaleString()} reused${s.http.setupMs !== undefined ? ` · set-up ${formatMs(s.http.setupMs)} each` : ''}`}
                  tone={s.requests > 50 && s.http.newConnections > s.requests / 2 ? 'warn' : undefined}
                />
              )}
            </MetricGrid>
            {s.ai && (
              <MetricGrid>
                <Metric label="Tokens / sec" value={s.ai.tokensPerSec} />
                <Metric label="Input tokens" value={s.ai.inputTokens.toLocaleString()} />
                <Metric label="Output tokens" value={s.ai.outputTokens.toLocaleString()} />
                <Metric label="TTFT p50 / p95" value={`${formatMs(s.ai.ttft.p50)} / ${formatMs(s.ai.ttft.p95)}`} />
                <Metric label="Between tokens" value={formatMs(s.ai.interTokenMsAvg)} />
                <Metric label="Generation p50" value={formatMs(s.ai.generation.p50)} />
                <Metric label="Est. cost" value={formatCost(s.ai.costUsd)} />
              </MetricGrid>
            )}
            <LoadTimeline series={s.series} />
            <StatusCodes codes={s.statusCodes} />
            {((prep && (prep.unresolved.length > 0 || prep.warmUp || prep.feed || prep.setup)) || tornDown) && (
              <div className="text-xs text-muted">
                {prep?.setup && <span data-testid="load-setup">{`Set-up ${hookText(prep.setup)}. `}</span>}
                {tornDown && <span data-testid="load-teardown" className={tornDown.passed ? undefined : 'text-bad'}>{`Tear-down ${hookText(tornDown)}. `}</span>}
                {prep?.feed && <span data-testid="load-feed">{`Data: ${prep.feed.text}${prep.feed.truncated ? ' (the dataset has more rows: the first are used)' : ''}. `}</span>}
                {prep?.warmUp && `Warm-up: ${prep.warmUp.passed} passed${prep.warmUp.failed ? `, ${prep.warmUp.failed} failed` : ''}. `}
                {!!prep?.unresolved.length && <span className="text-warn">Unresolved variables: {prep.unresolved.join(', ')}.</span>}
              </div>
            )}
            {s.realtime && (
              <div className="text-xs text-muted" data-testid="load-realtime">
                Realtime: connecting p50 {s.realtime.connect.p50} ms · p95 {s.realtime.connect.p95} ms; first message after sending p50 {s.realtime.message.p50} ms · p95 {s.realtime.message.p95} ms; {s.realtime.sent.toLocaleString()} sent, {s.realtime.received.toLocaleString()} received.
              </div>
            )}
            {s.pageResources && (
              <div className="text-xs text-muted" data-testid="load-page-resources">
                Page resources: {s.pageResources.fetched.toLocaleString()} fetched ({s.pageResources.notModified.toLocaleString()} answered “not changed”), {s.pageResources.fromCache.toLocaleString()} used from the users’ caches
                {s.pageResources.failed ? <span className="text-bad">, {s.pageResources.failed.toLocaleString()} failed</span> : null}. A step’s time is the page with what it embeds.
              </div>
            )}
            {!!s.scenarios?.length && (
              <div data-testid="load-scenarios">
                <div className="text-xs text-muted font-semibold mb-1">{s.scenarioOrder === 'sequence' ? 'Per scenario · one after the other' : 'Per scenario'}</div>
                <table className="w-full text-sm">
                  <thead className="text-xs text-muted text-left">
                    <tr>
                      <th className="font-medium py-1">Scenario</th>
                      <th className="font-medium text-right">{s.scenarioOrder === 'sequence' ? 'Of the time' : 'Of the users'}</th>
                      <th className="font-medium text-right">Runs</th>
                      <th className="font-medium text-right">Failed</th>
                      <th className="font-medium text-right">Requests</th>
                      <th className="font-medium text-right">Run p50</th>
                      <th className="font-medium text-right">Run p95</th>
                    </tr>
                  </thead>
                  <tbody className="tabular-nums">
                    {s.scenarios.map((p) => (
                      <tr key={p.name} className="border-t border-line">
                        <td className="py-1 pr-2">{p.name}</td>
                        <td className="text-right">{Math.round(p.share * 100)}%</td>
                        <td className="text-right">{p.iterations.toLocaleString()}</td>
                        <td className={cx('text-right', p.failed ? 'text-bad' : '')}>{p.failed.toLocaleString()}</td>
                        <td className="text-right">{p.requests.toLocaleString()}</td>
                        <td className="text-right">{formatMs(p.latency.p50)}</td>
                        <td className="text-right">{formatMs(p.latency.p95)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {s.perRequest && (
              <div>
                <div className="text-xs text-muted font-semibold mb-1">
                  {s.scripts && s.iteration
                    ? `Per request · ${plural(s.iteration.count, 'pass', 'passes')} through the collection, with scripts${s.iteration.failed ? `, ${s.iteration.failed} failed` : ''} · scripts and checks p95 ${formatMs(s.scripts.ms.p95)} a request, ${(s.scripts.share * 100).toFixed(1)}% of the users' time`
                    : s.iteration
                    ? `Per step · ${plural(s.iteration.count, 'run')} of the flow${s.iteration.failed ? `, ${s.iteration.failed} failed` : ''} · p50 ${formatMs(s.iteration.latency.p50)} / p95 ${formatMs(s.iteration.latency.p95)} a run`
                    : `Per request · ${plural(s.iterations ?? 0, 'pass', 'passes')} through the collection`}
                </div>

                <table className="w-full text-sm">
                  <thead className="text-xs text-muted text-left">
                    <tr>
                      <th className="font-medium py-1">Request</th>
                      <th className="font-medium text-right">Requests</th>
                      <th className="font-medium text-right">Errors</th>
                      <th className="font-medium text-right">p50</th>
                      <th className="font-medium text-right">p95</th>
                      <th className="font-medium text-right">p99</th>
                    </tr>
                  </thead>
                  <tbody className="tabular-nums">
                    {s.perRequest.map((p) => (
                      <tr key={p.name} className="border-t border-line">
                        <td className="py-1 pr-2">
                          {p.name}
                          {p.transaction && (
                            <Badge className="ml-2" title="Steps of the flow timed as one: its requests are the runs it was in, its time the sum of its steps">
                              transaction
                            </Badge>
                          )}
                        </td>
                        <td className="text-right">{p.requests.toLocaleString()}</td>
                        <td className={cx('text-right', p.errors ? 'text-bad' : '')}>{p.errors.toLocaleString()}</td>
                        <td className="text-right">{formatMs(p.latency.p50)}</td>
                        <td className="text-right">{formatMs(p.latency.p95)}</td>
                        <td className="text-right">{formatMs(p.latency.p99)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {!!s.errorCauses?.length && (
              <div data-testid="load-errors">
                <div className="text-xs text-muted font-semibold mb-1">Errors by cause</div>
                <table className="w-full text-sm">
                  <thead className="text-xs text-muted text-left">
                    <tr>
                      {s.errorCauses.some((e) => e.step) && <th className="font-medium py-1">Step</th>}
                      <th className="font-medium py-1">Cause</th>
                      <th className="font-medium text-right">Errors</th>
                    </tr>
                  </thead>
                  <tbody>
                    {s.errorCauses.slice(0, 20).map((e) => (
                      <tr key={`${e.step ?? ''}|${e.cause}`} className="border-t border-line">
                        {s.errorCauses!.some((x) => x.step) && <td className="py-1 pr-2 whitespace-nowrap">{e.step}</td>}
                        <td className="py-1 pr-2 break-words">{e.cause}</td>
                        <td className="text-right tabular-nums text-bad">{e.count.toLocaleString()}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {s.errorCauses.length > 20 && <div className="text-xs text-muted mt-1">The {s.errorCauses.length - 20} rarer causes are in the exports.</div>}
              </div>
            )}
            <LoadObserved server={s.server} metricsOut={s.metricsOut} done={s.done} />
            {s.done && !!s.samples?.length && <LoadSamples samples={s.samples} />}
            {s.done && <LoadHistory savedId={current ? savedId : undefined} />}
          </div>
        ) : (
          !error && (
            <div className="flex flex-col gap-4">
              <Empty icon={<Gauge size={28} />} title="Configure and start a load test" actions={[{ label: 'Start load test', icon: <Play size={13} />, loading: preparing, onClick: () => void start() }, { label: 'Import JMeter results (.jtl)', onClick: () => void importJtl() }]}>
                Reports throughput, p50/p90/p95/p99 latency, error rate, status distribution and — for LLM targets — tokens/sec, time to first token and cost.
              </Empty>
              <div className="px-3">
                <LoadHistory savedId={current ? savedId : undefined} />
              </div>
            </div>
          )
        )}
      </div>
    </Split>
    )}
    </div>
    </div>
    </Split>
  );
}
