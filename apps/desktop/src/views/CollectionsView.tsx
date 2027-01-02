import { generateFlowItems } from '../components/ai/flow-generate';
import { CollectionOverview } from '../components/CollectionOverview';
import { openReverseProxyCapture } from '../lib/capture';
import { ExportDialog } from '../components/ExportDialog';
import { ReplaceDialog } from '../components/ReplaceDialog';
import { MoveVariablesDialog } from '../components/MoveVariablesDialog';
import { TidyDialog } from '../components/TidyDialog';
import {
  ArchiveRestore, BookOpen,
  ArrowRightLeft,
  Wrench,
  Brush,
  Download,
  FileCode,
  FileJson,
  FilePlus2,
  FolderPlus,
  FolderTree,
  Package,
  Play,
  Radio,
  Replace,
  Send,
  ShieldCheck,
  Upload,
  FolderOpen,
  Workflow,
} from 'lucide-react';
import { deliverSave, generateFlows, type SaveResult } from '../lib/files';
import { exportWorkspace } from '../lib/workspace-export';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useCollectionCalls } from '../lib/use-collection-calls';
import { call, isConflictResolved } from '../api';
import { confirmAction, promptText, toastError, useApp, attempt } from '../store';
import { deleteWithUndo, restoreDeleted } from '../lib/undo-delete';
import { useIntent, useLeaveGuard, useSaveShortcut } from '../hooks';
import { openRef } from '../lib/open-ref';
import type { Collection, CollectionNode } from '../types';
import { timeAgo, uid, plural } from '../lib/format';
import { AuthEditor } from '../components/AuthEditor';
import { InheritedHeaders } from '../components/InheritedHeaders';
import { RequestSettings } from '../components/RequestSettings';
import { ScriptsPanel } from '../components/ScriptsPanel';
import { CollectionRunner } from '../components/CollectionRunner';
import { MockPanel } from '../components/MockPanel';
import { CollectionDocs } from '../components/CollectionDocs';
import { addToFolder, CollectionTree } from '../components/CollectionTree';
import { SIDEBAR_TRASH_KINDS, TrashDialog } from '../components/TrashDialog';
import { KeyValueEditor } from '../components/KeyValueEditor';
import { Badge, Bar, Button, cx, Empty, IconButton, Menu, type MenuItem, MoreMenu, SectionTitle, Split, StatusDot, Tabs } from '../components/ui';
import { InlineRename, treeKeys } from '../components/TreeParts';
import { TreeRowShell } from '../components/TreeRowShell';
import { openItemMenu, type OpenItemCtx } from '../lib/item-menu';
import { closeTabsFor } from '../components/EditorTabs';
import { subtreeIds } from '../components/MoveDialog';
import { ImportModal } from './rest/dialogs';
import { SecurityReviewDialog } from '../components/SecurityReviewDialog';
import { refreshCollections, useCollectionTree } from '../lib/collections-store';
import { adoptSaved, changedFields, discardDraft, dirtyCollectionIds, editDraft, markSaved, patchDraft, resolveConflict, useCollectionDrafts } from '../lib/collection-draft';
import { useUnsaved } from '../lib/unsaved-work';

export function CollectionsView() {
  const [trashOpen, setTrashOpen] = useState(false);
  const [securityOpen, setSecurityOpen] = useState(false);
  const [replaceOpen, setReplaceOpen] = useState<boolean | { find: string; replace: string }>(false);
  const [tidyOpen, setTidyOpen] = useState(false);
  const [moveVarsOpen, setMoveVarsOpen] = useState(false);
  const [moveVarsInitial, setMoveVarsInitial] = useState<string[]>();
  // the list shows the outline (names, counts); the selected collection is read whole on its own
  const cols = useCollectionTree();
  const [sel, setSel] = useState<string>();
  const selOutline = cols.find((c) => c.id === sel);
  const [stored, setStored] = useState<Collection>();
  useEffect(() => {
    if (!selOutline) return setStored(undefined);
    let live = true;
    // read again whenever its outline changed (a save here or elsewhere, a change on disk)
    call<Collection>('col.get', { id: selOutline.id }).then(
      (c) => live && setStored(c),
      () => live && setStored(selOutline),
    );
    return () => void (live = false);
  }, [selOutline]);
  // the edits of the collection's own settings live in lib/collection-draft: a refresh of the outline (a save in a
  // request tab, the file watcher, a pull, an AI apply) merges into them and never wipes what is being typed
  const entries = useCollectionDrafts((s) => s.entries);
  const entry = sel ? entries[sel] : undefined;
  const draft = entry?.draft;
  const setDraft = editDraft;
  const dirty = !!entry && changedFields(entry.base, entry.draft).length > 0;
  // the collections' gRPC calls and connections, for the Requests tab's tree (the one owner of those lists, as in the explorer)
  const calls = useCollectionCalls(cols);
  // (the same list while the collection is the same: the memoized tree is not drawn again on every render)
  const shownInTree = useMemo(() => (draft ? [draft] : []), [draft]);
  const [tab, setTab] = useState<'overview' | 'requests' | 'variables' | 'headers' | 'auth' | 'scripts' | 'settings' | 'docs' | 'run' | 'mock'>('requests');
  const [runFolder, setRunFolder] = useState<string>();
  // a dataset chosen before the collection (the sidebar's "Run a collection with it"): the runner starts with it
  const [runData, setRunData] = useState<string>();
  const [importing, setImporting] = useState(false);
  const newCollection = async () => {
    const name = await promptText('New collection', { message: 'Collection name', placeholder: 'My API', okLabel: 'Create' });
    if (name) {
      const id = uid('col-');
      await save({ schemaVersion: '1.0', id, name, version: 0, variables: [], items: [], updatedAt: '' });
      setSel(id);
    }
  };
  const load = useCallback(async () => {
    const c = await refreshCollections();
    setSel((s) => s ?? c[0]?.id);
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    if (stored && stored.id === sel) adoptSaved(stored);
  }, [sel, stored]);
  useIntent('collections', (p) => {
    if (p?.collectionId) setSel(p.collectionId);
    // the New collection button of an empty state elsewhere (Home, the variables pane): lib/empty-actions.ts
    if (p?.create) void newCollection();
    // straight to a part of the collection's settings (e.g. its variables, from the variable popover or the quick look)
    if (p?.tab === 'variables' || p?.tab === 'auth' || p?.tab === 'scripts' || p?.tab === 'docs' || p?.tab === 'overview') setTab(p.tab);
    if (p?.run) {
      setTab('run');
      setRunFolder(p.folderId);
      setRunData(typeof p.dataPath === 'string' ? p.dataPath : undefined);
    }
    if (p?.mock) setTab('mock');
    // from a variable's Where it's set: move it (pre-selected) to the environments
    if (Array.isArray(p?.moveVariables)) {
      setMoveVarsInitial(p.moveVariables as string[]);
      setMoveVarsOpen(true);
    }
    if (p?.import) setImporting(true);
    // status bar ▸ Tools ▸ Find & replace: in the selected collection (or the first)
    if (p?.replace) {
      if (!sel && cols[0]) setSel(cols[0].id);
      setReplaceOpen(true);
    }
    // File ▸ Export ▸ Collection: the selected collection (or the first one)
    if (p?.export) {
      const id = p.collectionId ?? sel ?? cols[0]?.id;
      if (id) void exportAs(id, p.export === 'testpion' ? 'testpion' : 'postman');
      else useApp.getState().toast('There is no collection to export yet.', 'error');
    }
  });
  const [renamingName, setRenamingName] = useState(false);
  // another collection: no rename left open
  useEffect(() => setRenamingName(false), [draft?.id]);
  /** Rename in place: only the name is saved (other unsaved edits of the collection stay unsaved), like a rename in the tree. */
  const renameCollection = async (name: string) => {
    setRenamingName(false);
    if (!draft || name === draft.name) return;
    await attempt(async () => {
      await call('col.save', { ...(stored?.id === draft.id ? stored : draft), name });
      // into the draft as it is now: what was typed while the rename was saved stays
      patchDraft(draft.id, { name });
      await load();
    });
  };
  const save = async (c: Collection) => {
    await call('col.save', c);
    await load();
    useApp.getState().toast('Collection saved', 'success');
  };
  /** Save the settings being edited (the draft). Resolves false when it could not be saved. */
  const saveDraft = async (): Promise<boolean> => {
    if (!draft || !dirty) return true;
    try {
      await save(draft);
      markSaved(draft);
      return true;
    } catch (e) {
      // the file changed outside and the person took that version: the edits go, the page shows the file
      if (isConflictResolved(e)) return (discardDraft(draft.id), await load(), true);
      toastError(e);
      return false;
    }
  };
  /** Save a change to the requests (the tree): the settings being edited stay unsaved and are merged back after. */
  const saveItems = (c: Collection) => save(c.id === entry?.base.id ? { ...entry.base, items: c.items } : c);
  useSaveShortcut('collections', () => void saveDraft());
  // kept in this window's memory only: another workspace or closing the window asks first (lib/unsaved-work.ts)
  const unsavedIds = dirtyCollectionIds(entries);
  useUnsaved('collection-settings', unsavedIds.length > 0, unsavedIds.map((id) => `the settings of "${entries[id]!.draft.name}"`).join(', '), { view: 'collections', volatile: true });
  useLeaveGuard('collections', dirty, draft ? `The settings of "${draft.name}"` : 'The collection settings', saveDraft);
  /** The collection to write a contract of: who reads its answers is asked first. */
  const [pactFor, setPactFor] = useState<string>();
  const exportAs = async (id: string, format: 'testpion' | 'postman' | 'openapi' | 'bruno' | 'http' | 'asyncapi' | 'k6' | 'playwright' | 'pytest') => {
    try {
      const r = await call<SaveResult & { name: string; notes: string[] }>('col.export', { id, format });
      if (!deliverSave(r)) return; // the save dialog was cancelled
      const extra = r.notes.length ? ` Not exported: ${r.notes.join('; ')}.` : '';
      useApp.getState().toast(`${r.path ? `Exported to ${r.path}.` : 'Exported.'}${extra}`, r.notes.length ? 'info' : 'success');
    } catch (e) {
      toastError(e);
    }
  };
  const open = (c: Collection, n: CollectionNode) => void openRef({ kind: 'request', collectionId: c.id, requestId: n.id });
  const count = (nodes: CollectionNode[]): number => nodes.reduce((a, n) => a + (n.kind === 'folder' ? count(n.items) : 1), 0);
  /** The export choices of a collection (the header's Export button and the Export ▸ submenu of its menu are one list). */
  const exportItems = (c: { id: string }): MenuItem[] => [
    { label: 'TestPion collection (.json)', icon: <FileJson size={14} />, onSelect: () => void exportAs(c.id, 'testpion') },
    { label: 'Postman collection v2.1', icon: <Send size={14} />, onSelect: () => void exportAs(c.id, 'postman') },
    { label: 'OpenAPI 3.1 (.yaml)', icon: <FileCode size={14} />, onSelect: () => void exportAs(c.id, 'openapi') },
    { label: 'Bruno collection folder…', icon: <FolderOpen size={14} />, onSelect: () => void exportAs(c.id, 'bruno') },
    { label: '.http file (REST Client, JetBrains)', icon: <FileCode size={14} />, onSelect: () => void exportAs(c.id, 'http') },
    { label: 'AsyncAPI 3.0 (its connections)', icon: <Radio size={14} />, onSelect: () => void exportAs(c.id, 'asyncapi') },
    { label: 'k6 load test (.js)', icon: <FileCode size={14} />, onSelect: () => void exportAs(c.id, 'k6') },
    { label: 'Playwright API tests (.spec.ts)', icon: <FileCode size={14} />, onSelect: () => void exportAs(c.id, 'playwright') },
    { label: 'pytest tests (.py)', icon: <FileCode size={14} />, onSelect: () => void exportAs(c.id, 'pytest') },
    { label: 'Pact contract (from its examples)…', icon: <FileJson size={14} />, onSelect: () => setPactFor(c.id) },
  ];
  /** The collection being renamed in place in the list (F2, or Rename in its menu). */
  const [renamingId, setRenamingId] = useState<string>();
  /** Rename a collection from its row: only the name changes (the open one keeps its unsaved edits). */
  const renameFromList = async (c: { id: string; name: string }, name?: string) => {
    setRenamingId(undefined);
    if (!name || name === c.name) return;
    await attempt(async () => {
      const whole = await call<Collection>('col.get', { id: c.id });
      await call('col.save', { ...whole, name });
      if (draft?.id === c.id) setDraft({ ...draft, name });
      await load();
    });
  };
  /** Move a collection to Recently deleted (restorable for 30 days); its tabs close; Undo in the message brings it back. */
  const deleteCollection = (c: { id: string; name: string; items: CollectionNode[] }) =>
    deleteWithUndo({
      kind: 'collection',
      name: c.name,
      trash: true,
      focus: `collection:${c.id}`,
      run: async () => {
        // the tabs of its requests, and of its gRPC calls and connections (read before it is gone)
        const tabs = [...c.items.flatMap(subtreeIds), ...calls.idsIn(c.id)];
        await call('col.delete', { id: c.id });
        closeTabsFor(tabs);
        setSel((s) => (s === c.id ? undefined : s));
        await load();
      },
      undo: async () => {
        await restoreDeleted('collection', c.id);
        await load();
      },
    });
  /**
   * A collection's menu, the same on its row here, in the header's ⋯ and in the explorer (lib/node-menu.ts builds it):
   * run, export, settings, monitor, CI, rename, duplicate, Delete… with Undo.
   */
  const collectionMenu = (c: { id: string; name: string; items: CollectionNode[] }): OpenItemCtx => ({
    ref: { kind: 'collection', collectionId: c.id },
    name: c.name,
    on: {
      run: () => (setSel(c.id), setRunFolder(undefined), setTab('run')),
      export: exportItems(c),
      collectionSettings: () => (setSel(c.id), setTab('settings')),
      monitor: () => useApp.getState().openIntent('monitors', { create: { collectionId: c.id } }),
      ci: () => useApp.getState().set({ ci: { collection: c.id } }),
      rename: () => (draft?.id === c.id ? setRenamingName(true) : setRenamingId(c.id)),
      duplicate: () =>
        void attempt(async () => {
          const copy = await call<Collection>('col.duplicate', { id: c.id });
          await load();
          setSel(copy.id);
        }),
      delete: () => void deleteCollection(c),
    },
  });
  return (
    <>
      {pactFor && <ExportDialog collections={cols.map((c) => ({ id: c.id, name: c.name }))} initial={pactFor} initialFormat="pact" onClose={() => setPactFor(undefined)} />}
      <Split id="collections" sidebar collapsed initial={24}>
        <div className="h-full flex flex-col bg-panel/50">
          <SectionTitle
            right={
              <div className="flex gap-1">
                <Button size="sm" variant="ghost" icon={<Upload size={12} />} onClick={() => setImporting(true)}>
                  Import
                </Button>
                <Menu
                  width={260}
                  trigger={
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={<Download size={12} />}
                      disabled={!cols.length}
                      title={cols.length ? 'Export a collection or the whole workspace' : 'Nothing to export yet'}
                    >
                      Export
                    </Button>
                  }
                  items={(() => {
                    const target = cols.find((c) => c.id === sel) ?? cols[0];
                    if (!target) return [];
                    return [
                      // the collection's export choices: the one list (exportItems), with the words of its own menu's Export ▸
                      { label: target.name, icon: <FileJson size={14} />, items: exportItems(target), onSelect: () => undefined },
                      {
                        label: 'Integration flows → tests/ (create, read, update, list, delete)',
                        icon: <Workflow size={14} />,
                        separator: true,
                        onSelect: () => void generateFlows({ collectionId: target.id, name: target.name }, confirmAction),
                      },
                      ...generateFlowItems({ collectionId: target.id }),
                      {
                        label: 'Whole workspace (.json)…',
                        icon: <Package size={14} />,
                        separator: true,
                        onSelect: () =>
                          void exportWorkspace().catch(toastError),
                      },
                    ];
                  })()}
                />
                <Button size="sm" variant="ghost" icon={<FolderPlus size={12} />} onClick={() => void newCollection()}>
                  New
                </Button>
                <IconButton label="Capture traffic for one API into a collection" onClick={() => openReverseProxyCapture()}>
                  <Radio />
                </IconButton>
                <IconButton label="API catalog" onClick={() => useApp.getState().set({ catalogOpen: true })}>
                  <BookOpen />
                </IconButton>
                <IconButton label="Recently deleted" onClick={() => setTrashOpen(true)}>
                  <ArchiveRestore />
                </IconButton>
              </div>
            }
          >
            Collections
          </SectionTitle>
          <div className="flex-1 overflow-auto" role="tree" aria-label="Collections" onKeyDown={treeKeys}>
            {/* the one row (TreeRowShell): the same menu as the collection's row in the explorer (right-click, ⋯, Shift+F10), F2 renames, Delete deletes with Undo */}
            {cols.map((c) => (
              <TreeRowShell
                key={c.id}
                kind="collection"
                nodeId={`collection:${c.id}`}
                label={c.name}
                tall
                active={sel === c.id}
                onClick={() => setSel(c.id)}
                onOpen={() => setSel(c.id)}
                ctx={() => collectionMenu(c)}
                git={{ kind: 'collection', collectionId: c.id }}
                rename={renamingId === c.id ? { value: c.name, label: 'Collection name', done: (name) => void renameFromList(c, name) } : undefined}
                className="mx-0 rounded-none pl-3 border-b border-line/60"
              >
                <span className="flex-1 min-w-0">
                  <span className={cx('block text-sm font-medium truncate', c.problem && 'text-bad')}>
                    {c.name}
                    {entries[c.id] && changedFields(entries[c.id].base, entries[c.id].draft).length > 0 && <StatusDot tone="accent" label="Unsaved changes" className="ml-1.5 align-middle" />}
                  </span>
                  <span className="block text-xs text-muted truncate">{c.problem ? c.problem : `${plural(count(c.items), 'request')} · v${c.version} · ${c.updatedAt ? timeAgo(c.updatedAt) : ''}`}</span>
                </span>
              </TreeRowShell>
            ))}
            {!cols.length && (
              <Empty
                icon={<FolderTree size={24} />}
                title="No collections"
                actions={[
                  { label: 'New collection', icon: <FolderPlus size={12} />, onClick: () => void newCollection() },
                  { label: 'Import…', icon: <Upload size={12} />, onClick: () => setImporting(true) },
                ]}
              >
                A collection groups requests that share a base URL, auth and scripts; run it, mock it, or watch it with a monitor. Import OpenAPI, Postman, Insomnia, Bruno, Hoppscotch or HAR.
              </Empty>
            )}
          </div>
        </div>
        <div className="h-full flex flex-col min-w-0">
          {draft ? (
            <>
              <Bar>
                {renamingName ? (
                  <InlineRename value={draft.name} label="Collection name" className="font-semibold w-72" onCommit={(name) => void renameCollection(name)} onCancel={() => setRenamingName(false)} />
                ) : (
                  // the name like a request's: plain text, renamed in place on a double-click (or F2 / Enter)
                  <span
                    role="button"
                    tabIndex={0}
                    className="font-semibold truncate max-w-[24rem] px-1 rounded hover:bg-hover cursor-text"
                    title="Double-click to rename"
                    onDoubleClick={() => setRenamingName(true)}
                    onKeyDown={(e) => (e.key === 'F2' || e.key === 'Enter') && (e.preventDefault(), setRenamingName(true))}
                    data-collection-name
                  >
                    {draft.name}
                  </span>
                )}
                <Badge>v{draft.version}</Badge>
                {dirty && (
                  <span className="flex items-center gap-1 text-xs text-muted" data-collection-dirty>
                    <StatusDot tone="accent" />
                    Unsaved changes
                  </span>
                )}
                <div className="ml-auto flex gap-2">
                  <Button size="sm" icon={<FilePlus2 size={12} />} onClick={() => useApp.getState().openIntent('rest', { newTab: true })}>
                    New HTTP request
                  </Button>
                  <Button
                    size="sm"
                    icon={<Play size={12} />}
                    onClick={() => {
                      setRunFolder(undefined);
                      setTab('run');
                    }}
                  >
                    Run
                  </Button>
                  <Menu
                    trigger={
                      <Button size="sm" icon={<Wrench size={12} />} title="Find and replace, tidy up, move variables, security review">
                        Tools
                      </Button>
                    }
                    width={300}
                    items={[
                      { label: 'Find and replace…', icon: <Replace size={14} />, onSelect: () => setReplaceOpen(true) },
                      { label: 'Tidy up…', icon: <Brush size={14} />, onSelect: () => setTidyOpen(true) },
                      { label: 'Move variables to environments…', icon: <ArrowRightLeft size={14} />, onSelect: () => setMoveVarsOpen(true) },
                      { label: 'Security review…', icon: <ShieldCheck size={14} />, separator: true, onSelect: () => setSecurityOpen(true) },
                    ]}
                  />
                  <Button size="sm" variant="primary" disabled={!dirty} reason="Nothing changed yet" title="Save the settings (Ctrl+S)" onClick={() => void saveDraft()}>
                    Save
                  </Button>
                  {dirty && (
                    <Button size="sm" variant="ghost" title="Throw away the changes that are not saved" onClick={() => discardDraft(draft.id)}>
                      Discard
                    </Button>
                  )}
                  {/* the collection's own menu (lib/node-menu.ts), the same as its row's: Export ▸ is there (one export menu, H2); Delete… goes to Recently deleted, with Undo */}
                  <MoreMenu label="More collection actions" items={openItemMenu('collection', collectionMenu(draft))} />
                </div>
              </Bar>
              {entry && entry.conflict.length > 0 && (
                <div className="flex flex-wrap items-center gap-2 px-3 py-1.5 border-b border-line bg-warn/10 text-xs" role="status" data-collection-conflict>
                  <span>Changed outside this editor while you were editing: {entry.conflict.join(', ')}. Your edits are kept until you choose.</span>
                  <Button size="sm" className="ml-auto" onClick={() => resolveConflict(draft.id, 'mine')}>
                    Keep mine
                  </Button>
                  <Button size="sm" onClick={() => resolveConflict(draft.id, 'theirs')}>
                    Take the saved version
                  </Button>
                </div>
              )}
              <Tabs label="Collection"
                value={tab}
                onChange={setTab}
                tabs={[
                  { id: 'overview', label: 'Overview' },
                  { id: 'requests', label: 'Requests', badge: count(draft.items) },
                  { id: 'variables', label: 'Variables', badge: draft.variables.length },
                  { id: 'headers', label: 'Headers', badge: draft.headers?.filter((h) => h.key).length || undefined },
                  { id: 'auth', label: 'Authorization' },
                  { id: 'scripts', label: 'Scripts' },
                  { id: 'settings', label: 'Settings', badge: Object.values(draft.settings ?? {}).filter((v) => v !== undefined).length || undefined },
                  { id: 'docs', label: 'Docs' },
                  { id: 'run', label: 'Run' },
                  { id: 'mock', label: 'Mock' },
                ]}
              />
              <div className={cx('flex-1 min-h-0', tab !== 'run' && tab !== 'docs' && 'overflow-auto')}>
                {tab === 'mock' && <MockPanel key={draft.id} collectionId={draft.id} onOpenRequest={(requestId) => void openRef({ kind: 'request', collectionId: draft.id, requestId })} onShowRequests={() => setTab('requests')} />}
                {tab === 'overview' && (
                  <CollectionOverview
                    collection={draft}
                    onOpen={(n) => open(draft, n)}
                    onRun={() => {
                      setRunFolder(undefined);
                      setTab('run');
                    }}
                  />
                )}
                {tab === 'run' && <CollectionRunner collection={draft} folderId={runFolder} onFolderChange={setRunFolder} dataPath={runData} />}
                {tab === 'requests' && (
                  <div className="p-2">
                    <CollectionTree
                      collections={shownInTree}
                      // its gRPC calls and connections in its folders, and what follows a folder: the same as in the explorer
                      {...calls.tree}
                      onOpen={open}
                      onChange={saveItems}
                      onRun={(_, folderId) => {
                        setRunFolder(folderId);
                        setTab('run');
                      }}
                      onNewRequest={async (c, folderId) => {
                        const node = { kind: 'http' as const, id: uid('req-'), name: 'New request', request: { method: 'GET', url: '{{baseUrl}}/' }, assertions: [{ type: 'status', expected: 200 }] };
                        await saveItems({ ...c, items: addToFolder(c.items, folderId, node) });
                        open(c, node);
                      }}
                    />
                  </div>
                )}
                {tab === 'variables' && (
                  <div className="p-2">
                    <div className="flex items-center gap-2 px-1 pb-2">
                      <p className="text-xs text-muted">
                        Collection variables override environment variables (so they are the same in every environment) and are overridden by request variables and by variables a script sets while a run is going.
                      </p>
                      {draft.variables.length > 0 && (
                        <Button size="sm" className="ml-auto shrink-0" icon={<ArrowRightLeft size={12} />} title="So each environment can set its own value" onClick={() => setMoveVarsOpen(true)}>
                          Move to environments…
                        </Button>
                      )}
                    </div>
                    <KeyValueEditor rows={draft.variables} onChange={(variables) => setDraft({ ...draft, variables })} keyPlaceholder="Variable" />
                  </div>
                )}
                {tab === 'headers' && <InheritedHeaders where="collection" rows={draft.headers} onChange={(headers) => setDraft({ ...draft, headers })} settings={draft.settings} onSettings={(settings) => setDraft({ ...draft, settings })} />}
                {tab === 'auth' && (
                  <>
                    <p className="text-xs text-muted px-3 pt-3">Requests with “Inherit” use this auth (folders can override it).</p>
                    <AuthEditor auth={draft.auth ?? { type: 'none' }} onChange={(auth) => setDraft({ ...draft, auth })} allowInherit={false} />
                  </>
                )}
                {tab === 'scripts' && (
                  <div className="h-full">
                    <ScriptsPanel
                      pre={draft.preRequestScript ?? ''}
                      post={draft.testScript ?? ''}
                      onPre={(preRequestScript) => setDraft({ ...draft, preRequestScript })}
                      onPost={(testScript) => setDraft({ ...draft, testScript })}
                    />
                  </div>
                )}
                {tab === 'settings' && (
                  <div className="h-full flex flex-col" data-collection-settings>
                    <p className="text-xs text-muted px-3 pt-3">Settings every request of the collection starts from: a folder's and a request's own settings win.</p>
                    <div className="flex-1 min-h-0">
                      <RequestSettings settings={draft.settings ?? {}} onChange={(settings) => setDraft({ ...draft, settings })} />
                    </div>
                  </div>
                )}
                {tab === 'docs' && <CollectionDocs collection={draft} onDescription={(description) => setDraft({ ...draft, description })} />}
              </div>
            </>
          ) : (
            <Empty title="Select a collection">Pick one on the left: its requests, variables, auth, documentation, runner and mock server are here.</Empty>
          )}
        </div>
      </Split>
      {/* outside the Split: its first pane (the old collection list) is collapsed, which leaves it out of the page */}
      {moveVarsOpen && draft && (
        <MoveVariablesDialog
          collection={stored?.id === draft.id ? stored : draft}
          initial={moveVarsInitial}
          onClose={() => (setMoveVarsOpen(false), setMoveVarsInitial(undefined))}
          onDone={() => void load().then(() => useApp.getState().set({ envsVersion: (useApp.getState().envsVersion ?? 0) + 1 }))}
        />
      )}
      {tidyOpen && draft && (
        <TidyDialog
          collection={stored?.id === draft.id ? stored : draft}
          onClose={() => setTidyOpen(false)}
          onDone={() => void load().then(() => setSel(draft.id))}
          onReplace={(host) => (setTidyOpen(false), setReplaceOpen({ find: host, replace: '{{baseUrl}}' }))}
        />
      )}
      {replaceOpen && draft && (
        <ReplaceDialog
          initialFind={typeof replaceOpen === 'object' ? replaceOpen.find : undefined}
          initialReplace={typeof replaceOpen === 'object' ? replaceOpen.replace : undefined}
          collection={stored?.id === draft.id ? stored : draft}
          onClose={() => setReplaceOpen(false)}
          onDone={() => void load().then(() => setSel(draft.id))}
        />
      )}
      {securityOpen && draft && <SecurityReviewDialog collectionId={draft.id} name={draft.name} onClose={() => setSecurityOpen(false)} />}
      {trashOpen && <TrashDialog kinds={SIDEBAR_TRASH_KINDS} onClose={() => setTrashOpen(false)} onRestored={(r) => void load().then(() => r.kind === 'collection' && setSel(r.id))} />}
      {importing && <ImportModal onClose={() => setImporting(false)} onDone={load} />}
    </>
  );
}
