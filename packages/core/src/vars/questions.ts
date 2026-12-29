import { askKey, type AskQuestion } from '@testpion/shared';
import { folderChain, folderVariables } from '../runner/collection-run.js';
import { inheritedAuthFor } from '../engine.js';
import { withFolderDefaults } from '../runner/folder-defaults.js';
import type { Collection } from '../model/types.js';
import type { VariableScope } from './variables.js';

/** The parts of a request that are sent: rows that are switched off ask nothing. */
function sentParts(value: unknown): unknown {
  if (Array.isArray(value)) return value.filter((v) => !(v && typeof v === 'object' && (v as { enabled?: boolean }).enabled === false)).map(sentParts);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sentParts(v)]));
  return value;
}

/**
 * The questions (`{{?One-time code}}`) nobody has answered yet in what is about to be sent: those in it, and those in the variables it
 * uses (`token` = `{{?One-time code}}`). `vars` is left as it is.
 */
export function openQuestions(vars: VariableScope, sent: unknown): AskQuestion[] {
  const probe = vars.clone();
  probe.resolveDeep(sentParts(sent));
  return [...probe.questions.values()].filter((q) => vars.describe(askKey(q.label)) === undefined);
}

/** The open questions of a saved HTTP or GraphQL request, with what it takes over from its folders and the collection. */
export function savedRequestQuestions(vars: VariableScope, collection: Collection, requestId: string): AskQuestion[] {
  const find = (nodes: Collection['items']): Collection['items'][number] | undefined => {
    for (const n of nodes) {
      const hit = n.id === requestId ? n : n.kind === 'folder' ? find(n.items) : undefined;
      if (hit) return hit;
    }
    return undefined;
  };
  const node = find(collection.items);
  if (!node || node.kind === 'folder') return [];
  const folders = folderChain(collection, requestId);
  const scope = vars.clone();
  const own = folderVariables(folders);
  if (Object.keys(own).length) scope.setScope('request', own);
  const { auth } = node.request;
  return openQuestions(scope, [withFolderDefaults(node.request as never, collection, folders), !auth || auth.type === 'inherit' ? inheritedAuthFor(collection, requestId) : undefined, node.assertions]);
}
