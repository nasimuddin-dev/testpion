import { Lock } from 'lucide-react';
import { useEffect, useState } from 'react';
import { asError, call } from '../../api';
import { plural } from '../../lib/format';
import { Badge, Button, Callout, Empty, Modal } from '../ui';

interface Unreadable {
  program?: string;
  reason: 'untrusted' | 'pinned';
  hosts: Array<{ host: string; refused: number; last: string }>;
  refused: number;
  read: number;
  advice: string[];
}

/** HTTPS ▸ Programs that could not be read: one entry per program with the likely reason and what to do, instead of a failed row per connection. */
export function UnreadablePrograms({ version, onKeep, onCertificate, onClose }: { /** Read again when this changes (the capture's status). */ version: unknown; /** Keep these hosts encrypted from now on. */ onKeep(hosts: string[]): Promise<void>; onCertificate(): void; onClose(): void }) {
  const [data, setData] = useState<{ decrypt: boolean; rootFile?: string; programs: Unreadable[] }>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    let current = true;
    call<NonNullable<typeof data>>('debug.unreadable').then(
      (r) => current && (setData(r), setError(undefined)),
      (e) => current && setError(asError(e).message),
    );
    return () => void (current = false);
  }, [version]);
  const programs = data?.programs ?? [];
  return (
    <Modal title="Programs whose HTTPS could not be read" onClose={onClose} width={640} footer={<Button onClick={onClose}>Close</Button>}>
      <div className="grid gap-3" data-unreadable={programs.length}>
        {error && <Callout tone="bad">{error}</Callout>}
        {data && !programs.length && (
          <Empty title="Every program could be read">
            {data.decrypt ? 'No program refused the TestPion certificate in this session.' : 'HTTPS is not decrypted now: turn it on with HTTPS ▸ See inside HTTPS… and use the program.'}
          </Empty>
        )}
        {programs.map((p) => (
          <section key={p.program ?? ''} className="rounded-md border border-line p-3 grid gap-2 text-sm" data-unreadable-program={p.program ?? '(unknown)'} data-reason={p.reason}>
            <div className="flex items-center gap-2 min-w-0">
              <b className="truncate">{p.program ?? 'A program that was not recognised'}</b>
              <Badge tone="warn">{p.reason === 'pinned' ? 'own certificate' : 'root not trusted'}</Badge>
              <span className="text-xs text-muted">
                {plural(p.refused, 'connection')} refused{p.read ? `, ${plural(p.read, 'request')} read` : ''}
              </span>
              <Button size="sm" className="ml-auto" icon={<Lock size={12} />} onClick={() => void onKeep(p.hosts.map((h) => h.host))} title={`Stop decrypting these hosts, so that the program works while you capture: ${p.hosts.map((h) => h.host).join(', ')}`}>
                Keep encrypted
              </Button>
            </div>
            <p className="mono text-xs text-muted break-all">
              {p.hosts
                .slice(0, 8)
                .map((h) => h.host)
                .join(', ')}
              {p.hosts.length > 8 && ` and ${p.hosts.length - 8} more`}
            </p>
            <ul className="list-disc pl-5 text-xs grid gap-1">
              {p.advice.map((a) => (
                <li key={a}>{a}</li>
              ))}
            </ul>
          </section>
        ))}
        {programs.some((p) => p.reason === 'untrusted') && (
          <div className="flex items-center gap-2 text-xs text-muted min-w-0">
            <span className="min-w-0">
              The root certificate file: <span className="mono break-all">{data?.rootFile}</span>
            </span>
            <Button size="sm" className="ml-auto shrink-0" onClick={onCertificate}>
              Root certificate…
            </Button>
          </div>
        )}
      </div>
    </Modal>
  );
}
