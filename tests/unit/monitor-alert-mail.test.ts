import { afterAll, describe, expect, it } from 'vitest';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { createServer as httpServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { runCli, runCliSync, tempDir } from '../helpers.js';
import { WorkspaceStore } from '../../packages/core/src/storage/workspace.js';
import { MonitorScheduler, saveMonitor, listMonitorDefinitions, type Monitor, type MonitorResult } from '../../packages/core/src/runner/monitors.js';
import { alertMailProblem, alertMessage, notifyMonitorMail, sendMonitorAlerts, tidyAlertMail } from '../../packages/core/src/runner/monitor-alerts.js';
import { setNetworkPolicy } from '../../packages/core/src/net/policy.js';
import { createTestPionMcpServer, MemorySecretStore, WorkspaceManager } from '../../packages/core/src/index.js';

/* A monitor's alert by mail: what is sent, what is refused before anything is sent, and that no error holds the password. */

const tmp = tempDir('tp-alert-mail-');
const SMOKE = 'tests:\n  - { id: a, name: A, url: "http://127.0.0.1:9/a" }\n';
const servers: Array<{ close(cb: () => void): unknown }> = [];
afterAll(async () => void (await Promise.all(servers.map((s) => new Promise<void>((ok) => s.close(() => ok()))))));
afterAll(() => tmp.cleanup());

interface Got {
  lines: string[];
  message: string;
}
/** A small SMTP server: takes the sign-in `password` (any when not given) and refuses the addresses in `refuse`. */
async function smtp(o: { password?: string; refuse?: string[] } = {}): Promise<{ port: number; got: Got }> {
  const got: Got = { lines: [], message: '' };
  const server: Server = createServer((s) => {
    let buf = '';
    let data = false;
    s.on('error', () => undefined);
    s.write('220 fake ESMTP\r\n');
    s.on('data', (d) => {
      buf += d.toString('utf8');
      for (let i = buf.indexOf('\r\n'); i >= 0; i = buf.indexOf('\r\n')) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (data) {
          if (line === '.') {
            data = false;
            s.write('250 queued\r\n');
          } else got.message += `${line}\n`;
          continue;
        }
        got.lines.push(line);
        if (line.startsWith('EHLO')) s.write('250-fake\r\n250 AUTH PLAIN\r\n');
        else if (line.startsWith('AUTH PLAIN ')) {
          const given = Buffer.from(line.slice(11), 'base64').toString('utf8').split('\0');
          s.write(o.password === undefined || given[2] === o.password ? '235 ok\r\n' : `535 no: ${line} for ${given[2]}\r\n`);
        } else if (o.refuse?.some((a) => line === `RCPT TO:<${a}>`)) s.write('550 no such user\r\n');
        else if (line === 'DATA') (data = true), s.write('354 go on\r\n');
        else if (line === 'QUIT') s.end('221 bye\r\n');
        else s.write('250 ok\r\n');
      }
    });
  });
  servers.push(server);
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  return { port: (server.address() as AddressInfo).port, got };
}

const failed: MonitorResult = { monitorId: 'm', runId: 'run-7', startedAt: '2026-12-30T10:00:00.000Z', durationMs: 5, status: 'failed', total: 5, passed: 3, failed: 2, errors: 0, p50Ms: 12.4, p95Ms: 80, trigger: 'schedule' };
const passed: MonitorResult = { ...failed, runId: 'run-8', status: 'passed', passed: 5, failed: 0 };
const PASSWORD = 'p@ss/w%41rd#1';
const resolve = (values: Record<string, string>) => (t: string) => t.replace(/\{\{(\w+)\}\}/g, (all, k: string) => values[k] ?? all);
const decodedBody = (message: string) => {
  const [head, ...rest] = message.split('\n\n');
  const body = rest.join('\n\n');
  return /base64/i.test(head!) ? Buffer.from(body, 'base64').toString('utf8') : body.replace(/=\n/g, '').replace(/=([0-9A-F]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
};

describe('the message', () => {
  it('says what happened in the subject and the facts of the run in the text', () => {
    const m = alertMessage({ id: 'm', name: 'Checkout', environment: 'Staging', owners: ['@shop'] }, { ...failed, reason: 'p95 80 ms > 50 ms' });
    expect(m.subject).toBe('Monitor "Checkout" failed: 2 of 5 requests');
    expect(m.text).toContain('Why: p95 80 ms > 50 ms\nEnvironment: Staging\nRequests: 5: 3 passed, 2 failed, 0 could not run\nResponse time: median 12 ms, p95 80 ms\nStarted: 2026-12-30T10:00:00.000Z\nRun: run-7\nOwners: @shop');
    expect(alertMessage({ id: 'm', name: 'Checkout' }, passed).subject).toBe('Monitor "Checkout" passes again (5 of 5 requests)');
  });
  it('a line break in a name or an error adds no header', () => {
    const m = alertMessage({ id: 'm', name: 'A\r\nBcc: eve@example.com' }, { ...failed, status: 'error', error: `boom\r\nX: y${'z'.repeat(400)}` });
    expect(m.subject).not.toMatch(/[\r\n]/);
    expect(m.subject.length).toBeLessThanOrEqual(200);
  });
});

describe('sending', () => {
  it('signs in with a password that has the characters of an address in it, and goes to every address', async () => {
    const { port, got } = await smtp({ password: PASSWORD });
    const r = await notifyMonitorMail({ server: `smtp://robot@example.com:{{pw}}@127.0.0.1:${port}`, to: 'Team <team@example.com>, {{lead}}' }, { id: 'm', name: 'Checkout' }, failed, { resolve: resolve({ pw: PASSWORD, lead: 'ada@example.com' }) });
    expect(r).toEqual({ ok: true });
    expect(got.lines).toContain('MAIL FROM:<robot@example.com>');
    expect(got.lines.filter((l) => l.startsWith('RCPT'))).toEqual(['RCPT TO:<team@example.com>', 'RCPT TO:<ada@example.com>']);
    expect(got.message).toMatch(/^Auto-Submitted: auto-generated$/m);
    expect(got.message).toMatch(/^Subject: Monitor "Checkout" failed: 2 of 5 requests$/m);
    expect(decodedBody(got.message)).toContain('Run: run-7');
  });
  it('no error holds the password, also when the server repeats it', async () => {
    const { port } = await smtp({ password: 'other' });
    const r = await notifyMonitorMail({ server: `smtp://robot:{{pw}}@127.0.0.1:${port}`, to: 'a@example.com' }, { id: 'm', name: 'M' }, failed, { resolve: resolve({ pw: PASSWORD }) });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/refused the user and password/);
    expect(r.error).not.toContain(PASSWORD);
    expect(r.error).not.toContain(Buffer.from(`\0robot\0${PASSWORD}`).toString('base64'));
  });
  it('an address the server refuses is named and the others get the mail', async () => {
    const { port, got } = await smtp({ refuse: ['gone@example.com'] });
    const r = await notifyMonitorMail({ server: `smtp://127.0.0.1:${port}`, to: 'gone@example.com, a@example.com', from: 'tp@example.com' }, { id: 'm', name: 'M' }, passed);
    expect(r).toEqual({ ok: true, rejected: ['gone@example.com (550 no such user)'] });
    expect(got.message).toContain('passes again');
  });
  it('a variable without a value is said before anything connects', async () => {
    const { port, got } = await smtp();
    const r = await notifyMonitorMail({ server: `smtp://robot:{{pw}}@127.0.0.1:${port}`, to: 'a@example.com' }, { id: 'm', name: 'M', environment: 'Staging' }, failed, { resolve: (t) => t });
    expect(r).toEqual({ ok: false, error: '{{pw}} has no value in Staging' });
    expect(got.lines).toEqual([]);
  });
  it('a server does not send to its internal network', async () => {
    const { port, got } = await smtp();
    setNetworkPolicy({ blockPrivateNetworks: true });
    try {
      const r = await notifyMonitorMail({ server: `smtp://127.0.0.1:${port}`, to: 'a@example.com' }, { id: 'm', name: 'M' }, failed);
      expect(r.ok).toBe(false);
      expect(r.error).toMatch(/network policy/);
      expect(got.lines).toEqual([]);
    } finally {
      setNetworkPolicy({ blockPrivateNetworks: false });
    }
  });
});

describe('the settings', () => {
  it.each([
    [{ server: 'smtps://u:{{pw}}@h.example.com', to: '' }, /address it goes to/],
    [{ server: '', to: 'a@example.com' }, /needs the mail server/],
    [{ server: 'imap://h.example.com', to: 'a@example.com' }, /smtps:\/\//],
    [{ server: 'smtps://u:typed@h.example.com', to: 'a@example.com' }, /as a \{\{variable\}\}/],
    [{ server: 'smtps://h.example.com', to: 'nobody' }, /not a mail address/],
    [{ server: 'smtps://h.example.com', to: 'a@example.com', cc: 'b' }, /not cc/],
    [{ server: 'smtps://h.example.com', to: ['a@example.com'] }, /"to" of the mail alert is text/],
    ['smtps://h', /\{ server, to, from \}/],
  ])('%j is refused', (mail, why) => expect(alertMailProblem(mail)).toMatch(why));
  it('variables are fine anywhere', () => {
    expect(alertMailProblem({ server: '{{mailServer}}', to: '{{team}}, a@example.com', from: '{{from}}' })).toBeUndefined();
    expect(tidyAlertMail({ server: ' ', to: '', from: '' })).toBeUndefined();
    expect(tidyAlertMail({ server: ' s ', to: ' t ', from: ' ' })).toEqual({ server: 's', to: 't' });
  });
  it('are saved with the monitor, and a typed password is not', () => {
    const root = join(tmp.dir, 'ws');
    const store = WorkspaceStore.create(root, 'Mail');
    store.writeTestFile('smoke.yaml', SMOKE);
    const base = { id: 'mon-1', name: 'M', testFile: 'smoke.yaml', everyMinutes: 5, enabled: true } as Monitor;
    saveMonitor(store, { ...base, alertMail: { server: ' smtps://u:{{pw}}@h.example.com ', to: 'a@example.com', from: '' } });
    expect(listMonitorDefinitions(store)[0]!.alertMail).toEqual({ server: 'smtps://u:{{pw}}@h.example.com', to: 'a@example.com' });
    expect(() => saveMonitor(store, { ...base, alertMail: { server: 'smtps://u:hunter2@h.example.com', to: 'a@example.com' } })).toThrow(/variable/);
    expect(readFileSync(join(root, 'library', 'monitors.json'), 'utf8')).not.toContain('hunter2');
    store.close();
  });
});

describe('both ways at once', () => {
  it('a webhook that fails does not hold up the mail, and the schedule tells both', async () => {
    const { port, got } = await smtp();
    const hook = httpServer((_q, r) => void r.writeHead(500).end());
    servers.push(hook);
    await new Promise<void>((ok) => hook.listen(0, '127.0.0.1', ok));
    const m = { id: 'm', name: 'M', everyMinutes: 1, enabled: true, webhook: `http://127.0.0.1:${(hook.address() as AddressInfo).port}/`, alertMail: { server: `smtp://127.0.0.1:${port}`, to: 'a@example.com' } } as Monitor;
    expect(await sendMonitorAlerts(m, failed)).toEqual([
      { channel: 'webhook', ok: false, status: 500 },
      { channel: 'mail', ok: true },
    ]);
    // a variable of the webhook that cannot be read is that alert's failure, not the end of both
    const sent = await sendMonitorAlerts(m, failed, { resolve: (t) => { if (t.startsWith('http')) throw new Error('no such variable'); return t; } });
    expect(sent.map((s) => s.ok)).toEqual([false, true]);

    got.lines.length = 0;
    const told: string[] = [];
    const onlyMail = { ...m, webhook: undefined };
    const s = new MonitorScheduler({ list: () => [onlyMail], last: () => undefined, run: async () => failed, onAlert: (_m, r) => told.push(`${r.channel} ${r.ok}`) });
    expect(await s.tick()).toBe(1);
    expect(told).toEqual(['mail true']);
    expect(got.lines).toContain('RCPT TO:<a@example.com>');
  });
});

describe('command line and AI agents', () => {
  it('monitor add takes the mail settings, changes a part of them, keeps and removes them; test-alert sends one', async () => {
    const root = join(tmp.dir, 'cli');
    const store = WorkspaceStore.create(root, 'Cli');
    store.writeTestFile('smoke.yaml', SMOKE);
    store.saveEnvironment({ id: 'dev', name: 'Dev', variables: [{ key: 'pw', value: PASSWORD, enabled: true }] } as never);
    store.close();
    const opts = { home: join(tmp.dir, 'home'), cwd: tmp.dir, env: { CI: '1' } };
    const cli = (...args: string[]) => {
      const r = runCliSync(['monitor', ...args, '-w', root, '--json', '--non-interactive'], opts);
      return { status: r.status, text: r.out + r.err, data: r.out.trim().startsWith('{') ? (JSON.parse(r.out).data as { alertMail?: unknown }) : undefined };
    };
    const add = (...args: string[]) => cli('add', 'Shop', '--test-file', 'smoke.yaml', '--every', '15m', '-e', 'Dev', ...args);
    const { port, got } = await smtp({ password: PASSWORD });
    expect(add('--mail-to', 'a@example.com').text).toMatch(/needs the mail server/);
    const server = `smtp://robot:{{pw}}@127.0.0.1:${port}`;
    const added = add('--mail-to', 'a@example.com', '--mail-server', server);
    expect(added.status, added.text).toBe(0);
    expect(add('--mail-to', 'b@example.com').data!.alertMail).toEqual({ server, to: 'b@example.com' });
    expect(add().data!.alertMail).toEqual({ server, to: 'b@example.com' });

    // (not the synchronous one: the mail server of this test answers in this process)
    const sent = await runCli(['monitor', 'test-alert', 'Shop', '-w', root, '--json', '--non-interactive'], opts);
    expect(sent.status, sent.out + sent.err).toBe(0);
    expect(JSON.parse(sent.out).data).toEqual({ monitor: 'Shop', alerts: [{ channel: 'mail', ok: true }] });
    expect(got.lines).toContain('RCPT TO:<b@example.com>');
    expect(got.message).toContain('(test alert)');

    expect(add('--no-mail').data!.alertMail).toBeUndefined();
    const nowhere = cli('test-alert', 'Shop');
    expect(nowhere.status).toBe(2);
    expect(nowhere.text).toMatch(/alerts nowhere/);
  }, 60_000);

  it('save_monitor sets, keeps and removes it', async () => {
    const store = WorkspaceStore.create(join(tmp.dir, 'mcp'), 'Mcp');
    store.writeTestFile('smoke.yaml', SMOKE);
    const srv = createTestPionMcpServer({ store, secrets: new MemorySecretStore(), settings: new WorkspaceManager(join(tmp.dir, 'home2')).loadSettings() });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '1' });
    await srv.connect(a);
    await client.connect(b);
    const save = async (more: Record<string, unknown>) => {
      const r = (await client.callTool({ name: 'save_monitor', arguments: { name: 'M', testFile: 'smoke.yaml', every: '5m', ...more } })) as { isError?: boolean; content: Array<{ text: string }> };
      return { isError: !!r.isError, text: r.content[0]!.text, saved: listMonitorDefinitions(store)[0]?.alertMail };
    };
    try {
      const mail = { server: 'smtps://u:{{pw}}@h.example.com', to: 'a@example.com' };
      expect((await save({ alertMail: { ...mail, server: 'smtps://u:typed@h.example.com' } })).isError).toBe(true);
      expect((await save({ alertMail: mail })).saved).toEqual(mail);
      expect((await save({})).saved).toEqual(mail);
      expect((await save({ alertMail: null })).saved).toBeUndefined();
    } finally {
      await client.close();
      store.close();
    }
  });
});
