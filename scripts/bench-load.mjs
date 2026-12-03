#!/usr/bin/env node
/**
 * Load generator benchmark (planning/jmeter-gap-backlog.md, JM-001): how many requests per second the load engine
 * sends from this machine, and what the engine itself costs per request.
 *
 *   npm run build -w @testpion/shared -w @testpion/core
 *   npm run bench:load                              # 1, 100 and 1,000 users, 5 s each
 *   npm run bench:load -- --users 1,50,500 --seconds 10 --json out.json
 *
 * The server is other processes (half the cores, so it is not what is measured) that answer a small JSON body at once.
 * "Raw" is the same server driven by a bare node:http keep-alive loop with the same number of connections: the ceiling
 * of this runtime on this machine. The engine's share of that ceiling is what the engine costs.
 */
import { fork } from 'node:child_process';
import http from 'node:http';
import { cpus } from 'node:os';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SERVER = process.argv.includes('--server');
if (SERVER) {
  // several server processes on one port (half the cores), so the server is not what the benchmark measures
  const cluster = (await import('node:cluster')).default;
  if (cluster.isPrimary) {
    const n = Math.max(1, Math.floor(cpus().length / 2));
    // in a cluster every worker that listens on port 0 gets the same port
    let ready = 0;
    for (let i = 0; i < n; i++) cluster.fork().once('message', (m) => ++ready === n && process.send?.({ port: m.port }));
  } else {
    const body = Buffer.from(JSON.stringify({ ok: true, id: 1, name: 'bench', items: [1, 2, 3] }));
    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': body.length });
      res.end(body);
    });
    srv.keepAliveTimeout = 60_000;
    srv.listen(0, '127.0.0.1', () => process.send?.({ port: srv.address().port }));
  }
} else {
  const opt = (name, def) => {
    const i = process.argv.indexOf(`--${name}`);
    return i > 0 ? process.argv[i + 1] : def;
  };
  const USERS = String(opt('users', '1,100,1000')).split(',').map(Number);
  const SECONDS = Number(opt('seconds', 5));
  const JSON_OUT = opt('json', '');
  const { runLoad } = await import('../packages/core/dist/index.js');
  const WORKERS = opt('workers', '') === 'auto' ? 'auto' : Number(opt('workers', 0)) || undefined;

  const child = fork(fileURLToPath(import.meta.url), ['--server'], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  const port = await new Promise((resolve) => child.once('message', (m) => resolve(m.port)));
  const url = `http://127.0.0.1:${port}/bench`;

  /** The runtime's ceiling: `users` keep-alive connections, each sending again as soon as the answer is read. */
  const raw = (users, seconds) =>
    new Promise((resolve) => {
      const agent = new http.Agent({ keepAlive: true, maxSockets: users });
      const end = performance.now() + seconds * 1000;
      let n = 0;
      let open = users;
      const one = () => {
        if (performance.now() >= end) return --open === 0 && (agent.destroy(), resolve(n / seconds));
        http
          .get(url, { agent }, (res) => {
            res.on('data', () => undefined);
            res.on('end', () => (n++, one()));
          })
          .on('error', one);
      };
      for (let i = 0; i < users; i++) one();
    });

  const cpu = () => {
    const u = process.cpuUsage();
    return (u.user + u.system) / 1000;
  };
  const rows = [];
  for (const users of USERS) {
    const rawRps = await raw(users, Math.min(SECONDS, 3));
    const c0 = cpu();
    const t0 = performance.now();
    const snap = await runLoad({ target: { kind: 'http', request: { method: 'GET', url, headers: [], params: [] } }, virtualUsers: users, durationSec: SECONDS, maxVirtualUsers: 100_000 }, {}, { workers: WORKERS });
    const wall = performance.now() - t0;
    const cpuMs = cpu() - c0;
    rows.push({
      users,
      rps: Math.round(snap.throughput),
      rawRps: Math.round(rawRps),
      share: Math.round((snap.throughput / rawRps) * 100),
      p50: snap.latency.p50,
      p95: snap.latency.p95,
      p99: snap.latency.p99,
      errors: snap.errors,
      cpuPerRequestUs: snap.requests ? Math.round((cpuMs * 1000) / snap.requests) : 0,
      cpuCores: Math.round((cpuMs / wall) * 100) / 100,
      rssMb: Math.round(process.memoryUsage().rss / 1048576),
    });
  }
  child.kill();
  console.log(`Load generator benchmark: ${cpus().length} cores (${cpus()[0].model.trim()}), Node ${process.version}, ${SECONDS} s per row\n`);
  console.log('| Users | Requests/s | Raw node:http | Engine share | p50 ms | p95 ms | p99 ms | Errors | CPU per request | Cores used | Memory |');
  console.log('|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const r of rows) console.log(`| ${r.users} | ${r.rps} | ${r.rawRps} | ${r.share}% | ${r.p50} | ${r.p95} | ${r.p99} | ${r.errors} | ${r.cpuPerRequestUs} µs | ${r.cpuCores} | ${r.rssMb} MB |`);
  if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify({ cores: cpus().length, node: process.version, seconds: SECONDS, rows }, null, 2));
  process.exit(0);
}
