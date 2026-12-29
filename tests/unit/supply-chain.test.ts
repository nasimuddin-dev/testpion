import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8');
const atLeast = (version: string, floor: string) => {
  const a = version.split('.').map(Number);
  const b = floor.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return true;
};

// the 2026-10-22 security review, supply chain
describe('supply chain', () => {
  const workflows = readdirSync(join(process.cwd(), '.github', 'workflows')).filter((f) => f.endsWith('.yml'));

  it('every action is pinned by commit, not by a tag that can move', () => {
    const loose: string[] = [];
    for (const f of workflows) for (const m of read(`.github/workflows/${f}`).matchAll(/^\s*(?:-\s+)?uses:\s*(\S+)/gm)) if (!/@[0-9a-f]{40}$/.test(m[1]!)) loose.push(`${f}: ${m[1]}`);
    expect(loose).toEqual([]);
  });

  it('the CI workflow reads only, audits the production dependencies, and the release job alone writes', () => {
    const ci = read('.github/workflows/ci.yml');
    expect(ci).toMatch(/^permissions:\s*\n\s+contents: read/m);
    expect(ci).toContain('node scripts/audit-gate.mjs');
    const release = read('.github/workflows/release.yml');
    expect(release).toMatch(/^permissions:\s*\n\s+contents: read/m);
    expect(release).toMatch(/publish:[\s\S]*?permissions:\s*\n\s+contents: write\s*\n\s+id-token: write/);
    // the checksums are signed by the workflow, and the signature is released with them
    expect(release).toContain('cosign sign-blob');
    expect(release).toContain('SHA256SUMS.txt.sigstore.json');
  });

  it('the audit gate lists each exception with a reason and a date to look again', () => {
    const allow = JSON.parse(read('scripts/audit-allow.json')) as { advisories: Array<{ id: string; reason: string; until: string }> };
    for (const a of allow.advisories) {
      expect(a.id).toMatch(/^GHSA-[a-z0-9-]+$/);
      expect(a.reason.length).toBeGreaterThan(40);
      expect(a.until).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  it('the dependencies named by advisories are at or above the fixed versions', () => {
    // Handlebars (GHSA-8r5x-fm3f-whwj, GHSA-p8wg-vrv2-v86f): the app embeds it and renders in the sandbox; the package stays current anyway
    expect(atLeast(JSON.parse(read('node_modules/handlebars/package.json')).version, '4.7.10')).toBe(true);
    // the MCP SDK's HTTP client re-sent headers across origins before 1.32.0 (GHSA-6prh-2h8m-c8cw). The engine ships the v2 SDK
    // (client and server, one version of both); the 1.x SDK is a development dependency (the tests' clients and fixtures), kept at a fixed version too
    expect(atLeast(JSON.parse(read('node_modules/@modelcontextprotocol/sdk/package.json')).version, '1.32.0')).toBe(true);
    const core = JSON.parse(read('packages/core/package.json')).dependencies as Record<string, string>;
    expect(core['@modelcontextprotocol/sdk']).toBeUndefined();
    expect(core['@modelcontextprotocol/client']).toMatch(/^\^2\.\d+\.\d+$/);
    expect(core['@modelcontextprotocol/server']).toBe(core['@modelcontextprotocol/client']);
    expect(JSON.parse(read('node_modules/@modelcontextprotocol/server/package.json')).version).toBe(JSON.parse(read('node_modules/@modelcontextprotocol/client/package.json')).version);
  });

  // the 2026-10-27 security review: npm audit --omit=dev was red (4 high, 4 moderate); these are the fixed versions, installed and declared
  it('the production dependencies the 2026-10-27 audit named are at or above their fixed versions', () => {
    const installed = (name: string) => JSON.parse(read(`node_modules/${name}/package.json`)).version as string;
    const floors: Record<string, string> = {
      undici: '8.12.2', // GHSA-2m5v-pch6-74hx dropped TLS options in Agent({ connect }): the shape of net/proxy.ts; GHSA-4w7w-5xrc-9h26 redirect cache poisoning
      zod: '4.6.6', // GHSA-mrhx-c7xc-m3w5: the MCP SDK validates agent input with it
      'body-parser': '2.4.0',
      hono: '4.13.10',
      qs: '6.17.0',
      'ip-address': '10.7.4',
      'fast-uri': '3.1.9',
      'node-forge': '1.5.0', // GHSA-9qhm-wq3j-j774 (host name check) and GHSA-q5xr-2c22-5qfr (base64 padding), 2026-12-29; GHSA-86w9-cpqp-85rv before them
    };
    for (const [name, floor] of Object.entries(floors)) expect(atLeast(installed(name), floor), `${name} ${installed(name)} < ${floor}`).toBe(true);
    const core = JSON.parse(read('packages/core/package.json')).dependencies as Record<string, string>;
    expect(core.undici).toMatch(/^\^8\.(1[2-9]|[2-9]\d)\./);
    expect(core['node-forge']).toMatch(/^\^1\.([5-9]|\d\d)\./);
    // the lockfile pins the same: a fresh `npm ci` gets the fixed versions
    const lock = JSON.parse(read('package-lock.json')).packages as Record<string, { version: string }>;
    for (const [name, floor] of Object.entries(floors)) expect(atLeast(lock[`node_modules/${name}`]!.version, floor), `lock ${name}`).toBe(true);
  });

  it('no advisory is waved through the audit gate any more (node-forge 1.4.2 fixed the last one)', () => {
    expect(JSON.parse(read('scripts/audit-allow.json')).advisories).toEqual([]);
  });

  it('node-pty is the one beta native module: pinned to an exact version, outside the asar', () => {
    const v = JSON.parse(read('apps/desktop/package.json')).devDependencies['@lydell/node-pty'] as string;
    expect(v).toMatch(/^\d+\.\d+\.\d+(-[a-z]+\.\d+)?$/); // exact: no ^ or ~
    expect(read('apps/desktop/electron-builder.yml')).toContain('node-pty-${platform}-${arch}');
  });

  it('the page security policy has no development origins and no data: or blob: frames in the build', () => {
    const vite = read('apps/desktop/vite.config.ts');
    expect(vite).toContain("connect-src 'self';");
    expect(vite).toContain("frame-src 'self' tpviz:");
  });
});
