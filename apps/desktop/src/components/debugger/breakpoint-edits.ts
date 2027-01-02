import type { HeldBreakpoint } from '../DebuggerRules';

/** Headers written as lines, "Name: value". */
export const parseHeaders = (text: string): Record<string, string> =>
  Object.fromEntries(
    text
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.includes(':'))
      .map((l) => [l.slice(0, l.indexOf(':')).trim().toLowerCase(), l.slice(l.indexOf(':') + 1).trim()]),
  );

interface HeldFields {
  method: string;
  url: string;
  status: string;
  headers: string;
  body: string;
}

/** Whether the body of a held exchange is missing here or only its first part: it is not text, or larger than the capture keeps. */
export function heldBodyIsPart(bp: HeldBreakpoint): boolean {
  const e = bp.exchange;
  return bp.phase === 'request' ? !!e.requestBodyTruncated || (!e.requestBody && !!e.requestBodyBytes) : !!e.responseBodyTruncated || (!e.responseBody && !!e.responseBodyBytes);
}

/**
 * What was changed in the dialog, and nothing else: a body that was not touched goes on byte for byte (an image, or a body of which
 * only the first part is shown, would be replaced by what the dialog has). Undefined when nothing was changed.
 */
export function breakpointEdits(phase: HeldBreakpoint['phase'], before: HeldFields, now: HeldFields): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  if (phase === 'request') {
    if (now.method !== before.method) out.method = now.method;
    if (now.url !== before.url) out.url = now.url;
  } else if (now.status !== before.status) out.status = Number(now.status) || undefined;
  if (now.headers !== before.headers) out.headers = parseHeaders(now.headers);
  if (now.body !== before.body) out.body = now.body;
  return Object.keys(out).length ? out : undefined;
}
