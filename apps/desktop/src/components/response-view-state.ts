/**
 * What a response viewer remembers per request tab (`tabKey`): the tab the person chose (Headers, Timeline, …) and
 * whether the diff is open. One viewer serves every request tab and is drawn anew for every send, so without this the
 * choice of one request showed under another, and every send went back to Body. Kept for the session.
 */
export interface ResponseViewChoice {
  /** The tab the person chose; absent = none yet (the viewer picks: Tests when a check failed, Events for a stream, else Body). */
  tab?: string;
  diffOpen?: boolean;
}

const MAX_REMEMBERED = 200;
const remembered = new Map<string, ResponseViewChoice>();

export function rememberedResponseView(tabKey: string | undefined): ResponseViewChoice {
  return (tabKey !== undefined && remembered.get(tabKey)) || {};
}

export function rememberResponseView(tabKey: string | undefined, choice: ResponseViewChoice): void {
  if (tabKey === undefined) return;
  remembered.delete(tabKey);
  remembered.set(tabKey, choice);
  // the oldest go first (closed tabs are never asked for again)
  for (const k of remembered.keys()) {
    if (remembered.size <= MAX_REMEMBERED) break;
    remembered.delete(k);
  }
}

/** What a viewer holds: the choice, and the request tab it was made for. */
export interface HeldResponseView extends ResponseViewChoice {
  key: string | undefined;
}

/** The choice that counts for `tabKey`: the one held when it was made for this request tab, else what was remembered for it. */
export function responseViewFor(held: HeldResponseView, tabKey: string | undefined): ResponseViewChoice {
  return held.key === tabKey ? held : rememberedResponseView(tabKey);
}

/**
 * The tab drawn: the chosen one when this response has it, else the viewer's own pick. A choice this response does not
 * have (Events chosen on a stream, now a JSON answer) never leaves the panel empty.
 */
export function shownResponseTab<T extends string>(chosen: string | undefined, available: readonly T[], fallback: T): T {
  return chosen !== undefined && (available as readonly string[]).includes(chosen) ? (chosen as T) : available.includes(fallback) ? fallback : (available[0] ?? fallback);
}

/** For tests. */
export function forgetResponseViews(): void {
  remembered.clear();
}
