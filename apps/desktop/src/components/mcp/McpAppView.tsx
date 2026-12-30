import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { asError, bridge, call, visualizationUrl, type NormalizedError } from '../../api';
import { McpAppHost, rpcError, type AppMessage } from '../../lib/mcp-app-host';
import { plural } from '../../lib/format';
import { confirmAction, useApp } from '../../store';
import { CodeBlock } from '../CodeBlock';
import { ErrorPane } from '../Results';
import { Callout, Spinner, Toggle } from '../ui';

interface AppPage {
  id: string;
  uri: string;
  domains: Record<'connectDomains' | 'resourceDomains' | 'frameDomains' | 'baseUriDomains', string[]>;
  refused: string[];
  permissions: string[];
  prefersBorder?: boolean;
  tool: Record<string, unknown>;
  /** The tools the page may call. */
  tools: Array<{ name: string; destructive: boolean }>;
}

const themeNow = (): 'light' | 'dark' => (document.documentElement.dataset.theme === 'light' ? 'light' : 'dark');

/** The page a tool shows with its result (an MCP App), as a host shows it, and the messages between the two. */
export function McpAppView({ serverId, tool, args, result }: { serverId: string; tool: string; args: Record<string, unknown>; result: Record<string, unknown> }) {
  const [page, setPage] = useState<AppPage>();
  const [error, setError] = useState<NormalizedError>();
  const [log, setLog] = useState<AppMessage[]>([]);
  const [showLog, setShowLog] = useState(false);
  const frame = useRef<HTMLIFrameElement>(null);

  // a new result: the page is read again and starts afresh, as in a chat
  useEffect(() => {
    let gone = false;
    setPage(undefined);
    setError(undefined);
    setLog([]);
    call<AppPage>('mcp.app', { serverId, tool }).then(
      (p) => gone || setPage(p),
      (e) => gone || setError(asError(e)),
    );
    return () => void (gone = true);
  }, [serverId, tool, result]);

  // (a layout effect: it listens before the page of the new frame can say anything)
  useLayoutEffect(() => {
    const el = frame.current;
    if (!page || !el) return;
    const host = new McpAppHost(
      { version: useApp.getState().info?.version ?? '', tool: page.tool, args, result, theme: themeNow(), size: { width: el.clientWidth, height: el.clientHeight } },
      {
        // the frame's origin is opaque in the browser version, so no address can be named: only this frame gets the message
        post: (m) => el.contentWindow?.postMessage(m, '*'),
        callTool: async (name, a) => {
          const t = page.tools.find((x) => x.name === name);
          if (!t) throw rpcError(-32602, `The page may not call "${name}": the server has no such tool, or keeps it for the model`);
          if (
            t.destructive &&
            !(await confirmAction({
              title: 'Run a destructive tool',
              message: `The page of ${tool} wants to run ${name}, which the server marks destructive.`,
              detail: JSON.stringify(a, null, 2).slice(0, 2000),
              confirmLabel: 'Run it',
              tone: 'warning',
            }))
          )
            throw rpcError(-32000, 'The user declined');
          return (await call<{ raw: unknown }>('mcp.call', { serverId, tool: name, args: a })).raw;
        },
        readResource: async (uri) => ({ contents: (await call<{ contents: unknown[] }>('mcp.read', { serverId, uri })).contents }),
        openLink: async (url) => {
          if (!(await confirmAction({ title: 'Open this link?', message: `The page of ${tool} wants to open a link in your browser:`, detail: url, confirmLabel: 'Open it' }))) return false;
          await call('app.openExternal', { url });
          return true;
        },
        onLog: (m) => setLog((l) => [...l, m]),
      },
    );
    const receive = (e: MessageEvent) => {
      if (e.source === el.contentWindow) void host.receive(e.data);
    };
    window.addEventListener('message', receive);
    const theme = new MutationObserver(() => host.update({ theme: themeNow() }));
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    const size = new ResizeObserver(() => host.update({ size: { width: el.clientWidth, height: el.clientHeight } }));
    size.observe(el);
    return () => {
      void host.close('The result was closed');
      window.removeEventListener('message', receive);
      theme.disconnect();
      size.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page]);

  if (error) return <ErrorPane error={error} context={{ tool }} />;
  if (!page)
    return (
      <div className="p-3 text-sm text-muted flex items-center gap-2" role="status">
        <Spinner /> Reading the page of the tool…
      </div>
    );
  const sites = [...new Set(Object.values(page.domains).flat())];
  return (
    <div className="flex-1 min-h-0 flex flex-col" data-mcp-app={page.uri}>
      <div className="flex flex-wrap items-center gap-2 px-3 py-1.5 border-b border-line text-xs text-muted">
        <span className="mono truncate">{page.uri}</span>
        <span className="truncate" title={sites.join('\n') || undefined}>
          {sites.length ? `may reach ${sites.length > 2 ? plural(sites.length, 'site') : sites.join(', ')}` : 'reaches no site'}
        </span>
        <Toggle className="ml-auto shrink-0" checked={showLog} onChange={setShowLog} label={`Messages (${log.length})`} />
      </div>
      {!!page.refused.length && <Callout tone="warn">The server asked for sites that are no web origins, so they are left out: {page.refused.slice(0, 5).join(', ')}.</Callout>}
      {!!page.permissions.length && <Callout>The page would like to use: {page.permissions.join(', ')}. TestPion does not give a page these; it has to work without them.</Callout>}
      {/* a page of someone else: an origin of its own (in the browser version none at all), and a policy that only opens the sites its server declared */}
      <iframe
        key={page.id}
        ref={frame}
        src={visualizationUrl(page.id)}
        title={`Page of ${tool}`}
        sandbox={bridge.kind === 'electron' ? 'allow-scripts allow-same-origin' : 'allow-scripts'}
        className="flex-1 min-h-0 w-full bg-white"
      />
      {showLog && (
        <div className="h-48 shrink-0 overflow-auto border-t border-line text-xs" role="log" aria-label="Messages between the page and the host" data-mcp-app-log>
          {log.map((m, i) => (
            <details key={i} className="border-b border-line/60 px-3 py-1">
              <summary className="cursor-pointer">
                <span className="text-muted">{m.from === 'page' ? 'page → host' : 'host → page'}</span> <span className="mono">{m.method}</span>{' '}
                <span className={m.kind === 'error' ? 'text-bad' : 'text-muted'}>{m.kind}</span>
              </summary>
              <CodeBlock className="mono whitespace-pre-wrap" text={(JSON.stringify(m.data, null, 2) ?? '').slice(0, 20_000)} />
            </details>
          ))}
        </div>
      )}
    </div>
  );
}
