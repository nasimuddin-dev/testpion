import { useEffect, useState } from 'react';
import { HardDrive, Trash2 } from 'lucide-react';
import { call } from '../api';
import { toastError, useApp } from '../store';
import { confirmDelete } from '../lib/undo-delete';
import { formatBytes, plural, timeAgo } from '../lib/format';
import { BarRow, ChartCard, StatTile } from './charts';
import { recoverHistory } from '../lib/recover-history';
import { Button, Callout, Input } from './ui';

interface StorageUsage {
  parts: Array<{ name: string; label: string; bytes: number; files: number }>;
  totalBytes: number;
  runs: number;
  history: number;
  traces: number;
  oldestRun?: string;
}

/** What the open workspace keeps on disk besides its definitions, and clean-up actions. */
export function StoragePanel() {
  const [u, setU] = useState<StorageUsage>();
  const [days, setDays] = useState('30');
  const [aside, setAside] = useState<Array<{ file: string; at: string; bytes: number }>>([]);
  const load = () => {
    void call<StorageUsage>('storage.usage').then(setU, (e) => toastError(e));
    void call<typeof aside>('history.setAside').then(setAside, () => setAside([]));
  };
  useEffect(load, []);
  if (!u) return <p className="text-sm text-muted">Measuring…</p>;
  const max = Math.max(1, ...u.parts.map((p) => p.bytes));
  // neither can be put back (the registry's delete policy of runs and history entries): both ask first, through the one helper
  const deleteOld = () => {
    const n = Math.max(1, Number(days) || 30);
    return confirmDelete({
      what: `the runs that started more than ${plural(n, 'day')} ago`,
      title: 'Delete older runs',
      message: `Delete runs that started more than ${plural(n, 'day')} ago?`,
      detail: 'Their results and reports are removed; baselines and monitor history stay.',
      confirmLabel: 'Delete runs',
      done: false,
      run: async () => {
        const r = await call<{ deleted: number; bytes: number }>('storage.deleteRunsBefore', { days: n });
        useApp.getState().toast(r.deleted ? `Deleted ${plural(r.deleted, 'run')} (${formatBytes(r.bytes)})` : 'No runs that old', 'success');
        load();
      },
    });
  };
  const clearHistory = () =>
    confirmDelete({
      what: 'the whole request history of this workspace',
      title: 'Clear history',
      message: 'Delete the whole request history of this workspace?',
      detail: 'Saved response bodies go too. Collections, tests and runs are kept.',
      confirmLabel: 'Clear history',
      done: 'History cleared',
      run: async () => {
        await call('history.clear');
        load();
      },
    });
  return (
    <div className="flex flex-col gap-4">
      {aside.length > 0 && (
        <Callout tone="warn" data-history-aside={aside.length} action={<Button size="sm" onClick={() => void recoverHistory().then(load)}>Recover</Button>}>
          The history database was damaged {timeAgo(aside[0]!.at)} and a new one started. The old one ({formatBytes(aside.reduce((n, f) => n + f.bytes, 0))}) is kept: Recover brings back the requests, runs and traces that can still be read.
        </Callout>
      )}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <StatTile label="Kept data" value={formatBytes(u.totalBytes)} sub="runs, traces, history" />
        <StatTile label="Runs" value={String(u.runs)} sub={u.oldestRun ? `oldest ${timeAgo(u.oldestRun)}` : 'none yet'} />
        <StatTile label="History" value={String(u.history)} sub="sent from the app" />
        <StatTile label="Traces" value={String(u.traces)} sub="one per run" />
      </div>
      <ChartCard title="Disk use" aside="the open workspace">
        <div className="flex flex-col gap-1.5">
          {u.parts.map((p) => (
            <BarRow key={p.name} label={p.label} labelClass="w-48" segments={[{ value: p.bytes, color: 'var(--accent)' }]} of={max} right={formatBytes(p.bytes)} title={`${p.label}: ${formatBytes(p.bytes)} in ${plural(p.files, 'file')}`} />
          ))}
        </div>
      </ChartCard>
      <div className="flex flex-wrap items-end gap-3">
        <div className="flex items-center gap-2 text-sm">
          <HardDrive size={14} className="text-muted" />
          Delete runs older than
          <Input className="w-20 h-8" type="number" min={1} value={days} onChange={(e) => setDays(e.target.value)} aria-label="Days" />
          days
          <Button icon={<Trash2 size={13} />} onClick={() => void deleteOld()}>
            Delete
          </Button>
        </div>
        <Button variant="ghost" className="text-bad" icon={<Trash2 size={13} />} onClick={() => void clearHistory()}>
          Clear history
        </Button>
      </div>
      <p className="text-xs text-muted">
        History keeps the latest 20,000 responses and traces the latest 50,000; older ones are pruned automatically. Runs are kept until you delete them. AI agents and scripts: <span className="mono">testpion storage</span>.
      </p>
    </div>
  );
}
