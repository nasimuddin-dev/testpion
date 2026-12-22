import '../helpers-render-setup';
import { describe, expect, it, vi } from 'vitest';
import { createElement as h, useState } from 'react';

/**
 * The review of 2026-12-17, UI components, drawn: the check editor's fields as a person types in them, the tables of a
 * flow step without an Enabled tick box, Delete on a closable tab and a switched-off option that says why.
 */
vi.mock('../../apps/desktop/src/api', () => ({
  call: vi.fn(async () => undefined),
  on: vi.fn(() => () => undefined),
  asError: (e: unknown) => ({ kind: 'Error', message: String(e), what: '', why: '', suggestions: [] }),
  modKey: 'Ctrl',
  isMac: false,
}));
vi.mock('sonner', () => ({ toast: Object.assign(() => undefined, { error: () => undefined, success: () => undefined, warning: () => undefined, dismiss: () => undefined }), Toaster: () => null }));

import { act } from '../helpers-render';
import type { ReactElement } from 'react';
import { create, type ReactTestRenderer } from 'react-test-renderer';

// what the drawn components ask of a browser beyond the shared stubs: a text area measures itself, a switch looks for its form
Object.assign(globalThis, {
  getComputedStyle: () => ({ lineHeight: '16px', fontSize: '12px', paddingTop: '0', paddingBottom: '0', borderTopWidth: '0', borderBottomWidth: '0' }),
  HTMLFormElement: (globalThis as { HTMLFormElement?: unknown }).HTMLFormElement ?? class {},
  CSS: (globalThis as { CSS?: unknown }).CSS ?? { escape: (x: string) => x },
});
/** A host node as a tab strip needs it (it listens for its own scrolling and measures its tabs). */
const stripNode = () => ({ scrollIntoView() {}, focus() {}, addEventListener() {}, removeEventListener() {}, querySelector: () => null, querySelectorAll: () => [], getBoundingClientRect: () => ({ top: 0, left: 0, right: 800, width: 800, height: 36 }), scrollWidth: 100, clientWidth: 800, scrollLeft: 0, scrollHeight: 20, style: {}, closest: () => null });
async function render(el: ReactElement): Promise<ReactTestRenderer> {
  let r!: ReactTestRenderer;
  await act(async () => {
    r = create(el, { createNodeMock: stripNode });
  });
  return r;
}
import { AssertionEditor } from '../../apps/desktop/src/components/AssertionEditor';
import { KeyValueEditor } from '../../apps/desktop/src/components/KeyValueEditor';
import { asMap } from '../../apps/desktop/src/components/FlowBlockFields';
import { Tabs, Toggle, TooltipProvider } from '../../apps/desktop/src/components/ui';
import type { CheckConfig, KeyValue } from '../../apps/desktop/src/types';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const field = (r: ReactTestRenderer, label: string) => r.root.find((i) => (i.type === 'input' || i.type === 'textarea') && i.props['aria-label'] === label);
const typeInto = async (r: ReactTestRenderer, label: string, text: string): Promise<string[]> => {
  const shown: string[] = [];
  for (let i = 1; i <= text.length; i++) {
    await act(async () => field(r, label).props.onChange({ target: { value: text.slice(0, i) } }));
    shown.push(field(r, label).props.value as string);
  }
  return shown;
};

/** The editor over state, as a request's Tests tab holds it. */
function Host({ start, seen }: { start: CheckConfig[]; seen: { checks: CheckConfig[] } }) {
  const [checks, setChecks] = useState(start);
  seen.checks = checks;
  return h(TooltipProvider, null, h(AssertionEditor, { checks, onChange: setChecks }));
}

describe('the check editor as typed in', () => {
  it('0.05 and "200 OK" arrive as typed (they became 05 and 200OK)', async () => {
    const seen = { checks: [] as CheckConfig[] };
    const r = await render(h(Host, { start: [{ type: 'equals', path: '$.price' }], seen }));
    expect(await typeInto(r, 'Expected value', '0.05')).toEqual(['0', '0.', '0.0', '0.05']);
    expect(seen.checks[0]!.expected).toBe(0.05);
    await act(async () => field(r, 'Expected value').props.onChange({ target: { value: '' } }));
    expect((await typeInto(r, 'Expected value', '200 OK')).at(-1)).toBe('200 OK');
    expect(seen.checks[0]!.expected).toBe('200 OK');
  });

  it('a saved text "200" stays text when one character is added', async () => {
    const seen = { checks: [] as CheckConfig[] };
    const r = await render(h(Host, { start: [{ type: 'equals', expected: '200' }], seen }));
    expect(field(r, 'Expected value').props.value).toBe('"200"');
    await act(async () => field(r, 'Expected value').props.onChange({ target: { value: '"2001"' } }));
    expect(seen.checks[0]!.expected).toBe('2001');
  });

  it('a JSON Schema can be typed; half of one is marked and not stored', async () => {
    const seen = { checks: [] as CheckConfig[] };
    const r = await render(h(Host, { start: [{ type: 'json-schema' }], seen }));
    const text = '{"type":"object"}';
    const shown = await typeInto(r, 'JSON Schema', text);
    expect(shown.at(0)).toBe('{');
    expect(shown.at(-1)).toBe(text);
    expect(seen.checks[0]!.schema).toEqual({ type: 'object' });
    await act(async () => field(r, 'JSON Schema').props.onChange({ target: { value: '{"type":"obj' } }));
    expect(field(r, 'JSON Schema').props['aria-invalid']).toBe(true);
    expect(seen.checks[0]!.schema).toEqual({ type: 'object' });
    // leaving the field keeps the text that is not a schema yet (it is not thrown away)
    await act(async () => field(r, 'JSON Schema').props.onBlur());
    expect(field(r, 'JSON Schema').props.value).toBe('{"type":"obj');
  });

  it('an XML Schema check takes the XSD as text or a file of the workspace', async () => {
    const seen = { checks: [] as CheckConfig[] };
    const r = await render(h(Host, { start: [{ type: 'xml-schema' }], seen }));
    await typeInto(r, 'XML Schema file', 'schemas/order.xsd');
    expect(seen.checks[0]!.schemaFile).toBe('schemas/order.xsd');
    const xsd = '<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema"/>';
    expect((await typeInto(r, 'XML Schema (XSD)', xsd)).at(-1)).toBe(xsd);
    expect(seen.checks[0]!.schema).toBe(xsd);
  });

  it('a check removed above another leaves no typed text in the wrong row', async () => {
    const seen = { checks: [] as CheckConfig[] };
    const r = await render(h(Host, { start: [{ type: 'json-schema' }, { type: 'json-schema' }], seen }));
    const first = r.root.findAll((i) => i.type === 'input' && i.props['aria-label'] === 'JSON Schema')[0]!;
    await act(async () => first.props.onChange({ target: { value: '{"half' } }));
    const remove = r.root.findAll((i) => i.type === 'button' && i.props['aria-label'] === 'Remove check')[0]!;
    await act(async () => remove.props.onClick());
    expect(seen.checks).toHaveLength(1);
    expect(field(r, 'JSON Schema').props.value).toBe('');
  });
});

describe('#7 a table saved as a name: value map has no Enabled tick box', () => {
  const rows: KeyValue[] = [{ key: 'Authorization', value: 'Bearer x', enabled: true }];
  const ticks = (r: ReactTestRenderer) => r.root.findAll((i) => i.type === 'input' && i.props.type === 'checkbox');

  it('noToggle leaves the tick box out (a row switched off was removed from the flow file)', async () => {
    expect(ticks(await render(h(KeyValueEditor, { rows, onChange: () => undefined })))).toHaveLength(1);
    expect(ticks(await render(h(KeyValueEditor, { rows, onChange: () => undefined, noToggle: true })))).toHaveLength(0);
    // why: the map has no place for a row that is off
    expect(asMap([{ key: 'A', value: '1', enabled: false }, { key: 'B', value: '2' }])).toEqual({ B: '2' });
  });

  it('every flow table written through asMap is drawn without it', () => {
    const SRC = join(__dirname, '../../apps/desktop/src/components');
    for (const f of ['FlowDesignerParts.tsx', 'FlowBlockFields.tsx', 'FlowControlFields.tsx']) {
      const tables = [...readFileSync(join(SRC, f), 'utf8').matchAll(/<KeyValueEditor\b[^\n]*/g)].map((m) => m[0]);
      expect(tables.length, f).toBeGreaterThan(0);
      expect(tables.filter((t) => !/\bnoToggle\b/.test(t)), f).toEqual([]);
    }
  });
});

describe('#11 keyboard', () => {
  it('Delete on a focused tab that can be closed closes it; on one that cannot, nothing', async () => {
    const closed: string[] = [];
    let r!: ReactTestRenderer;
    await act(async () => {
      r = create(
      h(Tabs, {
        label: 'Open',
        value: 'a',
        onChange: () => undefined,
        tabs: [
          { id: 'a', label: 'A', onClose: () => closed.push('a') },
          { id: 'b', label: 'B' },
        ],
      }),
        { createNodeMock: stripNode },
      );
    });
    const list = r.root.find((i) => i.props.role === 'tablist');
    const key = (tabId: string) => ({ key: 'Delete', altKey: false, ctrlKey: false, metaKey: false, preventDefault() {}, target: { getAttribute: (n: string) => (n === 'role' ? 'tab' : null), dataset: { tabId } } });
    await act(async () => list.props.onKeyDown(key('b')));
    expect(closed).toEqual([]);
    await act(async () => list.props.onKeyDown(key('a')));
    expect(closed).toEqual(['a']);
    expect(r.root.find((i) => i.props['data-tab-id'] === 'a').props['aria-keyshortcuts']).toBe('Delete');
  });
});

describe('#10 the on/off control', () => {
  it('switched off, it says why', async () => {
    let r!: ReactTestRenderer;
    await act(async () => {
      r = create(h(Toggle, { checked: false, onChange: () => undefined, label: 'Fail on a regression', disabled: true, reason: 'Jenkins has no previous night', title: 'x' }), { createNodeMock: stripNode });
    });
    expect(r.root.find((i) => i.type === 'label').props.title).toBe('Jenkins has no previous night');
    expect(r.root.findAll((i) => i.props.disabled === true).length).toBeGreaterThan(0);
  });
});
