/**
 * The TLS options of the protocol steps (tcp, redis, nats, amqp, stomp, kafka, ftp, ldap, mail), the same in each:
 *
 *   insecure: true                                              # no certificate check (development only)
 *   clientCert: { certPath: certs/me.crt, keyPath: certs/me.key, caPath: certs/ca.crt, passphrase: "{{KEY_PASSPHRASE}}" }
 *
 * clientCert has the keys an HTTP request's has. A relative path is in the workspace. `caPath` alone is a certificate
 * authority for this step only: it is trusted instead of the public ones and those of Settings.
 */
import { readFileSync } from 'node:fs';
import { isAbsolute, resolve as resolvePath } from 'node:path';
import type { ConnectionOptions } from 'node:tls';
import { ApsError } from '../errors.js';
import { assertHostPath } from '../net/policy.js';
import { tlsTrustOptions } from '../net/proxy.js';
import type { ExecServices } from '../runner/execute.js';

export interface StepCert {
  certPath?: string;
  keyPath?: string;
  caPath?: string;
  passphrase?: string;
}
export interface StepTlsKeys {
  /** Do not check the server's certificate (development only). */
  insecure?: boolean;
  /** The certificate this step shows the server (mutual TLS), and the authority it trusts. */
  clientCert?: StepCert;
}

const KEYS = ['certPath', 'keyPath', 'caPath', 'passphrase'] as const;

/** `insecure:` and `clientCert:` of a step as written, checked. */
export function readStepTls(raw: Record<string, unknown>, where: string): StepTlsKeys {
  const out: StepTlsKeys = raw.insecure === true ? { insecure: true } : {};
  const c = raw.clientCert;
  if (c === undefined || c === null) return out;
  if (typeof c !== 'object' || Array.isArray(c)) throw new ApsError('ConfigurationError', `clientCert: is { certPath, keyPath, caPath, passphrase } ${where}`);
  const o = c as Record<string, unknown>;
  const unknown = Object.keys(o).filter((k) => !(KEYS as readonly string[]).includes(k));
  if (unknown.length) throw new ApsError('ConfigurationError', `clientCert: has ${KEYS.join(', ')}, not ${unknown.join(', ')} ${where}`);
  const cert: StepCert = {};
  for (const k of KEYS) if (o[k] !== undefined && o[k] !== null && String(o[k])) cert[k] = String(o[k]);
  if (!!cert.certPath !== !!cert.keyPath) throw new ApsError('ConfigurationError', `clientCert: needs both certPath and keyPath (or caPath alone) ${where}`);
  if (!cert.certPath && !cert.caPath) throw new ApsError('ConfigurationError', `clientCert: needs certPath and keyPath, or caPath ${where}`);
  return { ...out, clientCert: cert };
}

/** What node:tls is given for this step: the files are read now, so one that is missing is said before anything connects. */
export function stepTls(test: StepTlsKeys & { name: string }, resolve: (text: string) => string, svc: Pick<ExecServices, 'redactor' | 'workspaceRoot'>): ConnectionOptions {
  const base: ConnectionOptions = { ...tlsTrustOptions(), rejectUnauthorized: !test.insecure };
  const c = test.clientCert;
  if (!c) return base;
  const file = (written: string, what: string): Buffer => {
    const path = resolve(written).trim();
    const full = isAbsolute(path) ? path : resolvePath(svc.workspaceRoot ?? process.cwd(), path);
    assertHostPath(full, what);
    try {
      return readFileSync(full);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      throw new ApsError('ConfigurationError', `${what} of "${test.name}" cannot be read: ${path || '(empty)'}${code === 'ENOENT' ? ' is not there' : ` (${code ?? 'error'})`}`, {
        suggestions: ['A relative path is in the workspace; keep keys out of git and name them with a {{variable}}.'],
      });
    }
  };
  const passphrase = c.passphrase !== undefined ? resolve(c.passphrase) : undefined;
  if (passphrase) svc.redactor.addSecret(passphrase);
  return {
    ...base,
    ...(c.caPath ? { ca: file(c.caPath, 'clientCert.caPath') } : {}),
    ...(c.certPath && c.keyPath ? { cert: file(c.certPath, 'clientCert.certPath'), key: file(c.keyPath, 'clientCert.keyPath') } : {}),
    ...(passphrase ? { passphrase } : {}),
  };
}
