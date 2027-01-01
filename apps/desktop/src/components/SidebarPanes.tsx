import { environmentRef } from '@testpion/shared';
import type { Environment } from '../types';
import { envColor } from './EnvSelect';
import { Check, History, KeyRound, Plus } from 'lucide-react';
import { focusRow, TreeBadge, treeKeys } from './TreeParts';
import { TreeRowShell } from './TreeRowShell';
import { CommentMark } from './CommentMark';
import { createEnvironment, deleteEnvironment, duplicateEnvironment, environmentMenu, moveEnvironment, nameProblem, renameEnvironment } from '../lib/environment-menu';
import { historyMenu, type HistoryMenuEntry } from '../lib/history-menu';
import { useEnvironments } from '../lib/environments-store';
import { useGitRepo } from '../lib/git';
import { useEffect, useMemo, useRef, useState } from 'react';
import { latestOnly } from '../lib/latest';
import { call } from '../api';
import { attempt, useApp } from '../store';
import { openRef } from '../lib/open-ref';
import { groupByDay } from '../lib/format';
import { Badge, cx, Empty, FilterInput, IconButton, statusTone } from './ui';
import { isActiveEnvironment } from '../lib/active-environment';

/** Sidebar pane: the workspace's environments; click one to make it active (Postman's Environments sidebar). */
export function EnvironmentsPane() {
  const all = useEnvironments();
  const inGit = useGitRepo();
  const env = useApp((s) => s.environment);
  const [filter, setFilter] = useState('');
  const envs = all.filter((e) => !filter.trim() || `${e.group ?? ''} ${e.name}`.toLowerCase().includes(filter.trim().toLowerCase()));
  const open = (e: { id: string }) => void openRef({ kind: 'environment', environmentId: e.id });
  /** The environment being renamed in place (F2, or Rename in its menu). */
  const [renaming, setRenaming] = useState<string>();
  /** The one menu of an environment, as in the Environments view. */
  const menu = (e: Environment) =>
    environmentMenu(e, {
      envs: all,
      active: env,
      repo: inGit,
      open,
      rename: (x) => setRenaming(x.id),
      duplicate: (x) => void attempt(async () => open(await duplicateEnvironment(x))),
      delete: (x) => void deleteEnvironment(x, `env-pane:${x.id}`),
      move: (x, to) => void moveEnvironment(all, x.id, to),
    });
  const create = async () => {
    const made = await createEnvironment();
    if (made) open(made);
  };
  return (
    <div className="flex-1 flex flex-col min-h-0">
      <div className="flex items-center gap-1 px-2 pb-2">
        <FilterInput className="flex-1" placeholder="Filter environments" label="Filter environments" value={filter} onChange={setFilter} />
        <IconButton label="New environment" onClick={() => void create()}>
          <Plus />
        </IconButton>
      </div>
      <div className="flex-1 overflow-auto" role="tree" aria-label="Environments" onKeyDown={treeKeys}>
        <button className={cx('w-[calc(100%-0.5rem)] mx-1 rounded-md flex items-center gap-2 px-3 h-8 text-sm text-left transition-colors', !env ? 'bg-accent-soft text-accent' : 'hover:bg-hover text-muted')} onClick={() => useApp.getState().setEnvironment(undefined)}>
          <span className="w-2 h-2 rounded-full shrink-0" style={{ background: 'var(--line-strong)' }} />
          <span className="flex-1">No environment</span>
          {!env && <Check size={13} />}
        </button>
        {/* the one row (TreeRowShell): click makes it active, Enter / double-click opens it, ⋯ / right-click / Shift+F10 its menu */}
        {envs.map((e) => (
          <TreeRowShell
            key={e.id}
            kind="environment"
            git={{ kind: 'environment', environmentId: e.id }}
            mark={<CommentMark to={{ kind: 'environment', environmentId: e.id }} />}
            nodeId={`env-pane:${e.id}`}
            label={e.name}
            active={isActiveEnvironment(all, e, env)}
            onClick={() => !e.problem && useApp.getState().setEnvironment(environmentRef(all, e))}
            onOpen={() => open(e)}
            ctx={() => menu(e)}
            rename={
              renaming === e.id
                ? {
                    value: e.name,
                    label: 'Environment name',
                    validate: (name) => nameProblem(all, e, name),
                    done: (name) => {
                      setRenaming(undefined);
                      focusRow(`env-pane:${e.id}`);
                      if (name) void renameEnvironment(all, e, name);
                    },
                  }
                : undefined
            }
            className={cx('pl-3', isActiveEnvironment(all, e, env) && 'text-accent')}
          >
            <span className="w-2 h-2 rounded-full shrink-0" style={{ background: envColor(e) }} />
            <span className={cx('truncate', e.problem && 'text-bad')}>
              {e.group ? <span className="text-muted">{e.group} ▸ </span> : null}
              {e.name}
            </span>
            {e.isProduction && <Badge tone="bad">prod</Badge>}
            {isActiveEnvironment(all, e, env) && <Check size={13} className="ml-auto shrink-0" />}
          </TreeRowShell>
        ))}
        {all.length > 0 && !envs.length && (
          <Empty icon={<KeyRound size={22} />} title="No matches">
            Try another filter.
          </Empty>
        )}
        {!all.length && (
          <Empty icon={<KeyRound size={22} />} title="No environments" actions={[{ label: 'New environment', icon: <Plus size={13} />, onClick: () => void create() }]}>
            Environments hold variables such as <span className="mono">baseUrl</span> and tokens.
          </Empty>
        )}
      </div>
    </div>
  );
}

export interface HistoryItem extends HistoryMenuEntry {
  timestamp: string;
  kind: string;
  method?: string;
  url?: string;
  status?: number | string;
  request?: unknown;
}

/**
 * Sidebar pane: recent requests of one kind (http, graphql, grpc, websocket, mcp, llm) grouped by day.
 * Clicking one hands it to the view (REST opens it in a new tab); without `onOpen` it opens in History.
 */
export function HistoryPane({ kind = 'http', onOpen, noun = 'Requests you send' }: { kind?: string; onOpen?(item: HistoryItem): void; noun?: string }) {
  const [items, setItems] = useState<HistoryItem[]>([]);
  const latest = useRef(latestOnly()).current;
  const [filter, setFilter] = useState('');
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const load = () => void latest(call<{ items: HistoryItem[] }>('history.list', { kind, query: filter || undefined, limit: 100 })).then((r) => setItems(r.items));
    const t = setTimeout(load, 150);
    const off = useApp.subscribe((s, p) => s.activity !== p.activity && Object.keys(s.activity).length < Object.keys(p.activity).length && load());
    return () => (clearTimeout(t), off());
  }, [filter, kind, version]);
  const rows = useMemo(() => groupByDay(items, (h) => h.timestamp), [items]);
  const open = (item: HistoryItem) => (onOpen ? onOpen(item) : void openRef({ kind: 'history', historyId: item.id }));
  return (
    <div className="flex-1 flex flex-col min-h-0">
      <div className="px-2 pb-2">
        <FilterInput className="w-full" placeholder="Filter history" label="Filter history" value={filter} onChange={setFilter} />
      </div>
      <div className="flex-1 overflow-auto" role="tree" aria-label="History" onKeyDown={treeKeys}>
        {rows.map((r, i) =>
          'header' in r ? (
            <div key={`h-${i}`} className="px-3 pt-2.5 pb-1 text-xs font-semibold text-muted">
              {r.header}
            </div>
          ) : (
            // the one row (TreeRowShell): click or Enter opens it, ⋯ / right-click / Shift+F10 its menu, it drags onto a flow canvas
            <TreeRowShell
              key={r.item.id}
              kind="history"
              nodeId={`history-pane:${r.item.id}`}
              label={r.item.name}
              onClick={() => open(r.item)}
              onOpen={() => open(r.item)}
              drag={[{ kind: 'history', historyId: r.item.id }]}
              ctx={() => historyMenu(r.item, { open: () => open(r.item), onDeleted: () => setVersion((v) => v + 1) })}
              className="pl-2"
            >
              {r.item.method && <TreeBadge label={r.item.method} className={`method-${r.item.method}`} />}
              <span className="truncate flex-1">{kind === 'http' ? (r.item.url ?? r.item.name) : r.item.name}</span>
              {r.item.status !== undefined && <Badge tone={statusTone(r.item.status)}>{r.item.status}</Badge>}
            </TreeRowShell>
          ),
        )}
        {!items.length && (
          <Empty icon={<History size={22} />} title={filter ? 'No matches' : 'No history yet'}>
            {filter ? 'Try another filter.' : `${noun} appear here, grouped by day.`}
          </Empty>
        )}
      </div>
    </div>
  );
}
