import { Circle, Square, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { call, on } from '../api';
import { attempt, toastError, useApp } from '../store';
import { showRecordedFlow, type RecordedFlow } from '../lib/capture';
import { confirmDelete } from '../lib/undo-delete';
import { usePersisted } from '../lib/sticky';
import { Badge, Button, Empty, Field, Input, Modal, VirtualList } from './ui';

/**
 * Record in a browser: a window of the installed Chrome or Edge opens on the address, and what is done in it becomes a
 * flow with a browser step. Closing this dialog leaves the recording running (the status bar's Running list stops it),
 * and closing the browser window saves the flow (App.tsx hears it).
 */
export function BrowserRecordDialog({ onClose }: { onClose(): void }) {
  const [url, setUrl] = usePersisted('aps.record.browser.url', '', { text: true });
  const [name, setName] = useState('');
  const [running, setRunning] = useState<{ url: string; closed?: boolean }>();
  const [lines, setLines] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      const r = await call<RecordedFlow | null>('record.browser.stop', {});
      setRunning(undefined);
      if (r) showRecordedFlow(r);
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    void call<{ url: string; lines: string[] } | null>('record.browser.status').then((s) => s && (setRunning({ url: s.url }), setLines(s.lines)));
    return on<{ lines: string[]; closed: boolean }>('record.browser', (e) => {
      setLines(e.lines);
      // (saved: this dialog is closed by App.tsx; not saved: Stop and create flow tries again)
      if (e.closed) setRunning((r) => r && { ...r, closed: true });
    });
  }, []);
  const start = async () => {
    setBusy(true);
    try {
      const r = await call<{ url: string }>('record.browser.start', { url: url.trim(), name: name.trim() || undefined });
      setLines([]);
      setRunning({ url: r.url, closed: false });
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  };
  const discard = () =>
    void confirmDelete({
      what: 'the recording',
      title: 'Discard the recording',
      message: 'Close the browser and keep nothing of what was recorded?',
      confirmLabel: 'Discard',
      done: 'Recording discarded',
      run: () =>
        attempt(async () => {
          const r = await call<{ alreadySaved: string } | null>('record.browser.stop', { discard: true });
          if (r) useApp.getState().toast(`The window was closed first: the flow was saved as tests/${r.alreadySaved}`, 'warning');
          setRunning(undefined);
          setLines([]);
        }),
    });
  return (
    <Modal
      title="Record in a browser"
      onClose={onClose}
      width={760}
      onSubmit={() => void (running ? save() : url.trim() && start())}
      footer={
        running ? (
          <>
            <Button variant="ghost" icon={<Trash2 size={12} />} onClick={discard}>
              Discard
            </Button>
            <Button variant="primary" icon={<Square size={11} />} loading={busy} onClick={() => void save()}>
              Stop and create flow
            </Button>
          </>
        ) : (
          <Button variant="primary" icon={<Circle size={12} />} loading={busy} disabled={!url.trim()} reason="Enter the address of the page to start at" onClick={() => void start()}>
            Start recording
          </Button>
        )
      }
    >
      <div className="flex flex-col gap-3">
        <p className="text-sm text-muted">
          A Chrome or Edge window opens with a profile of its own, without your sign-ins. What you click, type and choose there becomes a flow with a browser step. Select a text of the page to check that it is there. What you type
          into password fields is never recorded: it becomes a variable to set.
        </p>
        {running ? (
          <div className="flex items-center gap-2 rounded-md border border-line bg-panel p-2">
            <Badge tone="bad">
              <Circle size={8} className="fill-current mr-1 inline" /> {running.closed ? 'window closed' : 'recording'}
            </Badge>
            <span className="mono text-sm truncate">{running.url}</span>
          </div>
        ) : (
          <div className="flex items-end gap-2">
            <Field label="Page address" className="flex-1">
              <Input className="mono" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://shop.example.com/login" aria-label="Page address" />
            </Field>
            <Field label="Flow name" className="w-56">
              <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Browser and the date" aria-label="Flow name" />
            </Field>
          </div>
        )}
        <div className="flex items-center gap-2 text-sm">
          <span className="font-medium">Actions</span>
          <span className="text-muted">{lines.length}</span>
        </div>
        <div className="h-64 border border-line rounded-md overflow-hidden flex flex-col">
          {lines.length ? (
            <VirtualList
              className="flex-1"
              items={lines}
              rowHeight={28}
              render={(line) => (
                <div className="h-full flex items-center px-2 border-b border-line/50">
                  <span className="mono text-xs truncate" title={line}>
                    {line}
                  </span>
                </div>
              )}
            />
          ) : (
            <Empty title={running ? 'Waiting for the first action…' : 'Not recording'}>{running ? 'Use the page in the browser window.' : 'Enter the page address and start recording.'}</Empty>
          )}
        </div>
      </div>
    </Modal>
  );
}
