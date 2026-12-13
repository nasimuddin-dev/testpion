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
import { createReadStream, statSync } from 'node:fs';
import { basename } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { createGunzip } from 'node:zlib';
import { ApsError } from '../errors.js';
import type { HttpRequestSpec } from '../model/types.js';
import { accessLogParser, accessLogToPlan, type AccessLogPlan, type AccessLogResult } from './access-log.js';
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

/** What reading a log file is held to (the defaults; a test gives smaller ones). */
export interface AccessLogReadLimits {
  /** A longer line is not read (default 64 KiB): no log line is, and a file without line breaks must not fill the memory. */
  maxLineLength?: number;
  /** The most bytes read, unpacked (default 2 GiB): the rest is not read, as with the most entries. */
  maxBytes?: number;
}
const MAX_LINE_LENGTH = 64 * 1024;
const MAX_LOG_BYTES = 2 * 1024 ** 3;

/**
 * The lines of a log file as entries; a .gz file is unpacked as it is read. Never whole in memory: the file is read in
 * pieces, a line is at most `maxLineLength` long, only the time, method and path of an entry are kept, and reading
 * stops at the most entries or bytes (`truncated`). A folder, a file that cannot be read and a damaged .gz file are
 * errors here, not in the stream.
 */
export async function readAccessLogFile(file: string, limits: AccessLogReadLimits = {}): Promise<AccessLogResult> {
  const stat = statSync(file, { throwIfNoEntry: false });
  if (!stat) throw new ApsError('ValidationError', `No such access log: ${file}`);
  if (!stat.isFile()) throw new ApsError('ValidationError', `The access log is a file, not a folder: ${file}`);
  const maxLine = Math.max(1, limits.maxLineLength ?? MAX_LINE_LENGTH);
  const maxBytes = Math.max(1, limits.maxBytes ?? MAX_LOG_BYTES);
  const raw = createReadStream(file);
  const gunzip = /\.gz$/i.test(file) ? createGunzip() : undefined;
  if (gunzip) {
    // (pipe does not hand on an error of the file: the reader below must see it)
    raw.on('error', (e) => gunzip.destroy(e));
    raw.pipe(gunzip);
  }
  const parser = accessLogParser({ slim: true });
  const decoder = new StringDecoder('utf8');
  const tooLong = `longer than ${maxLine} characters`;
  /** The start of a line whose end has not come yet; `over`: it passed the limit, and the rest of it is passed by. */
  let pending = '';
  let over = false;
  const take = (text: string): void => {
    let from = 0;
    for (let at = text.indexOf('\n', from); at >= 0; at = text.indexOf('\n', from)) {
      if (over || pending.length + (at - from) > maxLine) parser.skip(tooLong);
      else parser.push(pending + text.slice(from, at));
      pending = '';
      over = false;
      from = at + 1;
    }
    if (over) return;
    pending += text.slice(from);
    if (pending.length > maxLine) {
      pending = '';
      over = true;
    }
  };
  let bytes = 0;
  let cut = false;
  try {
    for await (const chunk of (gunzip ?? raw) as AsyncIterable<Buffer>) {
      bytes += chunk.length;
      take(decoder.write(chunk));
      if (parser.full) break;
      if (bytes >= maxBytes) {
        cut = true;
        break;
      }
    }
    if (!parser.full && !cut) {
      take(decoder.end());
      if (over) parser.skip(tooLong);
      else if (pending) parser.push(pending);
    }
  } catch (e) {
    throw new ApsError('ValidationError', `Could not read the access log ${file}: ${(e as Error).message}`);
  } finally {
    raw.destroy();
    gunzip?.destroy();
  }
  const result = parser.end();
  return cut ? { ...result, truncated: true } : result;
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
