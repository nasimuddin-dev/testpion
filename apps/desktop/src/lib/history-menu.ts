import type { ItemRef } from '@testpion/shared';
import { call } from '../api';
import { openRef } from './open-ref';
import type { NodeMenuCtx } from './node-menu';
import { saveAsTest } from './save-test';
import { confirmDelete } from './undo-delete';

/** What an entry's menu reads of it. */
export interface HistoryMenuEntry {
  id: string;
  name: string;
  /** Sent from a saved request. */
  collectionId?: string;
  requestId?: string;
  traceId?: string;
  /** A Debugger capture session. */
  capture?: { ref: ItemRef };
}

/**
 * A history entry's menu, the same in the History view (its row and its details, which leave out Open: they are open) and
 * in the History pane beside the editors: open · related items · test · delete.
 */
export const historyMenu = (e: HistoryMenuEntry, o: { open?(): void; onDeleted(): unknown }): NodeMenuCtx => ({
  ref: { kind: 'history', historyId: e.id },
  name: e.name,
  on: {
    ...(o.open ? { open: o.open } : {}),
    ...(e.collectionId && e.requestId ? { openRequest: () => void openRef({ kind: 'request', collectionId: e.collectionId!, requestId: e.requestId! }) } : {}),
    ...(e.traceId ? { openTrace: () => void openRef({ kind: 'trace', traceId: e.traceId! }) } : {}),
    // a capture session is not a request: nothing to save as a test (its collection or flow is where tests come from)
    ...(e.capture ? {} : { testFile: () => void saveAsTest({ ref: { kind: 'history', historyId: e.id }, name: e.name }) }),
    // a history entry cannot be put back (the registry's delete policy): it asks first, through the one helper
    delete: () =>
      void confirmDelete({
        kind: 'history',
        name: e.name,
        run: async () => {
          await call('history.delete', { id: e.id });
          await o.onDeleted();
        },
      }),
  },
});
