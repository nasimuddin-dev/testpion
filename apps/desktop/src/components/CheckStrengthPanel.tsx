/** "Would these checks notice?": the answer on screen broken in the ways APIs break, and which of it the checks would let through. */
import { useEffect, useState } from 'react';
import { ShieldQuestion } from 'lucide-react';
import type { CheckConfig } from '../types';
import { call } from '../api';
import { useApp } from '../store';
import { Button } from './ui';

interface Strength {
  tried: number;
  noticed: number;
  missed: Array<{ kind: string; path?: string; what: string }>;
  unused: Array<{ name: string; message: string }>;
  suggested?: { checks: CheckConfig[]; noticed: number };
  fieldsLeftOut?: number;
}
export interface StrengthAnswer {
  status: number;
  headers: Array<[string, string]>;
  body: string;
  latencyMs?: number;
}

export function CheckStrengthPanel({
  request,
  collectionId,
  requestId,
  checks,
  testScript,
  answer,
  onAdd,
}: {
  request: { method: string; url: string };
  collectionId?: string;
  requestId?: string;
  checks: CheckConfig[];
  testScript?: string;
  /** The answer to try them on; a text says why there is none. */
  answer: StrengthAnswer | string;
  onAdd(checks: CheckConfig[]): void;
}) {
  const environment = useApp((s) => s.environment);
  const [result, setResult] = useState<Strength>();
  const [busy, setBusy] = useState(false);
  const [all, setAll] = useState(false);
  // a result is about the checks it was made with
  const about = JSON.stringify([checks, testScript]);
  useEffect(() => setResult(undefined), [about, answer]);
  const run = async () => {
    setBusy(true);
    try {
      setResult(
        await call<Strength>('col.checkStrength', {
          collectionId,
          requestId,
          request: { method: request.method, url: request.url },
          checks,
          testScript,
          response: answer,
          environment: environment || undefined,
        }),
      );
      setAll(false);
    } catch (e) {
      useApp.getState().toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const why = typeof answer === 'string' ? answer : undefined;
  return (
    <div className="px-3 pb-3 flex flex-col gap-2 text-sm" data-check-strength>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          icon={<ShieldQuestion size={12} />}
          loading={busy}
          disabled={!!why}
          title={why ?? 'Breaks the answer in the ways APIs break and sees which of it these checks and the test script notice. Nothing is sent.'}
          onClick={() => void run()}
        >
          Would these checks notice?
        </Button>
        {result && (
          <span role="status">
            {result.noticed} of {result.tried} broken answers would be noticed
          </span>
        )}
      </div>
      {result && result.missed.length > 0 && (
        <div className="rounded-md border border-line bg-panel px-3 py-2">
          <div className="text-xs font-semibold text-muted pb-1">These would pass</div>
          <ul className="list-disc pl-4">
            {result.missed.slice(0, all ? undefined : 8).map((m) => (
              <li key={m.what}>{m.what}</li>
            ))}
          </ul>
          <div className="flex flex-wrap items-center gap-2 pt-2">
            {result.suggested && (
              <Button size="sm" onClick={() => onAdd(result.suggested!.checks)} title={`Adds: ${result.suggested.checks.map((c) => c.type).join(', ')}`}>
                {`Add ${result.suggested.checks.length === 1 ? 'a check' : `${result.suggested.checks.length} checks`} (then ${result.suggested.noticed} of ${result.tried})`}
              </Button>
            )}
            {!all && result.missed.length > 8 && (
              <Button size="sm" variant="ghost" onClick={() => setAll(true)}>
                {`Show all ${result.missed.length}`}
              </Button>
            )}
          </div>
        </div>
      )}
      {result?.unused.map((u) => (
        <div key={u.name} className="text-xs text-muted">
          Not used: {u.name}: {u.message}
        </div>
      ))}
    </div>
  );
}
