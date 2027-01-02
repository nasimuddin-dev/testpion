import { CodeBlock } from '../CodeBlock';
import { AiAction } from '../ai/AiAction';
import { FileCheck2, Play, Square, Wrench } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { asError, call, type NormalizedError } from '../../api';
import { confirmAction, toastError, useApp } from '../../store';
import { useSendShortcut } from '../../hooks';
import type { CheckConfig, CheckResult } from '../../types';
import { formatMs, uid } from '../../lib/format';
import { AssertionEditor } from '../AssertionEditor';
import { CodeEditor } from '../CodeEditor';
import { JsonSchemaForm } from '../JsonSchemaForm';
import { JsonTree, RawView } from '../JsonView';
import { Markdown } from '../Markdown';
import { useSticky } from '../../lib/sticky';
import { CheckList, ErrorPane } from '../Results';
import { Badge, Bar, BAR_WRAPS, Button, cx, Empty, FilterInput, Segmented, Split, Tabs, Toggle } from '../ui';
import { ResponseSplit } from '../ResponseSplit';
import { type Tool } from './McpPanels';
import { McpAppView } from './McpAppView';
import { jsonPretty, outputFileName, parseJsonForView, quoteLongIntegers } from '@testpion/shared';
import { OutputHeader } from '../output/OutputFrame';
import type { OutputSpec } from '../output/output-core';
import { saveAsTest, saveAsTestLabel } from '../../lib/save-test';

/** The page a tool shows with its result (an MCP App), and whether the tool is for that page only. */
const uiOf = (t: Tool): { page: boolean; appOnly: boolean } => {
  const ui = t._meta?.ui as { resourceUri?: unknown; visibility?: unknown } | undefined;
  return { page: !!(ui?.resourceUri ?? t._meta?.['ui/resourceUri']), appOnly: Array.isArray(ui?.visibility) && !ui.visibility.includes('model') };
};

/** Tool calls already put on screen (each `focus` once, also when the panel mounts later, after Connect). */
const shownFocus = new Set<number>();

/** Typed arguments: a whole number too long for JavaScript is sent as text (every digit), not rounded. */
const argsOf = (text: string) => JSON.parse(quoteLongIntegers(text || '{}'));

export function ToolsPanel({ serverId, tools, focus }: { serverId: string; tools: Tool[]; /** A call to show (History ▸ Open): its tool picked, its arguments filled in. */ focus?: { tool: string; args: Record<string, unknown>; at: number } }) {
  // kept while the app runs: switching tabs, servers or views doesn't lose arguments or results
  const k = `mcp:${serverId}:`;
  const [sel, setSel] = useSticky<string | undefined>(`${k}tool`, tools[0]?.name);
  const [filter, setFilter] = useState('');
  const [args, setArgs] = useSticky<Record<string, Record<string, unknown>>>(`${k}args`, {});
  const [raw, setRaw] = useSticky(`${k}raw`, false);
  // raw JSON arguments and assertions belong to each tool (switching tools shows that tool's own)
  const [rawText, setRawText] = useSticky(`${k}rawText:${sel ?? ''}`, () => JSON.stringify((sel && args[sel]) || {}, null, 2));
  const [assertions, setAssertions] = useSticky<CheckConfig[]>(`${k}assertions:${sel ?? ''}`, [{ type: 'status', expected: 'success' }]);
  const [results, setResults] = useSticky<Record<string, ToolRun>>(`${k}results`, {});
  const result = sel ? results[sel] : undefined;
  const setResult = (r: ToolRun | undefined) => sel && setResults((all) => ({ ...all, [sel]: r! }));
  /** The id of the call that is running (Stop ends it). */
  const [running, setRunning] = useState<string>();
  const [sub, setSub] = useSticky<'form' | 'schema' | 'tests'>(`${k}sub`, 'form');
  useEffect(() => {
    if (!focus || shownFocus.has(focus.at)) return;
    shownFocus.add(focus.at);
    if (!tools.some((t) => t.name === focus.tool)) return void useApp.getState().toast(`The server no longer has the tool "${focus.tool}"`, 'warning');
    setSel(focus.tool);
    setArgs((all) => ({ ...all, [focus.tool]: focus.args }));
    setRaw(false);
  }, [focus, tools, setSel, setArgs, setRaw]);
  const tool = tools.find((t) => t.name === sel);
  // the tool that was picked is gone (renamed, removed, another version of the server): the first one
  useEffect(() => {
    if (tools.length && !tool) setSel(tools[0]!.name);
  }, [tools, tool, setSel]);
  const value = (sel && args[sel]) || {};
  const exec = async () => {
    if (!tool) return;
    let a = value;
    if (raw) {
      try {
        a = argsOf(rawText);
      } catch (e) {
        return toastError(e, 'Invalid JSON');
      }
    }
    // required arguments left empty: say which (sending them anyway is useful to test the server's validation)
    const required = ((tool.inputSchema as { required?: string[] } | undefined)?.required ?? []).filter((k) => a[k] === undefined || a[k] === '');
    if (
      required.length &&
      !(await confirmAction({
        title: 'Required arguments are empty',
        message: `${required.join(', ')} ${required.length > 1 ? 'are' : 'is'} required by ${tool.name}.`,
        detail: 'The server will most likely reject the call. Execute anyway to test its validation.',
        confirmLabel: 'Execute anyway',
        tone: 'warning',
      }))
    )
      return;
    const id = uid('mcp-');
    setRunning(id);
    try {
      setResult({ ...(await call<Extract<ToolRun, { content: unknown[] }>>('mcp.call', { serverId, tool: tool.name, args: a, assertions, id })), args: a });
    } catch (e) {
      setResult({ error: asError(e) });
    } finally {
      setRunning(undefined);
    }
  };
  useSendShortcut('mcp', () => !running && void exec());
  // the one Save as test (lib/save-test): the call as it is set up here, with its checks
  const saveTest = () => {
    if (!tool) return;
    let args: Record<string, unknown>;
    try {
      args = raw ? argsOf(rawText) : value;
    } catch (e) {
      return toastError(e);
    }
    void saveAsTest({ source: { kind: 'mcp', server: serverId, tool: tool.name, arguments: args }, name: `${tool.name} works`, assertions });
  };
  const destructive = tool?.annotations?.destructiveHint === true;
  return (
    <Split id="mcp-tools" initial={28}>
      <div className="h-full flex flex-col">
        <div className="p-2">
          <FilterInput className="w-full" placeholder="Filter tools" label="Filter tools" value={filter} onChange={setFilter} />
        </div>
        <div className="flex-1 overflow-auto">
          {tools
            .filter((t) => !filter || t.name.toLowerCase().includes(filter.toLowerCase()))
            .map((t) => (
              <button key={t.name} onClick={() => setSel(t.name)} className={cx('w-full text-left px-3 py-2 border-b border-line/60', sel === t.name ? 'bg-accent-soft' : 'hover:bg-hover')}>
                <div className="flex items-center gap-1.5 text-sm font-medium mono">
                  <Wrench size={12} className="text-muted" />
                  {t.name}
                  {t.annotations?.destructiveHint === true && <Badge tone="bad">destructive</Badge>}
                  {uiOf(t).page && <Badge>app</Badge>}
                  {uiOf(t).appOnly && <Badge>not for the model</Badge>}
                </div>
                {t.description && <div className="text-xs text-muted line-clamp-2">{t.description}</div>}
              </button>
            ))}
        </div>
      </div>
      {tool ? (
        <ResponseSplit id="mcp-tool-run" initialBelow={55}>
          <div className="h-full flex flex-col">
            <Bar className={BAR_WRAPS}>
              <span className="font-semibold mono min-w-0 break-all">{tool.name}</span>
              {destructive && <Badge tone="bad">destructive hint</Badge>}
              <Toggle checked={raw} onChange={(v) => (setRaw(v), v && setRawText(JSON.stringify(value, null, 2)))} label="Raw JSON" className="ml-auto whitespace-nowrap" />
              <AiAction variant="ghost" label="Generate args" request={() => ({
                task: 'generate-args',
                title: `Arguments for ${tool.name}`,
                context: { tool: tool.name, description: tool.description, inputSchema: tool.inputSchema },
                apply: {
                  label: 'Use these arguments',
                  run: (code) => {
                    let v: unknown;
                    try {
                      v = argsOf(code);
                    } catch {
                      return 'it is not valid JSON';
                    }
                    if (!v || typeof v !== 'object' || Array.isArray(v)) return 'it is not a JSON object';
                    setArgs((a) => ({ ...a, [tool.name]: v as Record<string, unknown> }));
                    setRawText(JSON.stringify(v, null, 2));
                  },
                },
              })} />
              <Button size="sm" icon={<FileCheck2 size={12} />} onClick={saveTest}>
                {saveAsTestLabel({})}
              </Button>
              {running ? (
                <Button size="sm" variant="danger" icon={<Square size={12} />} onClick={() => void call('mcp.cancel', { id: running })} data-mcp-stop>
                  Stop
                </Button>
              ) : (
              <Button size="sm" variant="primary" icon={<Play size={12} />} onClick={async () => (destructive && !(await confirmAction({ title: 'Run a destructive tool', message: 'This tool is marked destructive by the server.', detail: 'It may change or delete data. Run it only if you mean to.', confirmLabel: 'Execute anyway', tone: 'warning' })) ? undefined : exec())}>
                Execute
              </Button>
              )}
            </Bar>
            <Tabs label="Tool call"
              value={sub}
              onChange={setSub}
              tabs={[
                { id: 'form', label: 'Arguments' },
                { id: 'schema', label: 'Input Schema' },
                { id: 'tests', label: 'Checks', badge: assertions.length },
              ]}
            />
            <div className="flex-1 min-h-0 overflow-auto">
              {sub === 'form' &&
                (raw ? (
                  <CodeEditor value={rawText} onChange={setRawText} path={`mcp-args/${serverId}/${tool.name}.json`} jsonSchema={tool.inputSchema} />
                ) : (
                  <>
                    {tool.description && <p className="px-3 pt-3 text-sm text-muted">{tool.description}</p>}
                    <JsonSchemaForm key={tool.name} schema={tool.inputSchema as never} value={value} onChange={(v) => setArgs({ ...args, [tool.name]: v })} />
                  </>
                ))}
              {sub === 'schema' && <JsonTree data={{ inputSchema: tool.inputSchema, ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}), ...(tool.annotations ? { annotations: tool.annotations } : {}) }} />}
              {sub === 'tests' && <AssertionEditor checks={assertions} onChange={setAssertions} groups={['Response', 'Body']} />}
            </div>
          </div>
          <div className="h-full min-h-0">{result ? 'error' in result ? <ErrorPane error={result.error} context={{ tool: tool.name }} /> : <ToolResult key={tool.name} r={result} name={tool.name} app={uiOf(tool).page && result.raw ? <McpAppView serverId={serverId} tool={tool.name} args={result.args ?? {}} result={result.raw} /> : undefined} /> : <Empty title="Execute the tool to see its result" />}</div>
        </ResponseSplit>
      ) : (
        <Empty title="This server exposes no tools" />
      )}
    </Split>
  );
}

/** A tool call's outcome: the MCP result with its checks and timing, or the error that stopped it. */
export type ToolRun = { isError: boolean; content: unknown[]; structuredContent?: unknown; durationMs: number; checks: CheckResult[]; body: unknown; raw?: Record<string, unknown>; /** The arguments it was called with. */ args?: Record<string, unknown> } | { error: NormalizedError };
type ContentItem = { type: string; text?: string; data?: string; mimeType?: string };
type ViewMode = 'pretty' | 'raw' | 'markdown';

const jsonOf = (text: string | undefined): unknown => {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** The result of one tool call: content (pretty, raw or Markdown), structured content and the assertions. Shared by the inspector and a toolset's Try. */
export function ToolResult({ r, name, app }: { r: Extract<ToolRun, { content: unknown[] }>; name: string; /** The page the tool shows with its result. */ app?: ReactNode }) {
  const [tab, setTab] = useState<'app' | 'content' | 'structured' | 'tests'>(r.checks.some((c) => !c.passed) ? 'tests' : app ? 'app' : 'content');
  const items = r.content as ContentItem[];
  const text = items.filter((c) => c.type === 'text').map((c) => c.text ?? '').join('\n\n');
  const looksMarkdown = /(^|\n)(#{1,6} |[-*] |\d+\. |```)|\[[^\]]+\]\([^)]+\)/.test(text) && jsonOf(text) === undefined;
  // display options, like the REST response: Pretty (JSON as a tree), Raw, Markdown (rendered)
  const [mode, setMode] = useSticky<ViewMode>('mcp:resultMode', 'pretty');
  const effective: ViewMode = mode === 'markdown' && !text ? 'pretty' : mode;
  // the down arrow (with Copy): the result as JSON (the text when it is JSON, else the whole result), its text as Markdown, or as text
  const textJson = jsonOf(text);
  const spec: OutputSpec = {
    id: 'mcp.tool-result',
    what: 'tool result',
    name: outputFileName({ name: `${name}-result`, status: r.isError ? 'error' : undefined, ext: '' }),
    formats: [
      { format: 'json', build: () => jsonPretty(textJson !== undefined ? textJson : { isError: r.isError, content: r.content, ...(r.structuredContent !== undefined ? { structuredContent: r.structuredContent } : {}) }) },
      ...(text ? [{ format: 'md' as const, label: looksMarkdown ? 'Markdown' : 'Markdown (the text)', build: () => text }] : []),
      { format: 'text', build: () => text || jsonPretty(r.content) },
    ],
  };
  return (
    <div className="h-full flex flex-col" data-output="mcp.tool-result">
      <OutputHeader
        spec={spec}
        left={
          <>
            <Badge tone={r.isError ? 'bad' : 'ok'}>{r.isError ? 'isError' : 'success'}</Badge>
            <span className="text-muted">{formatMs(r.durationMs)}</span>
            {text && <span className="text-muted">{text.length.toLocaleString()} chars</span>}
          </>
        }
        actions={
          <Segmented
            label="Display"
            size="xs"
            value={effective}
            onChange={(m) => (setMode(m), setTab('content'))}
            options={[
              { value: 'pretty', label: 'Pretty' },
              { value: 'raw', label: 'Raw' },
              { value: 'markdown', label: 'Markdown', disabled: !text },
            ]}
          />
        }
      />
      <Tabs label="Tool result"
        value={tab}
        onChange={setTab}
        tabs={[
          ...(app ? [{ id: 'app' as const, label: 'App' }] : []),
          { id: 'content', label: 'Content', badge: r.content.length },
          ...(r.structuredContent !== undefined ? [{ id: 'structured' as const, label: 'Structured' }] : []),
          { id: 'tests', label: 'Checks', badge: r.checks.length },
        ]}
      />
      <div className="flex-1 min-h-0 overflow-auto flex flex-col">
        {tab === 'app' && app}
        {tab === 'content' && effective === 'raw' && <RawView text={text || JSON.stringify(r.content, null, 2)} />}
        {tab === 'content' && effective === 'markdown' && <Markdown className="p-4" source={text} />}
        {tab === 'content' &&
          effective === 'pretty' &&
          items.map((c, i) => {
            let parsed: unknown;
            if (c.type === 'text' && c.text) {
              try {
                parsed = parseJsonForView(c.text); // (long ids keep their digits)
              } catch {
                parsed = undefined;
              }
            }
            // a single content block (the usual case) fills the panel
            const single = items.length === 1;
            return (
              <div key={i} className={cx('border-b border-line', single && 'flex-1 min-h-0 flex flex-col')}>
                <div className="px-3 py-1 text-xs text-muted">
                  {c.type}
                  {c.mimeType ? ` · ${c.mimeType}` : ''}
                </div>
                {c.type === 'image' && c.data ? (
                  <img alt="tool output" className="max-w-full p-3" src={`data:${c.mimeType};base64,${c.data}`} />
                ) : parsed !== undefined ? (
                  <div className={single ? 'flex-1 min-h-0' : 'h-64'}>
                    <JsonTree data={parsed} />
                  </div>
                ) : (
                  <CodeBlock className="px-3 pb-3 mono text-xs whitespace-pre-wrap" text={c.text ?? JSON.stringify(c, null, 2)} />
                )}
              </div>
            );
          })}
        {tab === 'structured' && <JsonTree data={r.structuredContent} />}
        {tab === 'tests' && <CheckList checks={r.checks} />}
      </div>
    </div>
  );
}
