/**
 * Completion in the script editors (the grey text after the cursor; Tab takes it): the model gets the script around the cursor, the
 * request it belongs to and the tp.* reference, and answers with the text to insert. `completionText` makes insertable text of what
 * models really answer: a code fence, the line they were given written again, the text after the cursor repeated, a cut last line.
 */
/** How much of the script goes along: what is near the cursor says most. */
const BEFORE = 6000;
const AFTER = 1500;

export interface CompletionContext {
  before: string;
  after: string;
  phase?: 'pre' | 'post';
  request?: unknown;
  response?: unknown;
}

/** The task's context for a cursor position. */
export function completionContext(c: CompletionContext): Record<string, unknown> {
  return {
    phase: c.phase === 'pre' ? 'pre (runs before the request is sent)' : 'test (runs after the response)',
    before: c.before.slice(-BEFORE),
    after: c.after.slice(0, AFTER),
    ...(c.request ? { request: c.request } : {}),
    ...(c.response ? { response: c.response } : {}),
  };
}

/** The text to insert at the cursor, from a model's answer; '' when there is nothing to add. `cut`: the answer ran into its limit. */
export function completionText(answer: string, before: string, after: string, cut = false): string {
  let text = answer.replace(/\r\n/g, '\n');
  const fence = /```[\w-]*\n([\s\S]*?)(?:\n```|$)/.exec(text);
  if (fence) text = fence[1]!;
  if (cut) text = text.includes('\n') ? text.slice(0, text.lastIndexOf('\n')) : '';
  // the end of what is before the cursor, written again: the longest overlap goes (the current line at least, else a few characters would match by chance)
  const line = before.slice(before.lastIndexOf('\n') + 1);
  const typed = line.trimStart();
  for (let n = Math.min(before.length, text.length); n > 0; n--) {
    if (n < typed.length && n < 4) break;
    if (before.endsWith(text.slice(0, n))) {
      text = text.slice(n);
      break;
    }
  }
  // the line again without its indentation
  if (typed && text.startsWith(typed)) text = text.slice(typed.length);
  // the word being typed, written again from its start
  const word = /[\w$]{2,}$/.exec(before)?.[0];
  if (word && text.length > word.length && text.startsWith(word)) text = text.slice(word.length);
  // at the end of an indented empty line, the model's own indentation would come on top of it
  if (!typed && line) text = text.replace(/^[ \t]+/, '');
  // what follows the cursor, repeated at the end
  const rest = after.replace(/^\s+/, '');
  text = text.replace(/\s+$/, '');
  for (let n = Math.min(rest.length, text.length); n > 0; n--) {
    if (text.endsWith(rest.slice(0, n)) && (n > 2 || /^[)\]}'"`;,]+$/.test(rest.slice(0, n)))) {
      // a bracket the text itself opened is its own, not the one after the cursor
      const kept = text.slice(0, -n);
      if (balance(kept) <= 0) text = kept.replace(/\s+$/, '');
      break;
    }
  }
  return text;
}

/** Brackets opened and not closed in a text (negative: closed more than opened). */
function balance(s: string): number {
  let n = 0;
  for (const c of s)
    if ('([{'.includes(c)) n++;
    else if (')]}'.includes(c)) n--;
  return n;
}
