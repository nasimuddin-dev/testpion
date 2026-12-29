import { selectionValue, type SelectionSource } from '@testpion/shared';
import { Copy, Variable } from 'lucide-react';
import { useState, type MouseEvent, type ReactNode } from 'react';
import { copyText } from '../lib/clipboard';
import type { TreeVariable } from './JsonView';
import { RowMenu } from './TreeParts';

/** The text left of the selection on its line. A line is marked `data-line-text` where it has parts that are no text of the answer (line numbers). */
function textBefore(range: Range): string {
  const start = range.startContainer;
  const line = (start instanceof Element ? start : start.parentElement)?.closest('[data-line-text], td');
  if (!line) return '';
  const left = document.createRange();
  left.setStart(line, 0);
  left.setEnd(range.startContainer, range.startOffset);
  return left.toString();
}

/**
 * The right-click on selected text of a response: **Save to variable…** beside Copy, for any part of the body, a header or
 * a cookie. `data-text-of="header|cookie"` with `data-text-name` on a cell says what its text is; anything else is the body.
 */
export function SelectionMenu({ body, onSaveVariable, children }: { /** The body, while it is what is shown (elsewhere a selected text is no part of it: it is kept as it is). */ body?: { text: string; json?: unknown }; onSaveVariable?(v: TreeVariable): void; children: ReactNode }) {
  const [at, setAt] = useState<{ x: number; y: number; text: string; source: SelectionSource }>();
  const onContextMenu = (e: MouseEvent) => {
    const selection = window.getSelection();
    // (a field has its own menu, with Paste)
    if (!onSaveVariable || !selection?.rangeCount || (e.target as Element).closest('input, textarea, [contenteditable=true], .monaco-editor')) return;
    const range = selection.getRangeAt(0);
    if (!selection.toString().trim() || !e.currentTarget.contains(range.commonAncestorContainer)) return;
    const from = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;
    const cell = from?.closest<HTMLElement>('[data-text-of]');
    const before = textBefore(range);
    const name = cell?.dataset.textName ?? '';
    const source: SelectionSource =
      cell?.dataset.textOf === 'cookie' ? { kind: 'cookie', name, value: cell.textContent ?? '' } : cell ? { kind: 'header', name, value: cell.textContent ?? '', before } : { kind: 'body', ...(body ?? { text: '' }), before };
    // a long line is shown on several rows: the breaks between them are the view's, not the answer's
    const shown = selection.toString();
    const text = source.kind === 'body' && !source.text.includes(shown) ? shown.replace(/\r?\n/g, '') : shown;
    e.preventDefault();
    setAt({ x: e.clientX, y: e.clientY, text, source });
  };
  const save = () => {
    const v = at && selectionValue(at.text, at.source);
    if (v) onSaveVariable?.(v);
  };
  return (
    <div className="h-full min-h-0" onContextMenu={onContextMenu}>
      {children}
      {at && (
        <span className="fixed w-0 h-0 overflow-visible z-[60]" style={{ left: at.x, top: at.y }} data-selection-menu>
          <RowMenu
            label="the selected text"
            open
            onOpenChange={(o) => !o && setAt(undefined)}
            items={[
              { label: 'Copy', icon: <Copy size={14} />, onSelect: () => void copyText(at.text, 'the selected text') },
              { label: 'Save to variable…', icon: <Variable size={14} />, onSelect: save },
            ]}
          />
        </span>
      )}
    </div>
  );
}
