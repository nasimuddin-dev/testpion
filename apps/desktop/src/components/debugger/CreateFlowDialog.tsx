import { ArrowRight, KeyRound, Workflow } from 'lucide-react';
import { useEffect, useState } from 'react';
import { call } from '../../api';
import { toastError, useApp } from '../../store';
import { openRef } from '../../lib/open-ref';
import { Badge, Button, Callout, Checkbox, EmptyNote, Field, Input, Modal, SectionTitle, Spinner, statusTone, Toggle, useDebounced } from '../ui';
import { EnvSelect } from '../EnvSelect';
import { plural } from '../../lib/format';

interface Preview {
  file: string;
  path: string;
  exists: boolean;
  text: string;
  steps: Array<{ id: string; name: string; method: string; url: string; exchangeId: string; status?: number; dependsOn: string[]; extract: Record<string, string>; uses: string[] }>;
  links: Array<{ variable: string; from: string; fromIndex: number; to: string; toIndex: number; source: string; target: string }>;
  variables: Array<{ name: string; kind: 'origin' | 'secret'; value?: string; fromEnvironment?: boolean; usedBy: string[]; what?: string }>;
  secrets: string[];
  dropped: Array<{ id: string; method: string; url: string; reason: string }>;
  notes: string[];
  /** With "Keep think times": the transactions the steps are in, with the pause before each. */
  transactions?: Array<{ name: string; thinkMs: number; steps: string[] }>;
  /** A think time setting that is not a duration, by field (the preview then uses its default). */
  thinkProblems?: { thinkGap?: string; thinkMax?: string };
}

const defaultName = () => `recorded-${new Date().toISOString().slice(0, 16).replace(/[T:]/g, '-')}`;

/**
 * Create a flow from Debugger exchanges (the selected rows, or everything recorded since "Record a flow…" started):
 * the steps that will be made with the values found to flow between them, a tick to leave a step out, the file name
 * and the environment whose variables are offered. Create writes tests/recorded/<name>.yaml and opens it in the
 * Tests view's Flow tab (the designer). `history`: the same of requests picked in the History; `monitor`: the flow made
 * then opens in a new monitor, to run it on a schedule.
 */
export function CreateFlowDialog({ ids, since, history, monitor, onClose }: { ids?: string[]; since?: string; history?: string[]; monitor?: boolean; onClose(): void }) {
  const [environment, setEnvironment] = useState<string>(() => useApp.getState().environment ?? '');
  const [name, setName] = useState(defaultName);
  const [drop, setDrop] = useState<string[]>([]);
  const [keepNoise, setKeepNoise] = useState(false);
  const [thinkTimes, setThinkTimes] = useState(false);
  const [preview, setPreview] = useState<Preview>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  // the two settings of "Keep think times", as durations (1s, 500ms, 2m): the backend reads them as the CLI's --gap and --max-think
  const [thinkGap, setThinkGap] = useState('1s');
  const [thinkMax, setThinkMax] = useState('30s');
  const debouncedName = useDebounced(name, 300);
  const debouncedGap = useDebounced(thinkGap, 300);
  const debouncedMax = useDebounced(thinkMax, 300);
  const think = (gap: string, max: string) => (thinkTimes ? { thinkGap: gap.trim() || undefined, thinkMax: max.trim() || undefined } : {});
  const source = history ? { history } : { ids, since };
  const params = { ...source, name: debouncedName.trim() || undefined, environment: environment || undefined, drop, keepNoise, thinkTimes, ...think(debouncedGap, debouncedMax) };

  const method = history ? 'history.createFlow' : 'debug.createFlow';

  useEffect(() => {
    let live = true;
    call<Preview>(method, { ...params, dryRun: true }).then(
      (p) => live && (setPreview(p), setError(undefined)),
      (e) => live && (setPreview(undefined), setError((e as Error).message)),
    );
    return () => void (live = false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debouncedName, environment, drop, keepNoise, thinkTimes, debouncedGap, debouncedMax, ids, since, history]);

  const create = async () => {
    setBusy(true);
    try {
      const r = await call<Preview & { written: boolean }>(method, { ...params, name: name.trim() || undefined, ...think(thinkGap, thinkMax) });
      useApp.getState().toast(`Created ${r.file}: ${plural(r.steps.length, 'step')}${r.secrets.length ? `; set ${r.secrets.join(', ')} in an environment` : ''}`, 'success');
      onClose();
      if (monitor) useApp.getState().openIntent('monitors', { create: { testFile: r.path, environment: environment || undefined } });
      else void openRef({ kind: 'flow', path: r.path });
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  };
  const leftOut = preview?.dropped.filter((d) => drop.includes(d.id)) ?? [];
  const noise = preview?.dropped.filter((d) => !drop.includes(d.id)) ?? [];
  // a think time setting that is not a duration (said under its field): nothing is created until it is one
  const thinkProblem = thinkTimes ? (preview?.thinkProblems?.thinkGap ?? preview?.thinkProblems?.thinkMax) : undefined;

  return (
    <Modal
      title={monitor ? 'Monitor these requests on a schedule' : history ? 'Create a flow from the requests' : 'Create a flow from the exchanges'}
      onClose={onClose}
      onSubmit={() => void create()}
      width={760}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" icon={<Workflow size={13} />} disabled={!preview || busy || !!thinkProblem} reason={busy ? 'Still creating the flow' : thinkProblem ? `Correct the think time settings first: ${thinkProblem}` : 'Still preparing the preview'} loading={busy} onClick={() => void create()} data-create-flow>
            {monitor ? 'Create and set the schedule' : 'Create'}
          </Button>
        </>
      }
    >
      <div className="grid gap-3 text-sm" data-create-flow-dialog>
        <div className="grid grid-cols-2 gap-3">
          <Field
            label="File name"
            hint={preview ? <span className="mono">{preview.exists ? `${preview.file} (replaces nothing: a free name is used)` : preview.file}</span> : 'tests/recorded/<name>.yaml'}
          >
            <Input value={name} onChange={(e) => setName(e.target.value)} aria-label="Flow file name" />
          </Field>
          <Field label="Environment" hint="Its variables are offered: an address or a secret it already holds is used by name.">
            <EnvSelect value={environment || undefined} onChange={(name) => setEnvironment(name ?? '')} ariaLabel="Environment to propose variables for" />
          </Field>
        </div>
        {error && <Callout tone="bad">{error}</Callout>}
        {!preview && !error && (
          <div className="flex items-center gap-2 text-muted">
            <Spinner /> Looking for values that flow between the requests…
          </div>
        )}
        {monitor && <p className="text-xs text-muted">A monitor runs a test. The requests become one, as listed here; the schedule and the alerts come next.</p>}
        {preview && (
          <>
            {history && preview.notes.length > 0 && (
              <Callout tone="warn" data-flow-notes>
                {preview.notes.map((n) => (
                  <p key={n}>{n}</p>
                ))}
              </Callout>
            )}
            <div>
              <SectionTitle size="sm" className="mb-1">Steps ({preview.steps.length})</SectionTitle>
              <div className="border border-line rounded-lg divide-y divide-line max-h-[34vh] overflow-auto" data-flow-steps>
                {preview.steps.map((s, i) => (
                  <div key={s.id} data-flow-step={s.id}>
                    <Checkbox
                      className="flex items-start px-2 py-1.5 hover:bg-hover [&>input]:mt-1"
                      checked
                      aria-label={`Keep step ${i + 1}`}
                      onChange={() => setDrop((d) => [...d, s.exchangeId])}
                      label={
                        <>
                          <span className="w-5 text-right text-muted tabular-nums">{i + 1}</span>
                          <span className={`mono text-xs w-14 shrink-0 mt-0.5 method-${s.method}`}>{s.method}</span>
                          <span className="flex-1 min-w-0">
                            <span className="mono text-xs break-all">{s.url}</span>
                            <span className="block text-xs text-muted">
                              {s.dependsOn.length ? `waits for ${s.dependsOn.map((d) => preview.steps.findIndex((x) => x.id === d) + 1).join(', ')}` : 'first step'}
                              {Object.keys(s.extract).length ? ` · extracts ${Object.keys(s.extract).join(', ')}` : ''}
                            </span>
                          </span>
                          {s.status !== undefined && <Badge tone={statusTone(s.status)}>{s.status}</Badge>}
                        </>
                      }
                    />
                  </div>
                ))}
                {leftOut.map((d) => (
                  <div key={d.id} data-flow-left-out={d.id}>
                    <Checkbox
                      className="flex px-2 py-1.5 text-muted hover:bg-hover"
                      aria-label={`Put back ${d.method} ${d.url}`}
                      checked={false}
                      onChange={() => setDrop((x) => x.filter((id) => id !== d.id))}
                      label={
                        <>
                          <span className="w-5" />
                          <span className="mono text-xs w-14 shrink-0">{d.method}</span>
                          <span className="mono text-xs truncate flex-1 line-through">{d.url}</span>
                          <span className="text-xs">left out</span>
                        </>
                      }
                    />
                  </div>
                ))}
              </div>
            </div>
            <div data-flow-links>
              <SectionTitle size="sm" className="mb-1">Values passed between steps ({preview.links.length})</SectionTitle>
              {preview.links.length ? (
                <ul className="grid gap-0.5 text-xs">
                  {preview.links.map((l, i) => (
                    <li key={i} className="flex items-center gap-1.5 flex-wrap" data-flow-link>
                      <span className="mono text-accent">{l.source === 'cookie jar' ? l.variable : `{{${l.variable}}}`}</span>
                      <span className="text-muted">from step {l.fromIndex}</span>
                      <span className="mono text-muted">({l.source})</span>
                      <ArrowRight size={11} className="text-muted" />
                      <span>
                        {l.target} in step {l.toIndex}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <EmptyNote>None found: each step waits for the one before it.</EmptyNote>
              )}
            </div>
            {preview.variables.length > 0 && (
              <div className="grid gap-1 text-xs" data-flow-variables>
                <SectionTitle size="sm">Variables</SectionTitle>
                {preview.variables.map((v) => (
                  <div key={v.name} className="flex items-center gap-2">
                    {v.kind === 'secret' ? <KeyRound size={12} className="text-warn" /> : <span className="w-3" />}
                    <span className="mono">{`{{${v.name}}}`}</span>
                    <span className="text-muted">
                      {v.fromEnvironment
                        ? `from ${environment || 'the environment'}`
                        : v.kind === 'origin'
                          ? `${v.value} (written in the file's defaults)`
                          : `${v.what ?? 'a secret'}: set it in an environment (no value is written)`}
                    </span>
                  </div>
                ))}
              </div>
            )}
            {noise.length > 0 && (
              <details className="text-xs" data-flow-dropped>
                <summary className="cursor-pointer text-muted">
                  {plural(noise.length, 'exchange')} left out as noise ({[...new Set(noise.map((d) => d.reason))].join(', ')})
                </summary>
                <ul className="mt-1 grid gap-0.5 max-h-32 overflow-auto">
                  {noise.map((d) => (
                    <li key={d.id} className="mono truncate text-muted">
                      {d.method} {d.url} · {d.reason}
                    </li>
                  ))}
                </ul>
              </details>
            )}
            <div className="flex items-center gap-3 flex-wrap">
              <Toggle
                checked={thinkTimes}
                onChange={setThinkTimes}
                label="Keep think times"
                title="Put the steps in transactions (a page and what it loads, or each call) and keep the recorded pause before each as a delay step. For a load test that behaves like the recorded visit."
                data-flow-think-times=""
              />
              {thinkTimes && preview.transactions && (
                <span className="text-xs text-muted" data-flow-transactions>
                  {plural(preview.transactions.length, 'transaction')}, {(preview.transactions.reduce((n, t) => n + t.thinkMs, 0) / 1000).toFixed(1)} s of pauses
                </span>
              )}
            </div>
            {thinkTimes && (
              <div className="grid grid-cols-2 gap-3" data-flow-think-settings>
                <Field
                  label="New transaction after a pause of"
                  hint={
                    preview.thinkProblems?.thinkGap ? (
                      <span className="text-bad" data-flow-think-problem="gap">
                        {preview.thinkProblems.thinkGap}
                      </span>
                    ) : (
                      'A call made after a longer pause starts a new transaction. A duration: 1s, 500ms, 2m.'
                    )
                  }
                >
                  <Input value={thinkGap} onChange={(e) => setThinkGap(e.target.value)} placeholder="1s" aria-label="New transaction after a pause of" data-flow-think-gap="" />
                </Field>
                <Field
                  label="Longest pause kept"
                  hint={
                    preview.thinkProblems?.thinkMax ? (
                      <span className="text-bad" data-flow-think-problem="max">
                        {preview.thinkProblems.thinkMax}
                      </span>
                    ) : (
                      'A longer pause is cut to this: a coffee break is not part of the test.'
                    )
                  }
                >
                  <Input value={thinkMax} onChange={(e) => setThinkMax(e.target.value)} placeholder="30s" aria-label="Longest pause kept" data-flow-think-max="" />
                </Field>
              </div>
            )}
            <Toggle className="text-xs text-muted" checked={keepNoise} onChange={setKeepNoise} label="Keep static assets, preflights and analytics requests" />
          </>
        )}
      </div>
    </Modal>
  );
}
