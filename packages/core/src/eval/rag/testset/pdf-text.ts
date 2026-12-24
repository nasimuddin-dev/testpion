/**
 * The text of a PDF file, for test sets made from documents. Its pages are read in order, words and lines are put back
 * together from where the text is drawn, larger lines become markdown headings, and what repeats at the top or the bottom
 * of the pages (a header, a page number) is left out. Nothing in the file is executed: no scripts, no links, no fonts are
 * run, only their tables that say which letter a code is. A scan has no text and an encrypted file is not opened: both are
 * said. Sizes are bounded (a small file can unpack to gigabytes).
 */
import { inflateSync } from 'node:zlib';

/** Why a PDF gave no text, as the run says it. */
export class PdfError extends Error {}

class Name {
  constructor(readonly name: string) {}
}
class Ref {
  constructor(readonly num: number) {}
}
/** A PDF string: one character per byte. */
class Str {
  constructor(readonly bytes: string) {}
}
class Op {
  constructor(readonly op: string) {}
}
type Dict = Map<string, Obj>;
class Stream {
  constructor(
    readonly dict: Dict,
    readonly raw: string,
  ) {}
}
type Obj = number | boolean | null | Name | Ref | Str | Op | Stream | Obj[] | Dict;

const MAX_STREAM = 64 * 1024 * 1024;
const MAX_UNPACKED = 256 * 1024 * 1024;
const MAX_PAGES = 5000;
const MAX_TEXT = 20 * 1024 * 1024;

const WHITE = /[\0\t\n\f\r ]/;
const DELIM = /[()<>[\]{}/%\0\t\n\f\r ]/;

class Lexer {
  constructor(
    readonly s: string,
    public at = 0,
  ) {}

  skip(): void {
    for (;;) {
      const c = this.s[this.at];
      if (c === undefined) return;
      if (WHITE.test(c)) this.at++;
      else if (c === '%') while (this.at < this.s.length && this.s[this.at] !== '\n' && this.s[this.at] !== '\r') this.at++;
      else return;
    }
  }

  /** The next object (an operator is an Op); undefined at the end. `refs`: `12 0 R` is a reference (never in page content). */
  next(refs: boolean, depth = 0): Obj | undefined {
    this.skip();
    const { s } = this;
    const c = s[this.at];
    if (c === undefined) return undefined;
    if (depth > 60) throw new PdfError('it is nested too deeply');
    if (c === '/') {
      let e = this.at + 1;
      while (e < s.length && !DELIM.test(s[e]!)) e++;
      const n = s.slice(this.at + 1, e).replace(/#([0-9a-f]{2})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
      this.at = e;
      return new Name(n);
    }
    if (c === '(') return this.literal();
    if (c === '<') {
      if (s[this.at + 1] === '<') {
        this.at += 2;
        const d: Dict = new Map();
        for (;;) {
          this.skip();
          if (s.startsWith('>>', this.at)) {
            this.at += 2;
            return d;
          }
          const k = this.next(refs, depth + 1);
          if (k === undefined) return d;
          if (!(k instanceof Name)) continue;
          this.skip();
          if (s.startsWith('>>', this.at)) continue;
          const v = this.next(refs, depth + 1);
          if (v !== undefined) d.set(k.name, v);
        }
      }
      const e = s.indexOf('>', this.at);
      let h = s.slice(this.at + 1, e < 0 ? undefined : e).replace(/[^0-9a-f]/gi, '');
      this.at = e < 0 ? s.length : e + 1;
      if (h.length % 2) h += '0';
      return new Str(Buffer.from(h, 'hex').toString('latin1'));
    }
    if (c === '[') {
      this.at++;
      const a: Obj[] = [];
      for (;;) {
        this.skip();
        if (this.at >= s.length) return a;
        if (s[this.at] === ']') {
          this.at++;
          return a;
        }
        const v = this.next(refs, depth + 1);
        if (v !== undefined) a.push(v);
      }
    }
    if (DELIM.test(c)) {
      this.at++;
      return new Op(c);
    }
    let e = this.at + 1;
    while (e < s.length && !DELIM.test(s[e]!)) e++;
    const w = s.slice(this.at, e);
    this.at = e;
    if (/^[+-]?(\d+\.?\d*|\.\d+)/.test(w)) {
      if (refs && /^\d+$/.test(w)) {
        const m = /^[\0\t\n\f\r ]+\d+[\0\t\n\f\r ]+R(?![A-Za-z0-9])/.exec(s.slice(e, e + 24));
        if (m) {
          this.at = e + m[0].length;
          return new Ref(Number(w));
        }
      }
      return parseFloat(w);
    }
    return w === 'true' ? true : w === 'false' ? false : w === 'null' ? null : new Op(w);
  }

  private literal(): Str {
    const { s } = this;
    let out = '';
    let depth = 1;
    let i = this.at + 1;
    for (; i < s.length; i++) {
      const c = s[i]!;
      if (c === '\\') {
        const n = s[++i];
        if (n === undefined) break;
        const o = /^[0-7]{1,3}/.exec(s.slice(i, i + 3));
        if (o) {
          out += String.fromCharCode(parseInt(o[0], 8) & 255);
          i += o[0].length - 1;
        } else if (n === '\r') {
          if (s[i + 1] === '\n') i++;
        } else if (n !== '\n') out += ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' } as Record<string, string>)[n] ?? n;
        continue;
      }
      if (c === '(') depth++;
      else if (c === ')' && --depth === 0) break;
      out += c;
    }
    this.at = i + 1;
    return new Str(out);
  }
}

/* ------------------------------------------------------------------ the file: its objects and their streams */

class File {
  private objects = new Map<number, Obj>();
  private root?: Obj;
  private unpacked = 0;

  constructor(buf: Buffer) {
    const s = buf.toString('latin1');
    if (!s.slice(0, 1024).includes('%PDF-')) throw new PdfError('it is not a PDF file');
    // object by object from the start (the cross-reference table is not needed, so a file with a broken one reads too); a later version of an object wins
    const head = /(\d{1,10})[\0\t\n\f\r ]{1,20}\d{1,5}[\0\t\n\f\r ]{1,20}obj(?![a-z])|\btrailer\b/g;
    const packed: Stream[] = [];
    for (let m = head.exec(s); m; m = head.exec(s)) {
      const lex = new Lexer(s, head.lastIndex);
      const o = lex.next(true);
      if (m[1] === undefined) {
        if (o instanceof Map) this.trailer(o);
        head.lastIndex = lex.at;
        continue;
      }
      let v: Obj = o ?? null;
      if (o instanceof Map) {
        lex.skip();
        if (s.startsWith('stream', lex.at)) {
          let from = lex.at + 6;
          if (s[from] === '\r') from++;
          if (s[from] === '\n') from++;
          const len = o.get('Length');
          let to = typeof len === 'number' ? from + len : -1;
          // the length is in another object, or wrong: up to the end mark
          if (to < 0 || !/^[\0\t\n\f\r ]*endstream/.test(s.slice(to, to + 20))) {
            to = s.indexOf('endstream', from);
            if (to < 0) to = s.length;
          }
          const st = new Stream(o, s.slice(from, to));
          v = st;
          lex.at = to;
          const type = o.get('Type');
          if (type instanceof Name && type.name === 'ObjStm') packed.push(st);
          if (type instanceof Name && type.name === 'XRef') this.trailer(o);
        }
      }
      this.objects.set(Number(m[1]), v);
      head.lastIndex = Math.max(lex.at, head.lastIndex);
    }
    for (const st of packed) {
      const text = this.data(st);
      const first = this.get(st.dict.get('First'));
      const n = this.get(st.dict.get('N'));
      if (text === undefined || typeof first !== 'number' || typeof n !== 'number') continue;
      const index = new Lexer(text);
      for (let i = 0; i < n; i++) {
        const num = index.next(false);
        const off = index.next(false);
        if (typeof num !== 'number' || typeof off !== 'number') break;
        const v = new Lexer(text, first + off).next(true);
        if (v !== undefined && !(this.objects.get(num) instanceof Stream)) this.objects.set(num, v);
      }
    }
  }

  private trailer(d: Dict): void {
    if (d.has('Encrypt')) throw new PdfError('it is encrypted: save a copy without a password first');
    this.root = d.get('Root') ?? this.root;
  }

  get(o: Obj | undefined): Obj | undefined {
    for (let i = 0; o instanceof Ref && i < 20; i++) o = this.objects.get(o.num);
    return o instanceof Ref ? undefined : o;
  }
  dict(o: Obj | undefined): Dict | undefined {
    const v = this.get(o);
    return v instanceof Map ? v : v instanceof Stream ? v.dict : undefined;
  }
  list(o: Obj | undefined): Obj[] {
    const v = this.get(o);
    return Array.isArray(v) ? v : [];
  }
  name(o: Obj | undefined): string | undefined {
    const v = this.get(o);
    return v instanceof Name ? v.name : undefined;
  }

  /** A stream's content, unpacked; undefined for one in a format that never holds text (an image). */
  data(st: Stream): string | undefined {
    const f = this.get(st.dict.get('Filter'));
    const filters = (Array.isArray(f) ? f : f ? [f] : []).map((x) => this.name(x) ?? '');
    const p = this.get(st.dict.get('DecodeParms'));
    let d = st.raw;
    for (let i = 0; i < filters.length; i++) {
      const parms = this.dict(Array.isArray(p) ? p[i] : p);
      switch (filters[i]) {
        case 'FlateDecode':
        case 'Fl':
          d = predicted(inflate(d), (k) => {
            const v = this.get(parms?.get(k));
            return typeof v === 'number' ? v : undefined;
          });
          break;
        case 'ASCIIHexDecode':
        case 'AHx':
          d = Buffer.from(d.split('>')[0]!.replace(/[^0-9a-f]/gi, ''), 'hex').toString('latin1');
          break;
        case 'ASCII85Decode':
        case 'A85':
          d = ascii85(d);
          break;
        default:
          return undefined;
      }
      this.unpacked += d.length;
      if (this.unpacked > MAX_UNPACKED) throw new PdfError('it unpacks to more than 256 MB');
    }
    return d;
  }

  /** The pages in order, each with the resources it inherits. */
  pages(): Array<{ page: Dict; resources: Dict | undefined }> {
    const out: Array<{ page: Dict; resources: Dict | undefined }> = [];
    const seen = new Set<Dict>();
    const walk = (o: Obj | undefined, resources: Dict | undefined, depth: number): void => {
      const d = this.dict(o);
      if (!d || seen.has(d) || depth > 60 || out.length >= MAX_PAGES) return;
      seen.add(d);
      const own = this.dict(d.get('Resources')) ?? resources;
      if (d.has('Kids')) for (const k of this.list(d.get('Kids'))) walk(k, own, depth + 1);
      else out.push({ page: d, resources: own });
    };
    walk(this.dict(this.root)?.get('Pages'), undefined, 0);
    // a file cut short, without its catalog: the pages in the order of the file
    if (!out.length) for (const o of this.objects.values()) if (o instanceof Map && this.name(o.get('Type')) === 'Page') walk(o, undefined, 0);
    return out;
  }
}

function inflate(d: string): string {
  const b = Buffer.from(d, 'latin1');
  try {
    // (a stream cut short gives what it has)
    return inflateSync(b, { maxOutputLength: MAX_STREAM, finishFlush: 2 }).toString('latin1');
  } catch (e) {
    if ((e as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') throw new PdfError('a part of it unpacks to more than 64 MB');
    return ''; // damaged: this part gives nothing, the rest of the file still does
  }
}

/** Undo the row predictor (used by the packed objects of a file). */
function predicted(d: string, num: (k: string) => number | undefined): string {
  const kind = num('Predictor') ?? 1;
  if (kind < 10) return d;
  const bpp = Math.max(1, Math.ceil(((num('Colors') ?? 1) * (num('BitsPerComponent') ?? 8)) / 8));
  const row = Math.max(1, Math.ceil(((num('Columns') ?? 1) * (num('Colors') ?? 1) * (num('BitsPerComponent') ?? 8)) / 8));
  const src = Buffer.from(d, 'latin1');
  const rows = Math.ceil(src.length / (row + 1));
  const out = Buffer.alloc(rows * row);
  for (let r = 0; r < rows; r++) {
    const t = src[r * (row + 1)]!;
    for (let i = 0; i < row; i++) {
      const at = r * row + i;
      const a = i >= bpp ? out[at - bpp]! : 0;
      const b = r ? out[at - row]! : 0;
      const c = r && i >= bpp ? out[at - row - bpp]! : 0;
      let add = 0;
      if (t === 1) add = a;
      else if (t === 2) add = b;
      else if (t === 3) add = (a + b) >> 1;
      else if (t === 4) {
        const q = a + b - c;
        const [pa, pb, pc] = [Math.abs(q - a), Math.abs(q - b), Math.abs(q - c)];
        add = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out[at] = (src[r * (row + 1) + 1 + i] ?? 0) + add;
    }
  }
  return out.toString('latin1');
}

function ascii85(d: string): string {
  const out: number[] = [];
  let g: number[] = [];
  const flush = (n: number) => {
    let v = 0;
    for (let i = 0; i < 5; i++) v = v * 85 + (g[i] ?? 84);
    for (let i = 0; i < n; i++) out.push(Math.floor(v / 256 ** (3 - i)) & 255);
    g = [];
  };
  for (const c of d.replace(/^\s*<~/, '')) {
    if (c === '~') break;
    if (c === 'z' && !g.length) out.push(0, 0, 0, 0);
    else if (c >= '!' && c <= 'u') {
      g.push(c.charCodeAt(0) - 33);
      if (g.length === 5) flush(4);
    }
  }
  if (g.length > 1) flush(g.length - 1);
  return Buffer.from(out).toString('latin1');
}

/* ------------------------------------------------------------------ fonts: which letter a code is, and how wide */

interface Font {
  /** Bytes per code at this place of the string. */
  size(s: string, i: number): number;
  /** The text of a code; undefined when the font does not say. */
  text(code: number): string | undefined;
  /** Its width, in thousandths of the font size. */
  width(code: number): number;
}

/** The glyph names of a changed encoding that are not a letter or a digit themselves. */
const GLYPHS: Record<string, string> = Object.fromEntries(
  (
    'space:20 exclam:21 quotedbl:22 numbersign:23 dollar:24 percent:25 ampersand:26 quotesingle:27 parenleft:28 parenright:29 asterisk:2a plus:2b comma:2c hyphen:2d minus:2212 period:2e slash:2f ' +
    'zero:30 one:31 two:32 three:33 four:34 five:35 six:36 seven:37 eight:38 nine:39 colon:3a semicolon:3b less:3c equal:3d greater:3e question:3f at:40 bracketleft:5b backslash:5c bracketright:5d ' +
    'asciicircum:5e underscore:5f grave:60 braceleft:7b bar:7c braceright:7d asciitilde:7e quoteleft:2018 quoteright:2019 quotedblleft:201c quotedblright:201d quotesinglbase:201a quotedblbase:201e ' +
    'endash:2013 emdash:2014 bullet:2022 ellipsis:2026 dagger:2020 daggerdbl:2021 fi:fb01 fl:fb02 ff:fb00 ffi:fb03 ffl:fb04 trademark:2122 copyright:a9 registered:ae degree:b0 section:a7 paragraph:b6 ' +
    'cent:a2 sterling:a3 yen:a5 Euro:20ac currency:a4 guillemotleft:ab guillemotright:bb guilsinglleft:2039 guilsinglright:203a plusminus:b1 multiply:d7 divide:f7 mu:b5 onehalf:bd onequarter:bc threequarters:be ' +
    'onesuperior:b9 twosuperior:b2 threesuperior:b3 periodcentered:b7 questiondown:bf exclamdown:a1 germandbls:df ae:e6 AE:c6 oe:153 OE:152 oslash:f8 Oslash:d8 aring:e5 Aring:c5 dotlessi:131 lslash:142 Lslash:141 ' +
    'perthousand:2030 nbspace:a0 sfthyphen:ad lessequal:2264 greaterequal:2265 notequal:2260 infinity:221e arrowright:2192 arrowleft:2190'
  )
    .split(' ')
    .map((p) => p.split(':'))
    .map(([n, h]) => [n!, String.fromCodePoint(parseInt(h!, 16))]),
);
const ACCENTS: Record<string, string> = {
  acute: '\u0301',
  grave: '\u0300',
  circumflex: '\u0302',
  dieresis: '\u0308',
  tilde: '\u0303',
  cedilla: '\u0327',
  caron: '\u030c',
  ring: '\u030a',
  ogonek: '\u0328',
  macron: '\u0304',
  breve: '\u0306',
  dotaccent: '\u0307',
  hungarumlaut: '\u030b',
};

function glyphText(name: string): string | undefined {
  const n = name.replace(/\..*$/, '');
  if (/^[A-Za-z]$/.test(n)) return n;
  if (GLYPHS[n]) return GLYPHS[n];
  const u = /^(?:uni|u)([0-9A-F]{4,6})$/.exec(n);
  if (u && parseInt(u[1]!, 16) <= 0x10ffff) return String.fromCodePoint(parseInt(u[1]!, 16));
  const a = /^([A-Za-z])([a-z]+)$/.exec(n);
  return a && ACCENTS[a[2]!] ? (a[1]! + ACCENTS[a[2]!]).normalize('NFC') : undefined;
}

const codeOf = (s: string): number => {
  let v = 0;
  for (let i = 0; i < s.length; i++) v = v * 256 + s.charCodeAt(i);
  return v;
};
/** UTF-16BE, as a font's table writes its letters. */
const utf16 = (s: string): string => {
  let out = '';
  for (let i = 0; i + 1 < s.length; i += 2) out += String.fromCharCode(s.charCodeAt(i) * 256 + s.charCodeAt(i + 1));
  return s.length === 1 ? s : out;
};

interface CMap {
  chars: Map<number, string>;
  ranges: Array<{ from: number; to: number; text: string }>;
  spaces: Array<{ from: string; to: string }>;
}

function readCMap(text: string): CMap {
  const m: CMap = { chars: new Map(), ranges: [], spaces: [] };
  const lex = new Lexer(text);
  let args: Obj[] = [];
  for (let o = lex.next(false); o !== undefined; o = lex.next(false)) {
    if (!(o instanceof Op)) {
      args.push(o);
      continue;
    }
    if (o.op === 'endcodespacerange') {
      for (let i = 0; i + 1 < args.length; i += 2) {
        const [a, b] = [args[i], args[i + 1]];
        if (a instanceof Str && b instanceof Str) m.spaces.push({ from: a.bytes, to: b.bytes });
      }
    } else if (o.op === 'endbfchar') {
      for (let i = 0; i + 1 < args.length; i += 2) {
        const [a, b] = [args[i], args[i + 1]];
        if (a instanceof Str && b instanceof Str) m.chars.set(codeOf(a.bytes), utf16(b.bytes));
      }
    } else if (o.op === 'endbfrange') {
      for (let i = 0; i + 2 < args.length; i += 3) {
        const [a, b, t] = [args[i], args[i + 1], args[i + 2]];
        if (!(a instanceof Str) || !(b instanceof Str)) continue;
        const from = codeOf(a.bytes);
        if (t instanceof Str) m.ranges.push({ from, to: codeOf(b.bytes), text: utf16(t.bytes) });
        else if (Array.isArray(t)) t.forEach((x, k) => x instanceof Str && m.chars.set(from + k, utf16(x.bytes)));
      }
    }
    args = [];
  }
  return m;
}

function cmapText(m: CMap, code: number): string | undefined {
  const c = m.chars.get(code);
  if (c !== undefined) return c;
  for (const r of m.ranges)
    if (code >= r.from && code <= r.to && r.text) {
      const last = r.text.codePointAt(r.text.length - 1)!;
      const t = r.text.slice(0, -1) + String.fromCharCode((last + code - r.from) & 0xffff);
      m.chars.set(code, t);
      return t;
    }
  return undefined;
}

function readFont(file: File, d: Dict): Font {
  const tu = file.get(d.get('ToUnicode'));
  const cmapSrc = tu instanceof Stream ? file.data(tu) : undefined;
  const cmap = cmapSrc ? readCMap(cmapSrc) : undefined;
  const num = (o: Obj | undefined): number | undefined => {
    const v = file.get(o);
    return typeof v === 'number' ? v : undefined;
  };
  if (file.name(d.get('Subtype')) === 'Type0') {
    const child = file.dict(file.list(d.get('DescendantFonts'))[0]);
    const widths = new Map<number, number>();
    const w = file.list(child?.get('W'));
    for (let i = 0; i < w.length;) {
      const from = num(w[i]) ?? 0;
      const second = file.get(w[i + 1]);
      if (Array.isArray(second)) {
        second.forEach((x, k) => widths.set(from + k, num(x) ?? 0));
        i += 2;
      } else {
        const to = Math.min(typeof second === 'number' ? second : from, from + 65535);
        for (let c = from; c <= to; c++) widths.set(c, num(w[i + 2]) ?? 0);
        i += 3;
      }
    }
    const dw = num(child?.get('DW')) ?? 1000;
    const enc = file.name(d.get('Encoding'));
    const spaces = cmap?.spaces ?? [];
    return {
      size: (s, i) => {
        if (enc?.startsWith('Identity')) return 2;
        for (const r of spaces) {
          const part = s.slice(i, i + r.from.length);
          if (part.length === r.from.length && part >= r.from && part <= r.to) return r.from.length;
        }
        return 2;
      },
      text: (c) => (cmap ? cmapText(cmap, c) : enc?.includes('UCS2') || enc?.includes('UTF16') ? String.fromCharCode(c) : undefined),
      width: (c) => widths.get(c) ?? dw,
    };
  }
  const first = num(d.get('FirstChar')) ?? 0;
  const widths = file.list(d.get('Widths')).map((x) => num(x) ?? 0);
  // a glyph width of a Type 3 font is in its own units
  const scale = file.name(d.get('Subtype')) === 'Type3' ? Math.abs(num(file.list(d.get('FontMatrix'))[0]) ?? 0.001) * 1000 : 1;
  const enc = file.get(d.get('Encoding'));
  const base = enc instanceof Name ? enc.name : file.name(file.dict(enc)?.get('BaseEncoding'));
  const table = [...new TextDecoder(base === 'MacRomanEncoding' ? 'macintosh' : 'windows-1252').decode(Uint8Array.from({ length: 256 }, (_, i) => i))];
  const differs = new Map<number, string | undefined>();
  let at = 0;
  for (const x of file.list(file.dict(enc)?.get('Differences'))) {
    const v = file.get(x);
    if (typeof v === 'number') at = v;
    else if (v instanceof Name) differs.set(at++, glyphText(v.name));
  }
  return {
    size: () => 1,
    text: (c) => (cmap ? cmapText(cmap, c) : undefined) ?? (differs.has(c) ? differs.get(c) : c < 32 ? undefined : table[c]),
    width: (c) => (widths[c - first] ?? 500) * scale,
  };
}

/* ------------------------------------------------------------------ a page: what is drawn where */

type Matrix = [number, number, number, number, number, number];
const times = (a: Matrix, b: Matrix): Matrix => [
  a[0] * b[0] + a[1] * b[2],
  a[0] * b[1] + a[1] * b[3],
  a[2] * b[0] + a[3] * b[2],
  a[2] * b[1] + a[3] * b[3],
  a[4] * b[0] + a[5] * b[2] + b[4],
  a[4] * b[1] + a[5] * b[3] + b[5],
];
const ONE: Matrix = [1, 0, 0, 1, 0, 0];

interface Line {
  text: string;
  size: number;
  /** An empty line before it: the gap to the line above is more than a line. */
  gap: boolean;
}

class PageReader {
  lines: Line[] = [];
  /** Characters whose letter the font does not say. */
  unknown = 0;
  known = 0;
  private last?: { x: number; y: number; size: number };

  constructor(
    private file: File,
    private fonts: Map<Dict, Font>,
  ) {}

  run(content: string, resources: Dict | undefined, ctm: Matrix = ONE, depth = 0): void {
    const lex = new Lexer(content);
    const stack: Array<{ ctm: Matrix; font?: Font; size: number; tc: number; tw: number; tz: number; tl: number; rise: number }> = [];
    let g = { ctm, font: undefined as Font | undefined, size: 1, tc: 0, tw: 0, tz: 1, tl: 0, rise: 0 };
    let tm = ONE;
    let tlm = ONE;
    let a: Obj[] = [];
    const n = (i: number): number => (typeof a[i] === 'number' ? (a[i] as number) : 0);
    const move = (x: number, y: number) => void (tm = tlm = times([1, 0, 0, 1, x, y], tlm));
    const show = (o: Obj | undefined) => {
      if (!(o instanceof Str) || !g.font) return;
      let text = '';
      const from = times(tm, g.ctm);
      let w = 0;
      for (let i = 0; i < o.bytes.length;) {
        const len = Math.max(1, g.font.size(o.bytes, i));
        const code = codeOf(o.bytes.slice(i, i + len));
        i += len;
        const t = g.font.text(code);
        if (t === undefined) this.unknown++;
        else {
          this.known++;
          text += t;
        }
        w += ((g.font.width(code) / 1000) * g.size + g.tc + (len === 1 && code === 32 ? g.tw : 0)) * g.tz;
      }
      tm = times([1, 0, 0, 1, w, 0], tm);
      const to = times(tm, g.ctm);
      this.put(text, from, to, g.size);
    };
    for (let o = lex.next(false); o !== undefined; o = lex.next(false)) {
      if (!(o instanceof Op)) {
        if (a.length < 64) a.push(o);
        continue;
      }
      switch (o.op) {
        case 'q':
          if (stack.length < 1000) stack.push({ ...g });
          break;
        case 'Q':
          g = { ...g, ...(stack.pop() ?? g) };
          break;
        case 'cm':
          g.ctm = times([n(0), n(1), n(2), n(3), n(4), n(5)], g.ctm);
          break;
        case 'BT':
          tm = tlm = ONE;
          break;
        case 'Tf': {
          const f = a[0] instanceof Name ? this.file.dict(this.file.dict(resources?.get('Font'))?.get(a[0].name)) : undefined;
          if (f) {
            let font = this.fonts.get(f);
            if (!font) this.fonts.set(f, (font = readFont(this.file, f)));
            g.font = font;
          }
          g.size = n(1);
          break;
        }
        case 'Tc':
          g.tc = n(0);
          break;
        case 'Tw':
          g.tw = n(0);
          break;
        case 'Tz':
          g.tz = n(0) / 100;
          break;
        case 'TL':
          g.tl = n(0);
          break;
        case 'Td':
          move(n(0), n(1));
          break;
        case 'TD':
          g.tl = -n(1);
          move(n(0), n(1));
          break;
        case 'Tm':
          tm = tlm = [n(0), n(1), n(2), n(3), n(4), n(5)];
          break;
        case 'T*':
          move(0, -g.tl);
          break;
        case 'Tj':
          show(a[0]);
          break;
        case "'":
          move(0, -g.tl);
          show(a[0]);
          break;
        case '"':
          g.tw = n(0);
          g.tc = n(1);
          move(0, -g.tl);
          show(a[2]);
          break;
        case 'TJ':
          for (const x of Array.isArray(a[0]) ? a[0] : [])
            if (typeof x === 'number') tm = times([1, 0, 0, 1, (-x / 1000) * g.size * g.tz, 0], tm);
            else show(x);
          break;
        case 'Do': {
          const x = a[0] instanceof Name ? this.file.get(this.file.dict(resources?.get('XObject'))?.get(a[0].name)) : undefined;
          if (x instanceof Stream && depth < 8 && this.file.name(x.dict.get('Subtype')) === 'Form') {
            const m = this.file.list(x.dict.get('Matrix')).map((v) => (typeof v === 'number' ? v : 0));
            const inner = this.file.data(x);
            if (inner) this.run(inner, this.file.dict(x.dict.get('Resources')) ?? resources, m.length === 6 ? times(m as Matrix, g.ctm) : g.ctm, depth + 1);
          }
          break;
        }
        case 'BI': {
          // an image in the page itself: its bytes are not operators
          const m = /[\0\t\n\f\r ]EI(?=[\0\t\n\f\r ]|$)/g;
          m.lastIndex = Math.max(lex.at, content.indexOf('ID', lex.at));
          lex.at = m.exec(content) ? m.lastIndex : content.length;
          break;
        }
      }
      a = [];
    }
  }

  /** Text drawn from one place to another: the rest of the line it stands on, or a new line. */
  private put(text: string, from: Matrix, to: Matrix, fontSize: number): void {
    if (!text) return;
    const size = Math.abs(fontSize) * Math.hypot(from[2], from[3]) || 1;
    const [x, y] = [from[4], from[5]];
    const p = this.last;
    const line = this.lines.at(-1);
    this.last = { x: to[4], y: to[5], size };
    if (!line || !p || Math.abs(y - p.y) > 0.6 * Math.max(size, p.size) || x < p.x - 3 * size) {
      if (!text.trim() && line) return void (this.last = p && { ...p }); // blanks between two lines are neither
      this.lines.push({ text, size, gap: !!p && Math.abs(y - p.y) > 1.9 * Math.max(size, p.size) });
      return;
    }
    const space = x - p.x > 0.15 * size && !/\s$/.test(line.text) && !/^\s/.test(text);
    line.text += (space ? ' ' : '') + text;
    line.size = Math.max(line.size, size);
  }
}

/** The text of a PDF as markdown (headings by size); throws a PdfError that says why there is none. */
export function pdfToText(buf: Buffer): string {
  const file = new File(buf);
  const fonts = new Map<Dict, Font>();
  const pages: Line[][] = [];
  let unknown = 0;
  let known = 0;
  for (const { page, resources } of file.pages()) {
    const c = file.get(page.get('Contents'));
    const content = (Array.isArray(c) ? c.map((x) => file.get(x)) : [c]).map((x) => (x instanceof Stream ? (file.data(x) ?? '') : '')).join('\n');
    const r = new PageReader(file, fonts);
    r.run(content, resources);
    unknown += r.unknown;
    known += r.known;
    if (known > MAX_TEXT) throw new PdfError('it has more than 20 MB of text');
    pages.push(
      r.lines
        .map((l) => ({
          ...l,
          text: l.text
            .normalize('NFKC')
            .replace(/\u00ad/g, '')
            .replace(/\s+/g, ' ')
            .trim(),
        }))
        .filter((l) => l.text),
    );
  }
  if (!pages.length) throw new PdfError('it has no pages that can be read');
  if (!known && !unknown) throw new PdfError('it has no text (a scan?): run text recognition (OCR) on it first');
  if (unknown > known) throw new PdfError('its fonts do not say which letters they show: extract its text with another program first');
  return layOut(pages);
}

/** The lines of all pages as one text: without what repeats on the pages, with headings, and words cut at a line's end whole again. */
function layOut(pages: Line[][]): string {
  const shape = (l: Line) => l.text.replace(/\d+/g, '#');
  const repeats = new Map<string, number>();
  const edges = (p: Line[]) => [...new Set([p[0], p.at(-1)].filter((l): l is Line => !!l))];
  for (const p of pages) for (const s of new Set(edges(p).map(shape))) repeats.set(s, (repeats.get(s) ?? 0) + 1);
  const furniture = (l: Line) => pages.length >= 3 && repeats.get(shape(l))! * 2 > pages.length;
  const lines = pages.flatMap((p) => {
    const drop = new Set(edges(p).filter(furniture));
    return p.filter((l) => !drop.has(l));
  });
  // the size most of the text has
  const bySize = new Map<number, number>();
  for (const l of lines) bySize.set(Math.round(l.size * 2), (bySize.get(Math.round(l.size * 2)) ?? 0) + l.text.length);
  const body = ([...bySize].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 2) / 2;
  const out: string[] = [];
  let heading = 0;
  for (const l of lines) {
    const level = l.text.length > 160 || !/\p{L}/u.test(l.text) ? 0 : l.size >= body * 1.6 ? 1 : l.size >= body * 1.15 ? 2 : 0;
    if (level) out.push(level === heading && !l.gap ? ` ${l.text}` : `\n\n${'#'.repeat(level)} ${l.text}`);
    else if (heading || l.gap) out.push(`\n\n${l.text}`);
    else if (/\p{L}-$/u.test((out.at(-1) ?? '').slice(-3)) && /^\p{Ll}/u.test(l.text)) out.push(out.pop()!.slice(0, -1) + l.text);
    else out.push(`\n${l.text}`);
    heading = level;
  }
  return out.join('').trim();
}
