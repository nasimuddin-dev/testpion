/**
 * Moves in a three-way merge of a collection's tree. The merge by id (merge.ts) works folder by folder: an item one side
 * moved to another folder looked deleted in the old folder and added in the new one, so an edit of the other side came
 * back as a second copy of the item (the same id twice), and an item both sides moved ended in both folders.
 *
 * Before the merge, the three trees are made to agree on where each moved item is: where ours put it, else where theirs
 * did. The item is moved there in the other trees too (a folder that only exists on the moving side is added to them,
 * empty), so the merge sees one item in one folder on every side and merges its edits field by field. When both sides
 * moved an item to different folders, `settle` is asked for the place (a conflict like any other: ours unless the user chose
 * theirs).
 */
type Obj = Record<string, unknown>;
export type TreeNode = Obj & { id: string; kind?: string; items?: TreeNode[] };

interface Place {
  node: TreeNode;
  /** The id of the folder it is in ('' at the top). */
  parent: string;
  list: TreeNode[];
}

/** Every node by id with its place, or undefined when the tree cannot be indexed (an id twice, a node without one). */
function indexTree(root: TreeNode[]): Map<string, Place> | undefined {
  const out = new Map<string, Place>();
  const walk = (list: TreeNode[], parent: string, depth: number): boolean => {
    if (depth > 64) return false;
    for (const node of list) {
      if (!node || typeof node !== 'object' || typeof node.id !== 'string' || out.has(node.id)) return false;
      out.set(node.id, { node, parent, list });
      if (Array.isArray(node.items) && !walk(node.items, node.id, depth + 1)) return false;
    }
    return true;
  };
  return walk(root, '', 0) ? out : undefined;
}

const holds = (node: TreeNode, id: string): boolean => node.id === id || (node.items ?? []).some((c) => holds(c, id));

/** The list of folder `id` in `tree` ('' is the top), adding the folder (empty, as `from` has it) when the tree has none. */
function folderList(tree: TreeNode[], from: Map<string, Place>, id: string, depth = 0): TreeNode[] | undefined {
  if (id === '') return tree;
  const here = indexTree(tree)?.get(id);
  if (here) return Array.isArray(here.node.items) ? here.node.items : undefined;
  const there = from.get(id);
  if (!there || !Array.isArray(there.node.items) || depth > 64) return undefined;
  const parent = folderList(tree, from, there.parent, depth + 1);
  if (!parent) return undefined;
  const stub: TreeNode = { ...there.node, items: [] };
  parent.push(stub);
  return stub.items;
}

/** Put item `id` of `tree` in the folder it has in `from` (the side that moved it). Left where it is when that cannot be done. */
function relocate(tree: TreeNode[], from: Map<string, Place>, id: string): void {
  const at = indexTree(tree)?.get(id);
  const to = from.get(id);
  if (!at || !to || at.parent === to.parent) return;
  // into its own subtree (the two sides nested two folders in opposite ways): no move
  if (to.parent !== '' && holds(at.node, to.parent)) return;
  const list = folderList(tree, from, to.parent);
  if (!list) return;
  // (the folder may have been added just now: the item's own list is found again)
  const now = indexTree(tree)?.get(id);
  if (!now) return;
  now.list.splice(now.list.indexOf(now.node), 1);
  list.push(now.node);
}

/**
 * The three trees with every moved item in the same folder on each side (copies: the arguments are not changed). A tree
 * that cannot be indexed (an id used twice) is returned as it is: the merge then works as before.
 */
export interface MoveConflict {
  id: string;
  /** The item's name, and the folders it is in ('' is the top of the collection), by name. */
  name: string;
  base: string;
  ours: string;
  theirs: string;
}

export function alignMoves<T extends TreeNode>(base: T[] | undefined, ours: T[] | undefined, theirs: T[] | undefined, settle: (c: MoveConflict) => 'ours' | 'theirs' = () => 'ours'): [T[], T[], T[]] {
  const asIs: [T[], T[], T[]] = [base ?? [], ours ?? [], theirs ?? []];
  if (![base, ours, theirs].every((t) => t === undefined || Array.isArray(t))) return asIs;
  const ib = indexTree(asIs[0]);
  const io = indexTree(asIs[1]);
  const it = indexTree(asIs[2]);
  if (!ib || !io || !it) return asIs;
  const byOurs: string[] = [];
  const byTheirs: string[] = [];
  for (const [id, b] of ib) {
    const o = io.get(id);
    const t = it.get(id);
    if (o && t && o.parent !== b.parent && t.parent !== b.parent && o.parent !== t.parent) {
      const nameOf = (tree: Map<string, Place>, folder: string) => (folder === '' ? '' : String(tree.get(folder)?.node.name ?? folder));
      const keep = settle({ id, name: String(o.node.name ?? id), base: nameOf(ib, b.parent), ours: nameOf(io, o.parent), theirs: nameOf(it, t.parent) });
      (keep === 'theirs' ? byTheirs : byOurs).push(id);
    } else if (o && o.parent !== b.parent) byOurs.push(id);
    else if (t && t.parent !== b.parent) byTheirs.push(id);
  }
  if (!byOurs.length && !byTheirs.length) return asIs;
  const [b, o, t] = asIs.map((x) => structuredClone(x)) as [T[], T[], T[]];
  for (const id of byOurs) {
    relocate(b, io, id);
    relocate(t, io, id);
  }
  // theirs' moves are read from theirs as it is now (ours' moves applied to it)
  for (const id of byTheirs) {
    const from = indexTree(t);
    if (!from) break;
    relocate(b, from, id);
    relocate(o, from, id);
  }
  return [b, o, t];
}
