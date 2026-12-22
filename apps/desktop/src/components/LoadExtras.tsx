import { useRef, useState } from 'react';
import { FileDown } from 'lucide-react';
import { asError, call } from '../api';
import { deliverSave, hasNativeDialogs, type SaveResult } from '../lib/files';
import { plural } from '../lib/format';
import type { KeyValue } from '../types';
import { KeyValueEditor } from './KeyValueEditor';
import { Button, Callout, Field, Input, ListInput, Modal, Toggle } from './ui';
import { VarInput } from './VarInput';

/**
 * Two more things the Load view does (the same as `testpion load --access-log` and `--export-jmx`): a server access log
 * as the target of a load test, with a preview of what would be sent, and the load test as an Apache JMeter plan.
 */

/** What the Access log target keeps in a load test's draft. */
export interface AccessLogDraft {
  logFile?: string;
  logBaseUrl?: string;
  logSpeed?: string;
  logMaxRequests?: string;
  logMethods?: string[];
  logAllowWrites?: boolean;
  logInclude?: string[];
  logExclude?: string[];
  logKeepStatic?: boolean;
  headers?: KeyValue[];
}

export const ACCESS_LOG_DEFAULTS = {
  logFile: '',
  logBaseUrl: '{{baseUrl}}',
  logSpeed: '',
  logMaxRequests: '',
  logMethods: [] as string[],
  logAllowWrites: false,
  logInclude: [] as string[],
  logExclude: [] as string[],
  logKeepStatic: false,
};

/** A path on this computer (C:\…, /var/…, ~/…) rather than a file of the workspace. */
const onThisComputer = (file: string) => /^([A-Za-z]:[\\/]|[\\/]|~)/.test(file);

/** A number field of the draft: its number, or the text as typed when it is not one above 0 (the backend then says so: it is never left out without a word). */
const numberOf = (text: string | undefined): number | string | undefined => {
  const t = (text ?? '').trim();
  return !t ? undefined : Number(t) > 0 ? Number(t) : t;
};

/** What is wrong with the speed or the most requests of a draft, as a sentence; undefined when both read. */
export function accessLogProblem(d: AccessLogDraft): string | undefined {
  if (typeof numberOf(d.logSpeed) === 'string') return `The speed is a number above 0 (1 is as recorded, 2 twice as fast), not ${d.logSpeed!.trim()}`;
  if (typeof numberOf(d.logMaxRequests) === 'string') return `The most requests is a number above 0, not ${d.logMaxRequests!.trim()}`;
  return undefined;
}

/** The draft as the `accessLog` of load.start (and the parameters of load.accessLogPreview). */
export function accessLogOf(d: AccessLogDraft) {
  const file = (d.logFile ?? '').trim();
  const speed = numberOf(d.logSpeed);
  const maxRequests = numberOf(d.logMaxRequests);
  return {
    ...(onThisComputer(file) ? { path: file } : { file }),
    baseUrl: (d.logBaseUrl ?? '').trim(),
    ...(speed !== undefined ? { speed } : {}),
    ...(maxRequests !== undefined ? { maxRequests } : {}),
    ...(d.logMethods?.length ? { methods: d.logMethods.map((m) => m.toUpperCase()) } : {}),
    allowWrites: !!d.logAllowWrites,
    ...(d.logInclude?.length ? { include: d.logInclude } : {}),
    ...(d.logExclude?.length ? { exclude: d.logExclude } : {}),
    keepStatic: !!d.logKeepStatic,
  };
}

/** What load.accessLogPreview answers: the log read and planned, nothing sent. */
interface AccessLogPreview {
  file: string;
  format: string;
  lines: number;
  read: number;
  skipped: Array<{ line: number; reason: string }>;
  skippedCount: number;
  truncated?: boolean;
  baseUrl: string;
  durationSec: number;
  stages: string;
  summary: { requests: number; peakRps: number; meanRps: number; byMethod: Record<string, number>; byPath: Array<{ path: string; count: number }>; dropped: Record<string, number> };
  notes: string[];
}

export function AccessLogFields({ value: d, onChange }: { value: AccessLogDraft; onChange(patch: AccessLogDraft): void }) {
  const [preview, setPreview] = useState<AccessLogPreview>();
  const [error, setError] = useState<string>();
  const [reading, setReading] = useState(false);
  const ready = !!d.logFile?.trim() && !!d.logBaseUrl?.trim();
  const problem = accessLogProblem(d);
  /** Counts the changes of the fields: an answer to a preview asked before the last one is not shown. */
  const edits = useRef(0);
  const set = (patch: AccessLogDraft) => {
    // (what is shown was read with the fields as they were)
    edits.current++;
    setPreview(undefined);
    setError(undefined);
    onChange(patch);
  };
  const choose = async () => {
    try {
      const r = await call<{ path: string } | null>('load.accessLogPick', {});
      if (r) set({ logFile: r.path });
    } catch (e) {
      setError(asError(e).message);
    }
  };
  const read = async () => {
    const asked = ++edits.current;
    setReading(true);
    try {
      const r = await call<AccessLogPreview>('load.accessLogPreview', accessLogOf(d));
      if (asked !== edits.current) return;
      setPreview(r);
      setError(undefined);
    } catch (e) {
      if (asked !== edits.current) return;
      setPreview(undefined);
      setError(asError(e).message);
    } finally {
      setReading(false);
    }
  };
  const p = preview;
  const left = p ? Object.entries(p.summary.dropped) : [];
  return (
    <div className="flex flex-col gap-3" data-access-log="">
      <Field
        label="Access log"
        hint="A log of your server: Apache or nginx (common, combined), JSON lines, an AWS load balancer or a W3C log, also as .gz. A file of the workspace (logs/access.log) or a path on this computer."
      >
        <div className="flex gap-2">
          <Input className="mono flex-1" aria-label="Access log" data-access-log-file="" value={d.logFile ?? ''} placeholder="logs/access.log" onChange={(e) => set({ logFile: e.target.value })} />
          <Button
            size="sm"
            className="h-8"
            data-access-log-choose=""
            disabled={!hasNativeDialogs()}
            reason="Choosing a file needs the desktop app: put the log in the workspace and type its path"
            onClick={() => void choose()}
          >
            Choose…
          </Button>
        </div>
      </Field>
      <Field label="Send to" hint="Where the requests of the log are sent: the address of a test system (http://localhost:8080), or a variable that holds it.">
        <VarInput className="h-8 mono" ariaLabel="Send to" value={d.logBaseUrl ?? ''} placeholder="http://localhost:8080" onChange={(logBaseUrl) => set({ logBaseUrl })} />
      </Field>
      <div className="grid grid-cols-2 gap-2">
        <Field label="Speed" hint="2 replays the log twice as fast, 0.5 at half the speed. Empty: as recorded.">
          <Input className="mono" aria-label="Speed" data-access-log-speed="" value={d.logSpeed ?? ''} placeholder="1" onChange={(e) => set({ logSpeed: e.target.value.replace(/[^0-9.]/g, '') })} />
        </Field>
        <Field label="Most requests" hint="The first ones in time. Empty: 10,000, which is also the most.">
          <Input
            className="mono"
            aria-label="Most requests"
            data-access-log-max=""
            value={d.logMaxRequests ?? ''}
            placeholder="10000"
            onChange={(e) => set({ logMaxRequests: e.target.value.replace(/[^0-9]/g, '') })}
          />
        </Field>
        <Field label="Only these paths" hint="Separated by commas. /api/** is everything under /api; * is anything but a slash. Empty: every path.">
          <ListInput className="mono" aria-label="Only these paths" data-access-log-include="" value={d.logInclude ?? []} placeholder="every path" onValue={(logInclude) => set({ logInclude })} />
        </Field>
        <Field label="Leave out" hint="Paths that are not replayed, written the same way.">
          <ListInput className="mono" aria-label="Leave out" data-access-log-exclude="" value={d.logExclude ?? []} placeholder="nothing" onValue={(logExclude) => set({ logExclude })} />
        </Field>
      </div>
      <Field label="Methods" hint="Separated by commas. Empty: GET and HEAD, which change nothing on the server.">
        <ListInput className="mono" aria-label="Methods" data-access-log-methods="" value={d.logMethods ?? []} placeholder="GET, HEAD" onValue={(logMethods) => set({ logMethods })} />
      </Field>
      <Toggle
        checked={!!d.logAllowWrites}
        onChange={(logAllowWrites) => set({ logAllowWrites })}
        data-access-log-writes=""
        label="Replay POST, PUT, PATCH and DELETE too, without a body (a log has none): only against a test system"
      />
      <Toggle checked={!!d.logKeepStatic} onChange={(logKeepStatic) => set({ logKeepStatic })} data-access-log-static="" label="Replay images, styles, scripts and fonts too" />
      <Field
        as="group"
        label="Headers"
        hint="Sent with every request, for example an authorization the test system asks for. Nothing but the method and the path is taken from the log: no cookies, no credentials, no bodies."
      >
        <div className="border border-line rounded-md p-1">
          <KeyValueEditor rows={d.headers ?? []} onChange={(headers) => onChange({ headers })} />
        </div>
      </Field>
      <div>
        <Button size="sm" data-access-log-read="" loading={reading} disabled={!ready || !!problem} reason={problem ?? 'Give the log and where its requests are sent first'} onClick={() => void read()}>
          Preview what would be sent
        </Button>
      </div>
      {(problem ?? error) && (
        <Callout tone="bad" block className="rounded-md p-2 text-xs" data-access-log-error="">
          {problem ?? error}
        </Callout>
      )}
      {p && (
        <div className="rounded-md border border-line p-2 text-xs flex flex-col gap-1.5" data-access-log-preview="">
          <div>
            <b className="tabular-nums">{plural(p.summary.requests, 'request')}</b> over <b className="tabular-nums">{p.durationSec} s</b> to <span className="mono">{p.baseUrl}</span>: at most{' '}
            {p.summary.peakRps} a second, {p.summary.meanRps} on average (
            {Object.entries(p.summary.byMethod)
              .map(([m, n]) => `${n} ${m}`)
              .join(', ')}
            ). Nothing was sent.
          </div>
          <div className="text-muted">
            {p.format} format · {plural(p.lines, 'line')} · {plural(p.read, 'request')} read
            {p.skippedCount > 0 && ` · ${plural(p.skippedCount, 'line')} not read (line ${p.skipped[0]?.line}: ${p.skipped[0]?.reason})`}
            {p.truncated && ' · the log has more: the rest was not read'}
          </div>
          {left.length > 0 && (
            <div className="text-muted" data-access-log-left-out="">
              Left out: {left.map(([why, n]) => `${n} ${why}`).join(', ')}
            </div>
          )}
          <table className="w-full">
            <tbody className="tabular-nums">
              {p.summary.byPath.slice(0, 8).map((x) => (
                <tr key={x.path} className="border-t border-line">
                  <td className="py-0.5 pr-2 mono break-all">{x.path}</td>
                  <td className="text-right">{x.count.toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {p.summary.byPath.length > 8 && <div className="text-muted">and {plural(p.summary.byPath.length - 8, 'more path')}</div>}
          <div className="text-muted mono truncate" title={p.stages}>
            Requests started a second: {p.stages}
          </div>
          {p.notes.map((n) => (
            <div key={n} className="text-muted">
              {n}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

interface JmxResult {
  notes: string[];
  summary: { threadGroups: number; samplers: number; assertions: number; extractors: number; timers: number };
  saved: SaveResult;
}

/**
 * Export as JMeter plan…: the load test in the view written as a .jmx file (saved where the person picks, or downloaded).
 * `request` gives what load.start would get; `reason` says why this target has no JMeter plan.
 */
export function JmxExportButton({ request, reason }: { request(): Record<string, unknown> | undefined; reason?: string }) {
  const [open, setOpen] = useState(false);
  const [secrets, setSecrets] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<JmxResult>();
  const [error, setError] = useState<string>();
  /** Counts the times the dialog was closed: the answer to an export asked before that is not shown when it opens again. */
  const closed = useRef(0);
  const close = () => {
    closed.current++;
    setOpen(false);
    setDone(undefined);
    setError(undefined);
  };
  const save = async () => {
    if (busy) return;
    const params = request();
    if (!params) return setError('There is no load test to export yet: give its target first.');
    const asked = closed.current;
    setBusy(true);
    setError(undefined);
    try {
      const r = await call<JmxResult>('load.exportJmx', { ...params, includeSecrets: secrets, save: true });
      // (a cancelled save dialog: nothing was written, the dialog stays as it was)
      if (deliverSave(r.saved) && asked === closed.current) setDone(r);
    } catch (e) {
      if (asked === closed.current) setError(asError(e).message);
    } finally {
      setBusy(false);
    }
  };
  const s = done?.summary;
  return (
    <>
      <Button
        size="sm"
        icon={<FileDown size={12} />}
        data-jmx-export=""
        disabled={!!reason}
        reason={reason}
        title="Export as a JMeter plan: write this load test as an Apache JMeter test plan (.jmx). Nothing is sent."
        onClick={() => setOpen(true)}
      >
        Export…
      </Button>
      {open && (
        <Modal
          title="Export as JMeter plan"
          help="performance/jmeter"
          onClose={close}
          onSubmit={done ? close : () => void save()}
          footer={
            done ? (
              <Button variant="primary" data-jmx-close="" onClick={close}>
                Close
              </Button>
            ) : (
              <>
                <Button onClick={close}>Cancel</Button>
                <Button variant="primary" data-jmx-save="" loading={busy} onClick={() => void save()}>
                  Export…
                </Button>
              </>
            )
          }
        >
          <div className="flex flex-col gap-3 text-sm" data-jmx-dialog="">
            {done && s ? (
              <>
                <div data-jmx-summary="">
                  Saved
                  {done.saved.path ? (
                    <>
                      {' '}
                      to <span className="mono break-all">{done.saved.path}</span>
                    </>
                  ) : (
                    ''
                  )}
                  : {plural(s.threadGroups, 'thread group')}, {plural(s.samplers, 'sampler')}, {plural(s.assertions, 'assertion')}, {plural(s.extractors, 'extractor')}, {plural(s.timers, 'timer')}.
                  Nothing was sent.
                </div>
                {done.notes.length > 0 ? (
                  <div data-jmx-notes="">
                    <div className="text-xs text-muted font-semibold mb-1">What JMeter does differently, and what to set before you run it</div>
                    <ul className="list-disc pl-5 text-xs flex flex-col gap-1">
                      {done.notes.map((n) => (
                        <li key={n}>{n}</li>
                      ))}
                    </ul>
                  </div>
                ) : (
                  <div className="text-xs text-muted" data-jmx-notes="">
                    Everything of the load test has a JMeter form: there is nothing to note.
                  </div>
                )}
                <div className="text-xs text-muted">
                  Open the file in JMeter, or run it: <code>jmeter -n -t plan.jmx -l results.jtl</code>
                </div>
              </>
            ) : (
              <>
                <p className="text-muted">
                  The target with its users, times, rate and think time becomes an Apache JMeter test plan (.jmx). The requests are written as they are, so their variables stay variables; what JMeter
                  has no form for is listed after the export. Nothing is sent.
                </p>
                <Toggle checked={secrets} onChange={setSecrets} data-jmx-secrets="" label="Write credentials as they are (otherwise each becomes a variable to set when the plan runs)" />
                {error && (
                  <Callout tone="bad" block className="rounded-md p-2 text-xs" data-jmx-error="">
                    {error}
                  </Callout>
                )}
              </>
            )}
          </div>
        </Modal>
      )}
    </>
  );
}
