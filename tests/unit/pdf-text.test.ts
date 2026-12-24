import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { pdfToText } from '../../packages/core/src/eval/rag/testset/pdf-text.js';

const obj = (n: number, body: string) => `${n} 0 obj\n${body}\nendobj\n`;
const stream = (n: number, data: string, dict = '') => obj(n, `<< /Length ${data.length} ${dict} >>\nstream\n${data}\nendstream`);
/** A file with a page per content, in Helvetica (F1), without a cross-reference table: the reader does not need one. */
const pdf = (pages: string[], o: { font?: string; trailer?: string; more?: string; contentDict?: string } = {}) =>
  Buffer.from(
    `%PDF-1.4\n${obj(1, '<< /Type /Catalog /Pages 2 0 R >>')}${obj(2, `<< /Type /Pages /Kids [${pages.map((_, i) => `${10 + i * 2} 0 R`).join(' ')}] /Count ${pages.length} /Resources << /Font << /F1 3 0 R >> >> >>`)}${obj(3, o.font ?? '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>')}` +
      pages.map((c, i) => obj(10 + i * 2, `<< /Type /Page /Parent 2 0 R /Contents ${11 + i * 2} 0 R >>`) + stream(11 + i * 2, c, o.contentDict)).join('') +
      `${o.more ?? ''}trailer\n<< /Root 1 0 R ${o.trailer ?? ''} >>\n%%EOF`,
    'latin1',
  );
const line = (y: number, text: string, size = 10) => `BT /F1 ${size} Tf 50 ${y} Td (${text}) Tj ET\n`;

describe('the text of a PDF', () => {
  it('reads a file a browser printed: compressed, with subset fonts, accents, Cyrillic and ligatures', () => {
    const t = pdfToText(readFileSync(join(import.meta.dirname, '../fixtures/pdf/clinic-handbook.pdf')));
    expect(t).toMatch(/^# Clinic handbook\n\nVisits are booked by phone or online\./);
    expect(t).toContain('\n\n## Opening hours\n\n');
    expect(t).toContain('café Zürich, naïve, Żółć, Привет.');
    expect(t).toContain('\n\n## Vaccines\n\nPuppies get three vaccines: at 8, 12 and 16 weeks. An efficient office flags the first one.');
  });

  it('puts words, lines and paragraphs together from where they are drawn', () => {
    const t = pdfToText(pdf(['BT /F1 10 Tf 12 TL 50 700 Td [(Vis) 20 (its) -400 (are)] TJ ( short) Tj T* (A cancel-) Tj T* (lation costs \\(25\\) \\200) Tj 0 -40 Td (Next paragraph) Tj ET']));
    expect(t).toBe('Visits are short\nA cancellation costs (25) €\n\nNext paragraph');
  });

  it('leaves out the header and the page number that repeat, and makes headings of larger lines', () => {
    const t = pdfToText(pdf([1, 2, 3].map((n) => line(780, 'ACME handbook') + line(700, `Chapter ${n}`, 20) + line(660, `The body of chapter ${n} says enough.`) + line(30, `Page ${n} of 3`))));
    expect(t).toBe([1, 2, 3].map((n) => `# Chapter ${n}\n\nThe body of chapter ${n} says enough.`).join('\n\n'));
  });

  it('reads the letters of a changed encoding and of a font table', () => {
    const own = '<< /Type /Font /Subtype /Type1 /Encoding << /Differences [1 /H /i /space /eacute /fi] >> >>';
    expect(pdfToText(pdf(['BT /F1 10 Tf <0102030405> Tj ET'], { font: own }))).toBe('Hi éfi');
    const table = '1 begincodespacerange <0000> <ffff> endcodespacerange 1 beginbfchar <0001> <0054> endbfchar 2 beginbfrange <0002> <0004> <0061> <0005> <0006> [<0078> <00660069>] endbfrange';
    const type0 = '<< /Type /Font /Subtype /Type0 /Encoding /Identity-H /DescendantFonts [<< /DW 500 /W [1 [600 500]] >>] /ToUnicode 4 0 R >>';
    expect(pdfToText(pdf(['BT /F1 10 Tf <000100020003000400050006> Tj ET'], { font: type0, more: stream(4, table) }))).toBe('Tabcxfi');
  });

  it('reads objects packed in a stream, a form drawn on the page, and skips an image in the page', () => {
    const first = 13;
    const a = '<< /Type /Catalog /Pages 2 0 R >> ';
    const b = '<< /Type /Pages /Kids [10 0 R] /Resources << /Font << /F1 3 0 R >> /XObject << /X 5 0 R >> >> >> ';
    const head = `1 0 2 ${a.length}`.padEnd(first);
    const z = deflateSync(Buffer.from(head + a + b)).toString('latin1');
    const f = Buffer.from(
      `%PDF-1.5\n${stream(8, z, `/Type /ObjStm /N 2 /First ${first} /Filter /FlateDecode`)}${obj(3, '<< /Type /Font /Subtype /Type1 >>')}${stream(5, line(0, 'In a form'), '/Type /XObject /Subtype /Form /Matrix [1 0 0 1 0 500]')}` +
        `${obj(10, '<< /Type /Page /Parent 2 0 R /Contents [11 0 R] >>')}${stream(11, `BI /W 2 /H 2 ID \x01(\x02 Tj EI\n/X Do ${line(488, 'On the page')}`)}trailer << /Root 1 0 R >>`,
      'latin1',
    );
    expect(pdfToText(f)).toBe('In a form\nOn the page');
  });

  it('says why there is no text', () => {
    expect(() => pdfToText(Buffer.from('<html>'))).toThrow('it is not a PDF file');
    expect(() => pdfToText(Buffer.from('%PDF-1.4 cut'))).toThrow('no pages');
    expect(() => pdfToText(pdf(['q 100 0 0 100 0 0 cm Q']))).toThrow(/a scan\?/);
    expect(() => pdfToText(pdf([line(700, 'x')], { trailer: '/Encrypt 9 0 R' }))).toThrow(/encrypted/);
    const mute = '<< /Type /Font /Subtype /Type0 /Encoding /Identity-H /DescendantFonts [<< /DW 500 >>] >>';
    expect(() => pdfToText(pdf(['BT /F1 10 Tf <00010002> Tj ET'], { font: mute }))).toThrow(/do not say which letters/);
  });

  it('a file made to hurt ends quickly: pages that contain themselves, deep nesting, a stream that unpacks to a lot', () => {
    const t0 = Date.now();
    const loop = `%PDF-1.4\n${obj(1, '<< /Pages 2 0 R >>')}${obj(2, '<< /Kids [2 0 R 2 0 R] >>')}trailer << /Root 1 0 R >>`;
    expect(() => pdfToText(Buffer.from(loop))).toThrow('no pages');
    expect(() => pdfToText(Buffer.from(`%PDF-1.4\n${obj(1, '['.repeat(100_000))}`))).toThrow('nested too deeply');
    const bomb = deflateSync(Buffer.alloc(80 * 1024 * 1024, 32)).toString('latin1');
    expect(() => pdfToText(pdf([bomb], { contentDict: '/Filter /FlateDecode' }))).toThrow(/unpacks to more than 64 MB/);
    // a form that draws itself
    const self = `%PDF-1.4\n${obj(1, '<< /Pages 2 0 R >>')}${obj(2, '<< /Kids [10 0 R] /Resources << /Font << /F1 3 0 R >> /XObject << /X 5 0 R >> >> >>')}${obj(3, '<< /Subtype /Type1 >>')}${stream(5, `${line(0, 'a')}/X Do /X Do`, '/Subtype /Form')}${obj(10, '<< /Contents 11 0 R >>')}${stream(11, '/X Do')}trailer << /Root 1 0 R >>`;
    expect(pdfToText(Buffer.from(self, 'latin1'))).toMatch(/^a/);
    expect(Date.now() - t0).toBeLessThan(5000);
  });
});
