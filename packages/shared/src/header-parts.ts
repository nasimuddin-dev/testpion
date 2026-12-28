/** The parts of a structured response header (Server-Timing, RateLimit), which may carry quoted texts. */

/** Splits at `sep` outside quoted texts. */
export function splitOutsideQuotes(text: string, sep: string): string[] {
  const out: string[] = [];
  let part = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted && c === '\\' && i + 1 < text.length) part += c + text[++i]!;
    else if (c === '"') (quoted = !quoted), (part += c);
    else if (c === sep && !quoted) out.push(part), (part = '');
    else part += c;
  }
  out.push(part);
  return out;
}

export const unquote = (v: string) => (v.startsWith('"') ? v.replace(/^"|"$/g, '').replace(/\\(.)/g, '$1') : v);
