import { describe, expect, it } from 'vitest';
import { deflateRawSync, deflateSync } from 'node:zlib';

import {
  docxParser,
  emailParser,
  createDefaultRegistry,
  htmlParser,
  markdownParser,
  pptxParser,
  textParser,
} from '../src/index.js';
import type { ParseError, ParsedDocument } from '../src/index.js';
import { readZipEntries, ZipReadError } from '../src/parsers/zip.js';

const baseOpts = {
  sourceUri: 'file:test',
  contentHash: 'abc123',
};

function utf8(input: string): Uint8Array {
  return new TextEncoder().encode(input);
}

function testZip(files: Record<string, string>, opts: { deflate?: boolean } = {}): Uint8Array {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBytes = Buffer.from(name, 'utf8');
    const data = Buffer.from(content, 'utf8');
    const compressed = opts.deflate ? deflateRawSync(data) : data;
    const method = opts.deflate ? 8 : 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(compressed.byteLength, 18);
    local.writeUInt32LE(data.byteLength, 22);
    local.writeUInt16LE(nameBytes.byteLength, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBytes, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(compressed.byteLength, 20);
    central.writeUInt32LE(data.byteLength, 24);
    central.writeUInt16LE(nameBytes.byteLength, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBytes);
    offset += local.byteLength + nameBytes.byteLength + compressed.byteLength;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(centralDir.byteLength, 12);
  eocd.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...localParts, centralDir, eocd]));
}

function simplePdfStream(contentStream: Buffer, filter = '/FlateDecode'): Uint8Array {
  return new Uint8Array(
    Buffer.concat([
      Buffer.from(
        [
          '%PDF-1.4',
          '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
          '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
          '3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj',
          `4 0 obj << /Length ${contentStream.byteLength} /Filter ${filter} >> stream`,
          '',
        ].join('\n'),
        'latin1'
      ),
      contentStream,
      Buffer.from('\nendstream endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n', 'latin1'),
    ])
  );
}

describe('textParser', () => {
  it('parses utf-8 text with line normalization', async () => {
    const result = (await textParser.parse(
      utf8('hello\r\nworld\rfoo\n'),
      baseOpts
    )) as ParsedDocument;
    expect(result.status).toBe('parsed');
    expect(result.text).toBe('hello\nworld\nfoo\n');
    expect(result.format).toBe('txt');
  });

  it('strips utf-8 BOM', async () => {
    const bom = new Uint8Array([0xef, 0xbb, 0xbf]);
    const body = utf8('hi');
    const merged = new Uint8Array(bom.length + body.length);
    merged.set(bom);
    merged.set(body, bom.length);
    const result = (await textParser.parse(merged, baseOpts)) as ParsedDocument;
    expect(result.text).toBe('hi');
  });

  it('decodes UTF-16 BOM-prefixed text', async () => {
    const le = new Uint8Array([0xff, 0xfe, 0x68, 0x00, 0x69, 0x00]);
    const be = new Uint8Array([0xfe, 0xff, 0x00, 0x6f, 0x00, 0x6b]);
    const leResult = (await textParser.parse(le, baseOpts)) as ParsedDocument;
    const beResult = (await textParser.parse(be, baseOpts)) as ParsedDocument;
    expect(leResult.text).toBe('hi');
    expect(beResult.text).toBe('ok');
  });

  it('rejects oversized files', async () => {
    const result = (await textParser.parse(utf8('x'.repeat(100)), {
      ...baseOpts,
      maxFileSizeBytes: 50,
    })) as ParseError;
    expect(result.status).toBe('error');
    expect(result.errorCode).toBe('file_too_large');
  });
});

describe('markdownParser', () => {
  it('removes badges inside links while preserving list spacing', async () => {
    const result = (await markdownParser.parse(
      utf8('[![CI](badge.svg)](https://example.com)\n\nText\n\n- item'),
      baseOpts
    )) as ParsedDocument;
    expect(result.text).toBe('Text\n\nitem');
    expect(result.parserVersion).toBe('md:1.2.0');
  });
  it('strips markdown syntax', async () => {
    const md = utf8('# Title\n\nSome **bold** _italic_ and [link](https://example.com).\n');
    const result = (await markdownParser.parse(md, baseOpts)) as ParsedDocument;
    expect(result.status).toBe('parsed');
    expect(result.text).toContain('Title');
    expect(result.text).toContain('bold');
    expect(result.text).toContain('italic');
    expect(result.text).toContain('link');
    expect(result.text).not.toContain('https://example.com');
    expect(result.text).not.toContain('#');
    expect(result.text).not.toContain('**');
  });

  it('extracts YAML front-matter', async () => {
    const md = utf8('---\ntitle: Hello\n---\nBody text.\n');
    const result = (await markdownParser.parse(md, baseOpts)) as ParsedDocument;
    expect(result.metadata['frontMatter']).toContain('title: Hello');
    expect(result.text).toBe('Body text.');
  });

  it('drops images and code-fence delimiters but keeps code text', async () => {
    const md = utf8('![alt](img.png)\n```ts\nconst x = 1;\n```\n');
    const result = (await markdownParser.parse(md, baseOpts)) as ParsedDocument;
    expect(result.text).not.toContain('alt');
    expect(result.text).not.toContain('![');
    expect(result.text).not.toContain('```');
    expect(result.text).toContain('const x = 1;');
  });

  it('preserves literal placeholder-shaped text outside fences (collision regression)', async () => {
    // A user-authored markdown body that literally contains `@@CBLOCK0@@` previously
    // got eaten by the placeholder-restoration pass under a fixed-prefix scheme. The
    // per-parse random nonce makes user collision impossible.
    const md = utf8('Read the rule about @@CBLOCK0@@ here.\n');
    const result = (await markdownParser.parse(md, baseOpts)) as ParsedDocument;
    expect(result.text).toContain('@@CBLOCK0@@');
  });
});

describe('htmlParser', () => {
  it('extracts text from a small page and decodes named entities', async () => {
    const html = utf8(
      '<html><head><title>Hi</title><script>alert(1)</script></head>' +
        '<body><h1>H&amp;M</h1><p>Hello&nbsp;world &mdash; &#x2014; ok.</p></body></html>'
    );
    const result = (await htmlParser.parse(html, baseOpts)) as ParsedDocument;
    expect(result.status).toBe('parsed');
    expect(result.text).toContain('H&M');
    expect(result.text).toContain('Hello world');
    expect(result.text).toContain('—');
    expect(result.text).not.toContain('alert(1)');
    expect(result.text).not.toContain('<');
    expect(result.metadata['title']).toBe('Hi');
  });
});

describe('binary and container parsers', () => {
  it('applies a default ZIP uncompressed-size cap when options omit one', () => {
    const name = 'huge.txt';
    const zip = Buffer.from(testZip({ [name]: 'x' }));
    const centralDirectoryOffset = 30 + Buffer.byteLength(name, 'utf8') + 1;
    zip.writeUInt32LE(64 * 1024 * 1024 + 1, centralDirectoryOffset + 24);

    expect(() => readZipEntries(new Uint8Array(zip))).toThrow(ZipReadError);
    expect(() => readZipEntries(new Uint8Array(zip))).toThrow(/max uncompressed size/);
  });

  it('extracts text from DOCX word XML', async () => {
    const docx = testZip(
      {
        'word/document.xml':
          '<w:document><w:body><w:p><w:r><w:t>Hello &amp; welcome</w:t></w:r></w:p></w:body></w:document>',
      },
      { deflate: true }
    );
    const result = (await docxParser.parse(docx, baseOpts)) as ParsedDocument;
    expect(result.status).toBe('parsed');
    expect(result.text).toBe('Hello & welcome');
  });

  it('rejects DOCX containers whose inflated XML exceeds the parser limit', async () => {
    const docx = testZip(
      {
        'word/document.xml': `<w:document><w:body><w:p><w:r><w:t>${'x'.repeat(
          4096
        )}</w:t></w:r></w:p></w:body></w:document>`,
      },
      { deflate: true }
    );
    const result = (await docxParser.parse(docx, {
      ...baseOpts,
      maxFileSizeBytes: 1024,
    })) as ParseError;
    expect(result.status).toBe('error');
    expect(result.errorCode).toBe('file_too_large');
  });

  it('extracts slide text from PPTX slide XML in numeric order', async () => {
    const pptx = testZip({
      'ppt/slides/slide2.xml': '<p:sld><a:t>Second slide</a:t></p:sld>',
      'ppt/slides/slide1.xml': '<p:sld><a:t>First slide</a:t></p:sld>',
    });
    const result = (await pptxParser.parse(pptx, baseOpts)) as ParsedDocument;
    expect(result.status).toBe('parsed');
    expect(result.text).toBe('First slide\n\nSecond slide');
    expect(result.metadata['slideCount']).toBe(2);
  });

  it('extracts preferred text/plain body from multipart email', async () => {
    const eml = utf8(
      [
        'Subject: =?UTF-8?Q?Q4_Update?=',
        'From: Ops <ops@example.com>',
        'Content-Type: multipart/alternative; boundary="b"',
        '',
        '--b',
        'Content-Type: text/plain; charset=utf-8',
        'Content-Transfer-Encoding: quoted-printable',
        '',
        'Plain=20body',
        '--b',
        'Content-Type: text/html; charset=utf-8',
        '',
        '<p>HTML body</p>',
        '--b--',
      ].join('\r\n')
    );
    const result = (await emailParser.parse(eml, baseOpts)) as ParsedDocument;
    expect(result.status).toBe('parsed');
    expect(result.text).toBe('Plain body');
    expect(result.metadata['subject']).toBe('Q4 Update');
  });

  it('does not claim mbox framing support', () => {
    expect(emailParser.supportedExtensions).not.toContain('mbox');
  });
});

describe('DocumentParserRegistry', () => {
  it('routes by file extension', async () => {
    const reg = createDefaultRegistry();
    const md = (await reg.parse('file:doc.md', utf8('# Hi'), baseOpts)) as ParsedDocument;
    expect(md.format).toBe('md');
    const html = (await reg.parse(
      's3://bucket/page.html',
      utf8('<p>x</p>'),
      baseOpts
    )) as ParsedDocument;
    expect(html.format).toBe('html');
  });

  it('returns unsupported_format for unknown extensions', async () => {
    const reg = createDefaultRegistry();
    const result = (await reg.parse('file:unknown.xyz', utf8('content'), baseOpts)) as ParseError;
    expect(result.errorCode).toBe('unsupported_format');
  });

  it('omits URI query strings and fragments from unsupported-format errors', async () => {
    const reg = createDefaultRegistry();
    const result = (await reg.parse(
      'https://example.com/private/file.unknown?X-Amz-Signature=secret#frag',
      utf8('x'),
      baseOpts
    )) as ParseError;

    expect(result.status).toBe('error');
    expect(result.errorCode).toBe('unsupported_format');
    expect(result.message).toContain('https://example.com/private/file.unknown');
    expect(result.message).not.toContain('X-Amz-Signature');
    expect(result.message).not.toContain('#frag');
  });

  it('routes pdf to the PDF parser', async () => {
    const reg = createDefaultRegistry();
    const compressed = deflateSync(Buffer.from('BT /F1 12 Tf (Deck text) Tj ET'));
    const result = (await reg.parse(
      's3://bucket/q4.pdf',
      simplePdfStream(compressed),
      baseOpts
    )) as ParsedDocument;
    expect(result.format).toBe('pdf');
    expect(result.text).toContain('Deck text');
  });

  it('routes URIs with query strings or fragments by path extension', async () => {
    const reg = createDefaultRegistry();
    const pdf = (await reg.parse(
      's3://bucket/q4.pdf?versionId=123#page=1',
      simplePdfStream(deflateSync(Buffer.from('BT /F1 12 Tf (Versioned text) Tj ET'))),
      baseOpts
    )) as ParsedDocument;
    expect(pdf.format).toBe('pdf');
    expect(pdf.text).toContain('Versioned text');
  });
});
