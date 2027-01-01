/** CSV as the runner's datasets and the app's tables read it: quoted fields, doubled quotes, line breaks inside quotes. */

export function csvRecords(text: string, delim = csvDelimiter(text)): string[][] {
  const out: string[][] = [];
  const reader = new CsvReader(delim);
  const keep = (r: string[] | undefined) => void (r && (r.length > 1 || r[0]!.trim()) && out.push(r));
  for (const l of text.split(/\r?\n/)) keep(reader.line(l));
  keep(reader.end());
  return out;
}

/** What separates the cells of a CSV text, by its first line: a comma, else a tab, else a semicolon (Excel where the comma is the decimal sign). */
export function csvDelimiter(text: string): string {
  const head = text.slice(0, 65_536).split('\n', 1)[0]!.replace(/"(?:[^"]|"")*"/g, '');
  return [',', '\t', ';'].find((d) => head.includes(d)) ?? ',';
}

/** Reads CSV line by line: a record ends with its line unless a quoted cell is still open. A quote inside a cell (`5" screen`) is a character. */
export class CsvReader {
  private cells: string[] = [];
  private cur = '';
  private quoted = false;
  private at = 0;
  /** The line (from 1) where the cell that is open began; undefined between records. */
  openedAt?: number;
  constructor(private readonly delim = ',') {}

  /** Take a line; the cells of the record that ends with it, or undefined while a quoted cell goes on. */
  line(text: string): string[] | undefined {
    this.at++;
    if (this.quoted) this.cur += '\n';
    for (let i = 0; i < text.length; i++) {
      const c = text[i]!;
      if (this.quoted) {
        const end = text.indexOf('"', i);
        if (end < 0) {
          this.cur += text.slice(i);
          break;
        }
        this.cur += text.slice(i, end);
        i = end;
        if (text[i + 1] === '"') {
          this.cur += '"';
          i++;
        } else this.quoted = false;
      } else if (c === '"' && !this.cur.trim()) {
        this.quoted = true;
        this.openedAt = this.at;
      } else if (c === this.delim) {
        this.cells.push(this.cur);
        this.cur = '';
      } else this.cur += c;
    }
    return this.quoted ? undefined : this.take();
  }

  /** The record that was open when the text ended (its last quote is missing), if there is one. */
  end(): string[] | undefined {
    return this.quoted ? this.take() : undefined;
  }

  private take(): string[] {
    const out = [...this.cells, this.cur];
    this.cells = [];
    this.cur = '';
    this.quoted = false;
    this.openedAt = undefined;
    return out;
  }
}

export function parseCsvLine(line: string, delim = ','): string[] {
  const reader = new CsvReader(delim);
  return reader.line(line) ?? reader.end()!;
}
