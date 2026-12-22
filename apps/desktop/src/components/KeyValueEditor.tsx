import { Eye, EyeOff, Lock, Trash2 } from 'lucide-react';
import { useRef, useState } from 'react';
import { VARIABLE_TYPES, variableTypeProblem, type VariableType } from '@testpion/shared';
import type { KeyValue } from '../types';
import { Checkbox, cx, LinkButton, Textarea } from './ui';
import { VarInput } from './VarInput';

/**
 * Table editor for headers, params, variables and form fields.
 * A trailing empty row is always present so typing into it appends a new entry.
 */
export function KeyValueEditor({
  rows,
  onChange,
  keyPlaceholder = 'Key',
  valuePlaceholder = 'Value',
  allowSecret,
  allowType,
  allowFile,
  suggestions,
  secretStatus,
  bulkEdit,
  fixedKeys,
  valueSuggestions,
  noToggle,
}: {
  rows: KeyValue[];
  onChange(rows: KeyValue[]): void;
  keyPlaceholder?: string;
  valuePlaceholder?: string;
  allowSecret?: boolean;
  /** The rows are variables: each may have a type (Text, Number, Boolean, JSON); a value that does not fit says so. */
  allowType?: boolean;
  allowFile?: boolean;
  suggestions?: string[];
  secretStatus?: Record<string, boolean>;
  /** Offer a "Bulk edit" text mode (key:value per line, // prefix = disabled). */
  bulkEdit?: boolean;
  /** Keys are managed elsewhere (e.g. path variables): no new rows, keys read-only. */
  fixedKeys?: boolean;
  /** Suggested values by key (case-insensitive), e.g. Content-Type → application/json. */
  valueSuggestions?: Record<string, string[]>;
  /**
   * The rows are saved as a plain `name: value` map, which has no place for a row that is switched off (a flow step's
   * headers, extract, inputs, a flow's output): no Enabled tick box, so a row is either there or removed with its bin.
   */
  noToggle?: boolean;
}) {
  const [reveal, setReveal] = useState<Record<string, boolean>>({});
  const [bulk, setBulk] = useState(false);
  const ids = useRowIds(rows);
  if (bulk) return <BulkEditor rows={rows} onChange={onChange} onDone={() => setBulk(false)} />;
  const all = fixedKeys ? rows : [...rows, { key: '', value: '', enabled: true }];
  const allIds = [...ids.of, ids.blank];
  const update = (i: number, patch: Partial<KeyValue>) => {
    const kept = all.map((r, j) => ({ r: j === i ? { ...r, ...patch } : r, id: allIds[j]! })).filter(({ r }, j) => j < rows.length || r.key || r.value);
    ids.expect(
      kept.map((x) => x.r),
      kept.map((x) => x.id),
    );
    onChange(kept.map((x) => x.r));
  };
  const remove = (i: number) => {
    ids.expect(
      rows.filter((_, j) => j !== i),
      ids.of.filter((_, j) => j !== i),
    );
    onChange(rows.filter((_, j) => j !== i));
  };
  const listId = suggestions ? `kv-suggest-${suggestions.length}` : undefined;
  const valueLists = Object.fromEntries(Object.entries(valueSuggestions ?? {}).map(([k, v]) => [k.toLowerCase(), { id: `kv-values-${k.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`, values: v }]));
  return (
    <div className="text-sm">
      {suggestions && (
        <datalist id={listId}>
          {suggestions.map((s) => (
            <option key={s} value={s} />
          ))}
        </datalist>
      )}
      {Object.values(valueLists).map((l) => (
        <datalist key={l.id} id={l.id}>
          {l.values.map((v) => (
            <option key={v} value={v} />
          ))}
        </datalist>
      ))}
      <table className="w-full border-collapse table-fixed">
        <thead>
          <tr className="text-2xs text-muted text-left">
            {!noToggle && <th className="w-7" />}
            <th className="font-medium px-1.5 py-1 w-[35%]">{keyPlaceholder}</th>
            <th className="font-medium px-1.5 py-1">{valuePlaceholder}</th>
            {allowFile && <th className="w-16 font-medium">Type</th>}
            {allowType && <th className="w-24 font-medium px-1.5">Type</th>}
            {allowSecret && <th className="w-16 font-medium">Secret</th>}
            <th className="w-8" />
          </tr>
        </thead>
        <tbody>
          {all.map((r, i) => {
            const isNew = i === rows.length;
            const id = allIds[i]!;
            const masked = r.secret && !reveal[id];
            const typeProblem = allowType && r.enabled !== false ? variableTypeProblem(r.valueType, r.value) : undefined;
            return (
              <tr key={id} className={cx('border-t border-line group', r.enabled === false && 'opacity-50')}>
                {!noToggle && (
                  <td className="text-center">
                    {!isNew && <Checkbox aria-label="Enabled" checked={r.enabled !== false} onChange={(enabled) => update(i, { enabled })} />}
                  </td>
                )}
                <td className={cx(!noToggle && 'border-l border-line')}>
                  <input className="cell-input mono" list={listId} readOnly={fixedKeys} aria-label={isNew ? `New ${keyPlaceholder.toLowerCase()}` : `${keyPlaceholder} ${i + 1}`} placeholder={isNew ? keyPlaceholder : ''} value={r.key} onChange={(e) => update(i, { key: e.target.value })} />
                </td>
                <td className="border-l border-line">
                  <div className="flex items-center">
                    {masked || r.kind === 'file' ? (
                      <input
                        className="cell-input mono"
                        type={masked ? 'password' : 'text'}
                        aria-label={r.key ? `Value of ${r.key}` : valuePlaceholder}
                        placeholder={r.secret && secretStatus?.[r.key] ? '•••••• stored in OS keychain (type to replace)' : r.secret && secretStatus?.[r.key] === false && r.key ? 'No value on this computer: type it here' : r.kind === 'file' ? 'File path' : ''}
                        value={r.value}
                        onChange={(e) => update(i, { value: e.target.value })}
                      />
                    ) : (
                      // {{variables}} are highlighted (red when not defined) and autocompleted after typing {{
                      <VarInput cell className="flex-1 min-w-0" ariaLabel={r.key ? `Value of ${r.key}` : valuePlaceholder} placeholder={isNew ? valuePlaceholder : ''} value={r.value} list={valueLists[r.key.toLowerCase()]?.id} onChange={(value) => update(i, { value })} />
                    )}
                    {r.secret && (
                      <button className="px-1 text-muted hover:text-fg" aria-label={masked ? 'Reveal' : 'Hide'} onClick={() => setReveal({ ...reveal, [id]: !reveal[id] })}>
                        {masked ? <Eye size={13} /> : <EyeOff size={13} />}
                      </button>
                    )}
                  </div>
                </td>
                {allowFile && (
                  <td className="border-l border-line">
                    {!isNew && (
                      <select className="cell-input text-xs" aria-label={`Kind of ${r.key || 'field'}`} value={r.kind ?? 'text'} onChange={(e) => update(i, { kind: e.target.value as 'text' | 'file' })}>
                        <option value="text">Text</option>
                        <option value="file">File</option>
                      </select>
                    )}
                  </td>
                )}
                {allowType && (
                  <td className={cx('border-l border-line', typeProblem && 'bg-bad/10')} title={typeProblem ? `The value is ${typeProblem}` : undefined} data-type-problem={typeProblem ? r.key : undefined}>
                    {!isNew && (
                      <select
                        className={cx('cell-input text-xs', typeProblem && 'text-bad')}
                        aria-label={`Type of ${r.key || 'variable'}`}
                        aria-invalid={typeProblem ? true : undefined}
                        value={r.valueType ?? 'string'}
                        onChange={(e) => update(i, { valueType: e.target.value === 'string' ? undefined : (e.target.value as VariableType) })}
                      >
                        {VARIABLE_TYPES.map((t) => (
                          <option key={t.id} value={t.id}>
                            {t.label}
                          </option>
                        ))}
                      </select>
                    )}
                  </td>
                )}
                {allowSecret && (
                  <td className="border-l border-line text-center">
                    {!isNew && (
                      <button
                        className={cx('p-1 rounded', r.secret ? 'text-warn' : 'text-muted opacity-40 hover:opacity-100')}
                        aria-label="Toggle secret"
                        title={r.secret ? 'Secret: stored encrypted in the OS credential store, never in workspace files' : 'Mark as secret'}
                        onClick={() => update(i, { secret: !r.secret })}
                      >
                        <Lock size={13} />
                      </button>
                    )}
                  </td>
                )}
                <td className="text-center">
                  {!isNew && !fixedKeys && (
                    <button className="p-1 text-muted opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:text-bad" aria-label="Remove" onClick={() => remove(i)}>
                      <Trash2 size={13} />
                    </button>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {bulkEdit && (
        <LinkButton className="mt-1 ml-1 text-xs" onClick={() => setBulk(true)}>
          Bulk edit
        </LinkButton>
      )}
    </div>
  );
}

/**
 * A stable id for each row (the rows have none): a row keeps its id, so its fields (focus, a revealed secret, a field's own
 * state) stay with it when a row above it is removed; the empty row at the end keeps its id when typing makes it a row.
 * Rows changed elsewhere keep their ids when their number is the same, else get new ones.
 */
function useRowIds(rows: KeyValue[]): { of: string[]; blank: string; expect(rows: KeyValue[], ids: string[]): void } {
  const seq = useRef(0);
  const fresh = () => `kv-${++seq.current}`;
  const known = useRef<{ rows: KeyValue[]; ids: string[] } | undefined>(undefined);
  const blank = useRef<string | undefined>(undefined);
  blank.current ??= fresh();
  let k = known.current;
  if (!k || (k.rows !== rows && k.ids.length !== rows.length)) k = known.current = { rows, ids: rows.map(fresh) };
  else if (k.rows !== rows) k = known.current = { rows, ids: k.ids };
  return {
    of: k.ids,
    blank: blank.current,
    expect: (next, ids) => {
      known.current = { rows: next, ids };
      // the empty row became a row: the next empty row is a new one
      if (ids.includes(blank.current!)) blank.current = fresh();
    },
  };
}

/** Text mode: one `key:value` per line; lines starting with // are disabled. */
function BulkEditor({ rows, onChange, onDone }: { rows: KeyValue[]; onChange(rows: KeyValue[]): void; onDone(): void }) {
  const [text, setText] = useState(() => rows.map((r) => `${r.enabled === false ? '//' : ''}${r.key}:${r.value}`).join('\n'));
  const apply = (t: string) => {
    setText(t);
    onChange(
      t
        .split('\n')
        .filter((l) => l.trim())
        .map((l) => {
          const disabled = l.trimStart().startsWith('//');
          const line = disabled ? l.trimStart().slice(2) : l;
          const c = line.indexOf(':');
          const prev = rows.find((r) => r.key === (c >= 0 ? line.slice(0, c) : line).trim());
          return { ...prev, key: (c >= 0 ? line.slice(0, c) : line).trim(), value: c >= 0 ? line.slice(c + 1).trim() : '', enabled: !disabled };
        }),
    );
  };
  return (
    <div className="flex flex-col gap-1">
      <Textarea
        autoFocus
        aria-label="Bulk edit"
        className="field mono text-xs min-h-40 w-full"
        spellCheck={false}
        placeholder={'key:value\n//disabled-key:value'}
        value={text}
        onChange={(e) => apply(e.target.value)}
      />
      <div className="flex items-center gap-3 text-xs">
        <LinkButton  onClick={onDone}>
          Key-value edit
        </LinkButton>
        <span className="text-muted">One key:value per line · prefix with // to disable</span>
      </div>
    </div>
  );
}

export const COMMON_HEADERS = [
  'Accept',
  'Accept-Encoding',
  'Accept-Language',
  'Authorization',
  'Cache-Control',
  'Content-Type',
  'Cookie',
  'If-None-Match',
  'Origin',
  'User-Agent',
  'X-Request-Id',
  'X-Api-Key',
  'X-Correlation-Id',
];

/** Typical values of common request headers (suggested while typing a header's value). */
export const HEADER_VALUES: Record<string, string[]> = {
  Accept: ['application/json', 'application/xml', 'text/html', 'text/plain', 'text/event-stream', '*/*'],
  'Accept-Encoding': ['gzip, deflate, br', 'identity'],
  'Accept-Language': ['en-US,en;q=0.9', 'en', 'de', 'fr', 'es'],
  Authorization: ['Bearer {{accessToken}}', 'Basic {{basicAuth}}'],
  'Cache-Control': ['no-cache', 'no-store', 'max-age=0'],
  'Content-Type': ['application/json', 'application/x-www-form-urlencoded', 'multipart/form-data', 'application/xml', 'text/plain', 'application/graphql'],
  'X-Request-Id': ['{{$uuid}}'],
  'X-Correlation-Id': ['{{$uuid}}'],
  'X-Api-Key': ['{{apiKey}}'],
};
