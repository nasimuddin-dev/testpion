import type { AskQuestion } from '@testpion/shared';
import { openQuestions, type VariableScope } from '@testpion/core';

/** What a send may say about the questions of a request (`{{?One-time code}}`). */
export interface AskParams {
  /** The window can ask the person: the send answers `{ asks }` instead of sending while a question is open. */
  canAsk?: boolean;
  /** The answers, by label. */
  answers?: Record<string, string>;
}

/** Take the answers over, then find the questions still open, before a script runs or anything is sent. Undefined: send it. */
export function takeAnswers(vars: VariableScope, p: AskParams, ...sent: unknown[]): AskQuestion[] | undefined {
  for (const [label, value] of Object.entries(p.answers ?? {})) vars.answer(label, String(value));
  const open = p.canAsk ? openQuestions(vars, sent) : [];
  return open.length ? open : undefined;
}
