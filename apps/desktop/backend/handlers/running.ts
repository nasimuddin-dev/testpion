/**
 * RPC handlers: what the app has running for the open workspace, in one list (the status bar's "Running"), and a way to
 * stop each: runs in progress, mock servers, the GraphQL mock, the traffic recorder, the HTTP Debugger's proxy, open connections
 * (WebSocket, Socket.IO, MQTT, Kafka), MCP sessions, GraphQL subscriptions, flow webhooks, data runs, terminals, calls in
 * progress and the monitors that wait for their time. A stop goes through the handler the
 * view itself uses, so the view that started it shows it stopped too.
 */
import { ApsError, listMonitors } from '@testpion/core';
import type { Backend, Handlers } from '../backend.js';
import { extraMockItems } from './extra-mocks.js';
import { flowWebhooksUrl } from './flow-deploy.js';
import { runningScaleJobs } from './flow-scale.js';
import { fuzzRuns } from './fuzz.js';
import { monitorApproved } from '../monitor-trust.js';

export type RunningKind = 'run' | 'load' | 'fuzz' | 'mock' | 'graphql-mock' | 'grpc-mock' | 'ws-mock' | 'simulation' | 'recorder' | 'browser-recording' | 'debugger' | 'websocket' | 'socketio' | 'mqtt' | 'kafka' | 'mcp' | 'subscription' | 'webhooks' | 'scale' | 'terminal' | 'call' | 'monitor' | 'schedule';

/** How the controller of a download of data kept out of git is named (the file follows). */
export const DOWNLOAD_ID = 'download-';

export interface RunningItem {
  kind: RunningKind;
  /** What stop() is given back. */
  id: string;
  /** What it is, in words ("Mock server of Petstore"). */
  label: string;
  /** Where (a URL, a port). */
  detail?: string;
  /** It ends by itself or is switched off in its own view (a monitor): the list opens that view instead of stopping it. */
  view?: 'monitors';
}

/** Everything running now, in the order of the list. */
export function runningItems(be: Backend): RunningItem[] {
  const out: RunningItem[] = [];
  // runs in progress (a collection run, a test run, an evaluation): stopped as their own Stop does
  for (const [id, r] of be.runs) if (!r.done && !r.ctrl.signal.aborted && (!r.store || r.store === be.store)) out.push({ kind: 'run', id, label: 'Run in progress', detail: id });
  // load tests (their ids are load-…) and fuzz runs: each goes on until it ends or is stopped, also when its view is closed
  for (const [id, c] of be.controllers) if (id.startsWith('load-') && !c.signal.aborted) out.push({ kind: 'load', id, label: 'Load test in progress', detail: id });
  for (const [id, c] of fuzzRuns(be)) if (!c.signal.aborted) out.push({ kind: 'fuzz', id, label: 'Fuzz run in progress', detail: id });
  const collectionName = (id: string) => {
    try {
      return be.ws.listCollections().find((c) => c.id === id)?.name ?? id;
    } catch {
      return id;
    }
  };
  for (const [id, m] of be.mocks) out.push({ kind: 'mock', id, label: `Mock server of ${collectionName(id)}`, detail: m.url });
  if (be.gqlMock) out.push({ kind: 'graphql-mock', id: 'graphql-mock', label: 'GraphQL mock', detail: be.gqlMock.url });
  out.push(...extraMockItems(be));
  if (be.recorder) out.push({ kind: 'recorder', id: 'recorder', label: `Recorder for ${be.recorder.target}`, detail: be.recorder.url });
  if (be.browserRecording) out.push({ kind: 'browser-recording', id: 'browser-recording', label: 'Recording a browser' });
  const proxy = be.debugger?.proxy;
  if (proxy) out.push({ kind: 'debugger', id: 'debugger', label: 'HTTP Debugger capture', detail: `port ${proxy.port}` });
  for (const [id, s] of be.wsSessions) out.push({ kind: 'websocket', id, label: 'WebSocket', detail: s.url });
  for (const [id, s] of be.sioSessions) out.push({ kind: 'socketio', id, label: 'Socket.IO', detail: s.url });
  for (const [id, s] of be.mqttSessions) out.push({ kind: 'mqtt', id, label: 'MQTT', detail: s.url });
  for (const [id, s] of be.kafkaSessions) out.push({ kind: 'kafka', id, label: 'Kafka', detail: s.url });
  for (const [id, s] of be.mcpSessions) out.push({ kind: 'mcp', id, label: `MCP server ${s.config.name ?? id}` });
  for (const [id, s] of be.gqlSubs) out.push({ kind: 'subscription', id, label: 'GraphQL subscription', detail: s.protocol });
  const webhooks = flowWebhooksUrl(be);
  if (webhooks) out.push({ kind: 'webhooks', id: 'webhooks', label: 'Webhooks of flows', detail: webhooks });
  for (const j of runningScaleJobs(be)) out.push({ kind: 'scale', id: j.id, label: j.kind === 'data' ? 'Data run in progress' : 'Run in several environments', detail: j.file });
  // a request, a gRPC call, an AI answer: listed while it is on its way (load tests have their own line above)
  for (const [id, c] of be.controllers) if (!id.startsWith('load-') && !c.signal.aborted) 
    out.push(id.startsWith(DOWNLOAD_ID) ? { kind: 'call', id, label: 'Data file download', detail: id.slice(DOWNLOAD_ID.length) } : { kind: 'call', id, label: 'Request or AI answer in progress' });
  for (const t of be.terminals.list()) if (t.exitCode === undefined) out.push({ kind: 'terminal', id: t.id, label: `Terminal: ${t.label}` });
  if (be.store) {
    const monitors = listMonitors(be.store);
    for (const m of monitors) if (be.runningMonitors.has(m.id)) out.push({ kind: 'monitor', id: m.id, label: `Monitor ${m.name} is running`, view: 'monitors' });
    const waiting = be.host.noMonitors ? 0 : monitors.filter((m) => m.enabled && monitorApproved(be, m)).length;
    if (waiting) out.push({ kind: 'schedule', id: 'schedule', label: `${waiting} monitor${waiting === 1 ? ' runs' : 's run'} on a schedule`, view: 'monitors' });
  }
  return out;
}

/** The handler that stops each kind, with what it is given (the one its own view calls). */
const STOP: Partial<Record<RunningKind, (id: string) => [string, Record<string, unknown>]>> = {
  run: (id) => ['runs.cancel', { runId: id }],
  load: (id) => ['load.stop', { id }],
  fuzz: (id) => ['openapi.fuzzStop', { runId: id }],
  mock: (id) => ['mock.stop', { collectionId: id }],
  'graphql-mock': () => ['gql.mock.stop', {}],
  'grpc-mock': () => ['mock.grpc.stop', {}],
  'ws-mock': () => ['mock.ws.stop', {}],
  simulation: () => ['mock.simulation.stop', {}],
  recorder: () => ['record.stop', {}],
  // stopping it keeps what was recorded: the flow is written
  'browser-recording': () => ['record.browser.stop', {}],
  debugger: () => ['debug.stop', {}],
  websocket: (id) => ['wsock.close', { id }],
  socketio: (id) => ['sio.close', { id }],
  mqtt: (id) => ['mqtt.close', { id }],
  kafka: (id) => ['kafka.close', { id }],
  mcp: (id) => ['mcp.disconnect', { serverId: id }],
  subscription: (id) => ['gql.unsubscribe', { id }],
  webhooks: () => ['flows.webhooks.stop', {}],
  scale: (id) => ['tests.scaleCancel', { id }],
  terminal: (id) => ['terminal.kill', { id }],
  call: (id) => ['http.cancel', { id }],
};

export function runningHandlers(be: Backend): Handlers {
  return {
    /** What runs now for the open workspace (the status bar's Running list). */
    'app.running': () => runningItems(be),
    /** Stop one of them (`kind` and `id` as listed); answers the list after it. */
    'app.stopRunning': async ({ kind, id }: { kind: RunningKind; id: string }) => {
      const how = STOP[kind];
      if (!how) throw new ApsError('ValidationError', `Nothing of the kind "${kind}" can be stopped here`);
      const [method, params] = how(id);
      await be.invoke(method, params);
      return runningItems(be);
    },
  };
}
