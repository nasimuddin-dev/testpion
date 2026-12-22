import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * The review of 2026-12-17, UI components: the rules behind each fix, as plain functions (and, where a fix is a matter
 * of which component a view uses, as a reading of the source). The rendered side is in review-1217-components-render.
 */
vi.mock('../../apps/desktop/src/api', () => ({
  call: vi.fn(async () => undefined),
  on: vi.fn(() => () => undefined),
  asError: (e: unknown) => ({ kind: 'Error', message: e instanceof Error ? e.message : String(e), what: '', why: '', suggestions: [] }),
}));

import { expectedField, fieldText, jsonSchemaField, parseExpected, sameValue, showExpected, textField, typeInField, type FieldDraft, type Parsed } from '../../apps/desktop/src/components/assertion-fields';
import { closeDecision, closeQuestion, guardedClose, sameInput, typedAnything } from '../../apps/desktop/src/components/modal-guard';
import { forgetResponseViews, rememberResponseView, rememberedResponseView, responseViewFor, shownResponseTab } from '../../apps/desktop/src/components/response-view-state';
import { traceShown } from '../../apps/desktop/src/components/use-trace';
import { detailOf, latestOnly } from '../../apps/desktop/src/components/debugger/use-exchange-detail';
import { dropHold, mayReleaseOffset } from '../../apps/desktop/src/components/flow-drop-hold';
import { PREVIEW_CSP, previewDocument } from '../../apps/desktop/src/components/HtmlPreview';

const SRC = join(__dirname, '../../apps/desktop/src');
const read = (f: string) => readFileSync(join(SRC, f), 'utf8');
const files = (dir: string): string[] => readdirSync(join(SRC, dir)).flatMap((n) => (statSync(join(SRC, dir, n)).isDirectory() ? files(`${dir}/${n}`) : /\.tsx?$/.test(n) && !/\.test\./.test(n) ? [`${dir}/${n}`] : []));

/** Type `text` one character at a time into a field, as the editor does: what the field shows after every key, and the value stored at the end. */
function type(text: string, field: { parse(t: string): Parsed; show(v: unknown): string }, start?: unknown): { shown: string[]; value: unknown } {
  let value = start;
  let draft: FieldDraft | undefined;
  const shown: string[] = [];
  for (let i = 1; i <= text.length; i++) {
    const r = typeInField(text.slice(0, i), value, field.parse);
    draft = r.draft;
    if (r.commit) value = r.commit.value;
    shown.push(fieldText(draft, value, field.show));
  }
  return { shown, value };
}
const prefixes = (t: string) => [...t].map((_, i) => t.slice(0, i + 1));

describe('#1 the expected value of a check keeps what is typed', () => {
  it.each([
    ['0.05', 0.05],
    ['1.05', 1.05],
    ['200 OK', '200 OK'],
    ['true story', 'true story'],
    ['5 items', '5 items'],
    ['1e', '1e'],
    ['1e5', 100000],
    ['[1, 2]', [1, 2]],
    ['{"a": 1.0}', { a: 1 }],
    ['"200"', '200'],
  ])('typing %s shows every keystroke and stores the value it means', (text, value) => {
    const r = type(text, expectedField);
    expect(r.shown).toEqual(prefixes(text));
    expect(r.value).toEqual(value);
  });

  it('an integer too long for a number keeps its digits', () => {
    const r = type('12345678901234567890', expectedField);
    expect(r.shown).toEqual(prefixes('12345678901234567890'));
    expect(r.value).toBe('12345678901234567890');
    expect(showExpected(r.value)).toBe('12345678901234567890');
    // one a number holds exactly stays a number
    expect(parseExpected('9007199254740991')).toBe(9007199254740991);
    expect(parseExpected('-42')).toBe(-42);
  });

  it('a saved value is shown so that it reads back as the same value of the same type', () => {
    for (const v of [200, '200', 'abc', true, 'true', null, 'null', [1, 2], { a: 1 }, ' padded ', '12345678901234567890', 12345678901234567000, 0.05, '', '2xx', '"quoted"', '[1,2]', '1e5'] as unknown[]) {
      const back = parseExpected(showExpected(v));
      expect(sameValue(back, v), `${JSON.stringify(v)} shown as ${showExpected(v)} read back as ${JSON.stringify(back)}`).toBe(true);
      expect(typeof back).toBe(typeof v);
    }
    expect(showExpected(200)).toBe('200');
    expect(showExpected('200')).toBe('"200"');
    expect(showExpected('hello')).toBe('hello');
    expect(showExpected(undefined)).toBe('');
  });

  it('the typed text gives way when the row holds another value (a check removed above it, a change made elsewhere)', () => {
    const draft: FieldDraft = { text: '0.0', base: 0 };
    expect(fieldText(draft, 0, showExpected)).toBe('0.0');
    expect(fieldText(draft, 5, showExpected)).toBe('5');
    expect(fieldText(undefined, 'x', showExpected)).toBe('x');
  });
});

describe('#2 the schema field of a check can be typed', () => {
  it('a JSON Schema typed key by key stays in the field; it is stored once it is an object', () => {
    const text = '{"type":"object","required":["id"]}';
    const r = type(text, jsonSchemaField);
    expect(r.shown).toEqual(prefixes(text));
    expect(r.value).toEqual({ type: 'object', required: ['id'] });
  });

  it('text that is not a schema yet stores nothing, keeps the schema there was, and says why', () => {
    const before = { type: 'object' };
    const r = typeInField('{"type":"obj', before, jsonSchemaField.parse);
    expect(r.commit).toBeUndefined();
    expect(r.problem).toMatch(/Not JSON yet/);
    expect(fieldText(r.draft, before, jsonSchemaField.show)).toBe('{"type":"obj');
    expect(typeInField('[1]', before, jsonSchemaField.parse).problem).toMatch(/object/);
    // emptied: no schema
    expect(typeInField('', before, jsonSchemaField.parse).commit).toEqual({ value: undefined });
  });

  it('an XML Schema is text: the XSD itself, or a file of the workspace', () => {
    const xsd = '<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema"/>';
    const r = type(xsd, textField);
    expect(r.shown).toEqual(prefixes(xsd));
    expect(r.value).toBe(xsd);
    expect(typeInField('', xsd, textField.parse).commit).toEqual({ value: undefined });
    const editor = read('components/AssertionEditor.tsx');
    expect(editor).toMatch(/c\.type === 'xml-schema'/);
    expect(editor).toMatch(/value=\{c\.schemaFile\}[^>]*onValue=\{\(schemaFile\) => set\(i, \{ schemaFile \}\)\}/);
    // no field of the editor parses on every key and shows the result (the bug): the three fields go through DraftField
    expect(editor).not.toMatch(/value=\{showExpected\(|JSON\.stringify\(c\.schema\)/);
  });
});

describe('#3 the response viewer keeps its tab per request tab', () => {
  afterEach(forgetResponseViews);
  const tabs = ['body', 'headers', 'cookies', 'timeline', 'tests', 'trace'] as const;

  it('a chosen tab this response does not have never leaves the panel empty', () => {
    expect(shownResponseTab('events', tabs, 'body')).toBe('body');
    expect(shownResponseTab('jwt', tabs, 'tests')).toBe('tests');
    expect(shownResponseTab('headers', tabs, 'tests')).toBe('headers');
    expect(shownResponseTab(undefined, tabs, 'tests')).toBe('tests');
    expect(shownResponseTab(undefined, ['events', ...tabs], 'events')).toBe('events');
  });

  it('the choice is remembered per request tab, across sends and other request tabs', () => {
    rememberResponseView('tab-a', { tab: 'headers', diffOpen: true });
    rememberResponseView('tab-b', { tab: 'timeline' });
    // a new viewer for tab A (the one drawn after "Sending…") starts from what was chosen for it
    expect(rememberedResponseView('tab-a')).toEqual({ tab: 'headers', diffOpen: true });
    // the viewer that holds A's choice, now showing request tab B: B's choice counts, not A's
    expect(responseViewFor({ key: 'tab-a', tab: 'headers', diffOpen: true }, 'tab-b')).toEqual({ tab: 'timeline' });
    expect(responseViewFor({ key: 'tab-a', tab: 'headers', diffOpen: true }, 'tab-c')).toEqual({});
    expect(responseViewFor({ key: 'tab-a', tab: 'cookies' }, 'tab-a')).toMatchObject({ tab: 'cookies' });
    // without a key (a viewer outside the request editors) nothing is remembered
    rememberResponseView(undefined, { tab: 'headers' });
    expect(rememberedResponseView(undefined)).toEqual({});
  });

  it('a trace is shown only for the response it belongs to, and a failed or missing one is said', () => {
    const trace = { traceId: 't1' } as never;
    expect(traceShown({ id: 't1', trace }, 't1')).toEqual({ state: 'ready', trace });
    expect(traceShown({ id: 't1', trace }, 't2')).toEqual({ state: 'loading' });
    expect(traceShown(undefined, 't2')).toEqual({ state: 'loading' });
    expect(traceShown({ id: 't1', trace }, undefined)).toEqual({ state: 'none' });
    expect(traceShown({ id: 't2', trace: null }, 't2')).toEqual({ state: 'none' });
    expect(traceShown({ id: 't2', error: 'gone' }, 't2')).toEqual({ state: 'error', error: 'gone' });
  });

  it('the viewer takes tabKey and draws no tab from its own state alone', () => {
    const viewer = read('components/ResponseViewer.tsx');
    expect(viewer).toMatch(/tabKey\?: string/);
    expect(viewer).toMatch(/const tab = shownResponseTab<Tab>\(choice\.tab,/);
    expect(viewer).not.toMatch(/useState<Tab>/);
  });
});

describe('#5 a dialog that holds input does not close by accident', () => {
  it('a clean dialog closes at once; a dirty or busy one asks', () => {
    expect(closeDecision({})).toBe('close');
    expect(closeDecision({ dirty: false, busy: false })).toBe('close');
    expect(closeDecision({ dirty: true })).toBe('ask');
    expect(closeDecision({ busy: true })).toBe('ask');
    expect(closeQuestion({ dirty: true }).confirmLabel).toBe('Discard');
    expect(closeQuestion({ busy: true, dirty: true }).cancelLabel).toBe('Keep waiting');
  });

  it('closes without a question when clean, only on a yes when not, and asks once at a time', async () => {
    const close = vi.fn();
    const ask = vi.fn(async () => true);
    await guardedClose({}, { current: false }, ask, close);
    expect(ask).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);

    close.mockClear();
    await guardedClose({ dirty: true }, { current: false }, async () => false, close);
    expect(close).not.toHaveBeenCalled();
    await guardedClose({ dirty: true }, { current: false }, ask, close);
    expect(close).toHaveBeenCalledTimes(1);

    // Escape twice, a click outside while the question is open: one question
    close.mockClear();
    const asking = { current: false };
    let answer!: (yes: boolean) => void;
    const slow = vi.fn(() => new Promise<boolean>((r) => (answer = r)));
    const first = guardedClose({ busy: true }, asking, slow, close);
    await guardedClose({ busy: true }, asking, slow, close);
    expect(slow).toHaveBeenCalledTimes(1);
    answer(false);
    await first;
    expect(close).not.toHaveBeenCalled();
    expect(asking.current).toBe(false);
  });

  it('typedAnything: a field changed from what the dialog opened with', () => {
    expect(typedAnything('', undefined, '  ')).toBe(false);
    expect(typedAnything('', 'x')).toBe(true);
    expect(typedAnything(['prefilled', 'prefilled'], [undefined, ''])).toBe(false);
    expect(typedAnything(['prefilled more', 'prefilled'])).toBe(true);
  });

  it('sameInput: structured input compared with what the dialog opened with', () => {
    expect(sameInput({ a: 1, b: '' }, { a: 1 })).toBe(true);
    expect(sameInput({ b: 2, a: { x: undefined } }, { a: {}, b: 2 })).toBe(true);
    expect(sameInput({ label: '' }, undefined)).toBe(true);
    expect(sameInput({ rows: [{ name: '' }] }, { rows: [] })).toBe(false);
    expect(sameInput({ enabled: false }, {})).toBe(false);
    expect(sameInput({ a: 'changed' }, { a: 'x' })).toBe(false);
  });

  it('Modal is the one place that guards, and the long-input dialogs tell it', () => {
    const ui = read('components/ui.tsx');
    // a press outside, never focus that moves away (a second dialog on top takes it): the lower dialog would ask by itself
    expect(ui).toMatch(/onPointerDownOutside=\{\(e\) => .*tryClose\(e\)/);
    expect(ui).not.toContain('onInteractOutside=');
    expect(ui).toMatch(/onEscapeKeyDown=\{tryClose\}/);
    expect(ui).toMatch(/onOpenChange=\{\(o\) => !o && tryClose\(\)\}/);
    expect(ui).toMatch(/guardedClose\(\{ dirty, busy \}, asking, \(q\) => import\(.*confirmAction\(q\)\), onClose\)/);
    const guarded = [
      'components/FeedbackDialog.tsx',
      'components/GitConflictDialog.tsx',
      'components/ImportDialog.tsx',
      'components/IssueDialog.tsx',
      'components/ScriptPackagesDialog.tsx',
      'components/WorkspaceNoteDialog.tsx',
      'components/CookiesModal.tsx',
      'components/DebuggerRules.tsx',
      'components/ExposeFlowDialog.tsx',
      'components/FolderEditorBody.tsx',
      'components/GenerateDataDialogBody.tsx',
      'components/McpClientRequestDialog.tsx',
      'components/RunPanel.tsx',
      'components/WsMockDialog.tsx',
      'components/ai/FlowProposalReview.tsx',
      'components/ai/VariantsPanel.tsx',
      'components/debugger/ConnectionsDialog.tsx',
      'components/rag/CustomMetrics.tsx',
      'components/rag/Personas.tsx',
      'components/ai/AskSearchDialog.tsx',
      'components/ai/FlowGenerateDialog.tsx',
      'components/ai/GenerateCasesDialog.tsx',
      'components/ai/PasteCasesDialog.tsx',
      'components/rag/RagCaptureDialog.tsx',
      'components/rag/RagConnectDialog.tsx',
      'components/rag/RagTestsetDialog.tsx',
      'components/rag/RagTryDialog.tsx',
    ];
    expect(guarded.filter((f) => !/<Modal\b/.test(read(f)) || !/\n\s+dirty=\{/.test(read(f)))).toEqual([]);
  });
});

describe('#6 the Debugger acts on the selected exchange only', () => {
  it('an answer for a row selected earlier is dropped, whenever it arrives', async () => {
    const l = latestOnly<string>();
    const got: string[] = [];
    let a!: (v: string) => void;
    let b!: (v: string) => void;
    l.ask(new Promise<string>((r) => (a = r)), (v) => got.push(v), () => got.push('failed'));
    l.ask(new Promise<string>((r) => (b = r)), (v) => got.push(v), () => got.push('failed'));
    b('B');
    await Promise.resolve();
    a('A'); // the slow answer for the row selected first, after B's
    await new Promise((r) => setTimeout(r, 0));
    expect(got).toEqual(['B']);

    // nothing selected any more: a late answer (or failure) changes nothing
    let c!: (e: Error) => void;
    l.ask(new Promise<string>((_, rej) => (c = rej)), (v) => got.push(v), () => got.push('failed'));
    l.cancel();
    c(new Error('gone'));
    await new Promise((r) => setTimeout(r, 0));
    expect(got).toEqual(['B']);
  });

  it('what was read counts as the selection only when it is the selected exchange', () => {
    const a = { id: 'a' };
    expect(detailOf(a, 'a')).toBe(a);
    expect(detailOf(a, 'b')).toBeUndefined();
    expect(detailOf(a, undefined)).toBeUndefined();
    expect(detailOf(undefined, 'a')).toBeUndefined();
    const view = read('views/DebuggerView.tsx');
    expect(view).toMatch(/useExchangeDetail\(selected, selectedRow\)/);
    expect(view).toMatch(/const one = detailOf\(detail, selected\)/);
    expect(view).not.toMatch(/call<Exchange>\('debug\.exchange'/);
  });
});

describe('#9 a drop on the flow canvas does not undo the next drag', () => {
  afterEach(() => vi.useRealTimers());

  it('the wait of an earlier drop is ended by the next drag, and there is one wait at a time', () => {
    vi.useFakeTimers();
    const h = dropHold(3000);
    const released = vi.fn();
    h.hold(released);
    vi.advanceTimersByTime(2000);
    h.cancel(); // the next drag started moving
    vi.advanceTimersByTime(5000);
    expect(released).not.toHaveBeenCalled();

    const first = vi.fn();
    const second = vi.fn();
    h.hold(first);
    vi.advanceTimersByTime(2000);
    h.hold(second);
    vi.advanceTimersByTime(2000);
    expect(first).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('a layout that arrives leaves the offset of a drag in progress alone', () => {
    expect(mayReleaseOffset(undefined)).toBe(true);
    expect(mayReleaseOffset({ moved: false })).toBe(true);
    expect(mayReleaseOffset({ moved: true })).toBe(false);
    const diagram = read('components/FlowDiagram.tsx');
    expect(diagram).not.toMatch(/setTimeout\(\(\) => set(Note)?Offset\(undefined\)/);
    expect(diagram).toMatch(/offsetHold\.cancel\(\);[^\n]*\n\s+setOffset\(\{ ids:/);
  });
});

describe('#10 one component per job', () => {
  it('HTML the app did not write is drawn by the one hardened preview', () => {
    expect(PREVIEW_CSP).toContain("default-src 'none'");
    expect(PREVIEW_CSP).not.toMatch(/script-src|https?:|connect-src/);
    expect(previewDocument('<p>x</p>')).toBe(`<!doctype html><meta http-equiv="Content-Security-Policy" content="${PREVIEW_CSP}"><base target="_blank"><p>x</p>`);
    expect(read('components/HtmlPreview.tsx')).toMatch(/<iframe[^>]*\bsandbox=""[^>]*referrerPolicy="no-referrer"/);
    expect(read('components/ResponseViewer.tsx')).toMatch(/<HtmlPreview text=\{response\.bodyPreview\} \/>/);
    expect(read('components/debugger/BodyViews.tsx')).toMatch(/<HtmlPreview text=\{text\}/);
    // no view hands a response body to a frame of its own
    const own = [...files('components'), ...files('views')].filter((f) => f !== 'components/HtmlPreview.tsx' && /srcDoc=\{(?!visualHtml\})/.test(read(f)));
    expect(own).toEqual([]);
  });

  it('a trace is read in one place', () => {
    const readers = [...files('components'), ...files('views')].filter((f) => /'traces\.get'/.test(read(f)));
    // (the Traces view reads the trace it lists: its own page, not a tab of something else)
    expect(readers).toEqual(['components/use-trace.ts', 'views/TracesView.tsx']);
  });

  it('the options of the Run in CI dialog and of a highlight rule are the shared on/off control', () => {
    // what is left is a list to tick items in (the environments of a matrix), not an on/off option
    expect(read('components/CiDialog.tsx').match(/<Checkbox\b/g)).toHaveLength(1);
    // a rule of the list is on or off: the same Toggle as in the Rules tab
    expect(read('components/debugger/DockRules.tsx')).not.toMatch(/type="checkbox"|<Checkbox\b/);
    expect(read('components/CiDialog.tsx')).toMatch(/<Toggle[^>]*data-ci-allow-production=""/);
    // no tick box of its own anywhere: the look, the reason and the names come from the shared Checkbox
    expect(read('components/ui.tsx').match(/type="checkbox"/g)).toHaveLength(1);
  });
});

describe('#11 controls shown on hover are shown on keyboard focus too', () => {
  it('no button is invisible while it has the focus', () => {
    const missing: string[] = [];
    for (const f of [...files('components'), ...files('views')]) {
      read(f)
        .split('\n')
        .forEach((line, i, all) => {
          if (!/opacity-0 group-hover:opacity-100/.test(line)) return;
          line = `${all[i - 1] ?? ''} ${line}`; // a class list over two lines (rowActionClass)
          // not focusable: the + beside a flow port (an SVG group), the × inside a tab (Delete closes the focused tab)
          if (/data-flow-port-add/.test(line) || f === 'components/FlowNode.tsx' || (f === 'components/ui.tsx' && /value === t\.id \? 'opacity-60'/.test(line))) return;
          if (!/focus(-visible|-within)?:opacity-100/.test(line)) missing.push(`${f}:${i + 1}`);
        });
    }
    expect(missing).toEqual([]);
  });

  it('the fields of a check have names', () => {
    const editor = read('components/AssertionEditor.tsx');
    const unnamed = [...editor.matchAll(/<input\b[^>]*>/g)].map((m) => m[0]).filter((t) => !/aria-label=/.test(t));
    expect(unnamed).toEqual([]);
  });
});
