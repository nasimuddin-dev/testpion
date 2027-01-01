import { Plus, Trash2 } from 'lucide-react';
import type { CheckConfig } from '../types';
import { useState } from 'react';
import { Button, cx, IconButton, Input, ListInput, Select, Textarea } from './ui';
import { VarInput } from './VarInput';
import { JWT_KEY_HINT } from './JwtView';
import { expectedField, fieldText, jsonSchemaField, textField, typeInField, type FieldDraft, type Parsed } from './assertion-fields';
import { CHECK_DEFS, CHECK_GROUP_LABEL, type CheckDef } from '../lib/check-defs';

/**
 * A field of a check that keeps the text as typed (assertion-fields.ts): the stored value follows the text when the text
 * is a value, and the text is never rewritten under the cursor. Text that is not a value yet (half a JSON Schema) stays
 * in the field with what is wrong; nothing is stored until it is one.
 */
function DraftField({ value, field, onValue, label, multiline, className, placeholder, title }: { value: unknown; field: { parse(text: string): Parsed; show(v: unknown): string }; onValue(v: unknown): void; label: string; multiline?: boolean; className?: string; placeholder?: string; title?: string }) {
  const [draft, setDraft] = useState<FieldDraft & { problem?: string }>();
  const text = fieldText(draft, value, field.show);
  const problem = draft && text === draft.text ? draft.problem : undefined;
  const p = {
    className: cx(multiline ? 'mono text-xs' : 'h-7 min-h-7', className),
    placeholder,
    title: problem ?? title,
    value: text,
    'aria-label': label,
    'aria-invalid': problem ? (true as const) : undefined,
    'data-field-problem': problem,
    onChange: (e: { target: { value: string } }) => {
      const r = typeInField(e.target.value, value, field.parse);
      setDraft({ ...r.draft, problem: r.problem });
      if (r.commit) onValue(r.commit.value);
    },
    // leaving the field: the stored value in its usual writing (text that is not a value yet stays, with its mark)
    onBlur: () => setDraft((d) => (d?.problem ? d : undefined)),
  };
  return multiline ? <Textarea spellCheck={false} maxRows={10} {...p} /> : <Input {...p} />;
}

export function AssertionEditor({ checks, onChange, groups }: { checks: CheckConfig[]; onChange(c: CheckConfig[]): void; groups?: string[] }) {
  const defs = CHECK_DEFS.filter((d) => !groups || groups.includes(d.group));
  const set = (i: number, patch: Partial<CheckConfig>) => onChange(checks.map((c, j) => (j === i ? { ...c, ...patch } : c)));
  // a removed check moves the ones after it up a row: the rows are drawn anew, so no field keeps text typed for another check
  const [removed, setRemoved] = useState(0);
  const ignorePaths = (c: CheckConfig, i: number) => (
    <ListInput
      className="h-7 min-h-7 mono flex-1 min-w-40"
      placeholder="ignore, e.g. $.id, $..updatedAt, $.items[*].price"
      title="Paths not compared: [*] any index, * any key, $.. any depth"
      aria-label="Paths not compared"
      value={(c.ignore as string[]) ?? []}
      onValue={(ignore) => set(i, { ignore })}
    />
  );
  const byGroup = defs.reduce<Record<string, CheckDef[]>>((a, d) => ((a[d.group] ??= []).push(d), a), {});
  return (
    <div className="p-3 flex flex-col gap-2 text-sm">
      {checks.map((c, i) => {
        const def: CheckDef = CHECK_DEFS.find((d) => d.type === c.type) ?? { type: c.type, label: c.type, group: '', fields: ['path', 'expected'], what: '' };
        return (
          <div key={`${removed}:${i}`} className="flex flex-wrap items-center gap-2 rounded-md border border-line bg-panel px-2 py-1.5">
            <Select className="h-7 min-h-7 py-0" value={c.type} onChange={(e) => set(i, { type: e.target.value })} aria-label="Check type">
              {Object.entries(byGroup).map(([g, ds]) => (
                <optgroup key={g} label={CHECK_GROUP_LABEL[g] ?? g}>
                  {ds.map((d) => (
                    <option key={d.type} value={d.type}>
                      {d.label}
                    </option>
                  ))}
                </optgroup>
              ))}
            </Select>
            {def.fields.includes('path') && <input aria-label="Path" className="field h-7 min-h-7 mono w-44" placeholder="$.path (optional)" value={c.path ?? ''} onChange={(e) => set(i, { path: e.target.value || undefined })} />}
            {def.fields.includes('header') && <input aria-label="Header name" className="field h-7 min-h-7 mono w-40" placeholder="header name" value={String(c.header ?? '')} onChange={(e) => set(i, { header: e.target.value })} />}
            {def.fields.includes('metric') && <input aria-label={def.metricField?.[0] ?? 'Metric'} className="field h-7 min-h-7 mono w-40" placeholder={def.metricField?.[1] ?? 'metric'} value={String(c.metric ?? '')} onChange={(e) => set(i, { metric: e.target.value || undefined })} />}
            {def.fields.includes('tool') && <input aria-label="Tool name" className="field h-7 min-h-7 mono w-40" placeholder="tool name" value={String(c.tool ?? '')} onChange={(e) => set(i, { tool: e.target.value })} />}
            {def.fields.includes('expected') && (
              <DraftField className="mono flex-1 min-w-32" label="Expected value" placeholder={def.hint ?? 'expected (JSON or text)'} field={expectedField} value={c.expected} onValue={(expected) => set(i, { expected })} />
            )}
            {def.fields.includes('min') && <input aria-label="Minimum" className="field h-7 min-h-7 w-20" type="number" placeholder="min" value={String(c.min ?? '')} onChange={(e) => set(i, { min: e.target.value === '' ? undefined : Number(e.target.value) })} />}
            {def.fields.includes('max') && <input aria-label="Maximum" className="field h-7 min-h-7 w-24" type="number" placeholder="max" value={String(c.max ?? '')} onChange={(e) => set(i, { max: e.target.value === '' ? undefined : Number(e.target.value) })} />}
            {def.fields.includes('key') && <VarInput className="flex-1 min-w-56 h-7 min-h-7" ariaLabel="Key to check the signature" placeholder={JWT_KEY_HINT} value={typeof c.key === 'object' ? JSON.stringify(c.key) : String(c.key ?? '')} onChange={(key) => set(i, { key: key || undefined })} />}
            {def.fields.includes('threshold') && (
              <input aria-label="Threshold" className="field h-7 min-h-7 w-24" type="number" step="0.05" placeholder="threshold" value={String(c.threshold ?? '')} onChange={(e) => set(i, { threshold: e.target.value === '' ? undefined : Number(e.target.value) })} />
            )}
            {def.fields.includes('method') && (
              <Select className="h-7 min-h-7 py-0" value={String(c.method ?? 'lexical')} onChange={(e) => set(i, { method: e.target.value })}>
                <option value="lexical">wording</option>
                <option value="f1">shared words</option>
                <option value="embedding">meaning</option>
              </Select>
            )}
            {def.fields.includes('values') && (
              <ListInput className="h-7 min-h-7 mono flex-1 min-w-32" placeholder="canary values, comma separated (built-in detectors always on)" aria-label="Canary values" value={(c.values as string[]) ?? []} onValue={(values) => set(i, { values })} />
            )}
            {def.fields.includes('criteria') && (
              <input aria-label="Grading rule" className="field h-7 min-h-7 flex-1 min-w-48" placeholder="Grading rule, e.g. The answer is polite and correct" value={String(c.criteria ?? '')} onChange={(e) => set(i, { criteria: e.target.value })} />
            )}
            {def.fields.includes('judge') && (
              <input aria-label="AI reviewer (provider/model)"
                className="field h-7 min-h-7 mono w-48"
                placeholder="AI reviewer provider/model"
                value={c.judge ? `${(c.judge as { provider: string }).provider}/${(c.judge as { name?: string }).name ?? ''}` : ''}
                onChange={(e) => {
                  const [provider, ...rest] = e.target.value.split('/');
                  set(i, { judge: { provider, name: rest.join('/') || undefined, temperature: 0 } });
                }}
              />
            )}
            {def.fields.includes('spec') && (
              <input aria-label="OpenAPI file"
                className="field h-7 min-h-7 mono flex-1 min-w-48"
                placeholder="OpenAPI file in the workspace, e.g. openapi.yaml"
                title={def.hint}
                value={typeof c.spec === 'string' ? c.spec : ''}
                onChange={(e) => set(i, { spec: e.target.value })}
              />
            )}
            {def.fields.includes('operationId') && (
              <input aria-label="Operation id"
                className="field h-7 min-h-7 mono w-44"
                placeholder="operationId (optional)"
                title="By default the operation is found from the request's method and URL"
                value={String(c.operationId ?? '')}
                onChange={(e) => set(i, { operationId: e.target.value || undefined })}
              />
            )}
            {def.fields.includes('ignore') && ignorePaths(c, i)}
            {def.fields.includes('snapshot') && (
              <>
                <Select className="h-7 min-h-7 py-0" value={c.mode === 'values' ? 'values' : 'shape'} onChange={(e) => set(i, { mode: e.target.value })} title={def.hint} aria-label="Snapshot comparison">
                  <option value="shape">same shape</option>
                  <option value="values">same values</option>
                </Select>
                {ignorePaths(c, i)}
                <span className="text-xs text-muted" title={c.expected === undefined ? '' : JSON.stringify(c.expected, null, 2).slice(0, 2000)}>
                  {c.expected === undefined ? 'no snapshot yet' : `snapshot ${(JSON.stringify(c.expected).length / 1024).toFixed(1)} KB`}
                </span>
              </>
            )}
            {def.fields.includes('schema') &&
              (c.type === 'xml-schema' ? (
                // an XML Schema is text (XSD), written here or kept as a file of the workspace
                <>
                  <DraftField className="mono w-56" label="XML Schema file" placeholder="schema file, e.g. schemas/order.xsd" title="A file of the workspace (its xs:include and xs:import files are read beside it). Used when no schema is written here." field={textField} value={c.schemaFile} onValue={(schemaFile) => set(i, { schemaFile })} />
                  <DraftField multiline className="basis-full" label="XML Schema (XSD)" placeholder={'or the schema itself: <xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema"> … </xs:schema>'} field={textField} value={c.schema} onValue={(schema) => set(i, { schema })} />
                </>
              ) : (
                <DraftField className="mono flex-1 min-w-48" label="JSON Schema" placeholder='{"type":"object","required":["id"]} (blank = infer from expected)' field={jsonSchemaField} value={c.schema} onValue={(schema) => set(i, { schema })} />
              ))}
            <IconButton label="Remove check" className={cx('ml-auto')} onClick={() => (setRemoved((n) => n + 1), onChange(checks.filter((_, j) => j !== i)))}>
              <Trash2 />
            </IconButton>
            {def.what && (
              <div className="basis-full text-xs text-muted leading-snug" data-check-what={c.type}>
                {def.what}
              </div>
            )}
          </div>
        );
      })}
      <div>
        <Button size="sm" icon={<Plus size={12} />} onClick={() => onChange([...checks, { type: defs[0]?.type ?? 'status', ...(defs[0]?.type === 'status' ? { expected: 200 } : {}) }])}>
          Add check
        </Button>
      </div>
    </div>
  );
}
