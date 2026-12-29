import { Send, X } from 'lucide-react';
import { useState } from 'react';
import type { AskValuesRequest } from '../lib/ask-values';
import { Button, Field, Input, Modal, Select } from './ui';

/** The values a request asks for when it is sent: one field per `{{?label}}`, a list where it gives choices. Enter sends. */
export function AskValuesDialog({ request }: { request: AskValuesRequest }) {
  const { questions, last } = request;
  const [values, setValues] = useState(() =>
    Object.fromEntries(
      questions.map((q) => {
        const before = last[q.label];
        const usable = before !== undefined && (!q.choices || q.choices.includes(before));
        return [q.label, usable ? before : (q.defaultValue ?? '')];
      }),
    ),
  );
  const set = (label: string, v: string) => setValues((cur) => ({ ...cur, [label]: v }));
  const send = () => request.resolve(values);
  const cancel = () => request.resolve(undefined);
  return (
    <Modal
      title={questions.length === 1 ? 'This request asks for a value' : `This request asks for ${questions.length} values`}
      onClose={cancel}
      width={460}
      onSubmit={send}
      footer={
        <>
          <Button icon={<X size={13} />} onClick={cancel}>
            Cancel
          </Button>
          <Button variant="primary" icon={<Send size={13} />} onClick={send}>
            Send
          </Button>
        </>
      }
    >
      <div className="grid gap-3" data-ask-values>
        <p className="text-xs text-muted break-words">{request.what}</p>
        {questions.map((q) => (
          <Field key={q.label} label={q.label} hint={q.secret ? 'Hidden, and kept out of the history and the logs.' : undefined}>
            {q.choices ? (
              <Select value={values[q.label]} aria-label={q.label} onChange={(e) => set(q.label, e.target.value)}>
                {q.choices.map((c) => (
                  <option key={c} value={c}>
                    {c || '(empty)'}
                  </option>
                ))}
              </Select>
            ) : (
              <Input type={q.secret ? 'password' : 'text'} autoComplete="off" className="mono" value={values[q.label]} aria-label={q.label} onChange={(e) => set(q.label, e.target.value)} />
            )}
          </Field>
        ))}
      </div>
    </Modal>
  );
}
