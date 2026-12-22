import '../helpers-render-setup';
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Review 2026-12-17, renderer finding 2: File ▸ Close Tab (Ctrl+W), Close Other Tabs and Close All Tabs (Ctrl+Shift+W)
 * act on the tab on screen. They went to the HTTP view whatever was shown, and took Ctrl+W from the terminal's shell.
 */
vi.mock('../../apps/desktop/src/api', () => ({
  call: vi.fn(async () => undefined),
  on: vi.fn(() => () => undefined),
  asError: (e: unknown) => ({ kind: 'Error', message: String(e), what: '', why: '', suggestions: [] }),
  bridge: { kind: 'web' },
  modKey: 'Ctrl',
  isMac: false,
}));
vi.mock('sonner', () => ({ toast: Object.assign(() => undefined, { error: () => undefined, success: () => undefined, warning: () => undefined, dismiss: () => undefined }) }));

import { call } from '../../apps/desktop/src/api';
import { useApp } from '../../apps/desktop/src/store';
import { useEditorTabsStore, type EditorTab } from '../../apps/desktop/src/components/EditorTabs';
import { useDocs } from '../../apps/desktop/src/lib/docs';
import { useTerminals } from '../../apps/desktop/src/lib/terminal';
import { runTabCommand, tabCommandTarget, tabsToClose } from '../../apps/desktop/src/lib/tab-commands';
import { registerTabHost, tabHostOf } from '../../apps/desktop/src/lib/tab-hosts';

const src = (p: string) => readFileSync(join(__dirname, '../../apps/desktop/src', p), 'utf8');

describe('tab commands go to the tab on screen', () => {
  it('routes by the view that is shown', () => {
    const at = (view: string, inTerminal = false) => tabCommandTarget('close', { view: view as never, inTerminal });
    expect(at('rest')).toEqual({ to: 'strip', command: 'close' });
    expect(at('graphql')).toEqual({ to: 'strip', command: 'close' });
    expect(at('websocket')).toEqual({ to: 'strip', command: 'close' });
    // the Tests view closes its own file tabs
    expect(at('tests')).toEqual({ to: 'view', view: 'tests', command: 'close' });
    // a view without tabs: nothing is closed elsewhere
    expect(at('history')).toEqual({ to: 'nothing' });
    expect(at('collections')).toEqual({ to: 'nothing' });
    // a new tab is always an HTTP request
    expect(tabCommandTarget('new', { view: 'history' as never, inTerminal: false })).toEqual({ to: 'new' });
  });

  it('a view with a strip of its own (Environments, Load tests, Monitors …) closes there, only while the strip is shown', () => {
    const at = (view: string, hosted: boolean, command: 'close' | 'closeAll' = 'close', inTerminal = false) => tabCommandTarget(command, { view: view as never, inTerminal, hosted });
    expect(at('load', true)).toEqual({ to: 'host', view: 'load', command: 'close' });
    expect(at('ai', true, 'closeAll')).toEqual({ to: 'host', view: 'ai', command: 'closeAll' });
    // AI quality on another tab than the Playground: no strip, nothing to close
    expect(at('ai', false)).toEqual({ to: 'nothing' });
    // the terminal still has its Ctrl+W
    expect(at('load', true, 'close', true)).toEqual({ to: 'terminal' });
    const got: string[] = [];
    const off = registerTabHost('monitors', (c) => void got.push(c));
    useApp.getState().set({ view: 'monitors' });
    runTabCommand('close');
    runTabCommand('closeOthers');
    useApp.getState().set({ view: 'history' });
    runTabCommand('close');
    expect(got).toEqual(['close', 'closeOthers']);
    off();
    expect(tabHostOf('monitors')).toBeUndefined();
  });

  it('every view with saved-item tabs names itself to its strip', () => {
    const strips = { environments: 'views/EnvironmentsView.tsx', load: 'views/LoadView.tsx', evaluations: 'views/EvaluationsView.tsx', ai: 'views/ai/Playground.tsx', debugger: 'views/DebuggerView.tsx', monitors: 'views/MonitorsView.tsx' };
    for (const [view, file] of Object.entries(strips)) expect(src(file), file).toMatch(new RegExp(`<(LibraryTabStrip|DocTabStrip<MonitorRow>)\\s+label="[^"]+"\\s+view="${view}"`));
    // one close for the ✕, the menu and the commands: it leaves pinned and fixed tabs (the live capture), and the host asks about unsaved changes
    expect(src('components/DocTabStrip.tsx')).toMatch(/useTabHost\(view, \(command\) => close\(/);
  });

  it('Ctrl+W typed in the terminal belongs to the shell; Close All does not', () => {
    expect(tabCommandTarget('close', { view: 'rest', inTerminal: true })).toEqual({ to: 'terminal' });
    expect(tabCommandTarget('closeAll', { view: 'rest', inTerminal: true })).toEqual({ to: 'strip', command: 'closeAll' });
  });

  it('picks the tabs a command closes', () => {
    const tabs = [{ key: 'rest:a' }, { key: 'graphql:d1' }, { key: 'rest:b' }];
    expect(tabsToClose('close', tabs, 'graphql:d1')).toEqual([{ key: 'graphql:d1' }]);
    expect(tabsToClose('closeOthers', tabs, 'graphql:d1')).toEqual([{ key: 'rest:a' }, { key: 'rest:b' }]);
    expect(tabsToClose('closeAll', tabs, 'graphql:d1')).toEqual(tabs);
    expect(tabsToClose('close', tabs, undefined)).toEqual([]);
  });

  it('Close Tab on a GraphQL tab closes that tab, not an HTTP tab', async () => {
    const closed: string[] = [];
    const tab = (key: string, view: EditorTab['view']): EditorTab => ({ key, view, title: key, badge: '', onClose: () => void closed.push(key) });
    useDocs.setState({ docs: { graphql: ['d1'] }, active: { graphql: 'd1' } } as never);
    useEditorTabsStore.setState({ byView: { rest: [tab('rest:a', 'rest')], 'graphql:d1': [tab('graphql:d1', 'graphql')] }, activeByView: { rest: 'rest:a', 'graphql:d1': 'graphql:d1' } });
    useApp.getState().set({ view: 'graphql' });
    runTabCommand('close');
    await Promise.resolve();
    expect(closed).toEqual(['graphql:d1']);
    // and on the HTTP view, the HTTP tab on screen
    useApp.getState().set({ view: 'rest' });
    runTabCommand('close');
    await Promise.resolve();
    expect(closed).toEqual(['graphql:d1', 'rest:a']);
  });

  it('with the keyboard in the terminal, Ctrl+W is typed into the shell', () => {
    const doc = (globalThis as unknown as { document: { activeElement: unknown } }).document;
    doc.activeElement = { closest: (sel: string) => (sel === '.xterm' ? {} : null) };
    useTerminals.setState({ active: 'term-1' } as never);
    vi.mocked(call).mockClear();
    try {
      runTabCommand('close');
      expect(vi.mocked(call).mock.calls).toEqual([['terminal.write', { id: 'term-1', data: '\x17' }]]);
    } finally {
      doc.activeElement = null;
    }
  });

  it('the menu, the keys and the command palette all use it', () => {
    const app = src('App.tsx');
    expect(app).toMatch(/on<\{ command: TabCommand \}>\('tabs\.command', \(\{ command \}\) => runTabCommand\(command\)\)/);
    expect(app).not.toMatch(/openIntent\('rest', \{ tabCommand/);
    expect(src('views/TestsView.tsx')).toMatch(/if \(p\?\.tabCommand\) \{/);
  });
});
