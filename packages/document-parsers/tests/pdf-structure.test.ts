import { deflateSync } from 'node:zlib';

import { describe, expect, it } from 'vitest';

import {
  createPdfParser,
  PDF_SECURITY_LIMITS,
  validatePdfWorkerMessage,
} from '../src/parsers/pdf.js';
import { decodeResponse, encodeResponse } from '../src/parsers/pdf-child-protocol.js';
import {
  cleanOutlineTitle,
  MAX_OUTLINE_ENTRIES,
  normalizeWithOffsets,
} from '../src/parsers/pdf-structure.js';
import { readOutline } from '../src/parsers/pdf-extract.js';
import type { PdfDocumentProxy } from '../src/parsers/pdf-extract.js';
import { normalizeExtractedText } from '../src/parsers/xml.js';
import type { ParsedDocument } from '../src/index.js';

const baseOpts = { sourceUri: 'file:test.pdf', contentHash: 'abc123' };
const HELVETICA = '/F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
const permissionModel = process.allowedNodeEnvironmentFlags.has('--permission');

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

interface PageSpec {
  /** Content stream operators. */
  readonly content: string;
  /** Annotation objects, written as the page's `/Annots`. */
  readonly annots?: readonly string[];
}

const show = (text: string, y = 720): string => `BT /F1 12 Tf 72 ${y} Td (${text}) Tj ET `;

/** Page `n` (1-based) is object `100 + n`. */
const pageRef = (n: number): string => `${100 + n} 0 R`;

function pagesPdf(
  pages: readonly PageSpec[],
  options: { readonly catalog?: string; readonly extra?: Record<number, PdfObject> } = {}
): Uint8Array {
  const objects: Record<number, PdfObject> = {
    1: `<< /Type /Catalog /Pages 2 0 R ${options.catalog ?? ''} >>`,
    2: `<< /Type /Pages /Kids [${pages.map((_, i) => pageRef(i + 1)).join(' ')}] /Count ${pages.length} >>`,
  };
  pages.forEach((page, i) => {
    const annots = (page.annots ?? []).map((_, a) => `${5_000 + i * 10 + a} 0 R`);
    objects[101 + i] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << ${HELVETICA} >> >> /Contents ${2_000 + i} 0 R` +
      (annots.length > 0 ? ` /Annots [${annots.join(' ')}]` : '') +
      ' >>';
    objects[2_000 + i] = { dict: '', stream: Buffer.from(page.content, 'latin1') };
    (page.annots ?? []).forEach((annot, a) => {
      objects[5_000 + i * 10 + a] = annot;
    });
  });
  return buildPdf({ ...objects, ...options.extra });
}

interface Bookmark {
  readonly title: string;
  /** A destination written as PDF syntax; defaults to the page `page`. */
  readonly dest?: string;
  readonly page?: number;
  readonly children?: readonly Bookmark[];
}

/** Outline objects (root is object 50) for `tree`, and the catalog entry that points at it. */
function outlineObjects(tree: readonly Bookmark[]): Record<number, PdfObject> {
  const objects: Record<number, PdfObject> = {};
  let next = 51;
  const write = (nodes: readonly Bookmark[], parent: number): number[] => {
    const ids = nodes.map(() => next++);
    nodes.forEach((node, i) => {
      const id = ids[i]!;
      const kids = node.children ? write(node.children, id) : [];
      const dest = node.dest ?? `[${pageRef(node.page ?? 1)} /Fit]`;
      objects[id] =
        `<< /Title (${node.title}) /Parent ${parent} 0 R /Dest ${dest}` +
        (i > 0 ? ` /Prev ${ids[i - 1]} 0 R` : '') +
        (i < ids.length - 1 ? ` /Next ${ids[i + 1]} 0 R` : '') +
        (kids.length > 0
          ? ` /First ${kids[0]} 0 R /Last ${kids.at(-1)} 0 R /Count ${kids.length}`
          : '') +
        ' >>';
    });
    return ids;
  };
  const top = write(tree, 50);
  objects[50] =
    `<< /Type /Outlines` +
    (top.length > 0 ? ` /First ${top[0]} 0 R /Last ${top.at(-1)} 0 R /Count ${top.length}` : '') +
    ' >>';
  return objects;
}

const WITH_OUTLINE = '/Outlines 50 0 R';

async function parse(
  pdf: Uint8Array,
  isolation: 'auto' | 'child' | 'worker' = 'auto'
): Promise<ParsedDocument> {
  const result = await createPdfParser(PDF_SECURITY_LIMITS, { isolation }).parse(pdf, baseOpts);
  expect(result.status).toBe('parsed');
  return result as ParsedDocument;
}

const offsetsOf = (doc: ParsedDocument): number[] => doc.metadata['pageOffsets'] as number[];
const outlineOf = (doc: ParsedDocument): unknown => doc.metadata['outline'];

/** The text of each page, cut out of `doc.text` by its page offsets. */
function pageTexts(doc: ParsedDocument): string[] {
  const offsets = offsetsOf(doc);
  return offsets.map((start, i) => doc.text.slice(start, offsets[i + 1] ?? doc.text.length).trim());
}

describe('pdfParser page offsets', () => {
  const pages: PageSpec[] = [
    { content: show('First page') },
    { content: '' },
    { content: show('Upper paragraph', 720) + show('Lower paragraph', 300) },
    {
      content: show('Page with a note'),
      annots: [
        '<< /Type /Annot /Subtype /Text /Rect [0 0 10 10] /Contents (Sticky comment) >>',
        '<< /Type /Annot /Subtype /Widget /FT /Tx /T (name) /Rect [0 0 100 20] /V (Field value) >>',
      ],
    },
    { content: show('Last page') },
  ];

  it('gives the start of each page, so a page range can be cut from the text', async () => {
    const doc = await parse(pagesPdf(pages));
    const offsets = offsetsOf(doc);
    expect(offsets).toHaveLength(5);
    expect(doc.metadata['pageCount']).toBe(5);
    expect([...offsets].sort((a, b) => a - b)).toEqual(offsets);
    expect(offsets[0]).toBe(0);
    expect(offsets.every((offset) => offset <= doc.text.length)).toBe(true);

    const texts = pageTexts(doc);
    expect(texts[0]).toBe('First page');
    expect(texts[1]).toBe('');
    expect(texts[2]).toBe('Upper paragraph\n\nLower paragraph');
    expect(texts[3]).toContain('Page with a note');
    expect(texts[3]).toContain('Sticky comment');
    expect(texts[3]).toContain('Field value');
    expect(texts[4]).toBe('Last page');
  });

  it('cuts each page out of the text the same as parsing that page alone', async () => {
    const doc = await parse(pagesPdf(pages));
    const alone = await Promise.all(pages.map((page) => parse(pagesPdf([page]))));
    expect(pageTexts(doc)).toEqual(alone.map((single) => single.text.trim()));
  });

  it('leaves the text as it was', async () => {
    const doc = await parse(pagesPdf(pages));
    const joined = (await Promise.all(pages.map((page) => parse(pagesPdf([page])))))
      .map((single) => single.text)
      .join('\n\n');
    expect(doc.text).toBe(normalizeExtractedText(joined));
  });

  it('keeps empty pages at the start and the end in range', async () => {
    const doc = await parse(
      pagesPdf([{ content: '' }, { content: show('Middle') }, { content: '' }])
    );
    expect(offsetsOf(doc)).toEqual([0, 0, doc.text.length]);
    expect(pageTexts(doc)).toEqual(['', 'Middle', '']);
  });

  it('gives the same metadata in the child and the worker', async () => {
    const pdf = pagesPdf(pages, {
      catalog: WITH_OUTLINE,
      extra: outlineObjects([
        { title: 'One', page: 1, children: [{ title: 'One A', page: 3 }] },
        { title: 'Two', page: 5 },
      ]),
    });
    const worker = await parse(pdf, 'worker');
    expect(outlineOf(worker)).toHaveLength(3);
    if (permissionModel) {
      const child = await parse(pdf, 'child');
      expect(child.metadata).toEqual(worker.metadata);
      expect(child.text).toBe(worker.text);
    }
    expect((await parse(pdf)).metadata).toEqual(worker.metadata);
  });
});

describe('pdfParser outline', () => {
  const body = (count: number): PageSpec[] =>
    Array.from({ length: count }, (_, i) => ({ content: show(`Page ${i + 1}`) }));

  it('has no outline field when the PDF has no bookmarks', async () => {
    const doc = await parse(pagesPdf(body(2)));
    expect('outline' in doc.metadata).toBe(false);
    const empty = await parse(
      pagesPdf(body(2), { catalog: WITH_OUTLINE, extra: outlineObjects([]) })
    );
    expect('outline' in empty.metadata).toBe(false);
  });

  it('reads nested bookmarks in order, with their depth and 1-based page', async () => {
    const doc = await parse(
      pagesPdf(body(4), {
        catalog: WITH_OUTLINE,
        extra: outlineObjects([
          {
            title: 'Chapter 1',
            page: 1,
            children: [
              { title: 'Section 1.1', page: 2, children: [{ title: 'Detail', page: 3 }] },
              { title: 'Section 1.2', page: 3 },
            ],
          },
          { title: 'Chapter 2', page: 4 },
        ]),
      })
    );
    expect(outlineOf(doc)).toEqual([
      { title: 'Chapter 1', page: 1, depth: 0 },
      { title: 'Section 1.1', page: 2, depth: 1 },
      { title: 'Detail', page: 3, depth: 2 },
      { title: 'Section 1.2', page: 3, depth: 1 },
      { title: 'Chapter 2', page: 4, depth: 0 },
    ]);
  });

  it('resolves named destinations, skips destinations that do not resolve and leaves no gap in depth', async () => {
    const doc = await parse(
      pagesPdf(body(3), {
        catalog: `${WITH_OUTLINE} /Dests << /Named ${'[' + pageRef(2) + ' /Fit]'} >>`,
        extra: outlineObjects([
          { title: 'By name', dest: '/Named' },
          { title: 'Missing name', dest: '/Nowhere' },
          { title: 'Missing page', dest: '[999 0 R /Fit]' },
          {
            title: 'Parent without a page',
            dest: '[1 0 R /Fit]',
            children: [{ title: 'Child that resolves', page: 3 }],
          },
        ]),
      })
    );
    expect(outlineOf(doc)).toEqual([
      { title: 'By name', page: 2, depth: 0 },
      { title: 'Child that resolves', page: 3, depth: 0 },
    ]);
  });

  it('removes control characters from titles and caps their length', async () => {
    const doc = await parse(
      pagesPdf(body(1), {
        catalog: WITH_OUTLINE,
        extra: outlineObjects([
          { title: 'Bad\\000\\007\\nTitle\\t  here', page: 1 },
          { title: 'x'.repeat(300), page: 1 },
          { title: '\\000\\001', page: 1 },
        ]),
      })
    );
    expect(outlineOf(doc)).toEqual([
      { title: 'Bad Title here', page: 1, depth: 0 },
      { title: 'x'.repeat(200), page: 1, depth: 0 },
    ]);
  });

  it('stops at 8 levels', async () => {
    let tree: Bookmark = { title: 'Level 11', page: 1 };
    for (let level = 10; level >= 0; level -= 1) {
      tree = { title: `Level ${level}`, page: 1, children: [tree] };
    }
    const doc = await parse(
      pagesPdf(body(1), { catalog: WITH_OUTLINE, extra: outlineObjects([tree]) })
    );
    const outline = outlineOf(doc) as { depth: number }[];
    expect(outline.map((entry) => entry.depth)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  it('keeps at most 500 entries', async () => {
    const siblings = Array.from({ length: 700 }, (_, i) => ({ title: `Item ${i}`, page: 1 }));
    const doc = await parse(
      pagesPdf(body(1), { catalog: WITH_OUTLINE, extra: outlineObjects(siblings) })
    );
    const outline = outlineOf(doc) as { title: string }[];
    expect(outline).toHaveLength(MAX_OUTLINE_ENTRIES);
    expect(outline.at(-1)?.title).toBe('Item 499');
  });

  it('visits at most 2,000 nodes, whether or not they resolve', async () => {
    const siblings = [
      ...Array.from({ length: 2_000 }, (_, i) => ({ title: `Lost ${i}`, dest: '[999 0 R /Fit]' })),
      { title: 'Too late', page: 1 },
    ];
    const doc = await parse(
      pagesPdf(body(1), { catalog: WITH_OUTLINE, extra: outlineObjects(siblings) })
    );
    expect('outline' in doc.metadata).toBe(false);
  });

  it('counts depth over kept entries when a deeper parent is skipped', async () => {
    const doc = await parse(
      pagesPdf(body(2), {
        catalog: WITH_OUTLINE,
        extra: outlineObjects([
          {
            title: 'Kept',
            page: 1,
            children: [
              {
                title: 'Skipped',
                dest: '[999 0 R /Fit]',
                children: [{ title: 'Grandchild', page: 2 }],
              },
            ],
          },
        ]),
      })
    );
    expect(outlineOf(doc)).toEqual([
      { title: 'Kept', page: 1, depth: 0 },
      { title: 'Grandchild', page: 2, depth: 1 },
    ]);
  });

  describe('time budget', () => {
    const fake = (overrides: Partial<PdfDocumentProxy>): PdfDocumentProxy => ({
      numPages: 3,
      getOutline: async () => [],
      getDestination: async () => null,
      getPageIndex: async () => 0,
      ...overrides,
    });
    const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

    it('gives no entries when the outline is not read in time', async () => {
      const never = fake({ getOutline: () => new Promise(() => undefined) });
      expect(await readOutline(never, 20)).toEqual([]);
    });

    it('drops an outline that arrives after the budget and stops resolving pages', async () => {
      let resolved = 0;
      const late = fake({
        getOutline: async () => {
          await sleep(60);
          return [
            { title: 'A', dest: [{}] },
            { title: 'B', dest: [{}] },
          ];
        },
        getPageIndex: async () => {
          resolved += 1;
          return 0;
        },
      });
      expect(await readOutline(late, 20)).toEqual([]);
      await sleep(100);
      expect(resolved).toBe(0);
    });

    it('stops resolving pages once the budget is spent', async () => {
      let resolved = 0;
      const slow = fake({
        getOutline: async () =>
          Array.from({ length: 50 }, (_, i) => ({ title: `Item ${i}`, dest: [{}] })),
        getPageIndex: async () => {
          resolved += 1;
          await sleep(30);
          return 0;
        },
      });
      expect(await readOutline(slow, 50)).toEqual([]);
      await sleep(100);
      expect(resolved).toBeLessThan(5);
    });

    it('reads a normal outline within the budget', async () => {
      const quick = fake({ getOutline: async () => [{ title: 'A', dest: [{}] }] });
      expect(await readOutline(quick, 1_000)).toEqual([{ title: 'A', page: 1, depth: 0 }]);
    });
  });

  it('replaces an unpaired surrogate in a title, the same in the child frame and the worker', () => {
    const cleaned = cleanOutlineTitle('A\ud800B\udc00');
    expect(cleaned).toBe('A\ufffdB\ufffd');
    expect(cleaned.isWellFormed()).toBe(true);
    const response = {
      status: 'parsed',
      text: 'x',
      pageCount: 1,
      pageOffsets: [0],
      outline: [{ title: cleaned, page: 1, depth: 0 }],
      unreadableChars: 0,
      missingCMaps: [],
      guarded: true,
    } as const;
    expect(decodeResponse(encodeResponse(response), 100, 10)).toEqual(response);
    expect(validatePdfWorkerMessage(response, 100, 10)).toEqual(response);
  });

  it('cleans titles the same way for any input', () => {
    expect(cleanOutlineTitle('  A\u0000B\tC D  ')).toBe('AB C D');
    expect(cleanOutlineTitle('\u0085\u007f')).toBe('');
    expect(cleanOutlineTitle(`${'a'.repeat(199)}😀`)).toBe('a'.repeat(199));
  });
});

describe('normalizeWithOffsets', () => {
  const samples = [
    'First page\n\nSecond  page\r\n\r\n\r\n\r\nThird\t \n   Fourth\n\n',
    '\n\n  \n\nLeading blank pages\n\n\n\n\n\nLast\n\n\n\n',
    'a \n\n b \n \n\n c\r\rd',
    '',
    '\n\n\n\n',
  ];

  it.each(samples)('gives the same text as normalizeExtractedText for %j', (raw) => {
    const all = Array.from({ length: raw.length + 1 }, (_, i) => i);
    const { text, offsets } = normalizeWithOffsets(raw, all);
    expect(text).toBe(normalizeExtractedText(raw));
    expect(offsets).toHaveLength(all.length);
    expect([...offsets].sort((a, b) => a - b)).toEqual(offsets);
    expect(offsets.every((offset) => offset >= 0 && offset <= text.length)).toBe(true);
  });

  it.each(samples)('moves an offset on a visible character onto that character in %j', (raw) => {
    const visible = [...raw].flatMap((char, i) => (/\S/.test(char) ? [i] : []));
    const { text, offsets } = normalizeWithOffsets(raw, visible);
    visible.forEach((index, at) => expect(text[offsets[at]!]).toBe(raw[index]));
  });
});

describe('pdf result frames', () => {
  const valid = {
    status: 'parsed',
    text: 'Page one\n\nPage two',
    pageCount: 2,
    pageOffsets: [0, 10],
    outline: [
      { title: 'One', page: 1, depth: 0 },
      { title: 'Two', page: 2, depth: 1 },
    ],
    unreadableChars: 0,
    missingCMaps: [],
    guarded: true,
  } as const;
  const limit = 1_000;

  it('round-trips a result', () => {
    expect(decodeResponse(encodeResponse(valid), limit, 100)).toEqual(valid);
    const none = { ...valid, outline: [] };
    expect(decodeResponse(encodeResponse(none), limit, 100)).toEqual(none);
  });

  const bad: [string, Partial<{ pageOffsets: number[]; pageCount: number; outline: unknown[] }>][] =
    [
      ['offsets that decrease', { pageOffsets: [10, 0] }],
      ['an offset past the text', { pageOffsets: [0, 19] }],
      ['too few offsets', { pageOffsets: [0] }],
      ['too many offsets', { pageOffsets: [0, 1, 2] }],
      ['a page below 1', { outline: [{ title: 'A', page: 0, depth: 0 }] }],
      ['a page past the last', { outline: [{ title: 'A', page: 3, depth: 0 }] }],
      ['a depth of 8', { outline: [{ title: 'A', page: 1, depth: 8 }] }],
      ['an empty title', { outline: [{ title: '', page: 1, depth: 0 }] }],
      ['a title over 200 characters', { outline: [{ title: 'x'.repeat(201), page: 1, depth: 0 }] }],
      ['a title over 600 bytes', { outline: [{ title: '€'.repeat(201), page: 1, depth: 0 }] }],
      ['a control character in a title', { outline: [{ title: 'A\u0007B', page: 1, depth: 0 }] }],
      ['an untrimmed title', { outline: [{ title: ' A', page: 1, depth: 0 }] }],
    ];

  it.each(bad)(
    'is rejected by the parent for %s, in a frame and in a worker message',
    (_name, change) => {
      const response = { ...valid, ...change } as unknown as Parameters<typeof encodeResponse>[0];
      // The frame may be written wrongly on purpose; decoding must refuse it.
      let frame: Buffer | undefined;
      try {
        frame = encodeResponse(response);
      } catch {
        frame = undefined;
      }
      if (frame) expect(decodeResponse(frame, limit, 100)).toBeUndefined();
      expect(validatePdfWorkerMessage(response, limit, 100)).toBeUndefined();
    }
  );

  it('refuses an outline of more than 500 entries and frames that end early or run on', () => {
    const frame = encodeResponse({ ...valid, outline: [] });
    const many = Buffer.from(frame);
    many.writeUInt16BE(501, many.length - 2);
    expect(decodeResponse(many, limit, 100)).toBeUndefined();
    const manyEntries = {
      ...valid,
      outline: Array.from({ length: 501 }, () => ({ title: 'A', page: 1, depth: 0 })),
    };
    expect(validatePdfWorkerMessage(manyEntries, limit, 100)).toBeUndefined();
    const full = encodeResponse(valid);
    expect(decodeResponse(full.subarray(0, full.length - 1), limit, 100)).toBeUndefined();
    expect(decodeResponse(Buffer.concat([full, Buffer.from([0])]), limit, 100)).toBeUndefined();
    const lying = Buffer.from(full);
    lying.writeUInt16BE(60_000, full.length - 5);
    expect(decodeResponse(lying, limit, 100)).toBeUndefined();
  });

  it('refuses a page count above the page limit before building any array', () => {
    const many = { ...valid, pageCount: 3, pageOffsets: [0, 5, 10], outline: [] };
    expect(decodeResponse(encodeResponse(many), limit, 3)).toEqual(many);
    expect(decodeResponse(encodeResponse(many), limit, 2)).toBeUndefined();
    expect(validatePdfWorkerMessage(many, limit, 3)).toBeDefined();
    expect(validatePdfWorkerMessage(many, limit, 2)).toBeUndefined();
  });

  it('refuses an offset count that disagrees with the page count', () => {
    const frame = Buffer.from(encodeResponse({ ...valid, outline: [] }));
    const at = 11 + 4 + Buffer.byteLength(valid.text);
    frame.writeUInt32BE(3, at);
    expect(decodeResponse(frame, limit, 100)).toBeUndefined();
  });
});
