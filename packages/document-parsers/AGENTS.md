# @bobsled-inc/document-parsers — Agent Guide

<!-- last-reviewed: 2026-12-01 -->

Format parsers, recursive and paragraph chunking, and deterministic document identity helpers
used by extractor document resources.

## Contracts

- Parsers return `ParsedDocument | ParseError`; they never throw across the public
  parser boundary.
- Document, version, and chunk IDs are SHA-256 hashes over canonical inputs.
- `chunkerConfigHash()` is stable and intentionally invalidates downstream chunks
  when chunk configuration changes. Each strategy has its own version token; the
  recursive hash must not change when another strategy gains options.
- `removeHiddenContent()` keeps text whenever in doubt, except that a script can show text it
  removed. It removes nothing when a style sheet might show it. It is not a browser: do not
  add tree-building cases, and add an element to its lists only when that element cannot end,
  move or reread the hidden element around it. It stays linear with a capped stack.
- The built-in parser surface extracts text from PDF, DOCX, PPTX, HTML, Markdown,
  text, and email without requiring hosted services.
- PDF text comes from pdf.js (`unpdf`'s build, a pinned dev dependency) run in a new
  worker thread per file. `scripts/pdf-worker-bundle.mjs` inlines the worker and pdf.js
  into the package as one module string started from a `data:` URL, so hosts that
  bundle the engine need no extra file. Keep it that way: no worker file paths.
- The worker gets no environment, discards its stdout and stderr, and blocks `fetch` and
  `process.getBuiltinModule` before pdf.js loads. pdf.js gets bytes only, never a URL,
  and no font loading, XFA or external data. Every `PDF_SECURITY_LIMITS` breach
  terminates the worker and returns `file_too_large`; errors use fixed messages that
  carry no document content.
- Regenerate `THIRD_PARTY_NOTICES.md` after changing `unpdf`; review its embedded
  licences in the repository's release `embedded-notices.json`.

## Adding Or Changing A Parser

1. Implement `DocumentParser` under `src/parsers/`.
2. Register it in `src/registry.ts`.
3. Add fixture-driven coverage in `tests/parsers.test.ts` (`tests/pdf.test.ts` for PDF).
4. Bump `parserVersion` when observable parsing behavior changes.

Preserve non-throwing behavior and deterministic identities. Add dependencies to
the root catalog only when a standard-library implementation is insufficient.

## Verify

```bash
pnpm --filter @bobsled-inc/document-parsers build
pnpm --filter @bobsled-inc/document-parsers typecheck
pnpm --filter @bobsled-inc/document-parsers lint
pnpm --filter @bobsled-inc/document-parsers test:unit
```
