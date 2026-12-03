import { useState } from 'react';
import type { LoadSample } from '@testpion/shared';
import { formatBytes, formatMs } from '../lib/format';
import { Badge, SectionTitle, statusTone } from './ui';

const clock = (sec: number) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;

function Part({ title, headers, body, note }: { title: string; headers: Array<[string, string]>; body?: string; note?: string }) {
  return (
    <div className="min-w-0">
      <div className="text-xs text-muted mb-1">
        {title}
        {note ? ` · ${note}` : ''}
      </div>
      <pre className="mono text-xs whitespace-pre-wrap break-words rounded-md border border-line p-2 max-h-64 overflow-auto">{headers.map(([k, v]) => `${k}: ${v}`).join('\n') + (body ? `\n\n${body}` : '')}</pre>
    </div>
  );
}

/** The sample log of a load test: the failures (and one request in N) it kept; a row opens what was sent and what came back. */
export function LoadSamples({ samples }: { samples: LoadSample[] }) {
  const [open, setOpen] = useState<number | undefined>();
  const failed = samples.filter((s) => s.failed).length;
  const shown = samples.slice(0, 200);
  return (
    <div data-testid="load-samples">
      <SectionTitle>Sample log</SectionTitle>
      <div className="text-xs text-muted mb-1">
        {failed ? `The first ${failed.toLocaleString()} failed ${failed === 1 ? 'request' : 'requests'}` : 'No failed requests'}
        {samples.length > failed ? `, and ${(samples.length - failed).toLocaleString()} sampled ones` : ''}. Choose a row to read what was sent and what came back; secrets are masked.
      </div>
      <table className="w-full text-sm">
        <thead className="text-xs text-muted text-left">
          <tr>
            <th className="font-medium py-1">At</th>
            <th className="font-medium">User</th>
            <th className="font-medium">Request</th>
            <th className="font-medium">Status</th>
            <th className="font-medium text-right">Time</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((s, i) => (
            <SampleRow key={i} s={s} open={open === i} onToggle={() => setOpen(open === i ? undefined : i)} />
          ))}
        </tbody>
      </table>
      {samples.length > shown.length && <div className="text-xs text-muted mt-1">The other {samples.length - shown.length} are in the exports (Samples).</div>}
    </div>
  );
}

function SampleRow({ s, open, onToggle }: { s: LoadSample; open: boolean; onToggle(): void }) {
  const what = s.name ?? (s.method && s.url ? `${s.method} ${s.url}` : 'request');
  return (
    <>
      <tr className="border-t border-line cursor-pointer hover:bg-hover" data-testid="load-sample" aria-expanded={open} tabIndex={0} onClick={onToggle} onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), onToggle())}>
        <td className="py-1 pr-2 tabular-nums whitespace-nowrap">{clock(s.t)}</td>
        <td className="pr-2 tabular-nums">{s.user ?? ''}</td>
        <td className="pr-2 break-all">{what}</td>
        <td className="pr-2 whitespace-nowrap">{s.status !== undefined && <Badge tone={s.failed ? 'bad' : statusTone(s.status) === 'ok' ? 'ok' : 'default'}>{s.status}</Badge>}</td>
        <td className="text-right tabular-nums whitespace-nowrap">{formatMs(s.ms)}</td>
      </tr>
      {open && (
        <tr>
          <td colSpan={5} className="pb-3 pt-1">
            <div className="flex flex-col gap-2">
              {s.cause && <div className="text-sm text-bad break-words">{s.cause}</div>}
              {s.name && s.method && s.url && <div className="mono text-xs break-all">{`${s.method} ${s.url}`}</div>}
              {s.request && s.response ? (
                <div className="grid gap-2 md:grid-cols-2">
                  <Part title="Sent" headers={s.request.headers} body={s.request.body} />
                  <Part title="Came back" headers={s.response.headers} body={s.response.body} note={`${formatBytes(s.response.size)}${s.response.truncated ? ', the start of it' : ''}`} />
                </div>
              ) : (
                <div className="text-xs text-muted">{s.url ? 'Only what was counted is kept for this one: it went the fast way. The next failure of this request is kept with its response.' : 'What was sent is not kept for this kind of step: run the flow by itself to read it.'}</div>
              )}
            </div>
          </td>
        </tr>
      )}
    </>
  );
}
