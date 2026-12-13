import { Layers, Play, Save } from 'lucide-react';
import { useEffect, useState } from 'react';
import { refOfWorkspacePath } from '@testpion/shared';
import { call } from '../api';
import { confirmAction, toastError, useApp } from '../store';
import { CodeBlock } from './CodeBlock';
import { CodeEditor } from './CodeEditor';
import { Badge, Button, Empty, Field, Input, Split, Toggle } from './ui';

interface OverlayResult {
  text: string;
  format: 'yaml' | 'json';
  title?: string;
  actions: Array<{ target: string; action: 'update' | 'remove'; matched: number; description?: string }>;
  warnings: string[];
  overlayPath?: string;
  savedAs?: string;
}

/**
 * An OpenAPI overlay for this definition: a small document of changes (descriptions, a staging server, internal
 * operations removed) applied without editing the definition. The result is shown, and can be saved as another
 * definition.
 */
export function ApiOverlayPanel({ spec, onSaved }: { spec: string; onSaved?(path: string): void }) {
  const [text, setText] = useState<string>();
  const [path, setPath] = useState('');
  const [strict, setStrict] = useState(false);
  const [result, setResult] = useState<OverlayResult>();
  const [problem, setProblem] = useState<string>();
  const [saveAs, setSaveAs] = useState(() => `${spec.replace(/^specs\//, '').replace(/\.(ya?ml|json)$/i, '')}-overlaid`);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setResult(undefined);
    setProblem(undefined);
    void call<{ text: string; path: string }>('openapi.overlay.read', { path: spec }).then((r) => (setText(r.text), setPath(r.path)), toastError);
  }, [spec]);

  const apply = async (save?: { overlay?: boolean; result?: boolean }) => {
    setBusy(true);
    try {
      const send = (overwrite?: boolean) =>
        call<OverlayResult>('openapi.overlay.apply', { path: spec, overlay: text, strict, saveOverlay: save?.overlay || undefined, saveAs: save?.result ? saveAs : undefined, overwrite });
      const r = await send().catch(async (e: { details?: { exists?: boolean; path?: string } }) => {
        // another definition has that name: it is replaced only when the person says so
        if (!e?.details?.exists) throw e;
        const there = e.details.path ?? saveAs;
        if (!(await confirmAction({ title: `Replace ${there}?`, message: `${there} is another API definition in this workspace. The result of the overlay replaces what it holds.`, confirmLabel: 'Replace', danger: true }))) return undefined;
        return send(true);
      });
      if (!r) return;
      setResult(r);
      setProblem(undefined);
      if (r.savedAs) {
        useApp.getState().toast(`Saved as ${r.savedAs}`, 'success', { ref: refOfWorkspacePath(r.savedAs) ?? { kind: 'spec', path: r.savedAs } });
        onSaved?.(r.savedAs);
      } else if (r.overlayPath) useApp.getState().toast(`Overlay saved as ${r.overlayPath}`, 'success');
    } catch (e) {
      setProblem((e as { message?: string })?.message ?? 'The overlay could not be applied');
      if (save) toastError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="h-full flex flex-col min-h-0" data-api-overlay>
      <div className="px-3 py-3 border-b border-line grid gap-2 shrink-0">
        <p className="text-sm text-muted">
          An overlay is a list of changes for this definition: each action selects nodes with a JSONPath <span className="mono">target</span> and merges an <span className="mono">update</span> into
          them, or removes them. The definition stays as it is; the overlay is kept beside it as <span className="mono">{path}</span>.
        </p>
        <div className="flex items-end gap-3 flex-wrap">
          <Toggle checked={strict} onChange={setStrict} label="A target that selects nothing is an error" />
          <Button variant="primary" icon={<Play size={13} />} loading={busy} disabled={text === undefined} reason="Reading the overlay…" onClick={() => void apply()}>
            Apply
          </Button>
          <Button icon={<Save size={13} />} disabled={text === undefined} reason="Reading the overlay…" onClick={() => void apply({ overlay: true })} title={`Keep the overlay in the workspace (${path})`}>
            Save overlay
          </Button>
          <Field label="Save the result as" className="ml-auto w-72">
            <Input className="mono" value={saveAs} onChange={(e) => setSaveAs(e.target.value)} aria-label="File name for the result" />
          </Field>
          <Button disabled={!result || !saveAs.trim()} reason={!result ? 'Apply the overlay first' : 'Give the file a name'} onClick={() => void apply({ result: true })} title="Write the result as another definition in specs/">
            Save result
          </Button>
        </div>
        {problem && (
          <p className="text-sm text-bad" data-overlay-problem>
            {problem}
          </p>
        )}
      </div>
      <div className="flex-1 min-h-0">
        <Split id="api-overlay">
          <div className="h-full">{text !== undefined && <CodeEditor language="yaml" path={`overlay-${spec}`} value={text} onChange={setText} />}</div>
          {
            !result ? (
              <Empty icon={<Layers size={26} />} title="Change the definition without editing it">
                Apply shows what each action did and the definition that comes out.
              </Empty>
            ) : (
              <div className="h-full flex flex-col min-h-0">
                <ul className="shrink-0 max-h-48 overflow-auto border-b border-line text-sm" data-overlay-actions>
                  {result.actions.map((a, i) => (
                    <li key={i} className="flex items-center gap-2 px-3 py-1.5 border-t border-line/60 first:border-t-0">
                      <Badge tone={a.matched ? (a.action === 'remove' ? 'warn' : 'ok') : 'bad'}>{a.matched ? `${a.action === 'remove' ? 'removed' : 'updated'} ${a.matched}` : 'nothing'}</Badge>
                      <span className="mono text-xs truncate">{a.target}</span>
                      {a.description && <span className="text-muted truncate">{a.description}</span>}
                    </li>
                  ))}
                </ul>
                <div className="flex-1 min-h-0 overflow-auto">
                  <CodeBlock className="mono text-xs p-3" text={result.text} />
                </div>
              </div>
            )
          }
        </Split>
      </div>
    </div>
  );
}
