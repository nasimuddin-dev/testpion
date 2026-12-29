import type { AskQuestion } from '@testpion/shared';
import { call } from '../api';
import { useApp } from '../store';

/** The dialog that asks for the values of a request (`{{?One-time code}}`) while it is open. */
export interface AskValuesRequest {
  /** What is being sent ("GET Orders"). */
  what: string;
  questions: AskQuestion[];
  /** What was answered the last time, to start from (never a secret). */
  last: Record<string, string>;
  resolve(answers: Record<string, string> | undefined): void;
}

/** The answers of this session by environment and label: a second send starts from them. They are never written anywhere. */
const lastAnswers = new Map<string, string>();
const lastKey = (environment: string | undefined, label: string) => `${environment ?? ''}\n${label}`;

const askPerson = (what: string, questions: AskQuestion[], environment?: string): Promise<Record<string, string> | undefined> =>
  new Promise((resolve) => {
    const last = Object.fromEntries(questions.flatMap((q) => (lastAnswers.has(lastKey(environment, q.label)) ? [[q.label, lastAnswers.get(lastKey(environment, q.label))!]] : [])));
    useApp.getState().set({
      askValues: {
        what,
        questions,
        last,
        resolve: (answers) => {
          useApp.getState().set({ askValues: undefined });
          for (const q of questions) if (answers && !q.secret) lastAnswers.set(lastKey(environment, q.label), answers[q.label] ?? '');
          resolve(answers);
        },
      },
    });
  });

/**
 * Send something that may ask for values. The backend looks for the questions before it runs a script or sends anything, and answers with
 * them; the person fills them in and it is sent with the answers. Undefined when the person cancels: nothing was sent.
 */
export async function callAsking<T extends object>(method: string, params: Record<string, unknown> & { environment?: string }, what: string): Promise<{ result: T; answers?: Record<string, string> } | undefined> {
  const first = await call<T & { asks?: AskQuestion[] }>(method, { ...params, canAsk: true });
  if (!first.asks?.length) return { result: first };
  const answers = await askPerson(what, first.asks, params.environment);
  return answers && { result: await call<T>(method, { ...params, answers }), answers };
}
