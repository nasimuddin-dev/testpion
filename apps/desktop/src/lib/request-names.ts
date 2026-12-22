/**
 * The one name of "a new request of this kind", everywhere it is offered: the tab strip's + menu, the explorer and a
 * collection's New request ▸, the palette, the application menu (in its Title Case), and the title of the tab it opens.
 * No imports: the window and the desktop shell (electron/app-menu.ts) both read it.
 */
export const NEW_REQUEST = {
  rest: 'New HTTP request',
  graphql: 'New GraphQL request',
  soap: 'New SOAP request',
  grpc: 'New gRPC request',
  websocket: 'New WebSocket request',
  socketio: 'New Socket.IO request',
  mqtt: 'New MQTT request',
  kafka: 'New Kafka connection',
  mcp: 'New MCP server',
} as const;
export type NewRequestKind = keyof typeof NEW_REQUEST;

/** The same name under a menu already called New: "HTTP request", "Kafka connection". */
export const requestKindName = (kind: NewRequestKind): string => NEW_REQUEST[kind].slice('New '.length);

/** The same name in the application menu's Title Case: "HTTP Request", "Kafka Connection". */
export const requestMenuName = (kind: NewRequestKind): string => requestKindName(kind).replace(/ ([a-z])/g, (_m, c: string) => ` ${c.toUpperCase()}`);
