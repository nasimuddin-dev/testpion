/**
 * What holds for a run as a whole: the longest it may take (`--max-duration`, a suite's `maxDuration:`) and what has to answer before it
 * starts (`--require`, a suite's `requires:`), so a run against a system that is not up says so once instead of failing every test.
 */
import { connect } from 'node:net';
import { dirname, isAbsolute, resolve } from 'node:path';
import { ApsError, normalizeError } from '../errors.js';
import type { RunRequirements } from '../model/run-limit-types.js';
import type { SuiteConfig, TestCase } from '../model/types.js';
import { executeHttp } from '../protocols/http/client.js';
import { parseDurationSec } from '../load/profile.js';
import { assertUrlAllowed } from '../net/policy.js';
import { withNet } from '../net/proxy.js';
import { sleep } from '../util/concurrency.js';
import type { ExecServices } from './execute.js';
import { loadTestsFromFile } from './loader.js';
import type { RunOptions } from './runner.js';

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

const PORTS: Record<string, number> = { postgres: 5432, postgresql: 5432, mysql: 3306, redis: 6379, rediss: 6379, amqp: 5672, amqps: 5671, nats: 4222, mongodb: 27017, kafka: 9092, mqtt: 1883, mqtts: 8883, ws: 80, wss: 443, grpc: 50051 };
const TRY_MS = 5000;

/** Why a target is not up, or undefined when it is. */
async function problemOf(target: string, svc: ExecServices, signal: AbortSignal | undefined): Promise<string | undefined> {
  if (/\{\{/.test(target)) return 'a variable in it has no value';
  try {
    if (/^https?:\/\//i.test(target)) {
      const { response } = await executeHttp({ method: 'GET', url: target, settings: { timeoutMs: TRY_MS } }, { redactor: svc.redactor, signal });
      return response.status >= 500 ? `answers with status ${response.status}` : undefined;
    }
    const m = /^(?:([a-z][a-z0-9+.-]*):\/\/)?(?:[^@/]*@)?(\[[^\]]+\]|[^:/[\]]+)(?::(\d+))?(?:[/?].*)?$/i.exec(target.trim());
    const port = Number(m?.[3] ?? PORTS[m?.[1]?.toLowerCase() ?? '']);
    if (!m || !(port > 0 && port < 65536)) return 'is not a URL or a host:port address';
    await assertUrlAllowed(new URL(`http://${m[2]}:${port}`));
    await new Promise<void>((ok, fail) => {
      const socket = connect({ host: m[2]!.replace(/^\[|\]$/g, ''), port });
      const end = (e?: Error) => {
        socket.destroy();
        signal?.removeEventListener('abort', stop);
        if (e) fail(e);
        else ok();
      };
      const stop = () => end(new ApsError('CancelledError', 'Cancelled'));
      socket.setTimeout(TRY_MS, () => end(new Error(`no answer in ${TRY_MS / 1000} s`)));
      socket.once('connect', () => end());
      socket.once('error', end);
      signal?.addEventListener('abort', stop, { once: true });
      if (signal?.aborted) stop();
    });
    return undefined;
  } catch (e) {
    if (signal?.aborted) throw e;
    return normalizeError(e).message;
  }
}

/** Checks (and with `waitMs` waits) that everything a run needs is up; else an error that names what is not, before any test runs. */
export async function checkRequirements(r: RunRequirements, svc: ExecServices, signal?: AbortSignal): Promise<void> {
  const until = Date.now() + (r.waitMs ?? 0);
  let left = r.targets.map((t) => svc.vars.resolve(t));
  for (;;) {
    const found = await withNet(svc.net, () => Promise.all(left.map(async (t) => [t, await problemOf(t, svc, signal)] as const)));
    const down = found.filter(([, why]) => why);
    if (!down.length) return;
    left = down.map(([t]) => t);
    if (Date.now() >= until) {
      const shown = down.map(([t, why]) => `${svc.redactor.redactUrl(t)}: ${svc.redactor.redactString(why!)}`);
      throw new ApsError('NetworkError', `The run did not start: ${down.length === 1 ? 'something it needs is' : `${down.length} things it needs are`} not up${r.waitMs ? ` after ${Math.round(r.waitMs / 1000)} s` : ''}. ${shown.join('; ')}`, {
        why: 'The run says what must answer before it starts (requires: in the suite, or --require).',
        suggestions: ['Start it, or check the environment the run uses.', ...(r.waitMs ? [] : ['Give it time to come up: requires: { targets: […], wait: 60s }, or --require-wait 60s.'])],
      });
    }
    await sleep(Math.min(1000, Math.max(1, until - Date.now())), signal);
  }
}

/** What a suite says of its run besides its tests: the same wherever it is run (command line, app, monitor, agent). */
export async function suiteRunOptions(suite: SuiteConfig): Promise<Pick<RunOptions, 'setup' | 'teardown' | 'timeoutMs' | 'maxDurationMs' | 'requires'>> {
  const listed = async (files?: string[]) => {
    const out: TestCase[] = [];
    for (const f of files ?? []) for await (const t of loadTestsFromFile(isAbsolute(f) ? f : resolve(dirname(suite.file!), f))) out.push(t);
    return out;
  };
  return {
    ...(suite.setup?.length ? { setup: await listed(suite.setup) } : {}),
    ...(suite.teardown?.length ? { teardown: await listed(suite.teardown) } : {}),
    ...(suite.timeoutMs !== undefined ? { timeoutMs: suite.timeoutMs } : {}),
    ...(suite.maxDurationMs ? { maxDurationMs: suite.maxDurationMs } : {}),
    ...(suite.requires ? { requires: suite.requires } : {}),
  };
}
