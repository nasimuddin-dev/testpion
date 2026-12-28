import type { DebuggerExchange } from './proxy-types.js';
import { certificateError } from '@testpion/shared';

/** Why the HTTPS of a program could not be read. */
export type UnreadableReason = /** none of its HTTPS was read: it does not trust the TestPion root */ 'untrusted' | /** other hosts were read, these never: it accepts one certificate of its own there */ 'pinned';

export interface UnreadableProgram {
  /** The program, or undefined when the owner of the connection was not found. */
  program?: string;
  reason: UnreadableReason;
  /** The hosts whose connections it refused, the most refused first. */
  hosts: Array<{ host: string; refused: number; last: string }>;
  refused: number;
  /** Requests of the same program inside HTTPS that were read. */
  read: number;
  /** What to do, in order. */
  advice: string[];
}

/** Programs with a certificate list of their own: the setting that adds the root. */
const OWN_STORE: Array<[RegExp, string]> = [
  [/^(firefox|librewolf|waterfox|thunderbird|zen)/i, 'Import the root in its own settings (Certificates ▸ Authorities), or set security.enterprise_roots.enabled to true in about:config.'],
  [/^(node|bun|electron|npm|pnpm|yarn)/i, 'Start it with NODE_EXTRA_CA_CERTS set to the root certificate file.'],
  [/^(python|pip|uv|poetry|conda)/i, 'Start it with REQUESTS_CA_BUNDLE and SSL_CERT_FILE set to the root certificate file.'],
  [/^(java|javaw|gradle|mvn|kotlin|idea|studio|eclipse)/i, 'Add the root to the Java trust store: keytool -importcert -cacerts -alias testpion -file <root file>.'],
  [/^(curl|wget)/i, 'Give it the root with --cacert (curl) or --ca-certificate (wget).'],
  [/^git/i, 'Set http.sslCAInfo to the root certificate file for this session: git -c http.sslCAInfo=<root file> …'],
  [/^(ruby|php|perl|deno)/i, 'Start it with SSL_CERT_FILE (Deno: DENO_CERT) set to the root certificate file.'],
];

const hostOf = (e: DebuggerExchange) => e.host.replace(/:\d+$/, '');

/** Whether an exchange is a tunnel whose program refused the certificate of the Debugger. */
export const isRefusedTunnel = (e: DebuggerExchange): boolean => e.kind === 'tunnel' && certificateError(e);

/**
 * The programs whose HTTPS could not be read, with the likely reason and what to do: one line per program instead of a
 * failed row per connection. A host that was read later (the root was trusted meanwhile) is not listed.
 * `kept` says which hosts stay encrypted on purpose: they are left out.
 */
export function unreadablePrograms(exchanges: Iterable<DebuggerExchange>, o: { kept?(host: string): boolean } = {}): UnreadableProgram[] {
  const programs = new Map<string, { program?: string; read: number; hosts: Map<string, { refused: number; last: string }> }>();
  for (const e of exchanges) {
    const refused = isRefusedTunnel(e);
    const read = !refused && e.kind !== 'tunnel' && /^(https|wss):/i.test(e.url);
    if (!refused && !read) continue;
    const key = (e.application ?? '').toLowerCase();
    let p = programs.get(key);
    if (!p) programs.set(key, (p = { program: e.application, read: 0, hosts: new Map() }));
    const host = hostOf(e);
    if (read) {
      // refused before anything was read: the root was not trusted yet, which says nothing about these hosts
      if (!p.read++) p.hosts.clear();
      p.hosts.delete(host); // it works now
    } else {
      const h = p.hosts.get(host);
      p.hosts.set(host, { refused: (h?.refused ?? 0) + 1, last: e.startedAt });
    }
  }
  // a program that hangs up at once is often gone before its name was looked up: such a refusal belongs to the one
  // program that is known to refuse the same host
  const unknown = programs.get('');
  if (unknown)
    for (const [host, h] of [...unknown.hosts]) {
      const same = [...programs.values()].filter((p) => p !== unknown && p.hosts.has(host));
      if (same.length !== 1) continue;
      const known = same[0]!.hosts.get(host)!;
      known.refused += h.refused;
      if (h.last > known.last) known.last = h.last;
      unknown.hosts.delete(host);
    }
  const out: UnreadableProgram[] = [];
  for (const p of programs.values()) {
    const hosts = [...p.hosts].filter(([host]) => !o.kept?.(host)).map(([host, h]) => ({ host, ...h }));
    if (!hosts.length) continue;
    hosts.sort((a, b) => b.refused - a.refused || a.host.localeCompare(b.host));
    const reason: UnreadableReason = p.read ? 'pinned' : 'untrusted';
    const own = OWN_STORE.find(([re]) => re.test(p.program ?? ''))?.[1];
    const advice =
      reason === 'pinned'
        ? ['It accepts only its own certificate for these hosts, so they cannot be read: keep them encrypted and the program works while you capture.']
        : [
            own ?? 'Trust the root certificate on this computer, then start the program again: it reads the list of trusted certificates when it starts.',
            ...(own ? ['Or start it from Capture ▸ A terminal, which sets the certificate for the programs you run there.'] : []),
            'If it still refuses, it has a list of its own: keep its hosts encrypted, so that it works while you capture.',
          ];
    out.push({ ...(p.program ? { program: p.program } : {}), reason, hosts, refused: hosts.reduce((n, h) => n + h.refused, 0), read: p.read, advice });
  }
  return out.sort((a, b) => b.refused - a.refused || Number(!a.program) - Number(!b.program) || (a.program ?? '').localeCompare(b.program ?? ''));
}
