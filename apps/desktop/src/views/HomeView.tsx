import { envColor } from '../components/EnvSelect';
import { openDocs } from '../lib/docs-link';
import { openImport } from '../components/ImportHost';
import { askAssistant } from '../components/ai/AiAction';
import { useAiEnabled } from '../lib/use-ai-enabled';
import { Activity as ActivityIcon, AlarmClock, BookOpen, Bug, FlaskConical, Gauge, Bot, LockKeyhole, ShieldCheck, FolderPlus, FolderTree, GitBranch, History, KeyRound, MessageSquare, Network, Play, Plug, Plus, Sparkles, Upload, ArrowRight } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { call, modKey, on } from '../api';
import { sharedCall } from '../lib/shared-call';
import { OutputActions } from '../components/output/OutputFrame';
import type { OutputSpec } from '../components/output/output-core';
import { promptText, toastError, useApp } from '../store';
import { runMenuCommand } from '../menu-commands';
import type { CollectionNode, HttpRequestSpec } from '../types';
import { timeAgo, uid, plural } from '../lib/format';
import { gitSnapshot } from '../lib/git';
import type { OwnedComment, TeamActivity } from '@testpion/core';
import { Badge, Callout, cx, Empty, Kbd, LinkButton, Segmented, StatusDot, statusTone } from '../components/ui';
import { CheckCircle2, Circle } from 'lucide-react';
import { importAction, newCollectionAction, newEnvironmentAction } from '../lib/empty-actions';
import { ActivityCharts, type Activity } from '../components/ActivityCharts';
import { AttentionCard } from '../components/AttentionCard';
import { WorkspaceNoteDialog } from '../components/WorkspaceNoteDialog';
import { OpenCommentRow, OpenCommentsDialog } from '../components/OpenComments';
import { StartupProblem } from '../components/StartupProblem';
import { RecentRuns } from '../components/charts';
import { refreshCollections, useCollectionTree } from '../lib/collections-store';
import { useRecentItems } from '../lib/recent-items';
import { loopStep, runStep, WALKTHROUGHS, walkthroughDocs, type OnboardingStep } from '../lib/onboarding';
import { shouldAutoStart, useTour } from '../lib/tour';
import { GuidedTour } from '../components/GuidedTour';
import { openRef } from '../lib/open-ref';
import { refIcon } from '../components/RefLink';
import { TreeBadge } from '../components/TreeParts';
import { ITEM_KIND_LABEL, itemRefKey, outputFileName, COLLECTION_CALL_LIBRARIES, environmentRef } from '@testpion/shared';
import { VIEW_NAME } from '../lib/ui-names';
import { mayDropUnsaved } from '../lib/unsaved-work';
import { environmentOf, isActiveEnvironment } from '../lib/active-environment';
import { certTone } from '../lib/cert-tone';

/** The newest history entry and the count: whether requests were sent since Home last loaded. */
const historyMark = (r: { items: Array<{ id: string }>; total: number }) => `${r.total}|${r.items[0]?.id ?? ''}`;

interface HistoryItem {
  id: string;
  timestamp: string;
  kind: string;
  name: string;
  method?: string;
  url?: string;
  status?: number | string;
  request?: unknown;
}


/** Hue per quick action so the grid is easy to scan. */
/** How many open comments Home shows (For you first); All N opens every one. */
const ASKED_SHOWN = 5;
const HUES = { blue: 'oklch(0.62 0.19 255)', violet: 'oklch(0.6 0.22 295)', teal: 'oklch(0.66 0.13 190)', green: 'oklch(0.64 0.16 150)', orange: 'oklch(0.7 0.16 55)', pink: 'oklch(0.64 0.21 350)', indigo: 'oklch(0.58 0.2 270)', slate: 'oklch(0.6 0.03 260)', red: 'oklch(0.62 0.2 25)', amber: 'oklch(0.74 0.15 75)' };

function Action({ icon, title, text, onClick, hue }: { icon: ReactNode; title: string; text: string; onClick(): void; hue: keyof typeof HUES }) {
  const c = HUES[hue];
  return (
    <button
      onClick={onClick}
      style={{ '--hue': c } as React.CSSProperties}
      className="group flex flex-col justify-start text-left rounded-2xl border border-line bg-bg p-4 shadow-sm transition-[border-color,box-shadow,transform] duration-200 hover:-translate-y-0.5 hover:shadow-md hover:border-[color-mix(in_oklch,var(--hue)_45%,var(--line))] active:translate-y-0"
    >
      <div className="flex items-center gap-3">
        <span className="grid place-items-center h-9 w-9 rounded-xl text-[var(--hue)] bg-[color-mix(in_oklch,var(--hue)_14%,transparent)] ring-1 ring-[color-mix(in_oklch,var(--hue)_22%,transparent)] transition-transform duration-200 group-hover:scale-105">{icon}</span>
        <span className="font-medium">{title}</span>
      </div>
      <p className="text-xs text-muted mt-2.5 leading-relaxed">{text}</p>
    </button>
  );
}

const greeting = () => {
  const h = new Date().getHours();
  return h < 5 ? 'Working late' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
};

/**
 * The first steps in a new workspace, each a button, ticked from what the workspace holds (a request sent, a
 * collection, an environment, a test run); gone once all are done, or hidden with "Hide".
 */
function GetStarted({ steps, onHide, onTour }: { steps: Array<{ id: string; label: string; text: string; done: boolean; onClick(): void }>; onHide(): void; onTour(): void }) {
  const done = steps.filter((s) => s.done).length;
  return (
    <Callout tone="accent" block as="section" className="rounded-2xl px-5 py-4" aria-label="Get started">
      <div className="flex items-center gap-3">
        <h2 className="text-sm font-semibold">Get started</h2>
        <span className="text-xs text-muted">
          {done} of {steps.length} done
        </span>
        <span aria-hidden className="h-1.5 flex-1 max-w-40 rounded-full bg-hover overflow-hidden">
          <span className="block h-full bg-accent rounded-full transition-all" style={{ width: `${(done / steps.length) * 100}%` }} />
        </span>
        <LinkButton className="ml-auto text-xs" onClick={onTour} data-take-tour>
          Take the tour
        </LinkButton>
        <LinkButton className="text-xs" onClick={onHide}>
          Hide
        </LinkButton>
      </div>
      <ol className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-5" data-get-started>
        {steps.map((s, i) => (
          <li key={s.id}>
            <button
              onClick={s.onClick}
              className={cx('w-full h-full text-left rounded-xl border px-3 py-2.5 flex items-start gap-2.5 transition-colors', s.done ? 'border-line bg-bg/60 text-muted' : 'border-line bg-bg hover:border-accent/60 hover:bg-hover')}
            >
              {s.done ? <CheckCircle2 size={16} className="text-ok shrink-0 mt-0.5" aria-label="done" /> : <Circle size={16} className="text-muted shrink-0 mt-0.5" aria-hidden />}
              <span className="min-w-0">
                <span className={cx('block text-sm font-medium', s.done && 'line-through decoration-muted/60')}>
                  {i + 1}. {s.label}
                </span>
                <span className="block text-xs text-muted mt-0.5">{s.text}</span>
              </span>
            </button>
          </li>
        ))}
      </ol>
    </Callout>
  );
}

/**
 * WF-22: the other loops, as walk-throughs (debug a failing test, capture traffic, git). Always on Home, for the person
 * who finished Get started too; "Hide" removes the row.
 */
function Walkthroughs({ inExamples }: { inExamples: boolean }) {
  const [hidden, setHidden] = useState(() => {
    try {
      return localStorage.getItem('aps.home.walkthroughs') === 'hidden';
    } catch {
      return false;
    }
  });
  if (hidden) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs px-1" data-walkthroughs>
      <span className="text-muted">Learn by doing:</span>
      {WALKTHROUGHS.filter((w) => !inExamples || w.id !== 'git').map((w) => (
        <span key={w.id} className="inline-flex items-center gap-1.5">
          <LinkButton title={w.text} onClick={() => void w.start()}>
            {w.title}
          </LinkButton>
          <LinkButton className="text-muted" title="The guide" onClick={() => void openRef(walkthroughDocs(w.docs))}>
            (guide)
          </LinkButton>
        </span>
      ))}
      <LinkButton
        className="ml-auto text-muted"
        onClick={() => {
          setHidden(true);
          try {
            localStorage.setItem('aps.home.walkthroughs', 'hidden');
          } catch {
            /* storage unavailable */
          }
        }}
      >
        Hide
      </LinkButton>
    </div>
  );
}

function Card({ title, icon, action, children }: { title: string; icon: ReactNode; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="rounded-2xl border border-line bg-bg shadow-sm flex flex-col min-h-0">
      <header className="flex items-center gap-2 px-4 h-12 border-b border-line text-sm font-semibold">
        <span className="grid place-items-center h-7 w-7 rounded-lg bg-panel2 text-muted">{icon}</span>
        {title}
        <span className="ml-auto">{action}</span>
      </header>
      <div className="p-2 overflow-auto">{children}</div>
    </section>
  );
}

const count = (nodes: CollectionNode[]): number => nodes.reduce((a, n) => a + (n.kind === 'folder' ? count(n.items) : 1), 0);

/** Postman-style home: quick actions, recent requests, collections and environments of the workspace. */
interface HomeMonitor {
  id: string;
  name: string;
  enabled: boolean;
  recent?: string[];
  lastResult?: { status: 'passed' | 'failed' | 'error'; passed: number; failed: number; errors: number; total: number; startedAt: string; reason?: string };
}
interface HomeRun {
  id: string;
  name: string;
  startedAt: string;
  total: number;
  passed: number;
  failed: number;
  errors: number;
}

export function HomeView() {
  const ws = useApp((s) => s.workspace);
  const env = useApp((s) => s.environment);
  // names and request counts: the outline is enough (the whole collections are never read here)
  const cols = useCollectionTree();
  const requestCounts = useMemo(() => new Map(cols.map((c) => [c.id, count(c.items)])), [cols]);
  // saved gRPC calls and connections belong to collections too (they are kept in the library)
  const [saved, setSaved] = useState<Record<string, number>>({});
  const [recent, setRecent] = useState<HistoryItem[]>([]);
  const picked = useRecentItems((x) => x.items);
  const [monitors, setMonitors] = useState<HomeMonitor[]>([]);
  const [runs, setRuns] = useState<HomeRun[]>([]);
  const [health, setHealth] = useState<Record<string, { sent: number; failing: number }>>({});
  /** What other people changed in this workspace lately (a workspace in git with commits by others). */
  const [team, setTeam] = useState<TeamActivity>();
  const [asked, setAsked] = useState<OwnedComment[]>([]);
  const [allAsked, setAllAsked] = useState(false);
  const [noting, setNoting] = useState(false);
  const [certs, setCerts] = useState<Array<{ host: string; issuer?: string; validTo?: string; daysLeft?: number; lastSeen: string }>>([]);
  const [activity, setActivity] = useState<Activity>();
  // the dashboard's period, remembered
  const [days, setDays] = useState<number>(() => {
    try {
      return Number(localStorage.getItem('aps.homeDays')) || 14;
    } catch {
      return 14;
    }
  });
  // the reload on returning to Home runs from a subscription made once: read the period from a ref
  const daysRef = useRef(days);
  daysRef.current = days;
  // the dashboard, the collections' health, monitors and latest runs as one HTML page to share (names, counts and timings only)
  const workspaceName = useApp((s) => s.workspace?.name);
  const reportSpec = useMemo<OutputSpec>(
    () => ({
      id: 'workspace.report',
      what: 'workspace report',
      name: outputFileName({ name: `${(workspaceName || 'workspace').replace(/[^\w.-]+/g, '-').slice(0, 60)}-report`, ext: '' }),
      formats: [{ format: 'html', label: 'HTML page (to share)', source: { kind: 'workspace-report', days, tzOffsetMin: new Date().getTimezoneOffset() }, default: true }],
    }),
    [days, workspaceName],
  );
  const loadActivity = (n = daysRef.current) => void call<Activity>('stats.activity', { days: n, tzOffsetMin: new Date().getTimezoneOffset() }).then(setActivity, () => setActivity(undefined));
  const pickDays = (n: number) => {
    setDays(n);
    loadActivity(n);
    try {
      localStorage.setItem('aps.homeDays', String(n));
    } catch {
      /* storage unavailable */
    }
  };
  const open = useApp((s) => s.openIntent);
  const aiOn = useAiEnabled();
  // the first steps card: until every step is done (data says), or hidden by the person
  const [getStartedHidden, setGetStartedHidden] = useState(() => {
    try {
      return localStorage.getItem('aps.home.getStarted') === 'hidden';
    } catch {
      return false;
    }
  });
  // the first loop's steps, done from what the workspace holds (ws.onboarding)
  const [loop, setLoop] = useState<OnboardingStep[]>([]);
  const allDone = loop.length > 0 && loop.every((s) => s.done);
  // the examples workspace that ships with the app (the backend says so): a new window starts there, with the same first steps
  const inExamples = ws?.examples === true;
  const showGetStarted = !getStartedHidden && !allDone && loop.length > 0;
  // the guided tour of the first loop opens by itself once per workspace (lib/tour.ts), on Home, with Get started shown
  const view = useApp((s) => s.view);
  useEffect(() => {
    if (showGetStarted && view === 'home' && !useTour.getState().open && shouldAutoStart(loop)) useTour.getState().start(loop, { intro: true });
  }, [showGetStarted, view, loop, ws?.id]);
  // the examples were opened once: the invitation to open them goes away
  const [examplesSeen, setExamplesSeen] = useState(() => {
    try {
      return localStorage.getItem('aps.examplesSeen') === '1';
    } catch {
      return false;
    }
  });
  useEffect(() => {
    if (!inExamples) return;
    setExamplesSeen(true);
    try {
      localStorage.setItem('aps.examplesSeen', '1');
    } catch {
      /* storage unavailable */
    }
  }, [inExamples]);
  // from the examples to the person's own workspace
  const openOwn = async () => {
    const list = await call<Array<{ id: string; name: string; path: string }>>('ws.list');
    const own = list.find((w) => w.id !== ws?.id);
    if (!own) return void runMenuCommand('new-workspace');
    if (!(await mayDropUnsaved('workspace'))) return;
    await call('ws.open', { ref: own.path });
    await useApp.getState().refreshWorkspace();
    useApp.getState().toast(`Switched to "${own.name}"`, 'success');
  };
  const setView = useApp((s) => s.setView);

  const stale = useRef(false);
  const seen = useRef('');
  const load = () => {
    stale.current = false;
    void refreshCollections();
    void Promise.all(COLLECTION_CALL_LIBRARIES.map((kind) => sharedCall<{ items: Array<{ collectionId?: string }> }>('lib.get', { kind }).catch(() => ({ items: [] }))))
      .then((libs) => {
        const n: Record<string, number> = {};
        for (const i of libs.flatMap((l) => l.items)) if (i.collectionId) n[i.collectionId] = (n[i.collectionId] ?? 0) + 1;
        setSaved(n);
      });
    void call<{ items: HistoryItem[]; total: number }>('history.list', { limit: 8 }).then((r) => ((seen.current = historyMark(r)), setRecent(r.items)));
    void call<HomeMonitor[]>('monitor.list').then(setMonitors, () => setMonitors([]));
    void call<{ items: HomeRun[] }>('runs.list', { limit: 6 }).then((r) => setRuns(r.items), () => setRuns([]));
    void call<OnboardingStep[]>('ws.onboarding').then(setLoop, () => setLoop([]));
    // asked for by the explorer and the certificate reminder too as the window opens: one call (lib/shared-call)
    void sharedCall<typeof certs>('certificates.list').then(setCerts, () => setCerts([]));
    void sharedCall<typeof health>('stats.collectionsHealth').then(setHealth, () => setHealth({}));
    // only a workspace in git has a team's history to show
    // the comments that mention you come first
    void call<OwnedComment[]>('comments.open').then((c) => setAsked([...c.filter((x) => x.forYou), ...c.filter((x) => !x.forYou)]), () => setAsked([]));
    if (gitSnapshot().status?.repository) void call<TeamActivity>('git.teamActivity', { days: 14, limit: 5 }).then((t) => setTeam(t.commits.length ? t : undefined), () => setTeam(undefined));
    else setTeam(undefined);
    loadActivity();
  };
  // Home stays mounted: coming back to it reloads only when something it shows has changed (a save, a workspace
  // opened, a run or a monitor check finished, a request sent), not on every visit (8 calls each time)
  useEffect(() => {
    load();
    const offs = [on('data.changed', () => void (stale.current = true)), on('run.finished', () => void (stale.current = true)), on('monitor.result', () => void (stale.current = true)), 
      // a comment added or resolved while Home is shown (from an item's panel in a split, the CLI, an agent): shown now
      on('comments.changed', () => void (useApp.getState().view === 'home' ? load() : (stale.current = true))),
    ];
    const unsub = useApp.subscribe((s, p) => {
      if (s.view !== 'home' || p.view === 'home') return;
      if (stale.current) return load();
      // requests sent elsewhere change Recent and the activity: one small call tells
      void call<{ items: HistoryItem[]; total: number }>('history.list', { limit: 1, brief: true }).then(
        (r) => historyMark(r) !== seen.current && load(),
        () => undefined,
      );
    });
    return () => (offs.forEach((off) => off()), unsub());
  }, []);

  const newCollection = async () => {
    const name = await promptText('New collection', { message: 'Collection name', placeholder: 'My API', okLabel: 'Create' });
    if (!name) return;
    const id = uid('col-');
    await call('col.save', { schemaVersion: '1.0', id, name, version: 0, variables: [], items: [], updatedAt: '' });
    open('collections', { collectionId: id });
  };

  return (
    <div className="h-full overflow-auto">
      <div className="max-w-[1400px] mx-auto px-8 py-8 flex flex-col gap-6">
        <div className="relative overflow-hidden rounded-3xl border border-line bg-panel px-7 py-6 shadow-sm">
          <div aria-hidden className="pointer-events-none absolute -top-24 -right-16 h-64 w-64 rounded-full bg-[image:var(--brand-gradient)] opacity-20 blur-3xl" />
          <div aria-hidden className="pointer-events-none absolute -bottom-28 left-1/3 h-56 w-56 rounded-full bg-[var(--brand-from)] opacity-10 blur-3xl" />
          <p className="relative text-sm font-medium text-accent">{greeting()} 👋</p>
          <h1 className="relative text-hero font-semibold tracking-tight mt-1">{ws ? ws.name : 'Welcome to TestPion'}</h1>
          {ws?.description?.trim() && !inExamples ? (
            <p className="relative text-sm mt-1.5 max-w-3xl whitespace-pre-wrap" data-workspace-note-text>
              {ws.description.trim()}
            </p>
          ) : (
            <p className="relative text-sm text-muted mt-1.5 max-w-2xl">Build, test and debug REST, GraphQL, gRPC, WebSocket, MCP and AI APIs. Everything stays on this computer.</p>
          )}
          {ws && !inExamples && (
            <p className="relative mt-2 text-xs">
              <LinkButton onClick={() => setNoting(true)} title="A few lines everyone who opens this workspace sees here; with git it travels to your team" data-workspace-note-edit>
                {ws.description?.trim() ? 'Edit the note for your team' : 'Add a note for your team'}
              </LinkButton>
            </p>
          )}
          {noting && <WorkspaceNoteDialog note={ws?.description ?? ''} onClose={() => setNoting(false)} />}
          {allAsked && <OpenCommentsDialog comments={asked} onClose={() => setAllAsked(false)} />}
          {inExamples ? (
            <p className="relative text-sm mt-3 max-w-3xl">
              These examples use free public APIs. Open a collection and press <b>Send</b>, run a whole collection, or run the <b>All examples</b> and <b>Offline</b> suites in{' '}
              <LinkButton  icon={<ArrowRight size={12} />} onClick={() => setView('tests')}>
                Tests
              </LinkButton>
              . New to API testing? Start with <b>Public REST APIs (playground)</b>: logins, tokens and whole create, read, update and delete flows. GraphQL, SOAP, gRPC, WebSocket, MQTT, SSE and MCP servers each have public services to try, and {VIEW_NAME.aiQuality} has prompts that run on an offline demo model.
            </p>
          ) : examplesSeen ? null : (
            <p className="relative mt-3 text-sm">
              <LinkButton className="text-left" onClick={() => void runMenuCommand('open-examples')}>
                Explore the examples workspace: REST, GraphQL, gRPC, WebSocket, MCP and AI against public APIs →
              </LinkButton>
            </p>
          )}
          {inExamples && (
            <p className="relative text-sm mt-2">
              Your own work lives in your other workspace:{' '}
              <LinkButton icon={<ArrowRight size={12} />} onClick={() => void openOwn()} data-open-own-workspace>
                Open My Workspace
              </LinkButton>
            </p>
          )}
          {env && (
            <p className="relative mt-4 flex w-fit items-center gap-2 rounded-full border border-line bg-bg/70 px-3 py-1 text-xs text-muted">
              <span className="w-2 h-2 rounded-full" style={{ background: environmentOf(ws?.environments, env)?.color ?? 'var(--ok)' }} />
              Active environment: <span className="text-fg font-medium">{env}</span>
            </p>
          )}
        </div>

        <StartupProblem />
        {showGetStarted && (
          <GetStarted
            onHide={() => {
              setGetStartedHidden(true);
              try {
                localStorage.setItem('aps.home.getStarted', 'hidden');
              } catch {
                /* storage unavailable */
              }
            }}
            steps={loop.map((s) => ({ id: s.id, ...loopStep(s.id, inExamples), done: s.done, onClick: () => runStep(s) }))}
            onTour={() => useTour.getState().start(loop)}
          />
        )}
        <Walkthroughs inExamples={inExamples} />
        <GuidedTour progress={loop} />
        <div className="grid grid-cols-2 lg:grid-cols-5 gap-3.5">
          <Action icon={<Network size={16} />} hue="blue" title="New HTTP request" text="Send a request, paste cURL or fetch from the browser, write tp.* scripts (scripts written for Postman run unchanged)." onClick={() => open('rest', { newTab: true })} />
          <Action icon={<GitBranch size={16} />} hue="pink" title="New GraphQL query" text="Explore a schema with autocomplete and run queries." onClick={() => open('graphql', { reset: true })} />
          <Action icon={<Upload size={16} />} hue="teal" title="Import" text="Postman, Insomnia, Bruno or Hoppscotch collections, OpenAPI, HAR or cURL." onClick={() => open('collections', { import: true })} />
          <Action icon={<Upload size={16} />} hue="violet" title="Migrate from…" text="Coming from Postman, Insomnia, Bruno, Hoppscotch, Thunder Client, Yaak, HTTPie or Apidog? How to export, then a preview of what comes over and what does not." onClick={() => openImport({ migrate: true, tool: 'postman' })} />
          <Action icon={<FolderPlus size={16} />} hue="orange" title="New collection" text="Group requests, share auth and scripts, run and mock them." onClick={() => void newCollection()} />
          <Action icon={<Bug size={16} />} hue="red" title="Debug HTTP traffic" text="See what a browser or an app sends: capture through a proxy, inspect, change with rules, replay." onClick={() => setView('debugger')} />
          <Action icon={<Gauge size={16} />} hue="amber" title="Load test an API" text="Virtual users, ramp-up, latency percentiles and errors, live." onClick={() => setView('load')} />
          <Action icon={<Plug size={16} />} hue="green" title="Test an MCP server" text="Connect over stdio or HTTP and call tools with generated forms." onClick={() => setView('mcp')} />
          <Action icon={<Sparkles size={16} />} hue="violet" title="Try an AI prompt" text="Compare models, check structured output, track tokens and cost." onClick={() => open('ai', { reset: true })} />
          <Action icon={<FlaskConical size={16} />} hue="teal" title="Check an AI answer" text="Run many test cases through a prompt or chatbot and see which answers are good." onClick={() => setView('evaluations')} />
          {aiOn && <Action icon={<Bot size={16} />} hue="indigo" title="Ask the assistant" text="Explain an error, draft tests or ask how to do something." onClick={() => askAssistant()} />}
          <Action icon={<BookOpen size={16} />} hue="slate" title="Read the docs" text="Guides for requests, scripts, the runner, mocks and the CLI." onClick={() => openDocs()} />
        </div>

        <AttentionCard />

        {activity && (
          <section aria-label="Activity" className="rounded-2xl border border-line bg-bg shadow-sm p-4 flex flex-col gap-3" data-output="workspace.report">
            <header className="flex items-center gap-2 text-sm font-semibold">
              <span className="grid place-items-center h-7 w-7 rounded-lg bg-panel2 text-muted">
                <ActivityIcon size={15} />
              </span>
              Activity
              <OutputActions spec={reportSpec}>
                <span className="text-xs font-normal text-muted" data-share-report-label>
                  Share report
                </span>
              </OutputActions>
              <Segmented label="Period" value={days} onChange={pickDays} options={[7, 14, 30].map((n) => ({ value: n, label: `${n} days` }))} />
            </header>
            <ActivityCharts activity={activity} />
          </section>
        )}

        {team && (
          <Card title="Your team's changes" icon={<GitBranch size={15} />} action={<LinkButton className="text-xs" icon={<ArrowRight size={12} />} onClick={() => setView('git')}>Git</LinkButton>}>
            <div data-home-team>
              {team.commits.map((c) => (
                <button key={c.hash} className="w-full flex flex-col gap-0.5 px-2 py-1.5 rounded-md text-sm text-left hover:bg-hover" onClick={() => setView('git')} data-home-team-commit={c.short}>
                  <span className="flex items-center gap-2">
                    <span className="font-medium shrink-0">{c.author}</span>
                    {c.owners?.length > 0 && <Badge title="The teams whose files this commit changed (CODEOWNERS)">{c.owners.join(' ')}</Badge>}
                    <span className="truncate flex-1 text-muted">{c.subject}</span>
                    <span className="text-xs text-muted shrink-0">{timeAgo(c.date)}</span>
                  </span>
                  {c.changes.length > 0 && (
                    <span className="text-xs text-muted truncate">
                      {c.changes.slice(0, 3).map((x) => `${x.title}${x.details.length ? `: ${x.details.slice(0, 2).join(', ')}` : ''}`).join(' · ')}
                      {c.changes.length + c.more > 3 ? ` · and ${c.changes.length + c.more - 3} more` : ''}
                    </span>
                  )}
                </button>
              ))}
            </div>
          </Card>
        )}

        {asked.length > 0 && (
          <Card
            title="Your team is asking"
            icon={<MessageSquare size={15} />}
            // the first few here (For you first); every open comment, with For you and team chips, in the full list
            action={
              asked.length > ASKED_SHOWN ? (
                <LinkButton className="text-xs" onClick={() => setAllAsked(true)} data-home-comments-all>
                  All {asked.length}
                </LinkButton>
              ) : undefined
            }
          >
            <div data-home-comments={Math.min(asked.length, ASKED_SHOWN)}>
              {asked.slice(0, ASKED_SHOWN).map((c) => (
                <OpenCommentRow key={c.id} c={c} />
              ))}
            </div>
          </Card>
        )}

        <div className="grid lg:grid-cols-3 gap-4">
          {/* WF-10: the items opened lately in this workspace (any kind), newest first; requests sent show until there are some */}
          <Card title="Pick up where you left off" icon={<History size={15} />} action={<LinkButton className="text-xs" onClick={() => setView('history')}>All history</LinkButton>}>
            {picked.length ? (
              picked.slice(0, 8).map((r) => (
                <button
                  key={itemRefKey(r.ref)}
                  data-recent-item={r.ref.kind}
                  className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md text-sm text-left hover:bg-hover"
                  title={`Open ${r.label}`}
                  onClick={() => void openRef(r.ref)}
                >
                  <span className="text-muted shrink-0">{refIcon(r.ref, 13)}</span>
                  <span className="truncate flex-1">{r.label}</span>
                  <span className="text-xs text-muted shrink-0">{ITEM_KIND_LABEL[r.ref.kind]}</span>
                  <span className="text-xs text-muted shrink-0 w-16 text-right">{timeAgo(r.at)}</span>
                </button>
              ))
            ) : recent.length ? (
              recent.map((h) => (
                <button
                  key={h.id}
                  className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md text-sm text-left hover:bg-hover"
                  onClick={() => (h.kind === 'http' && h.request ? open('rest', { request: h.request as HttpRequestSpec, name: h.name }) : open('history', { historyId: h.id }))}
                >
                  <TreeBadge label={h.method ?? h.kind} className={h.method && `method-${h.method}`} />
                  <span className="truncate flex-1">{h.url ?? h.name}</span>
                  {h.status !== undefined && <Badge tone={statusTone(h.status)}>{h.status}</Badge>}
                  <span className="text-xs text-muted shrink-0 w-16 text-right">{timeAgo(h.timestamp)}</span>
                </button>
              ))
            ) : (
              <Empty
                title="Nothing sent yet"
                actions={[
                  { label: 'New request', icon: <Plus size={13} />, onClick: () => open('rest', { newTab: true }) },
                  { label: 'Import', icon: <Upload size={13} />, onClick: () => open('collections', { import: true }) },
                ]}
              >
                Requests you send appear here.
              </Empty>
            )}
          </Card>
          <Card title="Collections" icon={<FolderTree size={15} />} action={<LinkButton className="text-xs" onClick={() => void newCollection()}>New</LinkButton>}>
            {cols.length ? (
              cols.map((c) => (
                <div key={c.id} className="flex items-center gap-2 px-2 py-1.5 rounded-md text-sm hover:bg-hover group">
                  <button className="flex-1 flex items-center gap-2 text-left min-w-0" onClick={() => open('collections', { collectionId: c.id })}>
                    <FolderTree size={13} className="text-muted shrink-0" />
                    <span className="truncate">{c.name}</span>
                    <span className="text-xs text-muted ml-2">{plural((requestCounts.get(c.id) ?? 0) + (saved[c.id] ?? 0), 'request')}</span>
                  </button>
                  {health[c.id]?.failing ? (
                    <Badge tone="bad" title={`${health[c.id]!.failing} of ${health[c.id]!.sent} sent requests: the latest response failed`}>
                      {health[c.id]!.failing} failing
                    </Badge>
                  ) : health[c.id]?.sent ? (
                    <StatusDot tone="ok" label={`${health[c.id]!.sent} sent requests, all passing`} />
                  ) : null}
                  <button className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100 text-muted hover:text-accent" title="Run collection" aria-label={`Run ${c.name}`} onClick={() => open('collections', { collectionId: c.id, run: true })}>
                    <Play size={13} />
                  </button>
                </div>
              ))
            ) : (
              <Empty title="No collections yet" actions={[newCollectionAction(), importAction()]}>
                A collection groups requests that share a base URL, auth and scripts; import one from Postman, OpenAPI, Insomnia or Bruno.
              </Empty>
            )}
          </Card>
          <Card title="Environments" icon={<KeyRound size={15} />} action={<LinkButton className="text-xs" icon={<ArrowRight size={12} />} onClick={() => setView('environments')}>Manage</LinkButton>}>
            {ws?.environments.length ? (
              ws.environments.map((e) => (
                <button
                  key={e.id}
                  className={cx('w-full flex items-center gap-2 px-2 py-1.5 rounded-md text-sm text-left hover:bg-hover', e.problem && 'text-bad cursor-not-allowed')}
                  disabled={!!e.problem}
                  onClick={() => useApp.getState().setEnvironment(environmentRef(ws.environments, e))}
                  title={e.problem ? `This environment's file cannot be read: ${e.problem}` : 'Make this the active environment'}
                >
                  <span className="w-2 h-2 rounded-full shrink-0" style={{ background: envColor(e) }} />
                  <span className="truncate flex-1">{e.name}</span>
                  {e.isProduction && <Badge tone="bad">prod</Badge>}
                  {isActiveEnvironment(ws?.environments, e, env) && <Badge tone="accent">active</Badge>}
                </button>
              ))
            ) : (
              <Empty title="No environments" actions={[newEnvironmentAction()]}>
                Environments hold variables like baseUrl and tokens.
              </Empty>
            )}
          </Card>
        </div>

        {(monitors.length > 0 || runs.length > 0) && (
          <div className="grid lg:grid-cols-2 gap-4">
            {monitors.length > 0 && (
              <Card title="Monitors" icon={<AlarmClock size={15} />} action={<LinkButton className="text-xs" icon={<ArrowRight size={12} />} onClick={() => setView('monitors')}>All monitors</LinkButton>}>
                {monitors.slice(0, 6).map((m) => {
                  const r = m.lastResult;
                  return (
                    <button key={m.id} className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md text-sm text-left hover:bg-hover" onClick={() => setView('monitors')}>
                      <StatusDot tone={!r ? 'muted' : r.status === 'passed' ? 'ok' : 'bad'} />
                      <span className="truncate flex-1">{m.name}</span>
                      {m.enabled && <RecentRuns statuses={m.recent ?? []} className="hidden sm:inline-flex" />}
                      {!m.enabled ? <Badge>paused</Badge> : r ? <Badge tone={r.status === 'passed' ? 'ok' : 'bad'}>{r.status === 'passed' ? `${r.passed}/${r.total}` : r.status === 'failed' ? (r.failed + r.errors ? `${r.failed + r.errors} failed` : r.reason?.startsWith('p95') ? 'too slow' : 'attention') : 'error'}</Badge> : <span className="text-xs text-muted">not run yet</span>}
                      <span className="text-xs text-muted shrink-0 w-16 text-right">{r ? timeAgo(r.startedAt) : ''}</span>
                    </button>
                  );
                })}
              </Card>
            )}
            {runs.length > 0 && (
              <Card title="Recent test runs" icon={<ShieldCheck size={15} />} action={<LinkButton className="text-xs" icon={<ArrowRight size={12} />} onClick={() => setView('tests')}>Tests</LinkButton>}>
                {runs.map((r) => {
                  const bad = r.failed + r.errors;
                  return (
                    <button key={r.id} className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md text-sm text-left hover:bg-hover" onClick={() => open('tests', { runId: r.id })}>
                      <StatusDot tone={bad ? 'bad' : 'ok'} />
                      <span className="truncate flex-1">{r.name}</span>
                      <Badge tone={bad ? 'bad' : 'ok'}>{bad ? `${bad} failed` : `${r.passed}/${r.total} passed`}</Badge>
                      <span className="text-xs text-muted shrink-0 w-16 text-right">{timeAgo(r.startedAt)}</span>
                    </button>
                  );
                })}
              </Card>
            )}
          </div>
        )}


        {certs.length > 0 && (
          // HTTPS hosts called from here (app, runs, monitors, agents): the certificates that expire first
          <Card title="Certificates" icon={<LockKeyhole size={15} />} action={<span className="text-xs text-muted">{plural(certs.length, 'host')}</span>}>
            {certs.slice(0, 6).map((c) => (
              <div key={c.host} className="flex items-center gap-2 px-2 py-1.5 text-sm" title={`${c.host}: valid until ${c.validTo ? new Date(c.validTo).toLocaleDateString() : '?'}${c.issuer ? `, issued by ${c.issuer}` : ''} · last seen ${timeAgo(c.lastSeen)}`}>
                <StatusDot tone={certTone(c.daysLeft) ?? 'muted'} />
                <span className="truncate mono text-xs flex-1">{c.host}</span>
                <span className="text-xs text-muted truncate max-w-[40%] hidden sm:inline">{c.issuer}</span>
                <Badge tone={certTone(c.daysLeft) ?? 'default'}>{c.daysLeft === undefined ? '?' : c.daysLeft < 0 ? 'expired' : `${c.daysLeft} days`}</Badge>
                <button
                  className="text-xs text-accent hover:underline shrink-0"
                  title={`Connect to ${c.host} now and read its certificate (trust, days left)`}
                  onClick={() =>
                    void call<{ daysLeft?: number; trusted: boolean; trustError?: string }>('certificates.check', { host: c.host }).then(
                      (r) => {
                        useApp.getState().toast(`${c.host}: ${r.daysLeft ?? '?'} days left${r.trusted ? '' : `, not trusted (${r.trustError})`}`, r.trusted && (r.daysLeft ?? 0) >= 14 ? 'success' : 'error');
                        void call<typeof certs>('certificates.list').then(setCerts, () => undefined);
                      },
                      (e) => toastError(e, c.host),
                    )
                  }
                >
                  Check now
                </button>
              </div>
            ))}
            {certs.length > 6 && <div className="px-2 pt-1 text-xs text-muted">and {certs.length - 6} more: testpion certificates</div>}
          </Card>
        )}

        <div className="text-xs text-muted flex flex-wrap gap-x-5 gap-y-1">
          <span>
            <Kbd>{modKey}+K</Kbd> commands
          </span>
          <span>
            <Kbd>{modKey}+Shift+F</Kbd> search
          </span>
          <span>
            <Kbd>{modKey}+Enter</Kbd> send
          </span>
          <span>
            <Kbd>{modKey}+S</Kbd> save
          </span>
          <span>
            <Kbd>{modKey}+Alt+C</Kbd> console
          </span>
        </div>
      </div>
    </div>
  );
}
