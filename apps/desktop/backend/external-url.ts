/**
 * What the app hands to the operating system to open (the browser, the mail program). An address can come from a file
 * anyone can write: the authorization URL of a collection's OAuth 2.0 settings, a link in a response or a report. The
 * operating system opens far more than web pages (file:, a program's own scheme, a network share), so only web addresses
 * pass, plus the one mail address the Feedback form writes to. Every host checks with this before it opens anything.
 */
import { ApsError, FEEDBACK_EMAIL } from '@testpion/core';

/** True for an http(s) address with a host, and for a mail to the maintainer (the Feedback form). */
export function openableUrl(url: unknown): url is string {
  if (typeof url !== 'string' || url.length > 8192) return false;
  if (url.startsWith(`mailto:${FEEDBACK_EMAIL}?`)) return true;
  if (!/^https?:\/\//i.test(url)) return false;
  try {
    const u = new URL(url);
    return (u.protocol === 'http:' || u.protocol === 'https:') && !!u.hostname;
  } catch {
    return false;
  }
}

/** An opener that refuses everything but those addresses (the refusal is a rejected promise: callers await it). */
export function guardedOpener(open: (url: string) => void | Promise<void>): (url: string) => Promise<void> {
  return async (url: string) => {
    if (!openableUrl(url)) throw new ApsError('ValidationError', 'Only http and https addresses are opened in the browser', { why: `This one is not: ${String(url).slice(0, 80)}` });
    await open(url);
  };
}
