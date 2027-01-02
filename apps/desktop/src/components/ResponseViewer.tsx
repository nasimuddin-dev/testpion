import { copyText } from '../lib/clipboard';
import { prettyBody, prettyJsonBody } from '../lib/pretty';
import { AiAction } from './ai/AiAction';
import { BookmarkPlus, Camera, Copy, ExternalLink, GitCompareArrows, Sparkles } from 'lucide-react';
import { ResponseDiffPanel } from './ResponseDiffPanel';
import { rememberResponse, responseId } from '../lib/response-memory';
import DOMPurify from 'dompurify';
import { useEffect, useMemo, useState } from 'react';
import { visualizationUrl } from '../api';
import type { CheckResult, HttpResponseData } from '../types';
import { SseEvents } from './SseEvents';
import { formatBytes, formatMs, plural } from '../lib/format';
import { CheckList } from './Results';
import { ResponseHistory } from './ResponseHistory';
import { JsonTree, RawView, type TreeAssertion, type TreeVariable } from './JsonView';
import { TraceStates } from './TracePane';
import { useTrace } from './use-trace';
import { HtmlPreview } from './HtmlPreview';
import { ImagePane } from './ImagePane';
import { binaryKindOf, HexBody, MediaBody } from './BinaryBody';
import { rememberedResponseView, rememberResponseView, responseViewFor, shownResponseTab, type HeldResponseView, type ResponseViewChoice } from './response-view-state';
import { OutputActions } from './output/OutputFrame';
import { responseBaseName, responseSpecs } from './output/response-specs';
import { Badge, Button, cx, Empty, OverflowActions, Segmented, statusTone, Tabs, type MenuItem } from './ui';
import { JsonTable, tableRowsOf } from './JsonTable';
import { JwtView } from './JwtView';
import { deprecationOf, findDecodedJwts, jsonForView, rateLimitOf, rateLimitText, serverTimingOf, svgFacts, type ServerTiming } from '@testpion/shared';
import { KvTable } from './KvTable';
import { SelectionMenu } from './SelectionMenu';
import { certTone } from '../lib/cert-tone';

type Tab = 'body' | 'events' | 'headers' | 'cookies' | 'timeline' | 'tests' | 'trace' | 'code' | 'stream' | 'history' | 'jwt';

export function ResponseViewer({
  response,
  checks,
  traceId,
  curl,
  stream,
  scriptLogs,
  visualizer,
  requestId,
  historyId,
  onSuggestAssertions,
  onAddAssertion,
  onUpdateSnapshot,
  onSaveVariable,
  onSaveExample,
  onGenerateTests,
  onExplain,
  eventsKey,
  tabKey,
  method,
  environment,
}: {
  /** The request tab this response belongs to: the chosen tab (Headers, Timeline, …) and the open diff are remembered for it, across sends and when another request tab is shown in between. Without it they last as long as this viewer. */
  tabKey?: string;
  /** The request's method (for the download's file name: GET-patients-…-200.json). */
  method?: string;
  /** The environment it was sent with (its secret values are masked in redacted downloads). */
  environment?: string;
  /** Keeps the selected server-sent event when a live stream's list gives way to this response (the request tab's id). */
  eventsKey?: string;
  response: HttpResponseData;
  checks?: CheckResult[];
  traceId?: string;
  curl?: string;
  stream?: string;
  scriptLogs?: string[];
  /** Output of `tp.visualizer.set(template, data)`, rendered by the backend. */
  visualizer?: { html?: string; error?: string; vizId?: string };
  /** Saved request: enables the History tab (earlier responses, compare). */
  requestId?: string;
  /** History entry of this response (marked "latest"). */
  historyId?: string;
  onSuggestAssertions?(): void;
  /** Clicking a field in the JSON tree can add a check on it to the request's Tests. */
  onAddAssertion?(a: TreeAssertion): void;
  /** Replace a snapshot check's stored copy with this response (at the check's path). */
  onUpdateSnapshot?(path: string): void;
  onSaveVariable?(v: TreeVariable): void;
  /** Save this response as an example of the request. */
  onSaveExample?(): void;
  /** Ask the AI assistant for tp.test checks for this response. */
  onGenerateTests?(): void;
  /** Ask the AI assistant to explain this (error) response. */
  onExplain?(): void;
}) {
  // the person's choice of tab and diff, per request tab (response-view-state); until they choose, a failed check opens
  // Tests and an event stream opens on its events
  const [held, setHeld] = useState<HeldResponseView>(() => ({ key: tabKey, ...rememberedResponseView(tabKey) }));
  const choice = responseViewFor(held, tabKey);
  const choose = (patch: ResponseViewChoice) => {
    const next = { ...choice, ...patch };
    setHeld({ key: tabKey, ...next });
    rememberResponseView(tabKey, { tab: next.tab, diffOpen: next.diffOpen });
  };
  const setTab = (t: Tab) => choose({ tab: t });
  const diffOpen = !!choice.diffOpen;
  const setDiffOpen = (open: boolean) => choose({ diffOpen: open });
  // a response with a visualization opens on it, like Postman's Visualize view
  const [mode, setMode] = useState<'pretty' | 'table' | 'raw' | 'preview' | 'visualize' | 'hex'>(() => (visualizer ? 'visualize' : 'pretty'));
  // an image, a PDF, a sound or a video is shown as what it is; its Raw would be a placeholder, so it has its bytes instead
  const binary = binaryKindOf(response.contentType);
  useEffect(() => {
    if (visualizer) setMode('visualize');
    else setMode((m) => (m === 'visualize' ? 'pretty' : m));
  }, [visualizer]);
  const visualHtml = useMemo(() => (visualizer?.html !== undefined ? visualPage(visualizer.html) : undefined), [visualizer]);
  const isJson = response.json !== undefined;
  // an array of objects (or a body holding one) can also be read as a table
  // what is shown has every digit of a number too long for JavaScript
  const shownJson = useMemo(() => jsonForView(response), [response]);
  const table = useMemo(() => (isJson ? tableRowsOf(shownJson) : undefined), [isJson, shownJson]);
  // JWTs in the body (e.g. an access_token) or the headers: decoded in their own tab
  const jwts = useMemo(() => findDecodedJwts([response.bodyPreview.slice(0, 200_000), ...response.headers.map(([, v]) => v)]), [response]);
  const isHtml = /html/i.test(response.contentType);
  const isSvg = /^image\/svg/i.test(response.contentType);
  // Pretty: JSON indented, HTML and XML laid out by nesting (the one formatter, lib/pretty)
  const prettyText = useMemo(() => (isJson ? prettyJsonBody(response.json, response.bodyPreview) : prettyBody(response.bodyPreview, response.contentType)), [response, isJson]);
  const tabs: Array<{ id: Tab; label: string; badge?: number }> = [
    ...(response.events ? [{ id: 'events' as Tab, label: 'Events', badge: response.events.length }] : []),
    { id: 'body', label: 'Body' },
    { id: 'headers', label: 'Headers', badge: response.headers.length },
    { id: 'cookies', label: 'Cookies', badge: response.cookies.length },
    ...(jwts.length ? [{ id: 'jwt' as Tab, label: 'JWT', badge: jwts.length }] : []),
    { id: 'timeline', label: 'Timeline' },
    { id: 'tests', label: 'Tests', badge: checks?.length },
    ...(stream ? [{ id: 'stream' as Tab, label: 'Stream' }] : []),
    { id: 'trace', label: 'Trace' },
    ...(requestId ? [{ id: 'history' as Tab, label: 'History' }] : []),
    ...(curl ? [{ id: 'code' as Tab, label: 'cURL' }] : []),
  ];
  const tab = shownResponseTab<Tab>(choice.tab, tabs.map((t) => t.id), checks?.some((c) => !c.passed) ? 'tests' : response.events ? 'events' : 'body');
  // the trace of this response only (use-trace): never the one of the response shown before
  const traceShown = useTrace(traceId, tab === 'trace');
  const trace = traceShown.state === 'ready' ? traceShown.trace : undefined;
  // Diff vs previous: each response is noted per request (its saved id, else its tab) to compare the next one with
  const memoryKey = requestId ?? eventsKey;
  const sendId = traceId ?? historyId ?? responseId(response);
  useEffect(() => {
    if (memoryKey) rememberResponse(memoryKey, sendId, response);
  }, [memoryKey, sendId, response]);
  const failed = checks?.filter((c) => !c.passed).length ?? 0;
  /** What can be done with this response: buttons when the panel is wide, a ⋯ menu when it is not. */
  const actions: Array<MenuItem & { title?: string }> = [
    ...(onExplain && response.status >= 400 ? [{ label: 'Explain', icon: <Sparkles size={12} />, onSelect: onExplain, title: 'Ask the AI assistant what this error means and how to fix it' }] : []),
    ...(onGenerateTests
      ? [{ label: 'Generate tests', icon: <Sparkles size={12} />, onSelect: onGenerateTests, title: 'Write tp.test checks for this response with the AI assistant (added to the Post-response script)' }]
      : []),
    ...(onAddAssertion && isJson
      ? [
          {
            label: 'Snapshot',
            icon: <Camera size={12} />,
            onSelect: () => onAddAssertion({ type: 'snapshot', path: '$', expected: response.json, mode: 'shape' }),
            title: "Add a check that later responses keep this response's shape (fields and types); in the Tests tab it can compare values too and ignore fields",
          },
        ]
      : []),
    ...(onSuggestAssertions ? [{ label: 'Suggest checks', icon: <Sparkles size={12} />, onSelect: onSuggestAssertions }] : []),
    {
      label: diffOpen ? 'Hide the diff' : 'Diff vs previous',
      icon: <GitCompareArrows size={12} />,
      onSelect: () => choose({ diffOpen: !diffOpen, tab: 'body' }),
      title: 'Compare this response with the previous one of the same request: status, time, headers and the body field by field',
    },
    ...(onSaveExample ? [{ label: 'Save as example', icon: <BookmarkPlus size={12} />, onSelect: onSaveExample, title: 'Save this response as an example of the request' }] : []),
  ];
  // what the down arrow saves, tab by tab (the Events and History tabs have their own bars)
  const specs = useMemo(
    () => responseSpecs(response, { method, checks, curl, stream, scriptLogs, jwts, table, prettyText, trace, environment }),
    [response, method, checks, curl, stream, scriptLogs, jwts, table, prettyText, trace, environment],
  );
  const spec = tab === 'body' && diffOpen ? undefined : specs[tab];
  const bodyView =
    tab === 'body' ? (
      <Segmented
        label="Body view"
        size="xs"
        value={mode}
        onChange={setMode}
        options={[
          { value: 'pretty', label: binary ? 'Preview' : 'Pretty' },
          ...(table ? [{ value: 'table' as const, label: 'Table' }] : []),
          ...(binary ? [] : [{ value: 'raw' as const, label: 'Raw' }]),
          { value: 'hex' as const, label: 'Hex' },
          ...(isHtml || isSvg ? [{ value: 'preview' as const, label: 'Preview' }] : []),
          ...(visualizer ? [{ value: 'visualize' as const, label: 'Visualize' }] : []),
        ]}
      />
    ) : undefined;
  // Deprecation / Sunset / Warning 299 headers: the endpoint is going away
  const deprecation = useMemo(() => deprecationOf(response.headers), [response.headers]);
  const rateLimit = useMemo(() => rateLimitOf(response.headers), [response.headers]);
  return (
    <div className="h-full flex flex-col min-h-0">
      {/* one line, whatever the width: the numbers never break, and the actions fold into a ⋯ menu when the panel is narrow */}
      <div className="@container flex items-center gap-3 px-3 h-9 border-b border-line text-sm shrink-0 whitespace-nowrap overflow-clip">
        <Badge tone={statusTone(response.status)}>
          {response.status} {response.statusText}
        </Badge>
        <span className="text-muted" title="Time to the last byte">
          <span className="hidden @md:inline">Time </span>
          <span className="text-fg tabular-nums">{formatMs(response.durationMs)}</span>
        </span>
        <span className="text-muted" title="Body size">
          <span className="hidden @md:inline">Size </span>
          <span className="text-fg tabular-nums">{formatBytes(response.size)}</span>
        </span>
        {response.httpVersion === '2' && <Badge title="The response came over HTTP/2 (request Settings ▸ HTTP version: HTTP/1.1 to turn it off)">HTTP/2</Badge>}
        {!!response.attempts && response.attempts > 1 && (
          <Badge tone="warn" title="Earlier attempts failed and were retried (request Settings ▸ Retries)">
            {response.attempts} attempts
          </Badge>
        )}
        {deprecation && (
          <Badge tone="warn" title={`This endpoint is going away: ${deprecation.text}${deprecation.link ? `. See ${deprecation.link}` : ''} (Deprecation / Sunset headers). It is listed under Needs attention until the server stops saying so.`} data-response-deprecated>
            going away
          </Badge>
        )}
        {rateLimit?.low && (
          <Badge tone="warn" title={`Rate limit: ${rateLimit.text}. See the Headers tab.`} data-response-rate-limit>
            {rateLimit.retryAfterSeconds !== undefined ? 'asked to wait' : 'few calls left'}
          </Badge>
        )}
        {response.truncated && (
          <Badge tone="warn" title="Only the first part of the body is shown. The full body was streamed to disk.">
            preview truncated
          </Badge>
        )}
        {checks && checks.length > 0 && <Badge tone={failed ? 'bad' : 'ok'}>{failed ? `${failed} failed` : `${checks.length} passed`}</Badge>}
        <OverflowActions items={actions} label="Response actions" variant="ghost" className="ml-auto" />
      </div>
      <Tabs label="Response"
        value={tab}
        onChange={setTab}
        tabs={tabs}
        right={spec ? <OutputActions spec={spec}>{bodyView}</OutputActions> : bodyView}
      />
      <div className="flex-1 min-h-0">
      <SelectionMenu body={tab === 'body' && !diffOpen ? { text: response.bodyPreview, json: shownJson } : undefined} onSaveVariable={onSaveVariable}>
        {tab === 'body' && diffOpen && <ResponseDiffPanel response={response} memoryKey={memoryKey} sendId={sendId} requestId={requestId} historyId={historyId} onClose={() => setDiffOpen(false)} />}
        {tab === 'body' && !diffOpen && (
          <div className="h-full min-h-0" data-output="response.body">
          {!response.bodyPreview ? (
            <Empty title="Empty body" />
          ) : mode === 'hex' ? (
            <HexBody response={response} />
          ) : binary && mode !== 'visualize' ? (
            <MediaBody response={response} kind={binary} />
          ) : mode === 'pretty' && isJson ? (
            <JsonTree data={shownJson} onAssert={onAddAssertion} onSaveVariable={onSaveVariable} />
          ) : mode === 'table' && table ? (
            <JsonTable rows={table.rows} path={table.path} />
          ) : mode === 'visualize' && visualizer ? (
            <div className="h-full flex flex-col">
              {visualizer.error && <div className="px-3 py-2 text-sm text-bad border-b border-line">{visualizer.error}</div>}
              {visualizer.vizId ? (
                // scripts allowed (charts), on the isolated tpviz origin: no same-origin access to the app
                <iframe title="Visualization" sandbox="allow-scripts" className="flex-1 w-full bg-white" src={visualizationUrl(visualizer.vizId)} />
              ) : (
                visualHtml !== undefined && <iframe title="Visualization" sandbox="" className="flex-1 w-full bg-white" srcDoc={visualHtml} />
              )}
            </div>
          ) : mode === 'preview' && isSvg ? (
            // drawn as an image: nothing in it runs
            <ImagePane src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(response.bodyPreview)}`} facts={svgFacts(response.bodyPreview, response.size)} />
          ) : mode === 'preview' ? (
            <HtmlPreview text={response.bodyPreview} />
          ) : (
            <RawView text={mode === 'pretty' ? prettyText : response.bodyPreview} />
          )}
          </div>
        )}
        {tab === 'headers' && (
          <div className="h-full min-h-0 flex flex-col" data-output="response.headers">
            {rateLimit && (
              <section aria-label="Rate limit" data-rate-limit={rateLimit.limits.length} className="shrink-0 max-h-32 overflow-auto px-3 py-2 border-b border-line text-xs flex flex-col gap-1">
                <h4 className="font-semibold text-muted" title="What the response's rate limit headers say (RateLimit, X-RateLimit-…, Retry-After), counted from the moment it was sent">
                  Rate limit
                </h4>
                {rateLimit.retryAfterSeconds !== undefined && <p className="text-warn">The server asks to wait {formatMs(rateLimit.retryAfterSeconds * 1000)} before the next call.</p>}
                {rateLimit.limits.map((l, i) => (
                  <p key={i} className="break-words tabular-nums">
                    {rateLimitText(l)}
                  </p>
                ))}
              </section>
            )}
            {response.signatureBase && (
              <section aria-label="What was signed" data-signature-base className="shrink-0 max-h-48 overflow-auto px-3 py-2 border-b border-line text-xs flex flex-col gap-1">
                <div className="flex items-center gap-2">
                  <h4 className="font-semibold text-muted" title="The signature base of the request (RFC 9421): a server that refuses the signature worked with a different text. Compare the two line by line.">
                    What was signed
                  </h4>
                  <Button size="sm" variant="ghost" className="ml-auto" icon={<Copy size={12} />} onClick={() => void copyText(response.signatureBase!, 'what was signed')}>
                    Copy
                  </Button>
                </div>
                <pre className="mono whitespace-pre-wrap break-all">{response.signatureBase}</pre>
              </section>
            )}
            <div className="flex-1 min-h-0">
              <KvTable rows={response.headers} holds="header" />
            </div>
          </div>
        )}
        {tab === 'history' && requestId && <ResponseHistory requestId={requestId} latestId={historyId} />}
        {tab === 'cookies' && (
          <div className="h-full min-h-0 overflow-auto" data-output="response.cookies">
          {response.cookies.length ? (
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-muted">
                  <th className="px-3 py-1.5">Name</th>
                  <th>Value</th>
                  <th>Attributes</th>
                </tr>
              </thead>
              <tbody>
                {response.cookies.map((c, i) => (
                  <tr key={i} className="border-t border-line">
                    <td className="px-3 py-1 mono">{c.name}</td>
                    <td className="mono break-all" data-secret-of="cookie" data-text-of="cookie" data-text-name={c.name}>{c.value}</td>
                    <td className="text-muted text-xs">
                      {Object.entries(c.attributes)
                        .map(([k, v]) => (v === 'true' ? k : `${k}=${v}`))
                        .join('; ')}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <Empty title="No cookies" />
          )}
          </div>
        )}
        {tab === 'jwt' && (
          <div className="h-full min-h-0" data-output="response.jwt">
            <JwtView tokens={jwts} verify />
          </div>
        )}
        {tab === 'timeline' && (
          <div className="h-full min-h-0 overflow-auto" data-output="response.timeline">
            <Timeline phases={response.timeline} url={response.url} connection={response.connection} redirects={response.redirects} server={serverTimingOf(response.headers)} />
          </div>
        )}
        {tab === 'tests' && (
          <div className="overflow-auto h-full" data-output="response.tests">
            <CheckList
              checks={checks ?? []}
              actions={(c) =>
                onUpdateSnapshot && c.type === 'snapshot' && !c.passed ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={<Camera size={12} />}
                    title="The API changed on purpose: keep this response as the new snapshot"
                    onClick={() => onUpdateSnapshot(String((c.metadata as { path?: string } | undefined)?.path ?? '$'))}
                  >
                    Update snapshot
                  </Button>
                ) : null
              }
            />
            {!!scriptLogs?.length && (
              <div className="border-t border-line">
                <div className="px-3 py-1.5 text-xs text-muted font-semibold">Script console</div>
                <pre className="px-3 pb-3 mono text-xs whitespace-pre-wrap">{scriptLogs.join('\n')}</pre>
              </div>
            )}
          </div>
        )}
        {tab === 'stream' && (
          <div className="h-full min-h-0" data-output="response.stream">
            <RawView text={stream ?? ''} />
          </div>
        )}
        {tab === 'events' && response.events && <SseEvents events={response.events} stopped={response.streamStopped} dropped={response.eventsDropped} stateKey={eventsKey} outputName={responseBaseName(response, method, 'events')} />}
        {tab === 'trace' && (
          <div className="h-full min-h-0" data-output="response.trace">
            <TraceStates shown={traceShown} none="No trace was stored for this response" />
          </div>
        )}
        {tab === 'code' && (
          <div className="h-full min-h-0" data-output="response.curl">
            <RawView text={curl ?? ''} />
          </div>
        )}
      </SelectionMenu>
      </div>
    </div>
  );
}

/** Phases of setting up the connection (shown lighter than the request's own wait and download). */
const CONNECT_PHASES = new Set(['DNS lookup', 'TCP connect', 'TLS handshake']);

/** The server's certificate: who it is for, who issued it and how long it is still valid (lib/cert-tone.ts). */
function CertificateLine({ c }: { c: NonNullable<NonNullable<HttpResponseData['connection']>['certificate']> }) {
  const days = c.daysLeft;
  const tone = { bad: 'text-bad', warn: 'text-warn', ok: 'text-ok', none: 'text-muted' }[certTone(days) ?? 'none'];
  return (
    <div
      className="text-xs text-muted flex flex-wrap gap-x-3 gap-y-1"
      title={[c.altNames?.length ? `Also valid for: ${c.altNames.join(', ')}` : '', c.fingerprint256 ? `SHA-256 ${c.fingerprint256}` : ''].filter(Boolean).join('\n')}
    >
      <span>
        <b className="text-fg font-medium">Certificate</b> {c.subject}
        {c.issuer && <> · issued by {c.issuer}</>}
      </span>
      {c.validTo && (
        <span>
          valid until {new Date(c.validTo).toLocaleDateString()}
          {days !== undefined && <b className={'font-medium ml-1 ' + tone}>{days < 0 ? `expired ${-days} day${days === -1 ? '' : 's'} ago` : `${plural(days, 'day')} left`}</b>}
        </span>
      )}
    </div>
  );
}

function Timeline({ phases, url, connection, redirects, server = [] }: { /** What the server says its time went on (Server-Timing). */ server?: ServerTiming[]; redirects?: HttpResponseData['redirects']; phases: Array<{ name: string; startMs: number; durationMs: number }>; url: string; connection?: HttpResponseData['connection'] }) {
  const total = phases.find((p) => p.name === 'total')?.durationMs ?? 1;
  const connect = phases.filter((p) => CONNECT_PHASES.has(p.name)).reduce((n, p) => n + p.durationMs, 0);
  const peer = connection?.remoteAddress
    ? `${connection.remoteAddress.includes(':') ? `[${connection.remoteAddress}]` : connection.remoteAddress}${connection.remotePort ? `:${connection.remotePort}` : ''}`
    : undefined;
  return (
    <div className="p-4 text-sm flex flex-col gap-2 max-w-3xl">
      {!!redirects?.length && (
        <ol className="text-xs flex flex-col gap-1" aria-label="Redirects" data-redirects={redirects.length}>
          {redirects.map((r, i) => (
            <li key={i} className="flex gap-2 min-w-0">
              <span className="mono text-warn shrink-0">{r.status}</span>
              <span className="mono text-muted break-all">
                {r.method} {r.url}
              </span>
              <span className="text-muted ml-auto shrink-0">{formatMs(r.durationMs)}</span>
            </li>
          ))}
        </ol>
      )}
      <div className="text-muted text-xs mono break-all">{url}</div>
      {connection && (
        <div className="text-xs text-muted flex flex-wrap gap-x-3 gap-y-1">
          <span>
            {connection.reused ? (
              <>
                <b className="text-fg font-medium">Reused connection</b>: no DNS lookup, TCP connect or TLS handshake
              </>
            ) : (
              <>
                <b className="text-fg font-medium">New connection</b>
                {connect > 0 && ` · set up in ${formatMs(connect)}`}
              </>
            )}
          </span>
          {peer && <span className="mono">{peer}</span>}
          {connection.tlsProtocol && (
            <span>
              {connection.tlsProtocol}
              {connection.cipher && <span className="mono"> · {connection.cipher}</span>}
            </span>
          )}
        </div>
      )}
      {connection?.certificate && <CertificateLine c={connection.certificate} />}
      {phases.map((p) => (
        <div key={p.name} className="grid grid-cols-[140px_1fr_80px] items-center gap-3">
          <span className={cx(p.name === 'total' && 'font-semibold')}>{p.name}</span>
          <div className="h-3 bg-panel2 rounded relative overflow-hidden">
            <div
              className={cx('absolute top-0 bottom-0 rounded', p.name === 'total' ? 'bg-muted/60' : CONNECT_PHASES.has(p.name) ? 'bg-accent/50' : 'bg-accent')}
              style={{ left: `${(p.startMs / total) * 100}%`, width: `${Math.max(0.5, (p.durationMs / total) * 100)}%` }}
            />
          </div>
          <span className="text-right tabular-nums">{formatMs(p.durationMs)}</span>
        </div>
      ))}
      {!!server.length && (
        <section aria-label="Server timing" data-server-timing={server.length} className="mt-2 flex flex-col gap-2">
          <h4 className="text-xs font-semibold text-muted" title="The Server-Timing header: how long the server says its own steps took. They have no start time, so each bar starts at the left.">
            Inside the server
          </h4>
          {server.map((t, i) => (
            <div key={i} className="grid grid-cols-[140px_1fr_80px] items-center gap-3">
              <span className="mono text-xs truncate" title={t.name}>
                {t.name}
              </span>
              {t.durationMs !== undefined ? (
                <div className="h-3 bg-panel2 rounded relative overflow-hidden" title={t.description}>
                  <div className="absolute top-0 bottom-0 left-0 rounded bg-accent/50" style={{ width: `${Math.min(100, Math.max(0.5, (t.durationMs / total) * 100))}%` }} />
                </div>
              ) : (
                <span className="text-xs text-muted truncate" title={t.description}>
                  {t.description}
                </span>
              )}
              <span className="text-right tabular-nums">{t.durationMs !== undefined ? formatMs(t.durationMs) : ''}</span>
              {t.durationMs !== undefined && t.description && <span className="col-start-2 col-span-2 -mt-1.5 text-xs text-muted break-words">{t.description}</span>}
            </div>
          ))}
        </section>
      )}
      <div className="mt-2 flex items-center gap-3 flex-wrap">
        <AiAction hint="Ask the AI assistant where the time went and what to try (the URL, phases, the names and times of Server-Timing, connection and certificate are sent; no bodies or other headers)" label="Explain with AI" request={() => ({
          task: 'explain-timing',
          title: 'Where the time went',
          context: {
            url,
            phases,
            ...(server.length ? { serverTiming: server.map(({ name, durationMs }) => ({ name, durationMs })) } : {}),
            connection: connection && {
              ...connection,
              certificate: connection.certificate && {
                subject: connection.certificate.subject,
                issuer: connection.certificate.issuer,
                validTo: connection.certificate.validTo,
                daysLeft: connection.certificate.daysLeft,
              },
            },
          },
        })} />
        <p className="text-xs text-muted flex items-center gap-1">
          <ExternalLink size={11} /> Full span details are available in the Trace tab.
        </p>
      </div>
    </div>
  );
}

/**
 * A visualization page for the sandboxed frame: sanitised (no scripts, event handlers or remote
 * frames) and given a readable default style. The frame has no script or same-origin rights either.
 */
function visualPage(html: string): string {
  const clean = DOMPurify.sanitize(html, { WHOLE_DOCUMENT: false, FORCE_BODY: true, ADD_TAGS: ['style'], FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'form', 'base', 'meta', 'link'] });
  return `<!doctype html><html><head><meta charset="utf-8"><style>
body{font:14px/1.5 system-ui,-apple-system,'Segoe UI',sans-serif;color:#1f2230;margin:16px}
table{border-collapse:collapse}th,td{border:1px solid #d9dbe3;padding:4px 10px;text-align:left}th{background:#f3f4f8}
</style></head><body>${clean}</body></html>`;
}
