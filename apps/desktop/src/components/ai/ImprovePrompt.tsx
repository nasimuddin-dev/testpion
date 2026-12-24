import { Sparkles, Square } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { OptimizePlan, OptimizeProgress, OptimizeResult } from '@testpion/core';
import { asError, call, on } from '../../api';
import { useAiEnabled } from '../../lib/use-ai-enabled';
import { confirmAction, toastError, useApp } from '../../store';
import { Button, cx } from '../ui';

/**
 * "Improve with AI…" of an evaluation's prompt: rewrites it from the cases that fail, runs each rewrite on the cases and saves the
 * best as a version in the list below (the same loop as `testpion eval optimize`). The evaluation keeps its prompt.
 */
export function ImprovePrompt({ evaluation, reason }: { evaluation?: string; /** Why it cannot be used now. */ reason?: string }) {
  const aiOn = useAiEnabled();
  const [running, setRunning] = useState<string>();
  const [progress, setProgress] = useState<OptimizeProgress>();
  const [result, setResult] = useState<OptimizeResult>();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => void (mounted.current = false);
  }, []);
  useEffect(() => setResult(undefined), [evaluation]);
  useEffect(() => (running ? on<OptimizeProgress & { requestId: string }>('eval.optimize', (e) => e.requestId === running && setProgress(e)) : undefined), [running]);
  if (!aiOn) return null;

  const start = async () => {
    const environment = useApp.getState().environment;
    try {
      const { plan } = await call<{ plan: OptimizePlan }>('eval.optimize', { evaluation, environment, dryRun: true });
      const ok = await confirmAction({
        title: 'Improve the prompt with AI?',
        message: `The AI rewrites the prompt from the cases that fail, and each rewrite is run on the cases. ${plan.heldBack ? `${plan.heldBack} cases are held back from the AI to check that it learned the task. ` : ''}${plan.summary}${plan.capUsd !== undefined ? `; it stops at $${plan.capUsd.toFixed(2)}` : ''}. The best one is saved as a version; your prompt stays as it is.`,
        confirmLabel: 'Improve',
      });
      if (!ok) return;
      const requestId = crypto.randomUUID();
      setResult(undefined);
      setProgress(undefined);
      setRunning(requestId);
      const { result: r } = await call<{ result: OptimizeResult }>('eval.optimize', { evaluation, environment, confirm: true, requestId });
      if (mounted.current) setResult(r);
      else useApp.getState().toast(r.text, r.saved ? 'success' : 'info');
    } catch (e) {
      if (asError(e).kind !== 'CancelledError') toastError(e);
    } finally {
      setRunning(undefined);
    }
  };
  const where = !progress
    ? 'Starting…'
    : progress.step === 'rewrite'
      ? `Writing rewrite ${progress.round} of ${progress.rounds}…`
      : `${progress.round ? `Running rewrite ${progress.round} of ${progress.rounds}` : 'Running the prompt in use'}: ${progress.done ?? 0} of ${progress.cases ?? 0} cases`;
  return (
    <>
      {running ? (
        <>
          <Button size="sm" icon={<Square size={12} />} onClick={() => void call('ai.cancel', { id: running }).catch(toastError)} data-prompt-improve-stop>
            Stop
          </Button>
          <span className="text-xs text-muted tabular-nums" role="status" data-prompt-improve-progress>
            {where}
          </span>
        </>
      ) : (
        <Button
          size="sm"
          icon={<Sparkles size={12} />}
          onClick={() => void start()}
          disabled={!!reason}
          reason={reason}
          title="Rewrite the prompt from its failing cases, run each rewrite and keep the best as a version"
          data-prompt-improve
        >
          Improve with AI…
        </Button>
      )}
      {result && (
        <div className="basis-full rounded-md border border-line p-2 text-xs flex flex-col gap-1" role="status" data-prompt-improve-result={result.saved ? 'saved' : 'none'}>
          <p>{result.text}</p>
          <ul className="text-muted">
            {result.rounds.map((r) => (
              <li key={r.round} className={cx('tabular-nums', r.better && 'text-ok')}>
                {r.round ? `Rewrite ${r.round}` : 'In use'}: {r.score.passed} of {r.score.total} passed{r.changes ? ` · ${r.changes}` : ''}
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}
