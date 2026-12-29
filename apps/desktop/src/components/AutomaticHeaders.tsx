import { automaticHeaders, omittedHeaders, type AutomaticHeaderSource } from '@testpion/shared';
import type { InheritedHeaderChoices } from '../lib/inherited-auth';
import { useApp } from '../store';
import type { HttpSettings } from '../types';
import { Checkbox, cx, SectionTitle } from './ui';

const STATE_NOTE = { sent: '', replaced: 'Your own header is sent instead', 'left-out': 'Left out' } as const;

/**
 * The headers TestPion adds by itself, below the ones a person writes: what each is, and a tick box to leave it out
 * (`settings.omitHeaders`). One list for a request, a folder and a collection.
 */
export function AutomaticHeaders({ request, inherited, onSettings }: { request: AutomaticHeaderSource & { settings?: HttpSettings }; inherited?: InheritedHeaderChoices; onSettings(s: HttpSettings): void }) {
  const version = useApp((s) => s.info?.version);
  // the request's own list wins as a whole over its folder's
  const omit = omittedHeaders(request.settings?.omitHeaders ?? inherited?.omitHeaders);
  const fromParent = !request.settings?.omitHeaders && omit.length > 0;
  const rows = automaticHeaders({ ...request, headers: [...(request.headers ?? []), ...(inherited?.headers ?? [])], settings: { omitHeaders: omit } }, version);
  const toggle = (name: string, send: boolean) => {
    const next = [...omit.filter((n) => n !== name.toLowerCase()), ...(send ? [] : [name.toLowerCase()])];
    // an empty list of its own is kept only where it says something: "send all of them, whatever the folder says"
    onSettings({ ...request.settings, omitHeaders: next.length || inherited?.omitHeaders?.length ? next : undefined });
  };
  return (
    <div className="pt-4 text-sm" data-automatic-headers>
      <SectionTitle size="sm" className="px-1 pb-1">Sent automatically</SectionTitle>
      <p className="text-xs text-muted px-1 pb-2">
        TestPion adds these by itself. Clear the tick to leave one out, or write a header of the same name above to send your own.
        {fromParent && ' What is left out now comes from the folder or the collection.'}
      </p>
      <table className="w-full border-collapse table-fixed">
        <tbody>
          {rows.map((h) => (
            <tr key={h.name} className={cx('border-t border-line', h.state !== 'sent' && 'opacity-60')} data-automatic-header={h.name} data-state={h.state}>
              <td className="w-7 text-center">
                <Checkbox aria-label={`Send ${h.name}`} checked={h.state === 'sent'} disabled={!!h.fixed || h.state === 'replaced'} onChange={(on) => toggle(h.name, on)} />
              </td>
              <td className="px-1.5 py-1 mono w-[35%] truncate">{h.name}</td>
              <td className={cx('px-1.5 py-1 mono truncate', h.state !== 'sent' && 'line-through')} title={h.value}>{h.value}</td>
              <td className="px-1.5 py-1 text-xs text-muted truncate" title={h.why}>{STATE_NOTE[h.state] || (h.fixed ? `${h.why}; always sent` : h.why)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
