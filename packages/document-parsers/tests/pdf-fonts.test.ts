import { describe, expect, it } from 'vitest';
import { deflateSync } from 'node:zlib';

import { pdfParser } from '../src/index.js';
import type { ParseError, ParsedDocument } from '../src/index.js';

const baseOpts = { sourceUri: 'file:test.pdf', contentHash: 'abc123' };

type PdfObject = string | { readonly dict: string; readonly stream: Buffer };

function buildPdf(objects: Record<number, PdfObject>): Uint8Array {
  const parts: Buffer[] = [Buffer.from('%PDF-1.7\n', 'latin1')];
  for (const [num, object] of Object.entries(objects)) {
    if (typeof object === 'string') {
      parts.push(Buffer.from(`${num} 0 obj\n${object}\nendobj\n`, 'latin1'));
      continue;
    }
    const body = deflateSync(object.stream);
    parts.push(
      Buffer.from(
        `${num} 0 obj\n<< ${object.dict} /Length ${body.byteLength} /Filter /FlateDecode >>\nstream\n`,
        'latin1'
      ),
      body,
      Buffer.from('\nendstream\nendobj\n', 'latin1')
    );
  }
  parts.push(Buffer.from('trailer << /Root 1 0 R >>\n%%EOF\n', 'latin1'));
  return new Uint8Array(Buffer.concat(parts));
}

function stream(text: string): Buffer {
  return Buffer.from(text, 'latin1');
}

function hex(codes: readonly number[], width = 1): string {
  return `<${codes.map((code) => code.toString(16).padStart(width * 2, '0')).join('')}>`;
}

function utf16Hex(text: string): string {
  return [...text]
    .flatMap((char) => {
      const units: string[] = [];
      for (let i = 0; i < char.length; i += 1) units.push(char.charCodeAt(i).toString(16));
      return units;
    })
    .map((unit) => unit.padStart(4, '0'))
    .join('');
}

function toUnicodeCMap(body: string, codespace = '<00> <FF>'): Buffer {
  return stream(
    [
      '/CIDInit /ProcSet findresource begin',
      '12 dict begin',
      'begincmap',
      '/CMapName /Invented-UTF16 def',
      `1 begincodespacerange ${codespace} endcodespacerange`,
      body,
      'endcmap',
      'CMapName currentdict /CMap defineresource pop',
      'end end',
    ].join('\n')
  );
}

/** A subset font whose code for every character is its Unicode value minus 29. */
const SHIFT = 29;
const shifted = (text: string): number[] => [...text].map((char) => char.charCodeAt(0) - SHIFT);
const SHIFTED_CMAP = toUnicodeCMap(
  [
    '2 beginbfchar',
    `<03> <0020>`,
    `<0f> <002C>`,
    'endbfchar',
    '3 beginbfrange',
    '<13> <1c> <0030>',
    '<24> <3d> <0041>',
    '<44> <5d> <0061>',
    'endbfrange',
  ].join('\n')
);
const SIMPLE_FONT =
  '<< /Type /Font /Subtype /TrueType /BaseFont /ABCDEF+InventedSans /FirstChar 3 /LastChar 93 /ToUnicode 6 0 R >>';

/** A composite font with two-byte glyph ids unrelated to the text. */
const GLYPHS = new Map<string, number>();
for (const [index, char] of [...'Quarterlyvnu'].entries()) GLYPHS.set(char, 0x0200 + index);
for (let digit = 0; digit <= 9; digit += 1) GLYPHS.set(String(digit), 0x0300 + digit);
GLYPHS.set(' ', 0x0400);
const glyphs = (text: string): number[] => [...text].map((char) => GLYPHS.get(char)!);
const COMPOSITE_CMAP = toUnicodeCMap(
  [
    `${[...'Quarterlyvnu'].length} beginbfchar`,
    ...[...'Quarterlyvnu'].map((char) => `${hex([GLYPHS.get(char)!], 2)} <${utf16Hex(char)}>`),
    'endbfchar',
    '2 beginbfrange',
    '<0300> <0309> <0030>',
    '<0400> <0400> [<0020>]',
    'endbfrange',
  ].join('\n'),
  '<0000> <FFFF>'
);
const COMPOSITE_FONT =
  '<< /Type /Font /Subtype /Type0 /BaseFont /GHIJKL+InventedSerif /Encoding /Identity-H /DescendantFonts [8 0 R] /ToUnicode 9 0 R >>';
const DESCENDANT_FONT =
  '<< /Type /Font /Subtype /CIDFontType2 /BaseFont /GHIJKL+InventedSerif /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> >>';

function onePagePdf(content: string, fonts: string, extra: Record<number, PdfObject>): Uint8Array {
  return buildPdf({
    1: '<< /Type /Catalog /Pages 2 0 R >>',
    2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    3: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << ${fonts} >> >> /Contents 4 0 R >>`,
    4: { dict: '', stream: stream(content) },
    ...extra,
  });
}

async function parseText(pdf: Uint8Array): Promise<string> {
  const result = await pdfParser.parse(pdf, baseOpts);
  expect(result.status).toBe('parsed');
  return (result as ParsedDocument).text;
}

describe('pdfParser font Unicode maps', () => {
  it('applies a ToUnicode map with bfchar and bfrange entries for a simple subset font', async () => {
    const pdf = onePagePdf(
      `BT /F1 12 Tf 72 720 Td ${hex(shifted('Acme Widgets sold 4,217 units in 2026'))} Tj ` +
        `0 -14 Td [${hex(shifted('Invented'))} -250 ${hex(shifted(' report'))}] TJ ET`,
      '/F1 5 0 R',
      { 5: SIMPLE_FONT, 6: { dict: '', stream: SHIFTED_CMAP } }
    );

    const text = await parseText(pdf);
    expect(text).toContain('Acme Widgets sold 4,217 units in 2026');
    expect(text).toContain('Invented report');
  });

  it('applies a ToUnicode map for a composite Identity-H font with two-byte codes', async () => {
    const pdf = onePagePdf(
      `BT /F2 10 Tf 72 700 Td ${hex(glyphs('Quarterly revenue 2026'), 2)} Tj ET`,
      '/F2 7 0 R',
      { 7: COMPOSITE_FONT, 8: DESCENDANT_FONT, 9: { dict: '', stream: COMPOSITE_CMAP } }
    );

    expect(await parseText(pdf)).toBe('Quarterly revenue 2026');
  });

  it('finds fonts and inherited resources stored in a compressed object stream', async () => {
    const stored = ['<< /Font << /F1 5 0 R >> >>', SIMPLE_FONT];
    const header = `10 0 5 ${stored[0]!.length + 1}`;
    const objectStream = stream(`${header}\n${stored.join('\n')}`);
    const pdf = buildPdf({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 /Resources 10 0 R >>',
      3: '<< /Type /Page /Parent 2 0 R /Contents [4 0 R] >>',
      4: {
        dict: '',
        stream: stream(`BT /F1 9 Tf ${hex(shifted('Stored in an object stream'))} Tj ET`),
      },
      6: { dict: '', stream: SHIFTED_CMAP },
      11: { dict: `/Type /ObjStm /N 2 /First ${header.length + 1}`, stream: objectStream },
    });

    expect(await parseText(pdf)).toBe('Stored in an object stream');
  });

  it('tracks font switches, saved graphics states and form XObject resources', async () => {
    const pdf = buildPdf({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R /F2 7 0 R >> /XObject << /Fm1 12 0 R >> >> /Contents 4 0 R >>',
      4: {
        dict: '',
        stream: stream(
          `BT /F1 12 Tf ${hex(shifted('Alpha'))} Tj ET q BT /F2 12 Tf ${hex(glyphs('2026'), 2)} Tj ET Q ` +
            `BT ${hex(shifted('Beta'))} Tj ET /Fm1 Do`
        ),
      },
      5: SIMPLE_FONT,
      6: { dict: '', stream: SHIFTED_CMAP },
      7: COMPOSITE_FONT,
      8: DESCENDANT_FONT,
      9: { dict: '', stream: COMPOSITE_CMAP },
      12: {
        dict: '/Type /XObject /Subtype /Form /BBox [0 0 100 100] /Resources << /Font << /F1 7 0 R >> >>',
        stream: stream(`BT /F1 8 Tf ${hex(glyphs('Quarter 9'), 2)} Tj ET`),
      },
    });

    const lines = (await parseText(pdf)).split('\n');
    expect(lines).toEqual(['Alpha', '2026', 'Beta', 'Quarter 9']);
  });

  it('reports a PDF whose fonts have no Unicode map and decode to control characters', async () => {
    const codes = [...'NOREADABLEUNICODEMAPINTHISFONT'].map((char) => char.charCodeAt(0) - 0x40);
    const pdf = onePagePdf(`BT /F1 12 Tf ${hex(codes)} Tj ET`, '/F1 5 0 R', {
      5: '<< /Type /Font /Subtype /Type1 /BaseFont /MNOPQR+InventedMono >>',
    });

    const result = (await pdfParser.parse(pdf, baseOpts)) as ParseError;
    expect(result.status).toBe('error');
    expect(result.errorCode).toBe('unsupported_format');
    expect(result.message).toMatch(/no Unicode map/);
  });

  it('keeps plain byte decoding when a font map is missing or unreadable', async () => {
    const content = 'BT /F1 12 Tf (Plain text) Tj /F2 12 Tf (More plain text) Tj ET';
    const pdf = onePagePdf(content, '/F1 5 0 R /F2 7 0 R', {
      5: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /ToUnicode 99 0 R >>',
      7: `<< /Type /Font /Subtype /Type1 /Widths ${'['.repeat(200)} >>`,
    });

    expect(await parseText(pdf)).toBe('Plain text\nMore plain text');
  });

  it('bounds the work for very wide ranges and deeply nested objects', async () => {
    const wideCMap = toUnicodeCMap(
      '1 beginbfrange <00000000> <ffffffff> <0041> endbfrange',
      '<00000000> <ffffffff>'
    );
    const pdf = onePagePdf(`BT /F1 12 Tf <00000001> Tj ET`, '/F1 5 0 R', {
      5: '<< /Type /Font /Subtype /Type0 /Encoding /Identity-H /ToUnicode 6 0 R >>',
      6: { dict: '', stream: wideCMap },
      8: `${'<< /A '.repeat(40)}1`,
    });

    const start = performance.now();
    expect(await parseText(pdf)).toBe('B');
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it('keeps the font across the content streams of one page', async () => {
    const pdf = buildPdf({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R >> >> /Contents [4 0 R 7 0 R] >>',
      4: { dict: '', stream: stream(`BT /F1 12 Tf ${hex(shifted('First'))} Tj`) },
      5: SIMPLE_FONT,
      6: { dict: '', stream: SHIFTED_CMAP },
      7: { dict: '', stream: stream(`${hex(shifted('Second'))} Tj ET`) },
    });

    expect(await parseText(pdf)).toBe('First\nSecond');
  });

  it('matches codespace ranges byte by byte', async () => {
    const cmap = toUnicodeCMap(
      '2 beginbfchar <10> <005A> <8210> <0057> endbfchar',
      '<00> <7f> <8140> <9ffc>'
    );
    const pdf = onePagePdf(`BT /F1 12 Tf <10821010> Tj ET`, '/F1 5 0 R', {
      5: '<< /Type /Font /Subtype /TrueType /ToUnicode 6 0 R >>',
      6: { dict: '', stream: cmap },
    });

    expect(await parseText(pdf)).toBe('Z\u0082ZZ');
  });

  it('bounds the work for shared and repeated wide CMaps', async () => {
    const wide = Array.from({ length: 200 }, () => '<0000> <ffff> <0041>').join('\n');
    const cmap = toUnicodeCMap(`200 beginbfrange\n${wide}\nendbfrange`, '<0000> <ffff>');
    const fonts: Record<number, PdfObject> = { 6: { dict: '', stream: cmap } };
    const names: string[] = [];
    for (let i = 0; i < 200; i += 1) {
      fonts[100 + i] = '<< /Type /Font /Subtype /Type0 /Encoding /Identity-H /ToUnicode 6 0 R >>';
      names.push(`/F${i} ${100 + i} 0 R`);
    }
    const pdf = onePagePdf(`BT /F7 12 Tf <0001> Tj ET`, names.join(' '), fonts);

    const start = performance.now();
    expect(await parseText(pdf)).toBe('B');
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it('scans long digit runs in linear time', async () => {
    const digits = '1'.repeat(200_000);
    const pdf = onePagePdf(`BT /F1 ${digits}x Tf (Plain) Tj ET`, '/F1 5 0 R', {
      5: `<< /Type /Font /Subtype /Type1 /Widths [${digits}x] >>`,
      9: `${digits}`,
    });

    const start = performance.now();
    expect(await parseText(pdf)).toBe('Plain');
    expect(performance.now() - start).toBeLessThan(1000);
  });
});
