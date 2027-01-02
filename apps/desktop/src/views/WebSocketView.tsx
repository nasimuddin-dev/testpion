import { CodeBlock } from '../components/CodeBlock';
import { ArrowDownLeft, ArrowUpRight, BookmarkPlus, FlaskConical, Info, ListTree, Plug, Plus, Send, Trash2, Unplug, X } from 'lucide-react';
import { WsMockDialog } from '../components/WsMockDialog';
import { useCallback, useEffect, useRef, useState, useMemo } from 'react';
import { useAssistantContext } from '../lib/assistant-context';
import { asError, call, on } from '../api';
import { persisted, promptText, toastError, useApp } from '../store';
import { NEW_TAB_TITLE, useSingleEditorTab } from '../components/EditorTabs';
import { RequestBreadcrumb } from '../components/RequestBreadcrumb';
import { useLibrary } from '../lib/library';
import { useSaveInCollection } from '../lib/save-in-collection';
import { useSticky } from '../lib/sticky';
import { useDoc } from '../lib/docs';
import { useIntent, useSaveShortcut } from '../hooks';
import type { KeyValue } from '../types';
import { CodeEditor } from '../components/CodeEditor';
import { KeyValueEditor } from '../components/KeyValueEditor';
import { JsonTree } from '../components/JsonView';
import { VarInput } from '../components/VarInput';
import { Badge, Button, cx, Empty, FilterInput, IconButton, Input, Segmented, Select, Split, Tabs, Toggle, VirtualList } from '../components/ui';
import { MessageRate } from '../components/MessageRate';
import { saveAsTestFile, saveAsTestMenuItem } from '../lib/save-test';
import { useExternalChange } from '../lib/external-change';
import { jsonLines, jsonPretty, outputFileName, parseJsonForView, toCsv } from '@testpion/shared';
import { OutputHeader } from '../components/output/OutputFrame';
import type { OutputSpec } from '../components/output/output-core';
import { SaveButton } from '../components/SaveButton';
import { sameData } from '../lib/same-data';
import { openRequestMenu } from '../lib/open-request-menu';

interface WsMessage {
  id: string;
  time: number;
  direction: 'sent' | 'received' | 'system';
  data: string;
  size: number;
  binary?: boolean;
  /** Socket.IO: the event name, and whether this is an acknowledgement. */
  event?: string;
  ack?: boolean;
  /** MQTT: the topic, QoS and retained flag. */
  topic?: string;
  qos?: number;
  retain?: boolean;
  /** Kafka: the key, partition, offset and headers. */
  key?: string;
  partition?: number;
  offset?: string;
  headers?: Record<string, string>;
}

/** What came while a connection was being made, by session. */
interface Early {
  messages: Array<{ id: string; message: WsMessage }>;
  closed: Set<string>;
}

type Qos = 0 | 1 | 2;

type Draft = {
  url: string;
  protocols: string;
  headers: KeyValue[];
  message: string;
  /** Plain WebSocket, a Socket.IO server (events with JSON arguments, acknowledgements), an MQTT broker or a Kafka cluster. */
  mode?: 'websocket' | 'socketio' | 'mqtt' | 'kafka';
  event?: string;
  ack?: boolean;
  /** Socket.IO endpoint path (default /socket.io) and handshake auth payload (JSON). */
  path?: string;
  auth?: string;
  /** Messages kept with the connection, to send again (Socket.IO: with their event; MQTT: with their topic). */
  savedMessages?: Array<{ name: string; message: string; event?: string; topic?: string }>;
  /** MQTT: topic to publish to, QoS, retained flag, topic filters subscribed on connect, and login. */
  topic?: string;
  qos?: Qos;
  retain?: boolean;
  subscriptions?: Array<{ topic: string; qos: Qos }>;
  clientId?: string;
  username?: string;
  /** Only a {{variable}} reference is kept; a typed password lives in memory until the app closes. */
  password?: string;
  mqttVersion?: 4 | 5;
  /** Kafka: the key and headers of the message to produce, the topics read on connect (and from the beginning), the consumer group, SASL. */
  key?: string;
  kafkaHeaders?: KeyValue[];
  reads?: Array<{ topic: string; fromBeginning?: boolean }>;
  groupId?: string;
  mechanism?: 'plain' | 'scram-sha-256' | 'scram-sha-512';
};
const hostOf = (url: string) => url.replace(/^(wss?|https?|mqtts?|kafkas?):\/\//, '').split(/[/?#,]/)[0] || 'Connection';
/** What is written to drafts and saved connections: never a typed-in MQTT password. */
const persistable = (d: Draft): Draft => (d.password && !/^\s*\{\{[^}]+\}\}\s*$/.test(d.password) ? { ...d, password: undefined } : d);
const MODES = [
  { id: 'websocket', label: 'WebSocket' },
  { id: 'socketio', label: 'Socket.IO' },
  { id: 'mqtt', label: 'MQTT' },
  { id: 'kafka', label: 'Kafka' },
] as const;

// a new connection starts empty: a {{variable}} here would be "not defined" in most workspaces (the placeholder shows the format)
const NEW_DRAFT: Draft = { url: '', protocols: '', headers: [] as KeyValue[], message: '{\n  "type": "ping"\n}' };
const drafts = persisted<Draft>('websocket', NEW_DRAFT);

export function WebSocketView() {
  // this document's draft (each tab of this editor is its own document)
  const { docId, active } = useDoc();
  const docDrafts = useMemo(() => drafts.forDoc(docId), [docId]);
  const [d, setD] = useState(docDrafts.load);
  const [session, setSession] = useState<string>();
  const [status, setStatus] = useState<'closed' | 'connecting' | 'open'>('closed');
  const [messages, setMessages] = useState<WsMessage[]>([]);
  const [selected, setSelected] = useState<WsMessage>();
  const [filter, setFilter] = useState('');
  const [tab, setTab] = useState<'message' | 'headers' | 'auth' | 'subscriptions' | 'connection'>('message');
  const sio = d.mode === 'socketio';
  const [mocking, setMocking] = useState(false);
  const mqtt = d.mode === 'mqtt';
  const kafka = d.mode === 'kafka';
  const [newSub, setNewSub] = useState<{ topic: string; qos: Qos }>({ topic: '', qos: 0 });
  const [newRead, setNewRead] = useState<{ topic: string; fromBeginning: boolean }>({ topic: '', fromBeginning: true });
  const [clusterTopics, setClusterTopics] = useState<Array<{ name: string; partitions: number }>>();
  const env = useApp((s) => s.environment);
  // "Ask the assistant" includes the connection and its latest messages (secrets are hidden by the backend)
  useAssistantContext(
    'websocket',
    useCallback(() => {
      if (!d.url) return undefined;
      return {
        label: `${d.mode === 'kafka' ? 'Kafka' : d.mode === 'mqtt' ? 'MQTT' : d.mode === 'socketio' ? 'Socket.IO' : 'WebSocket'} ${d.url} · ${status}`,
        context: {
          connection: { mode: d.mode, url: d.url, status, protocols: d.protocols },
          latestMessages: messages.slice(-20).map((m) => ({ direction: m.direction, event: m.event, data: m.data.slice(0, 600) })),
        },
      };
    }, [d, status, messages]),
    active,
  );
  // saved connections (URL, subprotocols, handshake headers, message) with folders
  const saved = useLibrary<Draft>('websocket');
  const [savedId, setSavedId] = useSticky<string | undefined>(`ws:saved:${docId ?? 'main'}`, undefined, { persist: true });
  const current = saved.lib.items.find((i) => i.id === savedId);
  // New ▸ WebSocket in a collection: the connection is saved into that collection
  const [collectionId, setCollectionId] = useSticky<string | undefined>(`ws:collection:${docId ?? 'main'}`, undefined);
  // … and into the folder it was created in (any kind of request in any folder)
  const [folderId, setFolderId] = useSticky<string | undefined>(`ws:folder:${docId ?? 'main'}`, undefined);
  const saveDialog = useSaveInCollection('Save connection');
  // a saved connection without a field (an older or hand-written file) has its default: opening it changes nothing
  // (one never saved is unsaved once something was typed: which protocol the tab is for does not count)
  const dirty = current ? !sameData({ ...NEW_DRAFT, ...current.data }, persistable(d)) : !sameData(NEW_DRAFT, { ...persistable(d), mode: undefined });
  // the saved connection changed on disk (a pull, another editor): follow it, or ask when it has unsaved edits (WF-15)
  useExternalChange<Draft>({
    kinds: ['library'],
    items: () => (current ? [{ key: current.id, label: current.name, base: JSON.stringify(current.data), dirty }] : []),
    read: async (keys) => {
      const lib = await saved.reload();
      const it = lib?.items.find((i) => i.id === keys[0]);
      return new Map(it ? [[it.id, { snapshot: JSON.stringify(it.data), value: it.data }]] : []);
    },
    take: (_id, data) => setD((x) => ({ ...x, ...data })),
    keep: () => undefined,
  });
  const open = async (id: string) => {
    const it = await saved.find(id);
    if (!it) return;
    setSavedId(id);
    setD({ ...docDrafts.load(), ...it.data });
  };
  // global search → open a saved connection
  useIntent('websocket', (p) => {
    if (p?.collectionId && !p.savedId) (setCollectionId(p.collectionId as string), setFolderId(p.folderId as string | undefined));
    // New Socket.IO request / MQTT request / Kafka connection of a collection or folder: the new tab starts as that kind
    const mode = p?.mode;
    if (!p?.savedId && (mode === 'websocket' || mode === 'socketio' || mode === 'mqtt' || mode === 'kafka')) setD((x) => ({ ...x, mode }));
    if (p?.savedId) void open(p.savedId);
    // a connection from History: its address in a new tab
    const r = p?.request as { url?: string } | undefined;
    if (!p?.savedId && typeof r?.url === 'string') (setSavedId(undefined), setD({ ...docDrafts.load(), url: r.url }));
  });
  const save = async (asNew = false) => {
    if (current && !asNew) {
      await saved.put({ ...current, data: persistable(d) });
      useApp.getState().toast(`Saved "${current.name}"`, 'success');
      return;
    }
    // every saved request belongs to a collection: the same dialog as a REST request's asks which (and its folder)
    const to = await saveDialog.ask({ name: tabTitle || hostOf(d.url), collectionId, folderId });
    if (!to) return;
    setCollectionId(to.collectionId);
    setFolderId(to.folderId);
    setSavedId(await saved.put({ name: to.name, collectionId: to.collectionId, ...(to.folderId ? { folderId: to.folderId } : {}), data: persistable(d) }));
  };
  // Ctrl+S saves this tab's connection (asks for a name the first time)
  useSaveShortcut('websocket', () => void save());
  const sessionRef = useRef<string | undefined>(undefined);
  sessionRef.current = session;
  // closing the tab closes its connection, also one still being made (every open tab stays mounted)
  const closer = useRef<() => void>(undefined);
  const gone = useRef(false);
  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
      closer.current?.();
    };
  }, []);
  useEffect(() => docDrafts.save(persistable(d)), [d, docDrafts]);
  // while it connects: what came for a session this tab may be about to get (a server that greets, or hangs up, at once is
  // faster than the answer with the session's id)
  const early = useRef<Early | undefined>(undefined);
  useEffect(() => {
    const a = on<Array<{ id: string; message: WsMessage }>>('wsock.messages', (items) => {
      const mine = items.filter((i) => i.id === sessionRef.current).map((i) => i.message);
      if (mine.length) setMessages((m) => [...m, ...mine].slice(-20000));
      if (early.current) early.current.messages = [...early.current.messages, ...items.filter((i) => i.id !== sessionRef.current)].slice(-20000);
    });
    const b = on<{ id: string; status: 'closed' | 'open' | 'connecting' }>('wsock.status', (p) => {
      if (p.id === sessionRef.current) setStatus(p.status);
      else if (p.status === 'closed') early.current?.closed.add(p.id);
    });
    return () => {
      a();
      b();
    };
  }, []);
  const connect = async () => {
    setStatus('connecting');
    // the variables of the collection and folder it is saved in are its own
    const place = current ? { collectionId: current.collectionId, folderId: current.folderId } : { collectionId, folderId };
    const waiting: Early = { messages: [], closed: new Set() };
    early.current = waiting;
    try {
      const r = kafka
        ? await call<{ id: string }>('kafka.connect', { url: d.url, clientId: d.clientId || undefined, groupId: d.groupId || undefined, username: d.username || undefined, password: d.password || undefined, mechanism: d.mechanism, reads: d.reads ?? [], environment: env, ...place })
        : mqtt
        ? await call<{ id: string }>('mqtt.connect', { url: d.url, clientId: d.clientId || undefined, username: d.username || undefined, password: d.password || undefined, protocolVersion: d.mqttVersion ?? 4, subscriptions: d.subscriptions ?? [], environment: env, ...place })
        : sio
          ? await call<{ id: string }>('sio.connect', { url: d.url, path: d.path || undefined, headers: d.headers, auth: d.auth, environment: env, ...place })
          : await call<{ id: string }>('wsock.connect', { url: d.url, protocols: d.protocols ? d.protocols.split(',').map((s) => s.trim()) : undefined, headers: d.headers, environment: env, ...place });
      sessionRef.current = r.id;
      const close = kafka ? 'kafka.close' : mqtt ? 'mqtt.close' : sio ? 'sio.close' : 'wsock.close';
      closer.current = () => void call(close, { id: r.id }).catch(() => undefined);
      if (gone.current) return closer.current();
      setSession(r.id);
      const before = waiting.messages.filter((i) => i.id === r.id).map((i) => i.message);
      if (before.length) setMessages((m) => [...m, ...before].slice(-20000));
      setStatus(waiting.closed.has(r.id) ? 'closed' : 'open');
    } catch (e) {
      setStatus('closed');
      const err = asError(e);
      const text = `Could not connect: ${err.message || 'the connection failed'}${err.suggestions?.length ? `\n${err.suggestions.map((s) => `→ ${s}`).join('\n')}` : ''}`;
      // the reason stays in the message list (a toast disappears)
      const line: WsMessage = { id: `err-${Date.now()}`, time: Date.now(), direction: 'system', data: text, size: text.length };
      setMessages((m) => [...m, line]);
      setSelected(line);
      toastError(e, 'Could not connect');
    } finally {
      early.current = undefined;
    }
  };
  // saved messages: pick one into the editor, save the current one under a name, delete one
  const [pickedMessage, setPickedMessage] = useState('');
  const saveMessage = async () => {
    const name = (await promptText('Save message', { message: 'Name', value: pickedMessage || (sio ? d.event : mqtt || kafka ? d.topic : '') || 'Message', okLabel: 'Save' }))?.trim();
    if (!name) return;
    const others = (d.savedMessages ?? []).filter((m) => m.name !== name);
    setD({ ...d, savedMessages: [...others, { name, message: d.message, ...(sio ? { event: d.event } : {}), ...(mqtt || kafka ? { topic: d.topic } : {}) }] });
    setPickedMessage(name);
    useApp.getState().toast(current ? `Saved message "${name}". Save the connection to keep it.` : `Saved message "${name}" (kept with this draft; save the connection to keep it with the connection)`, 'success');
  };
  const pickMessage = (name: string) => {
    setPickedMessage(name);
    const m = d.savedMessages?.find((x) => x.name === name);
    if (m) setD({ ...d, message: m.message, ...(m.event !== undefined ? { event: m.event } : {}), ...(m.topic !== undefined ? { topic: m.topic } : {}) });
  };
  const deleteMessage = () => {
    if (!pickedMessage) return;
    setD({ ...d, savedMessages: (d.savedMessages ?? []).filter((m) => m.name !== pickedMessage) });
    setPickedMessage('');
  };
  const disconnect = () => session && call(kafka ? 'kafka.close' : mqtt ? 'mqtt.close' : sio ? 'sio.close' : 'wsock.close', { id: session }).then(() => setStatus('closed'));
  const send = () =>
    session &&
    (kafka
      ? call('kafka.produce', { id: session, topic: d.topic ?? '', value: d.message, key: d.key || undefined, headers: d.kafkaHeaders ?? [], environment: env })
      : mqtt
      ? call('mqtt.publish', { id: session, topic: d.topic ?? '', payload: d.message, qos: d.qos ?? 0, retain: !!d.retain, environment: env })
      : sio
        ? call('sio.emit', { id: session, event: d.event ?? '', args: d.message, ack: !!d.ack, environment: env })
        : call('wsock.send', { id: session, data: d.message, environment: env })
    ).catch((e) => toastError(e));
  // MQTT subscriptions: kept with the connection and subscribed on connect; changes apply at once while connected
  const addSubscription = async () => {
    const topic = newSub.topic.trim();
    if (!topic) return;
    if (session && status === 'open') {
      try {
        await call('mqtt.subscribe', { id: session, topic, qos: newSub.qos, environment: env });
      } catch (e) {
        toastError(e);
        return;
      }
    }
    setD({ ...d, subscriptions: [...(d.subscriptions ?? []).filter((s) => s.topic !== topic), { topic, qos: newSub.qos }] });
    setNewSub({ topic: '', qos: newSub.qos });
  };
  const removeSubscription = (topic: string) => {
    if (session && status === 'open') void call('mqtt.unsubscribe', { id: session, topic, environment: env }).catch((e) => toastError(e));
    setD({ ...d, subscriptions: (d.subscriptions ?? []).filter((s) => s.topic !== topic) });
  };
  // Kafka topics: kept with the connection and read on connect; changes apply at once while connected
  const addRead = async () => {
    const topic = newRead.topic.trim();
    if (!topic) return;
    if (session && status === 'open') {
      try {
        await call('kafka.read', { id: session, topic, fromBeginning: newRead.fromBeginning, environment: env });
      } catch (e) {
        toastError(e);
        return;
      }
    }
    setD({ ...d, reads: [...(d.reads ?? []).filter((r) => r.topic !== topic), { topic, fromBeginning: newRead.fromBeginning }] });
    setNewRead({ topic: '', fromBeginning: newRead.fromBeginning });
  };
  const removeRead = (topic: string) => {
    if (session && status === 'open') void call('kafka.stopReading', { id: session, topic, environment: env }).catch((e) => toastError(e));
    setD({ ...d, reads: (d.reads ?? []).filter((r) => r.topic !== topic) });
  };
  const listClusterTopics = () =>
    session && void call<Array<{ name: string; partitions: number }>>('kafka.topics', { id: session }).then(setClusterTopics, (e) => toastError(e));
  const [direction, setDirection] = useState<'all' | 'sent' | 'received'>('all');
  // filtered once per change of the log or the filter, not on every keystroke in the composer (the log holds up to 20,000)
  const shown = useMemo(() => {
    const needle = filter.toLowerCase();
    return direction === 'all' && !needle ? messages : messages.filter((m) => (direction === 'all' || m.direction === direction) && (!needle || `${m.topic ?? ''} ${m.event ?? ''} ${m.data}`.toLowerCase().includes(needle)));
  }, [messages, direction, filter]);
  // the down arrow of the message log: every kept message (not only the filtered ones)
  const logSpec = useMemo<OutputSpec>(() => {
    const iso = (t: number) => new Date(t).toISOString();
    const hasTopic = messages.some((m) => m.topic !== undefined);
    const hasEvent = messages.some((m) => m.event !== undefined);
    const hasKey = messages.some((m) => m.key !== undefined);
    return {
      id: 'ws.log',
      what: 'message log',
      name: outputFileName({ name: `${kafka ? 'kafka' : mqtt ? 'mqtt' : sio ? 'socketio' : 'ws'}-${hostOf(d.url)}-messages`, ext: '' }),
      empty: messages.length ? undefined : 'No messages yet',
      formats: [
        { format: 'jsonl', build: () => jsonLines(messages) },
        {
          format: 'csv',
          build: () =>
            toCsv([
              ['time', 'direction', ...(hasTopic ? ['topic'] : []), ...(hasEvent ? ['event'] : []), ...(hasKey ? ['key'] : []), 'data'],
              ...messages.map((m) => [iso(m.time), m.direction, ...(hasTopic ? [m.topic ?? ''] : []), ...(hasEvent ? [m.event ?? ''] : []), ...(hasKey ? [m.key ?? ''] : []), m.data]),
            ]),
        },
        { format: 'text', build: () => messages.map((m) => `${iso(m.time)} ${m.direction}${m.topic ? ` [${m.topic}]` : ''}${m.event ? ` [${m.event}]` : ''} ${m.data}`).join('\n') + '\n' },
        { format: 'json', build: () => jsonPretty(messages) },
      ],
    };
  }, [messages, kafka, mqtt, sio, d.url]);
  // parsed once per selected message: a new value each render would fold its tree up again on every message that arrives
  const parsed = useMemo(() => {
    try {
      return selected ? parseJsonForView(selected.data) : undefined;
    } catch {
      return undefined;
    }
  }, [selected]);
  // this editor's tab in the shared tab strip
  const saveTest = () => {
    const parsed = (() => {
      try {
        return JSON.parse(d.message) as unknown;
      } catch {
        return d.message;
      }
    })();
    const kafkaHeaders = Object.fromEntries((d.kafkaHeaders ?? []).filter((h) => h.enabled !== false && h.key).map((h) => [h.key, h.value]));
    const send = kafka
      ? d.topic
        ? [{ topic: d.topic, payload: d.message, ...(d.key ? { key: d.key } : {}), ...(Object.keys(kafkaHeaders).length ? { headers: kafkaHeaders } : {}) }]
        : []
      : mqtt ? (d.topic ? [{ topic: d.topic, payload: d.message, qos: d.qos ?? 0 }] : []) : sio ? (d.event ? [{ event: d.event, args: Array.isArray(parsed) ? parsed : [parsed], ack: !!d.ack }] : []) : d.message.trim() ? [d.message] : [];
    void saveAsTestFile(`${hostOf(d.url)} replies`, {
      kind: 'websocket',
      mode: d.mode ?? 'websocket',
      url: d.url,
      send,
      subscribe: mqtt ? (d.subscriptions ?? []).map((s) => s.topic) : kafka ? (d.reads ?? []).map((r) => ({ topic: r.topic, fromBeginning: !!r.fromBeginning })) : undefined,
      headers: mqtt || kafka ? undefined : d.headers,
      username: mqtt || kafka ? d.username : undefined,
      password: mqtt || kafka ? d.password : undefined,
    });
  };
  const [tabTitle, setTabTitle] = useSticky<string | undefined>(`ws:title:${docId ?? 'main'}`, undefined, { persist: true });
  // a new tab is "New WebSocket / Socket.IO / MQTT request", not its URL (often a {{variable}})
  const title = current?.name ?? tabTitle ?? NEW_TAB_TITLE[d.mode === 'kafka' ? 'kafka' : d.mode === 'mqtt' ? 'mqtt' : d.mode === 'socketio' ? 'socketio' : 'websocket'];
  // a saved connection is renamed in the workspace; a new tab just gets the title
  const renameTabTo = async (name: string) => (current ? saved.put({ ...current, name }) : setTabTitle(name));
  useSingleEditorTab('websocket', { title, badge: d.mode === 'kafka' ? 'KAFKA' : d.mode === 'mqtt' ? 'MQTT' : d.mode === 'socketio' ? 'SIO' : 'WS', badgeClass: 'kind-ws', item: savedId, dirty, onRenameTo: renameTabTo, onSaveAsTest: saveTest });
  return (
    <div className="h-full flex flex-col min-w-0">
      <RequestBreadcrumb collectionId={current?.collectionId ?? collectionId} folderId={current ? current.folderId : folderId} folder={current?.folder} name={title} dirty={dirty} onSave={() => void save()} actions={() => (current ? openRequestMenu('ws-connection', { kind: 'saved', library: 'websocket', itemId: current.id }, { name: current.name, rename: renameTabTo, saveAsTest: saveTest }) : [saveAsTestMenuItem(saveTest)])} />
      <div className="flex flex-wrap items-center gap-2 p-2 border-b border-line shrink-0">
        <Badge tone={status === 'open' ? 'ok' : status === 'connecting' ? 'warn' : 'default'}>{status}</Badge>
        <Segmented
          label="Protocol"
          value={d.mode ?? 'websocket'}
          disabled={status !== 'closed'}
          onChange={(mode) => {
            setD({ ...d, mode });
            setTab('message');
          }}
          options={MODES.map((m) => ({ value: m.id, label: m.label }))}
        />
        <VarInput
          ariaLabel={kafka ? 'Kafka brokers' : mqtt ? 'Broker URL' : 'WebSocket URL'}
          className="flex-1 min-w-56 h-8"
          value={d.url}
          onChange={(url) => setD({ ...d, url })}
          placeholder={kafka ? 'kafka://localhost:9092 (several brokers: comma separated; kafkas:// for TLS)' : mqtt ? 'mqtt://localhost:1883 (mqtts://, ws:// and wss:// work too)' : sio ? 'http://localhost:3000/namespace' : 'wss://example.com/socket'}
        />
        {mqtt || kafka ? (
          <Input className="w-44" placeholder="Client ID (random)" title="MQTT client ID (a random one when empty); may use {{variables}}" value={d.clientId ?? ''} onChange={(e) => setD({ ...d, clientId: e.target.value })} />
        ) : sio ? (
          <Input className="w-40" placeholder="/socket.io" title="Socket.IO path on the server (default /socket.io)" value={d.path ?? ''} onChange={(e) => setD({ ...d, path: e.target.value })} />
        ) : (
          <Input className="w-48" placeholder="Subprotocols" title="Subprotocols, comma separated (e.g. graphql-ws, mqtt)" value={d.protocols} onChange={(e) => setD({ ...d, protocols: e.target.value })} />
        )}
        {status === 'open' ? (
          <Button icon={<Unplug size={13} />} onClick={disconnect}>
            Disconnect
          </Button>
        ) : (
          <Button variant="primary" icon={<Plug size={13} />} onClick={connect} loading={status === 'connecting'}>
            Connect
          </Button>
        )}
        {!sio && !mqtt && !kafka && (
          <Button icon={<FlaskConical size={13} />} title="A WebSocket server on this computer that plays a conversation you define" onClick={() => setMocking(true)} data-ws-mock-open>
            Mock
          </Button>
        )}
        <SaveButton saved={!!current} dirty={dirty} onSave={save} />
      </div>
      <div className="flex-1 min-h-0">
        <Split id="ws-main" initial={40}>
          <div className="h-full flex flex-col">
            <Tabs label="Message"
              value={tab}
              onChange={setTab}
              tabs={[
                { id: 'message', label: kafka ? 'Produce' : mqtt ? 'Publish' : sio ? 'Emit' : 'Message' },
                ...(kafka
                  ? [
                      { id: 'headers' as const, label: 'Message Headers', badge: d.kafkaHeaders?.length },
                      { id: 'subscriptions' as const, label: 'Topics', badge: d.reads?.length },
                      { id: 'connection' as const, label: 'Connection' },
                    ]
                  : mqtt
                  ? [
                      { id: 'subscriptions' as const, label: 'Subscriptions', badge: d.subscriptions?.length },
                      { id: 'connection' as const, label: 'Connection' },
                    ]
                  : [{ id: 'headers' as const, label: 'Handshake Headers', badge: d.headers.length }]),
                ...(sio ? [{ id: 'auth' as const, label: 'Handshake Auth' }] : []),
              ]}
            />
            {tab === 'message' ? (
              <>
                {kafka && (
                  <div className="flex flex-wrap items-center gap-2 px-2 py-1.5 border-b border-line shrink-0">
                    <Input className="h-7 min-h-7 mono flex-1 min-w-32" placeholder="Topic, e.g. orders" aria-label="Topic" value={d.topic ?? ''} onChange={(e) => setD({ ...d, topic: e.target.value })} />
                    <Input className="h-7 min-h-7 mono w-48 min-w-24 shrink" placeholder="Key (optional)" aria-label="Key" title="The message key: the same key always goes to the same partition" value={d.key ?? ''} onChange={(e) => setD({ ...d, key: e.target.value })} />
                  </div>
                )}
                {mqtt && (
                  <div className="flex flex-wrap items-center gap-2 px-2 py-1.5 border-b border-line shrink-0">
                    <Input className="h-7 min-h-7 mono flex-1 min-w-32" placeholder="Topic, e.g. clinic/7/vitals" aria-label="Topic" value={d.topic ?? ''} onChange={(e) => setD({ ...d, topic: e.target.value })} />
                    <Select className="h-7 min-h-7 text-xs w-20 shrink-0" aria-label="QoS" title="Quality of service: 0 at most once, 1 at least once, 2 exactly once" value={String(d.qos ?? 0)} onChange={(e) => setD({ ...d, qos: Number(e.target.value) as Qos })}>
                      <option value="0">QoS 0</option>
                      <option value="1">QoS 1</option>
                      <option value="2">QoS 2</option>
                    </Select>
                    <Toggle checked={!!d.retain} onChange={(v) => setD({ ...d, retain: v })} label="Retain" title="The broker keeps the last retained message of a topic for new subscribers" className="shrink-0" />
                  </div>
                )}
                {sio && (
                  <div className="flex flex-wrap items-center gap-2 px-2 py-1.5 border-b border-line shrink-0">
                    <Input className="h-7 min-h-7 mono flex-1 min-w-32" placeholder="Event name, e.g. message" aria-label="Event name" value={d.event ?? ''} onChange={(e) => setD({ ...d, event: e.target.value })} />
                    <Toggle checked={!!d.ack} onChange={(v) => setD({ ...d, ack: v })} label="Acknowledgement" title="Wait for the server's acknowledgement (callback) and show it" className="shrink-0" />
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-2 px-2 py-1.5 border-b border-line shrink-0">
                  <Select className="h-7 min-h-7 text-xs flex-1 min-w-32" aria-label="Saved messages" value={pickedMessage} onChange={(e) => pickMessage(e.target.value)}>
                    <option value="">{d.savedMessages?.length ? `Saved messages (${d.savedMessages.length})…` : 'No saved messages'}</option>
                    {(d.savedMessages ?? []).map((m) => (
                      <option key={m.name} value={m.name}>
                        {m.event || m.topic ? `${m.name} · ${m.event || m.topic}` : m.name}
                      </option>
                    ))}
                  </Select>
                  <Button size="sm" icon={<BookmarkPlus size={12} />} title="Keep this message to send again" onClick={() => void saveMessage()}>
                    Save message
                  </Button>
                  {pickedMessage && (
                    <IconButton size="md" label={`Delete the saved message "${pickedMessage}"`} onClick={deleteMessage}>
                      <Trash2 />
                    </IconButton>
                  )}
                </div>
                {sio && <div className="px-2 pt-1 text-xs text-muted">Arguments as JSON; a JSON list sends several arguments.</div>}
                <div className="flex-1 min-h-0">
                  <CodeEditor language="json" value={d.message} onChange={(message) => setD({ ...d, message })} />
                </div>
                <div className="p-2 border-t border-line flex justify-end">
                  <Button variant="primary" icon={<Send size={13} />} disabled={status !== 'open' || (sio && !d.event?.trim()) || ((mqtt || kafka) && !d.topic?.trim())} reason={status !== 'open' ? 'Connect first' : sio ? 'Name the event first' : 'Enter a topic first'} onClick={send}>
                    {kafka ? 'Produce' : mqtt ? 'Publish' : sio ? 'Emit' : 'Send'}
                  </Button>
                </div>
              </>
            ) : tab === 'subscriptions' && kafka ? (
              <div className="h-full flex flex-col">
                <p className="px-2 py-1.5 text-xs text-muted border-b border-line">
                  Topics to read, in a consumer group of this connection (it never takes messages from your real consumers). From the beginning: what is in the topic already, then new messages. While connected, changes apply at once.
                </p>
                <div className="flex flex-wrap items-center gap-2 px-2 py-1.5 border-b border-line">
                  <Input
                    className="h-7 min-h-7 mono flex-1 min-w-32"
                    placeholder="Topic, e.g. orders"
                    aria-label="Topic to read"
                    list="kafka-topics"
                    value={newRead.topic}
                    onChange={(e) => setNewRead({ ...newRead, topic: e.target.value })}
                    onKeyDown={(e) => e.key === 'Enter' && void addRead()}
                  />
                  <datalist id="kafka-topics">
                    {(clusterTopics ?? []).map((t) => (
                      <option key={t.name} value={t.name} />
                    ))}
                  </datalist>
                  <Toggle checked={newRead.fromBeginning} onChange={(v) => setNewRead({ ...newRead, fromBeginning: v })} label="From the beginning" title="Read what the topic holds already, then new messages" className="shrink-0" />
                  <Button size="sm" icon={<Plus size={12} />} disabled={!newRead.topic.trim()} reason="Enter a topic first" onClick={() => void addRead()}>
                    {status === 'open' ? 'Read' : 'Add'}
                  </Button>
                  <Button size="sm" variant="ghost" icon={<ListTree size={12} />} disabled={status !== 'open'} reason="Connect first" title="The topics of the cluster, to pick from" onClick={listClusterTopics}>
                    Topics
                  </Button>
                </div>
                <div className="flex-1 min-h-0 overflow-auto">
                  {d.reads?.length ? (
                    d.reads.map((r) => (
                      <div key={r.topic} className="flex items-center gap-2 px-2 h-8 border-b border-line/50 text-sm" data-kafka-read={r.topic}>
                        <span className="mono text-xs truncate flex-1">{r.topic}</span>
                        <Badge>{r.fromBeginning ? 'from the beginning' : 'new messages'}</Badge>
                        <IconButton size="md" label={status === 'open' ? `Stop reading ${r.topic} and remove it` : `Remove ${r.topic}`} onClick={() => removeRead(r.topic)}>
                          <X />
                        </IconButton>
                      </div>
                    ))
                  ) : (
                    <Empty title="No topics read" actions={[{ label: 'Add a topic', icon: <Plus size={13} />, onClick: () => document.querySelector<HTMLInputElement>('input[aria-label="Topic to read"]')?.focus() }]}>
                      Its messages show here; you can produce without reading.
                    </Empty>
                  )}
                  {clusterTopics && (
                    <div className="px-2 py-2 text-xs text-muted border-t border-line" data-cluster-topics>
                      {clusterTopics.length ? `In the cluster: ${clusterTopics.map((t) => `${t.name} (${t.partitions})`).join(', ')}` : 'The cluster has no topics yet.'}
                    </div>
                  )}
                </div>
              </div>
            ) : tab === 'subscriptions' ? (
              <div className="h-full flex flex-col">
                <p className="px-2 py-1.5 text-xs text-muted border-b border-line">Topic filters to receive, subscribed when you connect. <span className="mono">+</span> matches one level, <span className="mono">#</span> the rest. While connected, changes apply at once.</p>
                <div className="flex flex-wrap items-center gap-2 px-2 py-1.5 border-b border-line shrink-0">
                  <Input
                    className="h-7 min-h-7 mono flex-1 min-w-32"
                    placeholder="e.g. clinic/+/vitals or alerts/#"
                    aria-label="Topic filter"
                    value={newSub.topic}
                    onChange={(e) => setNewSub({ ...newSub, topic: e.target.value })}
                    onKeyDown={(e) => e.key === 'Enter' && void addSubscription()}
                  />
                  <Select className="h-7 min-h-7 text-xs w-20 shrink-0" aria-label="Subscription QoS" value={String(newSub.qos)} onChange={(e) => setNewSub({ ...newSub, qos: Number(e.target.value) as Qos })}>
                    <option value="0">QoS 0</option>
                    <option value="1">QoS 1</option>
                    <option value="2">QoS 2</option>
                  </Select>
                  <Button size="sm" icon={<Plus size={12} />} disabled={!newSub.topic.trim()} reason="Enter a topic first" onClick={() => void addSubscription()}>
                    {status === 'open' ? 'Subscribe' : 'Add'}
                  </Button>
                </div>
                <div className="flex-1 min-h-0 overflow-auto">
                  {d.subscriptions?.length ? (
                    d.subscriptions.map((s) => (
                      <div key={s.topic} className="flex items-center gap-2 px-2 h-8 border-b border-line/50 text-sm">
                        <span className="mono text-xs truncate flex-1">{s.topic}</span>
                        <Badge>QoS {s.qos}</Badge>
                        <IconButton size="md" label={status === 'open' ? `Unsubscribe from ${s.topic} and remove it` : `Remove ${s.topic}`} onClick={() => removeSubscription(s.topic)}>
                          <X />
                        </IconButton>
                      </div>
                    ))
                  ) : (
                    <Empty title="No subscriptions" actions={[{ label: 'Add a topic filter', icon: <Plus size={13} />, onClick: () => document.querySelector<HTMLInputElement>('input[aria-label="Topic filter"]')?.focus() }]}>
                      The messages it receives show here; you can publish without subscribing.
                    </Empty>
                  )}
                </div>
              </div>
            ) : tab === 'connection' ? (
              <div className="flex-1 min-h-0 p-3 space-y-3 overflow-auto">
                <label className="block text-xs text-muted">
                  Username
                  <VarInput ariaLabel="Username" className="mt-1 h-8" value={d.username ?? ''} onChange={(username) => setD({ ...d, username })} placeholder="optional" />
                </label>
                <label className="block text-xs text-muted">
                  Password
                  {!d.password || d.password.trimStart().startsWith('{') ? (
                    <VarInput ariaLabel="Password" className="mt-1 h-8" value={d.password ?? ''} onChange={(password) => setD({ ...d, password })} placeholder={kafka ? '{{kafkaPassword}}' : '{{mqttPassword}}'} />
                  ) : (
                    // a typed password is masked (a {{variable}} reference is shown as it is)
                    <Input type="password" autoFocus aria-label="Password" className="mt-1 h-8 w-full" value={d.password} onChange={(e) => setD({ ...d, password: e.target.value })} />
                  )}
                  <span className="block mt-1">
                    Use a secret variable such as {'{{mqttPassword}}'}: only a variable reference is saved. A typed password is used until you close the app.
                  </span>
                </label>
                {kafka ? (
                  <>
                    <label className="block text-xs text-muted">
                      SASL mechanism (with a username)
                      <Select className="mt-1 h-8 w-48" aria-label="SASL mechanism" value={d.mechanism ?? 'plain'} onChange={(e) => setD({ ...d, mechanism: e.target.value as Draft['mechanism'] })}>
                        <option value="plain">PLAIN</option>
                        <option value="scram-sha-256">SCRAM-SHA-256</option>
                        <option value="scram-sha-512">SCRAM-SHA-512</option>
                      </Select>
                    </label>
                    <label className="block text-xs text-muted">
                      Consumer group
                      <VarInput ariaLabel="Consumer group" className="mt-1 h-8" value={d.groupId ?? ''} onChange={(groupId) => setD({ ...d, groupId })} placeholder="one of its own (testpion-…)" />
                      <span className="block mt-1">Leave it empty unless you mean to: a real group's consumers would lose the messages this connection reads.</span>
                    </label>
                  </>
                ) : (
                  <label className="block text-xs text-muted">
                    Protocol version
                    <Select className="mt-1 h-8 w-48" aria-label="MQTT version" value={String(d.mqttVersion ?? 4)} onChange={(e) => setD({ ...d, mqttVersion: Number(e.target.value) as 4 | 5 })}>
                      <option value="4">MQTT 3.1.1</option>
                      <option value="5">MQTT 5</option>
                    </Select>
                  </label>
                )}
              </div>
            ) : tab === 'auth' ? (
              <div className="h-full flex flex-col">
                <p className="px-2 py-1.5 text-xs text-muted border-b border-line">The handshake's auth data (JSON), e.g. {'{ "token": "{{accessToken}}" }'}. Values may use {'{{variables}}'}.</p>
                <div className="flex-1 min-h-0">
                  <CodeEditor language="json" value={d.auth ?? ''} onChange={(auth) => setD({ ...d, auth })} placeholder='{ "token": "{{accessToken}}" }' />
                </div>
              </div>
            ) : (
              <div className="flex-1 min-h-0 overflow-auto p-2">
                {kafka ? (
                  <KeyValueEditor rows={d.kafkaHeaders ?? []} onChange={(kafkaHeaders) => setD({ ...d, kafkaHeaders })} keyPlaceholder="Header" />
                ) : (
                  <KeyValueEditor rows={d.headers} onChange={(headers) => setD({ ...d, headers })} keyPlaceholder="Header" />
                )}
              </div>
            )}
          </div>
          <Split id="ws-log" direction="vertical" initial={60}>
            <div className="h-full flex flex-col" data-output="ws.log">
              <OutputHeader
                spec={logSpec}
                title="Messages"
                left={<MessageRate messages={messages} live={status === 'open' && active} />}
                actions={
                  <>
                    <Select className="h-6 min-h-6 py-0 text-xs w-28" aria-label="Direction" value={direction} onChange={(e) => setDirection(e.target.value as typeof direction)}>
                      <option value="all">All</option>
                      <option value="sent">Sent</option>
                      <option value="received">Received</option>
                    </Select>
                    <FilterInput className="w-40" placeholder="Filter" label="Filter messages" value={filter} onChange={setFilter} />
                    <Button size="sm" variant="ghost" icon={<Trash2 size={12} />} onClick={() => setMessages([])}>
                      Clear
                    </Button>
                  </>
                }
              />
              {shown.length ? (
                <VirtualList
                  className="flex-1"
                  items={shown}
                  rowHeight={26}
                  render={(m) => (
                    <button onClick={() => setSelected(m)} className={cx('w-full h-full flex items-center gap-2 px-2 text-sm border-b border-line/50 text-left hover:bg-hover', selected?.id === m.id && 'bg-accent-soft')}>
                      {m.direction === 'sent' ? <ArrowUpRight size={13} className="text-accent shrink-0" /> : m.direction === 'received' ? <ArrowDownLeft size={13} className="text-ok shrink-0" /> : <Info size={13} className="text-muted shrink-0" />}
                      <span className="text-xs text-muted tabular-nums shrink-0">{new Date(m.time).toLocaleTimeString()}</span>
                      {m.event && <Badge tone={m.ack ? 'ok' : 'accent'}>{m.ack ? `ack ${m.event}` : m.event}</Badge>}
                      {m.topic && <Badge tone="accent">{m.retain ? `${m.topic} · retained` : m.partition !== undefined ? `${m.topic} · p${m.partition}@${m.offset}` : m.topic}</Badge>}
                      {m.key && <span className="text-xs text-muted mono shrink-0">key {m.key}</span>}
                      <span className={cx('truncate mono text-xs', m.direction === 'system' && 'text-muted')}>{m.data}</span>
                    </button>
                  )}
                />
              ) : (
                <Empty title="No messages yet" />
              )}
            </div>
            <div className="h-full overflow-auto">
              {selected?.headers && Object.keys(selected.headers).length > 0 && (
                <div className="px-3 pt-2 text-xs" data-message-headers>
                  {Object.entries(selected.headers).map(([k, v]) => (
                    <div key={k} className="mono truncate">
                      <span className="text-muted">{k}:</span> {v}
                    </div>
                  ))}
                </div>
              )}
              {selected ? parsed !== undefined ? <JsonTree data={parsed} /> : <CodeBlock className="p-3 mono text-xs whitespace-pre-wrap" text={selected.data} /> : <Empty title="Select a message" />}
            </div>
          </Split>
        </Split>
      </div>
      {saveDialog.modal}
      {mocking && <WsMockDialog onClose={() => setMocking(false)} onUse={(url) => setD((cur) => ({ ...cur, url }))} />}
    </div>
  );
}
