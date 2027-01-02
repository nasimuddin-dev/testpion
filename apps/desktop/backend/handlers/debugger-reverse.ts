/**
 * RPC handlers: the HTTP Debugger's reverse-proxy capture mode ("Reverse proxy for one API", the Record dialog). The
 * reverse proxy stands on 127.0.0.1 in front of one API; what it forwards goes into the Debugger's one exchange store
 * (the same grid as the forward proxy, `source: 'reverse'`), so filters, selection, Create flow, Save to collection,
 * HAR export, sessions and History work the same. The dialog keeps its own list of this recording and its Save
 * (a collection with the responses as examples), read from that store.
 *
 * `record.browser.*` is the other recording: what a person does in a browser window becomes a flow (core recordBrowser).
 */
import { existsSync } from 'node:fs';
import { ApsError, debuggerExchangeFromRecorded, recordBrowser, recordCaptureSession, recordedFlowPath, recordedFromDebuggerExchange, recordingToCollection, startRecorder, type RecordedExchange } from '@testpion/core';
import type { Backend, Handlers } from '../backend.js';
import { debuggerScriptHandlers } from './debugger-scripts.js';
import { newDebuggerState } from './debugger.js';

/** The recording the dialog shows: the exchanges it captured (ids in the Debugger's store), and where it forwards. */
interface Recording {
  target: string;
  ids: string[];
}
const recordings = new WeakMap<Backend, Recording>();

/** The flow a browser recording became. */
interface SavedRecording {
  path: string;
  actions: string[];
  secrets: string[];
  notes: string[];
}
/** One browser recording, from the moment it was asked for. */
interface BrowserState {
  url: string;
  name: string;
  /** The workspace it was started in: the flow goes there or nowhere. */
  ws: Backend['ws'];
  starting?: boolean;
  saving?: Promise<SavedRecording>;
  saved?: SavedRecording;
}
const browserStates = new WeakMap<Backend, BrowserState>();

/** Close the browser and write the flow; asked twice (the window closed as Stop was pressed), it is written once. */
function saveBrowserRecording(be: Backend, st: BrowserState): Promise<SavedRecording | null> {
  const rec = be.browserRecording;
  if (st.saving) return st.saving;
  if (!rec || browserStates.get(be) !== st || st.ws !== be.ws) return Promise.resolve(st.saved ?? null);
  st.saving = (async () => {
    const flow = await rec.stop();
    const taken = (p: string) => existsSync(st.ws.safePath(p, st.ws.path('tests')));
    let path = recordedFlowPath(st.name);
    for (let i = 2; taken(path); i++) path = recordedFlowPath(st.name).replace(/\.yaml$/, `-${i}.yaml`);
    await st.ws.writeTestFileAsync(path, flow.text);
    be.logger.info(`Recorded flow tests/${path}: ${flow.actions.length} actions in a browser`);
    if (be.browserRecording === rec) be.browserRecording = undefined;
    return (st.saved = { path, actions: flow.actions, secrets: flow.secrets, notes: flow.notes });
  })().catch((e) => {
    st.saving = undefined; // (kept: Stop tries the write again)
    throw e;
  });
  return st.saving;
}

export function debuggerReverseHandlers(be: Backend): Handlers {
  const state = () => (be.debugger ??= newDebuggerState());
  /** This recording's exchanges that the session still has (the Debugger's Clear or its limits may have dropped some). */
  const captured = () => {
    const rec = recordings.get(be);
    if (!rec) return [];
    const want = new Set(rec.ids);
    return state().exchanges.filter((e) => want.has(e.id));
  };
  return {
    ...debuggerScriptHandlers(be),
    /** Open a browser window on `url` and listen; each action is sent as `record.browser` with the lines so far. */
    'record.browser.start': async ({ url, name }: { url: string; name?: string }) => {
      if (be.browserRecording || browserStates.get(be)?.starting) throw new ApsError('ValidationError', 'A browser is being recorded already', { suggestions: ['Stop that recording first.'] });
      const st: BrowserState = { url, name: name?.trim() || `Browser ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`, ws: be.ws, starting: true };
      browserStates.set(be, st);
      let rec;
      try {
        rec = await recordBrowser({
          url,
          name: st.name,
          redactor: be.logger.redactor,
          onChange: (lines) => be.host.emit('record.browser', { lines, closed: false }),
        });
      } finally {
        st.starting = false;
      }
      // (the workspace was changed while the browser started)
      if (be.ws !== st.ws) {
        await rec.stop();
        throw new ApsError('CancelledError', 'The recording was dropped: another workspace was opened');
      }
      be.browserRecording = rec;
      const started = rec;
      // closing the window is the other way to say "done": the flow is written, whether or not the dialog is open
      void started.closed.then(async () => {
        if (be.browserRecording !== started) return;
        try {
          const saved = await saveBrowserRecording(be, st);
          be.host.emit('record.browser', { lines: started.lines(), closed: true, saved });
        } catch (e) {
          be.host.emit('record.browser', { lines: started.lines(), closed: true, error: (e as Error).message });
        }
      });
      be.logger.info(`Recording a browser at ${be.logger.redactor.redactUrl(url)}`);
      return { url, name: st.name };
    },
    'record.browser.status': () => {
      const st = browserStates.get(be);
      return be.browserRecording && st ? { url: st.url, name: st.name, lines: be.browserRecording.lines() } : null;
    },
    /** End the recording: write the flow under tests/recorded/, or with `discard` only close the browser. */
    'record.browser.stop': async ({ discard }: { discard?: boolean } = {}) => {
      const st = browserStates.get(be);
      if (!st) return null;
      if (discard) {
        // (too late when the window was closed meanwhile: say where the flow went)
        const saved = st.saving ? await st.saving.catch(() => undefined) : st.saved;
        if (saved) return { alreadySaved: saved.path };
        const rec = be.browserRecording;
        be.browserRecording = undefined;
        await rec?.stop();
        return null;
      }
      return saveBrowserRecording(be, st);
    },
    /** Start the reverse proxy in front of `target`; each exchange joins the Debugger's session and is sent as `record.exchange`. */
    'record.start': async ({ target, port }: { target: string; port?: number }) => {
      await be.recorder?.close();
      const summary = (e: RecordedExchange) => ({
        id: e.id,
        time: e.time,
        method: e.method,
        path: be.logger.redactor.redactUrl(`http://x${e.path}`).slice(8),
        status: e.status,
        durationMs: e.durationMs,
        error: e.error,
      });
      const rec: Recording = { target, ids: [] };
      be.recorder = await startRecorder({
        target,
        port,
        keep: false, // one store: the Debugger's
        onExchange: (e) => {
          const s = state();
          s.capture?.(debuggerExchangeFromRecorded(e, be.recorder?.target ?? rec.target));
          rec.ids.push(e.id);
          if (rec.ids.length > 10_000) rec.ids.splice(0, rec.ids.length - 5000);
          be.host.emit('record.exchange', summary(e));
        },
      });
      rec.target = be.recorder.target;
      recordings.set(be, rec);
      be.logger.info(`Reverse proxy ${be.recorder.url} → ${be.recorder.target}: captures go to the HTTP Debugger`);
      return { url: be.recorder.url, target: be.recorder.target };
    },
    'record.stop': async () => {
      await be.recorder?.close();
      be.recorder = undefined;
      return { exchanges: captured().length };
    },
    'record.status': () => (be.recorder ? { url: be.recorder.url, target: be.recorder.target, exchanges: captured().length } : null),
    /** Save this recording as a collection (secrets become {{variables}}; responses become examples); History keeps the capture session. */
    'record.save': async ({ name }: { name: string }) => {
      const rec = recordings.get(be);
      const exchanges = captured();
      if (!rec || !exchanges.length) throw new ApsError('ValidationError', 'Nothing recorded yet');
      const r = recordingToCollection(
        exchanges.map((e) => recordedFromDebuggerExchange(e, rec.target)),
        { name: name.trim() || 'Recorded', target: rec.target, redactor: be.logger.redactor },
      );
      const saved = await be.ws.saveCollectionAsync(r.collection);
      const entry = recordCaptureSession(be.ws, exchanges, { result: 'collection', ref: { kind: 'collection', collectionId: saved.id }, target: saved.name, items: r.requests }, be.logger.redactor);
      return { collectionId: saved.id, name: saved.name, requests: r.requests, placeholders: r.placeholders.map((p) => p.variable), notes: r.notes, historyId: entry.id };
    },
    /** Start the dialog's list again (the exchanges stay in the Debugger, where its Clear removes them). */
    'record.clear': () => {
      const rec = recordings.get(be);
      if (rec) rec.ids = [];
    },
  };
}
