/**
 * Hide secrets (the status bar's switch, Settings ▸ Appearance): secret values, tokens and cookies are covered wherever the
 * window shows them, until one is clicked. For a shared screen or a recording.
 *
 * One place does it for every view, so a new screen is covered without knowing about it: a watcher reads each text that
 * appears before it is painted and covers the secrets in it with a CSS highlight (nothing in the page changes, so React
 * and copying work as before). Fields get dots, a tooltip gets a mask, an HTML preview that holds one is blurred, and the
 * code editors draw their own cover (hide-secrets-editor.ts).
 *
 * What a secret is, is the engine's rule (shared/secret-cover.ts). A component whose value sits in a cell of its own says what
 * it belongs to with `data-secret-of={name}`; the values of secret variables come as fingerprints, never as text.
 */
import { useLayoutEffect as useEffect, useState } from 'react';
import { secretFinder, type CoverRange, type SecretFinder, type SecretPrints } from '@testpion/shared';
import { call, on } from '../api';

const KEY = 'aps.hideSecrets';
const NAME = 'tp-secret';
/** How long a clicked value stays readable. */
const SHOW_MS = 10_000;
const MASK = '••••••';

let active = false;
let find: SecretFinder = secretFinder();
const revealed = new Map<string, ReturnType<typeof setTimeout>>();
const listeners = new Set<() => void>();

/** The parts of a text to cover now (none while the switch is off; a value that was clicked is readable for a while). */
export function coveredIn(text: string, name?: string): CoverRange[] {
  if (!active) return [];
  const all = find.named(name, text) ? [{ start: 0, end: text.length }] : find(text);
  return revealed.size ? all.filter((r) => !revealed.has(text.slice(r.start, r.end))) : all;
}

/** For a view that spells a text out so that no part of it can be found again (its bytes): whether it holds a secret to cover now. */
export function useHoldsSecret(text: string | undefined): boolean {
  const [holds, setHolds] = useState(false);
  useEffect(() => {
    const read = () => setHolds(!!text && coveredIn(text).length > 0);
    read();
    return onCoverChange(read);
  }, [text]);
  return holds;
}

/** Called when what is covered may have changed (the switch, a value clicked, new secret values). */
export function onCoverChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

/** Show one value, everywhere it is on the screen, for ten seconds. */
export function revealSecret(value: string): void {
  clearTimeout(revealed.get(value));
  revealed.set(
    value,
    setTimeout(() => {
      revealed.delete(value);
      repaint();
    }, SHOW_MS),
  );
  repaint();
}

/* ------------------------------------------------------------------ texts */

const INLINE = new Set(['SPAN', 'MARK', 'B', 'I', 'EM', 'STRONG', 'CODE', 'A', 'SMALL', 'U', 'S', 'KBD', 'tspan']);
/** Not read here: the lines of a code editor (it covers its own), and what is never on the screen. */
const SKIP = '.view-lines, script, style, noscript';

interface Covered {
  value: string;
  range: StaticRange;
}
/** The blocks of text that hold a secret, with where. */
const found = new Map<Element, Covered[]>();
const highlight = typeof Highlight === 'undefined' ? undefined : new Highlight();

/** The block a piece of text belongs to: a value is often split over several coloured spans of one line. */
function blockOf(node: Node): Element | undefined {
  let el = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  while (el && INLINE.has(el.tagName) && el.parentElement) el = el.parentElement;
  return el ?? undefined;
}

function dropBlock(block: Element): void {
  for (const c of found.get(block) ?? []) highlight?.delete(c.range);
  found.delete(block);
}

function readBlock(block: Element): void {
  dropBlock(block);
  if (!active || !block.isConnected || block.matches('textarea, option') || block.closest(SKIP)) return;
  const nodes: Text[] = [];
  const starts: number[] = [];
  let text = '';
  const walk = document.createTreeWalker(block, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, (n) =>
    n.nodeType === Node.TEXT_NODE ? NodeFilter.FILTER_ACCEPT : INLINE.has((n as Element).tagName) && !(n as Element).classList.contains('select-none') ? NodeFilter.FILTER_SKIP : NodeFilter.FILTER_REJECT,
  );
  for (let n = walk.nextNode() as Text | null; n; n = walk.nextNode() as Text | null) {
    nodes.push(n);
    starts.push(text.length);
    text += n.data;
  }
  if (!nodes.length) return;
  const parts: CoverRange[] = find(text);
  nodes.forEach((n, i) => {
    const at = starts[i]!;
    // a value that starts right after another word of the line (two cells of a row) is only seen on its own
    if (nodes.length > 1) for (const r of find(n.data)) parts.push({ start: at + r.start, end: at + r.end });
    const of = n.parentElement?.closest<HTMLElement>('[data-secret-of]')?.dataset.secretOf;
    if (of && find.named(of, n.data)) parts.push({ start: at, end: at + n.data.length });
  });
  if (!parts.length) return;
  // the field being typed in is readable (its text is drawn by the layer above it)
  const typing = block.closest('[data-var-input]')?.contains(document.activeElement);
  const place = (offset: number, end: boolean): [Text, number] => {
    let i = nodes.length - 1;
    while (i > 0 && (end ? starts[i]! >= offset : starts[i]! > offset)) i--;
    return [nodes[i]!, offset - starts[i]!];
  };
  const list = parts.map((p): Covered => {
    const [startContainer, startOffset] = place(p.start, false);
    const [endContainer, endOffset] = place(p.end, true);
    return { value: text.slice(p.start, p.end), range: new StaticRange({ startContainer, startOffset, endContainer, endOffset }) };
  });
  found.set(block, list);
  if (!typing) for (const c of list) if (!revealed.has(c.value)) highlight?.add(c.range);
}

/* ------------------------------------------------------------------ fields, frames, tooltips */

const FIELDS = 'input, textarea';
/** Fields whose value is not a text anyone could read, or that hide it themselves. */
const NO_TEXT = new Set(['checkbox', 'radio', 'range', 'file', 'color', 'button', 'submit', 'password', 'date', 'datetime-local', 'time']);

function readField(el: HTMLInputElement | HTMLTextAreaElement): void {
  const cover = active && !NO_TEXT.has(el.type) && !!el.value && (find.named(el.closest<HTMLElement>('[data-secret-of]')?.dataset.secretOf, el.value) || find(el.value).length > 0);
  if (el.hasAttribute('data-secret-covered') !== cover) el.toggleAttribute('data-secret-covered', cover);
}

/** A page drawn in a frame of its own cannot be covered in part. */
function readFrame(el: HTMLIFrameElement): void {
  const cover = active && find(el.srcdoc).length > 0;
  if (el.hasAttribute('data-secret-covered') !== cover) el.toggleAttribute('data-secret-covered', cover);
}

let tip: { el: Element; title: string; masked: string } | undefined;
function restoreTip(): void {
  if (tip && tip.el.getAttribute('title') === tip.masked) tip.el.setAttribute('title', tip.title);
  tip = undefined;
}
/** The browser draws a `title`: it gets a mask while the pointer is on its element. */
function maskTip(target: EventTarget | null): void {
  const el = target instanceof Element ? target.closest('[title]') : null;
  if (tip && tip.el === el && el.getAttribute('title') === tip.masked) return;
  restoreTip();
  const title = el?.getAttribute('title');
  if (!el || !title) return;
  const name = el.closest<HTMLElement>('[data-secret-of]')?.dataset.secretOf;
  const parts = coveredIn(title, name);
  if (!parts.length) return;
  let masked = '';
  let last = 0;
  for (const p of parts) {
    masked += title.slice(last, p.start) + MASK;
    last = p.end;
  }
  masked += title.slice(last);
  tip = { el, title, masked };
  el.setAttribute('title', masked);
}

/* ------------------------------------------------------------------ the watcher */

interface Work {
  blocks: Set<Element>;
  fields: Set<HTMLInputElement | HTMLTextAreaElement>;
  frames: Set<HTMLIFrameElement>;
}
const newWork = (): Work => ({ blocks: new Set(), fields: new Set(), frames: new Set() });

function gather(node: Node, work: Work): void {
  const take = (n: Node) => {
    if (n.nodeType === Node.TEXT_NODE) {
      const block = blockOf(n);
      if (block) work.blocks.add(block);
    } else if (n instanceof HTMLInputElement || n instanceof HTMLTextAreaElement) work.fields.add(n);
    else if (n instanceof HTMLIFrameElement) work.frames.add(n);
  };
  take(node);
  if (node.nodeType !== Node.ELEMENT_NODE || (node as Element).matches(SKIP)) return;
  const walk = document.createTreeWalker(node, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, (n) =>
    n.nodeType === Node.ELEMENT_NODE && (n as Element).matches(SKIP) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
  );
  for (let n = walk.nextNode(); n; n = walk.nextNode()) take(n);
}

function run(work: Work): void {
  for (const b of work.blocks) readBlock(b);
  for (const f of work.fields) readField(f);
  for (const f of work.frames) readFrame(f);
}

function onMutations(records: MutationRecord[]): void {
  const work = newWork();
  let removed = false;
  for (const r of records) {
    if (r.type === 'attributes') {
      if (r.attributeName === 'title') {
        if (tip?.el === r.target && (r.target as Element).getAttribute('title') !== tip.masked) {
          tip = undefined; // the app gave it a new text while the pointer is on it
          maskTip(r.target);
        }
      } else gather(r.target, work);
      continue;
    }
    if (r.type === 'characterData') {
      const block = blockOf(r.target);
      if (block) work.blocks.add(block);
      continue;
    }
    for (const n of r.addedNodes) gather(n, work);
    if (r.removedNodes.length) {
      removed = true;
      const block = blockOf(r.target);
      if (block && found.has(block)) work.blocks.add(block);
    }
  }
  if (removed) for (const b of [...found.keys()]) if (!b.isConnected) dropBlock(b);
  run(work);
}

const observer = typeof MutationObserver === 'undefined' ? undefined : new MutationObserver(onMutations);

function onClick(e: MouseEvent): void {
  if (!(e.target instanceof Element)) return;
  for (const [block, list] of found) {
    if (!block.contains(e.target) && !e.target.contains(block)) continue;
    for (const c of list) {
      if (revealed.has(c.value)) continue;
      const range = document.createRange();
      range.setStart(c.range.startContainer, c.range.startOffset);
      range.setEnd(c.range.endContainer, c.range.endOffset);
      if ([...range.getClientRects()].some((b) => e.clientX >= b.left && e.clientX <= b.right && e.clientY >= b.top && e.clientY <= b.bottom)) return revealSecret(c.value);
    }
  }
}
const onInput = (e: Event) => {
  if (e.target instanceof Element && e.target.matches(FIELDS)) readField(e.target as HTMLInputElement);
};
const onFocus = (e: Event) => {
  const box = e.target instanceof Element ? e.target.closest('[data-var-input]') : null;
  // after the focus has moved
  if (box) queueMicrotask(() => [...found.keys()].filter((b) => box.contains(b)).forEach(readBlock));
};
const onOver = (e: Event) => maskTip(e.target);

/** Read the whole page again. */
function repaint(): void {
  if (typeof document === 'undefined') return;
  restoreTip();
  const work = newWork();
  for (const b of found.keys()) work.blocks.add(b);
  if (active) gather(document.body, work);
  else for (const el of document.querySelectorAll('[data-secret-covered]')) gather(el, work);
  run(work);
  for (const fn of [...listeners]) fn();
}

let offPrints: (() => void) | undefined;
const usePrints = (p: SecretPrints) => {
  find = secretFinder(p);
  if (active) repaint();
};

function switchTo(next: boolean): void {
  if (next === active) return;
  active = next;
  const root = document.documentElement;
  root.toggleAttribute('data-hide-secrets', next);
  for (const t of revealed.values()) clearTimeout(t);
  revealed.clear();
  const listen = next ? document.addEventListener.bind(document) : document.removeEventListener.bind(document);
  listen('click', onClick as EventListener, true);
  listen('input', onInput, true);
  listen('focusin', onFocus, true);
  listen('focusout', onFocus, true);
  listen('mouseover', onOver, true);
  if (next) {
    if (highlight) CSS.highlights.set(NAME, highlight);
    observer?.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['value', 'type', 'title', 'srcdoc', 'data-secret-of'] });
    offPrints = on<SecretPrints>('secrets.prints', usePrints);
    // until the answer: names and shapes alone
    void call<SecretPrints>('secrets.prints').then(usePrints, () => undefined);
  } else {
    observer?.disconnect();
    offPrints?.();
    offPrints = undefined;
  }
  repaint();
}

/** Follow the setting; kept in localStorage too, so the next start is covered from its first paint. */
export function applyHideSecrets(next: boolean | undefined): void {
  try {
    localStorage.setItem(KEY, next ? '1' : '');
  } catch {
    /* storage unavailable */
  }
  switchTo(!!next);
}

/** Before the first paint: as this computer had it last. */
export function applyStoredHideSecrets(): void {
  try {
    switchTo(localStorage.getItem(KEY) === '1');
  } catch {
    /* storage unavailable */
  }
}
