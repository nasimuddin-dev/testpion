/**
 * A recording as transactions with think times (planning/jmeter-gap-backlog.md, JM-605).
 *
 * Captured exchanges (the HTTP Debugger's, a HAR file's) are grouped the way a person used the site: a page they
 * opened, or a call the page made after they paused, starts a transaction; what the page loads belongs to it. The
 * pause before each transaction is kept as its think time.
 *
 *  - `groupTransactions` does the grouping (pure: only times, methods, URLs and what kind of request each is).
 *  - `applyThinkTimes` writes it into a recorded flow: every step gets `load: { transaction: <name> }` (the load
 *    engine times and reports the steps of a transaction as one row), and a `type: delay` step with the think time
 *    goes before each transaction. The steps of the transaction wait for the delay.
 *  - `flowWithThinkTimes` and `harFlowWithThinkTimes` are `flowFromExchanges` / `flowFromHar` with both applied.
 *
 * A transaction is named by the path of the request that starts it (the page title is not in a recording):
 * `/checkout` for a page, `POST /api/orders` for a call; ids in the path are written {id}.
 */
import { exchangesFromHar } from '../debugger/har.js';
import { ApsError } from '../errors.js';
import { flowFromExchanges, type FlowFromExchangesOptions, type FlowFromExchangesResult, type FlowSourceExchange } from '../runner/flow-from-exchanges.js';
import { isMap, isSeq, parseDocument } from '../util/lazy-yaml.js';

/** What the grouping needs of an exchange. */
export interface TimedExchange {
  id?: string;
  /** When the request started: ms since 1970, or an ISO text. */
  startedAt: number | string;
  method: string;
  url: string;
  status?: number;
  /** How long it took, when known (the pause is then counted from its end). */
  durationMs?: number;
  /** A browser's word for it: document, xhr, fetch, script, stylesheet, image, font, media … */
  resourceType?: string;
  contentType?: string;
  /** The page that made the request (a browser's initiator URL), else its Referer header. */
  initiator?: string;
  referer?: string;
  requestHeaders?: Record<string, string>;
}

export interface ThinkTimeOptions {
  /** A call after a pause longer than this starts a new transaction (default 1000 ms). */
  gapMs?: number;
  /** The longest think time kept (default 30000 ms): a coffee break is not part of the test. */
  maxThinkMs?: number;
  /** Pauses shorter than this are not kept (default 250 ms). */
  minThinkMs?: number;
  /** Think times are rounded to this (default 100 ms). */
  roundMs?: number;
}

export interface Transaction {
  name: string;
  /** The page it belongs to, when a page load started it. */
  page?: string;
  startedAt: number;
  /** When its last request ended (started, when durations are not known). */
  endedAt: number;
  /** The pause since the transaction before it ended (as recorded: not rounded, not capped). */
  pauseMs: number;
  /** The think time kept for it: the pause rounded and capped, 0 for the first one and for short pauses. */
  thinkMs: number;
  /** Its exchanges by id (an exchange without one has its place in the list, `#1` for the first). */
  exchangeIds: string[];
}

const STATIC_EXT = /\.(png|jpe?g|gif|svg|ico|webp|avif|bmp|tiff?|css|js|mjs|cjs|map|woff2?|ttf|otf|eot|mp4|webm|ogg|mp3|wav|m4a|wasm)$/i;
const STATIC_TYPE = /^(image|font|video|audio)\/|^text\/css|javascript|ecmascript|^application\/(font|x-font|wasm)/i;
const API_TYPES = new Set(['xhr', 'fetch', 'eventsource', 'websocket', 'other', 'preflight']);

const header = (e: TimedExchange, name: string): string => {
  const h = e.requestHeaders;
  if (!h) return '';
  const v = h[name] ?? h[name.toLowerCase()] ?? Object.entries(h).find(([k]) => k.toLowerCase() === name)?.[1];
  return v === undefined || v === null ? '' : String(v);
};

/** What an exchange is: a page load, something a page embeds, or a call. */
export function exchangeKind(e: TimedExchange): 'document' | 'resource' | 'call' {
  const type = (e.resourceType ?? '').toLowerCase();
  if (type) return type === 'document' ? 'document' : API_TYPES.has(type) ? 'call' : 'resource';
  const dest = header(e, 'sec-fetch-dest').toLowerCase();
  if (dest) return dest === 'document' ? 'document' : dest === 'empty' ? 'call' : 'resource';
  if (header(e, 'sec-fetch-mode').toLowerCase() === 'navigate') return 'document';
  let path = e.url;
  try {
    path = new URL(e.url).pathname;
  } catch {
    /* as given */
  }
  const ct = (e.contentType ?? '').toLowerCase();
  if (STATIC_EXT.test(path) || STATIC_TYPE.test(ct)) return 'resource';
  if (e.method.toUpperCase() === 'GET' && /^(text\/html|application\/xhtml)/.test(ct) && !header(e, 'x-requested-with')) return 'document';
  return 'call';
}

const startOf = (e: TimedExchange): number => (typeof e.startedAt === 'number' ? e.startedAt : Date.parse(e.startedAt));
const withoutHash = (u: string): string => u.replace(/#.*$/, '');
const isId = (s: string): boolean =>
  /^\d+$/.test(s) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s) || /^[0-9a-f]{16,}$/i.test(s) || (s.length >= 20 && /\d/.test(s) && /^[\w~.-]+$/.test(s));

/** The name of the transaction an exchange starts: its path with ids as {id}; a method before it unless it is a page opened with GET. */
function nameOf(e: TimedExchange, kind: 'document' | 'resource' | 'call'): string {
  let path = e.url;
  try {
    path = new URL(e.url).pathname;
  } catch {
    path = e.url.replace(/[?#].*$/, '');
  }
  path =
    path
      .split('/')
      .map((s) => (isId(s) ? '{id}' : s))
      .join('/') || '/';
  if (path.length > 60) path = `${path.slice(0, 57)}…`;
  const method = e.method.toUpperCase();
  return kind !== 'call' && method === 'GET' ? path : `${method} ${path}`;
}

/** Exchanges (in any order: they are put in time order) as transactions with the pause before each. */
export function groupTransactions(exchanges: TimedExchange[], opts: ThinkTimeOptions = {}): Transaction[] {
  const gapMs = Math.max(0, opts.gapMs ?? 1000);
  const maxThinkMs = Math.max(0, opts.maxThinkMs ?? 30_000);
  const minThinkMs = Math.max(0, opts.minThinkMs ?? 250);
  const roundMs = Math.max(1, opts.roundMs ?? 100);
  const ordered = exchanges
    .map((e, i) => ({ e, i, at: startOf(e) }))
    .filter((x) => Number.isFinite(x.at))
    .sort((a, b) => a.at - b.at || a.i - b.i);
  const out: Transaction[] = [];
  const names = new Map<string, number>();
  /** The page of each transaction that a page load started (to place what the page loads late). */
  const pages = new Map<string, Transaction>();
  let current: Transaction | undefined;
  /** The last exchange of the current transaction was a redirect of a page load: the page it leads to is the same transaction. */
  let redirecting = false;
  for (const { e, i, at } of ordered) {
    const id = e.id ?? `#${i + 1}`;
    const kind = exchangeKind(e);
    const end = at + Math.max(0, e.durationMs ?? 0);
    const from = withoutHash(e.initiator ?? e.referer ?? header(e, 'referer'));
    let starts = !current;
    if (current) {
      if (kind === 'document') starts = !redirecting;
      else if (kind === 'call') starts = at - current.endedAt > gapMs;
      else {
        // what a page embeds belongs to that page, also when it arrives after the person moved on
        const owner = from ? pages.get(from) : undefined;
        if (owner && owner !== current) {
          owner.exchangeIds.push(id);
          continue;
        }
      }
    }
    if (starts) {
      const base = nameOf(e, kind);
      const n = (names.get(base) ?? 0) + 1;
      names.set(base, n);
      const pauseMs = current ? Math.max(0, at - current.endedAt) : 0;
      const rounded = Math.min(maxThinkMs, Math.round(pauseMs / roundMs) * roundMs);
      current = { name: n === 1 ? base : `${base} (${n})`, startedAt: at, endedAt: end, pauseMs, thinkMs: rounded >= minThinkMs ? rounded : 0, exchangeIds: [id] };
      if (kind === 'document') {
        current.page = withoutHash(e.url);
        pages.set(current.page, current);
      }
      out.push(current);
    } else {
      current!.exchangeIds.push(id);
      if (end > current!.endedAt) current!.endedAt = end;
      // the page a redirect leads to is the page of the transaction
      if (kind === 'document') {
        current!.page = withoutHash(e.url);
        pages.set(current!.page, current!);
      }
    }
    redirecting = kind === 'document' && e.status !== undefined && e.status >= 300 && e.status < 400;
  }
  return out;
}

export interface ThinkTimeResult {
  /** The flow file's YAML with the transactions and the delays. */
  text: string;
  /** The transactions that have steps in the flow, in order, with the think time before each. */
  transactions: Array<{ name: string; thinkMs: number; steps: string[] }>;
  /** The delay steps that were added. */
  delays: Array<{ id: string; ms: number; before: string }>;
  /** What each step waits for now (the steps whose dependsOn changed). */
  dependsOn: Record<string, string[]>;
}

/**
 * Transactions and think times written into a flow file's text. `steps` says which exchange each step of the file
 * came from (the `steps` of a `flowFromExchanges` result). A transaction none of whose exchanges became a step (a
 * page whose load was left out as noise) has no steps; its time counts as part of the pause before the next one.
 */
export function applyThinkTimes(text: string, steps: Array<{ id: string; exchangeId: string }>, transactions: Transaction[], opts: ThinkTimeOptions = {}): ThinkTimeResult {
  const maxThinkMs = Math.max(0, opts.maxThinkMs ?? 30_000);
  const minThinkMs = Math.max(0, opts.minThinkMs ?? 250);
  const roundMs = Math.max(1, opts.roundMs ?? 100);
  const doc = parseDocument(text.replace(/\r\n/g, '\n'));
  if (doc.errors.length) throw new ApsError('ConfigurationError', `The flow does not parse: ${doc.errors[0]!.message.split('\n')[0]}`);
  const root = doc.contents;
  const seq = isSeq(root) ? root : isMap(root) ? (root as unknown as { get(key: string): unknown }).get('tests') : undefined;
  if (!isSeq(seq)) throw new ApsError('ConfigurationError', 'The flow has no steps (tests:) to put in transactions');

  const txOfExchange = new Map<string, Transaction>();
  for (const t of transactions) for (const id of t.exchangeIds) txOfExchange.set(id, t);
  const txOfStep = new Map<string, Transaction>();
  for (const s of steps) {
    const t = txOfExchange.get(s.exchangeId);
    if (t) txOfStep.set(s.id, t);
  }
  /** A step of the file, read and written by key. */
  type Step = { get(key: string): unknown; set(key: string, value: unknown): void };
  const idOf = (node: unknown): string | undefined => {
    if (!isMap(node)) return undefined;
    const v = (node as unknown as Step).get('id') ?? (node as unknown as Step).get('name');
    return v === undefined || v === null ? undefined : String(v);
  };
  const taken = new Set(seq.items.map(idOf).filter((x): x is string => !!x));
  const result: ThinkTimeResult = { text, transactions: [], delays: [], dependsOn: {} };

  let previous: Transaction | undefined;
  let previousStep: string | undefined;
  /** The delay before the transaction being written, with the step it waits for. */
  let delay: { id: string; after?: string } | undefined;
  let row: ThinkTimeResult['transactions'][number] | undefined;
  const written = new Set<Transaction>();
  for (let i = 0; i < seq.items.length; i++) {
    const item = seq.items[i];
    const id = idOf(item);
    let tx = id ? txOfStep.get(id) : undefined;
    // What a page loads late (after the person moved on) belongs to that page in the grouping, but its step stands
    // among the steps of the transaction that runs then: it is timed there, so no transaction is written twice.
    if (tx && previous && tx !== previous && written.has(tx)) tx = previous;
    const node = item as unknown as Step;
    if (!isMap(item) || !id || !tx) {
      if (id) previousStep = id;
      continue;
    }
    if (tx !== previous) {
      // the pause since the last transaction that has steps here
      const pause = previous ? Math.max(0, tx.startedAt - previous.endedAt) : 0;
      const rounded = Math.min(maxThinkMs, Math.round(pause / roundMs) * roundMs);
      const ms = rounded >= minThinkMs ? rounded : 0;
      delay = undefined;
      row = { name: tx.name, thinkMs: ms, steps: [] };
      result.transactions.push(row);
      written.add(tx);
      if (ms > 0) {
        let delayId = `think-${result.delays.length + 1}`;
        for (let n = 2; taken.has(delayId); n++) delayId = `think-${result.delays.length + 1}-${n}`;
        taken.add(delayId);
        delay = { id: delayId, ...(previousStep ? { after: previousStep } : {}) };
        seq.items.splice(i, 0, doc.createNode({ id: delayId, name: `Think before ${tx.name}`, type: 'delay', ms, ...(previousStep ? { dependsOn: [previousStep] } : {}) }) as never);
        result.delays.push({ id: delayId, ms, before: id });
        i++;
      }
      previous = tx;
    }
    const load = node.get('load');
    if (isMap(load)) load.set('transaction', tx.name);
    else node.set('load', doc.createNode({ transaction: tx.name }));
    row!.steps.push(id);
    if (delay) {
      // every step of the transaction that waits for none of its own steps waits for the delay (in place of the step the delay waits for)
      const raw = node.get('dependsOn');
      const deps: string[] = (isSeq(raw) ? (raw.toJSON() as unknown[]) : raw === undefined || raw === null ? [] : [raw]).map(String);
      if (!deps.some((d) => row!.steps.includes(d))) {
        const next = [...deps.filter((d) => d !== delay!.after), delay.id];
        const dependsOn = doc.createNode(next) as { flow?: boolean };
        dependsOn.flow = true;
        node.set('dependsOn', dependsOn);
        result.dependsOn[id] = next;
      }
    }
    previousStep = id;
  }
  if (!result.transactions.length) return result;
  let out = doc.toString({ lineWidth: 0 });
  if (!out.endsWith('\n')) out += '\n';
  result.text = out;
  return result;
}

/** An exchange a flow is recorded from, with what the grouping reads when it is there. */
export type ThinkTimeSourceExchange = FlowSourceExchange & { durationMs?: number; resourceType?: string; initiator?: string };

export interface FlowWithThinkTimesResult extends FlowFromExchangesResult {
  transactions: ThinkTimeResult['transactions'];
  delays: ThinkTimeResult['delays'];
}

/**
 * `flowFromExchanges` with transactions and think times: the same steps, each in the transaction of its page or call,
 * and a delay with the recorded pause before each transaction. The grouping reads every exchange, also the ones the
 * flow leaves out (a page's own load says where a transaction starts).
 */
export function flowWithThinkTimes(exchanges: ThinkTimeSourceExchange[], opts: FlowFromExchangesOptions & ThinkTimeOptions = {}): FlowWithThinkTimesResult {
  const flow = flowFromExchanges(exchanges, opts);
  const transactions = groupTransactions(
    exchanges.map((e) => ({
      id: e.id,
      startedAt: e.startedAt,
      method: e.method,
      url: e.url,
      status: e.status,
      durationMs: e.durationMs,
      resourceType: e.resourceType,
      contentType: e.contentType ?? e.responseHeaders?.['content-type'],
      initiator: e.initiator,
      requestHeaders: e.requestHeaders,
    })),
    opts,
  );
  const r = applyThinkTimes(flow.text, flow.steps, transactions, opts);
  const thought = r.delays.reduce((n, d) => n + d.ms, 0);
  return {
    ...flow,
    text: r.text,
    steps: flow.steps.map((s) => (r.dependsOn[s.id] ? { ...s, dependsOn: r.dependsOn[s.id]! } : s)),
    transactions: r.transactions,
    delays: r.delays,
    notes: [
      ...flow.notes,
      `${r.transactions.length} ${r.transactions.length === 1 ? 'transaction' : 'transactions'}${r.delays.length ? `, with ${(thought / 1000).toFixed(1)} s of think time in ${r.delays.length} ${r.delays.length === 1 ? 'delay' : 'delays'}` : ''}: under load each transaction is one row of the results.`,
    ],
  };
}

/** A HAR file's text as a flow with transactions and think times. */
export function harFlowWithThinkTimes(text: string, opts: FlowFromExchangesOptions & ThinkTimeOptions = {}): FlowWithThinkTimesResult {
  let har: unknown;
  try {
    har = JSON.parse(text);
  } catch {
    throw new ApsError('ValidationError', 'Not a HAR file (JSON with log.entries)');
  }
  const exchanges = exchangesFromHar(har);
  if (!exchanges.length) throw new ApsError('ValidationError', 'No entries in that HAR file');
  // a HAR entry says what the browser loaded it as (Chrome's _resourceType); the entries keep their order
  const entries = ((har as { log?: { entries?: unknown } }).log?.entries as Array<{ request?: { url?: unknown }; _resourceType?: unknown }> | undefined) ?? [];
  const typed = entries.filter((x) => typeof x?.request?.url === 'string');
  return flowWithThinkTimes(
    exchanges.map((e, i) => (typeof typed[i]?._resourceType === 'string' && typed[i]!.request!.url === e.url ? { ...e, resourceType: typed[i]!._resourceType as string } : e)),
    opts,
  );
}
