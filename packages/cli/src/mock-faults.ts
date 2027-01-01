/** The faults of an HTTP mock on the command line (`mock`, `mock graphql`): their options, and what is said at the end. */
import type { Command } from 'commander';
import { ApsError, parseMockFaults, type MockFaults } from '@testpion/core';
import { CliError, cyan, dim, EARLY_RETRY, EXIT, GAVE_UP, green, red, yellow } from './shared.js';

export interface FaultFlags {
  fail?: string;
  failStatus?: string;
  failFirst?: string;
  retryAfter?: string;
  drop?: string;
  jitter?: string;
  rateLimit?: string;
}

export const addFaultOptions = (c: Command, graphql = false): Command =>
  c
    .option('--fail <percent>', 'answer this share of the requests with an error (0 to 100): what the client does when the API has a bad day')
    .option('--fail-status <code>', `the status of those answers (default: 503${graphql ? '; 200: `errors` in a normal answer, as most GraphQL servers send them' : ''})`)
    .option('--fail-first <times>', 'answer each request with the error this many times before it works: does the client try again often enough?')
    .option('--retry-after <seconds>', 'the error answers say to come back after so many seconds (Retry-After): does the client wait?')
    .option('--drop <percent>', 'close the connection without an answer for this share of the requests')
    .option('--jitter <ms>', 'delay every response by a random time up to this many ms')
    .option('--rate-limit <n/time>', 'allow so many requests in a time, such as 60/min, 5/10s or 100 total (a quota), for all or "per client", "per path", "per header <name>"; answer the rest 429 with Retry-After and RateLimit headers');

/** What a mock cannot start with is a configuration error (exit 2), not a crash. */
export const mockStartError = (e: unknown): unknown => (e instanceof ApsError && (e.kind === 'ConfigurationError' || e.kind === 'ValidationError') ? new CliError(e.message, EXIT.CONFIG_ERROR) : e);

export const faultsOf = (o: FaultFlags, graphql = false): MockFaults | undefined =>
  parseMockFaults({ errorRate: o.fail, errorStatus: o.failStatus, dropRate: o.drop, jitterMs: o.jitter, rateLimit: o.rateLimit, failFirst: o.failFirst, retryAfter: o.retryAfter }, graphql);

/** One line for a request that was answered. */
export function logMockRequest(e: { method: string; path: string; status: number; example?: string; forwarded?: boolean; early?: boolean }, unmatched = 'no matching example'): void {
  const status = e.example === 'fault' ? yellow(e.status ? String(e.status) : 'dropped') : e.status < 400 ? green(String(e.status)) : e.example ? yellow(String(e.status)) : red(String(e.status));
  console.log(`${dim(new Date().toLocaleTimeString())} ${e.method} ${e.path} ${status} ${e.early ? red(EARLY_RETRY) : e.example ? dim(e.example) : e.forwarded ? cyan('forwarded') : red(unmatched)}`);
}

/** What the clients of a mock did wrong, when it stops. */
export function logMockRetries(m: { earlyRetries?: number; gaveUp?: number }): void {
  if (m.earlyRetries) console.log(yellow(`${m.earlyRetries} request${m.earlyRetries === 1 ? '' : 's'} ${EARLY_RETRY}`));
  if (m.gaveUp) console.log(yellow(`${m.gaveUp} request${m.gaveUp === 1 ? '' : 's'} ${GAVE_UP}`));
}
