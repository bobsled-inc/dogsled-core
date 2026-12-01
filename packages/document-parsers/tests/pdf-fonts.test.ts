import { describe, expect, it } from 'vitest';
import { deflateSync } from 'node:zlib';

import { pdfParser } from '../src/index.js';
import type { ParseError, ParsedDocument } from '../src/index.js';
import { parseToUnicodeCMap } from '../src/parsers/pdf-cmap.js';
import { findFontSwitches, resolveContentStreamFonts } from '../src/parsers/pdf-fonts.js';
import type { PdfFont } from '../src/parsers/pdf-fonts.js';
import {
  findObjectHeaders,
  newFontWork,
  ownerObjectNumber,
  PDF_FONT_WORK_LIMITS,
  PdfObjects,
} from '../src/parsers/pdf-objects.js';
import type { PdfDecodedStream } from '../src/parsers/pdf-objects.js';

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

  it('reads a wide range in a composite font and skips deeply nested objects', async () => {
    const wideCMap = toUnicodeCMap(
      '1 beginbfrange <00000000> <ffffffff> <0041> endbfrange',
      '<00000000> <ffffffff>'
    );
    const pdf = onePagePdf(`BT /F1 12 Tf <00000001> Tj ET`, '/F1 5 0 R', {
      5: '<< /Type /Font /Subtype /Type0 /Encoding /Identity-H /ToUnicode 6 0 R >>',
      6: { dict: '', stream: wideCMap },
      8: `${'<< /A '.repeat(40)}1`,
    });

    expect(await parseText(pdf)).toBe('B');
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

  it('matches the codespace of a composite font byte by byte', async () => {
    const cmap = toUnicodeCMap(
      '2 beginbfchar <10> <005A> <8210> <0057> endbfchar',
      '<00> <7f> <8140> <9ffc>'
    );
    const pdf = onePagePdf(`BT /F1 12 Tf <10821010> Tj ET`, '/F1 5 0 R', {
      5: '<< /Type /Font /Subtype /Type0 /Encoding /Identity-H /ToUnicode 6 0 R >>',
      6: { dict: '', stream: cmap },
    });

    expect(await parseText(pdf)).toBe('ZZZ');
  });

  it('reads a simple font one byte per code when its map declares a two-byte codespace', async () => {
    const cmap = toUnicodeCMap('1 beginbfrange <20> <7e> <0020> endbfrange', '<0000> <FFFF>');
    const pdf = onePagePdf('BT /F1 12 Tf (Hello world) Tj ET', '/F1 5 0 R', {
      5: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding /ToUnicode 6 0 R >>',
      6: { dict: '', stream: cmap },
    });

    expect(await parseText(pdf)).toBe('Hello world');
  });

  it.each([
    ['a simple font', SIMPLE_FONT, hex(shifted('Mapped'))],
    ['a composite font', COMPOSITE_FONT, hex(glyphs('2026'), 2)],
  ])(
    'uses the font at the TJ operator after an earlier array, with %s',
    async (_label, font, shown) => {
      const pdf = onePagePdf(
        `BT /F1 12 Tf ${shown} Tj ET [3 3] 0 d BT /F2 12 Tf [(Plain) -250 (text)] TJ ET`,
        '/F1 5 0 R /F2 10 0 R',
        {
          5: font,
          6: { dict: '', stream: SHIFTED_CMAP },
          8: DESCENDANT_FONT,
          9: { dict: '', stream: COMPOSITE_CMAP },
          10: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
        }
      );

      expect((await parseText(pdf)).split('\n')).toContain('Plaintext');
    }
  );

  it('keeps the last version of updated objects, plain or in an object stream', async () => {
    const wrongCMap = toUnicodeCMap('1 beginbfrange <00> <ff> <00C0> endbfrange');
    const original = onePagePdf(`BT /F1 12 Tf ${hex(shifted('Updated'))} Tj ET`, '/F1 5 0 R', {
      5: '<< /Type /Font /Subtype /TrueType /ToUnicode 6 0 R >>',
      6: { dict: '', stream: wrongCMap },
    });
    const cmapUpdate = buildPdf({ 6: { dict: '', stream: SHIFTED_CMAP } }).slice(9);
    expect(await parseText(new Uint8Array(Buffer.concat([original, cmapUpdate])))).toBe('Updated');

    const stored = '<< /Type /Font /Subtype /TrueType /ToUnicode 16 0 R >>';
    const fontUpdate = buildPdf({
      16: { dict: '', stream: SHIFTED_CMAP },
      17: { dict: '/Type /ObjStm /N 1 /First 4', stream: stream(`5 0\n${stored}`) },
    }).slice(9);
    expect(await parseText(new Uint8Array(Buffer.concat([original, fontUpdate])))).toBe('Updated');
  });

  it('drops unreadable runs and keeps the readable text of the same PDF', async () => {
    const noMap =
      '<< /Type /Font /Subtype /Type0 /Encoding /Identity-H /DescendantFonts [8 0 R] >>';
    const body = hex(
      [...'UNREADABLEBODYTEXTWITHOUTAMAP'].map((char) => char.charCodeAt(0) - 0x40),
      2
    );
    const pdf = onePagePdf(
      `BT /F1 18 Tf (Annual report 2026) Tj /F2 10 Tf ${body} Tj ` +
        `/F3 10 Tf <f095> Tj /F1 10 Tf (Contact us) Tj ET`,
      '/F1 10 0 R /F2 7 0 R /F3 11 0 R',
      {
        7: noMap,
        8: DESCENDANT_FONT,
        10: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
        11: '<< /Type /Font /Subtype /Type0 /Encoding /Identity-H /ToUnicode 12 0 R >>',
        12: {
          dict: '',
          stream: toUnicodeCMap('1 beginbfchar <f095> <F095> endbfchar', '<0000> <ffff>'),
        },
      }
    );

    expect(await parseText(pdf)).toBe('Annual report 2026\nContact us');
  });
});

/** Runs font resolution on an uncompressed PDF and returns the work it did. */
function inspectFonts(pdf: string) {
  const headers = findObjectHeaders(pdf);
  const streams: PdfDecodedStream[] = [];
  const ranges: [number, number][] = [];
  for (const match of pdf.matchAll(/stream\n([\s\S]*?)\nendstream/g)) {
    const start = match.index + 'stream\n'.length;
    ranges.push([start, start + match[1]!.length]);
    streams.push({
      text: match[1]!,
      objectNumber: ownerObjectNumber(headers, start),
      filePosition: start,
    });
  }
  const work = newFontWork();
  const fonts = resolveContentStreamFonts(pdf, headers, ranges, streams, work);
  return { fonts, work };
}

const obj = (num: number, body: string): string => `${num} 0 obj\n${body}\nendobj\n`;
const rawStream = (num: number, data: string): string =>
  obj(num, `<< /Length ${data.length} >>\nstream\n${data}\nendstream`);
const PLAIN_CMAP = 'begincmap 1 beginbfchar <41> <0041> endbfchar endcmap';

describe('pdf font work limits', () => {
  it('caps the number of indexed objects', () => {
    const headers = findObjectHeaders(
      '1 0 obj '.repeat(PDF_FONT_WORK_LIMITS.maxIndexedObjects + 5)
    );
    expect(headers).toHaveLength(PDF_FONT_WORK_LIMITS.maxIndexedObjects);
  });

  it('stops long reference chains and caps container sizes', () => {
    let pdf = '%PDF-1.7\n';
    for (let i = 1; i <= 20; i += 1) pdf += obj(i, `${i + 1} 0 R`);
    pdf += obj(21, '7');
    pdf += obj(30, `[${'0 '.repeat(10_000)}]`);
    const objects = new PdfObjects(pdf, findObjectHeaders(pdf), [], [], newFontWork());

    expect(objects.resolve({ kind: 'ref', objectNumber: 1 })).toBeUndefined();
    expect(objects.resolve({ kind: 'ref', objectNumber: 10 })).toEqual({
      kind: 'number',
      value: 7,
    });
    const array = objects.get(30);
    expect(array.kind === 'array' && array.items.length).toBe(
      PDF_FONT_WORK_LIMITS.maxContainerItems
    );
  });

  it('lexes each object only up to the next object header', () => {
    let pdf = '%PDF-1.7\n';
    for (let i = 0; i < 2_000; i += 1) pdf += `${100_000 + i} 0 obj << /Type /Page %`;
    const { work } = inspectFonts(pdf);

    expect(work.pagesVisited).toBe(2_000);
    expect(work.lexedChars).toBeLessThan(pdf.length * 2);
  });

  it('survives Parent loops and forms that draw themselves', () => {
    const pdf =
      '%PDF-1.7\n' +
      obj(2, '<< /Type /Pages /Parent 3 0 R >>') +
      obj(3, '<< /Type /Pages /Parent 2 0 R >>') +
      obj(4, '<< /Type /Page /Parent 2 0 R /Contents 5 0 R >>') +
      obj(6, '<< /Type /Page /Resources << /XObject << /X 7 0 R >> >> /Contents 5 0 R >>') +
      obj(
        7,
        '<< /Type /XObject /Subtype /Form /Resources << /XObject << /X 7 0 R >> >> /Length 0 >>'
      );
    const { fonts, work } = inspectFonts(pdf);

    expect(work.pagesVisited).toBe(2);
    expect(work.formsVisited).toBe(1);
    expect(fonts.get(5)?.fonts.size).toBe(0);
  });

  it('builds one font map for pages that share a large font dictionary', () => {
    let fontDict = '';
    for (let i = 0; i < 2_000; i += 1) fontDict += `/F${i} 4 0 R `;
    let pdf =
      '%PDF-1.7\n' +
      rawStream(5, PLAIN_CMAP) +
      obj(4, '<< /Type /Font /Subtype /Type1 /ToUnicode 5 0 R >>') +
      obj(3, `<< ${fontDict}>>`) +
      obj(2, '<< /Font 3 0 R >>');
    for (let page = 0; page < 1_000; page += 1) {
      pdf += obj(1_000 + page, `<< /Type /Page /Resources 2 0 R /Contents ${5_000 + page} 0 R >>`);
    }
    const { fonts, work } = inspectFonts(pdf);

    expect(work.pagesVisited).toBe(1_000);
    expect(work.fontMapEntries).toBe(1_024);
    expect(fonts.get(5_000)?.fonts).toBe(fonts.get(5_999)?.fonts);
  });

  it('parses a CMap shared by many fonts once, within the entry budget', () => {
    const wide = '<0000> <ffff> <0041>\n'.repeat(200);
    let fontDict = '';
    let pdf = '%PDF-1.7\n' + rawStream(5, `begincmap 200 beginbfrange\n${wide}endbfrange endcmap`);
    for (let i = 0; i < 200; i += 1) {
      pdf += obj(100 + i, '<< /Type /Font /Subtype /Type0 /ToUnicode 5 0 R >>');
      fontDict += `/F${i} ${100 + i} 0 R `;
    }
    pdf += obj(2, `<< /Type /Page /Resources << /Font << ${fontDict}>> >> /Contents 9 0 R >>`);
    const { fonts, work } = inspectFonts(pdf);

    expect(fonts.get(9)?.fonts.size).toBe(200);
    expect(work.cmapEntries).toBe(PDF_FONT_WORK_LIMITS.maxCMapEntries);
  });

  it('caps codespace ranges, target lengths and invalid code lengths', () => {
    const codespace = parseToUnicodeCMap(
      `begincodespacerange ${'<01> <01> '.repeat(1_000)}endcodespacerange`,
      newFontWork()
    );
    expect(codespace.codespace).toHaveLength(16);

    const target = parseToUnicodeCMap(
      `beginbfchar <41> <${'0041'.repeat(1_000)}> endbfchar`,
      newFontWork()
    );
    expect(target.unicode.values().next().value).toHaveLength(256);

    const work = newFontWork();
    const invalid = parseToUnicodeCMap(
      `beginbfrange ${'<0000000000> <000000ffff> <0041>\n'.repeat(1_000)}endbfrange`,
      work
    );
    expect(invalid.unicode.size).toBe(0);
    expect(work.cmapEntries).toBe(1_000);

    const open = parseToUnicodeCMap(
      `beginbfrange ${'<00> <00> ['.repeat(20_000)}endbfrange`,
      newFontWork()
    );
    expect(open.unicode.size).toBe(0);
  });

  it('caps saved graphics states', () => {
    const font = { composite: false, codespace: [], unicode: new Map() } satisfies PdfFont;
    const content = `${'q '.repeat(300)}/F1 12 Tf ${'Q '.repeat(300)}`;
    const { switches } = findFontSwitches(content, new Map([['F1', font]]), undefined);

    expect(switches).toHaveLength(1 + 1 + 256);
  });
});
