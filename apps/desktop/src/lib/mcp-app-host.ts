/**
 * The host's side of an MCP App (SEP-1865, revision 2026-01-26): the JSON-RPC messages between a server's page and the
 * window that shows it. The page is not trusted: it is on an origin of its own, it can only ask, and every request of it is
 * answered here. No DOM here (the frame is components/mcp/McpAppView.tsx), so the exchange is tested without a window.
 */
export const APP_PROTOCOL = '2026-01-26';

export interface AppMessage {
  at: number;
  from: 'page' | 'host';
  method: string;
  kind: 'request' | 'response' | 'notification' | 'error';
  data?: unknown;
}

export interface AppHostDeps {
  /** Sends a message to the page. */
  post(message: Record<string, unknown>): void;
  /** Calls a tool of the server; refuses (throws) when the page may not. */
  callTool(name: string, args: Record<string, unknown>): Promise<unknown>;
  readResource(uri: string): Promise<unknown>;
  /** Opens a link after asking; false: declined. */
  openLink(url: string): Promise<boolean>;
  onLog(m: AppMessage): void;
  onSize?(height: number): void;
}

export interface AppContext {
  version: string;
  tool: Record<string, unknown>;
  args: Record<string, unknown>;
  /** The tool's result as the server sent it. */
  result: Record<string, unknown>;
  theme: 'light' | 'dark';
  size: { width: number; height: number };
}

type Rpc = { jsonrpc?: string; id?: string | number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: unknown };

/** A page that sends without end must not fill the memory or call the server without end. */
const MAX_LOG = 500;
const MAX_RUNNING = 20;

export class McpAppHost {
  private ready = false;
  private closed = false;
  private running = 0;
  private logged = 0;
  private nextId = 1;
  private waiting = new Map<string | number, () => void>();

  constructor(
    private ctx: AppContext,
    private d: AppHostDeps,
  ) {}

  private log(from: AppMessage['from'], method: string, kind: AppMessage['kind'], data?: unknown): void {
    if (this.logged++ < MAX_LOG) this.d.onLog({ at: Date.now(), from, method, kind, data });
  }

  private notify(method: string, params: Record<string, unknown>): void {
    this.log('host', method, 'notification', params);
    this.d.post({ jsonrpc: '2.0', method, params });
  }

  private hostContext(): Record<string, unknown> {
    return {
      toolInfo: { tool: this.ctx.tool },
      theme: this.ctx.theme,
      displayMode: 'inline',
      availableDisplayModes: ['inline'],
      containerDimensions: { maxWidth: this.ctx.size.width, maxHeight: this.ctx.size.height },
      platform: 'desktop',
      userAgent: `testpion/${this.ctx.version}`,
    };
  }

  /** The window's theme or the frame's size changed. */
  update(c: Partial<Pick<AppContext, 'theme' | 'size'>>): void {
    const changed: Record<string, unknown> = {};
    if (c.theme && c.theme !== this.ctx.theme) changed.theme = c.theme;
    if (c.size && (c.size.width !== this.ctx.size.width || c.size.height !== this.ctx.size.height)) changed.containerDimensions = { maxWidth: c.size.width, maxHeight: c.size.height };
    this.ctx = { ...this.ctx, ...c };
    if (this.ready && Object.keys(changed).length) this.notify('ui/notifications/host-context-changed', changed);
  }

  /** Tells the page that it goes away and waits for its answer, at most `ms`. */
  close(reason: string, ms = 500): Promise<void> {
    if (!this.ready || this.closed) return Promise.resolve();
    this.closed = true;
    const id = `host-${this.nextId++}`;
    return new Promise((done) => {
      const timer = setTimeout(done, ms);
      this.waiting.set(id, () => (clearTimeout(timer), done()));
      this.log('host', 'ui/resource-teardown', 'request', { reason });
      this.d.post({ jsonrpc: '2.0', id, method: 'ui/resource-teardown', params: { reason } });
    });
  }

  /** A message that came from the page's frame (the caller checked that it did). */
  async receive(raw: unknown): Promise<void> {
    const m = raw as Rpc;
    if (!m || typeof m !== 'object' || m.jsonrpc !== '2.0') return;
    if (typeof m.method !== 'string') {
      if (m.id !== undefined) (this.waiting.get(m.id)?.(), this.waiting.delete(m.id));
      return;
    }
    const params = m.params && typeof m.params === 'object' ? m.params : {};
    if (m.id === undefined) {
      this.log('page', m.method, 'notification', params);
      this.notified(m.method, params);
      return;
    }
    this.log('page', m.method, 'request', params);
    let answer: Record<string, unknown>;
    try {
      if (this.running >= MAX_RUNNING) throw rpcError(-32000, 'Too many requests are waiting for an answer');
      this.running++;
      try {
        answer = { result: await this.answer(m.method, params) };
      } finally {
        this.running--;
      }
    } catch (e) {
      const err = e as { code?: unknown; message?: string };
      answer = { error: { code: typeof err.code === 'number' ? err.code : -32000, message: err.message ?? String(e) } };
    }
    this.log('host', m.method, answer.error ? 'error' : 'response', answer.error ?? answer.result);
    this.d.post({ jsonrpc: '2.0', id: m.id, ...answer });
  }

  private notified(method: string, params: Record<string, unknown>): void {
    if (method === 'ui/notifications/initialized' && !this.ready) {
      this.ready = true;
      // the order of the extension: the arguments first, then the result
      this.notify('ui/notifications/tool-input', { arguments: this.ctx.args });
      this.notify('ui/notifications/tool-result', this.ctx.result);
    } else if (method === 'ui/notifications/size-changed' && typeof params.height === 'number' && Number.isFinite(params.height)) this.d.onSize?.(Math.max(0, params.height));
  }

  private async answer(method: string, p: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case 'ui/initialize':
        return {
          protocolVersion: APP_PROTOCOL,
          hostInfo: { name: 'TestPion', version: this.ctx.version },
          hostCapabilities: { openLinks: {}, serverTools: {}, serverResources: {}, logging: {} },
          hostContext: this.hostContext(),
        };
      case 'ping':
      // there is no conversation here: what the page would add to one is in the log
      // eslint-disable-next-line no-fallthrough
      case 'ui/message':
      case 'ui/update-model-context':
        return {};
      case 'ui/request-display-mode':
        return { mode: 'inline' };
      case 'ui/open-link': {
        const url = typeof p.url === 'string' ? p.url : '';
        if (!/^https?:\/\//i.test(url)) throw rpcError(-32602, 'Only http and https links are opened');
        if (!(await this.d.openLink(url))) throw rpcError(-32000, 'The link was not opened: the user declined');
        return {};
      }
      case 'tools/call': {
        if (typeof p.name !== 'string') throw rpcError(-32602, 'tools/call needs the name of a tool');
        return this.d.callTool(p.name, p.arguments && typeof p.arguments === 'object' ? (p.arguments as Record<string, unknown>) : {});
      }
      case 'resources/read': {
        if (typeof p.uri !== 'string') throw rpcError(-32602, 'resources/read needs a uri');
        return this.d.readResource(p.uri);
      }
      default:
        throw rpcError(-32601, `Method not found: ${method}`);
    }
  }
}

export const rpcError = (code: number, message: string): Error => Object.assign(new Error(message), { code });
