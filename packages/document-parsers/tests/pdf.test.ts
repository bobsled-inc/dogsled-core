import { describe, expect, it } from 'vitest';
import { deflateSync } from 'node:zlib';

import { readFileSync } from 'node:fs';

import pdfWorkerSource from 'virtual:pdf-worker-source';

import { createDefaultRegistry, pdfParser } from '../src/index.js';
import type { ParseError, ParsedDocument } from '../src/index.js';
import { spawn } from 'node:child_process';

import { build } from 'esbuild';
import net from 'node:net';

import {
  pdfChildCommand,
  probeChildSupport,
  runPdfChild,
} from '../src/parsers/pdf-child-runner.js';
import {
  decodeResponse,
  encodeResponse,
  maxResponseBytes,
} from '../src/parsers/pdf-child-protocol.js';
import {
  createPdfParser,
  pdfParseConcurrency,
  PDF_SECURITY_LIMITS,
  validatePdfWorkerMessage,
} from '../src/parsers/pdf.js';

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
    const result = (await pdfParser.parse(pdf, baseOpts)) as ParsedDocument;
    expect(result.metadata['warnings']).toEqual([
      '26 characters in fonts with no Unicode map could not be read and were left out',
    ]);
  });

  it('gives no warning when every run is readable', async () => {
    const result = (await pdfParser.parse(plainPages(['One']), baseOpts)) as ParsedDocument;
    expect('warnings' in result.metadata).toBe(false);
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

    const heap = await createPdfParser({ ...PDF_SECURITY_LIMITS, maxHeapMb: 1 }).parse(
      heavy,
      baseOpts
    );
    expect(heap).toMatchObject({ status: 'error', errorCode: 'file_too_large' });
    expect((heap as ParseError).message).toContain('64 MB memory limit');

    const growth = await createPdfParser({ ...PDF_SECURITY_LIMITS, maxMemoryMb: 0 }).parse(
      pdf,
      baseOpts
    );
    expect(growth).toMatchObject({ status: 'error', errorCode: 'file_too_large' });
    expect((growth as ParseError).message).toContain('memory limit');
    expect(flat(await parseText(pdf))).toBe('After the limit');
  });
});

/** A page whose content stream is `content`, with Helvetica as /F1 and a form XObject /X. */
function layoutPdf(content: string, form = ''): Uint8Array {
  return buildPdf({
    1: '<< /Type /Catalog /Pages 2 0 R >>',
    2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    3: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << ${HELVETICA} >> /XObject << /X 5 0 R >> >> /Contents 4 0 R >>`,
    4: { dict: '', stream: stream(content) },
    5: {
      dict: `/Type /XObject /Subtype /Form /BBox [0 0 612 792] /Resources << /Font << ${HELVETICA} >> >>`,
      stream: stream(form),
    },
  });
}

describe('pdfParser layout', () => {
  it('separates text that pdf.js does not mark as a new line, such as a form or a stamp', async () => {
    const pdf = layoutPdf(
      'BT /F1 12 Tf 72 600 Td (Stream one) Tj ET q 1 0 0 1 0 -100 cm /X Do Q ' +
        'BT /F1 12 Tf 300 600 Td (Stamp) Tj ET',
      'BT /F1 12 Tf 72 600 Td (In form) Tj ET'
    );

    const text = await parseText(pdf);
    expect(text).not.toMatch(/oneIn|oneStamp|StampIn/);
    expect(text.split(/\s+/)).toEqual(['Stream', 'one', 'In', 'form', 'Stamp']);
  });

  it('keeps lines of a paragraph together and starts a paragraph at a larger gap', async () => {
    const pdf = layoutPdf(
      'BT /F1 12 Tf 14 TL 72 700 Td (First line) Tj T* (second line) Tj ET ' +
        'BT /F1 12 Tf 72 640 Td (Next paragraph) Tj ET'
    );

    expect(await parseText(pdf)).toBe('First line\nsecond line\n\nNext paragraph');
  });

  it('keeps double-spaced lines together and a raised footnote mark on its line', async () => {
    const pdf = layoutPdf(
      'BT /F1 12 Tf 24 TL 72 700 Td (First double spaced line) Tj T* (second double spaced line) Tj ' +
        'T* (third line) Tj T* (fourth line) Tj T* (fifth line) Tj ET ' +
        'BT /F1 12 Tf 72 500 Td (See the note) Tj 7.2 Ts ( 1) Tj 0 Ts ( for details) Tj ET'
    );

    expect(await parseText(pdf)).toBe(
      'First double spaced line\nsecond double spaced line\nthird line\nfourth line\nfifth line\n\nSee the note 1 for details'
    );
  });

  it('adds the text of comments, FreeText annotations and text and choice fields', async () => {
    const pdf = buildPdf({
      1: '<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [7 0 R 8 0 R] >> >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << ${HELVETICA} >> >> /Contents 4 0 R /Annots [5 0 R 6 0 R 7 0 R 8 0 R] >>`,
      4: { dict: '', stream: stream('BT /F1 12 Tf 72 720 Td (Page text) Tj ET') },
      5: '<< /Type /Annot /Subtype /Text /Rect [0 0 10 10] /Contents (Sticky comment) >>',
      6: '<< /Type /Annot /Subtype /FreeText /Rect [0 0 100 20] /Contents (Typed note) /DA (/Helv 9 Tf) >>',
      7: '<< /Type /Annot /Subtype /Widget /FT /Tx /T (name) /Rect [0 0 100 20] /V (Field value) >>',
      8: '<< /Type /Annot /Subtype /Widget /FT /Ch /T (choice) /Rect [0 0 100 20] /Opt [(First) (Second)] /V (Second) >>',
    });

    const text = await parseText(pdf);
    for (const part of ['Page text', 'Sticky comment', 'Typed note', 'Field value', 'Second']) {
      expect(text).toContain(part);
    }
  });
});

const CJK_FONTS =
  '/C1 << /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> >>] >>';

describe('pdfParser text in predefined CJK character maps', () => {
  it('reports a PDF whose only text needs a character map that is not shipped', async () => {
    const pdf = onePagePdf('BT /C1 12 Tf 72 700 Td <4E2D6587> Tj ET', CJK_FONTS, {});

    const result = (await pdfParser.parse(pdf, baseOpts)) as ParseError;
    expect(result).toMatchObject({ status: 'error', errorCode: 'unsupported_format' });
    expect(result.message).toContain('UniGB-UCS2-H');
  });

  it('keeps the readable text and warns about the missing text', async () => {
    const pdf = onePagePdf(
      'BT /F1 12 Tf 72 720 Td (Title) Tj ET BT /C1 12 Tf 72 700 Td <4E2D6587> Tj ET',
      `${HELVETICA} ${CJK_FONTS}`,
      {}
    );

    const result = (await pdfParser.parse(pdf, baseOpts)) as ParsedDocument;
    expect(result).toMatchObject({ status: 'parsed', text: 'Title' });
    expect(result.metadata['warnings']).toEqual([
      'Text in fonts that need the predefined character maps UniGB-UCS2-H is missing',
    ]);
  });

  it('lists both warnings when text is missing for both reasons', async () => {
    const noMap =
      '<< /Type /Font /Subtype /Type0 /BaseFont /MNOPQR+Invented /Encoding /Identity-H /DescendantFonts [8 0 R] >>';
    const body = hex(
      [...'UNREADABLEBODYTEXTWITHOUTAMAP'].map((char) => char.charCodeAt(0) - 0x40),
      2
    );
    const pdf = onePagePdf(
      `BT /F1 12 Tf 72 720 Td (Title) Tj ET BT /C1 12 Tf 72 700 Td <4E2D6587> Tj ET BT /F2 10 Tf 72 680 Td ${body} Tj ET`,
      `${HELVETICA} ${CJK_FONTS} /F2 7 0 R`,
      { 7: noMap, 8: DESCENDANT_FONT }
    );
    const result = (await pdfParser.parse(pdf, baseOpts)) as ParsedDocument;
    expect(result.text).toBe('Title');
    expect(result.metadata['warnings']).toEqual([
      'Text in fonts that need the predefined character maps UniGB-UCS2-H is missing',
      '26 characters in fonts with no Unicode map could not be read and were left out',
    ]);
  });
});

describe('pdfParser worker isolation', () => {
  it('parses one PDF at a time by default, and more when allowed', async () => {
    const pdf = plainPages(['One', 'Two', 'Three']);

    pdfParseConcurrency.reset();
    await Promise.all([pdfParser.parse(pdf, baseOpts), pdfParser.parse(pdf, baseOpts)]);
    expect(pdfParseConcurrency.peak).toBe(1);

    const parallel = createPdfParser({ ...PDF_SECURITY_LIMITS, maxConcurrentParses: 2 });
    pdfParseConcurrency.reset();
    const results = await Promise.all([
      parallel.parse(pdf, baseOpts),
      parallel.parse(pdf, baseOpts),
    ]);
    expect(pdfParseConcurrency.peak).toBe(2);
    expect(results.map((result) => result.status)).toEqual(['parsed', 'parsed']);
  });

  it('accepts only the result shapes the worker is meant to send', () => {
    const parsed = {
      status: 'parsed',
      text: 'Text',
      pageCount: 1,
      pageOffsets: [0],
      outline: [{ title: 'Intro', page: 1, depth: 0 }],
      unreadableChars: 0,
      missingCMaps: ['UniGB-UCS2-H', '../../etc/passwd'],
      guarded: true,
    };
    expect(validatePdfWorkerMessage(parsed, 100, 100)).toEqual({
      ...parsed,
      missingCMaps: ['UniGB-UCS2-H'],
    });
    expect(validatePdfWorkerMessage({ ...parsed, guarded: false }, 100, 100)).toBeUndefined();
    expect(validatePdfWorkerMessage({ ...parsed, text: 42 }, 100, 100)).toBeUndefined();
    expect(
      validatePdfWorkerMessage({ ...parsed, text: 'x'.repeat(201) }, 100, 100)
    ).toBeUndefined();
    expect(validatePdfWorkerMessage({ ...parsed, pageCount: -1 }, 100, 100)).toBeUndefined();
    expect(validatePdfWorkerMessage({ status: 'error', reason: 'pages' }, 100, 100)).toEqual({
      status: 'error',
      reason: 'pages',
    });
    expect(
      validatePdfWorkerMessage(
        { status: 'error', errorCode: 'corrupt_input', message: 'x' },
        100,
        100
      )
    ).toBeUndefined();
    expect(validatePdfWorkerMessage('parsed', 100, 100)).toBeUndefined();
  });

  it('stops using CPU once a document passes the time limit', async () => {
    const stall = layoutPdf(`${'q '.repeat(1_000_000)}BT /F1 12 Tf (x) Tj ET`);
    const slow = await createPdfParser({
      ...PDF_SECURITY_LIMITS,
      timeoutMs: 300,
      timeoutMsPerMb: 0,
    }).parse(stall, baseOpts);
    expect(slow).toMatchObject({ status: 'error', errorCode: 'file_too_large' });

    await new Promise((resolve) => setTimeout(resolve, 100));
    const before = process.cpuUsage();
    const started = performance.now();
    await new Promise((resolve) => setTimeout(resolve, 400));
    const used = process.cpuUsage(before);
    const share = (used.user + used.system) / 1000 / (performance.now() - started);
    expect(share).toBeLessThan(0.5);
  });

  it('lets a host lower the PDF limits through the default registry', async () => {
    const registry = createDefaultRegistry({ pdfLimits: { maxPages: 1 } });
    const result = await registry.parse('file:two.pdf', plainPages(['One', 'Two']), baseOpts);
    expect(result).toMatchObject({ status: 'error', errorCode: 'file_too_large' });
  });

  it('bundles the pdf.js version that the third-party notices review', () => {
    const reviewed = JSON.parse(
      readFileSync(
        new URL('../../../scripts/release/embedded-notices.json', import.meta.url),
        'utf8'
      )
    ) as Record<string, { vendored?: { name: string; version: string }[] }>;
    const pdfjs = Object.values(reviewed)
      .flatMap((entry) => entry.vendored ?? [])
      .find((part) => part.name === 'pdfjs-dist');
    expect(pdfjs).toBeDefined();
    const bundled = [
      ...pdfWorkerSource.matchAll(/`(\d+\.\d+\.\d+)`[;,]\s*[a-zA-Z$_]+ ?= ?`[0-9a-f]{9}`/g),
    ].map((match) => match[1]);
    expect(new Set(bundled)).toEqual(new Set([pdfjs!.version]));
  });
});

const permissionModel = process.allowedNodeEnvironmentFlags.has('--permission');

/** Runs `program` in a child started exactly as the parser starts one, and returns its report. */
async function runInLockedChild(program: string): Promise<Record<string, string>> {
  const { command, args } = pdfChildCommand(256, 10);
  const child = spawn(command, [...args], { stdio: ['pipe', 'ignore', 'ignore', 'pipe'], env: {} });
  child.stdin.end(program);
  let output = '';
  for await (const chunk of child.stdio[3] as AsyncIterable<Buffer>) output += chunk.toString();
  child.kill('SIGKILL');
  return JSON.parse(output) as Record<string, string>;
}

describe('pdfParser process isolation', () => {
  it.skipIf(!permissionModel)('parses in a locked-down child process by default', async () => {
    expect((await pdfParser.isolation()).mode).toBe('child');
    expect(flat(await parseText(plainPages(['In a child'])))).toBe('In a child');
  });

  it.skipIf(!permissionModel)('keeps the child out of files and processes', async () => {
    const report = await runInLockedChild(`
        const attempt = (run) => { try { run(); return 'allowed'; } catch (error) { return error.code ?? 'failed'; } };
        const fs = process.getBuiltinModule('fs');
        const childProcess = process.getBuiltinModule('child_process');
        new (process.getBuiltinModule('net').Socket)({ fd: 3, writable: true }).end(JSON.stringify({
          read: attempt(() => fs.readFileSync(process.execPath)),
          write: attempt(() => fs.writeFileSync('pdf-child-probe.txt', 'x')),
          spawn: attempt(() => childProcess.execFileSync(process.execPath, ['--version'])),
        }));
      `);
    expect(report).toEqual({
      read: 'ERR_ACCESS_DENIED',
      write: 'ERR_ACCESS_DENIED',
      spawn: 'ERR_ACCESS_DENIED',
    });
  });

  it('reads bytes passed as a Buffer view into a larger buffer', async () => {
    const pdf = Buffer.from(plainPages(['From a view']));
    const view = Buffer.concat([Buffer.alloc(10), pdf]).subarray(10);
    expect(flat(await parseText(view))).toBe('From a view');
  });

  it('falls back to a worker only when a child process cannot start', async () => {
    expect((await probeChildSupport('/nonexistent/node')).available).toBe(false);
    if (permissionModel) expect((await probeChildSupport()).available).toBe(true);
  });

  it('keeps the child after a file passes a limit, and lets a host force the worker', async () => {
    const stall = layoutPdf(`${'q '.repeat(1_000_000)}BT /F1 12 Tf (x) Tj ET`);
    const quick = createPdfParser({ ...PDF_SECURITY_LIMITS, timeoutMs: 300, timeoutMsPerMb: 0 });
    expect(await quick.parse(stall, baseOpts)).toMatchObject({ errorCode: 'file_too_large' });
    expect((await quick.isolation()).mode).toBe((await pdfParser.isolation()).mode);

    const worker = createPdfParser(PDF_SECURITY_LIMITS, { isolation: 'worker' });
    expect((await worker.isolation()).mode).toBe('worker');
    expect(flat(await parseText(plainPages(['In a worker'])))).toBe('In a worker');
    const result = (await worker.parse(plainPages(['In a worker']), baseOpts)) as ParsedDocument;
    expect(flat(result.text)).toBe('In a worker');
  });

  it.skipIf(!permissionModel)(
    'stops a child that passes the memory limit, and the next file parses',
    async () => {
      const objects: Record<number, PdfObject> = {
        1: '<< /Type /Catalog /Pages 2 0 R >>',
        2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        3: `<< /Type /Page /Parent 2 0 R /Resources << /Font << ${HELVETICA} >> >> /Contents 4 0 R >>`,
        4: { dict: '', stream: Buffer.alloc(256 * 1024 * 1024, 0x20) },
      };
      const bomb = buildPdf(objects);
      const small = createPdfParser({ ...PDF_SECURITY_LIMITS, maxMemoryMb: 200 });
      const result = (await small.parse(bomb, baseOpts)) as ParseError;
      expect(result).toMatchObject({ status: 'error', errorCode: 'file_too_large' });
      expect(result.message).toContain('200 MB memory limit');
      expect(flat(await parseText(plainPages(['After the limit'])))).toBe('After the limit');
    }
  );
});

/** A child program that answers on the pipe with `body`, after reading the request. */
function respondingChild(body: string): string {
  return `
    const pipe = new (process.getBuiltinModule('net').Socket)({ fd: 3, readable: true, writable: true });
    pipe.once('data', () => { ${body} });
  `;
}

/** Bundles the parser's guards with `probe`, which runs after them and reports over the pipe. */
async function guardedProbe(probe: string): Promise<string> {
  const result = await build({
    stdin: {
      contents: `
        import { blockOutsideAccess, blockSignalListeners } from './src/parsers/pdf-sandbox-guards.ts';
        blockSignalListeners();
        const net = process.getBuiltinModule('net');
        const pipe = new net.Socket({ fd: 3, readable: true, writable: true });
        blockOutsideAccess();
        const attempt = async (run) => { try { await run(); return 'allowed'; } catch (error) { return 'blocked'; } };
        ${probe}
      `,
      resolveDir: new URL('..', import.meta.url).pathname,
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    logLevel: 'silent',
  });
  return result.outputFiles[0]!.text;
}

describe('pdfParser child process boundaries', () => {
  const limits = { ...PDF_SECURITY_LIMITS, timeoutMs: 5_000, timeoutMsPerMb: 0 };
  const pdf = plainPages(['Hostile child']);

  it.skipIf(!permissionModel)(
    'survives a child that sends an oversized, malformed or extra response',
    async () => {
      const oversized = await runPdfChild(
        pdf,
        limits,
        respondingChild(
          'const h = Buffer.alloc(4); h.writeUInt32BE(0x7fffffff); pipe.write(h); pipe.write(Buffer.alloc(1 << 20));'
        )
      );
      expect(oversized).toMatchObject({ status: 'failed' });
      const garbage = await runPdfChild(
        pdf,
        limits,
        respondingChild(
          "const h = Buffer.alloc(4); h.writeUInt32BE(5); pipe.end(Buffer.concat([h, Buffer.from('xxxxx')]));"
        )
      );
      expect(garbage).toMatchObject({ status: 'failed' });
      const extra = await runPdfChild(
        pdf,
        limits,
        respondingChild(
          "const b = Buffer.from([2, 2]); const h = Buffer.alloc(4); h.writeUInt32BE(b.length); pipe.end(Buffer.concat([h, b, Buffer.from('more')]));"
        )
      );
      expect(extra).toMatchObject({ status: 'failed' });
      const silent = await runPdfChild(pdf, limits, respondingChild('process.exit(0);'));
      expect(silent).toMatchObject({ status: 'failed' });
      expect(flat(await parseText(pdf))).toBe('Hostile child');
    }
  );

  it.skipIf(!permissionModel)(
    'keeps host memory near the frame size when a child sends its result one byte at a time',
    async () => {
      const size = 4 * 1024 * 1024;
      const before = process.memoryUsage().rss;
      let peak = before;
      const sample = setInterval(() => {
        peak = Math.max(peak, process.memoryUsage().rss);
      }, 20);
      const outcome = await runPdfChild(
        pdf,
        { ...limits, timeoutMs: 60_000 },
        respondingChild(`
          const h = Buffer.alloc(4); h.writeUInt32BE(${size}); pipe.write(h);
          const one = Buffer.alloc(1, 0x61); let sent = 0;
          const drip = () => { while (sent < ${size}) { sent += 1; if (!pipe.write(one)) return pipe.once('drain', drip); } pipe.end(); };
          drip();
        `)
      );
      clearInterval(sample);
      expect(outcome).toMatchObject({ status: 'failed' });
      expect(peak - before).toBeLessThan(64 * 1024 * 1024);
    },
    60_000
  );

  it('reads only well-formed binary results', () => {
    const parsed = {
      status: 'parsed',
      text: 'Héllo',
      pageCount: 2,
      pageOffsets: [0, 2],
      outline: [{ title: 'Héllo', page: 2, depth: 1 }],
      unreadableChars: 3,
      missingCMaps: ['UniJIS-UCS2-H'],
      guarded: true,
    } as const;
    const frame = encodeResponse(parsed);
    expect(decodeResponse(frame, 100, 100)).toEqual(parsed);
    expect(decodeResponse(encodeResponse({ status: 'error', reason: 'pages' }), 100, 100)).toEqual({
      status: 'error',
      reason: 'pages',
    });
    const hostile = [
      frame.subarray(0, frame.length - 1),
      frame.subarray(0, 12),
      Buffer.concat([frame, Buffer.from('x')]),
      Buffer.from([1, 1, 0, 0, 0, 1, 0, 0, 0, 0, 200]),
      Buffer.from([1, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
      (() => {
        const copy = Buffer.from(frame);
        copy[10] = 6;
        return copy;
      })(),
      (() => {
        const copy = Buffer.from(frame);
        copy.writeUInt32BE(0xffffffff, copy.length - Buffer.byteLength('Héllo') - 4);
        return copy;
      })(),
      (() => {
        const copy = Buffer.from(frame);
        copy[11] = 200;
        return copy;
      })(),
      Buffer.from([2, 9]),
      Buffer.from([3]),
    ];
    for (const bytes of hostile) expect(decodeResponse(bytes, 100, 100)).toBeUndefined();
    expect(decodeResponse(frame, 2, 100)).toBeUndefined();
  });

  it('keeps the response cap within a 4-byte length for any text limit', () => {
    const outline = 500 * (7 + 600);
    expect(maxResponseBytes(8 * 1024 * 1024, 10_000)).toBe(
      8 * 1024 * 1024 * 4 + 10_000 * 4 + outline + 64 * 1024
    );
    expect(maxResponseBytes(2_000_000_000, 10_000)).toBe(2 ** 31);
  });

  it.skipIf(!permissionModel)(
    'ends a spinning child at the CPU limit even if it listens for SIGXCPU',
    async () => {
      const program = await guardedProbe(`
        process.on('SIGXCPU', () => {});
        for (;;) {}
      `);
      const { command, args } = pdfChildCommand(64, 1);
      const child = spawn(command, [...args], {
        stdio: ['pipe', 'ignore', 'ignore', 'pipe'],
        env: {},
      });
      child.stdin.end(program);
      const started = performance.now();
      const signal = await new Promise<NodeJS.Signals | null>((resolve) =>
        child.once('exit', (_code, exitSignal) => resolve(exitSignal))
      );
      expect(['SIGXCPU', 'SIGKILL']).toContain(signal);
      expect(performance.now() - started).toBeLessThan(8_000);
    },
    15_000
  );

  it.skipIf(!permissionModel)('bounds a child by the kernel even if nothing kills it', async () => {
    const { command, args } = pdfChildCommand(64, 1);
    const child = spawn(command, [...args], {
      stdio: ['pipe', 'ignore', 'ignore', 'pipe'],
      env: {},
    });
    child.stdin.end('for (;;) {}');
    const started = performance.now();
    const signal = await new Promise<NodeJS.Signals | null>((resolve) =>
      child.once('exit', (_code, exitSignal) => resolve(exitSignal))
    );
    expect(['SIGXCPU', 'SIGKILL']).toContain(signal);
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it.skipIf(!permissionModel)(
    'blocks what the permission model leaves open, once the guards are in place',
    async () => {
      const report = await runInLockedChild(
        await guardedProbe(`
          const result = {
            sqlite: await attempt(() => { const s = process.getBuiltinModule('sqlite'); if (!s) throw new Error(); new s.DatabaseSync(':memory:'); }),
            killParent: await attempt(() => process._kill(process.ppid, 0)),
            signal: await attempt(() => process.kill(process.ppid, 0)),
            resolver: await attempt(() => new (process.getBuiltinModule('dns').Resolver)()),
            dnsPromises: await attempt(() => import('node:dns/promises').then((d) => d.lookup('localhost'))),
            tracing: await attempt(() => import('node:trace_events').then((t) => t.createTracing({ categories: ['node'] }))),
            heapSnapshot: await attempt(() => import('node:v8').then((v8) => v8.writeHeapSnapshot())),
            connect: await attempt(() => import('node:net').then((n) => n.connect(9, '127.0.0.1'))),
            fetch: await attempt(() => fetch('http://127.0.0.1:9/')),
          };
          pipe.end(JSON.stringify(result));
        `)
      );
      expect(Object.values(report)).toEqual(Array(Object.keys(report).length).fill('blocked'));
    }
  );

  it("leaves the host thread's own modules alone after a worker parse", async () => {
    const connect = net.connect;
    const fetchBefore = globalThis.fetch;
    const killBefore = process.kill;
    const worker = createPdfParser(PDF_SECURITY_LIMITS, { isolation: 'worker' });
    expect(await worker.parse(pdf, baseOpts)).toMatchObject({ status: 'parsed' });
    expect(net.connect).toBe(connect);
    expect(globalThis.fetch).toBe(fetchBefore);
    expect(process.kill).toBe(killBefore);
  });
});
