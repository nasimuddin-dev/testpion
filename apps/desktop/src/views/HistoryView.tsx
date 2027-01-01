import { plural } from '../lib/format';
import { latestOnly } from '../lib/latest';
import { pagedList, withPage } from '../lib/paged';
import { trafficKindLabel, trafficKindOptions } from '../lib/traffic-kinds';
import { CompareView, type Compared } from '../components/ResponseHistory';
import { Database, History, RotateCcw, Trash2 } from 'lucide-react';
import { PickedBar } from '../components/PickedBar';
import { CreateFlowDialog } from '../components/debugger/CreateFlowDialog';
import { pickRequest, type Picked } from '../lib/picked-requests';
import { LABEL } from '../lib/vocabulary';
import { memo, useCallback, useEffect, useMemo, useState, useRef } from 'react';
import { asError, call } from '../api';
import { useApp } from '../store';
import { confirmDelete } from '../lib/undo-delete';
import { useFilteredLoad, useIntent } from '../hooks';
import { openRef } from '../lib/open-ref';
import { formatBytes, formatMs, groupByDay } from '../lib/format';
import { DurationBar } from '../components/charts';
import { OutputActions } from '../components/output/OutputFrame';
import type { OutputSpec } from '../components/output/output-core';
import { JsonTree } from '../components/JsonView';
import { Badge, Bar, Busy, Button, Checkbox, cx, Empty, FilterInput, IconButton, SECTION_LABEL, Select, Split, statusTone, VirtualList } from '../components/ui';
import { NodeMenu, TreeBadge, treeKeys } from '../components/TreeParts';
import { TreeRowShell } from '../components/TreeRowShell';
import type { NodeMenuCtx } from '../lib/node-menu';
import { historyMenu } from '../lib/history-menu';
import { outputFileName, type ItemRef } from '@testpion/shared';
import { AskSearchButton } from '../components/ai/AskSearchButton';
import { ASK_SCOPE } from '../components/ai/ask-search';
import { RagCaptureDialog } from '../components/rag/RagCaptureDialog';

interface Entry {
  id: string;
  timestamp: string;
  kind: string;
  name: string;
  method?: string;
  url?: string;
  status?: number | string;
  durationMs?: number;
  size?: number;
  request?: unknown;
  traceId?: string;
  responseMeta?: unknown;
  /** Sent from a saved request. */
  collectionId?: string;
  requestId?: string;
  /** A Debugger capture session (kind `capture`): what it covered and what it became (`ref` opens that). */
  capture?: { result: 'collection' | 'flow' | 'session'; ref: ItemRef; exchanges: number; sources: string[]; hosts: string[]; from?: string; to?: string; items?: number };
}

/** The kinds History filters by; `capture` is a Debugger capture session saved as a collection, a flow or a HAR session. */

const MIX = [
  { key: 'ok', label: '2xx / OK', color: 'var(--ok)' },
  { key: '3xx', label: '3xx', color: 'var(--accent)' },
  { key: '4xx', label: '4xx', color: 'var(--warn)' },
  { key: '5xx', label: '5xx', color: 'var(--bad)' },
  { key: 'error', label: 'Errors', color: 'color-mix(in oklab, var(--bad) 55%, transparent)' },
] as const;

/** A response's outcome bucket: 2xx (and OK results), 3xx, 4xx, 5xx, or an error (transport, gRPC, tool). */
function bucket(status: Entry['status']): (typeof MIX)[number]['key'] {
  if (typeof status === 'number') return status < 300 ? 'ok' : status < 400 ? '3xx' : status < 500 ? '4xx' : '5xx';
  // as the history's own Failed filter counts them (historyOk in core)
  return status === undefined || status === '' || /^(ok|passed|success|connected|closed|saved)$/i.test(status) ? 'ok' : 'error';
}

/** The outcomes of the entries shown, as one bar with a count per kind (hover a part for its share); counted once per change of the list. */
const StatusMix = memo(function StatusMix({ items }: { items: Entry[] }) {
  if (items.length < 2) return null;
  const counts = Object.fromEntries(MIX.map((m) => [m.key, 0])) as Record<(typeof MIX)[number]['key'], number>;
  for (const e of items) counts[bucket(e.status)]++;
  const shown = MIX.filter((m) => counts[m.key] > 0);
  return (
    <div className="px-3 pb-2" aria-label={`Outcomes of the ${plural(items.length, 'entry', 'entries')} shown: ${shown.map((m) => `${counts[m.key]} ${m.label}`).join(', ')}`} role="img">
      <div className="flex h-2 rounded overflow-hidden gap-0.5">
        {shown.map((m) => (
          <span key={m.key} style={{ flex: counts[m.key], background: m.color }} title={`${m.label}: ${counts[m.key]} (${Math.round((counts[m.key] / items.length) * 100)}%)`} />
        ))}
      </div>
      <div className="flex flex-wrap gap-x-3 gap-y-0.5 mt-1 text-2xs text-muted">
        {shown.map((m) => (
          <span key={m.key} className="inline-flex items-center gap-1">
            <span className="w-2 h-2 rounded-sm" style={{ background: m.color }} />
            {m.label} <b className="text-fg font-medium tabular-nums">{counts[m.key]}</b>
          </span>
        ))}
        <span className="ml-auto">of the {items.length} loaded</span>
      </div>
    </div>
  );
});

/** The timing phases kept with a response (timingSummary in core). */
interface Timing {
  dnsMs?: number;
  tcpMs?: number;
  tlsMs?: number;
  ttfbMs?: number;
  downloadMs?: number;
  totalMs: number;
  reusedConnection?: boolean;
  tlsProtocol?: string;
}

const PHASES: Array<[keyof Timing, string, string]> = [
  ['dnsMs', 'DNS', 'color-mix(in oklab, var(--accent) 35%, transparent)'],
  ['tcpMs', 'TCP', 'color-mix(in oklab, var(--accent) 50%, transparent)'],
  ['tlsMs', 'TLS', 'color-mix(in oklab, var(--accent) 65%, transparent)'],
  ['ttfbMs', 'Server', 'var(--accent)'],
  ['downloadMs', 'Download', 'color-mix(in oklab, var(--ok) 70%, transparent)'],
];

/** Where an entry's time went, as one bar (connection set-up lighter), with each phase's time. */
function TimingStrip({ timing }: { timing?: Timing }) {
  if (!timing || timing.ttfbMs === undefined) return null;
  const parts = PHASES.filter(([k]) => typeof timing[k] === 'number' && (timing[k] as number) > 0);
  const sum = parts.reduce((n, [k]) => n + (timing[k] as number), 0) || 1;
  return (
    <div className="px-3 py-2 border-b border-line" role="img" aria-label={`Timing: ${parts.map(([k, l]) => `${l} ${formatMs(timing[k] as number)}`).join(', ')}`}>
      <div className="flex h-2 rounded overflow-hidden gap-0.5">
        {parts.map(([k, l, c]) => (
          <span key={k} style={{ flex: timing[k] as number, background: c }} title={`${l}: ${formatMs(timing[k] as number)} (${Math.round(((timing[k] as number) / sum) * 100)}%)`} />
        ))}
      </div>
      <div className="flex flex-wrap gap-x-3 gap-y-0.5 mt-1 text-2xs text-muted">
        {parts.map(([k, l, c]) => (
          <span key={k} className="inline-flex items-center gap-1">
            <span className="w-2 h-2 rounded-sm" style={{ background: c }} />
            {l} <b className="text-fg font-medium tabular-nums">{formatMs(timing[k] as number)}</b>
          </span>
        ))}
        <span className="ml-auto">{timing.reusedConnection ? 'reused connection' : 'new connection'}{timing.tlsProtocol ? ` · ${timing.tlsProtocol}` : ''}</span>
      </div>
    </div>
  );
}

/** How many entries a History download holds (the newest first, as filtered). */
const DOWNLOAD_LIMIT = 1000;

export function HistoryView() {
  const [items, setItems] = useState<Entry[]>([]);
  const [total, setTotal] = useState(0);
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState('');
  const [failedOnly, setFailedOnly] = useState(false);
  const [sel, setSel] = useState<Entry>();
  /** Create dataset from captured calls: the HTTP entries listed. */
  const [dataset, setDataset] = useState<string[]>();
  /** Entries picked together (Ctrl/⌘+click, Shift+click), as in the trees: two are compared, any number becomes a flow or a monitor. */
  const [picked, setPicked] = useState<Picked>();
  /** What was picked, by id: an entry stays picked when the search then lists others. */
  const pickedEntries = useRef(new Map<string, Entry>()).current;
  const [flowOf, setFlowOf] = useState<{ ids: string[]; monitor?: boolean }>();
  // exactly two picked: their responses compared (older first)
  const [pair, setPair] = useState<{ before: Entry; after: Entry; result?: Compared; error?: string }>();
  const latestCompare = useRef(latestOnly()).current;
  const showPicked = (next: Picked | undefined) => {
    setPicked(next);
    const two = next?.ids.length === 2 ? next.ids.map((id) => pickedEntries.get(id)) : [];
    if (!two[0] || !two[1]) return setPair(undefined);
    const [before, after] = two[0].timestamp <= two[1].timestamp ? [two[0], two[1]] : [two[1], two[0]];
    setPair({ before, after });
    // only the pair picked last is shown (an earlier comparison may answer later)
    void latestCompare(call<Compared>('history.compare', { before: before.id, after: after.id })).then(
      (result) => setPair({ before, after, result }),
      (err) => setPair({ before, after, error: asError(err).message }),
    );
  };
  const pickWith = (e: Entry, how: 'toggle' | 'range') => {
    const order = items.map((x) => x.id);
    for (const x of items) pickedEntries.set(x.id, x);
    // the entry on show is the first of them: click one, Ctrl+click another
    const from = picked ?? (sel && sel.id !== e.id ? pickRequest(undefined, 'history', sel.id, 'toggle', order) : undefined);
    if (sel) pickedEntries.set(sel.id, sel);
    showPicked(pickRequest(from, 'history', e.id, how, order));
  };
  const pick = (e: Entry, ev: React.MouseEvent) => {
    if (ev.ctrlKey || ev.metaKey) return pickWith(e, 'toggle');
    if (ev.shiftKey) return pickWith(e, 'range');
    showPicked(undefined);
    setSel(e);
  };
  const isPicked = (e: Entry) => !!picked?.ids.includes(e.id);
  // only a request can be a step of a flow
  const steps = (picked?.ids ?? []).filter((id) => ['http', 'graphql'].includes(pickedEntries.get(id)?.kind ?? ''));
  const noSteps = steps.length ? undefined : 'None of the picked entries is an HTTP or GraphQL request';
  const pages = useRef(pagedList<Entry>()).current;
  const load = useCallback(
    async (reset = true) => {
      const r = await pages.page(reset, (offset) => call<{ items: Entry[]; total: number }>('history.list', { query: query || undefined, kind: kind || undefined, failed: failedOnly || undefined, limit: 200, offset }));
      if (!r) return;
      setItems((x) => (reset ? r.items : withPage(x, r.items)));
      setTotal(r.total);
    },
    [query, kind, failedOnly, pages],
  );
  useFilteredLoad(() => void load(true), query, [kind, failedOnly]);
  useEffect(() => {
    const onVis = () => useApp.getState().view === 'history' && void load(true);
    return useApp.subscribe((s, p) => s.view !== p.view && onVis());
  }, [load]);
  useIntent('history', async (p) => {
    if (p?.historyId) setSel(await call('history.get', { id: p.historyId }));
  });
  const rows = useMemo(() => groupByDay(items, (e) => e.timestamp), [items]);
  // the entries as filtered here, built by the backend from the whole History (not the page on screen)
  const spec = useMemo<OutputSpec>(() => {
    const source = { kind: 'history' as const, query: query || undefined, historyKind: kind || undefined, failed: failedOnly || undefined, limit: DOWNLOAD_LIMIT };
    return {
      id: 'history',
      what: 'history',
      name: outputFileName({ name: 'testpion-history', ext: '' }),
      formats: [
        { format: 'har', label: 'HAR (HTTP and GraphQL, secrets masked)', source, default: true },
        { format: 'csv', label: 'List (CSV)', source },
        { format: 'json', label: 'List (JSON)', source },
      ],
      empty: total ? undefined : 'No history yet',
    };
  }, [query, kind, failedOnly, total]);
  // the slowest loaded entry sets the scale of the duration bars
  const maxMs = useMemo(() => Math.max(1, ...items.map((e) => e.durationMs ?? 0)), [items]);
  // in the editor of its kind, with what was sent (the whole entry is read: the list holds previews)
  const reopen = (e: Entry) => void openRef({ kind: 'history', historyId: e.id }, { edit: true });
  /** An entry's menu (lib/history-menu.ts, one with the History pane's); the details header shows it without Open, which is the details themselves. */
  const entryMenu = (e: Entry, o: { details?: boolean } = {}): NodeMenuCtx =>
    historyMenu(e, {
      ...(o.details ? {} : { open: () => reopen(e) }),
      onDeleted: async () => {
        if (sel?.id === e.id) setSel(undefined);
        if (picked && isPicked(e)) {
          const ids = picked.ids.filter((id) => id !== e.id);
          showPicked(ids.length ? { ...picked, ids } : undefined);
        }
        await load(true);
      },
    });
  return (
    <>
    <Split id="history" initial={45}>
      <div
        className="h-full flex flex-col"
        onKeyDown={(e) => {
          if (e.key === 'Escape' && picked && (e.target as HTMLElement).closest('[data-tree-row]')) return void (e.stopPropagation(), showPicked(undefined));
          treeKeys(e);
        }}
        data-output="history"
      >
        <div className="flex flex-wrap gap-2 p-2 border-b border-line shrink-0">
          <FilterInput className="flex-1 min-w-40" placeholder="Search history (name, URL, method, status)" label="Search history" value={query} onChange={setQuery} />
          <Select value={kind} onChange={(e) => setKind(e.target.value)} aria-label="Kind">
            <option value="">All kinds</option>
            {trafficKindOptions(['http', 'graphql', 'grpc', 'mcp', 'llm', 'capture']).map((k) => (
              <option key={k.id} value={k.id}>
                {k.label}
              </option>
            ))}
          </Select>
          <Checkbox className="text-xs text-muted whitespace-nowrap" title="Only responses that failed: 4xx/5xx, transport errors, non-OK gRPC codes, MCP tool errors" checked={failedOnly} onChange={setFailedOnly} label="Failed" />
          <AskSearchButton scope={ASK_SCOPE.history} />
          <Button
            variant="ghost"
            icon={<Trash2 size={13} />}
            onClick={() =>
              void confirmDelete({
                what: 'the request history of this workspace',
                title: 'Clear history',
                message: 'Clear the request history of this workspace?',
                detail: 'Saved requests, collections and run reports are not affected.',
                confirmLabel: 'Clear history',
                done: 'History cleared',
                run: async () => {
                  await call('history.clear');
                  setSel(undefined);
                  showPicked(undefined);
                  await load(true);
                },
              })
            }
          >
            Clear
          </Button>
        </div>
        {/* the count and the download share a row: the filter bar above has no room for the control in a narrow list */}
        <div className="flex items-center gap-2 px-3 min-h-8 min-w-0">
          <span className="text-xs text-muted truncate min-w-0">{plural(total, 'entry', 'entries')} · grouped by day · double-click to open · Ctrl+click picks several</span>
          {/* icon only (like Ask…): a text button here pushed the download control out of the row */}
          <IconButton
            label="RAG dataset… Make a RAG dataset of the HTTP calls listed: question, answer and retrieved contexts, with personal data masked"
            className="shrink-0"
            disabled={!items.some((e) => e.kind === 'http')} reason="No HTTP calls are listed"
            onClick={() => setDataset(items.filter((e) => e.kind === 'http').map((e) => e.id))}
            data-history-rag-dataset
          >
            <Database />
          </IconButton>
          <OutputActions spec={spec} />
        </div>
        <StatusMix items={items} />
        {picked && (
          <div className="px-2">
            <PickedBar
              count={picked.ids.length}
              noun="entry"
              nouns="entries"
              onClear={() => showPicked(undefined)}
              actions={[
                { label: 'Create flow…', title: 'A test of these requests in the order they were sent, with the values one answer gives to a later request passed along', disabled: !!noSteps, reason: noSteps, onClick: () => setFlowOf({ ids: picked.ids }) },
                { label: LABEL.monitor, title: 'Make a test of these requests and run it on a schedule', disabled: !!noSteps, reason: noSteps, onClick: () => setFlowOf({ ids: picked.ids, monitor: true }) },
              ]}
            />
          </div>
        )}
        {items.length ? (
          <VirtualList
            className="flex-1"
            items={rows}
            rowHeight={44}
            role="tree"
            label="History"
            onEndReached={items.length < total ? () => void load(false) : undefined}
            render={(row) => {
              if ('header' in row)
                return (
                  <div className={cx(SECTION_LABEL, 'h-full flex items-end px-3 pb-1.5 border-b border-line bg-panel/60')} role="heading" aria-level={3}>
                    {row.header}
                  </div>
                );
              const e = row.item;
              // the one row (TreeRowShell): click selects, double-click or Enter opens, Ctrl/⌘+click and Shift+click pick, keys and ⋯ open its menu
              return (
                <TreeRowShell
                  kind="history"
                  nodeId={`history:${e.id}`}
                  label={e.name}
                  tall
                  active={sel?.id === e.id && !picked}
                  onClick={(ev) => pick(e, ev)}
                  onOpen={() => reopen(e)}
                  ctx={() => entryMenu(e)}
                  // the keyboard picks too, as in the trees
                  onKeyDown={(ev) => {
                    if (ev.key !== ' ' || !(ev.ctrlKey || ev.metaKey || ev.shiftKey)) return;
                    ev.preventDefault();
                    pickWith(e, ev.shiftKey ? 'range' : 'toggle');
                  }}
                  // dragged onto a flow canvas: this entry, with the others picked
                  drag={(picked && isPicked(e) ? picked.ids : [e.id]).map((historyId) => ({ kind: 'history' as const, historyId }))}
                  attrs={isPicked(e) ? { 'data-picked': '' } : undefined}
                  className={cx('h-full pl-3 border-b border-line/60', isPicked(e) && 'bg-accent-soft ring-1 ring-inset ring-accent/40')}
                >
                  <span className="flex-1 min-w-0">
                    <span className="flex items-center gap-2 text-sm">
                      {e.method && <TreeBadge label={e.method} className={`method-${e.method}`} />}
                      {!e.method && <Badge>{trafficKindLabel(e.kind)}</Badge>}
                      <span className="truncate" data-history-capture={e.capture ? e.capture.result : undefined}>
                        {e.capture ? e.name : (e.url ?? e.name)}
                      </span>
                      {e.status !== undefined && (
                        <span className="ml-auto">
                          <Badge tone={statusTone(e.status)}>{e.status}</Badge>
                        </span>
                      )}
                    </span>
                    <span className="text-xs text-muted flex gap-2">
                      <span>{new Date(e.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                      {e.durationMs !== undefined && (
                        <span className="inline-flex items-center gap-1.5">
                          <DurationBar ms={e.durationMs} max={maxMs} bad={statusTone(e.status) === 'bad'} />
                          {formatMs(e.durationMs)}
                        </span>
                      )}
                      {e.size !== undefined && <span>{formatBytes(e.size)}</span>}
                      {e.capture && (
                        <span className="truncate">
                          {e.capture.sources.includes('reverse') ? (e.capture.sources.length > 1 ? 'proxy + reverse proxy' : 'reverse proxy') : 'proxy'} · {e.capture.hosts.join(', ') || 'no host'}
                        </span>
                      )}
                    </span>
                  </span>
                </TreeRowShell>
              );
            }}
          />
        ) : query.trim() || kind || failedOnly ? (
          <Empty
            icon={<History size={24} />}
            title="No entries match"
            actions={[{ label: 'Clear filter', onClick: () => (setQuery(''), setKind(''), setFailedOnly(false)) }]}
          >
            {failedOnly ? 'No failed request matches what is typed and chosen above.' : 'No entry matches what is typed and chosen above.'}
          </Empty>
        ) : (
          <Empty
            icon={<History size={24} />}
            title="No history yet"
            actions={[{ label: 'Send a request', onClick: () => useApp.getState().openIntent('rest', { newTab: true }) }]}
          >
            Every request you send is kept here with its response: open it again, compare two, or save it to a collection.
          </Empty>
        )}
      </div>
      <div className="h-full flex flex-col">
        {pair ? (
          <>
            <Bar className="text-sm">
              <span className="font-medium truncate">Comparing two responses</span>
              <span className="text-xs text-muted truncate">
                {new Date(pair.before.timestamp).toLocaleTimeString()} → {new Date(pair.after.timestamp).toLocaleTimeString()}
              </span>
              <Button size="sm" variant="ghost" className="ml-auto" onClick={() => showPicked(undefined)}>
                Close
              </Button>
            </Bar>
            <div className="flex-1 min-h-0 overflow-auto">
              {pair.error ? <p className="p-3 text-sm text-bad">{pair.error}</p> : pair.result ? <CompareView c={pair.result} labels={[`${pair.before.name} · ${new Date(pair.before.timestamp).toLocaleString()}`, `${pair.after.name} · ${new Date(pair.after.timestamp).toLocaleString()}`]} /> : <Busy>Comparing the two responses…</Busy>}
            </div>
          </>
        ) : sel ? (
          <>
            <Bar>
              <span className="font-medium truncate">{sel.name}</span>
              <div className="ml-auto flex gap-2">
                <Button size="sm" variant="primary" icon={<RotateCcw size={12} />} onClick={() => reopen(sel)}>
                  Open
                </Button>
                <NodeMenu kind="history" label={sel.name} ctx={() => entryMenu(sel, { details: true })} header />
              </div>
            </Bar>
            <TimingStrip timing={(sel.responseMeta as { timing?: Timing } | undefined)?.timing} />
            <div className="flex-1 min-h-0">
              <JsonTree data={sel.capture ? { timestamp: sel.timestamp, kind: sel.kind, status: sel.status, capture: sel.capture } : { timestamp: sel.timestamp, kind: sel.kind, status: sel.status, durationMs: sel.durationMs, request: sel.request }} />
            </div>
            <p className="text-xs text-muted p-2 border-t border-line">History stores redacted request metadata; response bodies are kept on disk under payloads/.</p>
          </>
        ) : (
          <Empty icon={<History size={24} />} title="Select an entry">
            See its request and response here. Double-click to open it in a tab. Ctrl+click a second one to compare the two, or more to make a flow or a monitor of them.
          </Empty>
        )}
      </div>
    </Split>
      {flowOf && <CreateFlowDialog history={flowOf.ids} monitor={flowOf.monitor} onClose={() => setFlowOf(undefined)} />}
      {dataset && <RagCaptureDialog initial={{ from: 'history', history: dataset, label: `${plural(dataset.length, 'HTTP entry', 'HTTP entries')} of history` }} onClose={() => setDataset(undefined)} />}
    </>
  );
}
