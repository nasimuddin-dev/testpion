import { Copy, Play, Square } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { asError, call, on } from '../api';
import { copyText } from '../lib/clipboard';
import { plural } from '../lib/format';
import { trafficKindLabel } from '../lib/traffic-kinds';
import { attempt, confirmAction, toastError, useApp } from '../store';
import { CodeEditor } from './CodeEditor';
import { Badge, Button, IconButton, Modal, Select } from './ui';

interface Listed {
  file: string;
  name: string;
  services: number;
  problem?: string;
}
interface Service {
  name: string;
  kind: string;
  source: string | string[];
  variable: string;
  url: string;
  routes?: number;
  faults?: string;
  stateful?: boolean;
  requests?: number;
  earlyRetries?: number;
  gaveUp?: number;
}
interface Status {
  file: string;
  name: string;
  services: Service[];
}

/** What a service is, in words: a protocol by its one name, a collection, or a service that is not simulated. */
const kindName = (kind: string): string => (kind === 'collection' ? 'Collection' : kind === 'real' ? 'Real service' : trafficKindLabel(kind));

/**
 * Simulations: the services an application needs, started and stopped together. The definition is a file of the
 * workspace (mocks/<name>.simulation.yaml), so it travels with it and `testpion mock up <name>` starts the same.
 */
export function SimulationDialog() {
  const close = () => useApp.getState().set({ simulationsOpen: false });
  const [list, setList] = useState<Listed[]>();
  /** The file shown; undefined for a new one that is not saved yet. */
  const [file, setFile] = useState<string>();
  const [text, setText] = useState<string>();
  /** The text as it is on disk (a new one: the text it started as). */
  const [saved, setSaved] = useState<string>();
  const [status, setStatus] = useState<Status | null>(null);
  const [check, setCheck] = useState<{ problem?: string; services?: Array<{ name: string; kind: string; variable: string }> }>({});
  const [busy, setBusy] = useState(false);
  const live = useRef(true);
  const dirty = text !== undefined && text !== saved;

  /** Show a definition. An answer that comes after another one was chosen is dropped. */
  const asked = useRef(0);
  const show = async (which: string | undefined) => {
    const mine = ++asked.current;
    try {
      const r = await call<{ text: string }>('mock.simulation.read', which ? { file: which } : {});
      if (!live.current || mine !== asked.current) return;
      setFile(which);
      setText(r.text);
      setSaved(r.text);
    } catch (e) {
      toastError(e, "Couldn't open the simulation");
    }
  };
  const refresh = () => call<Status | null>('mock.simulation.status').then((r) => live.current && setStatus(r), () => undefined);
  useEffect(() => {
    live.current = true;
    void (async () => {
      const [all, now] = await Promise.all([call<Listed[]>('mock.simulation.list'), call<Status | null>('mock.simulation.status')]);
      if (!live.current) return;
      setList(all);
      setStatus(now);
      // the one that runs, else the first
      await show(all.find((s) => s.file === now?.file)?.file ?? all[0]?.file);
    })().catch((e) => toastError(e, "Couldn't read the simulations"));
    const offs = [on('simulation.event', () => void refresh())];
    return () => {
      live.current = false;
      for (const off of offs) off();
    };
  }, []);
  useEffect(() => {
    if (text === undefined) return;
    let stale = false;
    const t = setTimeout(
      () =>
        void call<{ services: Array<{ name: string; kind: string; variable: string }> }>('mock.simulation.check', { text }).then(
          (r) => stale || setCheck({ services: r.services }),
          (e) => stale || setCheck({ problem: asError(e).message }),
        ),
      300,
    );
    return () => {
      stale = true;
      clearTimeout(t);
    };
  }, [text]);

  const choose = async (which: string) => {
    if (dirty && !(await confirmAction({ title: 'Leave your changes?', message: 'What you changed in this simulation has not been saved.', confirmLabel: 'Leave', danger: true }))) return;
    await show(which || undefined);
  };
  /** Keep what was typed: its file, or a new one named after it. */
  const save = async (): Promise<string> => {
    if (file && !dirty) return file;
    const r = await call<{ file: string }>('mock.simulation.save', { ...(file ? { file, was: saved } : {}), text: text ?? '' });
    setFile(r.file);
    setSaved(text);
    setList(await call<Listed[]>('mock.simulation.list'));
    return r.file;
  };
  const start = async () => {
    setBusy(true);
    try {
      const r = await call<Status>('mock.simulation.start', { file: await save() });
      setStatus(r);
      useApp.getState().toast(`${plural(r.services.length, 'service')} of ${r.name} running`, 'success');
    } catch (e) {
      toastError(e, "Couldn't start the simulation");
      void refresh();
    } finally {
      setBusy(false);
    }
  };
  const stop = () => void attempt(async () => (await call('mock.simulation.stop'), setStatus(null)));
  const useIt = () =>
    void attempt(async () => {
      const { environment } = await call<{ environment: string }>('mock.simulation.useInEnvironment');
      const app = useApp.getState();
      await app.refreshWorkspace();
      app.setEnvironment(environment);
      app.toast(`The addresses are variables of the ${environment} environment, now active`, 'success');
    });
  const here = status && status.file === file;

  return (
    <Modal
      title="Simulations"
      onClose={close}
      onSubmit={() => void start()}
      dirty={dirty}
      busy={busy}
      help="api-testing/mock-servers#simulations"
      width={820}
      footer={
        <>
          <Button onClick={close}>Close</Button>
          {status && (
            <Button onClick={useIt} title="Set the variables below in the environment Simulation (made when missing) and switch to it" data-simulation-use>
              Use in an environment
            </Button>
          )}
          {status && (
            <Button icon={<Square size={13} />} onClick={stop} data-simulation-stop>
              Stop all
            </Button>
          )}
          <Button variant="primary" icon={<Play size={13} />} loading={busy} disabled={!!check.problem || text === undefined} reason={check.problem ?? 'Reading the definition…'} onClick={() => void start()} data-simulation-start>
            {here ? 'Restart all' : 'Start all'}
          </Button>
        </>
      }
    >
      <div className="grid gap-2" data-simulations>
        <p className="text-sm text-muted">
          The services your application needs, started together on this computer: mocks of this workspace, and services that stay real. Each one has a variable with its address. In a terminal:{' '}
          <span className="mono">testpion mock up {file ? file.replace(/^mocks\//, '').replace(/\.simulation\.\w+$/, '') : '<name>'}</span>.
        </p>
        <Select value={file ?? ''} onChange={(e) => void choose(e.target.value)} aria-label="Simulation" disabled={busy || !list} data-simulation-file>
          {list?.map((s) => (
            <option key={s.file} value={s.file}>
              {s.name}
              {s.problem ? ' (cannot be read)' : ` (${plural(s.services, 'service')})`}
            </option>
          ))}
          <option value="">New simulation…</option>
        </Select>
        <div className="h-64 border border-line rounded overflow-hidden">{text !== undefined && <CodeEditor language="yaml" path="simulation-definition" value={text} onChange={setText} />}</div>
        <div className="text-sm min-h-6" data-simulation-summary>
          {check.problem ? (
            <span className="text-bad">{check.problem}</span>
          ) : check.services ? (
            <span className="text-muted">
              {plural(check.services.length, 'service')}: {check.services.map((s) => `${s.name} (${kindName(s.kind)})`).join(', ')}
              {file ? '' : '. Start all saves it in mocks/, in a file named after it.'}
            </span>
          ) : null}
        </div>
        {status && (
          <section data-simulation-running={status.name}>
            <h3 className="text-xs font-medium text-muted mb-1.5">Running: {status.name}</h3>
            <div className="border border-line rounded-md overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="text-xs text-muted text-left">
                  <tr>
                    <th className="px-3 py-1 font-medium">Service</th>
                    <th className="font-medium">Address</th>
                    <th className="font-medium">Variable</th>
                    <th className="pr-3 font-medium text-right">Requests</th>
                  </tr>
                </thead>
                <tbody>
                  {status.services.map((s) => (
                    <tr key={s.name} className="border-t border-line" data-simulation-service={s.name}>
                      <td className="px-3 py-1.5">
                        {s.name} <span className="text-xs text-muted">{[kindName(s.kind), s.stateful ? 'stateful' : ''].filter(Boolean).join(', ')}</span>
                        {s.faults && (
                          <span className="block">
                            <Badge tone="warn">{s.faults}</Badge>
                          </span>
                        )}
                      </td>
                      <td className="mono text-xs whitespace-nowrap">
                        <span data-simulation-url>{s.url}</span>
                        <IconButton label={`Copy the address of ${s.name}`} onClick={() => void copyText(s.url, `the address of ${s.name}`)}>
                          <Copy />
                        </IconButton>
                      </td>
                      <td className="mono text-xs">{`{{${s.variable}}}`}</td>
                      <td className="pr-3 text-right tabular-nums" data-simulation-requests>
                        {s.requests ?? <span className="text-muted" title={s.kind === 'real' ? 'Requests to a real service do not pass through TestPion' : 'Not counted for this kind of service'}>—</span>}
                        {!!s.earlyRetries && (
                          <span className="block text-xs text-warn" title="Requests the rate limit refused that came again before the wait of Retry-After was over" data-simulation-early>
                            {s.earlyRetries} did not wait
                          </span>
                        )}
                        {!!s.gaveUp && (
                          <span className="block text-xs text-warn" title="Requests that failed on purpose and have not come again until they worked" data-simulation-gave-up>
                            {s.gaveUp} not tried again
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}
      </div>
    </Modal>
  );
}
