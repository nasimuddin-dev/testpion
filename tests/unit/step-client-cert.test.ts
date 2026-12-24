import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import * as tls from 'node:tls';
import { fakeServices } from '../helpers.js';
import { Tracer } from '../../packages/core/src/index.js';
import { samplerOf } from '../../packages/core/src/runner/samplers.js';
import { readStepTls, stepTls } from '../../packages/core/src/samplers/step-tls.js';

/*
 * clientCert of the protocol steps: a server that lets nobody in without a certificate of its CA (tests/fixtures/tls).
 * Every protocol reads and hands over its TLS options in one place (samplers/step-tls.ts); three of them are driven here.
 */
const pem = (f: string) => readFileSync(join('tests/fixtures/tls', f), 'utf8');
const root = mkdtempSync(join(tmpdir(), 'tp-step-cert-'));
let server: tls.Server;
let port = 0;
/** Who came in: the subject of each client's certificate. */
let clients: string[] = [];

beforeAll(async () => {
  cpSync('tests/fixtures/tls', join(root, 'certs'), { recursive: true });
  server = tls.createServer({ key: pem('server.key'), cert: pem('server.crt'), ca: pem('ca.crt'), requestCert: true, rejectUnauthorized: true }, (s) => {
    clients.push(String(s.getPeerCertificate().subject?.CN));
    s.on('error', () => undefined);
    // enough of Redis for a PING, and a line for the tcp step
    s.on('data', (d) => s.write(d.toString().includes('PING') ? '+PONG\r\n' : 'hello\n'));
  });
  server.on('tlsClientError', () => undefined);
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  await new Promise((ok) => server.close(ok));
  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => void (clients = []));

const CERT = { certPath: 'certs/client.crt', keyPath: '{{dir}}/client.key', caPath: 'certs/ca.crt' };
async function run(type: string, raw: Record<string, unknown>) {
  const svc = Object.assign(fakeServices({ timeoutMs: 3000, vars: { dir: 'certs' } }), { workspaceRoot: root });
  const sampler = samplerOf(type)!;
  const test = { name: 'step', type, timeoutMs: 3000, ...sampler.read(raw, 'in t.yaml') };
  const r = await sampler.run(test as never, svc.vars, svc, new Tracer('t').start('step', 'internal'), new AbortController().signal);
  return r.ctx.body as Record<string, unknown>;
}

describe('clientCert of a protocol step', () => {
  it('shows the certificate and trusts the authority named (files relative to the workspace, with variables)', async () => {
    expect(await run('redis', { url: `rediss://127.0.0.1:${port}`, command: 'PING', clientCert: CERT })).toMatchObject({ reply: 'PONG' });
    expect(await run('tcp', { address: `tls://127.0.0.1:${port}`, send: 'x', read: { until: '\n' }, clientCert: CERT })).toMatchObject({ text: 'hello\n' });
    expect(clients).toHaveLength(2);
    expect(new Set(clients).size).toBe(1);
  });

  it('without it the server lets nobody in; without its authority the server is not trusted', async () => {
    await expect(run('redis', { url: `rediss://127.0.0.1:${port}`, command: 'PING', clientCert: { caPath: 'certs/ca.crt' } })).rejects.toThrow();
    await expect(run('redis', { url: `rediss://127.0.0.1:${port}`, command: 'PING', clientCert: { certPath: CERT.certPath, keyPath: CERT.keyPath } })).rejects.toThrow(/certificate/i);
    expect(clients).toEqual([]);
  });

  it('a file that is not there is said before anything connects', async () => {
    await expect(run('redis', { url: `rediss://127.0.0.1:${port}`, command: 'PING', clientCert: { certPath: 'no.crt', keyPath: 'no.key' } })).rejects.toThrow(
      'clientCert.certPath of "step" cannot be read: no.crt is not there',
    );
  });

  it('is read by every protocol step that uses TLS, and checked', () => {
    const steps: Record<string, Record<string, unknown>> = {
      tcp: { address: 'tls://h:1', send: 'x' },
      redis: { url: 'rediss://h', command: 'PING' },
      nats: { url: 'tls://h', publish: { subject: 'a' } },
      amqp: { url: 'amqps://h', publish: { routingKey: 'q', body: 'x' } },
      stomp: { url: 'stomps://h', send: { destination: '/queue/a', body: 'x' } },
      kafka: { brokers: 'kafkas://h:1', produce: { topic: 't', value: 'x' } },
      ftp: { url: 'ftps://h', list: '/' },
      ldap: { url: 'ldaps://h', search: { base: 'dc=x' } },
      mail: { url: 'imaps://h', search: {} },
    };
    for (const [type, raw] of Object.entries(steps)) {
      expect(samplerOf(type)!.read({ ...raw, clientCert: CERT, insecure: true }, 'x'), type).toMatchObject({ clientCert: CERT, insecure: true });
      expect(() => samplerOf(type)!.read({ ...raw, clientCert: { certPath: 'a' } }, 'in t.yaml'), type).toThrow(/both certPath and keyPath.*in t.yaml/);
    }
    expect(() => readStepTls({ clientCert: { cert: 'a' } }, 'x')).toThrow(/not cert x/);
    expect(() => readStepTls({ clientCert: {} }, 'x')).toThrow(/needs certPath/);
    expect(readStepTls({}, 'x')).toEqual({});
  });

  it('masks the passphrase', () => {
    const svc = Object.assign(fakeServices({}), { workspaceRoot: root });
    expect(stepTls({ name: 's', clientCert: { caPath: 'certs/ca.crt', passphrase: 'open-sesame-1' } }, (t) => t, svc)).toMatchObject({ passphrase: 'open-sesame-1', rejectUnauthorized: true });
    expect(svc.redactor.redactString('it was open-sesame-1')).not.toContain('open-sesame-1');
  });
});
