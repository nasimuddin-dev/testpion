import { CodeBlock } from './CodeBlock';
import { AiAction } from './ai/AiAction';
import { Bug, ChevronDown, ChevronRight, ExternalLink, FlaskConical, Play, Square, TriangleAlert } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { ApiReportBar } from './ApiReportBar';
import { fuzzReport } from './output/api-report-specs';
import { call, on } from '../api';
import { toastError, useApp } from '../store';
import { plural } from '../lib/format';
import { TreeBadge } from './CollectionTree';
import { Badge, Button, Empty, Field, Input, Segmented, Toggle } from './ui';

import { refOfWorkspacePath } from '@testpion/shared';
type Verdict = 'server-error' | 'accepted-invalid' | 'rejected-valid' | 'undocumented-status' | 'not-authorized' | 'not-judged' | 'ok' | 'failed';

interface FuzzResult {
  case: { id: string; operation: string; name: string; mutation: string; expect: 'accept' | 'reject'; request: { method: string; url: string; body?: { content?: string } } & Record<string, unknown> };
  status?: number;
  durationMs?: number;
  verdict: Verdict;
  message: string;
  bodyPreview?: string;
}

interface FuzzReport {
  operations: number;
  cases: number;
  results: FuzzResult[];
  counts: Record<Verdict, number>;
  serverErrors: number;
  /** The base URL the run used (the saved tests write it as {{baseUrl}}). */
  baseUrl?: string;
}

const GROUPS: Array<{ verdict: Verdict; title: string; tone: 'bad' | 'warn' | 'default' }> = [
  { verdict: 'server-error', title: 'Server errors', tone: 'bad' },
  { verdict: 'accepted-invalid', title: 'Invalid input accepted', tone: 'warn' },
  { verdict: 'undocumented-status', title: 'Undocumented statuses', tone: 'default' },
  { verdict: 'not-authorized', title: 'Not authorized', tone: 'warn' },
  { verdict: 'rejected-valid', title: 'Valid example rejected', tone: 'default' },
  { verdict: 'failed', title: 'Could not send', tone: 'bad' },
];

type SeqVerdict = 'ok' | 'server-error' | 'create-failed' | 'no-id' | 'not-found-after-create' | 'lost-write' | 'use-after-delete' | 'changed-after-delete' | 'unexpected-status' | 'not-authorized' | 'failed';
interface SeqStep {
  step: string;
  method: string;
  url: string;
  status?: number;
  verdict: SeqVerdict;
  message: string;
  bodyPreview?: string;
}
interface SeqReport {
  resources: number;
  requests: number;
  findings: number;
  serverErrors: number;
  sequences: Array<{ resource: { collection: string; item: string }; id?: string; steps: SeqStep[] }>;
}
/** Verdicts that are not a finding: the step went as expected, was refused for want of a token, or could not start. */
const SEQ_QUIET: SeqVerdict[] = ['ok', 'not-authorized', 'no-id'];

/** One resource's sequence: its steps in order, each with what the API answered and what that means. */
function Sequence({ s }: { s: SeqReport['sequences'][number] }) {
  const found = s.steps.filter((st) => !SEQ_QUIET.includes(st.verdict)).length;
  const [open, setOpen] = useState(found > 0);
  return (
    <li className="border-t border-line/60" data-fuzz-sequence={s.resource.collection}>
      <button className="w-full flex items-center gap-2 px-2 py-1.5 text-left hover:bg-panel" onClick={() => setOpen(!open)} aria-expanded={open}>
        {open ? <ChevronDown size={13} className="shrink-0 text-muted" /> : <ChevronRight size={13} className="shrink-0 text-muted" />}
        <span className="mono text-sm">{s.resource.item}</span>
        {s.id !== undefined && <span className="text-xs text-muted truncate">created {s.id}</span>}
        <span className="ml-auto shrink-0">
          <Badge tone={found ? 'bad' : 'ok'}>{found ? `${found} found` : `${plural(s.steps.length, 'step')} as expected`}</Badge>
        </span>
      </button>
      {open && (
        <ol className="px-8 pb-3 grid gap-1.5 text-sm">
          {s.steps.map((st, i) => (
            <li key={i} className="grid gap-0.5" data-fuzz-step={st.step} data-fuzz-verdict={st.verdict}>
              <div className="flex items-center gap-2">
                <TreeBadge label={st.method} className={`method-${st.method}`} />
                <span className="shrink-0">{st.step.replace(/-/g, ' ')}</span>
                <span className="mono text-xs text-muted truncate">{st.url}</span>
                <span className="ml-auto shrink-0">
                  <Badge tone={SEQ_QUIET.includes(st.verdict) ? (st.verdict === 'ok' ? 'ok' : 'default') : st.verdict === 'server-error' || st.verdict === 'failed' ? 'bad' : 'warn'}>{st.status ?? st.verdict}</Badge>
                </span>
              </div>
              {st.verdict !== 'ok' && <p className={SEQ_QUIET.includes(st.verdict) ? 'text-muted' : ''}>{st.message}</p>}
              {st.verdict !== 'ok' && st.bodyPreview && <CodeBlock className="mono text-xs bg-panel rounded p-2 overflow-auto max-h-32" text={st.bodyPreview} />}
            </li>
          ))}
        </ol>
      )}
    </li>
  );
}

function Row({ r }: { r: FuzzResult }) {
  const [open, setOpen] = useState(false);
  const method = r.case.operation.split(' ')[0]!;
  return (
    <li className="border-t border-line/60" data-fuzz-verdict={r.verdict}>
      <button className="w-full flex items-center gap-2 px-2 py-1.5 text-left hover:bg-panel" onClick={() => setOpen(!open)} aria-expanded={open}>
        {open ? <ChevronDown size={13} className="shrink-0 text-muted" /> : <ChevronRight size={13} className="shrink-0 text-muted" />}
        <TreeBadge label={method} className={`method-${method}`} />
        <span className="mono text-sm shrink-0">{r.case.operation.slice(method.length + 1)}</span>
        <span className="text-sm truncate">{r.case.name}</span>
        {r.status !== undefined && (
          <span className="ml-auto shrink-0">
            <Badge tone={r.status >= 500 ? 'bad' : r.status >= 400 ? 'default' : 'ok'}>{r.status}</Badge>
          </span>
        )}
      </button>
      {open && (
        <div className="px-8 pb-3 grid gap-2 text-sm">
          <p>{r.message}</p>
          <div className="mono text-xs break-all">
            {r.case.request.method} {r.case.request.url}
          </div>
          {r.case.request.body?.content && <CodeBlock className="mono text-xs bg-panel rounded p-2 overflow-auto max-h-48" text={r.case.request.body.content} />}
          {r.bodyPreview && (
            <div>
              <div className="text-xs text-muted mb-1">Response</div>
              <CodeBlock className="mono text-xs bg-panel rounded p-2 overflow-auto max-h-48" text={r.bodyPreview} />
            </div>
          )}
          <div>
            <Button size="sm" icon={<ExternalLink size={12} />} onClick={() => useApp.getState().openIntent('rest', { request: r.case.request, name: `${r.case.operation} · ${r.case.name}` })}>
              Open as request
            </Button>
          </div>
        </div>
      )}
    </li>
  );
}

/**
 * Fuzzing from an API definition: the valid example of each operation, then requests that break one rule of its schema
 * at a time; server errors, invalid input accepted and undocumented statuses come back as findings.
 */
export function ApiFuzzPanel({ spec }: { spec: string }) {
  const environment = useApp((s) => s.environment);
  const [baseUrl, setBaseUrl] = useState('');
  const [includeDelete, setIncludeDelete] = useState(false);
  const [allowRemote, setAllowRemote] = useState(false);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number }>();
  const [report, setReport] = useState<FuzzReport>();
  const [mode, setMode] = useState<'requests' | 'sequences'>('requests');
  const [seq, setSeq] = useState<SeqReport>();
  useEffect(() => on<{ done: number; total: number }>('fuzz.progress', setProgress), []);

  const run = async () => {
    setRunning(true);
    setReport(undefined);
    setSeq(undefined);
    setProgress(undefined);
    try {
      if (mode === 'sequences') setSeq(await call<SeqReport>('openapi.fuzzStateful', { path: spec, environment: environment || undefined, baseUrl: baseUrl.trim() || undefined, allowRemote }));
      else setReport(await call<FuzzReport>('openapi.fuzz', { path: spec, environment: environment || undefined, baseUrl: baseUrl.trim() || undefined, includeDelete, allowRemote }));
    } catch (e) {
      toastError(e);
    } finally {
      setRunning(false);
    }
  };
  const doc = useMemo(() => (report ? fuzzReport(spec, report) : undefined), [spec, report]);
  const findings = report ? report.results.filter((r) => r.verdict !== 'ok' && r.verdict !== 'not-judged') : [];

  return (
    <div className="h-full flex flex-col min-h-0" data-api-fuzz>
      <div className="px-3 py-3 border-b border-line grid gap-2 shrink-0">
        <div>
          <Segmented
            label="What to send"
            value={mode}
            disabled={running}
            onChange={setMode}
            options={[
              { value: 'requests', label: 'One request at a time', title: 'Requests that each break one rule of the schema' },
              { value: 'sequences', label: 'Sequences per resource', title: 'Create, read, change, delete, then use after the delete' },
            ]}
          />
        </div>
        <p className="text-sm text-muted" data-fuzz-mode={mode}>
          {mode === 'requests' ? (
            <>
              Each operation gets its valid example, then requests that break one rule of the schema at a time: a required field left out, a wrong type, a value outside its enum, range, length or
              format, a body that isn&apos;t JSON. These are real requests that may create or change data: fuzz a local or test copy of the API
            </>
          ) : (
            <>
              Each resource of the document (a path that takes POST, and the same path with an id) gets one sequence: create it, read it, change it, delete it, then read, change and delete it again.
              A deleted resource that is still served, a value that comes back changed and a crash on the second delete are found this way. These are real requests on a resource the run creates
              itself: fuzz a local or test copy of the API
            </>
          )}
          {environment ? ` (tokens and {{baseUrl}} come from ${environment})` : ''}.
        </p>
        <div className="flex items-end gap-3 flex-wrap">
          <Field label="Base URL" className="flex-1 min-w-[16rem]">
            <Input className="mono" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="{{baseUrl}} of the environment, else the document's first server" aria-label="Base URL" />
          </Field>
          {mode === 'requests' && <Toggle checked={includeDelete} onChange={setIncludeDelete} label="Include DELETE" />}
          <Toggle checked={allowRemote} onChange={setAllowRemote} label="Allow remote hosts" />
          {running ? (
            <Button icon={<Square size={13} />} onClick={() => void call('openapi.fuzzStop').catch(toastError)}>
              Stop
            </Button>
          ) : (
            <Button variant="primary" icon={<Play size={13} />} onClick={() => void run()}>
              Fuzz
            </Button>
          )}
        </div>
        {allowRemote && (
          <p className="text-xs text-warn flex items-center gap-1">
            <TriangleAlert size={12} /> Only fuzz systems you own or are authorised to test.
          </p>
        )}
        {running && progress && (
          <div className="h-1.5 bg-panel rounded overflow-hidden" role="progressbar" aria-valuenow={progress.done} aria-valuemax={progress.total}>
            <div className="h-full bg-accent transition-all" style={{ width: `${(100 * progress.done) / Math.max(1, progress.total)}%` }} />
          </div>
        )}
      </div>
      <div className="flex-1 overflow-auto">
        {seq ? (
          <>
            <div className="flex items-center gap-3 px-3 py-2 text-sm border-b border-line" data-fuzz-summary>
              <span>
                {plural(seq.requests, 'request')} on {plural(seq.resources, 'resource')}:
              </span>
              <Badge tone={seq.findings ? 'bad' : 'ok'}>{seq.findings} found</Badge>
              <Badge tone={seq.serverErrors ? 'bad' : 'ok'}>{seq.serverErrors} server errors</Badge>
            </div>
            <ul>
              {seq.sequences.map((s) => (
                <Sequence key={s.resource.collection} s={s} />
              ))}
            </ul>
          </>
        ) : !report ? (
          <Empty icon={<Bug size={26} />} title={running ? `Sending${progress ? ` ${progress.done} of ${progress.total}` : ''}…` : 'Find the input your API mishandles'}>
            {running
              ? mode === 'sequences'
                ? 'One resource after the other, each step waiting for the one before.'
                : 'Requests go out four at a time.'
              : mode === 'sequences'
                ? 'What one request cannot show: a deleted resource still served, a lost write, a crash on the second delete.'
                : 'Server errors, invalid input the API accepts, and statuses the document doesn’t list.'}
          </Empty>
        ) : (
          <>
            <div className="flex items-center gap-3 px-3 py-2 text-sm border-b border-line" data-fuzz-summary>
              <span>
                {plural(report.cases, 'request')} to {plural(report.operations, 'operation')}:
              </span>
              <Badge tone={report.counts['server-error'] ? 'bad' : 'ok'}>{plural(report.counts['server-error'], 'server error')}</Badge>
              <Badge tone={report.counts['accepted-invalid'] ? 'warn' : 'ok'}>{report.counts['accepted-invalid']} accepted</Badge>
              <Badge>{report.counts['undocumented-status']} undocumented</Badge>
              <ApiReportBar kind="fuzz" report={doc}>
              {report.counts['server-error'] + report.counts['accepted-invalid'] > 0 && (
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<FlaskConical size={12} />}
                  title="Each server error and accepted invalid input as a test that expects a 4xx: it passes once the API is fixed"
                  onClick={() =>
                    void call<{ path: string; tests: number }>('openapi.fuzzSaveTests', { path: spec, report, baseUrl: report.baseUrl }).then(
                      (r) => useApp.getState().toast(`${r.path}: ${r.tests} regression tests`, 'success', { ref: refOfWorkspacePath(r.path) ?? { kind: 'test', path: r.path } }),
                      (e) => toastError(e),
                    )
                  }
                >
                  Save as tests
                </Button>
              )}
              {findings.length > 0 && (
                <AiAction variant="ghost" label="Explain and fix (AI)" request={() => ({
                  task: 'explain-fuzz',
                  title: `Fuzzing · ${spec.replace(/^specs\//, '')}`,
                  context: {
                    document: spec,
                    findings: findings.slice(0, 60).map((r) => ({
                          operation: r.case.operation,
                          case: r.case.name,
                          verdict: r.verdict,
                          status: r.status,
                          message: r.message,
                          request: { url: r.case.request.url, body: r.case.request.body?.content?.slice(0, 500) },
                          response: r.bodyPreview?.slice(0, 300),
                    })),
                  },
                })} />
              )}
              </ApiReportBar>
            </div>
            {!findings.length ? (
              <Empty title="Nothing found">Every invalid request was rejected with a documented 4xx, and the valid examples were accepted.</Empty>
            ) : (
              GROUPS.map((g) => {
                const rows = report.results.filter((r) => r.verdict === g.verdict);
                if (!rows.length) return null;
                return (
                  <section key={g.verdict} className="px-1 py-2">
                    <h3 className="px-2 text-sm font-semibold flex items-center gap-2">
                      {g.title} <Badge tone={g.tone}>{rows.length}</Badge>
                    </h3>
                    <ul className="mt-1">
                      {rows.map((r) => (
                        <Row key={r.case.id} r={r} />
                      ))}
                    </ul>
                  </section>
                );
              })
            )}
          </>
        )}
      </div>
    </div>
  );
}
