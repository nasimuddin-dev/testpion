/** What the windows are told after a call, before its answer reaches them. */
import type { Backend } from './backend.js';
import type { OwnWriteBatch } from './own-writes.js';

/** RPC methods that change what the workspace lists (collections, saved items, environments, monitors, MCP servers). */
const DATA_CHANGING = /^(col\.(save|delete|import\w*|move\w*|duplicate\w*)|lib\.save|env\.(save|delete|reorder|import\w*)|vars\.setInEnvironment|monitor\.(save|delete)|mcp\.(saveServers|connect|disconnect)|trash\.restore|debug\.saveToCollection|ws\.(open|import\w*|openExamples))$/;

/** `written`: the workspace files the call wrote (any handler, through fsutil), said in its data.changed like the watcher would. */
export function afterCall(be: Backend, method: string, params: unknown, written: OwnWriteBatch | undefined): void {
  // Hide secrets: a new value is known to the window before the answer that shows it
  be.cover.afterCall(method, !!written);
  if (!written && !DATA_CHANGING.test(method)) return;
  // the Collections explorer (and anything else listing workspace items) refreshes on this
  // (a save names its collection: the window then reads that one, not every collection again)
  const one = method === 'col.save' ? { collectionId: (params as { id?: string } | undefined)?.id } : {};
  be.host.emit('data.changed', { method, ...one, ...(written ?? {}) });
}
