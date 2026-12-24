import { useEffect, useState, type ReactNode } from 'react';
import { call } from '../api';
import { attempt, confirmAction, useApp } from '../store';
import { Button } from './ui';

interface Summary {
  commands: Array<{ command: string; args: string[]; at: string }>;
  hosts: Array<{ host: string; at: string }>;
  secretReads: { at: string } | null;
}

interface Asked {
  from: string[];
  allowed: boolean;
}
interface Review {
  programs: Array<Asked & { id: string; line: string; cwd?: string; env?: Record<string, string> }>;
  hosts: Array<Asked & { host: string }>;
  secretReads?: Asked;
  waiting: number;
}

const when = (iso: string) => new Date(iso).toLocaleDateString();

/** What the open workspace was allowed on this computer: programs, the hosts its scripts may reach, reading secrets; each can be forgotten. */
export function ScriptTrustPanel() {
  const [s, setS] = useState<Summary>();
  const workspace = useApp((a) => a.workspace?.name);
  const [review, setReview] = useState<Review>();
  const load = () => {
    void call<Summary>('scripts.trust').then(setS, () => setS(undefined));
    void call<Review>('scripts.review').then(setReview, () => setReview(undefined));
  };
  useEffect(load, [workspace]);
  const forget = async (what: { host?: string; secrets?: boolean; all?: boolean }, title: string) => {
    if (!(await confirmAction({ title, message: 'The next time a script or a program of this workspace needs it, TestPion asks again.', confirmLabel: 'Forget' }))) return;
    await attempt(async () => setS(await call<Summary>('scripts.forget', what)));
    load();
  };
  const allow = async (what: { programs?: string[]; hosts?: string[]; secrets?: boolean }) => {
    await attempt(async () => setReview(await call<Review>('scripts.allowReviewed', what)));
    load();
  };
  const asks = {
    programs: review?.programs.filter((p) => !p.allowed) ?? [],
    hosts: review?.hosts.filter((h) => !h.allowed) ?? [],
    secrets: review?.secretReads && !review.secretReads.allowed ? review.secretReads : undefined,
  };
  if (!s) return null;
  const none = !s.commands.length && !s.hosts.length && !s.secretReads;
  return (
    <div className="rounded-md border border-line p-3 text-sm flex flex-col gap-2" data-script-trust>
      <div className="font-medium">Script trust{workspace ? ` for ${workspace}` : ''}</div>
      <p className="text-muted">What you allowed this workspace on this computer. A workspace from git or an import starts with none of it.</p>
      {!!review?.waiting && (
        <div className="flex flex-col gap-2 rounded border border-line p-2" data-trust-asks>
          <div>
            Its files ask for {review.waiting === 1 ? 'something' : `${review.waiting} things`} you have not allowed. Allow them if you know where this workspace comes from: a program can do anything you can do here, and a script can send what it reads.
          </div>
          {asks.programs.map((p) => (
            <Ask key={p.id} kind="program" from={p.from} onAllow={() => void allow({ programs: [p.id] })}>
              Start <span className="mono break-all">{p.line}</span>
              {p.cwd ? ` in ${p.cwd}` : ''}
              {p.env ? ` with ${Object.entries(p.env).map(([k, v]) => `${k}=${v}`).join(', ')}` : ''}
            </Ask>
          ))}
          {asks.hosts.map((h) => (
            <Ask key={h.host} kind="host" from={h.from} onAllow={() => void allow({ hosts: [h.host] })}>
              Scripts send to <span className="mono">{h.host}</span>
            </Ask>
          ))}
          {asks.secrets && (
            <Ask kind="secrets" from={asks.secrets.from} onAllow={() => void allow({ secrets: true })}>
              Scripts read secret variables
            </Ask>
          )}
          {review.waiting > 1 && (
            <div>
              <Button size="sm" onClick={() => void allow({ programs: asks.programs.map((p) => p.id), hosts: asks.hosts.map((h) => h.host), secrets: !!asks.secrets })}>
                Allow all {review.waiting}
              </Button>
            </div>
          )}
        </div>
      )}
      {none && <p className="text-muted">Nothing is allowed yet: its scripts see no secrets and send only to the host of their own request.</p>}
      {s.secretReads && (
        <div className="flex items-center gap-2" data-trust-row="secrets">
          <span className="flex-1">Scripts may read secret variables <span className="text-muted">(since {when(s.secretReads.at)})</span></span>
          <Button size="sm" onClick={() => void forget({ secrets: true }, 'Forget that scripts may read secrets?')}>
            Forget
          </Button>
        </div>
      )}
      {s.hosts.map((h) => (
        <div key={h.host} className="flex items-center gap-2" data-trust-row="host">
          <span className="flex-1">
            Scripts may send to <span className="mono">{h.host === '*' ? 'any host' : h.host}</span> <span className="text-muted">(since {when(h.at)})</span>
          </span>
          <Button size="sm" onClick={() => void forget({ host: h.host }, `Forget ${h.host === '*' ? 'any host' : h.host}?`)}>
            Forget
          </Button>
        </div>
      ))}
      {s.commands.map((c) => (
        <div key={`${c.command} ${c.args.join(' ')}`} className="flex items-center gap-2" data-trust-row="program">
          <span className="flex-1 truncate">
            May start <span className="mono">{[c.command, ...c.args].join(' ')}</span> <span className="text-muted">(since {when(c.at)})</span>
          </span>
        </div>
      ))}
      {!none && (
        <div>
          <Button size="sm" onClick={() => void forget({ all: true }, 'Forget everything allowed for this workspace?')}>
            Forget everything
          </Button>
        </div>
      )}
    </div>
  );
}

/** One thing the workspace's files ask for, with where it comes from. */
function Ask({ kind, from, onAllow, children }: { kind: string; from: string[]; onAllow: () => void; children: ReactNode }) {
  return (
    <div className="flex items-center gap-2" data-trust-ask={kind}>
      <span className="flex-1">
        {children} <span className="text-muted">({from.join(', ')})</span>
      </span>
      <Button size="sm" onClick={onAllow}>
        Allow
      </Button>
    </div>
  );
}
