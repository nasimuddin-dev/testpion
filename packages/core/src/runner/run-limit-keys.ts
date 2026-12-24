import { ApsError } from '../errors.js';
import { parseDurationSec } from '../load/profile.js';
import type { RunRequirements } from '../model/run-limit-types.js';

/** "10m", "90s", "500ms", or a number of seconds, as milliseconds; `what` names the setting in the message. */
export function runDurationMs(v: unknown, what: string): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  let ms = NaN;
  try {
    ms = parseDurationSec(String(v)) * 1000;
  } catch {
    /* said below */
  }
  if (!(ms > 0) || ms > 2_147_000_000) throw new ApsError('ConfigurationError', `${what} is a duration such as 90s, 10m or 1h, not "${String(v).slice(0, 40)}"`);
  return Math.round(ms);
}

/** A suite's `requires:`: a list, or `{ targets, wait }`. */
export function parseRequires(v: unknown, where: string): RunRequirements | undefined {
  if (v === undefined || v === null) return undefined;
  const map = typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : { targets: v };
  const list = typeof map.targets === 'string' ? [map.targets] : map.targets;
  if (!Array.isArray(list) || !list.length || list.some((t) => typeof t !== 'string' || !t.trim()) || Object.keys(map).some((k) => k !== 'targets' && k !== 'wait'))
    throw new ApsError('ConfigurationError', `requires: in ${where} is a list of URLs and host:port addresses, or { targets: [...], wait: 60s }`);
  const waitMs = runDurationMs(map.wait, `requires.wait in ${where}`);
  return { targets: list as string[], ...(waitMs ? { waitMs } : {}) };
}
