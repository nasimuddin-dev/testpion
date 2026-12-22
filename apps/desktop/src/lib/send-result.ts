import type { HttpResponseData } from '../types';

/** The same limits the engine keeps for a response's events (protocols/http/client.ts): the stream itself can be endless. */
const MAX_EVENTS = 10_000;
const MAX_EVENT_CHARS = 32 * 1024 * 1024;

/** The events of the sends in progress, as `http.sse` delivers them: kept to the engine's limits, and handed to the finished result. */
/** The most text kept of one response while it streams (as the events: MAX_EVENT_CHARS). */
export const MAX_STREAM_CHARS = MAX_EVENT_CHARS;

/**
 * A chunk of a streamed response, added to the text of its send. Only a send this view started is kept (`streams` has
 * its id from the moment it goes out until it finished): chunks of other senders — another view, a test run — or of a
 * send that already finished would stay for good. The text of one response stops growing at `max`.
 */
export function appendStreamChunk(streams: Record<string, string>, id: string, chunk: string, max = MAX_STREAM_CHARS): void {
  const cur = streams[id];
  if (cur === undefined || cur.length >= max) return;
  streams[id] = cur.length + chunk.length > max ? cur + chunk.slice(0, max - cur.length) : cur + chunk;
}

export interface LiveEvents {
  events: unknown[];
  chars: number;
}

/** Add streamed events to a send's list; what is beyond the engine's limits is not kept (the list was unbounded). Returns true when anything was kept. */
export function pushLiveEvents(live: LiveEvents | undefined, items: Array<{ data?: string }>): LiveEvents {
  const out = live ?? { events: [], chars: 0 };
  for (const ev of items) {
    if (out.events.length >= MAX_EVENTS || out.chars >= MAX_EVENT_CHARS) break;
    out.events.push(ev);
    out.chars += ev.data?.length ?? 0;
  }
  return out;
}

/**
 * The response as the views read it. The backend sends the body once (`slimSendResult`): when `jsonInPreview` is set the parsed
 * tree is made here from the complete preview text, and the events that were streamed are the ones kept while the request ran.
 */
export function rehydrateResponse<T extends { response?: HttpResponseData & { jsonInPreview?: boolean; eventsStreamed?: number } }>(result: T, live?: LiveEvents): T {
  const res = result?.response;
  if (!res || (!res.jsonInPreview && res.eventsStreamed === undefined)) return result;
  const out: Record<string, unknown> = { ...res };
  if (res.jsonInPreview) {
    try {
      out.json = JSON.parse(res.bodyPreview);
    } catch {
      /* the text was not JSON after all: the raw views show it */
    }
    delete out.jsonInPreview;
  }
  if (res.eventsStreamed !== undefined) {
    out.events = live?.events ?? [];
    delete out.eventsStreamed;
  }
  return { ...result, response: out as unknown as HttpResponseData };
}
