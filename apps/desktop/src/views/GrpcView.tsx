import { ArrivalSpark } from '../components/charts';
import { FileCode2, FlaskConical, Plus, RefreshCw, ScanSearch, Send, Sparkles, Square, Terminal, Trash2, Waypoints } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAssistantContext } from '../lib/assistant-context';
import { asError, call, on, type NormalizedError } from '../api';
import { persisted, toastError, useApp } from '../store';
import { NEW_TAB_TITLE, useSingleEditorTab } from '../components/EditorTabs';
import { RequestBreadcrumb } from '../components/RequestBreadcrumb';
import { useLibrary } from '../lib/library';
import { useSaveInCollection } from '../lib/save-in-collection';
import { useIntent, useSaveShortcut, useSendShortcut } from '../hooks';
import { callAsking } from '../lib/ask-values';
import type { KeyValue } from '../types';
import { CodeEditor } from '../components/CodeEditor';
import { KeyValueEditor } from '../components/KeyValueEditor';
import { JsonTree } from '../components/JsonView';
import { VarInput } from '../components/VarInput';
import { Badge, Bar, BAR_CLASS, Button, cx, Empty, Field, IconButton, Input, Segmented, Select, Split, Tabs, Textarea, Toggle, VirtualList } from '../components/ui';
import { ResponseSplit } from '../components/ResponseSplit';
import { pickTextFile } from '../lib/files';
import { useSticky } from '../lib/sticky';
import { useDoc } from '../lib/docs';
import { formatMs, plural } from '../lib/format';
import { LABEL } from '../lib/vocabulary';
import { openRequestMenu } from '../lib/open-request-menu';
import { sameData } from '../lib/same-data';
import { SaveButton } from '../components/SaveButton';
import { ErrorPane } from '../components/Results';
import { KvTable } from '../components/KvTable';
import { saveAsTestFile, saveAsTestMenuItem } from '../lib/save-test';
import { copyQuietly, copyText } from '../lib/clipboard';
import { useExternalChange } from '../lib/external-change';
import { jsonLines, jsonPretty, outputFileName, toCsv } from '@testpion/shared';
import { OutputActions } from '../components/output/OutputFrame';
import { GitMark } from '../components/GitMark';
import type { OutputSpec } from '../components/output/output-core';

interface ProtoFile {
  name: string;
  text: string;
}
interface MethodInfo {
  name: string;
  service: string;
  method: string;
  requestType: string;
  responseType: string;
  clientStreaming: boolean;
  serverStreaming: boolean;
  example: unknown;
  requestSchema?: Record<string, unknown>;
}
interface GrpcResult {
  code: number;
  codeName: string;
  details: string;
  response?: unknown;
  messages?: Array<{ data: unknown; atMs: number }>;
  metadata: Array<[string, string]>;
  trailers: Array<[string, string]>;
  durationMs: number;
  method: string;
  target: string;
  streamStopped?: boolean;
  unresolved?: string[];
}

const drafts = persisted('grpc', {
  target: 'localhost:50051',
  method: '',
  message: '{}',
  metadata: [] as KeyValue[],
  protoFiles: [] as ProtoFile[],
  tls: false,
  /** gRPC-Web (HTTP/1.1 through Envoy or a grpc-web proxy) instead of gRPC. */
  web: false,
  /** The Connect protocol instead of gRPC (never both). */
  connect: false,
  timeoutMs: 30000,
  /** Public certificates (PEM or {{variables}}); the private key is never saved here. */
  ca: undefined as string | undefined,
  cert: undefined as string | undefined,
  /** Descriptors from server reflection (used instead of the proto files while set). */
  descriptorSet: undefined as string | undefined,
  reflectedFrom: undefined as string | undefined,
  /** A {{variable}} holding the client key (the key itself is never stored in the draft). */
  keyRef: undefined as string | undefined,
});

const kind = (m: MethodInfo) => (m.clientStreaming && m.serverStreaming ? 'bidi stream' : m.clientStreaming ? 'client stream' : m.serverStreaming ? 'server stream' : 'unary');

/** The most messages of a live stream kept in the window (the same cap as the WebSocket log). */
const LIVE_CAP = 20_000;

/** A message's one-line text in the stream list: made once per message (not per row per render) and cut to what a row can show. */
const messageLines = new WeakMap<object, string>();
function messageLine(m: { data: unknown }): string {
  let s = messageLines.get(m);
  if (s === undefined) messageLines.set(m, (s = (JSON.stringify(m.data) ?? String(m.data)).slice(0, 400)));
  return s;
}

/** gRPC client: pick a method from .proto files, send a message (or a list, for client streams), see the response live. */
export function GrpcView() {
  // this document's draft (each tab of this editor is its own document)
  const { docId, active } = useDoc();
  const docDrafts = useMemo(() => drafts.forDoc(docId), [docId]);
  const [d, setD] = useState(docDrafts.load);
  const [methods, setMethods] = useState<MethodInfo[]>([]);
  const [protoError, setProtoError] = useState<string>();
  // the gRPC mock of this workspace (one at a time): every method of the proto files, answered with fake typed data
  const [mockAt, setMockAt] = useState<string>();
  useEffect(() => void call<{ address: string } | null>('mock.grpc.status').then((r) => setMockAt(r?.address), () => undefined), []);
  const toggleMock = async () => {
    try {
      if (mockAt) {
        await call('mock.grpc.stop');
        setMockAt(undefined);
        useApp.getState().toast('gRPC mock stopped', 'success');
        return;
      }
      const r = await call<{ address: string; methods: unknown[] }>('mock.grpc.start', { protos: d.protoFiles });
      setMockAt(r.address);
      // (an empty address field: the mock is what there is to call)
      if (!d.target.trim()) set({ target: r.address, tls: false });
      const copied = await copyQuietly(r.address);
      useApp.getState().toast(`gRPC mock running at ${r.address}${copied ? ' (copied)' : ''}: ${plural(r.methods.length, 'method')}, each answered with fake, correctly typed data (plaintext).`, 'success');
    } catch (e) {
      toastError(e, "Couldn't start the mock");
    }
  };
  const [tab, setTab] = useState<'message' | 'metadata' | 'protos' | 'settings'>(() => (docDrafts.load().protoFiles.length ? 'message' : 'protos'));
  const [resTab, setResTab] = useState<'response' | 'metadata' | 'trailers'>('response');
  const [sending, setSending] = useState<string>();
  const [live, setLive] = useState<Array<{ data: unknown; atMs: number }>>([]);
  const [result, setResult] = useState<GrpcResult>();
  const [error, setError] = useState<NormalizedError>();
  const [selected, setSelected] = useState<number>();
  const [editing, setEditing] = useState<number>();
  const [reflecting, setReflecting] = useState(false);
  // saved requests (address, method, message, metadata, service definition, settings) with folders;
  // the client private key is never part of them
  type Saved = Omit<typeof d, 'keyRef'> & { keyRef?: string };
  const saved = useLibrary<Saved>('grpc');
  const [savedId, setSavedId] = useSticky<string | undefined>(`grpc:saved:${docId ?? 'main'}`, undefined, { persist: true });
  const currentSaved = saved.lib.items.find((i) => i.id === savedId);
  // New ▸ gRPC in a collection: the call is saved into that collection
  const [collectionId, setCollectionId] = useSticky<string | undefined>(`grpc:collection:${docId ?? 'main'}`, undefined);
  // … and into the folder it was created in (any kind of request in any folder)
  const [folderId, setFolderId] = useSticky<string | undefined>(`grpc:folder:${docId ?? 'main'}`, undefined);
  // descriptors fetched by reflection aren't an edit (a saved request without protos reflects when opened)
  const comparable = (x: Partial<typeof d>) => JSON.stringify({ ...x, descriptorSet: undefined, reflectedFrom: undefined });
  const saveDialog = useSaveInCollection('Save gRPC call');
  // a saved call without a field (an older or hand-written file) has its default: opening it changes nothing
  const asCompared = (x: Partial<typeof d>) => ({ ...drafts.defaults, ...x, descriptorSet: undefined, reflectedFrom: undefined });
  // (a call never saved is unsaved once it differs from what a new tab starts with)
  const savedDirty = !sameData(asCompared(currentSaved?.data ?? {}), asCompared(d));
  // the saved call changed on disk (a pull, another editor): follow it, or ask when it has unsaved edits (WF-15)
  useExternalChange<Saved>({
    kinds: ['library'],
    items: () => (currentSaved ? [{ key: currentSaved.id, label: currentSaved.name, base: comparable(currentSaved.data), dirty: savedDirty }] : []),
    read: async (keys) => {
      const lib = await saved.reload();
      const it = lib?.items.find((i) => i.id === keys[0]);
      return new Map(it ? [[it.id, { snapshot: comparable(it.data), value: it.data }]] : []);
    },
    take: (_id, data) => {
      setD((x) => ({ ...x, ...data }));
      if (data.keyRef) setKeyText(data.keyRef);
    },
    // the library now holds the new version: the edits stay, and saving replaces it
    keep: () => undefined,
  });
  const openSaved = async (id: string) => {
    const it = await saved.find(id);
    if (!it) return;
    setSavedId(id);
    // the previous request's protos / reflected descriptors must not carry over to this one
    const clean = { ...docDrafts.load(), protoFiles: [] as ProtoFile[], descriptorSet: undefined, reflectedFrom: undefined };
    const next = { ...clean, ...it.data };
    setD(next);
    setKeyText(next.keyRef ?? '');
    setResult(undefined);
    setError(undefined);
    // saved without .proto files: describe the service through server reflection straight away
    if (!next.protoFiles.length && !next.descriptorSet && next.target) void reflect(next, true);
  };
  const saveRequest = async (asNew = false) => {
    if (currentSaved && !asNew) {
      await saved.put({ ...currentSaved, data: d });
      useApp.getState().toast(`Saved "${currentSaved.name}"`, 'success');
      return;
    }
    // every saved request belongs to a collection: the same dialog as a REST request's asks which (and its folder)
    const to = await saveDialog.ask({ name: tabTitle || d.method.split('/').pop() || 'gRPC request', collectionId, folderId });
    if (!to) return;
    setCollectionId(to.collectionId);
    setFolderId(to.folderId);
    setSavedId(await saved.put({ name: to.name, collectionId: to.collectionId, ...(to.folderId ? { folderId: to.folderId } : {}), data: d }));
  };
  // Ctrl+S saves this tab's call (asks for a name the first time)
  useSaveShortcut('grpc', () => void saveRequest());
  // History → open: fill in the address, method, message and metadata
  useIntent('grpc', (p) => {
    if (p?.collectionId && !p.savedId) (setCollectionId(p.collectionId as string), setFolderId(p.folderId as string | undefined));
    if (p?.savedId) return openSaved(p.savedId);
    const r = p?.request as { target?: string; method?: string; message?: string; metadata?: KeyValue[] } | undefined;
    if (!r) return;
    setSavedId(undefined);
    setD((cur) => ({ ...cur, target: r.target ?? cur.target, method: r.method ?? cur.method, message: r.message || cur.message, metadata: r.metadata ?? cur.metadata }));
  });
  // a pasted private key stays in memory; a {{variable}} reference may be kept with the draft
  const [keyText, setKeyText] = useSticky(`grpc:key:${docId ?? 'main'}`, docDrafts.load().keyRef ?? '');
  useEffect(() => set({ keyRef: /^\s*\{\{[^}]+\}\}\s*$/.test(keyText) ? keyText.trim() : undefined }), [keyText]); // eslint-disable-line react-hooks/exhaustive-deps
  const tlsOptions = d.ca?.trim() || d.cert?.trim() || keyText.trim() ? { ca: d.ca, cert: d.cert, key: keyText } : undefined;
  const env = useApp((s) => s.environment);
  // "Ask the assistant" includes the call and its latest result (secrets are hidden by the backend)
  useAssistantContext(
    'grpc',
    useCallback(() => {
      if (!d.target && !d.method) return undefined;
      return {
        label: `gRPC ${d.method.split('/').pop() || '(no method)'} · ${d.target}${result ? ` · ${result.codeName}` : error ? ' · error' : ''}`,
        context: {
          grpc: { target: d.target, method: d.method, message: d.message.slice(0, 4000), metadata: d.metadata, tls: d.tls, protoFiles: d.protoFiles.map((f) => f.name) },
          ...(result ? { result: { code: result.code, codeName: result.codeName, details: result.details, response: result.response, trailers: result.trailers.slice(0, 20), durationMs: result.durationMs } } : {}),
          ...(error ? { error: error.message } : {}),
          ...(protoError ? { protoError } : {}),
        },
      };
    }, [d, result, error, protoError]),
    active,
  );
  const sendingRef = useRef<string | undefined>(undefined);
  sendingRef.current = sending;
  useEffect(() => docDrafts.save(d), [d, docDrafts]);

  // methods follow the proto files (or the reflected descriptors)
  useEffect(() => {
    if (!d.protoFiles.length && !d.descriptorSet) {
      setMethods([]);
      setProtoError(undefined);
      return;
    }
    // (an answer about the files of before must not choose a method of theirs)
    let over = false;
    const t = setTimeout(() => {
      call<MethodInfo[]>('grpc.describe', d.descriptorSet ? { descriptorSet: d.descriptorSet } : { protoFiles: d.protoFiles })
        .then((m) => {
          if (over) return;
          setMethods(m);
          setProtoError(undefined);
          setD((cur) => (cur.method && m.some((x) => x.name === cur.method) ? cur : { ...cur, method: m[0]?.name ?? '' }));
        })
        .catch((e) => !over && setProtoError(asError(e).message));
    }, 300);
    return () => ((over = true), clearTimeout(t));
  }, [d.protoFiles, d.descriptorSet]);

  useEffect(
    () =>
      on<Array<{ id: string; data: unknown; atMs: number }>>('grpc.messages', (items) => {
        const mine = items.filter((i) => i.id === sendingRef.current);
        // a long server stream keeps the last 20,000 messages (the WebSocket log's cap), not everything ever received
        if (mine.length) setLive((l) => [...l, ...mine.map(({ data, atMs }) => ({ data, atMs }))].slice(-LIVE_CAP));
      }),
    [],
  );

  const current = methods.find((m) => m.name === d.method);
  const set = (patch: Partial<typeof d>) => setD((cur) => ({ ...cur, ...patch }));
  const useExample = () => current && set({ message: JSON.stringify(current.clientStreaming ? [current.example] : current.example, null, 2) });

  const addProto = async () => {
    const f = await pickTextFile('.proto');
    if (!f) return;
    set({ protoFiles: [...d.protoFiles.filter((p) => p.name !== f.name), { name: f.name, text: f.text }] });
    setTab('protos');
  };

  /** Where the call is saved (or will be): the variables of that collection and folder are its own. */
  const place = currentSaved ? { collectionId: currentSaved.collectionId, folderId: currentSaved.folderId } : { collectionId, folderId };
  /** Ask the server for its services (gRPC server reflection) instead of using proto files. */
  const reflect = async (from: typeof d = d, quiet = false) => {
    setReflecting(true);
    try {
      const r = await call<{ services: string[]; descriptorSet: string; methods: MethodInfo[] }>('grpc.reflect', { target: from.target, tls: from.tls || undefined, tlsOptions, metadata: from.metadata, environment: env, ...place });
      // keep the method the request was saved with (functional update: the draft may have changed meanwhile)
      setD((cur) => (cur.target === from.target ? { ...cur, descriptorSet: r.descriptorSet, reflectedFrom: from.target } : cur));
      if (!quiet) useApp.getState().toast(`Server reflection: ${plural(r.services.length, 'service')}, ${plural(r.methods.length, 'method')}`, 'success');
      setTab('message');
    } catch (e) {
      toastError(e);
    } finally {
      setReflecting(false);
    }
  };

  const send = async () => {
    if (!current) return;
    const id = `grpc-${Date.now().toString(36)}`;
    setSending(id);
    setLive([]);
    setError(undefined);
    setSelected(undefined);
    try {
      const answered = await callAsking<GrpcResult>('grpc.send', { id, target: d.target, method: d.method, message: d.message, metadata: d.metadata, ...(d.descriptorSet ? { descriptorSet: d.descriptorSet } : { protoFiles: d.protoFiles }), tls: d.tls || undefined, web: d.web || undefined, connect: d.connect || undefined, tlsOptions, timeoutMs: d.timeoutMs, environment: env, ...place }, `gRPC ${d.method}`);
      if (!answered) return;
      const r = answered.result;
      setResult(r);
      setResTab('response');
      if (r.unresolved?.length) useApp.getState().toast(`Unresolved variables: ${r.unresolved.join(', ')}`, 'error');
    } catch (e) {
      setResult(undefined);
      setError(asError(e));
    } finally {
      setSending(undefined);
    }
  };
  const stop = () => sending && call('grpc.cancel', { id: sending });
  // closing the tab ends its call: nothing else could
  useEffect(() => () => void (sendingRef.current && call('grpc.cancel', { id: sendingRef.current }).catch(() => undefined)), []);

  const streamRows = sending ? live : (result?.messages ?? []);
  // the arrival sparkline's times once per change of the stream, not on every render of the view
  const liveTimes = useMemo(() => live.map((m) => m.atMs), [live]);
  const resultTimes = useMemo(() => result?.messages?.map((m) => m.atMs) ?? [], [result?.messages]);
  const selectedData = selected !== undefined ? streamRows[selected]?.data : undefined;
  const statusTone = result ? (result.code === 0 ? 'ok' : result.streamStopped ? 'warn' : 'bad') : 'default';
  const example = useMemo(() => (current ? JSON.stringify(current.example) : ''), [current]);
  // the down arrow of the response: the response, the streamed messages, metadata, trailers, or all of it (the open tab's part first)
  const outputSpec = useMemo<OutputSpec>(() => {
    const method = (result?.method || d.method).split('/').pop() || 'call';
    const name = (part?: string) => outputFileName({ name: ['grpc', method, part].filter(Boolean).join('-'), status: result?.codeName, ext: '' });
    const messages = result?.messages ?? [];
    const response = result ? (result.response !== undefined ? result.response : messages.length ? messages.map((m) => m.data) : null) : null;
    const pairs = (rows: Array<[string, string]>) => rows.map(([name, value]) => ({ name, value }));
    return {
      id: 'grpc.response',
      what: 'gRPC response',
      name: name(),
      environment: env,
      empty: sending ? 'The call is still running' : !result ? 'Invoke the method first' : undefined,
      formats: result
        ? [
            { key: 'response', format: 'json', label: 'Response (JSON)', default: resTab === 'response', build: () => jsonPretty(response) },
            ...(messages.length ? [{ key: 'messages', format: 'jsonl' as const, label: 'Messages (JSON Lines)', fileName: `${name('messages')}.jsonl`, build: () => jsonLines(messages) }] : []),
            { key: 'metadata-json', format: 'json', label: 'Metadata (JSON)', default: resTab === 'metadata', fileName: `${name('metadata')}.json`, build: () => jsonPretty(pairs(result.metadata)) },
            { key: 'metadata-csv', format: 'csv', label: 'Metadata (CSV)', fileName: `${name('metadata')}.csv`, build: () => toCsv([['name', 'value'], ...result.metadata]) },
            { key: 'trailers-json', format: 'json', label: 'Trailers (JSON)', default: resTab === 'trailers', fileName: `${name('trailers')}.json`, build: () => jsonPretty(pairs(result.trailers)) },
            { key: 'trailers-csv', format: 'csv', label: 'Trailers (CSV)', fileName: `${name('trailers')}.csv`, build: () => toCsv([['name', 'value'], ...result.trailers]) },
            {
              key: 'everything',
              format: 'json',
              label: 'Everything (JSON)',
              fileName: `${name('all')}.json`,
              build: () =>
                jsonPretty({
                  target: result.target,
                  method: result.method,
                  status: { code: result.code, codeName: result.codeName, details: result.details },
                  durationMs: result.durationMs,
                  response: result.response,
                  messages,
                  metadata: pairs(result.metadata),
                  trailers: pairs(result.trailers),
                }),
            },
          ]
        : [],
    };
  }, [result, sending, d.method, resTab, env]);

  // this editor's tab in the shared tab strip
  const saveTest = () => {
    let message: unknown = d.message;
    try {
      message = JSON.parse(d.message);
    } catch {
      /* kept as text */
    }
    void saveAsTestFile(`${d.method.split('/').pop() ?? 'gRPC call'} works`, { kind: 'grpc', target: d.target, method: d.method, message, metadata: d.metadata, tls: d.tls, ...(d.web ? { web: true } : {}), ...(d.connect ? { connect: true } : {}) });
  };
  const [tabTitle, setTabTitle] = useSticky<string | undefined>(`grpc:title:${docId ?? 'main'}`, undefined, { persist: true });
  // a new tab is "New gRPC request" (the save dialog suggests the method's name)
  const title = currentSaved?.name ?? tabTitle ?? NEW_TAB_TITLE.grpc;
  // a saved call is renamed in the workspace; a new tab just gets the title
  const renameTabTo = async (name: string) => (currentSaved ? saved.put({ ...currentSaved, name }) : setTabTitle(name));
  useSingleEditorTab('grpc', { title, badge: 'gRPC', badgeClass: 'kind-grpc', item: savedId, dirty: savedDirty, onRenameTo: renameTabTo, onSaveAsTest: d.method ? saveTest : undefined });
  useSendShortcut('grpc', () => current && !sending && void send());
  return (
    <div className="h-full flex flex-col min-w-0">
      <RequestBreadcrumb collectionId={currentSaved?.collectionId ?? collectionId} folderId={currentSaved ? currentSaved.folderId : folderId} folder={currentSaved?.folder} name={title} dirty={savedDirty} onSave={() => void saveRequest()} actions={() => (currentSaved ? openRequestMenu('grpc-call', { kind: 'saved', library: 'grpc', itemId: currentSaved.id }, { name: currentSaved.name, rename: renameTabTo, ...(d.method ? { saveAsTest: saveTest } : {}) }) : [saveAsTestMenuItem(d.method ? saveTest : undefined)])} />
      <div className="flex flex-wrap items-center gap-2 p-2 border-b border-line shrink-0">
        <VarInput
          ariaLabel="gRPC server"
          className="w-72 h-8"
          value={d.target}
          onChange={(target) => set({ target })}
          placeholder="localhost:50051, grpcs://…, or paste a grpcurl command"
          onPasteText={(text) => {
            if (!/^\s*grpcurl(\.exe)?\s/.test(text)) return false;
            void call<{ target: string; method?: string; message?: string; metadata: Array<{ key: string; value: string }>; tls: boolean; protoFiles: string[]; timeoutMs?: number }>('grpc.parseGrpcurl', { text }).then(
              (g) => {
                set({ target: g.target, tls: g.tls, ...(g.method ? { method: g.method } : {}), ...(g.message ? { message: g.message } : {}), metadata: g.metadata.map((m) => ({ ...m, enabled: true })), ...(g.timeoutMs ? { timeoutMs: g.timeoutMs } : {}) });
                useApp.getState().toast(g.protoFiles.length ? `Filled in from grpcurl. Load the proto files it uses: ${g.protoFiles.join(', ')}` : 'Filled in from grpcurl (the methods come from server reflection)', 'success');
              },
              (e) => toastError(e),
            );
            return true;
          }}
        />
        <Select className="h-8 flex-1 min-w-40 mono text-xs" aria-label="Method" value={d.method} onChange={(e) => set({ method: e.target.value })} disabled={!methods.length}>
          {!methods.length && <option value="">Add a .proto file or use server reflection to choose a method</option>}
          {methods.map((m) => (
            <option key={m.name} value={m.name}>
              {m.name} ({kind(m)})
            </option>
          ))}
        </Select>
        {sending ? (
          <Button variant="danger" icon={<Square size={12} />} onClick={stop}>
            Stop
          </Button>
        ) : (
          <Button variant="primary" icon={<Send size={13} />} disabled={!current} reason="Choose a method first" title="Invoke (Ctrl+Enter)" onClick={() => void send()}>
            Invoke
          </Button>
        )}
        <IconButton
          label={LABEL.copyGrpcurl}
          disabled={!d.method}
          reason="Choose a method first"
          onClick={() =>
            void call<string>('grpc.grpcurl', { target: d.target, method: d.method, message: d.message, metadata: d.metadata, tls: d.tls, protoFiles: d.descriptorSet ? [] : d.protoFiles.map((f) => f.name), timeoutMs: d.timeoutMs, environment: env, ...place })
              .then((cmd) => copyText(cmd, 'as grpcurl'), (e) => toastError(e))
          }
        >
          <Terminal />
        </IconButton>
        <SaveButton saved={!!currentSaved} dirty={savedDirty} onSave={saveRequest} />
      </div>
      <div className="flex-1 min-h-0">
        <ResponseSplit id="grpc-main" initialSide={45}>
          <div className="h-full flex flex-col min-h-0">
            <Tabs label="Request"
              value={tab}
              onChange={setTab}
              tabs={[
                { id: 'message', label: current?.clientStreaming ? 'Messages' : 'Message' },
                { id: 'metadata', label: 'Metadata', badge: d.metadata.length },
                { id: 'protos', label: d.descriptorSet ? 'Service Definition' : 'Proto Files', badge: d.descriptorSet ? undefined : d.protoFiles.length },
                { id: 'settings', label: 'Settings' },
              ]}
            />
            {tab === 'message' && (
              <>
                <Bar className="text-xs text-muted">
                  {current ? (
                    <span className="truncate mono">
                      {current.requestType} → {current.responseType}
                    </span>
                  ) : (
                    <span>Choose a method</span>
                  )}
                  {current?.clientStreaming && <span>· a JSON list, one item per message</span>}
                  <Button size="sm" variant="ghost" className="ml-auto" icon={<Sparkles size={12} />} disabled={!current} reason="Choose a method first" title={example} onClick={useExample}>
                    Example
                  </Button>
                </Bar>
                <div className="flex-1 min-h-0">
                  <CodeEditor language="json" value={d.message} onChange={(message) => set({ message })} path={`grpc-message/${d.method || 'none'}.json`} jsonSchema={current?.requestSchema} />
                </div>
              </>
            )}
            {tab === 'metadata' && (
              <div className="flex-1 min-h-0 overflow-auto p-2">
                <KeyValueEditor rows={d.metadata} onChange={(metadata) => set({ metadata })} keyPlaceholder="Key (e.g. authorization)" />
                <p className="text-xs text-muted mt-2">Values support {'{{variables}}'}; keep tokens in secret environment variables.</p>
              </div>
            )}
            {tab === 'protos' && (
              <div className="flex-1 min-h-0 flex flex-col">
                <div className="flex flex-wrap items-center gap-2 px-3 min-h-10 py-1.5 border-b border-line shrink-0 text-sm">
                  <ScanSearch size={14} className="text-muted shrink-0" />
                  {d.descriptorSet ? (
                    <>
                      <span className="truncate">
                        Using <b>server reflection</b> from <span className="mono">{d.reflectedFrom}</span>
                      </span>
                      <Button size="sm" variant="ghost" className="ml-auto" icon={<RefreshCw size={12} />} loading={reflecting} onClick={() => void reflect()}>
                        Refresh
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => set({ descriptorSet: undefined, reflectedFrom: undefined })}>
                        Use proto files
                      </Button>
                    </>
                  ) : (
                    <>
                      <span className="text-muted">No proto files? If the server offers reflection, it can describe itself.</span>
                      <Button size="sm" className="ml-auto" icon={<ScanSearch size={12} />} loading={reflecting} disabled={!d.target.trim()} reason="Enter the server address first" onClick={() => void reflect()}>
                        Use server reflection
                      </Button>
                    </>
                  )}
                </div>
                <div className={cx(BAR_CLASS, d.descriptorSet && 'opacity-50 pointer-events-none')}>
                  <Button size="sm" icon={<FileCode2 size={12} />} onClick={() => void addProto()}>
                    Add .proto file
                  </Button>
                  <Button size="sm" variant="ghost" icon={<Plus size={12} />} onClick={() => (set({ protoFiles: [...d.protoFiles, { name: `service${d.protoFiles.length || ''}.proto`, text: 'syntax = "proto3";\n\npackage example.v1;\n' }] }), setEditing(d.protoFiles.length))}>
                    New
                  </Button>
                  <Button
                    size="sm"
                    variant={mockAt ? 'soft' : 'ghost'}
                    icon={<FlaskConical size={12} />}
                    disabled={!mockAt && !d.protoFiles.length}
                    reason="Add the proto files of the service first"
                    title={mockAt ? `Mock running at ${mockAt}: click to stop` : 'Serve every method of these files on localhost with fake, correctly typed data'}
                    onClick={() => void toggleMock()}
                    data-grpc-mock={mockAt ?? ''}
                  >
                    {mockAt ? `Mock on · ${mockAt}` : 'Mock'}
                  </Button>
                  <span className="text-xs text-muted ml-auto flex items-center gap-2">
                    <GitMark to={{ section: 'proto' }} />
                    {plural(methods.length, 'method')}
                  </span>
                </div>
                {protoError && <div className="px-3 py-2 text-xs text-bad border-b border-line shrink-0 max-h-1/2 overflow-auto">{protoError}</div>}
                {d.descriptorSet ? (
                  <div className="p-3 text-sm text-muted flex flex-col gap-1 overflow-auto">
                    {[...new Set(methods.map((m) => m.service))].map((svc) => (
                      <div key={svc}>
                        <div className="mono text-fg">{svc}</div>
                        {methods
                          .filter((m) => m.service === svc)
                          .map((m) => (
                            <div key={m.name} className="pl-4 mono text-xs">
                              {m.method} <span className="text-muted">({kind(m)})</span>
                            </div>
                          ))}
                      </div>
                    ))}
                  </div>
                ) : !d.protoFiles.length ? (
                  <Empty
                    icon={<Waypoints size={26} />}
                    title="Describe the service with .proto files"
                    actions={[
                      { label: 'Add .proto file…', icon: <FileCode2 size={13} />, onClick: () => void addProto() },
                      { label: 'Use server reflection', icon: <ScanSearch size={13} />, loading: reflecting, disabled: !d.target.trim(), title: d.target.trim() ? undefined : 'Enter the server address first', onClick: () => void reflect() },
                    ]}
                  >
                    Add the service's .proto file and the files it imports. Imports are matched by path, so name each file as the import statement does (e.g. <span className="mono">vet/v1/common.proto</span>). Google's well-known types are built in.
                  </Empty>
                ) : (
                  <div className="flex-1 min-h-0 flex flex-col">
                    <div className="shrink-0 max-h-40 overflow-auto border-b border-line">
                      {d.protoFiles.map((f, i) => (
                        <div key={i} className={cx('group flex items-center gap-2 px-3 h-8 text-sm cursor-pointer hover:bg-hover', editing === i && 'bg-accent-soft')} onClick={() => setEditing(i)}>
                          <FileCode2 size={13} className="text-muted shrink-0" />
                          <Input className="h-6 min-h-6 mono text-xs flex-1" value={f.name} aria-label="Import path" onChange={(e) => set({ protoFiles: d.protoFiles.map((p, j) => (j === i ? { ...p, name: e.target.value } : p)) })} />
                          <GitMark to={{ kind: 'git-file', path: `protos/${f.name}` }} />
                          <IconButton label="Remove file" className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100" onClick={(e) => (e.stopPropagation(), set({ protoFiles: d.protoFiles.filter((_, j) => j !== i) }), setEditing(undefined))}>
                            <Trash2 />
                          </IconButton>
                        </div>
                      ))}
                    </div>
                    <div className="flex-1 min-h-0">
                      {editing !== undefined && d.protoFiles[editing] ? (
                        <CodeEditor language="proto" path={`proto-${editing}`} value={d.protoFiles[editing]!.text} onChange={(text) => set({ protoFiles: d.protoFiles.map((p, j) => (j === editing ? { ...p, text } : p)) })} />
                      ) : (
                        <Empty title="Select a file to view or edit it" />
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}
            {tab === 'settings' && (
              <div className="flex-1 min-h-0 overflow-auto p-3 flex flex-col gap-3 *:shrink-0 *:max-w-md">
                <Toggle checked={d.tls} onChange={(v) => set({ tls: v })} label="Use TLS (also on with a grpcs:// address)" />
                <Field label="Protocol">
                  <Segmented
                    label="Protocol"
                    value={d.connect ? 'connect' : d.web ? 'web' : 'grpc'}
                    onChange={(p) => set({ web: p === 'web', connect: p === 'connect' })}
                    options={[
                      { value: 'grpc', label: 'gRPC', title: 'HTTP/2, every kind of method' },
                      { value: 'web', label: 'gRPC-Web', title: "As a browser calls it: one HTTP/1.1 POST per call, through Envoy's grpc_web filter or a grpc-web proxy. Unary and server-streaming methods" },
                      { value: 'connect', label: 'Connect', title: 'The Connect protocol (connectrpc.com): plain HTTP. Unary, server-streaming and client-streaming methods' },
                    ]}
                  />
                </Field>
                {(d.web || d.connect) && <p className="text-xs text-muted -mt-2">The address may be an http(s):// URL with a path. Needs the .proto files: server reflection works over gRPC only.</p>}
                <Field label="Deadline (ms)">
                  <Input type="number" value={d.timeoutMs} onChange={(e) => set({ timeoutMs: Number(e.target.value) || 30000 })} />
                </Field>
                <div className="text-sm font-medium mt-2">Certificates</div>
                <p className="text-xs text-muted -mt-2">For servers with a private CA, or that require a client certificate (mutual TLS). PEM text, or a {'{{variable}}'} that holds it. Setting any of them turns TLS on.</p>
                {(
                  [
                    ['ca', 'CA certificate', 'Trusted CA (default: the system CAs)'],
                    ['cert', 'Client certificate', 'For mutual TLS'],
                  ] as const
                ).map(([k, label, hint]) => (
                  <Field key={k} label={label} hint={hint}>
                    <div className="flex gap-2">
                      <Textarea className="field mono text-xs min-h-16 flex-1" placeholder="-----BEGIN CERTIFICATE-----" value={d[k] ?? ''} onChange={(e) => set({ [k]: e.target.value } as Partial<typeof d>)} />
                      <Button size="sm" onClick={() => void pickTextFile('.pem,.crt,.cer').then((f) => f && set({ [k]: f.text } as Partial<typeof d>))}>
                        Load…
                      </Button>
                    </div>
                  </Field>
                ))}
                <Field label="Client private key" hint="Not saved with the draft (it's a secret): keep it in a secret environment variable and enter {{clientKey}}, or paste it for this session only.">
                  <div className="flex gap-2">
                    <Textarea className="field mono text-xs min-h-16 flex-1" placeholder="{{clientKey}} or -----BEGIN PRIVATE KEY-----" value={keyText} onChange={(e) => setKeyText(e.target.value)} />
                    <Button size="sm" onClick={() => void pickTextFile('.pem,.key').then((f) => f && setKeyText(f.text))}>
                      Load…
                    </Button>
                  </div>
                </Field>
              </div>
            )}
          </div>
          <div className="h-full flex flex-col min-h-0">
            {error ? (
              <ErrorPane error={error} context={{ target: d.target, method: d.method }} />
            ) : !result && !sending ? (
              <Empty icon={<Waypoints size={28} />} title="Invoke a method to see the response">
                Unary, server-streaming, client-streaming and bidirectional methods are supported. Streamed responses appear as they arrive.
              </Empty>
            ) : (
              <>
                <Bar className="text-sm">
                  {sending ? (
                    <>
                      <Badge tone="accent">{live.length ? `receiving · ${live.length}` : 'calling…'}</Badge>
                      <ArrivalSpark times={liveTimes} />
                    </>
                  ) : (
                    result && (
                      <>
                        <Badge tone={statusTone}>
                          {result.code} {result.codeName}
                        </Badge>
                        <span className="text-muted">
                          Time <span className="text-fg tabular-nums">{formatMs(result.durationMs)}</span>
                        </span>
                        {result.messages && <span className="text-muted">{plural(result.messages.length, 'message')}</span>}
                        {result.messages && <ArrivalSpark times={resultTimes} />}
                        {result.details && <span className="text-muted truncate">{result.details}</span>}
                      </>
                    )
                  )}
                </Bar>
                <Tabs label="Response"
                  value={resTab}
                  onChange={setResTab}
                  tabs={[
                    { id: 'response', label: current?.serverStreaming ? 'Messages' : 'Response' },
                    { id: 'metadata', label: 'Metadata', badge: result?.metadata.length },
                    { id: 'trailers', label: 'Trailers', badge: result?.trailers.length },
                  ]}
                  right={<OutputActions spec={outputSpec} />}
                />
                <div className="flex-1 min-h-0 flex flex-col" data-output="grpc.response">
                  {resTab === 'response' &&
                    (streamRows.length || current?.serverStreaming ? (
                      <Split id="grpc-stream" direction="vertical" initial={55}>
                        <VirtualList
                          className="h-full"
                          items={streamRows}
                          rowHeight={28}
                          scrollToIndex={sending ? streamRows.length - 1 : undefined}
                          render={(m, i) => (
                            <button type="button" onClick={() => setSelected(i)} className={cx('w-full h-full flex items-center gap-3 px-3 text-xs border-b border-line/60 text-left hover:bg-hover', i === selected && 'bg-accent-soft')}>
                              <span className="tabular-nums text-muted w-16 shrink-0">{(m.atMs / 1000).toFixed(2)} s</span>
                              <span className="truncate mono">{messageLine(m)}</span>
                            </button>
                          )}
                        />
                        <div className="h-full overflow-auto">{selectedData !== undefined ? <JsonTree data={selectedData} /> : <Empty title="Select a message" />}</div>
                      </Split>
                    ) : result?.response !== undefined ? (
                      <div className="flex-1 overflow-auto">
                        <JsonTree data={result.response} />
                      </div>
                    ) : (
                      <Empty title={result && result.code !== 0 ? `${result.codeName}: ${result.details || 'no details'}` : 'No response message'} />
                    ))}
                  {resTab !== 'response' && result && (
                    (resTab === 'metadata' ? result.metadata : result.trailers).length ? (
                      <KvTable rows={resTab === 'metadata' ? result.metadata : result.trailers} />
                    ) : (
                      <Empty title={`No ${resTab}`} />
                    )
                  )}
                </div>
              </>
            )}
          </div>
        </ResponseSplit>
      </div>
      {saveDialog.modal}
    </div>
  );
}
