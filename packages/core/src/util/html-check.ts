/**
 * Is an HTML page put together properly: every element that needs closing is closed, in the right order, and no end
 * tag is left over. Not a validator of the HTML standard (which elements may contain which): the mistakes a template
 * makes when a branch forgets its end tag, which browsers repair silently and differently.
 */

/** Elements without content: they never have an end tag. */
const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
/** Elements whose end tag may be left out: the standard closes them when the parent ends or a sibling begins. */
const OPTIONAL_END = new Set(['html', 'head', 'body', 'p', 'li', 'dt', 'dd', 'tr', 'td', 'th', 'thead', 'tbody', 'tfoot', 'colgroup', 'caption', 'option', 'optgroup', 'rt', 'rp']);
/** Elements whose content is not markup. */
const RAW = new Set(['script', 'style', 'textarea', 'title']);

export interface HtmlProblem {
  line: number;
  message: string;
}

/** The structural problems of an HTML text, in the order they occur (at most `limit`). */
export function htmlProblems(text: string, limit = 20): HtmlProblem[] {
  const out: HtmlProblem[] = [];
  if (!text.trim()) return [{ line: 1, message: 'the body is empty' }];
  const stack: Array<{ tag: string; line: number }> = [];
  let line = 1;
  let at = 0;
  let sawElement = false;
  // inside <svg> or <math> any element may close itself (<path />)
  let foreign = 0;
  const say = (l: number, message: string) => void (out.length < limit && out.push({ line: l, message }));
  const lines = (from: number, to: number) => {
    for (let i = from; i < to; i++) if (text.charCodeAt(i) === 10) line++;
  };
  const n = text.length;
  while (at < n && out.length < limit) {
    const lt = text.indexOf('<', at);
    if (lt < 0) break;
    lines(at, lt);
    at = lt;
    if (text.startsWith('<!--', at)) {
      const end = text.indexOf('-->', at + 4);
      if (end < 0) {
        say(line, 'a comment is never closed (<!-- without -->)');
        break;
      }
      lines(at, end + 3);
      at = end + 3;
      continue;
    }
    if (text.startsWith('<![CDATA[', at)) {
      const end = text.indexOf(']]>', at);
      const to = end < 0 ? n : end + 3;
      lines(at, to);
      at = to;
      continue;
    }
    const next = text.charCodeAt(at + 1);
    // <!doctype …>, <?xml …?>
    if (next === 33 || next === 63) {
      const end = text.indexOf('>', at);
      const to = end < 0 ? n : end + 1;
      lines(at, to);
      at = to;
      continue;
    }
    const closing = next === 47;
    const m = /^<\/?([A-Za-z][A-Za-z0-9:-]*)/.exec(text.slice(at, at + 80));
    if (!m) {
      // a bare "<" in text (a < b): not a tag
      at++;
      continue;
    }
    const tag = m[1]!.toLowerCase();
    // the end of the tag: a ">" outside the quotes of an attribute
    let i = at + m[0].length;
    let quote = 0;
    for (; i < n; i++) {
      const c = text.charCodeAt(i);
      if (quote) {
        if (c === quote) quote = 0;
      } else if (c === 34 || c === 39) quote = c;
      else if (c === 62) break;
    }
    const startLine = line;
    if (i >= n) {
      say(startLine, `the tag <${closing ? '/' : ''}${tag} is never finished (no ">")`);
      break;
    }
    const selfClosed = text.charCodeAt(i - 1) === 47;
    lines(at, i + 1);
    at = i + 1;
    sawElement = true;
    if (closing) {
      if (VOID.has(tag)) continue; // </br>: browsers ignore it
      let k = stack.length - 1;
      while (k >= 0 && stack[k]!.tag !== tag) k--;
      if (k < 0) {
        say(startLine, `</${tag}> closes nothing: no <${tag}> is open`);
        continue;
      }
      // what is closed with it: fine when the standard closes those by themselves, else they were forgotten
      for (let j = stack.length - 1; j > k; j--) {
        const open = stack[j]!;
        if (!OPTIONAL_END.has(open.tag)) say(startLine, `</${tag}> comes while <${open.tag}> (line ${open.line}) is still open`);
      }
      if (tag === 'svg' || tag === 'math') foreign = Math.max(0, foreign - 1);
      stack.length = k;
      continue;
    }
    if (VOID.has(tag)) continue;
    if (selfClosed && foreign) continue;
    if (RAW.has(tag) && !foreign) {
      // its content ends at its own end tag, whatever is in between
      const end = text.toLowerCase().indexOf(`</${tag}`, at);
      if (end < 0) {
        say(startLine, `<${tag}> is never closed`);
        break;
      }
      const gt = text.indexOf('>', end);
      const to = gt < 0 ? n : gt + 1;
      lines(at, to);
      at = to;
      continue;
    }
    if (tag === 'svg' || tag === 'math') foreign++;
    stack.push({ tag, line: startLine });
  }
  if (!sawElement && !out.length) say(1, 'no HTML element in the body');
  for (const open of stack) if (!OPTIONAL_END.has(open.tag)) say(open.line, `<${open.tag}> is never closed`);
  return out;
}
