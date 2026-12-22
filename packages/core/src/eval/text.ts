/** Lightweight text utilities used by heuristic evaluators (no external NLP dependencies). */

const STOPWORDS = new Set(
  'a an the and or but if then else of to in on at by for with from as is are was were be been being it its this that these those i you he she we they me my your our their them his her not no do does did have has had can could should would will shall may might must so than too very just also into over under about what which who whom whose when where why how all any each few more most other some such only own same both there here out up down off again further once'.split(
    ' ',
  ),
);

const ASCII = /^[\u0000-\u007f]*$/;
/** A run of letters, digits and the marks that belong to them (the vowel signs of Bengali or Hindi, Arabic and Hebrew points, Thai tone marks). */
const WORD_RUN = /[\p{L}\p{N}\p{M}]+/gu;
/** The accents NFKD splits off Latin, Greek and Cyrillic letters (é → e + ́): dropped, so "résumé" and "resume" are one word. */
const ACCENTS = /[\u0300-\u036f]/g;
/** Scripts written without spaces between words: a run of them is a sentence, not a word. */
const SPACELESS = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}\u30fc]/u;
const SPACELESS_RUN = /(?:[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}\u30fc]\p{M}*)+/gu;
/** One written unit of such a script: a character with the marks on it. */
const UNIT = /[^\p{M}]\p{M}*/gu;

/**
 * The words of a run of letters. A script with spaces: the run is the word. A script without (Chinese, Japanese, Thai …): the
 * overlapping pairs of its characters (机器学习 → 机器, 器学, 学习), the usual way to compare such text without a dictionary; a
 * single character stands alone. The same text always gives the same words (no dictionary that changes between versions).
 */
function splitRun(run: string, out: string[]): void {
  if (!SPACELESS.test(run)) {
    out.push(run);
    return;
  }
  let last = 0;
  for (const m of run.matchAll(SPACELESS_RUN)) {
    if (m.index > last) out.push(run.slice(last, m.index));
    const units = m[0].match(UNIT) ?? [];
    if (units.length === 1) out.push(units[0]!);
    for (let i = 0; i + 1 < units.length; i++) out.push(units[i]! + units[i + 1]!);
    last = m.index + m[0].length;
  }
  if (last < run.length) out.push(run.slice(last));
}

/**
 * Lower-case words of a text in any script. `foldAccents`: é counts as e (Latin, Greek, Cyrillic). The marks of the other
 * scripts stay in their word; text without spaces between words is cut into character pairs (see `splitRun`).
 */
export function words(text: string, o: { foldAccents?: boolean } = {}): string[] {
  const lower = text.toLowerCase();
  // plain ASCII (most text here): nothing to normalise, a run is a word
  if (ASCII.test(lower)) return lower.match(/[a-z0-9]+/g) ?? [];
  const norm = o.foldAccents ? lower.normalize('NFKD').replace(ACCENTS, '') : lower.normalize('NFKC');
  const out: string[] = [];
  for (const run of norm.match(WORD_RUN) ?? []) {
    // a mark with no letter under it is not a word
    const word = run.replace(/^\p{M}+/u, '');
    if (word) splitRun(word, out);
  }
  return out;
}

/** A word of one written unit in a script where that is a word (一, 好): kept, where a single Latin letter is dropped. */
const ONE_UNIT_WORD = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]\p{M}*$/u;

/** The words the heuristic checks compare: lower case, accents folded, single letters dropped (digits kept). */
export function tokenize(text: string): string[] {
  return words(text, { foldAccents: true }).filter((w) => w.length > 1 || /\d/.test(w) || ONE_UNIT_WORD.test(w));
}

function contentWords(text: string): string[] {
  return tokenize(text).filter((w) => !STOPWORDS.has(w));
}

export function sentences(text: string): string[] {
  return text
    // (a full stop of Chinese or Japanese, or a danda, ends a sentence without a space after it)
    .split(/(?<=[.!?])\s+|(?<=[。！？।॥])\s*|\n+/)
    .map((s) => s.trim())
    .filter((s) => contentWords(s).length > 0);
}

/** Cosine similarity over term-frequency vectors. */
export function lexicalCosine(a: string, b: string): number {
  const ta = termFreq(contentWords(a));
  const tb = termFreq(contentWords(b));
  let dot = 0;
  for (const [k, v] of ta) dot += v * (tb.get(k) ?? 0);
  const na = Math.sqrt([...ta.values()].reduce((s, v) => s + v * v, 0));
  const nb = Math.sqrt([...tb.values()].reduce((s, v) => s + v * v, 0));
  return na && nb ? dot / (na * nb) : a.trim() === b.trim() ? 1 : 0;
}

/** Token-overlap F1 (SQuAD-style). */
export function tokenF1(prediction: string, reference: string): number {
  const p = contentWords(prediction);
  const r = contentWords(reference);
  if (!p.length || !r.length) return p.length === r.length ? 1 : 0;
  const rc = termFreq(r);
  let common = 0;
  for (const w of p) {
    const n = rc.get(w) ?? 0;
    if (n > 0) {
      common++;
      rc.set(w, n - 1);
    }
  }
  if (!common) return 0;
  const precision = common / p.length;
  const recall = common / r.length;
  return (2 * precision * recall) / (precision + recall);
}

/** Fraction of `needle`'s content words present in `haystack`. */
export function coverage(needle: string, haystack: string): number {
  return coverageIn(needle, wordSet(haystack));
}

/** The content words of a text as a set: build it once when many needles are checked against the same text. */
export const wordSet = (text: string) => new Set(contentWords(text));

/** `coverage` against a prepared word set. */
export function coverageIn(needle: string, haystack: Set<string>): number {
  const n = contentWords(needle);
  if (!n.length) return 1;
  return n.filter((w) => haystack.has(w)).length / n.length;
}

export function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}

function termFreq(words: string[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const w of words) m.set(w, (m.get(w) ?? 0) + 1);
  return m;
}
