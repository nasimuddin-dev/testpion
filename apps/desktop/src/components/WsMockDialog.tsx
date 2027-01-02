import { Play, Send, Square } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { call, on } from '../api';
import { copyQuietly } from '../lib/clipboard';
import { plural } from '../lib/format';
import { confirmAction, toastError, useApp } from '../store';
import { CodeEditor } from './CodeEditor';
import { Badge, Button, Input, Modal, Select } from './ui';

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
  /** The definition as it is on disk: read when the dialog opened, or saved by Start. */
  const [saved, setSaved] = useState<string>();
  const [path, setPath] = useState('');
  const [status, setStatus] = useState<WsMockStatus | null>(null);
  const [problem, setProblem] = useState<string>();
  const [summary, setSummary] = useState<{ rules: number; onConnect: number; every?: number; echo: boolean; paths?: string[] }>();
  /** AsyncAPI documents of the workspace a definition can be made from. */
  const [documents, setDocuments] = useState<string[]>([]);
  const [push, setPush] = useState('');
  const [busy, setBusy] = useState(false);

  // one status question at a time: an event that comes while one is out asks once more when it is back, so the answers
  // arrive in the order they were asked and a busy mock does not queue a question per message
  const asking = useRef({ out: false, again: false, gone: false });
  const refresh = () => {
    const a = asking.current;
    if (a.out) return void (a.again = true);
    a.out = true;
    const done = () => {
      a.out = false;
      if (a.again && !a.gone) ((a.again = false), refresh());
    };
    void call<WsMockStatus | null>('mock.ws.status').then((r) => (a.gone || setStatus(r), done()), done);
  };
  useEffect(() => {
    const a = asking.current;
    a.gone = false;
    void call<{ text: string; path: string }>('mock.ws.read').then((r) => a.gone || (setText(r.text), setSaved(r.text), setPath(r.path)), toastError);
    void call<string[]>('openapi.specs', { includeAsync: true }).then((l) => a.gone || setDocuments(l.filter((p) => /(^|\/)specs\/asyncapi\//.test(p))), () => undefined);
    refresh();
    const off = on('mock.ws.event', refresh);
    return () => {
      a.gone = true;
      off();
    };
  }, []);
  // the definition is checked as it is typed: the problem is said before Start is pressed
  useEffect(() => {
    if (text === undefined) return;
    // (an answer about a text that was typed over since is not shown: it would say the old text's problem)
    let stale = false;
    const t = setTimeout(
      () =>
        void call<{ rules: number; onConnect: number; every?: number; echo: boolean; paths?: string[] }>('mock.ws.check', { text }).then(
          (r) => stale || (setSummary(r), setProblem(undefined)),
          (e: { message?: string }) => stale || (setSummary(undefined), setProblem(e?.message ?? 'The definition cannot be read')),
        ),
      300,
    );
    return () => {
      stale = true;
      clearTimeout(t);
    };
  }, [text]);

  const fromDocument = async (doc: string) => {
    if (text !== saved && !(await confirmAction({ title: 'Replace the definition?', message: 'What you changed here has not been saved. The definition made from the document takes its place.', confirmLabel: 'Replace', danger: true }))) return;
    await call<{ text: string }>('mock.ws.fromAsyncApi', { path: doc }).then((r) => setText(r.text), (e) => toastError(e, "Couldn't make a mock from this document"));
  };
  const start = async () => {
    setBusy(true);
    try {
      const r = await call<WsMockStatus>('mock.ws.start', { text });
      setStatus(r);
      setSaved(text);
      const copied = await copyQuietly(r.url);
      useApp.getState().toast(`WebSocket mock running at ${r.url}${copied ? ' (copied)' : ''}`, 'success');
    } catch (e) {
      toastError(e, "Couldn't start the mock");
    } finally {
      setBusy(false);
    }
  };
  const stop = () => void call('mock.ws.stop').then(() => setStatus(null), toastError);
  const pushNow = () => {
    if (!push || !status?.clients) return;
    void call<{ sent: number }>('mock.ws.broadcast', { text: push }).then((r) => useApp.getState().toast(`Sent to ${plural(r.sent, 'client')}`, 'success'), toastError);
  };

  /** These buttons close the dialog themselves, past the Modal's question: an edited definition is asked about here. */
  const leave = async (then: () => void) => {
    if (saved === undefined || text === saved || (await confirmAction({ title: 'Unsaved changes', message: 'The mock definition has unsaved changes.', confirmLabel: 'Discard changes', danger: true }))) then();
  };
  return (
    <Modal
      title="WebSocket mock"
      onClose={onClose}
      onSubmit={() => void start()}
      dirty={saved !== undefined && text !== saved}
      width={760}
      footer={
        <>
          <Button onClick={() => void leave(onClose)}>Close</Button>
          {status && (
            <Button onClick={() => void leave(() => (onUse(status.url), onClose()))} title="Put the mock's address in the URL field">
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
        {documents.length > 0 && (
          <Select value="" onChange={(e) => void fromDocument(e.target.value)} aria-label="Start from an AsyncAPI document" data-ws-mock-from>
            <option value="">Start from an AsyncAPI document…</option>
            {documents.map((d) => (
              <option key={d} value={d}>
                {d.split('/').pop()}
              </option>
            ))}
          </Select>
        )}
        <div className="h-72 border border-line rounded overflow-hidden">{text !== undefined && <CodeEditor language="yaml" path="ws-mock-definition" value={text} onChange={setText} />}</div>
        <div className="flex items-center gap-2 text-sm min-h-6 flex-wrap" data-ws-mock-summary>
          {problem ? (
            <span className="text-bad">{problem}</span>
          ) : summary ? (
            <span className="text-muted">
              {summary.paths ? `${plural(summary.paths.length, 'path')}: ${summary.paths.join(', ')}${summary.rules ? '; elsewhere ' : ''}` : ''}
              {summary.paths && !summary.rules ? '' : plural(summary.rules, 'rule')}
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
              <Input
                className="mono flex-1"
                value={push}
                onChange={(e) => setPush(e.target.value)}
                // Enter here pushes the message: the dialog's own Enter restarts the mock, which disconnects every client
                onKeyDown={(e) => {
                  if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
                  e.preventDefault();
                  pushNow();
                }}
                placeholder="A message to push to every client"
                aria-label="Message to push"
              />
              <Button
                icon={<Send size={13} />}
                disabled={!push || !status.clients}
                reason={!push ? 'Type the message first' : 'No client is connected'}
                onClick={pushNow}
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
