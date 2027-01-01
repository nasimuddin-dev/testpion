import { SaveButton } from '../components/SaveButton';
import { ItemBreadcrumb } from '../components/ItemBreadcrumb';
import { openItemMenu } from '../lib/item-menu';
import { FileCode2, FilePlus2, RotateCcw, Sparkles, Upload } from 'lucide-react';
import { startFlowGenerate } from '../components/ai/flow-generate';
import { startAiAnalysis } from '../components/ai/ai-analysis';
import { useAiEnabled } from '../lib/use-ai-enabled';
import { LABEL } from '../lib/vocabulary';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { OnMount } from '@monaco-editor/react';
import { asError, call } from '../api';
import { copyText } from '../lib/clipboard';
import { persisted, useApp, attempt } from '../store';
import { useIntent, useSaveShortcut } from '../hooks';
import { useDoc } from '../lib/docs';
import { useExternalChange } from '../lib/external-change';
import { useSticky } from '../lib/sticky';
import { CodeEditor } from '../components/CodeEditor';
import { ApiCoverageDialog } from '../components/ApiCoverageDialog';
import { OpenApiDiffDialog } from '../components/OpenApiDiffDialog';
import { ApiLintPanel, type ApiLintProblem, type ApiLintResult } from '../components/ApiLintPanel';
import { ApiPreviewPanel, type ApiOutline } from '../components/ApiPreviewPanel';
import { ApiFuzzPanel } from '../components/ApiFuzzPanel';
import { ApiOverlayPanel } from '../components/ApiOverlayPanel';
import { ApiDesignPanel, NO_HISTORY } from '../components/ApiDesignPanel';
import { newApiDefinition } from '../lib/files';
import { AsyncPreviewPanel, type AsyncOutline } from '../components/AsyncPreviewPanel';
import { useSingleEditorTab } from '../components/EditorTabs';
import { Badge, Button, Empty, SharedNote, Tabs, useDebounced } from '../components/ui';
import { plural } from '../lib/format';

type Tab = 'definition' | 'design' | 'preview' | 'lint' | 'fuzz' | 'coverage' | 'compare' | 'overlay';

/** Which document each API definition tab shows (each tab is its own document). */
const tabSpec = persisted<{ spec?: string }>('apidef', {});

/** Title and version of an OpenAPI document (JSON or YAML), for the header. */
function infoOf(text: string): { title?: string; version?: string; openapi?: string } {
  try {
    const d = JSON.parse(text) as { info?: { title?: string; version?: string }; openapi?: string; swagger?: string };
    return { title: d.info?.title, version: d.info?.version, openapi: d.openapi ?? d.swagger };
  } catch {
    const pick = (re: RegExp) =>
      re
        .exec(text)?.[1]
        ?.trim()
        .replace(/^['"]|['"]$/g, '');
    return { title: pick(/^\s{2}title:\s*(.+)$/m), version: pick(/^\s{2}version:\s*(.+)$/m), openapi: pick(/^(?:openapi|swagger):\s*(.+)$/m) };
  }
}

/**
 * An API definition (an OpenAPI document in the workspace's specs/ folder) in its own tab, like any
 * request: the document itself (editable), its API coverage and a comparison with another version.
 */
export function ApiDefinitionView() {
  const { docId } = useDoc();
  const aiOn = useAiEnabled();
  const docState = useMemo(() => tabSpec.forDoc(docId), [docId]);
  const [spec, setSpec] = useState<string | undefined>(() => docState.load().spec);
  useEffect(() => docState.save({ spec }), [spec, docState]);
  // an AsyncAPI document (kept in specs/asyncapi/): its own preview; lint, fuzz, coverage and compare read OpenAPI
  const isAsync = /(^|\/)specs\/asyncapi\//.test(spec ?? '');
  const [tab, setTab] = useSticky<Tab>(`apidef:tab:${docId ?? 'main'}`, 'definition');
  useEffect(() => {
    if (isAsync && tab !== 'definition' && tab !== 'preview') setTab('definition');
  }, [isAsync, tab]);
  useIntent('apidef', (p) => {
    if (p?.spec) setSpec(p.spec as string);
    if (p?.tab) setTab(p.tab as Tab);
  });

  const [text, setText] = useState('');
  const [saved, setSaved] = useState('');
  const [error, setError] = useState<string>();
  // shared from another workspace's folder (workspace.json `shared`): read here, changed there
  const [shared, setShared] = useState<string>();
  // Retry (after the document or its outline could not be read) reads them again
  const [attemptNo, setAttemptNo] = useState(0);
  const retry = () => setAttemptNo((n) => n + 1);
  useEffect(() => {
    if (!spec) return;
    // never the text of the document before under this one's name: Save would write it there
    let live = true;
    setError(undefined);
    setText('');
    setSaved('');
    call<{ text: string; shared?: string }>('openapi.spec.get', { path: spec }).then(
      (r) => {
        if (!live) return;
        setText(r.text);
        setSaved(r.text);
        setShared(r.shared);
      },
      (e) => live && setError(asError(e).message),
    );
    return () => void (live = false);
  }, [spec, attemptNo]);
  // changed on disk (a pull, a branch switch, another editor): followed, or asked about when it has unsaved edits (WF-15)
  useExternalChange<string>({
    kinds: ['specs'],
    items: () => (spec && saved && !error ? [{ key: spec, label: spec.replace(/^.*\//, ''), base: saved, dirty: text !== saved }] : []),
    read: async (keys) => new Map((await Promise.all(keys.map((path) => call<{ text: string }>('openapi.spec.get', { path }).then((r) => [path, { snapshot: r.text, value: r.text }] as const, () => undefined)))).filter((x) => !!x)),
    take: (key, value) => key === spec && (setText(value), setSaved(value)),
    keep: (key, snapshot) => key === spec && setSaved(snapshot),
  });
  const [designed, setDesigned] = useState(NO_HISTORY);
  const dirty = text !== saved;
  const save = async () => {
    if (!spec || !dirty || shared) return;
    await attempt(async () => {
      await call('openapi.spec.save', { path: spec, text });
      setSaved(text);
      useApp.getState().toast(`Saved ${spec}`, 'success');
    });
  };
  useSaveShortcut('apidef', () => void save());

  // lint the text as it is typed (a moment after typing stops): the Lint tab, and markers in the editor
  const [lint, setLint] = useState<ApiLintResult>();
  const settledText = useDebounced(text, 400);
  useEffect(() => {
    if (!settledText || isAsync) return;
    let live = true;
    void call<ApiLintResult>('openapi.lint', { text: settledText }).then((r) => live && setLint(r), () => live && setLint(undefined));
    return () => void (live = false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settledText]);
  // the operations as the docs read them, for the Preview tab (only while it is shown)
  const [outline, setOutline] = useState<{ outline?: ApiOutline; async?: AsyncOutline; error?: string }>({});
  useEffect(() => {
    if (!text || tab !== 'preview') return;
    let live = true;
    const take = (o: typeof outline) => live && setOutline(o);
    setOutline((o) => (o.error ? {} : o));
    const t = setTimeout(() => {
      const p = isAsync
        ? call<AsyncOutline>('asyncapi.outline', { text }).then((o) => take({ async: o }))
        : call<ApiOutline>('openapi.outline', { text }).then((o) => take({ outline: o }));
      void p.catch((e) => take({ error: asError(e).message }));
    }, 300);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [text, tab, isAsync, attemptNo]);
  const editor = useRef<{ ed: Parameters<OnMount>[0]; monaco: Parameters<OnMount>[1] }>(undefined);
  const reveal = useRef<ApiLintProblem>(undefined);
  const mark = () => {
    const e = editor.current;
    const model = e?.ed.getModel();
    if (!e || !model) return;
    const S = e.monaco.MarkerSeverity;
    e.monaco.editor.setModelMarkers(
      model,
      'openapi-lint',
      (lint?.problems ?? []).map((p) => ({
        severity: p.severity === 'error' ? S.Error : p.severity === 'warning' ? S.Warning : S.Info,
        message: `${p.message} (${p.rule})`,
        startLineNumber: p.line,
        startColumn: p.column,
        endLineNumber: p.endLine,
        endColumn: p.endColumn,
      })),
    );
    const r = reveal.current;
    if (r) {
      reveal.current = undefined;
      e.ed.revealLineInCenter(r.line);
      e.ed.setSelection({ startLineNumber: r.line, startColumn: r.column, endLineNumber: r.endLine, endColumn: r.endColumn });
      e.ed.focus();
    }
  };
  useEffect(mark, [lint]);
  const openProblem = (p: ApiLintProblem) => {
    reveal.current = p;
    if (tab === 'definition') mark();
    else setTab('definition');
  };

  const info = useMemo(() => infoOf(saved), [saved]);
  // a shared one is named by its file (../platform-shared/specs/clinic.yaml: clinic.yaml)
  const name = spec?.startsWith('../') ? spec.replace(/^.*\//, '') : spec?.replace(/^specs\//, '');
  useSingleEditorTab('apidef', spec ? { title: name!, badge: isAsync ? 'ASYNC' : 'API', badgeClass: 'kind-api', item: spec, dirty } : undefined);

  if (!spec)
    return (
      <Empty
        icon={<FileCode2 size={28} />}
        title="Open an API definition"
        actions={[{ label: LABEL.newApiDefinition, icon: <FilePlus2 size={14} />, onClick: () => void newApiDefinition() }, { label: 'Import OpenAPI', icon: <Upload size={14} />, onClick: () => useApp.getState().openIntent('collections', { import: true }) }]}
      >
        Pick an OpenAPI document under <b>API definitions</b> in the sidebar, start a new one, or import one: it's kept in the workspace for contract checks, API coverage and comparing versions.
      </Empty>
    );
  return (
    <div className="h-full flex flex-col min-w-0">
      {/* WF-11: API definitions › folder › file, like every item view */}
      <ItemBreadcrumb
        label="Where this API definition is"
        crumbs={[{ label: 'API definitions' }, ...(shared ? [{ label: `shared from ${shared}` }] : name!.split('/').slice(0, -1).map((f) => ({ label: f })))]}
        name={name!.split('/').pop()!}
        dirty={dirty}
        // its ⋯: the API definition's menu as its row in the explorer has it (lib/node-menu.ts)
        actions={openItemMenu('spec', { ref: { kind: 'spec', path: spec }, name: name!, on: { revealFile: () => void attempt(() => call('workspace.revealFile', { path: spec })), copyPath: () => void copyText(spec, 'the path') } })}
      />
      <div className="flex flex-wrap items-center gap-2 px-3 py-2 border-b border-line shrink-0 min-w-0">
        <FileCode2 size={16} className="text-muted shrink-0" />
        <span className="font-semibold truncate" title={spec}>
          {info.title || name}
        </span>
        {info.version && <Badge>v{info.version}</Badge>}
        {info.openapi && (
          <Badge tone="accent">
            {info.openapi.startsWith('2') ? 'Swagger' : 'OpenAPI'} {info.openapi}
          </Badge>
        )}
        <span className="mono text-xs text-muted truncate">{spec}</span>
        {!isAsync && aiOn && (
          <>
            <Button className="ml-auto" icon={<Sparkles size={14} />} onClick={() => startFlowGenerate({ mode: 'spec', spec })} title="Tests for the gaps in what is tested of this API definition: positive, negative, boundary and security" data-generate-spec-tests>
              {LABEL.generateSpecTests}
            </Button>
            <Button icon={<Sparkles size={14} />} onClick={() => startAiAnalysis({ kind: 'drift', spec })} title="Real traffic compared with this definition: what differs, who is right, and the fix verified against the same traffic" data-check-traffic>
              {LABEL.checkTraffic}
            </Button>
          </>
        )}
        <span className={isAsync || !aiOn ? 'ml-auto' : undefined}>
          <SaveButton saved dirty={dirty} onSave={save} reason={shared ? `Shared from ${shared}: change it in that workspace` : undefined} />
        </span>
      </div>
      <Tabs label="API definition"
        value={tab}
        onChange={setTab}
        tabs={[
          { id: 'definition', label: 'Definition' },
          ...(isAsync ? [] : [{ id: 'design' as const, label: 'Design', title: 'Operations and schemas as fields' }]),
          { id: 'preview', label: 'Preview' },
          ...(isAsync
            ? []
            : [
                {
                  id: 'lint' as const,
                  label: 'Lint',
                  badge: lint && (lint.counts.error || lint.counts.warning) ? <Badge tone={lint.counts.error ? 'bad' : 'warn'}>{lint.counts.error || lint.counts.warning}</Badge> : undefined,
                  title: lint ? `${plural(lint.counts.error, 'error')}, ${lint.counts.warning} warnings, ${lint.counts.info} notes` : undefined,
                },
                { id: 'fuzz' as const, label: 'Fuzz' },
                { id: 'coverage' as const, label: 'Coverage' },
                { id: 'compare' as const, label: 'Compare Versions' },
                { id: 'overlay' as const, label: 'Overlay' },
              ]),
        ]}
      />
      {shared && (
        <SharedNote className="m-2" from={shared}>
          Contract checks, coverage and tests read it as one of this workspace&apos;s.
        </SharedNote>
      )}
      <div className="flex-1 min-h-0">
        {tab === 'definition' || (tab === 'design' && error) ? (
          error ? (
            <Empty title="Couldn't open the document" actions={[{ label: 'Retry', icon: <RotateCcw size={13} />, onClick: retry }]}>
              {error}
            </Empty>
          ) : (
            <CodeEditor
              language={/\.json$/i.test(spec) ? 'json' : 'yaml'}
              path={spec}
              value={text}
              onChange={setText}
              readOnly={!!shared}
              onMount={(ed, monaco) => {
                editor.current = { ed, monaco };
                mark();
              }}
            />
          )
        ) : tab === 'design' ? (
          text && <ApiDesignPanel key={spec} spec={spec} text={text} onText={setText} history={designed} onHistory={setDesigned} readOnly={shared ? `Shared from ${shared}: change it in that workspace` : undefined} />
        ) : tab === 'preview' && isAsync ? (
          <AsyncPreviewPanel outline={outline.async} error={outline.error} spec={spec} onRetry={retry} />
        ) : tab === 'preview' ? (
          <ApiPreviewPanel outline={outline.outline} error={outline.error} spec={spec} onRetry={retry} />
        ) : tab === 'lint' ? (
          <ApiLintPanel spec={spec} text={text} result={lint} onOpen={openProblem} />
        ) : tab === 'fuzz' ? (
          <ApiFuzzPanel spec={spec} />
        ) : tab === 'overlay' ? (
          <ApiOverlayPanel spec={spec} />
        ) : tab === 'coverage' ? (
          <ApiCoverageDialog inline spec={spec} onClose={() => undefined} />
        ) : (
          <OpenApiDiffDialog inline before={spec} onClose={() => undefined} />
        )}
      </div>
    </div>
  );
}
