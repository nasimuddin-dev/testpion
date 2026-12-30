import { Plus, Redo2, Trash2, Undo2 } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import type { DesignEdit, DesignOperation, DesignSchema, SpecDesign } from '@testpion/core';
import { asError, call } from '../api';
import { confirmAction, promptText, toastError } from '../store';
import { useSticky } from '../lib/sticky';
import { plural } from '../lib/format';
import { CodeBlock } from './CodeBlock';
import { TreeBadge } from './CollectionTree';
import { Badge, Bar, Button, Checkbox, cx, EmptyNote, Empty, ErrorNote, Field, IconButton, Input, SectionTitle, Select, Split, Textarea } from './ui';

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'TRACE'];
/** The methods an operation of this definition can have: QUERY since OpenAPI 3.2; one of the API's own (COPY, PURGE …) is offered where it is. */
const methodsFor = (openapi: string, now: string) => [...new Set([...METHODS, ...(/^3\.[01]\b/.test(openapi) ? [] : ['QUERY']), now])];
const TYPES = ['string', 'integer', 'number', 'boolean', 'object', 'any', 'date', 'date-time', 'uuid', 'email', 'uri', 'binary', 'int32', 'int64', 'float', 'double'];
const IN_DEFINITION = 'Shared by several operations (components): change it in the Definition tab';

/** What the right side shows: the document's own fields, an operation or a schema. */
type Shown = { kind: 'info' } | { kind: 'operation'; method: string; path: string } | { kind: 'schema'; name: string };
type Edit = (edits: DesignEdit[], then?: Shown) => Promise<boolean>;

/** A text that is written when the field is left (or on Enter); one the document refuses goes back to what it was. */
function EditText({
  value,
  onCommit,
  multiline,
  ...p
}: {
  value: string;
  onCommit(v: string): Promise<boolean>;
  multiline?: boolean;
  'aria-label'?: string;
  placeholder?: string;
  className?: string;
  list?: string;
  disabled?: boolean;
  title?: string;
}) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  const commit = () => {
    if (text !== value) void onCommit(text).then((ok) => !ok && setText(value));
  };
  if (multiline) return <Textarea autoGrow maxRows={8} value={text} onChange={(e) => setText(e.target.value)} onBlur={commit} {...p} />;
  return (
    <Input
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') commit();
        else if (e.key === 'Escape') setText(value);
      }}
      {...p}
    />
  );
}

/** A type: one word, with the types and the document's schemas offered; a schema a word cannot say is shown as it is. */
function TypeField({ type, outline, list, label, onCommit, disabled }: { type?: string; outline?: string; list: string; label: string; onCommit(v: string): Promise<boolean>; disabled?: string }) {
  return (
    <EditText
      aria-label={label}
      className="mono"
      list={list}
      value={type ?? ''}
      placeholder={outline ? 'As written' : 'No content'}
      disabled={!!disabled}
      title={disabled ?? (outline ? `As the document has it: ${outline.slice(0, 300)}. A type written here takes its place.` : 'A type, a schema of this definition, or one with [] for a list')}
      onCommit={onCommit}
    />
  );
}

/** The columns of the lists of parameters, answers and fields, their headings and one line. */
const GRID = 'grid gap-2 items-center';
function Heads({ columns, names }: { columns: string; names: string[] }) {
  return (
    <div className={cx(GRID, columns, 'text-xs text-muted')} aria-hidden>
      {names.map((n, i) => (
        <span key={i}>{n}</span>
      ))}
    </div>
  );
}

function Operation({ op, openapi, types, edit }: { op: DesignOperation; openapi: string; types: string; edit: Edit }) {
  const at = { method: op.method, path: op.path };
  const shown = (o: Partial<typeof at>): Shown => ({ kind: 'operation', ...at, ...o });
  const set = (s: Extract<DesignEdit, { op: 'set-operation' }>['set']) => edit([{ op: 'set-operation', ...at, set: s }]);
  const parameters = 'grid-cols-[minmax(0,1fr)_7rem_minmax(0,1fr)_minmax(0,1.5fr)_5rem_1.75rem]';
  const answers = 'grid-cols-[5rem_minmax(0,1.5fr)_minmax(0,1fr)_minmax(0,1fr)_1.75rem]';
  const addParameter = async () => {
    const name = (await promptText('Add a parameter', { message: `A query parameter of ${op.method} ${op.path}`, placeholder: 'limit', okLabel: 'Add' }))?.trim();
    if (name) await edit([{ op: 'set-parameter', ...at, name, in: 'query' }]);
  };
  const addResponse = async () => {
    const status = (await promptText('Add a response', { message: 'Its status: 201, 4XX or default', placeholder: '404', okLabel: 'Add' }))?.trim();
    if (status) await edit([{ op: 'set-response', ...at, status }]);
  };
  const remove = async () => {
    if (await confirmAction({ title: `Delete ${op.method} ${op.path}?`, message: 'The operation leaves the definition. Undo brings it back.', confirmLabel: 'Delete', danger: true }))
      await edit([{ op: 'delete-operation', ...at }], { kind: 'info' });
  };
  return (
    <div className="grid gap-4" data-design-operation={`${op.method} ${op.path}`}>
      <div className="flex items-end gap-2">
        <Field label="Method">
          <Select aria-label="Method" value={op.method} onChange={(e) => void edit([{ op: 'move-operation', ...at, to: { method: e.target.value } }], shown({ method: e.target.value }))}>
            {methodsFor(openapi, op.method).map((m) => (
              <option key={m}>{m}</option>
            ))}
          </Select>
        </Field>
        <Field label="Path" className="flex-1 min-w-0">
          <EditText aria-label="Path" className="mono" value={op.path} onCommit={(to) => edit([{ op: 'move-operation', ...at, to: { path: to.trim() } }], shown({ path: to.trim() }))} />
        </Field>
        <Button icon={<Trash2 size={13} />} onClick={() => void remove()}>
          Delete
        </Button>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Summary">
          <EditText aria-label="Summary" value={op.summary ?? ''} onCommit={(summary) => set({ summary })} />
        </Field>
        <Field label="Tag">
          <EditText aria-label="Tag" value={op.tag ?? ''} onCommit={(tag) => set({ tag })} />
        </Field>
        <Field label="Operation id">
          <EditText aria-label="Operation id" className="mono" value={op.operationId ?? ''} onCommit={(operationId) => set({ operationId })} />
        </Field>
        <Checkbox className="self-end pb-2 text-sm" label="Deprecated" checked={op.deprecated} onChange={(deprecated) => void set({ deprecated })} />
        <Field label="Description" className="sm:col-span-2">
          <EditText multiline aria-label="Description" value={op.description ?? ''} onCommit={(description) => set({ description })} />
        </Field>
      </div>

      <section className="grid gap-2" aria-label="Parameters">
        <SectionTitle
          size="sm"
          as="h3"
          right={
            <Button size="sm" icon={<Plus size={12} />} onClick={() => void addParameter()}>
              Add parameter
            </Button>
          }
        >
          Parameters
        </SectionTitle>
        {op.parameters.length ? (
          <Heads columns={parameters} names={['Name', 'In', 'Type', 'Description', 'Required', '']} />
        ) : (
          <EmptyNote>No parameters. Those of the path come with the path: /pets/{'{petId}'}.</EmptyNote>
        )}
        {op.parameters.map((p) => {
          const change = (s: NonNullable<Extract<DesignEdit, { op: 'set-parameter' }>['set']>) => edit([{ op: 'set-parameter', ...at, name: p.name, in: p.in, set: s }]);
          const off = p.shared ? IN_DEFINITION : p.in === 'querystring' ? 'It describes the whole query string: change it in the Definition tab' : undefined;
          const inPath = p.in === 'path' ? 'The path names it: change the path' : undefined;
          return (
            <div key={`${p.in}:${p.name}`} className={cx(GRID, parameters)} data-design-parameter={p.name}>
              <EditText aria-label={`Name of ${p.name}`} className="mono" value={p.name} disabled={!!(off ?? inPath)} title={off ?? inPath} onCommit={(name) => change({ name })} />
              <Select aria-label={`Place of ${p.name}`} value={p.in} disabled={!!(off ?? inPath)} title={off ?? inPath} onChange={(e) => void change({ in: e.target.value })}>
                {(p.in === 'path' || p.in === 'querystring' ? [p.in] : ['query', 'header', 'cookie']).map((x) => (
                  <option key={x}>{x}</option>
                ))}
              </Select>
              <TypeField label={`Type of ${p.name}`} list={types} type={p.type} outline={p.outline} disabled={off} onCommit={(type) => change({ type })} />
              <EditText aria-label={`Description of ${p.name}`} value={p.description ?? ''} disabled={!!off} title={off} onCommit={(description) => change({ description })} />
              <Checkbox aria-label={`${p.name} is required`} checked={p.required} disabled={!!(off ?? inPath)} reason={off ?? inPath} onChange={(required) => void change({ required })} />
              <IconButton size="md" label={`Remove ${p.name}`} disabled={!!inPath} reason={inPath} onClick={() => void edit([{ op: 'delete-parameter', ...at, name: p.name, in: p.in }])}>
                <Trash2 />
              </IconButton>
            </div>
          );
        })}
      </section>

      <section className="grid gap-2" aria-label="Request body">
        <SectionTitle
          size="sm"
          as="h3"
          right={
            op.body ? (
              <Button size="sm" icon={<Trash2 size={12} />} onClick={() => void edit([{ op: 'delete-body', ...at }])}>
                Remove body
              </Button>
            ) : (
              <Button size="sm" icon={<Plus size={12} />} onClick={() => void edit([{ op: 'set-body', ...at, set: { type: 'object' } }])}>
                Add body
              </Button>
            )
          }
        >
          Request body
        </SectionTitle>
        {op.body ? (
          <div className="flex items-end gap-2 flex-wrap">
            <Field label="Type" className="flex-1 min-w-32">
              <TypeField
                label="Body type"
                list={types}
                type={op.body.type}
                outline={op.body.outline}
                disabled={op.body.shared && IN_DEFINITION}
                onCommit={(type) => edit([{ op: 'set-body', ...at, set: { type } }])}
              />
            </Field>
            <Field label="Media type" className="flex-1 min-w-32">
              <EditText
                aria-label="Body media type"
                className="mono"
                value={op.body.media}
                disabled={!!op.body.shared}
                title={op.body.shared && IN_DEFINITION}
                onCommit={(media) => edit([{ op: 'set-body', ...at, set: { media } }])}
              />
            </Field>
            <Checkbox
              className="pb-2 text-sm"
              label="Required"
              checked={op.body.required}
              disabled={!!op.body.shared}
              reason={op.body.shared && IN_DEFINITION}
              onChange={(required) => void edit([{ op: 'set-body', ...at, set: { required } }])}
            />
          </div>
        ) : (
          <EmptyNote>No body.</EmptyNote>
        )}
        {op.body?.more && <p className="text-xs text-muted">Also as {op.body.more.join(', ')} (in the Definition tab).</p>}
      </section>

      <section className="grid gap-2" aria-label="Responses">
        <SectionTitle
          size="sm"
          as="h3"
          right={
            <Button size="sm" icon={<Plus size={12} />} onClick={() => void addResponse()}>
              Add response
            </Button>
          }
        >
          Responses
        </SectionTitle>
        <Heads columns={answers} names={['Status', 'Description', 'Type', 'Media type', '']} />
        {op.responses.map((r) => {
          const change = (s: NonNullable<Extract<DesignEdit, { op: 'set-response' }>['set']>) => edit([{ op: 'set-response', ...at, status: r.status, set: s }]);
          const off = r.shared ? IN_DEFINITION : undefined;
          const last = op.responses.length === 1 ? 'An operation needs one response at least' : undefined;
          return (
            <div key={r.status} className={cx(GRID, answers)} data-design-response={r.status}>
              <EditText aria-label={`Status ${r.status}`} className="mono" value={r.status} onCommit={(status) => change({ status: status.trim() })} />
              <EditText aria-label={`Description of ${r.status}`} value={r.description} disabled={!!off} title={off} onCommit={(description) => change({ description })} />
              <TypeField label={`Type of ${r.status}`} list={types} type={r.type} outline={r.outline} disabled={off} onCommit={(type) => change({ type: type.trim() || null })} />
              <EditText
                aria-label={`Media type of ${r.status}`}
                className="mono"
                value={r.media ?? ''}
                disabled={!!off || !r.media}
                title={off ?? (r.media ? undefined : 'Give the response a type first')}
                onCommit={(media) => change({ media })}
              />
              <IconButton size="md" label={`Remove ${r.status}`} disabled={!!last} reason={last} onClick={() => void edit([{ op: 'delete-response', ...at, status: r.status }])}>
                <Trash2 />
              </IconButton>
            </div>
          );
        })}
      </section>
    </div>
  );
}

function Schema({ schema, types, edit }: { schema: DesignSchema; types: string; edit: Edit }) {
  const columns = 'grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.3fr)_minmax(0,1fr)_4.5rem_4rem_1.75rem]';
  const used = schema.uses ? `Used in ${plural(schema.uses, 'place')} of the definition: give those another type first` : undefined;
  const addField = async () => {
    const name = (await promptText('Add a field', { message: `A field of ${schema.name}`, placeholder: 'name', okLabel: 'Add' }))?.trim();
    if (name) await edit([{ op: 'set-property', schema: schema.name, name }]);
  };
  return (
    <div className="grid gap-4" data-design-schema={schema.name}>
      <div className="flex items-end gap-2">
        <Field label="Name" className="flex-1 min-w-0">
          <EditText
            aria-label="Schema name"
            className="mono"
            value={schema.name}
            onCommit={(name) => edit([{ op: 'set-schema', name: schema.name, set: { name: name.trim() } }], { kind: 'schema', name: name.trim() })}
          />
        </Field>
        <Button icon={<Trash2 size={13} />} disabled={!!used} title={used} onClick={() => void edit([{ op: 'delete-schema', name: schema.name }], { kind: 'info' })}>
          Delete
        </Button>
      </div>
      <Field label="Description">
        <EditText multiline aria-label="Description" value={schema.description ?? ''} onCommit={(description) => edit([{ op: 'set-schema', name: schema.name, set: { description } }])} />
      </Field>
      {schema.properties ? (
        <section className="grid gap-2" aria-label="Fields">
          <SectionTitle
            size="sm"
            as="h3"
            right={
              <Button size="sm" icon={<Plus size={12} />} onClick={() => void addField()}>
                Add field
              </Button>
            }
          >
            Fields
          </SectionTitle>
          {schema.properties.length ? <Heads columns={columns} names={['Name', 'Type', 'Description', 'Choices', 'Required', 'Null', '']} /> : <EmptyNote>No fields yet.</EmptyNote>}
          {schema.properties.map((p) => {
            const change = (s: NonNullable<Extract<DesignEdit, { op: 'set-property' }>['set']>) => edit([{ op: 'set-property', schema: schema.name, name: p.name, set: s }]);
            return (
              <div key={p.name} className={cx(GRID, columns)} data-design-property={p.name}>
                <EditText aria-label={`Name of ${p.name}`} className="mono" value={p.name} onCommit={(name) => change({ name })} />
                <TypeField label={`Type of ${p.name}`} list={types} type={p.type} outline={p.outline} onCommit={(type) => change({ type })} />
                <EditText aria-label={`Description of ${p.name}`} value={p.description ?? ''} onCommit={(description) => change({ description })} />
                <EditText aria-label={`Choices of ${p.name}`} placeholder="cat, dog" value={p.enum?.join(', ') ?? ''} onCommit={(v) => change({ enum: v.split(',') })} />
                <Checkbox aria-label={`${p.name} is required`} checked={p.required} onChange={(required) => void change({ required })} />
                <Checkbox aria-label={`${p.name} may be null`} checked={p.nullable} onChange={(nullable) => void change({ nullable })} />
                <IconButton size="md" label={`Remove ${p.name}`} onClick={() => void edit([{ op: 'delete-property', schema: schema.name, name: p.name }])}>
                  <Trash2 />
                </IconButton>
              </div>
            );
          })}
        </section>
      ) : (
        <div className="grid gap-1">
          <p className="text-xs text-muted">Not a plain list of fields: change it in the Definition tab.</p>
          <CodeBlock className="mono text-xs bg-panel rounded p-2 overflow-auto max-h-64" text={schema.outline ?? ''} />
        </div>
      )}
    </div>
  );
}

function Info({ design, edit }: { design: SpecDesign; edit: Edit }) {
  const servers = (next: SpecDesign['servers']) => edit([{ op: 'set-servers', servers: next }]);
  const addServer = async () => {
    const url = (await promptText('Add a server', { message: 'Where the API answers', placeholder: 'https://api.example.com/v1', okLabel: 'Add' }))?.trim();
    if (url) await servers([...design.servers, { url }]);
  };
  return (
    <div className="grid gap-4" data-design-info>
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_10rem]">
        <Field label="Title">
          <EditText aria-label="Title" value={design.title} onCommit={(title) => edit([{ op: 'set-info', title }])} />
        </Field>
        <Field label="Version">
          <EditText aria-label="Version" value={design.version} onCommit={(version) => edit([{ op: 'set-info', version }])} />
        </Field>
        <Field label="Description" className="sm:col-span-2">
          <EditText multiline aria-label="Description" value={design.description ?? ''} onCommit={(description) => edit([{ op: 'set-info', description }])} />
        </Field>
      </div>
      <section className="grid gap-2" aria-label="Servers">
        <SectionTitle
          size="sm"
          as="h3"
          right={
            <Button size="sm" icon={<Plus size={12} />} onClick={() => void addServer()}>
              Add server
            </Button>
          }
        >
          Servers
        </SectionTitle>
        {!design.servers.length && <EmptyNote>No server: whoever reads the definition has to know the address.</EmptyNote>}
        {design.servers.map((s, i) => (
          <div key={i} className={cx(GRID, 'grid-cols-[minmax(0,1fr)_minmax(0,1fr)_1.75rem]')}>
            <EditText aria-label={`Address of server ${i + 1}`} className="mono" value={s.url} onCommit={(url) => servers(design.servers.map((x, j) => (j === i ? { ...x, url } : x)))} />
            <EditText
              aria-label={`Description of server ${i + 1}`}
              placeholder="Staging"
              value={s.description ?? ''}
              onCommit={(description) => servers(design.servers.map((x, j) => (j === i ? { ...x, description } : x)))}
            />
            <IconButton size="md" label={`Remove ${s.url}`} onClick={() => void servers(design.servers.filter((_, j) => j !== i))}>
              <Trash2 />
            </IconButton>
          </div>
        ))}
      </section>
    </div>
  );
}

/** What Undo and Redo go back to; `text`: the document they belong to (changed elsewhere since, they no longer fit). Kept by the view: it outlives the tab. */
export interface DesignHistory {
  text?: string;
  past: string[];
  future: string[];
}
export const NO_HISTORY: DesignHistory = { past: [], future: [] };

/**
 * An OpenAPI 3 definition designed by its fields: paths, parameters, bodies, answers and schemas. Every change is made in
 * the document's own text (comments and order stay), which is what the Definition tab shows and Save writes.
 */
export function ApiDesignPanel({ spec, text, onText, history, onHistory, readOnly }: { spec: string; text: string; onText(text: string): void; history: DesignHistory; onHistory(h: DesignHistory): void; /** Why it cannot be changed. */ readOnly?: string }) {
  const [design, setDesign] = useState<SpecDesign>();
  const [error, setError] = useState<string>();
  const [shown, setShown] = useSticky<Shown>(`apidef:design:${spec}`, { kind: 'info' });
  const types = useId();
  // the text as the last edit left it: edits made one after another build on each other
  const latest = useRef(text);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const { past, future } = history.text === text ? history : NO_HISTORY;
  const kept = useRef({ past, future });
  kept.current = { past, future };
  const read = (t: string) =>
    call<{ design: SpecDesign }>('openapi.design', { text: t }).then(
      (r) => {
        if (latest.current !== t) return;
        setDesign(r.design);
        setError(undefined);
      },
      (e) => latest.current === t && setError(asError(e).message),
    );
  const own = useRef<string>(undefined);
  useEffect(() => {
    latest.current = text;
    if (own.current === text) return;
    own.current = undefined;
    void read(text);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text]);

  const show = (next: string, h: Omit<DesignHistory, 'text'>) => {
    kept.current = h;
    onHistory({ text: next, ...h });
    own.current = next;
    latest.current = next;
    onText(next);
  };
  const edit: Edit = (edits, then) => {
    const run = async () => {
      const before = latest.current;
      try {
        const r = await call<{ design: SpecDesign; text: string }>('openapi.design', { text: before, edits });
        if (latest.current !== before) return false;
        setDesign(r.design);
        if (then) setShown(then);
        show(r.text, { past: [...kept.current.past.slice(-99), before], future: [] });
        return true;
      } catch (e) {
        toastError(e);
        return false;
      }
    };
    const done = queue.current.then(run);
    queue.current = done;
    return done;
  };
  const step = (back: boolean) => {
    const { past: p, future: f } = kept.current;
    const next = (back ? p : f).at(-1);
    if (next === undefined) return;
    const now = latest.current;
    show(next, back ? { past: p.slice(0, -1), future: [...f, now] } : { past: [...p, now], future: f.slice(0, -1) });
    void read(next);
  };

  if (error)
    return (
      <div className="p-3">
        <ErrorNote>{error}</ErrorNote>
      </div>
    );
  if (!design) return null;
  const addOperation = async () => {
    const said = (await promptText('Add an operation', { message: 'Its method and path; parameters in {braces}', placeholder: 'GET /pets/{petId}', okLabel: 'Add' }))?.trim();
    if (!said) return;
    const [, method, path] = /^(?:([a-z]+)\s+)?(\S.*)$/i.exec(said)!;
    const m = (method ?? 'GET').toUpperCase();
    await edit([{ op: 'add-operation', method: m, path: path! }], { kind: 'operation', method: m, path: path! });
  };
  const addSchema = async () => {
    const name = (await promptText('Add a schema', { message: 'A named shape that bodies and answers refer to', placeholder: 'Pet', okLabel: 'Add' }))?.trim();
    if (name) await edit([{ op: 'set-schema', name }], { kind: 'schema', name });
  };
  const op = shown.kind === 'operation' ? design.operations.find((o) => o.method === shown.method && o.path === shown.path) : undefined;
  const schema = shown.kind === 'schema' ? design.schemas.find((s) => s.name === shown.name) : undefined;
  const row = (on: boolean) => cx('w-full flex items-center gap-2 px-3 py-1 text-left text-sm rounded hover:bg-hover min-w-0', on && 'bg-hover text-fg');
  return (
    <div className="h-full flex flex-col min-h-0" data-api-design>
      <Bar>
        <Button size="sm" icon={<Undo2 size={12} />} disabled={!past.length} title={past.length ? 'Undo the last change' : 'Nothing to undo'} onClick={() => step(true)}>
          Undo
        </Button>
        <Button size="sm" icon={<Redo2 size={12} />} disabled={!future.length} title={future.length ? 'Redo' : 'Nothing to redo'} onClick={() => step(false)}>
          Redo
        </Button>
        <span className="text-xs text-muted truncate">{readOnly ?? 'Changes go into the document; Save writes it.'}</span>
      </Bar>
      <datalist id={types}>
        {[...design.schemas.flatMap((s) => [s.name, `${s.name}[]`]), ...TYPES, 'string[]', 'integer[]'].map((t) => (
          <option key={t} value={t} />
        ))}
      </datalist>
      <div className="flex-1 min-h-0">
        <Split id="api-design" initial={30} min={18}>
          <nav className="h-full overflow-auto py-1" aria-label="Parts of the API definition">
            <button className={row(!op && !schema)} aria-current={!op && !schema} onClick={() => setShown({ kind: 'info' })}>
              About this API
            </button>
            <SectionTitle
              right={
                !readOnly && (
                  <IconButton size="sm" label="Add operation" onClick={() => void addOperation()}>
                    <Plus />
                  </IconButton>
                )
              }
            >
              Operations
            </SectionTitle>
            {!design.operations.length && <EmptyNote inset>No operations yet.</EmptyNote>}
            {design.operations.map((o) => (
              <button
                key={`${o.method} ${o.path}`}
                className={row(o === op)}
                aria-current={o === op}
                title={o.summary}
                data-design-open={`${o.method} ${o.path}`}
                onClick={() => setShown({ kind: 'operation', method: o.method, path: o.path })}
              >
                <TreeBadge label={o.method} className={`method-${o.method}`} />
                <span className={cx('mono truncate', o.deprecated && 'line-through text-muted')}>{o.path}</span>
              </button>
            ))}
            <SectionTitle
              right={
                !readOnly && (
                  <IconButton size="sm" label="Add schema" onClick={() => void addSchema()}>
                    <Plus />
                  </IconButton>
                )
              }
            >
              Schemas
            </SectionTitle>
            {!design.schemas.length && <EmptyNote inset>No schemas yet.</EmptyNote>}
            {design.schemas.map((s) => (
              <button key={s.name} className={row(s === schema)} aria-current={s === schema} data-design-open={s.name} onClick={() => setShown({ kind: 'schema', name: s.name })}>
                <span className="mono truncate">{s.name}</span>
                {!s.uses && <Badge title="Nothing refers to it">unused</Badge>}
              </button>
            ))}
          </nav>
          <div className="h-full overflow-auto p-4">
            {/* a definition shared from another workspace is read here, changed there */}
            <fieldset disabled={!!readOnly} className="contents">
              {op ? (
                <Operation key={`${op.method} ${op.path}`} op={op} openapi={design.openapi} types={types} edit={edit} />
              ) : schema ? (
                <Schema key={schema.name} schema={schema} types={types} edit={edit} />
              ) : shown.kind === 'info' ? (
                <Info design={design} edit={edit} />
              ) : (
                <Empty title="No longer in the definition" actions={[{ label: 'About this API', onClick: () => setShown({ kind: 'info' }) }]}>
                  Pick another part on the left.
                </Empty>
              )}
            </fieldset>
          </div>
        </Split>
      </div>
    </div>
  );
}
