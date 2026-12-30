import { RequestBreadcrumb } from '../components/RequestBreadcrumb';
import { useSaveInCollection } from '../lib/save-in-collection';
import { openItemMenu } from '../lib/item-menu';
import { ArrowDownLeft, ArrowUpRight, Braces, CircleDot, Copy, Plug, Plus, Radio, Search, Trash2, Unplug } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAssistantContext } from '../lib/assistant-context';
import { asError, call, on, type NormalizedError } from '../api';
import { ask, persisted, promptText, toastError, useApp, attempt } from '../store';
import { deleteMcpServerWithUndo } from '../lib/undo-delete';
import { useDoc, useDocs } from '../lib/docs';
import { useIntent, useSaveShortcut } from '../hooks';
import type { KeyValue, McpServerConfig } from '../types';
import { formatMs, uid, plural } from '../lib/format';
import { CodeEditor } from '../components/CodeEditor';
import { GitMark } from '../components/GitMark';
import { JsonTree } from '../components/JsonView';
import { useSticky } from '../lib/sticky';
import { KeyValueEditor } from '../components/KeyValueEditor';
import { ErrorPane } from '../components/Results';
import { NEW_TAB_TITLE, useSingleEditorTab } from '../components/EditorTabs';
import { McpUsage } from '../components/McpUsage';
import { Bar, Button, cx, Empty, Field, FilterInput, Input, type MenuItem, SectionTitle, Select, Split, Tabs, Textarea, VirtualList } from '../components/ui';
import { treeKeys } from '../components/TreeParts';
import { TreeRowShell } from '../components/TreeRowShell';
import { PromptsPanel, ResourcesPanel, type Discovery } from '../components/mcp/McpPanels';
import { splitCommandLine, joinCommandLine } from '../lib/command-line';
import { AgentFriendly } from '../components/mcp/AgentFriendly';
import { RegistryDialog } from '../components/mcp/RegistryDialog';
import { ServerCheck } from '../components/mcp/ServerCheck';
import { ToolSelection } from '../components/mcp/ToolSelection';
import { ToolsPanel } from '../components/mcp/ToolsPanel';
import { SignInSettings, SignInWaiting } from '../components/mcp/SignIn';
import { OutputActions, OutputBarStart } from '../components/output/OutputFrame';
import { traceOutputSpec } from '../components/output/mcp-specs';
import { ToolsetEditor, type ToolsetEditorHandle } from '../components/mcp/ToolsetEditor';
import { VarInput } from '../components/VarInput';
import { useExternalChange } from '../lib/external-change';

import { mergeEventBatch, mergeEvents, type McpEvent } from '../lib/mcp-events';
import { SaveButton } from '../components/SaveButton';

type Tab = 'tools' | 'calls' | 'resources' | 'prompts' | 'usage' | 'trace' | 'info' | 'settings';

/** Which server each MCP tab shows (each tab is its own document). */
const tabServer = persisted<{ serverId?: string }>('mcp', {});

export function McpView() {
  const { docId, active } = useDoc();
  const docState = useMemo(() => tabServer.forDoc(docId), [docId]);
  const [servers, setServers] = useState<McpServerConfig[]>([]);
  const [selected, setSelected] = useState<string | undefined>(() => docState.load().serverId);
  useEffect(() => docState.save({ serverId: selected }), [selected, docState]);
  // a server being added: edited inline like any request, saved with Save (or on Connect)
  const [draft, setDraft] = useState<McpServerConfig | null>(null);
  const [discovery, setDiscovery] = useState<Record<string, Discovery>>({});
  const [events, setEvents] = useState<Record<string, McpEvent[]>>({});
  const [connecting, setConnecting] = useState<string>();
  const [connError, setConnError] = useState<NormalizedError>();
  const [tab, setTab] = useSticky<Tab>(`mcp:tab:${docId ?? 'main'}`, 'tools');
  // a tool call to show again (History ▸ Open): the Tools tab picks the tool and fills its arguments
  const [callFocus, setCallFocus] = useState<{ serverId: string; tool: string; args: Record<string, unknown>; at: number }>();
  const env = useApp((s) => s.environment);
  const load = useCallback(async () => {
    const s = await call<McpServerConfig[]>('mcp.servers');
    setServers(s);
    setSelected((cur) => cur ?? s[0]?.id);
    useApp.getState().set({ mcpConnected: s.filter((x) => x.connected).length });
    return s;
  }, []);
  useEffect(() => {
    void load();
    return on<Array<{ serverId: string; event: McpEvent }>>('mcp.events', (items) => setEvents((ev) => mergeEventBatch(ev, items)));
  }, [load]);
  /** `place`: New MCP server of a collection or one of its folders, where the new server goes. */
  const addServer = (place?: { collectionId: string; folderId?: string }) => {
    setDraft({ id: uid('mcp-'), name: NEW_TAB_TITLE.mcp, transport: 'stdio', command: 'node', args: [], ...(place ?? {}) });
    setTab('settings');
  };
  const [registry, setRegistry] = useState(false);
  const selectServer = (id: string) => {
    setDraft(null);
    setSelected(id);
  };
  useIntent('mcp', (p) => {
    if (p?.serverId) selectServer(p.serverId);
    if (p?.addServer) addServer(typeof p.collectionId === 'string' ? { collectionId: p.collectionId, ...(typeof p.folderId === 'string' ? { folderId: p.folderId } : {}) } : undefined);
    if (p?.registry) setRegistry(true);
    if (p?.tab) setTab(p.tab as Tab);
    if (p?.serverId && p.connect) void connect(p.serverId as string);
    if (p?.serverId && p.call && typeof p.call.tool === 'string') {
      setCallFocus({ serverId: p.serverId as string, tool: p.call.tool as string, args: (p.call.args as Record<string, unknown>) ?? {}, at: Date.now() });
      setTab('tools');
    }
  });

  const server = servers.find((s) => s.id === selected);
  const disc = !draft && selected ? discovery[selected] : undefined;
  // "Ask the assistant" includes the server and what it offers (secrets are hidden by the backend)
  useAssistantContext(
    'mcp',
    useCallback(() => {
      if (!server) return undefined;
      return {
        label: `MCP ${server.name}${disc ? ` · ${plural(disc.tools.length, 'tool')}` : connError ? ' · error' : ''}`,
        context: {
          mcpServer: { name: server.name, transport: server.transport, ...('url' in server ? { url: server.url } : {}), ...('command' in server ? { command: server.command } : {}) },
          ...(disc ? { serverInfo: disc.serverInfo, instructions: disc.instructions?.slice(0, 2000), tools: disc.tools.slice(0, 60).map((t) => ({ name: t.name, description: t.description?.slice(0, 200) })), resources: disc.resources.slice(0, 30).map((r) => r.uri), prompts: disc.prompts.map((p) => p.name) } : {}),
          ...(connError ? { error: { kind: connError.kind, message: connError.message } } : {}),
        },
      };
    }, [server, disc, connError]),
    active,
  );
  // the server on screen: the one being added, or the selected one; `form` holds its edits until saved
  const current = draft ?? server;
  const savedJson = !draft && server ? JSON.stringify(configOf(server)) : '';
  const [form, setForm] = useState<McpServerConfig | undefined>(current && configOf(current));
  // another server on screen: its form; a change of the saved one on disk is followed below (never silently over edits)
  useEffect(() => {
    setForm(current ? configOf(current) : undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current?.id, !!draft]);
  // the saved server changed from inside the app (renamed in its tab or the sidebar, saved from another tab): a form
  // without edits follows it; a form with edits keeps them (they are still unsaved, against the new saved state)
  const lastSaved = useRef(savedJson);
  useEffect(() => {
    const prev = lastSaved.current;
    lastSaved.current = savedJson;
    if (prev === savedJson || !prev || !savedJson || draft || !server) return;
    setForm((f) => (f && JSON.stringify(f) !== prev ? f : configOf(server)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedJson]);
  const dirty = !!draft || (!!form && JSON.stringify(form) !== savedJson);
  // the server changed in mcp-servers.json (a pull, another editor): follow it, or ask when the form has edits (WF-15)
  useExternalChange<McpServerConfig>({
    kinds: ['mcp'],
    items: () => (!draft && server && form ? [{ key: server.id, label: server.name, base: savedJson, dirty }] : []),
    read: async (keys) => {
      const list = await call<McpServerConfig[]>('mcp.servers');
      setServers(list);
      const s = list.find((x) => x.id === keys[0]);
      return new Map(s ? [[s.id, { snapshot: JSON.stringify(configOf(s)), value: configOf(s) }]] : []);
    },
    take: (_id, config) => setForm(config),
    keep: () => undefined,
  });

  /** Connect; a stdio server not yet allowed on this computer shows its command line first (Run once / Always). */
  const connectWithTrust = async (id: string, env: string | undefined): Promise<{ discovery: Discovery; events: McpEvent[] }> => {
    try {
      return await call('mcp.connect', { serverId: id, environment: env });
    } catch (e) {
      const err = asError(e);
      const d = err.details as { needsTrust?: boolean; line?: string } | undefined;
      if (!d?.needsTrust) throw e;
      const choice = await ask({
        title: 'Run this program?',
        message: `This workspace starts a program on your computer:`,
        detail: `${d.line}

It runs with your permissions. Allow it only if you know where this workspace comes from and what the program does.`,
        tone: 'question',
        buttons: [
          { id: 'cancel', label: 'Cancel' },
          { id: 'once', label: 'Run once' },
          { id: 'always', label: 'Always for this workspace', variant: 'primary' },
        ],
        cancelId: 'cancel',
      });
      if (choice === 'cancel') throw new Error('Not connected: the program was not allowed to run.');
      return await call('mcp.connect', { serverId: id, environment: env, trust: choice });
    }
  };
  // the server whose sign-in page is open in the browser, and how often one ended (Settings reads its state again)
  const [signingIn, setSigningIn] = useState<string>();
  const [signIns, setSignIns] = useState(0);
  /** Sign in in the browser; the result is kept on this computer. */
  const signIn = async (id: string, env: string | undefined) => {
    setSigningIn(id);
    try {
      await call('mcp.signIn', { serverId: id, environment: env });
    } finally {
      setSigningIn(undefined);
      setSignIns((n) => n + 1);
    }
  };
  const signOut = async (id: string, name: string) => {
    await call('mcp.signOut', { serverId: id, environment: env });
    await disconnect(id);
    setSignIns((n) => n + 1);
    useApp.getState().toast(`Signed out of ${name}`, 'success');
  };
  /** Connect; a server that asks for a sign-in is offered it, then connected. */
  const connectSignedIn = async (id: string, env: string | undefined) => {
    try {
      return await connectWithTrust(id, env);
    } catch (e) {
      const err = asError(e);
      const d = err.details as { needsSignIn?: boolean; host?: string } | undefined;
      if (!d?.needsSignIn) throw e;
      const choice = await ask({
        title: 'Sign in?',
        message: `${d.host} asks you to sign in.`,
        detail: 'Its sign-in page opens in your browser. The token it gives is kept in the secret store of this computer, never in the workspace.',
        tone: 'question',
        buttons: [
          { id: 'cancel', label: 'Cancel' },
          { id: 'signin', label: 'Sign in', variant: 'primary' },
        ],
        cancelId: 'cancel',
      });
      if (choice !== 'signin') throw e;
      await signIn(id, env);
      return await connectWithTrust(id, env);
    }
  };
  const connect = async (id: string) => {
    setConnecting(id);
    setConnError(undefined);
    setEvents((e) => ({ ...e, [id]: [] }));
    try {
      const r = await connectSignedIn(id, env);
      setDiscovery((d) => ({ ...d, [id]: r.discovery }));
      setEvents((e) => ({ ...e, [id]: mergeEvents(e[id] ?? [], r.events) }));
      setTab('tools');
    } catch (e) {
      setConnError(asError(e));
      setTab('trace');
    } finally {
      setConnecting(undefined);
      void load();
    }
  };
  const disconnect = async (id: string) => {
    await call('mcp.disconnect', { serverId: id });
    setDiscovery((d) => {
      const n = { ...d };
      delete n[id];
      return n;
    });
    void load();
  };
  /** Record the connected server (tools, resources, prompts and the calls made so far) as a mock server. */
  const saveMock = async (id: string) => {
    await attempt(async () => {
      const r = await call<{ path: string; tools: number; calls: number; resources: number }>('mcp.mock.save', { serverId: id, addServer: true });
      useApp.getState().toast(`Saved ${r.path}: ${plural(r.tools, 'tool')}, ${plural(r.calls, 'recorded call')}. Added as a mock server.`, 'success');
      await load();
    });
  };
  // a server's Delete is the shared one (deleteMcpServerWithUndo); moving it is the sidebar's
  const serverOps = {
    renameItem: (id: string, name: string) => saveServers(servers.map((s) => (s.id === id ? { ...s, name } : s))),
    duplicateItem: (id: string) => {
      const s = servers.find((x) => x.id === id);
      if (s) return saveServers([...servers, { ...s, id: uid('mcp-'), name: `${s.name} copy`, ...(s.collectionId ? { after: s.id } : {}) }]);
    },
  };
  const saveServers = async (list: McpServerConfig[]) => {
    await call('mcp.saveServers', { servers: list.map(({ connected: _c, ...s }) => s) });
    return load();
  };
  const saveDialog = useSaveInCollection('Save MCP server');
  /** Save the server on screen (new or edited); returns its id. `quiet` (Connect saves first): a new one without a place goes into "MCP servers", without asking. */
  const saveForm = async (quiet = false): Promise<string | undefined> => {
    if (!form) return undefined;
    if (!form.name.trim()) {
      useApp.getState().toast('Give the server a name first', 'error');
      setTab('settings');
      return undefined;
    }
    let next = form;
    // every saved request belongs to a collection: the same dialog as a REST request's asks which (and its folder)
    if (draft && !form.collectionId && !quiet) {
      const to = await saveDialog.ask({ name: form.name });
      if (!to) return undefined;
      next = { ...form, name: to.name, collectionId: to.collectionId, ...(to.folderId ? { folderId: to.folderId } : {}) };
    }
    try {
      const exists = servers.some((x) => x.id === next.id);
      const list = await saveServers(exists ? servers.map((x) => (x.id === next.id ? next : x)) : [...servers, next]);
      // as it was saved: a server without a place was given one
      const now = list.find((x) => x.id === next.id);
      if (now) setForm(configOf(now));
      setDraft(null);
      setSelected(form.id);
      if (!quiet) useApp.getState().toast(`Saved "${next.name}"`, 'success');
      return form.id;
    } catch (e) {
      toastError(e);
      return undefined;
    }
  };
  /** Connect the server on screen, saving it first when it's new or changed. */
  const connectCurrent = async () => {
    const id = dirty ? await saveForm(true) : current?.id;
    if (id) await connect(id);
  };
  const removeCurrent = async () => {
    if (!current) return;
    // discarding a new server closes its tab
    if (draft) return docId ? useDocs.getState().close('mcp', docId) : setDraft(null);
    const id = current.id;
    // the one Delete of an MCP server (the same as the sidebar's): Recently deleted, Undo puts it back and reconnects it
    if (await deleteMcpServerWithUndo({ id, name: current.name }, { after: load })) setSelected(undefined);
  };
  /**
   * The open server's ⋯ (the breadcrumb's): what this editor can do (ping, save as mock),
   * then the server's node menu as the sidebar builds it (connect, copy its config, export, git, rename, duplicate,
   * Delete… with Undo). A server being added only offers Discard.
   */
  const serverMenu = (): MenuItem[] => {
    if (!current || !form) return [];
    if (draft) return [{ label: 'Discard', icon: <Trash2 size={14} />, danger: true, onSelect: () => void removeCurrent() }];
    const own: MenuItem[] = [
      { label: 'Ping', icon: <Radio size={14} />, disabled: !server?.connected, reason: 'Connect first', onSelect: () => void call<number>('mcp.ping', { serverId: current.id }).then((ms) => useApp.getState().toast(`Ping ${ms} ms`)) },
      { label: 'Save as mock', icon: <Copy size={14} />, disabled: !server?.connected || form.transport === 'mock', reason: form.transport === 'mock' ? 'It is a mock already' : 'Connect first', onSelect: () => void saveMock(current.id) },
    ];
    const node = openItemMenu('mcp-server', {
      ref: { kind: 'mcp-server', serverId: current.id },
      name: current.name,
      on: {
        ...(server?.connected ? { disconnect: () => void disconnect(current.id) } : { connect: () => void connectCurrent() }),
        rename: async () => {
          const name = (await promptText('Rename server', { message: 'Server name', value: current.name, okLabel: 'Rename' }))?.trim();
          if (name && name !== current.name) await serverOps.renameItem(current.id, name);
        },
        duplicate: () => void serverOps.duplicateItem?.(current.id),
        delete: () => void removeCurrent(),
      },
    });
    return [...own, ...node.map((it, i) => (i === 0 ? { ...it, separator: true } : it))];
  };
  // a mock server's Tools tab edits its toolset file: Ctrl+S saves that when it has changes, else the server
  const toolset = useRef<ToolsetEditorHandle>(null);
  useSaveShortcut('mcp', () => (tab === 'tools' && toolset.current?.dirty ? void toolset.current.save() : void saveForm()));

  // this editor's tab in the shared tab strip (while a server is selected)
  useSingleEditorTab(
    'mcp',
    current && form
      ? {
          title: form.name || NEW_TAB_TITLE.mcp,
          badge: 'MCP',
          badgeClass: 'text-accent',
          dirty,
          item: draft ? undefined : current.id,
          // a new server just gets the name; a saved one is renamed in the workspace
          onRenameTo: (name: string) => (draft ? setForm({ ...form, name }) : serverOps.renameItem(current.id, name)),
          onDuplicate: draft ? undefined : () => void serverOps.duplicateItem?.(current.id),
        }
      : undefined,
  );
  return (
    <>
    {saveDialog.modal}
    {registry && (
      <RegistryDialog
        onClose={() => setRegistry(false)}
        onUse={(entry, option) => {
          // a new server, edited and saved like any other; one being added keeps its place in a collection
          const place = draft?.collectionId ? { collectionId: draft.collectionId, ...(draft.folderId ? { folderId: draft.folderId } : {}) } : {};
          const next = { id: uid('mcp-'), name: entry.title, ...option.config, ...place } as McpServerConfig;
          setDraft(next);
          setForm(next);
          setTab('settings');
          setRegistry(false);
          const fill = option.needs.map((n) => `{{${n.variable}}}`);
          if (fill.length) useApp.getState().toast(`Set ${fill.join(', ')} in your environment before you connect`, 'info');
        }}
      />
    )}
    <div className="h-full flex flex-col min-w-0">
      {current && form ? (
        <>
          {/* WF-11: collection › folder › server, like every request (its place is the saved one: the sidebar moves it) */}
          <RequestBreadcrumb
            collectionId={current.collectionId}
            folderId={current.folderId}
            name={form.name || NEW_TAB_TITLE.mcp}
            dirty={dirty}
            onSave={draft ? () => void saveForm() : undefined}
            actions={serverMenu}
          />
          <div className="flex flex-wrap items-center gap-2 px-3 py-2 border-b border-line shrink-0">
            <Select className="w-44 shrink-0" aria-label="Transport" value={form.transport} onChange={(e) => setForm(withTransport(form, e.target.value as McpServerConfig['transport']))}>
              {TRANSPORTS.map(([v, label]) => (
                <option key={v} value={v}>
                  {label}
                </option>
              ))}
            </Select>
            <TargetInput s={form} onChange={setForm} />
            {server?.connected && !draft ? (
              <Button icon={<Unplug size={14} />} onClick={() => disconnect(current.id)}>
                Disconnect
              </Button>
            ) : (
              <Button variant="primary" icon={<Plug size={14} />} loading={connecting === current.id} onClick={() => void connectCurrent()} title={dirty ? 'Save and connect' : 'Connect'}>
                Connect
              </Button>
            )}
            <SaveButton saved={!draft} dirty={dirty} onSave={() => saveForm()} />
          </div>
          <Tabs label="MCP server"
            value={tab}
            onChange={setTab}
            tabs={[
              // a mock server designs its tools (the toolset); calling them with the inspector is a second tab once connected
              ...(form.transport === 'mock' ? [{ id: 'tools' as const, label: 'Tools', badge: undefined }, ...(disc ? [{ id: 'calls' as const, label: 'Call Tools', badge: disc.tools.length }] : [])] : [{ id: 'tools' as const, label: 'Tools', badge: disc?.tools.length }]),
              { id: 'resources', label: 'Resources', badge: disc ? disc.resources.length + disc.resourceTemplates.length : undefined },
              { id: 'prompts', label: 'Prompts', badge: disc?.prompts.length },
              ...(draft ? [] : [{ id: 'usage' as const, label: 'Usage' }]),
              { id: 'trace', label: 'Protocol Trace', badge: draft ? undefined : events[current.id]?.length },
              { id: 'info', label: 'Server Info' },
              { id: 'settings', label: 'Settings' },
            ]}
          />
          {signingIn === current.id && <SignInWaiting name={current.name} onCancel={() => void call('mcp.signInCancel', { serverId: current.id })} />}
          <div className="flex-1 min-h-0 flex flex-col">
            {connError && tab !== 'trace' && tab !== 'settings' && tab !== 'usage' && <ErrorPane error={connError} context={{ server }} className={disc || form.transport === 'mock' ? 'max-h-1/2 shrink-0' : undefined} />}
            <div className="flex-1 min-h-0">
            {tab === 'settings' ? (
              <ServerSettings onRegistry={draft ? () => setRegistry(true) : undefined} s={form} onChange={setForm} saved={!dirty} signIns={signIns} onSignIn={() => void attempt(async () => (await signIn(current.id, env), useApp.getState().toast(`Signed in to ${current.name}`, 'success')))} onSignOut={() => void attempt(() => signOut(current.id, current.name))} />
            ) : tab === 'usage' ? (
              <McpUsage serverId={current.id} />
            ) : tab === 'trace' ? (
              <McpTrace events={draft ? [] : events[current.id] ?? []} error={connError} server={current.name} />
            ) : tab === 'tools' && form.transport === 'mock' ? (
              <ToolsetEditor ref={toolset} key={form.mockFile} file={form.mockFile} serverName={form.name} connected={!!server?.connected && !draft} />
            ) : !disc ? (
              !connError && (
                <Empty
                  icon={<Plug size={26} />}
                  title="Not connected"
                  actions={[{ label: 'Connect', icon: <Plug size={12} />, onClick: () => void connect(current.id) }]}
                >
                  Connect to discover the server's tools, resources and prompts. Every JSON-RPC message is kept in the protocol trace.
                </Empty>
              )
            ) : tab === 'tools' || tab === 'calls' ? (
              <ToolsPanel serverId={current.id} tools={disc.tools} focus={callFocus?.serverId === current.id ? callFocus : undefined} />
            ) : tab === 'resources' ? (
              <ResourcesPanel serverId={current.id} disc={disc} />
            ) : tab === 'prompts' ? (
              <PromptsPanel serverId={current.id} prompts={disc.prompts} />
            ) : (
              <div className="h-full overflow-auto">
                <ServerCheck serverId={current.id} />
                <ToolSelection serverId={current.id} />
                <AgentFriendly tools={disc.tools} instructions={disc.instructions} prompts={disc.prompts} resources={disc.resources} />
                <JsonTree data={{ serverInfo: disc.serverInfo, capabilities: disc.capabilities, instructions: disc.instructions }} />
              </div>
            )}
            </div>
          </div>
        </>
      ) : (
        <Empty
          icon={<Plug size={28} />}
          title="Select or add an MCP server"
          actions={[{ label: 'Add server', icon: <Plus size={14} />, onClick: () => addServer() }, { label: 'Find in the MCP Registry…', icon: <Search size={14} />, onClick: () => setRegistry(true) }]}
        >
          A local command (stdio), Streamable HTTP, legacy SSE or a mock definition.
        </Empty>
      )}
    </div>
    </>
  );
}

/** A server's saved configuration (without its live connection state). */
function configOf(s: McpServerConfig & { connected?: boolean }): McpServerConfig {
  const { connected: _c, ...config } = s;
  return config as McpServerConfig;
}

const TRANSPORTS: Array<[McpServerConfig['transport'], string]> = [
  ['stdio', 'stdio (local)'],
  ['streamable-http', 'Streamable HTTP'],
  ['sse', 'SSE (legacy)'],
  ['mock', 'Mock'],
];

/** Switch transport, keeping the name and the place in a collection. */
function withTransport(s: McpServerConfig, t: McpServerConfig['transport']): McpServerConfig {
  if (t === s.transport) return s;
  const base = { id: s.id, name: s.name, ...(s.collectionId ? { collectionId: s.collectionId, ...(s.folderId ? { folderId: s.folderId } : {}), ...(s.after ? { after: s.after } : {}) } : {}) };
  return t === 'stdio' ? { ...base, transport: 'stdio', command: 'node', args: [] } : t === 'mock' ? { ...base, transport: 'mock', mockFile: 'mocks/server.mcp-mock.yaml' } : { ...base, transport: t, url: 'http://127.0.0.1:3000/mcp', headers: [] };
}


/** The request bar's target: the command line (stdio), the URL (HTTP, SSE) or the mock file. */
function TargetInput({ s, onChange }: { s: McpServerConfig; onChange(s: McpServerConfig): void }) {
  const cmd = s.transport === 'stdio' ? [s.command, ...(s.args ?? [])] : [];
  const [text, setText] = useState(() => joinCommandLine(cmd));
  // edits made elsewhere (Settings, another server) replace the text; typing keeps it as typed
  const key = JSON.stringify(cmd);
  useEffect(() => {
    if (JSON.stringify(splitCommandLine(text)) !== key) setText(joinCommandLine(cmd));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const cls = 'mono flex-1 min-w-0';
  if (s.transport === 'stdio')
    return (
      <Input
        className={cls}
        aria-label="Command"
        placeholder="npx -y @modelcontextprotocol/server-everything"
        title="The command and its arguments. On Windows use npx.cmd or the full path to node.exe; {{variables}} are resolved."
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          const [command = '', ...args] = splitCommandLine(e.target.value);
          onChange({ ...s, command, args });
        }}
      />
    );
  if (s.transport === 'mock') return <Input className={cls} aria-label="Mock definition file" placeholder="mocks/server.mcp-mock.yaml" value={s.mockFile} onChange={(e) => onChange({ ...s, mockFile: e.target.value })} />;
  return <VarInput className={cls} ariaLabel="Server URL" placeholder="https://example.com/mcp" value={s.url} onChange={(url) => onChange({ ...s, url })} />;
}

/** The Settings tab: every field of the server, or its JSON. */
function ServerSettings({ onRegistry, s, onChange, saved, signIns, onSignIn, onSignOut }: { /** A server being added can be taken from the MCP Registry. */ onRegistry?(): void; s: McpServerConfig; onChange(s: McpServerConfig): void; saved: boolean; signIns: number; onSignIn(): void; onSignOut(): void }) {
  const [json, setJson] = useState(false);
  const [jsonText, setJsonText] = useState('');
  const envMap = s.transport === 'stdio' ? (s.env ?? {}) : {};
  // the table keeps its own rows while you type: the saved config is a name → value map, which can't hold a row whose
  // name isn't typed yet (a value typed first used to vanish), nor a row turned off
  const [envRows, setEnvRows] = useState<KeyValue[]>(() => Object.entries(envMap).map(([key, value]) => ({ key, value, enabled: true })));
  const envKey = JSON.stringify(envMap);
  const lastEnv = useRef(envKey);
  useEffect(() => {
    // another server, or the JSON editor changed it: start from the config again
    if (envKey === lastEnv.current) return;
    lastEnv.current = envKey;
    setEnvRows(Object.entries(envMap).map(([key, value]) => ({ key, value, enabled: true })));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [envKey, s.id]);
  const changeEnv = (rows: KeyValue[]) => {
    setEnvRows(rows);
    const env = Object.fromEntries(rows.filter((r) => r.key.trim() && r.enabled !== false).map((r) => [r.key.trim(), r.value]));
    lastEnv.current = JSON.stringify(env);
    onChange({ ...s, env } as McpServerConfig);
  };
  return (
    <div className="h-full overflow-auto">
      <div className="max-w-3xl p-4 flex flex-col gap-3">
        <div className="flex items-center gap-2">
          <SectionTitle>Server settings</SectionTitle>
          {onRegistry && (
            <Button size="sm" className="ml-auto" icon={<Search size={12} />} onClick={onRegistry}>
              Find in the MCP Registry…
            </Button>
          )}
          <Button
            size="sm"
            className={onRegistry ? '' : 'ml-auto'}
            icon={<Braces size={12} />}
            onClick={() => {
              if (!json) {
                setJsonText(JSON.stringify(s, null, 2));
                return setJson(true);
              }
              try {
                onChange({ ...(JSON.parse(jsonText) as McpServerConfig), id: s.id });
                setJson(false);
              } catch (e) {
                toastError(e, 'Invalid JSON');
              }
            }}
          >
            {json ? 'Apply JSON' : 'Edit JSON'}
          </Button>
        </div>
        {json ? (
          <div className="h-80 border border-line rounded-lg overflow-hidden">
            <CodeEditor language="json" value={jsonText} onChange={setJsonText} />
          </div>
        ) : (
          <>
            <Field label="Name">
              <Input value={s.name} onChange={(e) => onChange({ ...s, name: e.target.value })} />
            </Field>
            {s.transport === 'stdio' ? (
              <>
                <div className="grid grid-cols-2 gap-3">
                  <Field label="Command" hint="On Windows use npx.cmd or the full path to node.exe. Variables like {{workspaceDir}} are resolved.">
                    <Input className="mono" value={s.command} onChange={(e) => onChange({ ...s, command: e.target.value })} />
                  </Field>
                  <Field label="Start in folder">
                    <Input className="mono" value={s.cwd ?? ''} onChange={(e) => onChange({ ...s, cwd: e.target.value || undefined })} />
                  </Field>
                </div>
                <Field label="Arguments (one per line)">
                  <Textarea className="field mono min-h-20" value={(s.args ?? []).join('\n')} onChange={(e) => onChange({ ...s, args: e.target.value.split('\n').filter((x) => x !== '') })} />
                </Field>
                <Field label="Environment variables" hint="Use {{variables}} to reference secrets instead of pasting them here.">
                  <KeyValueEditor rows={envRows} onChange={changeEnv} noToggle />
                </Field>
              </>
            ) : s.transport === 'mock' ? (
              <Field label="Mock definition" hint="A *.mcp-mock.yaml file in this workspace, with tools and their canned responses, resources and prompts. Connect to a real server and use Save as mock to record one.">
                <div className="flex items-center gap-2">
                  <Input className="mono flex-1" value={s.mockFile} onChange={(e) => onChange({ ...s, mockFile: e.target.value })} />
                  <GitMark to={{ kind: 'git-file', path: s.mockFile.replaceAll('\\', '/') }} />
                </div>
              </Field>
            ) : (
              <>
                <Field label="URL">
                  <VarInput ariaLabel="URL" value={s.url} onChange={(url) => onChange({ ...s, url })} />
                </Field>
                <Field label="Headers" hint="Use {{variables}} for tokens and keys.">
                  <KeyValueEditor rows={s.headers ?? []} onChange={(headers) => onChange({ ...s, headers })} />
                </Field>
                <SignInSettings s={s} saved={saved} version={signIns} onChange={onChange} onSignIn={onSignIn} onSignOut={onSignOut} />
              </>
            )}
            {s.transport !== 'mock' && (
              <Field label="MCP revision" hint="Ask first: the server is asked which revisions it speaks, and 2026-07-28 is used when it offers it. 2025 only: the handshake older servers know, with no question first (for a server that fails on it).">
                <Select className="w-72" aria-label="MCP revision" value={s.protocol ?? ''} onChange={(e) => onChange({ ...s, protocol: (e.target.value || undefined) as McpServerConfig['protocol'] })} data-mcp-protocol>
                  <option value="">{s.transport === 'streamable-http' ? 'Default (ask the server first)' : 'Default (2025 only)'}</option>
                  <option value="auto">Ask the server first</option>
                  <option value="legacy">2025 only</option>
                </Select>
              </Field>
            )}
          </>
        )}
        <p className="text-xs text-muted">Save with Ctrl+S; Connect saves first. To move the server to another collection or folder, drag its row in the sidebar or use Move to in its menu there.</p>
      </div>
    </div>
  );
}

/** Timeline of every JSON-RPC message with direction, method, latency and payloads (spec §12.4). */
function McpTrace({ events, error, server }: { events: McpEvent[]; error?: NormalizedError; server: string }) {
  const [sel, setSel] = useState<McpEvent>();
  const [filter, setFilter] = useState('');
  const endRef = useRef(0);
  const shown = useMemo(() => (filter ? events.filter((e) => e.method.includes(filter) || e.kind.includes(filter)) : events), [events, filter]);
  const t0 = events[0]?.timestamp ?? 0;
  endRef.current = shown.length - 1;
  const spec = useMemo(() => traceOutputSpec(server, shown), [server, shown]);
  // built once per selected event: a new value each render would fold the tree up again on every event that arrives
  const selData = useMemo(
    () => (sel ? JSON.parse(JSON.stringify({ timestamp: new Date(sel.timestamp).toISOString(), direction: sel.direction, method: sel.method, kind: sel.kind, rpcId: sel.rpcId, durationMs: sel.durationMs, request: sel.request, response: sel.response, error: sel.error, metadata: sel.metadata })) : undefined),
    [sel],
  );
  return (
    <Split id="mcp-trace" initial={55}>
      <div className="h-full flex flex-col" data-output="mcp.trace" onKeyDown={treeKeys}>
        {error && <ErrorPane error={error} className="max-h-1/2 shrink-0" />}
        {/* the filter and the count give way first in a narrow pane: the output control at the right end stays whole (K1) */}
        <Bar className="text-xs overflow-clip whitespace-nowrap">
          <OutputBarStart>
            <FilterInput className="w-48" placeholder="Filter method (e.g. tools/call)" label="Filter protocol messages by method" value={filter} onChange={setFilter} />
            <span className="text-muted truncate min-w-0">{plural(shown.length, 'event')}</span>
          </OutputBarStart>
          <OutputActions spec={spec} />
        </Bar>
        <div className="grid grid-cols-[70px_22px_1fr_80px_70px] text-2xs text-muted px-2 py-1 border-b border-line">
          <span>+time</span>
          <span />
          <span>method</span>
          <span>kind</span>
          <span className="text-right">latency</span>
        </div>
        <VirtualList
          className="flex-1"
          items={shown}
          rowHeight={26}
          role="tree"
          label="Protocol trace"
          // the one row (TreeRowShell, without a menu: a message is not an item): click or Enter shows it, ↑ ↓ move, one selected colour
          render={(e) => (
            <TreeRowShell nodeId={`mcp-event:${e.id}`} label={e.method} active={sel?.id === e.id} onClick={() => setSel(e)} onOpen={() => setSel(e)} className="h-full mx-0 rounded-none border-b border-line/50 text-xs">
              <span className="grid grid-cols-[70px_22px_1fr_80px_70px] items-center w-full px-1">
                <span className="tabular-nums text-muted">{((e.timestamp - t0) / 1000).toFixed(3)}s</span>
                {e.direction === 'outgoing' ? <ArrowUpRight size={12} className="text-accent" /> : e.direction === 'incoming' ? <ArrowDownLeft size={12} className="text-ok" /> : <CircleDot size={10} className="text-muted" />}
                <span className={cx('mono truncate', e.kind === 'error' && 'text-bad')}>{e.method}</span>
                <span className={cx(e.kind === 'error' ? 'text-bad' : 'text-muted')}>{e.kind}</span>
                <span className="text-right tabular-nums">{e.durationMs !== undefined ? formatMs(e.durationMs) : ''}</span>
              </span>
            </TreeRowShell>
          )}
        />
      </div>
      <div className="h-full">
        {sel ? (
          <JsonTree data={selData} />
        ) : (
          <Empty title="Select an event" />
        )}
      </div>
    </Split>
  );
}


