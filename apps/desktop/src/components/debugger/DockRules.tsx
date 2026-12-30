import { Check, Pencil, Plus, RotateCcw, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { call } from '../../api';
import { toastError, useApp } from '../../store';
import { deleteWithUndo } from '../../lib/undo-delete';
import { useDoc } from '../../lib/docs';
import { Button, cx, Empty, type EmptyAction, Field, FilterInput, IconButton, Input, Menu, type MenuItem, Segmented, Select, Toggle } from '../ui';
import { SCRIPT_TEMPLATE } from './RuleScriptFields';
import type { Rule, RuleColumn, RuleCondition, RuleKind, RuleOperator, RulesState } from '../DebuggerRules';
import { RulesApproval } from './RulesApproval';
import { plural } from '../../lib/format';

const toast = (m: string) => useApp.getState().toast(m, 'success');

/**
 * THE delete of a Debugger rule (the rules page and the dock's rule panels): at once, with Undo in the message; Undo
 * saves the rule again as it was and puts it back at its place in the order (the first matching reply, redirect or
 * breakpoint wins, so the place matters). `onChange` gets the rules as the engine keeps them after each step.
 */
export function deleteRuleWithUndo(r: Rule, at: number, onChange: (s: RulesState) => void): Promise<boolean> {
  return deleteWithUndo({
    what: `the rule "${r.name}"`,
    run: async () => onChange(await call<RulesState>('debug.deleteRule', { id: r.id })),
    undo: async () => {
      const saved = await call<RulesState & { rule?: Rule }>('debug.saveRule', { rule: r });
      onChange(await call<RulesState>('debug.moveRule', { id: saved.rule?.id ?? r.id, to: Math.max(0, at) }));
    },
  });
}

/** The hits keep counting while traffic flows: the rule panels read them again every two seconds, while the Debugger is on screen. */
export function useLiveRules(onChange: (s: RulesState) => void) {
  const { active } = useDoc();
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => void call<RulesState>('debug.rules').then(onChange, () => undefined), 2000);
    return () => clearInterval(t);
  }, [onChange, active]);
}

/**
 * One list of rules of some kinds, the same in every rule panel: a filter, a box that turns a rule on or off, its
 * name with what it does under it, how many requests it acted on; double-click or the pencil edits, the bin removes.
 * With no rules yet, the panel says what a rule does here and offers to make one (the same action as the + button).
 */
export function RuleList({
  state,
  kinds,
  onChange,
  onEdit,
  add,
  empty,
}: {
  state?: RulesState;
  kinds: RuleKind[];
  onChange(s: RulesState): void;
  onEdit(r: Rule): void;
  /** The + button: one action, or a menu of them. */
  add: { label: string; onClick?(): void; items?: MenuItem[] };
  empty: string;
}) {
  const [find, setFind] = useState('');
  const f = find.trim().toLowerCase();
  const rules = (state?.rules ?? []).filter((r) => kinds.includes(r.kind) && (!f || r.name.toLowerCase().includes(f) || (r.summary ?? '').toLowerCase().includes(f)));
  const hits = state?.hits ?? {};
  const act = (p: Promise<RulesState>) => void p.then(onChange, toastError);
  // every rule of this panel at once, with one Undo that puts them back where they were
  const clearAll = () => {
    const all = state?.rules ?? [];
    const mine = all.map((r, at) => ({ r, at })).filter((x) => kinds.includes(x.r.kind));
    void deleteWithUndo({
      what: `all ${plural(mine.length, 'rule')} of this list`,
      run: async () => {
        let s: RulesState | undefined;
        try {
          for (const { r } of mine) s = await call<RulesState>('debug.deleteRule', { id: r.id });
        } finally {
          // a failure part-way still shows what is left (the panel is not stale)
          if (s) onChange(s);
        }
      },
      undo: async () => {
        let s: RulesState | undefined;
        for (const { r, at } of mine) {
          const saved = await call<RulesState & { rule?: Rule }>('debug.saveRule', { rule: r });
          s = await call<RulesState>('debug.moveRule', { id: saved.rule?.id ?? r.id, to: at });
        }
        if (s) onChange(s);
      },
    });
  };
  const addButton = (
    <Button size="sm" icon={<Plus size={12} />} onClick={add.onClick} title={add.label}>
      Add
    </Button>
  );
  // the empty state's buttons: the + button's action, or each of its menu's choices
  const addActions: EmptyAction[] = add.onClick
    ? [{ label: add.label, icon: <Plus size={13} />, onClick: add.onClick }]
    : (add.items ?? []).filter((i) => i.onSelect).map((i) => ({ label: String(i.label), icon: <Plus size={13} />, onClick: () => void i.onSelect!() }));
  return (
    <div className="flex-1 min-h-0 flex flex-col" data-rule-list={kinds.join(',')}>
      {state?.needsApproval && kinds.some((k) => k !== 'ignore' && k !== 'only' && k !== 'highlight') && (
        <div className="p-2 border-b border-line">
          <RulesApproval state={state} onChange={onChange} />
        </div>
      )}
      <div className="flex flex-wrap items-center gap-1 p-2 border-b border-line">
        <FilterInput className="flex-1" placeholder="Filter rules" label="Filter rules" value={find} onChange={setFind} />
        <IconButton size="md" label="Reset hits: count the hits from zero" onClick={() => act(call<RulesState>('debug.resetRuleHits'))}>
          <RotateCcw />
        </IconButton>
        <Button
          size="sm"
          variant="ghost"
          icon={<Trash2 size={12} />}
          disabled={!rules.length || !!f}
          reason={!rules.length ? 'No rules to remove' : 'Clear the search box first: Remove all takes the whole list, not the rows found'}
          title={`Remove all ${plural(rules.length, 'rule')} of this list (Undo brings them back)`}
          data-clear-rules
          onClick={clearAll}
        >
          Remove all
        </Button>
        {add.items ? <Menu width={220} items={add.items} trigger={addButton} /> : addButton}
      </div>
      {rules.length > 0 && (
        <div className="flex items-center h-7 text-xs text-muted bg-panel border-b border-line px-2 shrink-0">
          <span className="w-11" />
          <span className="flex-1">Rule</span>
          <span className="w-14 text-right">Hits</span>
          <span className="w-12" />
        </div>
      )}
      {!rules.length ? (
        <Empty title={f ? 'No rule matches' : 'No rules yet'} actions={f ? undefined : addActions}>
          {f ? 'Change the filter.' : empty}
        </Empty>
      ) : (
        <div className="flex-1 min-h-0 overflow-auto">
          {rules.map((r) => (
            <div
              key={r.id}
              role="row"
              data-rule={r.id}
              className={cx('group flex items-center min-h-8 py-1 px-2 text-xs border-b border-line/40 hover:bg-hover', !r.enabled && 'text-muted')}
              onDoubleClick={() => onEdit(r)}
              title="Double-click to edit"
            >
              <Toggle
                className="w-11 shrink-0"
                checked={r.enabled}
                aria-label={`${r.enabled ? 'Turn off' : 'Turn on'} ${r.name}`}
                title={r.enabled ? 'Turn off' : 'Turn on'}
                onChange={(enabled) => act(call<RulesState>('debug.setRuleEnabled', { id: r.id, enabled }))}
              />
              <span className="flex-1 min-w-0">
                <span className="block truncate">{r.name}</span>
                {r.summary && <span className="block truncate text-xs text-muted">{r.summary}</span>}
              </span>
              <span className="w-14 text-right tabular-nums" title="Requests this rule acted on">
                {hits[r.id] ?? 0}
              </span>
              <span className="w-12 flex justify-end gap-0.5">
                <button type="button" className="p-0.5 text-muted hover:text-fg" aria-label={`Edit ${r.name}`} onClick={() => onEdit(r)}>
                  <Pencil size={12} />
                </button>
                <button type="button" className="p-0.5 text-muted hover:text-bad" aria-label={`Remove ${r.name}`} onClick={() => void deleteRuleWithUndo(r, (state?.rules ?? []).findIndex((x) => x.id === r.id), onChange)}>
                  <Trash2 size={12} />
                </button>
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** Filter: rules that leave requests out (Filter out), or let only some in (Capture only). Every one is the user's. */
export function FilterPanel({ state, onChange, onNewRule, onEdit }: { state?: RulesState; onChange(s: RulesState): void; onNewRule(r: Partial<Rule>): void; onEdit(r: Rule): void }) {
  const [side, setSide] = useState<'ignore' | 'only'>('ignore');
  useLiveRules(onChange);
  const onCount = (state?.rules ?? []).filter((r) => r.kind === 'only' && r.enabled).length;
  return (
    <>
      <div className="p-2 border-b border-line">
        <Segmented
          label="Filter kind"
          value={side}
          onChange={setSide}
          options={[
            { value: 'ignore', label: 'Filter out' },
            { value: 'only', label: 'Capture only' },
          ]}
        />
        <p className="text-xs text-muted mt-1.5">
          {side === 'ignore'
            ? 'Requests a filter-out rule matches are passed through but not listed.'
            : onCount
              ? `${onCount} capture-only rule${onCount > 1 ? 's are' : ' is'} on: only what one of them matches is listed.`
              : 'When a capture-only rule is on, only the requests one of them matches are listed.'}
        </p>
      </div>
      <RuleList
        state={state}
        kinds={[side]}
        onChange={onChange}
        onEdit={onEdit}
        add={{ label: side === 'ignore' ? 'New filter-out rule' : 'New capture-only rule', onClick: () => onNewRule({ kind: side, enabled: true, match: {} }) }}
        empty={
          side === 'ignore'
            ? 'A filter-out rule hides the requests it matches (by program, domain, URL or method); they still go through. The quickest one starts from a request: right-click it ▸ Filter out.'
            : 'A capture-only rule lists just the requests it matches (by program, domain, URL or method). The quickest one starts from a request: right-click it ▸ Capture only.'
        }
      />
    </>
  );
}

export function HighlightPanel({ state, onChange, onEdit }: { state?: RulesState; onChange(s: RulesState): void; onEdit(r?: Rule): void }) {
  useLiveRules(onChange);
  return (
    <RuleList
      state={state}
      kinds={['highlight']}
      onChange={onChange}
      onEdit={onEdit}
      add={{ label: 'New highlight rule', onClick: () => onEdit(undefined) }}
      empty="A highlight rule colours the rows that match a condition: a status range, a URL, a slow response, a size or a program."
    />
  );
}

export function AutoReplyPanel({ state, onChange, onNewRule, onEdit }: { state?: RulesState; onChange(s: RulesState): void; onNewRule(r: Partial<Rule>): void; onEdit(r: Rule): void }) {
  useLiveRules(onChange);
  return (
    <RuleList
      state={state}
      kinds={['reply', 'cache']}
      onChange={onChange}
      onEdit={onEdit}
      add={{
        label: 'New rule',
        items: [
          { label: 'New auto-reply rule', onSelect: () => onNewRule({ kind: 'reply', enabled: true, match: {}, reply: { status: 200, headers: { 'content-type': 'application/json' }, body: '{}' } }) },
          { label: 'New cache rule', title: 'Answers the questions your program asks a model again with what the model said the first time', onSelect: () => onNewRule({ kind: 'cache', name: 'Cache AI answers', enabled: true, match: {}, cache: {} }) },
        ],
      }}
      empty="An auto-reply rule answers the requests it matches with a response you write (status, headers, body); the server never sees them. The quickest one starts from a captured request: right-click it ▸ Change this traffic ▸ Auto-reply. Cache AI answers lets each question go to the model once: asked again, it gets the same answer and costs nothing."
    />
  );
}

export function ModifyPanel({ state, onChange, onNewRule, onEdit }: { state?: RulesState; onChange(s: RulesState): void; onNewRule(r: Partial<Rule>): void; onEdit(r: Rule): void }) {
  useLiveRules(onChange);
  return (
    <RuleList
      state={state}
      kinds={['modify', 'redirect', 'remap', 'fault', 'frame', 'script']}
      onChange={onChange}
      onEdit={onEdit}
      add={{
        label: 'New rule',
        items: [
          { label: 'Modify headers', onSelect: () => onNewRule({ kind: 'modify', enabled: true, match: {}, requestHeaders: [{ op: 'set', name: 'X-Debug', value: 'testpion' }] }) },
          { label: 'Redirect connections', onSelect: () => onNewRule({ kind: 'redirect', enabled: true, match: {}, redirect: { host: 'localhost:3000', scheme: 'http' } }) },
          { label: 'Remap a host', onSelect: () => onNewRule({ kind: 'remap', enabled: true, match: {}, remap: { to: 'localhost:3000', preserveHost: true } }) },
          { label: 'Inject a failure', onSelect: () => onNewRule({ kind: 'fault', enabled: true, match: {}, fault: { action: 'drop' } }) },
          { label: 'Run a script', onSelect: () => onNewRule({ kind: 'script', enabled: true, match: {}, script: { code: SCRIPT_TEMPLATE } }) },
          { label: 'Change WebSocket frames', onSelect: () => onNewRule({ kind: 'frame', enabled: true, match: {}, frame: { action: 'drop', direction: 'received' } }) },
        ],
      }}
      empty="A modify rule changes the headers or bodies of the requests it matches, or delays them; a redirect rule sends a host's requests to another host or path (a local build, a staging server); a remap reaches a host at another address, like a hosts-file entry; a failure drops, cuts or never answers a request; a frame rule drops or changes WebSocket frames; a script rule runs JavaScript on each request and response it matches."
    />
  );
}

const COLUMNS: Array<[RuleColumn, string]> = [
  ['status', 'Status'],
  ['url', 'URL'],
  ['method', 'Method'],
  ['host', 'Domain'],
  ['application', 'Application'],
  ['user', 'User'],
  ['type', 'Type'],
  ['version', 'Version'],
  ['ip', 'IP address'],
  ['duration', 'Duration (ms)'],
  ['size', 'Size (bytes)'],
];
const OPERATORS: Array<[RuleOperator, string]> = [
  ['equals', 'Equals'],
  ['not-equals', 'Does not equal'],
  ['contains', 'Contains'],
  ['starts-with', 'Starts with'],
  ['ends-with', 'Ends with'],
  ['between', 'Is between'],
  ['greater-than', 'Is greater than'],
  ['less-than', 'Is less than'],
  ['matches', 'Matches (regular expression)'],
];

/** The highlight rule editor: a name, one condition on a column, and how the matching rows look in each theme. */
export function HighlightRuleEditor({ rule, onSaved, onCancel }: { rule?: Rule; onSaved(s: RulesState): void; onCancel(): void }) {
  const [name, setName] = useState(rule?.name ?? '400x Client Errors');
  const [cond, setCond] = useState<RuleCondition>(rule?.match.where ?? { column: 'status', op: 'between', value: '400', value2: '499' });
  const [style, setStyle] = useState(rule?.style ?? { dark: '#22c55e', light: '#b91c1c', bold: true, row: false });
  const set = (p: Partial<RuleCondition>) => setCond({ ...cond, ...p });
  const save = () =>
    void call<RulesState>('debug.saveRule', {
      rule: {
        ...(rule ?? {}),
        kind: 'highlight',
        name: name.trim() || 'Highlight',
        enabled: rule?.enabled ?? true,
        match: { ...(rule?.match ?? {}), where: cond },
        color: rule?.color ?? 'blue',
        style,
      },
    })
      // a new highlight goes first: the first rule that matches colours the row, and this is the one just made
      .then((s) => (rule ? s : call<RulesState>('debug.moveRule', { id: (s as RulesState & { rule?: Rule }).rule?.id ?? '', to: 0 })))
      .then((s) => (onSaved(s), toast(`Saved ${name}`)), toastError);
  return (
    <div className="flex-1 min-h-0 overflow-auto p-3 grid gap-3 content-start text-sm" data-highlight-editor>
      <div className="flex items-end gap-2">
        <Field label="Rule name" className="flex-1">
          <Input value={name} onChange={(e) => setName(e.target.value)} aria-label="Rule name" />
        </Field>
        <Button variant="primary" icon={<Check size={13} />} onClick={save}>
          Save
        </Button>
      </div>
      <Field label="Column">
        <Select aria-label="Column" value={cond.column} onChange={(e) => set({ column: e.target.value as RuleColumn })}>
          {COLUMNS.map(([v, l]) => (
            <option key={v} value={v}>
              {l}
            </option>
          ))}
        </Select>
      </Field>
      <Field label="Expression">
        <Select aria-label="Expression" value={cond.op} onChange={(e) => set({ op: e.target.value as RuleOperator })}>
          {OPERATORS.map(([v, l]) => (
            <option key={v} value={v}>
              {l}
            </option>
          ))}
        </Select>
      </Field>
      <Field label="Value">
        <div className="flex items-center gap-2">
          <Input className="flex-1" aria-label="Value" value={cond.value} onChange={(e) => set({ value: e.target.value })} />
          {cond.op === 'between' && (
            <>
              <span className="text-muted">–</span>
              <Input className="flex-1" aria-label="Upper value" value={cond.value2 ?? ''} onChange={(e) => set({ value2: e.target.value })} />
            </>
          )}
        </div>
      </Field>
      <Toggle className="text-xs" checked={!!cond.regex} onChange={(regex) => set({ regex })} label="Use a regular expression" />
      <div className="border-t border-line pt-3 grid gap-2">
        <label className="flex items-center gap-2 text-xs">
          <span className="w-28">Dark theme</span>
          <input type="color" aria-label="Dark theme colour" value={style.dark ?? '#22c55e'} onChange={(e) => setStyle({ ...style, dark: e.target.value })} />
        </label>
        <label className="flex items-center gap-2 text-xs">
          <span className="w-28">Light theme</span>
          <input type="color" aria-label="Light theme colour" value={style.light ?? '#b91c1c'} onChange={(e) => setStyle({ ...style, light: e.target.value })} />
        </label>
        <Toggle className="text-xs" checked={!!style.bold} onChange={(bold) => setStyle({ ...style, bold })} label="Make bold" />
        <Toggle className="text-xs" checked={!!style.row} onChange={(row) => setStyle({ ...style, row })} label="Entire row" />
      </div>
      <p className="text-xs text-muted">
        The colour applies to the Status column, or to the whole row&apos;s text with Entire row. Conditions on Status, Type, Duration and Size are checked when the response is in.
      </p>
      {rule && (
        <Button size="sm" variant="ghost" onClick={onCancel}>
          New rule instead
        </Button>
      )}
    </div>
  );
}
