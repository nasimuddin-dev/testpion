import { DatabaseZap, RotateCcw, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { formatUsd, plural, type AiCacheView } from '@testpion/shared';
import { call } from '../../api';
import { toastError, useApp } from '../../store';
import { timeAgo } from '../../lib/format';
import { deleteWithUndo } from '../../lib/undo-delete';
import { Button, Field, IconButton, Input, type MenuItem, SectionTitle, Select, Toggle } from '../ui';
import type { Rule, RulesState } from '../DebuggerRules';
import type { Exchange } from './model';

/**
 * AI answers from a cache (core/debugger/ai-cache.ts) in the window: the rule's fields with the answers it holds, and the
 * grid menu's two actions on an AI call. The host reads and writes the answers; the window never gets their text.
 */
const ok = (m: string) => useApp.getState().toast(m, 'success');

/** What an AI call's row offers: keep its host's answers, or let one stored answer go. MCP messages are no questions to a model. */
export function aiCacheItems(e: Exchange, openPanel: () => void): MenuItem[] {
  if (!e.ai || e.ai.startsWith('MCP')) return [];
  return [
    {
      label: `Cache the AI answers of ${e.host}`,
      icon: <DatabaseZap size={14} />,
      title: 'The same question is answered with what the model said the first time: no waiting, nothing to pay',
      onSelect: () => void call<RulesState & { kept: number }>('debug.cacheAi', { id: e.id }).then((r) => (ok(r.kept ? `AI answers are cached: ${plural(r.kept, 'answer')} from this capture to start with` : 'AI answers are cached from now on'), openPanel()), toastError),
    },
    ...(e.fromCache
      ? [
          {
            label: 'Ask the model again next time',
            icon: <RotateCcw size={14} />,
            title: 'Forget the stored answer to this question',
            onSelect: () => void call<{ forgotten: number }>('debug.forgetAiAnswers', { id: e.id }).then((r) => ok(r.forgotten ? 'Forgotten: the question goes to the model next time' : 'This answer was not stored any more'), toastError),
          },
        ]
      : []),
  ];
}

/** Cache: where the answers are kept and whether the model may still be asked. */
export function CacheFields({ r, set }: { r: Partial<Rule>; set(patch: Partial<Rule>): void }) {
  const c = r.cache ?? {};
  const [kept] = useState(r.cache?.save); // where the saved rule keeps them
  const put = (patch: Partial<NonNullable<Rule['cache']>>) => set({ cache: { ...c, ...patch } });
  return (
    <>
      <p className="text-xs text-muted">
        The first time a question goes to the model; the same question afterwards gets the same answer, at no cost. Another model, message, tool or setting is another question. Works for OpenAI and compatible APIs, Anthropic, Gemini and Ollama; other requests of the host are not touched.
      </p>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Keep the answers">
          <Select value={c.save === undefined ? 'memory' : 'file'} onChange={(e) => put({ save: e.target.value === 'file' ? 'answers' : undefined })}>
            <option value="memory">In memory, until TestPion closes</option>
            <option value="file">In a file of the workspace</option>
          </Select>
        </Field>
        {c.save !== undefined && (
          <Field label="File name" hint={`debugger/ai-cache/${c.save || '…'}.json; commit it to give CI the same answers`}>
            <Input className="mono" value={c.save} onChange={(e) => put({ save: e.target.value })} placeholder="answers" />
          </Field>
        )}
      </div>
      <Toggle checked={!!c.only} onChange={(v) => put({ only: v || undefined })} label="Only stored answers" title="A question without a stored answer gets the error 424 instead of going to the model: for tests that must not cost anything" />
      {r.id && (c.save === kept ? <StoredAnswers name={c.save} /> : <p className="text-xs text-muted">{c.save === undefined ? 'New answers are kept in memory once the rule is saved; the file stays.' : 'The answers of this capture go into the file when the rule is saved.'}</p>)}
    </>
  );
}

function StoredAnswers({ name }: { name?: string }) {
  const [v, setV] = useState<AiCacheView>();
  const load = useCallback(() => call<AiCacheView>('debug.aiAnswers', { name }).then(setV, () => setV(undefined)), [name]);
  useEffect(() => void load(), [load]);
  if (!v?.answers.length) return v ? <p className="text-xs text-muted">No answers stored yet.</p> : null;
  const forget = (what: string, key?: string) =>
    void deleteWithUndo({
      what,
      run: async () => (await call('debug.forgetAiAnswers', { name, key }), load()),
      undo: async () => (await call('debug.restoreAiAnswers', { name, key }), load()),
    });
  return (
    <section className="grid gap-1" data-stored-answers>
      <div className="flex items-center gap-2">
        <SectionTitle size="sm">{plural(v.answers.length, 'stored answer')}</SectionTitle>
        <span className="flex-1 text-xs text-muted">
          {v.hits ? `used ${plural(v.hits, 'time')}${v.savedTokens ? `, ${v.savedTokens.toLocaleString('en-US')} tokens` : ''}${v.savedUsd ? ` and about ${formatUsd(v.savedUsd)}` : ''} saved` : 'not used yet'}
        </span>
        <Button size="sm" variant="ghost" icon={<Trash2 size={12} />} onClick={() => forget('all stored answers')}>
          Forget all
        </Button>
      </div>
      <div className="max-h-56 overflow-auto rounded border border-line">
        {[...v.answers].reverse().map((a) => (
          <div key={a.key} className="flex items-center gap-2 px-2 min-h-8 text-xs border-b border-line/40 hover:bg-hover">
            <span className="flex-1 min-w-0 truncate" title={a.question}>
              {a.question || '(no text)'}
            </span>
            <span className="mono text-muted">{a.model}</span>
            <span className="text-muted whitespace-nowrap">{timeAgo(a.at)}</span>
            <span className="w-14 text-right text-muted">{a.hits} ×</span>
            <IconButton size="md" label="Forget this answer: the question goes to the model next time" onClick={() => forget('the stored answer', a.key)}>
              <Trash2 />
            </IconButton>
          </div>
        ))}
      </div>
    </section>
  );
}
