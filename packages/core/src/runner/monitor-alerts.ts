/**
 * What a monitor sends when it starts failing or recovers: a post to its webhook (Slack, Teams, Discord, any URL) and a
 * message by mail, one or both. When to send is `monitorAlert` (monitors.ts). Nothing here throws: an alert that cannot
 * be sent must not break the schedule, so what happened comes back for the log.
 */
import type { Monitor, MonitorResult } from './monitors.js';
import { ApsError } from '../errors.js';
import { isLocalHost } from '../net/local-host.js';
import { assertUrlAllowed } from '../net/policy.js';
import { netFetch, tlsTrustOptions } from '../net/proxy.js';
import { envelopeAddress, splitAddresses } from '../samplers/mail-message.js';
import { smtpSend } from '../samplers/mail-smtp.js';
import { MailConn, mailHostUrl, parseMailUrl, shownMailAddress } from '../samplers/mail.js';

/** Who is told by mail, and through which server. Every text may hold {{variables}} of the monitor's environment. */
export interface MonitorAlertMail {
  /** `smtps://user:{{mailPassword}}@smtp.example.com`, or `smtp://` (TLS as soon as the server offers it). The password is a {{variable}}: this is saved in the workspace. */
  server: string;
  /** One address, or several with commas between them. */
  to: string;
  /** The sender (default: the user of the server when that is an address, else the first of `to`). */
  from?: string;
}

export interface MonitorAlertSent {
  channel: 'webhook' | 'mail';
  ok: boolean;
  /** The HTTP status of the webhook. */
  status?: number;
  error?: string;
  /** Addresses the mail server refused while it took the others. */
  rejected?: string[];
}

type Told = Pick<Monitor, 'id' | 'name'> & { owners?: string[]; environment?: string };
const MAIL_TIMEOUT_MS = 20_000;
/** Discord refuses a message whose `content` is longer. */
const DISCORD_MAX = 2000;
const templated = (s: string) => /\{\{[^}]+\}\}/.test(s);
const oneLine = (s: string) => s.replace(/[\r\n]+/g, ' ').trim();

/** Whether a monitor tells anybody at all. */
export const monitorAlerts = (m: Pick<Monitor, 'webhook' | 'alertMail'>): boolean => !!m.webhook?.trim() || !!m.alertMail;

/** The metric means, the sample and the regressions of a RAG monitor run, as lines under the alert's text. */
function ragLines(r: MonitorResult): string {
  if (!r.rag) return '';
  const x = r.rag;
  const lines = [x.sample ? `Sample: ${x.sample}` : '', x.means.length ? `Metrics: ${x.means.join('; ')}` : '', x.regressions?.length ? `Regressions: ${x.regressions.join('; ')}` : '', x.budget ?? '', x.judgeCostUsd ? `Judging cost: $${x.judgeCostUsd.toFixed(4)}` : ''].filter(Boolean);
  return lines.length ? `\n${lines.join('\n')}` : '';
}

/** A reason may quote what the API answered: in a chat it must not call people (`@everyone`, Slack's `<!channel>`). */
const noMentions = (s: string) => s.replace(/@(?=everyone|here|channel)/gi, '@\u200b').replace(/<(?=[!@#])/g, '‹');

/** The first failed requests and why, a line each, under the alert's text. */
function failureLines(r: MonitorResult): string {
  if (r.status === 'passed' || !r.failures?.length) return '';
  const more = r.failed + r.errors - r.failures.length;
  return `\n${r.failures.map((f) => `- ${f.name}: ${f.why}`).join('\n')}${more > 0 ? `\n- and ${more} more` : ''}`;
}

/** What happened in one line, without the coloured dot and without the owners. */
function headline(monitor: Told, result: MonitorResult): string {
  if (result.status === 'passed') return `Monitor "${monitor.name}" passes again (${result.passed} of ${result.total} requests)`;
  const what =
    result.status === 'error'
      ? `could not run: ${result.error ?? 'error'}`
      : result.reason && !(result.failed + result.errors)
        ? result.reason.startsWith('p95')
          ? 'is too slow'
          : 'needs attention'
        : `failed: ${result.failed + result.errors} of ${result.total} requests`;
  return `Monitor "${monitor.name}" ${what}`;
}

/**
 * Tell the monitor's webhook that it started failing or recovered. Never throws (a failing webhook must
 * not break the schedule); returns what happened for logs.
 */
export async function notifyMonitorWebhook(url: string, monitor: Told, result: MonitorResult, opts: { signal?: AbortSignal } = {}): Promise<{ ok: boolean; status?: number; error?: string }> {
  const bad = result.status !== 'passed';
  // several teams: the owners of what the monitor runs (CODEOWNERS) come first, so a shared channel pages the right people
  const who = monitor.owners?.length ? `${monitor.owners.join(' ')} ` : '';
  const text = `${who}${bad ? '🔴' : '🟢'} ${headline(monitor, result)}${bad && result.reason ? ` (${result.reason})` : ''}${noMentions(failureLines(result))}${ragLines(result)}`;
  try {
    if (!/^https?:\/\//i.test(url)) throw new Error('the webhook must be an http(s) URL');
    await assertUrlAllowed(url); // a server must not let a webhook reach its internal network (169.254.169.254 …)
    const res = await netFetch(url, {
      method: 'POST',
      redirect: 'error', // a redirect would leave the address that was checked
      headers: { 'content-type': 'application/json' },
      // Slack and Teams show `text`, Discord shows `content`; the rest is for any other receiver
      body: JSON.stringify({ text, content: text.length > DISCORD_MAX ? `${text.slice(0, DISCORD_MAX - 1)}…` : text, rag: result.rag, reason: result.reason, failures: result.failures, p95Ms: result.p95Ms, monitor: { id: monitor.id, name: monitor.name }, status: result.status, total: result.total, passed: result.passed, failed: result.failed, errors: result.errors, p50Ms: result.p50Ms, startedAt: result.startedAt, runId: result.runId, error: result.error }),
      signal: opts.signal ?? AbortSignal.timeout(15_000),
    });
    return { ok: res.ok, status: res.status };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

/** What is wrong with the mail settings as written, or undefined. */
export function alertMailProblem(mail: unknown): string | undefined {
  if (typeof mail !== 'object' || mail === null || Array.isArray(mail)) return 'The mail alert is { server, to, from }';
  const m = mail as Record<string, unknown>;
  const unknown = Object.keys(m).filter((k) => !['server', 'to', 'from'].includes(k));
  if (unknown.length) return `The mail alert has server, to and from, not ${unknown.join(', ')}`;
  for (const k of ['server', 'to', 'from']) if (m[k] !== undefined && typeof m[k] !== 'string') return `"${k}" of the mail alert is text`;
  const server = String(m.server ?? '').trim();
  const to = String(m.to ?? '').trim();
  const from = String(m.from ?? '').trim();
  if (!to) return 'The mail alert needs the address it goes to';
  if (!server) return 'The mail alert needs the mail server: smtps://user:{{mailPassword}}@smtp.example.com';
  // (an address that is one {{variable}} is read when it is used)
  if (!/^\{\{[^}]+\}\}$/.test(server)) {
    const at = parseMailUrl(server);
    if (!at || at.protocol !== 'smtp') return 'The mail server is written smtps://user:{{mailPassword}}@smtp.example.com (or smtp://)';
    // monitors are saved in the workspace and shared through git: a typed password would go with them
    if (at.password && !templated(at.password)) return 'Write the password of the mail server as a {{variable}} and keep its value in a secret variable: monitors are saved in the workspace';
  }
  const addresses = [...splitAddresses(to).map((a) => [a, 'The alert goes to'] as const), ...(from ? [[from, 'The sender'] as const] : [])];
  if (!addresses.length) return 'The mail alert needs the address it goes to';
  for (const [a, what] of addresses) {
    if (templated(a)) continue;
    try {
      envelopeAddress(a, what);
    } catch (e) {
      return (e as Error).message;
    }
  }
  return undefined;
}

/** The mail settings as they are saved: trimmed, without an empty sender; undefined when nothing was filled in. */
export function tidyAlertMail(mail: MonitorAlertMail | undefined | null): MonitorAlertMail | undefined {
  if (!mail || typeof mail !== 'object') return undefined;
  const text = (v: unknown) => (typeof v === 'string' ? v.trim() : v);
  const out = { ...mail, server: text(mail.server), to: text(mail.to), from: text(mail.from) } as MonitorAlertMail;
  if (!out.from) delete out.from;
  return out.server || out.to || out.from ? out : undefined;
}

/** The message: what happened as the subject, and the facts of the run as plain text. */
export function alertMessage(monitor: Told, result: MonitorResult): { subject: string; text: string } {
  const bad = result.status !== 'passed';
  const subject = oneLine(headline(monitor, result));
  const facts: Array<[string, string | undefined]> = [
    ['Why', bad ? result.reason : undefined],
    ['Error', result.error],
    ['Environment', monitor.environment],
    ['Requests', `${result.total}: ${result.passed} passed, ${result.failed} failed, ${result.errors} could not run`],
    ['Response time', result.p50Ms === undefined ? undefined : `median ${Math.round(result.p50Ms)} ms${result.p95Ms === undefined ? '' : `, p95 ${Math.round(result.p95Ms)} ms`}`],
    ['Started', result.startedAt],
    ['Run', result.runId],
    ['Owners', monitor.owners?.length ? monitor.owners.join(', ') : undefined],
  ];
  const lines = facts.filter(([, v]) => v).map(([k, v]) => `${k}: ${oneLine(v!)}`);
  return { subject: subject.length > 200 ? `${subject.slice(0, 199)}…` : subject, text: `${headline(monitor, result)}\n\n${lines.join('\n')}${result.status !== 'passed' && result.failures?.length ? `\n\nWhat failed:${failureLines(result)}` : ''}${ragLines(result)}\n\nSent by TestPion.\n` };
}

/** Send the alert by mail. Never throws; an error never holds the password, also when the server repeats it. */
export async function notifyMonitorMail(mail: MonitorAlertMail, monitor: Told, result: MonitorResult, opts: { resolve?: (text: string) => string; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<{ ok: boolean; error?: string; rejected?: string[] }> {
  let clean = (s: string) => s;
  let conn: MailConn | undefined;
  try {
    const value = (text: string) => {
      const v = opts.resolve ? opts.resolve(text) : text;
      const missing = /\{\{\s*([^}]+?)\s*\}\}/.exec(v);
      if (missing) throw new ApsError('ConfigurationError', `{{${missing[1]}}} has no value${monitor.environment ? ` in ${monitor.environment}` : ''}`);
      return v;
    };
    const problem = alertMailProblem(mail);
    if (problem) throw new ApsError('ConfigurationError', problem);
    // the parts of the address are filled in one by one: a password with @, / or % in it is not a part of the address
    const written = /^\{\{[^}]+\}\}$/.test(mail.server.trim()) ? value(mail.server) : mail.server;
    const parts = parseMailUrl(written);
    if (!parts || parts.protocol !== 'smtp') throw new ApsError('ConfigurationError', 'The mail server is written smtps://user:{{mailPassword}}@smtp.example.com (or smtp://)');
    const user = parts.user === undefined ? undefined : value(parts.user);
    const password = parts.password === undefined ? undefined : value(parts.password);
    const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
    const secrets = password ? [b64(`\0${user ?? ''}\0${password}`), b64(password), password] : [];
    clean = (s) => secrets.reduce((text, secret) => text.split(secret).join('***'), s);
    const at = parseMailUrl(`${parts.scheme}://${parts.host.includes(':') ? `[${parts.host}]` : value(parts.host)}:${parts.port}`);
    if (!at) throw new ApsError('ConfigurationError', 'The host of the mail server is not a host name');

    const to = splitAddresses(value(mail.to));
    const from = mail.from?.trim() ? value(mail.from) : user?.includes('@') ? user : to[0]!;
    const message = alertMessage(monitor, result);
    const send = smtpSend({ message: { from, to, ...message, headers: { 'Auto-Submitted': 'auto-generated' } }, user, password, requireTls: false, clearPassword: isLocalHost(at.host) });
    await assertUrlAllowed(mailHostUrl(at)); // like the webhook: a server does not reach its internal network
    conn = await MailConn.open({ name: shownMailAddress(at), host: at.host, port: at.port, tls: at.tls, tlsWith: tlsTrustOptions(), timeoutMs: opts.timeoutMs ?? MAIL_TIMEOUT_MS, signal: opts.signal ?? new AbortController().signal });
    const { body } = await send(conn);
    return { ok: true, ...(body.rejected.length ? { rejected: body.rejected.map((r) => clean(`${r.address} (${r.code} ${r.message})`)) } : {}) };
  } catch (e) {
    return { ok: false, error: clean((e as Error).message) };
  } finally {
    conn?.close();
  }
}

/** Send a monitor's alert everywhere it goes, at the same time. One that fails does not hold up the other. */
export async function sendMonitorAlerts(m: Monitor, result: MonitorResult, o: { resolve?: (text: string) => string; owners?: string[]; signal?: AbortSignal } = {}): Promise<MonitorAlertSent[]> {
  const told: Told = { id: m.id, name: m.name, environment: m.environment, owners: o.owners };
  const jobs: Array<Promise<MonitorAlertSent>> = [];
  if (m.webhook?.trim()) {
    const webhook = m.webhook;
    jobs.push(
      (async () => {
        try {
          return { channel: 'webhook' as const, ...(await notifyMonitorWebhook(o.resolve ? o.resolve(webhook) : webhook, told, result, { signal: o.signal })) };
        } catch (e) {
          return { channel: 'webhook' as const, ok: false, error: (e as Error).message };
        }
      })(),
    );
  }
  if (m.alertMail) jobs.push(notifyMonitorMail(m.alertMail, told, result, { resolve: o.resolve, signal: o.signal }).then((r) => ({ channel: 'mail' as const, ...r })));
  return Promise.all(jobs);
}

/** What an alert did, for a log line: "webhook sent", "mail failed: …". */
export const alertSentText = (s: MonitorAlertSent): string =>
  s.ok ? `${s.channel} sent${s.rejected?.length ? `, but not to ${s.rejected.join('; ')}` : ''}` : `${s.channel} failed: ${s.error ?? `HTTP ${s.status}`}`;

/** The result a test alert tells about. */
export const sampleAlertResult = (): MonitorResult => ({ monitorId: 'test', runId: 'test', startedAt: new Date().toISOString(), durationMs: 0, status: 'failed', total: 1, passed: 0, failed: 1, errors: 0, trigger: 'manual' });
