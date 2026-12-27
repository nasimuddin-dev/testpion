import { useRef, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { focusTab, tabKeyTarget } from '../lib/tablist-keys';
import { SectionTitle, cx } from './ui';

/**
 * The tabs of a view with many sections (Settings), as a list at its side under group headings: every name is readable
 * at once, where a strip would hide some. The same roles and keys as Tabs, with ↑ / ↓ as well.
 */
export function SideTabs<T extends string>({ groups, value, onChange, label }: { groups: ReadonlyArray<{ title: string; tabs: ReadonlyArray<{ id: NoInfer<T>; label: string }> }>; value: T; onChange(v: NoInfer<T>): void; label: string }) {
  const listRef = useRef<HTMLDivElement>(null);
  const ids = groups.flatMap((g) => g.tabs.map((t) => t.id as string));
  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const next = tabKeyTarget(e.key === 'ArrowDown' ? 'ArrowRight' : e.key === 'ArrowUp' ? 'ArrowLeft' : e.key, ids, value);
    if (next === undefined) return;
    e.preventDefault();
    if (next !== value) onChange(next as T);
    focusTab(listRef.current, next);
  };
  return (
    <div ref={listRef} role="tablist" aria-label={label} aria-orientation="vertical" onKeyDown={onKeyDown} className="h-full overflow-y-auto px-2 py-3 flex flex-col gap-4">
      {groups.map((g) => (
        <div key={g.title} role="presentation" className="flex flex-col gap-0.5">
          <SectionTitle size="sm" className="px-2.5 pb-1">{g.title}</SectionTitle>
          {g.tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              data-tab-id={t.id}
              aria-selected={value === t.id}
              tabIndex={value === t.id ? 0 : -1}
              onClick={() => onChange(t.id)}
              className={cx('h-8 shrink-0 px-2.5 rounded-md text-sm text-left truncate transition-colors', value === t.id ? 'bg-accent-soft text-fg font-medium' : 'text-muted hover:text-fg hover:bg-hover')}
            >
              {t.label}
            </button>
          ))}
        </div>
      ))}
    </div>
  );
}
