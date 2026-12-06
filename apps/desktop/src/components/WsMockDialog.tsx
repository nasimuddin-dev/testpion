import { Play, Send, Square } from 'lucide-react';
import { useEffect, useState } from 'react';
import { call, on } from '../api';
import { copyQuietly } from '../lib/clipboard';
import { plural } from '../lib/format';
import { toastError, useApp } from '../store';
import { CodeEditor } from './CodeEditor';
import { Badge, Button, Input, Modal } from './ui';

interface WsMockStatus {
  url: string;
  clients: number;
  log: Array<{ kind: string; client: number; text?: string; time: number }>;
}

/**
 * The WebSocket mock: a conversation from a definition (what is sent on connect, rules that answer messages, a push on
 * a timer, echo), served on localhost. The definition is kept in the workspace, so it travels with it.
 */
export function WsMockDialog({ onClose, onUse }: { onClose(): void; onUse(url: string): void }) {
  const [text, setText] = useState<string>();
  const [path, setPath] = useState('');
  const [status, setStatus] = useState<WsMockStatus | null>(null);
  const [problem, setProblem] = useState<string>();
  const [summary, setSummary] = useState<{ rules: number; onConnect: number; every?: number; echo: boolean }>();
  const [push, setPush] = useState('');
  const [busy, setBusy] = useState(false);

  const refresh = () => void call<WsMockStatus | null>('mock.ws.status').then(setStatus, () => undefined);
  useEffect(() => {
    void call<{ text: string; path: string }>('mock.ws.read').then((r) => (setText(r.text), setPath(r.path)), toastError);
    refresh();
    return on('mock.ws.event', refresh);
  }, []);
  // the definition is checked as it is typed: the problem is said before Start is pressed
  useEffect(() => {
    if (text === undefined) return;
    const t = setTimeout(
      () =>
        void call<{ rules: number; onConnect: number; every?: number; echo: boolean }>('mock.ws.check', { text }).then(
          (r) => (setSummary(r), setProblem(undefined)),
          (e: { message?: string }) => (setSummary(undefined), setProblem(e?.message ?? 'The definition cannot be read')),
        ),
      300,
    );
    return () => clearTimeout(t);
  }, [text]);

  const start = async () => {
    setBusy(true);
    try {
      const r = await call<WsMockStatus>('mock.ws.start', { text });
      setStatus(r);
      const copied = await copyQuietly(r.url);
      useApp.getState().toast(`WebSocket mock running at ${r.url}${copied ? ' (copied)' : ''}`, 'success');
    } catch (e) {
      toastError(e, "Couldn't start the mock");
    } finally {
      setBusy(false);
    }
  };
  const stop = () => void call('mock.ws.stop').then(() => setStatus(null), toastError);

  return (
    <Modal
      title="WebSocket mock"
      onClose={onClose}
      onSubmit={() => void start()}
      width={760}
      footer={
        <>
          {status && (
            <Button onClick={() => (onUse(status.url), onClose())} title="Put the mock's address in the URL field">
              Use this address
            </Button>
          )}
          {status ? (
            <Button icon={<Square size={13} />} onClick={stop}>
              Stop
            </Button>
          ) : null}
          <Button variant="primary" icon={<Play size={13} />} loading={busy} disabled={!!problem || text === undefined} reason={problem ?? 'Reading the definition…'} onClick={() => void start()}>
            {status ? 'Restart with this definition' : 'Start'}
          </Button>
        </>
      }
    >
      <div className="grid gap-2" data-ws-mock>
        <p className="text-sm text-muted">
          A server on this computer that plays a conversation: what it sends when a client connects, what it answers to which message, and a push on a timer. Start saves the definition as{' '}
          <span className="mono">{path}</span>.
        </p>
        <div className="h-72 border border-line rounded overflow-hidden">{text !== undefined && <CodeEditor language="yaml" path="ws-mock-definition" value={text} onChange={setText} />}</div>
        <div className="flex items-center gap-2 text-sm min-h-6 flex-wrap" data-ws-mock-summary>
          {problem ? (
            <span className="text-bad">{problem}</span>
          ) : summary ? (
            <span className="text-muted">
              {plural(summary.rules, 'rule')}
              {summary.onConnect ? `, ${summary.onConnect} on connect` : ''}
              {summary.every ? `, a push every ${summary.every} ms` : ''}
              {summary.echo ? ', the rest echoed' : ''}
            </span>
          ) : null}
          {status && (
            <span className="ml-auto flex items-center gap-2">
              <Badge tone="ok">Running</Badge>
              <span className="mono" data-ws-mock-url>
                {status.url}
              </span>
              <span className="text-muted">
                {plural(status.clients, 'client')}
              </span>
            </span>
          )}
        </div>
        {status && (
          <>
            <div className="flex items-center gap-2">
              <Input className="mono flex-1" value={push} onChange={(e) => setPush(e.target.value)} placeholder="A message to push to every client" aria-label="Message to push" />
              <Button
                icon={<Send size={13} />}
                disabled={!push || !status.clients}
                reason={!push ? 'Type the message first' : 'No client is connected'}
                onClick={() => void call<{ sent: number }>('mock.ws.broadcast', { text: push }).then((r) => useApp.getState().toast(`Sent to ${plural(r.sent, 'client')}`, 'success'), toastError)}
              >
                Push
              </Button>
            </div>
            <ul className="max-h-40 overflow-auto border border-line rounded text-xs mono" data-ws-mock-log>
              {!status.log.length ? (
                <li className="px-2 py-1.5 text-muted font-sans">No client has connected yet.</li>
              ) : (
                status.log
                  .slice()
                  .reverse()
                  .map((e, i) => (
                    <li key={i} className="px-2 py-1 border-t border-line/60 first:border-t-0 flex gap-2">
                      <span className="text-muted shrink-0">#{e.client}</span>
                      <span className="shrink-0">{e.kind === 'message' ? '←' : e.kind === 'reply' ? '→' : e.kind}</span>
                      <span className="truncate">{e.text}</span>
                    </li>
                  ))
              )}
            </ul>
          </>
        )}
      </div>
    </Modal>
  );
}
