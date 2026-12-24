import { FolderPlus, Plus } from 'lucide-react';
import { memo, useMemo, useRef, useState, type DragEvent, type ReactNode, type RefObject } from 'react';
import { KIND_INFO, savedItemRef, toItemRef, type ItemRef, type KindId } from '@testpion/shared';
import { deleteWithUndo, keepsTrash, putBack } from '../lib/undo-delete';
import { TrashDialog } from './TrashDialog';
import { Button, cx, FilterInput, SharedBadge } from './ui';
import { closeTabsFor } from './EditorTabs';
import { emptyFolderText, askFolderName, CLOSED_ICON, CountPill, focusRow, FOLDER_ICON, moveToFolderItem, OPEN_ICON, treeKeys } from './TreeParts';
import { TreeRowShell } from './TreeRowShell';
import { CommentMark } from './CommentMark';
import { useAreaMenu } from './AreaMenu';
import { treeKey, useTreeOpen } from '../lib/tree-state';
import { openRef } from '../lib/open-ref';
import { DEFAULT_FOLDER, DEFAULT_FOLDER_WHY, folderNamesOf, folderOf, groupByFolder, keptFolders, storedFolder } from '../lib/folders';
import { useApp } from '../store';
import { REF_MIME } from '../lib/drag-ref';
import type { NodeKind, NodeMenuCtx } from '../lib/node-menu';
import { uniqueKeys } from '../lib/unique-keys';

export interface FolderListItem {
  id: string;
  name: string;
  folder?: string;
  subtitle?: ReactNode;
  icon?: ReactNode;
  badge?: ReactNode;
  /** Read from another workspace's folder (its name): listed after the list's own, changed there. Its row has no git mark, comments or drag. */
  shared?: string;
  /**
   * Items with the same parent are parts of one thing (a monitor's tenants, one per environment of its group): they are
   * drawn under one row of it, folded until opened, whose menu is what the parts share (their first one's menu, named
   * as the parent). The parent's icon and badge sum the parts up.
   */
  parent?: { id: string; name: string; icon?: ReactNode; badge?: ReactNode; subtitle?: ReactNode };
}

/** The items of a folder as drawn: an item alone, or the parts of one parent under its row (in the order first met). */
type Shown = { it: FolderListItem } | { parent: NonNullable<FolderListItem['parent']>; parts: FolderListItem[] };
function withParents(items: FolderListItem[]): Shown[] {
  const out: Shown[] = [];
  const groups = new Map<string, FolderListItem[]>();
  for (const it of items) {
    if (!it.parent) {
      out.push({ it });
      continue;
    }
    const parts = groups.get(it.parent.id);
    if (parts) parts.push(it);
    else {
      const list = [it];
      groups.set(it.parent.id, list);
      out.push({ parent: it.parent, parts: list });
    }
  }
  return out;
}

/** What a list can do with its items and folders; each view stores them its own way. */
export interface FolderListOps {
  renameItem(id: string, name: string): void | Promise<void>;
  moveItem(id: string, folder: string | undefined): void | Promise<void>;
  /** Delete an item; returns what puts it back (the list then offers Undo instead of asking first). */
  deleteItem(id: string): Undo | Promise<Undo>;
  duplicateItem?(id: string): void | Promise<void>;
  setFolders(folders: string[]): void | Promise<void>;
  renameFolder(from: string, to: string): void | Promise<void>;
  /** Remove a folder; its items lose their folder (they are then in General). Returns what puts the folder and its items back. */
  deleteFolder(name: string): Undo | Promise<Undo>;
}

/** What puts a deleted item or folder back. */
export type Undo = () => unknown;

/** The item kinds a FolderList holds (library kinds: their items are in library/<library>.json). */
export type FolderListKind = Extract<KindId, 'prompt' | 'load-test' | 'evaluation' | 'monitor' | 'mcp-server' | 'rag-target'>;

/**
 * Sidebar list with folders, like the REST collections: collapsible folders, New folder, rename, move to folder (menu
 * or drag and drop), duplicate, delete with Undo. Every header, folder and row is a node of the list's `kind` with the
 * one menu (lib/node-menu.ts) on the one row (TreeRowShell); the view adds only its kind's own actions (`itemActions`).
 */
export function FolderList({
  id,
  kind,
  title,
  items,
  folders,
  selected,
  onSelect,
  onOpen,
  onAdd,
  addLabel,
  addDisabled,
  createMore,
  ops,
  itemActions,
  parentActions,
  itemNoun = 'item',
  empty,
}: {
  /** Stable id (remembers which folders are open). */
  id: string;
  /** What its items are (their ItemRef, their menu). */
  kind: FolderListKind;
  title: string;
  items: FolderListItem[];
  folders: string[];
  selected?: string;
  onSelect(id: string): void;
  /** Open for good (double-click, Enter) where a click only previews (WF-19); without it they select too. */
  onOpen?(id: string): void;
  /** Add an item (inside a folder when given). */
  onAdd(folder?: string): void;
  addLabel: string;
  /** Why an item cannot be added now: the New items are shown disabled, with this as the reason. */
  addDisabled?: string;
  /** More of the header's New items (Shared from another workspace…). */
  createMore?: NodeMenuCtx['create'];
  ops: FolderListOps;
  /** The kind's own actions for an item (Run, Pause …): handlers by action id, and why one can't run now. */
  itemActions?(id: string): Pick<NodeMenuCtx, 'on' | 'disabled'>;
  /** A parent row's own actions (`FolderListItem.parent`), over its first part's: what acts on every part (Run them all …). */
  parentActions?(parentId: string, partIds: string[]): Pick<NodeMenuCtx, 'on' | 'disabled'>;
  itemNoun?: string;
  empty?: ReactNode;
}) {
  const [opened, setOpened] = useTreeOpen(`list:${id}`);
  // one key per row even if two items share an id (a hand-edited or older library file): React never merges them
  const rowKey = useMemo(() => {
    const keys = uniqueKeys(items, (it) => it.id, `FolderList ${id}`);
    return new Map(items.map((it, i) => [it, String(keys[i])]));
  }, [items, id]);
  /** The item or folder being renamed in place (F2, or Rename in its menu). */
  const [renaming, setRenaming] = useState<string>();
  const finishRename = (itemId: string, name?: string) => {
    setRenaming(undefined);
    if (name) void ops.renameItem(itemId, name);
    focusRow(treeKey(id, itemId));
  };
  // filter by name, subtitle or folder (like the REST collection tree)
  const [q, setQ] = useState('');
  const ql = q.trim().toLowerCase();
  const shown = ql ? items.filter((i) => [i.name, folderOf(i.folder), typeof i.subtitle === 'string' ? i.subtitle : ''].some((t) => t.toLowerCase().includes(ql))) : items;
  const [dropTarget, setDropTarget] = useState<string>();
  const [trashOpen, setTrashOpen] = useState(false);
  const isOpen = (f: string) => opened[f] ?? true;
  const toggle = (f: string) => setOpened((o) => ({ ...o, [f]: !(o[f] ?? true) }));
  // every folder, General (the built-in one, for the items that have none) first; and the shown items of each, grouped once
  const allFolders = useMemo(() => folderNamesOf(folders, items), [folders, items]);
  const { byFolder } = useMemo(
    () => groupByFolder(shown, folders),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [folders, items, ql],
  );
  const library = KIND_INFO[kind].library;
  const refOf = (itemId: string): ItemRef => (kind === 'mcp-server' ? { kind: 'mcp-server', serverId: itemId } : savedItemRef(library!, itemId));

  const newFolder = async () => {
    const name = await askFolderName();
    if (name && !allFolders.includes(name)) await ops.setFolders(keptFolders([...allFolders, name]));
  };
  /** Move an item to a folder (undefined = General: the item then has no folder). */
  const moveTo = async (itemId: string, folder: string | undefined) => {
    if (folder && !allFolders.includes(folder)) await ops.setFolders(keptFolders([...allFolders, folder]));
    await ops.moveItem(itemId, storedFolder(folder));
  };
  const setAll = (to: boolean) => setOpened((o) => ({ ...o, ...Object.fromEntries(allFolders.map((f) => [f, to])) }));
  /** The list's header (and its blank area): new item, new folder, expand or collapse every folder. */
  const headerCtx = (): NodeMenuCtx => ({
    create: [{ label: addLabel, icon: <Plus size={14} />, disabled: !!addDisabled, reason: addDisabled, onSelect: () => onAdd() }, ...(createMore ?? [])],
    on: { newFolder: () => void newFolder(), expandAll: () => setAll(true), collapseAll: () => setAll(false), ...(keepsTrash(kind) ? { recentlyDeleted: () => setTrashOpen(true) } : {}) },
  });
  const itemCtx = (it: FolderListItem): NodeMenuCtx => {
    const own = itemActions?.(it.id);
    const ref = refOf(it.id);
    if (it.shared) {
      const why = `Shared from ${it.shared}: change it there, or Duplicate it into this workspace to change a copy`;
      return { name: it.name, on: { open: () => (onOpen ?? onSelect)(it.id), ...own?.on }, disabled: { rename: why, move: why, delete: why, ...own?.disabled } };
    }
    return {
      ref,
      name: it.name,
      on: {
        open: () => (onOpen ?? onSelect)(it.id),
        openNewTab: () => void openRef(ref, { newTab: true }),
        rename: () => setRenaming(it.id),
        ...(ops.duplicateItem ? { duplicate: () => void ops.duplicateItem!(it.id) } : {}),
        move: moveToFolderItem({ folders: allFolders, current: it.folder, move: (f) => moveTo(it.id, f) }).items!,
        delete: () => void deleteWithUndo({ kind, name: it.name, trash: keepsTrash(kind), focus: treeKey(id, rowKey.get(it) ?? it.id), run: () => ops.deleteItem(it.id) }),
        ...own?.on,
      },
      disabled: own?.disabled,
    };
  };
  const folderCtx = (f: string): NodeMenuCtx => ({
    name: f,
    create: [{ label: `${addLabel} here`, icon: <Plus size={14} />, disabled: !!addDisabled, reason: addDisabled, onSelect: () => onAdd(storedFolder(f)) }],
    on: {
      expandAll: () => setOpened((o) => ({ ...o, [f]: true })),
      collapseAll: () => setOpened((o) => ({ ...o, [f]: false })),
      rename: () => setRenaming(`folder:${f}`),
      // at once, with Undo in the message: nothing is lost (its items move to General)
      delete: () => void deleteWithUndo({ kind: 'folder', name: f, run: () => ops.deleteFolder(f), note: `Its ${itemNoun}s moved to ${DEFAULT_FOLDER}` }),
    },
    // General is built in: it always exists
    disabled: f === DEFAULT_FOLDER ? { rename: DEFAULT_FOLDER_WHY, delete: DEFAULT_FOLDER_WHY } : undefined,
  });

  // drag an item onto a folder (or the top level) to move it: the one drag type every list and tree uses (its ItemRef)
  const idsOf = (e: DragEvent): string[] => {
    try {
      const refs = (JSON.parse(e.dataTransfer.getData(REF_MIME) || '[]') as unknown[]).map(toItemRef);
      const mine = new Set(items.map((i) => i.id));
      return refs.map((r) => (r?.kind === 'saved' ? r.itemId : r?.kind === 'monitor' ? r.monitorId : r?.kind === 'mcp-server' ? r.serverId : undefined)).filter((x): x is string => !!x && mine.has(x));
    } catch {
      return [];
    }
  };
  const dropProps = (folder: string) => ({
    onDragOver: (e: DragEvent) => {
      if (!e.dataTransfer.types.includes(REF_MIME)) return;
      e.preventDefault();
      setDropTarget(folder);
    },
    onDragLeave: () => setDropTarget(undefined),
    onDrop: (e: DragEvent) => {
      const ids = idsOf(e);
      setDropTarget(undefined);
      if (!ids.length) return;
      e.preventDefault();
      for (const itemId of ids) void ops.moveItem(itemId, storedFolder(folder));
    },
    over: dropTarget === folder,
  });

  // what the rows call, through one ref that is always current: the rows are memoized
  const host = useRef<ListHost>(null!);
  host.current = { kind, onSelect, onOpen, itemCtx, refOf, finishRename };
  const row = (it: FolderListItem, depth = 1) => <FolderListRow key={rowKey.get(it) ?? it.id} it={it} nodeId={treeKey(id, rowKey.get(it) ?? it.id)} active={selected === it.id} renaming={renaming === it.id} depth={depth} host={host} />;
  /** A parent and its parts: one row (folded until opened, open while filtering or while a part is selected), then the parts. */
  const parentRows = (p: NonNullable<FolderListItem['parent']>, parts: FolderListItem[]) => {
    const key = `parent:${p.id}`;
    const open = !!ql || (opened[key] ?? false) || parts.some((x) => x.id === selected);
    return (
      <div key={key} data-list-parent={p.id}>
        <TreeRowShell
          kind={kind}
          nodeId={treeKey(id, 'parent', p.id)}
          label={p.name}
          depth={1}
          tall={!!p.subtitle}
          expanded={open}
          onClick={() => setOpened((o) => ({ ...o, [key]: !open }))}
          ctx={() => {
            const base = itemCtx(parts[0]!);
            const own = parentActions?.(p.id, parts.map((x) => x.id));
            return { ...base, name: p.name, on: { ...base.on, ...own?.on }, disabled: { ...base.disabled, ...own?.disabled } };
          }}
          // the parts are kept in one file with their parent: its mark is theirs
          git={refOf(parts[0]!.id)}
          className="pl-9"
        >
          <span className="flex-1 min-w-0">
            <span className="flex items-center gap-2">
              {open ? OPEN_ICON : CLOSED_ICON}
              {p.icon && <span className="shrink-0 grid place-items-center w-3.5">{p.icon}</span>}
              <span className="truncate">{p.name}</span>
              <CountPill n={parts.length} />
              {p.badge && <span className="ml-auto shrink-0">{p.badge}</span>}
            </span>
            {p.subtitle && <span className="block text-xs text-muted truncate pl-[2.75rem]">{p.subtitle}</span>}
          </span>
        </TreeRowShell>
        {open && <div role="group">{parts.map((x) => row(x, 2))}</div>}
      </div>
    );
  };

  const area = useAreaMenu(`section:${kind}` as NodeKind, headerCtx, title);
  return (
    // the keyboard moves through the header and the rows as one list (↑ from the first row reaches the header)
    <div className="h-full flex flex-col min-h-0" onKeyDown={treeKeys} role="tree" aria-label={title}>
      {trashOpen && <TrashDialog kinds={[kind]} onClose={() => setTrashOpen(false)} />}
      <TreeRowShell kind={`section:${kind}` as NodeKind} nodeId={treeKey(id, 'section')} label={title} header ctx={headerCtx} className="mx-0 pl-3 shrink-0">
        <span className="text-xs font-semibold truncate">{title}</span>
        {items.length > 0 && <CountPill n={items.length} />}
      </TreeRowShell>
      {items.length > 0 && (
        <div className="px-2 pb-2 shrink-0">
          <FilterInput className="w-full" placeholder={`Filter ${itemNoun}s`} label={`Filter ${itemNoun}s`} value={q} onChange={setQ} />
        </div>
      )}
      <div className="flex-1 overflow-auto pb-2" onContextMenu={area.onContextMenu}>
        {allFolders
          .filter((f) => !ql || byFolder.get(f)?.length)
          .map((f) => {
            const inFolder = byFolder.get(f) ?? [];
            const open = !!ql || isOpen(f);
            return (
              <div key={`folder:${f}`}>
                <TreeRowShell
                  kind={`folder:${kind}` as NodeKind}
                  nodeId={treeKey(id, 'folder', f)}
                  label={f}
                  expanded={open}
                  onClick={() => toggle(f)}
                  ctx={() => folderCtx(f)}
                  drop={dropProps(f)}
                  git={{ folder: kind, name: f }}
                  className="pl-2"
                  rename={
                    renaming === `folder:${f}`
                      ? {
                          value: f,
                          label: 'Folder name',
                          done: (to) => {
                            setRenaming(undefined);
                            if (to === DEFAULT_FOLDER) useApp.getState().toast(`The folder ${DEFAULT_FOLDER} exists: every list has it`, 'info');
                            else if (to && to !== f) void ops.renameFolder(f, to);
                            focusRow(treeKey(id, 'folder', to || f));
                          },
                        }
                      : undefined
                  }
                >
                  {open ? OPEN_ICON : CLOSED_ICON}
                  {FOLDER_ICON}
                  <span className="truncate flex-1">{f}</span>
                  <CountPill n={inFolder.length} />
                </TreeRowShell>
                {open && (
                  <div role="group">
                    {withParents(inFolder).map((s) => ('it' in s ? row(s.it) : parentRows(s.parent, s.parts)))}
                    {!inFolder.length && !ql && items.length > 0 && <div className="pl-9 py-1 text-xs text-muted">{emptyFolderText(itemNoun)}</div>}
                  </div>
                )}
              </div>
            );
          })}
        <div>
          {!items.length && !folders.some((f) => f !== DEFAULT_FOLDER) && (
            <>
              {empty}
              <div className="flex flex-wrap justify-center gap-2 px-3 pb-3">
                {/* the empty text has its own next step (the same action): one button for it, not two */}
                {!empty && (
                  <Button size="sm" icon={<Plus size={12} />} disabled={!!addDisabled} reason={addDisabled} onClick={() => onAdd()}>
                    {addLabel}
                  </Button>
                )}
                <Button size="sm" variant="ghost" icon={<FolderPlus size={12} />} onClick={() => void newFolder()}>
                  New folder
                </Button>
              </div>
            </>
          )}
          {ql && !shown.length && <p className="px-3 py-4 text-sm text-muted text-center">No {itemNoun}s match this filter.</p>}
          <div className="h-6" aria-hidden />
        </div>
      </div>
      {area.menu}
    </div>
  );
}

/** What a row needs from its list, through a ref that is always current. */
interface ListHost {
  kind: FolderListKind;
  onSelect(id: string): void;
  onOpen?(id: string): void;
  itemCtx(it: FolderListItem): NodeMenuCtx;
  refOf(itemId: string): ItemRef;
  finishRename(itemId: string, name?: string): void;
}

/** One item of the list (a name, with its icon, badge and subtitle). Memoized: only its own props re-render it. */
const FolderListRow = memo(function FolderListRow({ it, nodeId, active, renaming, depth = 1, host }: { it: FolderListItem; nodeId: string; active: boolean; renaming: boolean; depth?: number; host: RefObject<ListHost> }) {
  const h = () => host.current;
  return (
    <TreeRowShell
      kind={h().kind}
      nodeId={nodeId}
      label={it.name}
      depth={depth}
      tall={!!it.subtitle}
      active={active}
      onClick={() => !renaming && h().onSelect(it.id)}
      onOpen={() => !renaming && (h().onOpen ?? h().onSelect)(it.id)}
      ctx={() => h().itemCtx(it)}
      drag={it.shared ? undefined : [h().refOf(it.id)]}
      git={it.shared ? undefined : h().refOf(it.id)}
      mark={it.shared ? undefined : <CommentMark to={h().refOf(it.id)} />}
      rename={renaming ? { value: it.name, done: (name) => h().finishRename(it.id, name) } : undefined}
      className={depth > 1 ? 'pl-14' : 'pl-9'}
    >
      <span className="flex-1 min-w-0">
        <span className="flex items-center gap-2">
          {it.icon && <span className="shrink-0 grid place-items-center w-3.5">{it.icon}</span>}
          <span className="truncate">{it.name}</span>
          {(it.badge || it.shared) && <span className="ml-auto shrink-0">{it.badge ?? <SharedBadge from={it.shared!} />}</span>}
        </span>
        {it.subtitle && <span className={cx('block text-xs text-muted truncate', !!it.icon && 'pl-[1.375rem]')}>{it.subtitle}</span>}
      </span>
    </TreeRowShell>
  );
});

/** FolderListOps for a Library (lib.get / lib.save) held in state: every change is saved. */
export function libraryOps<T>(
  lib: { folders: string[]; items: Array<{ id: string; name: string; folder?: string; data: T }> },
  save: (next: typeof lib) => void | Promise<void>,
  newId: () => string,
  /** The library as saved now (an undo puts its item back into that, not into the list it was deleted from). */
  latest: () => Promise<typeof lib> = async () => lib,
): FolderListOps {
  const items = lib.items;
  return {
    renameItem: (id, name) => save({ ...lib, items: items.map((i) => (i.id === id ? { ...i, name } : i)) }),
    moveItem: (id, folder) => save({ ...lib, items: items.map((i) => (i.id === id ? { ...i, folder } : i)) }),
    deleteItem: async (id) => {
      const at = items.findIndex((i) => i.id === id);
      const it = items[at];
      closeTabsFor([id]);
      await save({ ...lib, items: items.filter((i) => i.id !== id) });
      return async () => {
        const cur = await latest();
        if (it) await save({ ...cur, items: putBack(cur.items, it, at) });
      };
    },
    duplicateItem: (id) => {
      const it = items.find((i) => i.id === id);
      if (it) return save({ ...lib, items: [...items, { ...it, id: newId(), name: `${it.name} copy` }] });
    },
    setFolders: (folders) => save({ ...lib, folders }),
    renameFolder: (from, to) => save({ folders: lib.folders.map((f) => (f === from ? to : f)), items: items.map((i) => (i.folder === from ? { ...i, folder: to } : i)) }),
    deleteFolder: async (name) => {
      const was = new Set(items.filter((i) => i.folder === name).map((i) => i.id));
      const at = lib.folders.indexOf(name);
      await save({ folders: lib.folders.filter((f) => f !== name), items: items.map((i) => (i.folder === name ? { ...i, folder: undefined } : i)) });
      return async () => {
        const cur = await latest();
        await save({ folders: restoreFolder(cur.folders, name, at), items: cur.items.map((i) => (was.has(i.id) && !i.folder ? { ...i, folder: name } : i)) });
      };
    },
  };
}

/** The folder list with `name` back at `index` (unless it is there again). */
export function restoreFolder(folders: string[], name: string, index: number): string[] {
  if (folders.includes(name)) return folders;
  const at = Math.max(0, Math.min(index < 0 ? folders.length : index, folders.length));
  return [...folders.slice(0, at), name, ...folders.slice(at)];
}
