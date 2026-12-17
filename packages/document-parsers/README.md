# @bobsled-inc/document-parsers

The `@bobsled-inc/document-parsers` package turns documents into text. It parses
files, splits their text into chunks, and computes stable IDs for documents,
versions, and chunks. Its default registry reads text, Markdown, HTML, PDF, DOCX,
PPTX, and email files. This page describes the package for contributors.

This package is bundled into `@bobsled-inc/dogsled` and isn't published to npm on its
own, so applications import it from `@bobsled-inc/dogsled/document-parsers`.

## Where it fits

`@bobsled-inc/extractor` uses this package to read document resources, and
`@bobsled-inc/dogsled` uses it too. Parsing, chunking, and IDs are deterministic, so
the same input always produces the same output.

## Usage

The following example parses a Markdown document:

```typescript
import { createDefaultRegistry, sha256Hex } from '@bobsled-inc/document-parsers';

const bytes = new TextEncoder().encode('# Quarterly update');
const parser = createDefaultRegistry();
const result = await parser.parse('update.md', bytes, {
  sourceUri: 'file:./update.md',
  contentHash: sha256Hex(bytes),
});
```

The registry picks a parser from the file extension of the first argument. Parsers
return a structured success or error result instead of throwing for invalid document
content.

HTML parsing drops plainly hidden content and reports how much it dropped in
`metadata.hiddenCharacters`. `chunkText` splits text with the `recursive` strategy,
or by `paragraph` when `strategy` says so.

## Development

To build and test the package, run the following commands from the repository root:

```bash
pnpm --filter @bobsled-inc/document-parsers build
pnpm --filter @bobsled-inc/document-parsers typecheck
pnpm --filter @bobsled-inc/document-parsers test:unit
```

## Related documentation

- [Extract from files](../../docs/guides/extract-from-files.md): document resources,
  chunks, and the formats they read.

## PDF parsing and processes

The PDF parser runs pdf.js outside the calling thread. On Linux and macOS it starts a child
process for each PDF: `/bin/sh` sets a CPU-time limit and runs the same `node` executable
with Node's permission model on, and on macOS the parser reads the child's memory with
`/bin/ps`. Where that isn't possible it uses a worker thread instead. Dependency scanners
that report child processes or shell access in this package see these calls. For the
limits and the isolation, see the [files guide](../../docs/guides/extract-from-files.md#pdf-text-and-limits).

A parsed PDF reports `metadata.pageOffsets`, where each page starts in `text`, and
`metadata.outline`, its bookmarks with a title, a page and a depth. The files guide describes
both fields and their limits.
