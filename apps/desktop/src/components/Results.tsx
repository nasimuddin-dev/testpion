import { CodeBlock } from './CodeBlock';
import { AiAction } from './ai/AiAction';
import { aiSetupAction } from '../lib/ai-errors';
import { AlertTriangle, BookOpen, Bot, CheckCircle2, CircleHelp, CircleSlash, KeyRound, Lightbulb, Loader2, MessageSquareWarning, Plus, Sparkles, XCircle } from 'lucide-react';
import type { ReactNode } from 'react';
import type { NormalizedError } from '../api';
import type { CheckResult } from '../types';
import { useApp } from '../store';
import { openRef } from '../lib/open-ref';
import { refreshEnvironments } from '../lib/environments-store';
import { openDocs } from '../lib/docs-link';
import { Badge, Button, cx, LinkButton, SectionTitle } from './ui';
import { Callout } from '../components/ui';
import { environmentOf } from '../lib/active-environment';

/** Normalised error display: what happened, why, and how to fix it (spec §45). */
/** The provider an error names as the one to set up (a missing API key), if any. */
export function setupProviderOf(error: NormalizedError | undefined): string | undefined {
  return (error?.details as { setup?: { provider?: string } } | undefined)?.setup?.provider;
}

/** Opens AI Lab ▸ Providers on the provider, its API key field focused: the one way to add a key from anywhere. */
export function AddKeyButton({ provider, link, className }: { provider: string; link?: boolean; className?: string }) {
  const go = () => void openRef({ kind: 'provider', providerId: provider });
  return link ? (
    <LinkButton icon={<KeyRound size={11} />} className={className} onClick={go}>
      Add the key
    </LinkButton>
  ) : (
    <Button size="sm" variant="primary" className={className} icon={<KeyRound size={12} />} onClick={go}>
      Add the key
    </Button>
  );
}

/**
 * An error: what happened, why, and how to fix it. `raw={false}` leaves out the details as JSON (a test result's
 * panes show them elsewhere); a missing AI key still offers "Add the key", which the details name.
 */
/** The variable an error names as missing (a `{{name}}` left in a URL's host), and the defined name it likely meant. */
function missingVariableOf(error: NormalizedError | undefined): { variable: string; meant?: string } | undefined {
  const s = (error?.details as { setup?: { variable?: string; meant?: string } } | undefined)?.setup;
  return s?.variable ? { variable: s.variable, meant: s.meant } : undefined;
}

/** Opens the current environment with a new row for the variable, its value ready to type (the globals without one). */
function AddVariableButton({ variable, className }: { variable: string; className?: string }) {
  const env = useApp((s) => s.environment);
  const go = async () => {
    const e = env ? environmentOf(await refreshEnvironments(), env) : undefined;
    useApp.getState().openIntent('environments', e ? { environmentId: e.id, addVariable: variable } : { tab: 'globals' });
  };
  return (
    <Button size="sm" variant="primary" className={className} icon={<Plus size={12} />} onClick={() => void go()}>
      {env ? `Add ${variable} to ${env}` : 'Open the globals'}
    </Button>
  );
}

/**
 * A bug in TestPion itself (InternalError: a TypeError deep inside, never the user's request or server): said calmly,
 * with where it happened and Report a problem, instead of a red wall the user could not do anything about.
 */
function InternalErrorPanel({ error }: { error: NormalizedError }) {
  const where = (error.details as { method?: string } | undefined)?.method;
  const message = where && error.message.startsWith(`${where}: `) ? error.message.slice(where.length + 2) : error.message;
  return (
    <Callout tone="warn" block role="alert" className="m-3 rounded-lg p-4 text-sm">
      <div className="flex items-start gap-2">
        <AlertTriangle size={18} className="text-warn shrink-0 mt-0.5" />
        <div className="flex-1 min-w-0">
          <div className="font-semibold">Something went wrong in {where ? <span className="mono">{where}</span> : 'TestPion'}</div>
          <p className="mt-1 text-muted">This is a problem in TestPion, not in your request or the server. Your saved work is not affected; trying again may work.</p>
          <p className="mt-2 mono text-xs text-muted break-all">{message}</p>
          <Button
            size="sm"
            className="mt-3"
            icon={<MessageSquareWarning size={12} />}
            onClick={() => useApp.getState().set({ feedback: { kind: 'bug', title: `Something went wrong in ${where ?? 'TestPion'}`, where, error: error.message } })}
          >
            Report a problem
          </Button>
        </div>
      </div>
    </Callout>
  );
}

/**
 * An error that takes the place of a pane's content. The panes of a splitter hide what is taller than they are, so an error alone in
 * one scrolls by itself: use this there, and ErrorPanel where the content around it already scrolls.
 */
export function ErrorPane({ className, ...error }: { error: NormalizedError; context?: unknown; className?: string }) {
  return (
    <div className={cx('min-h-0 max-h-full overflow-auto', className)} data-error-pane="">
      <ErrorPanel {...error} />
    </div>
  );
}

export function ErrorPanel({ error, context, raw = true }: { error: NormalizedError; context?: unknown; raw?: boolean }) {
  if (error.kind === ('InternalError' as NormalizedError['kind'])) return <InternalErrorPanel error={error} />;
  // an AI provider without its key: the way to fix it is one click away (the assistant can't explain it without a key)
  const setup = setupProviderOf(error);
  const missing = missingVariableOf(error);
  const ask = () => ({ task: 'explain-error', title: `Explain ${error.kind}`, context: { error, ...((context as object) ?? {}) } });
  // the AI itself is not set up (no model, the Claude key, Local only): the fix, not "Explain with AI"
  const aiFix = setup ? undefined : aiSetupAction(error);
  return (
    <Callout tone="bad" block role="alert" className="m-3 rounded-lg p-4 text-sm">
      <div className="flex items-start gap-2">
        <XCircle size={18} className="text-bad shrink-0 mt-0.5" />
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2">
            <Badge tone="bad">{error.kind}</Badge>
            <span className="font-semibold break-all">{error.what || error.message}</span>
          </div>
          {error.why && error.why !== error.message && (
            <p className="mt-2">
              <span className="text-muted">Why: </span>
              {error.why}
            </p>
          )}
          {error.suggestions.length > 0 && (
            <div className="mt-3">
              <SectionTitle size="sm" className="justify-start mb-1">
                <Lightbulb size={12} className="inline" /> Troubleshooting
              </SectionTitle>
              <ul className="list-disc ml-5 space-y-0.5">
                {error.suggestions.map((s) => (
                  <li key={s}>{s}</li>
                ))}
              </ul>
            </div>
          )}
          {raw && error.details && !setup && !missing && <CodeBlock className="mt-3 mono text-xs bg-panel p-2 rounded overflow-auto max-h-40" text={JSON.stringify(error.details, null, 2)} />}
          {setup ? (
            <AddKeyButton provider={setup} className="mt-3" />
          ) : missing ? (
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <AddVariableButton variable={missing.variable} />
              <LinkButton icon={<BookOpen size={12} />} onClick={() => openDocs('api-testing/environments')}>
                How variables work
              </LinkButton>
              <AiAction variant="link" label="Explain with AI assistant" request={ask} preview={false} />
            </div>
          ) : (
            aiFix ? (
              <Button size="sm" variant="primary" className="mt-3" onClick={aiFix.onClick}>
                {aiFix.label}
              </Button>
            ) : (
              <AiAction variant="ghost" className="mt-3 -ml-2" label="Explain with AI assistant" request={ask} />
            )
          )}
        </div>
      </div>
    </Callout>
  );
}

function SourceBadge({ source }: { source: CheckResult['source'] }) {
  if (source === 'deterministic') return null;
  if (source === 'ai-judge')
    return (
      <Badge tone="judge" title="Model-generated judgement — not deterministic. Verify before relying on it.">
        <Bot size={10} /> AI judge
      </Badge>
    );
  return <Badge title={source === 'heuristic' ? 'Approximate heuristic metric' : 'Embedding-based semantic metric'}>{source}</Badge>;
}

export function CheckList({ checks, compact, actions }: { checks: CheckResult[]; compact?: boolean; actions?(c: CheckResult): ReactNode }) {
  if (!checks.length) return <div className="p-4 text-sm text-muted">No checks yet.</div>;
  const passed = checks.filter((c) => c.passed).length;
  return (
    <div className="text-sm">
      {!compact && (
        <div className={cx('px-3 py-2 font-medium flex items-center gap-2 border-b border-line', passed === checks.length ? 'text-ok' : 'text-bad')}>
          {passed === checks.length ? <CheckCircle2 size={15} /> : <XCircle size={15} />}
          {passed}/{checks.length} passed
        </div>
      )}
      {checks.map((c, i) => (
        <div key={i} className="px-3 py-1.5 border-b border-line last:border-0 flex items-start gap-2">
          {c.passed ? <CheckCircle2 size={14} className="text-ok mt-0.5 shrink-0" /> : <XCircle size={14} className="text-bad mt-0.5 shrink-0" />}
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 flex-wrap">
              <span className="font-medium">{c.name}</span>
              <SourceBadge source={c.source} />
              {c.score !== undefined && <Badge tone={c.passed ? 'ok' : 'bad'}>score {c.score}</Badge>}
              {actions?.(c)}
            </div>
            <div className="text-muted break-words">{c.message}</div>
            {c.explanation && (
              <div className="mt-1 text-xs border-l-2 border-judge/50 pl-2 text-muted">
                <span className="text-judge font-medium">Judge reasoning (AI-generated): </span>
                {c.explanation}
              </div>
            )}
            <EvidenceList check={c} />
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * The items a claim-by-claim check judged (claims, documents, statements, entities): what is still to verify first,
 * then what was demonstrated, each with its evidence. A person decides; the list is what they look at.
 */
export function EvidenceList({ check }: { check: CheckResult }) {
  const items = (check.metadata?.items as Array<{ text: string; ok: boolean; evidence?: string }> | undefined) ?? [];
  if (!items.length) return null;
  // what the check calls its verdicts (supported / not supported, useful / not useful …)
  const [okLabel, badLabel] = (check.metadata?.itemLabels as [string, string] | undefined) ?? ['demonstrated', 'still to verify'];
  const open = items.filter((i) => !i.ok);
  const done = items.filter((i) => i.ok);
  const row = (i: { text: string; ok: boolean; evidence?: string }, k: number) => (
    <li key={k} className="flex items-start gap-1.5">
      {i.ok ? <CheckCircle2 size={12} className="text-ok mt-0.5 shrink-0" /> : <CircleHelp size={12} className="text-warn mt-0.5 shrink-0" />}
      <span className="min-w-0">
        {i.text}
        {i.evidence && <span className="text-muted"> — {i.evidence}</span>}
      </span>
    </li>
  );
  return (
    <details className="mt-1 text-xs" open={!check.passed}>
      <summary className="cursor-pointer text-muted select-none">
        {open.length ? `${open.length} ${badLabel}, ` : ''}
        {done.length} {okLabel}
        {check.source === 'ai-judge' ? ' (AI-judged — check the evidence)' : ''}
      </summary>
      <ul className="mt-1 space-y-0.5 ml-1">
        {open.map(row)}
        {done.map((i, k) => row(i, open.length + k))}
      </ul>
    </details>
  );
}

export function StatusIcon({ status }: { status: string }) {
  if (status === 'passed') return <CheckCircle2 size={14} className="text-ok" />;
  if (status === 'skipped') return <CircleSlash size={14} className="text-warn" />;
  if (status === 'error') return <AlertTriangle size={14} className="text-bad" />;
  if (status === 'cancelled') return <CircleSlash size={14} className="text-muted" />;
  if (status === 'running') return <Loader2 size={14} className="text-accent animate-spin" />;

  return <XCircle size={14} className="text-bad" />;
}

/** Banner that marks content as AI-generated (spec §34, rule 17). */
export function AiGeneratedNotice({ children }: { children?: React.ReactNode }) {
  return (
    <div className="flex items-center gap-2 text-xs px-3 py-1.5 bg-judge/10 text-judge border-b border-judge/30">
      <Sparkles size={12} /> {children ?? 'AI-generated suggestion — verify before use. This is not a test result.'}
    </div>
  );
}
