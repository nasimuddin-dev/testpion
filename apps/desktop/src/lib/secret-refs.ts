import { call, on } from '../api';
import { confirmAction, useApp, attempt } from '../store';
import { LABEL } from './vocabulary';

interface Blocked {
  ref: string;
  label: string;
  commandLine: string;
}
interface PrefetchResult {
  fetched: string[];
  blocked: Blocked[];
  failed: Array<{ ref: string; error: string }>;
}

/** Allow an environment's secret manager references on this computer, after showing the exact commands, and read them. */
export async function allowSecretRefs(environment: string, refs: Blocked[]): Promise<boolean> {
  const tools = [...new Set(refs.map((r) => r.label))].join(', ');
  const ok = await confirmAction({
    title: `Read secrets from ${tools}?`,
    message: `${environment} keeps ${refs.length === 1 ? 'a secret' : `${refs.length} secrets`} in ${tools}. Reading ${refs.length === 1 ? 'it runs this command' : 'them runs these commands'} on this computer, signed in as you:`,
    detail: refs.map((r) => r.commandLine).join('\n'),
    confirmLabel: LABEL.allowHere,
  });
  if (!ok) return false;
  await attempt(async () => {
    const r = await call<PrefetchResult>('secrets.allow', { environment, refs: refs.map((x) => x.ref) });
    if (r.failed.length) useApp.getState().toast(`Could not read the secret from ${tools}: ${r.failed[0]!.error}${r.failed.length > 1 ? ` (+${r.failed.length - 1} more)` : ''}`, 'error', undefined, { description: 'Check that you are signed in to it in a terminal, and that the reference in the variable is right.' });
    else useApp.getState().toast(`Read ${r.fetched.length === 1 ? 'the secret' : `${r.fetched.length} secrets`} from ${tools}: send again to use ${r.fetched.length === 1 ? 'it' : 'them'}`, 'success');
  });
  return true;
}

/**
 * An environment whose variables point at a secret manager (op://, vault://, aws-sm:// …) that this workspace may not
 * read on this computer yet: say so once, with a way to allow it (the backend reads allowed ones before each request).
 */
export function watchSecretRefs(): () => void {
  const offScripts = watchScriptBlocks();
  const offRefs = on<{ environment: string; refs: Blocked[] }>('secrets.blocked', ({ environment, refs }) => {
    const tools = [...new Set(refs.map((r) => r.label))].join(', ');
    useApp
      .getState()
      .toast(`${environment} reads ${refs.length === 1 ? 'a secret' : `${refs.length} secrets`} from ${tools}, not yet allowed on this computer`, 'warning', {
        label: 'Allow…',
        onClick: () => void allowSecretRefs(environment, refs),
      });
  });
  return () => {
    offScripts();
    offRefs();
  };
}

/** A script of the workspace was refused something it needs (a host to send to, a secret to read): say so, with a way to allow it. */
type RefusedThing = { kind: 'host'; host: string } | { kind: 'secrets'; keys: string[] } | { kind: 'command'; command: string; args: string[]; cwd?: string; env?: Record<string, string> };
/** A command step's program as one line a person can judge. */
const programLine = (b: { command: string; args: string[] }) => [b.command, ...b.args].map((a) => (/[\s"']/.test(a) ? JSON.stringify(a) : a)).join(' ');

async function allowScript(b: RefusedThing): Promise<void> {
  if (b.kind === 'command') {
    const env = Object.entries(b.env ?? {});
    const ok = await confirmAction({
      title: 'Let this workspace run a program?',
      message: `A command step wants to run on this computer:\n\n${programLine(b)}${b.cwd ? `\n\nin the folder ${b.cwd}` : ''}${env.length ? `\n\nwith ${env.map(([k, v]) => `${k}=${v}`).join(', ')}` : ''}\n\nA program can do anything you can do on this computer. Allow it only if you know where this workspace comes from. Exactly this program, with these arguments${b.cwd || env.length ? ', folder and variables' : ''}, is allowed.`,
      confirmLabel: LABEL.allowHere,
    });
    if (!ok) return;
    return void (await attempt(async () => {
      await call('scripts.allow', { command: { command: b.command, args: b.args, ...(b.cwd ? { cwd: b.cwd } : {}), ...(b.env ? { env: b.env } : {}) } });
      useApp.getState().toast('Allowed: run again', 'success');
    }));
  }
  const ok =
    b.kind === 'host'
      ? await confirmAction({
          title: `Let scripts send requests to ${b.host}?`,
          message: `A script in this workspace tried to send a request to ${b.host}. Scripts can send any variable they can read, including secrets, to the host they choose. Allow it only if you know where this workspace comes from.`,
          confirmLabel: 'Allow this host',
        })
      : await confirmAction({
          title: 'Let scripts read secrets?',
          message: `Scripts in this workspace read secret variables (${b.keys.slice(0, 5).join(', ')}${b.keys.length > 5 ? ', …' : ''}). Until you allow it, scripts do not see the values; requests still use them. Allow it only if you know where this workspace comes from.`,
          confirmLabel: LABEL.allowHere,
        });
  if (!ok) return;
  await attempt(async () => {
    await call('scripts.allow', b.kind === 'host' ? { host: b.host } : { secrets: true });
    useApp.getState().toast('Allowed: send again', 'success');
  });
}

function watchScriptBlocks(): () => void {
  return on<RefusedThing>('scripts.blocked', (b) => {
    useApp.getState().toast(b.kind === 'command' ? `A command step wants to run ${programLine(b).slice(0, 80)}, not yet allowed in this workspace` : b.kind === 'host' ? `A script tried to send a request to ${b.host}, not yet allowed in this workspace` : 'A script read secret variables, not yet allowed in this workspace', 'warning', {
      label: 'Allow…',
      onClick: () => void allowScript(b),
    });
  });
}
