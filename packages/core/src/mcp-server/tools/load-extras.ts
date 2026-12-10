/**
 * What `load_test` does with `plan.accessLog` and `plan.exportJmx` (load-tools.ts calls these): a server log of the
 * workspace read and planned for a replay (load/access-log-replay.ts), and the load test written as a JMeter plan
 * inside the workspace (load/jmx-export-load.ts). Neither sends anything by itself.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { ApsError } from '../../errors.js';
import { accessLogDryRun, accessLogReplay, readAccessLogFile, REPLAY_TAIL_SEC, type AccessLogDryRun, type AccessLogReplay, type AccessLogReplayOptions } from '../../load/access-log-replay.js';
import { loadTestToJmx, type LoadJmxInput } from '../../load/jmx-export-load.js';
import { workspaceDatasetFile } from '../../runner/datasets.js';
import type { WorkspaceStore } from '../../storage/workspace.js';

/** The most seconds and users a load test from an agent has (load-tools.ts). */
export const MCP_LOAD_MAX_SEC = 60;
export const MCP_LOAD_MAX_USERS = 50;

export interface McpReplay {
  replay: AccessLogReplay;
  /** What the answer says about the log. */
  info: { file: string; format: string; read: number; requests: number; durationSec: number; notes: string[] };
}

/**
 * `plan.accessLog`: a log inside the workspace, read and planned. With `dryRun` the description of what would be sent
 * (nothing is). A replay longer than a load test from here may last is refused with the speed that makes it fit.
 */
export async function mcpAccessLog(store: WorkspaceStore, raw: unknown, clash: string[]): Promise<McpReplay | AccessLogDryRun> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new ApsError('ValidationError', 'plan.accessLog is { file, baseUrl, speed?, maxRequests?, methods?, allowWrites?, include?, exclude?, dryRun? }');
  const o = raw as AccessLogReplayOptions & { file?: unknown; dryRun?: unknown };
  if (clash.length) throw new ApsError('ValidationError', `plan.accessLog is the target and the shape of the test (the log says what is sent and when): leave out ${clash.join(', ')}`);
  if (typeof o.file !== 'string' || !o.file.trim()) throw new ApsError('ValidationError', 'plan.accessLog.file: the path of the log inside the workspace (for example logs/access.log)');
  const file = o.file.trim();
  const log = await readAccessLogFile(store.safePath(file));
  const replay = accessLogReplay(log, file, o);
  const plan = replay.plan;
  if (o.dryRun === true) return accessLogDryRun(file, log, plan, String(o.baseUrl));
  const most = MCP_LOAD_MAX_SEC - REPLAY_TAIL_SEC;
  if (plan.config.durationSec > most) {
    const speed = Math.ceil(((Number(o.speed) || 1) * plan.config.durationSec * 10) / most) / 10;
    throw new ApsError('ValidationError', `The log replays over ${plan.config.durationSec} s: a load test from here lasts at most ${MCP_LOAD_MAX_SEC} s`, {
      suggestions: [`Give accessLog.speed ${speed} or more, or fewer requests (maxRequests, include); dryRun: true shows the plan. The CLI and the app replay a log of any length.`],
    });
  }
  const notes = [...plan.notes.slice(1)];
  if (plan.config.virtualUsers * 10 > MCP_LOAD_MAX_USERS) notes.push(`From here at most ${MCP_LOAD_MAX_USERS} requests are in flight at once: one that finds none free is counted as dropped.`);
  return { replay, info: { file, format: log.format, read: log.entries.length, requests: plan.summary.requests, durationSec: plan.config.durationSec, notes } };
}

/** `plan.exportJmx`: the load test as a .jmx file inside the workspace (never over an existing file). Nothing is sent. */
export async function mcpExportJmx(store: WorkspaceStore, file: unknown, input: Omit<LoadJmxInput, 'feedFile'> & { dataset?: string }) {
  if (typeof file !== 'string' || !/\.jmx$/i.test(file.trim())) throw new ApsError('ValidationError', 'plan.exportJmx is the path of a .jmx file inside the workspace (for example load/checkout.jmx)');
  const rel = file.trim();
  const dest = store.safePath(rel);
  if (existsSync(dest)) throw new ApsError('ValidationError', `${rel} exists already`, { suggestions: ['Give another file name: an export never writes over a file.'] });
  const { dataset, ...rest } = input;
  const r = await loadTestToJmx(store, { ...rest, ...(dataset ? { feedFile: basename(workspaceDatasetFile(store, dataset).file) } : {}) });
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, r.xml);
  return { file: rel, summary: r.summary, notes: r.notes, sent: false };
}
