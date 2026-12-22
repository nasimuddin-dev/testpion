import { AlarmClock, Activity, BookOpenCheck, FolderTree, Bug, FolderGit2, Gauge, GitBranch, History, House, KeyRound, Network, Plug, Radio, ShieldCheck, Sparkles, Waypoints, type LucideIcon } from 'lucide-react';
import { createElement, type ReactNode } from 'react';
import type { ViewId } from '../store';
import { VIEW_NAME } from '../lib/ui-names';
import type { NewRequestKind } from '../lib/request-names';

/** The icon of each kind of request: its editor's in the navigation, and in every menu that makes one (SOAP is sent over HTTP; Socket.IO, MQTT and Kafka share the WebSocket editor). */
const REQUEST_ICON: Record<NewRequestKind, LucideIcon> = { rest: Network, soap: Network, graphql: GitBranch, grpc: Waypoints, websocket: Radio, socketio: Radio, mqtt: Radio, kafka: Radio, mcp: Plug };
export const requestIcon = (kind: NewRequestKind, size = 14): ReactNode => createElement(REQUEST_ICON[kind], { size });

/**
 * The main navigation, grouped by what you are doing: send requests (per protocol), test and run them, AI, then the
 * workspace's data. Its order is the rail's default order (lib/rail.ts); the request editors are reached through
 * Collections.
 */
export const NAV: Array<{ id: ViewId | 'aiquality'; label: string; icon: ReactNode; group: string; hint?: string }> = [
  { id: 'home', label: VIEW_NAME.home, icon: <House size={18} />, group: 'Start' },
  { id: 'rest', label: 'REST', icon: requestIcon('rest', 18), group: 'Requests', hint: 'REST / HTTP requests' },
  { id: 'graphql', label: 'GraphQL', icon: requestIcon('graphql', 18), group: 'Requests' },
  { id: 'grpc', label: 'gRPC', icon: requestIcon('grpc', 18), group: 'Requests' },
  { id: 'websocket', label: 'WebSocket', icon: requestIcon('websocket', 18), group: 'Requests', hint: 'WebSocket, Socket.IO, MQTT and Kafka' },
  { id: 'mcp', label: 'MCP', icon: requestIcon('mcp', 18), group: 'Requests', hint: 'MCP servers (inspector)' },
  { id: 'debugger', label: VIEW_NAME.debugger, icon: <Bug size={18} />, group: 'Testing', hint: 'HTTP Debugger: the traffic of other programs through a local proxy' },
  { id: 'tests', label: VIEW_NAME.tests, icon: <ShieldCheck size={18} />, group: 'Testing', hint: 'Test files and runs' },
  { id: 'monitors', label: VIEW_NAME.monitors, icon: <AlarmClock size={18} />, group: 'Testing', hint: 'Scheduled runs' },
  { id: 'load', label: VIEW_NAME.load, icon: <Gauge size={18} />, group: 'Testing', hint: 'Load tests' },
  { id: 'aiquality', label: VIEW_NAME.aiQuality, icon: <Sparkles size={18} />, group: 'AI', hint: 'Check prompts, chatbots and agents; compare models; connect providers and keys' },
  { id: 'rag', label: VIEW_NAME.rag, icon: <BookOpenCheck size={18} />, group: 'AI', hint: `${VIEW_NAME.rag}: bots that answer from your documents. Connect one, build questions, check that the answers are backed by the right documents` },
  { id: 'environments', label: VIEW_NAME.environments, icon: <KeyRound size={18} />, group: 'Workspace', hint: 'Environments and variables' },
  { id: 'history', label: VIEW_NAME.history, icon: <History size={18} />, group: 'Workspace', hint: 'What you sent, with the response (send it again)' },
  { id: 'traces', label: VIEW_NAME.traces, icon: <Activity size={18} />, group: 'Workspace', hint: 'Timing waterfall of each send and run step' },
  { id: 'git', label: VIEW_NAME.git, icon: <FolderGit2 size={18} />, group: 'Workspace', hint: 'Git: changes, commit, branches, pull and push' },
];

/** The rail's Collections item: every request editor (REST, GraphQL, gRPC, WebSocket, MCP) with the explorer as its sidebar. */
export const COLLECTIONS_NAV: { id: 'collections'; label: string; icon: ReactNode; group: string; hint: string } = {
  id: 'collections',
  label: VIEW_NAME.collections,
  icon: <FolderTree size={18} />,
  group: 'Start',
  hint: 'Collections: requests of every kind (REST, GraphQL, gRPC, WebSocket, MCP)',
};
