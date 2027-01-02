import { detectLanguage, highlight as syntaxTokens, type CodeLanguage } from '../lib/highlight';
import { Camera, ChevronDown, ChevronRight, ChevronUp, CircleCheck, Copy, Equal, ListChecks, ListOrdered, Shapes, Variable, WrapText } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { JSONPath } from 'jsonpath-plus';
import { cx, FilterInput, IconButton, Menu, type MenuItem, SECTION_LABEL, useDebounced, VirtualList } from './ui';
import { SuggestInput } from './SuggestInput';
import { OutputToolbar } from './output/OutputToolbar';
import { ExpandCollapseToggle } from './ExpandCollapseToggle';
import { jsonPathProblem, jsonPaths, rootedJsonPath, suggestJsonPaths } from '../lib/json-paths';
import { copyText } from '../lib/clipboard';
import { plural } from '../lib/format';
import { mapBigInts, parseJsonForView, selectInView, stringifyView, variableNameOf } from '@testpion/shared';
import { jq, looksLikeJq } from '@testpion/shared/jq';

const ROW = 20;

interface TreeRow {
  depth: number;
  key?: string;
  path: string;
  /** JavaScript accessor from the document root, e.g. `.items[0]["content-type"]` (for scripts). */
  access?: string;
  value: unknown;
  expandable: boolean;
  count?: number;
  closing?: string;
  /** The value is JSON carried in a text field (a body saved as a string): shown as a tree, but no path of the document leads into it. */
  embedded?: boolean;
  /** The row where embedded JSON starts (the text value itself): it carries the "JSON in text" mark. */
  embeddedRoot?: boolean;
}

/** JSON carried inside a string (a body kept as text, a stringified payload): its value, or undefined. */
function embeddedJson(v: unknown): unknown {
  if (typeof v !== 'string' || v.length < 2 || v.length > 2_000_000) return undefined;
  const c = v.charCodeAt(0);
  if (c !== 123 && c !== 91) return undefined; // { or [
  try {
    const parsed: unknown = parseJsonForView(v);
    return parsed && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** A response field to keep in a variable: the test script sets it after every send. */
export interface TreeVariable {
  name: string;
  value: unknown;
  /** The JavaScript expression that reads it from `tp.response`; without one the value is kept as it is now. */
  read?: string;
}

function summary(v: unknown): string {
  if (Array.isArray(v)) return `[${v.length}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).length}}`;
  return '';
}

/**
 * Virtualised JSON tree: only rows for expanded nodes are materialised and only visible rows are
 * rendered, so multi-megabyte payloads stay responsive.
 */
/** A check a response field can become (the request's Tests tab). */
export interface TreeAssertion {
  type: string;
  path: string;
  expected?: unknown;
  min?: number;
  /** Snapshot checks: compare the shape or the values. */
  mode?: 'shape' | 'values';
}


/** A check compares the value as the engine reads it: a number too long for JavaScript (a BigInt of the view) is a number there. */
const asChecked = (v: unknown) => mapBigInts(v, Number);

const typeName = (v: unknown) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v === 'bigint' ? 'number' : typeof v);
const short = (v: unknown) => {
  const s = stringifyView(v);
  return s.length > 28 ? `${s.slice(0, 27)}…` : s;
};

/** What a field can be checked for: equal to its current value, present, of its type, its length. */
function assertionItems(r: { path: string; value: unknown; expandable: boolean }, onAssert: (a: TreeAssertion) => void): MenuItem[] {
  const items: MenuItem[] = [];
  if (!r.expandable) items.push({ label: `Equals ${short(r.value)}`, icon: <Equal size={14} />, onSelect: () => onAssert({ type: 'equals', path: r.path, expected: asChecked(r.value) }) });
  items.push({ label: 'Exists', icon: <CircleCheck size={14} />, onSelect: () => onAssert({ type: 'exists', path: r.path }) });
  items.push({
    label: `Is ${typeName(r.value) === 'object' ? 'an object' : typeName(r.value) === 'array' ? 'an array' : `a ${typeName(r.value)}`}`,
    icon: <Shapes size={14} />,
    onSelect: () => onAssert({ type: 'type', path: r.path, expected: typeName(r.value) }),
  });
  if (Array.isArray(r.value)) {
    items.push({
      label: `Has ${plural(r.value.length, 'item')}`,
      icon: <ListOrdered size={14} />,
      onSelect: () => onAssert({ type: 'length', path: r.path, expected: (r.value as unknown[]).length }),
    });
    items.push({ label: 'Is not empty', icon: <ListChecks size={14} />, onSelect: () => onAssert({ type: 'length', path: r.path, min: 1 }) });
  }
  if (r.expandable) items.push({ label: 'Keeps this shape (snapshot)', icon: <Camera size={14} />, onSelect: () => onAssert({ type: 'snapshot', path: r.path, expected: asChecked(r.value), mode: 'shape' }) });
  return items;
}

/** The tree's own path of a child: `[i]` in an array, `.key` in an object (what expanding and walking both use). */
const childPath = (parent: string, value: unknown, key: string) => (Array.isArray(value) ? `${parent}[${key}]` : `${parent}.${key}`);

/** The JSONPath of the row under the pointer (or with the keyboard focus), over the list's lower right corner. Its own state: moving over a big tree draws only this line. */
function PathLine({ show }: { show: MutableRefObject<(path?: string) => void> }) {
  const [path, setPath] = useState<string>();
  show.current = setPath;
  if (!path) return null;
  return (
    <div data-json-path={path} className="absolute bottom-0 right-0 max-w-full truncate pointer-events-none rounded-tl-md border-l border-t border-line bg-panel px-2 py-0.5 text-xs text-muted mono">
      {path.length > 160 ? `…${path.slice(-160)}` : path}
    </div>
  );
}

export function JsonTree({ data: full, query, onAssert: assertOnFull, onSaveVariable, pickItems: pickOnFull, hint }: { data: unknown; query?: string; onAssert?(a: TreeAssertion): void; onSaveVariable?(v: TreeVariable): void; /** More items for a key's menu (Connect a RAG system: "This is the answer" …); like checks, only offered unfiltered. */ pickItems?(row: { path: string; key: string; value: unknown }): MenuItem[]; /** The toolbar's hint when a menu is offered. */ hint?: string }) {
  // "Filter with JSONPath" (or jq, told apart by how it begins): show only what the expression selects (evaluated a moment after typing stops: a big body
  // is not searched on every keystroke); the field suggests the body's own paths (lib/json-paths.ts)
  const [filter, setFilter] = useState('');
  const applied = useDebounced(filter, 150);
  const [suggesting, setSuggesting] = useState(false);
  const paths = useMemo(() => (suggesting ? jsonPaths(full) : []), [suggesting, full]);
  const filtered = useMemo(() => {
    const f = applied.trim();
    if (!f) return undefined;
    if (looksLikeJq(f)) {
      try {
        return { data: selectInView(full, (b) => jq(f, b)) as unknown[], error: undefined };
      } catch (e) {
        return { data: undefined, error: (e as Error).message, jq: true };
      }
    }
    const problem = jsonPathProblem(f);
    if (problem) return { data: undefined, error: problem };
    try {
      const r = JSONPath({ path: rootedJsonPath(f), json: full as object, wrap: true }) as unknown[];
      return { data: r, error: undefined };
    } catch (e) {
      return { data: undefined, error: (e as Error).message };
    }
  }, [applied, full]);
  const data = useMemo(() => filtered?.data ?? (filtered ? [] : full), [filtered, full]);
  // paths inside a filtered result aren't the response's paths, so checks are only offered unfiltered
  const onAssert = filtered ? undefined : assertOnFull;
  const pickItems = filtered ? undefined : pickOnFull;
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(['$']));
  useEffect(() => {
    // new data opens its first level; a filter's matches open one level more, so a matched object shows its fields
    const s = new Set(['$']);
    if (data && typeof data === 'object')
      for (const [k, v] of Object.entries(data as object).slice(0, 50)) {
        const p = childPath('$', data, k);
        s.add(p);
        if (filtered && v && typeof v === 'object') for (const k2 of Object.keys(v).slice(0, 50)) s.add(childPath(p, v, k2));
      }
    setExpanded(s);
  }, [data, filtered]);

  const rows = useMemo(() => {
    const out: TreeRow[] = [];
    const walk = (v: unknown, key: string | undefined, path: string, depth: number, access = '', embedded = false) => {
      // a string that holds JSON opens like the object it holds (the body of a traced request, a payload kept as text)
      const inner = embeddedJson(v);
      if (inner !== undefined) (v = inner), (embedded = true);
      const expandable = !!v && typeof v === 'object';
      out.push({ depth, key, path, access, value: v, expandable, count: expandable ? Object.keys(v as object).length : undefined, embedded, embeddedRoot: inner !== undefined });
      if (expandable && expanded.has(path)) {
        const entries = Array.isArray(v) ? v.map((x, i) => [String(i), x] as const) : Object.entries(v as object);
        const limit = 5000;
        entries
          .slice(0, limit)
          .forEach(([k, x]) =>
            walk(x, k, childPath(path, v, k), depth + 1, `${access}${Array.isArray(v) ? `[${k}]` : /^[A-Za-z_$][\w$]*$/.test(k) ? `.${k}` : `[${JSON.stringify(k)}]`}`, embedded),
          );
        if (entries.length > limit) out.push({ depth: depth + 1, path: `${path}#more`, value: `… ${entries.length - limit} more items (use the Raw view, or Download the body)`, expandable: false });
        out.push({ depth, path: `${path}#close`, value: undefined, expandable: false, closing: Array.isArray(v) ? ']' : '}' });
      }
    };
    walk(data, undefined, '$', 0);
    return out;
  }, [data, expanded]);

  const showPath = useRef<(path?: string) => void>(() => {});
  // the rows of new data are others: the path of a row that is gone does not stay
  useEffect(() => showPath.current(), [data]);
  const q = query?.toLowerCase();
  const toggle = (p: string) => {
    const s = new Set(expanded);
    if (s.has(p)) s.delete(p);
    else s.add(p);
    setExpanded(s);
  };
  /** Every node that can open (up to the cap), as Expand all opens them. */
  const everyNode = (): Set<string> => {
    const s = new Set<string>();
    let n = 0;
    const walk = (v: unknown, p: string) => {
      if (!v || typeof v !== 'object' || n > 20000) return;
      s.add(p);
      n++;
      for (const [k, x] of Object.entries(v)) walk(x, childPath(p, v, k));
    };
    walk(data, '$');
    return s;
  };
  const expandAll = () => setExpanded(everyNode());
  // one toggle: it offers Expand all until everything is open, then Collapse all
  const allOpen = useMemo(() => {
    for (const p of everyNode()) if (!expanded.has(p)) return false;
    return true;
  }, [data, expanded]); // eslint-disable-line react-hooks/exhaustive-deps

  // a filter's matches are a list of its own, and JSON inside a text has no path in the document
  const pathOf = (r: TreeRow) => (filtered || r.embedded || r.key === undefined ? undefined : r.path);

  return (
    <div className="h-full flex flex-col min-h-0 overflow-x-clip">
      {/* wraps in a narrow column (the JWT tab's Header): the filter goes under the buttons instead of over its neighbour */}
      <OutputToolbar
        tools={
          <>
            <ExpandCollapseToggle size={13} className="h-6 w-6" canExpand={!allOpen} canCollapse={expanded.size > 1} onExpand={expandAll} onCollapse={() => setExpanded(new Set(['$']))} />
          </>
        }
        filter={
          <SuggestInput
            className="field-sm text-xs mono"
            listClassName="max-w-[min(32rem,100%)]!"
            placeholder="Filter: $.items[*].name (JSONPath) or .items[] | .name (jq)"
            aria-label="Filter with JSONPath"
            value={filter}
            onChange={setFilter}
            onFocus={() => setSuggesting(true)}
            suggest={(v) => suggestJsonPaths(paths, v)}
            onKeyDown={(e) => e.key === 'Escape' && filter && (e.preventDefault(), setFilter(''))}
          />
        }
        status={filtered && (filtered.error ? `${filtered.jq ? 'jq' : 'Not a valid JSONPath'}: ${filtered.error}` : plural((filtered.data ?? []).length, 'match', 'matches'))}
        statusTitle={filtered?.error}
        statusTone={filtered?.error ? 'bad' : undefined}
        hint={
          filtered
            ? 'Showing the matches as a list'
            : pickItems && hint
              ? hint
              : onAssert
              ? onSaveVariable
                ? 'Click a key to copy its JSONPath, save it to a variable or check it'
                : 'Click a key to copy its JSONPath or turn it into a check'
              : 'Click a key to copy its JSONPath'
        }
      />
      <div className="relative flex-1 min-h-0 flex flex-col" onMouseLeave={() => showPath.current()} onBlur={() => showPath.current()}>
      <VirtualList
        className="flex-1 mono text-[0.9em]"
        items={rows}
        rowHeight={ROW}
        render={(r) => {
          if (r.closing)
            return (
              <div style={{ paddingLeft: r.depth * 14 + 18 }} className="text-muted leading-5">
                {r.closing}
              </div>
            );
          const isHit = q && ((r.key ?? '').toLowerCase().includes(q) || (!r.expandable && String(r.value).toLowerCase().includes(q)));
          return (
            <div data-line-text className={cx('flex items-center leading-5 whitespace-nowrap hover:bg-hover', isHit && 'search-hit')} style={{ paddingLeft: r.depth * 14 + 4 }} onMouseEnter={() => showPath.current(pathOf(r))} onFocus={() => showPath.current(pathOf(r))}>
              <span className="w-3.5 inline-flex">
                {r.expandable && (
                  <button aria-label={expanded.has(r.path) ? 'Collapse' : 'Expand'} onClick={() => toggle(r.path)} className="text-muted">
                    {expanded.has(r.path) ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                  </button>
                )}
              </span>
              {r.key !== undefined &&
                ((onAssert || pickItems) && !r.embedded ? (
                  <Menu
                    align="start"
                    width={230}
                    trigger={
                      <button title={`${r.path}: ${onAssert ? 'copy the path or add a check' : 'copy the path or map it'}`} className="syn-key hover:underline">
                        {/^\d+$/.test(r.key) ? r.key : `"${r.key}"`}
                      </button>
                    }
                    // built when the menu opens, not for every key on screen at every render
                    items={() => [
                      { label: 'Copy JSONPath', icon: <Copy size={14} />, onSelect: () => void copyText(r.path, 'the JSONPath') },
                      ...(onSaveVariable
                        ? [{ label: 'Save to variable…', icon: <Variable size={14} />, onSelect: () => onSaveVariable({ name: variableNameOf(r.key!), ...(mapBigInts(r.value, String) === r.value ? { read: `tp.response.json()${r.access ?? ''}`, value: r.value } : { read: `tp.response.json({ exact: true })${r.access ?? ''}`, value: mapBigInts(r.value, String) }) }) }]
                        : []),
                      ...(onAssert ? assertionItems(r, onAssert).map((it, i) => (i === 0 ? { ...it, separator: true } : it)) : []),
                      ...(pickItems ? pickItems({ path: r.path, key: r.key!, value: r.value }).map((it, i) => (i === 0 ? { ...it, separator: true } : it)) : []),
                    ]}
                  />
                ) : r.embedded ? (
                  <span className="syn-key" title="JSON carried in a text value: no JSONPath of the document reaches inside it">
                    {/^\d+$/.test(r.key) ? r.key : `"${r.key}"`}
                  </span>
                ) : (
                  <button title={`Copy ${r.path}`} onClick={() => void copyText(r.path, 'the JSONPath')} className="syn-key hover:underline">
                    {/^\d+$/.test(r.key) ? r.key : `"${r.key}"`}
                  </button>
                ))}
              {r.key !== undefined && <span className="text-muted mr-1">:</span>}
              {r.expandable ? (
                <span className="text-muted cursor-pointer" onClick={() => toggle(r.path)}>
                  {Array.isArray(r.value) ? '[' : '{'}
                  {!expanded.has(r.path) && (
                    <span>
                      {' '}
                      {summary(r.value)} {Array.isArray(r.value) ? ']' : '}'}
                    </span>
                  )}
                  {r.embeddedRoot && (
                    <span className={cx(SECTION_LABEL, 'ml-2 align-middle')} title="This text value holds JSON; it is shown as what it holds">
                      JSON in text
                    </span>
                  )}
                </span>
              ) : (
                <Scalar v={r.value} of={r.key} />
              )}
            </div>
          );
        }}
      />
      <PathLine show={showPath} />
      </div>
    </div>
  );
}

function Scalar({ v, of }: { v: unknown; /** The field it is the value of. */ of?: string | number }) {
  if (v === null) return <span className="syn-keyword">null</span>;
  if (typeof v === 'string') {
    const s = v.length > 500 ? v.slice(0, 500) + '…' : v;
    return (
      <span className="syn-string" data-secret-of={typeof of === 'string' ? of : undefined} title={v.length > 500 ? `${v.length} chars` : undefined}>
        "{s}"
      </span>
    );
  }
  if (typeof v === 'number' || typeof v === 'bigint') return <span className="syn-number">{String(v)}</span>;
  if (typeof v === 'boolean') return <span className="syn-keyword">{String(v)}</span>;
  return <span>{String(v)}</span>;
}

/**
 * Virtualised raw text viewer with search. Very long lines are split into fixed-width
 * segments so a single 50 MB line never becomes one DOM node.
 */
export function RawView({ text, language }: { text: string; language?: string }) {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [wrapAt, setWrapAt] = useState(true);
  // rows have a fixed height (virtualised), so long lines are wrapped at the width of the view
  const box = useRef<HTMLDivElement>(null);
  const [cols, setCols] = useState(160);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => {
      const probe = document.createElement('span');
      probe.textContent = 'x'.repeat(50);
      probe.style.cssText = 'position:absolute;visibility:hidden;white-space:pre';
      el.appendChild(probe);
      const charW = probe.getBoundingClientRect().width / 50 || 7.5;
      probe.remove();
      // the line-number gutter and the scrollbar take about 4rem
      setCols(Math.max(40, Math.floor((el.clientWidth - 64) / charW)));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const lines = useMemo(() => {
    const raw = text.split('\n');
    if (!wrapAt) return raw;
    const out: string[] = [];
    for (const l of raw) {
      if (l.length <= cols) out.push(l);
      else for (let i = 0; i < l.length; i += cols) out.push(l.slice(i, i + cols));
    }
    return out;
  }, [text, wrapAt, cols]);
  const matches = useMemo(() => {
    if (!query) return [] as number[];
    const q = query.toLowerCase();
    const m: number[] = [];
    for (let i = 0; i < lines.length && m.length < 10000; i++) if (lines[i]!.toLowerCase().includes(q)) m.push(i);
    return m;
  }, [lines, query]);
  useEffect(() => setActive(0), [query]);
  const activeLine = matches[active];
  // syntax colours line by line (only the visible rows are drawn); a search shows its matches instead
  const syntax = useMemo<CodeLanguage>(() => {
    const l = (language ?? '').toLowerCase();
    return /json/.test(l) ? 'json' : /xml|html/.test(l) ? 'xml' : /ya?ml/.test(l) ? 'yaml' : detectLanguage(text.slice(0, 4000));
  }, [language, text]);
  const highlight = (l: string, isActive: boolean) => {
    if (!query) return l ? syntaxTokens(l, syntax === 'http' ? 'plain' : syntax).map((t, i) => (t.kind ? <span key={i} className={`syn-${t.kind}`}>{t.text}</span> : t.text)) : ' ';
    const parts: React.ReactNode[] = [];
    const lower = l.toLowerCase();
    const q = query.toLowerCase();
    let i = 0;
    let k = 0;
    for (;;) {
      const j = lower.indexOf(q, i);
      if (j < 0) break;
      parts.push(l.slice(i, j));
      parts.push(
        <mark key={k++} className={isActive ? 'search-hit-active' : 'search-hit'}>
          {l.slice(j, j + q.length)}
        </mark>,
      );
      i = j + q.length;
    }
    parts.push(l.slice(i));
    return parts;
  };
  return (
    <div className="h-full flex flex-col min-h-0" data-raw-view>
      <div className="flex flex-wrap items-center gap-1 px-2 py-1 shrink-0 border-b border-line">
        <FilterInput
          className="w-56"
          placeholder="Search response"
          label="Search the response"
          value={query}
          onChange={setQuery}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && matches.length) setActive((a) => (e.shiftKey ? (a - 1 + matches.length) % matches.length : (a + 1) % matches.length));
          }}
        />
        {query && <span className="text-xs text-muted tabular-nums">{matches.length ? `${active + 1}/${matches.length}${matches.length >= 10000 ? '+' : ''}` : 'no matches'}</span>}
        <IconButton label="Previous match" onClick={() => matches.length && setActive((a) => (a - 1 + matches.length) % matches.length)}>
          <ChevronUp />
        </IconButton>
        <IconButton label="Next match" onClick={() => matches.length && setActive((a) => (a + 1) % matches.length)}>
          <ChevronDown />
        </IconButton>
        <div className="ml-auto flex items-center gap-1">
          <IconButton label="Wrap long lines" active={wrapAt} onClick={() => setWrapAt(!wrapAt)}>
            <WrapText />
          </IconButton>
          <IconButton label="Copy the text" onClick={() => void copyText(text, 'the text')}>
            <Copy />
          </IconButton>
        </div>
      </div>
      <div ref={box} className="flex-1 min-h-0 flex flex-col mono text-[0.9em] relative">
        <VirtualList
          className="flex-1"
          items={lines}
          rowHeight={ROW}
          scrollToIndex={activeLine}
          render={(l, i) => (
            <div className="flex leading-5 whitespace-pre">
              <span className="w-12 shrink-0 text-right pr-3 text-muted select-none opacity-60">{i + 1}</span>
              <span data-line-text>{highlight(l, i === activeLine)}</span>
            </div>
          )}
        />
      </div>
    </div>
  );
}
