import { CodeBlock } from './CodeBlock';
import { MessageSquareText, Sparkles } from 'lucide-react';
import { useState } from 'react';
import { call } from '../api';
import { toastError, useApp, attempt } from '../store';
import { JsonSchemaForm } from './JsonSchemaForm';
import { Badge, Button, Modal, Textarea } from './ui';
import type { ClientRequest } from './McpClientRequests';
import { useAiEnabled } from '../lib/use-ai-enabled';
import { inSettings } from '../lib/ui-names';
import { sameInput, typedAnything } from './modal-guard';

/** One request of an MCP server (see McpClientRequests): its form or its sampling reply, and the answer sent back. */
export function McpClientRequestDialog({ current, onDone }: { current: ClientRequest; onDone: (id: string) => void }) {
  const aiOn = useAiEnabled();
  const [values, setValues] = useState<Record<string, unknown>>({});
  const [reply, setReply] = useState('');
  const [model, setModel] = useState<string>();
  const [drafting, setDrafting] = useState(false);
  const env = useApp((s) => s.environment);
  const respond = async (result: unknown) => {
    await attempt(async () => {
      await call('mcp.clientRespond', { id: current.id, result });
    });
    onDone(current.id);
  };
  const missing = (current.params.requestedSchema?.required ?? []).filter((k) => values[k] === undefined || values[k] === '');
  if (current.kind === 'elicitation')
    return (
      <Modal
        title={`${current.serverName} asks for input`}
        onClose={() => void respond({ action: 'cancel' })}
        onSubmit={() => void respond({ action: 'accept', content: values })}
        dirty={!sameInput(values, {})}
        width={560}
        footer={
          <>
            <Button onClick={() => void respond({ action: 'cancel' })}>
              Cancel
            </Button>
            <Button onClick={() => void respond({ action: 'decline' })}>Decline</Button>
            <Button
              variant="primary"
              disabled={missing.length > 0}
              reason={missing.length ? `Required: ${missing.join(', ')}` : undefined}
              onClick={() => void respond({ action: 'accept', content: values })}
            >
              Accept
            </Button>
          </>
        }
      >
        <div className="flex items-center gap-2 mb-2">
          <Badge tone="accent">elicitation</Badge>
          <span className="text-xs text-muted">The server is waiting for your answer. Only give what you'd give this server.</span>
        </div>
        <p className="text-sm mb-2 whitespace-pre-wrap">{current.params.message}</p>
        <div className="border border-line rounded-md">
          <JsonSchemaForm key={String(current.id)} schema={(current.params.requestedSchema ?? {}) as never} value={values} onChange={setValues} />
        </div>
      </Modal>
    );
  const draft = async () => {
    setDrafting(true);
    try {
      const r = await call<{ text: string; model: string }>('mcp.sampleDraft', { params: current.params, environment: env });
      setReply(r.text);
      setModel(r.model);
    } catch (e) {
      toastError(e);
    } finally {
      setDrafting(false);
    }
  };
  return (
    <Modal
      title={`${current.serverName} asks for an LLM completion`}
      onClose={() => void respond({ action: 'cancel' })}
      onSubmit={() => void respond({ text: reply, model: model ?? 'user' })}
      dirty={typedAnything(reply)}
      width={720}
      footer={
        <>
          <Button onClick={() => void respond({ action: 'decline' })}>
            Decline
          </Button>
          {aiOn && (
            <Button
              icon={<Sparkles size={13} />}
              loading={drafting}
              onClick={() => void draft()}
              title={`Draft the reply with the AI assistant's model (${inSettings('assistant')}); you can edit it before sending`}
            >
              Draft with AI
            </Button>
          )}
          <Button variant="primary" disabled={!reply.trim()} reason="Write the reply first" onClick={() => void respond({ text: reply, model: model ?? 'user' })}>
            Send reply
          </Button>
        </>
      }
    >
      <div className="flex items-center gap-2 mb-2">
        <Badge tone="accent">sampling</Badge>
        <span className="text-xs text-muted">Review what the server asks before anything is sent to a model.{current.params.maxTokens ? ` At most ${current.params.maxTokens} tokens.` : ''}</span>
      </div>
      {current.params.systemPrompt && (
        <div className="mb-2">
          <div className="text-xs text-muted mb-0.5">System prompt</div>
          <CodeBlock className="text-xs mono whitespace-pre-wrap bg-field rounded p-2 max-h-28 overflow-auto" text={current.params.systemPrompt} />
        </div>
      )}
      <div className="flex flex-col gap-1.5 max-h-52 overflow-auto mb-3">
        {(current.params.messages ?? []).map((m, i) => (
          <div key={i} className="text-sm flex gap-2">
            <MessageSquareText size={13} className="text-muted mt-0.5 shrink-0" />
            <span className="text-muted w-16 shrink-0">{m.role}</span>
            <span className="whitespace-pre-wrap min-w-0">{m.content.type === 'text' ? m.content.text : `[${m.content.type}]`}</span>
          </div>
        ))}
      </div>
      <div className="text-xs text-muted mb-0.5">Reply{model ? ` (drafted by ${model})` : ''}</div>
      <Textarea
        autoGrow={false}
        className="field w-full h-32 mono text-xs"
        aria-label="Reply"
        value={reply}
        onChange={(e) => setReply(e.target.value)}
        placeholder="Write the model's reply, or draft it with AI"
      />
    </Modal>
  );
}
