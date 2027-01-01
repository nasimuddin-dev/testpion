/**
 * Comments in a JSON request body (`// a note`, `/* a field left out *\/`): notes for the people who read the request. They are
 * taken out when it is sent, since JSON has none.
 */
const TOKEN = /"(?:\\[\s\S]|[^"\\])*"|\{\{[^{}\n]*\}\}|\/\/[^\n\r]*|\/\*[\s\S]*?\*\/|[{}[\],:]|\s+|(?:(?!\/[/*]|\{\{)[^\s"{}[\],:])+|[\s\S]/g;
const isComment = (t: string): boolean => t.startsWith('//') || (t.startsWith('/*') && t.length >= 4);
const isVariable = (t: string): boolean => t.length > 2 && t.startsWith('{{');

/** The parts of a text that holds comments and is JSON without them ({{variables}} count as values), and the places of the commas that go with them; undefined for every other text. */
function commentedJson(text: string): { tokens: string[]; commas: Set<number> } | undefined {
  if (!text.includes('//') && !text.includes('/*')) return undefined;
  const tokens = text.match(TOKEN) ?? [];
  if (!tokens.some(isComment)) return undefined;
  // a comma whose next value is commented out goes too
  const commas = new Set<number>();
  let next = '';
  for (let i = tokens.length - 1; i >= 0; i--) {
    const t = tokens[i]!;
    if (isComment(t) || !t.trim()) continue;
    if (t === ',' && (next === '}' || next === ']')) commas.add(i);
    else next = t;
  }
  try {
    JSON.parse(tokens.map((t, i) => (isComment(t) || commas.has(i) ? ' ' : isVariable(t) ? '0' : t)).join(''));
    return { tokens, commas };
  } catch {
    return undefined;
  }
}

/** The JSON as it is sent: without its comments and the commas they leave at the end of a list. Anything else, valid JSON first of all, stays as it is. */
export function withoutJsonComments(text: string): string {
  const found = commentedJson(text);
  if (!found) return text;
  // (a line break is never inside a string of valid JSON)
  return found.tokens
    .map((t, i) => (isComment(t) || found.commas.has(i) ? '' : t))
    .join('')
    .replace(/[ \t]+(?=\r?\n)/g, '')
    .replace(/(\r?\n)(?:\r?\n)+/g, '$1')
    .trim();
}

/** JSON with comments laid out with two spaces, its comments where they were: on their own line, or after a value. Undefined when it holds none, or is not JSON without them. */
export function layoutJsonWithComments(text: string): string | undefined {
  const tokens = commentedJson(text)?.tokens;
  if (!tokens) return undefined;
  let out = '';
  let depth = 0;
  let gap: '' | ' ' | 'line' = '';
  const nextOf = (i: number) => tokens.slice(i + 1, i + 3).find((t) => t.trim()) ?? '';
  const write = (t: string, g: typeof gap, after: typeof gap) => {
    out += (out === '' || g === '' ? '' : g === ' ' ? ' ' : `\n${'  '.repeat(depth)}`) + t;
    gap = after;
  };
  tokens.forEach((t, i) => {
    if (!t.trim()) return;
    if (isComment(t)) {
      const line = t.startsWith('//');
      const own = i > 0 && !tokens[i - 1]!.trim() && tokens[i - 1]!.includes('\n');
      const endsLine = line || (tokens[i + 1] ?? '').includes('\n');
      write(line ? t.trimEnd() : t, own || (gap === 'line' && !endsLine) ? 'line' : ' ', endsLine ? 'line' : ' ');
    } else if (t === '{' || t === '[') {
      const empty = nextOf(i) === (t === '{' ? '}' : ']');
      write(t, gap, empty ? '' : 'line');
      depth++;
    } else if (t === '}' || t === ']') {
      depth--;
      write(t, /[{[]$/.test(out) && gap === '' ? '' : 'line', '');
    } else if (t === ',' || t === ':') write(t, gap === 'line' ? 'line' : '', t === ',' ? 'line' : ' ');
    else write(t, gap, '');
  });
  return out;
}
