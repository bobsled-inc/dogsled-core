import { describe, expect, it } from 'vitest';
import { deflateSync } from 'node:zlib';

import { pdfParser } from '../src/index.js';
import type { ParseError, ParsedDocument } from '../src/index.js';
import { createPdfParser, PDF_SECURITY_LIMITS } from '../src/parsers/pdf.js';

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
  expect(result).toMatchObject({ status: 'parsed', parserVersion: 'pdf:2.0.0' });
  return (result as ParsedDocument).text;
}

const flat = (text: string): string => text.replace(/\s+/g, ' ').trim();
const HELVETICA = '/F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';

/** One page whose content stream is stored with `filter` (already encoded). */
function filteredPdf(encoded: Buffer, filter: string): Uint8Array {
  return new Uint8Array(
    Buffer.concat([
      Buffer.from(
        [
          '%PDF-1.4',
          '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
          '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
          `3 0 obj << /Type /Page /Parent 2 0 R /Resources << /Font << ${HELVETICA} >> >> /Contents 4 0 R >> endobj`,
          `4 0 obj << /Length ${encoded.byteLength} /Filter ${filter} >> stream`,
          '',
        ].join('\n'),
        'latin1'
      ),
      encoded,
      Buffer.from('\nendstream endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n', 'latin1'),
    ])
  );
}

function ascii85(bytes: Buffer): Buffer {
  let out = '';
  for (let offset = 0; offset < bytes.byteLength; offset += 4) {
    const group = bytes.subarray(offset, offset + 4);
    let value = 0;
    for (let i = 0; i < 4; i += 1) value = value * 256 + (group[i] ?? 0);
    if (group.byteLength === 4 && value === 0) {
      out += 'z';
      continue;
    }
    const digits: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      digits.unshift(String.fromCharCode(33 + (value % 85)));
      value = Math.floor(value / 85);
    }
    out += digits.slice(0, group.byteLength + 1).join('');
  }
  return Buffer.from(`${out}~>`, 'latin1');
}

/** Pages with one line of plain text each. */
function plainPages(lines: readonly string[]): Uint8Array {
  const objects: Record<number, PdfObject> = {
    1: '<< /Type /Catalog /Pages 2 0 R >>',
    2: `<< /Type /Pages /Kids [${lines.map((_, i) => `${10 + i * 2} 0 R`).join(' ')}] /Count ${lines.length} >>`,
  };
  lines.forEach((line, i) => {
    objects[10 + i * 2] =
      `<< /Type /Page /Parent 2 0 R /Resources << /Font << ${HELVETICA} >> >> /Contents ${11 + i * 2} 0 R >>`;
    objects[11 + i * 2] = { dict: '', stream: stream(`BT /F1 12 Tf 72 720 Td (${line}) Tj ET`) };
  });
  return buildPdf(objects);
}

describe('pdfParser stream filters', () => {
  const content = Buffer.from('BT /F1 12 Tf 72 720 Td (Filtered page text) Tj ET', 'latin1');

  it.each([
    ['/FlateDecode', deflateSync(content)],
    ['[ /ASCII85Decode /FlateDecode ]', ascii85(deflateSync(content))],
    ['/ASCII85Decode', ascii85(content)],
    ['[ /ASCIIHexDecode ]', Buffer.from(`${content.toString('hex')}>`, 'latin1')],
    [
      '/RunLengthDecode',
      Buffer.concat([Buffer.from([content.byteLength - 1]), content, Buffer.from([128])]),
    ],
  ])('reads a content stream stored with %s', async (filter, encoded) => {
    expect(flat(await parseText(filteredPdf(encoded, filter)))).toBe('Filtered page text');
  });
});

describe('pdfParser text', () => {
  it('reads pages in order with word spaces and line breaks', async () => {
    const pdf = buildPdf({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>',
      3: `<< /Type /Page /Parent 2 0 R /Resources << /Font << ${HELVETICA} >> >> /Contents 4 0 R >>`,
      4: {
        dict: '',
        stream: stream(
          'BT /F1 12 Tf 72 720 Td (Quarterly) Tj 80 0 Td (results) Tj ET ' +
            'BT /F1 12 Tf 72 700 Td [(Second) -3000 (line)] TJ ET'
        ),
      },
      5: `<< /Type /Page /Parent 2 0 R /Resources << /Font << ${HELVETICA} >> >> /Contents 6 0 R >>`,
      6: { dict: '', stream: stream('BT /F1 12 Tf 72 720 Td (Page two) Tj ET') },
    });

    const text = await parseText(pdf);
    expect(text.split(/\n+/).map(flat)).toEqual(['Quarterly results', 'Second line', 'Page two']);
  });

  it('applies a ToUnicode map with bfchar and bfrange entries for a simple subset font', async () => {
    const pdf = onePagePdf(
      `BT /F1 12 Tf 72 720 Td ${hex(shifted('Acme Widgets sold 4,217 units in 2026'))} Tj ET`,
      '/F1 5 0 R',
      { 5: SIMPLE_FONT, 6: { dict: '', stream: SHIFTED_CMAP } }
    );

    expect(flat(await parseText(pdf))).toBe('Acme Widgets sold 4,217 units in 2026');
  });

  it('applies a ToUnicode map for a composite Identity-H font with two-byte codes', async () => {
    const pdf = onePagePdf(
      `BT /F2 10 Tf 72 700 Td ${hex(glyphs('Quarterly revenue 2026'), 2)} Tj ET`,
      '/F2 7 0 R',
      { 7: COMPOSITE_FONT, 8: DESCENDANT_FONT, 9: { dict: '', stream: COMPOSITE_CMAP } }
    );

    expect(flat(await parseText(pdf))).toBe('Quarterly revenue 2026');
  });

  it('reads a simple font one byte per code when its map declares a two-byte codespace', async () => {
    const cmap = toUnicodeCMap('1 beginbfrange <20> <7e> <0020> endbfrange', '<0000> <FFFF>');
    const pdf = onePagePdf('BT /F1 12 Tf 72 720 Td (Hello world) Tj ET', '/F1 5 0 R', {
      5: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding /ToUnicode 6 0 R >>',
      6: { dict: '', stream: cmap },
    });

    expect(flat(await parseText(pdf))).toBe('Hello world');
  });

  it('uses the right font for text shown after a dash array', async () => {
    const pdf = onePagePdf(
      `BT /F1 12 Tf 72 720 Td ${hex(shifted('Mapped'))} Tj ET [3 3] 0 d ` +
        'BT /F2 12 Tf 72 700 Td [(Plain) -250 (text)] TJ ET',
      '/F1 5 0 R /F2 10 0 R',
      {
        5: SIMPLE_FONT,
        6: { dict: '', stream: SHIFTED_CMAP },
        10: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
      }
    );

    expect(flat(await parseText(pdf))).toBe('Mapped Plain text');
  });

  it('reads the last version of an object changed by an incremental update', async () => {
    const wrongCMap = toUnicodeCMap('1 beginbfrange <00> <ff> <00C0> endbfrange');
    const original = onePagePdf(
      `BT /F1 12 Tf 72 720 Td ${hex(shifted('Updated'))} Tj ET`,
      '/F1 5 0 R',
      {
        5: '<< /Type /Font /Subtype /TrueType /BaseFont /ABCDEF+InventedSans /ToUnicode 6 0 R >>',
        6: { dict: '', stream: wrongCMap },
      }
    );
    const update = buildPdf({ 6: { dict: '', stream: SHIFTED_CMAP } }).slice(9);

    expect(flat(await parseText(new Uint8Array(Buffer.concat([original, update]))))).toBe(
      'Updated'
    );
  });

  it('keeps a readable title and drops body text whose font has no Unicode map', async () => {
    const noMap =
      '<< /Type /Font /Subtype /Type0 /BaseFont /MNOPQR+Invented /Encoding /Identity-H /DescendantFonts [8 0 R] >>';
    const body = hex(
      [...'UNREADABLEBODYTEXTWITHOUTAMAP'].map((char) => char.charCodeAt(0) - 0x40),
      2
    );
    const pdf = onePagePdf(
      `BT /F1 18 Tf 72 720 Td (Annual report 2026) Tj ET BT /F2 10 Tf 72 700 Td ${body} Tj ET`,
      '/F1 10 0 R /F2 7 0 R',
      { 7: noMap, 8: DESCENDANT_FONT, 10: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>' }
    );

    expect(flat(await parseText(pdf))).toBe('Annual report 2026');
  });

  it('reports a PDF with no readable text, only text in fonts without a Unicode map', async () => {
    const codes = [...'NOREADABLEUNICODEMAPINTHISFONT'].map((char) => char.charCodeAt(0) - 0x40);
    const pdf = onePagePdf(`BT /F1 12 Tf 72 720 Td ${hex(codes, 2)} Tj ET`, '/F1 7 0 R', {
      7: '<< /Type /Font /Subtype /Type0 /BaseFont /MNOPQR+Invented /Encoding /Identity-H /DescendantFonts [8 0 R] >>',
      8: DESCENDANT_FONT,
    });

    const result = (await pdfParser.parse(pdf, baseOpts)) as ParseError;
    expect(result).toMatchObject({ status: 'error', errorCode: 'unsupported_format' });
    expect(result.message).toMatch(/no Unicode map/);
  });

  it('returns empty text for a page with no text, such as a scan', async () => {
    const pdf = buildPdf({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /Resources << /XObject << /Im1 5 0 R >> >> /Contents 4 0 R >>',
      4: { dict: '', stream: stream('q 612 0 0 792 0 0 cm /Im1 Do Q') },
      5: {
        dict: '/Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceGray /BitsPerComponent 8',
        stream: Buffer.from([0, 255, 255, 0]),
      },
    });

    const result = (await pdfParser.parse(pdf, baseOpts)) as ParsedDocument;
    expect(result).toMatchObject({ status: 'parsed', text: '', metadata: { pageCount: 1 } });
  });
});

describe('pdfParser refusals and limits', () => {
  it('refuses input without a PDF header and damaged structure as corrupt', async () => {
    const notPdf = await pdfParser.parse(new TextEncoder().encode('hello'), baseOpts);
    expect(notPdf).toMatchObject({ status: 'error', errorCode: 'corrupt_input' });

    const damaged = await pdfParser.parse(
      new TextEncoder().encode('%PDF-1.7\n1 0 obj << /Type /Catalog'),
      baseOpts
    );
    expect(damaged).toMatchObject({ status: 'error', errorCode: 'corrupt_input' });
  });

  it('refuses encrypted PDFs', async () => {
    const pdf = Buffer.concat([
      Buffer.from(plainPages(['Secret'])),
      Buffer.from('trailer << /Root 1 0 R /Encrypt 99 0 R >>\n%%EOF\n', 'latin1'),
    ]);

    const result = await pdfParser.parse(new Uint8Array(pdf), baseOpts);
    expect(result).toMatchObject({ status: 'error', errorCode: 'encrypted_input' });
  });

  it('refuses files above the configured size', async () => {
    const pdf = plainPages(['Small']);
    const result = await pdfParser.parse(pdf, { ...baseOpts, maxFileSizeBytes: 10 });
    expect(result).toMatchObject({ status: 'error', errorCode: 'file_too_large' });
  });

  it('stops at the page limit and the text limit', async () => {
    const pdf = plainPages(['First page', 'Second page']);

    const pages = await createPdfParser({ ...PDF_SECURITY_LIMITS, maxPages: 1 }).parse(
      pdf,
      baseOpts
    );
    expect(pages).toMatchObject({ status: 'error', errorCode: 'file_too_large' });
    expect((pages as ParseError).message).toContain('more than 1 pages');

    const text = await createPdfParser({ ...PDF_SECURITY_LIMITS, maxExtractedTextChars: 12 }).parse(
      pdf,
      baseOpts
    );
    expect(text).toMatchObject({ status: 'error', errorCode: 'file_too_large' });
    expect((text as ParseError).message).toContain('12-character limit');
  });

  it('stops a document at the time limit, and the next document still parses', async () => {
    const pdf = plainPages(['After the limit']);
    const started = performance.now();
    const slow = await createPdfParser({
      ...PDF_SECURITY_LIMITS,
      timeoutMs: 1,
      timeoutMsPerMb: 0,
    }).parse(pdf, baseOpts);

    expect(slow).toMatchObject({ status: 'error', errorCode: 'file_too_large' });
    expect((slow as ParseError).message).toContain('1 ms time limit');
    expect(performance.now() - started).toBeLessThan(PDF_SECURITY_LIMITS.timeoutMs);
    expect(flat(await parseText(pdf))).toBe('After the limit');
  });

  it('stops a document at the memory limits, and the next document still parses', async () => {
    const pdf = plainPages(['After the limit']);
    const objects: Record<number, PdfObject> = {
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: `<< /Type /Page /Parent 2 0 R /Resources << /Font << ${HELVETICA} >> >> /Contents 4 0 R /Annots 5 0 R >>`,
      4: { dict: '', stream: stream('BT /F1 12 Tf 72 720 Td (Notes) Tj ET') },
    };
    const notes: string[] = [];
    for (let i = 0; i < 40_000; i += 1) {
      objects[10 + i] =
        '<< /Type /Annot /Subtype /FreeText /Rect [0 0 10 10] /Contents (note) /DA (/Helv 9 Tf) >>';
      notes.push(`${10 + i} 0 R`);
    }
    objects[5] = `[${notes.join(' ')}]`;
    const heavy = buildPdf(objects);

    const heap = await createPdfParser({ ...PDF_SECURITY_LIMITS, maxWorkerHeapMb: 1 }).parse(
      heavy,
      baseOpts
    );
    expect(heap).toMatchObject({ status: 'error', errorCode: 'file_too_large' });
    expect((heap as ParseError).message).toContain('64 MB memory limit');

    const growth = await createPdfParser({ ...PDF_SECURITY_LIMITS, maxMemoryGrowthMb: 0 }).parse(
      pdf,
      baseOpts
    );
    expect(growth).toMatchObject({ status: 'error', errorCode: 'file_too_large' });
    expect((growth as ParseError).message).toContain('memory limit');
    expect(flat(await parseText(pdf))).toBe('After the limit');
  });
});
