/**
 * `{{?One-time code}}`: a value the person is asked for each time the request is sent (Bruno's prompt variables, with a default and
 * a list besides).
 *
 *   {{?One-time code}}        a field to fill in
 *   {{?Page|1}}               a field that starts with 1
 *   {{?Country|NL|DE|US}}     a list to choose from, the first one chosen
 *
 * Where nobody can be asked (a run, CI, an agent) the answer is a variable of that name (`--var "?Page=2"`), else the default.
 */
import { isSecretKey } from './secrets.js';
import { isAsk, templateRegex } from './template.js';

export interface AskQuestion {
  /** What is asked, and the name of the answer. */
  label: string;
  /** What the field starts with; what a run uses when nobody answers. */
  defaultValue?: string;
  /** Two or more values to choose from. */
  choices?: string[];
  /** The label names a secret: the field hides what is typed, and the value is kept out of logs and results. */
  secret?: boolean;
}

/** The variable that holds the answer to a question. */
export const askKey = (label: string): string => `?${label}`;

const SECRET_LABEL = /pass(?:word|phrase|code)|secret|token|\bpin\b|\botp\b|\b2fa\b|one[- ]time|credential|(?:api|access|private)[ _-]?key/i;

/** The question of `?Label|first|second`; undefined when it is none. */
export function parseAsk(inner: string): AskQuestion | undefined {
  const text = inner.trim();
  if (!isAsk(text)) return undefined;
  const [label, ...values] = text.slice(1).split('|').map((s) => s.trim());
  const q: AskQuestion = { label: label! };
  if (values.length) q.defaultValue = values[0]!;
  if (values.length > 1) q.choices = [...new Set(values)];
  if (SECRET_LABEL.test(q.label) || isSecretKey(q.label)) q.secret = true;
  return q;
}

/** One question per label: the place that says more (a list, else a default) counts for all of them. */
export function addQuestion(all: Map<string, AskQuestion>, q: AskQuestion): void {
  const had = all.get(q.label);
  if (!had || (q.choices && !had.choices) || (q.defaultValue !== undefined && had.defaultValue === undefined)) all.set(q.label, q);
}

/** The questions a text asks, each label once, in the order they are written. */
export function questionsIn(text: string): AskQuestion[] {
  const all = new Map<string, AskQuestion>();
  if (text.includes('{{')) for (const m of text.matchAll(templateRegex())) {
    const q = parseAsk(m[1]!);
    if (q) addQuestion(all, q);
  }
  return [...all.values()];
}

/** `{{?label|value|value}}` as text; characters that would end it early are left out. */
export function askTemplate(label: string, values: string[] = []): string {
  const clean = (s: string) => s.replace(/[{}|]+/g, ' ').replace(/\s+/g, ' ').trim();
  const name = clean(label).replace(/^[\s?]+/, '') || 'Value';
  return `{{?${[name, ...values.map(clean)].join('|')}}}`;
}
