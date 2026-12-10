/**
 * An access log as a load test that is ready to run (planning/jmeter-gap-backlog.md, JM-604): what the CLI
 * (`testpion load --access-log`), the app (the Load view's Access log target) and the MCP tool (`load_test` with
 * `plan.accessLog`) share, so a log is read, planned and described the same way everywhere.
 *
 *  - `readAccessLogFile` reads a file (a .gz too) line by line;
 *  - `accessLogReplay` checks the options, makes the plan (load/access-log.ts) and the request its rows fill in;
 *  - `replayOverrides` is what the replay sets on the test, with a short tail so the last arrival is started;
 *  - `accessLogDryRun` is the description of a replay that sends nothing.
 */
import { createReadStream, existsSync } from 'node:fs';
import { basename } from 'node:path';
import { createInterface } from 'node:readline';
import { createGunzip } from 'node:zlib';
import { ApsError } from '../errors.js';
import type { HttpRequestSpec } from '../model/types.js';
import { accessLogToPlan, parseAccessLogLines, type AccessLogPlan, type AccessLogResult } from './access-log.js';
import { FEED_MAX_ROWS } from './feed.js';
import type { LoadFeed, LoadTestConfig } from './load.js';
import { formatStages } from './profile.js';

/** What a replay is asked for (the same names in the app, the MCP tool and, as flags, the CLI). */
export interface AccessLogReplayOptions {
  /** Where the requests are sent: http://localhost:8080, or one {{variable}} that holds it. */
  baseUrl: string;
  /** 2 replays twice as fast, 0.5 at half the speed (default 1). */
  speed?: number;
  /** The most requests replayed, the first ones in time (default and most: 10,000, the rows of a data feed). */
  maxRequests?: number;
  /** The methods replayed (default GET and HEAD); any other needs `allowWrites`. */
  methods?: string[];
  allowWrites?: boolean;
  /** Only these paths ("/api/**"), and the ones left out. */
  include?: string[];
  exclude?: string[];
  /** Replay images, styles, scripts and fonts too. */
  keepStatic?: boolean;
}

export interface AccessLogReplay {
  plan: AccessLogPlan;
  /** The request the feed's rows fill in: `{{method}} <base>{{path}}`. */
  request: HttpRequestSpec;
  /** What the results and the history call the test. */
  label: string;
}

/** A replay that sends nothing: what was read and what would be sent. */
export interface AccessLogDryRun {
  file: string;
  format: AccessLogResult['format'];
  lines: number;
  /** Requests read from the log (before methods and paths are left out). */
  read: number;
  skipped: AccessLogResult['skipped'];
  skippedCount: number;
  truncated?: true;
  baseUrl: string;
  durationSec: number;
  /** The requests started a second, as stages ("1s:2!, 1s:1!"). */
  stages: string;
  summary: AccessLogPlan['summary'];
  notes: string[];
  sent: false;
}

/** The lines of a log file as entries; a .gz file is unpacked as it is read (never whole in memory). */
export async function readAccessLogFile(file: string): Promise<AccessLogResult> {
  if (!existsSync(file)) throw new ApsError('ValidationError', `No such access log: ${file}`);
  const raw = createReadStream(file);
  const input = /\.gz$/i.test(file) ? raw.pipe(createGunzip()) : raw;
  try {
    return await parseAccessLogLines(createInterface({ input, crlfDelay: Infinity }));
  } catch (e) {
    throw new ApsError('ValidationError', `Could not read the access log ${file}: ${(e as Error).message}`);
  } finally {
    raw.destroy();
  }
}

const texts = (v: unknown): string[] =>
  (Array.isArray(v) ? v : typeof v === 'string' ? [v] : [])
    .flatMap((x) => String(x).split(','))
    .map((x) => x.trim())
    .filter(Boolean);

/**
 * A read log as a replay: the options checked, the plan made. `file` is the name the messages and the label use.
 * GET and HEAD only unless `allowWrites`; no bodies, cookies or credentials are ever replayed (a log has none, and
 * query values that look like one are left out).
 */
export function accessLogReplay(log: AccessLogResult, file: string, o: AccessLogReplayOptions): AccessLogReplay {
  if (typeof o.baseUrl !== 'string' || !o.baseUrl.trim())
    throw new ApsError('ValidationError', 'An access log replay needs a base URL: where the requests of the log are sent', { suggestions: ['Give baseUrl, for example http://localhost:8080.'] });
  const number = (v: unknown, what: string): number | undefined => {
    if (v === undefined || v === null || v === '') return undefined;
    const n = Number(v);
    if (!(n > 0)) throw new ApsError('ValidationError', `${what} is a number above 0, not ${String(v)}`);
    return n;
  };
  const speed = number(o.speed, 'speed');
  const maxRequests = number(o.maxRequests, 'maxRequests');
  if (!log.entries.length)
    throw new ApsError(
      'ValidationError',
      `${file} has no line of an access log${log.skipped[0] ? ` (line ${log.skipped[0].line}: ${log.skipped[0].reason})` : ''}. Read are Apache and nginx common and combined logs, JSON lines, AWS load balancer logs and W3C logs with a #Fields: line`,
    );
  const methods = texts(o.methods);
  // (a pattern is taken whole: a path may hold a comma)
  const patterns = (v: unknown): string[] => (Array.isArray(v) ? v : typeof v === 'string' ? [v] : []).map((x) => String(x).trim()).filter(Boolean);
  const include = patterns(o.include);
  const exclude = patterns(o.exclude);
  const plan = accessLogToPlan(log.entries, {
    baseUrl: o.baseUrl,
    ...(speed ? { speed } : {}),
    ...(maxRequests ? { maxRequests: Math.min(FEED_MAX_ROWS, Math.floor(maxRequests)) } : {}),
    ...(methods.length ? { methods } : {}),
    allowWrites: !!o.allowWrites,
    ...(include.length ? { include } : {}),
    ...(exclude.length ? { exclude } : {}),
    dropStatic: !o.keepStatic,
  });
  if (maxRequests && maxRequests > FEED_MAX_ROWS) plan.notes.push(`A data feed has at most ${FEED_MAX_ROWS} rows: maxRequests above that is ${FEED_MAX_ROWS}.`);
  const base = o.baseUrl.trim().replace(/\/+$/, '');
  return { plan, request: { method: '{{method}}', url: `${base}{{path}}` }, label: `access log ${basename(file)} → ${base}` };
}

export const REPLAY_TAIL_SEC = 2;

/** What the replay sets on the test, whatever its users and duration say. */
export function replayOverrides(plan: AccessLogPlan): Pick<LoadTestConfig, 'model' | 'stages' | 'virtualUsers' | 'durationSec' | 'maxIterations' | 'rampUpSec' | 'rampDownSec'> {
  const c = plan.config;
  // A short tail at the last rate: an arrival that falls on the very end of the last stage is still started. It adds
  // no requests: the test ends with the last row (maxIterations, and the feed stops at its end).
  const stages = c.stages ?? [];
  const tail = { durationSec: REPLAY_TAIL_SEC, target: Math.max(1, stages[stages.length - 1]?.target ?? 1), mode: 'step' as const };
  return { model: 'arrivals', stages: [...stages, tail], virtualUsers: c.virtualUsers, durationSec: c.durationSec + REPLAY_TAIL_SEC, maxIterations: c.maxIterations, rampUpSec: 0, rampDownSec: 0 };
}

/** The data feed of a replay: a row per request, in order, each once. */
export function replayFeed(plan: AccessLogPlan): { rows: Array<Record<string, unknown>>; choices: Pick<LoadFeed, 'per' | 'order' | 'atEnd'> } {
  const f = plan.config.feed ?? {};
  return { rows: plan.rows as unknown as Array<Record<string, unknown>>, choices: { per: f.per ?? 'iteration', order: f.order ?? 'sequential', atEnd: f.atEnd ?? 'stop' } };
}

/** What a replay would do, for a dry run: nothing is sent. */
export function accessLogDryRun(file: string, log: AccessLogResult, plan: AccessLogPlan, baseUrl: string): AccessLogDryRun {
  return {
    file,
    format: log.format,
    lines: log.lines,
    read: log.entries.length,
    skipped: log.skipped,
    skippedCount: log.skippedCount,
    ...(log.truncated ? { truncated: true as const } : {}),
    baseUrl,
    durationSec: plan.config.durationSec,
    stages: formatStages(plan.config.stages ?? []),
    summary: plan.summary,
    notes: plan.notes,
    sent: false,
  };
}
