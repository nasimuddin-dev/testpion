import { call } from '../api';
import { isRequestView, useApp, type ViewId } from '../store';
import { activeEditorTab, closeEditorTabs, editorTabsInOrder, useEditorTabsStore } from '../components/EditorTabs';
import { useDocs } from './docs';
import { tabHostOf } from './tab-hosts';
import { useTerminals } from './terminal';

/**
 * File ▸ Close Tab (Ctrl/Cmd+W), Close Other Tabs, Close All Tabs (Ctrl/Cmd+Shift+W) and the palette's commands of the
 * same names: they act on the tab ON SCREEN, whatever its editor — an HTTP, GraphQL, gRPC, WebSocket or MCP tab of the
 * request strip, a file of the Tests view, or an item of a view with a strip of its own (lib/tab-hosts.ts). (They used to go to the HTTP view always: Ctrl+W on a GraphQL tab closed
 * an HTTP tab the person was not looking at.) The application menu takes these keys before the page sees them, so with
 * the keyboard in a terminal Ctrl+W is handed to the shell (delete the word before the cursor), as typed.
 */
export type TabCommand = 'new' | 'close' | 'closeOthers' | 'closeAll';

export type TabCommandTarget =
  /** A new HTTP request tab. */
  | { to: 'new' }
  /** The key belongs to the shell: Ctrl+W. */
  | { to: 'terminal' }
  /** The request strip (every request editor shares it). */
  | { to: 'strip'; command: Exclude<TabCommand, 'new'> }
  /** A view with tabs of its own that handles the command itself (an intent). */
  | { to: 'view'; view: ViewId; command: Exclude<TabCommand, 'new'> }
  /** The view's own strip (Environments, Load tests, Monitors …), which closes as the ✕ of its tabs does. */
  | { to: 'host'; view: ViewId; command: Exclude<TabCommand, 'new'> }
  /** Nothing on screen has tabs to close. */
  | { to: 'nothing' };

/** Views with their own tab strip that take `{ tabCommand }` as an intent. */
const OWN_TABS: ViewId[] = ['tests'];

/** Where a tab command goes, from what is on screen (`hosted`: the view shows a strip of its own). */
export function tabCommandTarget(command: TabCommand, o: { view: ViewId; inTerminal: boolean; hosted?: boolean }): TabCommandTarget {
  if (command === 'new') return { to: 'new' };
  if (o.inTerminal && command === 'close') return { to: 'terminal' };
  if (OWN_TABS.includes(o.view)) return { to: 'view', view: o.view, command };
  if (o.hosted) return { to: 'host', view: o.view, command };
  // the Collections page is a request view without the strip
  if (isRequestView(o.view) && o.view !== 'collections') return { to: 'strip', command };
  return { to: 'nothing' };
}

/** The strip's tabs a command closes: the one on screen, every other one, or all (pinned tabs stay: closeEditorTabs). */
export function tabsToClose<T extends { key: string }>(command: Exclude<TabCommand, 'new'>, tabs: T[], activeKey: string | undefined): T[] {
  if (command === 'closeAll') return tabs;
  if (command === 'closeOthers') return tabs.filter((t) => t.key !== activeKey);
  return tabs.filter((t) => t.key === activeKey);
}

const inTerminal = (): boolean => typeof document !== 'undefined' && !!(document.activeElement as HTMLElement | null)?.closest?.('.xterm');

export function runTabCommand(command: TabCommand): void {
  const s = useApp.getState();
  const target = tabCommandTarget(command, { view: s.view, inTerminal: inTerminal(), hosted: !!tabHostOf(s.view) });
  if (target.to === 'new') return s.openIntent('rest', { newTab: true });
  if (target.to === 'terminal') {
    const id = useTerminals.getState().active;
    // ^W, as the key would have sent it
    if (id) void call('terminal.write', { id, data: '\x17' }).catch(() => undefined);
    return;
  }
  if (target.to === 'view') return s.openIntent(target.view, { tabCommand: target.command });
  if (target.to === 'host') return tabHostOf(target.view)?.(target.command);
  if (target.to === 'nothing') return;
  const tabs = editorTabsInOrder(useEditorTabsStore.getState().byView, useDocs.getState().docs);
  void closeEditorTabs(tabsToClose(target.command, tabs, activeEditorTab(s.view)?.key));
}
