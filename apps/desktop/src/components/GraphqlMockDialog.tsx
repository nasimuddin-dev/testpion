import { Copy, Play, Square } from 'lucide-react';
import { useState } from 'react';
import { call } from '../api';
import { copyText } from '../lib/clipboard';
import { plural } from '../lib/format';
import { usePersisted } from '../lib/sticky';
import { toastError } from '../store';
import { MockFaultFields, useMockFaults } from './MockFaultFields';
import { Button, Field, IconButton, Input, Modal } from './ui';

/** The GraphQL mock as the engine says it runs. */
export interface GraphqlMockStatus {
  url: string;
  port: number;
  requests: number;
  faulted: number;
  faults?: string;
  earlyRetries?: number;
  gaveUp?: number;
}

/** What the GraphQL mock is started with: its port, and a bad day on purpose. While it runs: its address and who asked. */
export function GraphqlMockDialog({ sdl, status, onStarted, onClose }: { sdl?: string; status?: GraphqlMockStatus; /** The mock answers with `sdl` now. */ onStarted(): void; onClose(): void }) {
  const [port, setPort] = usePersisted('aps.mockPort.graphql', '', { text: true });
  const faults = useMockFaults('graphql');
  const [busy, setBusy] = useState(false);
  const act = async (fn: () => Promise<unknown>, wrong: string) => {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      toastError(e, wrong);
    } finally {
      setBusy(false);
    }
  };
  const start = () =>
    act(async () => {
      const p = port.trim() ? Number(port) : undefined;
      if (p !== undefined && !(p > 0 && p < 65536)) throw new Error('Port must be between 1 and 65535, or empty for any free port');
      await call('gql.mock.start', { sdl: sdl!, port: p, faults: faults.params });
      onStarted();
    }, "Couldn't start the mock");
  return (
    <Modal
      title="GraphQL mock"
      onClose={onClose}
      onSubmit={!status && sdl && !busy ? () => void start() : undefined}
      width={760}
      footer={
        status ? (
          <Button variant="danger" icon={<Square size={12} />} loading={busy} onClick={() => void act(() => call('gql.mock.stop'), "Couldn't stop the mock")}>
            Stop
          </Button>
        ) : (
          <Button variant="primary" icon={<Play size={12} />} loading={busy} disabled={!sdl} reason="Introspect the schema first" onClick={() => void start()}>
            Start mock server
          </Button>
        )
      }
    >
      <div className="flex flex-col gap-3" data-gql-mock={status ? 'running' : 'stopped'}>
        <p className="text-sm text-muted">The mock answers every valid query of this schema with fake, correctly typed data, on this computer only. Give it a bad day to test what your client does then: retries, timeouts, error handling.</p>
        {status && (
          <div className="text-sm flex flex-wrap items-center gap-x-3 gap-y-1">
            <span>
              Running at <span className="mono" data-gql-mock-url>{status.url}</span>
            </span>
            <IconButton label="Copy the address of the mock" onClick={() => void copyText(status.url, 'the address of the mock')}>
              <Copy />
            </IconButton>
            <span data-gql-mock-requests={status.requests}>
              {plural(status.requests, 'request')}
              {status.faulted > 0 && `, ${status.faulted} failed on purpose`}
            </span>
            {!!status.earlyRetries && <span className="text-warn" title="Requests that were refused and came again before the wait of Retry-After was over">{status.earlyRetries} did not wait</span>}
            {!!status.gaveUp && <span className="text-warn" title="Requests that failed on purpose and have not come again until they worked">{status.gaveUp} not tried again</span>}
          </div>
        )}
        <Field label="Port" hint="Empty = any free port">
          <Input value={port} onChange={(e) => setPort(e.target.value.replace(/\D/g, ''))} placeholder="auto" className="w-28 mono" disabled={!!status} />
        </Field>
        <div data-mock-faults={status?.faults}>
          <MockFaultFields faults={faults} disabled={!!status} graphql />
          {status?.faults && <p className="mt-1.5 text-xs text-warn">Faults on: {status.faults}. Stop the mock to change them.</p>}
        </div>
      </div>
    </Modal>
  );
}
