/**
 * RPC handlers: two more things the Load view does (the same as `testpion load --access-log` and `--export-jmx`):
 *
 *  - an access log as the target of a load test: `load.accessLogPreview` reads a log and says what would be sent
 *    (nothing is), `load.start` with `accessLog` replays it (startAccessLogReplay; guarded like every load start);
 *  - `load.exportJmx`: the load test in the view as an Apache JMeter plan, with notes on what could not be carried.
 *
 * The reading, the plan and the export are core's (load/access-log-replay.ts, load/jmx-export-load.ts).
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import {
  ApsError,
  accessLogDryRun,
  accessLogReplay,
  applyLoadPlan,
  assertHostPath,
  describeFeed,
  loadFeed,
  loadTestToJmx,
  readAccessLogFile,
  replayFeed,
  replayOverrides,
  workspaceDatasetFile,
  type AccessLogReplayOptions,
  type KeyValue,
  type LoadPlanInput,
  type LoadTestConfig,
  type WorkspaceFeedInput,
} from '@testpion/core';
import type { Backend, Handlers } from '../backend.js';
import { startLoad } from '../load.js';
import { saveText } from './save-text.js';

/** Where the log is: `file` inside the workspace, or `path` on this computer (where the host allows local files). */
export interface AccessLogSource extends AccessLogReplayOptions {
  file?: string;
  path?: string;
  /** Headers sent with every request (an authorization the server needs: a log has none). */
  headers?: KeyValue[];
}

type StartParams = Parameters<typeof startLoad>[1];

function logFile(be: Backend, a: AccessLogSource, method: string): { abs: string; shown: string } {
  if (typeof a?.path === 'string' && a.path.trim()) return { abs: assertHostPath(a.path.trim(), method), shown: a.path.trim() };
  if (typeof a?.file === 'string' && a.file.trim()) return { abs: be.ws.safePath(a.file.trim()), shown: a.file.trim() };
  throw new ApsError('ValidationError', `${method}: give the access log, as a file of the workspace (file) or a path on this computer (path)`);
}

async function readReplay(be: Backend, a: AccessLogSource, method: string) {
  const { abs, shown } = logFile(be, a, method);
  const log = await readAccessLogFile(abs);
  return { shown, log, replay: accessLogReplay(log, shown, a) };
}

/**
 * `load.start` with an access log: the log is the target and the shape (what is sent and when), so the plan's stages,
 * model and rates are left out; what happens on an error and the stop rules stay. GET and HEAD only unless
 * `allowWrites`; no bodies, cookies or credentials are replayed. The production guard and the remote-host safeguard
 * apply as for every load start (load.start is a guarded method, and the engine checks the host).
 */
export async function startAccessLogReplay(be: Backend, p: StartParams & { accessLog: AccessLogSource }) {
  const { replay } = await readReplay(be, p.accessLog, 'load.start');
  const feed = replayFeed(replay.plan);
  const headers = (Array.isArray(p.accessLog.headers) ? p.accessLog.headers : []).filter((h) => h && h.key && h.enabled !== false);
  const plan: LoadPlanInput | undefined = p.plan ? { onError: p.plan.onError, abortOn: p.plan.abortOn, abortGraceSec: p.plan.abortGraceSec } : undefined;
  const r = await startLoad(
    be,
    { ...p, collection: undefined, feed: undefined, plan, config: { ...p.config, target: { kind: 'http', request: { ...replay.request, ...(headers.length ? { headers } : {}) } } } },
    { feed: { ...feed, truncated: false, text: describeFeed(feed.choices, feed.rows.length) }, overrides: replayOverrides(replay.plan), label: replay.label },
  );
  return { ...r, accessLog: { requests: replay.plan.summary.requests, durationSec: replay.plan.config.durationSec, notes: replay.plan.notes } };
}

export function loadExtraHandlers(be: Backend): Handlers {
  return {
    /** Ask for a log file with the host's dialog: `{ path }`, or null when none was chosen. */
    'load.accessLogPick': async () => {
      if (!be.host.openDialog)
        throw new ApsError('ValidationError', 'Choosing a file needs the desktop app', { suggestions: ['Put the log in the workspace folder and give its path there (for example logs/access.log).'] });
      const path = await be.host.openDialog({ filters: [{ name: 'Access logs', extensions: ['log', 'txt', 'json', 'jsonl', 'ndjson', 'gz'] }] });
      return path ? { path } : null;
    },
    /** A dry run: the log read and planned, nothing sent. Its format, lines, requests read, lines skipped, duration, stages, summary and notes. */
    'load.accessLogPreview': async (a: AccessLogSource) => {
      const { shown, log, replay } = await readReplay(be, a, 'load.accessLogPreview');
      return accessLogDryRun(shown, log, replay.plan, String(a.baseUrl));
    },
    /**
     * The load test in the view (a URL, a collection, a flow or several, as load.start takes them) as a JMeter plan.
     * Nothing is sent; the requests are read as written. Literal credentials become variables unless `includeSecrets`.
     * `file` writes it inside the workspace (an existing file only with `force`), `save` through the save dialog (or
     * as a download); with neither the text is answered as `xml`.
     */
    'load.exportJmx': async (p: {
      config: LoadTestConfig;
      collection?: { collectionId: string; selection?: string[]; warmUp?: boolean; scripts?: boolean };
      plan?: LoadPlanInput;
      feed?: WorkspaceFeedInput;
      name?: string;
      environment?: string;
      includeSecrets?: boolean;
      file?: string;
      force?: boolean;
      save?: boolean;
    }) => {
      const kind = p.config?.target?.kind;
      if (!kind) throw new ApsError('ValidationError', 'load.exportJmx: config.target is missing');
      let dest: string | undefined;
      if (p.file) {
        if (!/\.jmx$/i.test(p.file)) throw new ApsError('ValidationError', 'A JMeter plan is a .jmx file (for example load/checkout.jmx)');
        dest = be.ws.safePath(p.file);
        if (existsSync(dest) && !p.force) throw new ApsError('ValidationError', `${p.file} exists already`, { suggestions: ['Give another name, or force: true to write over it.'] });
      }
      // the plan as load.start reads it; the classic ramps stay ramps
      let cfg = applyLoadPlan({ ...p.config }, p.plan);
      let feedFile: string | undefined;
      if (p.feed?.dataset) {
        feedFile = basename(workspaceDatasetFile(be.ws, p.feed.dataset).file);
        cfg = { ...cfg, feed: loadFeed(p.feed) };
      }
      const collection = p.collection && be.ws.getCollection(p.collection.collectionId);
      if (p.collection && !collection) throw new ApsError('ConfigurationError', 'Collection not found');
      const ctx = be.context({ environment: p.environment });
      let result: Awaited<ReturnType<typeof loadTestToJmx>>;
      try {
        result = await loadTestToJmx(be.ws, {
          config: cfg,
          ...(collection ? { collection: { collection, selection: p.collection!.selection, scripts: p.collection!.scripts, warmUp: p.collection!.warmUp } } : {}),
          name: p.name?.trim() || undefined,
          environment: ctx.environment,
          feedFile,
          includeSecrets: p.includeSecrets === true,
        });
      } finally {
        await ctx.dispose();
      }
      const answer = { notes: result.notes, summary: result.summary };
      if (dest) {
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, result.xml);
        return { ...answer, path: p.file };
      }
      if (p.save) {
        const name = `${(p.name?.trim() || collection?.name || 'load-test').replace(/[^\w.-]+/g, '-').slice(0, 60) || 'load-test'}.jmx`;
        return { ...answer, saved: await saveText(be, name, [{ name: 'JMeter plan', extensions: ['jmx'] }], result.xml, 'application/xml') };
      }
      return { ...answer, xml: result.xml };
    },
  };
}
