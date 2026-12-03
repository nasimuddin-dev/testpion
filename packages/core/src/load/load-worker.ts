/**
 * One load generator in a worker thread (load/parallel.ts starts several and adds up what they count). It takes the
 * main thread's network settings (policy, proxy, trusted certificates), says it is ready, then runs its part of the
 * test (`shard`) and posts its counts each second and at the end.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { normalizeError } from '../errors.js';
import { setNetworkPolicy } from '../net/policy.js';
import { setProxySettings, setTlsTrust, type ProxySettings, type TlsTrust } from '../net/proxy.js';
import { runLoadTest, type LoadTestConfig } from './load.js';

const port = parentPort;
if (port) {
  const { net } = workerData as { net?: { policy?: Parameters<typeof setNetworkPolicy>[0]; proxy?: ProxySettings; trust?: TlsTrust } };
  if (net?.policy) setNetworkPolicy(net.policy);
  if (net?.proxy) setProxySettings(net.proxy);
  if (net?.trust) setTlsTrust(net.trust);
  const ctrl = new AbortController();
  port.on('message', (m: { type: 'run'; cfg: LoadTestConfig; shard: { index: number; count: number } } | { type: 'stop' }) => {
    if (m.type === 'stop') return ctrl.abort();
    runLoadTest(m.cfg, { signal: ctrl.signal, shard: m.shard, onRaw: (raw, done) => port.postMessage({ type: 'raw', raw, done }) }).catch((e) => port.postMessage({ type: 'error', error: normalizeError(e) }));
  });
  port.postMessage({ type: 'ready' });
}
