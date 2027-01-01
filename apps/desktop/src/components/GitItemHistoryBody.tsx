import { RotateCcw } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { ItemRef } from '@testpion/shared';
import { call } from '../api';
import { confirmAction, toastError, useApp } from '../store';
import { gitSnapshot } from '../lib/git';
import { partsLines, toastWithUndo, type GitItemTab, type ItemWritePlan } from '../lib/git-items';
import { Button, cx, Empty, ErrorNote, Modal, Segmented, Spinner, Toggle, VirtualList } from './ui';
import { asError } from '../api';
import { PartsTable } from './PartsTable';

interface Commit {
  hash: string;
  short: string;
  author: string;
  date: string;
  subject: string;
}
interface Version {
  commit: Commit;
  /** What this version changed. */
  changed: string[];
}
interface ItemDiff {
  title: string;
  parts: Array<{ part: string; before?: string; after?: string; differs: boolean }>;
}
interface Blame {
  title: string;
  fields: Array<{ field: string; value: string; commit?: Commit; uncommitted?: boolean }>;
}
interface Target {
  file: string;
  itemId?: string;
}

/** A read of the history that failed: the reason and Retry (never an empty list, which would say there is no history). */
function ReadFailed({ what, message, onRetry }: { what: string; message: string; onRetry(): void }) {
  return (
    <ErrorNote retry={onRetry}>
      Could not read {what}: {message}
    </ErrorNote>
  );
}

/**
 * One item in git, for any versioned kind (release B of planning/git-everything.md): its versions, each with what it
 * changed and compared with now part by part, Restore this version (a reviewed change to commit, with Undo), and who last
 * changed each of its fields.
 */
export function GitItemHistoryBody({ itemRef, name, tab: first = 'versions', onClose }: { itemRef: ItemRef; name: string; tab?: GitItemTab; onClose(): void }) {
  // without a repository there are only the saves this computer kept
  const [repo] = useState(() => gitSnapshot().status?.repository === true);
  const [tab, setTab] = useState<GitItemTab>(repo ? first : 'saves');
  const [target, setTarget] = useState<Target>();
  const [history, setHistory] = useState<{ title: string; versions: Version[] }>();
  const [blame, setBlame] = useState<Blame>();
  // a read that failed says so, with Retry: an empty list or a spinner that never ends would read as "no history"
  const [failed, setFailed] = useState<{ versions?: string; blame?: string }>();
  const [attempt, setAttempt] = useState(0);
  const [sel, setSel] = useState(0);
  const [diff, setDiff] = useState<ItemDiff>();
  const [onlyDiffs, setOnlyDiffs] = useState(true);
  const key = JSON.stringify(itemRef);
  const saves = tab === 'saves';
  const list = tab !== 'blame';
  useEffect(() => {
    setFailed((f) => ({ ...f, versions: undefined }));
    if (!list) return;
    let live = true; // (an answer that comes after the tab was changed is of the other list)
    setHistory(undefined);
    setSel(0);
    void call<Target>('git.target', { ref: itemRef }).then((t) => live && setTarget(t), toastError);
    void call<{ title: string; versions: Version[] }>('git.itemVersions', { ref: itemRef, ...(saves ? { saves: true } : {}) }).then(
      (h) => live && setHistory(h),
      (e) => live && setFailed((f) => ({ ...f, versions: asError(e).message })),
    );
    return () => void (live = false);
  }, [key, attempt, tab]);
  useEffect(() => setBlame(undefined), [key]); // (another item: its own authors)
  useEffect(() => {
    if (tab !== 'blame' || blame) return;
    setFailed((f) => ({ ...f, blame: undefined }));
    let live = true;
    void call<Blame>('git.itemBlame', { ref: itemRef }).then((b) => live && setBlame(b), (e) => live && setFailed((f) => ({ ...f, blame: asError(e).message })));
    return () => void (live = false);
  }, [tab, key, attempt]);
  const v = history?.versions[sel];
  useEffect(() => {
    if (!target || !v) return setDiff(undefined);
    setDiff(undefined);
    let live = true;
    void call<ItemDiff>('git.itemDiff', { file: target.file, itemId: target.itemId, rev: v.commit.hash }).then((d) => live && setDiff(d), () => live && setDiff({ title: '', parts: [] }));
    return () => void (live = false);
  }, [target?.file, target?.itemId, v?.commit.hash]);
  const title = history?.title || name;
  /** A version in a sentence: a commit's short hash, or when the save was made. */
  const named = v ? (saves ? `the save of ${v.commit.short}` : v.commit.short) : '';
  const restore = async () => {
    if (!v || !list) return;
    try {
      // the preview first: what would change in the item
      const plan = await call<ItemWritePlan>('git.itemRestore', { ref: itemRef, rev: v.commit.hash, dryRun: true });
      if (!plan.changed) return toastWithUndo(`${title} is already the same as in ${named}`, undefined);
      const ok = await confirmAction({
        title: 'Restore this version',
        message: `Put ${title} back as it was in ${saves ? named : `${named} (${v.commit.subject})`}?`,
        detail: `Only this ${plan.itemId ? 'item' : 'file'} changes; the rest of ${plan.file} stays.${repo ? ' Commit to keep it;' : ''} Undo puts it back as it is now.\n\n${partsLines(plan.parts)}`,
        confirmLabel: 'Restore',
      });
      if (!ok) return;
      const done = await call<ItemWritePlan>('git.itemRestore', { ref: itemRef, rev: v.commit.hash });
      toastWithUndo(`Restored ${title} from ${named}`, done.undoId);
      onClose();
    } catch (e) {
      toastError(e);
    }
  };
  const rows = (diff?.parts ?? []).filter((p) => !onlyDiffs || p.differs).map((p) => ({ part: p.part, differs: p.differs, values: { then: p.before, now: p.after } }));
  return (
    <Modal
      title={`History of ${title}`}
      onClose={onClose}
      onSubmit={() => void restore()}
      width={1000}
      footer={
        <>
          {list && (
            <span className="mr-auto text-xs text-muted">
              <Toggle checked={onlyDiffs} onChange={setOnlyDiffs} label="Only the parts that differ from now" />
            </span>
          )}
          <Button onClick={onClose}>Close</Button>
          {list && (
            <Button variant="primary" icon={<RotateCcw size={13} />} disabled={!v} reason="Choose a version first" onClick={() => void restore()}>
              Restore this version
            </Button>
          )}
        </>
      }
    >
      <div className="grid gap-3">
        <Segmented
          label="What to show"
          value={tab}
          onChange={setTab}
          options={[
            ...(repo ? [{ value: 'versions' as const, label: 'Commits' }] : []),
            { value: 'saves' as const, label: 'Earlier saves' },
            ...(repo ? [{ value: 'blame' as const, label: 'Who changed what' }] : []),
          ]}
        />
        {list && failed?.versions ? (
          <ReadFailed what="the versions" message={failed.versions} onRetry={() => setAttempt((n) => n + 1)} />
        ) : tab === 'blame' && failed?.blame ? (
          <ReadFailed what="who changed what" message={failed.blame} onRetry={() => setAttempt((n) => n + 1)} />
        ) : !history && list ? (
          <div className="h-40 grid place-items-center" role="status">
            <Spinner />
          </div>
        ) : tab === 'blame' ? (
          !blame ? (
            <div className="h-24 grid place-items-center" role="status">
              <Spinner />
            </div>
          ) : (
            <table className="w-full text-sm" data-git-blame>
              <thead>
                <tr className="text-left text-xs text-muted">
                  <th className="py-1 pr-3">Field</th>
                  <th className="pr-3">Value</th>
                  <th className="pr-3">Last changed by</th>
                  <th>When</th>
                </tr>
              </thead>
              <tbody>
                {blame.fields.map((f) => (
                  <tr key={f.field} className="border-t border-line align-top" data-blame-field={f.field}>
                    <td className="py-1 pr-3 font-medium">{f.field}</td>
                    <td className="pr-3 font-mono text-xs whitespace-pre-wrap break-all max-w-[360px]">{f.value || '—'}</td>
                    <td className="pr-3">{f.uncommitted ? <span className="text-warn">not committed yet</span> : `${f.commit?.author} · ${f.commit?.short} ${f.commit?.subject}`}</td>
                    <td className="text-muted whitespace-nowrap">{f.commit ? new Date(f.commit.date).toLocaleDateString() : 'now'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )
        ) : !history!.versions.length && saves ? (
          <Empty title="No earlier saves yet">Each time TestPion saves this, the version before it is kept on this computer for 30 days.</Empty>
        ) : !history!.versions.length ? (
          <Empty title="No commits changed this yet" actions={[{ label: 'Open git', onClick: () => useApp.getState().setView('git') }]}>
            Its history starts with the first commit that changes it.
          </Empty>
        ) : (
          <div className="grid grid-cols-[280px_1fr] gap-3 h-[55vh]">
            <VirtualList
              className="border border-line rounded-md"
              role="list"
              label="Versions"
              name="GitItemVersions"
              items={history!.versions}
              rowHeight={66}
              keyOf={(x) => x.commit.hash}
              render={(x, i) => (
                <button className={cx('w-full h-full text-left px-2 py-1 text-sm border-b border-line', i === sel ? 'bg-accent-soft' : 'hover:bg-hover')} onClick={() => setSel(i)} title={`${x.commit.subject}\n${x.changed.join(', ')}\n${new Date(x.commit.date).toLocaleString()}`} data-version={x.commit.short}>
                  <div className="truncate">{saves ? x.commit.short : x.commit.subject}</div>
                  <div className="text-xs text-muted truncate">{x.changed.join(', ')}</div>
                  <div className="text-xs text-muted truncate">
                    {saves ? (
                      'on this computer'
                    ) : (
                      <>
                        <span className="font-mono">{x.commit.short}</span> · {x.commit.author} · {new Date(x.commit.date).toLocaleString()}
                      </>
                    )}
                  </div>
                </button>
              )}
            />
            <div className="overflow-auto border border-line rounded-md" data-history-diff>
              {!diff ? (
                <div className="h-24 grid place-items-center">
                  <Spinner />
                </div>
              ) : (
                <PartsTable
                  rows={rows}
                  emptyText="This version is the same as now."
                  columns={[
                    { key: 'then', label: saves ? 'In this save' : `In ${v?.commit.short ?? ''}`, missing: 'not there' },
                    { key: 'now', label: 'Now', missing: 'deleted since', highlight: true },
                  ]}
                />
              )}
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
