import { AsyncLocalStorage } from 'node:async_hooks';
import { ApsError } from '../errors.js';
import { buildUrl, executeHttp } from '../protocols/http/client.js';
import { afterRedirect } from '../protocols/http/fast-send.js';
import type { HttpRequestSpec } from '../model/types.js';

/** Whether a run may follow a redirect to this host (a load test that may only reach local hosts says no to the others). */
export type RedirectHostGuard = (hostname: string) => boolean;

const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const ambient = new AsyncLocalStorage<RedirectHostGuard>();

/**
 * Runs `fn` with a guard for every HTTP request the runner sends inside it (steps, page resources, tp.sendRequest), whatever
 * services the steps were given: how a load test guards a scenario that was built before the test's settings were known.
 */
export function withRedirectGuard<T>(guard: RedirectHostGuard | undefined, fn: () => T): T {
  return guard ? ambient.run(guard, fn) : fn();
}

/** The guard of the services, else the one of `withRedirectGuard` around this call. */
export function redirectGuardOf(svc?: { redirectHostAllowed?: RedirectHostGuard }): RedirectHostGuard | undefined {
  return svc?.redirectHostAllowed ?? ambient.getStore();
}

/**
 * executeHttp for a run with a redirect guard: a redirect is followed here, hop by hop, and one that leads to a host the guard
 * refuses fails the request instead of sending to a system nobody named. Without a guard: executeHttp as it is.
 */
export async function executeHttpGuarded(request: HttpRequestSpec, o: Parameters<typeof executeHttp>[1], allowed: RedirectHostGuard | undefined): ReturnType<typeof executeHttp> {
  if (!allowed) return executeHttp(request, o);
  let current = request;
  const redirects: NonNullable<Awaited<ReturnType<typeof executeHttp>>['response']['redirects']> = [];
  for (let hop = 0; ; hop++) {
    const at = buildUrl(current.url, current.params, current.pathVariables);
    if (hop > 0 && !allowed(at.hostname))
      throw new ApsError('ConfigurationError', `The answer redirects to the remote host "${at.hostname}", which this run may not reach`, {
        suggestions: ['Allow remote hosts for this run (--allow-remote in the CLI) when you are authorised to load-test it, or test the address the redirect leads to on purpose.'],
      });
    const x = await executeHttp({ ...current, settings: { ...current.settings, followRedirects: false } }, o);
    const location = REDIRECT_STATUS.has(x.response.status) ? x.response.headers.find(([k]) => k.toLowerCase() === 'location')?.[1] : undefined;
    if (!location || request.settings?.followRedirects === false || hop >= (request.settings?.maxRedirects ?? 20)) {
      if (redirects.length) Object.assign(x.response, { redirected: true, redirects });
      return x;
    }
    const next = new URL(location, at).toString();
    redirects.push({ status: x.response.status, method: current.method, url: x.response.url, location: o?.redactor?.redactString(next) ?? next, durationMs: x.response.durationMs });
    current = afterRedirect(current, x.response.status, next, at.origin);
  }
}
