import type { HttpRequestSpec } from '../model/types.js';
import type { VariableScope } from '../vars/variables.js';
import { ApsError } from '../errors.js';
import { readDataset, workspaceDatasetFile } from '../runner/datasets.js';
import type { LoadFeed, LoadTarget } from './load.js';

/**
 * A data feed of a load test: rows of a dataset (CSV, JSON, JSONL, a spreadsheet, a database query …), one for each
 * iteration or one for each user. A row's fields are variables: `{{email}}` in a request is the row's `email`.
 *
 * Requests are still resolved before the test, once per row (`variants` of the target), so a row costs nothing while
 * the test runs: the sender of a request and a row is made when the row is first used and kept. That is why a request
 * or a collection takes at most `FEED_MAX_ROWS` rows; a flow resolves as it runs and takes `FEED_MAX_FLOW_ROWS`.
 */
export const FEED_MAX_ROWS = 10_000;
export const FEED_MAX_FLOW_ROWS = 100_000;

export type FeedRow = Record<string, unknown>;

/** The choices of a feed as hosts take them (a CLI flag, an RPC parameter, a saved load test). */
export interface LoadFeedInput {
  per?: string;
  order?: string;
  atEnd?: string;
}

/** Checked choices of a feed; a mistake says what the choices are. */
export function loadFeed(input: LoadFeedInput = {}): Pick<LoadFeed, 'per' | 'order' | 'atEnd'> {
  const pick = <T extends string>(what: string, value: string | undefined, choices: readonly T[]): T | undefined => {
    if (value === undefined || value === '') return undefined;
    if (!choices.includes(value as T)) throw new ApsError('ValidationError', `${what} is ${choices.join(' or ')}, not "${value}"`);
    return value as T;
  };
  const per = pick('A row for each', input.per, ['iteration', 'user'] as const);
  const order = pick('The order of the rows', input.order, ['sequential', 'random'] as const);
  const atEnd = pick('After the last row', input.atEnd, ['recycle', 'stop'] as const);
  if (per === 'user' && atEnd === 'stop') throw new ApsError('ValidationError', 'A row for each user has no end: "stop after the last row" needs a row for each iteration');
  return { ...(per ? { per } : {}), ...(order ? { order } : {}), ...(atEnd ? { atEnd } : {}) };
}

/** The rows of a feed from a file; `truncated` when the file has more than `max`. */
export async function readFeedRows(src: { path: string; query?: string }, max = FEED_MAX_ROWS): Promise<{ rows: FeedRow[]; truncated: boolean }> {
  const rows: FeedRow[] = [];
  for await (const r of readDataset({ path: src.path, query: src.query, limit: max + 1 })) rows.push(r as FeedRow);
  const truncated = rows.length > max;
  if (truncated) rows.length = max;
  if (!rows.length) throw new ApsError('ValidationError', 'The data feed has no rows', { suggestions: ['Choose a dataset with rows (a CSV needs a header line and one line of values at least).'] });
  return { rows, truncated };
}

/** A feed as the app, the MCP tool and a saved load test name it: a dataset of the workspace and the choices. */
export interface WorkspaceFeedInput extends LoadFeedInput {
  dataset: string;
  query?: string;
}

/** The rows and the checked choices of a feed from a dataset of the workspace, for a target of this kind. */
export async function workspaceLoadFeed(store: Parameters<typeof workspaceDatasetFile>[0], input: WorkspaceFeedInput, kind: LoadTarget['kind']): Promise<{ rows: FeedRow[]; truncated: boolean; choices: Pick<LoadFeed, 'per' | 'order' | 'atEnd'>; text: string }> {
  if (kind === 'grpc' || kind === 'llm') throw new ApsError('ValidationError', 'A data feed is for a URL, a collection or a flow', { suggestions: ['Take the data feed off, or load-test a request, a collection or a flow.'] });
  const choices = loadFeed(input);
  const { rows, truncated } = await readFeedRows({ path: workspaceDatasetFile(store, input.dataset).file, query: input.query || undefined }, kind === 'flow' ? FEED_MAX_FLOW_ROWS : FEED_MAX_ROWS);
  return { rows, truncated, choices, text: describeFeed(choices, rows.length) };
}

/** The variables with a row's fields on top. */
export function rowScope(vars: VariableScope, row: FeedRow): VariableScope {
  const scope = vars.clone();
  for (const [k, v] of Object.entries(row)) scope.set(k, v, 'runtime');
  return scope;
}

/** One request once per row, resolved (the `variants` of an http target); `unresolved` collects the variables no row and no environment has. */
export function feedVariants(request: HttpRequestSpec, vars: VariableScope, rows: FeedRow[], unresolved?: Set<string>): HttpRequestSpec[] {
  return rows.map((row) => {
    const scope = rowScope(vars, row);
    const out = scope.resolveDeep(request);
    if (unresolved) for (const u of scope.unresolved) unresolved.add(u);
    return out;
  });
}

/** The choices of a feed as one line: "a row for each iteration, in order, starting again after the last". */
export function describeFeed(feed: Pick<LoadFeed, 'per' | 'order' | 'atEnd'>, rows: number): string {
  const n = `${rows.toLocaleString('en-US')} row${rows === 1 ? '' : 's'}`;
  if (feed.per === 'user') return `${n}: one for each user${feed.order === 'random' ? '' : ' (user 1 the first row, user 2 the second …)'}`;
  return `${n}: one for each iteration, ${feed.order === 'random' ? 'in random order' : 'in order'}, ${feed.atEnd === 'stop' ? 'the test ends after the last' : 'starting again after the last'}`;
}
