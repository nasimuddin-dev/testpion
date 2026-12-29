import { askKey, questionsIn } from '@testpion/shared';
import { ApsError } from '../errors.js';

/**
 * A request that asks for a value (`{{?One-time code}}`) where nobody can be asked (a run, a load test, CI, an agent): it is not sent with the
 * question in it. `sent`: what goes out, its variables filled in; a question still there has no answer and no default. Rows that are switched
 * off do not count.
 */
export function unansweredError(sent: unknown): ApsError | undefined {
  const texts: string[] = [];
  const add = (v: unknown) => {
    if (typeof v === 'string') v.includes('{{') && texts.push(v);
    else if (v && typeof v === 'object' && (v as { enabled?: boolean }).enabled !== false) for (const x of Object.values(v)) add(x);
  };
  add(sent);
  const open = texts.length ? questionsIn(texts.join('\n')) : [];
  if (!open.length) return undefined;
  const key = askKey(open[0]!.label);
  return new ApsError('ConfigurationError', `The request asks for ${open.map((q) => `"${q.label}"`).join(', ')}, and nobody answered`, {
    why: `{{${key}}} is filled in by the person who sends the request. Here nobody can be asked, so the request was not sent.`,
    suggestions: [
      `Give the value as a variable named ${key}: --var "${key}=…" on the command line, "variables" of the MCP tool send_request, or a variable of the environment.`,
      `Or write a default in the request: {{${key}|value}}.`,
    ],
    details: { asks: open },
  });
}
